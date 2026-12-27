import { Matrix4, Vector3 } from 'three';
import { fitCircle, refine, type Vec2 } from './meshFit';
import type { MeshData } from './meshData';
import { triangleNormal } from './meshShape';
import type { Point3 } from './modelProtocol';

/** A surface or edge that triangles of a mesh stand for, in the coordinates of the mesh. */
export type MeshShape =
	| { kind: 'plane'; origin: Point3; direction: Point3 }
	| { kind: 'cylinder'; origin: Point3; direction: Point3; radius: number }
	/** `origin` is the apex, and the cone opens along `direction`; `angle` is between them, in radians. */
	| { kind: 'cone'; origin: Point3; direction: Point3; angle: number }
	| { kind: 'sphere'; origin: Point3; radius: number }
	/** A straight edge. */
	| { kind: 'line'; origin: Point3; direction: Point3 };

export interface MeshCircle {
	center: Point3;
	normal: Point3;
	radius: number;
}

export interface MeshRegion {
	shape: Exclude<MeshShape, { kind: 'line' }>;
	triangles: readonly number[];
	/** The ends of the region along the axis of a cylinder or cone, measured from its origin. */
	extent?: readonly [number, number];
}

/** The part of a prepared mesh that recognizing needs. */
export interface MeshTopology {
	data: MeshData;
	neighbors: Int32Array;
	/** The longest side of the box around the mesh. */
	size: number;
}

/** Two facets of a round surface turn by no more than this. */
const maxTurn = 31 * Math.PI / 180;
/** Vertices are on a surface when they are this near, in millimeters. */
const fineTolerance = 2e-4;
/** A file rounded to few digits needs this much. */
export const exactTolerance = 0.01;

export type RoundShape = Exclude<MeshRegion['shape'], { kind: 'plane' }>;

const add = (a: Vector3, b: Vector3, factor: number) => a.clone().addScaledVector(b, factor);

/** Two directions square to one and to each other. */
export function squareTo(direction: Vector3): [Vector3, Vector3] {
	const side = new Vector3(Math.abs(direction.x) < 0.9 ? 1 : 0, Math.abs(direction.x) < 0.9 ? 0 : 1, 0).cross(direction).normalize();
	return [side, new Vector3().crossVectors(direction, side)];
}

/** How far a point is from a shape: positive outside. */
export function distanceTo(shape: RoundShape): (point: Vector3) => number {
	const origin = new Vector3(...shape.origin);
	const offset = new Vector3();
	if (shape.kind === 'sphere') return point => point.distanceTo(origin) - shape.radius;
	const axis = new Vector3(...shape.direction);
	if (shape.kind === 'cylinder') return point => offset.subVectors(point, origin).cross(axis).length() - shape.radius;
	const sine = Math.sin(shape.angle), cosine = Math.cos(shape.angle);
	return point => {
		const along = offset.subVectors(point, origin).dot(axis);
		return offset.addScaledVector(axis, -along).length() * cosine - along * sine;
	};
}

/** The direction away from the surface's axis or center at a point. */
export function outwardAt(shape: RoundShape, point: Vector3): Vector3 {
	const outward = point.clone().sub(new Vector3(...shape.origin));
	if (shape.kind === 'sphere') return outward.normalize();
	const axis = new Vector3(...shape.direction);
	outward.addScaledVector(axis, -outward.dot(axis)).normalize();
	return shape.kind === 'cylinder' ? outward : outward.multiplyScalar(Math.cos(shape.angle)).addScaledVector(axis, -Math.sin(shape.angle));
}

