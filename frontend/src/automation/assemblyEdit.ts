import { Vector3 } from 'three';
import {
	addOccurrence, addRigidGroup, anglesRotation, canLink, clampDof, emptyAssembly, explodedPoses, explodeStepName, identityFrame, insertExplodeStep, jointDofs, jointName, jointTypes, linkName,
	nextJointIndex, occurrenceName, occurrenceNameLimit, poseAngles, poseMatrix, readAssembly, removeJoints, removeOccurrences, replacePart, rigidGroupName, stepEndFactor, transformFrame,
	type Assembly, type Dof, type DofLimit, type DofRef, type ExplodeStep, type Joint, type JointExpressionKey, type JointOrigin, type Occurrence, type Pose,
} from '../assembly';
import type { AssemblySolution, JointStatus } from '../assemblySolver';
import { changeAssembly, originFrame, type SettledAssembly } from '../jointEvaluation';
import { resolveSnap } from '../jointSnaps';
import { numericValue, parameterGraph } from '../parameters';
import type { PartBuild } from '../partBuildService';
import { checkVersion, GivenNames, inOperation, type DocumentHost } from './documentEdit';
import type { PartSource } from './documentReport';
import { MeshReader } from './meshReader';
import { AgentError, type AssemblyEdit, type AssemblyOperation, type ExplodeStepFields, type ItemRef, type JointFields, type JointPlace, type JointPosition, type LinkFields, type NumberOrText } from './protocol';
import { isFields, isTriple, onlyFields, References, type Fields } from './references';

export interface AssemblyHost extends DocumentHost {
	/** Where the joints place the components now, by component. */
	settled(): Promise<SettledAssembly>;
	/** A part's newest build, for joints to find their places on. */
	partBuild(part: PartSource): Promise<PartBuild>;
}

export interface JointProblem {
	id: number;
	name: string;
	problem: string;
}

export interface TriedPosition {
	poses: ReadonlyMap<number, Pose>;
	/** Of the joints that do not get there. */
	problems: JointProblem[];
}

export type Built = <T>(work: Promise<T>) => Promise<T>;

const offsetKeys = ['ox', 'oy', 'oz'] as const;
const round = (value: number) => Math.round(value * 1e4) / 1e4 || 0;
const samePose = (a: Pose | undefined, b: Pose) => a !== undefined && [...a.position, ...a.rotation].every((value, index) => Math.abs(value - [...b.position, ...b.rotation][index]) < 1e-6);
const problems: Partial<Record<JointStatus, string>> = {
	lost: 'The place it was made on is gone from its part.', conflict: 'The other joints do not let it close.',
};

/** Changes a copy of the assembly, with the joints solved after every operation as the Assembly workspace does. */
export class AssemblyDraft {
	assembly: Assembly;
	readonly made: { as?: string; id: number; edited?: boolean }[] = [];
	readonly deleted: { id: number; name: string }[] = [];
	private readonly names = new GivenNames();
	private readonly builds = new Map<number, PartBuild>();
	private solution?: AssemblySolution;
	/** Whether the edit is about the exploded view. */
	private exploding = false;

	constructor(private readonly host: AssemblyHost, private readonly parameters: ReadonlyMap<string, number>, private readonly built: Built, assembly: Readonly<Assembly> | undefined, poses: ReadonlyMap<number, Pose>) {
		this.assembly = structuredClone(assembly ?? emptyAssembly()) as Assembly;
		for (const occurrence of this.assembly.occurrences) occurrence.pose = structuredClone(poses.get(occurrence.id) ?? occurrence.pose);
	}

	get statuses(): ReadonlyMap<number, JointStatus> {
		return this.solution!.joints;
	}

	get solved(): AssemblySolution {
		return this.solution!;
	}

	/** Moves joints on from where they stand now. If they do not get there, all stay where they were. */
	async follow(position: JointPosition): Promise<JointProblem[]> {
		const [assembly, solution] = [structuredClone(this.assembly), this.solution];
		const problems = await this.move(position);
		if (problems.length) [this.assembly, this.solution] = [assembly, solution];
		return problems;
	}

	async settle(change: (assembly: Assembly) => void = () => {}): Promise<void> {
		for (const { part } of this.assembly.occurrences) await this.build(part);
		// From the last solution, so that loops follow a joint that moves far.
		this.solution = changeAssembly(this.assembly, change, {
			parameters: this.parameters, guess: this.solution?.values,
			frame: (origin, { occurrences }) => originFrame(origin, this.builds.get(occurrences.find(({ id }) => id === origin.occurrence)!.part)),
		});
	}

