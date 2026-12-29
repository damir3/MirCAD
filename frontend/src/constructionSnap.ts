import { type BufferGeometry, Triangle, Vector3 } from 'three';
import { planeNormal, type BodyPointReference, type SnapPointReference, type SurfacePoint } from './construction';
import { profileToWorldGeometry } from './extrudeGizmo';
import { sameEdge, sketchPoint } from './modelProtocol';
import type { BodySummary, DisplaySketch, FaceAxis, FaceKey, ModelMesh, Point3 } from './modelProtocol';
import type { SketchDrawing, Coordinates, ProjectedEdge } from './sketchProtocol';

type Sample = Pick<SurfacePoint, 'point' | 'normal'> & { reference?: SnapPointReference };

function midpoint(path: readonly Vector3[]): Vector3 | undefined {
	const lengths = path.slice(1).map((point, index) => point.distanceTo(path[index]));
	let remaining = lengths.reduce((sum, length) => sum + length, 0) / 2;
	for (const [index, length] of lengths.entries()) {
		if (remaining <= length && length > 0) return path[index].clone().lerp(path[index + 1], remaining / length);
		remaining -= length;
	}
}

function closedPath(path: readonly Vector3[]): boolean {
	return path.length > 1 && path[0].distanceToSquared(path[path.length - 1]) < 1e-10;
}

export function isCircularLoop(path: readonly Vector3[]): boolean {
	return closedPath(path) && !!fitArcCenter(path);
}

