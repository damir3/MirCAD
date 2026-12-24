import { Vector3 } from 'three';
import { isValidParameterName } from '../../../vendor/svg-sketcher/src/math/expression';
import { jointDofs, jointName, poseAngles, poseMatrix, type Dof } from '../assembly';
import { findCylinders } from '../assemblyCylinders';
import { numericValue, parameterGraph } from '../parameters';
import { AssemblyDraft, type AssemblyHost, type Built, type JointProblem } from './assemblyEdit';
import { AgentError, type MotionRequest, type Triple } from './protocol';

const round = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
const invalid = (message: string) => new AgentError('invalid_request', message);
const longestList = 50;
/** How long the steps may hold the page up at a time, in ms. */
const longestTurn = 100;

/** Lets the page, or a cancellation, have its turn. Timers would wait too long in a tab in the background. */
const pause = () => new Promise<void>(resolve => {
	const { port1, port2 } = new MessageChannel();
	port1.onmessage = () => {
		port1.close();
		resolve();
	};
	port2.postMessage(null);
});

/** The lowest and the highest value on the way, and the steps they were at. */
class Range {
	min = Infinity;
	max = -Infinity;
	private readonly at = { min: 0, max: 0 };

	add(value: number, step: number): void {
		if (value < this.min) [this.min, this.at.min] = [value, step];
		if (value > this.max) [this.max, this.at.max] = [value, step];
	}

	get moves(): boolean { return this.max - this.min > 1e-6; }

	report() {
		return { min: round(this.min), max: round(this.max), atStep: [this.at.min, this.at.max] };
	}
}

/** Evenly spread over the steps, with the first and the last. */
function listed(steps: number, rows: number): ReadonlySet<number> {
	if (rows < 2) return new Set(rows ? [steps] : []);
	return new Set(Array.from({ length: rows }, (_, index) => Math.round(index * steps / (rows - 1))));
}

