import { Box2, Box3, MathUtils, Matrix4, OrthographicCamera, PerspectiveCamera, Quaternion, Vector3, type BufferAttribute, type InterleavedBufferAttribute } from 'three';
import { sketchPoint, type Point3, type SketchPlane } from './modelProtocol';
import type { Coordinates, ViewRect } from './sketchProtocol';

export type CameraProjection = 'orthographic' | 'perspective';
export type ViewportCamera = PerspectiveCamera | OrthographicCamera;
export type FitPositions = BufferAttribute | InterleavedBufferAttribute;

/** Keep a surface point fixed on screen as OrbitControls rotates about its centered target. */
export function anchorCameraOrbit(camera: ViewportCamera, target: Vector3, point: Vector3): () => void {
	// Preserve the pivot's offset from the target in camera coordinates throughout the drag.
	const offset = point.clone().sub(target).applyQuaternion(camera.quaternion.clone().invert());
	const shift = new Vector3();
	return () => {
		shift.copy(offset).applyQuaternion(camera.quaternion).negate().add(point).sub(target);
		camera.position.add(shift);
		target.add(shift);
		camera.updateMatrixWorld();
	};
}

export type ModelCameraState = {
	position: Point3;
	target: Point3;
	zoom: number;
	near: number;
	far: number;
	framingPlaneZ: number;
	center: Coordinates;
} & (
	| { projection: 'orthographic'; halfHeight: number }
	| { projection: 'perspective' }
);

export interface SketchTransitionTarget {
	id: number;
	plane: SketchPlane;
	viewBox: ViewRect;
	sketchRect: ViewRect;
}

export interface CameraTransitionFrame {
	quaternion: Quaternion;
	pivot: Vector3;
	halfHeight: number;
	ox: number;
	oy: number;
	tanHalfFov: number;
	depth: number;
	near: number;
}

const FIT_FRACTION = 0.9;
const MIN_HALF_HEIGHT = 0.0005;

export function setOrthographicFrustum(camera: OrthographicCamera, aspect: number, halfHeight: number, x = 0, y = 0): void {
	camera.left = x - halfHeight * aspect;
	camera.right = x + halfHeight * aspect;
	camera.top = y + halfHeight;
	camera.bottom = y - halfHeight;
	camera.updateProjectionMatrix();
}

// The perspective center is expressed as x/depth and y/depth in camera space.
export function setPerspectiveFrustum(camera: PerspectiveCamera, aspect: number, x: number, y: number): void {
	const height = 2 * Math.tan(Math.PI * camera.fov / 360) / camera.zoom;
	camera.setViewOffset(aspect, 1, x / height, -y / height, aspect, 1);
}

