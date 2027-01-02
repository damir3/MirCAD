import { Euler, Matrix4, Plane, Quaternion, type Ray, Vector3 } from 'three';
import {
	chainLimits, clampDof, frameMatrix, poseMatrix, matrixPose,
	type Assembly, type Dof, type DofRef, type Joint, type JointAxis, type Pose, type Vec3,
} from './assembly';
import { beginArmDrag, beginCylinderDrag } from './assemblyArmDrag';
import { freeDofs } from './assemblyMotion';
import { findCylinders, type Cylinder } from './assemblyCylinders';
import { beginLoopDrag } from './assemblyLoopDrag';
import type { AssemblySolution, FrameResolver } from './assemblySolver';

export type DragMode = 'rotate' | 'slide' | 'plane' | 'ball' | 'free' | 'reach';

export interface DragView {
	/** Unit vectors of the camera's right and up directions, in assembly coordinates. */
	right: Vec3;
	up: Vec3;
	/** Pointer movement since the drag began, in pixels, y down. */
	pixels: [number, number];
}

export interface DragResult {
	/** New values of the dragged joint. */
	joint?: { id: number; values: Joint['values'] };
	/** Independent pivots moved together by dragging an arm. */
	chain?: { values: Map<number, Joint['values']>; heads: DofRef[] };
	/** Joints of closed loops moved together, the degrees of freedom that place them, and how far the grabbed point went and its component turned. */
	loop?: { values: Map<number, Joint['values']>; heads: DofRef[]; moved: Vec3; turned: Vec3 };
	/** Whether it is still on its way to the pointer: ask again on the next frame. */
	more?: boolean;
	/** A free root's new pose. */
	pose?: { id: number; pose: Pose };
}

export interface ComponentDrag {
	mode: DragMode;
	joint?: number;
	/** The degrees of freedom the drag changes. */
	dofs: Dof[];
	/** With `budget`, in ms, a mechanism that takes longer to solve or would leap goes only part of the way. */
	update(ray: Ray, view: DragView, budget?: number): DragResult;
}

const degrees = 180 / Math.PI;
const axisIndex: Record<JointAxis, number> = { x: 0, y: 1, z: 2 };

function column(matrix: Matrix4, index: number): Vector3 {
	return new Vector3().setFromMatrixColumn(matrix, index).normalize();
}

/**
 * The joint that moves a component when it is dragged: the nearest one towards its root with a
 * degree of freedom that moves, freely or by moving what drives it through motion links.
 */
export function dragTarget(
	assembly: Pick<Assembly, 'occurrences' | 'joints' | 'rigidGroups' | 'motionLinks'>, solution: AssemblySolution, occurrence: number,
	frame?: FrameResolver, alt = false,
): { joint: Joint; forward: boolean; dofs: Dof[]; cylinder?: Cylinder } | { root: number } | undefined {
	// Both halves of a cylinder hang on their pins, so the slide can be outside the tree path to the root.
	const { list, body } = findCylinders(assembly, solution, frame);
	const half = body(occurrence);
	for (const cylinder of list) {
		const { slider, near, far } = cylinder, dof: Dof = `t${slider.axis}`;
		if (half !== near && half !== far) continue;
		if (slider.passive || freeDofs(slider, assembly.motionLinks).includes(dof)) return { joint: slider, forward: true, dofs: [dof], cylinder };
	}
	let current = occurrence;
	for (let steps = 0; steps <= assembly.occurrences.length; steps++) {
		const step = solution.via.get(current);
		if (!step) {
			// Repositioning a free group is deliberate. Ordinary drags only exercise joints.
			if (alt && assembly.occurrences.some(entry => entry.id === current && !entry.grounded)) return { root: current };
			return;
		}
		const joint = step.joint === undefined ? undefined : assembly.joints.find(entry => entry.id === step.joint);
		const dofs = joint ? freeDofs(joint, assembly.motionLinks) : [];
		if (joint && dofs.length) return { joint, forward: step.forward, dofs };
		current = step.from;
	}
}

export interface DragInput {
	assembly: Pick<Assembly, 'occurrences' | 'joints' | 'rigidGroups' | 'motionLinks'>;
	solution: AssemblySolution;
	frame: FrameResolver;
	occurrence: number;
	grab: Vec3;
	alt?: boolean;
	/** The camera's viewing direction, for free moves in the screen plane. */
	viewDirection: Vec3;
}

