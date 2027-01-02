export type Point2 = readonly [number, number];
/** A vertex of a path: x, y and the bulge of the arc to the next one, the tangent of a quarter of its angle, positive counterclockwise. */
export type Vertex = [number, number, number];

export interface PlanarPath {
	vertices: Vertex[];
	closed: boolean;
}

/** A piece of an edge as it is seen from above, with the circle it is on, if any. */
export interface PlanarSegment {
	a: Point2;
	b: Point2;
	circle?: { x: number; y: number; radius: number };
	/** Of an edge that is straight, so no arc may replace it. */
	straight?: boolean;
}

/** How far a path may be from the points it was made of, in mm. */
const fitTolerance = 0.002;
const joinTolerance = 2e-3;
const same = (a: Point2, b: Point2, tolerance: number) => Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance;
export const distance = (a: Point2, b: Point2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Numbers points so that those closer than `grid` are one. */
export class PointNumbers {
	readonly points: (readonly number[])[] = [];
	private readonly cells = new Map<string, number[]>();

	constructor(private readonly grid: number) {}

	of(point: readonly number[]): number {
		const cell = point.map(value => Math.floor(value / this.grid));
		const close = (other: number) => point.every((value, axis) => Math.abs(this.points[other][axis] - value) <= this.grid);
		for (let corner = 0; corner < 3 ** point.length; corner++) {
			const key = cell.map((value, axis) => value + [0, 1, -1][Math.floor(corner / 3 ** axis) % 3]).join();
			const found = this.cells.get(key)?.find(close);
			if (found !== undefined) return found;
		}
		const key = cell.join(), there = this.cells.get(key);
		if (there) there.push(this.points.length);
		else this.cells.set(key, [this.points.length]);
		return this.points.push(point) - 1;
	}
}

const reversedSegment = ({ a, b, ...rest }: PlanarSegment): PlanarSegment => ({ ...rest, a: b, b: a });
export const reversedSegments = (segments: readonly PlanarSegment[]): PlanarSegment[] => segments.map(reversedSegment).reverse();

/** The other way along the same path. A closed one still starts at the same vertex. */
export function reversedPath({ vertices, closed }: PlanarPath): PlanarPath {
	const count = vertices.length;
	return {
		closed,
		vertices: vertices.map((_, index): Vertex => {
			const from = closed ? (count - index) % count : count - 1 - index, piece = closed ? (from + count - 1) % count : from - 1;
			return [vertices[from][0], vertices[from][1], piece < 0 ? 0 : -vertices[piece][2] + 0];
		}),
	};
}

/** A closed path from its leftmost vertex on, which stays the same one when the part is built in another way. */
export function startedLeft({ vertices, closed }: PlanarPath): PlanarPath {
	if (!closed) return { vertices, closed };
	let start = 0;
	vertices.forEach(([x, y], index) => {
		const [left, low] = vertices[start];
		if (x < left - 1e-3 || (x < left + 1e-3 && y < low)) start = index;
	});
	return { closed, vertices: [...vertices.slice(start), ...vertices.slice(0, start)] };
}

/** The area inside of a closed path, positive when it goes counterclockwise. */
export function pathArea({ vertices }: PlanarPath): number {
	return vertices.reduce((sum, [x, y, bulge], index) => {
		const [nx, ny] = vertices[(index + 1) % vertices.length], sweep = 4 * Math.atan(bulge);
		const radius = bulge ? Math.hypot(nx - x, ny - y) * (1 + bulge * bulge) / (4 * Math.abs(bulge)) : 0;
		return sum + (x * ny - nx * y + radius * radius * (sweep - Math.sin(sweep))) / 2;
	}, 0);
}

/** Whether a place is inside of a closed path. */
export function pathContains({ vertices }: PlanarPath, [px, py]: Point2): boolean {
	// Arcs as short lines: what is asked about lies well inside or outside.
	const points = vertices.flatMap(([x, y, bulge], index): Point2[] => {
		if (!bulge) return [[x, y]];
		const [nx, ny] = vertices[(index + 1) % vertices.length], off = (1 - bulge * bulge) / (4 * bulge);
		const [cx, cy] = [(x + nx) / 2 - (ny - y) * off, (y + ny) / 2 + (nx - x) * off];
		return Array.from({ length: 16 }, (_, step) => {
			const turn = 4 * Math.atan(bulge) * step / 16, [sin, cos] = [Math.sin(turn), Math.cos(turn)];
			return [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos];
		});
	});
	return points.reduce((inside, [x, y], index) => {
		const [nx, ny] = points[(index + 1) % points.length];
		return (y <= py) !== (ny <= py) && x + (nx - x) * (py - y) / (ny - y) > px ? !inside : inside;
	}, false);
}

/** Chains given in any order and direction, joined where their ends meet. */
export function joinChains(chains: readonly PlanarSegment[][]): { segments: PlanarSegment[]; closed: boolean }[] {
	const left = chains.filter(chain => chain.length);
	const result: { segments: PlanarSegment[]; closed: boolean }[] = [];
	while (left.length) {
		let segments = left.shift()!;
		const closed = () => segments.length > 1 && same(segments[0].a, segments.at(-1)!.b, joinTolerance);
		for (let grown = true; grown && !closed();) {
			grown = false;
			for (let index = 0; index < left.length && !grown; index++) {
				const chain = left[index], start = chain[0].a, end = chain.at(-1)!.b;
				const tail = segments.at(-1)!.b, head = segments[0].a;
				const next = same(tail, start, joinTolerance) ? [...segments, ...chain] : same(tail, end, joinTolerance) ? [...segments, ...reversedSegments(chain)]
					: same(head, end, joinTolerance) ? [...chain, ...segments] : same(head, start, joinTolerance) ? [...reversedSegments(chain), ...segments] : undefined;
				if (!next) continue;
				segments = next;
				left.splice(index, 1);
				grown = true;
			}
		}
		result.push({ segments, closed: closed() });
	}
	return result;
}

/** The circle through three points, unless they are on a line. */
function circleThrough(a: Point2, b: Point2, c: Point2): { x: number; y: number; radius: number } | undefined {
	const [bx, by, cx, cy] = [b[0] - a[0], b[1] - a[1], c[0] - a[0], c[1] - a[1]];
	const twice = 2 * (bx * cy - by * cx);
	if (Math.abs(twice) < 1e-12) return;
	const x = (cy * (bx * bx + by * by) - by * (cx * cx + cy * cy)) / twice, y = (bx * (cx * cx + cy * cy) - cx * (bx * bx + by * by)) / twice;
	const radius = Math.hypot(x, y);
	return radius < 1e4 ? { x: a[0] + x, y: a[1] + y, radius } : undefined;
}

const turnBetween = (from: Point2, to: Point2, center: { x: number; y: number }) => {
	const a = [from[0] - center.x, from[1] - center.y], b = [to[0] - center.x, to[1] - center.y];
	return Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1]);
};

