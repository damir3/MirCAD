import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { resolveConstruction } from '../frontend/src/construction';
import { resolveFeature } from '../frontend/src/featureParameters';
import { datumFrame, resolveSweepPath } from '../frontend/src/modelInputs';
import { LoftController } from '../frontend/src/loftController';
import type { ProfileSelectionItem } from '../frontend/src/profileSelection';
import { sketchCurves, type BodySummary, type EdgeKey, type ModelRequest, type ModelStep, type Point3 } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { emptyProject, featureSketchIds, featureToolsets, isSurfaceBody, planDeletion, readProject, type Feature, type PatchFeature, type Project, type RuledFeature, type SketchFeature, type SurfaceLoftFeature, type SurfaceSweepFeature, type SweepPathRef } from '../frontend/src/project';
import type { SketchState } from '../frontend/src/sketchProtocol';
import { RevolveController } from '../frontend/src/revolveController';
import { SurfaceToolController } from '../frontend/src/surfaceToolController';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

type Polyline = readonly (readonly [number, number])[];
interface Drawn { plane: SketchFeature['plane']; state: SketchState; curves: string[] }

/** A sketch of polylines, each closed when it ends where it starts. */
function drawn(plane: SketchFeature['plane'], ...lines: Polyline[]): Drawn {
	const doc = new SketchDocument();
	for (const line of lines) {
		const closed = line.length > 2 && line[0].every((value, i) => value === line[line.length - 1][i]);
		const points = line.slice(0, closed ? -1 : undefined).map(([x, y]) => doc.addPoint({ x, y }, false).id);
		for (let i = 0; i < line.length - 1; i++) doc.addLine(points[i], points[(i + 1) % points.length]);
	}
	const state = sketchState(doc);
	return { plane, state, curves: [...sketchCurves(state.drawing).keys()] };
}
const level = (offset: number) => ({ axis: 'XY', offset } as const);
const box = (width: number, height: number, x = 0): Polyline => [[x, 0], [x + width, 0], [x + width, height], [x, height], [x, 0]];

function project(sketches: readonly Drawn[], ...features: Feature[]): Project {
	const result = emptyProject();
	result.sketches.push(...sketches.map(({ plane, state }, i) =>
		({ id: i + 1, name: `Sketch ${i + 1}`, support: null, plane, snapshot: state.snapshot, links: [], constructionEdges: [] })));
	result.features.push(...features);
	return result;
}

async function build(sketches: readonly Drawn[], ...features: Feature[]): Promise<{ steps: ModelStep[]; bodies: BodySummary[]; areas: number[]; problem?: string }> {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project: project(sketches, ...features), targetFeatures: features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: new Map(sketches.map(({ state }, i) => [i + 1, state])), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: unexpected,
	});
	const built = rebuild_part(JSON.stringify(steps));
	try {
		const problem = plan?.blocked.get(features.at(-1)!.id) ?? plan?.incomplete ?? built.failure();
		if (problem) return { steps, bodies: [], areas: [], problem };
		const bodies = JSON.parse(built.bodies()) as BodySummary[];
		const areas = bodies.map(body => JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: body.id }]))).items[0].area as number);
		return { steps, bodies, areas };
	} finally { built.free(); }
}

const refs = (sketch: number, curves: readonly string[]): SweepPathRef[] => curves.map(curve => ({ kind: 'sketch', sketch, curve }));
const close = (value: number, expected: number, within = 1e-3) => assert.ok(Math.abs(value - expected) < within, `${value} is not ${expected}`);
const openKeys = (body: BodySummary): EdgeKey[] => body.openEdges.map(index => body.edges[index]!);
const side = (body: BodySummary, border: string): EdgeKey[] => openKeys(body).filter(key => 'border' in key && key.border === border);

const loft = (...profiles: SweepPathRef[][]): SurfaceLoftFeature => ({ kind: 'surface_loft', id: 9, profiles });
const sweep = (curves: string[], path: SweepPathRef[], changes: Partial<SurfaceSweepFeature> = {}): SurfaceSweepFeature =>
	({ kind: 'surface_sweep', id: 9, sketch: 1, curves, path, chainSelection: true, orientation: 'parallel', twist: 0, endScale: 1, ...changes });
const ruled = (edges: SweepPathRef[], changes: Partial<RuledFeature> = {}): RuledFeature =>
	({ kind: 'ruled', id: 9, edges, mode: 'normal', distance: 5, angle: 0, ...changes });

