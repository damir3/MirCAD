import { alignMatrix, type Alignment } from './align';
import { matrixPose, nextJointIndex, poseMatrix, type Assembly, type Frame, type Joint, type Pose } from './assembly';
import type { AssemblySolution } from './assemblySolver';

/** What Align moves: the free root that places a component, and every component it places. */
export interface AlignGroup {
	root: number;
	members: ReadonlySet<number>;
}

/** Why a component cannot be aligned: it is grounded, or joints hold it to a grounded one. */
export type AlignHold = 'grounded' | 'held';

/** The group Align moves when From is on this component, or why it cannot move. */
export function alignGroup(assembly: Pick<Assembly, 'occurrences'>, solution: Pick<AssemblySolution, 'roots' | 'fixed'>, id: number): AlignGroup | AlignHold {
	const occurrence = assembly.occurrences.find(entry => entry.id === id);
	if (!occurrence || occurrence.grounded) return 'grounded';
	if (occurrence.suppressed || solution.fixed.has(id)) return 'held';
	const root = solution.roots.get(id) ?? id;
	const members = new Set([...solution.roots].filter(([, entry]) => entry === root).map(([member]) => member));
	members.add(id);
	return { root, members };
}

/** The root's pose once the From frame, in world coordinates, is put on the To frame. */
export function alignedPose(pose: Pose, from: Frame, to: Frame, alignment: Alignment): Pose {
	return matrixPose(alignMatrix(from, to, alignment).multiply(poseMatrix(pose)));
}

/**
 * Align a group: its root takes the aligned pose, and with a joint, a rigid joint between the
 * From and To components keeps it there. The joint's offset, angle and flip are the alignment's,
 * so it holds the components exactly where Align put them.
 */
export function applyAlign(assembly: Assembly, root: number, pose: Pose, joint?: Joint): Joint | undefined {
	const occurrence = assembly.occurrences.find(entry => entry.id === root);
	if (occurrence) occurrence.pose = pose;
	if (!joint) return;
	const added: Joint = { ...structuredClone(joint), type: 'rigid', values: {}, id: assembly.nextId++, index: nextJointIndex(assembly) };
	delete added.asBuilt;
	delete added.limits;
	assembly.joints.push(added);
	return added;
}
