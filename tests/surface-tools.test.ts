import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { sketchCurves, type BodySummary, type EdgePick, type ModelStep, type Point3 } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { emptyProject, featureToolsets, isSurfaceBody, planDeletion, readProject, type AxisRef, type Feature, type PatchFeature, type Project, type RuledFeature, type SurfaceExtrusionFeature, type SurfaceRevolutionFeature } from '../frontend/src/project';
import { RevolveController } from '../frontend/src/revolveController';
import type { SketchState } from '../frontend/src/sketchProtocol';
import { curvesAnchor, isOneChain, joinedChain } from '../frontend/src/surfaceCurves';
import type { AxisPick } from '../frontend/src/viewport';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

function linesSketch(...lines: [number, number][][]): { state: SketchState; curves: string[] } {
	const doc = new SketchDocument();
	for (const line of lines) {
		const points = line.map(([x, y]) => doc.addPoint({ x, y }, false).id);
		for (let i = 1; i < points.length; i++) doc.addLine(points[i - 1], points[i]);
	}
	const state = sketchState(doc);
	return { state, curves: [...sketchCurves(state.drawing).keys()] };
}

function project(state: SketchState, ...features: Feature[]): Project {
	const result = emptyProject();
	result.sketches.push({ id: 1, name: 'Curves', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	result.features.push(...features);
	return result;
}

/** What the kernel makes of a part, or the reason why the last operation was not built. */
async function build(part: Project, state: SketchState): Promise<{ steps: ModelStep[]; bodies: BodySummary[]; areas: number[]; volumes: number[]; problem?: string }> {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project: part, targetFeatures: part.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: new Map([[1, state]]), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: unexpected,
	});
	const built = rebuild_part(JSON.stringify(steps));
	try {
		const problem = plan?.blocked.get(part.features.at(-1)!.id) ?? plan?.incomplete ?? built.failure();
		if (problem) return { steps, bodies: [], areas: [], volumes: [], problem };
		const bodies = JSON.parse(built.bodies()) as BodySummary[];
		const sizes = bodies.map(body => JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: body.id }]))).items[0] as { area: number; volume: number });
		return { steps, bodies, areas: sizes.map(size => size.area), volumes: sizes.map(size => size.volume) };
	} finally { built.free(); }
}

const extrude = (curves: string[], changes: Partial<SurfaceExtrusionFeature> = {}): SurfaceExtrusionFeature =>
	({ kind: 'surface_extrusion', id: 3, sketch: 1, curves, depth: 10, reverse: false, ...changes });
const revolve = (curves: string[], line: string, changes: Partial<SurfaceRevolutionFeature> = {}): SurfaceRevolutionFeature =>
	({ kind: 'surface_revolution', id: 3, sketch: 1, curves, axis: { kind: 'line', sketch: 1, line },
		extent: 'full', direction: 'one', angle: 360, angle2: 0, ...changes });
const patch = (curves: string[]): PatchFeature =>
	({ kind: 'patch', id: 3, boundary: curves.map(curve => ({ kind: 'sketch', sketch: 1, curve })) });

test('an open sketch line revolves into a tube, and its angle can change', async () => {
	await ensureKernels();
	const { state, curves: [axis, wall] } = linesSketch([[0, 0], [0, 20]], [[5, 0], [5, 20]]);
	const full = await build(project(state, revolve([wall], axis)), state);
	assert.equal(full.problem, undefined);
	assert.equal(full.bodies[0].kind, 'surface');
	assert.ok(Math.abs(full.areas[0] - 2 * Math.PI * 5 * 20) < 1e-3, String(full.areas[0]));
	const quarter = await build(project(state, revolve([wall], axis, { extent: 'partial', angle: 90 })), state);
	assert.ok(Math.abs(quarter.areas[0] - Math.PI / 2 * 5 * 20) < 1e-3, String(quarter.areas[0]));
	const lost = await build(project(state, revolve([wall], 'gone')), state);
	assert.match(lost.problem!, /axis line is missing/);
});

