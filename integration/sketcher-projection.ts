import { Vec2 } from './math/vector';
import type { GeoCurve } from './math/intersection';
import type { SketchSnapshot } from './model/history';
import { SketchDocument, FIXED_REFERENCE_PREFIX, isFixedReferenceId } from './model/sketch';
import { SketchArc, SketchCircle, SketchLine, SketchPoint, SketchSpline, type ISketchPrimitive } from './model/types';
import type { SnapReferences } from './canvas/snapping';
import { RadiusConstraint } from './solver/constraints/radius';
import { ArcEndpointsConstraint } from './solver/constraints/arcEndpoints';
import { createControlSplineHandleLines } from './model/splineOperations';
import type { Coordinates, FaceKey, PointLink, ProjectedEdge, ProjectedLine } from './mircad-protocol';

const sameFace = (a: FaceKey, b: FaceKey) => a.feature === b.feature && a.role === b.role;

function findLine(edges: ProjectedEdge[], reference: FaceKey): ProjectedLine | undefined {
	return edges.map(edge => edge.line).find(line => line && sameFace(line.neighbour, reference)) ?? undefined;
}

function edgeFrame(line: ProjectedLine): { length: number; x: number; y: number } {
	const dx = line.b[0] - line.a[0], dy = line.b[1] - line.a[1];
	const length = Math.hypot(dx, dy);
	return { length, x: dx / length, y: dy / length };
}

export function reattachSketchReferences(
	snapshot: SketchSnapshot,
	links: PointLink[],
	edges: ProjectedEdge[],
	projected: ProjectionGeometry,
) {
	const available = new Set(projected.primitives.map(primitive => primitive.id));
	const missingReferences: string[] = [];
	const keys = new Set(edges.map(edge => edge.key));
	const externalReferences = snapshot.externalReferences?.filter(({ id }) => {
		if (keys.has(id)) return true;
		missingReferences.push(`Projected geometry (${id})`);
		return false;
	});
	const constraints = snapshot.constraints.filter(constraint => {
		if (!constraint.entityIds.some(id => isFixedReferenceId(id) && !available.has(id))) return true;
		missingReferences.push(`${constraint.name} (${constraint.id})`);
		return false;
	});
	const detachedPoints = new Map<string, boolean>();
	const retainedLinks = links.filter(link => {
		const line = findLine(edges, link.edge);
		if (line && link.along <= edgeFrame(line).length + 1e-6) return true;
		detachedPoints.set(link.point, link.wasFixed);
		missingReferences.push(`Projected edge link (${link.point})`);
		return false;
	});
	const points = snapshot.points.map(point => {
		const fixed = detachedPoints.get(point.id);
		return fixed === undefined ? point : { ...point, fixed };
	});
	return { snapshot: { ...snapshot, constraints, points, ...(externalReferences && { externalReferences }) }, links: retainedLinks, missingReferences };
}

export function solveLinkedSketch(
	snapshot: SketchSnapshot,
	links: PointLink[],
	edges: ProjectedEdge[],
	projected: ProjectionGeometry,
): SketchDocument {
	const positions = new Map<string, Coordinates>();
	for (const link of links) {
		if (!snapshot.points.some(point => point.id === link.point)) throw new Error(`Linked point ${link.point} is missing.`);
		const line = findLine(edges, link.edge);
		if (!line) throw new Error(`Projected edge for ${link.point} from the saved link is missing.`);
		const { length, x, y } = edgeFrame(line);
		if (link.along > length + 1e-6) throw new Error(`Linked point ${link.point} is beyond the projected edge.`);
		positions.set(link.point, [line.a[0] + x * link.along - y * link.offset, line.a[1] + y * link.along + x * link.offset]);
	}
	const document = new SketchDocument();
	document.setFixedReferences(projected.primitives);
	document.restoreSnapshot({ ...snapshot, points: snapshot.points.map(point => {
		const position = positions.get(point.id);
		return position ? { ...point, x: position[0], y: position[1], fixed: true } : point;
	}) });
	const status = document.lastSolverResult?.status;
	if (status === 'OVER_CONSTRAINED' || status === 'MAX_ITERATIONS') {
		throw new Error('The sketch constraints conflict after updating the projected geometry.');
	}
	return document;
}

