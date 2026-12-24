import { MathUtils, Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { cameraDirectionFrom, worldPerPixelAt, type ViewportCamera } from './camera';
import { createGizmoPill, projectPoint, projectSegment, svgEl, type GizmoPill } from './gizmoSvg';
import { VIEWPORT_STYLES } from './styles';

const STEP_DEG = 1;
const SNAP_STEP_DEG = 15;
const SNAP_REACH_DEG = 2.5;
const ARC_STEP_DEG = 4;
/** Handles nearer than this stand apart across the ring, to be grabbed one by one. */
const HANDLE_COLLIDE_DEG = 14;
const HANDLE_SPLIT_PX = 12;
const HANDLE_HIT_RADIUS_PX = 16;
const PILL_GAP_PX = 28;
/** How far past its limit a drag is remembered, so that the handle waits there for the pointer. */
const OVERSHOOT_DEG = 180;

export interface AngleLimits {
	min?: number;
	max?: number;
	/** 0 has no meaning for the tool: the angle steps over it. */
	nonZero?: boolean;
}

export interface AngleHandle extends AngleLimits {
	/** The angle that the tool edits, in degrees. */
	value: number;
	/** How far round the dial the handle goes for each degree of the value (default: 1). */
	turn?: number;
	/** What stands beside the handle (default: the value). */
	label?: string;
}

/** An angle as every tool shows it: where it is measured, and the handles that change it. */
export interface AngleDial {
	center: Vector3;
	/** Unit vectors towards 0° and 90°. */
	zero: Vector3;
	quarter: Vector3;
	handles: readonly AngleHandle[];
	/** The angles the dial covers (default: a full circle). */
	range?: readonly [number, number];
	/** The angles marked on the dial (default: from 0 to the first handle). */
	sweep?: readonly [number, number];
	radiusPx?: number;
	/** Until the pointer is on the dial, only this many degrees are drawn on each side of its handle. */
	restSpan?: number;
}

export interface AngleGizmoCallbacks {
	/** `commit` is true once, at the end of the drag. */
	onChange: (value: number, commit: boolean, handle: number) => void;
	/** The gizmo looks different now, though its angle is the same. */
	onStateChange: () => void;
	/** Takes a pointer over the dial, or just off it, for something in front of it. */
	intercept?: (event: PointerEvent, press: boolean) => boolean;
}

interface HandleElements {
	arm: SVGLineElement;
	glow: SVGCircleElement;
	knob: SVGCircleElement;
	hit: SVGCircleElement;
	pill: GizmoPill;
}

interface Drag {
	handle: number;
	pointerId: number;
	target: Element;
	/** Where the angle is measured, as it was when the drag began: a tool may turn it with the angle. */
	center: Vector3;
	zero: Vector3;
	quarter: Vector3;
	/** The value the pointer is at, before steps and limits. */
	raw: number;
	value: number;
	lastDeg: number | undefined;
	x: number;
	y: number;
	/** -1 when the drag began behind the center, where the ring moves the other way on screen. */
	side: 1 | -1;
}

/** Whole degrees that stop at each 15°, unless `free`. */
export function snapAngle(raw: number, { min = -Infinity, max = Infinity, nonZero }: AngleLimits = {}, free = false): number {
	const inside = MathUtils.clamp(raw, min, max);
	const snap = Math.round(inside / SNAP_STEP_DEG) * SNAP_STEP_DEG;
	const snapped = !free && snap >= min && snap <= max && Math.abs(inside - snap) <= SNAP_REACH_DEG;
	const angle = snapped ? snap
		: MathUtils.clamp(Math.round(inside / STEP_DEG) * STEP_DEG, Math.ceil(min), Math.floor(max));
	if (nonZero && angle === 0) return raw < 0 ? -STEP_DEG : STEP_DEG;
	return angle || 0;
}

export function formatAngle(angle: number): string {
	return `${Math.round(angle * 100) / 100 || 0}°`;
}

function wrapDegrees(angle: number): number {
	return MathUtils.euclideanModulo(angle + 180, 360) - 180;
}

/** The dial that every tool turns an angle with: its look, its steps and its dragging. */
export function createAngleGizmo(
	parent: SVGElement,
	host: HTMLElement,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: AngleGizmoCallbacks,
) {
	const style = VIEWPORT_STYLES.gizmos.arc;
	const group = svgEl('g', { class: 'mircad-angle-gizmo' });
	const face = svgEl('path', { class: 'angle-face', 'fill-rule': 'evenodd' });
	const sector = svgEl('path', { class: 'angle-sector' });
	const halo = svgEl('path', { class: 'angle-halo' });
	const track = svgEl('path', { class: 'angle-track' });
	const ticks = {
		minor: svgEl('path', { class: 'angle-tick' }),
		medium: svgEl('path', { class: 'angle-tick medium' }),
		major: svgEl('path', { class: 'angle-tick major' }),
		swept: svgEl('path', { class: 'angle-tick swept' }),
	};
	const sweepArc = svgEl('path', { class: 'angle-sweep' });
	const zeroArm = svgEl('line', { class: 'angle-zero' });
	const pivot = svgEl('circle', { class: 'angle-center', r: String(style.centerDotRadiusPx) });
	const trackHit = svgEl('path', { class: 'angle-track-hit' });
	const armLayer = svgEl('g');
	const handleLayer = svgEl('g');
	const pillLayer = svgEl('g');
	group.append(face, sector, halo, track, ticks.minor, ticks.medium, ticks.major, ticks.swept, sweepArc, zeroArm,
		armLayer, pivot, trackHit, handleLayer, pillLayer);
	group.style.display = 'none';
	parent.append(group);

	const handles: HandleElements[] = [];
	const raycaster = new Raycaster();
	let dial: AngleDial | undefined;
	let drag: Drag | undefined;
	/** The handle under the pointer, or the ring itself. */
	let hovered: number | 'track' | undefined;

	const turnOf = (handle: AngleHandle) => handle.turn ?? 1;
	const degreesOf = (handle: AngleHandle) => handle.value * turnOf(handle);
	const radiusPx = () => dial?.radiusPx ?? style.radiusPx;

	function makeHandle(index: number): HandleElements {
		const elements = {
			arm: svgEl('line', { class: 'angle-arm' }),
			glow: svgEl('circle', { class: 'angle-glow', r: String(style.glowRadiusPx) }),
			knob: svgEl('circle', { class: 'angle-knob' }),
			hit: svgEl('circle', { class: 'mircad-gizmo-handle-hit', r: String(HANDLE_HIT_RADIUS_PX) }),
			pill: createGizmoPill(),
		};
		// The first handle stands over the others.
		armLayer.prepend(elements.arm);
		handleLayer.prepend(elements.glow, elements.knob, elements.hit);
		pillLayer.prepend(elements.pill.group);
		listen(elements.hit, index);
		return elements;
	}

	function pointAt({ center, zero, quarter }: Pick<AngleDial, 'center' | 'zero' | 'quarter'>, degrees: number, radius: number): Vector3 {
		const angle = MathUtils.degToRad(degrees);
		return center.clone().addScaledVector(zero, radius * Math.cos(angle)).addScaledVector(quarter, radius * Math.sin(angle));
	}

	function placeCircle(node: SVGCircleElement, { x, y }: Vector2): void {
		node.setAttribute('cx', x.toFixed(1));
		node.setAttribute('cy', y.toFixed(1));
	}

	function placeLine(node: SVGLineElement, ends: [Vector2, Vector2] | undefined): void {
		node.style.display = ends ? '' : 'none';
		if (!ends) return;
		node.setAttribute('x1', ends[0].x.toFixed(1));
		node.setAttribute('y1', ends[0].y.toFixed(1));
		node.setAttribute('x2', ends[1].x.toFixed(1));
		node.setAttribute('y2', ends[1].y.toFixed(1));
	}

	function placePath(node: SVGPathElement, d: string): void {
		node.style.display = d ? '' : 'none';
		node.setAttribute('d', d);
	}

	function hide(): void {
		group.style.display = 'none';
		if (!drag) hovered = undefined;
		for (const { pill } of handles) pill.hide();
	}

	function update(next: AngleDial | undefined): void {
		dial = next;
		if (!dial) {
			cancel();
			hovered = undefined;
			hide();
			return;
		}
		const width = host.clientWidth, height = host.clientHeight;
		if (!width || !height) return hide();
		const camera = getCamera();
		camera.updateMatrixWorld();
		const { center, restSpan } = dial;
		const { zero, quarter } = drag ?? dial;
		const pivotScreen = projectPoint(camera, center, width, height);
		if (!pivotScreen) return hide();
		const wpp = worldPerPixelAt(camera, center, height);
		const radius = radiusPx() * wpp;
		const basis = { center, zero, quarter };
		const screenAt = (degrees: number, distance = radius) => projectPoint(camera, pointAt(basis, degrees, distance), width, height);
		const armTo = (degrees: number, distance = radius) => projectSegment(camera, center, pointAt(basis, degrees, distance), width, height);
		const arc = (from: number, to: number, distance = radius): { d: string; whole: boolean } => {
			const steps = Math.max(2, Math.ceil(Math.abs(to - from) / ARC_STEP_DEG));
			let d = '', drawing = false, whole = true;
			for (let i = 0; i <= steps; i++) {
				const point = screenAt(MathUtils.lerp(from, to, i / steps), distance);
				if (point) d += `${drawing ? 'L' : 'M'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`;
				else whole = false;
				drawing = Boolean(point);
			}
			return { d, whole };
		};

		const open = restSpan === undefined || drag !== undefined || hovered !== undefined;
		const first = degreesOf(dial.handles[0]);
		const range = open ? dial.range : [first - restSpan, first + restSpan] as const;
		const ring = range ? arc(range[0], range[1]) : arc(0, 360);
		if (!ring.d) return hide();
		const ringPath = !range && ring.whole ? `${ring.d}Z` : ring.d;
		for (const node of [halo, track, trackHit]) placePath(node, ringPath);

		const toPivot = `L${pivotScreen.x.toFixed(1)} ${pivotScreen.y.toFixed(1)}Z`;
		// The band that the ticks stand on.
		const inner = arc(range?.[1] ?? 360, range?.[0] ?? 0, radius - style.bandWidthPx * wpp);
		placePath(face, !ring.whole || !inner.whole ? '' : range ? `${ring.d}${inner.d.replace('M', 'L')}Z` : `${ringPath}${inner.d}Z`);

		const [start, end] = dial.sweep ?? [0, first];
		const span = MathUtils.clamp(end - start, -360, 360);
		const swept = open && Math.abs(span) > 0.05 ? arc(start, start + span) : undefined;
		placePath(sweepArc, swept?.d ?? '');
		placePath(sector, swept?.whole ? swept.d + (Math.abs(span) >= 359.95 ? 'Z' : toPivot) : '');

		const marks = { minor: '', medium: '', major: '', swept: '' };
		const firstTick = range ? Math.ceil(range[0] / SNAP_STEP_DEG) * SNAP_STEP_DEG : 0;
		const lastTick = range ? range[1] : 345;
		const low = Math.min(start, start + span), high = Math.max(start, start + span);
		for (let degrees = firstTick; degrees <= lastTick; degrees += SNAP_STEP_DEG) {
			const kind = degrees % 90 === 0 ? 'major' : degrees % 45 === 0 ? 'medium' : 'minor';
			const outer = radius - style.tickGapPx * wpp;
			const a = screenAt(degrees, outer), b = screenAt(degrees, outer - style.tickLengthPx[kind] * wpp);
			if (!a || !b) continue;
			const isSwept = swept && low + MathUtils.euclideanModulo(degrees - low, 360) <= high;
			marks[isSwept ? 'swept' : kind] += `M${a.x.toFixed(1)} ${a.y.toFixed(1)}L${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
		}
		for (const kind of ['minor', 'medium', 'major', 'swept'] as const) placePath(ticks[kind], marks[kind]);

		placeLine(zeroArm, open ? armTo(0) : undefined);
		pivot.style.display = open ? '' : 'none';
		placeCircle(pivot, pivotScreen);

		// Two handles at one place (0° and 360°, or ±180°) move apart across the ring.
		const [one, two] = dial.handles;
		const apart = two ? Math.abs(wrapDegrees(degreesOf(one) - degreesOf(two))) : HANDLE_COLLIDE_DEG;
		const split = HANDLE_SPLIT_PX * wpp * Math.max(0, 1 - apart / HANDLE_COLLIDE_DEG);
		while (handles.length < dial.handles.length) handles.push(makeHandle(handles.length));
		handles.forEach((elements, index) => {
			const { arm, glow, knob, hit, pill } = elements;
			const handle = dial?.handles[index];
			const degrees = handle && degreesOf(handle);
			const distance = radius + (index ? -split : split);
			const tip = degrees === undefined ? undefined : screenAt(degrees, distance);
			placeLine(arm, open && degrees !== undefined ? armTo(degrees, distance) : undefined);
			for (const node of [glow, knob, hit]) {
				node.style.display = tip ? '' : 'none';
				if (tip) placeCircle(node, tip);
			}
			if (!handle || !tip || !open) {
				pill.hide();
			} else {
				const away = tip.clone().sub(pivotScreen);
				if (away.length() > 2) away.normalize();
				else away.set(0, index ? 1 : -1);
				pill.show(handle.label ?? formatAngle(handle.value), tip.x + away.x * PILL_GAP_PX, tip.y + away.y * PILL_GAP_PX,
					drag ? drag.handle === index : hovered === index || hovered === 'track');
			}
			const active = drag ? drag.handle === index : hovered === index || (hovered === 'track' && restSpan !== undefined);
			knob.setAttribute('r', String(active ? style.activeHandleRadiusPx : style.handleRadiusPx));
			for (const node of [glow, knob]) node.setAttribute('class', `${node === glow ? 'angle-glow' : 'angle-knob'}${active ? ' active' : ''}`);
		});
		if (two) handles[1].pill.keepOff(handles[0].pill);
		group.style.display = '';
	}

	/** Where the pointer is round the center: nothing when it is on the center, or the dial is seen edge on. */
	function pointerDegrees(event: PointerEvent, { center, zero, quarter }: Pick<AngleDial, 'center' | 'zero' | 'quarter'>): number | 'center' | undefined {
		const rect = host.getBoundingClientRect();
		if (!rect.width || !rect.height) return;
		const camera = getCamera();
		camera.updateMatrixWorld();
		raycaster.setFromCamera(new Vector2(
			(event.clientX - rect.left) / rect.width * 2 - 1,
			1 - (event.clientY - rect.top) / rect.height * 2,
		), camera);
		const { ray } = raycaster;
		const axis = zero.clone().cross(quarter);
		const facing = ray.direction.dot(axis);
		if (Math.abs(facing) < 0.08) return;
		const t = center.clone().sub(ray.origin).dot(axis) / facing;
		if (t <= 0) return;
		const offset = ray.at(t, new Vector3()).sub(center);
		if (offset.length() < 0.08 * radiusPx() * worldPerPixelAt(camera, center, host.clientHeight)) return 'center';
		return MathUtils.radToDeg(Math.atan2(offset.dot(quarter), offset.dot(zero)));
	}

	/** The way to the viewer in the dial's plane. */
	function viewerDirection({ center, zero, quarter }: Pick<AngleDial, 'center' | 'zero' | 'quarter'>): Vector3 {
		const axis = zero.clone().cross(quarter);
		const toViewer = cameraDirectionFrom(getCamera(), center);
		return toViewer.addScaledVector(axis, -toViewer.dot(axis)).normalize();
	}

	/** Seen edge on, the ring is a line, and the handle follows the pointer along it. */
	function edgeOnDelta(event: PointerEvent, { center, zero, quarter, side, x, y }: Drag): number {
		const camera = getCamera();
		const width = host.clientWidth, height = host.clientHeight;
		const tangent = zero.clone().cross(quarter).cross(viewerDirection({ center, zero, quarter }));
		const from = projectPoint(camera, center, width, height);
		const to = projectPoint(camera, center.clone().addScaledVector(tangent, radiusPx() * worldPerPixelAt(camera, center, height)), width, height);
		const along = from && to?.sub(from);
		if (!along || along.length() < 1) return 0;
		return MathUtils.radToDeg(along.normalize().dot(new Vector2(event.clientX - x, event.clientY - y)) / radiusPx()) * side;
	}

	function nearestHandle(degrees: number): number {
		const off = dial!.handles.map(handle => Math.abs(wrapDegrees(degrees - degreesOf(handle))));
		return off.indexOf(Math.min(...off));
	}

	/** The value nearest to the current one that puts the handle at `degrees`. */
	function valueAt(handle: AngleHandle, degrees: number): number {
		const { min = -Infinity, max = Infinity } = handle;
		const turn = turnOf(handle);
		const near = handle.value + wrapDegrees(degrees - degreesOf(handle)) / turn;
		const round = 360 / Math.abs(turn);
		const other = [near - round, near + round].filter(value => value >= min && value <= max);
		return near >= min && near <= max || !other.length ? MathUtils.clamp(near, min, max) : other[0];
	}

	function setValue(value: number): void {
		if (!drag || value === drag.value) return;
		drag.value = value;
		callbacks.onChange(value, false, drag.handle);
	}

	function press(event: PointerEvent, target: Element, index: number | 'track'): void {
		if (!event.isPrimary || event.button !== 0 || !dial || drag) return;
		event.preventDefault();
		event.stopPropagation();
		if (callbacks.intercept?.(event, true)) return;
		const { center, zero, quarter } = dial;
		const pointer = pointerDegrees(event, dial);
		const degrees = typeof pointer === 'number' ? pointer : undefined;
		const which = index === 'track' ? degrees === undefined ? 0 : nearestHandle(degrees) : index;
		const handle = dial.handles[which];
		// A dial that opens under the pointer turns from where it is, others go to where they are pressed.
		const jump = index === 'track' && degrees !== undefined && dial.restSpan === undefined;
		const value = jump ? valueAt(handle, degrees) : handle.value;
		drag = {
			handle: which, pointerId: event.pointerId, target,
			center: center.clone(), zero: zero.clone(), quarter: quarter.clone(),
			raw: value, value: handle.value, lastDeg: degrees, x: event.clientX, y: event.clientY,
			side: pointAt({ ...dial, center: new Vector3() }, value * turnOf(handle), 1).dot(viewerDirection(dial)) < 0 ? -1 : 1,
		};
		controls.enabled = false;
		target.setPointerCapture(event.pointerId);
		if (jump) setValue(snapAngle(value, handle, event.shiftKey));
		callbacks.onStateChange();
	}

	function move(event: PointerEvent): void {
		const handle = drag && dial?.handles[drag.handle];
		if (!drag || !handle || event.pointerId !== drag.pointerId) return;
		event.preventDefault();
		event.stopPropagation();
		const pointer = pointerDegrees(event, drag);
		let turned = 0;
		if (pointer === undefined) {
			turned = edgeOnDelta(event, drag);
			drag.lastDeg = undefined;
		} else if (pointer !== 'center') {
			if (drag.lastDeg !== undefined) turned = wrapDegrees(pointer - drag.lastDeg);
			drag.lastDeg = pointer;
		}
		drag.x = event.clientX;
		drag.y = event.clientY;
		if (!turned) return;
		const { min = -Infinity, max = Infinity } = handle;
		drag.raw = MathUtils.clamp(drag.raw + turned / turnOf(handle), min - OVERSHOOT_DEG, max + OVERSHOOT_DEG);
		setValue(snapAngle(drag.raw, handle, event.shiftKey));
	}

	function release(): Drag | undefined {
		const ended = drag;
		if (!ended) return;
		drag = undefined;
		controls.enabled = true;
		if (ended.target.hasPointerCapture(ended.pointerId)) ended.target.releasePointerCapture(ended.pointerId);
		return ended;
	}

	function cancel(): void {
		release();
	}

	function finish(event: PointerEvent): void {
		if (event.pointerId !== drag?.pointerId) return;
		event.stopPropagation();
		const { value, handle } = release()!;
		callbacks.onChange(value, true, handle);
		callbacks.onStateChange();
	}

	function setHovered(next: typeof hovered): void {
		if (hovered === next) return;
		hovered = next;
		callbacks.onStateChange();
	}

	function listen(target: SVGElement, index: number | 'track'): void {
		const hover = (event: PointerEvent) => {
			if (!drag) setHovered(callbacks.intercept?.(event, false) ? undefined : index);
		};
		target.addEventListener('pointerenter', hover);
		target.addEventListener('pointerleave', event => {
			if (drag) return;
			callbacks.intercept?.(event, false);
			if (hovered === index) setHovered(undefined);
		});
		target.addEventListener('pointerdown', event => press(event, target, index));
		target.addEventListener('pointermove', event => {
			if (drag) move(event);
			else if (callbacks.intercept) hover(event);
		});
		target.addEventListener('pointerup', finish);
		target.addEventListener('pointercancel', finish);
		target.addEventListener('lostpointercapture', finish);
	}
	listen(trackHit, 'track');

	return {
		group,
		/** Draws the dial, or takes it away and ends its drag. */
		update,
		pill: (index = 0) => handles[index]?.pill,
		isDragging: () => drag !== undefined,
		isActive: () => drag !== undefined || hovered !== undefined,
	};
}

export type AngleGizmo = ReturnType<typeof createAngleGizmo>;
