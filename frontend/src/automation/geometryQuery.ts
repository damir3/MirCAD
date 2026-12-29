import { Box3, Matrix4, Vector3 } from 'three';
import { faceIndices } from '../modelInputs';
import { edgeFeatures, sameEdge, sameFace, type DisplayBody, type ModelMesh } from '../modelProtocol';
import { AgentError, type EdgeType, type FaceType, type GeometryQuery, type GeometryRef, type Triple } from './protocol';

/** Directions this close, as a sine or a cosine's distance from one, count as the same. */
const sameDirection = 1e-3;
const fullTurn = 2 * Math.PI;

export interface FaceShape {
	index: number;
	type: FaceType;
	/** From the mesh: exact for a planar face with straight edges, close for the others. */
	area: number;
	/** The middle of the face, which for a round one is off the surface; of a sphere, its center. */
	center: Vector3;
	bounds: Box3;
	/** Of a planar face, out of the body. */
	normal?: Vector3;
	/** Of a round face. */
	axis?: { origin: Vector3; direction: Vector3 };
	radius?: number;
	/** Of a torus: the circle that its tube follows. */
	bendRadius?: number;
	side?: 'inside' | 'outside';
	/** How far a cylindrical or conical face goes around its axis, in degrees. */
	turn?: number;
}

export interface EdgeShape {
	index: number;
	type: EdgeType;
	/** Close, for a curve; exact for the others. */
	length: number;
	start: Vector3;
	end: Vector3;
	/** Of a straight edge. */
	direction?: Vector3;
	/** Of a circle or an arc. */
	center?: Vector3;
	normal?: Vector3;
	radius?: number;
}

const vector = (value: readonly number[] | undefined | null) => value ? new Vector3(value[0], value[1], value[2]) : undefined;

/** How much of a turn intervals of angles cover together. */
function coverage(intervals: [number, number][]): number {
	const cut = intervals.flatMap(([from, to]): [number, number][] => {
		const start = ((from % fullTurn) + fullTurn) % fullTurn;
		const end = start + to - from;
		return end > fullTurn ? [[start, fullTurn], [0, end - fullTurn]] : [[start, end]];
	}).sort((a, b) => a[0] - b[0]);
	let covered = 0;
	let reached = 0;
	for (const [from, to] of cut) {
		if (to <= reached) continue;
		covered += to - Math.max(from, reached);
		reached = to;
	}
	return Math.min(covered, fullTurn);
}

/** Every face of a body, from its mesh and what the kernel says of its surfaces. */
export function faceShapes(body: DisplayBody & { mesh: ModelMesh }): FaceShape[] {
	const { mesh } = body;
	const triangles = body.faceKeys.map((): number[] => []);
	mesh.faces.forEach((face, triangle) => triangles[face]?.push(triangle * 3));
	return triangles.map((offsets, index): FaceShape => {
		const bounds = new Box3();
		const sum = new Vector3();
		const center = new Vector3();
		let area = 0;
		let flat = true;
		let first: Vector3 | undefined;
		const corners = offsets.map(offset => [0, 1, 2].map(corner => new Vector3().fromArray(mesh.positions, mesh.indices[offset + corner] * 3)));
		for (const [a, b, c] of corners) {
			for (const corner of [a, b, c]) bounds.expandByPoint(corner);
			const normal = b.clone().sub(a).cross(c.clone().sub(a)).multiplyScalar(0.5);
			const size = normal.length();
			if (size < 1e-12) continue;
			area += size;
			sum.add(normal);
			center.addScaledVector(a.clone().add(b).add(c), size / 3);
			normal.divideScalar(size);
			first ??= normal;
			if (normal.dot(first) < 1 - 1e-6) flat = false;
		}
		if (area) center.divideScalar(area);
		const shape = { index, area, center, bounds };
		const round = body.roundSurfaces?.[index];
		if (round) {
			const axis = { origin: vector(round.origin)!, direction: vector(round.direction)!.normalize() };
			if (round.tube) return { ...shape, type: 'torus', axis, radius: round.tube, bendRadius: round.radius };
			return { ...shape, type: round.slope ? 'cone' : 'cylinder', axis, radius: round.radius, ...aroundAxis(corners, axis) };
		}
		if (flat && first) return { ...shape, type: 'plane', normal: sum.normalize() };
		// Only spheres have a center and no axis.
		const middle = vector(body.roundCenters?.[index]);
		if (middle && corners.length) return { ...shape, type: 'sphere', center: middle, radius: corners[0][0].distanceTo(middle) };
		return { ...shape, type: 'freeform' };
	});
}

