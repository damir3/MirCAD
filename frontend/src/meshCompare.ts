import { BufferAttribute, BufferGeometry, DoubleSide, Matrix4, Ray, Vector3 } from 'three';
import { CENTER, MeshBVH } from 'three-mesh-bvh';
import type { MeshData } from './meshData';
import { referenceMatrix, type MeshPlacement } from './meshReference';
import type { Point3 } from './modelProtocol';

/** The mesh of a body. Its vertices are on the true surface and have the normals of it. */
export interface BodySurface {
	positions: Float32Array;
	normals: Float32Array;
	indices: Uint32Array;
}

/** A surface with how far it is from another one, at every vertex and in millimeters. */
export interface Deviations {
	positions: Float32Array;
	indices: Uint32Array;
	/** Positive where the body lacks material that the mesh has, negative where it has too much. */
	values: Float32Array;
	/** The part of the surface that each vertex stands for. */
	areas: Float32Array;
}

export interface DeviationSummary {
	/** Where the body lacks the most, and where it has the most to spare. */
	above?: { value: number; at: Point3 };
	below?: { value: number; at: Point3 };
	/** The mean distance over the surface, whichever way it goes. */
	mean: number;
	/** How much of the surface is within the tolerance, from 0 to 1. */
	within: number;
}

type Progress = (share: number) => void;

/** So many triangles show a deviation anywhere on a surface, and take a few seconds. */
const wantedTriangles = 60_000;
const mostVertices = 400_000;
/** Vertices between two chances for other work. */
const batch = 4000;

interface Refined {
	positions: Float32Array;
	points: Float32Array;
	normals?: Float32Array;
	indices: Uint32Array;
}

/**
 * Split triangles until no side is longer than `step`. A flat face has vertices only along its edges,
 * and nothing in the middle of it could be told from them. With normals, new points are on the curved
 * surface and not on the chords; what shows stays closed along the edges of the faces.
 */
function refine(positions: Float32Array, normals: Float32Array | undefined, triangles: Uint32Array, step: number): Refined {
	const shown = Array.from(positions), points = Array.from(positions), directions = normals && Array.from(normals);
	let indices = Array.from(triangles);
	const longest = step * step;
	const long = (a: number, b: number) => (shown[a * 3] - shown[b * 3]) ** 2 + (shown[a * 3 + 1] - shown[b * 3 + 1]) ** 2 + (shown[a * 3 + 2] - shown[b * 3 + 2]) ** 2 > longest;
	for (let pass = 0; pass < 16; pass++) {
		const sides = new Map<number, number>();
		const count = shown.length / 3;
		// A pass adds no more than one vertex to a side; past the limit the rest stays coarse.
		if (count > mostVertices / 2) break;
		const key = (a: number, b: number) => a < b ? a * count + b : b * count + a;
		for (let at = 0; at < indices.length; at += 3) for (let side = 0; side < 3; side++) {
			const a = indices[at + side], b = indices[at + (side + 1) % 3];
			if (long(a, b)) sides.set(key(a, b), (sides.get(key(a, b)) ?? 0) + 1);
		}
		if (!sides.size) break;
		const middles = new Map<number, number>();
		for (const [side, users] of sides) {
			const a = Math.floor(side / count), b = side % count;
			const middle = shown.length / 3;
			middles.set(side, middle);
			const curved = [0, 1, 2].map(axis => (points[a * 3 + axis] + points[b * 3 + axis]) / 2);
			if (directions) {
				let one = 0, two = 0;
				for (let axis = 0; axis < 3; axis++) {
					const along = points[b * 3 + axis] - points[a * 3 + axis];
					one += along * directions[a * 3 + axis];
					two -= along * directions[b * 3 + axis];
				}
				const normal = [0, 1, 2].map(axis => directions[a * 3 + axis] + directions[b * 3 + axis]);
				const length = Math.hypot(...normal) || 1;
				for (let axis = 0; axis < 3; axis++) {
					curved[axis] -= (one * directions[a * 3 + axis] + two * directions[b * 3 + axis]) / 8;
					directions.push(normal[axis] / length);
				}
			}
			for (let axis = 0; axis < 3; axis++) {
				points.push(curved[axis]);
				// The face on the other side of an edge curves its own way.
				shown.push(users > 1 ? curved[axis] : (shown[a * 3 + axis] + shown[b * 3 + axis]) / 2);
			}
		}
		const next: number[] = [];
		for (let at = 0; at < indices.length; at += 3) {
			const corners = [indices[at], indices[at + 1], indices[at + 2]];
			const cuts = corners.map((corner, side) => middles.get(key(corner, corners[(side + 1) % 3])));
			const cutCount = cuts.filter(cut => cut !== undefined).length;
			if (!cutCount) next.push(...corners);
			else if (cutCount === 3) {
				const [ab, bc, ca] = cuts as number[], [a, b, c] = corners;
				next.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
			} else {
				// Turn it so that the first side is cut, and the last one is not.
				const first = cuts.findIndex((cut, side) => cut !== undefined && cuts[(side + 2) % 3] === undefined);
				const [a, b, c] = [0, 1, 2].map(side => corners[(first + side) % 3]);
				const ab = cuts[first]!, bc = cuts[(first + 1) % 3];
				if (bc === undefined) next.push(a, ab, c, ab, b, c);
				else next.push(ab, b, bc, a, ab, bc, a, bc, c);
			}
		}
		indices = next;
	}
	return { positions: Float32Array.from(shown), points: Float32Array.from(points), ...(directions ? { normals: Float32Array.from(directions) } : {}), indices: Uint32Array.from(indices) };
}

