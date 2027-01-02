import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { defaultSetup, readCam, type CamData } from '../frontend/src/cam/camData';
import { pointLength, withoutLost } from '../frontend/src/cam/camJob';
import { newOperation, operationProblem, readOperation, takeTool, type CamOperation, type ContourOperation, type DrillOperation } from '../frontend/src/cam/camOperation';
import { CamPaths, pathMinutes, type OperationPath, type PathAnswer, type PathQuestion } from '../frontend/src/cam/camPaths';
import { toolShape } from '../frontend/src/cam/camTool';
import { packedPath } from '../frontend/src/cam/packedPath';
import { arcSweep, moveLength } from '../frontend/src/cam/pathMath';
import { setupGeometry } from '../frontend/src/cam/setupGeometry';
import { packToolpath, type ToolMove } from '../frontend/src/cam/toolpath';
import init, { Simulation, plan_operation } from '../web/pkg/mircad_cam.js';
import { contour, drill, face, hole, holePicks, levelFace, near, operation, partBench, plate, plateOperations, straightIn, tool, tools, type Workshop, windowEdges, workshop } from './camBench';

before(async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') });
});

/** Play paths on the stock of a setup. */
function simulate({ setup, build, part }: Workshop, program: [CamOperation, OperationPath][], step = 0.1): Simulation {
	const { stock } = setupGeometry(setup, build);
	const low = part.place(stock!.min);
	const { tools: shapes, moves } = packToolpath({
		tools: program.map(([{ tool: id }]) => toolShape(tool(id))), moves: program.flatMap(([, path], index) => path.moves.map((move): ToolMove => ({ ...move, operation: index }))),
	});
	const simulation = new Simulation(new Float64Array([...low, ...stock!.max.map((value, axis) => value - stock!.min[axis])]), new Float64Array(), step, shapes, moves);
	assert.ok(simulation.seek(moves.length / 8, 0xffffffff));
	return simulation;
}

test('a plate with holes is made whole, and stays on its tabs', async () => {
	const shop = await plate();
	const tabs = { count: 4, width: 4, height: 2 };
	const program: CamOperation[] = [
		face(), drill(2, holePicks(shop, 6)), drill(3, holePicks(shop, 5)), drill(4, holePicks(shop, 6).slice(0, 3)),
		contour(made => Object.assign(made, { geometry: [{ kind: 'edges', edges: windowEdges(shop) }], ...straightIn })), contour(made => { made.tabs = tabs; }),
	];
	// Only the countersunk hole has a cone of its own.
	const sunk = shop.part.holes().filter(({ sink }) => sink);
	assert.equal(sunk.length, 1);
	near(sunk[0].sink!, 10);
	(program[3] as DrillOperation).holes = holePicks(shop, 6).filter(pick => shop.part.holeOf(pick)!.sink);
	assert.deepEqual(program.map(entry => shop.plan(entry).notes), [[], [], [], [], [], []]);
	const paths = program.map(entry => shop.path(entry));
	assert.deepEqual(paths.map(({ notes }) => notes), [[], [], [], [], [], []]);
	assert.deepEqual(paths.map(({ cycles }) => cycles.length), [0, 3, 1, 1, 0, 0]);
	assert.equal(paths[5].tabs.length, 4);
	const simulation = simulate(shop, program.map((entry, index) => [entry, paths[index]]));
	const round = Math.PI * 9 * 10, cone = Math.PI * 2 / 3 * (25 + 15 + 9) - Math.PI * 9 * 2;
	// A drill leaves the cone of its point at the bottom of a blind hole.
	const blind = Math.PI * 6.25 * (6 - pointLength(tool(3)) * 2 / 3);
	const body = (2400 - (1 - Math.PI / 4) * 25 - 400) * 10 - 3 * round - cone - blind;
	// The window keeps what the tool went around, and its corners are as round as the tool.
	const window = 8 * 8 * 10 + (4 - Math.PI) * 9 * 10;
	// The stock ends 1 mm beside the part, and so do the tabs; the tool rounds both of their ends.
	const ends = 2 * (3 - (Math.asin(1) * 9 - (2 * Math.sqrt(5) + 9 * Math.asin(2 / 3))) / 2);
	near(simulation.volume(), body + window + 4 * (4 + ends) * 2, 12);
	simulation.free();
});

