import { Vector3 } from 'three';
import { placedDirection, placedPoint, type MeshPlacement } from './meshReference';
import type { MeshRegion } from './meshRegion';
import type { Point3, RoundSurface, SketchPlane } from './modelProtocol';
import { planeFromNormal } from './planes';

/** A flat place on a mesh. This and the inputs below are in the mesh's own coordinates, so that they move with it. */
export interface MeshPlaneInput {
	kind: 'meshPlane';
	reference: number;
	/** The middle of the face. */
	origin: Point3;
	normal: Point3;
}

/** A straight edge of a mesh, or the axis of a round surface of it. */
export interface MeshAxisInput {
	kind: 'meshAxis';
	reference: number;
	points: [Point3, Point3];
	/** A surface around the axis: how far out it is at the first point, and how that grows along the axis. */
	round?: { radius: number; slope: number };
}

/** A point of a mesh, and the way out of the surface it is on or around the circle it is the center of. */
export interface MeshPointInput {
	kind: 'meshPoint';
	reference: number;
	point: Point3;
	normal: Point3;
}

export type MeshInput = MeshPlaneInput | MeshAxisInput | MeshPointInput;

export const isMeshInput = (input: { kind: string }): input is MeshInput => input.kind === 'meshPlane' || input.kind === 'meshAxis' || input.kind === 'meshPoint';

/** The face of a mesh as an input, if it is flat. */
export function regionPlane(reference: number, { shape }: MeshRegion): MeshPlaneInput | undefined {
	return shape.kind === 'plane' ? { kind: 'meshPlane', reference, origin: shape.origin, normal: shape.direction } : undefined;
}

/** The axis of a cylindrical or conical surface of a mesh as an input. */
export function regionAxis(reference: number, { shape, extent }: MeshRegion): MeshAxisInput | undefined {
	if ((shape.kind !== 'cylinder' && shape.kind !== 'cone') || !extent) return undefined;
	const at = (distance: number) => new Vector3(...shape.origin).addScaledVector(new Vector3(...shape.direction), distance).toArray();
	const slope = shape.kind === 'cone' ? Math.tan(shape.angle) : 0;
	return {
		kind: 'meshAxis', reference, points: [at(extent[0]), at(extent[1])],
		round: { radius: shape.kind === 'cone' ? extent[0] * slope : shape.radius, slope },
	};
}

export function placedAxis({ points: [a, b] }: MeshAxisInput, placement: MeshPlacement): [Point3, Point3] {
	return [placedPoint(a, placement), placedPoint(b, placement)];
}

/** The surface around an axis as it is in the part, measured from the middle of it. */
export function placedRound(input: MeshAxisInput, placement: MeshPlacement): RoundSurface | undefined {
	if (!input.round) return undefined;
	const [a, b] = placedAxis(input, placement).map(point => new Vector3(...point));
	const direction = b.clone().sub(a);
	const length = direction.length();
	if (!length) return undefined;
	const { radius, slope } = input.round;
	return { origin: a.lerp(b, 0.5).toArray(), direction: direction.divideScalar(length).toArray(), radius: radius * placement.scale + slope * length / 2, slope };
}

export function placedMeshPoint({ point, normal }: Pick<MeshPointInput, 'point' | 'normal'>, placement: MeshPlacement): { point: Point3; normal: Point3 } {
	return { point: placedPoint(point, placement), normal: placedDirection(normal, placement) };
}

/** The plane of a sketch on a face of a mesh. Its origin is under the part's own, so that both have the same coordinates. */
export function meshSketchPlane({ origin, normal }: MeshPlaneInput, placement: MeshPlacement): SketchPlane {
	const at = new Vector3(...placedPoint(origin, placement)), out = placedDirection(normal, placement);
	return planeFromNormal(new Vector3(...out).multiplyScalar(at.dot(new Vector3(...out))).toArray(), out);
}
