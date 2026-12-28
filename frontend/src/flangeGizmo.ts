import { Vector3, type Scene } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createAngleGizmo } from './angleGizmo';
import { createArrowGizmo, type ArrowControl, type ArrowHandle } from './arrowGizmo';
import type { ViewportCamera } from './camera';
import { svgEl } from './gizmoSvg';
import { maxFlangeAngle, minFlangeAngle, type FlangeFrame } from './modelProtocol';

export interface FlangeGizmoState {
	frame: FlangeFrame;
	/** How much of the length the bend takes. */
	bend: number;
	radius: number;
	length: number;
	angle: number;
	/** The one handle there is, if not both. */
	only?: 'length' | 'angle';
	/** The least and the most of the angle, if not those of a Flange. */
	angles?: readonly [number, number];
}

export type FlangeGizmoChange = { length: number } | { angle: number };

/** The arrow at the end of the wall, in the middle of the sheet, that the wall grows along. */
export function flangeArrow({ frame, bend, radius, length, angle }: FlangeGizmoState): ArrowHandle {
	if (frame.fold) {
		const [origin, direction] = frame.fold.map(point => new Vector3(...point));
		return { origin, direction, value: length, anchor: 'tail', min: 0.1 };
	}
	const out = new Vector3(...frame.out), up = new Vector3(...frame.up);
	const turn = angle * Math.PI / 180;
	const direction = out.clone().multiplyScalar(Math.cos(turn)).addScaledVector(up, Math.sin(turn));
	const outward = out.multiplyScalar(Math.sin(turn)).addScaledVector(up, -Math.cos(turn));
	const origin = new Vector3(...frame.center).addScaledVector(outward, radius + frame.thickness / 2).addScaledVector(direction, -bend);
	return { origin, direction, value: length, anchor: 'tail', min: Math.ceil(bend * 10 + 1e-6) / 10 };
}

/** An arrow for the length of the walls and a dial for their angle, at the edge selected last or at the line of a bend. */
export function createFlangeGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: {
		onChange: (change: FlangeGizmoChange, commit: boolean) => void;
		requestRender: () => void;
	},
): ArrowControl<number> & { setState: (next: FlangeGizmoState | undefined) => void } {
	let state: FlangeGizmoState | undefined;
	const svg = svgEl('svg', { class: 'mircad-arrow-gizmo', 'aria-hidden': 'true' });
	host.append(svg);

	function change(next: FlangeGizmoChange, commit: boolean): void {
		if (!state) return;
		setState({ ...state, ...next });
		callbacks.onChange(next, commit);
		callbacks.requestRender();
	}

	const dial = createAngleGizmo(svg, host, getCamera, controls, {
		onChange: (angle, commit) => change({ angle }, commit),
		onStateChange: sync,
	});
	const { update, pill, ...arrows } = createArrowGizmo(svg, host, scene, getCamera, controls, {
		onChange: (length, commit) => change({ length }, commit),
		requestRender: callbacks.requestRender,
	});

	function syncDial(): void {
		if (!state || state.only === 'length') return dial.update(undefined);
		const { frame, angle, angles: [min, max] = [minFlangeAngle, maxFlangeAngle] } = state;
		dial.update({
			center: new Vector3(...frame.center), zero: new Vector3(...frame.out), quarter: new Vector3(...frame.up),
			range: [0, max], handles: [{ value: angle, min, max }],
		});
		const length = pill();
		if (length) dial.pill()?.keepOff(length);
	}

	function sync(): void {
		arrows.sync();
		syncDial();
	}

	function setState(next: FlangeGizmoState | undefined): void {
		state = next;
		update(state && state.only !== 'angle' ? [flangeArrow(state)] : []);
		syncDial();
	}

	return { ...arrows, sync, setState, isDragging: () => arrows.isDragging() || dial.isDragging() };
}