function areasOf(positions: Float32Array, indices: Uint32Array): Float32Array {
	const areas = new Float32Array(positions.length / 3);
	const a = new Vector3(), b = new Vector3(), c = new Vector3();
	for (let at = 0; at < indices.length; at += 3) {
		a.fromArray(positions, indices[at] * 3);
		b.fromArray(positions, indices[at + 1] * 3).sub(a);
		c.fromArray(positions, indices[at + 2] * 3).sub(a);
		const share = b.cross(c).length() / 6;
		for (let corner = 0; corner < 3; corner++) areas[indices[at + corner]] += share;
	}
	return areas;
}

/** How long sides may be so that a surface has about as many triangles as are wanted. */
const stepFor = (areas: Float32Array) => Math.max(0.05, Math.sqrt(areas.reduce((sum, area) => sum + area, 0) / (wantedTriangles * Math.sqrt(3) / 4)));

function treeOf(positions: Float32Array, indices: Uint32Array): MeshBVH {
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(positions, 3));
	geometry.setIndex(new BufferAttribute(indices, 1));
	return new MeshBVH(geometry, { strategy: CENTER, indirect: true });
}

/** A mesh that points can be measured to. */
export interface CompareTarget {
	data: MeshData;
	tree: MeshBVH;
	/** It has no holes, so that inside and outside can be told. */
	closed: boolean;
}

export const compareTarget = (data: MeshData, closed: boolean): CompareTarget => ({ data, tree: treeOf(data.positions, data.indices), closed });

type Closest = NonNullable<ReturnType<MeshBVH['closestPointToPoint']>>;
const newClosest = (): Closest => ({ point: new Vector3(), distance: 0, faceIndex: 0 });

/** Whether a point is inside a closed surface, seen along a direction. Undefined when it is not clear. */
function isInside(tree: MeshBVH, closed: boolean, point: Vector3, direction: Vector3): boolean | undefined {
	if (!closed) return undefined;
	const hit = tree.raycastFirst(new Ray(point, direction), DoubleSide);
	return hit?.face ? hit.face.normal.dot(direction) > 0 : false;
}

/** A break for the messages that wait in the queue. */
const breathe = () => new Promise<void>(resolve => { setTimeout(resolve); });

async function measure(points: Float32Array, distanceAt: (index: number) => number, progress?: Progress): Promise<Float32Array> {
	const values = new Float32Array(points.length / 3);
	for (let index = 0; index < values.length; index++) {
		const distance = distanceAt(index);
		// Less than that is only how the numbers are rounded.
		values[index] = Math.abs(distance) < 1e-5 ? 0 : distance;
		if ((index + 1) % batch) continue;
		progress?.((index + 1) / values.length);
		await breathe();
	}
	return values;
}

/** How far the surface of a body is from the nearest of some meshes. */
export async function compareBody(surface: BodySurface, targets: readonly { target: CompareTarget; placement: MeshPlacement }[], progress?: Progress): Promise<Deviations> {
	const { positions, points, normals, indices } = refine(surface.positions, surface.normals, surface.indices, stepFor(areasOf(surface.positions, surface.indices)));
	const placed = targets.map(({ target, placement }) => {
		const matrix = referenceMatrix(placement);
		return { target, scale: placement.scale, inverse: matrix.clone().invert(), direction: new Matrix4().extractRotation(matrix).invert() };
	});
	const point = new Vector3(), local = new Vector3(), normal = new Vector3(), turned = new Vector3(), found = newClosest();
	const values = await measure(points, index => {
		point.fromArray(points, index * 3);
		normal.fromArray(normals!, index * 3).normalize();
		let best = Infinity;
		for (const { target, scale, inverse, direction } of placed) {
			local.copy(point).applyMatrix4(inverse);
			if (!target.tree.closestPointToPoint(local, found, 0, Number.isFinite(best) ? Math.abs(best) / scale : Infinity)) continue;
			const distance = found.distance * scale;
			if (distance >= Math.abs(best)) continue;
			turned.copy(normal).applyMatrix4(direction);
			const along = found.point.sub(local).dot(turned) * scale;
			// Beside a hole the nearest place is off to the side, and says nothing of what lacks material.
			const inside = Math.abs(along) < distance / 2 ? isInside(target.tree, target.closed, local, turned) : undefined;
			best = (inside ?? along >= 0) ? distance : -distance;
		}
		return Number.isFinite(best) ? best : NaN;
	}, progress);
	progress?.(1);
	return { positions, indices, values, areas: areasOf(positions, indices) };
}

