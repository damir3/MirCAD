import { readPointReference, type BodyPointReference } from '../construction';
import type { FacePick } from '../modelProtocol';
import { readMachine, type CamMachine } from './camMachine';
import { readOperation, toolsOf, type CamOperation } from './camOperation';
import { readTool, type CamTool } from './camTool';

export type AxisDirection = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
export const axisDirections: readonly AxisDirection[] = ['+z', '-z', '+y', '-y', '+x', '-x'];

/** -1 is the low side of a box, 0 its middle and 1 its high side, along X, Y and Z of the setup. */
export type BoxPoint = [-1 | 0 | 1, -1 | 0 | 1, -1 | 0 | 1];

/** What the part is cut from. Sizes are along the axes of the setup, in mm. */
export type CamStock =
	/** The box of the part with an allowance on its sides, over it and under it. */
	| { kind: 'box'; side: number; top: number; bottom: number }
	/** A block of a given size with the part in the middle. `top` is how much of it is over the part. */
	| { kind: 'block'; x: number; y: number; z: number; top: number }
	| { kind: 'cylinder'; diameter: number; height: number; top: number }
	/** Another body of the same part. */
	| { kind: 'body'; body: number };

/** A point that stays on the model when it changes. */
export type OriginReference = Exclude<BodyPointReference, { kind: 'facePoint' }>;

export type CamOrigin =
	| { kind: 'box'; of: 'stock' | 'model'; at: BoxPoint }
	| { kind: 'point'; point: OriginReference };

/** Which way the spindle looks, and how the program's axes lie. */
export interface CamFrame {
	/** Where Z goes: along an axis of the part, or out of a face. */
	up: { kind: 'axis'; axis: AxisDirection } | ({ kind: 'face' } & FacePick);
	/** Z goes into the face instead. */
	flip?: true;
	/** Degrees that X and Y are turned around Z. */
	turn: 0 | 90 | 180 | 270;
	origin: CamOrigin;
}

/** One clamping of a part: what it is cut from and where the program has its zero. */
export interface CamSetup {
	id: number;
	name: string;
	part: number;
	/** The bodies that are made, or all solids of the part. */
	bodies: number[] | 'all';
	/** Other bodies of the part that stand around it, such as the jaws of a vise. */
	fixtures: number[];
	stock: CamStock;
	frame: CamFrame;
	/** The work offset, G54 to G59. */
	offset: number;
	/** What it is made on: a copy, so that the program is the same on another computer. Absent until one is chosen. */
	machine?: CamMachine;
	/** The number of the program, O in G-code, for the controls that have them. */
	program?: number;
	/** In the order they are made. */
	operations: CamOperation[];
}

/** Which tool of the document a program from a file means by a number. The number is 0 for a program that names none. */
export interface ProgramTool { number: number; tool: number }

/** A program from a file. It is played on the stock of a setup, in place of the operations. */
export interface CamProgram {
	id: number;
	/** The setup that it is for. */
	setup: number;
	name: string;
	/** All of the file. */
	text: string;
	/** What its numbers are in where it does not say so. */
	unit: 'mm' | 'inch';
	tools: ProgramTool[];
}

/** What Manufacture keeps in a document. */
export interface CamData {
	nextId: number;
	/** The tools of this document: copies, so that it opens the same on another computer. */
	tools: CamTool[];
	setups: CamSetup[];
	/** Absent while there is none. */
	programs?: CamProgram[];
}

export const workOffsets = [54, 55, 56, 57, 58, 59] as const;
export const setupNameLimit = 80;
/** Programs from 8000 on are those of the machine's maker. */
export const lastProgram = 7999;
/** How many characters a program from a file may have. */
export const programLimit = 32 * 1024 ** 2;
const turns = [0, 90, 180, 270] as const;

export const emptyCam = (): CamData => ({ nextId: 1, tools: [], setups: [] });

/** Whether there is nothing to keep, so that the document can stay one that earlier builds read. */
export const camIsEmpty = (cam: CamData | undefined): boolean => !cam || (!cam.setups.length && !cam.tools.length);

/** The setup that New Setup starts with. */
export function defaultSetup(id: number, name: string, part: number): CamSetup {
	return {
		id, name, part, bodies: 'all', fixtures: [],
		stock: { kind: 'box', side: 1, top: 1, bottom: 0 },
		frame: { up: { kind: 'axis', axis: '+z' }, turn: 0, origin: { kind: 'box', of: 'stock', at: [-1, -1, 1] } },
		offset: 54, operations: [],
	};
}

/** The first unused name of the form "Setup N". */
export function nextSetupName(setups: readonly CamSetup[]): string {
	const names = new Set(setups.map(setup => setup.name));
	for (let index = setups.length + 1; ; index++) if (!names.has(`Setup ${index}`)) return `Setup ${index}`;
}