/** Put a shape where the points are. */
export function fitRound(shape: RoundShape, points: readonly Vector3[]): RoundShape | undefined {
	// Steps are alike in every direction when the numbers are near one.
	const middle = points.reduce((sum, point) => sum.addScaledVector(point, 1 / points.length), new Vector3());
	const size = points.reduce((most, point) => Math.max(most, point.distanceTo(middle)), 0) || 1;
	const local = points.map(point => point.clone().sub(middle).divideScalar(size));
	const origin = new Vector3(...shape.origin).sub(middle).divideScalar(size);
	const place = (point: Vector3): Point3 => point.clone().multiplyScalar(size).add(middle).toArray();
	if (shape.kind === 'sphere') {
		const found = refine([origin.x, origin.y, origin.z, shape.radius / size], ([x, y, z, radius]) => {
			const center = new Vector3(x, y, z);
			return local.map(point => point.distanceTo(center) - radius);
		});
		return found && found[3] > 0 ? { kind: 'sphere', origin: place(new Vector3(found[0], found[1], found[2])), radius: found[3] * size } : undefined;
	}
	const axis = new Vector3(...shape.direction);
	const [u, v] = squareTo(axis);
	if (shape.kind === 'cylinder') {
		const base = add(origin, axis, -origin.dot(axis));
		const make = ([a, b, tiltU, tiltV, radius]: readonly number[]) => ({
			kind: 'cylinder' as const, origin: add(add(base, u, a), v, b).toArray(),
			direction: add(add(axis, u, tiltU), v, tiltV).normalize().toArray(), radius,
		});
		const found = refine([0, 0, 0, 0, shape.radius / size], parameters => local.map(distanceTo(make(parameters))));
		if (!found || !(found[4] > 0)) return undefined;
		const next = make(found);
		return { ...next, origin: place(new Vector3(...next.origin)), radius: next.radius * size };
	}
	const make = ([x, y, z, tiltU, tiltV, angle]: readonly number[]) => ({
		kind: 'cone' as const, origin: [origin.x + x, origin.y + y, origin.z + z] as Point3,
		direction: add(add(axis, u, tiltU), v, tiltV).normalize().toArray(), angle,
	});
	const found = refine([0, 0, 0, 0, 0, shape.angle], parameters => local.map(distanceTo(make(parameters))));
	if (!found || !(found[5] > 0.01 && found[5] < 1.55)) return undefined;
	const next = make(found);
	return { ...next, origin: place(new Vector3(...next.origin)) };
}

/** Finds which surface a triangle belongs to. What it found once it knows. */
export class MeshRegions {
	private readonly found = new Map<number, MeshRegion>();

	/** `tolerance` is in millimeters. */
	constructor(private readonly mesh: MeshTopology, private readonly tolerance = exactTolerance) {}

	private vertex(index: number, target = new Vector3()): Vector3 {
		return target.fromArray(this.mesh.data.positions, index * 3);
	}

	private corners(triangle: number): [number, number, number] {
		const { indices } = this.mesh.data;
		return [indices[triangle * 3], indices[triangle * 3 + 1], indices[triangle * 3 + 2]];
	}

	private vertices(triangles: Iterable<number>): Vector3[] {
		const seen = new Set<number>();
		for (const triangle of triangles) for (const corner of this.corners(triangle)) seen.add(corner);
		return [...seen].map(index => this.vertex(index));
	}

	private normal(triangle: number): Vector3 {
		return triangleNormal(this.mesh.data, triangle);
	}

	/** The region of a triangle. `scale` is the millimeters in a unit of the mesh. */
	at(triangle: number, scale = 1): MeshRegion {
		const known = this.found.get(triangle);
		if (known) return known;
		const fine = Math.max(fineTolerance / scale, this.mesh.size * 1e-6);
		const flat = this.growPlane(triangle, fine);
		let region: MeshRegion | undefined;
		for (const tolerance of [fineTolerance, this.tolerance]) {
			region = this.round(flat.triangles, Math.max(tolerance / scale, fine));
			if (region) break;
		}
		region ??= flat;
		for (const member of region.triangles) this.found.set(member, region);
		return region;
	}

	features(region: MeshRegion, scale = 1): RegionFeatures {
		return regionFeatures(this.mesh, region, scale, this.tolerance);
	}

