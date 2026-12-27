import { Vector3 } from 'three';
import { fitRound, squareTo, type MeshRegion, type MeshTopology, type RegionFeatures, type RoundShape } from './meshRegion';
import { smoothNormals } from './meshNoise';
import type { Point3 } from './modelProtocol';

type Shape = MeshRegion['shape'];

/** The mesh turns away from a surface where its smoothed normals are farther from those of the surface than this. */
const facing = Math.cos(33 * Math.PI / 180);
/** How many triangles around a place are looked at to tell what surface it is on. */
const patchSizes = [120, 700, 3500];
/** Triangles that are enough to compare surfaces by. */
const enough = 20_000;
/** A surface with more freedom has to cover this much more than one with less. */
const gain = 1.15;
/** And it must not be farther from its triangles than this many times what the other is: a flat cone goes around the edges of a wall, but fits it worse. */
const worse = 1.15;
const tries = 60;

/** A surface as numbers, for tests of many points: distance and the way out. */
interface Measured {
	distance(x: number, y: number, z: number): number;
	/** The product of a direction and the way out of the surface at a point. */
	facing(x: number, y: number, z: number, nx: number, ny: number, nz: number): number;
}

function measure(shape: Shape): Measured {
	const [ox, oy, oz] = shape.origin;
	if (shape.kind === 'plane') {
		const [dx, dy, dz] = shape.direction;
		return { distance: (x, y, z) => (x - ox) * dx + (y - oy) * dy + (z - oz) * dz, facing: (_x, _y, _z, nx, ny, nz) => nx * dx + ny * dy + nz * dz };
	}
	if (shape.kind === 'sphere') {
		const { radius } = shape;
		return {
			distance: (x, y, z) => Math.sqrt((x - ox) ** 2 + (y - oy) ** 2 + (z - oz) ** 2) - radius,
			facing: (x, y, z, nx, ny, nz) => ((x - ox) * nx + (y - oy) * ny + (z - oz) * nz) / (Math.sqrt((x - ox) ** 2 + (y - oy) ** 2 + (z - oz) ** 2) || 1),
		};
	}
	const [dx, dy, dz] = shape.direction;
	const sine = shape.kind === 'cone' ? Math.sin(shape.angle) : 0, cosine = shape.kind === 'cone' ? Math.cos(shape.angle) : 1;
	const radius = shape.kind === 'cylinder' ? shape.radius : 0;
	return {
		distance(x, y, z) {
			x -= ox; y -= oy; z -= oz;
			const along = x * dx + y * dy + z * dz;
			return Math.sqrt(Math.max(0, x * x + y * y + z * z - along * along)) * cosine - along * sine - radius;
		},
		facing(x, y, z, nx, ny, nz) {
			x -= ox; y -= oy; z -= oz;
			const along = x * dx + y * dy + z * dz, lean = nx * dx + ny * dy + nz * dz;
			const across = Math.sqrt(Math.max(0, x * x + y * y + z * z - along * along)) || 1;
			return (x * nx + y * ny + z * nz - along * lean) / across * cosine - lean * sine;
		},
	};
}

/**
 * Finds the surfaces of a scan. Its vertices stray from them, so a surface is the one that most of
 * the triangles around a place are near to, and those that are not do not count.
 */
export class ScanRegions {
	private readonly found = new Map<number, MeshRegion>();
	/** The middle and the smoothed normal of each triangle, three numbers each. */
	private readonly middles: Float32Array;
	private readonly normals: Float32Array;
	/** Marks of the search that is running, so that nothing has to be cleared. */
	private readonly marks: Uint32Array;
	private mark = 0;

	/** `noise` is in the units of the file, `tolerance` in millimeters. */
	constructor(private readonly mesh: MeshTopology, noise: number, private readonly tolerance: number) {
		const { positions: p, indices } = mesh.data, corners = smoothNormals(mesh.data, noise);
		this.middles = new Float32Array(indices.length);
		this.normals = new Float32Array(indices.length);
		this.marks = new Uint32Array(indices.length / 3);
		for (let at = 0; at < indices.length; at += 3) {
			const a = indices[at] * 3, b = indices[at + 1] * 3, c = indices[at + 2] * 3;
			const x = corners[a] + corners[b] + corners[c], y = corners[a + 1] + corners[b + 1] + corners[c + 1], z = corners[a + 2] + corners[b + 2] + corners[c + 2];
			const size = Math.sqrt(x * x + y * y + z * z) || 1;
			this.normals[at] = x / size;
			this.normals[at + 1] = y / size;
			this.normals[at + 2] = z / size;
			for (let axis = 0; axis < 3; axis++) this.middles[at + axis] = (p[a + axis] + p[b + axis] + p[c + axis]) / 3;
		}
	}

