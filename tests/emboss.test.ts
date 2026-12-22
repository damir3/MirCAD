import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { describeFeature } from '../frontend/src/featurePresentation';
import { EmbossController, embossArrows, embossDraggedDepth } from '../frontend/src/embossController';
import { featureInputIds, resolveFeature } from '../frontend/src/featureParameters';
import { defaultEmbossSettings, embossRaises, embossSettingsError, type EmbossPreview, type FaceKey, type ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { bodyIdsBefore, emptyProject, planDeletion, readProject, type EmbossFeature, type PrimitiveFeature, type Project } from '../frontend/src/project';
import { readProjectFile, writeProjectFile } from '../frontend/src/projectFile';

const root = process.cwd();
let initialized = false;
async function ensureKernels(): Promise<void> {
	if (initialized) return;
	await initModel({ module_or_path: readFileSync(resolve(root, 'web/pkg/mircad_kernel_bg.wasm')) });
	await initSketcher({ module_or_path: readFileSync(resolve(root, 'dist/sketcher/kernel/sketcher_wasm_bg.wasm')) });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	initialized = true;
}

/** Radius 15, 40 high, on the origin. */
const shaft: PrimitiveFeature = {
	kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
	point: [0, 0, 0], shape: { type: 'cylinder', diameter: 30, height: 40 }, operation: 'new', target: null,
};
const wall: FaceKey = { feature: 1, role: 'side' };

/** Two 4×6 rectangles side by side, 20 up. */
function labelSketch() {
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		for (const left of [-6, 2]) {
			const corners = [[left, 17], [left + 4, 17], [left + 4, 23], [left, 23]].map(([x, y]) => doc.addPoint({ x, y }));
			corners.forEach((point, index) => doc.addLine(point.id, corners[(index + 1) % corners.length].id));
		}
	});
	return sketchState(doc);
}

function embossFeature(extra: Partial<EmbossFeature> = {}): EmbossFeature {
	return {
		kind: 'emboss', id: 3, ...defaultEmbossSettings,
		sources: [0, 1].map(index => ({ kind: 'sketch' as const, sketch: 2,
			region: { signature: 'line,line,line,line', area: 24, center: [index ? 4 : -4, 20] as [number, number], index } })),
		target: 1, faces: [wall], ...extra,
	};
}

function shaftProject(feature: EmbossFeature): Project {
	const project = emptyProject();
	project.sketches.push({ id: 2, name: 'Label', support: null, plane: { axis: 'XZ', offset: 0, z_up: true },
		snapshot: labelSketch().snapshot, links: [], constructionEdges: [] });
	project.features.push(shaft, feature);
	return project;
}

async function plan(project: Project): Promise<{ steps: ModelStep[]; blocked: ReadonlyMap<number, string>; incomplete?: string }> {
	const steps: ModelStep[] = [];
	const states = new Map(project.sketches.map(sketch => {
		const doc = new SketchDocument();
		doc.restoreSnapshot(sketch.snapshot as never);
		return [sketch.id, sketchState(doc)];
	}));
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const result = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: states, setSketchState: (id, value) => states.set(id, value),
		isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: unexpected,
	});
	return { steps, blocked: result?.blocked ?? new Map(), incomplete: result?.incomplete };
}

function bodyVolume(part: ReturnType<typeof rebuild_part>): number {
	return JSON.parse(part.measure(JSON.stringify([{ kind: 'body', body: 1 }]))).items[0].volume;
}

test('Emboss settings name what is wrong and which way they go', () => {
	assert.equal(embossSettingsError(defaultEmbossSettings), undefined);
	assert.match(embossSettingsError({ ...defaultEmbossSettings, depth: 0 }) ?? '', /depth/i);
	assert.match(embossSettingsError({ ...defaultEmbossSettings, angle: NaN }) ?? '', /numbers/);
	assert.ok(embossRaises({ effect: 'emboss', depth: 1 }) && embossRaises({ effect: 'deboss', depth: -1 }));
	assert.ok(!embossRaises({ effect: 'deboss', depth: 1 }) && !embossRaises({ effect: 'emboss', depth: -1 }));
});

