import { Vector3 } from 'three';
import { fitCircle, type Vec2 } from './meshFit';
import type { RegionFinder } from './meshRecognition';
import { distanceTo, exactTolerance, MeshRegions, outwardAt, type MeshRegion, type MeshTopology } from './meshRegion';
import { ScanRegions } from './meshScan';
import { triangleNormal } from './meshShape';
import type { Point3 } from './modelProtocol';
import { recognizeScan } from './scanOutline';
import type { Coordinates, Segment } from './sketchProtocol';

/** The plane of a sketch in the coordinates of a mesh. The axes are as long as a millimeter is there. */
export interface MeshFrame {
	origin: Point3;
	x: Point3;
	y: Point3;
}

export type SectionSegment = Exclude<Segment, { type: 'conic' }>;
/** One line, arc or circle, or the pieces of a spline, in the coordinates of the sketch. */
export type SectionCurve = SectionSegment[];

/** An outline of a section, in order. */
export interface SectionLoop {
	closed: boolean;
	curves: SectionCurve[];
}

/** Points of an exact mesh are this near to the curve they stand for. */
const exact = 2e-4;
/** A chord of an arc turns by no more than this: a hexagon is not a circle. */
const maxTurn = Math.PI / 6 * 1.02;
/** Walls whose normals lean out of the plane by less than this sine may be square to it. */
const wallLean = 0.57;
/** Recognizing a surface takes time, and a scan has thousands of them. */
const maxRegions = 300;

/** A place where the section crosses an edge of the mesh. */
interface Crossing {
	at: Vec2;
	/** The ends of the edge, if the triangles beside it may stand square to the plane, looked at along the normal. */
	ends?: { vertex: number; at: Vec2 }[];
	/** The triangles that the section comes from and goes on to. */
	triangles: number[];
}

interface Outline<P> {
	closed: boolean;
	points: P[];
}

type Piece =
	| { kind: 'arc'; center: Vec2; radius: number; from: number; to: number; whole: boolean; weak: boolean }
	| { kind: 'line'; from: number; to: number };

interface Fitted {
	points: Vec2[];
	pieces: Piece[];
}

const apart = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
/** How sharply a way through three points turns. */
const turnAt = (a: Vec2, b: Vec2, c: Vec2) => {
	const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
	return Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
};

class MeshCut {
	private readonly normal: Vector3;
	private readonly origin: Vector3;
	private readonly x: Vector3;
	private readonly y: Vector3;
	private readonly heights: Float64Array;
	/** Vertices this near to the plane are on it, in millimeters. */
	readonly near: number;
	/** What rounding does to places in the section. */
	readonly noise: number;

	constructor(private readonly mesh: MeshTopology, frame: MeshFrame) {
		this.origin = new Vector3(...frame.origin);
		const x = new Vector3(...frame.x), y = new Vector3(...frame.y);
		const unit = x.length();
		// Products with these give millimeters.
		this.x = x.divideScalar(unit * unit);
		this.y = y.divideScalar(y.lengthSq());
		this.normal = this.x.clone().cross(this.y).normalize().divideScalar(unit);
		const { positions } = mesh.data;
		this.heights = new Float64Array(positions.length / 3);
		let largest = 0;
		for (const value of positions) largest = Math.max(largest, Math.abs(value));
		this.near = Math.max(exact, largest / unit * 2.4e-7);
		this.noise = Math.max(4e-6, largest / unit * 1e-6);
		const { normal, origin } = this;
		const offset = normal.dot(origin);
		for (let vertex = 0, at = 0; at < positions.length; vertex++, at += 3) {
			const height = positions[at] * normal.x + positions[at + 1] * normal.y + positions[at + 2] * normal.z - offset;
			this.heights[vertex] = Math.abs(height) < this.near ? 0 : height;
		}
	}

	private flat(x: number, y: number, z: number): Vec2 {
		x -= this.origin.x;
		y -= this.origin.y;
		z -= this.origin.z;
		return [x * this.x.x + y * this.x.y + z * this.x.z, x * this.y.x + y * this.y.y + z * this.y.z];
	}

