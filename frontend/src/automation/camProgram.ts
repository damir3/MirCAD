import { Vector3 } from 'three';
import { findProgram, programsOf, type CamData, type CamProgram, type CamSetup } from '../cam/camData';
import { clockText } from '../cam/camTime';
import { toolName } from '../cam/camTool';
import { postProgram } from '../cam/post/program';
import { postTolerance } from '../cam/programCheck';
import { eventText, isCollision, type SimulationEvent } from '../cam/simEvents';
import { lineEnd, moveIndex, positionAt, timeAt, tipAt, type SimulationProgram } from '../cam/simProgram';
import type { SetupGeometry } from '../cam/setupGeometry';
import { setupSheet, setupSheetPage } from '../cam/setupSheet';
import type { Point3 } from '../modelProtocol';
import { toBase64 } from './base64';
import type { CamWork, MadeSetup, PlayedProgram } from './camWork';
import { readyOperations, setupMachine } from './camWork';
import { bodyNames, type PartSource } from './documentReport';
import { AgentError, type ProgramMoment, type ProgramRequest } from './protocol';

const round = (value: number, step = 1e3) => Math.round(value * step) / step || 0;
const place = (value: readonly number[]) => value.map(entry => round(entry));
const shownEvents = 40;

/** The setup that was asked for, or the only one. */
export function chosenSetup(cam: Readonly<CamData> | undefined, id: number | undefined): CamSetup {
	const setups = cam?.setups ?? [], names = setups.map(({ id, name }) => `${id} (${name})`).join(', ');
	if (!setups.length) throw new AgentError('not_found', 'The document has no milling setup yet. Make one with edit_cam.');
	const found = id === undefined ? setups.length === 1 ? setups[0] : undefined : setups.find(setup => setup.id === id);
	if (!found) throw new AgentError(id === undefined ? 'invalid_request' : 'not_found', `${id === undefined ? 'Say which setup' : `There is no setup ${id}`}. Setups: ${names}.`);
	return found as CamSetup;
}

/** The program from a file that was asked for, or the only one of a setup without operations. */
export function chosenProgram(cam: Readonly<CamData> | undefined, setup: number | undefined, id: number | undefined): CamProgram | undefined {
	const all = cam?.programs ?? [], names = (programs: readonly CamProgram[]) => programs.map(({ id, name }) => `${id} (${name})`).join(', ');
	if (id !== undefined) {
		const found = findProgram(cam, id);
		if (!found) throw new AgentError('not_found', `There is no program ${id}. ${all.length ? `Programs: ${names(all)}.` : 'Open one with add_program of edit_cam.'}`);
		if (setup !== undefined && found.setup !== setup) throw new AgentError('invalid_request', `${found.name} is a program of setup ${found.setup}, not of ${setup}.`);
		return found;
	}
	const owner = chosenSetup(cam, setup), own = programsOf(cam, owner.id);
	if (owner.operations.some(({ suppressed }) => !suppressed) || !own.length) return undefined;
	if (own.length > 1) throw new AgentError('invalid_request', `${owner.name} has no operations. Say which of its programs: ${names(own)}.`);
	return own[0];
}

/** A point or a direction of the program, on the part. */
export function onPart({ axes, origin }: Pick<SetupGeometry, 'axes' | 'origin'>, [x, y, z]: Point3, isDirection = false): Point3 {
	const point = new Vector3(...isDirection ? [0, 0, 0] as const : origin);
	axes.forEach((axis, index) => point.addScaledVector(new Vector3(...axis), [x, y, z][index]));
	return point.toArray();
}

