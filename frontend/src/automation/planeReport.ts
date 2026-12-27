import { planeNormal } from '../construction';
import type { SketchPlane } from '../modelProtocol';

const list = (values: readonly number[]) => values.map(value => Math.round(value * 1e4) / 1e4 || 0);

export const planeReport = (plane: SketchPlane) => ({ origin: list(plane.origin), x: list(plane.x_dir), y: list(plane.y_dir), normal: list(planeNormal(plane).toArray()) });