/** Which way a round face looks, and how far around its axis it goes. */
function aroundAxis(corners: readonly Vector3[][], { origin, direction }: { origin: Vector3; direction: Vector3 }): Pick<FaceShape, 'side' | 'turn'> {
	const outward = (point: Vector3) => {
		const offset = point.clone().sub(origin);
		return offset.addScaledVector(direction, -offset.dot(direction));
	};
	const x = new Vector3(Math.abs(direction.x) < 0.9 ? 1 : 0, Math.abs(direction.x) < 0.9 ? 0 : 1, 0).cross(direction).normalize();
	const y = direction.clone().cross(x);
	let facing = 0;
	const intervals: [number, number][] = [];
	for (const [a, b, c] of corners) {
		const middle = outward(a.clone().add(b).add(c).divideScalar(3));
		facing += b.clone().sub(a).cross(c.clone().sub(a)).dot(middle.normalize());
		// At the tip of a cone the angle means nothing.
		const angles = [a, b, c].map(outward).filter(offset => offset.lengthSq() > 1e-12).map(offset => Math.atan2(offset.dot(y), offset.dot(x)));
		const base = angles[0];
		if (base === undefined) continue;
		const near = angles.map(angle => angle - fullTurn * Math.round((angle - base) / fullTurn));
		intervals.push([Math.min(...near), Math.max(...near)]);
	}
	return { side: facing < 0 ? 'inside' : 'outside', turn: coverage(intervals) * 180 / Math.PI };
}

/** Where a round face meets itself: an edge of the kernel's, and not one of the shape. */
export function seams({ faceEdges = [] }: DisplayBody): Set<number> {
	return new Set(faceEdges.flatMap(edges => edges.filter((edge, at) => edges.indexOf(edge) !== at)));
}

/** Every edge of a body but the seams, from its polylines and what the kernel says of its curves. */
export function edgeShapes(body: DisplayBody & { mesh: ModelMesh }): EdgeShape[] {
	const { edgeOffsets, edgePoints } = body.mesh;
	const skipped = seams(body);
	return body.edges.flatMap((_key, index): EdgeShape[] => {
		if (skipped.has(index)) return [];
		const points: Vector3[] = [];
		for (let point = edgeOffsets[index]; point < edgeOffsets[index + 1]; point++) points.push(new Vector3().fromArray(edgePoints, point * 3));
		if (points.length < 2) return [];
		const [start, end] = [points[0], points[points.length - 1]];
		const line = body.straightEdges[index];
		if (line) {
			const [a, b] = [vector(line[0])!, vector(line[1])!];
			return [{ index, type: 'line', length: a.distanceTo(b), start: a, end: b, direction: b.clone().sub(a).normalize() }];
		}
		const length = points.slice(1).reduce((total, point, at) => total + point.distanceTo(points[at]), 0);
		const center = vector(body.arcCenters?.[index]);
		if (!center) return [{ index, type: 'curve', length, start, end }];
		const normal = vector(body.arcNormals?.[index])?.normalize();
		const radius = start.distanceTo(center);
		const angle = points.slice(1).reduce((total, point, at) => total + point.clone().sub(center).angleTo(points[at].clone().sub(center)), 0);
		const closed = start.distanceTo(end) < 1e-6 * Math.max(1, radius) && angle > Math.PI;
		return [{ index, type: closed ? 'circle' : 'arc', length: radius * (closed ? fullTurn : angle), start, end, center, radius, ...(normal ? { normal } : {}) }];
	});
}

export function hasMesh(body: DisplayBody): body is DisplayBody & { mesh: ModelMesh } {
	return body.mesh !== undefined;
}

