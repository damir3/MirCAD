import type { DisplayBody, ModelMesh } from '../modelProtocol';
import type { SetupGeometry } from './setupGeometry';

/** Flat triangles near to the round faces they stand for: nine numbers for each, and its face. */
export interface FineMesh {
	triangles: Float64Array;
	faces: Uint32Array;
}

type Vector = [number, number, number];

/** How far the triangles may be from the curves through the corners of the display mesh, in mm. */
export const fineTolerance = 0.004;
/** No side is divided into more parts than this. */
const mostParts = 64;
/** Where the normals on both sides of an edge differ by more, the faces meet at an angle. */
const crease = Math.cos(Math.PI / 180);

const minus = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const along = (a: Vector, b: Vector, by: number): Vector => [a[0] + b[0] * by, a[1] + b[1] * by, a[2] + b[2] * by];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const middle = (a: Vector, b: Vector): Vector => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

/** A side of the display mesh as a curve: both triangles at it get the same places on it. */
interface Side {
	from: Vector;
	to: Vector;
	/** The two places between its ends that bend it. Absent when it is straight. */
	bends?: [Vector, Vector];
}

const made = new WeakMap<ModelMesh, FineMesh>();

/**
 * The display mesh of a body follows its round faces only so far. Its corners and their normals are
 * exact, and they are enough to bend each triangle between them: what is left is a few thousandths of
 * what the flat triangle was off. The surface stays closed.
 */
