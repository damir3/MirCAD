import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { copyCam, emptyCam, keepSetupsOf, programUses, readCam, removeSetup, type CamData, type CamProgram } from '../frontend/src/cam/camData';
import { controlKinds, starterMachines } from '../frontend/src/cam/camMachine';
import { usualMachine } from '../frontend/src/cam/camTime';
import { readGcode } from '../frontend/src/cam/gcodeFile';
import { addProgram, guessTools, playedFile, programProblem, shownPath } from '../frontend/src/cam/gcodePlay';
import { postProgram } from '../frontend/src/cam/post/program';
import { fromZero, setupGeometry } from '../frontend/src/cam/setupGeometry';
import { isCollision, unpackEvents } from '../frontend/src/cam/simEvents';
import { startSimulation } from '../frontend/src/cam/simPlayer';
import { moveIndex, simulationProgram, type SimulationProgram } from '../frontend/src/cam/simProgram';
import { newTool } from '../frontend/src/cam/toolLibrary';
import init, { Simulation } from '../web/pkg/mircad_cam.js';
import { contour, drill, face, holePicks, near, plate, straightIn, tool, tools, windowEdges, type Workshop } from './camBench';

before(async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') });
});

const program = (text: string, change: Partial<CamProgram> = {}): CamProgram => ({ id: 0, setup: 1, name: 'Other', text, unit: 'mm', tools: [], ...change });

/** A program as the simulation plays it, with the tools that it is taken to mean. */
function opened(shop: Workshop, text: string, from = tools): { made: SimulationProgram; chosen: CamProgram } {
	const file = readGcode(text, 'mm'), guessed = guessTools(file, from), chosen = program(text, { tools: guessed.chosen }), geometry = setupGeometry(shop.setup, shop.build);
	assert.equal(programProblem(file, chosen, guessed.tools), undefined);
	const { paths, source } = playedFile(file, chosen, guessed.tools, fromZero(geometry.stock!, geometry).max[2]);
	return { made: simulationProgram(geometry, shop.build, paths, 0.1, usualMachine, source)!, chosen };
}

function play(made: SimulationProgram) {
	const simulation = startSimulation(Simulation, made.job);
	assert.ok(simulation.seek(Infinity, 0xffffffff));
	const events = unpackEvents(simulation.events(), simulation.left(), made.moves.length, made.operations.length), volume = simulation.volume();
	simulation.free();
	return { events, volume };
}

test('programs for every control leave the same part when they are opened again', async () => {
	const shop = await plate();
	const steps = [face(), drill(2, holePicks(shop, 6)), contour(made => Object.assign(made, { geometry: [{ kind: 'edges', edges: windowEdges(shop) }], ...straightIn })), contour()];
	const paths = steps.map((operation, index) => ({ id: index + 1, name: ['Top', 'Holes', 'Window', 'Outline'][index], tool: tool(operation.tool), path: shop.path(operation), speed: operation.speed }));
	const own = simulationProgram(setupGeometry(shop.setup, shop.build), shop.build, paths, 0.1)!, expected = play(own);
	for (const control of controlKinds) {
		const machine = { ...starterMachines().find(entry => entry.control === control)!, toolChange: control === 'grbl' || control === 'fluidnc' ? 'pause' as const : 'code' as const };
		const { files, problems } = postProgram({
			document: 'Plate', setup: 'Setup', machine, offset: 54, program: 1,
			operations: paths.map(({ name, tool, path, speed }) => ({ name, tool, speed, moves: path.moves, cycles: path.cycles })),
		});
		assert.deepEqual(problems, []);
		const file = readGcode(files[0].text, 'mm');
		assert.deepEqual(file.problems, [], control);
		assert.deepEqual(file.sections.map(({ name }) => name.toLowerCase()), ['top', 'holes', 'window', 'outline'], control);
		// Without M6 and T, all of a file is done with one tool, so those are not played here.
		if (!/\bM6\b/.test(files[0].text)) continue;
		const { made } = opened(shop, files[0].text), { events, volume } = play(made);
		assert.deepEqual(made.operations.map(({ tool }) => tool.id), paths.map(({ tool }) => tool.id), control);
		assert.deepEqual(events.map(({ kind }) => kind), expected.events.map(({ kind }) => kind), control);
		near(volume, expected.volume, expected.volume * 1e-4);
		assert.equal(made.totals.changes, own.totals.changes, control);
		// The feeds are the same, and the ways to the changes of the tool are not in the other one.
		near(made.totals.cutting, own.totals.cutting, own.totals.cutting * 0.01);
	}
});

test('the line of each move is known, and what goes wrong is found in it', async () => {
	const shop = await plate();
	const text = ['G21 G90 G54', 'T1 M6', 'S9000 M3', 'G0 X-10 Y-10 Z5', 'G1 Z-3 F300', 'X20', 'Y20 F600', 'G0 X30 (too early)', 'G0 Z5', 'G53 G0 Z0', 'M30'].join('\n');
	const { made } = opened(shop, text), { events } = play(made), rapid = events.find(({ kind }) => kind === 'rapid')!;
	assert.equal(made.source!.moves.length, made.moves.length);
	assert.equal(made.source!.moves[moveIndex(rapid.at)].line, 8);
	assert.equal(made.source!.lines[7], 'G0 X30 (too early)');
	assert.ok(events.filter(isCollision).length >= 1);
});