/** Where a moment is among the moves of a program. */
export function momentPlace(program: SimulationProgram, moment: ProgramMoment | undefined): number {
	if (!moment) return program.moves.length;
	if ('time' in moment) return positionAt(program, moment.time);
	if ('move' in moment) return Math.min(moment.move, program.moves.length);
	if ('line' in moment) {
		if (!program.source) throw new AgentError('invalid_request', 'Only a program from a file has lines. Give an operation, a time or a move.');
		return lineEnd(program.source, moment.line);
	}
	if (program.source) throw new AgentError('invalid_request', 'A program from a file has no operations. Give a line, a time or a move.');
	const made = program.operations.find(({ id }) => id === moment.operation);
	if (!made) throw new AgentError('not_found', `The program has no operation ${moment.operation}. It has: ${program.operations.map(({ id, name }) => `${id} (${name})`).join(', ')}.`);
	return made.first + made.count;
}

const eventReport = (program: SimulationProgram) => (event: SimulationEvent): Record<string, unknown> => {
	const { kind, operation, at, place: where, amount, share } = event, { id, name } = program.operations[operation];
	return {
		kind, text: eventText(event), at: place(where), amount: round(amount),
		...(kind === 'left' ? { share: round(share ?? 0) } : { ...(program.source ? { line: program.source.moves[moveIndex(at)].line } : { operation: id }), name, time: round(timeAt(program, at), 10), clock: clockText(timeAt(program, at)), move: Math.ceil(at) }),
	};
};

/** What the simulation of a program tells. */
export function programReport(made: MadeSetup, program: SimulationProgram, played: PlayedProgram, position: number, file?: CamProgram): Record<string, unknown> {
	const { totals } = program, describe = eventReport(program);
	const collisions = played.events.filter(isCollision), notes = played.events.filter(event => !isCollision(event));
	const listed = (events: readonly SimulationEvent[], name: string) => ({
		[name]: events.slice(0, shownEvents).map(describe), ...(events.length > shownEvents ? { [`${name}LeftOut`]: events.length - shownEvents } : {}),
	});
	const { source } = program, line = source?.moves[moveIndex(position)]?.line;
	const leftOut = file ? [] : made.made.flatMap(({ operation, problems }) => operation.suppressed ? [] : problems.length ? [{ id: operation.id, name: operation.name, problems }] : []);
	const move = program.moves[moveIndex(position)], current = move && position > 0 ? program.operations[move.operation] : undefined, tip = tipAt(program, position);
	return {
		setup: made.setup.id, name: made.setup.name, ...(file ? { program: file.id, programName: file.name } : {}), machine: made.setup.machine?.name ?? 'None chosen. Times are for a usual router.',
		seconds: { all: round(totals.all, 10), cutting: round(totals.cutting, 10), rapid: round(totals.rapid, 10), ...(totals.changes ? { toolChanges: round(totals.toolChange, 10) } : {}) },
		clock: clockText(totals.all), ...(totals.changes ? { toolChanges: totals.changes } : {}), moves: program.moves.length,
		[file ? 'parts' : 'operations']: program.operations.map(({ id, name, tool, first, count }) => ({
			...(file ? {} : { id }), name, tool: `T${tool.number} ${toolName(tool)}`, ...(count ? { from: round(program.starts[first], 10), to: round(program.ends[first + count - 1], 10) } : {}),
		})),
		...(leftOut.length ? { leftOut } : {}),
		...listed(collisions, 'collisions'), ...listed(notes, 'notes'),
		left: { share: round(played.left.whole ? played.left.area / played.left.whole : 0, 1e4), thickness: round(played.left.thickness) },
		tolerance: round(program.tolerance), rayDistance: round(played.step),
		moment: {
			move: round(position), seconds: round(timeAt(program, position), 10), ...(current ? { ...(source ? { line, text: source.lines[line! - 1].slice(0, 200), part: current.name } : { operation: current.id }), tool: `T${current.tool.number} ${toolName(current.tool)}` } : {}),
			...(tip ? { tip: place(tip) } : {}), stockVolume: round(played.volume, 10),
		},
	};
}

