import { Triangle, Vector3 } from 'three';
import { identityFrame, type Frame, type JointSnap, type Vec3 } from './assembly';
import type { BodyPointReference } from './construction';
import { bodySnapPoints, resolveBodyPoint, triangleCenter } from './constructionSnap';
import { sameFace } from './modelInputs';
import { sameEdge, type DisplayBody, type ModelMesh } from './modelProtocol';
import type { PartBuild } from './partBuildService';

/** A place a joint can attach to, in part coordinates. */
export interface SnapCandidate {
	reference: BodyPointReference;
	frame: Frame;
}

interface BodyIndex {
	body: DisplayBody & { mesh: ModelMesh };
	/** Triangle offsets into the index buffer, by face. */
	faces: Map<number, number[]>;
	snaps: Map<number, SnapCandidate[]>;
}

const indexes = new WeakMap<PartBuild, Map<number, BodyIndex>>();

function bodyIndex(build: PartBuild, id: number): BodyIndex | undefined {
	let bodies = indexes.get(build);
	if (!bodies) {
		bodies = new Map();
		for (const body of build.bodies) {
			if (!body.mesh) continue;
			const faces = new Map<number, number[]>();
			body.mesh.faces.forEach((face, triangle) => {
				const list = faces.get(face);
				if (list) list.push(triangle * 3);
				else faces.set(face, [triangle * 3]);
			});
			bodies.set(body.id, { body: body as BodyIndex['body'], faces, snaps: new Map() });
		}
		indexes.set(build, bodies);
	}
	return bodies.get(id);
}

/** An X axis at right angles to `z`, chosen the same way each time. */
function perpendicular(z: Vector3): Vector3 {
	const x = Math.abs(z.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
	return x.addScaledVector(z, -x.dot(z)).normalize();
}

/** The normal of the plane an edge lies in, from its polyline (Newell's method). */
function edgeNormal(mesh: ModelMesh, edge: number): Vector3 | undefined {
	const points: Vector3[] = [];
	for (let index = mesh.edgeOffsets[edge]; index < mesh.edgeOffsets[edge + 1]; index++) {
		points.push(new Vector3().fromArray(mesh.edgePoints, index * 3));
	}
	if (points.length < 3) return;
	const normal = new Vector3();
	for (const [index, a] of points.entries()) {
		const b = points[(index + 1) % points.length];
		normal.x += (a.y - b.y) * (a.z + b.z);
		normal.y += (a.z - b.z) * (a.x + b.x);
		normal.z += (a.x - b.x) * (a.y + b.y);
	}
	return normal.lengthSq() > 1e-18 ? normal.normalize() : undefined;
}

function facets(mesh: ModelMesh, triangles: readonly number[]): Triangle[] {
	const vertex = (index: number) => new Vector3().fromArray(mesh.positions, mesh.indices[index] * 3);
	return triangles.map(offset => new Triangle(vertex(offset), vertex(offset + 1), vertex(offset + 2)));
}

/**
 * The joint frame at a snap: Z along the face normal, a round face's axis, or the normal of a
 * circle's plane pointing out of the face; X chosen from Z.
 */
function snapFrame(index: BodyIndex, face: number, reference: BodyPointReference, point: Readonly<Vec3>, normal: Readonly<Vec3>): Frame {
	const { body } = index;
	let z = new Vector3(...normal).normalize();
	const axis = body.faceAxes[face];
	if (reference.kind === 'faceAxisCenter' && axis && !axis.planar) {
		z = new Vector3(...axis.direction).normalize();
	} else if (reference.kind === 'edgePoint' && reference.at === 'center') {
		const edge = body.edges.findIndex(key => key !== null && sameEdge(key, reference.edge));
		const plane = edge >= 0 ? edgeNormal(body.mesh, edge) : undefined;
		if (plane) {
			if (Math.abs(plane.dot(z)) > 0.5) {
				if (plane.dot(z) < 0) plane.negate();
			} else {
				// A circle at the end of a round face: point out of the face.
				const middle = triangleCenter(facets(body.mesh, index.faces.get(face) ?? []));
				if (middle && plane.dot(new Vector3(...point).sub(middle)) < 0) plane.negate();
			}
			z = plane;
		}
	}
	if (!z.lengthSq()) z.set(0, 0, 1);
	return { origin: [point[0], point[1], point[2]], x: perpendicular(z).toArray(), z: z.toArray() };
}

/** The places on one face a joint can attach to: its centre, its axis, its edges' ends, middles and centres. */
export function faceSnaps(build: PartBuild, bodyId: number, face: number): SnapCandidate[] {
	const index = bodyIndex(build, bodyId);
	const key = index?.body.faceKeys[face];
	if (!index || !key) return [];
	const cached = index.snaps.get(face);
	if (cached) return cached;
	const { body } = index;
	const samples = bodySnapPoints(body.mesh, index.faces.get(face) ?? [], body.faceEdges?.[face] ?? [], body.arcCenters, {
		body: bodyId, face: key, edges: body.edges, axis: body.faceAxes[face], center: body.roundCenters?.[face],
	});
	const snaps = samples.flatMap((sample): SnapCandidate[] => {
		const { reference } = sample;
		if (!reference || reference.kind === 'sketchPoint' || reference.kind === 'facePoint') return [];
		return [{ reference, frame: snapFrame(index, face, reference, sample.point, sample.normal) }];
	});
	index.snaps.set(face, snaps);
	return snaps;
}

/** A snap's frame in this build of its part, or undefined when the picked geometry is gone. */
export function resolveSnap(build: PartBuild, snap: JointSnap): Frame | undefined {
	if (snap.kind === 'origin') return identityFrame();
	if (snap.kind === 'fixed') return;
	const { reference } = snap;
	const index = bodyIndex(build, reference.body);
	if (!index) return;
	const { body } = index;
	const faces = body.faceKeys.flatMap((key, face) => sameFace(key, reference.face) ? [face] : []);
	if (faces.length !== 1) return;
	const [face] = faces;
	const sample = resolveBodyPoint(reference, body.mesh, index.faces.get(face) ?? [], {
		edges: body.edges, arcCenters: body.arcCenters, axis: body.faceAxes[face], center: body.roundCenters?.[face],
	});
	return sample && snapFrame(index, face, reference, sample.point, sample.normal);
}