	private async build(part: number): Promise<PartBuild> {
		const known = this.builds.get(part);
		if (known) return known;
		const source = this.host.part(part);
		if (!source) throw new Error(`There is no part ${part}. Parts: ${this.host.document().parts.map(({ id, name }) => `${id} (${name})`).join(', ')}.`);
		const build = await this.built(this.host.partBuild(source));
		this.builds.set(part, build);
		return build;
	}

	async apply(operation: AssemblyOperation): Promise<void> {
		if (operation.op.includes('explode')) this.exploding = true;
		switch (operation.op) {
			case 'add_component': return this.addComponent(operation);
			case 'edit_component': return this.editComponent(operation);
			case 'add_joint': return this.addJoint(operation);
			case 'edit_joint': {
				const joint = this.joint(operation.id);
				const { op: _op, id: _id, ...fields } = operation;
				const next = await this.jointWith(structuredClone(joint), fields);
				await this.settle(({ joints }) => { joints[joints.findIndex(({ id }) => id === joint.id)] = next; });
				this.edited(joint.id);
				return;
			}
			case 'add_motion_link': return this.addLink(operation);
			case 'edit_motion_link': {
				const id = this.names.id(operation.id);
				const link = this.assembly.motionLinks.find(entry => entry.id === id);
				if (!link) throw new Error(`There is no motion link ${id}. ${this.known(this.assembly.motionLinks.map(entry => [entry.id, linkName(entry)]))}`);
				const next = this.linkWith({ ...link }, operation);
				await this.settle(({ motionLinks }) => { motionLinks[motionLinks.findIndex(entry => entry.id === id)] = next; });
				this.edited(id);
				return;
			}
			case 'add_rigid_group': {
				const ids = operation.components.map(ref => this.component(ref).id);
				if (new Set(ids).size < 2) throw new Error('A rigid group has two or more components.');
				const group = addRigidGroup(this.assembly, [...new Set(ids)])!;
				if (operation.name) group.name = operation.name;
				await this.settle();
				this.created(operation.as, group.id);
				return;
			}
			case 'add_explode_step': {
				if (!operation.moves) throw new Error('An explode step needs moves: [{ "components": [id], "translation": [x, y, z] }].');
				this.created(operation.as, this.placeStep({ id: this.assembly.nextId++, ...this.stepWith(operation) }, operation.after).id);
				return;
			}
			case 'edit_explode_step': {
				const { index: _index, ...step } = this.explodeStep(operation.id);
				const next = { ...step, ...this.stepWith(operation, step) };
				if (operation.after === undefined) Object.assign(this.explodeStep(step.id), next);
				else this.placeStep(next, operation.after);
				if (!next.rotation) delete this.explodeStep(step.id).rotation;
				this.edited(step.id);
				return;
			}
			case 'set_explode': {
				const { explode } = this.assembly;
				if (!explode?.steps.length) throw new Error('There is no exploded view yet. Make its steps with add_explode_step.');
				explode.active = operation.shown ?? explode.active;
				explode.factor = operation.factor ?? explode.factor;
				return;
			}
			case 'delete': return this.delete(this.names.id(operation.id), operation.cascade);
		}
	}

	/** Moves joints together, and says which of them do not get there. */
	async move(position: JointPosition): Promise<JointProblem[]> {
		const before = new Map(this.statuses);
		const moved = await Promise.all(position.map(async ({ joint: ref, values }) => {
			const joint = this.joint(ref);
			if (before.get(joint.id) === 'suppressed') throw new Error(`${jointName(joint)} is suppressed, so it moves nothing.`);
			return { joint: await this.jointWith(structuredClone(joint), { values }), asked: Object.entries(values) as [Dof, number][] };
		}));
		await this.settle(({ joints }) => {
			for (const { joint } of moved) joints[joints.findIndex(({ id }) => id === joint.id)] = joint;
		});
		const broken = this.broken(before);
		const missed = moved.flatMap(({ joint, asked }): JointProblem[] => {
			const reached = this.solution!.values.get(joint.id) ?? {};
			const held = asked.find(([dof, value]) => Math.abs((reached[dof] ?? 0) - value) > 1e-3);
			return held && !broken.some(({ id }) => id === joint.id) ? [{ id: joint.id, name: jointName(joint), problem: `The joints around it hold ${held[0]} at ${round(reached[held[0]] ?? 0)}.` }] : [];
		});
		return [...broken, ...missed];
	}

	/** The joints that do not close and did before. */
	broken(before: ReadonlyMap<number, JointStatus>): JointProblem[] {
		return this.assembly.joints.flatMap(joint => {
			const status = this.statuses.get(joint.id)!;
			const problem = problems[status];
			return problem && before.get(joint.id) !== status ? [{ id: joint.id, name: jointName(joint), problem }] : [];
		});
	}

