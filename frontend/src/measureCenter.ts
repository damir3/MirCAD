import { type Matrix4, Vector3 } from 'three';
import { type ViewportCamera, worldPerPixelAt } from './camera';
import type { ModelMesh, Point3 } from './modelProtocol';

interface CenterSource {
	arcCenters?: readonly (Point3 | null)[];
	matrix?: Matrix4;
}

/** Show the same model center used for snapping, even when the pointer is on the rim. */
export function measureCenterPreview(source: CenterSource, edge: number, kept: (point: Vector3) => boolean): Point3 | undefined {
	const center = source.arcCenters?.[edge];
	if (!center) return;
	const world = new Vector3(...center);
	if (source.matrix) world.applyMatrix4(source.matrix);
	return kept(world) ? world.toArray() : undefined;
}

/** Whether the surface seen at a point's place on screen is in front of the point. */
function isCovered(point: Vector3, surface: Vector3 | undefined, camera: ViewportCamera, height: number): boolean {
	if (!surface) return false;
	const depth = (at: Vector3) => -at.clone().applyMatrix4(camera.matrixWorldInverse).z;
	return depth(surface) + 2 * worldPerPixelAt(camera, point, height) < depth(point);
}

/** A center can lie outside the face, or over empty space inside a hole. */
export function pickMeasureCenter<T extends CenterSource>(
	sources: Iterable<T>, camera: ViewportCamera, rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
	x: number, y: number, radius: number, kept: (point: Vector3) => boolean,
	surfaceAt?: (x: number, y: number) => Vector3 | undefined,
): { source: T; edge: number; point: Point3 } | undefined {
	if (!rect.width || !rect.height) return;
	camera.updateMatrixWorld();
	const world = new Vector3(), projected = new Vector3();
	let best = radius ** 2, depth = Infinity;
	let found: { source: T; edge: number; point: Point3 } | undefined;
	for (const source of sources) {
		const centers = source.arcCenters;
		if (!centers) continue;
		for (let edge = 0; edge < centers.length; edge++) {
			const center = centers[edge];
			if (!center) continue;
			world.set(...center);
			if (source.matrix) world.applyMatrix4(source.matrix);
			projected.copy(world).project(camera);
			if (Math.abs(projected.z) > 1 || Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1) continue;
			const sx = rect.left + (1 + projected.x) * rect.width / 2;
			const sy = rect.top + (1 - projected.y) * rect.height / 2;
			const distance = (sx - x) ** 2 + (sy - y) ** 2;
			if (distance > best || !kept(world)) continue;
			const z = -projected.copy(world).applyMatrix4(camera.matrixWorldInverse).z;
			if (distance === best && z >= depth) continue;
			if (isCovered(world, surfaceAt?.(sx, sy), camera, rect.height)) continue;
			found = { source, edge, point: world.toArray() };
			best = distance;
			depth = z;
		}
	}
	return found;
}

/**
 * The center of the circle the pointer is inside on screen, or of the arc whose sector it is in:
 * where to go to pick that center. The smallest one wins, then the one in front.
 */
export function enclosingMeasureCenter(
	sources: Iterable<CenterSource & { mesh: Pick<ModelMesh, 'edgeOffsets' | 'edgePoints'> }>,
	camera: ViewportCamera, rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
	x: number, y: number, kept: (point: Vector3) => boolean,
	surfaceAt?: (x: number, y: number) => Vector3 | undefined,
): Point3 | undefined {
	if (!rect.width || !rect.height) return;
	camera.updateMatrixWorld();
	const world = new Vector3(), projected = new Vector3();
	let bestArea = Infinity, bestDepth = Infinity;
	let found: Point3 | undefined;
	/** Project to pixels from the pointer; false when the point is out of the camera's depth range. */
	const project = (matrix: Matrix4 | undefined): boolean => {
		if (matrix) projected.applyMatrix4(matrix);
		projected.project(camera);
		if (!(Math.abs(projected.z) <= 1)) return false;
		projected.set(rect.left + (1 + projected.x) * rect.width / 2 - x, rect.top + (1 - projected.y) * rect.height / 2 - y, 0);
		return true;
	};
	for (const { arcCenters, matrix, mesh } of sources) {
		if (!arcCenters) continue;
		for (let edge = 0; edge < arcCenters.length; edge++) {
			const center = arcCenters[edge];
			const start = mesh.edgeOffsets[edge], end = mesh.edgeOffsets[edge + 1];
			if (!center || !(end - start > 2)) continue;
			projected.set(...center);
			if (!project(matrix)) continue;
			const cx = projected.x, cy = projected.y;
			// The outline runs from the center along the arc and back; a full circle adds no area that way.
			let ax = cx, ay = cy, area = 0, inside = false, shown = true;
			const lineTo = (bx: number, by: number) => {
				if ((ay > 0) !== (by > 0) && ax + (bx - ax) * ay / (ay - by) > 0) inside = !inside;
				area += (ax - cx) * (by - cy) - (bx - cx) * (ay - cy);
				ax = bx;
				ay = by;
			};
			for (let index = start; index < end && shown; index++) {
				projected.fromArray(mesh.edgePoints, index * 3);
				shown = project(matrix);
				if (shown) lineTo(projected.x, projected.y);
			}
			if (!shown) continue;
			lineTo(cx, cy);
			if (!inside) continue;
			area = Math.abs(area) / 2;
			world.set(...center);
			if (matrix) world.applyMatrix4(matrix);
			const depth = -projected.copy(world).applyMatrix4(camera.matrixWorldInverse).z;
			// The two ends of a cylinder are the same size on screen, up to rounding.
			if (area > bestArea * 1.001 || (area > bestArea * 0.999 && depth >= bestDepth)) continue;
			if (!kept(world) || isCovered(world, surfaceAt?.(cx + x, cy + y), camera, rect.height)) continue;
			bestArea = area;
			bestDepth = depth;
			found = world.toArray();
		}
	}
	return found;
}
