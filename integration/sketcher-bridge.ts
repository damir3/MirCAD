import './mircad-header.css';
import { copyProjection, projectionGeometry, reattachSketchReferences, solveLinkedSketch } from './mircad-projection';
import { buildSketch } from './mircad-automation';
import type { SketcherApp } from './app';
import type { ProjectionHost } from './canvas/tools/types';
import { getTheme, onThemeChange, setTheme } from './theme/themeController';
import { findTheme } from './theme/themes';
import { getGeometryKernel } from './kernel';
import { getLoadedFont, loadFontAsync, setOnFontLoaded } from './canvas/fonts';
import { pointsAtCurveParameters } from './math/curvePath';
import { getAllGeoCurves } from './math/intersection';
import { isQueryableCurve } from './math/queries';
import { getTextContours, type TextContourSegment } from './math/textContours';
import type { GeoArc, GeoCircle, GeoCurve } from './math/intersection';
import type { SketchSnapshot } from './model/history';
import { isFixedReferenceId, SketchDocument } from './model/sketch';
import type { SketchText } from './model/primitives/text';
import { MISSING_REFERENCES, SKETCH_EXPRESSION_FIELDS, type Coordinates, type EditorEvent, type EditorRequest, type Loop, type NamedCircle, type NamedCurve, type NamedSide, type Point2, type ProjectedEdge, type Region, type Segment, type SketchDrawing, type SketchState, type SketchViewport } from './mircad-protocol';

const tau = Math.PI * 2;
const coordinates = ({ x, y }: Point2): Coordinates => [x, y];

function reverse(segment: Segment): Segment {
	switch (segment.type) {
		case 'line':
			return { type: 'line', a: segment.b, b: segment.a };
		case 'conic':
			return { ...segment, a: segment.b, b: segment.a };
		case 'arc':
			return { ...segment, start: segment.start + segment.sweep, sweep: -segment.sweep };
		case 'cubic':
			return { type: 'cubic', p0: segment.p3, p1: segment.p2, p2: segment.p1, p3: segment.p0 };
	}
}

function arc(
	a: Point2,
	b: Point2,
	radius: number,
	clockwise: boolean,
	source: GeoArc | GeoCircle,
): Segment {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const chord = Math.hypot(dx, dy);
	if (chord === 0 || radius <= 0 || chord > 2 * radius + 1e-5) throw new Error('Invalid circular boundary');
	const { center } = source;
	const start = Math.atan2(a.y - center.y, a.x - center.x);
	const end = Math.atan2(b.y - center.y, b.x - center.x);
	const sweep = clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
	if (sweep === 0) throw new Error('Invalid angle on circular boundary');
	return { type: 'arc', center: coordinates(center), radius: source.radius, start, sweep };
}

function ellipticalArc(
	a: Point2, b: Point2, rx: number, ry: number, rotation: number, large: boolean, clockwise: boolean,
): Segment[] {
	// The rotation and sweep flags use SVG's Y-down convention. The points are Y-up.
	const phi = -rotation * Math.PI / 180;
	const cos = Math.cos(phi), sin = Math.sin(phi);
	const dx = b.x - a.x, dy = b.y - a.y;
	const u = (cos * dx + sin * dy) / rx, v = (-sin * dx + cos * dy) / ry;
	const chord = Math.hypot(u, v);
	if (rx <= 0 || ry <= 0 || chord <= 1e-10 || chord > 2 + 1e-6) throw new Error('Invalid elliptical boundary');
	const sign = clockwise === large ? 1 : -1;
	const height = Math.sqrt(Math.max(0, 1 - chord * chord / 4));
	const cu = -sign * height * v / chord, cv = sign * height * u / chord;
	const cx = (a.x + b.x) / 2 + cos * rx * cu - sin * ry * cv;
	const cy = (a.y + b.y) / 2 + sin * rx * cu + cos * ry * cv;
	const start = Math.atan2(-v / 2 - cv, -u / 2 - cu);
	const end = Math.atan2(v / 2 - cv, u / 2 - cu);
	const sweep = clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
	const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-8));
	const at = (parameter: number, scale = 1): Coordinates => {
		const x = scale * rx * Math.cos(parameter), y = scale * ry * Math.sin(parameter);
		return [cx + cos * x - sin * y, cy + sin * x + cos * y];
	};
	return Array.from({ length: count }, (_, i): Segment => {
		const t1 = start + sweep * i / count;
		const t2 = start + sweep * (i + 1) / count;
		const w = Math.cos((t2 - t1) / 2);
		return { type: 'conic', a: i === 0 ? coordinates(a) : at(t1),
			apex: at((t1 + t2) / 2, 1 / w), b: i === count - 1 ? coordinates(b) : at(t2), w };
	});
}

function combineArcs(a: Segment, b: Segment): Segment | undefined {
	if (a.type !== 'arc' || b.type !== 'arc') return undefined;
	if (!Number.isFinite(a.sweep) || !Number.isFinite(b.sweep) || a.sweep === 0 || b.sweep === 0) return undefined;
	if ((a.sweep > 0) !== (b.sweep > 0)) return undefined;
	const tol = Math.max(1e-6, Math.max(a.radius, b.radius) * 1e-6);
	if (Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) > tol) return undefined;
	if (Math.abs(a.radius - b.radius) > tol) return undefined;
	const diff = (((a.start + a.sweep - b.start) % tau) + tau) % tau;
	if (Math.min(diff, tau - diff) > 1e-5) return undefined;
	let sweep = a.sweep + b.sweep;
	if (Math.abs(sweep) > tau + 1e-5) return undefined;
	if (Math.abs(Math.abs(sweep) - tau) <= 1e-5) sweep = sweep > 0 ? tau : -tau;
	return { type: 'arc', center: a.center, radius: a.radius, start: a.start, sweep };
}