	private known(list: readonly (readonly [number, string])[]): string {
		return list.length ? `There are: ${list.map(([id, name]) => `${id} (${name})`).join(', ')}.` : 'There are none.';
	}

	private name(occurrence: Occurrence): string {
		return occurrenceName(occurrence, this.host.document().parts);
	}

	private component(ref: ItemRef): Occurrence {
		const id = this.names.id(ref);
		const found = this.assembly.occurrences.find(entry => entry.id === id);
		if (!found) throw new Error(`There is no component ${id}. ${this.known(this.assembly.occurrences.map(entry => [entry.id, this.name(entry)]))}`);
		return found;
	}

	private joint(ref: ItemRef): Joint {
		const id = this.names.id(ref);
		const found = this.assembly.joints.find(entry => entry.id === id);
		if (!found) throw new Error(`There is no joint ${id}. ${this.known(this.assembly.joints.map(entry => [entry.id, jointName(entry)]))}`);
		return found;
	}

	private explodeStep(ref: ItemRef): ExplodeStep {
		const id = this.names.id(ref);
		const steps = this.assembly.explode?.steps ?? [];
		const found = steps.find(entry => entry.id === id);
		if (!found) throw new Error(`There is no explode step ${id}. ${this.known(steps.map(entry => [entry.id, explodeStepName(entry)]))}`);
		return found;
	}

	private stepWith({ moves, turn }: ExplodeStepFields, step?: Omit<ExplodeStep, 'index'>): Pick<ExplodeStep, 'moves' | 'rotation'> {
		const next = moves ? moves.flatMap(({ components, translation }) => components.map(ref => ({ occurrence: this.component(ref).id, translation: [...translation] as Pose['position'] }))) : step!.moves;
		const twice = next.find(({ occurrence }, index) => next.findIndex(entry => entry.occurrence === occurrence) !== index);
		if (twice) throw new Error(`${this.name(this.component(twice.occurrence))} is in the moves twice. A step moves a component once.`);
		const rotation = turn === undefined ? step?.rotation : turn && { pivot: [...turn.pivot] as Pose['position'], angles: [...turn.angles] as Pose['position'] };
		return { moves: next, ...(rotation ? { rotation } : { rotation: undefined }) };
	}

	/** Puts a new step, or one of the others, after `after` in the play order. */
	private placeStep({ rotation, ...step }: Omit<ExplodeStep, 'index'>, after: ItemRef | null | undefined): ExplodeStep {
		const explode = this.assembly.explode ??= { steps: [], active: false, factor: 1 };
		const before = after === undefined || after === null ? undefined : this.explodeStep(after);
		if (before?.id === step.id) throw new Error('A step cannot come after itself.');
		explode.steps = explode.steps.filter(({ id }) => id !== step.id);
		const position = after === undefined ? explode.steps.length : before ? explode.steps.indexOf(before) + 1 : 0;
		return insertExplodeStep(this.assembly, position, { ...step, ...(rotation ? { rotation } : {}) });
	}

	private created(as: string | undefined, id: number): void {
		this.names.give(as, id);
		this.made.push({ ...(as ? { as } : {}), id });
	}

	private edited(id: number): void {
		if (!this.made.some(entry => entry.id === id)) this.made.push({ id, edited: true });
	}

	private async addComponent({ as, part, position = [0, 0, 0], rotation = [0, 0, 0], grounded, name }: Extract<AssemblyOperation, { op: 'add_component' }>): Promise<void> {
		const { id: partId } = this.host.part(part) ?? { id: part };
		await this.build(partId);
		const occurrence = addOccurrence(this.assembly, partId, { position: [...position], rotation: anglesRotation([...rotation]) });
		if (grounded) occurrence.grounded = true;
		else if (grounded === false) delete occurrence.grounded;
		if (name?.trim()) occurrence.name = name.trim().slice(0, occurrenceNameLimit);
		await this.settle();
		this.created(as, occurrence.id);
	}

