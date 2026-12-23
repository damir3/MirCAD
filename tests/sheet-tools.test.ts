import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part, type Model } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { projectBodyName, resolveFeature } from '../frontend/src/featureParameters';
import { sketchCurves, type BodySummary, type FacePick, type ModelStep } from '../frontend/src/modelProtocol';
import { exportStl } from '../frontend/src/printExport';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { readProjectFile, writeProjectFile } from '../frontend/src/projectFile';
import { emptyProject, featureToolset, isSurfaceBody, planDeletion, readProject, solidIdsBefore, type Feature, type Project, type StitchFeature, type ThickenFeature, type UnstitchFeature } from '../frontend/src/project';
import { SceneVisibilityController } from '../frontend/src/sceneVisibilityController';
import { stitchSummary } from '../frontend/src/sheetToolController';
import type { SketchState } from '../frontend/src/sketchProtocol';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const box = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
	operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 } } as unknown as Feature;
const split = (owner: number, index = 1) => 2 ** 32 + owner * 2 ** 20 + index - 1;

function rectangle(width: number, height: number): { state: SketchState; curves: string[] } {
	const doc = new SketchDocument();
	const points = [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	points.forEach((point, i) => doc.addLine(point, points[(i + 1) % 4]));
	const state = sketchState(doc);
	return { state, curves: [...sketchCurves(state.drawing).keys()] };
}

interface Built { steps: ModelStep[]; splitBodies: Map<number, number[]>; bodies: BodySummary[]; volumes: number[]; blocked: ReadonlyMap<number, string>; problem?: string }

const summaries = (part: Model) => part.has_part() ? JSON.parse(part.bodies()) as BodySummary[] : [];

async function build(project: Project, state?: SketchState): Promise<Built> {
	const steps: ModelStep[] = [], splitBodies = new Map<number, number[]>();
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies, applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: new Map(state ? [[1, state]] : []), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected,
		bodyIds: async input => {
			const part = rebuild_part(JSON.stringify(input));
			try {
				if (part.failure()) throw new Error(part.failure());
				return Array.from(part.body_ids(), Number);
			} finally { part.free(); }
		},
	});
	const built = rebuild_part(JSON.stringify(steps));
	try {
		const bodies = summaries(built);
		const volumes = bodies.map(body => body.kind === 'surface' ? 0
			: JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: body.id }]))).items[0].volume as number);
		return { steps, splitBodies, bodies, volumes, blocked: plan!.blocked, problem: plan!.incomplete ?? built.failure() };
	} finally { built.free(); }
}

/** The volume inside the facets of an STL file. It is negative when they face inwards. */
function stlVolume(file: ArrayBuffer): number {
	const data = new DataView(file);
	let volume = 0;
	for (let offset = 84; offset < file.byteLength; offset += 50) {
		const [a, b, c] = [12, 24, 36].map(at => [0, 4, 8].map(axis => data.getFloat32(offset + at + axis, true)));
		volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
	}
	return volume;
}

function withFeatures(...features: Feature[]): Project {
	return { ...emptyProject(), features };
}

/** Walls, a floor and a lid that is made on the rim of the walls. */
async function sheetBox(width: number, height: number): Promise<{ project: Project; state: SketchState }> {
	const { state, curves } = rectangle(width, height);
	const project = emptyProject();
	project.sketches.push({ id: 1, name: 'Curves', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	project.features.push(
		{ kind: 'surface_extrusion', id: 2, sketch: 1, curves, depth: 10, reverse: false },
		{ kind: 'patch', id: 3, boundary: curves.map(curve => ({ kind: 'sketch', sketch: 1, curve })) },
	);
	const { bodies: [walls] } = await build(project, state);
	const rim = walls.openEdges.map(index => walls.edges[index]!).filter(key => JSON.stringify(key).includes('end'));
	assert.equal(rim.length, 4);
	project.features.push({ kind: 'patch', id: 4, boundary: rim.map(edge => ({ kind: 'edge', body: 2, edge })) });
	return { project, state };
}

const stitch = (id: number, bodies: number[], changes: Partial<StitchFeature> = {}): StitchFeature => ({ kind: 'stitch', id, bodies, tolerance: 0.01, ...changes });
const thicken = (id: number, changes: Partial<ThickenFeature>): ThickenFeature =>
	({ kind: 'thicken', id, bodies: [], faces: [], thickness: 2, symmetric: false, operation: 'new', target: null, ...changes });

test('curves become surfaces, the surfaces a solid, and the solid a mesh to print', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push(stitch(5, [2, 3, 4]));
	const built = await build(project, state);
	assert.equal(built.problem, undefined);
	assert.deepEqual(built.bodies.map(({ id, kind, openEdges }) => ({ id, kind, open: openEdges.length })), [{ id: 2, kind: 'solid', open: 0 }]);
	assert.ok(Math.abs(built.volumes[0] - 6000) < 1e-3, String(built.volumes[0]));
	assert.deepEqual(built.splitBodies.get(5), [2]);
	const part = rebuild_part(JSON.stringify(built.steps));
	try {
		const mesh = part.mesh(2n);
		const file = exportStl([{ name: 'Box', positions: mesh.positions(), indices: mesh.indices() }]);
		mesh.free();
		assert.ok(Math.abs(stlVolume(file) - 6000) < 1e-2, String(stlVolume(file)));
	} finally { part.free(); }
	// The solid takes operations on material, and the surfaces it was made of are gone.
	assert.deepEqual(solidIdsBefore(project, 4, { splitBodiesByFeature: built.splitBodies, bodies: built.bodies }), [2]);
	assert.deepEqual(solidIdsBefore(project, 3, { splitBodiesByFeature: built.splitBodies, bodies: built.bodies }), []);
	project.features.push({ kind: 'pull', id: 6, faces: [{ body: 3, face: { feature: 3, role: 'face' } }], distance: 1 });
	const late = await build(project, state);
	assert.match(late.blocked.get(6) ?? late.problem!, /unavailable/);
});

test('surfaces stay surfaces while an edge is open, and a stitch without a common edge says so', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push(stitch(5, [2, 3]));
	const cup = await build(project, state);
	assert.deepEqual(cup.bodies.map(({ id, kind, openEdges }) => [id, kind, openEdges.length]), [[2, 'surface', 4], [4, 'surface', 4]]);
	assert.ok(isSurfaceBody(project, 2, undefined, cup.bodies));
	project.features[3] = stitch(5, [3, 4]);
	const apart = await build(project, state);
	assert.match(apart.problem!, /edges/);
});

