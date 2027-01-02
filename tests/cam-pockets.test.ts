import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { emptyCam, readCam, toolUses } from '../frontend/src/cam/camData';
import { earlierLayers, withoutLost } from '../frontend/src/cam/camJob';
import { operationProblem, readOperation, takeTool, type BoreOperation, type CamOperation, type ChamferOperation, type ContourPick } from '../frontend/src/cam/camOperation';
import type { OperationPath } from '../frontend/src/cam/camPaths';
import { setupGeometry } from '../frontend/src/cam/setupGeometry';
import { eventText, isCollision, unpackEvents, type SimulationEvent } from '../frontend/src/cam/simEvents';
import { startSimulation } from '../frontend/src/cam/simPlayer';
import { simulationProgram } from '../frontend/src/cam/simProgram';
import init, { Simulation } from '../web/pkg/mircad_cam.js';
import { contour, edgesIn, extrusion, face, levelFace, near, operation, partBench, plate, pocket, tool, tools, windowEdges, workshop, type Workshop } from './camBench';

before(async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') });
});

const rect = (from: number[], to: number[]) => ({ rect: { from, to } });

/** The corners of a cut get a radius that a mill of 6 mm can make. */
const round = (feature: string) => ({ op: 'add_feature', kind: 'fillet', radius: 3.5, edges: { body: '$body', parallelTo: 'Z', feature } });

/**
 * A housing of 90 × 60 × 20: a pocket 12 mm deep with a round island, a square one and a hole of 16 mm through its floor,
 * a pocket 6 mm deep, a window, and a chamfer of 1 mm around the top.
 */
const housing = [
	{ op: 'add_sketch', as: 'base', geometry: [rect([0, 0], [90, 60])] },
	{ ...extrusion('$base', [1, 1], 20), as: 'body' },
	{ op: 'add_feature', kind: 'chamfer', distance: 1, edges: { body: '$body', face: { normal: 'Z' } } },
	{ op: 'add_sketch', as: 'deep', plane: { axis: 'XY', offset: 20 }, geometry: [rect([6, 6], [56, 54]), { circle: { center: [20, 20], diameter: 12 } }, rect([30, 32], [44, 44])] },
	{ ...extrusion('$deep', [7, 30, 20], 12, { operation: 'cut' }), as: 'deepCut' },
	round('$deepCut'),
	{ op: 'add_sketch', as: 'rest', plane: { axis: 'XY', offset: 20 }, geometry: [rect([64, 34], [82, 54])] },
	{ ...extrusion('$rest', [70, 40, 20], 6, { operation: 'cut' }), as: 'flatCut' },
	round('$flatCut'),
	{ op: 'add_sketch', as: 'window', plane: { axis: 'XY', offset: 20 }, geometry: [rect([64, 8], [82, 28])] },
	{ ...extrusion('$window', [70, 10, 20], 20, { operation: 'cut' }), as: 'windowCut' },
	round('$windowCut'),
	{ op: 'add_sketch', as: 'bore', plane: { axis: 'XY', offset: 20 }, geometry: [{ circle: { center: [44, 18], diameter: 16 } }] },
	extrusion('$bore', [44, 18, 20], 20, { operation: 'cut' }),
];
let built: Promise<Workshop> | undefined;
const theHousing = () => built ??= partBench(housing).then(async ({ build }) => workshop(await build()));

const floor = (shop: Workshop, height: number): ContourPick => ({ kind: 'face', ...levelFace(shop, height, 1) });
const around = (shop: Workshop, box: readonly number[], height = 20): ContourPick => ({ kind: 'edges', edges: edgesIn(shop, box, height) });
const windowOf = (shop: Workshop) => around(shop, [63, 7, 83, 29]);
/** The upper edges of the chamfer around the top. */
const rim = (shop: Workshop): ContourPick => {
	const inner = new Set(edgesIn(shop, [5, 5, 85, 55], 20).map(pick => JSON.stringify(pick)));
	return { kind: 'edges', edges: edgesIn(shop, [0.5, 0.5, 89.5, 59.5], 20).filter(pick => !inner.has(JSON.stringify(pick))) };
};
const bore = (shop: Workshop, change?: (operation: BoreOperation) => void) => operation<BoreOperation>('bore', 1, made => {
	made.holes = shop.part.holes().map(({ body, faces }) => ({ body, face: shop.build.bodies.find(({ id }) => id === body)!.faceKeys[faces[0]]! }));
	change?.(made);
});
const chamfer = (geometry: ContourPick[], change?: (operation: ChamferOperation) => void) => operation<ChamferOperation>('chamfer', 4, made => {
	made.geometry = geometry;
	change?.(made);
});