function mergeCircularArcs(segs: Segment[]): Segment[] {
	const merged: Segment[] = [];
	for (const seg of segs) {
		const prev = merged[merged.length - 1];
		const combined = prev ? combineArcs(prev, seg) : undefined;
		if (combined) merged[merged.length - 1] = combined;
		else merged.push(seg);
	}
	while (merged.length > 1) {
		const combined = combineArcs(merged[merged.length - 1], merged[0]);
		if (!combined) break;
		merged[0] = combined;
		merged.pop();
	}
	return merged;
}

function segmentPoint(segment: Segment, t: number): Coordinates {
	const s = 1 - t;
	switch (segment.type) {
		case 'line':
			return [segment.a[0] + (segment.b[0] - segment.a[0]) * t, segment.a[1] + (segment.b[1] - segment.a[1]) * t];
		case 'arc': {
			const angle = segment.start + segment.sweep * t;
			return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)];
		}
		case 'cubic': {
			const [a, b, c, d] = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
			const { p0, p1, p2, p3 } = segment;
			return [a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]];
		}
		case 'conic': {
			const [a, b, c] = [s * s, 2 * s * t * segment.w, t * t];
			const sum = a + b + c;
			return [(a * segment.a[0] + b * segment.apex[0] + c * segment.b[0]) / sum,
				(a * segment.a[1] + b * segment.apex[1] + c * segment.b[1]) / sum];
		}
	}
}

/** The point a fraction of the way along `segments`, each segment an equal share. */
function along(segments: readonly Segment[], fraction: number): Coordinates {
	const position = fraction * segments.length;
	const index = Math.min(segments.length - 1, Math.floor(position));
	return segmentPoint(segments[index], position - index);
}

/** Points along a curve as it runs, each with its position: segment index plus parameter. */
interface CurveRun {
	points: { at: Coordinates; position: number }[];
	length: number;
	closed: boolean;
}

function curveRun(curve: GeoCurve): CurveRun | undefined {
	const segments = geoCurveToSegments(curve);
	if (!segments.length) return undefined;
	const points: CurveRun['points'] = [];
	for (const [index, segment] of segments.entries()) {
		const steps = segment.type === 'arc' ? Math.max(16, Math.ceil(Math.abs(segment.sweep) / (tau / 256))) : 64;
		for (let i = 0; i <= steps; i++) points.push({ at: segmentPoint(segment, i / steps), position: index + i / steps });
	}
	const [first, last] = [points[0].at, points[points.length - 1].at];
	const size = Math.max(...points.map(({ at }) => Math.hypot(at[0] - first[0], at[1] - first[1])), 1e-9);
	return { points, length: segments.length, closed: Math.hypot(last[0] - first[0], last[1] - first[1]) <= size * 1e-7 };
}

/**
 * Whether a boundary piece runs the way its curve does (1), against it (-1), or no telling (0).
 * Two points inside the piece, rather than its ends, keep clear of the crossings that cut it.
 */
function pieceSense(curve: GeoCurve, piece: readonly Segment[], runs: Map<string, CurveRun | undefined>): number {
	if (!piece.length) return 0;
	const [a, b] = [along(piece, 0.3), along(piece, 0.5)];
	if (curve.type === 'segment') {
		return Math.sign((b[0] - a[0]) * (curve.p2.x - curve.p1.x) + (b[1] - a[1]) * (curve.p2.y - curve.p1.y));
	}
	if (!runs.has(curve.id)) runs.set(curve.id, curveRun(curve));
	const run = runs.get(curve.id);
	if (!run) return 0;
	const position = (p: Coordinates) => run.points.reduce((best, sample) => {
		const distance = Math.hypot(sample.at[0] - p[0], sample.at[1] - p[1]);
		return distance < best.distance ? { distance, position: sample.position } : best;
	}, { distance: Infinity, position: 0 }).position;
	let delta = position(b) - position(a);
	// A piece covers at most the whole curve, so a fifth of it never wraps past half of a closed one.
	if (run.closed && Math.abs(delta) > run.length / 2) delta = -delta;
	return Math.sign(delta);
}

function readLoop(
	commands: Float64Array,
	points: readonly Point2[],
	outer: boolean,
	curveIds: readonly string[],
	curveById: ReadonlyMap<string, GeoCurve>,
	runs: Map<string, CurveRun | undefined>,
): { loop: Loop; sides: string[] } {
	let offset = 1;
	let commandIndex = 0;
	const point = () => ({ x: commands[offset++], y: commands[offset++] });
	let from = point();
	const segs: Segment[] = [];
	const senses: [string, number][] = [];
	while (offset < commands.length) {
		const tag = commands[offset++];
		if (tag === 4) break;
		const curveId = curveIds[commandIndex++];
		const first = segs.length;
		readCommand();
		const curve = curveById.get(curveId);
		if (curveId) senses.push([curveId, curve ? pieceSense(curve, segs.slice(first), runs) : 0]);
	}
	const signedArea = points.reduce((area, a, i) => {
		const b = points[(i + 1) % points.length];
		return area + a.x * b.y - a.y * b.x;
	}, 0);
	// An outer ring runs counterclockwise and a hole clockwise, so the region lies left of every piece.
	const forward = (signedArea > 0) === outer;
	const oriented = forward ? segs : segs.reverse().map(reverse);
	const sides = senses.map(([id, sense]) => {
		const signed = forward ? sense : -sense;
		return signed > 0 ? `+${id}` : signed < 0 ? `-${id}` : id;
	});
	return { loop: { segs: mergeCircularArcs(oriented) }, sides };

	function readCommand(): void {
		const tag = commands[offset - 1];
		const curveId = curveIds[commandIndex - 1];
		if (tag === 1) {
			const to = point();
			segs.push({ type: 'line', a: coordinates(from), b: coordinates(to) });
			from = to;
		} else if (tag === 2) {
			const p1 = point();
			const p2 = point();
			const p3 = point();
			segs.push({ type: 'cubic', p0: coordinates(from), p1: coordinates(p1),
				p2: coordinates(p2), p3: coordinates(p3) });
			from = p3;
		} else if (tag === 3) {
			const rx = commands[offset++];
			const ry = commands[offset++];
			const rotation = commands[offset++];
			const large = commands[offset++] === 1;
			const clockwise = commands[offset++] === 1;
			const to = point();
			const source = curveById.get(curveId);
			if (Math.abs(rx - ry) <= 1e-8 && source && (source.type === 'circle' || source.type === 'arc')) {
				segs.push(arc(from, to, rx, clockwise, source));
			} else {
				segs.push(...ellipticalArc(from, to, rx, ry, rotation, large, clockwise));
			}
			from = to;
		} else {
			throw new Error('Unknown boundary command');
		}
	}
}

