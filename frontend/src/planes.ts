import { Vector3 } from 'three';
import type { Point3, SketchPlane } from './modelProtocol';

/** A plane through a point, with axes chosen by its normal alone. */
export function planeFromNormal(origin: Point3, normal: Point3): SketchPlane {
	const z = new Vector3(...normal).normalize();
	const x = (Math.abs(z.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0));
	x.addScaledVector(z, -x.dot(z)).normalize();
	return { origin, x_dir: x.toArray(), y_dir: z.cross(x).toArray() };
}