	at(triangle: number, scale = 1): MeshRegion {
		const known = this.found.get(triangle);
		if (known) return known;
		const region = this.find(triangle, this.tolerance / scale);
		for (const member of region.triangles) if (!this.found.has(member)) this.found.set(member, region);
		this.found.set(triangle, region);
		return region;
	}

	/** Whether a flat face of the mesh lies on a plane, which is given by a point and its unit normal. */
	hasFace(origin: Vector3, normal: Vector3, scale = 1): boolean {
		const { middles: m, normals: n } = this, near = this.tolerance / scale, offset = normal.dot(origin);
		const facing: number[] = [];
		for (let at = 0; at < m.length; at += 3) {
			if (Math.abs(m[at] * normal.x + m[at + 1] * normal.y + m[at + 2] * normal.z - offset) > near) continue;
			if (Math.abs(n[at] * normal.x + n[at + 1] * normal.y + n[at + 2] * normal.z) > 0.98) facing.push(at / 3);
		}
		if (facing.length < 24) return false;
		return [0.1, 0.3, 0.5, 0.7, 0.9].some(share => {
			const { shape, triangles } = this.at(facing[Math.floor(facing.length * share)], scale);
			return shape.kind === 'plane' && triangles.length >= 24 && Math.abs(new Vector3(...shape.direction).dot(normal)) > 0.9994
				&& Math.abs(new Vector3(...shape.origin).dot(normal) - offset) < near;
		});
	}

	/** Triangles around one, nearest first. */
	private patch(seed: number, size: number): number[] {
		const { neighbors } = this.mesh;
		const mark = ++this.mark, found = [seed];
		this.marks[seed] = mark;
		for (let at = 0; at < found.length && found.length < size; at++) {
			for (let side = 0; side < 3; side++) {
				const next = neighbors[found[at] * 3 + side];
				if (next < 0 || this.marks[next] === mark) continue;
				this.marks[next] = mark;
				found.push(next);
			}
		}
		return found;
	}

	private point = (triangle: number) => new Vector3().fromArray(this.middles, triangle * 3);
	private normal = (triangle: number) => new Vector3().fromArray(this.normals, triangle * 3);

	/** Whether a triangle is on a surface that faces `side` of its way out. */
	private accepts({ distance, facing: turn }: Measured, side: number, tolerance: number): (triangle: number) => boolean {
		const { middles: m, normals: n } = this;
		return triangle => {
			const at = triangle * 3, x = m[at], y = m[at + 1], z = m[at + 2];
			return Math.abs(distance(x, y, z)) <= tolerance && turn(x, y, z, n[at], n[at + 1], n[at + 2]) * side > facing;
		};
	}

	/** Surfaces that go through places of a patch the way the mesh faces there. */
	private *guesses(patch: readonly number[], random: () => number): Generator<Shape> {
		const seed = patch[0];
		const pick = () => patch[Math.floor(random() * patch.length)];
		for (let attempt = 0; attempt < tries; attempt++) {
			const one = attempt % 2 ? pick() : seed, two = pick(), three = pick();
			const [a, b, c] = [one, two, three].map(this.point), [u, v, w] = [one, two, three].map(this.normal);
			if (attempt < tries / 3) {
				yield { kind: 'plane', origin: a.toArray(), direction: u.toArray() };
				const flat = b.clone().sub(a).cross(c.clone().sub(a));
				if (flat.lengthSq() > 0) yield { kind: 'plane', origin: a.toArray(), direction: flat.normalize().multiplyScalar(Math.sign(flat.dot(u)) || 1).toArray() };
			}
			const turn = u.angleTo(v);
			if (turn < 0.15) continue;
			const axis = u.clone().cross(v);
			if (axis.length() > 0.15) {
				axis.normalize();
				// Seen along the axis, the normals are spokes of a circle.
				const [x, y] = squareTo(axis), between = b.clone().sub(a);
				const [ux, uy, vx, vy] = [u.dot(x), u.dot(y), v.dot(x), v.dot(y)], [bx, by] = [between.dot(x), between.dot(y)];
				const reach = (bx * vy - by * vx) / (ux * vy - uy * vx);
				const center = a.clone().addScaledVector(u, reach), radius = (Math.abs(reach) + center.clone().sub(b).projectOnPlane(axis).length()) / 2;
				yield { kind: 'cylinder', origin: center.toArray(), direction: axis.toArray(), radius };
			}
			const spread = u.clone().sub(v), radius = -b.clone().sub(a).dot(spread) / spread.lengthSq();
			yield { kind: 'sphere', origin: a.clone().addScaledVector(u, -radius).toArray(), radius: Math.abs(radius) };
			// The planes that touch a cone in three places meet in its apex.
			const volume = u.dot(v.clone().cross(w));
			if (Math.abs(volume) < 0.02) continue;
			const apex = v.clone().cross(w).multiplyScalar(a.dot(u)).addScaledVector(w.clone().cross(u), b.dot(v)).addScaledVector(u.clone().cross(v), c.dot(w)).divideScalar(volume);
			const [e, f, g] = [a, b, c].map(point => point.sub(apex).normalize());
			const opening = f.sub(e).cross(g.sub(e));
			if (opening.lengthSq() < 1e-8) continue;
			opening.normalize();
			if (opening.dot(e) < 0) opening.negate();
			const angle = Math.acos(Math.min(1, opening.dot(e)));
			if (angle > 0.05 && angle < 1.5) yield { kind: 'cone', origin: apex.toArray(), direction: opening.toArray(), angle };
		}
	}

