import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { BodyPointReference } from './construction';
import type { PartRecord } from './mircadDocument';
import { isTopologySignature, readEdgeMiddle, readFacePlace, type FaceKey } from './modelProtocol';

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

/** Where a part sits in the assembly: a rotation about the part's origin, then a translation. */
export interface Pose {
	position: Vec3;
	/** A unit quaternion, x y z w. */
	rotation: Quat;
}

/** One placed copy of a part. */
export interface Occurrence {
	id: number;
	part: number;
	/** The number in its default name, "Part:2". It stays the same when other copies go. */
	index: number;
	name?: string;
	pose: Pose;
	grounded?: boolean;
	hidden?: boolean;
	/** Left out of the assembly: not built, shown, solved, checked, listed or exported. Its joints are suppressed with it. */
	suppressed?: boolean;
}

/** A joint coordinate system in part coordinates: an origin and two unit axes at right angles. */
export interface Frame {
	origin: Vec3;
	x: Vec3;
	z: Vec3;
}

/** Where a joint origin comes from in its part. */
export type JointSnap =
	| { kind: 'origin' }
	| { kind: 'point'; reference: BodyPointReference }
	/** A construction point, axis or plane of the part. */
	| { kind: 'construction'; id: number }
	/** Set where the component stood when the joint was made, as in an as-built joint. */
	| { kind: 'fixed' };

export interface JointOrigin {
	occurrence: number;
	snap: JointSnap;
	/** The frame the snap last resolved to; used when the part no longer has the picked geometry. */
	frame: Frame;
}

export type JointType = 'rigid' | 'revolute' | 'slider' | 'cylindrical' | 'pinSlot' | 'planar' | 'ball';
export type JointAxis = 'x' | 'y' | 'z';
/** A degree of freedom in the joint frame: translations in mm, rotations in degrees. */
export type Dof = 'tx' | 'ty' | 'tz' | 'rx' | 'ry' | 'rz';

/** Places `child` on `parent` so that their joint frames meet, leaving the type's degrees of freedom. */
export interface Joint {
	id: number;
	/** The number in its default name, "Revolute 2". */
	index: number;
	name?: string;
	type: JointType;
	child: JointOrigin;
	parent: JointOrigin;
	/** Moves the child's frame from the parent's, along the parent's frame axes. */
	offset: Vec3;
	/** Turns the child about the joint's Z axis, in degrees. */
	angle: number;
	/** Turns the child over, so the frames' Z axes point the same way instead of towards each other. */
	flip?: boolean;
	/** Keeps the components where they were: the frames' Z axes point the same way. */
	asBuilt?: boolean;
	/** A planar linkage solves this joint's motion from its two end pivots. */
	passive?: boolean;
	/** The axis a revolute, slider, cylindrical or pin-slot joint moves about, or a planar joint's normal. */
	axis: JointAxis;
	values: Partial<Record<Dof, number>>;
	/** Where each degree of freedom may go, and where it rests. */
	limits?: Partial<Record<Dof, DofLimit>>;
	/** Values written as expressions of the document's parameters. */
	expressions?: Partial<Record<JointExpressionKey, string>>;
	suppressed?: boolean;
}

export interface DofLimit {
	min?: number;
	max?: number;
	rest?: number;
}

export type JointExpressionKey = Dof | 'ox' | 'oy' | 'oz' | 'angle';

/** One degree of freedom of a joint. */
export interface DofRef {
	joint: number;
	dof: Dof;
}

/** Moves one degree of freedom with another: driven = ratio · driver + offset. */
export interface MotionLink {
	id: number;
	index: number;
	name?: string;
	driver: DofRef;
	driven: DofRef;
	ratio: number;
	offset: number;
}

/** Components that move as one. Each member's pose is kept relative to the first member. */
export interface RigidGroup {
	id: number;
	index: number;
	name?: string;
	members: { occurrence: number; pose: Pose }[];
}

/**
 * One step of an exploded view: its components move, each by its own translation, after an
 * optional turn of all of them about `pivot`.
 */
export interface ExplodeStep {
	id: number;
	index: number;
	moves: { occurrence: number; translation: Vec3 }[];
	rotation?: { pivot: Vec3; angles: Vec3 };
}

export interface Explode {
	steps: ExplodeStep[];
	/** Whether the view shows the components exploded. */
	active: boolean;
	/** How far along: 0 is assembled, 1 has every step done; the steps play one after another. */
	factor: number;
}

export interface Assembly {
	occurrences: Occurrence[];
	joints: Joint[];
	rigidGroups: RigidGroup[];
	motionLinks: MotionLink[];
	explode?: Explode;
	nextId: number;
}

export type WorkspaceMode = 'model' | 'assembly' | 'manufacture';

export const occurrenceNameLimit = 120;
export const identityPose = (): Pose => ({ position: [0, 0, 0], rotation: [0, 0, 0, 1] });
export const emptyAssembly = (): Assembly => ({ occurrences: [], joints: [], rigidGroups: [], motionLinks: [], nextId: 1 });
export const identityFrame = (): Frame => ({ origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] });

