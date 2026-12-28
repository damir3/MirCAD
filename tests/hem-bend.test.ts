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
import { hemStep } from '../frontend/src/modelInputs';
import type { BendStep, EdgePick, FaceKey, FaceProjection, FlangeFrame, FlangePosition, FlangeStep, FlatPattern, ModelStep } from '../frontend/src/modelProtocol';
import { sketchCurves } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { parameterGraph } from '../frontend/src/parameters';
import { emptyProject, featureSketchIds, featureToolsets, FeatureChain, planDeletion, readProject, regionReference, type BendFeature, type ExtrusionFeature, type Feature, type FlangeFeature, type FlatPatternFeature, type HemFeature, type Project } from '../frontend/src/project';
import { bendAllowance, defaultSheetRule, ensureSheetRule, followsSheetRule, usesSheetMetal, withSheetRule } from '../frontend/src/sheetRule';
import type { SketchState } from '../frontend/src/sketchProtocol';
import { bendStep } from '../frontend/src/surfaceCurves';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function drawing(points: [number, number][], closed: boolean): SketchState {
	const doc = new SketchDocument();
	const ids = points.map(([x, y]) => doc.addPoint({ x, y }, false).id);
	ids.forEach((id, i) => { if (closed || i + 1 < ids.length) doc.addLine(id, ids[(i + 1) % ids.length]); });
	return sketchState(doc);
}
const rectangle = (width: number, height: number) => drawing([[0, 0], [width, 0], [width, height], [0, height]], true);

const plate = (state: SketchState): ExtrusionFeature => ({
	kind: 'extrusion', id: 3, sketch: 1, region: regionReference(state.regions[0], 0), operation: 'new', target: null, reverse: false, depth: 2, sheet: 'rule',
});
const hem = (edges: EdgePick[], changes: Partial<HemFeature> = {}): HemFeature => ({
	kind: 'hem', id: 5, edges, type: 'open', length: 10, angle: 270, radius: null, position: 'adjacent', flip: false, offsets: [0, 0], gap: null, ...changes,
});
const bend = (line: SketchState, changes: Partial<BendFeature> = {}): BendFeature => ({
	kind: 'bend', id: 6, body: 3, sketch: 2, curve: [...sketchCurves(line.drawing).keys()][0], angle: 90, radius: null, kFactor: null,
	line: 'center', otherSide: false, flip: false, ...changes,
});
const flatPattern: FlatPatternFeature = { kind: 'flat_pattern', id: 9, face: { body: 3, face: { feature: 3, role: 'end' } }, kFactor: null, offset: [0, 0] };

/** A plate, with the bend line in a sketch of its own on the bottom or on the top of it. */
function part(state: SketchState, line: SketchState | undefined, features: Feature[], support: FaceKey | null = null): Project {
	const project = emptyProject();
	const sketch = { links: [], constructionEdges: [] };
	project.sketches.push({ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, ...sketch });
	if (line) project.sketches.push({ id: 2, name: 'Sketch 2', support, ...(support ? {} : { plane: { axis: 'XY', offset: 0 } as const }), snapshot: line.snapshot, ...sketch });
	project.features.push(plate(state), ...features);
	ensureSheetRule(project);
	return project;
}

interface Built { steps: ModelStep[]; volume: number; lost: number[]; edges: [FaceKey, FaceKey][]; flat?: FlatPattern; bounds: number[]; bodies: number[] }

