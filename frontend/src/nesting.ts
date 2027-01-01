import type { FlatPattern, OutlineSegment } from './modelProtocol';

/*
 * Lays flat parts out on a rectangular sheet. A part goes where it lies lowest, beside or inside those that
 * are there already. Every part is a set of convex pieces: two parts are too close exactly when the shift
 * between them is inside one of the convex polygons that their pieces give in pairs, so gaps, notches and
 * holes need no operations on polygons. Of several such layouts the best is taken. The same parts always
 * give the same layout.
 */

type XY = readonly [number, number];
type Outline = FlatPattern['outline'];

/** By which right angles parts may be turned: not at all, by a half turn, as the grain of the sheet allows, or by any. */
export type NestTurns = 'none' | 'half' | 'quarter';
export const nestTurns: Readonly<Record<NestTurns, readonly number[]>> = { none: [0], half: [0, 2], quarter: [0, 1, 2, 3] };

export interface NestSheet {
	size: [width: number, height: number];
	/** Between parts. */
	gap: number;
	/** Between parts and the sides of the sheet. */
	margin: number;
	turns: NestTurns;
}

export interface NestInput extends NestSheet {
	parts: { outline: Outline; quantity: number }[];
}

/** Where a copy lies: turned about the origin of its pattern by so many right angles, and moved. The corner of the sheet is at 0, 0. */
export interface NestPlace {
	part: number;
	turn: number;
	x: number;
	y: number;
}

export interface NestLayout {
	places: NestPlace[];
	/** How many of each part are left over. */
	left: number[];
	/** Parts that are larger than the sheet. */
	oversize: number[];
	/** The share of the sheet that the parts take. */
	used: number;
}

/** More copies than this take long to lay out, and a sketch of them is slow. */
export const maxNestParts = 500;

/** How far outside a curve its polygon may go, in millimeters. */
const curveTolerance = 0.05;
/** A part with more pieces than this gets a coarser polygon. */
const maxPieces = 48;
/** How much parts may overlap by rounding. */
const slack = 1e-6;
/** Sides of the polygon that stands for a round gap; it touches the circle at the sides of the sheet. */
const gapSides = 16;
/** Places along the sheet that one part offers to the next. */
const maxStops = 40;
/** Places along the sheet to try for a part turned one way. When there are more, only the ends of parts add others. */
const maxTries = 3000;
/** How many layouts to compare, and how much to do for that: about the number of pairs of pieces to look at. It takes a few seconds. */
const maxLayouts = 400;
const maxWork = 6e7;

const turned = ([x, y]: XY, turn: number): XY => turn === 0 ? [x, y] : turn === 1 ? [-y, x] : turn === 2 ? [-x, -y] : [y, -x];

/** Where a point of a pattern lies on the sheet. */
export function nestPoint(point: XY, { turn, x, y }: Pick<NestPlace, 'turn' | 'x' | 'y'>): [number, number] {
	const [u, v] = turned(point, turn);
	return [u + x, v + y];
}

/** A curve of a pattern where it lies on the sheet. */
export function nestSegment(segment: OutlineSegment, place: Pick<NestPlace, 'turn' | 'x' | 'y'>): OutlineSegment {
	const at = (point: XY) => nestPoint(point, place);
	switch (segment.type) {
		case 'line': return { type: 'line', a: at(segment.a), b: at(segment.b) };
		case 'arc': return { ...segment, center: at(segment.center), start: segment.start + place.turn * Math.PI / 2 };
		case 'cubic': return { type: 'cubic', p0: at(segment.p0), p1: at(segment.p1), p2: at(segment.p2), p3: at(segment.p3) };
	}
}

/** Twice the area that a curve sweeps about the origin, to the left of it. */
function swept(segment: OutlineSegment): number {
	const cross = (a: XY, b: XY) => a[0] * b[1] - a[1] * b[0];
	if (segment.type === 'line') return cross(segment.a, segment.b);
	if (segment.type === 'arc') {
		const { center: [x, y], radius, start, sweep } = segment, end = start + sweep;
		return radius * (x * (Math.sin(end) - Math.sin(start)) - y * (Math.cos(end) - Math.cos(start))) + radius * radius * sweep;
	}
	const { p0, p1, p2, p3 } = segment;
	return (6 * cross(p0, p1) + 3 * cross(p0, p2) + cross(p0, p3) + 3 * cross(p1, p2) + 3 * cross(p1, p3) + 6 * cross(p2, p3)) / 10;
}

