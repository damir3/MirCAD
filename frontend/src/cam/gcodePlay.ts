import type { Point3 } from '../modelProtocol';
import { freeToolNumber, setupNameLimit, type CamData, type CamProgram, type ProgramTool } from './camData';
import type { OperationPath } from './camPaths';
import type { CamTool } from './camTool';
import type { GcodeFile } from './gcodeFile';
import { fitsHint, hintedTool } from './gcodeTools';
import { moveLength } from './pathMath';
import type { ReadMove } from './post/reader';
import type { PlayedPath, ProgramSource } from './simProgram';

/** A program from a file, ready to be played on a stock. */
export interface PlayedFile {
	paths: PlayedPath[];
	source: ProgramSource;
}

/** Tools that comments tell of have ids below this until they are in the document, and those of the library are above. */
const hintedIds = 1_000_000_000;

interface FilePath { moves: ReadMove[] }
/** The moves of each section, for as long as the file is read, and how high the tool goes between places that are not known. */
const made = new WeakMap<GcodeFile, { high: number; paths: FilePath[]; moves: ReadMove[] }>();

/**
 * The moves by sections. Where the tool is changed or goes to a place of the machine, it goes straight up and comes
 * down from there, as it would from the top of the machine.
 */
function sectionPaths(file: GcodeFile, high: number): { paths: FilePath[]; moves: ReadMove[] } {
	const known = made.get(file);
	if (known?.high === high) return known;
	const paths: FilePath[] = [];
	let before: ReadMove | undefined;
	for (const { first, count } of file.sections) {
		const moves: ReadMove[] = [];
		for (let index = first; index < first + count; index++) {
			const move = file.moves[index];
			if (move.fresh && before) {
				const over = (from: ReadMove, line: number): ReadMove => ({ ...from, kind: 'rapid', x: from.x, y: from.y, z: high, line, operation: 0 });
				// The way up belongs to what was done before.
				(index === first ? paths.at(-1)!.moves : moves).push(over(before, before.line));
				moves.push(over(move, move.line));
			}
			moves.push(move);
			before = move;
		}
		paths.push({ moves });
	}
	const result = { high, paths, moves: paths.flatMap(({ moves }) => moves) };
	made.set(file, result);
	return result;
}

/** The ids of the sections of a program, which no operation has. */
export const sectionId = (index: number): number => -1 - index;

/** The tool that a program means by a number. */
export const programTool = ({ tools }: Pick<CamProgram, 'tools'>, all: readonly CamTool[], number: number): CamTool | undefined => {
	const id = tools.find(entry => entry.number === number)?.tool;
	return id === undefined ? undefined : all.find(tool => tool.id === id);
};

/** The numbers that a program uses and that no tool is chosen for. */
export const toolsMissing = (file: GcodeFile, program: Pick<CamProgram, 'tools'>, all: readonly CamTool[]): number[] =>
	file.tools.filter(({ number }) => !programTool(program, all, number)).map(({ number }) => number);

/** Why a program cannot be played yet. */
export function programProblem(file: GcodeFile, program: Pick<CamProgram, 'tools'>, all: readonly CamTool[]): string | undefined {
	if (!file.moves.length) return 'The file has no moves that MirCAD can read.';
	const missing = toolsMissing(file, program, all);
	return missing.length ? missing[0] === 0 && missing.length === 1 ? 'Choose the tool of the program.' : `Choose the tool for ${missing.map(number => number ? `T${number}` : 'the moves before the first T').join(', ')}.` : undefined;
}

/** Above everything that the program and the stock have. */
const highest = (file: GcodeFile, top: number): number => Math.ceil(Math.max(file.high, top) + 5);

/** What is played of a program. `top` is the top of the stock in the program. Every tool has to be chosen. */
export function playedFile(file: GcodeFile, program: Pick<CamProgram, 'tools'>, all: readonly CamTool[], top: number): PlayedFile {
	const { paths, moves } = sectionPaths(file, highest(file, top));
	return {
		paths: file.sections.map(({ name, tool, changed }, index) => ({ id: sectionId(index), name, tool: programTool(program, all, tool)!, path: paths[index], changes: changed })),
		source: { lines: file.lines, moves },
	};
}

const shown = new WeakMap<GcodeFile, OperationPath>();

/** The moves of a program for the view. */
export function shownPath(file: GcodeFile, top: number): OperationPath {
	const high = highest(file, top), known = shown.get(file);
	if (known && made.get(file)?.high === high) return known;
	const path: OperationPath = { moves: sectionPaths(file, high).moves, cycles: [], tabs: [], notes: [], length: 0 };
	let from: Point3 | undefined;
	for (const move of path.moves) {
		if (from && move.kind !== 'rapid') path.length += moveLength(from, move);
		from = [move.x, move.y, move.z];
	}
	shown.set(file, path);
	return path;
}

/** The tools that a program means, as far as its numbers and comments tell. `tools` are those to choose from, and those with ids below 0 join the document. */
export function guessTools(file: GcodeFile, tools: readonly CamTool[], chosen: readonly ProgramTool[] = []): { tools: CamTool[]; chosen: ProgramTool[] } {
	const own = tools.filter(({ id }) => id > 0), added: CamTool[] = [];
	const guessed = file.tools.flatMap(({ number, hint }): ProgramTool[] => {
		const known = chosen.find(entry => entry.number === number && tools.some(({ id }) => id === entry.tool));
		if (known) return [known];
		const named = own.find(tool => tool.number === number);
		if (!hint) return named ? [{ number, tool: named.id }] : [];
		const fitting = named && fitsHint(named, hint) ? named : own.find(tool => fitsHint(tool, hint));
		if (fitting) return [{ number, tool: fitting.id }];
		const twin = added.find(tool => fitsHint(tool, hint) && tool.number === number);
		if (twin) return [{ number, tool: twin.id }];
		const made = hintedTool(hint, -hintedIds - added.length, number || 1);
		if (!made) return [];
		added.push(made);
		return [{ number, tool: made.id }];
	});
	return { tools: [...own, ...added, ...tools.filter(({ id }) => id < 0)], chosen: guessed };
}

/** Put a program into what Manufacture has, with the tools that it brings. Returns its id. */
export function addProgram(cam: CamData, program: CamProgram, tools: readonly CamTool[]): number {
	const added = new Map<number, number>();
	const uses = program.tools.map(({ number, tool }): ProgramTool => {
		if (tool > 0) return { number, tool };
		let id = added.get(tool);
		if (id === undefined) {
			const source = tools.find(entry => entry.id === tool)!;
			added.set(tool, id = cam.nextId++);
			cam.tools.push({ ...structuredClone(source), id, number: freeToolNumber(cam.tools, number || source.number) });
		}
		return { number, tool: id };
	});
	const programs = [...cam.programs ?? []], index = programs.findIndex(({ id }) => id === program.id);
	const next = { ...program, id: index < 0 ? cam.nextId++ : program.id, name: program.name.trim().slice(0, setupNameLimit), tools: uses };
	if (index < 0) programs.push(next);
	else programs[index] = next;
	cam.programs = programs;
	return next.id;
}
