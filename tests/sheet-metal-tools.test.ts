import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { renamedProject } from '../frontend/src/documentInsert';
import { defaultFeatureName } from '../frontend/src/featureName';
import { featureInputIds, resolvePartFeature } from '../frontend/src/featureParameters';
import { partRecord, type MircadDocument } from '../frontend/src/mircadDocument';
import { readDocumentFile, writeDocumentFile } from '../frontend/src/projectFile';
import { sketchCurves, type ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { parameterGraph, type ProjectParameter } from '../frontend/src/parameters';
import { PartBuildService } from '../frontend/src/partBuildService';
import { emptyProject, featureToolsets, FeatureChain, isSurfaceBody, planDeletion, readProject, regionReference, type ContourFlangeFeature, type ExtrusionFeature, type Feature, type Project } from '../frontend/src/project';
import { defaultSheetRule, ensureSheetRule, resolveSheetRule, sheetRuleError, sheetRuleSummary, usesSheetMetal, type SheetRule } from '../frontend/src/sheetRule';
import type { NamedCurve, SketchState } from '../frontend/src/sketchProtocol';
import { outwardFlip } from '../frontend/src/surfaceCurves';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A sketch of one line after another. */
function sketch(...points: [number, number][]): SketchState {
	const doc = new SketchDocument();
	const closed = points.length > 2 && points[0].every((value, i) => value === points.at(-1)![i]);
	const ids = (closed ? points.slice(0, -1) : points).map(([x, y]) => doc.addPoint({ x, y }, false).id);
	for (let i = 1; i < points.length; i++) doc.addLine(ids[i - 1], ids[i % ids.length]);
	return sketchState(doc);
}
/** A channel 60 wide and 40 high, open at the top. */
const channel = () => sketch([0, 40], [0, 0], [60, 0], [60, 40]);
/** The section of the channel for a sheet: its walls and two bends. */
const channelSection = (t: number, r: number) => (60 + 2 * 40 - 4 * (r + t)) * t + Math.PI / 2 * ((r + t) ** 2 - r ** 2);

function part(state: SketchState, ...features: Feature[]): Project {
	const project = emptyProject();
	project.sketches.push({ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	project.features.push(...features);
	ensureSheetRule(project);
	return project;
}
const contour = (state: SketchState, changes: Partial<ContourFlangeFeature> = {}): ContourFlangeFeature => ({
	kind: 'contour_flange', id: 3, sketch: 1, curves: [...sketchCurves(state.drawing).keys()], thickness: null, radius: null,
	length: 50, symmetric: false, flipSide: false, reverse: false, ...changes,
});
const plate = (state: SketchState, changes: Partial<ExtrusionFeature> = {}): ExtrusionFeature => ({
	kind: 'extrusion', id: 3, sketch: 1, region: regionReference(state.regions[0], 0), operation: 'new', target: null, reverse: false, depth: 2, sheet: 'rule', ...changes,
});

async function build(project: Project, state: SketchState): Promise<{ steps: ModelStep[]; volumes: number[]; problem?: string }> {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => parameterGraph(project.parameters).values, sketchStates: new Map([[1, state]]), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected,
		bodyIds: async steps => {
			const part = rebuild_part(JSON.stringify(steps));
			try {
				if (part.failure()) throw new Error(part.failure());
				return (JSON.parse(part.bodies()) as { id: number }[]).map(({ id }) => id);
			} finally { part.free(); }
		},
	});
	const built = rebuild_part(JSON.stringify(steps));
	try {
		const problem = [...plan?.blocked.values() ?? []][0] ?? plan?.incomplete ?? built.failure();
		if (problem) return { steps, volumes: [], problem };
		const bodies = JSON.parse(built.bodies()) as { id: number }[];
		return { steps, volumes: bodies.map(({ id }) => (JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: id }]))).items[0] as { volume: number }).volume) };
	} finally { built.free(); }
}