test('Unstitch takes a face off a solid and names both pieces after it', async () => {
	await ensureKernels();
	const { bodies: [solid] } = await build(withFeatures(box));
	const face: FacePick = { body: 1, face: solid.faceKeys[0]! };
	const unstitch: UnstitchFeature = { kind: 'unstitch', id: 2, bodies: [], faces: [face] };
	const project = withFeatures(box, unstitch);
	const open = await build(project);
	assert.equal(open.problem, undefined);
	assert.deepEqual(open.bodies.map(({ id, kind, faceKeys }) => [id, kind, faceKeys.length]), [[1, 'surface', 5], [split(2), 'surface', 1]]);
	assert.ok(isSurfaceBody(project, 1) && isSurfaceBody(project, split(2)) && !isSurfaceBody(project, 1, 1));
	const names = (id: number) => projectBodyName(project, id, new Map(), { bodies: open.bodies, activeFeatureIds: new Set([1, 2]) });
	assert.deepEqual([names(1), names(split(2))], ['Body 1-1', 'Body 1-2']);
	// Stitched again, it is the box it was.
	project.features.push(stitch(3, [1, split(2)]));
	const again = await build(project);
	assert.ok(Math.abs(again.volumes[0] - 1000) < 1e-6, again.problem);
	// Deleting the piece takes the operations that need it, not the box.
	assert.deepEqual([...planDeletion(project, { kind: 'body', id: split(2) }, again.splitBodies)!.features].sort(), [2, 3]);
	assert.deepEqual([...planDeletion(project, { kind: 'feature', id: 3 }, again.splitBodies)!.bodies], []);
});

test('Thicken makes plates of surfaces and joins them to the solid they lie on', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push(thicken(5, { bodies: [3, 4] }));
	const plates = await build(project, state);
	assert.equal(plates.problem, undefined);
	assert.deepEqual(plates.bodies.filter(body => body.kind === 'solid').map(body => body.id), [5, split(5)]);
	assert.deepEqual(plates.volumes.filter(Boolean).map(volume => Math.round(volume)), [1200, 1200]);
	assert.deepEqual([...planDeletion(project, { kind: 'feature', id: 5 }, plates.splitBodies)!.bodies].sort((a, b) => a - b), [5, split(5)]);

	const { bodies: [solid] } = await build(withFeatures(box));
	const raised = await build(withFeatures(box, thicken(2, { faces: [{ body: 1, face: solid.faceKeys[0]! }], operation: 'join', target: 1 })));
	assert.deepEqual(raised.volumes.map(volume => Math.round(volume)), [1200], raised.problem);
	const sunk = await build(withFeatures(box, thicken(2, { faces: [{ body: 1, face: solid.faceKeys[0]! }], thickness: -2, operation: 'cut', target: 1 })));
	assert.deepEqual(sunk.volumes.map(volume => Math.round(volume)), [800], sunk.problem);
});