async function build(project: Project, state: SketchState, line?: SketchState): Promise<Built> {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const states = new Map([[1, state], ...(line ? [[2, line] as const] : [])]);
	const top: FaceProjection = { frame: { origin: [0, 0, 2], x_dir: [1, 0, 0], y_dir: [0, 1, 0] }, outlines: [] } as never;
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => parameterGraph(project.parameters).values, sketchStates: states, setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: async () => line!, projectFace: async () => top, pointSource: unexpected, bodyIds: async () => [3],
	});
	assert.deepEqual([...plan?.blocked.values() ?? []], []);
	const built = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(built.failure(), undefined);
		const bodies = JSON.parse(built.bodies()) as { id: number; edges: ({ faces?: [FaceKey, FaceKey] } | null)[]; flat?: FlatPattern }[];
		assert.equal(bodies[0].id, 3, 'the sheet stays the same body');
		const { volume } = JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: 3 }]))).items[0] as { volume: number };
		const mesh = built.mesh(3n);
		const positions = mesh.positions();
		const axis = (i: number) => Array.from(positions).filter((_, at) => at % 3 === i);
		const bounds = [0, 1, 2].flatMap(i => [Math.min(...axis(i)), Math.max(...axis(i))]);
		mesh.free();
		return {
			steps, volume, lost: [...built.lost_edges()].map(Number), bounds, bodies: bodies.map(({ id }) => id),
			edges: bodies[0].edges.flatMap(edge => edge?.faces ? [edge.faces] : []), flat: bodies.find(({ flat }) => flat)?.flat,
		};
	} finally { built.free(); }
}

const pick = (faces: [FaceKey, FaceKey]): EdgePick => ({ body: 3, edge: { faces } });
/** The edges around the upper face of the plate. */
const rim = ({ edges }: Built) => edges.filter(faces => faces.some(face => face.role === 'end') && faces.some(face => face.role.startsWith('side:'))).map(pick);
const flatSize = ({ bounds: [low, high] }: FlatPattern) => [high[0] - low[0], high[1] - low[1]].sort((a, b) => a - b);

test('a hem on the plate with a flange has the size it is known to have', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const project = part(state, undefined, []);
	const base = await build(project, state);
	const ends = async (edge: EdgePick) => {
		const { bounds } = await build(part(state, undefined, [hem([edge])]), state);
		return bounds;
	};
	// The two edges 60 long, one at y = 0 and one at y = 40.
	const long: EdgePick[] = [];
	for (const edge of rim(base)) {
		const [low, high, bottom, top] = await ends(edge);
		if (low >= -1e-3 && high <= 60 + 1e-3) long[bottom < -1 ? 0 : 1] = edge;
		else assert.ok(bottom >= -1e-3 && top <= 40 + 1e-3);
	}
	assert.equal(long.length, 2);
	const flange: FlangeFeature = {
		kind: 'flange', id: 4, edges: [long[0]], length: 20, measure: 'outer', angle: 90, radius: null, position: 'inside', flip: false, offsets: [0, 0],
		gap: null, corner: null, cornerRelief: null, bendRelief: null,
	};
	project.features.push(flange, hem([long[1]], { radius: 1 }), flatPattern);
	const built = await build(project, state);
	near(built.volume, 8759.5, 0.05);
	assert.deepEqual(built.lost, []);
	assert.deepEqual(built.bodies, [3, 9]);
	const [width, length] = flatSize(built.flat!);
	near(width, 60);
	near(length, 72.43, 0.005);
	assert.deepEqual(built.flat!.bends.map(({ angle }) => Math.round(angle)).sort((a, b) => a - b), [90, 180]);

	// Its radius is that of the rule until it is given one.
	(project.features[2] as HemFeature).radius = null;
	const step = (await build(project, state)).steps[2] as FlangeStep;
	assert.deepEqual([step.kind, step.id, step.angle, step.radius, step.position, step.measure, step.gap], ['flange', 5, 180, 2, 'adjacent', 'wall', 1]);
	project.sheetRule!.radius = 1;
	const ruled = await build(project, state);
	assert.equal((ruled.steps[2] as FlangeStep).radius, 1);
	near(ruled.volume, 60 * (37 * 2 + 17 * 2 + Math.PI / 4 * 8 + 10 * 2 + Math.PI / 2 * 8));
});

test('a hem stands to its edge as chosen', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const [edge] = rim(await build(part(state, undefined, []), state));
	const size = async (position: FlangePosition) => {
		const { bounds: [left, right, front, back], flat } = await build(part(state, undefined, [hem([edge], { radius: 1, position }), flatPattern]), state);
		return { past: right - left - 60 + (back - front - 40), flat: flatSize(flat!).reduce((sum, value) => sum + value) };
	};
	const adjacent = await size('adjacent');
	near(adjacent.past, 3);
	for (const [position, past] of [['inside', 0], ['outside', 2]] as const) {
		const placed = await size(position);
		near(placed.past, past);
		near(placed.flat, adjacent.flat - 3 + past);
	}
});