test('a channel follows the rule until it is given its own values', async () => {
	await ensureKernels();
	const state = channel();
	const project = part(state, contour(state));
	assert.deepEqual(project.sheetRule, { ...defaultSheetRule(), material: 1 });
	const [volume] = (await build(project, state)).volumes;
	near(volume, 13_342.5, 0.05);
	near(volume, 50 * channelSection(2, 2));

	project.sheetRule!.thickness = 3;
	near((await build(project, state)).volumes[0], 50 * channelSection(3, 2));
	project.sheetRule!.radius = 5;
	near((await build(project, state)).volumes[0], 50 * channelSection(3, 5));
	(project.features[0] as ContourFlangeFeature).radius = 1;
	near((await build(project, state)).volumes[0], 50 * channelSection(3, 1));
	(project.features[0] as ContourFlangeFeature).thickness = 1.5;
	project.sheetRule = { ...defaultSheetRule(), thickness: 10, radius: 10 };
	near((await build(project, state)).volumes[0], 50 * channelSection(1.5, 1));
});

test('a plate takes its thickness from the rule, and its own depth without it', async () => {
	await ensureKernels();
	const state = sketch([0, 0], [60, 0], [60, 40], [0, 40], [0, 0]);
	const project = part(state, plate(state));
	near((await build(project, state)).volumes[0], 4800);
	project.sheetRule!.thickness = 3;
	near((await build(project, state)).volumes[0], 7200);
	Object.assign(project.features[0], { sheet: 'own', depth: 1 });
	near((await build(project, state)).volumes[0], 2400);
});

test('expressions of the rule rebuild what follows it', async () => {
	await ensureKernels();
	const state = channel();
	const parameters: ProjectParameter[] = [{ name: 'sheet', expression: '1.5', comment: '' } as ProjectParameter];
	const project = part(state, contour(state));
	project.parameters = parameters;
	project.sheetRule = { ...defaultSheetRule(), expressions: { 'sheet-rule-thickness': 'sheet', 'sheet-rule-radius': 'sheet * 2' } };
	near((await build(project, state)).volumes[0], 50 * channelSection(1.5, 3));

	const renamed = renamedProject(project, new Map([['sheet', 'gauge']]));
	assert.deepEqual(renamed.sheetRule!.expressions, { 'sheet-rule-thickness': 'gauge', 'sheet-rule-radius': 'gauge * 2' });

	project.parameters = [{ ...parameters[0], expression: '-1' }];
	assert.match((await build(project, state)).problem!, /Sheet Metal Rule, Thickness \(sheet\)/);
	// A value of its own does not need the rule.
	Object.assign(project.features[0], { thickness: 2, radius: 2 });
	near((await build(project, state)).volumes[0], 50 * channelSection(2, 2));
});

test('the assembly builds a part again when only its rule changes', () => {
	const state = channel();
	const service = new PartBuildService({} as never);
	const project = part(state, contour(state));
	project.parameters = [{ name: 'sheet', expression: '2', comment: '' } as ProjectParameter];
	const key = service.key(project, undefined);
	project.sheetRule!.thickness = 3;
	assert.notEqual(service.key(project, undefined), key);
	project.sheetRule!.expressions = { 'sheet-rule-thickness': 'sheet' };
	const linked = service.key(project, undefined);
	project.parameters[0].expression = '4';
	assert.notEqual(service.key(project, undefined), linked);
});