export const jointTypes: readonly JointType[] = ['rigid', 'revolute', 'slider', 'cylindrical', 'pinSlot', 'planar', 'ball'];
export const jointTypeLabels: Record<JointType, string> = {
	rigid: 'Rigid', revolute: 'Revolute', slider: 'Slider', cylindrical: 'Cylindrical', pinSlot: 'Pin-Slot', planar: 'Planar', ball: 'Ball',
};

const axes: readonly JointAxis[] = ['x', 'y', 'z'];

/** The degrees of freedom a joint leaves, in the joint frame. */
export function jointDofs(type: JointType, axis: JointAxis): Dof[] {
	const along = axes.indexOf(axis);
	const next = axes[(along + 1) % 3], last = axes[(along + 2) % 3];
	switch (type) {
		case 'rigid': return [];
		case 'revolute': return [`r${axis}`];
		case 'slider': return [`t${axis}`];
		case 'cylindrical': return [`r${axis}`, `t${axis}`];
		case 'pinSlot': return [`r${axis}`, `t${next}`];
		case 'planar': return [`t${next}`, `t${last}`, `r${axis}`];
		case 'ball': return ['rx', 'ry', 'rz'];
	}
}

export const dofs: readonly Dof[] = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz'];

export function isRotation(dof: Dof): boolean {
	return dof[0] === 'r';
}

export function dofLabel(dof: Dof): string {
	return `${isRotation(dof) ? 'Rotation' : 'Slide'} ${dof[1].toUpperCase()}`;
}

export function dofUnit(dof: Dof): string {
	return isRotation(dof) ? '°' : 'mm';
}

/** A value kept within the degree of freedom's limits. */
export function clampDof(joint: Pick<Joint, 'limits'>, dof: Dof, value: number): number {
	const limit = joint.limits?.[dof];
	if (limit?.min !== undefined) value = Math.max(limit.min, value);
	if (limit?.max !== undefined) value = Math.min(limit.max, value);
	return value;
}

export function linkName(link: Pick<MotionLink, 'name' | 'index'>): string {
	return link.name ?? `Motion Link ${link.index}`;
}

const sameDof = (a: DofRef, b: DofRef) => a.joint === b.joint && a.dof === b.dof;

/**
 * Whether driving `driven` from `driver` is possible: a degree of freedom has one driver, and
 * links may not drive in a circle.
 */
export function canLink(links: readonly MotionLink[], driver: DofRef, driven: DofRef, ignore?: number): boolean {
	if (sameDof(driver, driven)) return false;
	const others = links.filter(link => link.id !== ignore);
	if (others.some(link => sameDof(link.driven, driven))) return false;
	// Follow the driver's own drivers: none may be the driven one.
	let current: DofRef | undefined = driver;
	for (let steps = 0; current && steps <= others.length; steps++) {
		if (sameDof(current, driven)) return false;
		current = others.find(link => sameDof(link.driven, current!))?.driver;
	}
	return true;
}

/**
 * Joint values with motion links applied, and with `overrides` in place of the saved values while
 * a component is dragged or a joint animates. A driven value stays within its joint's limits.
 * Links that drive in a circle are skipped.
 */
export function linkedValues(
	joints: readonly (Pick<Joint, 'id' | 'values'> & Partial<Pick<Joint, 'limits'>>)[], links: readonly MotionLink[], overrides?: ReadonlyMap<number, Joint['values']>,
): Map<number, Joint['values']> {
	const values = new Map(joints.map(joint => [joint.id, { ...overrides?.get(joint.id) ?? joint.values }]));
	const limits = new Map(joints.map(joint => [joint.id, joint]));
	const done = new Set<MotionLink>();
	const visiting = new Set<MotionLink>();
	const apply = (link: MotionLink): void => {
		if (done.has(link) || visiting.has(link)) return;
		visiting.add(link);
		const upstream = links.find(entry => sameDof(entry.driven, link.driver));
		if (upstream) apply(upstream);
		const driver = values.get(link.driver.joint), driven = values.get(link.driven.joint);
		if (driver && driven) {
			driven[link.driven.dof] = clampDof(limits.get(link.driven.joint)!, link.driven.dof, link.ratio * (driver[link.driver.dof] ?? 0) + link.offset);
		}
		visiting.delete(link);
		done.add(link);
	};
	for (const link of links) apply(link);
	return values;
}

/** A degree of freedom on a chain of motion links, and how `ref` follows it: ref = scale · it + shift. */
interface ChainLink {
	ref: DofRef;
	scale: number;
	shift: number;
}

/**
 * The degrees of freedom that drive `ref` through motion links, from `ref` itself to the head of
 * the chain, the one no link drives. Each says how `ref` follows it.
 */
export function linkChain(links: readonly MotionLink[], ref: DofRef): ChainLink[] {
	const chain: ChainLink[] = [{ ref, scale: 1, shift: 0 }];
	for (let steps = 0; steps < links.length; steps++) {
		const { ref: current, scale, shift } = chain[chain.length - 1];
		const link = links.find(entry => sameDof(entry.driven, current));
		if (!link || chain.some(entry => sameDof(entry.ref, link.driver))) break;
		chain.push({ ref: link.driver, scale: scale * link.ratio, shift: scale * link.offset + shift });
	}
	return chain;
}

