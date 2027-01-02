import { CylinderGeometry } from 'three';
import { contentKey } from '../contentKey';
import type { Point3 } from '../modelProtocol';
import type { PartBuild } from '../partBuildService';
import type { OperationPath } from './camPaths';
import { moveTimes, usualMachine, type MachineSpeeds } from './camTime';
import { toolHeights, toolShape, type CamTool } from './camTool';
import { programTriangles } from './fineMesh';
import { placeOnMove } from './pathMath';
import { fromZero, type SetupGeometry } from './setupGeometry';
import { packToolpath, type ToolMove } from './toolpath';

/** What the simulation plays, in the coordinates of the program. Triangles have nine numbers each. */
export interface SimulationJob {
	/** The lowest corner of the stock and its size. */
	stock: Float64Array;
	/** The surface of a stock that does not fill its box, or nothing. */
	solid: Float64Array;
	tools: Float64Array;
	moves: Float64Array;
	/** Each tool above its end: see `cam/src/events.rs`. */
	bodies: Float64Array;
	part: Float64Array;
	fixtures: Float64Array;
	tolerance: number;
}

/** An operation among the moves of a program. */
export interface ProgramOperation {
	id: number;
	name: string;
	tool: CamTool;
	first: number;
	count: number;
	/** The tool is not that of the operation before. */
	changesTool: boolean;
}

/** Everything that a setup does, one operation after the other. */
export interface SimulationProgram {
	/** The same for programs that do the same. */
	key: string;
	operations: ProgramOperation[];
	moves: ToolMove[];
	/** When each move starts and ends, in seconds. Between them the tool is changed. */
	starts: Float64Array;
	ends: Float64Array;
	/** In seconds. */
	totals: { cutting: number; rapid: number; toolChange: number; changes: number; all: number };
	/** What the surface is compared with: at least what the triangles of the part are off its round faces. */
	tolerance: number;
	job: SimulationJob;
	/** What a program from a file has besides its moves. */
	source?: ProgramSource;
}

/** The text that a program is from. */
export interface ProgramSource {
	lines: readonly string[];
	/** The line of each move, from 1, and the speed of the spindle in it in rpm. */
	moves: readonly { line: number; speed: number }[];
}

/** One operation to play. */
export interface PlayedPath {
	id: number;
	name: string;
	tool: CamTool;
	path: Pick<OperationPath, 'moves'>;
	/** The tool is changed before it. Left out, it is when it has another tool than the one before. */
	changes?: boolean;
}

/** An upright cylinder in a box. */
function cylinderTriangles([x, y, z]: Point3, [width, , height]: Point3): Float64Array {
	const radius = width / 2;
	const shape = new CylinderGeometry(radius, radius, height, 256).rotateX(Math.PI / 2).translate(x + radius, y + radius, z + height / 2).toNonIndexed();
	return Float64Array.from(shape.getAttribute('position').array);
}

/** Put the toolpaths of a setup together. Every path has to be there. */
export function simulationProgram(
	geometry: SetupGeometry, build: Pick<PartBuild, 'bodies'>, paths: readonly PlayedPath[],
	tolerance: number, machine: MachineSpeeds = usualMachine, source?: ProgramSource,
): SimulationProgram | undefined {
	const { stock } = geometry;
	if (!stock || !paths.length) return;
	const operations: ProgramOperation[] = [], moves: ToolMove[] = [];
	paths.forEach(({ id, name, tool, path, changes }, index) => {
		operations.push({ id, name, tool, first: moves.length, count: path.moves.length, changesTool: index > 0 && (changes ?? paths[index - 1].tool.id !== tool.id) });
		for (const move of path.moves) moves.push({ ...move, operation: index });
	});
	// A new tool comes down from above, so its first move starts nowhere.
	const fresh = new Map(operations.filter(({ changesTool, count }) => changesTool && count > 0).map(operation => [operation.first, operation]));
	const times = moveTimes(moves, machine, index => index > 0 && !fresh.has(index));
	const starts = new Float64Array(moves.length), ends = new Float64Array(moves.length);
	const totals = { cutting: 0, rapid: 0, toolChange: 0, changes: 0, all: 0 };
	moves.forEach((move, index) => {
		if (fresh.has(index)) {
			totals.changes++;
			totals.toolChange += machine.toolChange;
			totals.all += machine.toolChange;
		}
		starts[index] = totals.all;
		totals[move.kind === 'rapid' ? 'rapid' : 'cutting'] += times[index];
		ends[index] = totals.all += times[index];
	});
	const from = fromZero(stock, geometry).min;
	const size = [0, 1, 2].map(axis => stock.max[axis] - stock.min[axis]) as unknown as Point3;
	const chosen = (ids: readonly number[]) => programTriangles(build.bodies.filter(({ id }) => ids.includes(id)), geometry);
	const packed = packToolpath({ tools: operations.map(({ tool }) => toolShape(tool)), moves });
	const job: SimulationJob = {
		...packed, stock: Float64Array.from([...from, ...size]), tolerance,
		solid: stock.kind === 'body' ? chosen([stock.body]) : stock.kind === 'cylinder' ? cylinderTriangles(from, size) : new Float64Array(),
		bodies: Float64Array.from(operations.flatMap(({ tool }) => {
			const { flutes, stickout } = toolHeights(tool);
			return [flutes, tool.shank, stickout, tool.holder.diameter, tool.kind === 'drill' || tool.kind === 'tap' ? 1 : 0];
		})),
		part: chosen(geometry.bodies), fixtures: chosen(geometry.fixtures),
	};
	return { key: programKey(geometry, paths, tolerance, machine), operations, moves, starts, ends, totals, tolerance, job, ...(source ? { source } : {}) };
}

