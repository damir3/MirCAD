import { Matrix4, Vector3 } from 'three';
import { clampDof, jointDofs, jointSuppressed, type Assembly, type Joint } from './assembly';

/** Both local frames include the fixed alignment, so at zero motion they coincide in world space. */
export interface LinkageFrames {
	joint: Joint;
	parent: Matrix4;
	child: Matrix4;
}

export interface PassiveJoint extends LinkageFrames {
	setMotion(value: number): void;
}

const position = (matrix: Matrix4) => new Vector3().setFromMatrixPosition(matrix);
const axisOf = ({ joint }: LinkageFrames) => new Vector3().setComponent('xyz'.indexOf(joint.axis), 1);

function turn(from: Vector3, to: Vector3, axis: Vector3) {
	const a = from.clone().projectOnPlane(axis), b = to.clone().projectOnPlane(axis);
	return Math.atan2(axis.dot(a.clone().cross(b)), a.dot(b));
}

/**
 * Two links pinned to moving supports. In the middle joint's frame, a and b are the support
 * pivots at zero motion. Match their current separation, retaining the original bend of a
 * rocker and tie, or the original extension direction of a sliding cylinder.
 */
function middleMotion(middle: LinkageFrames, a: Vector3, b: Vector3, distanceSq: number, homeA = a) {
	const axis = axisOf(middle);
	const delta = distanceSq - a.distanceToSquared(b);
	if (middle.joint.type === 'slider') {
		const along = b.clone().sub(a).dot(axis);
		return (Math.sign(along) || 1) * Math.sqrt(Math.max(0, along * along + delta)) - along;
	}
	const initial = turn(a, b, axis);
	const bend = Math.sign(turn(homeA, b, axis)) || 1;
	const product = a.projectOnPlane(axis).length() * b.projectOnPlane(axis).length();
	if (product < 1e-10) return 0;
	const cosine = Math.cos(initial) - delta / (2 * product);
	const angle = bend * Math.acos(Math.max(-1, Math.min(1, cosine)));
	return (angle - initial) * 180 / Math.PI;
}

interface CylinderPath {
	base: Joint;
	rod: Joint;
	pivot: Joint;
	rocker?: { pin: Joint; knuckle: Joint; lug: Joint };
}

/** A cylinder spans a pivot directly, or turns a rocker connected to the driven arm by a tie. */
export function cylinderPath(assembly: Pick<Assembly, 'joints' | 'occurrences'>, slider: Joint): CylinderPath | undefined {
	if (!slider.passive || slider.type !== 'slider' || jointSuppressed(slider, assembly.occurrences)) return;
	const pins = assembly.joints.filter(j => j.type === 'revolute' && !jointSuppressed(j, assembly.occurrences));
	const base = pins.find(j => j.passive && j.child.occurrence === slider.parent.occurrence);
	const rod = pins.find(j => j.passive && j.child.occurrence === slider.child.occurrence);
	if (!base || !rod) return;
	const hinge = (child: number) => pins.find(j => j.parent.occurrence === base.parent.occurrence && j.child.occurrence === child);
	const pin = hinge(rod.parent.occurrence);
	if (!pin) return;
	if (!pin.passive) return { base, rod, pivot: pin };
	for (const knuckle of pins) {
		if (!knuckle.passive || knuckle.parent.occurrence !== pin.child.occurrence) continue;
		const lug = pins.find(j => j.passive && j !== knuckle && j.child.occurrence === knuckle.child.occurrence);
		const pivot = lug && hinge(lug.parent.occurrence);
		if (lug && pivot && !pivot.passive) return { base, rod, pivot, rocker: { pin, knuckle, lug } };
	}
}

/** Solve the same triangles backwards, using local frames so upstream motion cancels out. */
export function cylinderAngle(path: CylinderPath, slider: Joint, stroke: number, frames: (joint: Joint) => LinkageFrames): number {
	const base = frames(path.base), rod = frames(path.rod), slide = frames(slider);
	const relative = (from: Matrix4, to: Matrix4) => position(from.clone().invert().multiply(to));
	const a = relative(slide.parent, base.child);
	const b = relative(slide.child, rod.child).addScaledVector(axisOf(slide), stroke);
	const hinge = frames(path.rocker?.pin ?? path.pivot);
	const angle = middleMotion(hinge, relative(hinge.parent, base.parent), relative(hinge.child, rod.parent), a.distanceToSquared(b));
	if (!path.rocker) return angle;

	const knuckle = frames(path.rocker.knuckle), lug = frames(path.rocker.lug), pivot = frames(path.pivot);
	const tieLengthSq = relative(knuckle.child, lug.child).lengthSq();
	const arm = relative(hinge.child, knuckle.parent);
	const toPivot = pivot.parent.clone().invert().multiply(hinge.parent);
	// The moving knuckle may cross the lug's zero-angle ray. Keep the bend of the home pose.
	const home = arm.clone().applyMatrix4(toPivot);
	const moved = arm.applyAxisAngle(axisOf(hinge), angle * Math.PI / 180).applyMatrix4(toPivot);
	return middleMotion(pivot, moved, relative(pivot.child, lug.parent), tieLengthSq, home);
}

function solvePair(start: PassiveJoint, middle: PassiveJoint, end: PassiveJoint, poses: Map<number, Matrix4>) {
	const anchor = (pin: PassiveJoint) => poses.get(pin.joint.parent.occurrence)!.clone().multiply(pin.parent);
	const target = anchor(start).invert().multiply(anchor(end));
	const first = start.child.clone().invert().multiply(middle.parent);
	const second = middle.child.clone().invert().multiply(end.child);
	const value = middleMotion(middle, position(first.clone().invert()), position(second), position(target).lengthSq());
	const motion = clampDof(middle.joint, jointDofs(middle.joint.type, middle.joint.axis)[0], value);
	const axis = axisOf(middle);
	const transform = middle.joint.type === 'slider'
		? new Matrix4().makeTranslation(axis.multiplyScalar(motion))
		: new Matrix4().makeRotationAxis(axis, motion * Math.PI / 180);
	// With the distance set, aim the chain at the opposite pivot from each end.
	const span = first.multiply(transform).multiply(second);
	start.setMotion(turn(position(span), position(target), axisOf(start)) * 180 / Math.PI);
	middle.setMotion(motion);
	end.setMotion(turn(position(span.invert()), position(target.invert()), axisOf(end)) * 180 / Math.PI);
}

/** Resolve the pairs whose supports have already been placed. Their links may support another pair. */
export function solveLinkages(pending: Map<number, PassiveJoint>, poses: Map<number, Matrix4>): number[] {
	const pins = new Map<number, PassiveJoint>();
	for (const pin of pending.values()) {
		const { type, parent, child } = pin.joint;
		if (type === 'revolute' && poses.has(parent.occurrence) && !poses.has(child.occurrence)) pins.set(child.occurrence, pin);
	}
	const anchors: number[] = [];
	for (const middle of pending.values()) {
		const start = pins.get(middle.joint.parent.occurrence), end = pins.get(middle.joint.child.occurrence);
		if (!start || !end) continue;
		solvePair(start, middle, end, poses);
		for (const entry of [start, middle, end]) pending.delete(entry.joint.id);
		for (const pin of [start, end]) {
			pins.delete(pin.joint.child.occurrence);
			anchors.push(pin.joint.parent.occurrence);
		}
	}
	return anchors;
}