/** Whether moving `ref` can move what drives it: every link up its chain turns back (its ratio is not 0). */
export function drivable(links: readonly MotionLink[], ref: DofRef): boolean {
	const head = linkChain(links, ref).at(-1)!;
	return Math.abs(head.scale) > 1e-12;
}

/** Where `ref` may go: within its own limits, and those of each degree of freedom that drives it, in its units. */
export function chainLimits(
	joints: readonly Pick<Joint, 'id' | 'limits'>[], links: readonly MotionLink[], ref: DofRef,
): { min?: number; max?: number } {
	let min = -Infinity, max = Infinity;
	for (const { ref: entry, scale, shift } of linkChain(links, ref)) {
		const limit = joints.find(joint => joint.id === entry.joint)?.limits?.[entry.dof];
		if (!limit || Math.abs(scale) < 1e-12) continue;
		const ends = [limit.min, limit.max].map(end => end === undefined ? undefined : scale * end + shift);
		const [low, high] = scale > 0 ? ends : [ends[1], ends[0]];
		if (low !== undefined) min = Math.max(min, low);
		if (high !== undefined) max = Math.min(max, high);
	}
	return { ...Number.isFinite(min) ? { min } : {}, ...Number.isFinite(max) ? { max } : {} };
}

/**
 * Joint values with each degree of freedom in `moved` standing where `overrides` puts it, by
 * moving the head of its chain of motion links: what a link drives moves what drives it. Gives
 * the overrides with the heads' new values, and the heads; a degree of freedom whose chain does
 * not turn back moves nothing.
 */
export function driveBack(
	joints: readonly Pick<Joint, 'id' | 'values' | 'limits'>[], links: readonly MotionLink[],
	overrides: ReadonlyMap<number, Joint['values']>, moved: readonly DofRef[],
): { values: Map<number, Joint['values']>; heads: DofRef[] } {
	const values = new Map(overrides);
	const heads: DofRef[] = [];
	for (const ref of moved) {
		const chain = linkChain(links, ref);
		const head = chain.at(-1)!;
		if (chain.length === 1) {
			heads.push(ref);
			continue;
		}
		if (Math.abs(head.scale) < 1e-12) continue;
		const limit = chainLimits(joints, links, ref);
		const wanted = overrides.get(ref.joint)?.[ref.dof] ?? 0;
		const value = Math.min(limit.max ?? Infinity, Math.max(limit.min ?? -Infinity, wanted));
		const joint = joints.find(entry => entry.id === head.ref.joint);
		if (!joint) continue;
		values.set(joint.id, { ...values.get(joint.id) ?? joint.values, [head.ref.dof]: (value - head.shift) / head.scale });
		heads.push(head.ref);
	}
	return { values, heads };
}

/** How far a step has gone at `factor`: the steps play one after another as it goes from 0 to 1. */
export function stepProgress(factor: number, index: number, count: number): number {
	return Math.min(1, Math.max(0, factor * count - index));
}

/** Where components show with the exploded view applied over their assembled poses. */
export function explodedPoses(poses: ReadonlyMap<number, Pose>, explode: Explode | undefined): Map<number, Pose> {
	const shown = new Map(poses);
	if (!explode?.active || explode.factor <= 0) return shown;
	explode.steps.forEach((step, index) => {
		const progress = stepProgress(explode.factor, index, explode.steps.length);
		if (progress <= 0) return;
		const pivot = step.rotation?.pivot ?? [0, 0, 0];
		const angles = (step.rotation?.angles ?? [0, 0, 0]).map(value => value * progress) as Vec3;
		for (const move of step.moves) {
			const pose = shown.get(move.occurrence);
			if (!pose) continue;
			shown.set(move.occurrence, movePose(pose, pivot, move.translation.map(value => value * progress) as Vec3, angles));
		}
	});
	return shown;
}

/**
 * Each moved component's path in an exploded view: where it is assembled, then where each step that
 * moved it, done by now, left it. Where it shows now ends the path. `also` adds components moving
 * outside the steps, as while a step is being made.
 */
export function explodeTrails(poses: ReadonlyMap<number, Pose>, explode: Explode, also: Iterable<number> = []): Map<number, Pose[]> {
	const moved = new Set(also);
	for (const step of explode.steps) for (const move of step.moves) moved.add(move.occurrence);
	const trails = new Map<number, Pose[]>();
	for (const id of moved) {
		const pose = poses.get(id);
		if (pose) trails.set(id, [pose]);
	}
	const count = explode.steps.length;
	const done = Math.min(count, Math.floor(explode.factor * count + 1e-9));
	for (let index = 0; index < done; index++) {
		const after = explodedPoses(poses, { ...explode, active: true, factor: (index + 1) / count });
		for (const move of explode.steps[index].moves) {
			const pose = after.get(move.occurrence);
			if (pose) trails.get(move.occurrence)?.push(pose);
		}
	}
	return trails;
}

/** How far a step moves its components along each axis, or undefined where they move apart. */
export function stepOffset(step: Pick<ExplodeStep, 'moves'>): (number | undefined)[] {
	return [0, 1, 2].map(axis => {
		const values = step.moves.map(move => move.translation[axis]);
		return values.every(value => Math.abs(value - values[0]) < 1e-9) ? values[0] : undefined;
	});
}

