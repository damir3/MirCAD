import { Plane, Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { COLORS, SPLINE_HANDLE_ATTRS, SPLINE_STYLES, STROKE_WIDTH } from '../../vendor/svg-sketcher/src/canvas/styles';
import { createSvgCircle, createSvgLine } from '../../vendor/svg-sketcher/src/canvas/svg';
import { pointerOnAxis, snapDistance, type ArrowControl } from './arrowGizmo';
import type { ViewportCamera } from './camera';
import { projectPoint } from './gizmoSvg';
import type { Point3 } from './modelProtocol';
import type { HandleReach } from './splineCurve';

/** The handle at a point of a spline, which sets its tangent. */
export interface SplineHandle {
	point: Point3;
	/** Half the handle, from the point the way the spline runs. */
	vector: Point3;
	/** How much of each half the spline follows: the handle is drawn that long. */
	reach: HandleReach;
	/** The direction is bound: only the length changes. */
	bound: boolean;
	onDrag: (vector: Point3, done: boolean) => void;
}

/** The end that the spline runs towards, and the one that it comes from. */
type HandleEnd = 1 | -1;

const hitRadius = 10;
const leastLength = 0.1;

/** The handle of a spline as the sketcher draws one: its ends are dragged in the plane of the screen, or along it when it is bound. */
export function createSplineHandleGizmo(host: HTMLElement, getCamera: () => ViewportCamera, controls: OrbitControls<ViewportCamera>, requestRender: () => void) {
	const layer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	layer.classList.add('mircad-spline-drawing');
	layer.setAttribute('aria-hidden', 'true');
	host.append(layer);
	const raycaster = new Raycaster();
	let handle: SplineHandle | undefined;
	let hovered: HandleEnd | undefined;
	let drag: { end: HandleEnd; pointerId: number; vector?: Point3; at: (ndc: Vector2, fine: boolean) => Point3 | undefined } | undefined;

	const reachOf = ({ reach }: SplineHandle, end: HandleEnd) => reach[end < 0 ? 0 : 1];
	const placeOf = (at: SplineHandle, end: HandleEnd | 0) => new Vector3(...at.point).addScaledVector(new Vector3(...at.vector), end && end * reachOf(at, end));

	function toScreen(point: Vector3): Vector2 | undefined {
		const camera = getCamera();
		camera.updateMatrixWorld();
		return projectPoint(camera, point, host.clientWidth, host.clientHeight);
	}

	function sync(): void {
		layer.replaceChildren();
		if (!handle || host.clientHeight < 1) return;
		const ends = ([-1, 1] as const).map(end => ({ end, dot: toScreen(placeOf(handle!, end)) }));
		const [from, to] = ends.map(({ dot }) => dot);
		if (from && to) createSvgLine(from, to, SPLINE_HANDLE_ATTRS, layer);
		for (const { end, dot } of ends) {
			if (dot) createSvgCircle(dot, end === (drag?.end ?? hovered) ? 6 : SPLINE_STYLES.handleDot.r + 1, {
				fill: COLORS.background, stroke: SPLINE_STYLES.handleDot.stroke, 'stroke-width': STROKE_WIDTH.thin,
			}, layer);
		}
	}

	function hitTarget(ndc: Vector2): HandleEnd | undefined {
		if (!handle) return;
		const cursor = new Vector2((ndc.x + 1) * host.clientWidth / 2, (1 - ndc.y) * host.clientHeight / 2);
		const distance = (end: HandleEnd | 0) => toScreen(placeOf(handle!, end))?.distanceTo(cursor) ?? Infinity;
		const end = distance(1) <= distance(-1) ? 1 : -1;
		// A short handle must not cover its point.
		return distance(end) <= hitRadius && distance(end) < distance(0) ? end : undefined;
	}

	/** Follows the pointer along the handle. */
	function alongHandle(end: HandleEnd, ndc: Vector2): NonNullable<typeof drag>['at'] | undefined {
		const vector = new Vector3(...handle!.vector), point = new Vector3(...handle!.point);
		const way = vector.clone().normalize();
		const length = vector.length() * reachOf(handle!, end);
		const axis = way.clone().multiplyScalar(end);
		const start = pointerOnAxis(getCamera(), ndc, point, axis);
		if (start === undefined) return;
		return (next, fine) => {
			const at = pointerOnAxis(getCamera(), next, point, axis);
			return at === undefined ? undefined : way.clone().multiplyScalar(snapDistance(length + at - start, undefined, fine, leastLength)).toArray();
		};
	}

	/** Follows the pointer in the plane through the end that is parallel to the screen. */
	function acrossView(end: HandleEnd, ndc: Vector2): NonNullable<typeof drag>['at'] | undefined {
		const from = placeOf(handle!, end), point = new Vector3(...handle!.point);
		const plane = new Plane().setFromNormalAndCoplanarPoint(getCamera().getWorldDirection(new Vector3()), from);
		const meet = (pointer: Vector2) => {
			raycaster.setFromCamera(pointer, getCamera());
			return raycaster.ray.intersectPlane(plane, new Vector3());
		};
		const start = meet(ndc);
		if (!start) return;
		return next => {
			const vector = meet(next)?.sub(start).add(from).sub(point).multiplyScalar(end);
			return vector && vector.length() >= leastLength ? vector.toArray() : undefined;
		};
	}

	function stop(): void {
		if (drag) controls.enabled = true;
		drag = undefined;
	}

	const control: ArrowControl<HandleEnd> = {
		// Its colors are those of the page, which has the theme.
		setTheme: () => {},
		sync,
		hitTarget,
		setHoveredTarget(end) {
			if (hovered === end) return false;
			hovered = end;
			sync();
			return true;
		},
		beginDrag(event, ndc) {
			const end = hitTarget(ndc);
			const at = end && (handle!.bound ? alongHandle : acrossView)(end, ndc);
			if (!end || !at) return false;
			drag = { end, pointerId: event.pointerId, at };
			controls.enabled = false;
			sync();
			return true;
		},
		moveDrag(event, ndc) {
			if (!drag || event.pointerId !== drag.pointerId) return false;
			const vector = drag.at(ndc, event.shiftKey);
			if (!vector) return true;
			drag.vector = vector;
			handle?.onDrag(vector, false);
			requestRender();
			return true;
		},
		endDrag(event) {
			if (!drag || event.pointerId !== drag.pointerId) return false;
			const { vector } = drag;
			stop();
			if (vector) handle?.onDrag(vector, true);
			requestRender();
			return true;
		},
		isActive: () => hovered !== undefined || drag !== undefined,
		isDragging: () => drag !== undefined,
	};

	return {
		...control,
		/** Shows this handle, or none. */
		update(next: SplineHandle | undefined): void {
			handle = next;
			if (!handle) {
				hovered = undefined;
				stop();
			}
			sync();
		},
	};
}
