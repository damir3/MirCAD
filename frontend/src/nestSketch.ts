import { outlineCurves, type DrawnPattern } from './flatDxf';
import type { FlatPattern, OutlineSegment, SketchPlane } from './modelProtocol';
import { maxNestParts, nestPoint, nestSegment, type NestInput, type NestPlace } from './nesting';
import type { Nest, Project } from './project';

type XY = readonly [number, number];

/** What a new nest starts with. */
export const nestDefaults = { size: [250, 250] as [number, number], gap: 1, margin: 1, turns: 'quarter' } as const;
/** Between the model and the sheet beside it. */
const beside = 20;

/** What keeps parts from being laid out, if anything does. */
export function nestProblem({ parts, size: [width, height], gap, margin }: Omit<Nest, 'made'>, pattern: (id: number) => FlatPattern | undefined, name: (id: number) => string, kerf = 0): string | undefined {
	if (parts.some(({ quantity }) => !Number.isInteger(quantity) || quantity < 0)) return 'Enter whole quantities.';
	const total = parts.reduce((sum, { quantity }) => sum + quantity, 0);
	if (!total) return 'Enter how many parts to lay out.';
	if (total > maxNestParts) return `Lay out up to ${maxNestParts} parts at a time.`;
	const wanted = parts.filter(({ quantity }) => quantity > 0);
	const lost = wanted.find(entry => !pattern(entry.pattern));
	if (lost) return `${name(lost.pattern)} is not built now. Build it, or set its quantity to 0.`;
	const [first, ...rest] = wanted.map(entry => pattern(entry.pattern)!.thickness);
	if (rest.some(thickness => Math.abs(thickness - first) > 1e-6)) return 'These parts are of different thickness, so they cannot be cut from one sheet.';
	if (!(width > 0 && height > 0 && Number.isFinite(width + height))) return 'Enter a sheet size above 0.';
	if (!(gap >= 0 && margin >= 0 && Number.isFinite(gap + margin))) return 'Enter a gap and a margin of 0 or more.';
	if (gap < kerf) return `Enter a gap of at least ${Number(kerf.toFixed(3))} mm, the Cut Width of the Sheet Metal Rule.`;
	if (2 * margin >= Math.min(width, height)) return 'The margins leave no room on the sheet.';
}

export function nestInput({ parts, size, gap, margin, turns }: Omit<Nest, 'made'>, flats: readonly Pick<FlatPattern, 'outline'>[]): NestInput {
	return { size, gap, margin, turns, parts: parts.map(({ quantity }, index) => ({ outline: flats[index].outline, quantity })) };
}

/** Where a new sheet lies: on the ground beside the model, given by its greatest X and least Y, and beside the other sheets. */
export function nestPlane(model: { right: number; front: number } | undefined, sketches: Project['sketches']): SketchPlane {
	const { right, front } = model ?? { right: -beside, front: 0 };
	const sheets = sketches.flatMap(({ nest, plane }) => nest && plane && 'origin' in plane ? [plane.origin[0] + nest.size[0]] : []);
	return { origin: [Math.ceil(Math.max(right, ...sheets)) + beside, Math.floor(front), 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] };
}

/** The patterns where they lie on the sheet. */
export function laidPatterns(places: readonly NestPlace[], flats: readonly Pick<FlatPattern, 'outline' | 'bends'>[]): DrawnPattern[] {
	return places.map(place => {
		const { outline: { outer, holes }, bends } = flats[place.part];
		const moved = (loop: { segs: OutlineSegment[] }) => ({ segs: loop.segs.map(segment => nestSegment(segment, place)) });
		return { outline: { outer: moved(outer), holes: holes.map(moved) }, bends: bends.map(({ ends: [a, b], up }) => ({ ends: [nestPoint(a, place), nestPoint(b, place)], up })) };
	});
}

