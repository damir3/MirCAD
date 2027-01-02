import type { Point3 } from '../modelProtocol';
import type { CamProgram } from './camData';
import type { CamMachine } from './camMachine';
import { toolHint, type ToolHint } from './gcodeTools';
import { pathBox } from './post/program';
import { readProgram, type ReadComment, type ReadMove, type ReadProgram } from './post/reader';

/** A part of a program that is played under one name: what one tool does, or one operation of it. */
export interface GcodeSection {
	name: string;
	/** The number of its tool, or 0 when the program names none. */
	tool: number;
	/** The tool was changed before it. */
	changed: boolean;
	first: number;
	count: number;
}

/** Everything of one kind that is wrong in a program. */
export interface GcodeProblem {
	text: string;
	/** Nothing of the moves depends on it. */
	harmless: boolean;
	/** Where it is, the first places of them at least. */
	lines: number[];
	count: number;
}

/** A tool that a program uses. */
export interface GcodeTool {
	number: number;
	/** The line where it is first. */
	line: number;
	/** What the comments say about it. */
	hint?: ToolHint;
}

/** A program from a file as it is read. */
export interface GcodeFile {
	/** The text by lines. */
	lines: readonly string[];
	moves: readonly ReadMove[];
	sections: readonly GcodeSection[];
	tools: readonly GcodeTool[];
	problems: readonly GcodeProblem[];
	/** What to know before it is trusted, in whole sentences. */
	notes: readonly string[];
	/** What its numbers are in, and whether it says so itself. */
	unit: 'mm' | 'inch';
	saysUnit: boolean;
	/** The work offsets that it uses. */
	offsets: readonly number[];
	/** The highest speed of the spindle and the highest feed, in rpm and mm/min. */
	speed: number;
	feed: number;
	/** As high as the tip goes. */
	high: number;
	/** Where the tip goes while it cuts; absent when it never does. */
	box?: { min: Point3; max: Point3 };
}

/** Names from comments are only used for so many parts, and only where a part has enough moves to be an operation. */
const mostNamed = 80, fewestMoves = 4;
/** More tool changes than this cannot be told apart on the stock. */
const mostSections = 4000;
const keptLines = 500;

const entitled = /^(?:begin )?(?:operation|toolpath|op)\s*(?:name)?\s*[:=-]\s*/i;

/** A comment as the name of an operation, or nothing when it is about something else. `titled` when it says that it is one. */
function operationName(text: string): { name: string; titled: boolean } | undefined {
	if (/^(?:finish|end|begin(?! operation\b)|stop|post|machine|version|date|time|created|generated|units?|output|file|when using|using|warning|vendor|model|description|toolpath units)\b/i.test(text)) return;
	const name = text.replace(entitled, '').trim();
	return /\p{L}/u.test(name) && name.length <= 80 ? { name, titled: entitled.test(text) } : undefined;
}

/** Group what is wrong by what it is. */
function problemsOf({ problems }: ReadProgram): GcodeProblem[] {
	const found = new Map<string, GcodeProblem>();
	for (const { text, line, harmless } of problems) {
		let known = found.get(text);
		if (!known) found.set(text, known = { text, harmless: Boolean(harmless), lines: [], count: 0 });
		known.count++;
		if (known.lines.length < keptLines && known.lines.at(-1) !== line) known.lines.push(line);
	}
	return [...found.values()].sort((a, b) => Number(a.harmless) - Number(b.harmless) || a.lines[0] - b.lines[0]);
}

/** The tools of a program with what its comments say about them: with their numbers, or next to where they are taken. */
function toolsOf(moves: readonly ReadMove[], comments: readonly ReadComment[], scale: number): GcodeTool[] {
	const tools = new Map<number, GcodeTool>();
	for (const { tool = 0, line } of moves) if (!tools.has(tool)) tools.set(tool, { number: tool, line });
	const loose: { line: number; hint: ToolHint }[] = [];
	for (const { text, line } of comments) {
		const hint = toolHint(text, scale);
		if (!hint) continue;
		const own = hint.number === undefined ? undefined : tools.get(hint.number);
		if (own) own.hint ??= hint;
		else loose.push({ line, hint });
	}
	// A comment without a number is about the tool that comes next, or the only one.
	const all = [...tools.values()].sort((a, b) => a.line - b.line);
	for (const { line, hint } of loose) {
		const next = all.find((tool, index) => line <= tool.line && line > (all[index - 1]?.line ?? 0)) ?? (all.length === 1 ? all[0] : undefined);
		if (next) next.hint ??= hint;
	}
	return all;
}

