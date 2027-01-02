import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { emptyCam, readCam, type CamSetup } from '../frontend/src/cam/camData';
import type { CamOperation } from '../frontend/src/cam/camOperation';
import { defaultSetup } from '../frontend/src/cam/camData';
import type { OperationPath } from '../frontend/src/cam/camPaths';
import { clockText, moveTimes, timeText, usualMachine } from '../frontend/src/cam/camTime';
import { toolHeights, type CamTool } from '../frontend/src/cam/camTool';
import { setupGeometry } from '../frontend/src/cam/setupGeometry';
import { eventText, isCollision, unpackEvents, type SimulationEvent } from '../frontend/src/cam/simEvents';
import { SimulationPlayer, startSimulation } from '../frontend/src/cam/simPlayer';
import { moveIndex, positionAt, programKey, simulationProgram, timeAt, tipAt, type SimulationProgram } from '../frontend/src/cam/simProgram';
import { SimulationRun, type SimulationAnswer, type SimulationQuestion } from '../frontend/src/cam/simulation';
import type { ToolMove } from '../frontend/src/cam/toolpath';
import init, { Simulation } from '../web/pkg/mircad_cam.js';
import { contour, drill, extrusion, face, holePicks, near, partBench, plate, plateOperations, straightIn, tool, windowEdges, workshop, type Workshop } from './camBench';

before(async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') });
});

interface Step { operation: CamOperation; tool?: CamTool; path?: OperationPath }

function program(shop: Workshop, steps: readonly Step[], tolerance = 0.1): SimulationProgram {
	const paths = steps.map(({ operation, tool: other, path }, index) => ({ id: index + 1, name: `Step ${index + 1}`, tool: other ?? tool(operation.tool), path: path ?? shop.path(operation) }));
	return simulationProgram(setupGeometry(shop.setup, shop.build), shop.build, paths, tolerance)!;
}

function play(made: SimulationProgram): SimulationEvent[] {
	const simulation = startSimulation(Simulation, made.job);
	assert.ok(simulation.seek(Infinity, 0xffffffff));
	const events = unpackEvents(simulation.events(), simulation.left(), made.moves.length, made.operations.length);
	simulation.free();
	return events;
}

const collisions = (made: SimulationProgram) => play(made).filter(isCollision);
const only = (events: readonly SimulationEvent[], kind: SimulationEvent['kind']) => {
	assert.ok(events.length > 0);
	assert.deepEqual([...new Set(events.map(event => event.kind))], [kind]);
	return events[0];
};

/** All that the plate needs. */
const wholePlate = (shop: Workshop): Step[] => [
	face(), drill(2, holePicks(shop, 6)), drill(3, holePicks(shop, 5)), drill(4, holePicks(shop, 6).filter(pick => shop.part.holeOf(pick)!.sink)),
	contour(made => Object.assign(made, { geometry: [{ kind: 'edges', edges: windowEdges(shop) }], ...straightIn })), contour(),
].map(operation => ({ operation }));

test('a sound program has no collisions, and leaves only what its mills do not reach', async () => {
	const shop = await plate();
	for (const tolerance of [0.1, 0.03]) {
		const events = play(program(shop, wholePlate(shop), tolerance));
		const left = only(events, 'left');
		assert.equal(events.length, 1);
		// The corners of the window are as round as the mill, and the blind hole of 5 mm ends in the point of its drill.
		assert.ok(left.amount > 2 && left.amount <= 5, `${left.amount}`);
		assert.ok(left.share! > 0.01 && left.share! < 0.05, `${left.share}`);
		assert.match(eventText(left), /^Material is left on \d% of the part, up to [\d.]+ mm thick$/);
	}
});

test('a skipped operation leaves its material', async () => {
	const shop = await plate();
	const left = only(play(program(shop, wholePlate(shop).filter((_, index) => index !== 4))), 'left');
	assert.ok(left.amount > 15, `${left.amount}`);
});