/** The area within a closed loop, less than zero when it runs clockwise. */
export const loopArea = (segments: readonly OutlineSegment[]) => segments.reduce((sum, segment) => sum + swept(segment), 0) / 2;

/** The area of a flat part without its holes. */
export function outlineArea({ outer, holes }: Outline): number {
	return Math.abs(loopArea(outer.segs)) - holes.reduce((sum, hole) => sum + Math.abs(loopArea(hole.segs)), 0);
}

/** A loop as a polygon that never cuts material off: outside curves that bulge out, along the chords of those that go in. */
function polygon(segments: readonly OutlineSegment[], hole: boolean, tolerance: number): XY[] {
	// With the material on the left, a curve that bulges out turns left.
	const side = (loopArea(segments) >= 0) === hole ? -1 : 1;
	const points: XY[] = [];
	for (const segment of segments) {
		if (segment.type === 'line') points.push(segment.a);
		else if (segment.type === 'arc') {
			const { center: [x, y], radius, start, sweep } = segment;
			const at = (angle: number, r = radius): XY => [x + r * Math.cos(angle), y + r * Math.sin(angle)];
			const step = Math.min(Math.PI / 2, 2 * Math.acos(radius / (radius + tolerance)));
			// Quarters end where the arc is at its farthest, so the size of the part stays exact.
			const [low, high] = sweep < 0 ? [start + sweep, start] : [start, start + sweep];
			const stops = [low];
			for (let quarter = Math.floor(low / (Math.PI / 2)) + 1; quarter * Math.PI / 2 < high - 1e-9; quarter++) if (quarter * Math.PI / 2 > low + 1e-9) stops.push(quarter * Math.PI / 2);
			stops.push(high);
			const bulges = sweep * side > 0;
			const along: XY[] = [];
			for (let i = 1; i < stops.length; i++) {
				const count = Math.max(1, Math.ceil((stops[i] - stops[i - 1]) / step - 1e-9)), size = (stops[i] - stops[i - 1]) / count;
				for (let k = 0; k < count; k++) {
					const from = stops[i - 1] + k * size;
					// The sides around a bulge touch it here, between their corners.
					if (!bulges || !along.length) along.push(at(from));
					if (bulges) along.push(at(from + size / 2, radius / Math.cos(size / 2)));
				}
			}
			along.push(at(high));
			if (sweep < 0) along.reverse();
			points.push(...along.slice(0, -1));
		} else {
			const bend = (a: XY, b: XY, c: XY) => Math.hypot(a[0] - 2 * b[0] + c[0], a[1] - 2 * b[1] + c[1]);
			const count = Math.min(64, Math.max(1, Math.ceil(Math.sqrt(0.75 * Math.max(bend(segment.p0, segment.p1, segment.p2), bend(segment.p1, segment.p2, segment.p3)) / tolerance))));
			let rest: XY[] = [segment.p0, segment.p1, segment.p2, segment.p3];
			const mix = (a: XY, b: XY, t: number): XY => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
			for (let k = count; k > 0; k--) {
				const t = 1 / k, [p0, p1, p2, p3] = rest;
				const a = mix(p0, p1, t), m = mix(p1, p2, t), d = mix(p2, p3, t), b = mix(a, m, t), c = mix(m, d, t), end = mix(b, c, t);
				points.push(p0);
				const turn = (from: XY, by: XY, to: XY) => ((by[0] - from[0]) * (to[1] - by[1]) - (by[1] - from[1]) * (to[0] - by[0])) * side;
				if (turn(p0, a, b) > 0) points.push(a);
				if (turn(a, b, end) > 0) points.push(b);
				rest = [end, c, d, p3];
			}
		}
	}
	return points;
}

/** A convex polygon by its lower and upper sides, from left to right. */
interface Convex {
	x: number[];
	low: number[];
	high: number[];
}

const same = (a: number, b: number) => Math.abs(a - b) <= 1e-7;