	private async editComponent({ id: ref, part, position, rotation, name, ...flags }: Extract<AssemblyOperation, { op: 'edit_component' }>): Promise<void> {
		const occurrence = this.component(ref);
		const root = this.solution!.roots.get(occurrence.id);
		if ((position || rotation) && root !== undefined && root !== occurrence.id) {
			const holder = this.assembly.occurrences.find(({ id }) => id === root);
			throw new Error(`Joints or a rigid group place ${this.name(occurrence)}, so it has no position of its own. Change the values or the offset of its joint${holder ? `, or move ${this.name(holder)}, which carries it` : ''}.`);
		}
		if (part !== undefined) await this.build(part);
		await this.settle(assembly => {
			if (part !== undefined) replacePart(assembly, [occurrence.id], part);
			occurrence.pose = { position: [...position ?? occurrence.pose.position], rotation: rotation ? anglesRotation([...rotation]) : occurrence.pose.rotation };
			if (name !== undefined) {
				if (name.trim()) occurrence.name = name.trim().slice(0, occurrenceNameLimit);
				else delete occurrence.name;
			}
			for (const key of ['grounded', 'hidden', 'suppressed'] as const) {
				if (flags[key]) occurrence[key] = true;
				else if (flags[key] === false) delete occurrence[key];
			}
		});
		this.edited(occurrence.id);
	}

	/** Where a joint holds a component. Coordinates and directions are those of its part. */
	private async origin({ component, place = 'origin' }: JointPlace, what: string): Promise<JointOrigin> {
		const { id, part } = this.component(component);
		const at = (snap: JointOrigin['snap'], frame = identityFrame()): JointOrigin => ({ occurrence: id, snap, frame });
		if (place === 'origin') return at({ kind: 'origin' });
		if (isTriple(place)) return at({ kind: 'fixed' }, { ...identityFrame(), origin: [...place] });
		if (!isFields(place)) throw new Error(`${what}: place is "origin", [x, y, z], or an object.`);
		const build = await this.build(part);
		let snap: JointOrigin['snap'];
		if (place.construction !== undefined) {
			onlyFields(place, ['construction'], `${what}: place`);
			snap = { kind: 'construction', id: place.construction as number };
		} else {
			const source = this.host.part(part)!;
			const absent = async () => { throw new Error('Joints do not take sketches.'); };
			const { places } = new References({
				project: source.project, geometry: async () => ({ bodies: build.bodies, records: absent, failure: build.failure, problems: build.problems }),
				sketch: absent, projectFace: absent, pieces: absent, unfolds: () => [], sketchNames: () => undefined, mesh: new MeshReader(this.host.meshes),
			});
			// A ref that find_geometry gave for this component names the same face in the part.
			const { component: from, part: _part, ...named } = place;
			if (from !== undefined && from !== id) throw new Error(`${what}: this ref is on component ${String(from)}, not on ${id}.`);
			snap = { kind: 'point', reference: (await places.bodySnap(named, `${what}: place`)).reference };
		}
		const frame = resolveSnap(build, snap);
		if (!frame) throw new Error(`${what}: this place is not on ${source(this.host, part)}.`);
		return at(snap, frame);
	}

	private async addJoint({ op: _op, as, ...fields }: Extract<AssemblyOperation, { op: 'add_joint' }>): Promise<void> {
		if (!fields.child || !fields.parent) throw new Error('A joint needs a child and a parent: { "component": id, "place": … }.');
		if (!fields.type) throw new Error(`A joint needs a type: ${jointTypes.join(', ')}.`);
		const { assembly } = this;
		const blank = { occurrence: 0, snap: { kind: 'origin' as const }, frame: identityFrame() };
		const joint = await this.jointWith({ id: assembly.nextId, index: nextJointIndex(assembly), type: 'rigid', axis: 'z', offset: [0, 0, 0], angle: 0, values: {}, child: blank, parent: blank }, fields);
		await this.settle(next => {
			next.nextId++;
			next.joints.push(joint);
		});
		this.created(as, joint.id);
	}

	/** Sets a number of a joint, or its expression. */
	private setNumber(joint: Joint, key: JointExpressionKey, given: NumberOrText, set: (value: number) => void): void {
		const { [key]: _old, ...expressions } = joint.expressions ?? {};
		if (typeof given === 'string') set(numericValue(given, this.parameters));
		else set(given);
		const next = typeof given === 'string' ? { ...expressions, [key]: given.trim() } : expressions;
		if (Object.keys(next).length) joint.expressions = next;
		else delete joint.expressions;
	}

