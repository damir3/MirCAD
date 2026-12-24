import { MathUtils, Vector3, type Scene } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createAngleGizmo } from './angleGizmo';
import { createArrowGizmo, type ArrowControl, type ArrowHandle } from './arrowGizmo';
import type { ViewportCamera } from './camera';
import { svgEl } from './gizmoSvg';
import type { Point3 } from './modelProtocol';

const MAX_ANGLE_DEG = 89;
const MIN_HEIGHT = 0.1;

export type CoilGizmoKey = 'diameter' | 'height' | 'coilAngle';

export interface CoilGizmoState {
	/** The middle of the coil's base, and the axes of the plane it stands on. */
	origin: Point3;
	x: Point3;
	y: Point3;
	/** The coil goes down from its plane. */
	reverse: boolean;
	diameter: number;
	/** From the first turn to the last, along the axis; a flat spiral has none, and no angle. */
	rise: number | undefined;
	angle: number;
	/** How far the section reaches towards the axis from its middle. */
	reach: number;
}

/** The nearest tenth inside a limit that a value may not reach. */
const above = (limit: number) => (Math.floor(limit * 10 + 1e-6) + 1) / 10;
const below = (limit: number) => (Math.ceil(limit * 10 - 1e-6) - 1) / 10;

/** Arrows for the diameter and the height of a coil, and a dial at its end that leans its side. */
export function createCoilGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: {
		onChange: (key: CoilGizmoKey, value: number) => void;
		requestRender: () => void;
	},
): ArrowControl<number> & { setState: (next: CoilGizmoState | undefined) => void } {
	const svg = svgEl('svg', { class: 'mircad-arrow-gizmo', 'aria-hidden': 'true' });
	host.append(svg);
	let state: CoilGizmoState | undefined;

	const dial = createAngleGizmo(svg, host, getCamera, controls, {
		onChange: angle => {
			change('coilAngle', angle);
			callbacks.requestRender();
		},
		onStateChange: sync,
	});
	const { update, pill, ...arrows } = createArrowGizmo(svg, host, scene, getCamera, controls, {
		onChange: (value, _commit, index) => change(index ? 'height' : 'diameter', value),
		requestRender: callbacks.requestRender,
	});

	function change(key: CoilGizmoKey, value: number): void {
		if (!state) return;
		const field = { diameter: 'diameter', height: 'rise', coilAngle: 'angle' } as const;
		if (state[field[key]] === value) return;
		setState({ ...state, [field[key]]: value });
		callbacks.onChange(key, value);
	}

	/** The side of the coil that the viewer sees in profile, away from the arrows that move it. */
	function sideOf(x: Vector3, y: Vector3, normal: Vector3): Vector3 {
		const side = new Vector3(1, 0, 0).applyQuaternion(getCamera().quaternion);
		side.addScaledVector(normal, -side.dot(normal));
		// The axis can lie across the view, and then any side will do.
		if (side.lengthSq() < 1e-6) side.copy(x);
		side.normalize();
		return side.dot(x) + side.dot(y) > 1e-6 ? side.negate() : side;
	}

	function sync(): void {
		if (!state) {
			update([]);
			dial.update(undefined);
			return;
		}
		const { diameter, angle, reach } = state;
		const rise = state.rise ?? 0;
		const origin = new Vector3(...state.origin), x = new Vector3(...state.x), y = new Vector3(...state.y);
		const normal = x.clone().cross(y).normalize();
		const up = state.reverse ? normal.clone().negate() : normal;
		// A coil that narrows has to end before its axis.
		const room = Math.max(0, diameter / 2 - reach);
		const slope = rise ? Math.tan(MathUtils.degToRad(Math.max(0, -angle))) : 0;
		const across: ArrowHandle = {
			origin, direction: sideOf(x, y, normal), value: diameter, scale: 0.5, anchor: 'tail', label: 'Ø',
			min: above(2 * (reach + rise * slope)),
		};
		if (!rise) {
			update([across]);
			dial.update(undefined);
			return;
		}
		update([across, {
			origin, direction: up, value: rise, anchor: 'tail', label: 'Height',
			min: MIN_HEIGHT, max: slope > 0 ? Math.max(MIN_HEIGHT, below(room / slope)) : undefined,
		}]);
		// As in Extrude, the dial faces the viewer at the end of the height, and positive angles lean right.
		const camera = getCamera();
		camera.updateMatrixWorld();
		const end = origin.clone().addScaledVector(up, rise);
		const way = end.clone().project(camera).y < origin.clone().project(camera).y ? -1 : 1;
		dial.update({
			center: end,
			zero: new Vector3(0, way, 0).applyQuaternion(camera.quaternion),
			quarter: new Vector3(1, 0, 0).applyQuaternion(camera.quaternion),
			range: [-90, 90],
			handles: [{ value: angle, min: Math.max(-MAX_ANGLE_DEG, -MathUtils.radToDeg(Math.atan2(room, rise)) + 0.01), max: MAX_ANGLE_DEG }],
		});
		for (const index of [0, 1]) {
			const distance = pill(index);
			if (distance) dial.pill()?.keepOff(distance);
		}
	}

	function setState(next: CoilGizmoState | undefined): void {
		state = next;
		sync();
	}

	return { ...arrows, sync, setState, isDragging: () => arrows.isDragging() || dial.isDragging() };
}
