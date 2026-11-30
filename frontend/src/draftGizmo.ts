import { MathUtils, Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import { maxDraftAngle, type DraftFrame } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';

const RADIUS_PX = VIEWPORT_STYLES.gizmos.arc.draftRadiusPx;

export interface DraftGizmoState {
	frame: DraftFrame;
	angle: number;
}

function element<K extends keyof SVGElementTagNameMap>(tag: K, className?: string): SVGElementTagNameMap[K] {
	const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
	if (className) node.setAttribute('class', className);
	return node;
}

export function createDraftGizmo(
	host: HTMLElement,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	onChange: (angle: number, commit: boolean) => void,
) {
	const svg = element('svg', 'mircad-revolve-gizmo mircad-draft-gizmo');
	svg.setAttribute('aria-hidden', 'true');
	const axis = element('line', 'mircad-draft-hinge');
	const track = element('path', 'mircad-taper-track');
	const sweep = element('path', 'mircad-taper-sweep');
	const zero = element('line', 'mircad-revolve-zero');
	const arm = element('line', 'mircad-taper-radial');
	const center = element('circle', 'mircad-revolve-center');
	const handle = element('circle', 'mircad-taper-handle');
	const hit = element('circle', 'mircad-taper-handle-hit');
	const pill = element('g', 'mircad-gizmo-pill');
	const background = element('rect');
	const text = element('text');
	center.setAttribute('r', String(VIEWPORT_STYLES.gizmos.arc.centerDotRadiusPx));
	handle.setAttribute('r', String(VIEWPORT_STYLES.gizmos.arc.handleRadiusPx));
	hit.setAttribute('r', '15');
	background.setAttribute('rx', '4');
	text.setAttribute('text-anchor', 'middle');
	text.setAttribute('dominant-baseline', 'central');
	pill.append(background, text);
	svg.append(axis, track, sweep, zero, arm, center, handle, pill, hit);
	svg.style.display = 'none';
	host.append(svg);

	let state: DraftGizmoState | undefined;
	let drag: { id: number; pointer: Vector2; angle: number; raw?: number; tangent: Vector2 } | undefined;
	const hinge = new Vector3();
	const direction = new Vector3();
	const radial = new Vector3();
	const positive = new Vector3();
	const raycaster = new Raycaster();
	const anchor = new Vector3();
	const point = new Vector3();
	let radius = 0;

	function project(position: Vector3): Vector2 {
		const p = point.copy(position).project(getCamera());
		return new Vector2((p.x + 1) * host.clientWidth / 2, (1 - p.y) * host.clientHeight / 2);
	}

	function atAngle(angle: number, distance = radius): Vector2 {
		const radians = MathUtils.degToRad(angle);
		return project(anchor.copy(hinge)
			.addScaledVector(radial, distance * Math.cos(radians))
			.addScaledVector(positive, distance * Math.sin(radians)));
	}

	function line(node: SVGLineElement, from: Vector2, to: Vector2): void {
		node.setAttribute('x1', String(from.x));
		node.setAttribute('y1', String(from.y));
		node.setAttribute('x2', String(to.x));
		node.setAttribute('y2', String(to.y));
	}

	function arc(from: number, to: number): string {
		const steps = Math.max(1, Math.ceil(Math.abs(to - from) / 5));
		return Array.from({ length: steps + 1 }, (_, i) => {
			const p = atAngle(MathUtils.lerp(from, to, i / steps));
			return `${i ? 'L' : 'M'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
		}).join(' ');
	}

	function sync(): void {
		if (!state || !host.clientWidth || !host.clientHeight) {
			svg.style.display = 'none';
			return;
		}
		const camera = getCamera();
		camera.updateMatrixWorld();
		hinge.set(...state.frame.origin);
		const depth = point.copy(hinge).applyMatrix4(camera.matrixWorldInverse).z;
		if (-depth < camera.near || -depth > camera.far) {
			svg.style.display = 'none';
			return;
		}
		direction.set(...state.frame.axis);
		radial.set(...state.frame.radial);
		// The arc turns around the hinge from the zero arm on the selected face.
		positive.crossVectors(radial, direction);
		radius = RADIUS_PX * worldPerPixelAt(camera, hinge, host.clientHeight);
		const pivot = project(hinge), tip = atAngle(state.angle);
		line(axis, project(anchor.copy(hinge).addScaledVector(direction, -radius * 0.55)),
			project(anchor.copy(hinge).addScaledVector(direction, radius * 0.55)));
		line(zero, pivot, atAngle(0));
		line(arm, pivot, tip);
		track.setAttribute('d', arc(-maxDraftAngle, maxDraftAngle));
		sweep.setAttribute('d', state.angle === 0 ? '' : arc(0, state.angle));
		for (const [node, p] of [[center, pivot], [handle, tip], [hit, tip]] as const) {
			node.setAttribute('cx', String(p.x));
			node.setAttribute('cy', String(p.y));
		}
		handle.classList.toggle('active', drag !== undefined);
		const label = `${Math.round(state.angle * 100) / 100}°`;
		const caption = atAngle(state.angle, radius * 1.37);
		const width = Math.max(30, label.length * 8 + 12);
		background.setAttribute('width', String(width));
		background.setAttribute('height', '22');
		background.setAttribute('x', String(caption.x - width / 2));
		background.setAttribute('y', String(caption.y - 11));
		text.setAttribute('x', String(caption.x));
		text.setAttribute('y', String(caption.y));
		text.textContent = label;
		svg.style.display = '';
	}

	function rayAngle(event: PointerEvent): number | undefined {
		const rect = host.getBoundingClientRect();
		const mouse = new Vector2((event.clientX - rect.left) * 2 / rect.width - 1, 1 - (event.clientY - rect.top) * 2 / rect.height);
		raycaster.setFromCamera(mouse, getCamera());
		const ray = raycaster.ray;
		const denom = direction.dot(ray.direction);
		if (Math.abs(denom) < 0.08) return;
		const t = anchor.copy(hinge).sub(ray.origin).dot(direction) / denom;
		if (t < 0) return;
		const offset = ray.at(t, anchor).sub(hinge);
		if (offset.lengthSq() < (radius * 0.12) ** 2) return;
		return MathUtils.radToDeg(Math.atan2(offset.dot(positive), offset.dot(radial)));
	}

	hit.addEventListener('pointerdown', event => {
		if (!event.isPrimary || event.button !== 0 || !state) return;
		event.preventDefault();
		event.stopPropagation();
		const tangent = atAngle(state.angle + 1).sub(atAngle(state.angle - 1));
		if (tangent.lengthSq() < 0.02) tangent.set(0, -1);
		drag = { id: event.pointerId, pointer: new Vector2(event.clientX, event.clientY), angle: state.angle,
			raw: rayAngle(event), tangent: tangent.normalize() };
		controls.enabled = false;
		hit.setPointerCapture(event.pointerId);
		sync();
	});
	hit.addEventListener('pointermove', event => {
		if (!drag || drag.id !== event.pointerId || !state) return;
		const raw = drag.raw === undefined ? undefined : rayAngle(event);
		const delta = raw !== undefined && drag.raw !== undefined
			? MathUtils.euclideanModulo(raw - drag.raw + 180, 360) - 180
			: new Vector2(event.clientX, event.clientY).sub(drag.pointer).dot(drag.tangent) * 180 / (Math.PI * RADIUS_PX);
		const step = event.shiftKey ? 0.1 : 0.5;
		const rounded = Math.round((drag.angle + delta) / step) * step;
		const angle = Number(MathUtils.clamp(rounded, -maxDraftAngle, maxDraftAngle).toFixed(1));
		if (angle !== state.angle) onChange(angle, false);
	});
	function finish(event: PointerEvent): void {
		if (drag?.id !== event.pointerId) return;
		drag = undefined;
		controls.enabled = true;
		if (state) onChange(state.angle, true);
		sync();
	}
	hit.addEventListener('pointerup', finish);
	hit.addEventListener('pointercancel', finish);
	hit.addEventListener('lostpointercapture', finish);

	return {
		sync,
		setState(next: DraftGizmoState | undefined): void {
			state = next;
			if (!next && drag) {
				const { id } = drag;
				drag = undefined;
				controls.enabled = true;
				if (hit.hasPointerCapture(id)) hit.releasePointerCapture(id);
			}
		},
	};
}