	/** Triangles joined to the first ones that pass the test, in the order they were reached. */
	private grow(seeds: readonly number[], accepts: (triangle: number, from: number) => boolean): number[] {
		const { neighbors } = this.mesh;
		const seen = new Set(seeds);
		const found = [...seeds];
		for (let at = 0; at < found.length; at++) {
			for (let side = 0; side < 3; side++) {
				const next = neighbors[found[at] * 3 + side];
				if (next < 0 || seen.has(next)) continue;
				if (!accepts(next, found[at])) continue;
				seen.add(next);
				found.push(next);
			}
		}
		return found;
	}

	private growPlane(seed: number, tolerance: number): MeshRegion {
		const { positions } = this.mesh.data;
		const origin = this.vertex(this.corners(seed)[0]);
		const normal = this.normal(seed);
		const other = new Vector3();
		const near = (index: number) => Math.abs((positions[index * 3] - origin.x) * normal.x + (positions[index * 3 + 1] - origin.y) * normal.y
			+ (positions[index * 3 + 2] - origin.z) * normal.z) <= tolerance;
		let triangles: number[] = [];
		// The second time, the plane is that of all the triangles, and not of one that may be a sliver.
		for (let pass = 0; pass < 2; pass++) {
			triangles = this.grow([seed], triangle => {
				const facing = triangleNormal(this.mesh.data, triangle, other).dot(normal);
				return (facing > 0.99 || !other.lengthSq()) && this.corners(triangle).every(near);
			});
			const sum = new Vector3(), middle = new Vector3();
			let total = 0;
			for (const triangle of triangles) {
				const [a, b, c] = this.corners(triangle).map(index => this.vertex(index));
				const cross = b.clone().sub(a).cross(c.clone().sub(a));
				const area = cross.length();
				sum.add(cross);
				middle.addScaledVector(a.add(b).add(c), area / 3);
				total += area;
			}
			if (!total || !sum.lengthSq()) break;
			normal.copy(sum).normalize();
			origin.copy(middle.divideScalar(total));
		}
		return { shape: { kind: 'plane', origin: origin.toArray(), direction: normal.toArray() }, triangles };
	}

	/** The flat patches that a patch meets at a small angle. */
	private smoothNeighbors(patch: readonly number[], tolerance: number): number[][] {
		const { neighbors } = this.mesh;
		const inside = new Set(patch);
		const patches: number[][] = [];
		for (const triangle of patch) {
			for (let side = 0; side < 3; side++) {
				const next = neighbors[triangle * 3 + side];
				if (next < 0 || inside.has(next) || this.normal(next).angleTo(this.normal(triangle)) > maxTurn) continue;
				const other = this.growPlane(next, tolerance).triangles as number[];
				for (const member of other) inside.add(member);
				patches.push(other);
				if (patches.length >= 6) return patches;
			}
		}
		return patches;
	}

	/** The round surface that a flat patch is a facet of, if it is one. */
	private round(patch: readonly number[], tolerance: number): MeshRegion | undefined {
		// A facet of a round surface is simple. A face with a long outline is not one.
		if (patch.length > 400) return undefined;
		const first = this.smoothNeighbors(patch, tolerance);
		if (!first.length) return undefined;
		const sets: number[][][] = [];
		for (let a = 0; a < first.length; a++) for (let b = a + 1; b < first.length; b++) sets.push([first[a], first[b]]);
		for (const next of first) {
			for (const second of this.smoothNeighbors(next, tolerance)) if (!second.includes(patch[0])) sets.push([next, second]);
		}
		const rank = { cylinder: 0, cone: 1, sphere: 2 };
		let best: (MeshRegion & { shape: RoundShape }) | undefined;
		for (const [one, two] of sets.slice(0, 24)) {
			for (const start of this.guesses(patch, one, two)) {
				const seeds = [...patch, ...one, ...two];
				if (best && seeds.every(triangle => best!.triangles.includes(triangle)) && rank[best.shape.kind] <= rank[start.kind]) continue;
				const region = this.growRound(start, seeds, tolerance);
				if (!region) continue;
				const more = region.triangles.length - (best?.triangles.length ?? 0);
				if (!best || more > 0 || (more === 0 && rank[region.shape.kind] < rank[best.shape.kind])) best = region;
			}
		}
		return best;
	}

