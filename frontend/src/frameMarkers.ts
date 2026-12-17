import { BufferGeometry, Float32BufferAttribute, Group, LineBasicMaterial, LineSegments, Matrix4, PerspectiveCamera, Vector3 } from 'three';
import { frameMatrix, type Frame } from './assembly';
import type { ViewportCamera } from './camera';

export type MarkerTone = 'hover' | 'picked' | 'joint' | 'option';

export interface FrameMarker {
	/** In world coordinates. */
	frame: Frame;
	tone: MarkerTone;
}

export interface FrameMarkerContext {
	getCamera(): ViewportCamera;
	canvas: HTMLCanvasElement;
}

const markerPixels = 12;
const optionPixels = markerPixels * 0.7;
const colors: Record<MarkerTone, string> = { hover: '#1e88e5', picked: '#f57c00', joint: '#f57c00', option: '#6a1b9a' };

/** A ring in the frame's XY plane, a Z arrow and an X tick, one unit in radius. */
function markerGeometry(): BufferGeometry {
	const points: number[] = [];
	const segments = 40;
	for (let index = 0; index < segments; index++) {
		const a = (index / segments) * Math.PI * 2, b = ((index + 1) / segments) * Math.PI * 2;
		points.push(Math.cos(a), Math.sin(a), 0, Math.cos(b), Math.sin(b), 0);
	}
	points.push(0, 0, 0, 0, 0, 2.2, 0, 0, 2.2, 0.35, 0, 1.7, 0, 0, 2.2, -0.35, 0, 1.7, 1, 0, 0, 1.6, 0, 0, -0.25, 0, 0, 0.25, 0, 0, 0, -0.25, 0, 0, 0.25, 0);
	return new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
}

/**
 * Frames drawn as markers of a fixed size on screen, over everything else: snaps a joint or Align
 * can use, the one under the pointer and the ones picked.
 */
export function createFrameMarkers(context: FrameMarkerContext) {
	const root = new Group();
	const geometry = markerGeometry();
	const materials = Object.fromEntries(Object.entries(colors).map(([tone, color]) => [
		tone, new LineBasicMaterial({ color, depthTest: false, depthWrite: false, transparent: true, opacity: tone === 'option' ? 0.8 : 1, toneMapped: false }),
	])) as Record<MarkerTone, LineBasicMaterial>;

	/** Show these markers, in order: later ones draw over earlier ones. */
	function set(markers: readonly FrameMarker[]): void {
		while (root.children.length > markers.length) root.remove(root.children.at(-1)!);
		markers.forEach((marker, index) => {
			let line = root.children[index] as LineSegments<BufferGeometry, LineBasicMaterial> | undefined;
			if (!line) {
				line = new LineSegments(geometry, materials.hover);
				line.matrixAutoUpdate = false;
				line.renderOrder = 1000;
				root.add(line);
			}
			line.material = materials[marker.tone];
			line.userData.frame = frameMatrix(marker.frame);
		});
		scale();
	}

	/** Keep the markers' size on screen; call before each render. */
	function scale(): void {
		if (!root.children.length) return;
		const camera = context.getCamera();
		const height = Math.max(1, context.canvas.clientHeight);
		const position = new Vector3();
		for (const line of root.children) {
			const frame = line.userData.frame as Matrix4;
			position.setFromMatrixPosition(frame);
			const perPixel = camera instanceof PerspectiveCamera
				? 2 * position.distanceTo(camera.position) * Math.tan((camera.fov * Math.PI) / 360) / height
				: (camera.top - camera.bottom) / camera.zoom / height;
			const size = perPixel * ((line as LineSegments).material === materials.option ? optionPixels : markerPixels);
			line.matrix.copy(frame).multiply(new Matrix4().makeScale(size, size, size));
			line.matrixWorldNeedsUpdate = true;
		}
		root.updateMatrixWorld(true);
	}

	return { root, set, scale };
}

export type FrameMarkers = ReturnType<typeof createFrameMarkers>;