function ringBoundary(curveIds: readonly string[]): string {
	return [...new Set(curveIds)].sort().join(',');
}

function collectRegionSources(
	rings: readonly { curveIds: readonly string[] }[],
	curveById: ReadonlyMap<string, GeoCurve>,
): { sides: NamedSide[]; circularSides: NamedCircle[]; curveSides: NamedCurve[] } {
	const sides = new Map<string, NamedSide>();
	const circularSides = new Map<string, NamedCircle>();
	const curveSides = new Map<string, NamedCurve>();
	for (const ring of rings) {
		for (const id of ring.curveIds) {
			const curve = curveById.get(id);
			if (!curve) continue;
			if (curve.type === 'segment') {
				sides.set(id, { id, a: coordinates(curve.p1), b: coordinates(curve.p2) });
			} else if (curve.type === 'circle' || curve.type === 'arc') {
				circularSides.set(id, { id, center: coordinates(curve.center), radius: curve.radius });
			} else if (!curveSides.has(id)) {
				const segments = geoCurveToSegments(curve);
				if (segments.length) curveSides.set(id, { id, segments });
			}
		}
	}
	return { sides: [...sides.values()], circularSides: [...circularSides.values()], curveSides: [...curveSides.values()] };
}

interface TextContour {
	segments: TextContourSegment[];
	/** The contour as a polygon, and the area in it: positive where it runs counterclockwise. */
	polygon: Coordinates[];
	area: number;
}

function insidePolygon([x, y]: Coordinates, polygon: readonly Coordinates[]): boolean {
	let inside = false;
	for (const [i, a] of polygon.entries()) {
		const b = polygon[(i + 1) % polygon.length];
		if ((a[1] > y) !== (b[1] > y) && x < a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])) inside = !inside;
	}
	return inside;
}

/** The regions a glyph fills, each with its holes, as fonts fill: wherever the outlines wind round. */
function glyphRegions(contours: readonly TextContourSegment[][]): { outer: TextContour; holes: TextContour[] }[] {
	const measured = contours.map((segments): TextContour => {
		const polygon = segments.flatMap(segment => segment.type === 'line' ? [segment.a]
			: Array.from({ length: 8 }, (_, i) => segmentPoint(segment, i / 8)));
		const area = polygon.reduce((sum, a, i) => {
			const b = polygon[(i + 1) % polygon.length];
			return sum + (a[0] * b[1] - b[0] * a[1]) / 2;
		}, 0);
		return { segments, polygon, area };
	}).filter(({ area }) => Math.abs(area) > 1e-9).sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
	const regions: { outer: TextContour; holes: TextContour[] }[] = [];
	for (const [index, contour] of measured.entries()) {
		const around = measured.slice(0, index).filter(other => contour.polygon.every(point => insidePolygon(point, other.polygon)));
		const winding = around.reduce((sum, other) => sum + Math.sign(other.area), 0);
		const within = winding + Math.sign(contour.area);
		if (within && winding) continue;
		if (within) regions.push({ outer: contour, holes: [] });
		// The smallest region round a hole is the one it is in.
		else regions.findLast(region => around.includes(region.outer))?.holes.push(contour);
	}
	return regions;
}

function textRegions(text: SketchText, sketch: SketchDocument): Region[] {
	return (getTextContours(text, sketch) ?? []).flatMap(({ key, contours }) => {
		const names = new Map(contours.map((segments, index) => [segments, `${text.id}.${key}.${index}`]));
		return glyphRegions(contours).map(({ outer, holes }): Region => {
			const sides: NamedSide[] = [];
			const curveSides: NamedCurve[] = [];
			const loop = ({ segments, area }: TextContour, counterclockwise: boolean): Loop => {
				for (const [index, segment] of segments.entries()) {
					const id = `${names.get(segments)}.${index}`;
					if (segment.type === 'line') sides.push({ id, a: segment.a, b: segment.b });
					else curveSides.push({ id, segments: [segment] });
				}
				return { segs: (area > 0) === counterclockwise ? segments : segments.map(reverse).reverse() };
			};
			return {
				profile: { outer: loop(outer, true), holes: holes.map(hole => loop(hole, false)) },
				area: holes.reduce((sum, hole) => sum - Math.abs(hole.area), Math.abs(outer.area)),
				signature: 'text', text: text.id, sides,
				...(curveSides.length ? { curveSides } : {}),
			};
		});
	});
}

type FontStyle = Pick<SketchText, 'fontFamily' | 'bold' | 'italic'>;

const fontName = ({ fontFamily, bold, italic }: FontStyle) => [fontFamily, bold && 'Bold', italic && 'Italic'].filter(Boolean).join(' ');

/** Fonts that could not be loaded: asked for again once a sketch is opened or the page gets access to them. */
const unavailableFonts = new Set<string>();

function fontsToLoad(texts: Iterable<FontStyle>): FontStyle[] {
	return [...texts].filter(text => !getLoadedFont(text.fontFamily, text.bold, text.italic) && !unavailableFonts.has(fontName(text)));
}

