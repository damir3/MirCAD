import { Vector3, type Scene } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createArrowGizmo, type ArrowControl } from './arrowGizmo';
import type { ViewportCamera } from './camera';
import { svgEl } from './gizmoSvg';
import type { PullFrame } from './modelProtocol';

export interface PullGizmoState {
	frame: PullFrame;
	distance: number;
	/** How far the frame has moved with the distance already. */
	frameDistance?: number;
}

/** An arrow along a face's normal, which turns over when the distance is negative. */
export function createPullGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: {
		onChange: (distance: number, commit: boolean) => void;
		requestRender: () => void;
	},
	options?: { min: number; max: number; step?: number },
): ArrowControl<number> & { setState: (next: PullGizmoState | undefined) => void } {
	const svg = svgEl('svg', { class: 'mircad-arrow-gizmo', 'aria-hidden': 'true' });
	host.append(svg);
	let state: PullGizmoState | undefined;
	const { update, pill: _pill, ...control } = createArrowGizmo(svg, host, scene, getCamera, controls, {
		onChange: (distance, commit) => {
			if (!state) return;
			setState({ ...state, distance });
			callbacks.onChange(distance, commit);
		},
		requestRender: callbacks.requestRender,
	});

	function setState(next: PullGizmoState | undefined): void {
		state = next;
		const direction = state && new Vector3(...state.frame.normal).normalize();
		update(state && direction?.lengthSq() ? [{
			...options,
			origin: new Vector3(...state.frame.origin).addScaledVector(direction, -(state.frameDistance ?? 0)),
			direction,
			value: Number.isFinite(state.distance) ? state.distance : 0,
			anchor: 'tail',
			flips: true,
		}] : []);
	}

	return { ...control, setState };
}