export function bodyBounds({ mesh }: DisplayBody, matrix?: Matrix4): Box3 {
	const bounds = new Box3();
	const point = new Vector3();
	const positions = mesh?.positions ?? [];
	for (let index = 0; index < positions.length; index += 3) {
		point.fromArray(positions as ArrayLike<number> as number[], index);
		bounds.expandByPoint(matrix ? point.applyMatrix4(matrix) : point);
	}
	return bounds;
}

/** The face or edge `ref` names on `body`, by its place in it. */
export function resolveIndex(body: DisplayBody, ref: GeometryRef): number {
	const { face, edge } = ref;
	const kind = face === undefined ? 'edge' : 'face';
	const named = face === undefined ? body.edges.flatMap((key, index) => (edge && key ? sameEdge(key, edge) : key === edge) ? [index] : [])
		: face ? faceIndices(body, face) : body.faceKeys.flatMap((key, index) => key === null ? [index] : []);
	if (named.length === 1) return named[0];
	if (named.length > 1) {
		if (ref.index !== undefined && named.includes(ref.index)) return ref.index;
		throw new AgentError('invalid_request', `${named.length} ${kind}s of body ${body.id} share this name. Give the index too, as find_geometry does.`);
	}
	throw new AgentError('not_found', `Body ${body.id} has no such ${kind} now. Find it again with find_geometry.`);
}

/** The reference to a face or an edge, with its place in the body if others share its name or it has none. */
export function geometryReference(body: DisplayBody, owner: Pick<GeometryRef, 'part' | 'component'>, kind: 'face' | 'edge', index: number): GeometryRef {
	const key = kind === 'face' ? body.faceKeys[index] : body.edges[index];
	const shared = key === null || (kind === 'face'
		? body.faceKeys.filter(other => other && sameFace(other, key as never)).length > 1
		: body.edges.filter(other => other && sameEdge(other, key as never)).length > 1);
	return { ...owner, body: body.id, [kind]: key, ...(shared ? { index } : {}) };
}

/** The box around a face, an edge or a whole body. */
export function referenceBounds(body: DisplayBody, ref: GeometryRef, matrix?: Matrix4): Box3 {
	if (!hasMesh(body) || (ref.face === undefined && ref.edge === undefined)) return bodyBounds(body, matrix);
	const { mesh } = body;
	const index = resolveIndex(body, ref);
	const bounds = new Box3();
	const add = (positions: ArrayLike<number>, at: number) => {
		const point = new Vector3(positions[at * 3], positions[at * 3 + 1], positions[at * 3 + 2]);
		bounds.expandByPoint(matrix ? point.applyMatrix4(matrix) : point);
	};
	if (ref.face === undefined) {
		for (let at = mesh.edgeOffsets[index]; at < mesh.edgeOffsets[index + 1]; at++) add(mesh.edgePoints, at);
	} else {
		mesh.faces.forEach((face, triangle) => {
			if (face === index) for (const corner of [0, 1, 2]) add(mesh.positions, mesh.indices[triangle * 3 + corner]);
		});
	}
	return bounds;
}

export const round = (value: number) => Math.round(value * 1e4) / 1e4 || 0;
export const triple = (value: Vector3): Triple => [round(value.x), round(value.y), round(value.z)];
export const boundsReport = (bounds: Box3) => bounds.isEmpty() ? undefined
	: { min: triple(bounds.min), max: triple(bounds.max), size: triple(bounds.getSize(new Vector3())) };

export interface QuerySource {
	bodies: readonly DisplayBody[];
	/** Where the component stands; a part is in its own coordinates. */
	matrix?: Matrix4;
	owner: Pick<GeometryRef, 'part' | 'component'>;
}

function direction(value: Triple, name: string): Vector3 {
	const result = new Vector3(...value);
	if (result.lengthSq() < 1e-18) throw new AgentError('invalid_request', `${name} has no direction.`);
	return result.normalize();
}

