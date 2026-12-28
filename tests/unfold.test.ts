import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part, type Model } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { defaultFeatureName } from '../frontend/src/featureName';
import { featureInputIds, resolvePartFeature } from '../frontend/src/featureParameters';
import type { BodySummary, FaceKey, FacePick, ModelStep, UnfoldStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { parameterGraph } from '../frontend/src/parameters';
import { emptyProject, featureToolsets, FeatureChain, openUnfolds, planDeletion, readProject, regionReference, type Feature, type FlangeFeature, type Project, type RefoldFeature, type UnfoldFeature } from '../frontend/src/project';
import { ensureSheetRule, followsSheetRule, withSheetRule } from '../frontend/src/sheetRule';
import type { SketchState } from '../frontend/src/sketchProtocol';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** How much of the flat sheet a right angle takes by the rule. */
const allowance = Math.PI / 2 * (2 + 0.44 * 2);

function rectangle(width: number, height: number): SketchState {
	const doc = new SketchDocument();
	const ids = [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	ids.forEach((id, i) => doc.addLine(id, ids[(i + 1) % ids.length]));
	return sketchState(doc);
}

const end: FacePick = { body: 3, face: { feature: 3, role: 'end' } };
const unfold = (changes: Partial<UnfoldFeature> = {}): UnfoldFeature => ({ kind: 'unfold', id: 5, face: end, bends: null, kFactor: null, ...changes });
const refold = (changes: Partial<RefoldFeature> = {}): RefoldFeature => ({ kind: 'refold', id: 7, unfold: 5, body: 3, ...changes });

function part(state: SketchState, ...features: Feature[]): Project {
	const project = emptyProject();
	project.sketches.push({ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	project.features.push({
		kind: 'extrusion', id: 3, sketch: 1, region: regionReference(state.regions[0], 0), operation: 'new', target: null, reverse: false, depth: 2, sheet: 'rule',
	}, ...features);
	ensureSheetRule(project);
	return project;
}

async function planned(project: Project, state: SketchState): Promise<{ steps: ModelStep[]; blocked: ReadonlyMap<number, string> }> {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => parameterGraph(project.parameters).values, sketchStates: new Map([[1, state]]), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: async () => [3],
	});
	return { steps, blocked: plan!.blocked };
}

/** Builds steps, and passes the model on. */
function built<T>(steps: ModelStep[], use: (model: Model, body: BodySummary) => T): T {
	const model = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(model.failure(), undefined);
		const bodies = JSON.parse(model.bodies()) as BodySummary[];
		assert.deepEqual(bodies.map(({ id }) => id), [3], 'the sheet stays the same body');
		return use(model, bodies[0]);
	} finally { model.free(); }
}

const names = ({ faceKeys }: BodySummary) => faceKeys.map(key => `${key?.feature}:${key?.role}`).sort();
const measured = (steps: ModelStep[]) => built(steps, (model, body) => {
	const { volume } = JSON.parse(model.measure(JSON.stringify([{ kind: 'body', body: 3 }]))).items[0] as { volume: number };
	const mesh = model.mesh(3n);
	const positions = Array.from(mesh.positions());
	mesh.free();
	const size = [0, 1, 2].map(axis => {
		const along = positions.filter((_, at) => at % 3 === axis);
		return Math.max(...along) - Math.min(...along);
	});
	return { volume, size, names: names(body) };
});

async function flanged(state: SketchState, length: number, all: boolean): Promise<{ project: Project; walls: FlangeFeature; steps: ModelStep[] }> {
	const edges = built((await planned(part(state), state)).steps, (_, body) => body.edges.flatMap(edge => edge && 'faces' in edge ? [edge.faces as [FaceKey, FaceKey]] : []))
		.filter(faces => faces.some(face => face.role === 'end') && faces.some(face => face.role.startsWith('side:')))
		.map(faces => ({ body: 3, edge: { faces } }));
	const walls: FlangeFeature = {
		kind: 'flange', id: 4, edges: all ? edges : [edges[0]], length, measure: 'outer', angle: 90, radius: null, position: 'inside', flip: false, offsets: [0, 0],
		gap: 0, corner: 'open', cornerRelief: null, bendRelief: null,
	};
	const project = part(state, walls);
	return { project, walls, steps: (await planned(project, state)).steps };
}

/** A round hole through the flat sheet. */
const hole = (x: number, y: number, radius: number, depth = 20): ModelStep => ({
	kind: 'extrusion', id: 6, plane: { axis: 'XY', offset: -10 }, profile: { outer: { segs: [{ type: 'arc', center: [x, y], radius, start: 0, sweep: 2 * Math.PI }] }, holes: [] },
	depth, taperAngle: 0, operation: 'cut', target: 3, reverse: true,
}) as unknown as ModelStep;

test('a bracket and a tray unfold in the browser kernel, and fold back as they were', async () => {
	await ensureKernels();
	for (const { sheet, wall, all, volumes, sizes } of [
		{ sheet: [60, 40], wall: 40, all: false, volumes: [9205.4867, 7736.9911], sizes: [[60, 72 + allowance], [92 + allowance, 40]] },
		{ sheet: [100, 60], wall: 25, all: true, volumes: [24378.336], sizes: [[134 + 2 * allowance, 94 + 2 * allowance]] },
	]) {
		const state = rectangle(sheet[0], sheet[1]);
		const { project, steps } = await flanged(state, wall, all);
		const before = measured(steps);
		// The wall of the bracket is on a long edge or on a short one.
		assert.ok(volumes.some(volume => Math.abs(before.volume - volume) < 1e-2), String(before.volume));
		project.features.push(unfold());
		const flat = measured((await planned(project, state)).steps);
		assert.ok(sizes.some(size => [...size, 2].every((expected, axis) => Math.abs(flat.size[axis] - expected) < 1e-3)), String(flat.size));
		project.features.push(refold());
		const { steps: whole, blocked } = await planned(project, state);
		assert.equal(blocked.size, 0);
		assert.deepEqual(whole.at(-1), { kind: 'refold', id: 7, unfold: 5 });
		const after = measured(whole);
		near(after.volume, before.volume, 1e-3);
		after.size.forEach((size, axis) => near(size, before.size[axis]));
		assert.deepEqual(after.names, before.names);
	}
});

test('a hole made across a bend while it is flat goes round the bend', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const { project, steps } = await flanged(state, 25, true);
	const before = measured(steps);
	project.features.push(unfold());
	const { steps: flat } = await planned(project, state);
	const cut = [...flat, hole(4 - allowance / 2, 30, 6)];
	const [open, closed] = [measured(cut), measured([...cut, { kind: 'refold', id: 7, unfold: 5 }])];
	near(open.volume, measured(flat).volume - Math.PI * 36 * 2);
	assert.ok(closed.volume < before.volume - 0.9 * Math.PI * 36 * 2);
	closed.size.forEach((size, axis) => near(size, before.size[axis]));
	assert.ok(closed.names.some(name => name.startsWith('6:')));
	for (const name of before.names) assert.ok(closed.names.includes(name), name);

	// A pocket there does not fold back, and the preview tells which faces it is about.
	const pocket = [...flat, hole(4 - allowance / 2, 30, 1, 11)];
	built(pocket, model => {
		const preview = model.preview_sheets(JSON.stringify({ kind: 'refold', id: 7, unfold: 5 }));
		try {
			const [why, faces] = JSON.parse(preview.flat_trouble()) as [string, number[]];
			assert.match(why, /straight through/);
			assert.equal(faces.length, 1);
		} finally { preview.free(); }
	});
	const failed = rebuild_part(JSON.stringify([...pocket, { kind: 'refold', id: 7, unfold: 5 }]));
	try { assert.match(failed.failure()!, /Operation 7: .*straight through/); } finally { failed.free(); }
});

