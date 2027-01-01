import { loopArea } from './nesting';
import type { FlatPattern, OutlineSegment } from './modelProtocol';

/*
 * The way of a laser that burns away some of the material: half of its cut off the outline, outside the
 * part and inside its holes, so that the part comes out as it is drawn. Lines stay lines and arcs stay
 * arcs. Corners that the cut goes round stay sharp, and what is too small for it is left out, or refused
 * where the cut would take away more of the part.
 */

type XY = readonly [number, number];
type Cubic = Extract<OutlineSegment, { type: 'cubic' }>;
type Loop = { segs: OutlineSegment[] };

/** How far a curve may be from where it should be, in mm. */
const tolerance = 1e-4;
/** What two directions may differ by, in radians, on a curve that goes on. */
const smoothTurn = 1e-3;
/** How far off a curve the lines are that stand for it in checks, in mm. */
const chord = 1e-3;
/** At sharper corners, in radians, the way goes round and not on to a far point. */
const sharpTurn = 2 * Math.PI / 3;

const add = (a: XY, b: XY, by = 1): [number, number] => [a[0] + b[0] * by, a[1] + b[1] * by];
const minus = (a: XY, b: XY): [number, number] => [a[0] - b[0], a[1] - b[1]];
const cross = (a: XY, b: XY) => a[0] * b[1] - a[1] * b[0];
const size = ([x, y]: XY) => Math.hypot(x, y);
const unit = (a: XY): [number, number] => [a[0] / size(a), a[1] / size(a)];
/** To the right of a direction. */
const right = ([x, y]: XY): [number, number] => [y, -x];

function at(segment: OutlineSegment, t: number): [number, number] {
	if (segment.type === 'line') return add(segment.a, minus(segment.b, segment.a), t);
	if (segment.type === 'arc') {
		const angle = segment.start + segment.sweep * t;
		return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)];
	}
	const { p0, p1, p2, p3 } = segment, u = 1 - t;
	const of = (axis: 0 | 1) => u * u * u * p0[axis] + 3 * u * u * t * p1[axis] + 3 * u * t * t * p2[axis] + t * t * t * p3[axis];
	return [of(0), of(1)];
}

/** How a point moves along a segment. */
function speed(segment: OutlineSegment, t: number): [number, number] {
	if (segment.type === 'line') return minus(segment.b, segment.a);
	if (segment.type === 'arc') {
		const angle = segment.start + segment.sweep * t, by = segment.radius * segment.sweep;
		return [-Math.sin(angle) * by, Math.cos(angle) * by];
	}
	const { p0, p1, p2, p3 } = segment, u = 1 - t;
	const of = (axis: 0 | 1) => 3 * (u * u * (p1[axis] - p0[axis]) + 2 * u * t * (p2[axis] - p1[axis]) + t * t * (p3[axis] - p2[axis]));
	return [of(0), of(1)];
}

/** Where a segment goes at one of its ends. A cubic may have two of its points at one place there. */
function heading(segment: OutlineSegment, t: 0 | 1): [number, number] {
	const way = speed(segment, t);
	return unit(size(way) > 1e-9 ? way : speed(segment, t ? 1 - 1e-4 : 1e-4));
}

/** The part of a segment from one place on it to another. They may also be past its ends. */
function piece(segment: OutlineSegment, from: number, to: number): OutlineSegment {
	if (from === 0 && to === 1) return segment;
	if (segment.type === 'line') return { type: 'line', a: at(segment, from), b: at(segment, to) };
	if (segment.type === 'arc') return { ...segment, start: segment.start + segment.sweep * from, sweep: segment.sweep * (to - from) };
	return hermite(at(segment, from), speed(segment, from), at(segment, to), speed(segment, to), to - from);
}

const hermite = (p0: [number, number], v0: XY, p3: [number, number], v3: XY, span: number): Cubic => (
	{ type: 'cubic', p0, p1: add(p0, v0, span / 3), p2: add(p3, v3, -span / 3), p3 });