/** Alt enables free dragging, isolates the grabbed pivot, cylinder or joint of a loop, or selects the alternate motion of a multi-axis joint. */
export function beginComponentDrag(input: DragInput): ComponentDrag | undefined {
	const { solution } = input;
	const target = dragTarget(input.assembly, solution, input.occurrence, input.frame, input.alt);
	if (!target) return;
	const grab = new Vector3(...input.grab);

	if ('root' in target) {
		const start = solution.poses.get(target.root);
		if (!start) return;
		const plane = new Plane().setFromNormalAndCoplanarPoint(new Vector3(...input.viewDirection).normalize(), grab);
		return {
			mode: 'free', dofs: [],
			update: ray => {
				const point = ray.intersectPlane(plane, new Vector3());
				if (!point) return {};
				const delta = point.sub(grab);
				const pose = matrixPose(new Matrix4().makeTranslation(delta.x, delta.y, delta.z).multiply(poseMatrix(start)));
				return { pose: { id: target.root, pose } };
			},
		};
	}

	const { joint, forward, dofs, cylinder } = target;
	if (!input.alt && cylinder) {
		const drag = beginCylinderDrag(input, cylinder);
		if (drag) return drag;
	}
	if (!input.alt && joint.type === 'revolute') {
		const arm = beginArmDrag(input, joint);
		if (arm) return arm;
	}
	if (!input.alt) {
		const loop = beginLoopDrag(input, joint, dofs, Boolean(cylinder));
		if (loop) return loop;
	}
	const parentPose = solution.poses.get(joint.parent.occurrence);
	if (!parentPose) return;
	const values = { ...solution.values.get(joint.id) ?? joint.values };
	const value = (dof: Dof) => values[dof] ?? 0;
	// The joint frame on the parent, moved by the joint's translations: rotations turn about its axes.
	const base = poseMatrix(parentPose).multiply(frameMatrix(input.frame(joint.parent).frame))
		.multiply(new Matrix4().makeTranslation(value('tx'), value('ty'), value('tz')));
	const origin = new Vector3().setFromMatrixPosition(base);
	const axes = [0, 1, 2].map(index => column(base, index));
	const sign = forward ? 1 : -1;
	const rotations = dofs.filter(dof => dof[0] === 'r');
	const slides = dofs.filter(dof => dof[0] === 't');
	// Limits hold through motion links: a driven joint stops where what drives it stops.
	const limits = Object.fromEntries(dofs.map(dof => [dof, chainLimits(input.assembly.joints, input.assembly.motionLinks, { joint: joint.id, dof })]));
	const result = (next: Joint['values']): DragResult => {
		for (const dof of dofs) if (next[dof] !== undefined) next[dof] = clampDof({ limits }, dof, next[dof]!);
		return { joint: { id: joint.id, values: next } };
	};

	let mode: DragMode;
	if (joint.type === 'ball' && rotations.length === 3) mode = 'ball';
	else if (joint.type === 'planar') mode = input.alt && rotations.length || !slides.length ? 'rotate' : slides.length === 2 ? 'plane' : 'slide';
	else mode = (input.alt && slides.length) || !rotations.length ? 'slide' : 'rotate';

	if (mode === 'rotate') {
		const dof = rotations[0];
		const axis = axes[axisIndex[dof[1] as JointAxis]];
		const plane = new Plane().setFromNormalAndCoplanarPoint(axis, grab);
		const center = origin.clone().addScaledVector(axis, grab.clone().sub(origin).dot(axis));
		let last = grab.clone().sub(center);
		let turned = 0;
		return {
			mode, joint: joint.id, dofs: [dof],
			update: ray => {
				const point = ray.intersectPlane(plane, new Vector3());
				if (point) {
					const next = point.sub(center);
					if (next.lengthSq() > 1e-12 && last.lengthSq() > 1e-12) {
						turned += Math.atan2(new Vector3().crossVectors(last, next).dot(axis), last.dot(next)) * degrees;
						last = next;
					}
				}
				return result({ ...values, [dof]: value(dof) + sign * turned });
			},
		};
	}
	if (mode === 'slide') {
		const dof = slides[0];
		const axis = axes[axisIndex[dof[1] as JointAxis]];
		const along = (ray: Ray) => {
			// The point on the axis through the grab point nearest the pointer's ray.
			const w = grab.clone().sub(ray.origin);
			const b = axis.dot(ray.direction), d = axis.dot(w), e = ray.direction.dot(w);
			const denominator = 1 - b * b;
			return denominator < 1e-9 ? 0 : (b * e - d) / denominator;
		};
		return { mode, joint: joint.id, dofs: [dof], update: ray => result({ ...values, [dof]: value(dof) + sign * along(ray) }) };
	}
	if (mode === 'plane') {
		const normal = axes[axisIndex[joint.axis]];
		const plane = new Plane().setFromNormalAndCoplanarPoint(normal, grab);
		return {
			mode, joint: joint.id, dofs: slides,
			update: ray => {
				const point = ray.intersectPlane(plane, new Vector3());
				if (!point) return result({ ...values });
				const delta = point.sub(grab);
				const next = { ...values };
				for (const dof of slides) next[dof] = value(dof) + sign * delta.dot(axes[axisIndex[dof[1] as JointAxis]]);
				return result(next);
			},
		};
	}
	// A ball joint turns like a trackball: about the screen axis across the drag.
	const baseRotation = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(base));
	const start = new Quaternion().setFromEuler(new Euler(value('rx') / degrees, value('ry') / degrees, value('rz') / degrees, 'ZYX'));
	return {
		mode, joint: joint.id, dofs: rotations,
		update: (_ray, view) => {
			const [dx, dy] = view.pixels;
			const length = Math.hypot(dx, dy);
			if (length < 1e-9) return result({ ...values });
			const axis = new Vector3(...view.up).multiplyScalar(dx).add(new Vector3(...view.right).multiplyScalar(dy)).normalize();
			const turn = new Quaternion().setFromAxisAngle(axis, (length * 0.5) / degrees);
			const local = baseRotation.clone().invert().multiply(turn).multiply(baseRotation);
			const next = (forward ? local : local.invert()).multiply(start);
			const euler = new Euler().setFromQuaternion(next, 'ZYX');
			return result({ ...values, rx: euler.x * degrees, ry: euler.y * degrees, rz: euler.z * degrees });
		},
	};
}