test('sketches and edges of surfaces are lofted into a surface', async () => {
	await ensureKernels();
	const low = drawn(level(0), box(10, 8)), high = drawn(level(5), box(10, 8));
	const tube = await build([low, high], loft(refs(1, low.curves), refs(2, high.curves)));
	assert.equal(tube.problem, undefined);
	assert.equal(tube.bodies[0].kind, 'surface');
	assert.equal(tube.bodies[0].openEdges.length, 8);
	close(tube.areas[0], 36 * 5);
	// From the rim of a surface on to a third profile.
	const top = drawn(level(9), box(10, 8));
	const walls: Feature = { kind: 'surface_extrusion', id: 3, sketch: 1, curves: low.curves, depth: 5, reverse: false };
	const { bodies: [body] } = await build([low, top], walls);
	const rim = side(body, 'end').map((edge): SweepPathRef => ({ kind: 'edge', body: 3, edge }));
	assert.equal(rim.length, 4);
	const next = loft(rim, refs(2, top.curves));
	const raised = await build([low, top], walls, next);
	assert.equal(raised.problem, undefined);
	close(raised.areas[1], 36 * 4);
	assert.deepEqual([...planDeletion(project([low, top], walls, next), { kind: 'feature', id: 3 }, new Map())!.features].sort(), [3, 9]);
	const open = drawn(level(5), [[0, 0], [10, 0]]);
	assert.match((await build([low, open], loft(refs(1, low.curves), refs(2, open.curves)))).problem!, /open profiles only or closed/);
	assert.match((await build([low, high], loft(refs(1, low.curves), refs(2, ['gone'])))).problem!, /curve of the loft is missing/);
});

test('sketch curves are swept along a path that turns corners', async () => {
	await ensureKernels();
	const bar = drawn(level(0), [[-2, 0], [2, 0]]);
	const path = drawn({ axis: 'YZ', offset: 0 }, [[0, 0], [0, 10], [10, 10]]);
	for (const orientation of ['parallel', 'perpendicular'] as const) {
		const swept = await build([bar, path], sweep(bar.curves, refs(2, path.curves), { orientation }));
		assert.equal(swept.problem, undefined);
		close(swept.areas[0], 80);
		assert.equal(swept.bodies[0].kind, 'surface');
	}
	const beside = drawn({ axis: 'XZ', offset: 0 }, [[0, 0], [0, 10], [10, 10]]);
	assert.match((await build([bar, beside], sweep(bar.curves, refs(2, beside.curves)))).problem!, /runs along a straight part/);
	close((await build([bar, beside], sweep(bar.curves, refs(2, beside.curves), { orientation: 'perpendicular' }))).areas[0], 80);
	const step = (await build([bar, path], sweep(bar.curves, refs(2, path.curves.slice(0, 1))))).steps[0];
	assert.equal(step.kind === 'surface_sweep' && step.path.length, 1, 'a chain stops at a corner');
	assert.match((await build([bar, path], sweep(bar.curves, refs(2, ['gone'])))).problem!, /curve of the path is missing/);
	assert.match((await build([bar, path], sweep(['gone'], refs(2, path.curves)))).problem!, /curve to sweep is missing/);
});

test('ruled strips stand on the edges of a surface or go along an axis', async () => {
	await ensureKernels();
	const outline = drawn(level(0), box(30, 20)), axis = drawn({ axis: 'XZ', offset: 0 }, [[0, 0], [0, 10]]);
	const sheet: PatchFeature = { kind: 'patch', id: 3, boundary: refs(1, outline.curves) };
	const { bodies: [body] } = await build([outline], sheet);
	const edges = openKeys(body).map((edge): SweepPathRef => ({ kind: 'edge', body: 3, edge }));
	const fence = await build([outline], sheet, ruled(edges));
	assert.equal(fence.problem, undefined);
	close(fence.areas[1], 100 * 5);
	const brim = await build([outline], sheet, ruled(edges, { mode: 'tangent' }));
	close(brim.areas[1], 40 * 30 - 600);
	const line = { kind: 'line', sketch: 2, line: axis.curves[0] } as const;
	const along = ruled(refs(1, outline.curves), { mode: 'direction', axis: line, distance: -4 });
	close((await build([outline, axis], along)).areas[0], 100 * 4);
	assert.deepEqual([...featureSketchIds(along)], [1, 2]);
	assert.match((await build([outline, axis], { ...along, axis: { ...line, line: 'gone' } })).problem!, /axis line is missing/);
	assert.match((await build([outline], ruled(refs(1, outline.curves)))).problem!, /no face beside it/);
});

