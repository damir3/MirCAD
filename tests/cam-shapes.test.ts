import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { before } from 'node:test';
import {
	newOperation, operationProblem, readOperation, takeTool, type CamOperation, type ContourOperation, type ParallelOperation, type RoughOperation, type WaterlineOperation,
} from '../frontend/src/cam/camOperation';
import { CamPaths, type PathAnswer, type PathQuestion } from '../frontend/src/cam/camPaths';
import { withoutLost } from '../frontend/src/cam/camJob';
import { packedPath } from '../frontend/src/cam/packedPath';
import { setupGeometry } from '../frontend/src/cam/setupGeometry';
import { isCollision, unpackEvents } from '../frontend/src/cam/simEvents';
import { startSimulation } from '../frontend/src/cam/simPlayer';
import { simulationProgram } from '../frontend/src/cam/simProgram';
import init, { plan_operation, Simulation } from '../web/pkg/mircad_cam.js';
import { contour, extrusion, operation, partBench, tool, tools, workshop, type Workshop } from './camBench';

before(async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') });
});

/** 40 × 30 × 15 with its upright edges round by 8 mm and its upper ones by 5 mm. */
let soapBuild: ReturnType<Awaited<ReturnType<typeof partBench>>['build']> | undefined;
const soap = async () => workshop(await (soapBuild ??= partBench([
	{ op: 'add_sketch', as: 'base', geometry: [{ rect: { from: [0, 0], to: [40, 30] } }] }, { ...extrusion('$base', [5, 5], 15), as: 'soap' },
	{ op: 'add_feature', kind: 'fillet', radius: 8, edges: { body: '$soap', parallelTo: 'Z' } },
	{ op: 'add_feature', kind: 'fillet', radius: 5, edges: { body: '$soap', near: [20, 0, 15] } },
]).then(({ build }) => build())), setup => { setup.stock = { kind: 'box', side: 5, top: 1, bottom: 0 }; });
const rough = (change?: (operation: RoughOperation) => void, id = 7) => operation<RoughOperation>('rough', id, made => {
	made.stepdown = 3;
	change?.(made);
});
const parallel = (change?: (operation: ParallelOperation) => void, id = 8) => operation<ParallelOperation>('parallel', id, change);
const waterline = (change?: (operation: WaterlineOperation) => void, id = 8) => operation<WaterlineOperation>('waterline', id, change);

/** Whatever goes wrong in a program, and what it leaves. */
function play(shop: Workshop, operations: readonly CamOperation[], tolerance: number) {
	const paths = operations.map((entry, index) => ({ id: index + 1, name: entry.kind, tool: tool(entry.tool), path: shop.path(entry, operations.slice(0, index)) }));
	const program = simulationProgram(setupGeometry(shop.setup, shop.build), shop.build, paths, tolerance)!, simulation = startSimulation(Simulation, program.job);
	assert.ok(simulation.seek(Infinity, 0xffffffff));
	const left = simulation.left(), events = unpackEvents(simulation.events(), left, program.moves.length, program.operations.length);
	simulation.free();
	return { collisions: events.filter(isCollision), left: { area: left[0], thickness: left[2] } };
}

test('a shape comes out of a block within its scallops', async () => {
	const shop = await soap(), outside = contour(made => { made.heights.bottom = { from: 'modelBottom', offset: 0 }; });
	const program = [rough(), outside, parallel(made => { made.scallop = 0.02; }), waterline(made => { made.scallop = 0.02; })];
	const { collisions, left } = play(shop, program, 0.04);
	assert.deepEqual(collisions, []);
	// The bottom lies on the table.
	assert.ok(left.thickness < 0.04, String(left.thickness));
	// Without the steep part, there is much left.
	assert.ok(play(shop, program.slice(0, 3), 0.04).left.thickness > 0.2);
});

test('the outline of round walls is made of their arcs', async () => {
	const shop = await soap(), [wall, ...others] = shop.part.outline();
	assert.equal(others.length, 0);
	assert.equal(wall.vertices.length, 8);
	assert.equal(wall.vertices.filter(([, , bulge]) => Math.abs(Math.abs(bulge) - Math.tan(Math.PI / 8)) < 1e-6).length, 4);
});