test('a project file keeps the rule and sheet metal operations and refuses broken ones', async () => {
	await ensureKernels();
	const state = channel(), square = sketch([0, 0], [60, 0], [60, 40], [0, 40], [0, 0]);
	const rule: SheetRule = { ...defaultSheetRule(), thickness: 1, corner: 'open', bendRelief: { shape: 'round', size: 3 }, expressions: { 'sheet-rule-gap': '0.5 + 0.5' } };
	const features = [contour(state), contour(state, { thickness: 1, radius: 3, symmetric: true, flipSide: true, reverse: true, name: 'Rail', suppressed: true }), plate(square), plate(square, { sheet: 'own', depth: 5, reverse: true })];
	for (const feature of features) {
		const project = { ...part(state, feature), sheetRule: rule };
		const read = readProject(JSON.stringify(project));
		const { suppressed: _saved, ...expected } = plain(feature), { suppressed: _read, ...actual } = plain(read.features[0]);
		assert.deepEqual(actual, expected);
		assert.equal(Boolean(read.features[0].suppressed), Boolean(feature.suppressed));
		assert.deepEqual(read.sheetRule, rule);
		assert.deepEqual(featureToolsets(read.features[0]), ['sheet']);
		assert.ok(!isSurfaceBody(read, 3));
	}
	const read = (project: unknown) => readProject(JSON.stringify(project));
	const linked = part(state, contour(state));
	const { sheetRule: _rule, ...without } = linked;
	assert.deepEqual(read(without).sheetRule, defaultSheetRule(), 'what follows the rule always has one');
	assert.equal(read({ ...without, features: [] }).sheetRule, undefined);
	for (const broken of [{ thickness: 0 }, { thickness: '2' }, { kFactor: 2 }, { corner: 'round' }, { cornerRelief: { shape: 'star', size: 1 } }, { bendRelief: undefined }]) {
		assert.throws(() => read({ ...linked, sheetRule: { ...rule, ...broken } }), JSON.stringify(broken));
	}
	for (const broken of [{ thickness: 0 }, { radius: '2' }, { thickness: undefined }, { length: -1 }, { symmetric: 1 }, { curves: [] }, { sketch: 9 }]) {
		assert.throws(() => read({ ...linked, features: [{ ...contour(state), ...broken }] }), JSON.stringify(broken));
	}
	assert.throws(() => read({ ...linked, features: [{ ...plate(square), sheet: true }] }));
	assert.throws(() => read({ ...linked, features: [plate(square, { id: 2 }), { ...plate(square), operation: 'join', target: 2 }] }));
});

test('only a document with sheet metal names its toolset', async () => {
	await ensureKernels();
	const state = channel();
	const document = (project: Project): MircadDocument => ({
		parameters: [], parts: [partRecord(1, 'Part 1', project)], activePart: 1, toolset: 'sheet',
	});
	const saved = async (project: Project) => (await readDocumentFile(await writeDocumentFile(document(project)))).toolset;
	const ordinary = part(state);
	assert.ok(!usesSheetMetal(ordinary));
	assert.equal(await saved(ordinary), undefined, 'earlier builds refuse a toolset they do not know');
	assert.equal(await saved({ ...ordinary, sheetRule: defaultSheetRule() }), 'sheet');
	assert.equal(await saved(part(state, contour(state))), 'sheet');
});

test('sheet metal operations tell their inputs, names and dependents', async () => {
	await ensureKernels();
	const state = channel();
	const flange = contour(state);
	assert.deepEqual(featureInputIds(flange), ['contour-flange-length']);
	assert.deepEqual(featureInputIds({ ...flange, thickness: 1, radius: 1 }), ['contour-flange-length', 'contour-flange-thickness', 'contour-flange-radius']);
	const base = plate(sketch([0, 0], [60, 0], [60, 40], [0, 40], [0, 0]));
	assert.deepEqual(featureInputIds(base), []);
	assert.deepEqual(featureInputIds({ ...base, sheet: 'own' }), ['depth']);
	assert.equal(defaultFeatureName(flange, 0), 'Contour Flange 1');
	assert.equal(defaultFeatureName(base, 1), 'Base Flange 2');

	const values = new Map([['w', -20]]);
	const resolved = resolvePartFeature({ sheetRule: defaultSheetRule() }, { ...flange, expressions: { 'contour-flange-length': 'w' } }, values).feature as ContourFlangeFeature;
	assert.deepEqual([resolved.length, resolved.reverse, resolved.thickness, resolved.radius], [20, true, 2, 2]);

	const round: Feature = { kind: 'fillet', id: 4, body: 3, edges: [{ body: 3, edge: { faces: [{ feature: 3, role: 'start' }, { feature: 3, role: 'side:from' }] } }], parameters: { type: 'constant', radius: 0.5 } } as unknown as Feature;
	const project = part(state, flange, round);
	assert.deepEqual([...planDeletion(project, { kind: 'sketch', id: 1 }, new Map())!.features].sort(), [3, 4]);
	const chain = new FeatureChain();
	assert.equal(chain.missingInput(flange), undefined);
	assert.match(chain.missingInput(round)!, /unavailable/);
	chain.add(flange);
	assert.ok(chain.bodies.has(3));
	assert.equal(chain.missingInput(round), undefined);
});