/** Writes the G-code of a setup. It is read back and compared with the toolpaths, and simulated, before it is given out. */
export async function exportProgram(work: CamWork, cam: Readonly<CamData>, made: MadeSetup, part: PartSource, document: string, { setupSheet: wantsSheet, allowCollisions }: ProgramRequest, signal?: AbortSignal) {
	const { setup, geometry, build } = made;
	const going = made.made.filter(({ operation }) => !operation.suppressed);
	const problems = [...build.failure ? [build.failure] : [], ...geometry.stock ? [] : geometry.problems, ...going.flatMap(({ operation, problems }) => problems.map(problem => `${operation.name}: ${problem}`))];
	if (!going.length) problems.push('The setup has no operations.');
	if (problems.length) throw new AgentError('build_failed', `${setup.name} cannot be written. ${problems.join(' ')} Nothing was written. Correct it or suppress what is not to be made.`);
	if (!setup.machine) throw new AgentError('invalid_operation', `${setup.name} has no machine, so there is no telling how its control reads a program. Nothing was written. Set machine with edit_setup of edit_cam.`);
	const warnings = geometry.problems;
	const ready = readyOperations(made), machine = setupMachine(setup);
	const posted = postProgram({
		document, setup: setup.name, machine, offset: setup.offset, program: setup.program ?? cam.setups.findIndex(({ id }) => id === setup.id) + 1,
		operations: ready.map(({ name, tool, operation, path }) => ({ name, tool, speed: operation.speed, moves: path.moves, cycles: path.cycles })),
	});
	if (posted.problems.length) throw new AgentError('build_failed', `${setup.name} cannot be written for ${machine.name}. ${posted.problems.join(' ')} Nothing was written.`);
	const program = work.program(made, postTolerance), played = await work.play(program, undefined, signal);
	const describe = eventReport(program), collisions = played.events.filter(isCollision), notes = played.events.filter(event => !isCollision(event));
	const text = (event: SimulationEvent) => event.kind === 'left' ? `${eventText(event)}.` : `${program.operations[event.operation].name}: ${eventText(event)}.`;
	if (collisions.length && !allowCollisions) {
		throw new AgentError('not_allowed', `The simulation found what may break the tool, the clamps or the part: ${collisions.slice(0, 5).map(text).join(' ')}${collisions.length > 5 ? ` And ${collisions.length - 5} more.` : ''} Nothing was written. Correct the operations. Only if the user wants the program as it is, ask for it with allowCollisions: true.`, { collisions: collisions.slice(0, shownEvents).map(describe) });
	}
	const encode = (content: string) => toBase64(new TextEncoder().encode(content));
	const files = posted.files.map(({ name, text }) => ({ name, data: encode(text) }));
	if (wantsSheet) {
		const names = bodyNames(part, build.bodies);
		const sheet = setupSheet({
			document, setup, machine, part: part.name, bodyName: names, geometry, operations: ready, posted, program, warnings: [...warnings, ...[...collisions, ...notes].map(text)],
		});
		if (sheet) files.push({ name: `${document} ${setup.name} Setup Sheet.html`.replace(/[\\/:*?"<>|]/g, ' '), data: encode(setupSheetPage(sheet)) });
	}
	return {
		files, setup: setup.id, machine: machine.name, control: machine.control, offset: `G${setup.offset}`, clock: clockText(program.totals.all),
		programs: posted.files.map(({ name, program: number, operations }) => ({
			name, ...(number === undefined ? {} : { number }), operations: operations.map(index => ready[index].name), tools: [...new Set(operations.map(index => `T${ready[index].tool.number} ${toolName(ready[index].tool)}`))],
		})),
		/** How far the files are from the toolpaths, in mm. */
		off: round(posted.off, 1e5), ...(warnings.length || posted.warnings.length ? { warnings: [...warnings, ...posted.warnings] } : {}),
		...(collisions.length ? { collisions: collisions.slice(0, shownEvents).map(describe) } : {}), ...(notes.length ? { notes: notes.slice(0, shownEvents).map(text) } : {}),
	};
}