test('previews give the kind of the result and the body each piece comes from', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	const { steps } = await build(project, state);
	const part = rebuild_part(JSON.stringify(steps));
	try {
		const before = summaries(part).reduce((sum, body) => sum + body.openEdges.length, 0);
		const preview = (step: ModelStep) => {
			const made = part.preview_sheets(JSON.stringify(step));
			try { return summaries(made); } finally { made.free(); }
		};
		assert.equal(stitchSummary(before, preview(stitch(5, [2, 3, 4]) as ModelStep)), 'Solid: 8 edges stitched, 0 open.');
		const pieces = preview({ kind: 'unstitch', id: 5, bodies: [2], faces: [] });
		assert.equal(pieces.length, 4);
		assert.ok(pieces.every(piece => (piece.sourceBody ?? piece.id) === 2));
		assert.deepEqual(preview({ kind: 'reverse_normal', id: 5, bodies: [3] }).map(body => [body.id, body.kind]), [[3, 'surface']]);
		assert.throws(() => preview({ kind: 'stitch', id: 5, bodies: [3, 4], tolerance: 0.01 }), /edges/);
	} finally { part.free(); }
	assert.equal(stitchSummary(9, [{ kind: 'solid', openEdges: [] }, { kind: 'surface', openEdges: [1] }]), '1 solid, 1 surface: 4 edges stitched, 1 open.');
	assert.equal(stitchSummary(3, [{ kind: 'surface', openEdges: [1] }]), 'Surface: 1 edge stitched, 1 open.');
});

test('a project file keeps the operations on surfaces and refuses broken ones', async () => {
	await ensureKernels();
	const face = { feature: 1, role: 'end' };
	const features: Feature[] = [
		box,
		{ kind: 'unstitch', id: 2, name: 'Open', bodies: [], faces: [{ body: 1, face }] },
		{ kind: 'reverse_normal', id: 3, bodies: [1] },
		stitch(4, [1, split(2)], { tolerance: 0.05, suppressed: true }),
		thicken(5, { bodies: [1], faces: [{ body: split(2), face }], thickness: -1.5, symmetric: true }),
		thicken(6, { bodies: [1], operation: 'join', target: split(5) }),
	];
	const reopened = await readProjectFile(await writeProjectFile(withFeatures(...features)));
	assert.deepEqual(JSON.parse(JSON.stringify(reopened.features)).slice(1), JSON.parse(JSON.stringify(features)).slice(1));
	assert.deepEqual(reopened.features.map(featureToolset), ['solid', 'surface', 'surface', 'surface', undefined, undefined]);
	const read = (...list: unknown[]) => readProject(JSON.stringify({ ...emptyProject(), features: [box, ...list] }));
	const bad: unknown[] = [
		{ ...stitch(2, [1]), tolerance: 0 }, stitch(2, []), stitch(2, [1, 1]), stitch(2, [7]), { ...stitch(2, [1]), tolerance: 11 },
		{ kind: 'unstitch', id: 2, bodies: [1], faces: [{ body: 1, face }] }, { kind: 'unstitch', id: 2, bodies: [], faces: [{ body: 1, face: { feature: 9, role: 'x' } }] },
		{ kind: 'reverse_normal', id: 2 }, thicken(2, { bodies: [1], thickness: 0 }), thicken(2, { bodies: [1], operation: 'join' }), thicken(2, { bodies: [1], target: 1 }),
	];
	for (const feature of bad) assert.throws(() => read(feature), JSON.stringify(feature));

	const byExpression = { ...thicken(2, { bodies: [1] }), expressions: { 'thicken-thickness': 'wall * 2' } };
	const resolved = resolveFeature(byExpression, new Map([['wall', 1.5]]));
	assert.equal(resolved.feature.kind === 'thicken' && resolved.feature.thickness, 3);
	assert.ok(resolveFeature({ ...byExpression, expressions: { 'thicken-thickness': 'wall - 1.5' } }, new Map([['wall', 1.5]])).error);
});

test('a thickened surface hides, and shows again once it is not thickened', () => {
	const project = withFeatures();
	const scene = new SceneVisibilityController({ documents: { project }, view: undefined } as unknown as ConstructorParameters<typeof SceneVisibilityController>[0]);
	const { hidden } = scene.visibility.bodies;
	const step = thicken(5, { bodies: [3] }) as ModelStep;
	scene.syncUsedItems([step]);
	assert.deepEqual([...hidden], [3]);
	scene.revealUnusedSurfaces([]);
	assert.deepEqual([[...hidden], scene.savedHiddenBodies], [[], [3]], 'it shows while Thicken is edited');
	scene.syncUsedItems([step]);
	assert.deepEqual([...hidden], [3]);
	hidden.delete(3);
	scene.syncUsedItems([step]);
	assert.deepEqual([...hidden], [], 'shown by hand, it stays');
	scene.syncUsedItems([]);
	scene.syncUsedItems([step]);
	hidden.add(8);
	scene.syncUsedItems([]);
	assert.deepEqual([...hidden], [8]);
});