function sectionsOf(moves: readonly ReadMove[], comments: readonly ReadComment[], scale: number): GcodeSection[] {
	/** The last name before each move that has one. */
	const names = new Map<number, string>();
	let at = 0;
	const told = comments.flatMap(({ line, text, alone }) => {
		const found = alone && !toolHint(text, scale) ? operationName(text) : undefined;
		return found ? [{ line, ...found }] : [];
	});
	// Where some of the comments say that they are names, the others are not.
	const titles = told.some(({ titled }) => titled);
	for (const { line, name, titled } of told) {
		if (titles && !titled) continue;
		while (at < moves.length && moves[at].line < line) at++;
		if (at < moves.length) names.set(at, name);
	}
	const changes = moves.flatMap((move, index) => index && move.tool === moves[index - 1].tool ? [] : [index]);
	const all = [...new Set([...changes, ...names.keys()])].sort((a, b) => a - b);
	const long = all.filter((first, index) => (all[index + 1] ?? moves.length) - first >= fewestMoves).length;
	// Where a program says something at every step, comments are no names.
	const named = all.length <= mostNamed && long * 2 >= all.length, starts = (named ? all : changes).slice(0, mostSections);
	return starts.map((first, index): GcodeSection => {
		const { tool = 0 } = moves[first];
		// What comes after a change of the tool, but before it moves far, names all of it.
		const name = names.get(first) ?? (tool ? `T${tool}` : starts.length > 1 ? `Part ${index + 1}` : 'Program');
		return { name, tool, changed: index > 0 && tool !== (moves[first - 1].tool ?? 0), first, count: (starts[index + 1] ?? moves.length) - first };
	});
}

/** Read a program from elsewhere. What cannot be read is told, and the rest is played. */
export function readGcode(text: string, unit: 'mm' | 'inch'): GcodeFile {
	const clean = text.replace(/^\uFEFF/, '').replace(/\0/g, '');
	let read = readProgram(clean, { foreign: true, unit });
	const wrongArcs = ({ problems }: ReadProgram) => problems.filter(({ text }) => text.startsWith('The arc does not end')).length;
	const notes: string[] = [], wrong = wrongArcs(read);
	if (wrong && !read.saysCenters) {
		// Many controls take the centers of arcs as places, by a setting that no program tells of.
		const other = readProgram(clean, { foreign: true, unit, centers: 'absolute' });
		if (wrongArcs(other) * 10 < wrong) {
			read = other;
			notes.push('I and J are read as places, not as distances from the start of an arc: only so do the arcs close. Check that the control is set the same.');
		}
	}
	const { moves, comments, offsets, ended } = read, used = read.unit ?? unit, scale = used === 'inch' ? 25.4 : 1;
	const cuts = moves.filter(move => move.kind !== 'rapid');
	if (!read.unit && moves.length) notes.push(`The program does not say what its numbers are in. They are read as ${unit === 'inch' ? 'inches' : 'millimeters'}.`);
	if (cuts.length && !cuts.some(({ speed }) => speed > 0)) notes.push('The program does not start the spindle.');
	else {
		const still = cuts.find(({ speed }) => !speed);
		if (still) notes.push(`The spindle stands still in a cut in line ${still.line}.`);
	}
	if (moves.length && !ended) notes.push('The program has no end, M2 or M30.');
	if (offsets.length > 1) notes.push(`The program uses ${offsets.map(offset => `G${offset}`).join(', ')}. All of them are shown with the zero of the setup.`);
	if (moves.some(({ fresh }, index) => index > 0 && fresh)) notes.push('Where the tool goes to be changed or to a place of the machine is not shown. That way has to be clear.');
	return {
		lines: clean.split(/\r\n|\r|\n/), moves, sections: sectionsOf(moves, comments, scale), tools: toolsOf(moves, comments, scale), problems: problemsOf(read), notes,
		unit: used, saysUnit: read.unit !== undefined, offsets, speed: cuts.reduce((most, { speed }) => Math.max(most, speed), 0), feed: cuts.reduce((most, { feed }) => Math.max(most, feed), 0),
		high: moves.reduce((most, { z }) => Math.max(most, z), -Infinity), ...(cuts.length ? { box: cutBox(moves) } : {}),
	};
}

function cutBox(moves: readonly ReadMove[]): { min: Point3; max: Point3 } {
	const pieces: ReadMove[][] = [];
	moves.forEach((move, index) => {
		if (move.kind === 'rapid') return;
		const before = moves[index - 1];
		if (!before || before.kind === 'rapid') pieces.push(before ? [before] : []);
		pieces.at(-1)!.push(move);
	});
	return pathBox(pieces);
}

/** Why the setup's machine may not do a program as it is. */
export function machineNotes({ speed, feed, offsets }: GcodeFile, offset: number, machine: CamMachine | undefined): string[] {
	const whole = (value: number) => String(Math.round(value));
	return [
		offsets.length === 1 && offsets[0] !== offset && `The program is in G${offsets[0]}, and the setup in G${offset}.`,
		machine && speed > machine.maxSpeed && `The spindle of ${machine.name} goes up to ${whole(machine.maxSpeed)} rpm, not ${whole(speed)}.`,
		machine && feed > machine.maxFeed && `${machine.name} cuts at up to ${whole(machine.maxFeed)} mm/min, not ${whole(feed)}.`,
	].filter((note): note is string => Boolean(note));
}

/** Reads programs once for as long as they stay as they are. */
export class GcodeFiles {
	private files: { text: string; unit: CamProgram['unit']; file: GcodeFile }[] = [];

	/** By the text, as a program has another one while its file is being replaced. */
	get({ text, unit }: Pick<CamProgram, 'text' | 'unit'>): GcodeFile {
		const known = this.files.find(entry => entry.unit === unit && entry.text === text);
		if (known) return known.file;
		const file = readGcode(text, unit);
		this.files.push({ text, unit, file });
		// Those of programs that are gone are let go of in time.
		if (this.files.length > 100) this.files.shift();
		return file;
	}

	clear(): void {
		this.files = [];
	}
}
