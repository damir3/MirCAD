import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { defaultFeatureName } from '../frontend/src/featureName';
import { featureInputIds, resolvePartFeature } from '../frontend/src/featureParameters';
import { flangeArrow } from '../frontend/src/flangeGizmo';
import { flangeStep } from '../frontend/src/modelInputs';
import type { EdgePick, FaceKey, FlangeFrame, FlangeStep, ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { parameterGraph } from '../frontend/src/parameters';
import { emptyProject, featureToolsets, FeatureChain, planDeletion, readProject, regionReference, type ExtrusionFeature, type Feature, type FlangeFeature, type Project } from '../frontend/src/project';
import { defaultSheetRule, ensureSheetRule, followsSheetRule, withSheetRule } from '../frontend/src/sheetRule';
import type { SketchState } from '../frontend/src/sketchProtocol';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const bend = (t: number, r: number) => Math.PI / 4 * ((r + t) ** 2 - r ** 2);

function rectangle(width: number, height: number): SketchState {
	const doc = new SketchDocument();
	const ids = [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	ids.forEach((id, i) => doc.addLine(id, ids[(i + 1) % ids.length]));
	return sketchState(doc);
}

const plate = (state: SketchState): ExtrusionFeature => ({
	kind: 'extrusion', id: 3, sketch: 1, region: regionReference(state.regions[0], 0), operation: 'new', target: null, reverse: false, depth: 2, sheet: 'rule',
});
const flange = (edges: EdgePick[], changes: Partial<FlangeFeature> = {}): FlangeFeature => ({
	kind: 'flange', id: 4, edges, length: 20, measure: 'outer', angle: 90, radius: null, position: 'inside', flip: false, offsets: [0, 0],
	gap: null, corner: null, cornerRelief: null, bendRelief: null, ...changes,
});
function part(state: SketchState, ...features: Feature[]): Project {
	const project = emptyProject();
	project.sketches.push({ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	project.features.push(plate(state), ...features);
	ensureSheetRule(project);
	return project;
}

interface Built { steps: ModelStep[]; volume: number; lost: number[]; edges: [FaceKey, FaceKey][] }

async function build(project: Project, state: SketchState): Promise<Built> {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => parameterGraph(project.parameters).values, sketchStates: new Map([[1, state]]), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: async () => [3],
	});
	assert.deepEqual([...plan?.blocked.values() ?? []], []);
	const built = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(built.failure(), undefined);
		assert.deepEqual([...built.blocked_fillets()], []);
		const [body, ...others] = JSON.parse(built.bodies()) as { id: number; edges: ({ faces?: [FaceKey, FaceKey] } | null)[] }[];
		assert.equal(body.id, 3, 'a flange keeps the body');
		assert.equal(others.length, 0);
		const { volume } = JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: 3 }]))).items[0] as { volume: number };
		return { steps, volume, lost: [...built.lost_edges()].map(Number), edges: body.edges.flatMap(edge => edge?.faces ? [edge.faces] : []) };
	} finally { built.free(); }
}

const pick = (faces: [FaceKey, FaceKey]): EdgePick => ({ body: 3, edge: { faces } });
/** The edges around the upper face of the plate. */
const rim = ({ edges }: Built) => edges.filter(faces => faces.some(face => face.role === 'end') && faces.some(face => face.role.startsWith('side:'))).map(pick);

test('a flange follows the rule until it is given its own values', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const project = part(state);
	const [edge] = rim(await build(project, state));
	project.features.push(flange([edge]));
	const long = (volume: number, t: number, r: number) => {
		const section = (16 + 4 - r - t) * t + (-r - t) * t + bend(t, r);
		return Math.min(Math.abs(volume - 60 * (40 * t + section)), Math.abs(volume - 40 * (60 * t + section)));
	};
	const check = async (t: number, r: number) => near(long((await build(project, state)).volume, t, r), 0);
	await check(2, 2);
	project.sheetRule!.radius = 3;
	await check(2, 3);
	project.sheetRule!.thickness = 1;
	await check(1, 3);
	(project.features[1] as FlangeFeature).radius = 0.5;
	await check(1, 0.5);
	project.sheetRule!.radius = 5;
	await check(1, 0.5);
});