/** The nearest a polyline or the triangles' corners come to a point is enough to sort by. */
function distanceTo(point: Vector3, body: DisplayBody & { mesh: ModelMesh }, kind: 'face' | 'edge', index: number, triangles: Map<number, number[]>): number {
	let nearest = Infinity;
	const { mesh } = body;
	if (kind === 'edge') {
		const a = new Vector3(), b = new Vector3();
		for (let at = mesh.edgeOffsets[index]; at < mesh.edgeOffsets[index + 1] - 1; at++) {
			a.fromArray(mesh.edgePoints, at * 3);
			b.fromArray(mesh.edgePoints, at * 3 + 3);
			nearest = Math.min(nearest, segmentDistance(point, a, b));
		}
		return nearest;
	}
	for (const offset of triangles.get(index) ?? []) {
		const [a, b, c] = [0, 1, 2].map(corner => new Vector3().fromArray(mesh.positions, mesh.indices[offset + corner] * 3));
		nearest = Math.min(nearest, triangleDistance(point, a, b, c));
	}
	return nearest;
}

function segmentDistance(point: Vector3, a: Vector3, b: Vector3): number {
	const along = b.clone().sub(a);
	const size = along.lengthSq();
	const t = size ? Math.min(1, Math.max(0, point.clone().sub(a).dot(along) / size)) : 0;
	return point.distanceTo(a.clone().addScaledVector(along, t));
}

function triangleDistance(point: Vector3, a: Vector3, b: Vector3, c: Vector3): number {
	const normal = b.clone().sub(a).cross(c.clone().sub(a));
	const sides = Math.min(segmentDistance(point, a, b), segmentDistance(point, b, c), segmentDistance(point, c, a));
	if (normal.lengthSq() < 1e-24) return sides;
	normal.normalize();
	const height = point.clone().sub(a).dot(normal);
	const foot = point.clone().addScaledVector(normal, -height);
	const within = ([[a, b], [b, c], [c, a]] as const).every(([from, to]) => to.clone().sub(from).cross(foot.clone().sub(from)).dot(normal) >= 0);
	return within ? Math.abs(height) : sides;
}

/** Whether a point is nearer to the far end of a round face, along its axis, than to the near one. */
export function nearFarEnd({ positions, indices, faces }: ModelMesh, face: number, { origin, direction }: { origin: Vector3; direction: Vector3 }, point: Triple): boolean {
	const along = (place: Vector3) => place.sub(origin).dot(direction);
	let [low, high] = [Infinity, -Infinity];
	for (let corner = 0; corner < indices.length; corner++) {
		if (faces[Math.floor(corner / 3)] !== face) continue;
		const height = along(new Vector3().fromArray(positions, indices[corner] * 3));
		low = Math.min(low, height);
		high = Math.max(high, height);
	}
	return along(new Vector3(...point)) > (low + high) / 2;
}

/** How far a point is from a mesh. */
export function distanceToMesh({ positions, indices }: ModelMesh, point: Vector3): number {
	let nearest = Infinity;
	for (let offset = 0; offset < indices.length; offset += 3) {
		const [a, b, c] = [0, 1, 2].map(corner => new Vector3().fromArray(positions, indices[offset + corner] * 3));
		nearest = Math.min(nearest, triangleDistance(point, a, b, c));
	}
	return nearest;
}

/** Whether a closed mesh has a point in it: its triangles then cover the whole sphere of view from there. */
export function meshContains({ positions, indices }: ModelMesh, point: Vector3): boolean {
	let solid = 0;
	for (let offset = 0; offset < indices.length; offset += 3) {
		const [a, b, c] = [0, 1, 2].map(corner => new Vector3().fromArray(positions, indices[offset + corner] * 3).sub(point));
		const [la, lb, lc] = [a.length(), b.length(), c.length()];
		solid += 2 * Math.atan2(a.dot(b.clone().cross(c)), la * lb * lc + a.dot(b) * lc + b.dot(c) * la + c.dot(a) * lb);
	}
	return Math.abs(solid) > fullTurn;
}