	private async jointWith(joint: Joint, { child, parent, asBuilt, type, axis, offset, angle, flip, values, limits, name, suppressed }: JointFields): Promise<Joint> {
		if (type) joint.type = type;
		if (axis) joint.axis = axis;
		if (child) joint.child = await this.origin(child, 'child');
		const fixed = asBuilt ?? (joint.asBuilt && !parent);
		if (fixed) {
			if (parent?.place !== undefined) throw new Error('With asBuilt, the parent has no place: the joint is where the child is now. Give parent as { "component": id }.');
			if (asBuilt || child) {
				// The parent's frame is the child's where it stands, so neither moves.
				const holder = parent ? this.component(parent.component) : this.component(joint.parent.occurrence);
				const world = transformFrame(joint.child.frame, poseMatrix(this.component(joint.child.occurrence).pose));
				joint.parent = { occurrence: holder.id, snap: { kind: 'fixed' }, frame: transformFrame(world, poseMatrix(holder.pose).invert()) };
				joint.asBuilt = true;
			}
		} else {
			if (parent) joint.parent = await this.origin(parent, 'parent');
			delete joint.asBuilt;
		}
		if (joint.child.occurrence === joint.parent.occurrence) throw new Error('A joint holds two different components.');
		const free = jointDofs(joint.type, joint.axis);
		const known = (dof: string): dof is Dof => {
			if (free.includes(dof as Dof)) return true;
			throw new Error(free.length ? `A ${joint.type} joint about ${joint.axis} moves in ${free.join(', ')}, not in ${dof}.` : `A ${joint.type} joint does not move.`);
		};
		// Another type or axis moves in other ways.
		joint.values = Object.fromEntries(Object.entries(joint.values).filter(([dof]) => free.includes(dof as Dof)));
		if (joint.limits) joint.limits = Object.fromEntries(Object.entries(joint.limits).filter(([dof]) => free.includes(dof as Dof)));
		if (joint.expressions) joint.expressions = Object.fromEntries(Object.entries(joint.expressions).filter(([key]) => !/^[tr][xyz]$/.test(key) || free.includes(key as Dof)));
		for (const [dof, limit] of Object.entries(limits ?? {})) {
			if (!known(dof)) continue;
			const { [dof]: _old, ...rest } = joint.limits ?? {};
			joint.limits = limit === null ? rest : { ...rest, [dof]: { ...limit } as DofLimit };
		}
		if (joint.limits && !Object.keys(joint.limits).length) delete joint.limits;
		offset?.forEach((value, index) => this.setNumber(joint, offsetKeys[index], value, result => { joint.offset[index] = result; }));
		if (angle !== undefined) this.setNumber(joint, 'angle', angle, result => { joint.angle = result; });
		for (const [dof, value] of Object.entries(values ?? {})) {
			if (!known(dof)) continue;
			const link = this.assembly.motionLinks.find(({ driven }) => driven.joint === joint.id && driven.dof === dof);
			if (link) throw new Error(`${linkName(link)} drives ${dof} of this joint. Set the value of its driver, joint ${link.driver.joint}.`);
			this.setNumber(joint, dof, value, result => { joint.values[dof] = result; });
			const result = joint.values[dof]!;
			if (clampDof(joint, dof, result) !== result) {
				const { min = -Infinity, max = Infinity } = joint.limits![dof]!;
				throw new Error(`${dof} is ${result}, and its limits are ${min} to ${max}.`);
			}
		}
		if (flip) joint.flip = true;
		else if (flip === false) delete joint.flip;
		if (suppressed) joint.suppressed = true;
		else if (suppressed === false) delete joint.suppressed;
		if (name?.trim()) joint.name = name.trim().slice(0, occurrenceNameLimit);
		return joint;
	}

	dof({ joint: ref, dof }: { joint: ItemRef; dof?: Dof }, what: string): DofRef {
		const joint = this.joint(ref);
		const free = jointDofs(joint.type, joint.axis);
		if (dof === undefined && free.length === 1) return { joint: joint.id, dof: free[0] };
		if (!free.includes(dof!)) throw new Error(`${what}: ${jointName(joint)} ${free.length ? `moves in ${free.join(', ')}. Say which with dof.` : 'does not move.'}`);
		return { joint: joint.id, dof: dof! };
	}

	private linkWith<T extends { id: number; driver: DofRef; driven: DofRef; ratio: number; offset: number; name?: string }>(link: T, { driver, driven, ratio, offset, name }: LinkFields): T {
		if (driver) link.driver = this.dof(driver, 'driver');
		if (driven) link.driven = this.dof(driven, 'driven');
		if (ratio !== undefined) link.ratio = ratio;
		if (offset !== undefined) link.offset = offset;
		if (name?.trim()) link.name = name.trim().slice(0, occurrenceNameLimit);
		if (!canLink(this.assembly.motionLinks, link.driver, link.driven, link.id)) throw new Error('These cannot be linked: what is driven has one driver, and links do not go in a circle.');
		return link;
	}