test('Emboss features resolve expressions, read back and go with what they stand on', async () => {
	await ensureKernels();
	assert.deepEqual(featureInputIds(embossFeature()), ['emboss-depth', 'emboss-horizontal', 'emboss-vertical', 'emboss-angle']);
	const feature = embossFeature({ effect: 'deboss', horizontal: 2, vertical: -3, angle: 15, flip: true, expressions: { 'emboss-depth': 'deep / 2' } } as Partial<EmbossFeature>);
	const resolved = resolveFeature(feature, new Map([['deep', 5]]));
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind === 'emboss' && resolved.feature.depth, 2.5);
	assert.ok(resolveFeature(feature, new Map([['deep', 0]])).error, 'a depth of zero is refused');

	const project = shaftProject(feature);
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(project)).features[1])), feature);
	const saved = await readProjectFile(await writeProjectFile(project));
	assert.deepEqual(JSON.parse(JSON.stringify(saved.features[1])), feature);
	// One face, as it was saved before an emboss took several.
	const { faces: [face], tangentChain: _, ...single } = feature;
	const old = readProject(JSON.stringify({ ...project, features: [shaft, { ...single, face }] }));
	assert.deepEqual(JSON.parse(JSON.stringify(old.features[1])), feature);
	for (const bad of [{ effect: 'engrave' }, { depth: 0 }, { angle: '15' }, { sources: [] }, { sources: [{ kind: 'face', face: wall }] },
		{ faces: [{ feature: 9, role: 'side' }] }, { faces: [] }, { tangentChain: 1 }, { target: 9 }]) {
		assert.throws(() => readProject(JSON.stringify({ ...project, features: [shaft, { ...feature, ...bad }] })), JSON.stringify(bad));
	}
	assert.deepEqual([...planDeletion(saved, { kind: 'sketch', id: 2 }, new Map())!.features], [3]);
	assert.ok(planDeletion(saved, { kind: 'feature', id: 1 }, new Map())!.features.has(3));
	assert.deepEqual([...planDeletion(saved, { kind: 'feature', id: 3 }, new Map())!.bodies], [], 'its body stays');
	assert.deepEqual(bodyIdsBefore(saved, 2, new Map()), [1], 'it makes no body of its own');
});

test('Emboss is described by its effect and depth', () => {
	const describe = (extra: Partial<EmbossFeature>) => describeFeature(embossFeature(extra), 0, {
		number: new Intl.NumberFormat('en-US'), parameterValues: new Map(), featureName: () => 'Emboss 1', bodyName: () => 'Body 1',
		constructionName: () => undefined, filletDetail: () => '', chamferDetail: () => '', removeSelectionLabel: () => '',
		blockedMessage: () => undefined, warningMessage: () => undefined,
	});
	assert.equal(describe({}).icon, 'emboss');
	assert.equal(describe({}).detail, 'Emboss 1 mm');
	assert.equal(describe({ depth: -0.5 }).detail, 'Deboss 0.5 mm');
});

test('Emboss plans a step from its sketch, outlines it and raises and sinks it on a round wall', async () => {
	await ensureKernels();
	const added = 2 * 24 * (16 ** 2 - 15 ** 2) / (2 * 15), sunk = 2 * 24 * (15 ** 2 - 14 ** 2) / (2 * 15);
	const before = Math.PI * 15 ** 2 * 40;
	for (const [effect, radius, expected] of [['emboss', 16, before + added], ['deboss', 14, before - sunk]] as const) {
		const { steps, blocked, incomplete } = await plan(shaftProject(embossFeature({ effect })));
		assert.equal(blocked.size, 0);
		assert.equal(incomplete, undefined);
		const step = steps[1];
		assert.ok(step.kind === 'emboss');
		assert.equal(step.profiles.length, 2);
		assert.equal(step.sides?.length, 8);
		assert.deepEqual([step.target, step.faces, step.support], [1, [wall], null]);

		const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
		let preview: EmbossPreview;
		const asked = performance.now();
		try { preview = JSON.parse(base.preview_emboss(JSON.stringify(step))); } finally { base.free(); }
		const shown = performance.now() - asked;
		assert.deepEqual([preview.raised, preview.pastEdge, preview.foot.length, preview.top.length], [effect === 'emboss', false, 2, 2]);
		for (const [outlines, at] of [[preview.foot, 15], [preview.top, radius]] as const) {
			assert.ok(outlines.every(outline => outline.every(([x, y]) => Math.abs(Math.hypot(x, y) - at) < 1e-9)));
		}
		preview.foot.forEach((outline, i) => assert.equal(outline.length, preview.top[i].length));

		const started = performance.now();
		const part = rebuild_part(JSON.stringify(steps));
		console.log(`emboss: outlines ${shown.toFixed(1)} ms, wasm rebuild ${(performance.now() - started).toFixed(0)} ms`);
		try {
			assert.equal(part.failure(), undefined);
			assert.deepEqual(Array.from(part.body_ids(), Number), [1]);
			const volume = bodyVolume(part);
			assert.ok(Math.abs(volume - expected) < 1e-2, `${volume} vs ${expected}`);
		} finally { part.free(); }
	}
});