test('hems all round a plate need no corners set', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const edges = rim(await build(part(state, undefined, []), state));
	const built = await build(part(state, undefined, [hem(edges, { radius: 1 }), flatPattern]), state);
	assert.equal(built.flat!.bends.length, 4);
	near(built.bounds[1] - built.bounds[0], 66, 0.02);
	near(built.bounds[5] - built.bounds[4], 6, 0.02);
	const inside = await build(part(state, undefined, [hem(edges, { radius: 1, position: 'inside' }), flatPattern]), state);
	assert.equal(inside.flat!.bends.length, 4);
	near(inside.bounds[1] - inside.bounds[0], 60, 0.02);
	near(inside.bounds[3] - inside.bounds[2], 40, 0.02);
});

test('a bend keeps the size of the flat sheet and follows the rule', async () => {
	await ensureKernels();
	const state = rectangle(100, 60), line = drawing([[60, 0], [60, 60]], false);
	const project = part(state, line, [bend(line), flatPattern]);
	const built = await build(project, state, line);
	near(built.volume, 12022.6, 0.05);
	assert.deepEqual(built.bodies, [3, 9]);
	const size = async () => flatSize((await build(project, state, line)).flat!);
	assert.deepEqual((await size()).map(value => Math.round(value * 1e4) / 1e4), [60, 100]);
	const step = built.steps[1] as BendStep;
	assert.deepEqual([step.kind, step.body, step.radius, step.kFactor, step.curves.length], ['bend', 3, 2, 0.44, 1]);
	// A line under the plate bends it down.
	assert.ok(built.bounds[4] < -30, String(built.bounds));

	const volume = async () => (await build(project, state, line)).volume;
	project.sheetRule!.radius = 5;
	const wide = await volume();
	near(wide, 12000 + 60 * (Math.PI / 4 * (49 - 25) - Math.PI / 2 * (5 + 0.44 * 2) * 2));
	assert.deepEqual((await size()).map(value => Math.round(value * 1e4) / 1e4), [60, 100]);
	const own = project.features[1] as BendFeature;
	Object.assign(own, { radius: 2, kFactor: 0.44 });
	project.sheetRule!.kFactor = 0.3;
	near(await volume(), 12022.6, 0.05);
	Object.assign(own, { angle: 180, line: 'end', otherSide: true, flip: true });
	near(await volume(), 12000 + 60 * (Math.PI / 2 * 12 - Math.PI * 2.88 * 2));
	// A thinner sheet is bent by the same radius.
	project.sheetRule!.thickness = 1;
	near(await volume(), 6000 + 60 * (Math.PI / 2 * 5 - Math.PI * 2.44));
});

test('a bend line on a face is placed along with it, and the edges of the bent sheet take a flange', async () => {
	await ensureKernels();
	const state = rectangle(100, 60), line = drawing([[60, 0], [60, 60]], false);
	const project = part(state, line, [bend(line)], { feature: 3, role: 'end' });
	const built = await build(project, state, line);
	near(built.volume, 12022.6, 0.05);
	assert.ok(built.bounds[5] > 38, 'it bends up, to the side of the line');
	const tip = built.edges.filter(faces => faces.some(face => face.role === 'end:piece:1') && faces.some(face => /^side:[^:]*$/.test(face.role)));
	assert.ok(tip.length >= 3, JSON.stringify(built.edges));
	const more = await build(part(state, line, [bend(line), hem([pick(tip[0])], { id: 7, radius: 1, length: 5 })], { feature: 3, role: 'end' }), state, line);
	assert.ok(more.volume > built.volume + 100);
	assert.deepEqual(more.lost, []);
});