	private async addLink({ as, ...fields }: Extract<AssemblyOperation, { op: 'add_motion_link' }>): Promise<void> {
		if (!fields.driver || !fields.driven) throw new Error('A motion link needs a driver and a driven: { "joint": id, "dof": "rz" }.');
		const { motionLinks, nextId } = this.assembly;
		const none: DofRef = { joint: 0, dof: 'rz' };
		const link = this.linkWith({ id: nextId, index: motionLinks.reduce((max, entry) => Math.max(max, entry.index), 0) + 1, driver: none, driven: none, ratio: 1, offset: 0 }, fields);
		await this.settle(assembly => {
			assembly.nextId++;
			assembly.motionLinks.push(link);
		});
		this.created(as, link.id);
	}

	private async delete(id: number, cascade = false): Promise<void> {
		const { occurrences, joints, motionLinks, rigidGroups } = this.assembly;
		const occurrence = occurrences.find(entry => entry.id === id), joint = joints.find(entry => entry.id === id);
		const link = motionLinks.find(entry => entry.id === id), group = rigidGroups.find(entry => entry.id === id);
		const step = this.assembly.explode?.steps.find(entry => entry.id === id);
		if (step) {
			this.assembly.explode!.steps = this.assembly.explode!.steps.filter(entry => entry !== step);
			this.deleted.push({ id, name: explodeStepName(step) });
			return;
		}
		const usedJoints = occurrence ? joints.filter(({ child, parent }) => child.occurrence === id || parent.occurrence === id) : joint ? [joint] : [];
		const usedLinks = motionLinks.filter(({ driver, driven }) => usedJoints.some(entry => entry.id === driver.joint || entry.id === driven.joint));
		const also = [...(occurrence ? usedJoints : []).map(entry => ({ id: entry.id, name: jointName(entry) })), ...usedLinks.map(entry => ({ id: entry.id, name: linkName(entry) }))];
		const own = occurrence ? this.name(occurrence) : joint ? jointName(joint) : link ? linkName(link) : group ? rigidGroupName(group) : undefined;
		if (own === undefined) throw new Error(`The assembly has no component, joint, motion link, rigid group or explode step ${id}.`);
		if (also.length && !cascade) throw new Error(`${own} is used by ${also.map(({ name }) => name).join(', ')}. With cascade: true, these go too.`);
		await this.settle(assembly => {
			if (occurrence) removeOccurrences(assembly, [id]);
			else if (joint) removeJoints(assembly, [id]);
			else if (link) assembly.motionLinks = motionLinks.filter(entry => entry !== link);
			else assembly.rigidGroups = rigidGroups.filter(entry => entry !== group);
		});
		this.deleted.push({ id, name: own }, ...also);
	}