export function fitCamera(camera: ViewportCamera, currentTarget: Vector3, aspect: number, attributes: readonly FitPositions[], scene: Box3): { target: Vector3; planeZ: number } | undefined {
	const rotation = new Matrix4().makeRotationFromQuaternion(camera.quaternion).transpose();
	const point = new Vector3();
	const worldBounds = new Box3();
	const bounds = new Box3();
	const vertices = new Float64Array(camera instanceof PerspectiveCamera
		? attributes.reduce((count, attribute) => count + attribute.count * 3, 0) : 0);
	let origin: Vector3 | undefined;
	let length = 0;
	for (const attribute of attributes) {
		for (let i = 0; i < attribute.count; i++) {
			point.fromBufferAttribute(attribute, i);
			if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) continue;
			origin ??= point.clone();
			worldBounds.expandByPoint(point);
			point.sub(origin).applyMatrix4(rotation);
			bounds.expandByPoint(point);
			if (vertices.length) {
				point.toArray(vertices, length);
				length += 3;
			}
		}
	}
	if (!origin) return undefined;

	const target = worldBounds.getCenter(new Vector3());
	const targetOffset = point.copy(target).sub(origin).applyMatrix4(rotation);
	bounds.min.sub(targetOffset);
	bounds.max.sub(targetOffset);
	const size = bounds.getSize(new Vector3());
	const halfHeight = Math.max(size.x / aspect, size.y) / (2 * FIT_FRACTION);
	const center = bounds.getCenter(new Vector3());
	const padding = Math.max(1e-6, size.length() / 1000);
	const isPoint = halfHeight <= Number.EPSILON * 8 * Math.max(1, Math.abs(center.x / aspect), Math.abs(center.y), size.z);
	const sceneFrame = scene.clone().translate(target.clone().negate()).applyMatrix4(rotation).union(bounds);
	let distance: number;
	if (camera instanceof OrthographicCamera) {
		distance = Math.max(camera.position.distanceTo(currentTarget), sceneFrame.max.z + 2 * padding);
		camera.zoom = 1;
		setOrthographicFrustum(camera, aspect, isPoint ? MIN_HALF_HEIGHT : halfHeight, center.x, center.y);
	} else {
		for (let i = 0; i < length; i += 3) {
			vertices[i] -= targetOffset.x;
			vertices[i + 1] -= targetOffset.y;
			vertices[i + 2] -= targetOffset.z;
		}
		const halfTan = Math.tan(Math.PI * camera.fov / 360);
		const projected = new Box2();
		const projectedHalfHeight = (distance: number): number => {
			projected.makeEmpty();
			const { min, max } = projected;
			for (let i = 0; i < length; i += 3) {
				const depth = distance - vertices[i + 2];
				const x = vertices[i] / depth;
				const y = vertices[i + 1] / depth;
				min.x = Math.min(min.x, x);
				min.y = Math.min(min.y, y);
				max.x = Math.max(max.x, x);
				max.y = Math.max(max.y, y);
			}
			return Math.max((max.x - min.x) / aspect, max.y - min.y) / (2 * FIT_FRACTION);
		};

		// Search for a dolly distance at the regular FOV. If the target limits
		// how close the camera can get, use the lens zoom for the remaining fit.
		let low = Math.max(2 * padding, bounds.max.z + 2 * padding);
		let high = low;
		if (isPoint && size.z <= 2 * MIN_HALF_HEIGHT) {
			high = Math.max(low, camera.position.distanceTo(currentTarget));
		} else if (projectedHalfHeight(low) > halfTan) {
			const base = low;
			let step = Math.max(padding, halfHeight / halfTan);
			high = base + step;
			while (projectedHalfHeight(high) > halfTan) {
				low = high;
				step *= 2;
				high = base + step;
			}
			for (let i = 0; i < 24; i++) {
				const mid = (low + high) / 2;
				if (projectedHalfHeight(mid) > halfTan) low = mid;
				else high = mid;
			}
		}
		distance = high;
		const slope = projectedHalfHeight(distance);
		const { min, max } = projected;
		const slopeTolerance = Number.EPSILON * 8 * Math.max(1, Math.abs(min.x / aspect), Math.abs(min.y));
		camera.zoom = halfTan / (slope > slopeTolerance ? slope : MIN_HALF_HEIGHT / (distance - center.z));
		setPerspectiveFrustum(camera, aspect, (min.x + max.x) / 2, (min.y + max.y) / 2);
	}

	const closest = distance - sceneFrame.max.z;
	camera.near = Math.min(padding, (distance - bounds.max.z) / 2, closest > 0 ? closest / 2 : padding);
	camera.far = Math.max(scene.getSize(point).length() * 100, distance * 4, distance - sceneFrame.min.z + padding);
	point.set(0, 0, distance).applyQuaternion(camera.quaternion);
	camera.position.copy(target).add(point);
	camera.updateProjectionMatrix();
	camera.updateMatrixWorld();
	return { target, planeZ: center.z };
}