/** How far a mesh is from the nearest of some bodies. The mesh is given back where it is in the part. */
export async function compareMesh(target: CompareTarget, placement: MeshPlacement, bodies: readonly (BodySurface & { closed: boolean })[], progress?: Progress): Promise<Deviations> {
	const matrix = referenceMatrix(placement);
	const inPart = new Float32Array(target.data.positions.length);
	const point = new Vector3();
	for (let at = 0; at < inPart.length; at += 3) point.fromArray(target.data.positions, at).applyMatrix4(matrix).toArray(inPart, at);
	const { positions, indices } = refine(inPart, undefined, target.data.indices, stepFor(areasOf(inPart, target.data.indices)));
	const surfaces = bodies.map(body => ({ ...body, tree: treeOf(body.positions, body.indices) }));
	const found = newClosest();
	const corners = [new Vector3(), new Vector3(), new Vector3()], normals = [new Vector3(), new Vector3(), new Vector3()];
	const across = new Vector3(), side = new Vector3(), out = new Vector3(), nearest = new Vector3(), offset = new Vector3();
	const values = await measure(positions, index => {
		point.fromArray(positions, index * 3);
		let best = Infinity;
		for (const { tree, closed, positions: vertices, normals: directions, indices: triangles } of surfaces) {
			if (!tree.closestPointToPoint(point, found, 0, Number.isFinite(best) ? Math.abs(best) + 1 : Infinity)) continue;
			for (let corner = 0; corner < 3; corner++) {
				const vertex = triangles[found.faceIndex * 3 + corner];
				corners[corner].fromArray(vertices, vertex * 3);
				normals[corner].fromArray(directions, vertex * 3);
			}
			// The body is round between the corners of its triangles: put the place on the true surface.
			across.subVectors(corners[1], corners[0]).cross(side.subVectors(corners[2], corners[0]));
			const area = across.lengthSq();
			nearest.copy(found.point);
			out.set(0, 0, 0);
			for (let corner = 0; corner < 3 && area; corner++) {
				const weight = side.subVectors(corners[(corner + 2) % 3], corners[(corner + 1) % 3]).cross(offset.subVectors(found.point, corners[(corner + 1) % 3])).dot(across) / area;
				nearest.addScaledVector(normals[corner], -weight / 2 * offset.subVectors(found.point, corners[corner]).dot(normals[corner]));
				out.addScaledVector(normals[corner], weight);
			}
			out.normalize();
			offset.subVectors(point, nearest);
			const distance = offset.length();
			if (distance >= Math.abs(best)) continue;
			const along = offset.dot(out);
			const inside = Math.abs(along) < distance / 2 ? isInside(tree, closed, point, out) : undefined;
			best = (inside === undefined ? along >= 0 : !inside) ? distance : -distance;
		}
		return Number.isFinite(best) ? best : NaN;
	}, progress);
	progress?.(1);
	return { positions, indices, values, areas: areasOf(positions, indices) };
}

/** What the panel says of all the surfaces together. */
export function summarize(surfaces: readonly Deviations[], tolerance: number): DeviationSummary {
	const summary: DeviationSummary = { mean: 0, within: 0 };
	let total = 0;
	for (const { positions, values, areas } of surfaces) {
		values.forEach((value, index) => {
			if (!Number.isFinite(value)) return;
			total += areas[index];
			summary.mean += Math.abs(value) * areas[index];
			if (Math.abs(value) <= tolerance) summary.within += areas[index];
			const at = (): Point3 => [positions[index * 3], positions[index * 3 + 1], positions[index * 3 + 2]];
			if (value > (summary.above?.value ?? 0)) summary.above = { value, at: at() };
			if (value < (summary.below?.value ?? 0)) summary.below = { value, at: at() };
		});
	}
	if (total) {
		summary.mean /= total;
		summary.within /= total;
	}
	return summary;
}