test('an unfold follows the K factor of the rule until it is given its own', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const { project } = await flanged(state, 25, false);
	project.features.push(unfold());
	project.sheetRule!.kFactor = 0.3;
	const kFactor = async () => ((await planned(project, state)).steps.at(-1) as UnfoldStep).kFactor;
	assert.equal(followsSheetRule(unfold()), true);
	assert.equal(await kFactor(), 0.3);
	(project.features[2] as UnfoldFeature).kFactor = 0.5;
	assert.equal(await kFactor(), 0.5);
	assert.equal(followsSheetRule(unfold({ kFactor: 0.5 })), false);
	assert.equal(followsSheetRule(refold()), false);
});

test('without its Unfold a Refold waits, and what came between builds on the bent sheet', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const { project } = await flanged(state, 25, false);
	project.features.push(unfold({ suppressed: true }), refold());
	const { steps, blocked } = await planned(project, state);
	assert.deepEqual(steps.map(({ id }) => id), [3, 4]);
	assert.deepEqual([...blocked.keys()], [7]);
});

test('the sheets there are to bend back are those left unfolded, each by its last Unfold', () => {
	const project = { features: [unfold(), unfold({ id: 8 }), unfold({ id: 9, face: { ...end, body: 4 } }), refold({ id: 10, unfold: 8 }), refold()] as Feature[] };
	const ids = (count?: number) => openUnfolds(project, count).map(({ id }) => id);
	assert.deepEqual(ids(0), []);
	assert.deepEqual(ids(1), [5]);
	assert.deepEqual(ids(2), [8]);
	assert.deepEqual(ids(3), [8, 9]);
	assert.deepEqual(ids(4), [5, 9]);
	assert.deepEqual(ids(), [9]);
	project.features[3].suppressed = true;
	assert.deepEqual(ids(), [8, 9]);
});