/** The fewest lines and arcs through points of a curve, none farther than the tolerance from a point or from a smooth curve through them. */
function fitPoints(points: readonly Point2[]): Vertex[] {
	const result: Vertex[] = [];
	for (let from = 0; from < points.length - 1;) {
		const lineFits = (to: number) => {
			const [a, b] = [points[from], points[to]], length = distance(a, b);
			if (length < 1e-9) return false;
			for (let index = from + 1; index < to; index++) {
				if (Math.abs((b[0] - a[0]) * (points[index][1] - a[1]) - (b[1] - a[1]) * (points[index][0] - a[0])) / length > fitTolerance / 4) return false;
			}
			return true;
		};
		const arcTo = (to: number): number | undefined => {
			const circle = circleThrough(points[from], points[(from + to) >> 1], points[to]);
			if (!circle) return;
			let sweep = 0;
			for (let index = from + 1; index <= to; index++) {
				if (Math.abs(Math.hypot(points[index][0] - circle.x, points[index][1] - circle.y) - circle.radius) > fitTolerance) return;
				const turn = turnBetween(points[index - 1], points[index], circle);
				// Corners of a polygon are on a circle too, but it turns sharply at them.
				if (Math.abs(turn) > 0.55 || (sweep && Math.sign(turn) !== Math.sign(sweep))) return;
				sweep += turn;
			}
			return Math.abs(sweep) <= Math.PI ? Math.tan(sweep / 4) : undefined;
		};
		let to = from + 1, bulge = 0;
		for (let next = from + 2; next < points.length && lineFits(next); next++) to = next;
		for (let next = from + 2; next < points.length; next++) {
			const arc = arcTo(next);
			if (arc === undefined) break;
			if (next > to) [to, bulge] = [next, arc];
		}
		result.push([points[from][0], points[from][1], bulge]);
		from = to;
	}
	return result;
}