test('a plunge into the part is told of with its own line', async () => {
	const { made } = opened(await plate(), ['G21 G90', 'T1 M6', 'S9000 M3', 'G0 X20 Y20 Z5', 'G1 Z-4 F300', 'G0 Z5', 'M30'].join('\n')), gouge = play(made).events.find(({ kind }) => kind === 'gouge')!;
	assert.equal(made.source!.moves[moveIndex(gouge.at)].line, 5);
});

test('the tool goes up to be changed, so the way there is no collision', async () => {
	const shop = await plate();
	// The same mill twice, with the height lost in between, deep in the stock.
	const text = ['G21 G90', 'T1 M6', 'S9000 M3', 'G0 X-10 Y10 Z5', 'G1 Z-2 F300', 'X5', 'G53 G0 Z0', 'G0 X10 Y-10', 'G0 Z-2', 'G1 X20', 'G0 Z5', 'M30'].join('\n');
	const { made } = opened(shop, text), { events } = play(made);
	assert.deepEqual(events.filter(({ kind }) => kind === 'rapid'), []);
	const high = Math.max(...made.moves.map(({ z }) => z));
	assert.deepEqual(made.moves.slice(3, 6).map(({ kind, x, y, z }) => [kind, x, y, z]), [['rapid', 5, 10, high], ['rapid', 10, -10, high], ['rapid', 10, -10, -2]]);
	assert.deepEqual(made.source!.moves.slice(3, 6).map(({ line }) => line), [6, 9, 9]);
});

test('tools are taken from the document when they fit, and made when they do not', () => {
	const file = readGcode(readFileSync('tests/gcode/fusion-haas.nc', 'utf8'), 'mm');
	// T3 of the document is the drill of 5 mm already. T1 there is another mill.
	const { tools: all, chosen } = guessTools(file, tools);
	assert.deepEqual(chosen.map(({ number }) => number), [1, 3, 5]);
	assert.equal(chosen[1].tool, 3);
	assert.ok(chosen[0].tool < 0 && chosen[2].tool < 0);
	const cam: CamData = { ...emptyCam(), nextId: 20, tools: structuredClone(tools), setups: [] };
	const id = addProgram(cam, program('', { tools: chosen }), all);
	assert.deepEqual(cam.tools.slice(tools.length).map(({ id, number, kind, diameter }) => [id, number, kind, diameter]), [[20, 10, 'flat', 12], [21, 11, 'vbit', 6]]);
	assert.deepEqual([cam.programs![0].tools.map(({ tool }) => tool), id, cam.nextId], [[20, 3, 21], 22, 23]);
	// What was chosen before stays.
	assert.deepEqual(guessTools(file, tools, [{ number: 1, tool: 7 }]).chosen[0], { number: 1, tool: 7 });
	const unknown = readGcode('G21 G90 T9 M6\nG0 X0 Y0 Z0', 'mm');
	assert.equal(programProblem(unknown, program(''), tools), 'Choose the tool for T9.');
	assert.equal(programProblem(readGcode('G21 G0 X0 Y0 Z0', 'mm'), program(''), tools), 'Choose the tool of the program.');
});

test('a document keeps programs, and lets go of them with their setup', async () => {
	const { setup } = await plate(), text = 'G21\nG0 X0 Y0 Z0';
	const cam: CamData = { nextId: 30, tools: [newTool(2, 1, 'flat', 6)], setups: [setup], programs: [program(text, { id: 5, tools: [{ number: 0, tool: 2 }] })] };
	const saved = readCam(JSON.parse(JSON.stringify(cam)), new Set([1]));
	assert.deepEqual(saved, cam);
	assert.deepEqual(programUses(saved, 2).map(({ id }) => id), [5]);
	const copy = copyCam(saved);
	copy.programs![0].tools[0].tool = 7;
	assert.equal(saved.programs![0].tools[0].tool, 2);
	removeSetup(copy, setup.id);
	assert.equal(copy.programs, undefined);
	assert.equal(keepSetupsOf(saved, [{ id: 9 }])?.programs, undefined);
	assert.equal('programs' in readCam({ nextId: 1, tools: [], setups: [] }, new Set()), false);
	for (const change of [{ setup: 9 }, { tools: [{ number: 1, tool: 9 }] }, { tools: [{ number: 1, tool: 2 }, { number: 1, tool: 2 }] }, { text: 5 }, { unit: 'cm' }, { id: 1 }, { name: ' ' }]) {
		assert.throws(() => readCam({ ...cam, programs: [{ ...cam.programs![0], ...change }] }, new Set([1])), JSON.stringify(change));
	}
});

test('the view has the moves of a program once', () => {
	const file = readGcode('G21 G90 G0 X0 Y0 Z5\nG1 Z0 F100\nX10\nG28 G91 Z0\nG90 G0 X20 Y0 Z5', 'mm');
	const path = shownPath(file, 0);
	near(path.length, 15);
	assert.equal(shownPath(file, 2), path);
	assert.notEqual(shownPath(file, 20), path);
});

test('a long program is read in time', () => {
	const lines = Array.from({ length: 60_000 }, (_, index) => `X${(index % 1000) / 10} Y${Math.floor(index / 1000) / 10} Z${-(index % 7) / 10}`);
	const start = performance.now(), file = readGcode(['G21 G90 G0 X0 Y0 Z5', 'G1 F1000', ...lines, 'M30'].join('\n'), 'mm');
	assert.equal(file.moves.length, 60_001);
	// Far above what it takes, also on a busy computer, and far below what it would if each line looked through all others.
	assert.ok(performance.now() - start < 15_000, `${performance.now() - start} ms`);
});