	/** Surfaces that three facets next to each other may lie on. */
	private guesses(...patches: (readonly number[])[]): RoundShape[] {
		const normals = patches.map(patch => {
			const sum = new Vector3();
			for (const triangle of patch) {
				const [a, b, c] = this.corners(triangle).map(index => this.vertex(index));
				sum.add(b.sub(a).cross(c.sub(a)));
			}
			return sum.normalize();
		});
		const points = this.vertices(patches.flat());
		const shapes: RoundShape[] = [];
		const axis = new Vector3().crossVectors(normals[0], normals[1]);
		if (axis.lengthSq() > 1e-10) {
			axis.normalize();
			const [u, v] = squareTo(axis);
			const circle = fitCircle(points.map((point): Vec2 => [point.dot(u), point.dot(v)]));
			if (circle) {
				const origin = u.clone().multiplyScalar(circle.center[0]).addScaledVector(v, circle.center[1]);
				shapes.push({ kind: 'cylinder', origin: origin.toArray(), direction: axis.toArray(), radius: circle.radius });
			}
		}
		// The planes of the facets of a cone meet in its apex, and their normals lean the same way.
		const opening = normals[1].clone().sub(normals[0]).cross(normals[2].clone().sub(normals[0]));
		if (opening.lengthSq() > 1e-14) {
			opening.normalize();
			const matrix = new Matrix4().set(...normals.flatMap(normal => [...normal.toArray(), 0]) as [number, number, number, number, number, number, number, number, number, number, number, number], 0, 0, 0, 1);
			if (Math.abs(matrix.determinant()) > 1e-9) {
				const at = patches.map((patch, index) => this.vertex(this.corners(patch[0])[0]).dot(normals[index]));
				const apex = new Vector3(at[0], at[1], at[2]).applyMatrix4(matrix.invert());
				const middle = points.reduce((sum, point) => sum.addScaledVector(point, 1 / points.length), new Vector3());
				if (middle.clone().sub(apex).dot(opening) < 0) opening.negate();
				const angle = Math.asin(Math.min(1, Math.abs(normals[0].dot(opening))));
				if (angle > 0.01 && angle < 1.55) shapes.push({ kind: 'cone', origin: apex.toArray(), direction: opening.toArray(), angle });
			}
			// Perpendiculars from the middles of the facets meet in the center of a sphere.
			const lines = patches.map((patch, index) => ({ point: this.vertices(patch).reduce((sum, point, _, all) => sum.addScaledVector(point, 1 / all.length), new Vector3()), normal: normals[index] }));
			const between = lines[1].point.clone().sub(lines[0].point), turn = lines[1].normal.clone().sub(lines[0].normal);
			const radius = Math.abs(between.dot(turn) / Math.max(turn.lengthSq(), 1e-12));
			const side = between.dot(turn) > 0 ? -1 : 1;
			shapes.push({ kind: 'sphere', origin: add(lines[0].point, lines[0].normal, side * radius).toArray(), radius });
		}
		return shapes;
	}