test('each wall is cut to its own depth, the one that frees the part last', async () => {
	const shop = await plate();
	// The top face has the outline, the window and all holes in it. Too small ones are left out, and said so.
	const top = contour(made => { made.geometry = [{ kind: 'face', ...levelFace(shop, 10, 1) }]; });
	const planned = shop.plan(top);
	assert.deepEqual(planned.problems, []);
	assert.equal(planned.walls.length, 6);
	const bottoms = planned.jobs.map(({ job }) => Math.round((job.work as { bottom: number }).bottom * 1e3) / 1e3);
	assert.deepEqual([...bottoms].sort((a, b) => a - b), [-11, -7, -3].filter(value => bottoms.includes(value)));
	assert.ok(bottoms.includes(-11) && bottoms.includes(-7), String(bottoms));
	assert.equal(planned.jobs.at(-1)!.walls.some(index => Math.abs(planned.walls[index].vertices[0][0]) < 2), true);
	assert.match(shop.path(top).notes.join(), /too narrow/);
});

test('a wall is not cut into, from whichever side the tool goes', async () => {
	const shop = await plate();
	for (const climb of [true, false]) for (const entry of ['helix', 'ramp', 'plunge'] as const) {
		const around = contour(made => Object.assign(made, { climb, entry }));
		const simulation = simulate(shop, [[around, shop.path(around)]], 0.2);
		// What is left is the plate without its holes, as high as the stock.
		near(simulation.volume(), (2400 - (1 - Math.PI / 4) * 25) * 11, 40);
		simulation.free();
	}
	// Flipped, the tool goes around the inside of the outline.
	const inside = contour(made => Object.assign(made, { flip: true, ...straightIn }));
	const simulation = simulate(shop, [[inside, shop.path(inside)]], 0.2);
	near(simulation.volume(), (62 * 42 - 2400 + 48 * 28) * 11, 150);
	simulation.free();
});

test('tabs stay where they were put, whichever side is cut', async () => {
	const shop = await plate();
	const even = contour(made => { made.tabs = { count: 3, width: 4, height: 2 }; });
	assert.equal(shop.path(even).tabs.length, 3);
	const put = contour(made => { made.tabs = { count: 3, width: 4, height: 2, places: [[0.1, 0.6]] }; });
	const [first, second] = shop.path(put).tabs;
	near(first.at, 0.1);
	const flipped = shop.path({ ...put, flip: true }).tabs;
	near(flipped[0].place[0], first.place[0]);
	near(flipped[1].place[1], second.place[1]);
	near(first.place[2], -11 + 2);
});

test('holes go as deep as they are, through with the whole point, and a countersink as wide as it is', async () => {
	const shop = await plate();
	const jobHoles = (made: DrillOperation) => {
		const planned = shop.plan(made);
		assert.deepEqual(planned.problems, []);
		return (planned.jobs[0].job.work as { holes: { top: number; bottom: number }[] }).holes;
	};
	const through = jobHoles(drill(2, holePicks(shop, 6)));
	assert.equal(through.length, 3);
	for (const { top, bottom } of through) {
		near(top, 0);
		near(bottom, -11 - 1 - 3 / Math.tan(59 * Math.PI / 180));
	}
	near(jobHoles(drill(3, holePicks(shop, 5)))[0].bottom, -7);
	near(jobHoles(drill(3, holePicks(shop, 5), made => { made.heights.bottom.offset = 1; made.heights.top = { from: 'chosen', offset: 0 }; }))[0].bottom, -6);
	const plain = holePicks(shop, 6).filter(pick => !shop.part.holeOf(pick)!.sink);
	assert.match(shop.plan(drill(4, plain)).problems[0], /diameter of the countersink/);
	near(jobHoles(drill(4, plain, made => { made.width = 9; }))[0].bottom, -1 - 4.5);
	assert.match(shop.plan(drill(4, plain, made => { made.width = 13; })).problems[0], /narrower/);
	// Tapping goes by the pitch.
	const tap = drill(5, plain), planned = shop.plan(tap);
	assert.equal(tap.cycle, 'tap');
	near(planned.jobs[0].job.feeds.plunge, tap.speed * tool(5).pitch);
	assert.match(shop.plan(drill(2, plain, made => { made.cycle = 'tap'; })).problems[0], /needs a tap/);
	assert.match(shop.plan(drill(6, plain)).notes[0], /wider/);
});

test('heights are measured from what they name, and must be in order', async () => {
	const shop = await plate();
	const heights = (change: (made: ContourOperation) => void) => shop.plan(contour(change));
	near(heights(() => {}).heights.clearance!, 10);
	const low = levelFace(shop, 0, -1);
	near(heights(made => { made.heights.bottom = { from: 'face', offset: -0.5, ...low }; }).heights.bottom!, -11.5);
	assert.match(heights(made => { made.heights.clearance.offset = 1; }).problems[0], /clearance height/);
	assert.match(heights(made => { made.heights.retract.offset = -2; }).problems[0], /retract height/);
	assert.match(heights(made => { made.heights.bottom = { from: 'stockTop', offset: 1 }; }).problems[0], /below the top/);
	assert.match(shop.plan(face(made => { made.heights.bottom.offset = -2; })).notes[0], /2 mm below the top of the part/);
	assert.match(shop.plan(contour(made => { made.heights.bottom.offset = -40; })).notes[0], /stands out/);
	assert.deepEqual(shop.plan(face(made => { made.heights.top = { from: 'modelTop', offset: 0 }; })).problems, [], 'One pass at the top of the part');
});