/** Numbers for objects that stay the same as long as nothing in them changes. */
const numbers = new WeakMap<object, number>();
let nextNumber = 1;
function numberOf(value: object): number {
	let number = numbers.get(value);
	if (!number) numbers.set(value, number = nextNumber++);
	return number;
}

/** Tells programs apart before they are put together. The geometry and the paths are kept by what they are made of. */
export const programKey = (geometry: SetupGeometry, paths: readonly PlayedPath[], tolerance: number, machine: MachineSpeeds = usualMachine): string =>
	contentKey([numberOf(geometry), paths.map(({ id, name, tool, path, changes }) => [id, name, tool, numberOf(path), changes ?? null]), tolerance, machine]);

/** The first of the moves that ends after a time. */
function moveAt({ ends }: Pick<SimulationProgram, 'ends'>, time: number): number {
	let [low, high] = [0, ends.length];
	while (low < high) {
		const middle = (low + high) >> 1;
		if (ends[middle] > time) high = middle;
		else low = middle + 1;
	}
	return low;
}

/** The place among the moves at a time, such as 2.5 for the middle of the third move. */
export function positionAt(program: Pick<SimulationProgram, 'starts' | 'ends' | 'totals'>, time: number): number {
	const { starts, ends } = program;
	if (time >= program.totals.all) return ends.length;
	const index = moveAt(program, Math.max(0, time));
	// While the tool is changed, the next move has not started.
	return time > starts[index] ? index + (time - starts[index]) / (ends[index] - starts[index]) : index;
}

export function timeAt({ starts, ends, totals }: Pick<SimulationProgram, 'starts' | 'ends' | 'totals'>, position: number): number {
	const index = Math.floor(position);
	if (index >= ends.length) return totals.all;
	// At the end of a move the next has not started: the tool may have to be changed first.
	if (position === index) return index ? ends[index - 1] : 0;
	return starts[index] + (ends[index] - starts[index]) * (position - index);
}

/** The move that is being made at a place, or that ended there. */
/** The place among the moves where a line of a program is done, or the next one after it that moves the tool. */
export function lineEnd({ moves }: ProgramSource, line: number): number {
	let first = -1;
	moves.forEach((move, index) => {
		if (move.line >= line && (first < 0 || move.line < moves[first].line)) first = index;
	});
	if (first < 0) return moves.length;
	// A line of a cycle makes many moves.
	while (moves[first + 1]?.line === moves[first].line) first++;
	return first + 1;
}

export const moveIndex = (position: number): number => Math.max(0, Math.ceil(position) - 1);

/** Where the tip of the tool is at a place, or nothing before the first move. */
export function tipAt({ moves, operations }: Pick<SimulationProgram, 'moves' | 'operations'>, position: number): Point3 | undefined {
	if (position <= 0) return undefined;
	const index = moveIndex(position), move = moves[index], before = moves[index - 1];
	if (!move) return undefined;
	const first = operations[move.operation];
	if (!before || (first.first === index && first.changesTool)) return [move.x, move.y, move.z];
	return placeOnMove([before.x, before.y, before.z], move, position - index);
}