test('the lines of a sheet are its outer side whichever way they run', () => {
	const line = (a: [number, number], b: [number, number]): NamedCurve => ({ id: '', segments: [{ type: 'line', a, b }] });
	const [left, floor, right] = [line([0, 40], [0, 0]), line([0, 0], [60, 0]), line([60, 0], [60, 40])];
	const back = ({ segments: [segment] }: NamedCurve) => segment.type === 'line' ? line(segment.b as [number, number], segment.a as [number, number]) : assert.fail();
	assert.equal(outwardFlip([left, floor, right]), false);
	assert.equal(outwardFlip([floor, right, left]), false);
	assert.equal(outwardFlip([back(left), floor, right]), true, 'the first curve tells which way the chain runs');
	assert.equal(outwardFlip([floor, back(left), back(right)]), false);
	assert.equal(outwardFlip([back(floor), left, right]), true);
	assert.equal(outwardFlip([floor]), false);
	const arc: NamedCurve = { id: '', segments: [{ type: 'arc', center: [60, 10], radius: 10, start: -Math.PI / 2, sweep: Math.PI / 2 }] };
	assert.equal(outwardFlip([floor, arc]), false);
	assert.equal(outwardFlip([back(floor), arc]), true);
	assert.equal(outwardFlip([arc]), false);
});

test('the side found for the lines gives the same sheet for every order of picks', async () => {
	await ensureKernels();
	const state = channel();
	const curves = sketchCurves(state.drawing);
	const ids = [...curves.keys()];
	for (const order of [ids, [ids[1], ids[0], ids[2]], [...ids].reverse()]) {
		const flipSide = outwardFlip(order.map(id => ({ id, segments: curves.get(id)!.segments })));
		near((await build(part(state, contour(state, { curves: order, flipSide })), state)).volumes[0], 13_342.478, 1e-2);
	}
});

test('a closed loop and a line too short for its bend are refused', async () => {
	await ensureKernels();
	const closed = sketch([0, 0], [60, 0], [60, 40], [0, 40], [0, 0]);
	assert.match((await build(part(closed, contour(closed)), closed)).problem!, /close into a loop/);
	const state = channel();
	assert.match((await build(part(state, contour(state, { radius: 40 })), state)).problem!, /too short for its bends/);
});

test('the rule is read in short and checked by its fields', () => {
	assert.equal(sheetRuleSummary(defaultSheetRule()), '2 mm · R2 · K0.44');
	assert.equal(sheetRuleError(defaultSheetRule()), undefined);
	assert.equal(sheetRuleError({ ...defaultSheetRule(), kFactor: 1.5 }), 'K Factor must be between 0 and 1.');
	assert.equal(sheetRuleError({ ...defaultSheetRule(), thickness: NaN }), 'Thickness must be at least 0.001 mm.');
	const { rule, error } = resolveSheetRule({ ...defaultSheetRule(), expressions: { 'sheet-rule-radius': 'nothing' } }, new Map());
	assert.equal(rule.radius, 2);
	assert.match(error!, /Bend Radius/);
});
