import { Triangle, Vector3 } from 'three';
import { planeNormal, type SurfacePoint } from './construction';
import { sketchPoint, type DisplaySketch, type ModelMesh, type Point3 } from './modelProtocol';

type Sample = Pick<SurfacePoint, 'point' | 'normal'>;

function addUnique(points: Vector3[], point: Vector3): void {
	if (!points.some(existing => existing.distanceToSquared(point) < 1e-12)) points.push(point);
}

function midpoint(path: readonly Vector3[]): Vector3 | undefined {
	const lengths = path.slice(1).map((point, index) => point.distanceTo(path[index]));
	let remaining = lengths.reduce((sum, length) => sum + length, 0) / 2;
	for (const [index, length] of lengths.entries()) {
		if (remaining <= length && length > 0) return path[index].clone().lerp(path[index + 1], remaining / length);
		remaining -= length;
	}
}

function fitArcCenter(path: readonly Vector3[]): Vector3 | undefined {
	if (path.length < 4) return;
	const closed = path[0].distanceToSquared(path[path.length - 1]) < 1e-10;
	const count = closed ? path.length - 1 : path.length;
	if (count < 3) return;
	const p0 = path[0];
	const p1 = path[closed ? Math.floor(count / 3) : Math.floor(count / 2)];
	const p2 = path[closed ? Math.floor((2 * count) / 3) : count - 1];
	const a = p1.clone().sub(p0);
	const b = p2.clone().sub(p0);
	const cross = new Vector3().crossVectors(a, b);
	const crossSq = cross.lengthSq();
	if (crossSq < 1e-12) return;
	if (!closed) {
		const chord = b.length();
		if (chord < 1e-6) return;
		const sagitta = Math.sqrt(crossSq) / chord;
		if (sagitta <= Math.max(1e-4, chord * 1e-3)) return;
	}
	const offset = b.clone().multiplyScalar(a.lengthSq())
		.sub(a.clone().multiplyScalar(b.lengthSq()))
		.cross(cross)
		.divideScalar(2 * crossSq);
	const radius = offset.length();
	if (!Number.isFinite(radius) || radius < 1e-5 || radius > 1e6) return;
	const center = p0.clone().add(offset);
	const normal = cross.divideScalar(Math.sqrt(crossSq));
	const tol = Math.max(1e-3, radius * 2e-3);
	const delta = new Vector3();
	for (const point of path) {
		delta.subVectors(point, center);
		if (Math.abs(delta.dot(normal)) > tol) return;
		if (Math.abs(delta.length() - radius) > tol) return;
	}
	return center;
}

export function triangleCenter(triangles: Iterable<Triangle>): Vector3 | undefined {
	const center = new Vector3();
	const middle = new Vector3();
	let area = 0;
	for (const triangle of triangles) {
		const weight = triangle.getArea();
		center.addScaledVector(triangle.getMidpoint(middle), weight);
		area += weight;
	}
	if (area) return center.divideScalar(area);
}

export function bodySnapPoints(
	mesh: ModelMesh,
	triangles: readonly number[],
	edges: readonly number[],
	arcCenters?: readonly (Point3 | null)[],
): Sample[] {
	const read = (positions: Float32Array, index: number) => new Vector3().fromArray(positions, index * 3);
	const points: Vector3[] = [];
	for (const edge of new Set(edges)) {
		const start = mesh.edgeOffsets[edge], end = mesh.edgeOffsets[edge + 1];
		if (end <= start) continue;
		const path: Vector3[] = [];
		for (let i = start; i < end; i++) path.push(read(mesh.edgePoints, i));
		addUnique(points, path[0]);
		addUnique(points, path[path.length - 1]);
		const middle = midpoint(path);
		if (middle) addUnique(points, middle);
		const exactCenter = arcCenters?.[edge];
		if (exactCenter) {
			addUnique(points, new Vector3(...exactCenter));
		} else {
			const fitted = fitArcCenter(path);
			if (fitted) addUnique(points, fitted);
		}
	}
	const facets = triangles.map(index => new Triangle(
		read(mesh.positions, mesh.indices[index]),
		read(mesh.positions, mesh.indices[index + 1]),
		read(mesh.positions, mesh.indices[index + 2]),
	));
	const center = triangleCenter(facets);
	if (center) addUnique(points, center);
	const projected = new Vector3();
	const barycentric = new Vector3();
	return points.flatMap(point => {
		let distance = Infinity;
		let index = -1;
		const closest = new Vector3();
		for (const [i, triangle] of facets.entries()) {
			triangle.closestPointToPoint(point, projected);
			const next = point.distanceToSquared(projected);
			if (next >= distance) continue;
			distance = next;
			index = i;
			closest.copy(projected);
		}
		if (index < 0) return [];
		const triangle = facets[index];
		const offset = triangles[index];
		const normal = new Vector3();
		if (triangle.getBarycoord(closest, barycentric)) {
			normal.addScaledVector(read(mesh.normals, mesh.indices[offset]), barycentric.x)
				.addScaledVector(read(mesh.normals, mesh.indices[offset + 1]), barycentric.y)
				.addScaledVector(read(mesh.normals, mesh.indices[offset + 2]), barycentric.z);
		}
		if (!normal.lengthSq()) triangle.getNormal(normal);
		return [{ point: (point === center ? closest : point).toArray(), normal: normal.normalize().toArray() }];
	});
}

export function sketchSnapPoints(data: DisplaySketch, centers: readonly Point3[]): Sample[] {
	const normal = planeNormal(data.plane).toArray();
	const toWorld = (uv: [number, number]) => new Vector3(...sketchPoint(data.plane, uv));
	const points: Vector3[] = [];
	for (const point of data.drawing.points) addUnique(points, toWorld(point));
	for (const path of [...data.drawing.paths, ...(data.projection?.edges ?? [])]) {
		for (const seg of path.segments ?? []) {
			if (seg.type === 'arc') addUnique(points, toWorld(seg.center));
		}
		const vertices = path.points.map(toWorld);
		if (!vertices.length) continue;
		addUnique(points, vertices[0]);
		addUnique(points, vertices[vertices.length - 1]);
		const middle = midpoint(vertices);
		if (middle) addUnique(points, middle);
	}
	for (const region of data.regions ?? []) {
		for (const loop of [region.profile.outer, ...region.profile.holes]) {
			for (const seg of loop.segs) {
				if (seg.type === 'arc') addUnique(points, toWorld(seg.center));
			}
		}
	}
	for (const center of centers) addUnique(points, new Vector3(...center));
	return points.map(point => ({ point: point.toArray(), normal }));
}