test('a rapid move through the material is found', async () => {
	const shop = await plate();
	const operation = drill(2, holePicks(shop, 6)), path = shop.path(operation);
	// The drill does not come up before it goes to the next hole.
	const down = path.moves.findIndex(move => move.kind === 'line'), next = path.moves.findIndex((move, index) => index > down && move.kind === 'line');
	const moves = path.moves.map((move, index): ToolMove => index > down && index < next ? { ...move, z: -4 } : move);
	const event = only(collisions(program(shop, [{ operation: face() }, { operation, path: { ...path, moves } }])).filter(({ kind }) => kind !== 'gouge'), 'rapid');
	assert.equal(event.operation, 1);
	assert.ok(event.amount > 100, `${event.amount}`);
	assert.match(eventText(event), /^Rapid move through the material, \d+ mm³$/);
});

test('a holder and a shank that run into the stock are found', async () => {
	const shop = await plate(), outline = contour();
	const mill = { ...tool(1), cutLength: 8, stickout: 30, shank: 6 };
	assert.deepEqual(collisions(program(shop, [{ operation: outline, tool: mill }])), []);
	// The path goes 11 mm down, and the tool comes out of its holder 8 mm.
	const holder = only(collisions(program(shop, [{ operation: outline, tool: { ...mill, stickout: 8 } }])), 'holder');
	near(holder.amount, 3, 0.01);
	const shank = only(collisions(program(shop, [{ operation: outline, tool: { ...mill, shank: 10 } }])), 'shank');
	near(shank.amount, 3, 0.01);
	assert.equal(eventText(shank), 'The shank hits the stock, 3 mm deep');
});

test('a mill that is larger than the path was made for cuts into the part', async () => {
	const shop = await plate(), operation = contour();
	const gouge = only(collisions(program(shop, [{ operation, tool: { ...tool(1), diameter: 6.5, shank: 6 } }])), 'gouge');
	near(gouge.amount, 0.25, 0.02);
	assert.deepEqual(collisions(program(shop, [{ operation, tool: { ...tool(1), diameter: 6.5, shank: 6 } }], 0.3)), []);
});

test('a drill with short flutes is a note, not a collision', async () => {
	const shop = await plate();
	const events = play(program(shop, [{ operation: drill(2, holePicks(shop, 6)), tool: { ...tool(2), cutLength: 6 } }])).filter(({ kind }) => kind !== 'left');
	const flutes = only(events, 'flutes');
	assert.ok(!isCollision(flutes) && flutes.amount > 5, `${flutes.amount}`);
});

/** The plate with a clamp of a height on its left side. */
async function clamped(height: number, change: (setup: CamSetup, clamp: number) => void): Promise<Workshop> {
	const { build } = await partBench([
		...plateOperations,
		{ op: 'add_sketch', as: 'side', geometry: [{ rect: { from: [-20, 10], to: [-4, 30] } }] }, extrusion('$side', [-10, 20], height),
	]);
	const made = await build();
	const clamp = made.bodies.find(({ mesh }) => mesh!.positions.every((value, index) => index % 3 || value < 0))!.id;
	return workshop(made, setup => change(setup, clamp));
}

test('a clamp in the way of the tool is found, and is not made', async () => {
	const around = (setup: CamSetup, clamp: number) => { setup.fixtures = [clamp]; };
	const shop = await clamped(20, around);
	const geometry = setupGeometry(shop.setup, shop.build);
	assert.equal(geometry.bodies.length, 1);
	assert.deepEqual(geometry.fixtures, shop.setup.fixtures);
	assert.deepEqual(geometry.problems, []);
	// Without leads the mill goes along the wall: its side is 6 mm from the part and the clamp 4 mm.
	const operation = contour(made => Object.assign(made, straightIn));
	assert.equal(eventText(only(collisions(program(shop, [{ operation }])), 'fixture')), 'The tool hits a fixture');
	// A low clamp that stands 4 mm away is under the face mill.
	const low = await clamped(5, around);
	assert.deepEqual(collisions(program(low, [{ operation: face() }])), []);
	// Before it is a fixture, it is one of the solids to make.
	assert.equal(setupGeometry((await clamped(5, () => {})).setup, low.build).bodies.length, 2);
});