type Cubic = Extract<ProjectedEdge['segments'][number], { type: 'cubic' }>;

const allCubic = (segments: ProjectedEdge['segments']): segments is Cubic[] => segments.every(segment => segment.type === 'cubic');

/** The spans of a reference curve, which is one spline in the sketch however many spans it takes. */
function referenceSpans(edge: ProjectedEdge): Cubic[] | undefined {
	return edge.reference && edge.segments.length > 1 && allCubic(edge.segments) ? edge.segments : undefined;
}

/** Knots of a clamped cubic B-spline through all the Bézier points of its spans. */
function bezierKnots(spans: number): number[] {
	return [0, ...Array.from({ length: spans + 1 }, (_, i) => [i / spans, i / spans, i / spans]).flat(), 1];
}

function projectionCurves(edges: readonly ProjectedEdge[], construction: readonly string[]): GeoCurve[] {
	const disabled = new Set(construction);
	const point = ([x, y]: Coordinates) => new Vec2(x, y);
	const spline = (id: string, isConstruction: boolean, spans: readonly Cubic[]): GeoCurve => {
		const bezierSegments = spans.map(({ p0, p1, p2, p3 }): [Vec2, Vec2, Vec2, Vec2] => [point(p0), point(p1), point(p2), point(p3)]);
		const control = bezierSegments.flatMap((span, i) => i ? span.slice(1) : span);
		return { type: 'spline', id, isConstruction, splineType: 'control',
			points: control, pointIds: control.map((_, i) => `${id}:${i}`), bezierSegments };
	};
	const curveOf = (edge: ProjectedEdge, segment: ProjectedEdge['segments'][number], index: number): GeoCurve => {
		const id = `projection:${edge.key}:${index}`;
		const isConstruction = edge.construction ?? disabled.has(edge.key);
		switch (segment.type) {
			case 'line':
				return { type: 'segment', id, isConstruction, p1: point(segment.a), p2: point(segment.b) };
			case 'arc': {
				const center = point(segment.center);
				const { radius, start, sweep } = segment;
				const centerId = `${id}:center`;
				if (Math.abs(sweep) >= 2 * Math.PI - 1e-8) {
					return { type: 'circle', id, isConstruction, center, centerId, radius };
				}
				const at = (angle: number) => new Vec2(center.x + radius * Math.cos(angle), center.y + radius * Math.sin(angle));
				return { type: 'arc', id, isConstruction, center, centerId, radius,
					start: at(start), end: at(start + sweep), startPointId: `${id}:a`, endPointId: `${id}:b`, clockwise: sweep < 0 };
			}
			case 'cubic':
				return spline(id, isConstruction, [segment]);
		}
	};
	return edges.flatMap(edge => {
		const spans = referenceSpans(edge);
		return spans ? [spline(`projection:${edge.key}:0`, edge.construction ?? false, spans)]
			: edge.segments.map((segment, index) => curveOf(edge, segment, index));
	});
}

export interface ProjectionGeometry extends SnapReferences {
	curves: GeoCurve[];
	primitives: ISketchPrimitive[];
	edgeCurves: Map<string, string[]>;
}