test('Emboss reports a missing profile and a missing face', async () => {
	await ensureKernels();
	const project = shaftProject(embossFeature());
	project.sketches[0].snapshot = new SketchDocument().takeSnapshot();
	const gone = await plan(project);
	assert.deepEqual(gone.steps.map(step => step.kind), ['primitive']);
	assert.ok(gone.blocked.get(3) ?? gone.incomplete, 'the emboss reports its missing profile');

	const { steps } = await plan(shaftProject(embossFeature({ faces: [{ feature: 1, role: 'gone' }] })));
	const part = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(part.failure(), undefined);
		assert.deepEqual(Array.from(part.blocked_fillets()), [3], 'the body stays and the emboss is marked');
	} finally { part.free(); }
});

test('the arrows of an Emboss stand on the profiles and give the settings back', () => {
	const settings = { ...defaultEmbossSettings, depth: 2, horizontal: 3, vertical: -1, angle: 15 };
	for (const [horizontal, side] of [[[1, 0, 0], 1], [[-1, 0, 0], -1]] as const) {
		// A sketch that faces off the wall, and one that faces into it.
		const frame: EmbossPreview['frame'] = { origin: [3, -15, 19], horizontal: [...horizontal], vertical: [0, 0, 1], normal: [0, -1, 0] };
		for (const effect of ['emboss', 'deboss'] as const) {
			const laid = { ...settings, effect };
			const arrows = embossArrows({ frame, settings: laid }, laid);
			const lift = effect === 'emboss' ? 2 : -2;
			assert.deepEqual(arrows.origin, [3, -15 - lift, 19]);
			assert.deepEqual(arrows.translation, [3, -1, lift * side]);
			assert.deepEqual(arrows.rotation, [0, 0, 15]);
			assert.deepEqual(arrows.rotateFrom, { z: [0, 0, 1] }, 'the angle counts from the way the profiles stand');
			assert.deepEqual(arrows.flipNegativeAxes, ['z'], 'a negative offset leaves its arrow as it is');
			assert.equal(embossDraggedDepth(frame, effect, arrows.translation[2]), 2);
			// Until the profiles are laid at the new values the arrows go on along the face.
			const moved = embossArrows({ frame, settings: laid }, { ...laid, horizontal: 5, vertical: 0, depth: NaN });
			assert.deepEqual(moved.origin, [3 + 2 * side, -15 - lift, 20]);
		}
	}
});

test('clicks add faces of one body and let chosen ones go', async () => {
	const elements = new Map<string, Record<string, unknown>>();
	const control = (id: string) => {
		if (!elements.has(id)) elements.set(id, { id, value: '', checked: false, textContent: '', classList: { toggle: () => {} }, setAttribute: () => {}, querySelectorAll: () => [] });
		return elements.get(id);
	};
	const before = { document: globalThis.document, window: globalThis.window };
	Object.assign(globalThis, { document: { getElementById: control }, window: globalThis });
	try {
		const key = (role: string) => ({ feature: 1, role });
		const workspace = {
			tool: 'emboss', profileSelection: [], show: () => {}, updateInspector: () => {}, canReferenceProfileFeature: () => true,
			modelBuild: { bodies: [{ id: 1, faceKeys: [key('a'), key('b')] }, { id: 2, faceKeys: [key('c')] }] },
			resolveFacePicks: (picks: { body: number; face: FaceKey }[]) => picks.map(({ body, face }) =>
				({ body, face: workspace.modelBuild.bodies.find(entry => entry.id === body)!.faceKeys.findIndex(({ role }) => role === face.role) })),
		};
		const emboss = new EmbossController(workspace as never);
		const picked = () => (emboss as unknown as { faces: { body: number; face: FaceKey }[] }).faces.map(({ body, face }) => `${body}${face.role}`);
		const click = (body: number, face: number) => emboss.pickFace({ body, face } as never);
		click(1, 0);
		click(1, 1);
		assert.deepEqual(picked(), ['1a', '1b']);
		click(1, 0);
		assert.deepEqual(picked(), ['1b']);
		click(2, 0);
		assert.deepEqual(picked(), ['2c'], 'another body starts again');
	} finally {
		Object.assign(globalThis, before);
	}
});
