import { Raycaster, Vector2, Vector3 } from 'three';
import type { ViewportCamera } from './camera';
import type { ModelMesh } from './modelProtocol';

/**
 * How deep the surfaces are at places on screen near one, measured from the camera. Only the
 * triangles that show near that place are looked at, found in one pass when first needed: a ray
 * through a whole mesh for each place takes far too long next to a finely divided edge.
 */
export function createSurfaceProbe(
	meshes: readonly Pick<ModelMesh, 'positions' | 'indices'>[], camera: ViewportCamera,
	area: { x: number; y: number; radius: number; width: number; height: number }, isClipped: (point: Vector3) => boolean,
): (x: number, y: number) => number | undefined {
	let triangles: number[] | undefined;
	const raycaster = new Raycaster();
	const a = new Vector3(), b = new Vector3(), c = new Vector3(), hit = new Vector3();

	function nearby(): number[] {
		const found: number[] = [];
		const m = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse).elements;
		const { x, y, width, height } = area;
		const radius = area.radius + 1;
		const left = (x - radius) * 2 / width - 1, right = (x + radius) * 2 / width - 1;
		const top = 1 - (y - radius) * 2 / height, bottom = 1 - (y + radius) * 2 / height;
		for (const { positions, indices } of meshes) {
			// Which sides of the area each vertex is off, as in clipping: a triangle wholly off one side misses it.
			const sides = new Uint8Array(positions.length / 3);
			for (let i = 0, k = 0; k < sides.length; i += 3, k++) {
				const px = positions[i], py = positions[i + 1], pz = positions[i + 2];
				const w = m[3] * px + m[7] * py + m[11] * pz + m[15];
				const cx = m[0] * px + m[4] * py + m[8] * pz + m[12];
				const cy = m[1] * px + m[5] * py + m[9] * pz + m[13];
				sides[k] = Number(cx < left * w) | Number(cx > right * w) << 1 | Number(cy < bottom * w) << 2 | Number(cy > top * w) << 3;
			}
			for (let i = 0; i < indices.length; i += 3) {
				if (sides[indices[i]] & sides[indices[i + 1]] & sides[indices[i + 2]]) continue;
				for (let corner = 0; corner < 3; corner++) {
					const at = indices[i + corner] * 3;
					found.push(positions[at], positions[at + 1], positions[at + 2]);
				}
			}
		}
		return found;
	}

	return (x, y) => {
		triangles ??= nearby();
		raycaster.setFromCamera(new Vector2(x * 2 / area.width - 1, 1 - y * 2 / area.height), camera);
		const { ray } = raycaster;
		let depth: number | undefined;
		for (let i = 0; i < triangles.length; i += 9) {
			if (!ray.intersectTriangle(a.fromArray(triangles, i), b.fromArray(triangles, i + 3), c.fromArray(triangles, i + 6), false, hit)) continue;
			if (isClipped(hit)) continue;
			const next = -hit.applyMatrix4(camera.matrixWorldInverse).z;
			if (next >= camera.near && next <= camera.far && (depth === undefined || next < depth)) depth = next;
		}
		return depth;
	};
}