/** A sketch of a sheet: the parts are its profiles, and the sheet and the bends are construction. Its points are fixed. */
export function nestSnapshot(patterns: readonly DrawnPattern[], [width, height]: XY): unknown {
	let last = 0;
	const next = (kind: string) => `${kind}-${++last}`;
	const points: object[] = [], lines: object[] = [], circles: object[] = [], arcs: object[] = [], splines: object[] = [];
	const point = ([x, y]: XY): string => {
		const id = next('Point');
		points.push({ x, y, type: 'point', id, fixed: true });
		return id;
	};
	const line = (p1Id: string, p2Id: string, lineType: string, more = {}): string => {
		const id = next('Line');
		lines.push({ type: 'line', id, p1Id, p2Id, lineType, ...more });
		return id;
	};
	const corners = ([[0, 0], [width, 0], [width, height], [0, height]] as const).map(point);
	corners.forEach((corner, index) => line(corner, corners[(index + 1) % 4], 'construction'));

	const loop = (segments: readonly OutlineSegment[]) => {
		const runs = outlineCurves(segments);
		const [only] = runs;
		if (runs.length === 1 && only[0].type === 'arc') {
			circles.push({ type: 'circle', id: next('Circle'), centerId: point(only[0].center), radius: only[0].radius, lineType: 'solid' });
			return;
		}
		// The curves share the points where they meet.
		const starts = runs.map(run => point(ends(run)[0]));
		runs.forEach((run, index) => {
			const from = starts[index], to = starts[(index + 1) % runs.length];
			const [first] = run;
			if (first.type === 'line') line(from, to, 'solid');
			else if (first.type === 'arc') {
				arcs.push({ type: 'arc', id: next('Arc'), centerId: point(first.center), radius: first.radius, clockwise: false, lineType: 'solid',
					...(first.sweep < 0 ? { startPointId: to, endPointId: from } : { startPointId: from, endPointId: to }) });
			} else {
				const cubics = run as Extract<OutlineSegment, { type: 'cubic' }>[];
				const id = next('Spline');
				const pointIds = [from, ...cubics.flatMap(({ p1, p2, p3 }, at) => [point(p1), point(p2), at === cubics.length - 1 ? to : point(p3)])];
				const tangentLineIds = pointIds.slice(1).map((pointId, at) => line(pointIds[at], pointId, 'spline_handle', { parentSplineId: id }));
				splines.push({ type: 'spline', id, splineType: 'control', pointIds, tangentLineIds,
					knots: [0, ...Array.from({ length: cubics.length + 1 }, (_, knot) => [knot, knot, knot]).flat(), cubics.length], isClosed: false, isConstruction: false });
			}
		});
	};
	for (const { outline, bends } of patterns) {
		loop(outline.outer.segs);
		for (const { segs } of outline.holes) loop(segs);
		for (const { ends: [a, b] } of bends) line(point(a), point(b), 'centerline');
	}
	return { points, lines, circles, arcs, ellipses: [], ellipticalArcs: [], splines, texts: [], images: [], constraints: [], idCounter: last };
}

/** Where curves that go on as one start and end. */
function ends(run: readonly OutlineSegment[]): [XY, XY] {
	const at = (segment: OutlineSegment, end: boolean): XY => {
		if (segment.type === 'line') return end ? segment.b : segment.a;
		if (segment.type === 'cubic') return end ? segment.p3 : segment.p0;
		const angle = segment.start + (end ? segment.sweep : 0);
		return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)];
	};
	return [at(run[0], false), at(run.at(-1)!, true)];
}

const stamps = new WeakMap<object, string>();

/** What a pattern looks like, wherever it lies. */
function patternStamp(flat: Pick<FlatPattern, 'outline' | 'bends' | 'bounds' | 'thickness'>): string {
	let stamp = stamps.get(flat);
	if (stamp === undefined) {
		const [x, y] = flat.bounds[0];
		const place = { turn: 0, x: -x, y: -y };
		const drawn = [
			[flat.outline.outer, ...flat.outline.holes].map(({ segs }) => segs.map(segment => nestSegment(segment, place))),
			flat.bends.map(({ ends: [a, b], up }) => [nestPoint(a, place), nestPoint(b, place), up]), flat.thickness,
		];
		// Builds of the same part may differ in the last digits.
		const text = JSON.stringify(drawn, (_, value: unknown) => typeof value === 'number' ? Math.round(value * 1e4) / 1e4 + 0 : value);
		let [a, b] = [0x811c9dc5, 0x1000193];
		for (let index = 0; index < text.length; index++) {
			const code = text.charCodeAt(index);
			a = Math.imul(a ^ code, 0x01000193);
			b = Math.imul(b + code, 0x5bd1e995) ^ (b >>> 13);
		}
		stamps.set(flat, stamp = `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`);
	}
	return stamp;
}

/** Says which patterns a nest shows, and as what. */
export function nestStamp(parts: Nest['parts'], pattern: (id: number) => FlatPattern | undefined): string | undefined {
	const laid = parts.filter(({ quantity }) => quantity > 0).map(({ pattern: id, quantity }) => ({ id, quantity, flat: pattern(id) }));
	if (laid.some(({ flat }) => !flat)) return;
	return laid.map(({ id, quantity, flat }) => `${id}x${quantity}:${patternStamp(flat!)}`).join(' ');
}

/** Whether a nest shows patterns other than those the part has now. One that is not built, as before the timeline marker, says nothing. */
export function nestOutdated({ parts, made }: Nest, pattern: (id: number) => FlatPattern | undefined): boolean {
	const now = nestStamp(parts, pattern);
	return now !== undefined && now !== made;
}