test('revolved surfaces and bodies turn about an origin axis and a body edge', async () => {
	await ensureKernels();
	const box = { kind: 'primitive', id: 2, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 } } as unknown as Feature;
	const { state, curves } = linesSketch([[20, 0], [30, 0], [30, 10], [20, 10], [20, 0]]);
	const wall = curves[1];
	const alone = await build(project(state, box), state);
	const [solid] = alone.bodies;
	// An edge of the box in the plane of the sketch, along Y.
	const index = solid.straightEdges.findIndex(ends => ends && ends.every(([x, , z]) => Math.abs(z) < 1e-9 && x === ends[0][0]) && ends[0][1] !== ends[1][1]);
	const at = solid.straightEdges[index]![0][0];
	const edge: AxisRef = { kind: 'edge', body: 2, edge: solid.edges[index]! };
	const turned = (axis: AxisRef) => revolve([wall], '', { id: 4, axis });
	const body = (axis: AxisRef): Feature => ({
		kind: 'revolution', id: 4, sources: [{ kind: 'sketch', sketch: 1, region: null }], axis,
		extent: 'full', direction: 'one', angle: 360, angle2: 0, operation: 'new', target: null,
	});
	for (const [axis, center] of [[{ kind: 'global', axis: 'Y' }, 0], [edge, at]] as [AxisRef, number][]) {
		const tube = await build(project(state, box, turned(axis)), state);
		assert.equal(tube.problem, undefined);
		assert.ok(Math.abs(tube.areas[1] - 2 * Math.PI * (30 - center) * 10) < 1e-3, `${axis.kind}: ${tube.areas[1]}`);
		const ring = await build(project(state, box, body(axis)), state);
		assert.equal(ring.problem, undefined);
		const [inner, outer] = [20 - center, 30 - center];
		assert.ok(Math.abs(ring.volumes[1] - Math.PI * (outer ** 2 - inner ** 2) * 10) < 1e-3, `${axis.kind}: ${ring.volumes[1]}`);
	}
	for (const make of [turned, body]) {
		const across = await build(project(state, make({ kind: 'global', axis: 'Z' })), state);
		assert.match(across.problem!, /must lie in the plane/);
	}
	const ruled = (axis: AxisRef): RuledFeature => ({ kind: 'ruled', id: 4, edges: [{ kind: 'sketch', sketch: 1, curve: wall }], mode: 'direction', distance: 5, angle: 0, axis });
	const strip = await build(project(state, ruled({ kind: 'global', axis: 'Z' })), state);
	assert.ok(Math.abs(strip.areas[0] - 50) < 1e-6, strip.problem ?? String(strip.areas[0]));

	for (const feature of [turned(edge), body(edge), turned({ kind: 'global', axis: 'X' }), body({ kind: 'global', axis: 'X' }), ruled({ kind: 'global', axis: 'Z' })]) {
		const part = project(state, box, feature);
		const read = readProject(JSON.stringify(part)).features[1] as typeof feature;
		assert.deepEqual('axis' in read && read.axis, 'axis' in feature && feature.axis);
		assert.throws(() => readProject(JSON.stringify(project(state, box, { ...feature, axis: { kind: 'global', axis: 'W' } } as unknown as Feature))));
		const lost = planDeletion(part, { kind: 'feature', id: 2 }, new Map())!.features;
		assert.equal([...lost].includes(4), 'axis' in feature && feature.axis?.kind === 'edge', 'only an edge ties the feature to the box');
	}
});

test('both Revolve tools take an axis from a click and from the selection', () => {
	const edge: EdgePick = { body: 2, edge: { faces: [{ feature: 2, role: 'top' }, { feature: 5, role: 'side' }] } };
	const sketchLine: { selectedSketchLine?: string } = {};
	let shown = '', earlier = [2, 5], straight = true, selectedEdges: EdgePick[] = [];
	const workspace = {
		show: (text: string) => { shown = text; }, canReferenceProfileFeature: (id: number) => earlier.includes(id),
		straightBodyEdge: () => straight ? [[0, 0, 0], [0, 0, 1]] : undefined, primaryScenePick: () => undefined, selectedBody: () => undefined,
		get selectedSketchLine() { return sketchLine.selectedSketchLine; }, get selectedEdges() { return selectedEdges; },
	};
	const { axisFromPick, selectedAxis } = RevolveController.prototype;
	const pick = (target: AxisPick) => axisFromPick.call({ workspace } as never, target);
	const selected = (sketch?: number) => selectedAxis.call({ workspace } as never, sketch);
	assert.deepEqual(pick({ kind: 'global', axis: 'X' }), { kind: 'global', axis: 'X' });
	assert.deepEqual(pick({ kind: 'edge', pick: edge }), { kind: 'edge', ...edge });
	assert.equal(selected(1), undefined);
	selectedEdges = [edge];
	assert.deepEqual(selected(), { kind: 'edge', ...edge });
	sketchLine.selectedSketchLine = 'Line-1';
	assert.deepEqual(selected(1), { kind: 'line', sketch: 1, line: 'Line-1' });
	assert.deepEqual(selected(), { kind: 'edge', ...edge }, 'a line of a sketch that is not shown does not count');
	selectedEdges = [edge, edge];
	assert.equal(selected(), undefined);
	earlier = [2];
	assert.equal(pick({ kind: 'edge', pick: edge }), undefined);
	assert.match(shown, /earlier operation/);
	straight = false;
	assert.equal(pick({ kind: 'edge', pick: edge }), undefined);
	assert.match(shown, /straight edge/);
});