test('a preview of a bend finds its sheet and tells where the dial goes', async () => {
	await ensureKernels();
	const state = rectangle(100, 60), line = drawing([[60, 0], [60, 60]], false);
	const project = part(state, line, []);
	const { steps } = await build(project, state, line);
	const frame = { origin: [0, 0, 2], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } as never;
	const step = (changes: object = {}) => bendStep({ ...bend(line, { radius: 2, kFactor: 0.44 }), body: null, ...changes }, () => ({ state: line, frame })) as BendStep;
	const base = rebuild_part(JSON.stringify(steps));
	const preview = base.preview_sheets(JSON.stringify(step()));
	assert.deepEqual((JSON.parse(preview.bodies()) as { id: number }[]).map(({ id }) => id), [3]);
	const { center, out, up, along, thickness } = JSON.parse(preview.flange_frame()) as FlangeFrame;
	for (const [actual, expected] of [[center, [60 - Math.PI / 4 * 2.88, 30, 4]], [out, [1, 0, 0]], [up, [0, 0, 1]]] as const) {
		actual.forEach((value, i) => near(value, expected[i], 1e-9));
	}
	near(Math.abs(along[1]), 1, 1e-9);
	near(bendAllowance(90, 2, 0.44, thickness), 4.524);
	preview.free();
	assert.throws(() => base.preview_sheets(JSON.stringify({ ...step(), plane: { origin: [0, 0, 9], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } })), /not on the sheet/);
	base.free();
	assert.match(bendStep(bend(line, { curve: 'gone', radius: 1, kFactor: 0 }), () => ({ state: line, frame })) as string, /missing/);
	assert.match(bendStep(bend(line), () => ({ state: line, frame })) as string, /rule/);
	assert.match(bendStep(bend(line, { radius: 1, kFactor: 0 }), () => undefined) as string, /missing/);
});

test('hems and bends are saved whole, and broken ones are refused', async () => {
	await ensureKernels();
	const state = rectangle(100, 60), line = drawing([[60, 0], [60, 60]], false);
	const edge = pick([{ feature: 3, role: 'end' }, { feature: 3, role: 'side:a' }]);
	const ownHem = hem([edge], { name: 'Rim', length: 12, radius: 0.5, position: 'outside', flip: true, offsets: [1, 2.5], gap: 0, expressions: { 'flange-gap': '0 * 2' } });
	const ownBend = bend(line, { name: 'Fold', angle: 45, radius: 1, kFactor: 0.5, line: 'end', otherSide: true, flip: true });
	for (const features of [[hem([edge])], [ownHem], [bend(line)], [ownBend], [bend(line), ownHem]]) {
		// The document keeps the materials, not the part.
		const { materials: _, ...saved } = plain(part(state, line, features));
		assert.deepEqual(plain(readProject(JSON.stringify(saved))), saved);
	}
	// Hems saved before they had a position keep the one they had.
	const old = plain(part(state, line, [ownHem]));
	delete (old.features[1] as Partial<HemFeature>).position;
	assert.equal((readProject(JSON.stringify(old)).features[1] as HemFeature).position, 'adjacent');
	const broken = (feature: Feature, changes: object) => () => readProject(JSON.stringify(part(state, line, [{ ...feature, expressions: undefined, ...changes } as Feature])));
	for (const changes of [{ length: 0 }, { offsets: [1] }, { offsets: [-1, 0] }, { gap: -1 }, { radius: 0 }, { position: 'middle' }, { flip: null }, { edges: [] }, { edges: [edge, edge] }, { radius: undefined }]) {
		assert.throws(broken(ownHem, changes), undefined, JSON.stringify(changes));
	}
	for (const changes of [{ angle: 4 }, { angle: 181 }, { radius: 0 }, { kFactor: 2 }, { kFactor: undefined }, { line: 'middle' }, { otherSide: null }, { flip: 1 },
		{ body: 8 }, { sketch: 8 }, { curve: '' }, { curve: undefined }]) {
		assert.throws(broken(ownBend, changes), undefined, JSON.stringify(changes));
	}
	const { sheetRule: _, ...unruled } = plain(part(state, line, [bend(line)]));
	assert.deepEqual(readProject(JSON.stringify(unruled)).sheetRule, defaultSheetRule());
});