export function projectionGeometry(edges: readonly ProjectedEdge[], construction: readonly string[]): ProjectionGeometry {
	const curves = projectionCurves(edges, construction);
	const primitives: ISketchPrimitive[] = [];
	function fixedPoint(id: string, { x, y }: Vec2): SketchPoint {
		const point = Object.freeze(new SketchPoint({ id, x, y, fixed: true }));
		primitives.push(point);
		return point;
	}

	// A vertex keeps its ID when its incident named edges move during a rebuild.
	const positionKey = (x: number, y: number) => `${Math.round(x * 1e8)},${Math.round(y * 1e8)}`;
	const isArcSeam = (edge: ProjectedEdge, [a, b]: readonly Coordinates[]) => edge.segments.length > 0
		&& edge.segments.every(segment => segment.type === 'arc') && positionKey(...a) === positionKey(...b);
	const visiblePositions = new Set<string>();
	const joints = new Map<string, { position: Vec2; incidents: Map<string, number> }>();
	for (const edge of edges) {
		if (edge.reference) continue;
		const endpoints = edge.line ? [edge.line.a, edge.line.b] : edge.vertices;
		// Keep circle seams addressable by saved constraints, but hide them from rendering and snapping.
		const seam = isArcSeam(edge, endpoints);
		endpoints.forEach(([x, y], index) => {
			const coordinates = positionKey(x, y);
			if (!seam) visiblePositions.add(coordinates);
			let joint = joints.get(coordinates);
			if (!joint) {
				joint = { position: new Vec2(x, y), incidents: new Map() };
				joints.set(coordinates, joint);
			}
			joint.incidents.set(edge.key, index);
		});
	}
	const jointNames = [...joints.values()].map(({ position, incidents }) => {
		const keys = [...incidents.keys()].sort();
		const name = `${FIXED_REFERENCE_PREFIX}vertex:${keys.map(encodeURIComponent).join('|')}`;
		return { name, position, end: incidents.get(keys[0])! };
	});
	const countNames = new Map<string, number>();
	for (const { name } of jointNames) countNames.set(name, (countNames.get(name) ?? 0) + 1);
	const vertices = jointNames.map(({ name, position, end }) =>
		fixedPoint(countNames.get(name) === 1 ? name : `${name}:${end}`, position))
		.filter(point => visiblePositions.has(positionKey(point.x, point.y)));

	// A reference names its ends after itself: the geometry it meets does not depend on the reference.
	for (const edge of edges) {
		if (!edge.reference || isArcSeam(edge, edge.vertices)) continue;
		const [a, b] = edge.vertices;
		const closed = positionKey(...a) === positionKey(...b);
		for (const [end, position] of closed ? [['start', a] as const] : [['start', a] as const, ['end', b] as const]) {
			const point = fixedPoint(`${FIXED_REFERENCE_PREFIX}${edge.key}:${end}`, new Vec2(...position));
			if (visiblePositions.has(positionKey(...position))) continue;
			visiblePositions.add(positionKey(...position));
			vertices.push(point);
		}
	}

	// Keep each curve's fixed center for constraints, but show only one snap target per position.
	function fixedCenter(curve: Extract<GeoCurve, { type: 'circle' | 'arc' }>): string {
		const center = fixedPoint(curve.centerId, curve.center);
		const key = positionKey(center.x, center.y);
		if (!visiblePositions.has(key)) {
			visiblePositions.add(key);
			vertices.push(center);
		}
		return center.id;
	}

	const edgeCurves = new Map<string, string[]>();
	let curveIndex = 0;
	for (const edge of edges) {
		const ids: string[] = [];
		const spans = referenceSpans(edge);
		for (const segment of spans ? [spans[0]] : edge.segments) {
			const curve = curves[curveIndex++];
			const id = curve.id;
			const lineType = curve.isConstruction ? 'construction' : 'solid';
			const pointId = (suffix: string, position: Vec2) => fixedPoint(`${id}:${suffix}`, position).id;
			let primitive: ISketchPrimitive;
			switch (curve.type) {
				case 'segment': {
					const endpoints = edge.line && edge.segments.length === 1
						? edge.line : segment.type === 'line' ? { a: segment.a, b: segment.b } : undefined;
					const p1 = endpoints ? new Vec2(...endpoints.a) : curve.p1;
					const p2 = endpoints ? new Vec2(...endpoints.b) : curve.p2;
					primitive = new SketchLine({ id, p1Id: pointId('a', p1), p2Id: pointId('b', p2), lineType });
					break;
				}
				case 'circle': {
					const centerId = fixedCenter(curve);
					primitive = new SketchCircle({ id, centerId, radius: curve.radius, lineType });
					break;
				}
				case 'arc': {
					const centerId = fixedCenter(curve);
					const startPointId = pointId('a', curve.start);
					const endPointId = pointId('b', curve.end);
					primitive = new SketchArc({ id, centerId, startPointId, endPointId,
						radius: curve.radius, clockwise: curve.clockwise, lineType });
					break;
				}
				case 'spline': {
					const pointIds = curve.points.map((point, i) => pointId(String(i), point));
					primitive = new SketchSpline({ id, splineType: 'control', pointIds, isConstruction: curve.isConstruction,
						...(spans && { knots: bezierKnots(spans.length) }) });
					break;
				}
				default:
					throw new Error('Unsupported projected curve.');
			}
			primitives.push(Object.freeze(primitive));
			ids.push(id);
		}
		edgeCurves.set(edge.key, ids);
	}
	return { vertices, curves, edgeCurves, primitives };
}