test('a shape says what it cannot be made with', async () => {
	const shop = await soap(), problem = (made: CamOperation, before: readonly CamOperation[] = []) => shop.plan(made, before).problems.join(' ');
	assert.match(problem(rough(made => { made.stepover = 6; })), /load must not be more than 5 mm/);
	assert.match(problem(rough(made => { made.rest = { tool: 6 }; })), /No roughing with the earlier tool/);
	assert.equal(problem(rough(made => { made.rest = { tool: 6 }; }), [rough(undefined, 6)]), '');
	assert.match(problem(rough(made => { made.rest = { tool: 1 }; }), [rough(undefined, 1)]), /must not be narrower/);
	assert.match(problem(parallel(made => { made.rest = { tool: 8 }; })), /must be wider/);
	assert.match(problem(parallel(undefined, 7)), /flat end mill/i);
	assert.match(problem(parallel(made => { made.scallop = 0.01; }, 9)), /Only a ball/);
	assert.match(problem(waterline(made => { made.heights.bottom = { from: 'modelTop', offset: 1 }; })), /below the top/);
	const face = { body: shop.build.bodies[0].id, face: shop.build.bodies[0].faceKeys.find(Boolean)! }, gone = { ...face, body: 99 };
	const chosen = parallel(made => { made.faces = [face, gone]; });
	assert.match(problem(chosen), /does not make/);
	assert.deepEqual((withoutLost(chosen, shop.part) as ParallelOperation).faces, [face]);
	for (const change of [{ slope: 91 }, { tolerance: 0 }, { scallop: 0 }, { leave: -1 }]) assert.ok(operationProblem({ ...parallel(), ...change }), JSON.stringify(change));
});

test('what roughing leaves is known to finishing, and only what is asked for is read from a file', async () => {
	const shop = await soap(), over = (made: CamOperation, before: readonly CamOperation[]) => (shop.plan(made, before).jobs[0].job.work as { over: unknown }).over;
	assert.equal(over(parallel(), []), null);
	assert.deepEqual(over(parallel(), [rough(made => { made.leave = 0.5; }), rough(made => { made.stepdown = 1; })]), { leave: 0.5, step: 3 });
	assert.equal(over(parallel(), [{ ...rough(), suppressed: true }]), null);
	const face = { body: shop.build.bodies[0].id, face: shop.build.bodies[0].faceKeys.find(Boolean)! }, ids = new Set(tools.map(({ id }) => id));
	for (const made of [rough(), rough(entry => { entry.rest = { tool: 6 }; }), parallel(entry => { entry.faces = [face]; }), waterline(entry => { entry.rest = { tool: 7 }; delete entry.scallop; })]) {
		const saved = JSON.parse(JSON.stringify({ ...made, id: 5 }));
		assert.deepEqual(readOperation(saved, ids), saved);
		assert.throws(() => readOperation({ ...saved, slope: 'steep', climb: 1, oneWay: 1 }, ids));
		assert.throws(() => readOperation({ ...saved, rest: { tool: 77 } }, ids), /missing tool/);
	}
});

test('the distance of passes comes with the tool', () => {
	const made = newOperation('parallel', 'Parallel 1', tool(8)) as ParallelOperation;
	assert.deepEqual([made.scallop, made.stepover], [0.01, 0.5]);
	takeTool(made, tool(9));
	assert.deepEqual([made.scallop, made.stepover], [undefined, 0.8]);
});

test('a toolpath that takes long waits until it is asked for, can be given up, and holds up no other', async () => {
	const shop = await soap(), asked: { lane: number; question: PathQuestion }[] = [], workers: { onmessage?: (event: { data: PathAnswer }) => void; stopped: boolean }[] = [];
	const paths = new CamPaths(() => {
		const lane = workers.length, worker = { stopped: false, postMessage: (question: PathQuestion) => asked.push({ lane, question }), terminate: () => { worker.stopped = true; } };
		workers.push(worker);
		return worker as never;
	}, () => {});
	const long = shop.plan(rough()), quick = shop.plan(contour() as ContourOperation);
	assert.equal(paths.get(long, false).state, 'waiting');
	assert.equal(asked.length, 0);
	assert.equal(paths.get(long).state, 'making');
	assert.equal(paths.get(long, false).state, 'making');
	assert.equal(paths.get(quick).state, 'making');
	assert.deepEqual(asked.map(({ lane }) => lane), [0, 1]);
	assert.ok(asked[0].question.part!.length > 0 && !asked[1].question.part);
	paths.cancel();
	assert.deepEqual(workers.map(({ stopped }) => stopped), [true, false]);
	assert.equal(paths.get(long, false).state, 'waiting');
	assert.equal(paths.get(quick).state, 'making');
	assert.equal(paths.get(long).state, 'making');
	assert.equal(workers.length, 3);
	const { id, jobs, part } = asked.at(-1)!.question;
	workers[2].onmessage!({ data: { id, paths: jobs.map(job => packedPath(plan_operation(JSON.stringify(job), part))) } });
	assert.equal(paths.get(long, false).state, 'ready');
	// The same shape on another build is the same.
	assert.equal(paths.get((await soap()).plan(rough()), false).state, 'ready');
	assert.equal(paths.get(shop.plan(rough(made => { made.leave = 0.1; })), false).state, 'waiting');
});