test('hems and bends tell their inputs, names, toolset and dependents', async () => {
	await ensureKernels();
	const state = rectangle(100, 60), line = drawing([[60, 0], [60, 60]], false);
	const edge = pick([{ feature: 3, role: 'end' }, { feature: 3, role: 'side:a' }]);
	const offsets = ['flange-offset-start', 'flange-offset-end'];
	assert.deepEqual(featureInputIds(hem([edge])).sort(), ['flange-length', ...offsets].sort());
	assert.deepEqual(featureInputIds(hem([edge], { radius: 1, gap: 1 })).sort(), ['flange-length', 'flange-radius', 'flange-gap', ...offsets].sort());
	assert.deepEqual(featureInputIds(bend(line)), ['bend-angle']);
	assert.deepEqual(featureInputIds(bend(line, { radius: 1, kFactor: 0.4 })).sort(), ['bend-angle', 'bend-k-factor', 'bend-radius']);
	assert.deepEqual([defaultFeatureName(hem([edge]), 1), defaultFeatureName(bend(line), 2)], ['Hem 2', 'Bend 3']);
	for (const feature of [hem([edge]), bend(line)]) {
		assert.deepEqual(featureToolsets(feature), ['sheet']);
		assert.ok(followsSheetRule(feature));
		assert.ok(usesSheetMetal({ features: [feature] }));
	}
	assert.ok(!followsSheetRule(hem([edge], { radius: 1, gap: 1 })) && !followsSheetRule(bend(line, { radius: 1, kFactor: 0 })));
	assert.deepEqual([...featureSketchIds(bend(line))], [2]);
	assert.throws(() => hemStep(hem([edge])), /rule/);
	const ruled = withSheetRule(bend(line), { ...defaultSheetRule(), radius: 3, kFactor: 0.3 }, new Map()).feature as BendFeature;
	assert.deepEqual([ruled.radius, ruled.kFactor], [3, 0.3]);

	const resolve = (feature: Feature, expressions: Record<string, string>) => resolvePartFeature({ sheetRule: defaultSheetRule() }, { ...feature, expressions }, new Map([['w', 7]]));
	assert.equal((resolve(bend(line), { 'bend-angle': 'w * 10' }).feature as BendFeature).angle, 70);
	assert.match(resolve(bend(line), { 'bend-angle': 'w - 3' }).error!, /at least 5/);
	assert.equal((resolve(hem([edge]), { 'flange-length': 'w' }).feature as HemFeature).length, 7);

	const project = part(state, line, [bend(line), hem([pick([{ feature: 6, role: 'bend' }, { feature: 3, role: 'side:a' }])], { id: 7 })]);
	assert.deepEqual([...planDeletion(project, { kind: 'sketch', id: 2 }, new Map())!.features].sort(), [6, 7]);
	assert.deepEqual([...planDeletion(project, { kind: 'body', id: 3 }, new Map())!.features].sort(), [3, 6, 7]);
	const chain = new FeatureChain();
	assert.match(chain.missingInput(bend(line))!, /unavailable/);
	chain.add(project.features[0]);
	assert.equal(chain.missingInput(bend(line)), undefined);
	chain.add(bend(line));
	chain.add(hem([edge]));
	assert.deepEqual([...chain.bodies], [3]);
	chain.block(bend(line));
	assert.match(chain.missingInput(hem([edge]))!, /blocked/);
});

test('the arrow of a hem stands at its end, over the sheet', async () => {
	await ensureKernels();
	const state = rectangle(60, 40);
	const first = await build(part(state, undefined, []), state);
	const step = hemStep(hem([rim(first)[0]], { radius: 1, gap: 1 }));
	const base = rebuild_part(JSON.stringify(first.steps));
	const preview = base.preview_sheets(JSON.stringify(step));
	const frame = JSON.parse(preview.flange_frame()) as FlangeFrame;
	near(frame.straight, 10, 1e-9);
	const { origin, direction, value } = flangeArrow({ frame, bend: 0, radius: 1, length: 10, angle: 180 });
	const tip = origin.clone().addScaledVector(direction, value);
	near(tip.z, 2 + 2 + 1, 1e-9);
	near(direction.dot(tip.clone().set(...frame.out)), -1, 1e-9);
	preview.free();
	base.free();
});
