import type { Point3 } from '../../modelProtocol';
import { controlLabels, type CamMachine } from '../camMachine';
import { toolName, type CamTool } from '../camTool';
import { arcSweep, placeOnMove } from '../pathMath';
import { programWarning } from '../programRisk';
import type { DrillCycleMoves, ToolMove } from '../toolpath';
import { dialects, type Dialect } from './dialect';

/** An operation of a program, with its toolpath. */
export interface PostOperation {
	name: string;
	tool: CamTool;
	speed: number;
	moves: readonly ToolMove[];
	cycles: readonly DrillCycleMoves[];
}

export interface PostJob {
	document: string;
	setup: string;
	machine: CamMachine;
	/** The work offset, 54 to 59. */
	offset: number;
	/** The program number, where the control has one. The files of one job count on from it. */
	program: number;
	operations: readonly PostOperation[];
}

export interface PostFile {
	name: string;
	text: string;
	/** Which operations of the job are in it. */
	operations: number[];
	program?: number;
}

type Arc = Extract<ToolMove, { kind: 'arc' }>;

/** Coordinates have three decimals, as far as most controls go. */
const grid = (value: number) => Math.round(value * 1000) / 1000 || 0;
/** How far a written arc may pass from where it should, and how far a line may be from a short arc, in mm. */
const arcSlack = 0.0015, lineSlack = 0.0005;
/** Centers farther away lose digits in the controls that count in short numbers, and rounding bends smaller arcs too much. */
const largestRadius = 2000, smallestRadius = 0.05;
const lineLimit = 78;

