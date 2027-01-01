import {
	ConeGeometry, CylinderGeometry, Group, MathUtils, Mesh, MeshBasicMaterial, Object3D,
	Quaternion, Raycaster, Scene, SphereGeometry, Vector2, Vector3, type BufferGeometry,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { arrowDragAxis, worldPerPixelAt, type ViewportCamera } from './camera';
import { createGizmoPill, pillSize, projectPoint, type GizmoPill } from './gizmoSvg';
import { resolveColor, VIEWPORT_STYLES } from './styles';

/** Shift divides the step of an arrow by this. */
const FINE_STEPS = 10;
const SHAFT_HIT_RADIUS_PX = 11;
const CONE_HIT_RADIUS_PX = 15;
const CONE_HIT_STRETCH = 1.4;

const upAxis = new Vector3(0, 1, 0);
const raycaster = new Raycaster();
const shaftGeometry = new CylinderGeometry(1, 1, 1, 10).translate(0, 0.5, 0);
const coneGeometry = new ConeGeometry(1, 1, 16).translate(0, 0.5, 0);
const dotGeometry = new SphereGeometry(1, 14, 10);
const hitMaterial = new MeshBasicMaterial({ visible: false });

/** What the viewport needs of a gizmo whose arrows lie in the scene and are picked with a ray. */
export interface ArrowControl<T> {
	setTheme(theme: Theme): void;
	sync(): void;
	hitTarget(ndc: Vector2): T | undefined;
	/** Tells whether the highlight has changed. */
	setHoveredTarget(target: T | undefined): boolean;
	beginDrag(event: PointerEvent, ndc: Vector2): boolean;
	moveDrag(event: PointerEvent, ndc: Vector2): boolean;
	endDrag(event: PointerEvent): boolean;
	/** Hovered or dragged. */
	isActive(): boolean;
	isDragging(): boolean;
}

/** One arrow of a tool. */
export interface ArrowHandle {
	/** Where the arrow stands when its value is 0. */
	origin: Vector3;
	/** The unit direction that the value grows in. */
	direction: Vector3;
	value: number;
	/** How far the arrow goes for each millimeter of the value (default: 1). */
	scale?: number;
	/** The end of the arrow at its place: a tail has a dot. */
	anchor: 'tip' | 'tail';
	/** The arrow turns over when its value is negative. */
	flips?: boolean;
	min?: number;
	max?: number;
	/** In millimeters (default: 1); a tenth of it with Shift. */
	step?: number;
	/** Shown before the value. */
	label?: string;
}

/** A distance in whole steps, or in tenths of them, within its limits. */
export function snapDistance(raw: number, step = 1, fine = false, min = -Infinity, max = Infinity): number {
	const size = fine ? step / FINE_STEPS : step;
	return MathUtils.clamp(Math.round(Math.round(raw / size) * size * 1000) / 1000, min, max) || 0;
}

/** A distance in millimeters, without the unit. */
export function formatDistance(value: number): string {
	return String(Math.round(value * 100) / 100 || 0);
}

/** How far along an axis the pointer is, unless it looks along it. */
export function pointerOnAxis(camera: ViewportCamera, ndc: Vector2, anchor: Vector3, direction: Vector3): number | undefined {
	camera.updateMatrixWorld();
	raycaster.setFromCamera(ndc, camera);
	const { origin, direction: ray } = raycaster.ray;
	const axis = arrowDragAxis(camera, anchor, direction);
	const between = axis.dot(ray);
	const square = 1 - between * between;
	if (square < 1e-4) return;
	const toAnchor = anchor.clone().sub(origin);
	return (between * ray.dot(toAnchor) - axis.dot(toAnchor)) / square;
}

/** Puts a pill past `to`, on the line that comes from `from`. */
export function placePillPast(pill: GizmoPill, label: string, from: Vector2 | undefined, to: Vector2, gap: readonly [number, number], active: boolean): void {
	const out = from ? to.clone().sub(from) : new Vector2();
	if (out.length() > 2) out.normalize();
	else out.set(0, -1);
	const { w, h } = pillSize(label);
	pill.show(label, to.x + out.x * (w / 2 + gap[0]), to.y + out.y * (h / 2 + gap[1]), active);
}

function fillMaterial(): MeshBasicMaterial {
	return new MeshBasicMaterial({
		depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity, toneMapped: false,
	});
}

function part(geometry: BufferGeometry, material: MeshBasicMaterial, renderOrder = 0): Mesh {
	const mesh = new Mesh(geometry, material);
	mesh.renderOrder = renderOrder;
	return mesh;
}

/** The dot that an arrow or a set of them grows from. */
export function createArrowDot(parent: Object3D) {
	const { arrow } = VIEWPORT_STYLES.gizmos;
	const { renderOrder } = VIEWPORT_STYLES;
	const outlineMaterial = fillMaterial();
	const material = fillMaterial();
	const outline = part(dotGeometry, outlineMaterial, renderOrder.gizmoAnchorOutline);
	const dot = part(dotGeometry, material, renderOrder.gizmoAnchor);
	const group = new Group();
	group.add(outline, dot);
	parent.add(group);
	return {
		group,
		place(at: Vector3, worldPerPixel: number): void {
			group.position.copy(at);
			dot.scale.setScalar(arrow.anchorRadiusPx * worldPerPixel);
			outline.scale.setScalar((arrow.anchorRadiusPx + arrow.outlineWidthPx) * worldPerPixel);
		},
		setTheme(theme: Theme): void {
			outlineMaterial.color.set(resolveColor(arrow.outlineColor, theme));
			material.color.set(resolveColor(VIEWPORT_STYLES.gizmos.svg.handleFill, theme));
		},
	};
}

/** An arrow of a constant size on screen: a shaft and a cone, outlined, with wider invisible ones to catch the pointer. */
export function createArrow(parent: Object3D) {
	const { arrow } = VIEWPORT_STYLES.gizmos;
	const { renderOrder } = VIEWPORT_STYLES;
	const outlineMaterial = fillMaterial();
	const material = fillMaterial();
	const shaftOutline = part(shaftGeometry, outlineMaterial, renderOrder.gizmoOutline);
	const coneOutline = part(coneGeometry, outlineMaterial, renderOrder.gizmoOutline);
	const shaft = part(shaftGeometry, material, renderOrder.gizmoShaft);
	const cone = part(coneGeometry, material, renderOrder.gizmoCone);
	const shaftHit = part(shaftGeometry, hitMaterial);
	const coneHit = part(coneGeometry, hitMaterial);
	const group = new Group();
	group.visible = false;
	group.add(shaftOutline, coneOutline, shaft, shaftHit, cone, coneHit);
	parent.add(group);
	const quaternion = new Quaternion();

	return {
		group,
		hits: [coneHit, shaftHit] as Mesh[],

		setColor(color: string, outline: string, active: boolean): void {
			material.color.set(color);
			if (active) material.color.offsetHSL(0, 0, arrow.activeLightness);
			outlineMaterial.color.set(outline);
		},

		/** Stands the arrow with its tip or tail at a point. Returns both its ends. */
		place(at: Vector3, direction: Vector3, anchor: 'tip' | 'tail', worldPerPixel: number, active: boolean, lengthPx: number = arrow.lengthPx): { tip: Vector3; tail: Vector3 } {
			const outline = arrow.outlineWidthPx;
			const coneLength = Math.min(arrow.coneLengthPx, lengthPx);
			const shaftLength = lengthPx - coneLength;
			const coneRadius = arrow.coneRadiusPx;
			const shaftRadius = active ? arrow.activeShaftRadiusPx : arrow.shaftRadiusPx;
			// The outline is as wide along the slant of the cone as around the shaft.
			const slant = Math.hypot(coneRadius, coneLength);
			const tipOutline = outline * slant / coneRadius;
			const length = outline + lengthPx + tipOutline;

			const tail = at.clone();
			if (anchor === 'tip') tail.addScaledVector(direction, -length * worldPerPixel);
			quaternion.setFromUnitVectors(upAxis, direction);
			const put = (mesh: Mesh, start: number, partLength: number, radius: number) => {
				mesh.position.copy(tail).addScaledVector(direction, start * worldPerPixel);
				mesh.quaternion.copy(quaternion);
				mesh.scale.set(radius, partLength, radius).multiplyScalar(worldPerPixel);
			};
			const coneStart = outline + shaftLength;
			put(shaftOutline, 0, shaftLength + outline, shaftRadius + outline);
			put(coneOutline, coneStart - outline, coneLength + outline + tipOutline, coneRadius + outline * (slant + coneRadius) / coneLength);
			put(shaft, outline, shaftLength, shaftRadius);
			put(shaftHit, outline, shaftLength, SHAFT_HIT_RADIUS_PX);
			put(cone, coneStart, coneLength, coneRadius);
			put(coneHit, coneStart, coneLength * CONE_HIT_STRETCH, CONE_HIT_RADIUS_PX);
			group.visible = true;
			return { tip: tail.clone().addScaledVector(direction, length * worldPerPixel), tail };
		},
	};
}

export type Arrow = ReturnType<typeof createArrow>;

/** The nearest mesh under the pointer. */
export function pickMesh(camera: ViewportCamera, ndc: Vector2, meshes: Mesh[]): Mesh | undefined {
	raycaster.setFromCamera(ndc, camera);
	return raycaster.intersectObjects(meshes, false)[0]?.object as Mesh | undefined;
}

/** Arrows that each set a distance of a tool. The tool describes them and gets the distances back. */
export function createArrowGizmo(
	svg: SVGElement,
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: {
		onChange: (value: number, commit: boolean, index: number) => void;
		requestRender: () => void;
	},
) {
	const root = new Group();
	scene.add(root);
	const views: { arrow: Arrow; dot: ReturnType<typeof createArrowDot>; pill: GizmoPill }[] = [];
	let handles: readonly ArrowHandle[] = [];
	let theme: Theme | undefined;
	let hovered: number | undefined;
	let drag: { index: number; pointerId: number; anchor: Vector3; direction: Vector3; scale: number; from: number; start: number } | undefined;

	const isActive = (index: number) => hovered === index || drag?.index === index;
	const placeOf = ({ origin, direction, value, scale = 1 }: ArrowHandle) => origin.clone().addScaledVector(direction, value * scale);

	function addView(): void {
		const pill = createGizmoPill();
		svg.append(pill.group);
		const view = { arrow: createArrow(root), dot: createArrowDot(root), pill };
		if (theme) view.dot.setTheme(theme);
		views.push(view);
	}

	function sync(): void {
		root.visible = handles.length > 0;
		const { clientWidth: width, clientHeight: height } = host;
		if (handles.length && (!width || !height)) return;
		while (views.length < handles.length) addView();
		const camera = getCamera();
		camera.updateMatrixWorld();
		const { arrow: style } = VIEWPORT_STYLES.gizmos;
		for (const [index, { arrow, dot, pill }] of views.entries()) {
			const handle = handles[index];
			arrow.group.visible = dot.group.visible = false;
			pill.hide();
			if (!handle) continue;
			const { direction, value, anchor, flips, label } = handle;
			const at = placeOf(handle);
			const worldPerPixel = worldPerPixelAt(camera, at, height);
			const pointing = flips && value < 0 ? direction.clone().negate() : direction;
			const ends = arrow.place(at, pointing, anchor, worldPerPixel, isActive(index), anchor === 'tip' ? style.shortLengthPx : style.lengthPx);
			if (theme) arrow.setColor(resolveColor(style.color, theme), resolveColor(style.outlineColor, theme), isActive(index));
			dot.group.visible = anchor === 'tail';
			dot.place(at, worldPerPixel);
			// The value stands past the end that is away from the arrow's place.
			const [near, far] = anchor === 'tail' ? [ends.tail, ends.tip] : [ends.tip, ends.tail];
			const farScreen = projectPoint(camera, far, width, height);
			if (farScreen) placePillPast(pill, `${label ? `${label} ` : ''}${formatDistance(value)} mm`, projectPoint(camera, near, width, height), farScreen, [10, 8], isActive(index));
			pill.keepOff(...views.slice(0, index).map(view => view.pill));
		}
		root.updateMatrixWorld(true);
	}

	function endDrag(event: PointerEvent): boolean {
		if (!drag || event.pointerId !== drag.pointerId) return false;
		const { index } = drag;
		drag = undefined;
		controls.enabled = true;
		sync();
		if (handles[index]) callbacks.onChange(handles[index].value, true, index);
		callbacks.requestRender();
		return true;
	}

	function hitTarget(ndc: Vector2): number | undefined {
		if (!handles.length) return;
		sync();
		const hit = pickMesh(getCamera(), ndc, views.flatMap(({ arrow }) => arrow.group.visible ? arrow.hits : []));
		return hit && views.findIndex(({ arrow }) => arrow.hits.includes(hit));
	}

	const control: ArrowControl<number> = {
		setTheme(next) {
			theme = next;
			for (const { dot } of views) dot.setTheme(next);
			sync();
		},
		sync,
		hitTarget,
		setHoveredTarget(index) {
			if (hovered === index) return false;
			hovered = index;
			sync();
			return true;
		},
		beginDrag(event, ndc) {
			const index = hitTarget(ndc);
			if (index === undefined) return false;
			const handle = handles[index];
			const anchor = placeOf(handle), direction = handle.direction.clone();
			const start = pointerOnAxis(getCamera(), ndc, anchor, direction);
			if (start === undefined) return false;
			// An arrow that hardly moves with its value would jump from the slightest drag.
			drag = { index, pointerId: event.pointerId, anchor, direction, scale: Math.max(handle.scale ?? 1, 0.1), from: handle.value, start };
			controls.enabled = false;
			sync();
			return true;
		},
		moveDrag(event, ndc) {
			const handle = drag && handles[drag.index];
			if (!drag || !handle || event.pointerId !== drag.pointerId) return false;
			const at = pointerOnAxis(getCamera(), ndc, drag.anchor, drag.direction);
			if (at === undefined) return true;
			const value = snapDistance(drag.from + (at - drag.start) / drag.scale, handle.step, event.shiftKey, handle.min, handle.max);
			if (value !== handle.value) {
				callbacks.onChange(value, false, drag.index);
				callbacks.requestRender();
			}
			return true;
		},
		endDrag,
		isActive: () => hovered !== undefined || drag !== undefined,
		isDragging: () => drag !== undefined,
	};

	return {
		...control,
		pill: (index = 0): GizmoPill | undefined => views[index]?.pill,
		/** Shows these arrows; none closes the gizmo. */
		update(next: readonly ArrowHandle[]): void {
			handles = next;
			if (hovered !== undefined && !handles[hovered]) hovered = undefined;
			if (drag && !handles[drag.index]) {
				drag = undefined;
				controls.enabled = true;
			}
			sync();
		},
	};
}