test('a patch runs on from the edge of a surface as its side says', async () => {
	await ensureKernels();
	const outline = drawn(level(0), box(30, 20)), rest = drawn(level(0), [[30, 0], [50, 0], [50, 20], [30, 20]]);
	const sheet: PatchFeature = { kind: 'patch', id: 3, boundary: refs(1, outline.curves) };
	const { bodies: [body] } = await build([outline], sheet);
	const edge = body.edges[body.openEdges.find(index => {
		const key = body.edges[index]!;
		return 'border' in key && key.border.endsWith(outline.curves[1]);
	})!]!;
	const next = (settings: object): PatchFeature => ({ kind: 'patch', id: 9, boundary: [{ kind: 'edge', body: 3, edge, ...settings }, ...refs(2, rest.curves)] });
	const smooth = await build([outline, rest], sheet, next({ continuity: 'g1', weight: 1.5 }));
	assert.equal(smooth.problem, undefined);
	close(smooth.areas[1], 400);
	const step = smooth.steps[1];
	assert.deepEqual(step.kind === 'patch' && step.boundary.map(({ continuity, weight }) => [continuity, weight]), [['g1', 1.5], [undefined, undefined], [undefined, undefined], [undefined, undefined]]);
	// The same edge under a patch that stands on it cannot be tangent.
	const upright = drawn({ axis: 'YZ', offset: 30 }, [[0, 0], [0, 10], [20, 10], [20, 0]]);
	assert.equal((await build([outline, upright], sheet, next({}))).problem, undefined);
	assert.match((await build([outline, upright], sheet, next({ continuity: 'g1' }))).problem!, /Side 1|side 1|corner/);
});

test('a project file keeps free-form surfaces and refuses broken ones', async () => {
	await ensureKernels();
	const low = drawn(level(0), box(10, 8)), high = drawn(level(5), box(10, 8));
	const saved = (feature: unknown) => JSON.stringify({ ...project([low, high]), features: [feature] });
	const same = (feature: Feature) => assert.deepEqual(JSON.parse(JSON.stringify(readProject(saved(feature)).features[0])), JSON.parse(JSON.stringify(feature)));
	const axis = { kind: 'line', sketch: 2, line: high.curves[0] } as const;
	const all: Feature[] = [
		loft(refs(1, low.curves), refs(2, high.curves)),
		sweep(low.curves, refs(2, high.curves), { orientation: 'perpendicular', twist: 30, endScale: 0.5, chainSelection: false }),
		ruled(refs(1, low.curves), { mode: 'direction', axis, angle: 10, distance: -3 }),
		ruled(refs(1, low.curves), { mode: 'tangent', alternate: true }),
		{ kind: 'patch', id: 9, boundary: refs(1, low.curves).map((ref, i) => i ? ref : { ...ref, continuity: 'g2', weight: 2 }) },
	];
	for (const feature of all) {
		same(feature);
		assert.ok(isSurfaceBody(readProject(saved(feature)), 9));
		assert.deepEqual(featureToolsets(feature), ['surface']);
	}
	const broken: unknown[] = [
		{ ...all[0], profiles: [refs(1, low.curves)] }, { ...all[0], profiles: [refs(1, low.curves), []] },
		{ ...all[1], path: [] }, { ...all[1], twist: 5000 }, { ...all[1], endScale: 0 }, { ...all[1], orientation: 'up' }, { ...all[1], curves: [] },
		{ ...all[2], axis: undefined }, { ...all[2], distance: 0 }, { ...all[2], angle: 200 }, { ...all[2], mode: 'up' }, { ...all[2], edges: [] },
		{ kind: 'patch', id: 9, boundary: [{ ...refs(1, low.curves)[0], continuity: 'g3' }] },
		{ kind: 'patch', id: 9, boundary: [{ ...refs(1, low.curves)[0], continuity: 'g1', weight: 0 }] },
	];
	for (const feature of broken) assert.throws(() => readProject(saved(feature)), JSON.stringify(feature));

	const wide = resolveFeature({ ...all[2], expressions: { 'ruled-distance': '-wall', 'ruled-angle': 'wall * 10' } } as Feature, new Map([['wall', 3]]));
	assert.deepEqual(wide.feature.kind === 'ruled' && [wide.feature.distance, wide.feature.angle], [-3, 30]);
	const turned = resolveFeature({ ...all[1], expressions: { 'surface-sweep-twist': 'turn' } } as Feature, new Map([['turn', 90]]));
	assert.equal(turned.feature.kind === 'surface_sweep' && turned.feature.twist, 90);
});

interface Row { children: Row[]; textContent: string; value: string; dataset: { value?: string }; onclick?: () => void; onchange?: () => void; querySelector: (selector: string) => Row | undefined; tag: string }