/** Cuts polygons into convex pieces with vertical lines, and joins those that are convex together. */
function convexPieces(loops: readonly (readonly XY[])[]): Convex[] {
	const edges = loops.flatMap(loop => loop.map((a, index): [XY, XY] => {
		const b = loop[(index + 1) % loop.length];
		return a[0] <= b[0] ? [a, b] : [b, a];
	})).filter(([a, b]) => b[0] > a[0]);
	const xs = [...new Set(edges.flatMap(([a, b]) => [a[0], b[0]]))].sort((a, b) => a - b);
	const height = ([a, b]: [XY, XY], x: number) => x === a[0] ? a[1] : x === b[0] ? b[1] : a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]);
	const done: Convex[] = [];
	let open: Convex[] = [];
	for (let i = 1; i < xs.length; i++) {
		const [from, to] = [xs[i - 1], xs[i]];
		const crossing = edges.filter(([a, b]) => a[0] <= from && b[0] >= to).map(edge => [height(edge, from), height(edge, to)]).sort((a, b) => a[0] + a[1] - b[0] - b[1]);
		const next: Convex[] = [];
		for (let k = 0; k + 1 < crossing.length; k += 2) {
			const [[low, lowEnd], [high, highEnd]] = [crossing[k], crossing[k + 1]];
			const width = to - from;
			const joined = open.findIndex(({ x, low: lower, high: upper }) => {
				const n = x.length - 1, before = x[n] - x[n - 1];
				return same(lower[n], low) && same(upper[n], high)
					&& (lower[n] - lower[n - 1]) / before <= (lowEnd - low) / width + 1e-9 && (upper[n] - upper[n - 1]) / before >= (highEnd - high) / width - 1e-9;
			});
			const piece = joined < 0 ? { x: [from], low: [low], high: [high] } : open.splice(joined, 1)[0];
			piece.x.push(to);
			piece.low.push(lowEnd);
			piece.high.push(highEnd);
			next.push(piece);
		}
		done.push(...open);
		open = next;
	}
	return [...done, ...open];
}

/** A part turned one way, its lower left corner at the origin. */
interface Shape {
	turn: number;
	width: number;
	height: number;
	/** From the origin of the pattern, turned, to the corner. */
	corner: XY;
	pieces: Convex[];
	key: string;
}

const round = (value: number) => Math.round(value * 1e6) / 1e6;

function shapes(outline: Outline, turns: readonly number[], keepHole: (width: number, height: number) => boolean): Shape[] {
	const size = (loop: readonly XY[]) => [0, 1].map(axis => {
		const values = loop.map(point => point[axis]);
		return [Math.min(...values), Math.max(...values)];
	});
	const made = (tolerance: number): Shape[] => {
		const loops = [polygon(outline.outer.segs, false, tolerance), ...outline.holes.map(hole => polygon(hole.segs, true, tolerance)).filter(loop => {
			const [[left, right], [bottom, top]] = size(loop);
			return keepHole(right - left, top - bottom);
		})];
		const all = turns.map((turn): Shape => {
			const lie = loops.map(loop => loop.map(point => turned(point, turn)));
			const [[left, right], [bottom, top]] = size(lie[0]);
			const placed = lie.map(loop => loop.map(([x, y]): XY => [round(x - left), round(y - bottom)]));
			return { turn, width: round(right - left), height: round(top - bottom), corner: [left, bottom], pieces: convexPieces(placed),
				key: placed.flat().map(([x, y]) => `${x.toFixed(4)},${y.toFixed(4)}`).sort().join(' ') };
		});
		// A part that looks the same when turned needs no turning.
		return all.filter((shape, index) => all.findIndex(({ key }) => key === shape.key) === index);
	};
	let tolerance = curveTolerance, result = made(tolerance);
	while (tolerance < 2 && result.some(({ pieces }) => pieces.length > maxPieces)) result = made(tolerance *= 2.5);
	return result;
}

/** The sides of a convex polygon counterclockwise. */
function sides({ x, low, high }: Convex): XY[] {
	const n = x.length - 1;
	const points: XY[] = x.map((value, i): XY => [value, low[i]]);
	for (let i = n; i >= 0; i--) if (high[i] - low[i] > 1e-9 || (i > 0 && i < n)) points.push([x[i], high[i]]);
	return points.map((a, i): XY => {
		const b = points[(i + 1) % points.length];
		return [b[0] - a[0], b[1] - a[1]];
	}).filter(([u, v]) => Math.abs(u) > 1e-9 || Math.abs(v) > 1e-9);
}

const direction = ([u, v]: XY) => {
	const angle = Math.atan2(v, u);
	return angle < -1e-12 ? angle + 2 * Math.PI : Math.max(0, angle);
};