	/** Triangles joined to a seed that are on a surface. */
	private grow(seed: number, shape: Shape, side: number, tolerance: number, limit = Infinity): number[] {
		const { neighbors } = this.mesh;
		const accepts = this.accepts(measure(shape), side, tolerance);
		const mark = ++this.mark, found = [seed];
		this.marks[seed] = mark;
		for (let at = 0; at < found.length && found.length < limit; at++) {
			for (let near = 0; near < 3; near++) {
				const next = neighbors[found[at] * 3 + near];
				if (next < 0 || this.marks[next] === mark || !accepts(next)) continue;
				this.marks[next] = mark;
				found.push(next);
			}
		}
		return found;
	}

	/** The surface that is nearest to triangles, when it is already near to them. */
	private fit(shape: Shape, triangles: readonly number[]): Shape | undefined {
		const count = Math.min(1500, triangles.length);
		const points = Array.from({ length: count }, (_, index) => this.point(triangles[Math.floor(index * triangles.length / count)]));
		if (shape.kind !== 'plane') return points.length >= 8 ? fitRound(shape as RoundShape, points) : undefined;
		const middle = points.reduce((sum, point) => sum.addScaledVector(point, 1 / count), new Vector3());
		const direction = new Vector3(...shape.direction), [u, v] = squareTo(direction);
		// Seen from the plane so far, how the heights of the points go up both ways.
		let uu = 0, uv = 0, vv = 0, uh = 0, vh = 0;
		for (const point of points) {
			point.sub(middle);
			const x = point.dot(u), y = point.dot(v), height = point.dot(direction);
			uu += x * x;
			uv += x * y;
			vv += y * y;
			uh += x * height;
			vh += y * height;
		}
		const determinant = uu * vv - uv * uv;
		if (determinant > 1e-9 * (uu + vv) ** 2) {
			direction.addScaledVector(u, -(uh * vv - vh * uv) / determinant).addScaledVector(v, -(vh * uu - uh * uv) / determinant).normalize();
		}
		return { kind: 'plane', origin: middle.toArray(), direction: direction.toArray() };
	}