test('what is chosen and gone is said, and no path is made', async () => {
	const shop = await plate();
	const other = { body: 99, face: levelFace(shop, 10, 1).face };
	assert.match(shop.plan(contour(made => { made.geometry = []; })).problems[0], /Choose what/);
	assert.match(shop.plan(contour(made => { made.geometry = [{ kind: 'face', ...other }]; })).problems[0], /gone/);
	assert.match(shop.plan(contour(made => { made.geometry = [{ kind: 'edges', edges: [{ ...windowEdges(shop)[0], body: 99 }] }]; })).problems[0], /gone/);
	assert.match(shop.plan(drill(2, [other])).problems[0], /gone/);
	assert.match(shop.plan(drill(2, [])).problems[0], /Choose the holes/);
	assert.match(shop.plan(face(made => { made.tool = 77; })).problems[0], /tool is gone/);
	assert.match(shop.plan(contour(made => { made.tool = 2; })).problems[0], /cannot do this/);
	assert.deepEqual(shop.plan(drill(2, [other])).jobs, []);
	// The rest stays when what is gone is dropped.
	const holes = holePicks(shop, 6), edges = windowEdges(shop), mended = (operation: CamOperation) => withoutLost(operation, shop.part);
	assert.equal(mended(drill(2, holes)), undefined);
	assert.deepEqual((mended(drill(2, [...holes, other])) as DrillOperation).holes, holes);
	const around = mended(contour(made => {
		made.geometry = [{ kind: 'outline' }, { kind: 'face', ...other }, { kind: 'edges', edges: [...edges, { ...edges[0], body: 99 }] }];
		made.tabs = { count: 2, width: 3, height: 1, places: [[0.5]] };
	})) as ContourOperation;
	assert.deepEqual([around.geometry, around.tabs], [[{ kind: 'outline' }, { kind: 'edges', edges }], { count: 2, width: 3, height: 1 }]);
});

test('after the part changes, the same operations follow it', async () => {
	const { edit, build } = await partBench(plateOperations);
	const before = workshop(await build());
	const around = contour(made => { made.tabs = { count: 4, width: 4, height: 2 }; }), holes = drill(2, holePicks(before, 6));
	const window = contour(made => { made.geometry = [{ kind: 'edges', edges: windowEdges(before) }]; });
	const right = (path: OperationPath) => Math.max(...path.moves.map(({ x }) => x));
	const lengths = [around, window, holes].map(entry => before.path(entry).length);
	await edit([{ op: 'set_parameter', name: 'width', expression: '80' }] as PartOperation[]);
	const after = workshop(await build());
	near(right(after.path(around)) - right(before.path(around)), 20, 0.01);
	assert.ok(after.path(around).length > lengths[0] + 100);
	assert.equal(after.path(holes).cycles.length, 3);
	near(after.path(window).length, lengths[1], 0.5);
});

test('turned over, the part is cut from below', async () => {
	const shop = await plate(setup => { setup.frame.up = { kind: 'axis', axis: '-z' }; });
	assert.deepEqual(shop.part.holes().map(({ diameter }) => Math.round(diameter)), [6, 6, 6], 'The blind hole is closed from here');
	const around = contour();
	const simulation = simulate(shop, [[around, shop.path(around)]], 0.2);
	near(simulation.volume(), (2400 - (1 - Math.PI / 4) * 25) * 11, 40);
	simulation.free();
});