	private vertex(index: number): Vec2 {
		const { positions } = this.mesh.data;
		return this.flat(positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2]);
	}

	/** Whether triangles lie on the plane. */
	get touches(): boolean {
		const { indices } = this.mesh.data;
		for (let at = 0; at < indices.length; at += 3) {
			if (!this.heights[indices[at]] && !this.heights[indices[at + 1]] && !this.heights[indices[at + 2]]) return true;
		}
		return false;
	}

	/** The outlines just below the plane, or just above it: neither has a vertex on it. */
	outlines(side: -1 | 1): Outline<Crossing>[] {
		const { heights, normal } = this;
		const { data } = this.mesh;
		const { indices } = data;
		const count = heights.length;
		const isUp = (vertex: number) => heights[vertex] > 0 || (heights[vertex] === 0 && side < 0);
		// Crossings are told apart by the edges they are on, so that outlines join without a tolerance.
		const crossings = new Map<number, Crossing & { wall: boolean; low: number; high: number }>();
		const cross = (from: number, to: number): number => {
			const low = Math.min(from, to), high = Math.max(from, to), key = low * count + high;
			if (!crossings.has(key)) {
				const share = heights[low] === heights[high] ? 0 : heights[low] / (heights[low] - heights[high]);
				const a = this.vertex(low), b = this.vertex(high);
				crossings.set(key, { at: [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share], triangles: [], wall: true, low, high });
			}
			return key;
		};
		const steps = new Map<number, { to: number; triangle: number }[]>();
		const entered = new Set<number>();
		const facing = new Vector3();
		const unit = normal.length();
		for (let triangle = 0; triangle < indices.length / 3; triangle++) {
			const corners = [indices[triangle * 3], indices[triangle * 3 + 1], indices[triangle * 3 + 2]];
			const up = corners.map(isUp);
			if (up[0] === up[1] && up[1] === up[2]) continue;
			let from = -1, to = -1;
			for (let corner = 0; corner < 3; corner++) {
				const next = (corner + 1) % 3;
				if (up[corner] && !up[next]) from = cross(corners[corner], corners[next]);
				else if (!up[corner] && up[next]) to = cross(corners[corner], corners[next]);
			}
			triangleNormal(data, triangle, facing);
			const wall = facing.lengthSq() > 0 && Math.abs(facing.dot(normal)) < wallLean * unit;
			for (const key of [from, to]) if (!wall) crossings.get(key)!.wall = false;
			const known = steps.get(from);
			if (known) known.push({ to, triangle });
			else steps.set(from, [{ to, triangle }]);
			entered.add(to);
		}
		const outlines: Outline<Crossing>[] = [];
		const crossing = (key: number): Crossing => {
			const { at, wall, low, high } = crossings.get(key)!;
			return { at, triangles: [], ...(wall ? { ends: [low, high].map(vertex => ({ vertex, at: this.vertex(vertex) })) } : {}) };
		};
		// Outlines of an open mesh are followed from their ends.
		for (const start of [...[...steps.keys()].filter(key => !entered.has(key)), ...steps.keys()]) {
			while (steps.get(start)?.length) {
				const points = [crossing(start)];
				let key = start, closed = false;
				for (let step = steps.get(key)?.pop(); step; step = steps.get(key)?.pop()) {
					points.at(-1)!.triangles.push(step.triangle);
					key = step.to;
					if (key === start) {
						points[0].triangles.unshift(step.triangle);
						closed = true;
						break;
					}
					points.push({ ...crossing(key), triangles: [step.triangle] });
				}
				outlines.push({ closed, points });
			}
		}
		return outlines;
	}

	/**
	 * Move a point of the plane onto surfaces of the mesh, staying in the plane. A cut runs along the
	 * chords of a round surface; the surface itself is a little off them.
	 */
	onSurfaces(point: Vec2, shapes: readonly MeshRegion['shape'][]): Vec2 {
		const at = new Vector3().copy(this.origin).addScaledVector(this.x, point[0] / this.x.lengthSq()).addScaledVector(this.y, point[1] / this.y.lengthSq());
		const start = at.clone();
		const up = this.normal.clone().normalize();
		const along = new Vector3();
		for (let step = 0; step < (shapes.length > 1 ? 12 : 4); step++) {
			for (const shape of shapes) {
				let distance: number;
				if (shape.kind === 'plane') {
					along.set(...shape.direction);
					distance = at.clone().sub(new Vector3(...shape.origin)).dot(along);
				} else {
					along.copy(outwardAt(shape, at));
					distance = distanceTo(shape)(at);
				}
				along.addScaledVector(up, -along.dot(up));
				const slope = along.lengthSq();
				if (slope > 0.01) at.addScaledVector(along, -distance / slope);
			}
		}
		const moved = this.flat(at.x, at.y, at.z);
		// A place that went far was not on the surface.
		return Number.isFinite(moved[0]) && Number.isFinite(moved[1]) && start.distanceTo(at) < this.mesh.size * 0.05 ? moved : point;
	}
}