/** A place where the cut does not fit. */
class Tight extends Error {
	constructor(readonly place: XY) {
		super();
	}
}

/** A cubic moved to its right, as cubics that are close enough to it. Nothing stands for where it turns too tightly. */
function movedCubic(segment: Cubic, by: number): (Cubic | undefined)[] {
	const { p0, p1, p2, p3 } = segment;
	const exact = (t: number): { point: [number, number]; way: [number, number] } | undefined => {
		// Where the points of an end coincide, the curve is as it is right beside it.
		const near = size(speed(segment, t)) > 1e-9 ? t : Math.min(1 - 1e-4, Math.max(1e-4, t));
		const way = speed(segment, near), length = size(way), u = 1 - near;
		const bend = (axis: 0 | 1) => 6 * (u * (p2[axis] - 2 * p1[axis] + p0[axis]) + near * (p3[axis] - 2 * p2[axis] + p1[axis]));
		const stretch = 1 + by * cross(way, [bend(0), bend(1)]) / length ** 3;
		if (stretch <= 1e-6) return;
		return { point: add(at(segment, t), right(unit(way)), by), way: [way[0] * stretch, way[1] * stretch] };
	};
	const fit = (from: number, to: number, depth: number): (Cubic | undefined)[] => {
		const places = [0, 0.25, 0.5, 0.75, 1].map(t => exact(from + (to - from) * t));
		const [a, , , , b] = places;
		const curve = a && b && hermite(a.point, a.way, b.point, b.way, to - from);
		if (curve && places.every((place, index) => place && size(minus(at(curve, index / 4), place.point)) < tolerance)) return [curve];
		if (depth === 0 || places.every(place => !place)) return [places.every(Boolean) ? curve : undefined];
		const middle = (from + to) / 2;
		return [...fit(from, middle, depth - 1), ...fit(middle, to, depth - 1)];
	};
	return fit(0, 1, 10);
}

/** A segment moved to its right. Nothing stands for an arc that is too tight. */
function moved(segment: OutlineSegment, by: number): (OutlineSegment | undefined)[] {
	if (segment.type === 'line') {
		const aside = right(heading(segment, 0));
		return [{ type: 'line', a: add(segment.a, aside, by), b: add(segment.b, aside, by) }];
	}
	if (segment.type === 'cubic') return movedCubic(segment, by);
	const radius = segment.radius + Math.sign(segment.sweep) * by;
	return [radius > tolerance ? { ...segment, radius } : undefined];
}

/** Whether a segment is no more than a point. */
function isPoint(segment: OutlineSegment): boolean {
	if (segment.type === 'arc') return Math.abs(segment.radius * segment.sweep) < 1e-9;
	const [first, ...others] = segment.type === 'line' ? [segment.a, segment.b] : [segment.p0, segment.p1, segment.p2, segment.p3];
	return others.every(point => size(minus(point, first)) < 1e-9);
}

interface Side {
	segment: OutlineSegment;
	/** What is left of it. */
	from: number;
	to: number;
	/** The outline turns here by so much, and the cut goes round the corner. */
	corner?: number;
	/** It does not go on as the next one, but runs across it, or across one of those after it. */
	across: boolean;
}