function play(shop: Workshop, steps: readonly CamOperation[], tolerance = 0.05): { events: SimulationEvent[]; paths: OperationPath[] } {
	const paths = steps.map((step, index) => shop.path(step, steps.slice(0, index)));
	const made = simulationProgram(setupGeometry(shop.setup, shop.build), shop.build, steps.map((step, index) => ({ id: index + 1, name: `Step ${index + 1}`, tool: tool(step.tool), path: paths[index] })), tolerance)!;
	const simulation = startSimulation(Simulation, made.job);
	assert.ok(simulation.seek(Infinity, 0xffffffff));
	const events = unpackEvents(simulation.events(), simulation.left(), made.moves.length, made.operations.length);
	simulation.free();
	return { events, paths };
}
const collisions = (events: readonly SimulationEvent[]) => events.filter(isCollision).map(eventText);

for (const [kind, leave] of [['pocket', 0.3], ['adaptive', 0.3], ['adaptive', 0]] as const) test(`a housing with pockets and islands is made whole without a gouge: ${kind}, ${leave} mm left`, async () => {
	const shop = await theHousing();
	const pockets = [floor(shop, 8), floor(shop, 14)];
	const steps = [
		face(), pocket(kind, 7, pockets, made => { made.leave = leave; }), pocket(kind, 1, pockets, made => { made.rest = { tool: 7, leave }; }), pocket(kind, 1, [windowOf(shop)]),
		bore(shop), contour(), chamfer([rim(shop)]),
	];
	const { events, paths } = play(shop, steps);
	// The large mill gets neither into the corners nor between the round island and the wall: that is for the small one.
	assert.deepEqual(paths.map(({ notes }) => notes.length > 0), steps.map((_, index) => index === 1));
	assert.deepEqual(events.map(eventText), []);
});

test('floors keep their islands, and a hole in a floor is milled over', async () => {
	const shop = await theHousing();
	const planned = shop.plan(pocket('pocket', 1, [floor(shop, 8), floor(shop, 14)]));
	assert.deepEqual([planned.problems, planned.notes], [[], []]);
	// Each pocket to its own depth; the hole of 16 mm is not among the walls.
	assert.deepEqual(planned.jobs.map(({ job, walls }) => [(job.work as { bottom: number }).bottom, walls]), [[-13, [0, 1, 2]], [-7, [3]]].map(([bottom, walls]) => [bottom, walls]));
	assert.deepEqual(planned.jobs.map(({ job }) => (job.work as { areas: { islands: unknown[] }[] }).areas.map(({ islands }) => islands.length)), [[2], [0]]);
});

test('edges around a pocket and its islands make the same as its floor', async () => {
	const shop = await theHousing();
	const byEdges = shop.plan(pocket('pocket', 1, [around(shop, [5, 5, 57, 55])]));
	assert.deepEqual(byEdges.problems, []);
	const [job] = byEdges.jobs.map(({ job }) => job.work as { bottom: number; areas: { outer: unknown[]; islands: unknown[] }[] });
	assert.equal(byEdges.jobs.length, 1);
	near(job.bottom, -13);
	assert.deepEqual(job.areas.map(({ islands }) => islands.length), [2]);
	// A window ends where its walls end.
	near((shop.plan(pocket('pocket', 1, [windowOf(shop)])).jobs[0].job.work as { bottom: number }).bottom, -21);
});

test('a click on an edge takes the whole loop, also below a chamfer', async () => {
	const shop = await theHousing(), { build, part } = shop;
	const loop = (height: number, box: readonly number[]) => {
		const [pick] = edgesIn(shop, box, height), body = build.bodies.find(({ id }) => id === pick.body)!;
		return part.loop(pick.body, body.edges.findIndex(edge => JSON.stringify(edge) === JSON.stringify(pick.edge)));
	};
	assert.equal(loop(19, [-1, -1, 91, 61]).length, 4);
	assert.equal(loop(20, [63, 7, 83, 29]).length, 8);
	// Both edges of the chamfer make the same path.
	const jobs = [loop(19, [-1, -1, 91, 61]), (rim(shop) as Extract<ContourPick, { kind: 'edges' }>).edges].map(edges => shop.plan(chamfer([{ kind: 'edges', edges }])).jobs.map(({ job }) => job.work as { bottom: number; leave: number }));
	assert.equal(jobs[0].length, 1);
	near(jobs[0][0].bottom, jobs[1][0].bottom);
	near(jobs[0][0].leave, jobs[1][0].leave);
});

