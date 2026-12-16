import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import {
	frameMatrix, jointDofs, linkedValues, matrixPose, poseMatrix,
	type Assembly, type Dof, type Frame, type Joint, type JointOrigin, type Pose,
} from './assembly';

export type JointStatus = 'ok' | 'lost' | 'conflict' | 'suppressed';

/** A joint origin's frame in its part, and whether the picked geometry is gone so a saved frame stands in. */
export interface FrameResolution {
	frame: Frame;
	lost?: boolean;
}

export type FrameResolver = (origin: JointOrigin) => FrameResolution;

export interface AssemblySolution {
	poses: Map<number, Pose>;
	joints: Map<number, JointStatus>;
	/** For each component, the one whose own pose places it: a grounded component, or the free root of its group. */
	roots: Map<number, number>;
	/** Components held by a grounded component, directly or through joints and rigid groups. */
	fixed: Set<number>;
	/** How each placed component was reached: from which component, through which joint (none for a rigid group), and whether it is that joint's child. */
	via: Map<number, { from: number; joint?: number; forward: boolean }>;
	/** The values the joints were solved with: saved or overridden, with motion links applied. */
	values: Map<number, Joint['values']>;
}

export interface SolveOptions {
	frame?: FrameResolver;
	/** Poses in place of the saved ones, for roots while they are moved. */
	poses?: ReadonlyMap<number, Pose>;
	/** Joint values in place of the saved ones, while a joint is dragged or animated. */
	values?: ReadonlyMap<number, Joint['values']>;
}

const positionTolerance = 1e-3;
const angleTolerance = 1e-4;
const degrees = Math.PI / 180;

const savedFrame: FrameResolver = origin => ({ frame: origin.frame });

/** The motion a joint's degrees of freedom add, in the joint frame. */
export function jointMotion(joint: Pick<Joint, 'type' | 'axis' | 'values'>): Matrix4 {
	const dofs = new Set<Dof>(jointDofs(joint.type, joint.axis));
	const value = (dof: Dof) => dofs.has(dof) ? joint.values[dof] ?? 0 : 0;
	const translation = new Matrix4().makeTranslation(value('tx'), value('ty'), value('tz'));
	const rotation = new Matrix4().makeRotationFromEuler(new Euler(value('rx') * degrees, value('ry') * degrees, value('rz') * degrees, 'ZYX'));
	return translation.multiply(rotation);
}

/** Offset, angle and flip: how the child's frame sits on the parent's before any motion. */
export function jointAlignment(joint: Pick<Joint, 'offset' | 'angle' | 'flip' | 'asBuilt'>): Matrix4 {
	const matrix = new Matrix4().makeTranslation(...joint.offset)
		.multiply(new Matrix4().makeRotationZ(joint.angle * degrees));
	// By default the frames' Z axes point at each other, so picked faces meet.
	if (!joint.asBuilt !== Boolean(joint.flip)) matrix.multiply(new Matrix4().makeRotationX(Math.PI));
	return matrix;
}

/** The child's pose relative to the parent's: child = parent · result. */
export function jointTransform(joint: Pick<Joint, 'type' | 'axis' | 'values' | 'offset' | 'angle' | 'flip' | 'asBuilt'>, parent: Frame, child: Frame): Matrix4 {
	return frameMatrix(parent)
		.multiply(jointMotion(joint))
		.multiply(jointAlignment(joint))
		.multiply(frameMatrix(child).invert());
}

interface Link {
	to: number;
	/** to = from · matrix */
	matrix: Matrix4;
	joint?: number;
	/** Whether `to` is the joint's child. */
	forward: boolean;
}

function sameMatrix(a: Matrix4, b: Matrix4): boolean {
	const pa = new Vector3(), pb = new Vector3(), qa = new Quaternion(), qb = new Quaternion(), scale = new Vector3();
	a.decompose(pa, qa, scale);
	b.decompose(pb, qb, scale);
	return pa.distanceTo(pb) <= positionTolerance && qa.angleTo(qb) <= angleTolerance;
}

/**
 * Place every component. Grounded components and the root of each free group keep their own pose
 * (or the one in `poses`); the rest follow through joints and rigid groups, breadth first. A joint
 * that closes a loop and does not fit is a conflict. A suppressed component stays where it was saved,
 * held by nothing: its joints are suppressed and it leaves its rigid groups.
 */