/** Where two curves meet near a point that was taken from their chords. */
function junction(near: Point2, before: PlanarSegment, after: PlanarSegment): Point2 {
	const circles = [before, after].flatMap(({ circle }) => circle ? [circle] : []);
	const off = ({ x, y, radius }: typeof circles[number]) => Math.abs(distance(near, [x, y]) - radius);
	if (!circles.length || circles.every(circle => off(circle) < 1e-5)) return near;
	const [{ x, y, radius }] = circles;
	const candidates: Point2[] = [];
	const line = before.circle ? after : before;
	if (circles.length === 2) {
		const other = circles[1], apart = distance([x, y], [other.x, other.y]);
		const along = (apart * apart + radius * radius - other.radius * other.radius) / (2 * apart), aside = Math.sqrt(radius * radius - along * along);
		const [ux, uy] = [(other.x - x) / apart, (other.y - y) / apart];
		for (const side of [1, -1]) candidates.push([x + ux * along - uy * aside * side, y + uy * along + ux * aside * side]);
	} else if (line.straight) {
		const length = distance(line.a, line.b), [ux, uy] = [(line.b[0] - line.a[0]) / length, (line.b[1] - line.a[1]) / length];
		const along = (x - line.a[0]) * ux + (y - line.a[1]) * uy, [fx, fy] = [line.a[0] + ux * along, line.a[1] + uy * along];
		const aside = Math.sqrt(radius * radius - (fx - x) ** 2 - (fy - y) ** 2);
		for (const side of [1, -1]) candidates.push([fx + ux * aside * side, fy + uy * aside * side]);
	}
	const best = candidates.filter(point => distance(point, near) < 0.5).sort((a, b) => distance(a, near) - distance(b, near))[0];
	if (best) return best;
	const scale = radius / Math.max(1e-12, distance(near, [x, y]));
	return [x + (near[0] - x) * scale, y + (near[1] - y) * scale];
}

/** Exact lines and arcs where the edges have them, and arcs fitted to what other curves are made of. */
export function pathOf(segments: readonly PlanarSegment[], closed: boolean): PlanarPath {
	const alike = (one: PlanarSegment, other: PlanarSegment) => {
		if (one.circle || other.circle) {
			return Boolean(one.circle && other.circle) && Math.hypot(one.circle!.x - other.circle!.x, one.circle!.y - other.circle!.y) < 1e-3
				&& Math.abs(one.circle!.radius - other.circle!.radius) < 1e-3;
		}
		return Boolean(one.straight) === Boolean(other.straight);
	};
	let list = segments.filter(({ a, b }) => distance(a, b) > 1e-6);
	if (closed) {
		// Start between two curves, so that none is cut in two.
		const start = list.findIndex((segment, index) => !alike(list.at(index - 1)!, segment));
		if (start > 0) list = [...list.slice(start), ...list.slice(0, start)];
	}
	const runs: PlanarSegment[][] = [];
	for (const segment of list) {
		const last = runs.at(-1);
		if (last && alike(last.at(-1)!, segment)) last.push({ ...segment });
		else runs.push([{ ...segment }]);
	}
	runs.forEach((run, index) => {
		const before = runs[index - 1] ?? (closed && runs.length > 1 ? runs.at(-1) : undefined);
		if (before) run[0].a = before.at(-1)!.b = junction(run[0].a, before.at(-1)!, run[0]);
	});
	const vertices: Vertex[] = [];
	for (const run of runs) {
		const { circle, straight } = run[0];
		if (circle) {
			const on = ([x, y]: Point2): Point2 => {
				const scale = circle.radius / Math.max(1e-12, Math.hypot(x - circle.x, y - circle.y));
				return [circle.x + (x - circle.x) * scale, circle.y + (y - circle.y) * scale];
			};
			const turns = run.map(({ a, b }) => turnBetween(a, b, circle));
			const sweep = turns.reduce((sum, turn) => sum + turn, 0);
			const pieces = Math.max(1, Math.ceil(Math.abs(sweep) / Math.PI - 1e-6));
			const start = on(run[0].a), first = Math.atan2(start[1] - circle.y, start[0] - circle.x);
			for (let piece = 0; piece < pieces; piece++) {
				const angle = first + sweep * piece / pieces;
				vertices.push([
					...(piece ? [circle.x + circle.radius * Math.cos(angle), circle.y + circle.radius * Math.sin(angle)] as const : start), Math.tan(sweep / pieces / 4),
				]);
			}
		} else if (straight) {
			for (const { a, b } of run) {
				const [before, last] = [vertices.at(-2), vertices.at(-1)];
				// Go on with the line before.
				if (before && last && last[2] === 0 && before[2] === 0 && a !== run[0].a) {
					const length = Math.max(1e-9, distance(before as never, b as never));
					if (Math.abs((b[0] - before[0]) * (a[1] - before[1]) - (b[1] - before[1]) * (a[0] - before[0])) / length < 1e-5) continue;
				}
				vertices.push([a[0], a[1], 0]);
			}
		} else {
			vertices.push(...fitPoints([...run.map(({ a }) => a), run.at(-1)!.b]));
		}
	}
	if (!closed && runs.length) vertices.push([...runs.at(-1)!.at(-1)!.b, 0]);
	return { vertices, closed };
}