function fitArcCenter(path: readonly Vector3[]): Vector3 | undefined {
	if (path.length < 4) return;
	const closed = closedPath(path);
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

function meshTriangle(mesh: ModelMesh, offset: number): Triangle {
	const vertex = (i: number) => new Vector3().fromArray(mesh.positions, mesh.indices[offset + i] * 3);
	return new Triangle(vertex(0), vertex(1), vertex(2));
}

export function meshEdgePoints(mesh: ModelMesh, edge: number): Vector3[] {
	const path: Vector3[] = [];
	for (let i = mesh.edgeOffsets[edge]; i < mesh.edgeOffsets[edge + 1]; i++) {
		path.push(new Vector3().fromArray(mesh.edgePoints, i * 3));
	}
	return path;
}

function bodyEdgePoints(mesh: ModelMesh, edge: number, arcCenter?: Point3 | null, resolving = false): Partial<Record<Extract<BodyPointReference, { kind: 'edgePoint' }>['at'], Vector3>> {
	const path = meshEdgePoints(mesh, edge);
	if (!path.length) return {};
	const center = arcCenter ? new Vector3(...arcCenter) : fitArcCenter(path);
	// A circle's start and halfway point depend on its seam. Keep old references resolvable.
	if (!resolving && center && closedPath(path)) return { center };
	return {
		start: path[0],
		end: path[path.length - 1],
		midpoint: midpoint(path),
		center,
	};
}

function bodySample(mesh: ModelMesh, triangles: readonly number[], facets: readonly Triangle[], point: Vector3): Sample | undefined {
	const projected = new Vector3();
	const closest = new Vector3();
	let distance = Infinity;
	let index = -1;
	for (const [i, triangle] of facets.entries()) {
		triangle.closestPointToPoint(point, projected);
		const next = point.distanceToSquared(projected);
		if (next >= distance) continue;
		distance = next;
		index = i;
		closest.copy(projected);
	}
	if (index < 0) return;
	const triangle = facets[index];
	const offset = triangles[index];
	const barycentric = triangle.getBarycoord(closest, new Vector3());
	const normal = new Vector3();
	if (barycentric) {
		const read = (i: number) => new Vector3().fromArray(mesh.normals, mesh.indices[offset + i] * 3);
		normal.addScaledVector(read(0), barycentric.x)
			.addScaledVector(read(1), barycentric.y)
			.addScaledVector(read(2), barycentric.z);
	}
	if (!normal.lengthSq()) triangle.getNormal(normal);
	return { point: point.toArray(), normal: normal.normalize().toArray() };
}

function faceAxisCenter(facets: readonly Triangle[], axis: FaceAxis | null | undefined): Vector3 | undefined {
	if (!axis || axis.planar || !facets.length) return;
	const origin = new Vector3(...axis.origin);
	const direction = new Vector3(...axis.direction).normalize();
	let start = Infinity, end = -Infinity;
	for (const { a, b, c } of facets) {
		for (const vertex of [a, b, c]) {
			const along = vertex.dot(direction);
			start = Math.min(start, along);
			end = Math.max(end, along);
		}
	}
	return origin.addScaledVector(direction, (start + end) / 2 - origin.dot(direction));
}

type BodySnapGeometry = { axis?: FaceAxis | null; center?: Point3 | null };

export function bodySnapPoints(
	mesh: ModelMesh,
	triangles: readonly number[],
	edges: readonly number[],
	arcCenters?: readonly (Point3 | null)[],
	source?: { body: number; face: FaceKey; edges: Readonly<BodySummary['edges']> } & BodySnapGeometry,
	accept?: (reference: BodyPointReference | undefined) => boolean,
): Sample[] {
	const facets = triangles.map(index => meshTriangle(mesh, index));
	const points: Sample[] = [];
	const add = (point: Vector3, reference?: BodyPointReference) => {
		if (accept && !accept(reference)) return;
		const existing = points.find(entry => point.distanceToSquared(new Vector3(...entry.point)) < 1e-12);
		if (existing) {
			existing.reference ??= reference;
			return;
		}
		const sample = bodySample(mesh, triangles, facets, point);
		if (sample) points.push({ ...sample, reference });
	};
	for (const edgeIndex of new Set(edges)) {
		const key = source?.edges[edgeIndex];
		const samples = bodyEdgePoints(mesh, edgeIndex, arcCenters?.[edgeIndex]);
		for (const at of ['start', 'end', 'midpoint', 'center'] as const) {
			const point = samples[at];
			if (point) add(point, source && key ? { kind: 'edgePoint', body: source.body, face: source.face, edge: key, at } : undefined);
		}
	}
	if (source) {
		const roundCenter = source.center ? new Vector3(...source.center) : faceAxisCenter(facets, source.axis);
		if (roundCenter) add(roundCenter, { kind: 'faceAxisCenter', body: source.body, face: source.face });
	}
	const center = triangleCenter(facets);
	if (center) add(center, source && { kind: 'faceCenter', body: source.body, face: source.face });
	return points;
}

export function bodyPointReference(body: number, face: FaceKey, mesh: ModelMesh, triangles: readonly number[], hit: number, point: Vector3): BodyPointReference | undefined {
	const offset = hit * 3;
	const triangle = triangles.indexOf(offset);
	if (triangle < 0) return;
	const weights = meshTriangle(mesh, offset).getBarycoord(point, new Vector3());
	if (weights) return { kind: 'facePoint', body, face, triangle, triangleCount: triangles.length, weights: weights.toArray() };
}

export function resolveBodyPoint(reference: BodyPointReference, mesh: ModelMesh, triangles: readonly number[], body: { edges: Readonly<BodySummary['edges']>; arcCenters?: readonly (Point3 | null)[] } & BodySnapGeometry): Sample | undefined {
	const facets = triangles.map(index => meshTriangle(mesh, index));
	let point: Vector3 | undefined;
	if (reference.kind === 'edgePoint') {
		const indices = body.edges.flatMap((key, i) => key && sameEdge(key, reference.edge) ? [i] : []);
		if (indices.length !== 1) return;
		const [index] = indices;
		point = bodyEdgePoints(mesh, index, body.arcCenters?.[index], true)[reference.at];
	} else if (reference.kind === 'faceCenter') {
		point = triangleCenter(facets);
	} else if (reference.kind === 'faceAxisCenter') {
		point = body.center ? new Vector3(...body.center) : faceAxisCenter(facets, body.axis);
	} else if (facets.length === reference.triangleCount) {
		const facet = facets[reference.triangle];
		if (facet) {
			const [a, b, c] = reference.weights;
			point = facet.a.clone().multiplyScalar(a).addScaledVector(facet.b, b).addScaledVector(facet.c, c);
		}
	}
	return point && bodySample(mesh, triangles, facets, point);
}

type SketchSnapSource = Pick<DisplaySketch, 'id' | 'plane' | 'drawing' | 'projection' | 'regions' | 'projectionError'>;

export function profileMeshCenter(geometry: BufferGeometry): Point3 | undefined {
	const positions = geometry.getAttribute('position');
	const indices = geometry.getIndex();
	const vertex = (i: number) => new Vector3().fromBufferAttribute(positions, indices?.getX(i) ?? i);
	const triangles = function* () {
		for (let i = 0; i + 2 < (indices?.count ?? positions.count); i += 3) {
			yield new Triangle(vertex(i), vertex(i + 1), vertex(i + 2));
		}
	};
	return triangleCenter(triangles())?.toArray();
}

function sketchSamples(data: SketchSnapSource, add: (point: Vector3, key?: string) => void, centers?: ReadonlyMap<number, Point3>, requested?: string): void {
	const toWorld = (uv: Coordinates) => new Vector3(...sketchPoint(data.plane, uv));
	for (const [index, point] of data.drawing.points.entries()) {
		const id = data.drawing.pointIds?.[index];
		add(toWorld(point), id && JSON.stringify(['point', id]));
	}
	const addPath = (path: (SketchDrawing['paths'][number] | ProjectedEdge), id?: string) => {
		const key = (at: string, index?: number) => id && JSON.stringify(['curve', id, at, index]);
		for (const [index, seg] of (path.segments ?? []).entries()) {
			if (seg.type === 'arc') add(toWorld(seg.center), key('center', index));
		}
		const vertices = path.points.map(toWorld);
		if (!vertices.length) return;
		const segment = path.segments?.length === 1 ? path.segments[0] : undefined;
		if (!requested && (segment?.type === 'arc'
			? Math.abs(segment.sweep) >= 2 * Math.PI - 1e-8
			: !segment && isCircularLoop(vertices))) return;
		add(vertices[0], key('start'));
		add(vertices[vertices.length - 1], key('end'));
		const middle = midpoint(vertices);
		if (middle) add(middle, key('midpoint'));
	};
	for (const path of data.drawing.paths) addPath(path, path.id ?? path.lineId);
	for (const edge of data.projection?.edges ?? []) addPath(edge, `projection:${edge.key}`);
	for (const region of data.regions ?? []) {
		// A letter changes with its text, so nothing can be hung on it.
		if (region.text) continue;
		const regionId = region.boundary ?? region.signature;
		for (const [ring, loop] of [region.profile.outer, ...region.profile.holes].entries()) {
			for (const [index, seg] of loop.segs.entries()) {
				if (seg.type === 'arc') add(toWorld(seg.center), JSON.stringify(['region', regionId, ring, index]));
			}
		}
		const centerKey = JSON.stringify(['region', regionId, 'center']);
		if (requested && requested !== centerKey) continue;
		let center = centers?.get(region.index);
		if (!centers) {
			const geometry = profileToWorldGeometry(data.plane, region.profile);
			if (geometry) {
				center = profileMeshCenter(geometry);
				geometry.dispose();
			}
		}
		if (center) add(new Vector3(...center), centerKey);
	}
}

/** What a point can be hung on in a sketch at `place`: a point of its own, or an end, a middle or a center of a curve. */
export function sketchSamplesAt(data: SketchSnapSource, place: Coordinates): string[] {
	const at = new Vector3(...sketchPoint(data.plane, place));
	const found: string[] = [];
	sketchSamples(data, (point, key) => {
		if (key && point.distanceToSquared(at) < 1e-10) found.push(key);
	}, new Map());
	return found;
}

export function sketchSnapPoints(data: SketchSnapSource, centers: ReadonlyMap<number, Point3> = new Map(), accept?: (reference: SnapPointReference | undefined) => boolean): Sample[] {
	const normal = planeNormal(data.plane).toArray();
	const points: Sample[] = [];
	sketchSamples(data, (point, sample) => {
		const ref = sample && !data.projectionError ? { kind: 'sketchPoint' as const, id: data.id, sample } : undefined;
		if (accept && !accept(ref)) return;
		const existing = points.find(entry => point.distanceToSquared(new Vector3(...entry.point)) < 1e-12);
		if (existing) existing.reference ??= ref;
		else points.push({ point: point.toArray(), normal, reference: ref });
	}, centers);
	return points;
}

export function resolveSketchPoint(data: SketchSnapSource, reference: Extract<SnapPointReference, { kind: 'sketchPoint' }>): Sample | undefined {
	if (data.projectionError) return;
	const matches: Point3[] = [];
	sketchSamples(data, (point, key) => {
		if (key === reference.sample) matches.push(point.toArray());
	}, undefined, reference.sample);
	if (matches.length === 1) return { point: matches[0], normal: planeNormal(data.plane).toArray() };
}