/** Move every component of a step by the same amount along an axis. */
export function setStepOffset(step: ExplodeStep, axis: 0 | 1 | 2, value: number): void {
	for (const move of step.moves) move.translation[axis] = value;
}

/**
 * Turn a step's components by these angles, about its pivot or, when it had no turn yet, about
 * `pivot`. No turn at all leaves the step without one.
 */
export function setStepAngles(step: ExplodeStep, angles: Vec3, pivot: Vec3): void {
	if (angles.every(value => value === 0)) delete step.rotation;
	else step.rotation = { pivot: step.rotation?.pivot ?? pivot, angles: [...angles] };
}

/**
 * The frame the exploded view stands at: how many steps are done, when the view is at the end of a
 * step (0 when it shows the assembly as built). Undefined between the ends of steps.
 */
export function explodeKeyframe(explode: Pick<Explode, 'steps'>, factor: number): number | undefined {
	const count = explode.steps.length;
	if (!count) return 0;
	const done = factor * count;
	const frame = Math.round(done);
	return Math.abs(done - frame) < 1e-6 ? frame : undefined;
}

/** Where the exploded view shows the end of the step at `position` in the play order. */
export function stepEndFactor(explode: Pick<Explode, 'steps'>, position: number): number {
	return explode.steps.length ? (position + 1) / explode.steps.length : 0;
}

/**
 * A drag in the exploded view standing at `frame` (steps done): the components take their new place
 * there and in every later frame, since later steps move them on from where this one leaves them.
 * The drag goes into the step that ends at `frame` when it can: a move adds to it, taking in new
 * components unless the step turns; a turn joins the step's own when it turns exactly these
 * components. Otherwise, or with `insert`, a new step after `frame` takes the drag. Returns the step.
 */
export function dragExplodeStep(
	assembly: Assembly, frame: number, ids: readonly number[], pivot: Vec3, translation: Vec3, angles: Vec3, insert = false,
): ExplodeStep {
	const explode = assembly.explode ??= { steps: [], active: true, factor: 1 };
	const step = insert || frame < 1 ? undefined : explode.steps[frame - 1];
	const turning = angles.some(value => value !== 0);
	if (step) {
		const inStep = new Set(step.moves.map(move => move.occurrence));
		const all = ids.every(id => inStep.has(id));
		if (!turning && (all || !step.rotation)) {
			for (const id of ids) {
				const move = step.moves.find(entry => entry.occurrence === id);
				if (move) move.translation = move.translation.map((value, axis) => value + translation[axis]) as Vec3;
				else step.moves.push({ occurrence: id, translation: [...translation] });
			}
			return step;
		}
		if (turning && all && ids.length === inStep.size) {
			// Turn about the step's own pivot by both turns; each move makes up for the pivots differing.
			const before = new Vector3(...step.rotation?.pivot ?? pivot);
			const after = new Vector3(...pivot);
			const added = new Quaternion(...anglesRotation(angles));
			const turn = added.clone().multiply(new Quaternion(...anglesRotation(step.rotation?.angles ?? [0, 0, 0])));
			for (const move of step.moves) {
				move.translation = before.clone().add(new Vector3(...move.translation)).sub(after).applyQuaternion(added)
					.add(after).add(new Vector3(...translation)).sub(before).toArray().map(value => clean([value], 1e-9)[0]) as Vec3;
			}
			step.rotation = { pivot: before.toArray() as Vec3, angles: poseAngles({ position: [0, 0, 0], rotation: turn.toArray() as Quat }) };
			return step;
		}
	}
	return insertExplodeStep(assembly, frame, {
		id: assembly.nextId++, moves: ids.map(occurrence => ({ occurrence, translation: [...translation] })),
		...turning ? { rotation: { pivot: [...pivot], angles: [...angles] } } : {},
	});
}

/**
 * Put a step into the play order, after `position` others. Between others it takes the number after the
 * one before it, and those after move up one.
 */
export function insertExplodeStep(assembly: Assembly, position: number, step: Omit<ExplodeStep, 'index'>): ExplodeStep {
	const { steps } = assembly.explode ??= { steps: [], active: true, factor: 1 };
	const at = Math.min(Math.max(0, position), steps.length);
	const index = at < steps.length ? (steps[at - 1]?.index ?? 0) + 1 : nextExplodeIndex(assembly);
	for (const later of steps) if (later.index >= index) later.index++;
	const added: ExplodeStep = { ...step, index };
	steps.splice(at, 0, added);
	return added;
}

export function explodeStepName(step: Pick<ExplodeStep, 'index'>): string {
	return `Step ${step.index}`;
}

export function nextExplodeIndex(assembly: Pick<Assembly, 'explode'>): number {
	return Math.max(0, ...assembly.explode?.steps.map(step => step.index) ?? []) + 1;
}

/** Remove joints with the motion links that use them. */
export function removeJoints(assembly: Assembly, ids: Iterable<number>): void {
	const removed = new Set(ids);
	assembly.joints = assembly.joints.filter(joint => !removed.has(joint.id));
	assembly.motionLinks = assembly.motionLinks.filter(link => !removed.has(link.driver.joint) && !removed.has(link.driven.joint));
}