test('a pocket says what is wrong with what was chosen', async () => {
	const shop = await theHousing();
	const problem = (geometry: ContourPick[], change?: Parameters<typeof pocket>[3], id = 1, kind: 'pocket' | 'adaptive' = 'pocket') => shop.plan(pocket(kind, id, geometry, change)).problems.join();
	assert.match(problem([]), /Choose the floors/);
	assert.match(problem([floor(shop, 20)]), /has no walls around it/);
	const [edge] = edgesIn(shop, [63, 7, 83, 29], 20);
	assert.match(problem([{ kind: 'edges', edges: [edge] }]), /must be closed/);
	assert.match(problem([floor(shop, 8)], made => { made.stepover = 4; }), /must not be more than 3 mm/);
	assert.match(problem([floor(shop, 8)], made => { made.stepover = 4; }, 1, 'adaptive'), /load must not be more than 3 mm/);
	assert.match(problem([floor(shop, 8)], made => { made.rest = { tool: 1, leave: 0 }; }, 7), /wider than this one/);
	assert.match(problem([floor(shop, 8)], made => { made.rest = { tool: 99, leave: 0 }; }), /earlier tool is gone/);
	assert.match(problem([floor(shop, 8)], undefined, 2), /drill cannot do this/);
});

test('an open side is said, and the tool stays inside of it', async () => {
	const { build } = await partBench([
		{ op: 'add_sketch', as: 'base', geometry: [rect([0, 0], [60, 40])] }, { ...extrusion('$base', [1, 1], 20), as: 'body' },
		{ op: 'add_sketch', as: 'step', plane: { axis: 'XY', offset: 20 }, geometry: [rect([30, -5], [70, 45])] }, extrusion('$step', [40, 10, 20], 8, { operation: 'cut' }),
	]);
	const shop = workshop(await build());
	const planned = shop.plan(pocket('pocket', 1, [floor(shop, 12)]));
	assert.deepEqual(planned.problems, []);
	assert.match(planned.notes.join(), /side of the pocket is open/);
	assert.deepEqual(collisions(play(shop, [face(), pocket('pocket', 1, [floor(shop, 12)])]).events), []);
});

test('a bore goes around in its hole, in full material and after a drill', async () => {
	const shop = await theHousing();
	const depths = (made: BoreOperation) => (shop.plan(made).jobs[0].job.work as { holes: { top: number; bottom: number }[] }).holes;
	// From the floor it starts in to 1 mm below the part.
	assert.deepEqual(depths(bore(shop)).map(({ top, bottom }) => [top, bottom]), [[0, -22]]);
	for (const open of [0, 10]) {
		const { events, paths } = play(shop, [face(), pocket('pocket', 1, [floor(shop, 8)]), bore(shop, made => { made.open = open; })]);
		assert.deepEqual(collisions(events), []);
		assert.deepEqual(paths[2].notes, []);
	}
	assert.match(shop.plan(bore(shop, made => { made.tool = 6; takeTool(made, tool(6)); })).problems.join(), /narrower than the holes: 16 mm/);
});