/** Vertices of walls that are square to the plane, seen along its normal, are on the true curve. Cuts are on its chords. */
function onWalls({ closed, points }: Outline<Crossing>): Outline<Vec2> {
	const placed: { along: number; at: Vec2 }[] = [];
	const seen = new Set<number>();
	const count = points.length;
	let length = 0;
	points.forEach((point, index) => {
		if (index) length += apart(points[index - 1].at, point.at);
		if (!point.ends) {
			placed.push({ along: length, at: point.at });
			return;
		}
		const before = points[index ? index - 1 : closed ? count - 1 : 0].at, after = points[index < count - 1 ? index + 1 : closed ? 0 : count - 1].at;
		const span = apart(before, after) || 1;
		for (const { vertex, at } of point.ends) {
			if (seen.has(vertex)) continue;
			seen.add(vertex);
			const offset = ((at[0] - point.at[0]) * (after[0] - before[0]) + (at[1] - point.at[1]) * (after[1] - before[1])) / span;
			placed.push({ along: length + offset, at });
		}
	});
	if (closed && count) {
		length += apart(points[count - 1].at, points[0].at);
		if (length) for (const entry of placed) entry.along = (entry.along % length + length) % length;
	}
	return { closed, points: placed.sort((a, b) => a.along - b.along).map(({ at }) => at) };
}

/**
 * Join open outlines whose ends are near to each other: the mesh has a crack or a small hole there.
 * Nothing is put in the gap, so what runs across it is told from the points on both sides.
 */
function bridged<P>(outlines: readonly Outline<P>[], place: (point: P) => Vec2, gap: number): Outline<P>[] {
	const open = outlines.filter(({ closed, points }) => !closed && points.length > 1);
	// All outlines go the same way around, so an end only meets a beginning.
	const joints = open.length > 2000 ? [] : open.flatMap((one, from) => open.flatMap((two, to) => {
		const distance = apart(place(one.points[one.points.length - 1]), place(two.points[0]));
		if (distance > gap) return [];
		if (from === to && one.points.reduce((sum, point, index) => index ? sum + apart(place(one.points[index - 1]), place(point)) : 0, 0) < 3 * distance) return [];
		return [{ from, to, distance }];
	})).sort((a, b) => a.distance - b.distance);
	const after = new Map<number, number>(), before = new Set<number>();
	for (const { from, to } of joints) {
		if (after.has(from) || before.has(to)) continue;
		after.set(from, to);
		before.add(to);
	}
	const done = new Set<number>();
	const joined = [...open.keys()].sort((a, b) => Number(before.has(a)) - Number(before.has(b))).flatMap((start): Outline<P>[] => {
		if (done.has(start)) return [];
		const points: P[] = [];
		let at: number | undefined = start;
		while (at !== undefined && !done.has(at)) {
			done.add(at);
			points.push(...open[at].points);
			at = after.get(at);
		}
		return [{ closed: at === start, points }];
	});
	return [...outlines.filter(({ closed }) => closed), ...joined];
}

