import { Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createAngleGizmo } from './angleGizmo';
import type { ViewportCamera } from './camera';
import { svgEl } from './gizmoSvg';
import type { CircularDistribution, Operation, Point3 } from './modelProtocol';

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
	zero: Vector3;
	quarter: Vector3;
}

function computeBasis(origin: Point3, direction: Point3, anchor: Point3): CircleBasis | undefined {
	const axis = new Vector3(...direction);
	if (axis.lengthSq() < 1e-12) return;
	axis.normalize();
	const center = new Vector3(...origin);
	const zero = new Vector3(...anchor).sub(center);
	const height = zero.dot(axis);
	center.addScaledVector(axis, height);
	zero.addScaledVector(axis, -height);
	if (zero.lengthSq() <= 1e-8) zero.crossVectors(Math.abs(axis.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0), axis);
	zero.normalize();
	return { center, zero, quarter: axis.cross(zero).normalize() };
}

export function createCircularPatternGizmo(
	host: HTMLElement,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	onAngleChange: (angle: number, commit: boolean) => void,
) {
	const svg = svgEl('svg', { class: 'mircad-revolve-gizmo', 'aria-hidden': 'true' });
	host.append(svg);
	let state: CircularPatternGizmoState | undefined;
	let basis: CircleBasis | undefined;
	const dial = createAngleGizmo(svg, host, getCamera, controls, {
		onChange: (totalAngle, commit) => {
			if (!state) return;
			state = { ...state, totalAngle };
			sync();
			onAngleChange(totalAngle, commit);
		},
		onStateChange: sync,
	});

	function sync(): void {
		if (!state || !basis) return dial.update(undefined);
		const { totalAngle, distribution, operation } = state;
		const symmetric = distribution === 'symmetric';
		svg.classList.toggle('is-cut', operation === 'cut');
		svg.classList.toggle('is-intersect', operation === 'intersect');
		dial.update({
			...basis,
			handles: [{ value: totalAngle, min: -360, max: 360, nonZero: true, turn: symmetric ? 0.5 : 1 }],
			sweep: symmetric ? [-totalAngle / 2, totalAngle / 2] : undefined,
		});
	}

	function setState(next: CircularPatternGizmoState | undefined): void {
		state = next && next.distribution !== 'full' ? { ...next } : undefined;
		basis = state && computeBasis(state.axisOrigin, state.axisDirection, state.anchor);
		sync();
	}

	return {
		setState,
		sync,
		isDragging: dial.isDragging,
		center: () => basis?.center.toArray(),
	};
}