test('one operation makes a tray, whose corners are those of the rule or its own', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const project = part(state);
	const edges = rim(await build(project, state));
	assert.equal(edges.length, 4);
	project.features.push(flange(edges));
	const own = project.features[1] as FlangeFeature;
	const closed = await build(project, state);
	assert.deepEqual(closed.lost, []);
	const step = closed.steps[1] as FlangeStep;
	assert.deepEqual([step.radius, step.gap, step.corner, step.cornerRelief], [2, 1, 'miter', { shape: 'none', size: 2 }]);
	// The floor, four bends and four walls, less what the corners take.
	const whole = (52 * 32 + 2 * (60 + 40) * 16) * 2 + 2 * (60 + 40) * bend(2, 2);
	assert.ok(closed.volume < whole && closed.volume > 0.9 * whole, `${closed.volume} of ${whole}`);

	project.sheetRule!.gap = 3;
	const wide = (await build(project, state)).volume;
	assert.ok(wide < closed.volume - 1);
	project.sheetRule!.corner = 'open';
	const open = await build(project, state);
	assert.equal((open.steps[1] as FlangeStep).corner, 'open');
	assert.notEqual(open.volume, wide);
	Object.assign(own, { corner: 'miter', gap: 1 });
	near((await build(project, state)).volume, closed.volume);
	project.sheetRule!.cornerRelief = { shape: 'round', size: 5 };
	assert.ok((await build(project, state)).volume < closed.volume - 1);
	own.cornerRelief = { shape: 'none', size: 2 };
	near((await build(project, state)).volume, closed.volume);
});

test('a flange on a flange survives new sizes', async () => {
	await ensureKernels();
	let state = rectangle(60, 40);
	const project = part(state);
	project.features.push(flange([rim(await build(project, state))[0]]));
	const wall = await build(project, state);
	const tips = wall.edges.filter(faces => faces.some(face => face.role.endsWith('/tip')) && faces.some(face => /\/wall(\/back)?$/.test(face.role)));
	assert.equal(tips.length, 2);
	project.features.push(flange([pick(tips[0])], { id: 5, length: 10 }));
	const volumes: number[] = [];
	const check = async () => {
		const built = await build(project, state);
		assert.deepEqual(built.lost, []);
		assert.equal(built.steps.length, 3);
		volumes.push(built.volume);
	};
	await check();
	project.sheetRule = { ...project.sheetRule!, thickness: 1.5, radius: 3 };
	await check();
	(project.features[1] as FlangeFeature).length = 35;
	(project.features[1] as FlangeFeature).angle = 60;
	await check();
	state = rectangle(90, 55);
	project.sketches[0].snapshot = state.snapshot;
	project.features[0] = plate(state);
	await check();
	assert.equal(new Set(volumes.map(volume => volume.toFixed(3))).size, 4);
});

test('a flange is saved whole, and a broken one is refused', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const edge = pick([{ feature: 3, role: 'end' }, { feature: 3, role: 'side:a' }]);
	const other = pick([{ feature: 3, role: 'end' }, { feature: 3, role: 'side:b' }]);
	const own = flange([edge, other], {
		name: 'Walls', length: 12, measure: 'wall', angle: 135, radius: 1, position: 'adjacent', flip: true, offsets: [1, 2.5], gap: 0,
		corner: 'overlap', cornerRelief: { shape: 'round', size: 3 }, bendRelief: { shape: 'none', size: 2 }, expressions: { 'flange-gap': '0 * 2' },
	});
	for (const feature of [flange([edge]), own]) {
		// The document keeps the materials, not the part.
		const { materials: _, ...saved } = plain(part(state, feature));
		assert.deepEqual(plain(readProject(JSON.stringify(saved))), saved);
	}
	const broken = (changes: object) => () => readProject(JSON.stringify(part(state, { ...own, expressions: undefined, ...changes } as Feature)));
	assert.doesNotThrow(broken({}));
	for (const changes of [
		{ length: 0 }, { angle: 4 }, { angle: 181 }, { offsets: [1] }, { offsets: [-1, 0] }, { gap: -1 }, { radius: 0 }, { measure: 'top' }, { position: 'over' },
		{ flip: null }, { corner: 'round' }, { corner: undefined }, { cornerRelief: { shape: 'round' } }, { bendRelief: 'none' }, { edges: [] }, { edges: [edge, edge] },
	]) assert.throws(broken(changes), undefined, JSON.stringify(changes));
	// A file without a rule gets one to follow.
	const { sheetRule: _, ...unruled } = plain(part(state, flange([edge])));
	assert.deepEqual(readProject(JSON.stringify(unruled)).sheetRule, defaultSheetRule());
});