export function solveAssembly(
	assembly: Pick<Assembly, 'occurrences' | 'joints' | 'rigidGroups'> & Partial<Pick<Assembly, 'motionLinks'>>,
	options: SolveOptions = {},
): AssemblySolution {
	const resolve = options.frame ?? savedFrame;
	const occurrences = new Map(assembly.occurrences.map(occurrence => [occurrence.id, occurrence]));
	const links = new Map<number, Link[]>([...occurrences.keys()].map(id => [id, []]));
	const joints = new Map<number, JointStatus>();
	const children = new Set<number>();
	const link = (from: number, to: number, matrix: Matrix4, joint?: number) => {
		links.get(from)!.push({ to, matrix, joint, forward: true });
		links.get(to)!.push({ to: from, matrix: matrix.clone().invert(), joint, forward: false });
	};
	const values = linkedValues(assembly.joints, assembly.motionLinks ?? [], options.values);

	for (const joint of assembly.joints) {
		const { child, parent } = joint;
		if (joint.suppressed || occurrences.get(child.occurrence)?.suppressed || occurrences.get(parent.occurrence)?.suppressed) {
			joints.set(joint.id, 'suppressed');
			continue;
		}
		if (!occurrences.has(child.occurrence) || !occurrences.has(parent.occurrence) || child.occurrence === parent.occurrence) {
			joints.set(joint.id, 'conflict');
			continue;
		}
		const a = resolve(parent), b = resolve(child);
		joints.set(joint.id, a.lost || b.lost ? 'lost' : 'ok');
		link(parent.occurrence, child.occurrence, jointTransform({ ...joint, values: values.get(joint.id) ?? joint.values }, a.frame, b.frame), joint.id);
		children.add(child.occurrence);
	}
	for (const group of assembly.rigidGroups) {
		const [first, ...rest] = group.members.filter(member => occurrences.has(member.occurrence) && !occurrences.get(member.occurrence)!.suppressed);
		if (!first) continue;
		const base = poseMatrix(first.pose).invert();
		for (const member of rest) link(first.occurrence, member.occurrence, base.clone().multiply(poseMatrix(member.pose)));
	}

	// Connected groups of components, so each free group gets one root.
	const group = new Map<number, number>();
	for (const id of occurrences.keys()) {
		if (group.has(id)) continue;
		const stack = [id];
		group.set(id, id);
		while (stack.length) {
			for (const { to } of links.get(stack.pop()!)!) {
				if (group.has(to)) continue;
				group.set(to, id);
				stack.push(to);
			}
		}
	}
	const members = new Map<number, number[]>();
	for (const [id, key] of group) members.set(key, [...members.get(key) ?? [], id]);

	const poses = new Map<number, Matrix4>();
	const roots = new Map<number, number>();
	const fixed = new Set<number>();
	const via = new Map<number, { from: number; joint?: number; forward: boolean }>();
	const queue: number[] = [];
	const own = (id: number) => poseMatrix(options.poses?.get(id) ?? occurrences.get(id)!.pose);
	for (const ids of members.values()) {
		ids.sort((a, b) => a - b);
		const grounded = ids.filter(id => occurrences.get(id)!.grounded);
		const starts = grounded.length ? grounded : [ids.find(id => !children.has(id)) ?? ids[0]];
		for (const id of starts) {
			poses.set(id, own(id));
			roots.set(id, id);
			queue.push(id);
		}
		if (grounded.length) for (const id of ids) fixed.add(id);
	}
	for (let index = 0; index < queue.length; index++) {
		const from = queue[index];
		const pose = poses.get(from)!;
		for (const { to, matrix, joint, forward } of links.get(from)!) {
			const placed = pose.clone().multiply(matrix);
			const existing = poses.get(to);
			if (existing) {
				if (joint !== undefined && !sameMatrix(existing, placed)) joints.set(joint, 'conflict');
				continue;
			}
			poses.set(to, placed);
			via.set(to, { from, joint, forward });
			roots.set(to, roots.get(from)!);
			queue.push(to);
		}
	}
	return { poses: new Map([...poses].map(([id, matrix]) => [id, matrixPose(matrix)])), joints, roots, fixed, via, values };
}

/** Save solved poses on the components the joints place, so the file shows where they were. */
export function settleAssembly(assembly: Assembly, solution: AssemblySolution): void {
	for (const occurrence of assembly.occurrences) {
		const pose = solution.poses.get(occurrence.id);
		if (pose && solution.roots.get(occurrence.id) !== occurrence.id) occurrence.pose = pose;
	}
}