/** Where what is left of two sides crosses, as places on both: as far along the first and as soon on the second as can be. */
function meeting(a: Side, b: Side): [number, number] | undefined {
	const spread = ({ segment, from, to }: Side) => {
		const count = segment.type === 'line' ? 1 : segment.type === 'cubic' ? 8 : Math.max(2, Math.ceil(Math.abs(segment.sweep * (to - from)) * 6));
		return Array.from({ length: count + 1 }, (_, step) => from + (to - from) * step / count).map(t => ({ t, point: at(segment, t) }));
	};
	const [ours, theirs] = [spread(a), spread(b)];
	const inside = (value: number, { from, to }: Side) => value > from - 1e-9 && value < to + 1e-9;
	for (let i = ours.length - 2; i >= 0; i--) for (let j = 0; j < theirs.length - 1; j++) {
		const u = minus(ours[i + 1].point, ours[i].point), v = minus(theirs[j + 1].point, theirs[j].point), gap = minus(theirs[j].point, ours[i].point), turn = cross(u, v);
		if (Math.abs(turn) < 1e-9 * size(u) * size(v) || !turn) continue;
		const [s, t] = [cross(gap, v) / turn, cross(gap, u) / turn];
		// The lines that stand for curves are a little off.
		if (s < -0.1 || s > 1.1 || t < -0.1 || t > 1.1) continue;
		const found = refined(a.segment, b.segment, ours[i].t + (ours[i + 1].t - ours[i].t) * s, theirs[j].t + (theirs[j + 1].t - theirs[j].t) * t);
		if (found && inside(found[0], a) && inside(found[1], b)) return found;
	}
}

/** Where two segments cross, near these places on them. */
function refined(a: OutlineSegment, b: OutlineSegment, s: number, t: number): [number, number] | undefined {
	for (let round = 0; round < 20; round++) {
		const gap = minus(at(b, t), at(a, s));
		if (size(gap) < 1e-10) return [s, t];
		const u = speed(a, s), v = speed(b, t), turn = cross(u, v);
		if (Math.abs(turn) < 1e-12 * size(u) * size(v) || !turn) return;
		s += cross(gap, v) / turn;
		t += cross(gap, u) / turn;
		if (!(Math.abs(s) < 2 && Math.abs(t) < 2)) return;
	}
	return size(minus(at(b, t), at(a, s))) < 1e-7 ? [s, t] : undefined;
}

/** Lets the next side start right where one ends. Arcs stay what they are. */
function close(side: Side, next: Side): void {
	const end = at(side.segment, 1), start = at(next.segment, 0);
	if (next.segment.type === 'line') next.segment = { ...next.segment, a: end };
	else if (next.segment.type === 'cubic') next.segment = { ...next.segment, p0: end, p1: add(next.segment.p1, minus(end, start)) };
	else if (side.segment.type === 'line') side.segment = { ...side.segment, b: start };
	else if (side.segment.type === 'cubic') side.segment = { ...side.segment, p2: add(side.segment.p2, minus(start, end)), p3: start };
}

/** What is as long as so many halves of the cut may be left out where the cut does not get to. */
const leftOut = 10;

/** Ends one side where it crosses one of those after it. What is between them is gone. */
function trim(sides: Side[], index: number, by: number): void {
	const length = ({ segment, from, to }: Side) => (to - from) * size(speed(segment, (from + to) / 2));
	const most = leftOut * Math.abs(by), count = sides.length;
	const pairs: { back: number; on: number; lost: number }[] = [];
	for (let back = 0, before = 0; back < count - 1 && before <= most; before += length(sides[(index - back++ + count) % count])) {
		for (let on = 1, after = 0; back + on < count && before + after <= most; after += length(sides[(index + on++) % count])) pairs.push({ back, on, lost: before + after });
	}
	for (const { back, on } of pairs.sort((a, b) => a.lost - b.lost)) {
		const first = sides[(index - back + count) % count], second = sides[(index + on) % count];
		const found = meeting(first, second);
		if (!found) continue;
		[first.to, second.from, first.across] = [...found, false];
		const gone = new Set(Array.from({ length: back + on - 1 }, (_, step) => sides[(index - back + 1 + step + count) % count]));
		sides.splice(0, count, ...sides.filter(side => !gone.has(side)));
		return;
	}
	const side = sides[index], next = sides[(index + 1) % count];
	const end = at(side.segment, side.to);
	if (count < 2 || side.to !== 1 || next.from !== 0 || size(minus(at(next.segment, 0), end)) > 10 * tolerance) throw new Tight(end);
	// So little is gone that they meet as they are.
	close(side, next);
	side.across = false;
}