test('a flange tells its inputs, name, toolset and dependents', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const edge = pick([{ feature: 3, role: 'end' }, { feature: 3, role: 'side:a' }]);
	const feature = flange([edge]);
	const always = ['flange-length', 'flange-angle', 'flange-offset-start', 'flange-offset-end'];
	assert.deepEqual(featureInputIds(feature).sort(), [...always].sort());
	const own = flange([edge], { radius: 2, gap: 1, corner: 'miter', cornerRelief: { shape: 'round', size: 1 }, bendRelief: { shape: 'none', size: 2 } });
	assert.deepEqual(featureInputIds(own).sort(), [...always, 'flange-radius', 'flange-gap', 'flange-corner-relief-size', 'flange-bend-relief-size'].sort());
	assert.equal(defaultFeatureName(feature, 1), 'Flange 2');
	assert.deepEqual(featureToolsets(feature), ['sheet']);
	assert.ok(followsSheetRule(feature));
	assert.ok(!followsSheetRule(own));
	assert.equal(withSheetRule(own, undefined, new Map()).feature, own);
	assert.throws(() => flangeStep(feature), /rule/);

	const project = { sheetRule: { ...defaultSheetRule(), gap: 0.5 } };
	const resolve = (expressions: Record<string, string>) => resolvePartFeature(project, { ...feature, expressions }, new Map([['w', 7]]));
	const resolved = resolve({ 'flange-length': 'w * 2', 'flange-offset-end': 'w' }).feature as FlangeFeature;
	assert.deepEqual([resolved.length, resolved.offsets, resolved.gap], [14, [0, 7], 0.5]);
	assert.deepEqual(feature.offsets, [0, 0]);
	assert.match(resolve({ 'flange-angle': 'w - 3' }).error!, /at least 5/);
	assert.match(resolve({ 'flange-offset-start': '-w' }).error!, /at least 0/);

	const after = flange([pick([{ feature: 4, role: 'x/tip' }, { feature: 4, role: 'x/wall' }])], { id: 5 });
	const whole = part(state, feature, after);
	assert.deepEqual([...planDeletion(whole, { kind: 'feature', id: 4 }, new Map())!.features].sort(), [4, 5]);
	const chain = new FeatureChain();
	assert.match(chain.missingInput(feature)!, /unavailable/);
	chain.add(whole.features[0]);
	assert.equal(chain.missingInput(feature), undefined);
	chain.add(feature);
	assert.deepEqual([...chain.bodies], [3]);
});

test('the arrow of the gizmo stands at the end of the wall', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const project = part(state);
	const first = await build(project, state);
	const [edge] = rim(first);
	for (const [length, angle, measure] of [[20, 90, 'outer'], [30, 60, 'inner'], [15, 135, 'wall']] as const) {
		const step = flangeStep(withSheetRule(flange([edge], { length, angle, measure }), project.sheetRule, new Map()).feature as FlangeFeature);
		const base = rebuild_part(JSON.stringify(first.steps));
		const preview = base.preview_sheets(JSON.stringify(step));
		const frame = JSON.parse(preview.flange_frame()) as FlangeFrame;
		const { origin, direction, value } = flangeArrow({ frame, bend: length - frame.straight, radius: 2, length, angle });
		const tip = origin.clone().addScaledVector(direction, value);
		// The middle of the tip is as far along the wall as its flat part is long.
		const center = tip.clone().set(...frame.center);
		near(tip.clone().sub(center).dot(direction), frame.straight, 1e-9);
		near(tip.distanceTo(center), Math.hypot(frame.straight, 3), 1e-9);
		if (angle === 90) near(tip.z, 20, 1e-9);
		preview.free();
		base.free();
	}
});