/** Twice the area inside of segments that close, positive when they go counterclockwise. */
export const signedArea = (segments: readonly PlanarSegment[]) => segments.reduce((sum, { a, b }) => sum + a[0] * b[1] - b[0] * a[1], 0);

interface Crossing {
	/** Points by number, as the grid joins them. */
	points: Point2[];
	edges: Map<string, PlanarSegment & { from: number; to: number }>;
}

/** Cut segments where they cross or touch, with points closer than the grid taken as one. */
function arrange(segments: readonly PlanarSegment[]): Crossing {
	const grid = 2e-4;
	const numbers = new PointNumbers(grid), points = numbers.points as unknown as Point2[];
	const numberOf = (point: Point2) => numbers.of(point);
	const list = segments.map(segment => ({ segment, from: numberOf(segment.a), to: numberOf(segment.b) })).filter(({ from, to }) => from !== to);
	// Cells about as large as a usual segment, so that each has few.
	const box = points.reduce(([x0, y0, x1, y1], [x, y]) => [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)], [Infinity, Infinity, -Infinity, -Infinity]);
	const cell = Math.max((box[2] - box[0] + box[3] - box[1]) / 2 / Math.max(1, Math.sqrt(list.length)), 1e-3);
	const cells = new Map<number, number[]>();
	const columns = Math.ceil((box[2] - box[0]) / cell) + 3;
	const cellsOf = (a: Point2, b: Point2, visit: (key: number) => void) => {
		const at = (value: number, low: number) => Math.floor((value - low) / cell) + 1;
		const [x0, x1] = [Math.min(a[0], b[0]) - grid, Math.max(a[0], b[0]) + grid];
		for (let x = at(x0, box[0]); x <= at(x1, box[0]); x++) {
			// Only the rows that the segment reaches in this column.
			const [left, right] = [box[0] + (x - 1) * cell - grid, box[0] + x * cell + grid];
			const level = (place: number) => Math.abs(b[0] - a[0]) < grid ? undefined : a[1] + (b[1] - a[1]) * Math.min(1, Math.max(0, (place - a[0]) / (b[0] - a[0])));
			const [p, q] = [level(left) ?? a[1], level(right) ?? b[1]];
			for (let y = at(Math.min(p, q) - grid, box[1]); y <= at(Math.max(p, q) + grid, box[1]); y++) visit(y * columns + x);
		}
	};
	list.forEach((entry, index) => cellsOf(points[entry.from], points[entry.to], key => {
		const there = cells.get(key);
		if (there) there.push(index);
		else cells.set(key, [index]);
	}));
	const cuts = list.map((): { at: number; point: number }[] => []);
	const cutAt = (index: number, point: number) => {
		const { from, to } = list[index];
		if (point === from || point === to) return;
		const [a, b, p] = [points[from], points[to], points[point]], length = distance(a, b);
		const at = ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / length;
		const off = Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / length;
		if (at > 0 && at < length && off <= grid * 1.5) cuts[index].push({ at, point });
	};
	const seen = new Set<number>();
	for (const members of cells.values()) for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
		const [one, other] = [members[i], members[j]], pair = one * list.length + other;
		if (seen.has(pair)) continue;
		seen.add(pair);
		const first = list[one], second = list[other];
		for (const point of [second.from, second.to]) cutAt(one, point);
		for (const point of [first.from, first.to]) cutAt(other, point);
		if (new Set([first.from, first.to, second.from, second.to]).size < 4) continue;
		const [a, b, c, d] = [points[first.from], points[first.to], points[second.from], points[second.to]];
		const cross = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
		if (Math.abs(cross) < 1e-12) continue;
		const t = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / cross, u = ((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / cross;
		if (t <= 0 || t >= 1 || u <= 0 || u >= 1) continue;
		const point = numberOf([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
		cutAt(one, point);
		cutAt(other, point);
	}
	const edges: Crossing['edges'] = new Map();
	list.forEach(({ segment, from, to }, index) => {
		const places = [from, ...cuts[index].sort((a, b) => a.at - b.at).map(({ point }) => point), to];
		for (let place = 1; place < places.length; place++) {
			const [a, b] = [places[place - 1], places[place]];
			const key = a < b ? `${a},${b}` : `${b},${a}`;
			const known = edges.get(key);
			// Of edges over each other, one that says what it is counts.
			if (a !== b && (!known || (!known.circle && !known.straight))) edges.set(key, { ...segment, a: points[a], b: points[b], from: a, to: b });
		}
	});
	return { points, edges };
}

/** The outer borders, counterclockwise, of what a tangle of closed borders covers. */
export function outerBorders(segments: readonly PlanarSegment[]): PlanarSegment[][] {
	const { points, edges } = arrange(segments);
	const around = new Map<number, { to: number; angle: number; edge: PlanarSegment & { from: number } }[]>();
	for (const edge of edges.values()) for (const [from, to] of [[edge.from, edge.to], [edge.to, edge.from]]) {
		const spoke = { to, edge, angle: Math.atan2(points[to][1] - points[from][1], points[to][0] - points[from][0]) };
		const there = around.get(from);
		if (there) there.push(spoke);
		else around.set(from, [spoke]);
	}
	const result: PlanarSegment[][] = [];
	const left = new Set(around.keys());
	while (left.size) {
		let start = -1;
		for (const point of left) if (start < 0 || points[point][1] < points[start][1] || (points[point][1] === points[start][1] && points[point][0] < points[start][0])) start = point;
		const border: PlanarSegment[] = [];
		// Nothing is below the lowest point: from there, always take the way farthest to the right.
		let at = start, back = -Math.PI / 2, first: string | undefined;
		for (let steps = 0; steps <= edges.size * 2; steps++) {
			const turn = (angle: number) => ((angle - back) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) || 2 * Math.PI;
			const next = around.get(at)!.reduce((best, spoke) => turn(spoke.angle) < turn(best.angle) ? spoke : best);
			const key = `${at},${next.to}`;
			if (key === first) break;
			first ??= key;
			border.push(next.edge.from === at ? next.edge : reversedSegment(next.edge));
			back = Math.atan2(points[at][1] - points[next.to][1], points[at][0] - points[next.to][0]);
			at = next.to;
		}
		if (Math.abs(signedArea(border)) > 1e-6) result.push(border.map(({ a, b, circle, straight }) => ({ a, b, circle, straight })));
		// What is joined to this border or inside of it is no border of its own.
		const joined = [start];
		left.delete(start);
		while (joined.length) for (const { to } of around.get(joined.pop()!)!) if (left.delete(to)) joined.push(to);
		for (const point of left) if (contains(border, points[point])) left.delete(point);
	}
	return result;
}

export function contains(border: readonly PlanarSegment[], [x, y]: Point2): boolean {
	let inside = false;
	for (const { a, b } of border) if ((a[1] > y) !== (b[1] > y) && x < a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])) inside = !inside;
	return inside;
}
