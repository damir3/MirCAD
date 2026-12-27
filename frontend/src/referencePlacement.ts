import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { movedReference, placedPoint, type MeshPlacement, type MeshPose } from './meshReference';
import { squareTo } from './meshRegion';
import type { DatumAxis, Point3 } from './modelProtocol';

/** The move that a gizmo or a form describes: a turn about a point, in degrees around Z, Y and X, and then a shift. */
export function placementChange(pivot: Point3, translation: Point3, rotation: Point3): Matrix4 {
	const radians = Math.PI / 180;
	const turn = new Matrix4().makeRotationFromEuler(new Euler(rotation[0] * radians, rotation[1] * radians, rotation[2] * radians, 'ZYX'));
	return new Matrix4().makeTranslation(pivot[0] + translation[0], pivot[1] + translation[1], pivot[2] + translation[2])
		.multiply(turn).multiply(new Matrix4().makeTranslation(-pivot[0], -pivot[1], -pivot[2]));
}

/** What Place has taken from the mesh, in the coordinates of the mesh. */
export interface PlacePicks {
	/** A point and the direction out of a flat face, or an axis. */
	surface?: { origin: Point3; direction: Point3; round: boolean };
	direction?: Point3;
	origin?: Point3;
}

export interface PlaceOptions {
	plane: DatumAxis;
	/** The other side of the face goes to the plane. */
	flip: boolean;
	/** A further turn about the plane's normal, in degrees. */
	angle: number;
}

const frames: Record<DatumAxis, { normal: Vector3; x: Vector3 }> = {
	XY: { normal: new Vector3(0, 0, 1), x: new Vector3(1, 0, 0) },
	XZ: { normal: new Vector3(0, -1, 0), x: new Vector3(1, 0, 0) },
	YZ: { normal: new Vector3(1, 0, 0), x: new Vector3(0, 1, 0) },
};

/** Whether a direction of the mesh says how to turn it on the plane, once its surface lies there. */
export function turnsOnPlane({ surface }: PlacePicks, direction: Point3): boolean {
	return !surface || Math.abs(new Vector3(...direction).normalize().dot(new Vector3(...surface.direction))) < 0.999;
}

/**
 * Put a mesh on an origin plane: its face on the plane with the part standing on the positive side,
 * a direction along the plane's first axis, and a point over the origin. Each is optional.
 */
export function placeReference(start: MeshPlacement, picks: PlacePicks, { plane, flip, angle }: PlaceOptions): MeshPlacement {
	const { normal, x } = frames[plane];
	const turned = (placement: MeshPlacement, direction: Point3) => new Vector3(...direction).applyQuaternion(new Quaternion(...placement.pose.rotation));
	const turnAbout = (placement: MeshPlacement, turn: Quaternion, point: Point3): MeshPlacement => {
		const pivot = new Vector3(...point);
		return movedReference(placement, new Matrix4().makeTranslation(pivot).multiply(new Matrix4().makeRotationFromQuaternion(turn)).multiply(new Matrix4().makeTranslation(pivot.clone().negate())));
	};
	const shifted = (placement: MeshPlacement, by: Vector3): MeshPlacement => {
		const position = new Vector3(...placement.pose.position).add(by).toArray();
		return { ...placement, pose: { position, rotation: [...placement.pose.rotation] as MeshPose['rotation'] } };
	};
	let next = start;
	if (picks.surface) {
		const { origin, direction, round } = picks.surface;
		const from = turned(next, direction).normalize();
		// The face looks into the plane, so that what is behind it stands on the plane. An axis goes up.
		const to = normal.clone().multiplyScalar((round ? 1 : -1) * (flip ? -1 : 1));
		const turn = from.dot(to) < -1 + 1e-9 ? new Quaternion().setFromAxisAngle(squareTo(from)[0], Math.PI) : new Quaternion().setFromUnitVectors(from, to);
		next = turnAbout(next, turn, placedPoint(origin, next));
		if (!round) next = shifted(next, normal.clone().multiplyScalar(-new Vector3(...placedPoint(origin, next)).dot(normal)));
	}
	const pivot = picks.origin ?? picks.surface?.origin ?? [0, 0, 0];
	let turn = angle * Math.PI / 180;
	if (picks.direction) {
		const along = turned(next, picks.direction).projectOnPlane(normal);
		if (along.lengthSq() > 1e-12) {
			const current = Math.atan2(along.dot(new Vector3().crossVectors(normal, x)), along.dot(x));
			// An edge has no arrow: take the nearer of its two ways.
			turn -= current > Math.PI / 2 + 1e-9 ? current - Math.PI : current < -Math.PI / 2 + 1e-9 ? current + Math.PI : current;
		}
	}
	if (turn) next = turnAbout(next, new Quaternion().setFromAxisAngle(normal, turn), placedPoint(pivot, next));
	if (picks.origin) {
		const at = new Vector3(...placedPoint(picks.origin, next));
		// The face stays on the plane: only without one does the point go to the origin itself.
		next = shifted(next, picks.surface && !picks.surface.round ? at.projectOnPlane(normal).negate() : at.negate());
	}
	return next;
}