export function interpolateCameraFit(
	camera: ViewportCamera,
	destination: ViewportCamera,
	destinationTarget: Vector3,
	planeZ: number,
	orbit?: { target: Vector3; planeZ: number },
): (t: number, aspect: number) => void {
	// Interpolate the center and scale on the fit plane so an off-axis dolly
	// moves smoothly in the viewport as the camera depth changes.
	function frameAtPlane(view: ViewportCamera, target: Vector3, z: number) {
		const { elements } = view.projectionMatrix;
		const perspective = view instanceof PerspectiveCamera;
		const backward = new Vector3(0, 0, 1).applyQuaternion(view.quaternion);
		const depth = perspective ? Math.max(view.near, view.position.clone().sub(target).dot(backward) - z) : 1;
		return {
			position: view.position.clone(), depth, near: view.near, far: view.far, zoom: view.zoom,
			x: (perspective ? elements[8] : -elements[12]) * depth / elements[0],
			y: (perspective ? elements[9] : -elements[13]) * depth / elements[5],
			halfHeight: depth / elements[5],
		};
	}

	const from = frameAtPlane(camera, orbit?.target ?? destinationTarget, orbit?.planeZ ?? planeZ);
	const to = frameAtPlane(destination, destinationTarget, planeZ);
	const rotate = orbit && interpolateCameraOrbit(
		camera, orbit.target, destination.position.clone().sub(destinationTarget), destination.position.distanceTo(destinationTarget),
	);
	const { lerp } = MathUtils;
	return (t, aspect) => {
		if (rotate) rotate(t);
		else camera.position.copy(from.position).multiplyScalar(1 - t).addScaledVector(to.position, t);
		camera.near = lerp(from.near, to.near, t);
		camera.far = lerp(from.far, to.far, t);
		const x = lerp(from.x, to.x, t);
		const y = lerp(from.y, to.y, t);
		const halfHeight = lerp(from.halfHeight, to.halfHeight, t);
		if (camera instanceof OrthographicCamera) {
			camera.zoom = lerp(from.zoom, to.zoom, t);
			setOrthographicFrustum(camera, aspect, halfHeight * camera.zoom, x, y);
		} else {
			const depth = lerp(from.depth, to.depth, t);
			camera.zoom = depth * Math.tan(Math.PI * camera.fov / 360) / halfHeight;
			setPerspectiveFrustum(camera, aspect, x / depth, y / depth);
		}
		if (!rotate) camera.updateMatrixWorld();
	};
}

export function interpolateCameraOrbit(camera: ViewportCamera, target: Vector3, direction: Vector3, endDistance?: number): (t: number) => void {
	const offset = camera.position.clone().sub(target);
	const startDistance = offset.length();
	const startAzimuth = Math.atan2(offset.y, offset.x);
	const startPolar = Math.atan2(Math.hypot(offset.x, offset.y), offset.z);
	const horizontal = Math.hypot(direction.x, direction.y);
	// Match OrbitControls' pole tolerance and keep +X to the right in both XY views.
	const endPolar = MathUtils.clamp(Math.atan2(horizontal, direction.z), 1e-6, Math.PI - 1e-6);
	const endAzimuth = horizontal === 0 ? -Math.PI / 2 : Math.atan2(direction.y, direction.x);
	const azimuthDelta = MathUtils.euclideanModulo(endAzimuth - startAzimuth + Math.PI, 2 * Math.PI) - Math.PI;
	return t => {
		const azimuth = startAzimuth + t * azimuthDelta;
		const polar = MathUtils.lerp(startPolar, endPolar, t);
		const distance = MathUtils.lerp(startDistance, endDistance ?? startDistance, t);
		const radius = distance * Math.sin(polar);
		camera.position.copy(target).add(offset.set(radius * Math.cos(azimuth), radius * Math.sin(azimuth), distance * Math.cos(polar)));
		camera.lookAt(target);
		camera.updateMatrixWorld();
	};
}

const viewDir = new Vector3();
const tempVec = new Vector3();

export function worldPerPixelAt(camera: ViewportCamera, point: Vector3, viewportHeight: number): number {
	if (!viewportHeight) return 0.1;
	camera.updateMatrixWorld();
	if (camera instanceof OrthographicCamera) {
		return (camera.top - camera.bottom) / (camera.zoom * viewportHeight);
	}
	camera.getWorldDirection(viewDir);
	const depth = tempVec.copy(point).sub(camera.position).dot(viewDir);
	const effective = depth > camera.near ? depth : Math.max(camera.near * 10, camera.position.distanceTo(point));
	return 2 * effective * Math.tan(Math.PI * camera.fov / 360) / (camera.zoom * viewportHeight);
}