/** Whether a joint type's motion depends on its axis. */
export function jointUsesAxis(type: JointType): boolean {
	return type !== 'rigid' && type !== 'ball';
}

export function jointName(joint: Pick<Joint, 'name' | 'type' | 'index'>): string {
	return joint.name ?? `${jointTypeLabels[joint.type]} ${joint.index}`;
}

export function rigidGroupName(group: Pick<RigidGroup, 'name' | 'index'>): string {
	return group.name ?? `Rigid Group ${group.index}`;
}

export function nextJointIndex(assembly: Pick<Assembly, 'joints'>): number {
	return assembly.joints.reduce((max, joint) => Math.max(max, joint.index), 0) + 1;
}

/** Join components so they keep their current places relative to the first one. */
export function addRigidGroup(assembly: Assembly, ids: readonly number[]): RigidGroup | undefined {
	const occurrences = ids.flatMap(id => assembly.occurrences.find(entry => entry.id === id) ?? []);
	if (occurrences.length < 2) return;
	const base = poseMatrix(occurrences[0].pose).invert();
	const group: RigidGroup = {
		id: assembly.nextId++,
		index: assembly.rigidGroups.reduce((max, entry) => Math.max(max, entry.index), 0) + 1,
		members: occurrences.map(occurrence => ({
			occurrence: occurrence.id,
			pose: matrixPose(base.clone().multiply(poseMatrix(occurrence.pose))),
		})),
	};
	assembly.rigidGroups.push(group);
	return group;
}

/** Whether a joint is left out: suppressed itself, or one of its components is. */
export function jointSuppressed(joint: Pick<Joint, 'child' | 'parent' | 'suppressed'>, occurrences: readonly Pick<Occurrence, 'id' | 'suppressed'>[]): boolean {
	return Boolean(joint.suppressed) || occurrences.some(occurrence => occurrence.suppressed
		&& (occurrence.id === joint.child.occurrence || occurrence.id === joint.parent.occurrence));
}

/** Remove components with the joints that use them; rigid groups lose them as members. */
export function removeOccurrences(assembly: Assembly, ids: Iterable<number>): void {
	const removed = new Set(ids);
	assembly.occurrences = assembly.occurrences.filter(entry => !removed.has(entry.id));
	removeJoints(assembly, assembly.joints.filter(joint => removed.has(joint.child.occurrence) || removed.has(joint.parent.occurrence)).map(joint => joint.id));
	assembly.rigidGroups = assembly.rigidGroups.flatMap(group => {
		const kept = group.members.filter(member => !removed.has(member.occurrence));
		if (kept.length < 2) return [];
		if (kept[0] === group.members[0]) return [{ ...group, members: kept }];
		// The first member went: keep the others' poses relative to the new first one.
		const base = poseMatrix(kept[0].pose).invert();
		return [{ ...group, members: kept.map(member => ({ ...member, pose: matrixPose(base.clone().multiply(poseMatrix(member.pose))) })) }];
	});
	dropExplodeMoves(assembly, removed);
}

/** Take components out of the explode steps, or out of one; a step left with no moves goes. */
export function dropExplodeMoves(assembly: Assembly, ids: Iterable<number>, stepId?: number): void {
	if (!assembly.explode) return;
	const dropped = new Set(ids);
	assembly.explode.steps = assembly.explode.steps.flatMap(step => {
		if (stepId !== undefined && step.id !== stepId) return [step];
		const moves = step.moves.filter(move => !dropped.has(move.occurrence));
		return moves.length ? [{ ...step, moves }] : [];
	});
}

export function occurrenceName(occurrence: Occurrence, parts: readonly Pick<PartRecord, 'id' | 'name'>[]): string {
	if (occurrence.name) return occurrence.name;
	const part = parts.find(entry => entry.id === occurrence.part);
	return `${part?.name ?? 'Missing part'}:${occurrence.index}`;
}

/** The number of the next copy of `part`. */
export function nextOccurrenceIndex(assembly: Assembly, part: number): number {
	return assembly.occurrences.reduce((max, entry) => entry.part === part ? Math.max(max, entry.index) : max, 0) + 1;
}

/** Place a new copy of `part`. The first copy in an assembly is grounded. */
export function addOccurrence(assembly: Assembly, part: number, pose: Pose = identityPose()): Occurrence {
	const index = nextOccurrenceIndex(assembly, part);
	const occurrence: Occurrence = { id: assembly.nextId++, part, index, pose: structuredClone(pose) };
	if (!assembly.occurrences.length) occurrence.grounded = true;
	assembly.occurrences.push(occurrence);
	return occurrence;
}

/**
 * Make components copies of another part. They keep their pose, grounding, name, groups and joints;
 * a component with its default name takes the next number of its new part. Returns how many changed.
 */
export function replacePart(assembly: Assembly, ids: Iterable<number>, part: number): number {
	const replaced = new Set(ids);
	let index = nextOccurrenceIndex(assembly, part);
	let count = 0;
	for (const occurrence of assembly.occurrences) {
		if (!replaced.has(occurrence.id) || occurrence.part === part) continue;
		occurrence.part = part;
		occurrence.index = index++;
		count++;
	}
	return count;
}