/** Shifts of one convex piece at which it is nearer than the gap to another. */
function tooClose(moving: Convex, still: Convex, gap: number): Convex {
	const lowest = ({ x, low }: Convex): XY => {
		let best = 0;
		for (let i = 1; i < x.length; i++) if (low[i] < low[best] - 1e-12) best = i;
		return [x[best], low[best]];
	};
	// The moving piece turned by a half turn.
	const back: Convex = { x: moving.x.map(value => -value).reverse(), low: moving.high.map(value => -value).reverse(), high: moving.low.map(value => -value).reverse() };
	const a = lowest(back), b = lowest(still);
	const edges = [...sides(back), ...sides(still)];
	let [x, y] = [a[0] + b[0], a[1] + b[1]];
	if (gap > 0) {
		const side = 2 * gap * Math.tan(Math.PI / gapSides);
		for (let i = 0; i < gapSides; i++) edges.push([side * Math.cos(2 * Math.PI * i / gapSides), side * Math.sin(2 * Math.PI * i / gapSides)]);
		x -= side / 2;
		y -= gap;
	}
	const sorted = edges.map(edge => ({ edge, angle: direction(edge) })).sort((p, q) => p.angle - q.angle);
	// Counterclockwise from the lowest point: up the right side, then back along the top.
	const points: XY[] = [[x, y]];
	for (const { edge } of sorted) points.push([x += edge[0], y += edge[1]]);
	points.pop();
	let left = 0, right = 0;
	points.forEach((point, i) => {
		if (point[0] < points[left][0] - 1e-9) left = i;
		if (point[0] > points[right][0] + 1e-9) right = i;
	});
	const walk = (from: number, to: number) => {
		const chain: XY[] = [];
		for (let i = from; ; i = (i + 1) % points.length) {
			chain.push(points[i]);
			if (i === to) return chain;
		}
	};
	const lower = walk(left, right), upper = walk(right, left).reverse();
	const xs = [...new Set([...lower, ...upper].map(point => round(point[0])))].sort((p, q) => p - q);
	const along = (chain: XY[], lowSide: boolean) => {
		let i = 0;
		return xs.map(at => {
			while (i + 2 < chain.length && chain[i + 1][0] < at - 1e-9) i++;
			const [p, q] = [chain[i], chain[i + 1] ?? chain[i]];
			if (q[0] - p[0] < 1e-9) return lowSide ? Math.min(p[1], q[1]) : Math.max(p[1], q[1]);
			return p[1] + (q[1] - p[1]) * Math.min(1, Math.max(0, (at - p[0]) / (q[0] - p[0])));
		});
	};
	return { x: xs, low: along(lower, true), high: along(upper, false) };
}

/** So many of the values, evenly, with the first and the last. */
const thinned = (values: number[], count: number) => values.length <= count ? values : Array.from({ length: count }, (_, i) => values[Math.round(i * (values.length - 1) / (count - 1))]);

/** What one part does not let another do, by the shift between their corners. */
interface Forbidden {
	left: number;
	right: number;
	/** The highest shift. */
	top: number;
	pieces: Convex[];
	/** Where the pieces start and end. */
	ends: number[];
	/** Shifts along the sheet at which the other part may come lower than next to them. */
	stops: number[];
}

function forbidden(moving: Shape, still: Shape, gap: number): Forbidden {
	const pieces = still.pieces.flatMap(b => moving.pieces.map(a => tooClose(a, b, gap)));
	const left = Math.min(...pieces.map(({ x }) => x[0])), right = Math.max(...pieces.map(({ x }) => x[x.length - 1]));
	const ends = [...new Set(pieces.flatMap(({ x }) => [x[0], x[x.length - 1]]))].sort((a, b) => a - b);
	const all = [...new Set([...pieces.length > 1 || pieces[0].x.length > 4 ? pieces.flatMap(({ x }) => x) : [], ...ends])].sort((a, b) => a - b);
	return { left, right, top: Math.max(...pieces.flatMap(({ high }) => high)), pieces, ends: thinned(ends, maxStops / 2), stops: [...new Set([...thinned(ends, maxStops / 2), ...thinned(all, maxStops / 2)])] };
}

interface Put {
	part: number;
	shape: Shape;
	x: number;
	y: number;
}

/** What makes one place for a part better than another: the first difference counts. */
type Preference = (shape: Shape, x: number, y: number) => readonly [number, number];