	private growRound(guess: RoundShape, seeds: readonly number[], tolerance: number): (MeshRegion & { shape: RoundShape }) | undefined {
		let shape = fitRound(guess, this.vertices(seeds));
		if (!shape) return undefined;
		let triangles: readonly number[] = seeds;
		const point = new Vector3(), one = new Vector3(), two = new Vector3();
		for (let pass = 0; pass < 2; pass++) {
			const current: RoundShape = shape;
			const distance = distanceTo(current);
			const near = (triangle: number) => this.corners(triangle).every(index => Math.abs(distance(this.vertex(index, point))) <= tolerance);
			if (!seeds.every(near)) return undefined;
			// The outside of a boss is out, that of a hole is in.
			const facing = (triangle: number) => {
				const middle = this.corners(triangle).reduce((sum, index) => sum.add(this.vertex(index, point)), new Vector3()).divideScalar(3);
				return this.normal(triangle).dot(outwardAt(current, middle));
			};
			const side = Math.sign(facing(seeds[0]));
			triangles = this.grow(seeds, (triangle, from) => {
				triangleNormal(this.mesh.data, triangle, one);
				triangleNormal(this.mesh.data, from, two);
				if (one.lengthSq() && two.lengthSq() && one.angleTo(two) > maxTurn) return false;
				return near(triangle) && (!one.lengthSq() || facing(triangle) * side > 0.85);
			});
			if (pass) break;
			const points = this.vertices(triangles);
			// Some thousands of points place a surface as well as a million do.
			const step = Math.ceil(points.length / 2000);
			const refined = fitRound(current, points.filter((_, index) => index % step === 0));
			if (!refined) break;
			shape = refined;
		}
		return this.describe(shape, triangles, tolerance);
	}

	/** The region, if there is enough of it to tell it from flat faces that happen to fit. */
	private describe(shape: RoundShape, triangles: readonly number[], tolerance: number): (MeshRegion & { shape: RoundShape }) | undefined {
		const points = this.vertices(triangles);
		if (shape.kind === 'sphere') return points.length >= 9 && triangles.length >= 8 && shape.radius < this.mesh.size * 100 ? { shape, triangles } : undefined;
		const origin = new Vector3(...shape.origin), axis = new Vector3(...shape.direction);
		const [u, v] = squareTo(axis);
		const offsets = points.map(point => point.sub(origin));
		const heights = offsets.map(offset => offset.dot(axis));
		const radius = shape.kind === 'cylinder' ? shape.radius : Math.max(...offsets.map((offset, index) => add(offset, axis, -heights[index]).length()));
		if (radius > this.mesh.size * 100) return undefined;
		const angles = offsets.flatMap((offset, index) => add(offset, axis, -heights[index]).length() > tolerance * 4 ? [Math.atan2(offset.dot(v), offset.dot(u))] : []).sort((a, b) => a - b);
		const same = Math.max(1e-4, tolerance * 4 / radius);
		const lines = angles.filter((angle, index) => index === 0 || angle - angles[index - 1] > same);
		if (lines.length > 1 && lines[0] + 2 * Math.PI - lines.at(-1)! <= same) lines.pop();
		if (lines.length < 5) {
			// Any three facets that mirror each other lie on a circle; three equal ones are meant to.
			if (lines.length < 4) return undefined;
			const gaps = lines.map((angle, index) => index ? angle - lines[index - 1] : angle + 2 * Math.PI - lines.at(-1)!).sort((a, b) => a - b);
			if (gaps[2] > gaps[0] * 1.02) return undefined;
		}
		let low = Infinity, high = -Infinity;
		for (const height of heights) {
			low = Math.min(low, height);
			high = Math.max(high, height);
		}
		if (shape.kind === 'cone') return { shape, triangles, extent: [low, high] };
		const middle = (low + high) / 2;
		return { shape: { ...shape, origin: add(origin, axis, middle).toArray() }, triangles, extent: [low - middle, high - middle] };
	}
}

export interface RegionOutline {
	/** The outline runs through these points, and back to the first one when it is closed. */
	points: Point3[];
	closed: boolean;
	circle?: MeshCircle;
}

export interface RegionFeatures {
	outlines: RegionOutline[];
	corners: Point3[];
	/** Straight edges of the outline. */
	edges: [Point3, Point3][];
	circles: MeshCircle[];
}