/** A closed loop moved to its right, its corners made anew. */
function movedLoop(outline: readonly OutlineSegment[], by: number): OutlineSegment[] {
	const loop = outline.filter(segment => !isPoint(segment)), sides: Side[] = [];
	/** Something is missing before the first side. */
	let open = false;
	const gap = () => {
		if (sides.length) sides.at(-1)!.across = true;
		else open = true;
	};
	loop.forEach((segment, index) => {
		for (const part of moved(segment, by)) {
			if (part) sides.push({ segment: part, from: 0, to: 1, across: false });
			else gap();
		}
		const [a, b] = [heading(segment, 1), heading(loop[(index + 1) % loop.length], 0)];
		const turn = Math.atan2(cross(a, b), a[0] * b[0] + a[1] * b[1]);
		if (Math.abs(turn) < smoothTurn) return;
		if (turn * by < 0) return gap();
		const out = right(a), start = Math.atan2(out[1] * by, out[0] * by);
		sides.push({ segment: { type: 'arc', center: at(segment, 1), radius: Math.abs(by), start, sweep: turn }, from: 0, to: 1, corner: turn, across: false });
	});
	if (!sides.length) throw new Tight(at(outline[0], 0));
	if (open) sides.at(-1)!.across = true;
	// Where directions differ by next to nothing, the ends are as little apart.
	sides.forEach((side, index) => {
		if (!side.across) close(side, sides[(index + 1) % sides.length]);
	});
	for (let index; (index = sides.findIndex(({ across }) => across)) >= 0;) trim(sides, index, by);
	return sharpened(sides);
}

/** The segments of a loop. Lines beside a corner go on to its tip, but where that is far off. */
function sharpened(sides: readonly Side[]): OutlineSegment[] {
	const ends = sides.map(({ segment, from, to }) => ({ segment, from, to }));
	const links = sides.map(({ segment, from, to, corner }, index): OutlineSegment[] | undefined => {
		if (corner === undefined || from !== 0 || to !== 1 || segment.type !== 'arc' || Math.abs(corner) > sharpTurn) return;
		const before = ends[(index + ends.length - 1) % ends.length], after = ends[(index + 1) % ends.length];
		const reach = segment.radius * Math.tan(Math.abs(corner) / 2), start = at(segment, 0), end = at(segment, 1), tip = add(start, heading(segment, 0), reach);
		const link: OutlineSegment[] = [];
		if (before.segment.type === 'line') before.to += reach / size(speed(before.segment, 1));
		else link.push({ type: 'line', a: start, b: tip });
		if (after.segment.type === 'line') after.from -= reach / size(speed(after.segment, 0));
		else link.push({ type: 'line', a: tip, b: end });
		return link;
	});
	return ends.flatMap(({ segment, from, to }, index) => links[index] ?? [piece(segment, from, to)]);
}

/** Points along a segment, without its end. */
function along(segment: OutlineSegment): [number, number][] {
	const steps = segment.type === 'line' ? 1 : segment.type === 'arc' ? Math.abs(segment.sweep) / (2 * Math.acos(Math.max(0.7, 1 - chord / segment.radius)))
		: Math.sqrt(0.75 / chord * Math.max(size(minus(minus(segment.p2, segment.p1), minus(segment.p1, segment.p0))), size(minus(minus(segment.p3, segment.p2), minus(segment.p2, segment.p1)))));
	const count = Math.min(1000, Math.max(1, Math.ceil(steps)));
	return Array.from({ length: count }, (_, step) => at(segment, step / count));
}