/** Finds faces or edges, and describes each with a reference that the other commands take. */
export function findGeometry({ bodies, matrix, owner }: QuerySource, query: GeometryQuery): Record<string, unknown> {
	const wanted = bodies.filter(body => query.body === undefined || body.id === query.body);
	if (query.body !== undefined && !wanted.length) throw new AgentError('not_found', `There is no body ${query.body}. Bodies: ${bodies.map(({ id }) => id).join(', ') || 'none'}.`);
	// A circle is parallel to nothing but its axis: only who asks for round edges means that.
	const wantedType = query.type ?? (query.kind === 'edge' && query.parallelTo && !query.radius ? 'line' : undefined);
	const inverse = matrix?.clone().invert();
	const normal = query.normal && direction(query.normal, 'normal');
	const along = query.parallelTo && direction(query.parallelTo, 'parallelTo');
	const near = query.near && new Vector3(...query.near);
	const place = (point: Vector3) => triple(matrix ? point.clone().applyMatrix4(matrix) : point);
	const turned = (value: Vector3) => matrix ? value.clone().transformDirection(matrix) : value.clone();
	const parallel = (value: Vector3 | undefined) => !along || Boolean(value && turned(value).cross(along).length() < sameDirection);
	// Radii come from the kernel's arithmetic: 5 also finds 4.9999999.
	const sized = (value: number | undefined) => !query.radius || (value !== undefined && value >= query.radius.min - 1e-4 && value <= query.radius.max + 1e-4);
	const found: { distance: number; report: Record<string, unknown> }[] = [];

	for (const body of wanted.filter(hasMesh)) {
		const triangles = new Map<number, number[]>();
		if (near && query.kind === 'face') {
			body.mesh.faces.forEach((face, triangle) => {
				const group = triangles.get(face);
				if (group) group.push(triangle * 3);
				else triangles.set(face, [triangle * 3]);
			});
		}
		const local = near && inverse ? near.clone().applyMatrix4(inverse) : near;
		const add = (index: number, report: Record<string, unknown>) => {
			const distance = local ? distanceTo(local, body, query.kind, index, triangles) : 0;
			found.push({ distance, report: { ...report, ...(local ? { distance: round(distance) } : {}) } });
		};
		const reference = (index: number) => geometryReference(body, owner, query.kind, index);
		if (query.kind === 'face') {
			for (const shape of faceShapes(body)) {
				const { index, type, axis } = shape;
				if (wantedType && wantedType !== type) continue;
				if (query.side && query.side !== shape.side) continue;
				if (query.feature !== undefined && body.faceKeys[index]?.feature !== query.feature) continue;
				if (normal && !(shape.normal && turned(shape.normal).dot(normal) > 1 - sameDirection)) continue;
				if (!parallel(axis?.direction) || !sized(shape.radius)) continue;
				add(index, {
					ref: reference(index), type, approxArea: round(shape.area), center: place(shape.center),
					...(shape.normal ? { normal: triple(turned(shape.normal)) } : {}),
					...(axis ? { axis: { origin: place(axis.origin), direction: triple(turned(axis.direction)) } } : {}),
					...(shape.radius === undefined ? {} : { radius: round(shape.radius) }),
					...(shape.bendRadius === undefined ? {} : { bendRadius: round(shape.bendRadius) }),
					...(shape.side ? { side: shape.side, turn: round(shape.turn!) } : {}),
					...(body.faceKeys[index] ? { feature: body.faceKeys[index]!.feature } : {}),
				});
			}
			continue;
		}
		const around = query.face && query.face.body === body.id ? new Set(body.faceEdges?.[resolveIndex(body, query.face)] ?? []) : undefined;
		if (query.face && !around) continue;
		for (const shape of edgeShapes(body)) {
			const { index, type } = shape;
			const key = body.edges[index];
			if (around && !around.has(index)) continue;
			if (wantedType && wantedType !== type) continue;
			if (query.feature !== undefined && !(key && edgeFeatures(key).includes(query.feature))) continue;
			if (!parallel(shape.direction ?? shape.normal) || !sized(shape.radius)) continue;
			add(index, {
				ref: reference(index), type, [type === 'curve' ? 'approxLength' : 'length']: round(shape.length),
				...(type === 'circle' ? {} : { start: place(shape.start), end: place(shape.end) }),
				...(shape.center ? { center: place(shape.center), radius: round(shape.radius!) } : {}),
				...(shape.normal ? { axis: triple(turned(shape.normal)) } : {}),
				...(body.openEdges.includes(index) ? { open: true } : {}),
			});
		}
	}
	if (near) found.sort((a, b) => a.distance - b.distance);
	return { total: found.length, [`${query.kind}s`]: found.slice(0, query.limit).map(({ report }) => report) };
}