/** The circle that points of a closed outline lie on. */
function outlineCircle(points: readonly Point3[], tolerance: number): MeshCircle | undefined {
	if (points.length < 8) return undefined;
	const middle = points.reduce((sum, point) => sum.add(new Vector3(...point).divideScalar(points.length)), new Vector3());
	const normal = new Vector3();
	const offsets = points.map(point => new Vector3(...point).sub(middle));
	offsets.forEach((offset, index) => normal.add(offset.clone().cross(offsets[(index + 1) % offsets.length])));
	if (!normal.lengthSq()) return undefined;
	normal.normalize();
	if (offsets.some(offset => Math.abs(offset.dot(normal)) > tolerance)) return undefined;
	const [u, v] = squareTo(normal);
	const flat = offsets.map((offset): Vec2 => [offset.dot(u), offset.dot(v)]);
	const circle = fitCircle(flat);
	if (!circle || circle.error > tolerance) return undefined;
	const chord = 2 * circle.radius * Math.sin(maxTurn / 2);
	if (flat.some(([x, y], index) => Math.hypot(x - flat[(index + 1) % flat.length][0], y - flat[(index + 1) % flat.length][1]) > chord)) return undefined;
	return { center: add(add(middle, u, circle.center[0]), v, circle.center[1]).toArray(), normal: normal.toArray(), radius: circle.radius };
}

/** The outlines of a region, with their corners, straight edges and circles, in the coordinates of the mesh. */
export function regionFeatures(mesh: MeshTopology, region: MeshRegion, scale = 1, limit = exactTolerance): RegionFeatures {
	const { neighbors, data: { indices, positions } } = mesh;
	const inside = new Set(region.triangles);
	const next = new Map<number, number[]>();
	for (const triangle of region.triangles) {
		for (let side = 0; side < 3; side++) {
			const across = neighbors[triangle * 3 + side];
			if (across >= 0 && inside.has(across)) continue;
			const from = indices[triangle * 3 + side], to = indices[triangle * 3 + (side + 1) % 3];
			const list = next.get(from);
			if (list) list.push(to);
			else next.set(from, [to]);
		}
	}
	const at = (index: number): Point3 => [positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2]];
	const tolerance = Math.max(limit / scale, mesh.size * 1e-6);
	const outlines: RegionOutline[] = [];
	const corners: Point3[] = [], edges: [Point3, Point3][] = [], circles: MeshCircle[] = [];
	for (const start of next.keys()) {
		while (next.get(start)?.length) {
			const loop = [start];
			let vertex = next.get(start)!.pop()!;
			while (vertex !== start) {
				loop.push(vertex);
				const onward = next.get(vertex)?.pop();
				if (onward === undefined) break;
				vertex = onward;
			}
			const closed = vertex === start;
			const points = loop.map(at);
			const circle = closed ? outlineCircle(points, tolerance) : undefined;
			outlines.push({ points, closed, ...(circle ? { circle } : {}) });
			if (circle) {
				circles.push(circle);
				continue;
			}
			// Corners are where the outline turns; between them, runs that stay straight are edges.
			const count = points.length;
			const turns = points.map((point, index) => {
				if (!closed && (index === 0 || index === count - 1)) return true;
				const before = new Vector3(...point).sub(new Vector3(...points[(index + count - 1) % count]));
				const after = new Vector3(...points[(index + 1) % count]).sub(new Vector3(...point));
				return before.angleTo(after) > 0.5 * Math.PI / 180;
			});
			const bends = turns.flatMap((turn, index) => turn ? [index] : []);
			bends.forEach((index, order) => {
				if (!closed && order === bends.length - 1) return;
				const end = bends[(order + 1) % bends.length];
				if (end !== index) edges.push([points[index], points[end]]);
			});
			for (const index of bends) {
				const before = new Vector3(...points[index]).sub(new Vector3(...points[(index + count - 1) % count]));
				const after = new Vector3(...points[(index + 1) % count]).sub(new Vector3(...points[index]));
				if ((!closed && (index === 0 || index === count - 1)) || before.angleTo(after) > maxTurn) corners.push(points[index]);
			}
		}
	}
	return { outlines, corners, edges, circles };
}
