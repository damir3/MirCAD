import type { Point3 } from '../../modelProtocol';
import { controlLabels } from '../camMachine';
import { toolName } from '../camTool';
import { placeOnMove } from '../pathMath';
import type { ToolMove } from '../toolpath';
import { compareProgram, type ExpectedOperation } from './check';
import { dialects } from './dialect';
import { readProgram } from './reader';
import { writePrograms, type PostFile, type PostJob } from './writer';

export interface PostedProgram {
	/** Nothing when there are problems: a wrong program is not given out. */
	files: PostFile[];
	problems: string[];
	/** What the user should know before running it. */
	warnings: string[];
	/** How far the files are from the toolpaths, in mm, as they were read back. */
	off: number;
}

/** How far the tip goes along each axis. */
export function pathBox(paths: readonly (readonly ToolMove[])[]): { min: Point3; max: Point3 } {
	const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
	const add = (place: Point3) => {
		for (const axis of [0, 1, 2] as const) {
			min[axis] = Math.min(min[axis], place[axis]);
			max[axis] = Math.max(max[axis], place[axis]);
		}
	};
	for (const moves of paths) {
		moves.forEach((move, index) => {
			const before = moves[index - 1];
			if (move.kind === 'arc' && before) for (let step = 1; step < 16; step++) add(placeOnMove([before.x, before.y, before.z], move, step / 16));
			add([move.x, move.y, move.z]);
		});
	}
	return { min, max };
}

const size = new Intl.NumberFormat('en', { maximumFractionDigits: 1, useGrouping: false });

/** Write the programs of a setup, read them back and compare what they do with the toolpaths. */
export function postProgram(job: PostJob): PostedProgram {
	const { machine, operations, offset } = job, dialect = dialects[machine.control], control = controlLabels[machine.control];
	const problems: string[] = [], warnings = new Set<string>();
	const numbers = new Map<number, number>();
	for (const { name, tool, moves, cycles, speed } of operations) {
		const taps = cycles.some(({ kind }) => kind === 'tap');
		if (moves[0]?.kind !== 'rapid') problems.push(`${name}: There are no moves.`);
		if (taps && dialect.tap === 'none') problems.push(`${name}: ${control} cannot tap. Suppress the operation, and cut the threads by hand.`);
		if (taps && dialect.tap === 'floating') warnings.add(`${name}: ${control} does not turn the spindle with the feed in G84. Use a floating tap holder.`);
		if (tool.number > dialect.highestTool) problems.push(`${name}: ${control} has no tools above T${dialect.highestTool}.`);
		if ((numbers.get(tool.number) ?? tool.id) !== tool.id) problems.push(`${name}: Another tool has the number T${tool.number} too.`);
		numbers.set(tool.number, tool.id);
		if (speed > machine.maxSpeed) warnings.add(`${name}: The spindle goes up to ${machine.maxSpeed} rpm, not ${Math.round(speed)}.`);
		if (speed < machine.minSpeed) warnings.add(`${name}: The spindle goes from ${machine.minSpeed} rpm, not ${Math.round(speed)}.`);
		const feed = moves.reduce((most, move) => move.kind === 'rapid' ? most : Math.max(most, move.feed), 0);
		if (feed > machine.maxFeed) warnings.add(`${name}: The machine cuts at up to ${machine.maxFeed} mm/min, not ${size.format(feed)}.`);
	}
	if (!operations.length) problems.push('The setup has no operations.');
	if (problems.length) return { files: [], problems, warnings: [...warnings], off: 0 };

	const { min, max } = pathBox(operations.map(({ moves }) => moves));
	(['x', 'y', 'z'] as const).forEach((axis, index) => {
		const way = max[index] - min[index];
		if (way > machine.travel[axis] + 1e-6) warnings.add(`The tool goes ${size.format(way)} mm in ${axis.toUpperCase()}, and the machine only ${size.format(machine.travel[axis])} mm.`);
	});
	if (machine.coolant === 'mist' && (machine.control === 'grbl' || machine.control === 'fluidnc')) warnings.add(`${control} knows M7 only if it is set up for it.`);

	const files = writePrograms(job);
	let off = 0;
	for (const file of files) {
		const expected = file.operations.map((index, place): ExpectedOperation => {
			const { name, tool, speed, moves } = operations[index];
			const fresh = !place || operations[file.operations[place - 1]].tool.id !== tool.id;
			return { name, speed, moves, fresh, ...(/\bM6\b/.test(file.text) ? { tool: tool.number } : {}) };
		});
		const compared = compareProgram(expected, readProgram(file.text), offset);
		if ('problem' in compared) problems.push(`${file.name} was not written right. ${compared.problem}`);
		else off = Math.max(off, compared.off);
	}
	return { files: problems.length ? [] : files, problems, warnings: [...warnings], off };
}

/** The tools of a program in the order they are first used. */
export const programTools = ({ operations }: Pick<PostJob, 'operations'>) => [...new Map(operations.map(({ tool }) => [tool.id, tool])).values()].map(tool => ({ tool, name: toolName(tool) }));