	private find(seed: number, tolerance: number): MeshRegion {
		let state = seed + 1;
		const random = () => (state = Math.imul(state, 48271) >>> 0) / 2 ** 32;
		const order = ['plane', 'cylinder', 'cone', 'sphere'] as const;
		const best = new Map<Shape['kind'], { shape: Shape; side: number; triangles: number[] }>();
		for (const size of patchSizes) {
			const patch = this.patch(seed, size);
			const step = Math.max(1, Math.floor(patch.length / 250));
			const leading = new Map<Shape['kind'], { shape: Shape; side: number; count: number }>();
			for (const shape of this.guesses(patch, random)) {
				const measured = measure(shape);
				const at = seed * 3, { middles: m, normals: n } = this;
				if (Math.abs(measured.distance(m[at], m[at + 1], m[at + 2])) > tolerance) continue;
				const side = Math.sign(measured.facing(m[at], m[at + 1], m[at + 2], n[at], n[at + 1], n[at + 2])) || 1;
				const accepts = this.accepts(measured, side, tolerance);
				let count = 0;
				for (let index = 0; index < patch.length; index += step) if (accepts(patch[index])) count++;
				if (count > (leading.get(shape.kind)?.count ?? 0)) leading.set(shape.kind, { shape, side, count });
			}
			for (const kind of order) {
				const start = leading.get(kind);
				if (!start) continue;
				let { shape } = start;
				const accepts = this.accepts(measure(shape), start.side, tolerance);
				let triangles = patch.filter(accepts);
				for (let pass = 0; pass < 3; pass++) {
					const next = this.fit(shape, triangles);
					if (!next) break;
					shape = next;
					triangles = this.grow(seed, shape, start.side, tolerance, enough);
				}
				if (this.isLikely(shape, triangles, tolerance) && triangles.length > (best.get(kind)?.triangles.length ?? 0)) best.set(kind, { shape, side: start.side, triangles });
			}
			if ((best.get('plane')?.triangles.length ?? 0) >= enough || patch.length < size) break;
		}
		let chosen: { shape: Shape; side: number; triangles: number[] } | undefined;
		for (const kind of order) {
			const next = best.get(kind);
			if (next && (!chosen || next.triangles.length > chosen.triangles.length * gain && this.spread(next.shape, next.triangles) < this.spread(chosen.shape, chosen.triangles) * worse)) chosen = next;
		}
		if (!chosen) return this.around(seed, tolerance);
		let { shape, triangles } = chosen;
		if (triangles.length >= enough) {
			triangles = this.grow(seed, shape, chosen.side, tolerance);
			shape = this.fit(shape, triangles) ?? shape;
			triangles = this.grow(seed, shape, chosen.side, tolerance);
		}
		return this.describe(shape.kind === 'plane' ? shape : this.fitVertices(shape, triangles, tolerance), this.filled(triangles));
	}

	/** The middles of large triangles are under a round surface. Their corners are on it. */
	private fitVertices(shape: Shape, triangles: readonly number[], tolerance: number): Shape {
		const { indices, positions } = this.mesh.data, { distance } = measure(shape);
		const step = Math.ceil(triangles.length / 3000), points = new Map<number, Vector3>();
		for (let index = 0; index < triangles.length; index += step) {
			const vertex = indices[triangles[index] * 3 + index % 3], point = new Vector3().fromArray(positions, vertex * 3);
			if (Math.abs(distance(point.x, point.y, point.z)) <= tolerance) points.set(vertex, point);
		}
		return points.size >= 12 ? fitRound(shape as RoundShape, [...points.values()]) ?? shape : shape;
	}

	/** How far triangles are from a surface, as the root of the mean square. */
	private spread(shape: Shape, triangles: readonly number[]): number {
		const { distance } = measure(shape), { middles: m } = this;
		let sum = 0;
		for (const triangle of triangles) sum += distance(m[triangle * 3], m[triangle * 3 + 1], m[triangle * 3 + 2]) ** 2;
		return Math.sqrt(sum / triangles.length);
	}

	/** Whether triangles are spread around a surface as noise spreads them, and there is enough of it. */
	private isLikely(shape: Shape, triangles: readonly number[], tolerance: number): boolean {
		if (triangles.length < 24) return false;
		if (shape.kind !== 'plane' && shape.kind !== 'cone' && shape.radius > this.mesh.size * 5) return false;
		if (this.spread(shape, triangles) > tolerance * 0.45) return false;
		if (shape.kind === 'plane' || shape.kind === 'sphere') return true;
		// A narrow strip fits a cylinder or cone of any radius.
		const axis = new Vector3(...shape.direction), first = this.normal(triangles[0]).projectOnPlane(axis);
		let widest = 0;
		for (let index = 0; index < triangles.length; index += Math.ceil(triangles.length / 200)) widest = Math.max(widest, first.angleTo(this.normal(triangles[index]).projectOnPlane(axis)));
		return widest > 0.35;
	}

	/** Where there is no surface to tell: the plane of the nearest triangles. */
	private around(seed: number, tolerance: number): MeshRegion {
		const patch = this.patch(seed, 24);
		const direction = this.normal(seed);
		const shape = this.fit({ kind: 'plane', origin: this.point(seed).toArray(), direction: direction.toArray() }, patch)!;
		const near = measure(shape).distance;
		return { shape, triangles: patch.filter(triangle => triangle === seed || Math.abs(near(...this.point(triangle).toArray())) <= tolerance) };
	}