/** The number a tool gets in a document: its own, or the first free one when another tool has it. */
export function freeToolNumber(tools: readonly CamTool[], wanted: number): number {
	const taken = new Set(tools.map(tool => tool.number));
	if (!taken.has(wanted)) return wanted;
	for (let number = 1; ; number++) if (!taken.has(number)) return number;
}

/** The setup that an operation is in, and the operation. */
export function findOperation(cam: Readonly<CamData> | undefined, id: number | undefined): { setup: CamSetup; operation: CamOperation } | undefined {
	for (const setup of cam?.setups ?? []) for (const operation of setup.operations) if (operation.id === id) return { setup, operation };
}

/** The operations that use a tool. */
export const toolUses = (cam: Readonly<CamData> | undefined, tool: number): CamOperation[] =>
	(cam?.setups ?? []).flatMap(({ operations }) => operations.filter(operation => toolsOf(operation).includes(tool)));

/** The programs from files that use a tool. */
export const programUses = (cam: Readonly<CamData> | undefined, tool: number): CamProgram[] =>
	(cam?.programs ?? []).filter(({ tools }) => tools.some(entry => entry.tool === tool));

export const programsOf = (cam: Readonly<CamData> | undefined, setup: number): CamProgram[] => (cam?.programs ?? []).filter(program => program.setup === setup);
export const findProgram = (cam: Readonly<CamData> | undefined, id: number | undefined): CamProgram | undefined => cam?.programs?.find(program => program.id === id);

/** A copy to change. The texts of programs may be long, and never change, so both have the same. */
export function copyCam({ programs, ...rest }: Readonly<CamData>): CamData {
	return { ...structuredClone(rest), ...(programs ? { programs: programs.map(({ text, ...program }) => ({ ...structuredClone(program), text })) } : {}) };
}

/** Put everything of another one in its place. */
export function takeCam(cam: CamData, next: Readonly<CamData>): void {
	delete cam.programs;
	Object.assign(cam, copyCam(next));
}

/** Put these programs in the place of those that there are. */
export function setPrograms(cam: CamData, programs: CamProgram[]): void {
	if (programs.length) cam.programs = programs;
	else delete cam.programs;
}

/** Take away a setup with the programs that are for it. */
export function removeSetup(cam: CamData, id: number): void {
	cam.setups = cam.setups.filter(setup => setup.id !== id);
	setPrograms(cam, (cam.programs ?? []).filter(program => program.setup !== id));
}

/** Without the setups of parts that are gone. Returns what it was given when none is. */
export function keepSetupsOf(cam: CamData | undefined, parts: readonly { id: number }[]): CamData | undefined {
	if (!cam || cam.setups.every(setup => parts.some(part => part.id === setup.part))) return cam;
	const next = copyCam(cam);
	for (const { id, part } of cam.setups) if (!parts.some(entry => entry.id === part)) removeSetup(next, id);
	return camIsEmpty(next) ? undefined : next;
}

/** Why a stock cannot have its sizes, or undefined when it can. */
export function stockProblem(stock: CamStock): string | undefined {
	const fits = (value: number) => value >= 0 && value <= 1e5;
	const allowance = 'An allowance must be 0 or more.';
	switch (stock.kind) {
		case 'box': return [stock.side, stock.top, stock.bottom].every(fits) ? undefined : allowance;
		case 'block':
			if (![stock.x, stock.y, stock.z].every(value => value > 0 && fits(value))) return 'The sizes of the stock must be above 0.';
			return fits(stock.top) ? undefined : allowance;
		case 'cylinder':
			if (![stock.diameter, stock.height].every(value => value > 0 && fits(value))) return 'The sizes of the stock must be above 0.';
			return fits(stock.top) ? undefined : allowance;
		case 'body': return undefined;
	}
}

const invalid = () => new Error('Invalid milling setup.');

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
	return value as Record<string, unknown>;
}

function identifier(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid();
	return value;
}

function number(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
	return value;
}

function oneOf<T>(value: unknown, options: readonly T[]): T {
	const found = options.find(option => option === value);
	if (found === undefined) throw invalid();
	return found;
}

function readStock(value: unknown): CamStock {
	const data = object(value);
	const stock: CamStock = data.kind === 'box' ? { kind: 'box', side: number(data.side), top: number(data.top), bottom: number(data.bottom) }
		: data.kind === 'block' ? { kind: 'block', x: number(data.x), y: number(data.y), z: number(data.z), top: number(data.top) }
		: data.kind === 'cylinder' ? { kind: 'cylinder', diameter: number(data.diameter), height: number(data.height), top: number(data.top) }
		: { kind: oneOf(data.kind, ['body'] as const), body: identifier(data.body) };
	const problem = stockProblem(stock);
	if (problem) throw new Error(`Invalid milling setup. ${problem}`);
	return stock;
}