test('fixtures are kept in the file, and told about when they are gone', async () => {
	const { setup, build } = await clamped(5, (made, clamp) => { made.fixtures = [clamp]; });
	const cam = { ...emptyCam(), nextId: 2, setups: [setup] };
	assert.deepEqual(readCam(JSON.parse(JSON.stringify(cam)), new Set([1])).setups[0].fixtures, setup.fixtures);
	const { fixtures: _, ...old } = setup;
	assert.deepEqual(readCam({ ...cam, setups: [old] }, new Set([1])).setups[0].fixtures, []);
	assert.throws(() => readCam({ ...cam, setups: [{ ...setup, fixtures: 1 }] }, new Set([1])), /Invalid milling setup/);
	assert.match(setupGeometry({ ...setup, fixtures: [99] }, build).problems[0], /fixtures are gone/);
});

test('a round stock and a body as the stock have their own shape', async () => {
	const volume = (shop: Workshop) => {
		const made = program(shop, [{ operation: face(), path: { ...shop.path(face()), moves: [{ kind: 'rapid', x: 0, y: 0, z: 90, operation: 0 }] } }]);
		const simulation = startSimulation(Simulation, made.job);
		const result = simulation.volume();
		simulation.free();
		return result;
	};
	const round = await plate(setup => { setup.stock = { kind: 'cylinder', diameter: 80, height: 12, top: 1 }; });
	near(volume(round) / (Math.PI * 1600 * 12), 1, 0.002);
	const { build } = await partBench([
		{ op: 'add_sketch', as: 's', geometry: [{ rect: { from: [0, 0], to: [30, 20] } }] }, { ...extrusion('$s', [5, 5], 10), as: 'made' },
		{ op: 'add_sketch', as: 'l', geometry: [{ rect: { from: [-5, -5], to: [35, 25] } }, { circle: { center: [0, 22], radius: 2 } }] }, extrusion('$l', [-4, -4], 12),
	]);
	const made = await build();
	const stock = made.bodies.at(-1)!.id;
	near(volume(workshop(made, setup => { setup.stock = { kind: 'body', body: stock }; })) / ((1200 - Math.PI * 4) * 12), 1, 0.002);
});