/** Where a closed loop runs across itself. */
function crossing(loop: readonly OutlineSegment[]): XY | undefined {
	const points = loop.flatMap(along);
	const sides = points.map((a, index) => {
		const b = points[(index + 1) % points.length];
		return { a, b, index, left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]) };
	}).sort((a, b) => a.left - b.left);
	const open: typeof sides = [];
	for (const side of sides) {
		let kept = 0;
		for (const other of open) {
			if (other.right < side.left) continue;
			open[kept++] = other;
			const apart = Math.abs(side.index - other.index);
			if (apart === 1 || apart === points.length - 1) continue;
			const way = minus(side.b, side.a), its = minus(other.b, other.a);
			if (cross(way, minus(other.a, side.a)) * cross(way, minus(other.b, side.a)) < 0 && cross(its, minus(side.a, other.a)) * cross(its, minus(side.b, other.a)) < 0) return side.a;
		}
		open.length = kept;
		open.push(side);
	}
}

function cutLoop({ segs }: Loop, hole: boolean, half: number): Loop {
	const area = loopArea(segs);
	// Away from the material, which a loop may have on either side.
	const cut = movedLoop(segs, (area > 0) === hole ? -half : half);
	const now = loopArea(cut), place = crossing(cut);
	if (place) throw new Tight(place);
	if (now * area <= 0 || Math.abs(now) > Math.abs(area) === hole) throw new Tight(at(segs[0], 0));
	return { segs: cut };
}

/** The least and the greatest coordinates of a loop. */
function loopBounds(segments: readonly OutlineSegment[]): FlatPattern['bounds'] {
	const points = segments.flatMap(segment => {
		const ends = [at(segment, 0), at(segment, 1)];
		if (segment.type === 'line') return ends;
		if (segment.type === 'arc') {
			const [low, high] = [segment.start, segment.start + segment.sweep].sort((a, b) => a - b), quarter = Math.PI / 2;
			for (let angle = Math.ceil(low / quarter) * quarter; angle < high; angle += quarter) ends.push(at(segment, (angle - segment.start) / segment.sweep));
			return ends;
		}
		for (const axis of [0, 1] as const) {
			const [a, b, c] = [segment.p1[axis] - segment.p0[axis], segment.p2[axis] - segment.p1[axis], segment.p3[axis] - segment.p2[axis]];
			const square = a - 2 * b + c, root = Math.sqrt(Math.max(0, b * b - a * c));
			const turns = Math.abs(square) < 1e-12 ? [a / (2 * (a - b))] : [(a - b + root) / square, (a - b - root) / square];
			ends.push(...turns.filter(t => t > 0 && t < 1).map(t => at(segment, t)));
		}
		return ends;
	});
	const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)];
	const least = (values: number[]) => values.reduce((a, b) => Math.min(a, b)), most = (values: number[]) => values.reduce((a, b) => Math.max(a, b));
	return [[least(xs), least(ys)], [most(xs), most(ys)]];
}

/** A pattern as a cut of this width has to go for the part to come out as it is drawn. Bends stay where they are. */
export function cutPattern<Pattern extends Pick<FlatPattern, 'outline' | 'bounds'>>(pattern: Pattern, kerf: number, name?: string): Pattern {
	if (!(kerf > 0)) return pattern;
	const { outline: { outer, holes }, bounds: [corner] } = pattern;
	try {
		const outside = cutLoop(outer, false, kerf / 2);
		return { ...pattern, outline: { outer: outside, holes: holes.map(hole => cutLoop(hole, true, kerf / 2)) }, bounds: loopBounds(outside.segs) };
	} catch (error) {
		if (!(error instanceof Tight)) throw error;
		const [x, y] = minus(error.place, corner).map(value => Number(value.toFixed(2)));
		throw new Error(`A cut ${Number(kerf.toFixed(3))} mm wide does not fit into ${name ? `${name} at` : 'the outline at'} X ${x}, Y ${y} from its lower left corner. Make the gap or the hole there wider, or the Cut Width of the Sheet Metal Rule smaller.`);
	}
}

/** What to say when a file is on its way. */
export const dxfStarted = (kerf: number) => kerf > 0
	? `DXF download started. Its outlines are for a cut ${Number(kerf.toFixed(3))} mm wide: half of it is added outside, and taken off holes.`
	: 'DXF download started.';