test('Unfold and Refold are saved whole, and broken ones are refused', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const { project } = await flanged(state, 25, false);
	const bend: FacePick = { body: 3, face: { feature: 4, role: 'edge/bend' } };
	project.features.push(unfold({ name: 'Flat', bends: [bend] }), refold());
	const read = readProject(JSON.stringify(project));
	assert.deepEqual(plain(read.features.slice(2)), plain(project.features.slice(2)));
	const broken = (change: (saved: Project) => void) => {
		const saved = plain(project);
		change(saved);
		assert.throws(() => readProject(JSON.stringify(saved)));
	};
	broken(saved => { (saved.features[2] as UnfoldFeature).bends = []; });
	broken(saved => { (saved.features[2] as UnfoldFeature).kFactor = 2; });
	broken(saved => { (saved.features[2] as UnfoldFeature).bends = [{ ...bend, body: 9 }]; });
	broken(saved => { (saved.features[3] as RefoldFeature).unfold = 4; });
	broken(saved => { (saved.features[3] as RefoldFeature).body = 4; });
	broken(saved => { saved.features.reverse(); });
});

test('Unfold and Refold tell their inputs, names, toolset and dependents', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const { project } = await flanged(state, 25, false);
	project.features.push(unfold(), refold());
	assert.deepEqual(project.features.slice(2).map((feature, index) => defaultFeatureName(feature, index)), ['Unfold 1', 'Refold 2']);
	assert.deepEqual(project.features.slice(2).map(featureToolsets), [['sheet'], ['sheet']]);
	assert.deepEqual(featureInputIds(unfold()), []);
	assert.deepEqual(featureInputIds(unfold({ kFactor: 0.4 })), ['unfold-k-factor']);
	const own = (expression: string) => resolvePartFeature(project, unfold({ kFactor: 0.4, expressions: { 'unfold-k-factor': expression } } as never), new Map([['k', 0.1]]));
	assert.equal((own('k * 5').feature as UnfoldFeature).kFactor, 0.5);
	assert.match(own('k * 20').error!, /at most 1/);

	const chain = new FeatureChain();
	assert.match(chain.missingInput(unfold())!, /unavailable/);
	chain.add(project.features[0]);
	chain.add(project.features[1]);
	assert.equal(chain.missingInput(unfold()), undefined);
	assert.equal(chain.missingInput(refold()), undefined);

	const deleted = (id: number) => [...planDeletion(project, { kind: 'feature', id }, new Map())!.features].sort();
	assert.deepEqual(deleted(5), [5, 7]);
	assert.deepEqual(deleted(7), [7]);
	assert.deepEqual(deleted(3), [3, 4, 5, 7]);
	const { feature } = withSheetRule(unfold(), project.sheetRule, new Map());
	assert.equal((feature as UnfoldFeature).kFactor, 0.44);
});