test('operations come back from a file as they were, and broken ones are refused', async () => {
	const shop = await plate();
	const operations: CamOperation[] = [
		face(made => { made.heights.bottom = { from: 'face', offset: 0.2, ...levelFace(shop, 10, 1) }; }),
		contour(made => {
			made.geometry = [{ kind: 'outline' }, { kind: 'face', ...levelFace(shop, 10, 1) }, { kind: 'edges', edges: windowEdges(shop) }];
			made.tabs = { count: 2, width: 3, height: 1, places: [null, [0.25, 0.5]] };
		}),
		drill(2, holePicks(shop, 6), made => { made.suppressed = true; made.width = 8; }),
	].map((entry, index) => ({ ...entry, id: 20 + index }));
	const cam: CamData = { nextId: 30, tools, setups: [{ ...defaultSetup(10, 'Setup 1', 1), operations }] };
	const read = (data: unknown) => readCam(JSON.parse(JSON.stringify(data)), new Set([1]));
	assert.deepEqual(read(cam), JSON.parse(JSON.stringify(cam)));
	const { operations: _, ...older } = cam.setups[0];
	assert.deepEqual(read({ ...cam, setups: [older] })!.setups[0].operations, []);
	const broken = (change: (operation: Record<string, never>) => void, index = 1) => () => {
		const copy = structuredClone(cam);
		change(copy.setups[0].operations[index] as never);
		read(copy);
	};
	assert.throws(broken(entry => { entry.tool = 99 as never; }), /missing tool/);
	assert.throws(broken(entry => { entry.id = 20 as never; }), /Duplicate/);
	assert.throws(broken(entry => { entry.kind = 'pocket' as never; }), /Invalid milling operation/);
	assert.throws(broken(entry => { entry.stepdown = 0 as never; }), /depth of a pass/);
	assert.throws(broken(entry => { entry.geometry = [{ kind: 'edges', edges: [] }] as never; }), /Invalid milling operation/);
	assert.throws(broken(entry => { entry.tabs = { count: 2, width: 3, height: 1, places: [[2]] } as never; }), /Invalid milling operation/);
	assert.throws(() => readOperation(null, new Set()), /Invalid milling operation/);
});

test('a tool brings its speeds and passes into an operation', () => {
	for (const kind of ['face', 'contour', 'drill'] as const) assert.equal(operationProblem(newOperation(kind, 'A', tool(kind === 'drill' ? 2 : 1))), undefined);
	const around = contour();
	takeTool(around, tool(6));
	assert.deepEqual([around.tool, around.speed, around.feeds.cut], [6, tool(6).speed, tool(6).feed]);
	assert.ok(around.stepdown <= tool(6).cutLength);
	const holes = drill(2, []);
	holes.cycle = 'peck';
	takeTool(holes, tool(3));
	assert.equal(holes.cycle, 'peck');
	takeTool(holes, tool(5));
	assert.equal(holes.cycle, 'tap');
	takeTool(holes, tool(2));
	assert.equal(holes.cycle, 'drill');
});

test('lengths and turns of moves are right', () => {
	const arc = (x: number, y: number, clockwise: boolean): Extract<ToolMove, { kind: 'arc' }> => ({ kind: 'arc', x, y, z: 0, feed: 100, center: [0, 0], clockwise, operation: 0 });
	near(arcSweep([5, 0, 0], arc(0, 5, false)), Math.PI / 2);
	near(arcSweep([5, 0, 0], arc(0, 5, true)), -Math.PI * 1.5);
	near(moveLength([5, 0, 0], arc(5, 0, false)), 10 * Math.PI);
	near(moveLength([0, 0, 0], { kind: 'rapid', x: 3, y: 4, z: 12, operation: 0 }), 13);
});

test('paths are made once, and made again when the part changes', async () => {
	const shop = await plate();
	const asked: PathQuestion[] = [];
	let worker: { onmessage?: (event: { data: PathAnswer }) => void; onerror?: (event: { preventDefault(): void }) => void } = {};
	let changes = 0, started = 0;
	const paths = new CamPaths(() => {
		started++;
		return worker = { postMessage: (question: PathQuestion) => asked.push(structuredClone(question)), terminate: () => {} } as never;
	}, () => { changes++; });
	const answer = () => {
		for (const { id, jobs, part } of asked.splice(0)) worker.onmessage!({ data: { id, paths: jobs.map(job => packedPath(plan_operation(JSON.stringify(job), part))) } });
	};
	const planned = shop.plan(contour());
	assert.equal(paths.get(planned).state, 'making');
	assert.equal(paths.get(shop.plan(contour())).state, 'making');
	assert.equal(asked.length, 1, 'The same is asked once');
	answer();
	assert.equal(changes, 1);
	const made = paths.get(planned);
	assert.ok(made.state === 'ready' && made.path.length > 1000 && pathMinutes(made.path) > 1);
	assert.equal(paths.get(shop.plan(contour(entry => { entry.stepdown = 1; }))).state, 'making');
	worker.onerror!({ preventDefault: () => {} });
	assert.equal(paths.get(shop.plan(contour(entry => { entry.stepdown = 1; }))).state, 'failed');
	assert.equal(paths.get(planned), made, 'What was made stays');
	paths.get(shop.plan(contour(entry => { entry.stepdown = 2; })));
	assert.equal(started, 2);
	answer();
	assert.equal(paths.get(shop.plan(contour(entry => { entry.stepdown = 2; }))).state, 'ready');
});