export function poseMatrix(pose: Pose, target = new Matrix4()): Matrix4 {
	return target.compose(new Vector3(...pose.position), new Quaternion(...pose.rotation), new Vector3(1, 1, 1));
}

export function matrixPose(matrix: Matrix4): Pose {
	const position = new Vector3();
	const rotation = new Quaternion();
	matrix.decompose(position, rotation, new Vector3());
	rotation.normalize();
	return { position: clean(position.toArray()), rotation: clean(rotation.toArray()) as Quat };
}

/** The matrix that takes joint frame coordinates to part coordinates. */
export function frameMatrix(frame: Frame, target = new Matrix4()): Matrix4 {
	const x = new Vector3(...frame.x).normalize();
	const z = new Vector3(...frame.z).normalize();
	const y = new Vector3().crossVectors(z, x).normalize();
	x.crossVectors(y, z).normalize();
	return target.makeBasis(x, y, z).setPosition(...frame.origin);
}

export function transformFrame(frame: Frame, matrix: Matrix4): Frame {
	const origin = new Vector3(...frame.origin).applyMatrix4(matrix);
	const x = new Vector3(...frame.x).transformDirection(matrix);
	const z = new Vector3(...frame.z).transformDirection(matrix);
	return { origin: clean(origin.toArray()), x: clean(x.toArray()), z: clean(z.toArray()) };
}

/** Rotation in degrees about the fixed axes X, then Y, then Z, as the Move tool shows it. */
export function poseAngles(pose: Pose): Vec3 {
	const euler = new Euler().setFromQuaternion(new Quaternion(...pose.rotation), 'ZYX');
	return clean([euler.x, euler.y, euler.z].map(value => value * 180 / Math.PI) as Vec3, 1e-7);
}

export function anglesRotation(angles: Vec3): Quat {
	const [x, y, z] = angles.map(value => value * Math.PI / 180);
	return clean(new Quaternion().setFromEuler(new Euler(x, y, z, 'ZYX')).toArray()) as Quat;
}

/** Turn `pose` about `pivot` by `angles`, then move it by `translation`, all in assembly coordinates. */
export function movePose(pose: Pose, pivot: Vec3, translation: Vec3, angles: Vec3): Pose {
	const rotation = new Matrix4().makeRotationFromQuaternion(new Quaternion(...anglesRotation(angles)));
	const move = new Matrix4().makeTranslation(pivot[0] + translation[0], pivot[1] + translation[1], pivot[2] + translation[2])
		.multiply(rotation)
		.multiply(new Matrix4().makeTranslation(-pivot[0], -pivot[1], -pivot[2]));
	return matrixPose(move.multiply(poseMatrix(pose)));
}

function clean<T extends number[]>(values: T, tolerance = 1e-12): T {
	return values.map(value => Math.abs(value) < tolerance ? 0 : value) as T;
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid assembly.');
	return value as Record<string, unknown>;
}

function identifier(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) throw new Error('Invalid assembly.');
	return value;
}

function finiteTuple(value: unknown, length: number): number[] {
	if (!Array.isArray(value) || value.length !== length || !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
		throw new Error('Invalid component position.');
	}
	return value as number[];
}

function readPose(value: unknown): Pose {
	const data = object(value);
	const position = finiteTuple(data.position, 3) as Vec3;
	const rotation = finiteTuple(data.rotation, 4) as Quat;
	const length = Math.hypot(...rotation);
	if (length < 1e-9) throw new Error('Invalid component position.');
	return { position: [...position], rotation: rotation.map(entry => entry / length) as Quat };
}

/** Validate saved assembly data against the document's part identifiers. */
export function readAssembly(value: unknown, parts: ReadonlySet<number>): Assembly {
	const data = object(value);
	if (!Array.isArray(data.occurrences)) throw new Error('Invalid assembly.');
	const ids = new Set<number>();
	const occurrences = data.occurrences.map((value): Occurrence => {
		const entry = object(value);
		const id = identifier(entry.id);
		if (ids.has(id)) throw new Error('Duplicate component identifier.');
		ids.add(id);
		const part = identifier(entry.part);
		if (!parts.has(part)) throw new Error('A component refers to a missing part.');
		const occurrence: Occurrence = { id, part, index: identifier(entry.index), pose: readPose(entry.pose) };
		if (entry.name !== undefined) {
			if (typeof entry.name !== 'string') throw new Error('Invalid component name.');
			const name = entry.name.trim().slice(0, occurrenceNameLimit);
			if (name) occurrence.name = name;
		}
		if (entry.grounded === true) occurrence.grounded = true;
		if (entry.hidden === true) occurrence.hidden = true;
		if (entry.suppressed === true) occurrence.suppressed = true;
		return occurrence;
	});
	const joints = data.joints === undefined ? [] : list(data.joints).map(value => readJoint(value, ids));
	const groups = data.rigidGroups === undefined ? [] : list(data.rigidGroups).map(value => readRigidGroup(value, ids));
	const jointIds = new Set(joints.map(joint => joint.id));
	const links: MotionLink[] = [];
	for (const value of data.motionLinks === undefined ? [] : list(data.motionLinks)) {
		const link = readMotionLink(value, jointIds);
		if (!canLink(links, link.driver, link.driven)) throw new Error('Invalid motion link.');
		links.push(link);
	}
	const explode = data.explode === undefined ? undefined : readExplode(data.explode, ids);
	for (const entry of [...joints, ...groups, ...links, ...explode?.steps ?? []]) {
		if (ids.has(entry.id)) throw new Error('Duplicate assembly identifier.');
		ids.add(entry.id);
	}
	const nextId = identifier(data.nextId);
	if ([...ids].some(id => id >= nextId)) throw new Error('Invalid assembly.');
	return { occurrences, joints, rigidGroups: groups, motionLinks: links, ...explode ? { explode } : {}, nextId };
}