/** Leave out points that repeat or are on straight runs. */
function simplify({ closed, points }: Outline<Vec2>, tolerance: number): Outline<Vec2> {
	let kept = points.filter((point, index) => index ? apart(point, points[index - 1]) > tolerance : !closed || apart(point, points[points.length - 1]) > tolerance);
	const straight = (a: Vec2, b: Vec2, c: Vec2) => {
		const length = apart(a, c);
		if (length < tolerance) return false;
		const share = ((c[0] - a[0]) * (b[0] - a[0]) + (c[1] - a[1]) * (b[1] - a[1])) / (length * length);
		return share >= 0 && share <= 1 && Math.abs((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / length < tolerance;
	};
	for (let changed = true; changed && kept.length > 3;) {
		changed = false;
		const next: Vec2[] = [];
		kept.forEach((point, index) => {
			const last = index === kept.length - 1;
			if ((closed || (index && !last)) && straight(next.at(-1) ?? kept[kept.length - 1], point, kept[last ? 0 : index + 1])) changed = true;
			else next.push(point);
		});
		kept = next;
	}
	return { closed, points: kept };
}

/** The arc that a run of points stands for, if it is one. */
function arcThrough(points: readonly Vec2[], tolerance: number, whole = false): { center: Vec2; radius: number; error: number } | undefined {
	const circle = fitCircle(points);
	if (!circle || circle.error > tolerance) return undefined;
	const { center, radius } = circle;
	const chords: number[] = [];
	let way = 0;
	for (let index = 1; index < points.length; index++) {
		const a = points[index - 1], b = points[index];
		const chord = apart(a, b);
		if (chord > 2 * radius || 2 * Math.asin(Math.min(1, chord / 2 / radius)) > maxTurn) return undefined;
		const side = Math.sign((a[0] - center[0]) * (b[1] - center[1]) - (a[1] - center[1]) * (b[0] - center[0]));
		if (way && side !== way) return undefined;
		way = side;
		chords.push(chord);
	}
	if (!whole) {
		// A straight run beside an arc can happen to fit: it is much longer than the chords.
		chords.sort((a, b) => a - b);
		if (chords[chords.length - 1] > 3 * chords[Math.floor(0.75 * (chords.length - 1))]) return undefined;
	}
	return circle;
}

function evenChords(points: readonly Vec2[]): boolean {
	let low = Infinity, high = 0;
	for (let index = 1; index < points.length; index++) {
		const chord = apart(points[index - 1], points[index]);
		low = Math.min(low, chord);
		high = Math.max(high, chord);
	}
	return high < low * 1.02;
}

function isStraight(points: readonly Vec2[], tolerance: number): boolean {
	const a = points[0], b = points[points.length - 1], length = apart(a, b);
	let before = 0;
	return length > 0 && points.every(([x, y]) => {
		const along = ((x - a[0]) * (b[0] - a[0]) + (y - a[1]) * (b[1] - a[1])) / length, ahead = along >= before;
		before = along;
		return ahead && Math.abs((x - a[0]) * (b[1] - a[1]) - (y - a[1]) * (b[0] - a[0])) / length <= tolerance;
	});
}

/** Tell the lines, arcs and circles that an outline is made of. */
function recognize({ closed, points: outline }: Outline<Vec2>, tolerance: number): Fitted {
	const count = outline.length;
	if (count < 2) return { points: outline, pieces: [] };
	const allowed = tolerance > exact ? [exact, tolerance] : [tolerance];
	/** An arc that was made as long as the tolerance allows is a piece of some other curve. */
	const isWeak = (error: number, limit: number) => error > limit * 0.4;
	let points = outline;
	if (closed) {
		if (count < 3) return { points: outline, pieces: [] };
		if (count >= 8) {
			for (const limit of allowed) {
				const circle = arcThrough([...outline, outline[0]], limit, true);
				if (circle) return { points: [...outline, outline[0]], pieces: [{ kind: 'arc', center: circle.center, radius: circle.radius, from: 0, to: count, whole: true, weak: false }] };
			}
		}
		// Start where no arc can run through: at a corner, or else at the end of the longest side.
		let start = 0, most = -1;
		outline.forEach((point, index) => {
			const before = outline[(index + count - 1) % count];
			const turn = turnAt(before, point, outline[(index + 1) % count]);
			const score = (turn > maxTurn ? 1e9 * (1 + turn) : 0) + apart(before, point);
			if (score > most) [most, start] = [score, index];
		});
		points = [...outline.slice(start), ...outline.slice(0, start), outline[start]];
	}
	const longest = (from: number, limit: number): (Piece & { kind: 'arc' }) | undefined => {
		const fits = (to: number) => to < points.length ? arcThrough(points.slice(from, to + 1), limit) : undefined;
		// Four points of a figure with a mirror line are always on a circle: only equal chords are meant to be.
		let to = from + 3;
		let best = fits(to);
		if (!best) return undefined;
		const first = evenChords(points.slice(from, to + 1));
		let step = 1;
		for (let next = fits(to + step); next; next = fits(to + step)) {
			[best, to] = [next, to + step];
			step *= 2;
		}
		for (step = Math.floor(step / 2); step >= 1; step = Math.floor(step / 2)) {
			const next = fits(to + step);
			if (next) [best, to] = [next, to + step];
		}
		return to > from + 3 || first
			? { kind: 'arc', center: best.center, radius: best.radius, from, to, whole: false, weak: isWeak(best.error, limit) } : undefined;
	};
	const pieces: Piece[] = [];
	for (let at = 0; at < points.length - 1;) {
		let best: Piece | undefined;
		for (const limit of allowed) if ((best = longest(at, limit))) break;
		best ??= { kind: 'line', from: at, to: at + 1 };
		const before = pieces.at(-1);
		// A file with few digits bends its straight lines a little.
		if (best.kind === 'line' && before?.kind === 'line' && isStraight(points.slice(before.from, best.to + 1), exact)) before.to = best.to;
		else pieces.push(best);
		at = best.to;
	}
	return { points, pieces };
}

/** Runs of pieces that are only near to a smooth curve which is neither a line nor an arc. */
function smoothRuns({ points, pieces }: Fitted): [number, number][] {
	const runs: [number, number][] = [];
	const longest = ({ from, to }: Piece) => {
		let most = 0;
		for (let index = from; index < to; index++) most = Math.max(most, apart(points[index], points[index + 1]));
		return most;
	};
	const loose = (piece: Piece) => piece.kind === 'line' || piece.weak;
	for (let first = 0; first < pieces.length;) {
		if (!loose(pieces[first])) {
			first++;
			continue;
		}
		let last = first;
		while (last + 1 < pieces.length && loose(pieces[last + 1])) {
			const joint = pieces[last + 1].from;
			const one = longest(pieces[last]), two = longest(pieces[last + 1]);
			if (turnAt(points[joint - 1], points[joint], points[joint + 1]) > maxTurn || Math.max(one, two) > 3 * Math.min(one, two)) break;
			last++;
		}
		const run = pieces.slice(first, last + 1);
		const weak = run.filter(({ kind }) => kind === 'arc').length;
		if (weak >= 2 || (weak && run.length > 1) || run.length >= 5) runs.push([first, last]);
		first = last + 1;
	}
	return runs;
}

/** Bezier pieces through points of a smooth curve, as few as stay near to all of them. */
function splineThrough(points: readonly Vec2[], tolerance: number): SectionSegment[] {
	const count = points.length;
	const closed = apart(points[0], points[count - 1]) < 1e-9 && turnAt(points[count - 2], points[0], points[1]) <= maxTurn;
	/** The way the circle through a point and those beside it goes there. */
	const tangents = points.map((_, index): Vec2 => {
		const edge = !closed && (index === 0 || index === count - 1);
		const middle = edge ? (index ? count - 2 : 1) : index;
		const a = points[middle ? middle - 1 : count - 2], b = points[middle], c = points[middle < count - 1 ? middle + 1 : 1];
		const one = apart(a, b) || 1e-12, two = apart(b, c) || 1e-12;
		const u: Vec2 = [(b[0] - a[0]) / one, (b[1] - a[1]) / one], v: Vec2 = [(c[0] - b[0]) / two, (c[1] - b[1]) / two];
		let tangent: Vec2 = [(u[0] * two + v[0] * one) / (one + two), (u[1] * two + v[1] * one) / (one + two)];
		// At an end the way goes on turning as it did in the middle.
		if (edge) {
			const chord = index ? v : u;
			const share = 2 * (chord[0] * tangent[0] + chord[1] * tangent[1]);
			tangent = [share * chord[0] - tangent[0], share * chord[1] - tangent[1]];
		}
		const length = Math.hypot(...tangent) || 1;
		return [tangent[0] / length, tangent[1] / length];
	});
	const span = (from: number, to: number): { segment: SectionSegment; error: number } => {
		const a = points[from], b = points[to], u = tangents[from], v = tangents[to];
		const along = [0];
		for (let index = from + 1; index <= to; index++) along.push(along[along.length - 1] + apart(points[index - 1], points[index]));
		const total = along[along.length - 1] || 1;
		let shares = along.map(length => length / total);
		let best: { segment: SectionSegment; error: number } | undefined;
		for (let pass = 0; pass < 4; pass++) {
			let uu = 0, uv = 0, vv = 0, right1 = 0, right2 = 0;
			for (let index = 1; index < shares.length - 1; index++) {
				const t = shares[index], s = 1 - t;
				const f1 = 3 * s * s * t, f2 = 3 * s * t * t, start = s * s * s + f1, end = t * t * t + f2;
				const dx = points[from + index][0] - a[0] * start - b[0] * end, dy = points[from + index][1] - a[1] * start - b[1] * end;
				uu += f1 * f1;
				uv -= f1 * f2 * (u[0] * v[0] + u[1] * v[1]);
				vv += f2 * f2;
				right1 += f1 * (dx * u[0] + dy * u[1]);
				right2 -= f2 * (dx * v[0] + dy * v[1]);
			}
			const determinant = uu * vv - uv * uv;
			let one = (right1 * vv - right2 * uv) / determinant, two = (uu * right2 - uv * right1) / determinant;
			if (!(one > total * 0.05 && two > total * 0.05 && one < total && two < total)) one = two = total / 3;
			const p1: Coordinates = [a[0] + u[0] * one, a[1] + u[1] * one], p2: Coordinates = [b[0] - v[0] * two, b[1] - v[1] * two];
			const place = (t: number): Vec2 => {
				const s = 1 - t, c0 = s * s * s, c1 = 3 * s * s * t, c2 = 3 * s * t * t, c3 = t * t * t;
				return [c0 * a[0] + c1 * p1[0] + c2 * p2[0] + c3 * b[0], c0 * a[1] + c1 * p1[1] + c2 * p2[1] + c3 * b[1]];
			};
			let error = 0;
			const next = shares.map((share, index) => {
				if (!index || index === shares.length - 1) return share;
				const target = points[from + index];
				let t = share;
				for (let step = 0; step < 3; step++) {
					const [x, y] = place(t), [ahead, up] = place(t + 1e-5), [behind, down] = place(t - 1e-5);
					const slope: Vec2 = [(ahead - behind) / 2e-5, (up - down) / 2e-5];
					t = Math.max(0, Math.min(1, t + ((target[0] - x) * slope[0] + (target[1] - y) * slope[1]) / (slope[0] ** 2 + slope[1] ** 2 || 1)));
				}
				error = Math.max(error, apart(place(t), target));
				return t;
			});
			if (!best || error < best.error) best = { segment: { type: 'cubic', p0: [...a], p1, p2, p3: [...b] }, error };
			if (error <= tolerance) break;
			shares = next;
		}
		return best!;
	};
	const segments: SectionSegment[] = [];
	for (let from = 0; from < count - 1;) {
		let to = from + 1, best = span(from, to), step = 1;
		const longer = (next: number) => {
			const found = next < count && next - from <= 64 ? span(from, next) : undefined;
			return found && found.error <= tolerance ? found : undefined;
		};
		for (let next = longer(to + step); next; next = longer(to + step)) {
			[best, to] = [next, to + step];
			step *= 2;
		}
		for (step = Math.floor(step / 2); step >= 1; step = Math.floor(step / 2)) {
			const next = longer(to + step);
			if (next) [best, to] = [next, to + step];
		}
		segments.push(best.segment);
		from = to;
	}
	return segments;
}

/** The curves of an outline, with the ends of neighbors in the same places. */
function curvesOf({ closed }: Outline<unknown>, fitted: Fitted, tolerance: number, runs = smoothRuns(fitted)): SectionCurve[] {
	const { points, pieces } = fitted;
	const curves: (Piece | { kind: 'spline'; from: number; to: number })[] = [];
	for (let index = 0; index < pieces.length; index++) {
		const run = runs.find(([first]) => first === index);
		if (!run) {
			curves.push(pieces[index]);
			continue;
		}
		curves.push({ kind: 'spline', from: pieces[run[0]].from, to: pieces[run[1]].to });
		index = run[1];
	}
	// Arcs are as they were fitted. What meets them comes to them.
	const joints = curves.map(({ from }) => points[from]);
	if (!closed && curves.length) joints.push(points[curves[curves.length - 1].to]);
	const onto = (curve: typeof curves[number] | undefined, [x, y]: Vec2): Vec2 => {
		if (curve?.kind !== 'arc') return [x, y];
		const dx = x - curve.center[0], dy = y - curve.center[1], length = Math.hypot(dx, dy) || 1;
		return [curve.center[0] + dx * curve.radius / length, curve.center[1] + dy * curve.radius / length];
	};
	const placed = joints.map((point, index) => {
		const before = curves[index ? index - 1 : closed ? curves.length - 1 : -1], after = curves[index];
		for (let step = 0; step < (before?.kind === 'arc' && after?.kind === 'arc' ? 16 : 1); step++) point = onto(after, onto(before, point));
		return point;
	});
	return curves.map((curve, index): SectionCurve => {
		const a = placed[index], b = placed[index + 1] ?? placed[0];
		if (curve.kind === 'line') return [{ type: 'line', a: [...a], b: [...b] }];
		if (curve.kind === 'spline') {
			const through = points.slice(curve.from, curve.to + 1);
			through[0] = a;
			through[through.length - 1] = b;
			return splineThrough(through, tolerance / 5);
		}
		let [x, y] = curve.center;
		if (curve.whole) return [{ type: 'arc', center: [x, y], radius: curve.radius, start: 0, sweep: 2 * Math.PI }];
		const middle = points[Math.floor((curve.from + curve.to) / 2)];
		// Two arcs that were fitted apart may miss each other by a hair. One of the same radius goes through both ends.
		const chord = apart(a, b);
		if (Math.max(...[a, b].map(end => Math.abs(apart(end, curve.center) - curve.radius))) > 1e-7 && chord > 0 && chord < 2 * curve.radius) {
			const height = Math.sqrt(curve.radius ** 2 - chord ** 2 / 4);
			const across: Vec2 = [(a[1] - b[1]) / chord * height, (b[0] - a[0]) / chord * height];
			const side = Math.sign((x - (a[0] + b[0]) / 2) * across[0] + (y - (a[1] + b[1]) / 2) * across[1]) || 1;
			[x, y] = [(a[0] + b[0]) / 2 + across[0] * side, (a[1] + b[1]) / 2 + across[1] * side];
		}
		const start = Math.atan2(a[1] - y, a[0] - x);
		const ahead = (point: Vec2) => (Math.atan2(point[1] - y, point[0] - x) - start + 4 * Math.PI) % (2 * Math.PI);
		const end = ahead(b);
		return [{ type: 'arc', center: [x, y], radius: curve.radius, start, sweep: ahead(middle) <= end ? end : end - 2 * Math.PI }];
	});
}

/** The outlines of a scan. Its points stray, and faces are not flat: on one, the plane would cut every bump. */
function sectionScan(mesh: MeshTopology, frame: MeshFrame, tolerance: number, regions: ScanRegions): SectionLoop[] {
	const scale = 1 / Math.hypot(...frame.x);
	const normal = new Vector3(...frame.x).cross(new Vector3(...frame.y)).normalize();
	const beside = (distance: number): MeshFrame => ({ ...frame, origin: new Vector3(...frame.origin).addScaledVector(normal, distance / scale).toArray() });
	// On a face, both sides of it show, as they do for an exact mesh.
	const levels = regions.hasFace(new Vector3(...frame.origin), normal, scale) ? [-1.5 * tolerance, 1.5 * tolerance] : [0];
	const loops: { loop: SectionLoop; points: Vec2[] }[] = [];
	for (const level of levels) {
		const cut = new MeshCut(mesh, beside(level));
		const outlines = cut.outlines(-1).map(({ closed, points }): Outline<Vec2> => ({ closed, points: points.map(({ at }) => at) }));
		const steps = outlines.flatMap(({ points }) => points.slice(1).map((point, index) => apart(points[index], point))).sort((a, b) => a - b);
		const gap = Math.max(10 * tolerance, 8 * (steps[steps.length >> 1] ?? 0));
		for (const outline of bridged(outlines, point => point, gap)) {
			const { points } = simplify(outline, cut.noise);
			if (points.length < 2) continue;
			const [width, height] = [0, 1].map(axis => {
				let low = Infinity, high = -Infinity;
				for (const point of points) [low, high] = [Math.min(low, point[axis]), Math.max(high, point[axis])];
				return high - low;
			});
			// Specks beside the surface are not part of it.
			if (Math.hypot(width, height) < 5 * tolerance) continue;
			const same = loops.some(known => {
				const [few, many] = [known.points, points].sort((a, b) => a.length - b.length);
				const step = Math.ceil(few.length / 60);
				return known.loop.closed === outline.closed && Math.abs(few.length / many.length - 1) < 0.25
					&& few.every((point, index) => index % step !== 0 || many.some(other => apart(point, other) < 3 * tolerance + 2 * steps[steps.length >> 1]));
			});
			if (same) continue;
			const curves = curvesOf(outline, recognizeScan({ closed: outline.closed, points }, tolerance), tolerance, []);
			if (curves.length) loops.push({ loop: { closed: outline.closed, curves }, points });
		}
	}
	return loops.map(({ loop }) => loop);
}

/**
 * Cut a mesh with the plane of a sketch, and tell what lines, arcs and circles the outlines are.
 * On a face of the mesh this gives what is just below the plane and what is just above it.
 */
export function sectionMesh(mesh: MeshTopology, frame: MeshFrame, tolerance = exactTolerance, regions: RegionFinder = new MeshRegions(mesh, tolerance)): SectionLoop[] {
	if (regions instanceof ScanRegions) return sectionScan(mesh, frame, tolerance, regions);
	const cut = new MeshCut(mesh, frame);
	const scale = 1 / Math.hypot(...frame.x);
	const outlines = cut.outlines(-1);
	if (cut.touches) outlines.push(...cut.outlines(1));
	const seen = new Set<string>();
	const looked = new Set<MeshRegion>();
	const region = (triangle: number): MeshRegion | undefined => {
		if (looked.size >= maxRegions) return undefined;
		const found = regions.at(triangle, scale);
		looked.add(found);
		return found;
	};
	const loops: SectionLoop[] = [];
	for (const outline of bridged(outlines, ({ at }) => at, 5 * tolerance)) {
		const plain = simplify({ closed: outline.closed, points: outline.points.map(({ at }) => at) }, cut.noise);
		if (plain.points.length < (outline.closed ? 3 : 2)) continue;
		const key = plain.points.map(point => point.map(value => (Math.round(value * 1e3) / 1e3 + 0).toFixed(3)).join()).sort().join(';');
		if (seen.has(key)) continue;
		seen.add(key);
		let best = recognize(plain, tolerance);
		const lines = ({ pieces }: Fitted) => pieces.filter(({ kind }) => kind === 'line').length;
		/** Take other places for the points if they make it simpler. True when they do. */
		const consider = (next: Outline<Vec2>): boolean => {
			const points = simplify(next, cut.noise);
			if (points.points.length < (outline.closed ? 3 : 2)) return false;
			const fitted = recognize(points, exact);
			// Vertices from different heights come together on one curve only where the wall is square to the
			// plane, so a simpler result proves itself.
			if (fitted.pieces.length > best.pieces.length || (fitted.pieces.length === best.pieces.length && lines(fitted) > lines(best))) return false;
			best = fitted;
			return true;
		};
		const square = outline.points.some(({ ends }) => ends) && consider(onWalls(outline));
		if (!square || smoothRuns(best).length || outline.points.some(({ ends }) => !ends)) {
			let round = false;
			const placed = outline.points.map((point): Crossing => {
				const found = [...new Set(point.triangles)].map(region);
				const shapes = [...new Set(found)].flatMap(entry => entry ? [entry.shape] : []);
				if (!shapes.some(({ kind }) => kind !== 'plane')) return point;
				round = true;
				return { at: cut.onSurfaces(point.at, shapes), triangles: point.triangles };
			});
			if (round) consider(onWalls({ closed: outline.closed, points: placed }));
		}
		const curves = curvesOf(outline, best, tolerance);
		if (curves.length) loops.push({ closed: outline.closed, curves });
	}
	return loops;
}