/** Takes joints through a range on a copy of the assembly, and tells how the others follow. */
export async function tryMotion(host: AssemblyHost, { drive, steps, watch, expect, rows }: MotionRequest, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const { assembly, activePart, version } = host.document();
	if (!assembly?.joints.length) throw new AgentError('not_found', 'The assembly has no joints to move.');
	const { values: parameters } = parameterGraph(host.part(activePart)!.project.parameters);
	const draft = new AssemblyDraft(host, parameters, built, assembly, (await built(host.settled())).poses);
	await draft.settle();

	const asked = <T>(find: () => T): T => {
		try {
			return find();
		} catch (error) {
			throw error instanceof AgentError ? error : invalid(error instanceof Error ? error.message : String(error));
		}
	};
	const taken = new Set(parameters.keys());
	const name = (as: string, names = [as]) => {
		const { isValid, error } = isValidParameterName(as);
		if (!isValid) throw invalid(`"${as}" cannot be a name: ${error}.`);
		for (const entry of names) {
			if (taken.has(entry)) throw invalid(`There is a parameter or a value ${entry} already. Give another name with as.`);
			taken.add(entry);
		}
		return as;
	};
	const value = (joint: number, dof: Dof) => draft.solved.values.get(joint)?.[dof] ?? 0;

	const drives = drive.map(({ joint, dof, from, to, as }, index) => {
		const ref = asked(() => draft.dof({ joint, dof }, `Drive ${index + 1}`));
		const driven = draft.assembly.joints.find(({ id }) => id === joint)!;
		if (driven.passive) throw invalid(`${jointName(driven)} follows its linkage, so it cannot drive. Drive the joint that the linkage turns.`);
		return { ...ref, from: from ?? value(ref.joint, ref.dof), to, as: name(as ?? `j${ref.joint}_${ref.dof}`) };
	});
	const axes = ['x', 'y', 'z', 'rx', 'ry', 'rz'] as const;
	/** Each tells its values by name, and what a row shows of them. */
	const watched = watch.map((entry, index) => {
		if ('joint' in entry) {
			const { joint, dof } = asked(() => draft.dof(entry, `Watch ${index + 1}`));
			const as = name(entry.as);
			return { as, ranges: [new Range()], read: () => ({ numbers: [value(joint, dof)], names: [as], shown: round(value(joint, dof)) }) };
		}
		if (!draft.assembly.occurrences.some(({ id }) => id === entry.component)) throw new AgentError('not_found', `The assembly has no component ${entry.component}. get_document lists them.`);
		const names = axes.map(axis => `${entry.as}_${axis}`);
		const as = name(entry.as, names);
		return {
			as, ranges: [new Range(), new Range(), new Range()], read: () => {
				const { pose } = draft.assembly.occurrences.find(({ id }) => id === entry.component)!;
				const at = new Vector3(...entry.at ?? [0, 0, 0]).applyMatrix4(poseMatrix(pose)).toArray() as Triple;
				const angles = poseAngles(pose);
				return { numbers: [...at, ...angles], names, shown: { at: at.map(round), angles: angles.map(round) } };
			},
		};
	});

	const joints = draft.assembly.joints.flatMap(joint => jointDofs(joint.type, joint.axis).map(dof => ({ id: joint.id, name: jointName(joint), dof, range: new Range() })));
	const checks = expect.map(entry => ({ ...entry, error: 0, worst: undefined as Record<string, number> | undefined, failed: 0 }));
	const missed: { step: number; drive: Record<string, number>; problems: JointProblem[] }[] = [];
	const shown = listed(steps, rows);
	const table: Record<string, unknown>[] = [];
	let reached = 0, turn = performance.now();
	for (let step = 0; step <= steps; step++) {
		if (performance.now() - turn > longestTurn) {
			await pause();
			turn = performance.now();
		}
		if (signal?.aborted) throw new AgentError('failed', 'Cancelled.');
		const given = drives.map(({ from, to }) => step === steps ? to : from + (to - from) * step / steps);
		const driven = Object.fromEntries(drives.map(({ as }, index) => [as, given[index]]));
		const inputs = Object.fromEntries(Object.entries(driven).map(([as, number]) => [as, round(number)]));
		const position = new Map<number, Partial<Record<Dof, number>>>();
		drives.forEach(({ joint, dof }, index) => position.set(joint, { ...position.get(joint), [dof]: given[index] }));
		let problems: JointProblem[];
		try {
			problems = await draft.follow([...position].map(([joint, values]) => ({ joint, values })));
		} catch (error) {
			throw error instanceof AgentError ? error : invalid(`Step ${step}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (problems.length) {
			missed.push({ step, drive: inputs, problems });
			if (shown.has(step)) table.push({ step, ...inputs, notReached: true });
			continue;
		}
		reached++;
		for (const { id, dof, range } of joints) range.add(value(id, dof), step);
		const known = new Map([...parameters, ...Object.entries(driven)]);
		const row: Record<string, unknown> = { step, ...inputs };
		for (const { as, ranges, read } of watched) {
			const { numbers, names, shown: told } = read();
			names.forEach((entry, index) => known.set(entry, numbers[index]));
			ranges.forEach((range, index) => range.add(numbers[index], step));
			row[as] = told;
		}
		for (const check of checks) {
			const [is, equals] = [check.value, check.equals].map(text => {
				try {
					return numericValue(text, known);
				} catch (error) {
					throw invalid(`"${text}" at step ${step}: ${error instanceof Error ? error.message : String(error)} Names: ${[...known.keys()].join(', ')}.`);
				}
			});
			const error = Math.abs(is - equals);
			if (error > check.tolerance) check.failed++;
			if (!check.worst || error > check.error) Object.assign(check, { error, worst: { step, value: round(is), equals: round(equals) } });
		}
		if (shown.has(step)) table.push(row);
	}

	const cylinders = findCylinders(draft.assembly, draft.solved).list;
	const moving = joints.filter(({ range }) => range.moves);
	return {
		version, positions: steps + 1, reached,
		ok: !missed.length && checks.every(({ failed }) => !failed),
		...(missed.length ? { notReached: { count: missed.length, first: missed[0], ...(missed.length > 1 ? { lastStep: missed.at(-1)!.step } : {}) } } : {}),
		...(checks.length ? {
			// With no step reached, nothing was compared.
			expect: checks.map(({ value: is, equals, tolerance, error, worst, failed }) => ({ value: is, equals, ok: reached > 0 && !failed, tolerance, largestError: error, ...(worst ? { worst } : {}), ...(failed ? { failedPositions: failed } : {}) })),
		} : {}),
		...(reached && watched.length ? { ranges: Object.fromEntries(watched.map(({ as, ranges }) => [as, ranges.length === 1 ? ranges[0].report() : Object.fromEntries(ranges.map((range, index) => [axes[index], range.report()]))])) } : {}),
		joints: moving.slice(0, longestList).map(({ range, ...joint }) => ({ ...joint, ...range.report() })),
		...(moving.length > longestList ? { moreJoints: moving.length - longestList } : {}),
		...(cylinders.length ? { cylinders: cylinders.map(({ slider, pivot }) => ({ stroke: slider.id, turns: pivot.id })) } : {}),
		...(table.length ? { rows: table } : {}),
	};
}