test('the panels collect profiles, a path and the sides of a patch', async () => {
	await ensureKernels();
	const low = drawn(level(0), box(10, 8)), high = drawn(level(5), box(10, 8)), rail = drawn({ axis: 'XZ', offset: 0 }, [[0, 0], [0, 10]]);
	const document = project([low, high, rail], { kind: 'patch', id: 7, boundary: refs(1, low.curves) });
	const elements = new Map<string, Record<string, unknown>>();
	const make = (tag: string): Record<string, unknown> => {
		const node: Record<string, unknown> = {
			tag, children: [] as unknown[], textContent: '', value: '', checked: true, disabled: false, hidden: false, dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
			setAttribute: () => {}, addEventListener: () => {}, contains: () => false, focus: () => {},
			querySelectorAll: (selector: string) => selector === '.mircad-seg-btn' ? (node.children as Row[]).filter(child => child.dataset.value) : [],
			append: (...items: unknown[]) => (node.children as unknown[]).push(...items),
			replaceChildren: (...items: unknown[]) => { node.children = items; },
		};
		node.querySelector = (selector: string) => {
			const find = (nodes: Row[]): Row | undefined => {
				for (const child of nodes) {
					const found = child.tag === selector ? child : find(child.children ?? []);
					if (found) return found;
				}
				return undefined;
			};
			return selector.startsWith('[') ? {} : find(node.children as Row[]);
		};
		return node;
	};
	const control = (id: string) => {
		if (!elements.has(id)) elements.set(id, make('div'));
		return elements.get(id)! as Record<string, unknown> & Row;
	};
	// The options of the icon rows, of which the first is chosen.
	for (const [id, values] of Object.entries({ 'loft-operation': ['new', 'join', 'cut', 'intersect'], 'surface-sweep-orientation': ['parallel', 'perpendicular'], 'ruled-mode': ['normal', 'tangent', 'direction'] })) {
		const options = values.map(value => ({ dataset: { value }, classList: { toggle: () => {}, contains: () => false }, setAttribute: () => {} }));
		control(id).querySelectorAll = (() => options) as never;
	}
	const names = ['document', 'window', 'HTMLInputElement'] as const;
	const before = Object.fromEntries(names.map(name => [name, (globalThis as Record<string, unknown>)[name]]));
	Object.assign(globalThis, {
		document: { getElementById: control, createElement: make, activeElement: undefined }, window: globalThis,
		HTMLInputElement: class {},
	});
	try {
		const states = new Map([low, high, rail].map(({ state }, i) => [i + 1, state]));
		const frames = [low, high, rail].map(({ plane }) => datumFrame(plane as { axis: 'XY'; offset: number }));
		const sent: Extract<ModelRequest, { type: 'surface-preview' }>[] = [];
		const border = (index: number): EdgeKey => ({ face: { feature: 7, role: 'patch' }, border: `patch ${index}` });
		const corners: Point3[] = [[0, 0, 0], [10, 0, 0], [10, 8, 0], [0, 8, 0]];
		const axisSources: string[] = [];
		let shown = '';
		const route: Point3[] = [[0, 0, 0], [5, 0, 10], [9, 6, 20]];
		const spline = resolveConstruction(route.map((point, i) => ({
			id: i + 1, name: 'Point', mode: 'spacePoint', inputs: [{ kind: 'position', point, normal: [0, 0, 1] }], values: [0, 0, 0],
		})), { datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined })
			.evaluate({ mode: 'fitSpline', inputs: route.map((_, i) => ({ kind: 'construction', id: i + 1 })), values: [0] })?.geometry;
		const workspace = {
			tool: 'select' as string, sceneSelection: [], selectedEdges: [], profileSelection: [], documents: { project: document, isOpening: false },
			modelTools: { canOpen: () => true }, show: (text: string) => { shown = text; }, newId: () => 9, bodyName: (id: number) => `Body ${id}`,
			selectedSketch: () => undefined, selectedSketchLine: undefined, visibility: { sketches: { group: true, hidden: new Set() } },
			sketchSession: { states }, sketchPlaneFrame: ({ id }: SketchFeature) => frames[id - 1], sketchProjection: () => undefined,
			fieldNumber: (field: { value: string }) => Number(field.value), restoreFeatureExpressions: () => {}, saveFeatureExpressions: () => {},
			canReferenceProfileFeature: () => true, profileSteps: () => [], modelBuild: { whenPrepared: Promise.resolve(), rebuild: () => {} },
			modelWorker: { send: (data: typeof sent[number]) => sent.push(data) }, checkpoint: () => ({}), history: { record: () => {} },
			// A spline at 20, and another that a later operation carries.
			constructionEntry: (id: number) => id === 20 ? { name: 'Upper rim' } : undefined,
			sweeping: { pathSpline: (id: number) => id === 20 ? { kind: 'construction', id } : undefined, liveSpline: (id: number) => id === 20 ? spline : undefined },
			insertFeature: (feature: Feature) => document.features.push(feature), holdToolPreview: () => {}, chooseSketch: () => {},
			revolution: { selectedAxis: () => undefined, axisFromPick: (ref: unknown) => ref, axisGeometry: () => undefined },
			view: {
				setSweepSelection: () => {}, setSweepPreview: () => {}, setExtrudeGizmo: () => {}, setRevolveSelection: () => {}, setRevolveGizmo: () => {}, setPathEdgesFirst: () => {},
				setAxisPickSource: (source: string) => axisSources.push(source),
				openEdges: () => corners.map((corner, i) => ({ edge: border(i), ends: [corner, corners[(i + 1) % 4]] })),
				edgeSmoothChain: (pick: unknown) => [pick], edgeEndpoints: () => undefined, edgeLine: () => undefined,
			},
			updateInspector: () => controller.sync(),
		};
		const controller: SurfaceToolController = new SurfaceToolController(workspace as never);
		const pick = (sketchId: number, curveId: string) => assert.ok(controller.pickCurve({ kind: 'sketch', sketchId, curveId }));
		const answer = () => {
			controller.sync(true);
			const { request } = sent.at(-1)!;
			controller.receivePreview({ type: 'surface-preview', request, mesh: {} } as never);
		};
		const submit = (id: string) => (control(id).onsubmit as unknown as (event: object) => void)({ preventDefault: () => {} });
		const rows = (id: string) => control(id).children;

		// Both Revolve panels send the same filters to the viewport, starting with Any.
		new RevolveController({ ...workspace, showProfileHint: () => {} } as never);
		for (const id of ['revolve-axis-source', 'surface-revolve-axis-source']) {
			const options = rows(id);
			assert.deepEqual(options.map(option => option.dataset.value), ['auto', 'line', 'edge', 'face', 'origin']);
			for (const option of [...options, options[0]]) option.onclick!();
			assert.deepEqual(axisSources.splice(0), ['line', 'edge', 'face', 'origin', 'auto']);
		}

		controller.begin('surfaceLoft');
		assert.match(shown, /as profiles/);
		pick(1, low.curves[2]);
		assert.match(shown, /next profile/);
		pick(2, high.curves[0]);
		assert.equal(rows('surface-loft-profile-list').length, 2);
		assert.equal(rows('surface-loft-profile-list')[0].children[1].textContent, 'Sketch 1 · 4 curves');
		// The second profile goes first.
		rows('surface-loft-profile-list')[1].children[2].children[0].onclick!();
		answer();
		assert.equal(control('surface-loft-ok').disabled, false);
		submit('surface-loft-settings');
		const lofted = document.features.at(-1) as SurfaceLoftFeature;
		assert.deepEqual(lofted.profiles.map(profile => profile.map(item => item.kind === 'sketch' && item.sketch)), [[2, 2, 2, 2], [1, 1, 1, 1]]);
		assert.equal(workspace.tool, 'select');

		// Rails stay separate from profiles and survive reopening, removal and clearing.
		controller.begin('surfaceLoft', lofted);
		control('surface-loft-pick-rails').onclick!();
		pick(3, rail.curves[0]);
		controller.pickCurve({ kind: 'construction', id: 20 });
		answer();
		assert.deepEqual(sent.at(-1)!.step.kind === 'surface_loft' && sent.at(-1)!.step.rails?.map(item => item.kind), ['sketch', 'space']);
		assert.equal(rows('surface-loft-profile-list').length, 2);
		assert.equal(rows('surface-loft-rail-list').length, 2);
		submit('surface-loft-settings');
		const guided = document.features.at(-1) as SurfaceLoftFeature;
		assert.deepEqual(guided.rails, [...refs(3, rail.curves), { kind: 'construction', id: 20 }]);
		controller.begin('surfaceLoft', guided);
		assert.equal(rows('surface-loft-rail-list').length, 2);
		control('surface-loft-clear-rails').onclick!();
		answer();
		assert.equal(rows('surface-loft-rail-list').length, 0);
		assert.equal(sent.at(-1)!.step.kind === 'surface_loft' && sent.at(-1)!.step.rails, undefined);
		submit('surface-loft-settings');

		// A construction spline can be picked, deselected and picked again as a loft profile.
		controller.begin('surfaceLoft');
		assert.equal(controller.pickingPath, true);
		pick(3, rail.curves[0]);
		for (const id of [20, 20, 21, 20]) controller.pickCurve({ kind: 'construction', id });
		assert.equal(rows('surface-loft-profile-list')[1].children[1].textContent, 'Upper rim · 1 curve');
		answer();
		const { step: skin } = sent.at(-1)!;
		assert.ok(skin.kind === 'surface_loft' && skin.profiles[1].curves[0].kind === 'space');
		submit('surface-loft-settings');
		assert.deepEqual((document.features.at(-1) as SurfaceLoftFeature).profiles[1], [{ kind: 'construction', id: 20 }]);

		// Patch and Ruled take a construction spline too, and another click drops it.
		for (const [tool, form] of [['patch', 'patch-settings'], ['ruled', 'ruled-settings']] as const) {
			controller.begin(tool);
			assert.equal(controller.pickingPath, true);
			for (const id of [20, 20, 21]) controller.pickCurve({ kind: 'construction', id });
			assert.deepEqual(controller.path, []);
			controller.pickCurve({ kind: 'construction', id: 20 });
			assert.deepEqual(controller.path, [{ kind: 'construction', id: 20 }]);
			if (tool === 'ruled') {
				control('ruled-mode').value = 'direction' as never;
				control('ruled-pick-axis').onclick!();
				assert.equal(controller.pickingPath, false, 'A click picks the axis now');
				controller.pickAxis({ kind: 'global', axis: 'Z' } as never);
				control('ruled-distance').value = '10' as never;
				control('ruled-angle').value = '0' as never;
			}
			answer();
			const { step } = sent.at(-1)!;
			assert.ok(step.kind === 'patch' ? step.boundary[0].kind === 'space' : step.kind === 'ruled' && step.edges[0].kind === 'space');
			submit(form);
			const made = document.features.at(-1)!;
			assert.deepEqual(made.kind === 'patch' ? made.boundary : made.kind === 'ruled' && made.edges, [{ kind: 'construction', id: 20 }]);
			workspace.tool = 'select';
		}

		// An edge or a spline takes the place of sketch curves as the profile of Revolve and Sweep, and the other way round.
		controller.begin('surfaceRevolve');
		pick(1, low.curves[0]);
		controller.pickCurve({ kind: 'construction', id: 20 });
		assert.deepEqual(controller.path, [{ kind: 'construction', id: 20 }]);
		pick(1, low.curves[0]);
		assert.ok(controller.path.every(item => item.kind === 'sketch'));
		controller.pickCurve({ kind: 'construction', id: 20 });
		control('surface-revolve-pick-axis').onclick!();
		controller.pickAxis({ kind: 'global', axis: 'Z' } as never);
		control('surface-revolve-extent').value = 'partial' as never;
		control('surface-revolve-direction').value = 'one' as never;
		control('surface-revolve-angle').value = '90' as never;
		control('surface-revolve-pick-curves').onclick!();
		answer();
		const turnedStep = sent.at(-1)!.step;
		assert.ok(turnedStep.kind === 'surface_revolution' && turnedStep.curves.length === 0 && turnedStep.profile?.[0].kind === 'space' && turnedStep.profile[0].name === 'spline:20' && !turnedStep.plane);
		submit('surface-revolve-settings');
		const turned = document.features.at(-1)!;
		assert.ok(turned.kind === 'surface_revolution');
		assert.deepEqual([turned.sketch, turned.curves, turned.profile], [null, [], [{ kind: 'construction', id: 20 }]]);
		workspace.tool = 'select';
		controller.begin('surfaceRevolve', turned);
		assert.deepEqual(controller.path, [{ kind: 'construction', id: 20 }]);
		workspace.tool = 'select';

		controller.begin('surfaceSweep');
		assert.equal(controller.pickingPath, true);
		controller.pickCurve({ kind: 'construction', id: 20 });
		control('surface-sweep-pick-path').onclick!();
		pick(3, rail.curves[0]);
		answer();
		const carried = sent.at(-1)!.step;
		assert.ok(carried.kind === 'surface_sweep' && carried.profile?.length === 1 && carried.path.length > 0);
		submit('surface-sweep-settings');
		const swung = document.features.at(-1) as SurfaceSweepFeature;
		assert.deepEqual([swung.sketch, swung.profile, swung.path], [null, [{ kind: 'construction', id: 20 }], refs(3, rail.curves)]);
		workspace.tool = 'select';

		// Edges of a body make a profile too, alone or with a spline.
		const rims = [0, 1].map(index => ({ kind: 'edge' as const, body: 7, edge: border(index) }));
		controller.begin('surfaceRevolve');
		control('surface-revolve-chain').checked = false as never;
		pick(1, low.curves[0]);
		for (const rim of rims) controller.pickCurve(rim);
		controller.pickCurve({ kind: 'construction', id: 20 });
		assert.deepEqual(controller.path, [...rims, { kind: 'construction', id: 20 }]);
		controller.pickCurve({ kind: 'construction', id: 20 });
		control('surface-revolve-pick-axis').onclick!();
		controller.pickAxis({ kind: 'global', axis: 'Z' } as never);
		control('surface-revolve-pick-curves').onclick!();
		answer();
		const rimStep = sent.at(-1)!.step;
		assert.ok(rimStep.kind === 'surface_revolution' && !rimStep.plane && rimStep.curves.length === 0);
		assert.deepEqual(rimStep.profile?.map(item => item.kind), ['edge', 'edge']);
		submit('surface-revolve-settings');
		const rounded = document.features.at(-1)!;
		assert.ok(rounded.kind === 'surface_revolution');
		assert.deepEqual(rounded.profile, rims);
		control('surface-revolve-chain').checked = true as never;
		workspace.tool = 'select';

		// Selected edges are the profile of a Revolve; to a Sweep they may as well be the path.
		const selected = workspace as { selectedEdges: unknown[] };
		selected.selectedEdges = rims.map(({ body, edge }) => ({ body, edge }));
		controller.begin('surfaceRevolve');
		assert.ok(controller.path.length > 0 && controller.path.every(item => item.kind === 'edge'));
		workspace.tool = 'select';
		controller.begin('surfaceSweep');
		assert.deepEqual(controller.path, []);
		selected.selectedEdges = [];
		workspace.tool = 'select';

		// Without the chain a profile grows curve by curve, and another click takes a curve out of it.
		controller.begin('surfaceLoft');
		control('surface-loft-chain').checked = false as never;
		for (const curve of low.curves.slice(0, 2)) pick(1, curve);
		pick(2, high.curves[0]);
		pick(1, low.curves[0]);
		assert.deepEqual(rows('surface-loft-profile-list').map(row => row.children[1].textContent), ['Sketch 1 · 1 curve', 'Sketch 2 · 1 curve']);

		workspace.tool = 'select';
		controller.begin('surfaceSweep');
		pick(1, low.curves[0]);
		assert.match(shown, /Click Path/);
		control('surface-sweep-pick-path').onclick!();
		pick(3, rail.curves[0]);
		answer();
		submit('surface-sweep-settings');
		const swept = document.features.at(-1) as SurfaceSweepFeature;
		assert.deepEqual([swept.kind, swept.sketch, swept.curves.length, swept.path, swept.endScale], ['surface_sweep', 1, 4, refs(3, rail.curves), 1]);

		// A spline may be a path too.
		workspace.tool = 'select';
		controller.begin('surfaceSweep');
		pick(1, low.curves[0]);
		control('surface-sweep-pick-path').onclick!();
		assert.equal(controller.pickingPath, true);
		for (const id of [20, 20, 21, 20]) controller.pickCurve({ kind: 'construction', id });
		answer();
		const { step: along } = sent.at(-1)!;
		assert.ok(along.kind === 'surface_sweep' && along.path.length === 1 && along.path[0].kind === 'space' && along.path[0].segments.length === 2);
		submit('surface-sweep-settings');
		assert.deepEqual((document.features.at(-1) as SurfaceSweepFeature).path, [{ kind: 'construction', id: 20 }]);

		controller.begin('patch');
		control('patch-chain').checked = true as never;
		assert.ok(controller.pickCurve({ kind: 'edge', body: 7, edge: border(0) }));
		assert.equal(rows('patch-side-list').length, 4);
		const continuity = () => rows('patch-side-list')[1].querySelector('div')!.children;
		assert.deepEqual(continuity().map(option => option.dataset.value), ['g0', 'g1', 'g2']);
		continuity()[2].onclick!();
		assert.ok(rows('patch-side-list')[1].querySelector('input'));
		continuity()[0].onclick!();
		assert.equal(rows('patch-side-list')[1].querySelector('input'), undefined);
		continuity()[1].onclick!();
		const weight = rows('patch-side-list')[1].querySelector('input') as unknown as { valueAsNumber: number; oninput: () => void };
		weight.valueAsNumber = 2;
		weight.oninput();
		continuity()[2].onclick!();
		assert.equal(rows('patch-side-list')[1].querySelector('input')!.value, '2');
		continuity()[1].onclick!();
		answer();
		submit('patch-settings');
		const patched = document.features.at(-1) as PatchFeature;
		assert.deepEqual(patched.boundary.map(({ continuity, weight }) => [continuity, weight]), [[undefined, undefined], ['g1', 2], [undefined, undefined], [undefined, undefined]]);

		controller.begin('ruled');
		assert.match(shown, /Select edges of a surface/);
		assert.ok(controller.pickCurve({ kind: 'edge', body: 7, edge: border(0) }));
		assert.equal(control('ruled-alternate-row').hidden, true, 'an open edge has one face');
		answer();
		submit('ruled-settings');
		assert.deepEqual((({ kind, mode, distance, angle, edges }: RuledFeature) => [kind, mode, distance, angle, edges.length])(document.features.at(-1) as RuledFeature), ['ruled', 'normal', 10, 0, 4]);

		// Solid Loft has separate profile/rail picking, live highlights, preview and saved references.
		const loftMessages: Extract<ModelRequest, { type: 'loft-preview' }>[] = [];
		let railHighlights: unknown[] = [];
		const selectedProfiles: ProfileSelectionItem[] = [low, high].map((drawn, index) => ({
			kind: 'profile', sketchId: index + 1, regionIndex: 0, region: drawn.state.regions[0], plane: frames[index],
		}));
		const loftWorkspace = {
			...workspace, tool: 'select', previewHold: false, profileSelection: [] as ProfileSelectionItem[],
			featureIndexById: () => -1, timelineActiveCount: () => 0, bodyOptions: () => {}, selectedProfileFaces: () => [],
			selectedProfileSources: () => selectedProfiles.map(item => ({ kind: 'sketch', sketch: item.kind === 'profile' ? item.sketchId : 0, region: null })),
			showProfileHint: () => {}, findBodyPickForFace: () => undefined,
			modelBuild: { whenPrepared: Promise.resolve(), bodies: [], rebuild: () => {} },
			modelWorker: { send: (data: typeof loftMessages[number]) => loftMessages.push(data) },
			view: { setLoftPreview: () => {}, setLoftSelection: (...args: unknown[]) => { railHighlights = args; } },
			sweeping: { ...workspace.sweeping, liveSweepPath: (path: SweepPathRef[]) => resolveSweepPath(document.sketches, path, false, () => true,
				({ id }) => ({ state: states.get(id)!, plane: frames[id - 1] }), id => id === 20 ? spline : undefined) },
			loadProfileSelection: async () => { loftWorkspace.profileSelection = structuredClone(selectedProfiles); loftWorkspace.updateInspector(); },
			updateInspector: () => solidLoft.syncLoft(),
		};
		const solidLoft = new LoftController(loftWorkspace as never);
		solidLoft.beginLoft();
		loftWorkspace.profileSelection = structuredClone(selectedProfiles);
		loftWorkspace.updateInspector();
		const picked = { kind: 'sketch', sketchId: 3, curveId: rail.curves[0] } as const;
		assert.equal(solidLoft.pickRail(picked), false);
		control('loft-pick-rails').onclick!();
		assert.equal(solidLoft.pickingRail, true);
		for (const target of [picked, picked, picked, { kind: 'construction', id: 20 }, { kind: 'edge', body: 7, edge: border(0) }] as const) assert.equal(solidLoft.pickRail(target), true);
		assert.equal(rows('loft-profile-list').length, 2);
		assert.equal(rows('loft-rail-list').length, 3);
		assert.equal((railHighlights[2] as unknown[]).length, 2);
		assert.equal((railHighlights[3] as unknown[]).length, 1);
		control('loft-profiles-status').onclick!();
		assert.equal(solidLoft.pickingRail, false);
		solidLoft.syncLoft(true);
		const loftPreview = loftMessages.at(-1)!;
		assert.deepEqual(loftPreview.step.rails?.map(item => item.kind), ['sketch', 'space', 'edge']);
		solidLoft.receiveLoftPreview({ type: 'loft-preview', request: loftPreview.request, mesh: {} } as never);
		assert.equal(control('loft').disabled, false);
		solidLoft.applyLoft();
		const savedLoft = document.features.at(-1);
		assert.ok(savedLoft?.kind === 'loft');
		assert.equal(savedLoft.rails?.length, 3);
		solidLoft.beginLoft(savedLoft);
		await Promise.resolve();
		assert.equal(rows('loft-rail-list').length, 3);
		control('loft-clear-rails').onclick!();
		assert.equal(solidLoft.pickingRail, true);
		assert.equal(rows('loft-rail-list').length, 0);
		loftWorkspace.tool = 'select';
		solidLoft.syncLoft();
	} finally {
		Object.assign(globalThis, before);
	}
});