/** Copies the projected edges into the sketch as its own fixed geometry, joined where their ends meet.
 * The primitives go straight into the sketch's maps and are solved once: adding them one by one solves after each. */
export function copyProjection(sketch: SketchDocument, projected: readonly ProjectedEdge[]): number {
	const edges = projected.filter(edge => !edge.reference);
	const points = new Map<string, string>();
	const add = ({ x, y }: Vec2) => {
		const id = sketch.nextId('Point');
		sketch.points.set(id, new SketchPoint({ id, x, y, fixed: true }));
		return id;
	};
	const point = (p: Vec2) => {
		const key = `${Math.round(p.x * 1e7)},${Math.round(p.y * 1e7)}`;
		let id = points.get(key);
		if (!id) points.set(key, id = add(p));
		return id;
	};
	const spline = (pointIds: string[], knots?: number[]) => {
		const id = sketch.nextId('Spline');
		const tangentLineIds = createControlSplineHandleLines(sketch, id, pointIds);
		sketch.splines.set(id, new SketchSpline({ id, splineType: 'control', pointIds, tangentLineIds, knots, isClosed: false, isConstruction: false }));
	};
	let count = 0;
	for (const edge of edges) {
		// An edge of cubics joined with matching tangents is one B-spline: copy it whole, with its own
		// control points and knots, instead of as a spline for each span.
		const bspline = edge.segments.length > 1 && allCubic(edge.segments) ? joinCubics(edge.segments) : undefined;
		if (bspline) {
			const last = bspline.points.length - 1;
			spline(bspline.points.map((p, i) => i === 0 || i === last ? point(p) : add(p)), bspline.knots);
			count++;
			continue;
		}
		const curves = projectionCurves([edge], []);
		count += curves.length;
		for (const curve of curves) {
			switch (curve.type) {
				case 'segment': {
					const id = sketch.nextId('Line');
					sketch.lines.set(id, new SketchLine({ id, p1Id: point(curve.p1), p2Id: point(curve.p2), lineType: 'solid' }));
					break;
				}
				case 'circle': {
					const id = sketch.nextId('Circle');
					sketch.circles.set(id, new SketchCircle({ id, centerId: add(curve.center), radius: curve.radius, lineType: 'solid' }));
					const radius = new RadiusConstraint(sketch.nextId('c_rad'), id, curve.radius, 1.0, undefined, 'diameter');
					sketch.constraints.set(radius.id, radius);
					break;
				}
				case 'arc': {
					const id = sketch.nextId('Arc');
					const centerId = add(curve.center), startPointId = point(curve.start), endPointId = point(curve.end);
					sketch.arcs.set(id, new SketchArc({ id, centerId, startPointId, endPointId,
						radius: curve.radius, clockwise: curve.clockwise, lineType: 'solid' }));
					const ends = new ArcEndpointsConstraint(sketch.nextId('c_arcept'), id, centerId, startPointId, endPointId);
					sketch.constraints.set(ends.id, ends);
					break;
				}
				case 'spline': {
					const last = curve.points.length - 1;
					spline(curve.points.map((p, i) => i === 0 || i === last ? point(p) : add(p)));
					break;
				}
			}
		}
	}
	sketch.rebuildParamManager();
	sketch.solve();
	sketch.notify();
	return count;
}