	/** What was made or changed, as get_document shows it, and with the places of new joints. */
	report(before: ReadonlyMap<number, Pose>): Record<string, unknown> {
		const { occurrences, joints, motionLinks, rigidGroups } = this.assembly;
		const placed = (origin: JointOrigin) => transformFrame(origin.frame, poseMatrix(occurrences.find(({ id }) => id === origin.occurrence)!.pose));
		const at = (origin: JointOrigin) => {
			const { origin: point, z } = placed(origin);
			return { component: origin.occurrence, at: point.map(round), z: z.map(round) };
		};
		/** Which way the joint moves, in the assembly. */
		const axis = ({ type, axis: name = 'z', parent }: Joint) => {
			if (type === 'rigid' || type === 'ball') return {};
			const { x, z } = placed(parent);
			const [along, up] = [new Vector3(...x), new Vector3(...z)];
			const direction = name === 'x' ? along : name === 'y' ? up.cross(along) : up;
			return { axis: direction.toArray().map(round) };
		};
		const component = (occurrence: Occurrence) => ({
			id: occurrence.id, name: this.name(occurrence), position: occurrence.pose.position.map(round), angles: poseAngles(occurrence.pose).map(round),
			...(occurrence.grounded ? { grounded: true } : {}),
		});
		const describe = (id: number): Fields | undefined => {
			const occurrence = occurrences.find(entry => entry.id === id), joint = joints.find(entry => entry.id === id), link = motionLinks.find(entry => entry.id === id);
			if (occurrence) return { kind: 'component', ...component(occurrence), part: occurrence.part };
			if (joint) {
				const problem = problems[this.statuses.get(id)!];
				return {
					kind: 'joint', id, name: jointName(joint), type: joint.type, child: at(joint.child), parent: at(joint.parent), ...axis(joint),
					values: Object.fromEntries(jointDofs(joint.type, joint.axis).map(dof => [dof, round((this.solution!.values.get(joint.id) ?? joint.values)[dof] ?? 0)])), ...(problem ? { problem } : {}),
				};
			}
			if (link) return { kind: 'motion_link', id, name: linkName(link) };
			const { explode } = this.assembly;
			const step = explode?.steps.find(entry => entry.id === id);
			if (step) {
				const shown = explodedPoses(new Map(occurrences.map(entry => [entry.id, entry.pose])), { ...explode!, active: true, factor: stepEndFactor(explode!, explode!.steps.indexOf(step)) });
				return {
					kind: 'explode_step', id, name: explodeStepName(step),
					leaves: step.moves.map(({ occurrence }) => {
						const entry = occurrences.find(({ id }) => id === occurrence)!;
						return { id: occurrence, name: this.name(entry), position: shown.get(occurrence)!.position.map(round), ...(step.rotation ? { angles: poseAngles(shown.get(occurrence)!).map(round) } : {}) };
					}),
				};
			}
			const group = rigidGroups.find(entry => entry.id === id);
			// A step whose components were all deleted went with them.
			return group && { kind: 'rigid_group', id, name: rigidGroupName(group) };
		};
		const made = this.made.filter(({ id }) => !this.deleted.some(entry => entry.id === id)).flatMap(({ as, id, edited }) => {
			const entry = describe(id);
			return entry ? [{ ...(as ? { as } : {}), ...entry, edited }] : [];
		});
		const list = (edited: boolean) => made.filter(entry => Boolean(entry.edited) === edited).map(({ edited: _edited, ...entry }) => entry);
		const moved = occurrences.filter(({ id, pose }) => before.has(id) && !samePose(before.get(id), pose));
		const { explode } = this.assembly;
		const free = occurrences.filter(({ id, suppressed }) => !suppressed && !this.solution!.fixed.has(id));
		return {
			...(list(false).length ? { created: list(false) } : {}), ...(list(true).length ? { edited: list(true) } : {}),
			...(this.deleted.length ? { deleted: this.deleted } : {}), ...(moved.length ? { moved: moved.map(component) } : {}),
			...(free.length ? { notHeld: free.map(entry => this.name(entry)) } : {}),
			...(this.exploding && explode ? { explode: { shown: explode.active, factor: explode.factor, steps: explode.steps.length } } : {}),
		};
	}
}

