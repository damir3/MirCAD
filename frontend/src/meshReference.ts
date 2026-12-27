import { Matrix4, Quaternion, Vector3 } from 'three';
import { isMeshHash, type MeshData } from './meshData';
import type { MeshCircle, MeshShape } from './meshRegion';
import type { Point3 } from './modelProtocol';

/** Where a mesh stands: turned by a unit quaternion (x, y, z, w), then moved. */
export interface MeshPose {
	position: Point3;
	rotation: [number, number, number, number];
}

/** A mesh from an STL or 3MF file that a part is drawn after. It is not a body and has no place in the timeline. */
export interface MeshReference {
	id: number;
	name: string;
	/** The mesh in the document's store, by its hash. */
	mesh: string;
	pose: MeshPose;
	/** Millimeters in a unit of the file, with what the user has changed. */
	scale: number;
	/** From 0 to 1; `defaultReferenceOpacity` when it is not set. */
	opacity?: number;
	/** How near to a surface or curve the mesh is on it, in millimeters. By default the noise of the mesh says. */
	tolerance?: number;
}

export const defaultReferenceOpacity = 0.6;
export const minReferenceOpacity = 0.1;
export const minReferenceTolerance = 0.001;
export const maxReferenceTolerance = 100;
export const identityPose = (): MeshPose => ({ position: [0, 0, 0], rotation: [0, 0, 0, 1] });

export type MeshPlacement = Pick<MeshReference, 'pose' | 'scale'>;

/** From the coordinates of the file to those of the part. */
export function referenceMatrix({ pose, scale }: MeshPlacement): Matrix4 {
	return new Matrix4().compose(new Vector3(...pose.position), new Quaternion(...pose.rotation), new Vector3(scale, scale, scale));
}

/** The placement after the part's coordinates are turned and moved by `change`. */
export function movedReference({ pose, scale }: MeshPlacement, change: Matrix4): MeshPlacement {
	const position = new Vector3(...pose.position).applyMatrix4(change);
	const rotation = new Quaternion().setFromRotationMatrix(change).multiply(new Quaternion(...pose.rotation)).normalize();
	return { pose: { position: position.toArray(), rotation: rotation.toArray() as MeshPose['rotation'] }, scale };
}

/** The placement at another scale, with one point of the part staying where it is. */
export function scaledReference({ pose, scale }: MeshPlacement, next: number, fixed: Point3): MeshPlacement {
	const position = new Vector3(...pose.position).sub(new Vector3(...fixed)).multiplyScalar(next / scale).add(new Vector3(...fixed));
	return { pose: { position: position.toArray(), rotation: [...pose.rotation] }, scale: next };
}

export function samePlacement(a: MeshPlacement, b: MeshPlacement): boolean {
	return a.scale === b.scale && a.pose.position.every((value, axis) => value === b.pose.position[axis])
		&& a.pose.rotation.every((value, axis) => value === b.pose.rotation[axis]);
}

function record(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid mesh reference.');
	return value as Record<string, unknown>;
}

function numbers(value: unknown, count: number): number[] {
	if (!Array.isArray(value) || value.length !== count || !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
		throw new Error('Invalid mesh reference.');
	}
	return value;
}

export function readMeshPlacement(value: unknown): MeshPlacement {
	const { pose, scale } = record(value);
	const { position, rotation } = record(pose);
	const quaternion = numbers(rotation, 4);
	if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0 || Math.abs(Math.hypot(...quaternion) - 1) > 1e-6) {
		throw new Error('Invalid mesh reference.');
	}
	return { pose: { position: numbers(position, 3).slice() as unknown as Point3, rotation: [...quaternion] as unknown as MeshPose['rotation'] }, scale };
}

/** A part's references as a file holds them; anything malformed is refused. */
export function readMeshReferences(value: unknown, unique: (id: unknown) => number): MeshReference[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error('Invalid mesh references.');
	return value.map(entry => {
		const { id, name, mesh, opacity, tolerance, ...placement } = record(entry);
		if (typeof name !== 'string' || !name.trim() || !isMeshHash(mesh)
			|| (opacity !== undefined && (typeof opacity !== 'number' || !(opacity >= minReferenceOpacity && opacity <= 1)))
			|| (tolerance !== undefined && (typeof tolerance !== 'number' || !(tolerance >= minReferenceTolerance && tolerance <= maxReferenceTolerance)))) {
			throw new Error('Invalid mesh reference.');
		}
		return { id: unique(id), name: name.trim().slice(0, 120), mesh, ...readMeshPlacement(placement), ...(opacity === undefined ? {} : { opacity }), ...(tolerance === undefined ? {} : { tolerance }) };
	});
}

/** The box around a mesh as it stands, along the axes of the part. */
export function placedBounds({ positions }: MeshData, placement: MeshPlacement): { min: Point3; max: Point3 } {
	const e = referenceMatrix(placement).elements;
	const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
	for (let at = 0; at < positions.length; at += 3) {
		for (let axis = 0; axis < 3; axis++) {
			const value = e[axis] * positions[at] + e[4 + axis] * positions[at + 1] + e[8 + axis] * positions[at + 2] + e[12 + axis];
			if (value < min[axis]) min[axis] = value;
			if (value > max[axis]) max[axis] = value;
		}
	}
	return { min, max };
}

/** The size of a mesh as it stands, along the axes of the part. */
export function placedSize(mesh: MeshData, placement: MeshPlacement): Point3 {
	const { min, max } = placedBounds(mesh, placement);
	return [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
}

const turn = (pose: MeshPose, direction: Point3): Point3 => new Vector3(...direction).applyQuaternion(new Quaternion(...pose.rotation)).normalize().toArray();

/** A direction of the mesh as the part has it, of length one. */
export const placedDirection = (direction: Point3, { pose }: MeshPlacement): Point3 => turn(pose, direction);

/** A direction of the part as the mesh has it, of length one. */
export function meshDirection(direction: Point3, { pose }: MeshPlacement): Point3 {
	return new Vector3(...direction).applyQuaternion(new Quaternion(...pose.rotation).invert()).normalize().toArray();
}

/** A point of the mesh, where it is in the part. */
export function placedPoint(point: Point3, placement: MeshPlacement): Point3 {
	return new Vector3(...point).applyMatrix4(referenceMatrix(placement)).toArray();
}

/** A point of the part, in the coordinates of the mesh. */
export function meshPoint(point: Point3, placement: MeshPlacement): Point3 {
	return new Vector3(...point).applyMatrix4(referenceMatrix(placement).invert()).toArray();
}

/** A shape of the mesh, where it is in the part. */
export function placedShape<Shape extends MeshShape>(shape: Shape, placement: MeshPlacement): Shape {
	return {
		...shape, origin: placedPoint(shape.origin, placement),
		...('direction' in shape ? { direction: turn(placement.pose, shape.direction) } : {}),
		...('radius' in shape ? { radius: shape.radius * placement.scale } : {}),
	};
}

export function placedCircle({ center, normal, radius }: MeshCircle, placement: MeshPlacement): MeshCircle {
	return { center: placedPoint(center, placement), normal: turn(placement.pose, normal), radius: radius * placement.scale };
}
