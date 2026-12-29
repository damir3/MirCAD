import { Triangle, Vector3 } from 'three';
import type { Frame, Vec3 } from './assembly';
import { planeNormal, type BodyPointReference, type ConstructionGeometry } from './construction';
import { resolveBodyPoint, triangleCenter } from './constructionSnap';
import { faceIndices } from './modelInputs';
import { sameEdge, type BodySummary, type ModelMesh, type SketchPlane } from './modelProtocol';

/**
 * Frames at snaps: an origin with Z and X axes, the same for joints and Align, on the main thread
 * and in the modeling worker, so a preview lands where the build puts it.
 */

/** A body with its mesh. */
export type MeshBody = BodySummary & { mesh: ModelMesh };

/** An X axis at right angles to `z`, chosen the same way each time. */
export function perpendicular(z: Vector3): Vector3 {
	const x = Math.abs(z.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
	return x.addScaledVector(z, -x.dot(z)).normalize();
}

/** The normal of the plane an edge lies in, from its polyline (Newell's method). */
export function edgeNormal(mesh: ModelMesh, edge: number): Vector3 | undefined {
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

export function facets(mesh: ModelMesh, triangles: readonly number[]): Triangle[] {
	const vertex = (index: number) => new Vector3().fromArray(mesh.positions, mesh.indices[index] * 3);
	return triangles.map(offset => new Triangle(vertex(offset), vertex(offset + 1), vertex(offset + 2)));
}

/** Offsets into the index buffer of one face's triangles. */
export function faceTriangles(mesh: ModelMesh, face: number): number[] {
	const triangles: number[] = [];
	mesh.faces.forEach((index, triangle) => {
		if (index === face) triangles.push(triangle * 3);
	});
	return triangles;
}

/**
 * The frame at a snap on `face`: Z along the face normal, a round face's axis, or the normal of a
 * circle's plane pointing out of the face; X chosen from Z. `triangles` are the face's.
 */
export function snapFrame(
	body: MeshBody, face: number, triangles: readonly number[], reference: BodyPointReference, point: Readonly<Vec3>, normal: Readonly<Vec3>,
): Frame {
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
				const middle = triangleCenter(facets(body.mesh, triangles));
				if (middle && plane.dot(new Vector3(...point).sub(middle)) < 0) plane.negate();
			}
			z = plane;
		}
	}
	if (!z.lengthSq()) z.set(0, 0, 1);
	return { origin: [point[0], point[1], point[2]], x: perpendicular(z).toArray(), z: z.toArray() };
}

/**
 * The frame at a body snap in this body, or undefined when its face or edge is gone or ambiguous.
 * `trianglesOf` gives a face's triangles, when the caller already indexed them.
 */
export function referenceFrame(
	body: MeshBody, reference: BodyPointReference, trianglesOf: (face: number) => readonly number[] = face => faceTriangles(body.mesh, face),
): Frame | undefined {
	if (reference.kind === 'facePoint') return;
	const faces = faceIndices(body, reference.face);
	if (faces.length !== 1) return;
	const [face] = faces;
	const triangles = trianglesOf(face);
	const sample = resolveBodyPoint(reference, body.mesh, triangles, {
		edges: body.edges, arcCenters: body.arcCenters, axis: body.faceAxes[face], center: body.roundCenters?.[face],
	});
	return sample && snapFrame(body, face, triangles, reference, sample.point, sample.normal);
}

/** A plane's frame: its origin, normal and X direction. */
export function planeFrame(plane: SketchPlane): Frame {
	return { origin: vec(plane.origin), x: vec(plane.x_dir), z: vec(planeNormal(plane).toArray()) };
}

/** A construction item's frame: a plane's own, an axis from its middle, a point with the part's axes. A spline has none. */
export function constructionFrame(geometry: ConstructionGeometry): Frame | undefined {
	if (geometry.kind === 'plane') return planeFrame(geometry.plane);
	if (geometry.kind === 'point') return { origin: vec(geometry.point), x: [1, 0, 0], z: [0, 0, 1] };
	if (geometry.kind === 'curve') return;
	const [a, b] = geometry.points.map(point => new Vector3(...point));
	const z = b.clone().sub(a);
	if (z.lengthSq() < 1e-18) return;
	z.normalize();
	return { origin: vec(a.add(b).multiplyScalar(0.5).toArray()), x: perpendicular(z).toArray(), z: z.toArray() };
}

function vec(point: Readonly<ArrayLike<number>>): Vec3 {
	return [point[0], point[1], point[2]];
}