export function fineMesh(mesh: ModelMesh, tolerance = fineTolerance): FineMesh {
	const known = tolerance === fineTolerance ? made.get(mesh) : undefined;
	if (known) return known;
	const { positions, normals, indices, faces } = mesh;
	const point = (index: number): Vector => [positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2]];
	const normal = (index: number): Vector => {
		const value: Vector = [normals[index * 3], normals[index * 3 + 1], normals[index * 3 + 2]], length = Math.hypot(...value);
		return length > 0.5 ? along([0, 0, 0], value, 1 / length) : [0, 0, 0];
	};
	// Each face has corners of its own, at the same places as those of its neighbors.
	const places = new Map<string, number>(), place = new Uint32Array(positions.length / 3);
	for (let index = 0; index < place.length; index++) {
		const key = point(index).join();
		let number = places.get(key);
		if (number === undefined) places.set(key, number = places.size);
		place[index] = number;
	}
	const sideKey = (a: number, b: number) => Math.min(place[a], place[b]) * places.size + Math.max(place[a], place[b]);
	/** Of each side, the corners of the triangles at it, the lower place first. */
	const corners = new Map<number, [number, number][]>();
	for (let at = 0; at < indices.length; at += 3) {
		for (let side = 0; side < 3; side++) {
			const a = indices[at + side], b = indices[at + (side + 1) % 3], key = sideKey(a, b), ordered: [number, number] = place[a] < place[b] ? [a, b] : [b, a];
			const list = corners.get(key);
			if (list) list.push(ordered);
			else corners.set(key, [ordered]);
		}
	}
	const sides = new Map<number, Side>();
	for (const [key, list] of corners) {
		const from = point(list[0][0]), to = point(list[0][1]), chord = minus(to, from), length = Math.hypot(...chord);
		const side: Side = { from, to };
		sides.set(key, side);
		if (length < tolerance) continue;
		/** The direction in which the curve leaves an end, towards the other one. */
		const leaves = (end: 0 | 1): Vector | undefined => {
			const own = list.map(pair => normal(pair[end])), way = end ? along([0, 0, 0], chord, -1) : chord;
			const first = own[0], other = own.find(value => dot(value, first) < crease);
			let tangent: Vector;
			if (other) {
				tangent = cross(first, other);
				if (dot(tangent, way) < 0) tangent = along([0, 0, 0], tangent, -1);
			} else tangent = along(way, first, -dot(way, first));
			const size = Math.hypot(...tangent);
			if (size < 1e-9) return undefined;
			tangent = along([0, 0, 0], tangent, 1 / size);
			const straight = dot(tangent, way) / length;
			// As long as an arc needs it, which most of these curves are nearly.
			return straight > 0.5 ? along([0, 0, 0], tangent, 2 * length / 3 / (1 + straight)) : undefined;
		};
		const out = leaves(0), back = leaves(1);
		if (out && back) side.bends = [along(from, out, 1), along(to, back, 1)];
	}
	const onSide = ({ from, to, bends }: Side, t: number): Vector => {
		const s = 1 - t;
		if (!t) return from;
		if (!s) return to;
		if (!bends) return along(along([0, 0, 0], from, s), to, t);
		return along(along(along(along([0, 0, 0], from, s * s * s), bends[0], 3 * s * s * t), bends[1], 3 * s * t * t), to, t * t * t);
	};
	const triangles: number[] = [], faceOf: number[] = [];
	for (let at = 0; at < indices.length; at += 3) {
		const ids = [indices[at], indices[at + 1], indices[at + 2]], face = faces[at / 3];
		const own = ids.map((id, index) => sides.get(sideKey(id, ids[(index + 1) % 3]))!);
		const turned = ids.map((id, index) => place[id] > place[ids[(index + 1) % 3]]);
		const [a, b, c] = ids.map(point);
		if (own.every(side => !side.bends)) {
			triangles.push(...a, ...b, ...c);
			faceOf.push(face);
			continue;
		}
		const third = (from: Vector, to: Vector) => along(along([0, 0, 0], from, 2 / 3), to, 1 / 3);
		const bends = own.flatMap(({ from, to, bends }) => bends ?? [third(from, to), third(to, from)]);
		const around = bends.reduce((sum, bend) => along(sum, bend, 1 / 6), [0, 0, 0] as Vector), inside = along(middle(around, around), minus(around, along(along(along([0, 0, 0], a, 1 / 3), b, 1 / 3), c, 1 / 3)), 0.5);
		/** From the corner where a side starts in this triangle, its first and its second bend. */
		const bend = (side: number, end: 0 | 1) => bends[side * 2 + (turned[side] ? 1 - end : end)];
		/** A place in the triangle, from the shares of its corners. */
		const place3 = ([u, v, w]: Vector): Vector => {
			for (const [side, zero, t] of [[0, w, v], [1, u, w], [2, v, u]]) if (!zero) return onSide(own[side], turned[side] ? 1 - t : t);
			let sum: Vector = [0, 0, 0];
			const add = (by: number, to: Vector) => { sum = along(sum, to, by); };
			add(u * u * u, a); add(v * v * v, b); add(w * w * w, c);
			add(3 * u * u * v, bend(0, 0)); add(3 * u * v * v, bend(0, 1));
			add(3 * v * v * w, bend(1, 0)); add(3 * v * w * w, bend(1, 1));
			add(3 * w * w * u, bend(2, 0)); add(3 * w * u * u, bend(2, 1));
			add(6 * u * v * w, inside);
			return sum;
		};
		type Corner = { share: Vector; place: Vector };
		/** The middle of a side where a straight one is too far off. Both triangles at it say the same. */
		const split = (p: Corner, q: Corner): Corner | undefined => {
			if (Math.max(...minus(p.share, q.share).map(Math.abs)) * mostParts <= 1) return;
			const share = middle(p.share, q.share), found = place3(share);
			return Math.hypot(...minus(found, middle(p.place, q.place))) > tolerance ? { share, place: found } : undefined;
		};
		const divide = (p: Corner, q: Corner, r: Corner): void => {
			const cuts = [split(p, q), split(q, r), split(r, p)], count = cuts.filter(Boolean).length;
			if (!count) {
				triangles.push(...p.place, ...q.place, ...r.place);
				faceOf.push(face);
				return;
			}
			if (count === 3) {
				const [pq, qr, rp] = cuts as [Corner, Corner, Corner];
				divide(p, pq, rp);
				divide(pq, q, qr);
				divide(rp, qr, r);
				divide(pq, qr, rp);
				return;
			}
			// Turned so that the first side is divided, and the third is not.
			const list = [p, q, r], first = [0, 1, 2].find(index => cuts[index] && !cuts[(index + 2) % 3])!;
			const [x, y, z] = [0, 1, 2].map(index => list[(first + index) % 3]), xy = cuts[first]!, yz = cuts[(first + 1) % 3];
			divide(x, xy, z);
			if (yz) {
				divide(xy, y, yz);
				divide(xy, yz, z);
			} else divide(xy, y, z);
		};
		divide({ share: [1, 0, 0], place: a }, { share: [0, 1, 0], place: b }, { share: [0, 0, 1], place: c });
	}
	const result = { triangles: Float64Array.from(triangles), faces: Uint32Array.from(faceOf) };
	if (tolerance === fineTolerance) made.set(mesh, result);
	return result;
}

/** The surfaces of bodies, near to their round faces, seen from the program. Nine numbers for each triangle. */
export function programTriangles(bodies: readonly Pick<DisplayBody, 'mesh'>[], { axes, origin }: Pick<SetupGeometry, 'axes' | 'origin'>): Float64Array {
	const all = bodies.flatMap(({ mesh }) => mesh ? [fineMesh(mesh).triangles] : []), result = new Float64Array(all.reduce((sum, { length }) => sum + length, 0));
	let to = 0;
	for (const triangles of all) {
		for (let at = 0; at < triangles.length; at += 3) {
			const x = triangles[at] - origin[0], y = triangles[at + 1] - origin[1], z = triangles[at + 2] - origin[2];
			for (const axis of axes) result[to++] = axis[0] * x + axis[1] * y + axis[2] * z;
		}
	}
	return result;
}