async function loadFonts(fonts: readonly FontStyle[]): Promise<void> {
	await Promise.all(fonts.map(async font => {
		const loaded = await loadFontAsync(font.fontFamily, font.bold, font.italic).catch(() => null);
		if (!loaded) unavailableFonts.add(fontName(font));
	}));
}

/** Runs `use` once the fonts the snapshots' texts need are here: at once if they already are. */
function withFonts(snapshots: readonly unknown[], use: () => void): void {
	const fonts = fontsToLoad(snapshots.flatMap(snapshot => (snapshot as SketchSnapshot).texts ?? []));
	if (fonts.length) void loadFonts(fonts).then(use);
	else use();
}

function geoCurveToSegments(curve: GeoCurve): Segment[] {
	switch (curve.type) {
		case 'segment':
			return [{ type: 'line', a: coordinates(curve.p1), b: coordinates(curve.p2) }];
		case 'circle':
			return [{ type: 'arc', center: coordinates(curve.center), radius: curve.radius, start: 0, sweep: tau }];
		case 'arc': {
			const start = Math.atan2(curve.start.y - curve.center.y, curve.start.x - curve.center.x);
			const end = Math.atan2(curve.end.y - curve.center.y, curve.end.x - curve.center.x);
			let sweep = curve.clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
			if (Math.abs(sweep) < 1e-12) sweep = curve.clockwise ? -tau : tau;
			return [{ type: 'arc', center: coordinates(curve.center), radius: curve.radius, start, sweep }];
		}
		case 'ellipse':
		case 'elliptical_arc': {
			const cx = curve.center.x, cy = curve.center.y;
			const ux = curve.majorAxisPoint.x - cx, uy = curve.majorAxisPoint.y - cy;
			const vx = curve.minorAxisPoint.x - cx, vy = curve.minorAxisPoint.y - cy;
			const rx = Math.hypot(ux, uy), ry = Math.hypot(vx, vy);
			if (rx <= 1e-10 || ry <= 1e-10) return [];
			const ax = ux / rx, ay = uy / rx;
			const bx = vx / ry, by = vy / ry;
			const at = (t: number, scale = 1): Coordinates => {
				const c = scale * rx * Math.cos(t), s = scale * ry * Math.sin(t);
				return [cx + ax * c + bx * s, cy + ay * c + by * s];
			};
			let start = 0, sweep = tau;
			if (curve.type === 'elliptical_arc') {
				const param = (p: Point2) => {
					const dx = p.x - cx, dy = p.y - cy;
					return Math.atan2((dx * bx + dy * by) / ry, (dx * ax + dy * ay) / rx);
				};
				start = param(curve.start);
				const end = param(curve.end);
				sweep = curve.clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
				if (Math.abs(sweep) < 1e-12) sweep = curve.clockwise ? -tau : tau;
			}
			const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-8));
			return Array.from({ length: count }, (_, i): Segment => {
				const t1 = start + sweep * i / count;
				const t2 = start + sweep * (i + 1) / count;
				const w = Math.cos((t2 - t1) / 2);
				const a = curve.type === 'elliptical_arc' && i === 0 ? coordinates(curve.start) : at(t1);
				const b = curve.type === 'elliptical_arc' && i === count - 1 ? coordinates(curve.end) : at(t2);
				return { type: 'conic', a, apex: at((t1 + t2) / 2, 1 / w), b, w };
			});
		}
		case 'spline':
			return curve.bezierSegments.map(([p0, p1, p2, p3]): Segment => ({
				type: 'cubic',
				p0: coordinates(p0),
				p1: coordinates(p1),
				p2: coordinates(p2),
				p3: coordinates(p3),
			}));
	}
}

function sketchDrawing(sketch: SketchDocument, curves: GeoCurve[]): SketchDrawing {
	const used = new Set([...sketch.getCurvePrimitives()].flatMap(primitive => primitive.getPointIds(sketch)));
	const freePoints = [...sketch.points.values()]
		.filter(point => !used.has(point.id) && Number.isFinite(point.x) && Number.isFinite(point.y));
	const paths = curves.flatMap(curve => {
		if (!isQueryableCurve(curve)) return [];
		const construction = Boolean(curve.isConstruction);
		const segments = geoCurveToSegments(curve);
		if (curve.type === 'segment') {
			return [{ id: curve.id, lineId: curve.id, construction, segments, points: [coordinates(curve.p1), coordinates(curve.p2)] }];
		}
		const range = curve.type === 'circle' || curve.type === 'ellipse' ? tau : 1;
		const count = curve.type === 'spline' ? 20 * curve.bezierSegments.length : 64;
		if (!count) return [];
		const parameters = Array.from({ length: count + 1 }, (_, i) => i * range / count);
		return [{ id: curve.id, construction, segments, points: pointsAtCurveParameters(curve, parameters).map(coordinates) }];
	});
	return { paths, points: freePoints.map(coordinates), pointIds: freePoints.map(point => point.id) };
}

export function withParameters(snapshot: SketchSnapshot, values: Map<string, number>): SketchSnapshot {
	return { ...snapshot, parameters: [...values].map(([name, value]) => ({
		id: name, name, value, expression: String(value),
	})) };
}

