import { ConeGeometry, CylinderGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, SphereGeometry, Vector3 } from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { frameMatrix, type Frame } from './assembly';
import type { ViewportCamera } from './camera';
import { VIEWPORT_STYLES } from './styles';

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

const colors: Record<MarkerTone, string> = { hover: '#1e88e5', picked: '#f57c00', joint: '#f57c00', option: '#6a1b9a' };
/** Options are smaller: there are many of them at once. */
const optionScale = 0.7;
const outlineColor = '#000000';

// Sizes in pixels on screen. The arrow is the Extrude arrow: a shaft and a cone with a thin outline.
const ringRadius = 12;
/** The ring's whole width, its black outline included; the colour runs down the middle half. */
const ringWidth = 3;
const tickLength = 7;
const arrow = VIEWPORT_STYLES.gizmos.arrow;
const outline = arrow.outlineWidthPx;

/** A ring in the frame's XY plane and a tick along its X, in pixels. */
function ringGeometry(): LineSegmentsGeometry {
	const points: number[] = [];
	const segments = 48;
	for (let index = 0; index < segments; index++) {
		const a = (index / segments) * Math.PI * 2, b = ((index + 1) / segments) * Math.PI * 2;
		points.push(ringRadius * Math.cos(a), ringRadius * Math.sin(a), 0, ringRadius * Math.cos(b), ringRadius * Math.sin(b), 0);
	}
	points.push(ringRadius, 0, 0, ringRadius + tickLength, 0, 0);
	return new LineSegmentsGeometry().setPositions(points);
}

/** A solid of revolution along Y from `start` to `start + length`, turned to run along Z. */
function alongZ<T extends CylinderGeometry>(geometry: T, start: number, length: number): T {
	geometry.scale(1, length, 1);
	geometry.translate(0, start + length / 2, 0);
	geometry.rotateX(Math.PI / 2);
	return geometry;
}

/** The Extrude arrow along Z with its tail at the origin, and its outline. */
function arrowGeometries() {
	const shaftLength = arrow.lengthPx - arrow.coneLengthPx;
	const coneSlant = Math.hypot(arrow.coneRadiusPx, arrow.coneLengthPx);
	const tipExtension = outline * coneSlant / arrow.coneRadiusPx;
	const coneOutlineRadius = arrow.coneRadiusPx + outline * (coneSlant + arrow.coneRadiusPx) / arrow.coneLengthPx;
	const coneBase = outline + shaftLength;
	return {
		shaft: alongZ(new CylinderGeometry(arrow.shaftRadiusPx, arrow.shaftRadiusPx, 1, 10), outline, shaftLength),
		shaftOutline: alongZ(new CylinderGeometry(arrow.shaftRadiusPx + outline, arrow.shaftRadiusPx + outline, 1, 10), 0, shaftLength + outline),
		cone: alongZ(new ConeGeometry(arrow.coneRadiusPx, 1, 20), coneBase, arrow.coneLengthPx),
		coneOutline: alongZ(new ConeGeometry(coneOutlineRadius, 1, 20), coneBase - outline, arrow.coneLengthPx + outline + tipExtension),
		dot: new SphereGeometry(arrow.anchorRadiusPx, 14, 10),
		dotOutline: new SphereGeometry(arrow.anchorRadiusPx + outline, 14, 10),
	};
}

function fill(color: string): MeshBasicMaterial {
	return new MeshBasicMaterial({ color, depthTest: false, depthWrite: false, transparent: true, opacity: arrow.opacity, toneMapped: false });
}

function line(color: string, linewidth: number): LineMaterial {
	return new LineMaterial({ color, linewidth, depthTest: false, depthWrite: false, transparent: true, toneMapped: false });
}

/**
 * Frames drawn as markers of a fixed size on screen, over everything else: snaps a joint or Align
 * can use, the one under the pointer and the ones picked. Each is a ring around the snap with a
 * tick along its X and the Extrude arrow along its Z, outlined in black to show on any face;
 * options have no arrow.
 */
export function createFrameMarkers(context: FrameMarkerContext) {
	const root = new Group();
	const ring = ringGeometry();
	const shapes = arrowGeometries();
	const fills = Object.fromEntries(Object.entries(colors).map(([tone, color]) => [tone, fill(color)])) as Record<MarkerTone, MeshBasicMaterial>;
	const rings = Object.fromEntries(Object.entries(colors).map(([tone, color]) => [tone, line(color, ringWidth / 2)])) as Record<MarkerTone, LineMaterial>;
	const outlineFill = fill(outlineColor);
	const outlineRing = line(outlineColor, ringWidth);

	function makeMarker(): Group {
		const group = new Group();
		group.matrixAutoUpdate = false;
		const ringOutline = new LineSegments2(ring, outlineRing);
		const ringLine = new LineSegments2(ring, rings.hover);
		const meshes = [
			new Mesh(shapes.shaftOutline, outlineFill), new Mesh(shapes.coneOutline, outlineFill), new Mesh(shapes.dotOutline, outlineFill),
			new Mesh(shapes.shaft, fills.hover), new Mesh(shapes.cone, fills.hover), new Mesh(shapes.dot, fills.hover),
		];
		for (const part of [ringOutline, ringLine, ...meshes]) part.frustumCulled = false;
		group.add(ringOutline, ringLine, ...meshes);
		return group;
	}

	/** Show these markers, in order: later ones draw over earlier ones. */
	function set(markers: readonly FrameMarker[]): void {
		while (root.children.length > markers.length) root.remove(root.children.at(-1)!);
		markers.forEach((marker, index) => {
			let group = root.children[index] as Group | undefined;
			if (!group) {
				group = makeMarker();
				root.add(group);
			}
			const [ringOutline, ringLine, ...meshes] = group.children as [LineSegments2, LineSegments2, ...Mesh[]];
			const outlines = meshes.slice(0, 3), fillings = meshes.slice(3);
			ringLine.material = rings[marker.tone];
			for (const mesh of fillings) mesh.material = fills[marker.tone];
			// Options come many at once: a ring and a dot each, without the arrow.
			for (const mesh of [outlines[0], outlines[1], fillings[0], fillings[1]]) mesh.visible = marker.tone !== 'option';
			// Outlines first, then the ring, then the arrow; each marker over the ones before it.
			const base = 1000 + index * 4;
			ringOutline.renderOrder = base;
			for (const mesh of outlines) mesh.renderOrder = base + 1;
			ringLine.renderOrder = base + 2;
			for (const mesh of fillings) mesh.renderOrder = base + 3;
			group.userData.frame = frameMatrix(marker.frame);
			group.userData.size = marker.tone === 'option' ? optionScale : 1;
		});
		scale();
	}

	/** Keep the markers' size on screen; call before each render. */
	function scale(): void {
		if (!root.children.length) return;
		const camera = context.getCamera();
		const height = Math.max(1, context.canvas.clientHeight);
		const position = new Vector3();
		const scaling = new Matrix4();
		for (const group of root.children) {
			const frame = group.userData.frame as Matrix4;
			position.setFromMatrixPosition(frame);
			const perPixel = camera instanceof PerspectiveCamera
				? 2 * position.distanceTo(camera.position) * Math.tan((camera.fov * Math.PI) / 360) / height
				: (camera.top - camera.bottom) / camera.zoom / height;
			const size = perPixel * (group.userData.size as number);
			group.matrix.copy(frame).multiply(scaling.makeScale(size, size, size));
			group.matrixWorldNeedsUpdate = true;
		}
		root.updateMatrixWorld(true);
	}

	return { root, set, scale };
}

export type FrameMarkers = ReturnType<typeof createFrameMarkers>;
