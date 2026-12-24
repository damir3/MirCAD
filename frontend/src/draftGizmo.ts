import { Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createAngleGizmo } from './angleGizmo';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import { projectSegment, svgEl } from './gizmoSvg';
import { maxDraftAngle, type DraftFrame } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';

export interface DraftGizmoState {
	frame: DraftFrame;
	angle: number;
}

export function createDraftGizmo(
	host: HTMLElement,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	onChange: (angle: number, commit: boolean) => void,
) {
	const svg = svgEl('svg', { class: 'mircad-revolve-gizmo mircad-draft-gizmo', 'aria-hidden': 'true' });
	const hinge = svgEl('line', { class: 'mircad-draft-hinge' });
	svg.append(hinge);
	host.append(svg);
	let state: DraftGizmoState | undefined;
	const dial = createAngleGizmo(svg, host, getCamera, controls, { onChange, onStateChange: sync });

	function sync(): void {
		svg.style.display = state ? '' : 'none';
		if (!state) return dial.update(undefined);
		const { frame, angle } = state;
		const center = new Vector3(...frame.origin);
		const axis = new Vector3(...frame.axis);
		const zero = new Vector3(...frame.radial);
		const camera = getCamera();
		camera.updateMatrixWorld();
		const reach = VIEWPORT_STYLES.gizmos.arc.radiusPx / 2 * worldPerPixelAt(camera, center, host.clientHeight);
		const ends = projectSegment(camera, center.clone().addScaledVector(axis, -reach), center.clone().addScaledVector(axis, reach),
			host.clientWidth, host.clientHeight);
		hinge.style.display = ends ? '' : 'none';
		ends?.forEach(({ x, y }, i) => {
			hinge.setAttribute(`x${i + 1}`, x.toFixed(1));
			hinge.setAttribute(`y${i + 1}`, y.toFixed(1));
		});
		// The arc turns around the hinge from the zero arm on the selected face.
		dial.update({ center, zero, quarter: zero.clone().cross(axis), range: [-90, 90],
			handles: [{ value: angle, min: -maxDraftAngle, max: maxDraftAngle }] });
	}

	return {
		sync,
		setState(next: DraftGizmoState | undefined): void {
			state = next;
			if (!next) dial.update(undefined);
		},
	};
}