	/** Take in the triangles that a surface goes around: single ones that stray too far. */
	private filled(triangles: number[]): number[] {
		const { neighbors } = this.mesh;
		const mark = ++this.mark, found = [...triangles];
		for (const triangle of found) this.marks[triangle] = mark;
		for (let at = 0; at < found.length; at++) {
			for (let side = 0; side < 3; side++) {
				const next = neighbors[found[at] * 3 + side];
				if (next < 0 || this.marks[next] === mark) continue;
				let inside = 0;
				for (let near = 0; near < 3; near++) if (neighbors[next * 3 + near] >= 0 && this.marks[neighbors[next * 3 + near]] === mark) inside++;
				if (inside < 2) continue;
				this.marks[next] = mark;
				found.push(next);
			}
		}
		return found;
	}

	private describe(shape: Shape, triangles: number[]): MeshRegion {
		if (shape.kind !== 'cylinder' && shape.kind !== 'cone') return { shape, triangles };
		const [ox, oy, oz] = shape.origin, [dx, dy, dz] = shape.direction, { middles: m } = this;
		let low = Infinity, high = -Infinity;
		for (const triangle of triangles) {
			const along = (m[triangle * 3] - ox) * dx + (m[triangle * 3 + 1] - oy) * dy + (m[triangle * 3 + 2] - oz) * dz;
			low = Math.min(low, along);
			high = Math.max(high, along);
		}
		if (shape.kind === 'cone') return { shape, triangles, extent: [low, high] };
		const middle = (low + high) / 2;
		return { shape: { ...shape, origin: [ox + dx * middle, oy + dy * middle, oz + dz * middle] }, triangles, extent: [low - middle, high - middle] };
	}

	/**
	 * What a surface offers besides itself. The outline of a scanned face is ragged, so it has no
	 * corners or edges. A cylinder has a center at each end that a flat face closes.
	 */
	features(region: MeshRegion, scale = 1): RegionFeatures {
		const circles: RegionFeatures['circles'] = [];
		const { shape, extent } = region;
		if (shape.kind === 'cylinder' && extent) {
			const axis = new Vector3(...shape.direction), origin = new Vector3(...shape.origin);
			const inside = new Set(region.triangles);
			for (const end of [0, 1] as const) {
				const face = this.closing(region, inside, axis, origin, extent[end], end ? 1 : -1, scale);
				if (!face) continue;
				const normal = new Vector3(...face.direction);
				const along = new Vector3(...face.origin).sub(origin).dot(normal) / axis.dot(normal);
				if (Math.abs(along - extent[end]) > shape.radius + (extent[1] - extent[0]) / 2) continue;
				circles.push({ center: origin.clone().addScaledVector(axis, along).toArray(), normal: axis.clone().multiplyScalar(end ? 1 : -1).toArray(), radius: shape.radius });
			}
		}
		return { outlines: [], corners: [], edges: [], circles };
	}

	/** The flat face square to a cylinder that the mesh goes on to past one end of it. */
	private closing(region: MeshRegion, inside: ReadonlySet<number>, axis: Vector3, origin: Vector3, end: number, side: number, scale: number): { origin: Point3; direction: Point3 } | undefined {
		const { neighbors } = this.mesh;
		const length = region.extent![1] - region.extent![0];
		let edge = region.triangles.filter(triangle => Math.abs(this.point(triangle).sub(origin).dot(axis) - end) < length / 4);
		const seen = new Set(edge);
		// The rim itself is blunt. Some triangles away from it the face has begun.
		for (let ring = 0; ring < 6 && edge.length; ring++) {
			const next: number[] = [];
			for (const triangle of edge) for (let near = 0; near < 3; near++) {
				const across = neighbors[triangle * 3 + near];
				if (across < 0 || seen.has(across) || inside.has(across) || (this.point(across).sub(origin).dot(axis) - end) * side < -length / 4) continue;
				seen.add(across);
				next.push(across);
			}
			edge = next;
		}
		const votes = new Map<MeshRegion, number>();
		for (let index = 0; index < edge.length; index += Math.max(1, Math.ceil(edge.length / 5))) {
			const found = this.at(edge[index], scale);
			if (found.shape.kind === 'plane' && Math.abs(new Vector3(...found.shape.direction).dot(axis)) > 0.98 && found.triangles.length >= 24) votes.set(found, (votes.get(found) ?? 0) + 1);
		}
		const [face] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [];
		return face?.shape.kind === 'plane' ? face.shape : undefined;
	}
}
