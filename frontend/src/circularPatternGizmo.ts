import { Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import type { CircularDistribution, Operation, Point3 } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';

const SVG_NS = 'http://www.w3.org/2000/svg';
const RADIUS_PX = VIEWPORT_STYLES.gizmos.arc.revolveRadiusPx;
const SNAP_STEP_DEG = 15;
const SNAP_THRESHOLD_DEG = 3.5;
const ARC_STEP_DEG = 5;
const TICK_ANGLES = [
	0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180,
	195, 210, 225, 240, 255, 270, 285, 300, 315, 330, 345,
] as const;

export interface CircularPatternGizmoState {
	axisOrigin: Point3;
	axisDirection: Point3;
	anchor: Point3;
	distribution: CircularDistribution;
	totalAngle: number;
	operation: Operation;
}

interface CircleBasis {
	center: Vector3;
	axisDir: Vector3;
	uDir: Vector3;
	vDir: Vector3;
}

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
	const node = document.createElementNS(SVG_NS, tag);
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	return node;
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, v));
}

function roundDeg(deg: number): number {
	return Math.round(deg * 10) / 10;
}

function formatAngle(deg: number): string {
	const rounded = roundDeg(deg);
	return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}°`;
}

function computeBasis(origin: Point3, direction: Point3, anchor: Point3): CircleBasis | undefined {
	const axisOrigin = new Vector3(...origin);
	const axisDir = new Vector3(...direction);
	if (axisDir.lengthSq() < 1e-12) return;
	axisDir.normalize();
	const anchorVec = new Vector3(...anchor);
	const proj = anchorVec.clone().sub(axisOrigin).dot(axisDir);
	const center = axisOrigin.clone().addScaledVector(axisDir, proj);
	const radial = anchorVec.clone().sub(center);
	let uDir: Vector3;
	if (radial.lengthSq() > 1e-8) {
		uDir = radial.normalize();
	} else {
		const ref = Math.abs(axisDir.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
		uDir = new Vector3().crossVectors(ref, axisDir).normalize();
	}
	const vDir = new Vector3().crossVectors(axisDir, uDir).normalize();
	return { center, axisDir, uDir, vDir };
}

export function createCircularPatternGizmo(
	host: HTMLElement,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	onAngleChange: (angle: number, commit: boolean) => void,
) {
	const svg = el('svg', { class: 'mircad-revolve-gizmo', 'aria-hidden': 'true' });
	svg.style.display = 'none';
	const root = el('g');
	const trackPath = el('path', { class: 'mircad-taper-track' });
	const zeroLine = el('line', { class: 'mircad-taper-zero' });
	const sweepPath = el('path', { class: 'mircad-taper-sweep' });
	const ticksGroup = el('g');
	const centerDot = el('circle', { class: 'mircad-revolve-center', r: String(VIEWPORT_STYLES.gizmos.arc.centerDotRadiusPx) });
	const radialLine = el('line', { class: 'mircad-taper-radial' });
	const handleHit = el('circle', { class: 'mircad-taper-handle-hit', r: '14' });
	const handleDot = el('circle', { class: 'mircad-taper-handle', r: String(VIEWPORT_STYLES.gizmos.arc.handleRadiusPx) });
	const pillGroup = el('g', { class: 'mircad-gizmo-pill' });
	const pillBg = el('rect', { rx: '5', ry: '5' });
	const pillText = el('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
	pillGroup.append(pillBg, pillText);

	const ticks = TICK_ANGLES.map(deg => {
		const major = deg % 90 === 0;
		const medium = !major && deg % 45 === 0;
		const line = el('line', { class: `mircad-taper-tick${major ? ' major' : medium ? ' medium' : ''}` });
		ticksGroup.append(line);
		return { deg, major, medium, line };
	});

	root.append(trackPath, zeroLine, ticksGroup, sweepPath, radialLine, centerDot, handleHit, handleDot, pillGroup);
	svg.append(root);
	host.append(svg);

	let state: CircularPatternGizmoState | undefined;
	let basis: CircleBasis | undefined;
	let currentRadius3D = 1;
	let hovered = false;
	let drag: {
		pointerId: number;
		lastRawDeg: number;
		unwrappedDeg: number;
		snapped: boolean;
		lastCommitted: number;
	} | undefined;

	const raycaster = new Raycaster();
	const tempVec = new Vector3();

	function project3D(point: Vector3, width: number, height: number): { x: number; y: number } | undefined {
		const p = tempVec.copy(point).project(getCamera());
		if (p.z < -1 || p.z > 1) return;
		return { x: (p.x + 1) * width * 0.5, y: (1 - p.y) * height * 0.5 };
	}

	function circlePoint(deg: number, radius: number, out = new Vector3()): Vector3 {
		const rad = (deg * Math.PI) / 180;
		return out.copy(basis!.center)
			.addScaledVector(basis!.uDir, Math.cos(rad) * radius)
			.addScaledVector(basis!.vDir, Math.sin(rad) * radius);
	}

	function arcPathD(startDeg: number, endDeg: number, radius: number, width: number, height: number): string {
		const span = endDeg - startDeg;
		const steps = Math.max(2, Math.ceil(Math.abs(span) / ARC_STEP_DEG));
		const pt = new Vector3();
		const parts: string[] = [];
		for (let i = 0; i <= steps; i++) {
			const deg = startDeg + (span * i) / steps;
			const screen = project3D(circlePoint(deg, radius, pt), width, height);
			if (!screen) continue;
			parts.push(`${parts.length ? 'L' : 'M'}${screen.x.toFixed(1)},${screen.y.toFixed(1)}`);
		}
		return parts.join(' ');
	}

	function rayAngle(event: PointerEvent): number | undefined {
		if (!basis) return;
		const rect = host.getBoundingClientRect();
		if (!rect.width || !rect.height) return;
		const ndc = new Vector2(
			((event.clientX - rect.left) / rect.width) * 2 - 1,
			1 - ((event.clientY - rect.top) / rect.height) * 2,
		);
		const camera = getCamera();
		camera.updateMatrixWorld();
		raycaster.setFromCamera(ndc, camera);
		const denom = raycaster.ray.direction.dot(basis.axisDir);
		if (Math.abs(denom) < 0.06) return;
		const t = tempVec.copy(basis.center).sub(raycaster.ray.origin).dot(basis.axisDir) / denom;
		if (t <= 0) return;
		const local = tempVec.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, t).sub(basis.center);
		const x = local.dot(basis.uDir);
		const y = local.dot(basis.vDir);
		if (x * x + y * y < (currentRadius3D * 0.05) ** 2) return;
		return (Math.atan2(y, x) * 180) / Math.PI;
	}

	function handleAngleDeg(): number {
		if (!state) return 0;
		return state.distribution === 'symmetric' ? state.totalAngle * 0.5 : state.totalAngle;
	}

	function sync(): void {
		if (!state || !basis || state.distribution === 'full') {
			svg.style.display = 'none';
			return;
		}
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) {
			svg.style.display = 'none';
			return;
		}
		const camera = getCamera();
		camera.updateMatrixWorld();
		const centerScreen = project3D(basis.center, width, height);
		if (!centerScreen) {
			svg.style.display = 'none';
			return;
		}
		const wpp = worldPerPixelAt(camera, basis.center, height);
		currentRadius3D = Math.max(1e-4, RADIUS_PX * wpp);

		trackPath.setAttribute('d', `${arcPathD(0, 360, currentRadius3D, width, height)} Z`);
		centerDot.setAttribute('cx', centerScreen.x.toFixed(1));
		centerDot.setAttribute('cy', centerScreen.y.toFixed(1));

		const ptA = new Vector3();
		const ptB = new Vector3();
		const zeroEnd = project3D(circlePoint(0, currentRadius3D, ptA), width, height);
		if (zeroEnd) {
			zeroLine.setAttribute('x1', centerScreen.x.toFixed(1));
			zeroLine.setAttribute('y1', centerScreen.y.toFixed(1));
			zeroLine.setAttribute('x2', zeroEnd.x.toFixed(1));
			zeroLine.setAttribute('y2', zeroEnd.y.toFixed(1));
			zeroLine.style.display = '';
		} else {
			zeroLine.style.display = 'none';
		}

		const startDeg = state.distribution === 'symmetric' ? -state.totalAngle * 0.5 : 0;
		const endDeg = state.distribution === 'symmetric' ? state.totalAngle * 0.5 : state.totalAngle;
		sweepPath.setAttribute('d', Math.abs(endDeg - startDeg) > 1e-3 ? arcPathD(startDeg, endDeg, currentRadius3D, width, height) : '');

		const hDeg = handleAngleDeg();
		const activeNorm = ((hDeg % 360) + 360) % 360;
		for (const tick of ticks) {
			const inner = currentRadius3D * (tick.major ? 0.87 : tick.medium ? 0.91 : 0.94);
			const outer = currentRadius3D * (tick.major ? 1.07 : tick.medium ? 1.04 : 1.02);
			const a = project3D(circlePoint(tick.deg, inner, ptA), width, height);
			const b = project3D(circlePoint(tick.deg, outer, ptB), width, height);
			if (a && b) {
				tick.line.setAttribute('x1', a.x.toFixed(1));
				tick.line.setAttribute('y1', a.y.toFixed(1));
				tick.line.setAttribute('x2', b.x.toFixed(1));
				tick.line.setAttribute('y2', b.y.toFixed(1));
				const near = Math.min(Math.abs(tick.deg - activeNorm), 360 - Math.abs(tick.deg - activeNorm)) < 0.6;
				tick.line.classList.toggle('active', near);
				tick.line.style.display = '';
			} else {
				tick.line.style.display = 'none';
			}
		}

		const handleScreen = project3D(circlePoint(hDeg, currentRadius3D, ptA), width, height);
		if (handleScreen) {
			radialLine.setAttribute('x1', centerScreen.x.toFixed(1));
			radialLine.setAttribute('y1', centerScreen.y.toFixed(1));
			radialLine.setAttribute('x2', handleScreen.x.toFixed(1));
			radialLine.setAttribute('y2', handleScreen.y.toFixed(1));
			handleHit.setAttribute('cx', handleScreen.x.toFixed(1));
			handleHit.setAttribute('cy', handleScreen.y.toFixed(1));
			handleDot.setAttribute('cx', handleScreen.x.toFixed(1));
			handleDot.setAttribute('cy', handleScreen.y.toFixed(1));
			const active = Boolean(drag) || hovered;
			handleDot.setAttribute('r', String(active ? VIEWPORT_STYLES.gizmos.arc.activeHandleRadiusPx : VIEWPORT_STYLES.gizmos.arc.handleRadiusPx));
			handleDot.classList.toggle('active', active);
			handleDot.classList.toggle('snapped', Boolean(drag?.snapped));

			const label = formatAngle(state.totalAngle);
			pillText.textContent = label;
			const pillW = Math.max(40, label.length * 7.2 + 12);
			const pillH = 22;
			const dx = handleScreen.x - centerScreen.x;
			const dy = handleScreen.y - centerScreen.y;
			const len = Math.hypot(dx, dy) || 1;
			const px = clamp(handleScreen.x + (dx / len) * 28, pillW / 2 + 6, width - pillW / 2 - 6);
			const py = clamp(handleScreen.y + (dy / len) * 28, pillH / 2 + 6, height - pillH / 2 - 6);
			pillBg.setAttribute('x', (px - pillW / 2).toFixed(1));
			pillBg.setAttribute('y', (py - pillH / 2).toFixed(1));
			pillBg.setAttribute('width', pillW.toFixed(1));
			pillBg.setAttribute('height', pillH.toFixed(1));
			pillText.setAttribute('x', px.toFixed(1));
			pillText.setAttribute('y', py.toFixed(1));
			radialLine.style.display = '';
			handleHit.style.display = '';
			handleDot.style.display = '';
			pillGroup.style.display = '';
		} else {
			radialLine.style.display = 'none';
			handleHit.style.display = 'none';
			handleDot.style.display = 'none';
			pillGroup.style.display = 'none';
		}

		svg.classList.toggle('is-cut', state.operation === 'cut');
		svg.classList.toggle('is-intersect', state.operation === 'intersect');
		svg.style.display = '';
	}

	function cancelDrag(): void {
		if (!drag) return;
		if (handleHit.hasPointerCapture(drag.pointerId)) handleHit.releasePointerCapture(drag.pointerId);
		drag = undefined;
		controls.enabled = true;
	}

	handleHit.addEventListener('pointerenter', () => {
		hovered = true;
		sync();
	});
	handleHit.addEventListener('pointerleave', () => {
		hovered = false;
		sync();
	});
	handleHit.addEventListener('pointerdown', event => {
		if (!state || !basis || state.distribution === 'full' || !event.isPrimary || event.button !== 0) return;
		event.stopPropagation();
		event.preventDefault();
		const initialHandle = handleAngleDeg();
		const raw = rayAngle(event) ?? initialHandle;
		drag = {
			pointerId: event.pointerId,
			lastRawDeg: raw,
			unwrappedDeg: initialHandle,
			snapped: false,
			lastCommitted: state.totalAngle,
		};
		controls.enabled = false;
		handleHit.setPointerCapture(event.pointerId);
		sync();
	});
	handleHit.addEventListener('pointermove', event => {
		if (!drag || !state || drag.pointerId !== event.pointerId) return;
		event.stopPropagation();
		const raw = rayAngle(event);
		if (raw === undefined) return;
		let delta = raw - drag.lastRawDeg;
		while (delta > 180) delta -= 360;
		while (delta < -180) delta += 360;
		drag.lastRawDeg = raw;
		const limit = state.distribution === 'symmetric' ? 180 : 360;
		drag.unwrappedDeg = clamp(drag.unwrappedDeg + delta, -limit, limit);
		let total = state.distribution === 'symmetric' ? drag.unwrappedDeg * 2 : drag.unwrappedDeg;
		let snapped = false;
		if (!event.altKey) {
			const nearest = Math.round(total / SNAP_STEP_DEG) * SNAP_STEP_DEG;
			if (Math.abs(total - nearest) <= SNAP_THRESHOLD_DEG) {
				total = nearest;
				snapped = true;
			}
		}
		total = clamp(roundDeg(total), -360, 360);
		if (Math.abs(total) < 1) total = total < 0 ? -1 : 1;
		drag.snapped = snapped;
		if (total !== drag.lastCommitted) {
			drag.lastCommitted = total;
			state = { ...state, totalAngle: total };
			onAngleChange(total, false);
		}
		sync();
	});
	const finishDrag = (event: PointerEvent) => {
		if (!drag || drag.pointerId !== event.pointerId) return;
		event.stopPropagation();
		const finalAngle = drag.lastCommitted;
		cancelDrag();
		onAngleChange(finalAngle, true);
		sync();
	};
	handleHit.addEventListener('pointerup', finishDrag);
	handleHit.addEventListener('pointercancel', finishDrag);

	function setState(next: CircularPatternGizmoState | undefined): void {
		if (!next || next.distribution === 'full') {
			cancelDrag();
			state = undefined;
			basis = undefined;
			svg.style.display = 'none';
			return;
		}
		state = { ...next };
		basis = computeBasis(next.axisOrigin, next.axisDirection, next.anchor);
		if (!basis) cancelDrag();
		sync();
	}

	return {
		setState,
		sync,
		isDragging: () => Boolean(drag),
		center: () => basis?.center.toArray(),
	};
}