export function sketchState(sketch: SketchDocument, projected: GeoCurve[] = []): SketchState {
	const authored = getAllGeoCurves(sketch);
	const local = authored.filter(curve => !curve.isConstruction);
	const solid = projected.filter(curve => !curve.isConstruction);
	const curves = [...local, ...solid];
	const curveById = new Map(curves.map(curve => [curve.id, curve]));
	const regions: SketchState['regions'] = [];
	let skippedRegions = 0;
	const runs = new Map<string, CurveRun | undefined>();
	for (const region of getGeometryKernel().findRegions(curves)) {
		try {
			const rings = region.rings.map(({ commands, points, curveIds }, i) =>
				readLoop(commands, points, i === 0, curveIds, curveById, runs));
			const [outer, ...holes] = rings.map(ring => ring.loop);
			const types = (loop: Loop) => loop.segs.map(segment => segment.type).sort().join(',');
			const signature = [types(outer), ...holes.map(types).sort()].join('|');
			const boundary = [
				ringBoundary(region.rings[0].curveIds),
				...region.rings.slice(1).map(ring => ringBoundary(ring.curveIds)).sort(),
			].join('|');
			const orientedBoundary = [
				ringBoundary(rings[0].sides),
				...rings.slice(1).map(ring => ringBoundary(ring.sides)).sort(),
			].join('|');
			const { sides, circularSides, curveSides } = collectRegionSources(region.rings, curveById);
			regions.push({
				profile: { outer, holes },
				area: region.area,
				signature,
				...(boundary ? { boundary } : {}),
				...(orientedBoundary.replaceAll('|', '') ? { orientedBoundary } : {}),
				sides,
				...(circularSides.length ? { circularSides } : {}),
				...(curveSides.length ? { curveSides } : {}),
			});
		} catch {
			skippedRegions++;
		}
	}
	const drawn = solid.length && local.length ? getGeometryKernel().findRegions(local).map(region => region.area) : [];
	const priority = (area: number) => Number(drawn.some(value => Math.abs(value - area) < 1e-5));
	regions.sort((a, b) => priority(b.area) - priority(a.area) || b.area - a.area);
	for (const text of sketch.texts.values()) regions.push(...textRegions(text, sketch));
	const missingFonts = [...new Set([...sketch.texts.values()]
		.filter(text => text.text.trim() && !getLoadedFont(text.fontFamily, text.bold, text.italic)).map(fontName))];
	const hasProjectionConstraints = [...sketch.constraints.values()].some(c =>
		c.entityIds.some(isFixedReferenceId));
	const snapshot = sketch.takeSnapshot();
	delete snapshot.parameters;
	const hasExpressions = snapshot.constraints.some(constraint =>
		SKETCH_EXPRESSION_FIELDS.some(key => typeof (constraint as unknown as Record<string, unknown>)[key] === 'string'));
	const status = sketch.lastSolverResult?.status;
	const parameterSolveError = hasExpressions && !hasProjectionConstraints && (status === 'OVER_CONSTRAINED' || status === 'MAX_ITERATIONS')
		? 'The sketch constraints conflict after evaluating the parameter expressions.' : undefined;
	return { snapshot, drawing: sketchDrawing(sketch, authored), regions, skippedRegions,
		...(missingFonts.length ? { missingFonts } : {}), hasProjectionConstraints, parameterSolveError, projectionError: projectionConstraintError(sketch) };
}

/** The external references whose source is no longer in the model. */
function missingExternalReferences(sketch: SketchDocument): string[] {
	if (!sketch.externalReferences.size) return [];
	const present = new Set([...sketch.points.references.keys()].map(id => sketch.getExternalReference(id)?.id));
	return [...sketch.externalReferences.keys()].filter(id => !present.has(id));
}

function projectionConstraintError(sketch: SketchDocument): string | undefined {
	const lost = missingExternalReferences(sketch);
	if (lost.length) return `${MISSING_REFERENCES} (${lost.join(', ')}). Edit the sketch to remove it.`;
	const constraints = [...sketch.constraints.values()]
		.filter(c => c.entityIds.some(isFixedReferenceId));
	const missing = constraints.filter(c => sketch.hasMissingFixedReference(c));
	if (missing.length) {
		return `Projected targets are missing. Remove or replace the affected constraints (${missing.map(c => c.id).join(', ')}).`;
	}
	const status = sketch.lastSolverResult?.status;
	if (constraints.length && (status === 'OVER_CONSTRAINED' || status === 'MAX_ITERATIONS')) {
		return 'The sketch constraints conflict after updating the projected geometry.';
	}
}

export function reportGridVisibility(visible: boolean): void {
	if (parent === window) return;
	const event: EditorEvent = { type: 'sketcher:grid', visible };
	parent.postMessage(event, location.origin);
}

/** Lets the model under the sketch answer what the Project tool points at. */
export const projectionHost: ProjectionHost = {
	hover(client) {
		const event: EditorEvent = { type: 'sketcher:project-hover', client: client && coordinates(client) };
		parent.postMessage(event, location.origin);
	},
	pick(client, construction) {
		const event: EditorEvent = { type: 'sketcher:project-pick', client: coordinates(client), construction };
		parent.postMessage(event, location.origin);
	},
};