export function cameraDirectionFrom(camera: ViewportCamera, point: Vector3, out = new Vector3()): Vector3 {
	if (camera instanceof OrthographicCamera) {
		return camera.getWorldDirection(out).negate();
	}
	return out.copy(camera.position).sub(point);
}

// A nearly head-on axis has too little screen travel for stable ray-to-axis dragging.
export function arrowDragAxis(camera: ViewportCamera, anchor: Vector3, direction: Vector3): Vector3 {
	const toView = cameraDirectionFrom(camera, anchor).normalize();
	if (Math.abs(direction.dot(toView)) <= 0.998) return direction;
	const viewAxis = direction.clone().applyQuaternion(camera.quaternion.clone().invert());
	if (camera instanceof PerspectiveCamera) {
		const viewAnchor = anchor.clone().applyMatrix4(camera.matrixWorldInverse);
		if (viewAnchor.z < 0) {
			viewAxis.x -= viewAnchor.x * viewAxis.z / viewAnchor.z;
			viewAxis.y -= viewAnchor.y * viewAxis.z / viewAnchor.z;
		}
	}
	const fallback = viewAxis.z >= 0 ? 1 : -1;
	viewAxis.z = 0;
	if (viewAxis.lengthSq() < 0.0025) viewAxis.set(0, fallback, 0);
	return viewAxis.normalize().applyQuaternion(camera.quaternion);
}

export function captureModelCameraFrame(camera: ViewportCamera, target: Vector3, framingPlaneZ: number): CameraTransitionFrame {
	camera.updateMatrixWorld();
	const quaternion = camera.quaternion.clone();
	const right = new Vector3(1, 0, 0).applyQuaternion(quaternion);
	const up = new Vector3(0, 1, 0).applyQuaternion(quaternion);
	const back = new Vector3(0, 0, 1).applyQuaternion(quaternion);
	if (camera instanceof OrthographicCamera) {
		const halfHeight = Math.max(1e-6, (camera.top - camera.bottom) / (2 * camera.zoom));
		const cx = (camera.left + camera.right) / 2;
		const cy = (camera.top + camera.bottom) / 2;
		const depth = camera.position.clone().sub(target).dot(back);
		const pivot = camera.position.clone()
			.addScaledVector(back, -depth)
			.addScaledVector(right, cx)
			.addScaledVector(up, cy);
		return { quaternion, pivot, halfHeight, ox: 0, oy: 0, tanHalfFov: 0, depth: Math.max(1, depth), near: camera.near };
	}
	const { elements } = camera.projectionMatrix;
	const depth = Math.max(camera.near, camera.position.clone().sub(target).dot(back) - framingPlaneZ);
	const halfHeight = Math.max(1e-6, depth / elements[5]);
	const ox = (elements[8] / elements[0]) * depth;
	const oy = (elements[9] / elements[5]) * depth;
	const pivot = camera.position.clone().addScaledVector(back, -depth);
	return { quaternion, pivot, halfHeight, ox, oy, tanHalfFov: halfHeight / depth, depth, near: camera.near };
}

export function captureSketchCameraFrame(
	plane: SketchPlane,
	viewBox: ViewRect,
	sketchRect: ViewRect,
	viewportRect: ViewRect,
): CameraTransitionFrame {
	const hasRects = sketchRect.width > 0 && sketchRect.height > 0 && viewportRect.width > 0 && viewportRect.height > 0;
	const uLeft = hasRects
		? viewBox.x + ((viewportRect.x - sketchRect.x) / sketchRect.width) * viewBox.width
		: viewBox.x;
	const uRight = hasRects
		? viewBox.x + ((viewportRect.x + viewportRect.width - sketchRect.x) / sketchRect.width) * viewBox.width
		: viewBox.x + viewBox.width;
	const vTop = hasRects
		? -(viewBox.y + ((viewportRect.y - sketchRect.y) / sketchRect.height) * viewBox.height)
		: -viewBox.y;
	const vBottom = hasRects
		? -(viewBox.y + ((viewportRect.y + viewportRect.height - sketchRect.y) / sketchRect.height) * viewBox.height)
		: -(viewBox.y + viewBox.height);

	const pivot = new Vector3(...sketchPoint(plane, [(uLeft + uRight) / 2, (vBottom + vTop) / 2]));
	const halfHeight = Math.max(1e-6, (vTop - vBottom) / 2);

	// Match sketchCamera.up.set(...plane.y_dir); sketchCamera.lookAt(center) identically.
	const z = new Vector3(...plane.x_dir).cross(new Vector3(...plane.y_dir)).normalize();
	const x = new Vector3(...plane.y_dir).cross(z);
	if (x.lengthSq() < 1e-12) x.set(...plane.x_dir);
	x.normalize();
	const y = z.clone().cross(x).normalize();
	const quaternion = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));

	return { quaternion, pivot, halfHeight, ox: 0, oy: 0, tanHalfFov: 0, depth: 1, near: 0.01 };
}