/** Only plain letters get through every control and its display. */
export function plainText(text: string, capitals = false): string {
	const plain = text.replace(/[Øø⌀]/g, 'D').replace(/×/g, 'x').replace(/°/g, ' deg').normalize('NFKD').replace(/[()[\]{}]/g, ' ').replace(/[^\x20-\x7e]/g, '').replace(/[%;~!?$#*"'`\\|<>^@&]/g, '')
		.replace(/\s+/g, ' ').trim();
	return capitals ? plain.toUpperCase() : plain;
}

/** Rapid moves that change all axes at once may not go straight: up comes first, and down last. */
export function squareRapid([x, y, z]: Point3, to: Point3): Point3[] {
	const over = Math.abs(to[0] - x) > 1e-9 || Math.abs(to[1] - y) > 1e-9;
	if (!over || Math.abs(to[2] - z) < 1e-9) return [to];
	return to[2] > z ? [[x, y, to[2]], to] : [[to[0], to[1], z], to];
}

/** Writes the blocks of one file. What a control remembers is not written again. */
class BlockWriter {
	readonly lines: string[] = [];
	private place: [number | undefined, number | undefined, number | undefined] = [undefined, undefined, undefined];
	private motion = '';
	private feed = '';

	constructor(private readonly dialect: Dialect) {}

	number(value: number): string {
		const text = String(grid(value));
		return this.dialect.points && !text.includes('.') ? `${text}.` : text;
	}

	block(text: string): void {
		this.lines.push(text);
	}

	comment(text: string): void {
		const plain = plainText(text, this.dialect.capitals).slice(0, lineLimit - 2).trim();
		if (plain) this.lines.push(`(${plain})`);
	}

	/** The machine moved, or somebody moved it: everything is written again. */
	forget(): void {
		this.place = [undefined, undefined, undefined];
		this.motion = this.feed = '';
	}

	private axes(to: Partial<Record<0 | 1 | 2, number>>, always = false): string[] {
		return ([0, 1, 2] as const).flatMap(axis => {
			const value = to[axis];
			if (value === undefined) return [];
			const next = grid(value);
			if (!always && this.place[axis] === next) return [];
			this.place[axis] = next;
			return [`${'XYZ'[axis]}${this.number(next)}`];
		});
	}

	private feedWord(feed: number): string[] {
		const word = `F${this.number(feed)}`;
		if (word === this.feed) return [];
		this.feed = word;
		return [word];
	}

	private write(motion: string, words: readonly string[], always = false): void {
		this.lines.push([...always || motion !== this.motion ? [motion] : [], ...words].join(' '));
		this.motion = motion;
	}

	rapid(to: Partial<Record<0 | 1 | 2, number>>, before = ''): void {
		const words = this.axes(to, Boolean(before));
		if (words.length) this.write('G0', before ? [before, ...words] : words, Boolean(before));
	}

	line([x, y, z]: Point3, feed: number): void {
		const words = this.axes([x, y, z]);
		if (words.length) this.write('G1', [...words, ...this.feedWord(feed)]);
	}

	arc(from: Point3, move: Arc): void {
		const [cx, cy] = move.center, sweep = arcSweep(from, move);
		const radius = Math.hypot(from[0] - cx, from[1] - cy);
		const [startX, startY] = [grid(from[0]), grid(from[1])], [endX, endY] = [grid(move.x), grid(move.y)];
		const [i, j] = [grid(cx - startX), grid(cy - startY)];
		// The same arc as the control will see it. Rounded, a short one may end where it starts, which would be a full turn.
		const seen: Arc = { ...move, x: endX, y: endY, center: [startX + i, startY + j] };
		const off = (share: number) => {
			const [[x, y], [seenX, seenY]] = [placeOnMove(from, move, share), placeOnMove([startX, startY, from[2]], seen, share)];
			return Math.hypot(x - seenX, y - seenY);
		};
		if (radius > largestRadius || radius < smallestRadius || [0.25, 0.5, 0.75].some(share => off(share) > arcSlack)) {
			if (radius * (1 - Math.cos(Math.min(Math.PI, Math.abs(sweep)) / 2)) < lineSlack) return this.line([move.x, move.y, move.z], move.feed);
			const middle = placeOnMove(from, move, 0.5);
			this.arc(from, { ...move, x: middle[0], y: middle[1], z: middle[2] });
			return this.arc(middle, move);
		}
		const words = [...this.axes([move.x, move.y], true), ...this.axes({ 2: move.z })];
		if (i) words.push(`I${this.number(i)}`);
		if (j) words.push(`J${this.number(j)}`);
		this.write(move.clockwise ? 'G2' : 'G3', [...words, ...this.feedWord(move.feed)], true);
	}

	/** A hole, as the first of a cycle or as one more of it. The tool ends where it was before the first. */
	cycle(code: string, { x, y, z, from, peck, feed }: DrillCycleMoves, first: boolean): void {
		const [holeX, holeY] = [`X${this.number(x)}`, `Y${this.number(y)}`];
		if (first) {
			this.lines.push(['G98', code, holeX, holeY, `Z${this.number(z)}`, `R${this.number(from)}`, ...peck > 0 ? [`Q${this.number(peck)}`] : [], `F${this.number(feed)}`].join(' '));
			this.feed = `F${this.number(feed)}`;
		} else this.lines.push(`${holeX} ${holeY}`);
		this.place[0] = grid(x);
		this.place[1] = grid(y);
	}

	endCycle(): void {
		this.lines.push('G80');
		this.motion = '';
	}
}

/** What comes after each other without a change of the tool. */
function byTool(operations: readonly PostOperation[]): number[][] {
	const groups: number[][] = [];
	operations.forEach((operation, index) => {
		const last = groups.at(-1);
		if (last && operations[last[0]].tool.id === operation.tool.id) last.push(index);
		else groups.push([index]);
	});
	return groups;
}

/** A cycle that the control makes, and where it ends among the moves. */
const sameCycle = (a: DrillCycleMoves, b: DrillCycleMoves) =>
	a.kind === b.kind && ([['z', 'z'], ['from', 'from'], ['peck', 'peck'], ['feed', 'feed']] as const).every(([key]) => grid(a[key]) === grid(b[key]));

function writeMoves(out: BlockWriter, { moves, cycles, speed }: PostOperation, dialect: Dialect, start: number): void {
	const at = (index: number): Point3 => [moves[index].x, moves[index].y, moves[index].z];
	const starts = new Map(cycles.filter(({ kind }) => dialect.cycles[kind]).map(cycle => [cycle.first, cycle]));
	/** Whether a move only goes up or down over the place before it. */
	const upright = (index: number) => moves[index]?.kind === 'rapid' && index > 0 && grid(moves[index].x) === grid(moves[index - 1].x) && grid(moves[index].y) === grid(moves[index - 1].y);
	for (let index = start; index < moves.length; index++) {
		const move = moves[index];
		// The cycle goes down to where the feed starts by itself.
		const next = starts.get(index + 1);
		if (next && upright(index) && grid(move.z) === grid(next.from) && moves[index - 1].z > next.from) {
			const code = dialect.cycles[next.kind]!, after = next.first + next.count;
			// Between two holes the tool goes no higher than it has to, so it starts the first from there too.
			const between = starts.has(after + 3) && upright(after) && moves[after].z > next.from ? moves[after].z : Infinity;
			const level = grid(Math.min(moves[index - 1].z, between));
			out.rapid({ 2: level });
			// Nothing may move between this block and the cycle.
			if (next.kind === 'tap' && dialect.rigid) out.block(dialect.rigid(String(Math.round(speed))));
			out.cycle(code, next, true);
			let last = next;
			for (;;) {
				// Up, over and down to the next hole, which the control does between two of a cycle.
				const after = last.first + last.count, [up, over, down] = [after, after + 1, after + 2];
				const other = starts.get(after + 3);
				const going = other && sameCycle(last, other) && upright(up) && grid(moves[up].z) === level && moves[over]?.kind === 'rapid' && grid(moves[over].z) === level
					&& upright(down) && grid(moves[down].z) === grid(other.from);
				if (!going) break;
				out.cycle(code, other, false);
				last = other;
			}
			out.endCycle();
			index = last.first + last.count - 1;
			// The control is up again already.
			if (upright(index + 1) && grid(moves[index + 1].z) >= level) continue;
			out.rapid({ 2: last.from });
			continue;
		}
		if (move.kind === 'rapid') for (const [x, y, z] of index ? squareRapid(at(index - 1), at(index)) : [at(index)]) out.rapid([x, y, z]);
		else if (move.kind === 'line') out.line(at(index), move.feed);
		else out.arc(at(index - 1), move);
	}
}

/** The lowest place of an operation. */
export const lowest = (moves: readonly ToolMove[]): number => moves.reduce((low, { z }) => Math.min(low, z), Infinity);

/** Write the programs of a job: one, or one for each tool. Every operation has to have moves. */
export function writePrograms(job: PostJob): PostFile[] {
	const { machine, operations } = job, dialect = dialects[machine.control];
	const groups = byTool(operations);
	const files = machine.toolChange === 'files' ? groups.map(group => [group]) : groups.length ? [groups] : [];
	const base = fileText(`${job.document} ${job.setup}`);
	return files.map((groups, index) => {
		const program = dialect.numbered ? job.program + index : undefined;
		const tool = operations[groups[0][0]].tool;
		const ending = files.length > 1 ? ` ${index + 1} T${tool.number} ${fileText(plainText(toolName(tool)))}` : '';
		return { name: `${base}${ending}.${dialect.extension}`, text: writeFile(job, dialect, groups, program), operations: groups.flat(), ...(program === undefined ? {} : { program }) };
	});
}

/** A part of a file name that every system takes. */
const fileText = (text: string) => text.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'program';

function writeFile({ document, setup, machine, offset, operations }: PostJob, dialect: Dialect, groups: readonly number[][], program: number | undefined): string {
	const out = new BlockWriter(dialect);
	const clearance = ({ moves }: PostOperation) => moves[0].z;
	if (dialect.percent) out.block('%');
	if (program !== undefined) out.block(`O${String(program).padStart(dialect.digits, '0')}`);
	out.comment(`${document} ${setup}`);
	out.comment(`${controlLabels[machine.control]} - ${machine.name}`);
	for (const line of programWarning) out.comment(line);
	for (const group of groups) {
		const { tool } = operations[group[0]];
		out.comment(`T${tool.number} ${toolName(tool)} - Z min ${grid(Math.min(...group.map(index => lowest(operations[index].moves))))}`);
	}
	for (const block of dialect.start) out.block(block);
	const home = machine.retract === 'home', lengths = dialect.lengths && machine.toolChange !== 'pause';
	const changes = machine.toolChange === 'code' || lengths;
	groups.forEach((group, index) => {
		const first = operations[group[0]], { tool } = first;
		if (home) for (const block of dialect.home) out.block(block);
		if (index) {
			out.block('M5');
			if (machine.coolant !== 'off') out.block('M9');
		}
		if (changes) out.block(`T${tool.number} M6`);
		else if (index) {
			out.comment(`Change to T${tool.number} ${toolName(tool)}`);
			out.block('M0');
		}
		out.forget();
		out.block(`G${offset}`);
		out.block(`S${Math.round(first.speed)} M3`);
		if (machine.spinUp > 0) out.block(dialect.dwell(out.number(machine.spinUp)));
		if (machine.coolant !== 'off') out.block(machine.coolant === 'mist' ? 'M7' : 'M8');
		out.comment(first.name);
		const [{ x, y }] = first.moves, length = lengths ? `G43 H${tool.number}` : '';
		// From the top of the machine the tool goes over first. Without it, it may stand low.
		if (home) {
			out.rapid({ 0: x, 1: y });
			out.rapid({ 2: clearance(first) }, length);
		} else {
			out.rapid({ 2: clearance(first) }, length);
			out.rapid({ 0: x, 1: y });
		}
		let { speed } = first, from = first.moves[0];
		for (const at of group) {
			const operation = operations[at];
			if (at !== group[0]) {
				out.comment(operation.name);
				if (Math.round(operation.speed) !== Math.round(speed)) out.block(`S${Math.round(operation.speed)} M3`);
				for (const [x, y, z] of squareRapid([from.x, from.y, from.z], [operation.moves[0].x, operation.moves[0].y, operation.moves[0].z])) out.rapid([x, y, z]);
			}
			writeMoves(out, operation, dialect, 1);
			speed = operation.speed;
			from = operation.moves.at(-1)!;
		}
	});
	out.block('M5');
	if (machine.coolant !== 'off') out.block('M9');
	if (home) for (const block of dialect.home) out.block(block);
	out.block('M30');
	if (dialect.percent) out.block('%');
	return `${out.lines.join('\n')}\n`;
}