function list(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error('Invalid assembly.');
	return value;
}

function readName(value: unknown): string | undefined {
	if (value === undefined) return;
	if (typeof value !== 'string') throw new Error('Invalid assembly name.');
	return value.trim().slice(0, occurrenceNameLimit) || undefined;
}

function unit(value: unknown): Vec3 {
	const vector = finiteTuple(value, 3) as Vec3;
	const length = Math.hypot(...vector);
	if (length < 1e-9) throw new Error('Invalid joint frame.');
	return vector.map(entry => entry / length) as Vec3;
}

export function readFrame(value: unknown): Frame {
	const data = object(value);
	const frame = { origin: [...finiteTuple(data.origin, 3)] as Vec3, x: unit(data.x), z: unit(data.z) };
	if (Math.abs(new Vector3(...frame.x).dot(new Vector3(...frame.z))) > 1e-6) throw new Error('Invalid joint frame.');
	return frame;
}

function readFaceKey(value: unknown): FaceKey {
	const data = object(value);
	if (typeof data.role !== 'string') throw new Error('Invalid joint reference.');
	return { feature: identifier(data.feature), role: data.role, ...readFacePlace(data.place) }
}

function readReference(value: unknown): BodyPointReference {
	const data = object(value);
	const base = { body: identifier(data.body), face: readFaceKey(data.face) };
	switch (data.kind) {
		case 'faceCenter':
		case 'faceAxisCenter':
			return { kind: data.kind, ...base };
		case 'edgePoint': {
			if (data.at !== 'start' && data.at !== 'end' && data.at !== 'midpoint' && data.at !== 'center') throw new Error('Invalid joint reference.');
			const edge = object(data.edge);
			if (Array.isArray(edge.faces) && edge.faces.length === 2) {
				return { kind: 'edgePoint', ...base, at: data.at, edge: { faces: [readFaceKey(edge.faces[0]), readFaceKey(edge.faces[1])] } };
			}
			if (edge.face !== undefined && typeof edge.border === 'string' && edge.border) {
				return { kind: 'edgePoint', ...base, at: data.at, edge: { face: readFaceKey(edge.face), border: edge.border } };
			}
			if (!isTopologySignature(edge.signature) || typeof edge.index !== 'number' || !Number.isSafeInteger(edge.index) || edge.index < 0) {
				throw new Error('Invalid joint reference.');
			}
			return { kind: 'edgePoint', ...base, at: data.at, edge: { feature: identifier(edge.feature), signature: edge.signature, index: edge.index, ...readEdgeMiddle(edge.middle) } };
		}
		case 'facePoint': {
			const triangle = data.triangle, count = data.triangleCount;
			if (typeof triangle !== 'number' || typeof count !== 'number' || !Number.isSafeInteger(triangle) || !Number.isSafeInteger(count)
				|| triangle < 0 || triangle >= count) throw new Error('Invalid joint reference.');
			return { kind: 'facePoint', ...base, triangle, triangleCount: count, weights: [...finiteTuple(data.weights, 3)] as Vec3 };
		}
	}
	throw new Error('Invalid joint reference.');
}

function readJointOrigin(value: unknown, occurrences: ReadonlySet<number>): JointOrigin {
	const data = object(value);
	const occurrence = identifier(data.occurrence);
	if (!occurrences.has(occurrence)) throw new Error('A joint refers to a missing component.');
	const snap = object(data.snap);
	let parsed: JointSnap;
	if (snap.kind === 'origin' || snap.kind === 'fixed') parsed = { kind: snap.kind };
	else if (snap.kind === 'point') parsed = { kind: 'point', reference: readReference(snap.reference) };
	else if (snap.kind === 'construction') parsed = { kind: 'construction', id: identifier(snap.id) };
	else throw new Error('Invalid joint reference.');
	return { occurrence, snap: parsed, frame: readFrame(data.frame) };
}