test('a loop of lines and a sketch circle are patched flat', async () => {
	await ensureKernels();
	const doc = new SketchDocument();
	const points = [[0, 0], [30, 0], [30, 20], [0, 20]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	points.forEach((point, i) => doc.addLine(point, points[(i + 1) % 4]));
	const loop = sketchState(doc);
	const sides = [...sketchCurves(loop.drawing).keys()];
	const flat = await build(project(loop, patch(sides)), loop);
	assert.equal(flat.problem, undefined);
	assert.ok(Math.abs(flat.areas[0] - 600) < 1e-6);
	assert.equal(flat.bodies[0].openEdges.length, 4);
	const open = await build(project(loop, patch(sides.slice(1))), loop);
	assert.match(open.problem!, /closed loop/);

	const round = new SketchDocument();
	round.addCircle(round.addPoint({ x: 3, y: 4 }, false).id, 6);
	const circle = sketchState(round);
	const disc = await build(project(circle, patch([...sketchCurves(circle.drawing).keys()])), circle);
	assert.equal(disc.problem, undefined);
	assert.ok(Math.abs(disc.areas[0] - Math.PI * 36) < 1e-3, String(disc.areas[0]));
});

test('the open edges of a surface close into a patch', async () => {
	await ensureKernels();
	const round = new SketchDocument();
	round.addCircle(round.addPoint({ x: 0, y: 0 }, false).id, 6);
	const circle = sketchState(round);
	const tube = extrude([...sketchCurves(circle.drawing).keys()]);
	const { bodies: [body] } = await build(project(circle, tube), circle);
	// The rim of the tube away from the sketch.
	const rim = body.openEdges.map(index => body.edges[index]!).filter(key => JSON.stringify(key).includes('end'));
	assert.ok(rim.length, JSON.stringify(body.edges));
	const lid: PatchFeature = { kind: 'patch', id: 4, boundary: rim.map(edge => ({ kind: 'edge', body: 3, edge })) };
	const part = project(circle, tube, lid);
	const closed = await build(part, circle);
	assert.equal(closed.problem, undefined);
	assert.ok(Math.abs(closed.areas[1] - Math.PI * 36) < 1e-3, String(closed.areas[1]));
	assert.deepEqual([...planDeletion(part, { kind: 'feature', id: 3 }, new Map())!.features].sort(), [3, 4]);
});

test('a project file keeps revolved surfaces and patches and refuses broken ones', async () => {
	await ensureKernels();
	const { state, curves } = linesSketch([[0, 0], [0, 20]], [[5, 0], [5, 20]]);
	const saved = (feature: unknown) => JSON.stringify({ ...project(state), features: [feature] });
	for (const feature of [revolve([curves[1]], curves[0], { extent: 'partial', direction: 'two', angle: 40, angle2: 20 }), patch(curves)]) {
		assert.deepEqual(JSON.parse(JSON.stringify(readProject(saved(feature)).features[0])), JSON.parse(JSON.stringify(feature)));
		assert.ok(isSurfaceBody(readProject(saved(feature)), 3));
		assert.deepEqual(featureToolsets(feature), ['surface']);
	}
	for (const broken of [{ curves: [] }, { axis: { kind: 'line', sketch: 9, line: 'a' } }, { angle: 'half' }, { extent: 'some' }]) {
		assert.throws(() => readProject(saved({ ...revolve([curves[1]], curves[0]), ...broken })), JSON.stringify(broken));
	}
	for (const boundary of [[], [{ kind: 'sketch', sketch: 9, curve: 'a' }], [{ kind: 'face' }]]) {
		assert.throws(() => readProject(saved({ ...patch(curves), boundary })), JSON.stringify(boundary));
	}
});

test('a chain runs through corners and stops at branches and gaps', async () => {
	const curve = (id: string, a: Point3, b: Point3) => ({ id, ends: [a, b] as const });
	const ids = (curves: { id: string }[]) => curves.map(({ id }) => id);
	const a = curve('a', [0, 0, 0], [10, 0, 0]), b = curve('b', [10, 10, 0], [10, 0, 0]), c = curve('c', [10, 10, 0], [0, 10, 0]);
	const far = curve('far', [50, 0, 0], [60, 0, 0]), ring = curve('ring', [0, 0, 0], [0, 0, 0]);
	assert.deepEqual(ids(joinedChain([a, b, c, far, ring], a)), ['a', 'b', 'c']);
	assert.deepEqual(ids(joinedChain([a, b, c, far, ring], b)).sort(), ['a', 'b', 'c']);
	const branch = curve('branch', [10, 0, 0], [20, 0, 0]);
	assert.deepEqual(ids(joinedChain([a, b, c, branch], a)), ['a']);
	assert.deepEqual(ids(joinedChain([a, ring], ring)), ['ring']);
	const d = curve('d', [0, 10, 0], [0, 0, 0]);
	assert.equal(joinedChain([a, b, c, d], a).length, 4, 'a closed loop is taken once');
	assert.ok(isOneChain([a, b, c]) && isOneChain([a, b, c, d]) && !isOneChain([a, far]) && !isOneChain([]));
	// Two curves may close a loop between them.
	const arc = curve('arc', [0, 0, 0], [10, 0, 0]);
	assert.equal(joinedChain([a, arc], a).length, 2);
	assert.deepEqual(curvesAnchor([[[0, 0], [2, 0]], [[0, 0], [0, 6], [6, 6], [6, 0]]]), [3, 6]);
	assert.equal(curvesAnchor([]), undefined);
});