/** Where the components go with the joints in each position, and which joints cannot get there. The document stays as it is. */
export async function tryPositions(host: AssemblyHost, positions: readonly JointPosition[], built: Built): Promise<TriedPosition[]> {
	const { assembly, activePart } = host.document();
	const { values: parameters } = parameterGraph(host.part(activePart)!.project.parameters);
	const { poses } = await built(host.settled());
	const tried: TriedPosition[] = [];
	for (const [index, position] of positions.entries()) {
		const draft = new AssemblyDraft(host, parameters, built, assembly, poses);
		await draft.settle();
		try {
			const problems = await draft.move(position);
			tried.push({ poses: new Map(draft.assembly.occurrences.map(({ id, pose }) => [id, pose])), problems });
		} catch (error) {
			throw error instanceof AgentError ? error : new AgentError('invalid_request', `Position ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return tried;
}

const source = (host: AssemblyHost, part: number) => host.part(part)?.name ?? `part ${part}`;

/** Edits the assembly on a copy, which the document takes over as one undoable step if every joint closes. */
export async function editAssembly(host: AssemblyHost, { expectedVersion, label, operations, dryRun = false, allowBroken = false }: AssemblyEdit, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	checkVersion(host, expectedVersion, signal);
	const { assembly, parts, activePart } = host.document();
	const { values: parameters } = parameterGraph(host.part(activePart)!.project.parameters);
	const draft = new AssemblyDraft(host, parameters, built, assembly, (await built(host.settled())).poses);
	await draft.settle();
	const before = new Map(draft.assembly.occurrences.map(({ id, pose }) => [id, structuredClone(pose)]));
	const known = new Map(draft.statuses);
	for (const [index, operation] of operations.entries()) {
		checkVersion(host, expectedVersion, signal);
		await inOperation(index, operation.op, () => draft.apply(operation));
	}
	const broken = draft.broken(known);
	if (broken.length && !allowBroken) {
		throw new AgentError('build_failed', `The joints do not fit together. ${broken.map(({ name, problem }) => `“${name}”: ${problem}`).join(' ')} Nothing was changed. Correct the edit, or make it anyway with allowBroken: true.`, { problems: broken });
	}
	const next = readAssembly(draft.assembly, new Set(parts.map(({ id }) => id)));
	const report = draft.report(before);
	if (!dryRun) {
		checkVersion(host, expectedVersion, signal);
		if (!await host.changeDocument(state => ({ ...state, assembly: next }), label)) throw new AgentError('busy', 'MirCAD could not take the change now. Nothing was changed. Try again.');
	}
	return { applied: !dryRun, version: host.document().version, ...report };
}

/** How joints work, for `describe_operations`. */
export const assemblyGuide = {
	summary: 'Components, joints, motion links, rigid groups and the exploded view, for edit_assembly.',
	components: 'A component is a placed copy of a part: position is where the origin of the part goes, rotation is degrees about the axes of the assembly, which stay still: about X first, then Y, then Z. angles in the answers are the same. The first one is grounded: it stays where it is, and joints carry the others from it. A component held by a joint moves with the values of the joint, not by its position.',
	joint: {
		how: 'A joint puts a place on the child onto a place on the parent. A place has a point and a direction Z: the normal of a face, the axis of a hole, a shaft or a circle. The two Z point at each other, as those of two faces that touch; flip: true makes them the same. So leave flip out when one part lies on the other, and if the child comes out upside down, change flip.',
		direction: 'A positive turn is counterclockwise when axis points at you, and a positive slide goes along axis; it is the child that moves. The answer gives axis as a direction in the assembly: check it, and with dryRun where the component then stands. If the joint moves the wrong way, use negative values and limits: { "rx": { "min": -100, "max": 0 } }.',
		place: '"origin" of the part, with its Z; { "face": ref or filter }: the middle of a planar face, or of the axis of a round one; { "edge": ref or filter, "at": "center", "midpoint", "start" or "end" }; { "snap": [x, y, z] }: the vertex, edge middle or center nearest to this; { "construction": id }, an axis of which has Z along it; or [x, y, z]. All in the coordinates of the part, as it was modelled. The answer tells where each place is in the assembly.',
		asBuilt: 'true joins two components as they stand now, and neither moves: give the child its place, and the parent only its component. The joint then has the axes of the place on the child. This suits parts that are placed already.',
		types: {
			rigid: 'no motion', revolute: 'turns about axis', slider: 'slides along axis', cylindrical: 'turns about and slides along axis',
			pinSlot: 'turns about axis, and slides along the axis after it (for z, x)', planar: 'slides on the plane square to axis, and turns in it', ball: 'turns every way',
		},
		axis: 'x, y or z (default) of the place on the parent. Its Z is the direction above. The X of a face is along the X of the part, unless the face looks along it: then along Y. '
			+ 'On a straight edge, Z is the normal of one of the two faces beside it, not the edge; the answer tells which. For a hinge there, take the axis that runs along the edge: x for an edge along the X of the part, and y for the others, unless Z is along X and the edge along Y, which is x too.',
		values: 'Where the joint stands: rx, ry, rz in degrees and tx, ty, tz in mm, those of its type and axis: { "rz": 30 }. limits are { "rz": { "min": 0, "max": 110, "rest": 0 } }, and null takes one away.',
		offset: '[x, y, z] moves the child along the axes of the parent place; angle turns it about Z.',
		expressions: 'Text in place of a number of values, offset and angle is an expression with parameters of the document.',
	},
	motion_link: 'driven = ratio × driver + offset, each a degree of freedom of a joint: { "joint": id, "dof": "rz" }. For gears: ratio -20/40.',
	explode: 'The exploded view is a list of steps that play one after another, over where the joints place the components: joints, checks and exports do not see it. '
		+ 'add_explode_step has moves: [{ "components": [ids], "translation": [x, y, z] }], in mm along the axes of the assembly and on top of the steps before, and turn: { "pivot": [x, y, z], "angles": [x, y, z] } for all of its components, made before they move; null takes it away. '
		+ 'It comes last, unless after gives the id of a step, or null for the first place. The answer tells where a step leaves its components. set_explode { "shown": true, "factor": 1 } shows the components exploded: factor 0.5 is half way through all steps, 0 is assembled. A new exploded view is not shown.',
	example: [
		{ op: 'add_component', as: 'base', part: 1 },
		{ op: 'add_component', as: 'arm', part: 2 },
		{
			op: 'add_joint', as: 'pivot', type: 'revolute', child: { component: '$arm', place: { face: { type: 'cylinder', side: 'inside', near: [0, 0, 0] } } },
			parent: { component: '$base', place: { face: { type: 'cylinder', side: 'outside', near: [0, 0, 10] } } }, flip: true, limits: { rz: { min: -90, max: 90 } }, values: { rz: 30 },
		},
		{ op: 'add_explode_step', moves: [{ components: ['$arm'], translation: [0, 0, 40] }] },
	] satisfies AssemblyOperation[],
};
