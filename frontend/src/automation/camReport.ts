import { programsOf, type CamData, type CamProgram } from '../cam/camData';
import { machineSpeeds } from '../cam/camMachine';
import { hasHoles, hasWalls, heightNames, isFinish, type CamOperation } from '../cam/camOperation';
import { pathMinutes } from '../cam/camPaths';
import { toolFields, toolName, type CamTool } from '../cam/camTool';
import { machineNotes, type GcodeFile, type GcodeFiles } from '../cam/gcodeFile';
import { programProblem, programTool } from '../cam/gcodePlay';
import type { CamHole } from '../cam/partContours';
import { lowest } from '../cam/post/writer';
import { boxSize, fromZero, type SetupBox } from '../cam/setupGeometry';
import { setupMachine, type MadeOperation, type MadeSetup } from './camWork';
import { brief } from './documentReport';

const round = (value: number, step = 1e3) => Math.round(value * step) / step || 0;
const place = (value: readonly number[]) => value.map(entry => round(entry));
const shownPlaces = 24, shownLines = 8, shownParts = 40;

export function toolReport(tool: CamTool): Record<string, unknown> {
	const { id, number, kind, name: _name, corner, angle, tip, pitch, ...rest } = tool;
	const own = { corner, angle, tip, pitch };
	return { id, number, name: toolName(tool), kind, ...Object.fromEntries(toolFields[kind].map(field => [field, round(own[field])])), ...brief(rest) as object };
}

const boxReport = (box: SetupBox) => ({ min: place(box.min), max: place(box.max), size: place(boxSize(box)) });

/** Holes of one kind together, with where each is in the program. */
function holesReport(holes: readonly CamHole[]): Record<string, unknown>[] {
	const kinds = new Map<string, { holes: CamHole[]; report: Record<string, unknown> }>();
	for (const hole of holes) {
		const { diameter, top, bottom, tip, through, sink } = hole;
		const report = { diameter: round(diameter), top: round(top), bottom: round(bottom), ...(tip < bottom - 1e-3 ? { tip: round(tip) } : {}), ...(through ? { through } : {}), ...(sink ? { countersink: round(sink) } : {}) };
		const key = JSON.stringify(report), known = kinds.get(key);
		if (known) known.holes.push(hole);
		else kinds.set(key, { holes: [hole], report });
	}
	return [...kinds.values()].map(({ holes, report }) => ({ ...report, count: holes.length, at: holes.slice(0, shownPlaces).map(({ x, y }) => [round(x), round(y)]) }));
}

/** What an operation takes its cut from, in short: what the references were is of no use without the part. */
function choiceReport(operation: CamOperation, { planned }: MadeOperation): Record<string, unknown> {
	if (hasHoles(operation)) return { holes: operation.holes.length };
	if (isFinish(operation)) return { faces: operation.faces.length ? operation.faces.map(({ body, face }) => ({ face, body })) : 'all' };
	if (!hasWalls(operation)) return {};
	return {
		geometry: operation.geometry.map(pick => pick.kind === 'outline' ? 'outline' : pick.kind === 'face' ? { face: pick.face, body: pick.body } : { edges: pick.edges.length }),
		...(planned.walls.length ? { contours: planned.walls.length } : {}),
	};
}

function operationReport(made: MadeOperation, minutes: (path: NonNullable<MadeOperation['path']>) => number): Record<string, unknown> {
	const { operation, tool, planned, path, problems } = made;
	const { id, name, kind, suppressed, tool: _tool, speed, feeds, heights, ...own } = operation;
	const { geometry: _geometry, holes: _holes, faces: _faces, ...settings } = own as Record<string, unknown>;
	const cuts = path && Number.isFinite(lowest(path.moves));
	const notes = [...planned.notes, ...path?.notes ?? [], ...(path && !cuts ? ['The toolpath is empty: this operation cuts nothing.'] : [])];
	return {
		id, name, kind, ...(suppressed ? { suppressed } : {}), tool: operation.tool, ...(tool ? { toolName: `T${tool.number} ${toolName(tool)}` } : {}), speed: round(speed), feeds: brief(feeds), ...brief(settings) as object,
		...choiceReport(operation, made),
		heights: Object.fromEntries(heightNames.filter(key => !(key === 'bottom' && kind === 'chamfer') && !(key === 'top' && isFinish(operation))).map(key => {
			const { from, offset } = heights[key];
			return [key, { from, offset: round(offset), ...(planned.heights[key] === undefined ? {} : { z: round(planned.heights[key]) }) }];
		})),
		...(path && cuts ? { toolpath: { cutLength: round(path.length, 10), minutes: round(minutes(path), 100), lowest: round(lowest(path.moves)) } } : {}),
		...(notes.length ? { notes } : {}), ...(problems.length ? { problems } : {}),
	};
}