const transitionQuat = new Quaternion();
const transitionPivot = new Vector3();
const transitionBack = new Vector3();
const transitionUp = new Vector3();
const transitionTemp = new Vector3();

export function applySketchTransitionCamera(
	u: number,
	modelFrame: CameraTransitionFrame,
	sketchFrame: CameraTransitionFrame,
	bounds: Box3,
	aspect: number,
	orthoCam: OrthographicCamera,
	perspCam: PerspectiveCamera,
): { camera: ViewportCamera; target: Vector3 } {
	transitionQuat.copy(modelFrame.quaternion).slerp(sketchFrame.quaternion, u);
	transitionPivot.copy(modelFrame.pivot).lerp(sketchFrame.pivot, u);
	const halfHeight = Math.max(1e-6, modelFrame.halfHeight * Math.pow(sketchFrame.halfHeight / modelFrame.halfHeight, u));
	transitionBack.set(0, 0, 1).applyQuaternion(transitionQuat);
	transitionUp.set(0, 1, 0).applyQuaternion(transitionQuat);

	const hasBounds = !bounds.isEmpty();
	const sceneDepth = hasBounds ? bounds.getCenter(transitionTemp).sub(transitionPivot).dot(transitionBack) : 0;
	const sceneRadius = hasBounds ? bounds.getSize(transitionTemp).length() / 2 : 0;

	const tanHalfFov = modelFrame.tanHalfFov * (1 - u);
	if (tanHalfFov > 1e-4) {
		const depth = halfHeight / tanHalfFov;
		const ox = modelFrame.ox * (1 - u);
		const oy = modelFrame.oy * (1 - u);
		perspCam.fov = 2 * Math.atan(tanHalfFov) * 180 / Math.PI;
		perspCam.zoom = 1;
		perspCam.position.copy(transitionPivot).addScaledVector(transitionBack, depth);
		perspCam.quaternion.copy(transitionQuat);
		perspCam.up.copy(transitionUp);
		const minNear = Math.min(0.01, modelFrame.near);
		const frontExtent = Math.max(sceneDepth + sceneRadius + 1, modelFrame.depth - modelFrame.near);
		const backExtent = Math.max(sceneRadius - sceneDepth + 1, halfHeight * 10);
		perspCam.near = Math.max(minNear, Math.min(depth * 0.5, depth - frontExtent));
		perspCam.far = Math.max(depth + backExtent, perspCam.near + 100, depth * 2);
		setPerspectiveFrustum(perspCam, aspect, ox / depth, oy / depth);
		perspCam.updateMatrixWorld();
		return { camera: perspCam, target: transitionPivot };
	}

	const distance = Math.max(1, sceneDepth + sceneRadius + 1, halfHeight * 4);
	orthoCam.position.copy(transitionPivot).addScaledVector(transitionBack, distance);
	orthoCam.quaternion.copy(transitionQuat);
	orthoCam.up.copy(transitionUp);
	orthoCam.zoom = 1;
	orthoCam.near = 0.01;
	orthoCam.far = Math.max(distance - Math.min(0, sceneDepth - sceneRadius) + 1, distance + halfHeight * 8, 1000);
	setOrthographicFrustum(orthoCam, aspect, halfHeight);
	orthoCam.updateMatrixWorld();
	return { camera: orthoCam, target: transitionPivot };
}