export function connectMirCAD({
	sketch, fit, setSketchName, canvas: svg, viewport, redraw, setGridVisible, setReferenceGeometry,
	setProjectionCandidate, showToast,
}: SketcherApp): void {
	if (parent === window) return;
	const send = (data: EditorEvent) => parent.postMessage(data, location.origin);
	document.documentElement.classList.add('mircad-sketcher');
	document.title = 'MirCAD';
	document.querySelector('.brand-title')!.textContent = 'MirCAD';
	const brandIcon = document.querySelector<HTMLImageElement>('.brand-icon')!;
	brandIcon.classList.add('mircad-brand-icon');
	brandIcon.src = new URL(`${import.meta.env.BASE_URL}mircad.svg`, document.baseURI).href;

	const headerActions = document.querySelector('.header-actions')!;
	const finishSketch = () => {
		if (timer) {
			clearTimeout(timer);
			timer = 0;
			publish(false, true);
		}
		const wasRestoring = restoring;
		restoring = true;
		try {
			sketch.clearSelection();
		} finally {
			restoring = wasRestoring;
		}
		redraw();
		send({ type: 'sketcher:show-model' });
	};
	const finishDivider = document.createElement('div');
	finishDivider.className = 'header-divider';
	const finishButton = document.createElement('button');
	finishButton.id = 'finish-sketch';
	finishButton.className = 'btn-header primary mircad-finish-btn';
	finishButton.type = 'button';
	finishButton.title = 'Finish sketch and return to Model';
	finishButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Finish Sketch';
	finishButton.onclick = finishSketch;
	document.querySelector('.header-start')!.append(finishDivider, finishButton);
	const github = headerActions.querySelector<HTMLAnchorElement>('a[aria-label="GitHub"]')!;
	github.href = 'https://github.com/damir3/MirCAD';
	const version = window.frameElement?.ownerDocument.querySelector<HTMLAnchorElement>('a.mircad-version');
	if (version) {
		const copy = version.cloneNode(true) as HTMLAnchorElement;
		// The address is relative to the page of the editor, not to this one.
		copy.href = version.href;
		headerActions.append(copy);
	}
	onThemeChange(theme => send({ type: 'sketcher:theme', themeId: theme.id }));
	let timer = 0;
	let restoring = false;
	let session: number | undefined;
	function showParameters(event: Event): void {
		event.preventDefault();
		event.stopImmediatePropagation();
		if (session === undefined) return;
		if (timer) {
			clearTimeout(timer);
			timer = 0;
			publish(false, true);
		}
		send({ type: 'sketcher:show-parameters', session });
	}
	document.getElementById('btn-parameters')!.addEventListener('click', showParameters, { capture: true });
	window.addEventListener('keydown', event => {
		if (event.code === 'KeyP' && (event.metaKey || event.ctrlKey)) showParameters(event);
	}, { capture: true });
	let lastView: SketchViewport | undefined;
	let fitFrame = 0;
	function scheduleFit(): void {
		cancelAnimationFrame(fitFrame);
		fitFrame = requestAnimationFrame(() => {
			fitFrame = 0;
			fit();
		});
	}
	function publishView(): void {
		const { x, y, width, height } = svg.getBoundingClientRect();
		if (session === undefined || !width || !height) {
			lastView = undefined;
			return;
		}
		const { panX, panY, zoom } = viewport;
		const rect = { x, y, width, height };
		const viewBox = { x: -panX / zoom, y: -panY / zoom, width: width / zoom, height: height / zoom };
		if (lastView?.session === session && x === lastView.rect.x && y === lastView.rect.y
			&& width === lastView.rect.width && height === lastView.rect.height
			&& viewBox.x === lastView.viewBox.x && viewBox.y === lastView.viewBox.y
			&& viewBox.width === lastView.viewBox.width && viewBox.height === lastView.viewBox.height) return;
		lastView = { session, rect, viewBox };
		// Notify the underlay before the browser paints the new SVG frame.
		window.frameElement?.dispatchEvent(new CustomEvent<SketchViewport>('sketcher:view', { detail: lastView }));
	}
	// The sketcher redraws its origin axes whenever its pixel-space viewport changes.
	new MutationObserver(publishView).observe(svg.querySelector('.origin-axis-layer')!, { childList: true });
	new ResizeObserver(publishView).observe(svg);
	window.addEventListener('resize', publishView);
	let boundary: ProjectedEdge[] = [];
	let constructionEdges: string[] = [];
	// Projections by source: undo brings a reference back before the host projects it again.
	let referenceEdges = new Map<string, ProjectedEdge>();
	const sourceKey = (source: unknown) => JSON.stringify(source);
	function currentReferences(): ProjectedEdge[] {
		return [...sketch.externalReferences.values()].flatMap(({ id, source, construction }) => {
			const edge = referenceEdges.get(sourceKey(source));
			return edge ? [{ ...edge, key: id, reference: true as const, construction }] : [];
		});
	}
	let geometry = projectionGeometry([], []);
	function applyGeometry(): void {
		geometry = projectionGeometry([...boundary, ...currentReferences()], constructionEdges);
		sketch.setFixedReferences(geometry.primitives);
		setReferenceGeometry(geometry);
	}
	sketch.onExternalReferencesChange = applyGeometry;

	const missingNotice = document.createElement('div');
	missingNotice.className = 'mircad-missing-references';
	missingNotice.hidden = true;
	missingNotice.setAttribute('role', 'status');
	const missingText = document.createElement('span');
	const removeMissing = document.createElement('button');
	removeMissing.type = 'button';
	removeMissing.textContent = 'Remove';
	removeMissing.onclick = () => {
		sketch.beginTransaction();
		for (const id of missingExternalReferences(sketch)) sketch.removeExternalReference(id);
		sketch.commitTransaction(false);
		redraw();
	};
	missingNotice.append(missingText, removeMissing);

	const sectionNotice = missingNotice.cloneNode() as HTMLDivElement;
	const sectionText = document.createElement('span');
	const noticeButton = (label: string, title: string, onclick: () => void) => {
		const button = document.createElement('button');
		Object.assign(button, { type: 'button', textContent: label, title, onclick });
		return button;
	};
	let lostCurves: string[] = [];
	const updateSection = noticeButton('Update', 'Cut the mesh again and keep the dimensions', () => {
		if (session !== undefined) send({ type: 'sketcher:update-section', session, keep: false });
	});
	const keepCurves = noticeButton('Keep', 'Leave the curves as they are', () => {
		if (session !== undefined) send({ type: 'sketcher:update-section', session, keep: true });
	});
	const removeCurves = noticeButton('Remove', 'Remove the curves and the constraints on them', () => {
		sketch.beginTransaction();
		for (const id of lostCurves) sketch.removeExternalReference(id);
		sketch.commitTransaction(false);
		redraw();
	});
	sectionNotice.append(sectionText, updateSection, keepCurves, removeCurves);

	const notices = document.createElement('div');
	notices.className = 'mircad-notices';
	notices.append(missingNotice, sectionNotice);
	svg.parentElement!.append(notices);

	const sliceButton = document.createElement('button');
	Object.assign(sliceButton, { id: 'mircad-slice', type: 'button', className: 'btn-header btn-icon', hidden: true });
	sliceButton.setAttribute('aria-label', 'Slice Mesh');
	sliceButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13v5l8 4 8-4v-5"/><path d="m4 13 8-4 8 4-8 4z" fill="currentColor" fill-opacity=".25"/><path d="M12 17v5"/><path d="m4 7 8-4 8 4" stroke-dasharray="2 3"/></svg>';
	function showSlice(slice: boolean): void {
		sliceButton.classList.toggle('active', slice);
		sliceButton.setAttribute('aria-pressed', String(slice));
		sliceButton.title = slice ? 'Show the whole mesh' : 'Slice Mesh: hide what is above the sketch';
	}
	sliceButton.onclick = () => {
		const slice = !sliceButton.classList.contains('active');
		showSlice(slice);
		send({ type: 'sketcher:slice', slice });
	};
	showSlice(false);
	document.getElementById('btn-snap-header')!.before(sliceButton);

	function showSectionState({ available, slice, outdated, lost }: Extract<EditorRequest, { type: 'mircad:section' }>): void {
		sliceButton.hidden = !available;
		showSlice(slice);
		lostCurves = lost;
		// What an update did not find is asked about; anything else that is old can still be updated.
		const missing = lost.length > 0 && lost.length === outdated;
		sectionNotice.hidden = !outdated;
		sectionText.textContent = !missing ? 'Section is out of date.'
			: lost.length === 1 ? '1 curve is not in the new section.' : `${lost.length} curves are not in the new section.`;
		updateSection.hidden = missing;
		keepCurves.hidden = removeCurves.hidden = !missing;
	}
	let projected = false;
	function updateMissingNotice(): void {
		const count = projected ? missingExternalReferences(sketch).length : 0;
		missingNotice.hidden = !count;
		missingText.textContent = count === 1 ? '1 projected item is missing from the model.' : `${count} projected items are missing from the model.`;
	}

	function solveReferences(): void {
		applyGeometry();
		const wasRestoring = restoring;
		restoring = true;
		try {
			sketch.solve();
		} finally {
			restoring = wasRestoring;
		}
		redraw();
		updateMissingNotice();
	}

	/** A state held back until the fonts of the sketch are here. */
	let held: { session: number; replaced: boolean; edited: boolean; parametersApplied: boolean } | undefined;
	function publish(replaced: boolean, edited = false, parametersApplied = false): void {
		if (session === undefined) return;
		const waiting = held?.session === session ? held : undefined;
		if (waiting) {
			waiting.replaced ||= replaced;
			waiting.edited ||= edited;
			waiting.parametersApplied ||= parametersApplied;
			return;
		}
		const fonts = fontsToLoad(sketch.texts.values());
		if (fonts.length) {
			const state = held = { session, replaced, edited, parametersApplied };
			void loadFonts(fonts).then(() => {
				if (held !== state) return;
				held = undefined;
				if (session === state.session) publish(state.replaced, state.edited, state.parametersApplied);
			});
			return;
		}
		try {
			const state = sketchState(sketch, geometry.curves);
			send({ type: 'sketcher:state', session, state, replaced, edited, parametersApplied });
		} catch (error) {
			send({ type: 'sketcher:error', message: String(error) });
		}
	}
	sketch.onChange(() => {
		if (restoring) return;
		updateMissingNotice();
		clearTimeout(timer);
		timer = window.setTimeout(() => { timer = 0; publish(false, true); }, 130);
	});
	setOnFontLoaded(() => {
		redraw();
		// A font of this sketch that was missing may be the one that has just been opened from a file.
		const found = [...sketch.texts.values()].filter(text => unavailableFonts.has(fontName(text))
			&& getLoadedFont(text.fontFamily, text.bold, text.italic));
		for (const text of found) unavailableFonts.delete(fontName(text));
		if (found.length) publish(false, true);
	});
	window.addEventListener('message', (event: MessageEvent<EditorRequest>) => {
		if (event.origin !== location.origin || event.source !== parent) return;
		const request = event.data;
		if (request?.type === 'mircad:projection') {
			if (session === request.session) {
				const edited = Boolean(timer);
				clearTimeout(timer);
				timer = 0;
				const edges = request.supported ? request.edges : [];
				boundary = edges.filter(edge => !edge.reference);
				const references = new Map(edges.flatMap(edge => edge.reference ? [[edge.key, edge] as const] : []));
				for (const { id, source } of request.references ?? []) {
					const edge = references.get(id);
					if (edge) referenceEdges.set(sourceKey(source), edge);
					else referenceEdges.delete(sourceKey(source));
				}
				projected = !request.error;
				if (request.copy && boundary.length) {
					restoring = true;
					try {
						copyProjection(sketch, boundary);
						sketch.clearHistory();
					} finally {
						restoring = false;
					}
				}
				constructionEdges = request.constructionEdges;
				solveReferences();
				if (edges.length && !request.keepView) scheduleFit();
				publish(false, edited || Boolean(request.copy && boundary.length));
				if (request.error) send({ type: 'sketcher:error', message: request.error });
			}
			return;
		}
		if (request?.type === 'mircad:reference-hover') {
			setProjectionCandidate(request.points.map(([x, y]) => ({ x, y })));
			return;
		}
		if (request?.type === 'mircad:reference-rejected') {
			showToast(request.message);
			return;
		}
		if (request?.type === 'mircad:add-references') {
			if (session !== request.session) return;
			const known = new Set([...sketch.externalReferences.values()].map(({ source }) => sourceKey(source)));
			const added = request.references.filter(({ source }) => !known.has(sourceKey(source)));
			if (!added.length) return;
			for (const { source, edge } of added) referenceEdges.set(sourceKey(source), edge);
			sketch.beginTransaction();
			for (const { source } of added) sketch.addExternalReference(source, request.construction);
			sketch.commitTransaction(false);
			redraw();
			return;
		}
		if (request?.type === 'mircad:replace-references') {
			if (session !== request.session) return;
			sketch.beginTransaction();
			for (const { id, source, edge } of request.references) {
				const reference = sketch.externalReferences.get(id);
				if (!reference) continue;
				referenceEdges.set(sourceKey(source), edge);
				sketch.externalReferences.set(id, { ...reference, source });
			}
			applyGeometry();
			sketch.solve();
			sketch.commitTransaction(false);
			redraw();
			return;
		}
		if (request?.type === 'mircad:section') {
			if (session === request.session) showSectionState(request);
			return;
		}
		if (request?.type === 'mircad:resolve-projection') {
			withFonts([request.snapshot], () => {
				try {
					const projected = projectionGeometry(request.edges, request.constructionEdges);
					const snapshot = withParameters(request.snapshot as SketchSnapshot, request.parameters);
					const reattached = request.reattach && reattachSketchReferences(snapshot, request.links, request.edges, projected);
					const solved = solveLinkedSketch(reattached ? reattached.snapshot : snapshot,
						reattached ? reattached.links : request.links, request.edges, projected);
					const state = sketchState(solved, projected.curves);
					if (state.projectionError) throw new Error(state.projectionError);
					const reattachment = reattached ? { links: reattached.links, missingReferences: reattached.missingReferences } : undefined;
					send({ type: 'sketcher:projection-solved', request: request.request, state, reattachment });
				} catch (error) {
					send({ type: 'sketcher:projection-error', request: request.request,
						message: error instanceof Error ? error.message : String(error) });
				}
			});
			return;
		}
		if (request?.type === 'mircad:resolve') {
			withFonts(request.sketches.map(({ snapshot }) => snapshot), () => {
				try {
					const sketches = request.sketches.map(({ id, snapshot }) => {
						const document = new SketchDocument();
						document.restoreSnapshot(withParameters(snapshot as SketchSnapshot, request.parameters));
						return { id, state: sketchState(document) };
					});
					send({ type: 'sketcher:resolved', request: request.request, sketches });
				} catch (error) {
					send({ type: 'sketcher:resolve-error', request: request.request, message: String(error) });
				}
			});
			return;
		}
		if (request?.type === 'mircad:build-sketch') {
			withFonts(request.snapshot ? [request.snapshot] : [], () => {
				try {
					const { sketch: built, projected, report } = buildSketch(request);
					const state = sketchState(built, projected);
					const problem = state.projectionError ?? state.parameterSolveError;
					if (problem) throw new Error(problem);
					send({ type: 'sketcher:sketch-built', request: request.request, state, report });
				} catch (error) {
					send({ type: 'sketcher:build-error', request: request.request, message: error instanceof Error ? error.message : String(error) });
				}
			});
			return;
		}
		if (request?.type === 'mircad:retry-fonts') {
			unavailableFonts.clear();
			return;
		}
		if (request?.type === 'mircad:name') {
			setSketchName(request.name);
			return;
		}
		if (request?.type === 'mircad:theme') {
			const theme = findTheme(request.themeId);
			if (theme && theme !== getTheme()) setTheme(theme, false);
			return;
		}
		if (request?.type === 'mircad:grid') {
			setGridVisible(request.visible);
			return;
		}
		if (request?.type === 'mircad:fit') {
			cancelAnimationFrame(fitFrame);
			fitFrame = 0;
			const targetSession = request.session;
			const targetRequest = request.request;
			const runFit = (remainingAttempts: number) => {
				if (targetSession !== undefined && targetSession !== session) return;
				const rect = svg.getBoundingClientRect();
				if ((!rect.width || !rect.height) && remainingAttempts > 0) {
					fitFrame = requestAnimationFrame(() => {
						fitFrame = 0;
						runFit(remainingAttempts - 1);
					});
					return;
				}
				if (rect.width > 0 && rect.height > 0) viewport.resize(rect.width, rect.height);
				fit();
				lastView = undefined;
				publishView();
				if (targetRequest !== undefined && session !== undefined) {
					send({ type: 'sketcher:fitted', request: targetRequest, session, viewport: lastView });
				}
			};
			runFit(2);
			return;
		}
		if (request?.type === 'mircad:parameters') {
			if (session !== request.session) return;
			clearTimeout(timer);
			timer = 0;
			restoring = true;
			try {
				sketch.restoreSnapshot(withParameters(request.snapshot as SketchSnapshot, request.parameters));
				sketch.clearHistory();
				redraw();
				publish(false, false, true);
			} catch (error) {
				send({ type: 'sketcher:error', message: String(error) });
			} finally {
				restoring = false;
			}
			return;
		}
		if (request?.type !== 'mircad:restore' && request?.type !== 'mircad:reset') return;
		const previous = sketch.takeSnapshot();
		const previousSession = session;
		const previousGeometry = { boundary, constructionEdges, referenceEdges, projected };
		boundary = [];
		constructionEdges = [];
		referenceEdges = new Map();
		projected = false;
		clearTimeout(timer);
		timer = 0;
		restoring = true;
		try {
			sketch.setFixedReferences([]);
			if (request.type === 'mircad:restore') {
				sketch.restoreSnapshot(withParameters(request.snapshot as SketchSnapshot, request.parameters));
			} else {
				sketch.restoreSnapshot(withParameters({ points: [], lines: [], circles: [], arcs: [],
					ellipses: [], ellipticalArcs: [], splines: [], constraints: [], idCounter: 0 }, request.parameters));
			}
			sketch.clearHistory();
			session = request.session;
			unavailableFonts.clear();
			solveReferences();
			publish(true);
			scheduleFit();
		} catch (error) {
			({ boundary, constructionEdges, referenceEdges, projected } = previousGeometry);
			applyGeometry();
			sketch.restoreSnapshot(previous);
			session = previousSession;
			send({ type: 'sketcher:error', message: String(error) });
		} finally {
			restoring = false;
		}
	});
	send({ type: 'sketcher:ready', curves: true });
}