function readJoint(value: unknown, occurrences: ReadonlySet<number>): Joint {
	const data = object(value);
	if (!jointTypes.includes(data.type as JointType)) throw new Error('Invalid joint type.');
	if (!axes.includes(data.axis as JointAxis)) throw new Error('Invalid joint axis.');
	if (typeof data.angle !== 'number' || !Number.isFinite(data.angle)) throw new Error('Invalid joint angle.');
	const joint: Joint = {
		id: identifier(data.id),
		index: identifier(data.index),
		type: data.type as JointType,
		child: readJointOrigin(data.child, occurrences),
		parent: readJointOrigin(data.parent, occurrences),
		offset: [...finiteTuple(data.offset, 3)] as Vec3,
		angle: data.angle,
		axis: data.axis as JointAxis,
		values: {},
	};
	if (joint.child.occurrence === joint.parent.occurrence) throw new Error('A joint must join two components.');
	const name = readName(data.name);
	if (name) joint.name = name;
	if (data.flip === true) joint.flip = true;
	if (data.asBuilt === true) joint.asBuilt = true;
	if (data.passive === true && (joint.type === 'revolute' || joint.type === 'slider')) joint.passive = true;
	if (data.suppressed === true) joint.suppressed = true;
	const values = object(data.values ?? {});
	for (const dof of dofs) {
		const entry = values[dof];
		if (entry === undefined) continue;
		if (typeof entry !== 'number' || !Number.isFinite(entry)) throw new Error('Invalid joint value.');
		joint.values[dof] = entry;
	}
	if (data.limits !== undefined) {
		const limits = object(data.limits);
		for (const dof of dofs) {
			if (limits[dof] === undefined) continue;
			const entry = object(limits[dof]);
			const limit: DofLimit = {};
			for (const key of ['min', 'max', 'rest'] as const) {
				const bound = entry[key];
				if (bound === undefined) continue;
				if (typeof bound !== 'number' || !Number.isFinite(bound)) throw new Error('Invalid joint limit.');
				limit[key] = bound;
			}
			if (limit.min !== undefined && limit.max !== undefined && limit.min > limit.max) throw new Error('Invalid joint limit.');
			if (Object.keys(limit).length) (joint.limits ??= {})[dof] = limit;
		}
	}
	if (data.expressions !== undefined) {
		const expressions = object(data.expressions);
		for (const key of [...dofs, 'ox', 'oy', 'oz', 'angle'] as const) {
			const text = expressions[key];
			if (text === undefined) continue;
			if (typeof text !== 'string' || !text.trim() || text.length > 1000) throw new Error('Invalid joint expression.');
			(joint.expressions ??= {})[key] = text;
		}
	}
	return joint;
}

function readDofRef(value: unknown, joints: ReadonlySet<number>): DofRef {
	const data = object(value);
	const joint = identifier(data.joint);
	if (!joints.has(joint)) throw new Error('A motion link refers to a missing joint.');
	if (!dofs.includes(data.dof as Dof)) throw new Error('Invalid motion link.');
	return { joint, dof: data.dof as Dof };
}

function readMotionLink(value: unknown, joints: ReadonlySet<number>): MotionLink {
	const data = object(value);
	const ratio = data.ratio, offset = data.offset ?? 0;
	if (typeof ratio !== 'number' || !Number.isFinite(ratio) || typeof offset !== 'number' || !Number.isFinite(offset)) {
		throw new Error('Invalid motion link.');
	}
	const link: MotionLink = {
		id: identifier(data.id), index: identifier(data.index),
		driver: readDofRef(data.driver, joints), driven: readDofRef(data.driven, joints), ratio, offset,
	};
	const name = readName(data.name);
	if (name) link.name = name;
	return link;
}

function readExplode(value: unknown, occurrences: ReadonlySet<number>): Explode {
	const data = object(value);
	const factor = data.factor;
	if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 0 || factor > 1) throw new Error('Invalid exploded view.');
	const steps = list(data.steps).map((entry): ExplodeStep => {
		const step = object(entry);
		const seen = new Set<number>();
		const moves = list(step.moves).map(item => {
			const move = object(item);
			const occurrence = identifier(move.occurrence);
			if (!occurrences.has(occurrence) || seen.has(occurrence)) throw new Error('Invalid exploded view.');
			seen.add(occurrence);
			return { occurrence, translation: [...finiteTuple(move.translation, 3)] as Vec3 };
		});
		if (!moves.length) throw new Error('Invalid exploded view.');
		const result: ExplodeStep = { id: identifier(step.id), index: identifier(step.index), moves };
		if (step.rotation !== undefined) {
			const rotation = object(step.rotation);
			result.rotation = { pivot: [...finiteTuple(rotation.pivot, 3)] as Vec3, angles: [...finiteTuple(rotation.angles, 3)] as Vec3 };
		}
		return result;
	});
	return { steps, active: data.active === true, factor };
}

function readRigidGroup(value: unknown, occurrences: ReadonlySet<number>): RigidGroup {
	const data = object(value);
	const seen = new Set<number>();
	const members = list(data.members).map(value => {
		const member = object(value);
		const occurrence = identifier(member.occurrence);
		if (!occurrences.has(occurrence) || seen.has(occurrence)) throw new Error('Invalid rigid group.');
		seen.add(occurrence);
		return { occurrence, pose: readPose(member.pose) };
	});
	if (members.length < 2) throw new Error('Invalid rigid group.');
	const group: RigidGroup = { id: identifier(data.id), index: identifier(data.index), members };
	const name = readName(data.name);
	if (name) group.name = name;
	return group;
}