type P = readonly [number, number];
const minus = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1]];
const plus = (a: P, b: P): P => [a[0] + b[0], a[1] + b[1]];
const times = (a: P, k: number): P => [a[0] * k, a[1] * k];
const size = (a: P) => Math.hypot(a[0], a[1]);

/** The clamped cubic B-spline whose Bézier spans are `cubics`, when they join with continuous
 * curvature (as the spans of one B-spline do); otherwise undefined. */
export function joinCubics(cubics: readonly Omit<Cubic, 'type'>[]): { points: Vec2[]; knots: number[] } | undefined {
	const n = cubics.length;
	// Span lengths in the knots, from the tangent lengths at each joint (C1).
	const h = [1];
	for (let i = 1; i < n; i++) {
		const before = size(minus(cubics[i - 1].p3, cubics[i - 1].p2));
		const after = size(minus(cubics[i].p1, cubics[i].p0));
		if (before < 1e-12 || after < 1e-12) return undefined;
		h.push(h[i - 1] * after / before);
	}
	// A span's inner Bézier points split the line between its two middle de Boor points as h[i-1] : h[i] : h[i+1].
	const points: P[] = [cubics[0].p0, cubics[0].p1];
	for (let i = 0; i < n; i++) {
		const hb = h[i - 1] ?? 0, ha = h[i + 1] ?? 0, total = hb + h[i] + ha;
		const line = times(minus(cubics[i].p2, cubics[i].p1), total / h[i]);
		const start = minus(cubics[i].p1, times(line, hb / total));
		if (i > 0 && size(minus(start, points[points.length - 1])) > 1e-7) return undefined;
		if (i === 0) points[1] = start;
		points.push(plus(start, line));
	}
	points[points.length - 1] = cubics[n - 1].p2;
	points.push(cubics[n - 1].p3);
	const sum = h.reduce((a, b) => a + b, 0);
	const knots = [0, 0, 0, 0];
	let at = 0;
	for (let i = 0; i < n - 1; i++) knots.push(at += h[i] / sum);
	knots.push(1, 1, 1, 1);
	// Check every span against its cubic, the joints included, which the construction above does not use.
	for (let i = 0; i < n; i++) {
		const span = bezierOf(points, knots, i);
		const { p0, p1, p2, p3 } = cubics[i];
		if ([p0, p1, p2, p3].some((p, k) => size(minus(span[k], p)) > 1e-7)) return undefined;
	}
	return { points: points.map(([x, y]) => new Vec2(x, y)), knots };
}

/** Span `i` of a clamped cubic B-spline as a Bézier, by blossoming. */
function bezierOf(points: readonly P[], knots: readonly number[], i: number): P[] {
	const a = knots[i + 3], b = knots[i + 4];
	const blossom = (u: number[]): P => {
		let d = points.slice(i, i + 4);
		for (let r = 1; r <= 3; r++) {
			const next: P[] = [];
			for (let j = 0; j < 4 - r; j++) {
				const k = i + j + r;
				const lo = knots[k], hi = knots[k + 4 - r];
				const t = hi - lo < 1e-15 ? 0 : (u[r - 1] - lo) / (hi - lo);
				next.push(plus(times(d[j], 1 - t), times(d[j + 1], t)));
			}
			d = next;
		}
		return d[0];
	};
	return [blossom([a, a, a]), blossom([a, a, b]), blossom([a, b, b]), blossom([b, b, b])];
}
