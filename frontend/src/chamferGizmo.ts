import { MathUtils, Vector3, type Scene } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createAngleGizmo } from './angleGizmo';
import { createArrowGizmo, type ArrowControl, type ArrowHandle } from './arrowGizmo';
import type { ViewportCamera } from './camera';
import { svgEl } from './gizmoSvg';
import type { ChamferFrame, ChamferParameters } from './modelProtocol';

/** The least distance or radius that an edge can be cut by with an arrow. */
export const MIN_EDGE_DISTANCE = 0.1;
const MIN_ANGLE_DEG = 1;
const ANGLE_MARGIN_DEG = 1;

export interface ChamferGizmoState {
	frame: ChamferFrame;
	parameters: ChamferParameters;
}

interface AngleBasis {
	center: Vector3;
	uDir: Vector3;
	vDir: Vector3;
	maxAngleDeg: number;
}

/** The direction from an edge into the body, midway between its faces. */
export function edgeBisector(frame: ChamferFrame): Vector3 {
	const first = new Vector3(...frame.dir1).normalize();
	const sum = first.clone().add(new Vector3(...frame.dir2).normalize());
	if (sum.lengthSq() > 1e-10) return sum.normalize();
	return first.lengthSq() ? first : new Vector3(0, 0, 1);
}

/** Half of the angle between the faces of an edge, kept off 0° and 90°. */
export function halfWedge(wedge: number): number {
	return MathUtils.clamp(Number.isFinite(wedge) ? wedge / 2 : Math.PI / 4, 1e-3, Math.PI / 2 - 1e-3);
}

function computeAngleBasis(frame: ChamferFrame, flip: boolean): AngleBasis | undefined {
	const center = new Vector3(...frame.origin);
	const primary = new Vector3(...(flip ? frame.dir2 : frame.dir1));
	const secondary = new Vector3(...(flip ? frame.dir1 : frame.dir2));
	if (primary.lengthSq() < 1e-10 || secondary.lengthSq() < 1e-10) return undefined;
	primary.normalize();
	secondary.normalize();

	// At angle 0° the chamfer is parallel to face 1 (-primary); at angle (180° - wedge)
	// it aligns with face 2 (+secondary). This keeps the arc in open space away from
	// the distance arrow (+primary) and aligns the radial line with the bevel slope.
	const uDir = primary.clone().negate();
	const vDir = secondary.clone().addScaledVector(primary, -secondary.dot(primary));
	if (vDir.lengthSq() < 1e-10) return undefined;
	vDir.normalize();

	const wedgeDeg = frame.wedge * 180 / Math.PI;
	const maxAngleDeg = MathUtils.clamp(180 - wedgeDeg, MIN_ANGLE_DEG + ANGLE_MARGIN_DEG + 1, 179);
	return { center, uDir, vDir, maxAngleDeg };
}

const size = (value: number) => Number.isFinite(value) && value > 0 ? value : 0;

function chamferArrows({ frame, parameters }: ChamferGizmoState): ArrowHandle[] {
	const common = { origin: new Vector3(...frame.origin), anchor: 'tip', min: MIN_EDGE_DISTANCE, step: 0.5 } as const;
	const along = (direction: ChamferFrame['dir1']) => new Vector3(...direction).normalize();
	switch (parameters.type) {
		case 'equal_distance':
			return [{ ...common, direction: edgeBisector(frame), value: size(parameters.distance), scale: Math.cos(halfWedge(frame.wedge)) }];
		case 'two_distances':
			return [
				{ ...common, direction: along(frame.dir1), value: size(parameters.distance1), label: 'D1' },
				{ ...common, direction: along(frame.dir2), value: size(parameters.distance2), label: 'D2' },
			];
		case 'distance_angle':
			return [{ ...common, direction: along(parameters.flip ? frame.dir2 : frame.dir1), value: size(parameters.distance) }];
	}
}

function withArrowValue(parameters: ChamferParameters, index: number, value: number): ChamferParameters {
	return parameters.type === 'two_distances'
		? { ...parameters, [index ? 'distance2' : 'distance1']: value }
		: { ...parameters, distance: value };
}

export function createChamferGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: {
		onChange: (parameters: ChamferParameters, commit: boolean) => void;
		requestRender: () => void;
	},
): ArrowControl<number> & { setState: (next: ChamferGizmoState | undefined) => void } {
	let state: ChamferGizmoState | undefined;
	let angleBasis: AngleBasis | undefined;
	const svg = svgEl('svg', { class: 'mircad-arrow-gizmo', 'aria-hidden': 'true' });
	host.append(svg);

	function change(parameters: ChamferParameters, commit: boolean): void {
		if (!state) return;
		setState({ ...state, parameters });
		callbacks.onChange(parameters, commit);
	}

	const dial = createAngleGizmo(svg, host, getCamera, controls, {
		onChange: (angle, commit) => {
			if (state?.parameters.type !== 'distance_angle') return;
			change({ ...state.parameters, angle }, commit);
			callbacks.requestRender();
		},
		onStateChange: sync,
	});
	const { update, pill, ...arrows } = createArrowGizmo(svg, host, scene, getCamera, controls, {
		onChange: (value, commit, index) => {
			if (state) change(withArrowValue(state.parameters, index, value), commit);
		},
		requestRender: callbacks.requestRender,
	});

	function syncDial(): void {
		const parameters = state?.parameters;
		if (parameters?.type !== 'distance_angle' || !angleBasis) {
			dial.update(undefined);
			return;
		}
		const { center, uDir, vDir, maxAngleDeg } = angleBasis;
		dial.update({
			center,
			zero: uDir,
			quarter: vDir,
			range: [0, maxAngleDeg],
			handles: [{
				value: Number.isFinite(parameters.angle) ? MathUtils.clamp(parameters.angle, 0, maxAngleDeg) : 45,
				min: MIN_ANGLE_DEG,
				max: maxAngleDeg - ANGLE_MARGIN_DEG,
			}],
		});
		const distance = pill();
		if (distance) dial.pill()?.keepOff(distance);
	}

	function sync(): void {
		arrows.sync();
		syncDial();
	}

	function setState(next: ChamferGizmoState | undefined): void {
		state = next;
		angleBasis = state?.parameters.type === 'distance_angle' ? computeAngleBasis(state.frame, state.parameters.flip) : undefined;
		update(state ? chamferArrows(state) : []);
		syncDial();
	}

	return { ...arrows, sync, setState, isDragging: () => arrows.isDragging() || dial.isDragging() };
}
