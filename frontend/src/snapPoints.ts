import { BufferGeometry, CanvasTexture, Float32BufferAttribute, Group, Matrix4, type Plane, Points, PointsMaterial, SRGBColorSpace } from 'three';
import { bodySnapPositions, faceSnaps, type SnapBodies } from './jointSnaps';

/** The object under the pointer, whose snaps show. */
export interface SnapPointsTarget {
	build: SnapBodies;
	bodies: readonly number[];
	/** The face under the pointer: its snaps are the ones a click can pick from here. */
	face?: { body: number; face: number };
	/** Where the bodies stand; as built when left out. */
	matrix?: Matrix4;
}

const color = '#6a1b9a';
/** In CSS pixels, the white outline included. */
const sizes = { object: 8, face: 11 };
/** How far in front of its place a dot is tested for depth, in pixels, so its own face does not cover it. */
const liftPixels = 6;
/** Reading a large body's snaps takes a while: do as much each frame. */
const frameBudget = 8;

function dotTexture(): CanvasTexture | null {
	if (typeof document === 'undefined') return null;
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 64;
	const context = canvas.getContext('2d');
	if (!context) return null;
	context.beginPath();
	context.arc(32, 32, 24, 0, Math.PI * 2);
	context.fillStyle = color;
	context.fill();
	context.lineWidth = 9;
	context.strokeStyle = '#ffffff';
	context.stroke();
	return Object.assign(new CanvasTexture(canvas), { colorSpace: SRGBColorSpace });
}

/**
 * Dots on every snap of the object under the pointer. Those on the face under the pointer are
 * larger and show through everything; the others show where the object does not hide them.
 */
export function createSnapPoints(requestRender: () => void) {
	const root = new Group();
	root.name = 'snap-points';
	root.matrixAutoUpdate = false;
	root.visible = false;
	const map = dotTexture();
	const material = (size: number, depthTest: boolean) => new PointsMaterial({
		map, size, sizeAttenuation: false, transparent: true, alphaTest: 0.05, depthTest, depthWrite: false, toneMapped: false,
	});
	const objectMaterial = material(sizes.object, true);
	// `scale` is half the canvas height in CSS pixels.
	objectMaterial.onBeforeCompile = shader => {
		shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
	float snapLift = ${liftPixels.toFixed(1)} / ( scale * projectionMatrix[ 1 ][ 1 ] );
	if ( isPerspectiveMatrix( projectionMatrix ) ) mvPosition.xyz *= 1.0 - snapLift;
	else mvPosition.z += snapLift;
	gl_Position = projectionMatrix * mvPosition;`);
	};
	const objectPoints = new Points(new BufferGeometry(), objectMaterial);
	const facePoints = new Points(new BufferGeometry(), material(sizes.face, false));
	objectPoints.renderOrder = 950;
	facePoints.renderOrder = 951;
	for (const points of [objectPoints, facePoints]) {
		points.frustumCulled = false;
		root.add(points);
	}

	let target: SnapPointsTarget | undefined;
	let frame = 0;

	function setPositions(points: Points, positions: readonly number[]): void {
		points.geometry.dispose();
		points.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(positions, 3));
		points.visible = positions.length > 0;
	}

	/** Draw the snaps read so far, and go on reading in the next frame while some are left. */
	function readObject(): void {
		if (!target) return;
		const deadline = performance.now() + frameBudget;
		const { build } = target;
		const read = target.bodies.map(body => bodySnapPositions(build, body, () => performance.now() >= deadline));
		setPositions(objectPoints, read.flatMap(entry => entry.positions));
		if (read.every(entry => entry.done)) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			readObject();
			requestRender();
		});
	}

	/** Show an object's snaps, or none. Returns whether what shows changed; the caller renders. */
	function set(next: SnapPointsTarget | undefined): boolean {
		const previous = target;
		if (!previous && !next) return false;
		target = next;
		root.visible = Boolean(next);
		const sameObject = Boolean(previous && next && previous.build.bodies === next.build.bodies
			&& previous.bodies.length === next.bodies.length && previous.bodies.every((body, index) => body === next.bodies[index]));
		const sameFace = sameObject && previous?.face?.body === next?.face?.body && previous?.face?.face === next?.face?.face;
		const matrix = next?.matrix ?? new Matrix4();
		const sameMatrix = root.matrix.equals(matrix);
		if (!sameMatrix) {
			root.matrix.copy(matrix);
			root.matrixWorldNeedsUpdate = true;
		}
		if (!sameObject) {
			if (frame) cancelAnimationFrame(frame);
			frame = 0;
			if (next) readObject();
		}
		if (next && !sameFace) {
			setPositions(facePoints, next.face ? faceSnaps(next.build, next.face.body, next.face.face).flatMap(snap => snap.frame.origin) : []);
		}
		return !sameFace || !sameMatrix;
	}

	/** Cut the dots by the same planes as the object. */
	function setClipping(planes: Plane[] | null): void {
		for (const points of [objectPoints, facePoints]) points.material.clippingPlanes = planes;
	}

	return { root, set, setClipping };
}

export type SnapPoints = ReturnType<typeof createSnapPoints>;