test('round faces are compared as round, not as the flat facets that show', async () => {
	const ring = async (radius: number) => {
		const { build } = await partBench([{ op: 'add_sketch', as: 's', geometry: [{ rect: { from: [-radius - 20, -radius - 20], to: [radius + 20, radius + 20] } }, { circle: { center: [0, 0], radius } }] }, extrusion('$s', [radius + 10, 0], 10)]);
		return workshop(await build());
	};
	const [small, large] = await Promise.all([ring(10), ring(250)]);
	// How far the corners and the middles of the sides of the triangles are from the circle.
	const off = ({ build }: Workshop, { part }: SimulationProgram['job'], radius: number) => {
		const origin = setupGeometry(defaultSetup(1, 'Setup 1', 1), build).origin;
		let most = 0;
		for (let at = 0; at < part.length; at += 9) for (let side = 0; side < 3; side++) {
			const [a, b] = [at + side * 3, at + (side + 1) % 3 * 3].map(from => [part[from] + origin[0], part[from + 1] + origin[1]]);
			if ([a, b].every(([x, y]) => Math.abs(Math.hypot(x, y) - radius) < 0.01)) most = Math.max(most, Math.abs(Math.hypot((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) - radius));
		}
		return most;
	};
	const steps = [{ operation: face() }];
	for (const [shop, radius] of [[small, 10], [large, 250]] as const) {
		const made = program(shop, steps);
		assert.equal(made.tolerance, 0.1);
		const most = off(shop, made.job, radius);
		assert.ok(most > 0 && most < 0.005, String(most));
	}
});

const line = (x: number, y: number, feed = 600): ToolMove => ({ kind: 'line', x, y, z: 0, feed, operation: 0 });
const total = (moves: readonly ToolMove[]) => moveTimes(moves).reduce((sum, time) => sum + time, 0);

test('the time of moves has their speeding up and slowing down', () => {
	// 100 mm at 10 mm/s, and a thirtieth of a second at each end, half of it lost.
	near(total([line(0, 0), line(100, 0)]), 10 + 10 / 300, 1e-9);
	// A straight line takes the same in pieces; a corner takes longer, and a turn back stops.
	near(total([line(0, 0), line(30, 0), line(30, 0), line(100, 0)]), 10 + 10 / 300, 1e-9);
	const corner = total([line(0, 0), line(50, 0), line(50, 50)]), back = total([line(0, 0), line(50, 0), line(0, 0)]);
	assert.ok(corner > 10 + 10 / 300 && corner < back);
	near(back, 2 * (5 + 10 / 300), 1e-9);
	// Too short to get to the speed.
	near(total([line(0, 0), line(0.1, 0, 3000)]), 2 * Math.sqrt(0.1 / 300), 1e-9);
	// In a circle of a millimeter the speed is held back.
	const circle = (radius: number): ToolMove[] => [line(radius, 0), { kind: 'arc', x: radius, y: 0, z: 0, feed: 3000, center: [0, 0], clockwise: false, operation: 0 }];
	assert.ok(total(circle(1)) > 2 * Math.PI / Math.sqrt(300));
	near(total(circle(50)), 2 * Math.PI, 0.2);
	assert.equal(timeText(0), '0 s');
	assert.deepEqual([25, 240, 4800].map(timeText), ['25 s', '4 min', '1 h 20 min']);
	assert.deepEqual([0, 245, 4800].map(clockText), ['0:00', '4:05', '1:20:00']);
});

test('a program has the times of its operations and tool changes', async () => {
	const shop = await plate();
	const made = program(shop, wholePlate(shop));
	const { totals, operations, moves, starts, ends } = made;
	assert.deepEqual(operations.map(({ changesTool }) => changesTool), [false, true, true, true, true, false]);
	assert.equal(totals.changes, 4);
	assert.equal(totals.toolChange, 4 * usualMachine.toolChange);
	near(totals.all, totals.cutting + totals.rapid + totals.toolChange, 1e-6);
	assert.ok(totals.cutting > totals.rapid);
	for (let index = 1; index < moves.length; index++) assert.ok(starts[index] >= ends[index - 1] - 1e-9);
	for (const position of [1.5, 7, 12.25, moves.length - 0.5, moves.length]) {
		if (Math.ceil(position) > 0 && ends[moveIndex(position)] === starts[moveIndex(position)]) continue;
		near(positionAt(made, timeAt(made, position)), position, 1e-6);
	}
	// While the tool is changed, it stays at the end of the last move.
	const { first } = operations[1];
	assert.equal(positionAt(made, ends[first - 1] + 5), first);
	assert.equal(tipAt(made, 0), undefined);
	const last = moves[first - 1];
	assert.deepEqual(tipAt(made, first), [last.x, last.y, last.z]);
	assert.deepEqual(tipAt(made, first + 0.5), [moves[first].x, moves[first].y, moves[first].z]);
});

test('a program is known by what it is made of', async () => {
	const shop = await plate(), geometry = setupGeometry(shop.setup, shop.build), path = shop.path(face());
	const key = (more: object = {}, tolerance = 0.1) => programKey(geometry, [{ id: 1, name: 'A', tool: tool(6), path, ...more }], tolerance);
	assert.equal(key(), key());
	for (const other of [key({ name: 'B' }), key({ tool: tool(1) }), key({ path: { ...path } }), key({}, 0.2)]) assert.notEqual(other, key());
	assert.notEqual(programKey(geometry, [{ id: 1, name: 'A', tool: tool(6), path }], 0.1, { ...usualMachine, rapid: 9000 }), key());
	assert.equal(simulationProgram({ ...geometry, stock: undefined }, shop.build, [{ id: 1, name: 'A', tool: tool(6), path }], 0.1), undefined);
});

test('the flutes of a tool go at least over its end', () => {
	const { end, flutes, stickout } = toolHeights({ ...tool(4), cutLength: 1, stickout: 2 });
	near(end, 6);
	assert.deepEqual([flutes, stickout], [end, end]);
});

/** A player and the page it belongs to, without a worker between them. */
function wired() {
	const answers: SimulationAnswer[] = [], asked: SimulationQuestion[] = [];
	const views: { position: number; chunks: number; first: boolean }[] = [];
	let found: [Float64Array, Float64Array, number] | undefined, problem: string | undefined, settle = () => {};
	const fake = {
		onmessage: null as ((event: MessageEvent) => void) | null, onerror: null,
		postMessage: (question: SimulationQuestion) => {
			asked.push(question);
			queueMicrotask(() => player.ask(question));
		},
		terminate: () => { ended++; },
	};
	let ended = 0;
	const player = new SimulationPlayer(job => startSimulation(Simulation, job), answer => {
		answers.push(answer);
		fake.onmessage?.({ data: answer } as MessageEvent);
		if (!run.busy) settle();
	}, () => new Promise(resolve => setImmediate(resolve)));
	const run = new SimulationRun(() => fake as unknown as Worker, {
		view: (position, chunks, first) => views.push({ position, chunks: chunks.length, first }),
		progress: () => {}, ready: (...all) => { found = all; }, failed: text => { problem = text; settle(); },
	});
	return {
		run, answers, asked, views, done: () => new Promise<void>(resolve => { settle = resolve; }),
		get found() { return found; }, get problem() { return problem; }, get ended() { return ended; },
	};
}

test('a program is checked once to its end, and then shows at any place', async () => {
	const shop = await plate(), made = program(shop, wholePlate(shop)), bench = wired();
	let done = bench.done();
	bench.run.start(made.job);
	// Asked for too early, and then again: only the last counts.
	bench.run.seek(3);
	bench.run.seek(10.5);
	await done;
	assert.deepEqual(bench.asked.map(({ kind }) => kind), ['start', 'seek']);
	assert.equal(bench.answers.filter(({ kind }) => kind === 'ready').length, 1);
	assert.ok(bench.views[0].first && bench.views[0].chunks > 0 && !bench.views.at(-1)!.first);
	assert.equal(bench.views.at(-1)!.position, 10.5);
	assert.equal(unpackEvents(bench.found![0], bench.found![1], made.moves.length, 6).filter(isCollision).length, 0);
	assert.ok(bench.found![2] > 0);
	// A move in the air changes nothing of the stock.
	done = bench.done();
	bench.run.seek(10.5);
	await done;
	assert.equal(bench.views.at(-1)!.chunks, 0);
	bench.run.close();
	assert.equal(bench.ended, 1);
});

test('another program takes the place of the one that is played', async () => {
	const shop = await plate(), first = program(shop, wholePlate(shop)), second = program(shop, [{ operation: face() }]), bench = wired();
	const done = bench.done();
	bench.run.start(first.job);
	bench.run.start(second.job);
	await done;
	assert.equal(bench.views.at(-1)!.position, second.moves.length);
	assert.equal(bench.views.filter(({ first: whole }) => whole).length, 1);
	const failed = bench.done();
	bench.run.start({ ...second.job, moves: Float64Array.from([9, 0, 0, 0, 0, 0, 0, 0]), bodies: new Float64Array(), part: new Float64Array(), fixtures: new Float64Array(), solid: new Float64Array(), stock: Float64Array.from([0, 0, 0, 1, 1, 1]), tools: Float64Array.from([0, 6, 0, 0]) });
	await failed;
	assert.ok(bench.problem);
});