/** A program from a file: what it is made of, and what of it is not followed. */
function programReport(program: CamProgram, file: GcodeFile, tools: readonly CamTool[], { offset, machine }: MadeSetup['setup']): Record<string, unknown> {
	const problem = programProblem(file, program, tools), notes = [...file.notes, ...machineNotes(file, offset, machine)];
	return {
		id: program.id, name: program.name, lines: file.lines.length, moves: file.moves.length, unit: file.unit, ...(file.saysUnit ? {} : { unitIsGuessed: 'The program does not say its unit. Set unit if it is another one.' }),
		tools: file.tools.map(({ number, line, hint }) => {
			const tool = programTool(program, tools, number);
			return { number, line, ...(tool ? { tool: tool.id, toolName: `T${tool.number} ${toolName(tool)}` } : {}), ...(hint ? { commentSays: brief({ ...hint, number: undefined }) } : {}) };
		}),
		parts: file.sections.slice(0, shownParts).map(({ name, tool, first }) => ({ name, tool, line: file.moves[first].line })), ...(file.sections.length > shownParts ? { partsLeftOut: file.sections.length - shownParts } : {}),
		...(file.box ? { cuts: boxReport(file.box) } : {}),
		...(problem ? { cannotPlay: problem } : {}),
		...(file.problems.length ? { notFollowed: file.problems.map(({ text, lines, count, harmless }) => ({ text, lines: lines.slice(0, shownLines), ...(count > shownLines ? { count } : {}), ...(harmless ? { harmless } : {}) })) } : {}),
		...(notes.length ? { notes } : {}),
	};
}

/** A setup as it comes out on its part. Places are in the program, unless they say that they are on the part. */
export function setupReport(made: MadeSetup, cam: Readonly<CamData>, files: GcodeFiles): Record<string, unknown> {
	const { setup, geometry, part, build } = made, machine = setupMachine(setup), speeds = machineSpeeds(machine);
	const { frame } = setup, { axes: [x, y, z], origin, stock, model } = geometry;
	const minutes = (path: NonNullable<MadeOperation['path']>) => pathMinutes(path, speeds);
	const programs = programsOf(cam, setup.id).map(program => programReport(program, files.get(program), cam.tools as CamTool[], setup));
	const going = made.made.flatMap(({ operation, path }) => path && !operation.suppressed ? [path] : []);
	return {
		id: setup.id, name: setup.name, part: setup.part, bodies: setup.bodies, ...(setup.fixtures.length ? { fixtures: setup.fixtures } : {}),
		stock: setup.stock, up: frame.up.kind === 'axis' ? frame.up.axis.replace('+', '').toUpperCase() : { face: frame.up.face, body: frame.up.body }, ...(frame.flip ? { flip: true } : {}), ...(frame.turn ? { turn: frame.turn } : {}),
		origin: frame.origin.kind === 'box' ? { of: frame.origin.of === 'model' ? 'part' : 'stock', at: frame.origin.at } : 'a point of the part',
		onPart: { zero: place(origin), x: place(x), y: place(y), z: place(z) },
		...(stock ? { stockBox: boxReport(fromZero(stock, geometry)) } : {}), ...(model ? { partBox: boxReport(fromZero(model, geometry)) } : {}),
		holes: holesReport(part.holes()),
		offset: setup.offset, ...(setup.machine ? { machine: brief(setup.machine) } : {}), ...(setup.program ? { program: setup.program } : {}),
		operations: made.made.map(entry => operationReport(entry, minutes)),
		...(going.length ? { minutes: round(going.reduce((sum, path) => sum + minutes(path), 0), 100) } : {}),
		...(programs.length ? { programs } : {}),
		...(geometry.problems.length || build.failure ? { problems: [...build.failure ? [build.failure] : [], ...geometry.problems] } : {}),
	};
}

/** What Manufacture has, for `get_document`. */
export const camReport = (cam: Readonly<CamData> | undefined, made: readonly MadeSetup[], files: GcodeFiles): Record<string, unknown> => ({
	tools: cam?.tools.map(toolReport) ?? [], setups: made.map(setup => setupReport(setup, cam!, files)),
});