const better = (a: readonly [number, number], b: readonly [number, number]) => a[0] < b[0] - slack || (a[0] < b[0] + slack && a[1] < b[1] - slack);

interface Found {
	put: Put;
	value: readonly [number, number];
}

const preferences: readonly Preference[] = [
	(shape, x, y) => [y + shape.height, x],
	(_, x, y) => [y, x],
	(shape, x, y) => [x + shape.width, y],
	(_, x, y) => [x, y],
];

/** Numbers that look random and are the same every time. */
function sequence(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

export function nest({ parts, size, gap, margin, turns }: NestInput): NestLayout {
	const room: XY = [size[0] - 2 * margin, size[1] - 2 * margin];
	const boxes = parts.filter(({ quantity }) => quantity > 0).map(({ outline }) => shapes(outline, [0], () => false)[0]);
	const least = Math.min(...boxes.map(({ width, height }) => Math.min(width, height)));
	// Nothing fits into a hole smaller than the smallest part.
	const ways = parts.map(({ outline, quantity }) => quantity > 0 ? shapes(outline, nestTurns[turns], (width, height) => Math.min(width, height) >= least + 2 * gap) : []);
	const fits = ways.map(list => list.filter(({ width, height }) => width <= room[0] + slack && height <= room[1] + slack));
	const areas = parts.map(({ outline }) => outlineArea(outline));
	const oversize = parts.flatMap((_, part) => ways[part].length && !fits[part].length ? [part] : []);
	const queue = parts.flatMap(({ quantity }, part) => fits[part].length ? Array.from({ length: quantity }, () => part) : []);

	const known = new Map<Shape, Map<Shape, Forbidden>>();
	const between = (moving: Shape, still: Shape): Forbidden => {
		let found = known.get(moving);
		if (!found) known.set(moving, found = new Map());
		let zone = found.get(still);
		if (!zone) found.set(still, zone = forbidden(moving, still, gap));
		return zone;
	};
	let work = 0;
	let best: { puts: Put[]; value: [number, number] } | undefined;

	/** Where a part turned one way may lie among those laid out so far: at each place along the sheet, how low. */
	class Room {
		private readonly known = new Set<number>();
		private readonly xs: number[] = [];
		/** The lowest free places when so many parts were there. More parts only make them higher. */
		private readonly ys: number[] = [];
		private readonly counts: number[] = [];
		private readonly zones: Forbidden[] = [];
		private readonly right: number;
		private readonly top: number;

		constructor(private readonly part: number, private readonly shape: Shape, private readonly there: readonly Put[]) {
			this.right = Math.max(0, room[0] - shape.width);
			this.top = Math.max(0, room[1] - shape.height);
			this.add(0);
			this.add(round(this.right));
		}

		private add(x: number): void {
			if (x < 0 || x > this.right || this.known.has(x)) return;
			this.known.add(x);
			this.xs.push(x);
			this.ys.push(0);
			this.counts.push(0);
		}

		/** The parts of the sheet's height at `x`, from `y` up, that are taken by the parts from the one with the index `from` on. */
		private taken(x: number, y: number, from: number): [number, number][] {
			const found: [number, number][] = [];
			work += (this.zones.length - from) / 4;
			for (let index = from; index < this.zones.length; index++) {
				const put = this.there[index], zone = this.zones[index], shift = x - put.x;
				if (shift <= zone.left + slack || shift >= zone.right - slack || put.y + zone.top <= y + slack) continue;
				work += zone.pieces.length;
				for (const { x: xs, low, high } of zone.pieces) {
					const last = xs.length - 1;
					if (shift <= xs[0] + slack || shift >= xs[last] - slack) continue;
					let i = 0;
					for (let end = last; end - i > 1;) {
						const middle = (i + end) >> 1;
						if (xs[middle] < shift) i = middle;
						else end = middle;
					}
					const share = (shift - xs[i]) / (xs[i + 1] - xs[i]);
					const bottom = put.y + low[i] + (low[i + 1] - low[i]) * share, top = put.y + high[i] + (high[i + 1] - high[i]) * share;
					if (top > y + slack && top - bottom > slack) found.push([bottom, top]);
				}
			}
			return found;
		}

		/** The best place there is. */
		best(prefer: Preference): Found | undefined {
			const { there, zones, shape, part, xs, ys, counts } = this;
			for (let index = zones.length; index < there.length; index++) {
				const zone = between(shape, there[index].shape);
				zones.push(zone);
				for (const stop of xs.length < maxTries ? zone.stops : zone.ends) this.add(round(there[index].x + stop));
			}
			work += xs.length;
			let best: Found | undefined;
			for (let index = 0; index < xs.length; index++) {
				const x = xs[index];
				if (ys[index] > this.top + slack || (best && !better(prefer(shape, x, ys[index]), best.value))) continue;
				if (counts[index] < zones.length) {
					let y = ys[index];
					if (this.taken(x, y, counts[index]).some(([bottom]) => bottom < y - slack)) {
						for (const [bottom, top] of this.taken(x, y, 0).sort((a, b) => a[0] - b[0])) {
							if (bottom >= y - slack) break;
							if (top > y) y = top;
						}
						ys[index] = y = round(y);
					}
					counts[index] = zones.length;
					if (y > this.top + slack) continue;
				}
				const value = prefer(shape, x, ys[index]);
				if (!best || better(value, best.value)) best = { put: { part, shape, x, y: ys[index] }, value };
			}
			return best;
		}
	}

	/** Lays the parts out in an order. `choose` says which ways to turn a part may be tried. */
	const layOut = (order: readonly number[], prefer: Preference, choose: (ways: Shape[]) => Shape[]): Put[] => {
		const there: Put[] = [];
		const rooms = new Map<Shape, Room>();
		// What did not fit before does not fit now.
		const full = new Set<Shape>();
		for (const part of order) {
			// The first layout is always made whole.
			if (best && work > maxWork) break;
			const tried = (list: Shape[]) => {
				let first: Found | undefined;
				for (const shape of list) {
					if (full.has(shape)) continue;
					let free = rooms.get(shape);
					if (!free) rooms.set(shape, free = new Room(part, shape, there));
					const found = free.best(prefer);
					if (!found) full.add(shape);
					else if (!first || better(found.value, first.value)) first = found;
				}
				return first;
			};
			const found = tried(choose(fits[part])) ?? tried(fits[part]);
			if (found) there.push(found.put);
		}
		return there;
	};

	const area = (puts: readonly Put[]) => puts.reduce((sum, { part }) => sum + areas[part], 0);
	/** More on the sheet is better, and then more of the sheet left whole. */
	const measure = (puts: readonly Put[]): [number, number] => {
		const reach = [Math.max(0, ...puts.map(({ shape, x }) => x + shape.width)), Math.max(0, ...puts.map(({ shape, y }) => y + shape.height))];
		return [area(puts), Math.min(reach[0] / room[0], reach[1] / room[1])];
	};
	const offer = (puts: Put[]) => {
		const value = measure(puts);
		if (!best || value[0] > best.value[0] + slack || (value[0] > best.value[0] - slack && value[1] < best.value[1] - slack)) best = { puts, value };
	};
	const longest = (part: number) => Math.max(...fits[part].map(({ width, height }) => Math.max(width, height)));
	const bySize = [...queue].sort((a, b) => areas[b] - areas[a] || a - b), byLength = [...queue].sort((a, b) => longest(b) - longest(a) || a - b);
	const orders = queue.length && new Set(queue).size > 1 ? [bySize, byLength] : [queue];
	for (const order of orders) for (const prefer of preferences) if (!best || work < maxWork) offer(layOut(order, prefer, list => list));
	const random = sequence(queue.length);
	const variety = queue.length > 1 && (orders.length > 1 || queue.some(part => fits[part].length > 1));
	for (let count = 0; variety && count < maxLayouts && work < maxWork; count++) {
		const order = [...orders[count % orders.length]];
		for (let i = order.length - 1; i > 0; i--) if (random() < 0.2) {
			const other = Math.floor(random() * (i + 1));
			[order[i], order[other]] = [order[other], order[i]];
		}
		offer(layOut(order, preferences[count % 2], list => [list[Math.floor(random() * list.length)]]));
	}

	const left = parts.map(({ quantity }) => quantity);
	const places = (best?.puts ?? []).map(({ part, shape, x, y }): NestPlace => {
		left[part]--;
		return { part, turn: shape.turn, x: margin + x - shape.corner[0], y: margin + y - shape.corner[1] };
	});
	return { places, left, oversize, used: area(best?.puts ?? []) / (size[0] * size[1]) };
}