function readFrame(value: unknown): CamFrame {
	const data = object(value), up = object(data.up), origin = object(data.origin);
	let direction: CamFrame['up'];
	if (up.kind === 'axis') direction = { kind: 'axis', axis: oneOf(up.axis, axisDirections) };
	else {
		// A face is named as it is in a point on it.
		const { body, face } = readPointReference({ ...up, kind: up.kind === 'face' ? 'faceCenter' : undefined }, false) as OriginReference;
		direction = { kind: 'face', body, face };
	}
	let place: CamOrigin;
	if (origin.kind === 'box') {
		if (!Array.isArray(origin.at) || origin.at.length !== 3) throw invalid();
		place = { kind: 'box', of: oneOf(origin.of, ['stock', 'model'] as const), at: origin.at.map(side => oneOf(side, [-1, 0, 1] as const)) as BoxPoint };
	} else {
		const point = readPointReference(object(origin.point), false);
		if (origin.kind !== 'point' || (point.kind !== 'faceCenter' && point.kind !== 'faceAxisCenter' && point.kind !== 'edgePoint')) throw invalid();
		place = { kind: 'point', point };
	}
	return { up: direction, ...(data.flip === true ? { flip: true } : {}), turn: oneOf(data.turn, turns), origin: place };
}

function readCamProgram(value: unknown, setups: readonly CamSetup[], tools: ReadonlySet<number>): CamProgram {
	const data = object(value), setup = identifier(data.setup);
	if (!setups.some(({ id }) => id === setup) || typeof data.name !== 'string' || !data.name.trim() || typeof data.text !== 'string' || data.text.length > programLimit || !Array.isArray(data.tools)) throw invalid();
	const uses = data.tools.map((value): ProgramTool => {
		const entry = object(value), number = entry.number === 0 ? 0 : identifier(entry.number), tool = identifier(entry.tool);
		if (!tools.has(tool)) throw new Error('A program refers to a missing tool.');
		return { number, tool };
	});
	if (new Set(uses.map(({ number }) => number)).size !== uses.length) throw invalid();
	return { id: identifier(data.id), setup, name: data.name.trim().slice(0, setupNameLimit), text: data.text, unit: oneOf(data.unit, ['mm', 'inch'] as const), tools: uses };
}

/** Check what a file has for Manufacture. `parts` are the ids of the document's parts. */
export function readCam(value: unknown, parts: ReadonlySet<number>): CamData {
	const data = object(value);
	if (!Array.isArray(data.tools) || !Array.isArray(data.setups)) throw invalid();
	const tools = data.tools.map(readTool);
	const toolIds = new Set(tools.map(({ id }) => id));
	const setups = data.setups.map((value): CamSetup => {
		const entry = object(value);
		const part = identifier(entry.part);
		if (!parts.has(part)) throw new Error('A milling setup refers to a missing part.');
		if (typeof entry.name !== 'string' || !entry.name.trim()) throw invalid();
		const bodies = entry.bodies === 'all' ? 'all' as const : Array.isArray(entry.bodies) ? [...new Set(entry.bodies.map(identifier))] : undefined;
		if (!bodies?.length) throw invalid();
		// Setups came before fixtures.
		const fixtures = entry.fixtures === undefined ? [] : Array.isArray(entry.fixtures) ? [...new Set(entry.fixtures.map(identifier))] : undefined;
		if (!fixtures) throw invalid();
		const program = entry.program === undefined ? undefined : identifier(entry.program);
		if (program !== undefined && program > lastProgram) throw invalid();
		return {
			id: identifier(entry.id), name: entry.name.trim().slice(0, setupNameLimit), part, bodies, fixtures,
			stock: readStock(entry.stock), frame: readFrame(entry.frame), offset: oneOf(entry.offset, workOffsets),
			// Setups came before machines.
			...(entry.machine === undefined ? {} : { machine: readMachine(entry.machine) }), ...(program === undefined ? {} : { program }),
			// Setups came before operations.
			operations: (entry.operations === undefined ? [] : Array.isArray(entry.operations) ? entry.operations : [undefined]).map(operation => readOperation(operation, toolIds)),
		};
	});
	const programs = data.programs === undefined ? [] : Array.isArray(data.programs) ? data.programs.map(value => readCamProgram(value, setups, toolIds)) : undefined;
	if (!programs) throw invalid();
	const ids = [...tools, ...setups, ...setups.flatMap(({ operations }) => operations), ...programs].map(({ id }) => id);
	const nextId = identifier(data.nextId);
	if (new Set(ids).size !== ids.length || ids.some(id => id >= nextId)) throw new Error('Duplicate milling identifier.');
	return { nextId, tools, setups, ...(programs.length ? { programs } : {}) };
}