test('sharp edges are broken to a width, and the tool has to fit a chamfer of the part', async () => {
	const shop = await plate();
	const edges = { kind: 'outline' } as const;
	const broken = chamfer([edges], made => { made.width = 0.8; });
	const simulated = (width: number) => {
		const made = chamfer([edges], other => { other.width = width; });
		const path = shop.path(made);
		const setup = setupGeometry(shop.setup, shop.build);
		const program = simulationProgram(setup, shop.build, [{ id: 1, name: 'Face', tool: tool(6), path: shop.path(face()) }, { id: 2, name: 'Contour', tool: tool(1), path: shop.path(contour()) }, { id: 3, name: 'Chamfer', tool: tool(4), path }], 0.05)!;
		const simulation = startSimulation(Simulation, program.job);
		const before = () => simulation.volume();
		simulation.seek(program.moves.length - path.moves.length, 0xffffffff);
		const whole = before();
		simulation.seek(Infinity, 0xffffffff);
		const taken = whole - before();
		simulation.free();
		return taken;
	};
	// A triangle all along the outline of 200 mm less its four round corners.
	const length = 200 - 40 + 2 * Math.PI * 5;
	near(simulated(0.8), length * 0.32, 6);
	const [{ job }] = shop.plan(broken).jobs, work = job.work as { top: number; bottom: number; leave: number };
	// The cone is as wide at the lower end of the chamfer as it is far from the wall there.
	near(work.bottom, -1 - 0.8 - broken.tipOffset);
	near(work.leave + 6, broken.tipOffset + tool(4).tip / 2);
	assert.deepEqual(shop.plan(broken).problems, []);
	const housing = await theHousing();
	assert.deepEqual(housing.plan(chamfer([rim(housing)])).problems, []);
	const wrong = (change: (operation: ChamferOperation) => void) => shop.plan(chamfer([edges], change)).problems.join();
	assert.match(wrong(made => { made.width = 7; }), /too narrow for a chamfer of 7 mm/);
	assert.match(wrong(made => { made.width = 5.5; made.tipOffset = 0; }), /tip offset must be above 0/);
	assert.match(shop.plan(chamfer([{ kind: 'edges', edges: windowEdges(shop) }], made => { made.tool = 1; })).problems.join(), /cannot do this/);
});

test('new operations are kept in files, and a tool that a rest depends on stays', async () => {
	const shop = await theHousing();
	const made: CamOperation[] = [
		pocket('pocket', 1, [floor(shop, 8)], other => { other.rest = { tool: 7, leave: 0.3 }; }), pocket('adaptive', 7, [windowOf(shop)]), bore(shop), chamfer([rim(shop), { kind: 'outline' }]),
	].map((entry, index) => ({ ...entry, id: 20 + index }));
	const ids = new Set(tools.map(({ id }) => id));
	for (const entry of made) {
		assert.equal(operationProblem(entry), undefined);
		assert.deepEqual(readOperation(JSON.parse(JSON.stringify(entry)), ids), entry);
	}
	assert.throws(() => readOperation({ ...made[0], rest: { tool: 77, leave: 0 } }, ids), /missing tool/);
	assert.throws(() => readOperation({ ...made[0], geometry: [{ kind: 'outline' }] }, ids), /Invalid milling operation/);
	assert.throws(() => readOperation({ ...made[0], stepover: 0 }, ids), /stepover must be above 0/);
	const cam = readCam(JSON.parse(JSON.stringify({ ...emptyCam(), nextId: 40, tools, setups: [{ ...shop.setup, id: 10, operations: made }] })), new Set([1]));
	assert.deepEqual(toolUses(cam, 7).map(({ id }) => id), [20, 21]);
});

test('what is gone from the part can be left out of a pocket', async () => {
	const shop = await theHousing(), other = await plate();
	const both = pocket('pocket', 1, [floor(shop, 8), floor(shop, 14)]);
	assert.equal(withoutLost(both, shop.part), undefined);
	assert.match(other.plan(both).problems.join(), /gone/);
	assert.deepEqual((withoutLost(both, other.part) as typeof both).geometry, []);
});

test('a rest knows whether the tool before it kept its load', () => {
	const geometry: ContourPick[] = [{ kind: 'edges', edges: [] }];
	const numbered = (kind: 'pocket' | 'adaptive', id: number, change: Parameters<typeof pocket>[3] = () => {}, mill = 7) => ({ ...pocket(kind, mill, geometry, change), id });
	const rest = numbered('pocket', 5, made => { made.rest = { tool: 7, leave: 0 }; }, 1), layers = numbered('adaptive', 2, made => { made.stepover = 1.5; });
	const known = { stepover: 1.5, climb: true };
	assert.deepEqual(earlierLayers(rest, [layers, rest]), known);
	assert.deepEqual(earlierLayers(rest, [layers]), known, 'Not in the program yet');
	assert.equal(earlierLayers(rest, [rest, layers]), null, 'Only after it');
	assert.equal(earlierLayers(rest, [layers, numbered('pocket', 3), rest]), null, 'A pocket cleared it');
	assert.equal(earlierLayers(rest, [{ ...layers, suppressed: true }, rest]), null);
	assert.equal(earlierLayers({ ...rest, rest: undefined }, [layers, rest]), null);
});
