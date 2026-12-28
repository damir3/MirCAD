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
import { sketchCurves, type BodySummary, type EdgePick, type FacePick, type FillCell, type ModelRequest, type ModelStep, type RegionPick, type TrimPiece } from '../frontend/src/modelProtocol';
import { BoundaryFillController } from '../frontend/src/boundaryFillController';
import { exportStl } from '../frontend/src/printExport';
import { PartBuildService } from '../frontend/src/partBuildService';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { readProjectFile, writeProjectFile } from '../frontend/src/projectFile';
import { bodyIdsBefore, emptyProject, featureToolsets, isSurfaceBody, planDeletion, readProject, solidIdsBefore, type BoundaryFillFeature, type Feature, type Project, type ExtendFeature, type OffsetSurfaceFeature, type StitchFeature, type ThickenFeature, type TrimFeature, type UnstitchFeature, type UntrimFeature } from '../frontend/src/project';
import { SceneVisibilityController } from '../frontend/src/sceneVisibilityController';
import { stitchSummary } from '../frontend/src/sheetToolController';
import type { SketchState } from '../frontend/src/sketchProtocol';
import { SplitBodyController } from '../frontend/src/splitBodyController';
import { TrimToolController } from '../frontend/src/trimToolController';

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

interface Built { areas: number[]; steps: ModelStep[]; splitBodies: Map<number, number[]>; bodies: BodySummary[]; volumes: number[]; blocked: ReadonlyMap<number, string>; problem?: string }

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
		const areas = bodies.map(body => JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: body.id }]))).items[0].area as number);
		const volumes = bodies.map(body => body.kind === 'surface' ? 0
			: JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: body.id }]))).items[0].volume as number);
		return { steps, splitBodies, bodies, areas, volumes, blocked: plan!.blocked, problem: plan!.incomplete ?? built.failure() };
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
	assert.deepEqual(reopened.features.map(featureToolsets), [['solid'], ['surface'], ['surface'], ['surface'], ['solid', 'surface'], ['solid', 'surface']]);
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

test('an assembly leaves out the surfaces that solids were made from', async () => {
	const top = { kind: 'offset_surface', id: 3, bodies: [], faces: [{ body: 1, face: { feature: 1, role: 'end' } }], distance: 2, tangentChain: false };
	const project = { ...emptyProject(), features: [box, top, thicken(5, { bodies: [3] })] as Feature[] };
	const placed = async (failure?: string) => {
		const unexpected = async () => assert.fail('Unexpected geometry query');
		const bodies = [[1, 'solid'], [3, 'surface'], [5, 'solid'], [7, 'surface']].map(([id, kind]) => ({ id, kind }));
		const builds = new PartBuildService({
			resolveSketches: async () => [], solveProjection: unexpected,
			worker: { buildPart: async () => ({ bodies, records: [], failure }) as never, pointSource: unexpected, projectFace: unexpected, bodyIds: unexpected },
		});
		return (await builds.build(project, undefined)).bodies.map(body => body.id);
	};
	assert.deepEqual(await placed(), [1, 5, 7]);
	assert.deepEqual(await placed('Operation 5 failed.'), [1, 3, 5, 7], 'the solid that would cover it may be missing');
});

const sawAt = (x: number): TrimFeature['tool'] => ({ kind: 'frame', plane: { origin: [x, 0, 0], x_dir: [0, 1, 0], y_dir: [0, 0, 1] } });
/** A box that stands through the patch of `sheetBox` and cuts a square of 100 mm² out of it. */
const post = { ...box, id: 5, point: [15, 10, -5] } as unknown as Feature;
const trim = (id: number, target: number, tool: TrimFeature['tool'], remove: RegionPick[]): TrimFeature => ({ kind: 'trim', id, target, tool, extendTool: true, remove });
const near = (values: readonly number[], expected: readonly number[], problem?: string) =>
	assert.deepEqual(values.map(value => Math.round(value * 1e4) / 1e4), expected, problem);

/** The pieces a Trim offers, each with its area. */
function piecesOf(steps: readonly ModelStep[], step: object): (TrimPiece & { area: number })[] {
	const part = rebuild_part(JSON.stringify(steps));
	try {
		const preview = part.preview_sheets(JSON.stringify(step));
		try {
			const pieces = JSON.parse(preview.trim_pieces()) as TrimPiece[];
			return pieces.map((piece, index) => ({
				...piece, area: JSON.parse(preview.measure(JSON.stringify([{ kind: 'body', body: index + 1 }]))).items[0].area as number,
			}));
		} finally { preview.free(); }
	} finally { part.free(); }
}

test('Trim takes the chosen pieces off, and Untrim puts them back', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push(post);
	const { steps } = await build(project, state);
	const byPost = { kind: 'body', body: 5 } as const;
	const pieces = piecesOf(steps, trim(6, 3, byPost, []));
	near(pieces.map(piece => piece.area).sort((a, b) => a - b), [100, 500]);
	const [inside, outside] = [...pieces].sort((a, b) => a.area - b.area);
	assert.ok(pieces.every(piece => piece.removed === null));
	assert.deepEqual(piecesOf(steps, trim(6, 3, byPost, [inside.pick])).map(piece => piece.removed === null ? 'stays' : 'goes').sort(), ['goes', 'stays']);

	project.features.push(trim(6, 3, byPost, [inside.pick]));
	const holed = await build(project, state);
	assert.equal(holed.problem, undefined);
	assert.deepEqual(holed.splitBodies.get(6), []);
	near([holed.areas[holed.bodies.findIndex(body => body.id === 3)]], [500]);

	const patch = holed.bodies.find(body => body.id === 3)!;
	const untrim: UntrimFeature = { kind: 'untrim', id: 7, faces: [{ body: 3, face: patch.faceKeys[0]! }], mode: 'internal', edges: [] };
	project.features.push(untrim);
	const whole = await build(project, state);
	near([whole.areas[whole.bodies.findIndex(body => body.id === 3)]], [600], whole.problem);
	// One edge of the hole stands for all of it.
	const rim = patch.openEdges.map(index => patch.edges[index]!).find(edge => JSON.stringify(edge).includes('cut:6'))!;
	project.features[5] = { ...untrim, mode: 'manual', faces: [], edges: [{ body: 3, edge: rim }] };
	const again = await build(project, state);
	near([again.areas[again.bodies.findIndex(body => body.id === 3)]], [600], again.problem);

	// The tool is needed, and the outside is a piece like any other.
	assert.deepEqual([...planDeletion(project, { kind: 'body', id: 5 }, again.splitBodies)!.features].sort(), [5, 6]);
	project.features.splice(4, 2, trim(6, 3, byPost, [outside.pick]));
	const square = await build(project, state);
	near([square.areas[square.bodies.findIndex(body => body.id === 3)]], [100], square.problem);
});

test('what a Trim leaves in two parts is two surfaces, named after the one they come from', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push(post);
	const cut = (x: number, id: number) => async (smaller: boolean, target = 3) => {
		const { steps } = await build(project, state);
		const pieces = piecesOf(steps, trim(id, target, sawAt(x), [])).sort((a, b) => a.area - b.area);
		return trim(id, target, sawAt(x), [pieces[smaller ? 0 : pieces.length - 1].pick]);
	};
	project.features.push(await cut(10, 6)(true));
	const one = await build(project, state);
	near([one.areas[one.bodies.findIndex(body => body.id === 3)]], [400], one.problem);
	// A box across the whole surface leaves a part on each side of it.
	project.features[3] = { ...post, shape: { type: 'box', length: 4, width: 40, height: 10 }, point: [16, 10, -5] } as unknown as Feature;
	project.features.pop();
	const { steps } = await build(project, state);
	const pieces = piecesOf(steps, trim(6, 3, { kind: 'body', body: 5 }, [])).sort((a, b) => a.area - b.area);
	near(pieces.map(piece => piece.area), [80, 240, 280]);
	project.features.push(trim(6, 3, { kind: 'body', body: 5 }, [pieces[0].pick]));
	const two = await build(project, state);
	assert.deepEqual(two.splitBodies.get(6), [split(6)], two.problem);
	near([3, split(6)].map(id => two.areas[two.bodies.findIndex(body => body.id === id)]), [280, 240]);
	assert.ok(isSurfaceBody(project, split(6)));
	const context = { bodies: two.bodies, activeFeatureIds: new Set([2, 3, 4, 5, 6]) };
	assert.deepEqual([3, split(6)].map(id => projectBodyName(project, id, new Map(), context)), ['Body 3', 'Body 3-2']);
	assert.deepEqual([...planDeletion(project, { kind: 'feature', id: 6 }, two.splitBodies)!.bodies], [split(6)]);
});

test('Extend continues a surface past an edge, and Offset makes a new one next to it', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	const { bodies } = await build(project, state);
	const patch = bodies.find(body => body.id === 3)!;
	const edges = patch.openEdges.map(index => ({ body: 3, edge: patch.edges[index]! }));
	const extend: ExtendFeature = { kind: 'extend', id: 5, edges, mode: 'natural', distance: 5 };
	const offset: OffsetSurfaceFeature = { kind: 'offset_surface', id: 6, bodies: [], faces: [{ body: 3, face: patch.faceKeys[0]! }], distance: 4, tangentChain: true };
	project.features.push(extend, offset);
	const built = await build(project, state);
	assert.equal(built.problem, undefined);
	near([3, 6].map(id => built.areas[built.bodies.findIndex(body => body.id === id)]), [1200, 1200]);
	assert.ok(isSurfaceBody(project, 6) && bodyIdsBefore(project, 5, built.splitBodies).includes(6));
	assert.deepEqual([...planDeletion(project, { kind: 'body', id: 6 }, built.splitBodies)!.features], [6]);
	// Two surfaces that do not touch make two.
	project.features[4] = { ...offset, faces: [], bodies: [3, 4] };
	assert.deepEqual((await build(project, state)).bodies.map(body => body.id).filter(id => id > 4), [6, split(6)]);
	project.features[3] = { ...extend, edges: [{ body: 3, edge: { face: { feature: 3, role: 'face' }, border: 'gone' } }] };
	const lost = await build(project, state);
	const part = rebuild_part(JSON.stringify(lost.steps));
	try { assert.deepEqual(Array.from(part.blocked_fillets()), [5]); } finally { part.free(); }
});

test('surfaces are extended, trimmed by each other and stitched', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	const { bodies } = await build(project, state);
	// Both patches run past the walls, and the walls take what sticks out off them again.
	[3, 4].forEach((id, index) => {
		const patch = bodies.find(body => body.id === id)!;
		const edges = patch.openEdges.map(open => ({ body: id, edge: patch.edges[open]! }));
		project.features.push({ kind: 'extend', id: 5 + index, edges, mode: 'natural', distance: 3 });
	});
	// The walls go on up and down, so that they cut right across.
	const walls = bodies.find(body => body.id === 2)!;
	project.features.push({ kind: 'extend', id: 7, edges: walls.openEdges.map(open => ({ body: 2, edge: walls.edges[open]! })), mode: 'natural', distance: 2 });
	const cut = async (id: number, target: number, tool: number, keeps: (area: number) => boolean) => {
		const { steps, problem } = await build(project, state);
		assert.equal(problem, undefined);
		const pieces = piecesOf(steps, trim(id, target, { kind: 'body', body: tool }, []));
		project.features.push(trim(id, target, { kind: 'body', body: tool }, pieces.filter(piece => !keeps(piece.area)).map(piece => piece.pick)));
	};
	const inside = (area: number) => Math.abs(area - 600) < 1e-3;
	await cut(8, 3, 2, inside);
	await cut(9, 4, 2, inside);
	// A plane at the height of each patch takes the ends off the walls.
	for (const [id, height] of [[10, 0], [11, 10]] as const) {
		const tool = { kind: 'frame', plane: { origin: [0, 0, height], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } } as const;
		const { steps } = await build(project, state);
		const pieces = piecesOf(steps, trim(id, 2, tool, [])).sort((a, b) => a.area - b.area);
		assert.equal(pieces.length, 2);
		project.features.push(trim(id, 2, tool, [pieces[0].pick]));
	}
	project.features.push(stitch(12, [2, 3, 4]));
	const built = await build(project, state);
	assert.equal(built.problem, undefined);
	assert.deepEqual(built.bodies.map(({ id, kind }) => [id, kind]), [[2, 'solid']]);
	assert.ok(Math.abs(built.volumes[0] - 6000) < 1e-3, String(built.volumes[0]));
});

test('a project file keeps Trim, Extend, Untrim and Offset and refuses broken ones', async () => {
	const face = { feature: 1, role: 'end' }, edge = { face, border: 'side' };
	const piece: RegionPick = { faces: [face], borders: [edge], point: [1, 2, 3] };
	const project = withFeatures(
		box,
		{ kind: 'offset_surface', id: 2, name: 'Next', bodies: [], faces: [{ body: 1, face }], distance: -2.5, tangentChain: false },
		trim(3, 2, { kind: 'body', body: 1 }, [piece]),
		trim(4, 2, { kind: 'construction', id: 20, name: 'Cut', plane: { origin: [0, 0, 1], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } }, [piece, { ...piece, borders: [] }]),
		{ ...trim(5, split(3), { kind: 'face', body: 1, face }, [piece]), extendTool: false, suppressed: true },
		{ kind: 'extend', id: 6, edges: [{ body: 2, edge }], mode: 'perpendicular', distance: -3 },
		{ kind: 'untrim', id: 7, faces: [{ body: 2, face }], mode: 'external', edges: [] },
		{ kind: 'untrim', id: 8, faces: [], mode: 'manual', edges: [{ body: 2, edge }] },
	);
	project.construction = [{ id: 20, name: 'Cut', mode: 'offsetPlane', inputs: [{ kind: 'datum', axis: 'XY' }], values: [1] }] as never;
	const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
	const reopened = await readProjectFile(await writeProjectFile(project));
	assert.deepEqual(plain(reopened.features).slice(1), plain(project.features).slice(1));
	assert.deepEqual(new Set(reopened.features.slice(1).flatMap(featureToolsets)), new Set(['surface']));
	assert.ok(planDeletion(project, { kind: 'construction', id: 20 }, new Map())!.features.has(4));

	const read = (...list: unknown[]) => readProject(JSON.stringify({ ...emptyProject(), features: [box, ...list] }));
	const extend = { kind: 'extend', id: 2, edges: [{ body: 1, edge }], mode: 'natural', distance: 1 };
	const untrim = { kind: 'untrim', id: 2, faces: [{ body: 1, face }], mode: 'all', edges: [] };
	const offset = { kind: 'offset_surface', id: 2, bodies: [1], faces: [], distance: 0, tangentChain: false };
	const cut = trim(2, 1, { kind: 'datum', axis: 'XY' }, [piece]);
	for (const feature of [extend, untrim, offset, cut]) assert.equal(read(feature).features.length, 2);
	const bad: unknown[] = [
		{ ...extend, distance: -1 }, { ...extend, distance: 0 }, { ...extend, mode: 'curved' }, { ...extend, edges: [] }, { ...extend, edges: [...extend.edges, ...extend.edges] },
		{ ...untrim, mode: 'manual' }, { ...untrim, faces: [] }, { ...untrim, edges: extend.edges }, { ...untrim, faces: [{ body: 9, face }] },
		{ ...offset, bodies: [] }, { ...offset, distance: '2' }, { ...offset, tangentChain: 1 },
		{ ...cut, remove: [] }, { ...cut, tool: { kind: 'body', body: 1 } }, { ...cut, tool: { kind: 'sketch', sketch: 1, curve: 'a' } },
		{ ...cut, remove: [{ ...piece, faces: [] }] }, { ...cut, remove: [{ ...piece, point: [0, 1] }] }, { ...cut, remove: [{ ...piece, faces: [{ feature: 7, role: 'x' }] }] },
	];
	for (const feature of bad) assert.throws(() => read(feature), undefined, JSON.stringify(feature));

	const longer = resolveFeature({ ...extend, expressions: { 'extend-distance': 'wall * 2' } } as Feature, new Map([['wall', 1.5]]));
	assert.equal(longer.feature.kind === 'extend' && longer.feature.distance, 3);
	assert.ok(resolveFeature({ ...extend, expressions: { 'extend-distance': '-wall' } } as Feature, new Map([['wall', 1.5]])).error);
	const farther = resolveFeature({ ...offset, expressions: { 'offset-surface-distance': '-wall' } } as Feature, new Map([['wall', 1.5]]));
	assert.equal(farther.feature.kind === 'offset_surface' && farther.feature.distance, -1.5);
});

test('the Trim panel takes a tool, then a surface, then pieces, and finds saved pieces again', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push(post);
	const { steps, bodies } = await build(project, state);
	const elements = new Map<string, Record<string, unknown>>();
	const control = (id: string) => {
		if (!elements.has(id)) elements.set(id, { id, textContent: '', disabled: false, classList: { toggle: () => {} }, setAttribute: () => {}, toggleAttribute: () => {}, querySelector: () => ({}) });
		return elements.get(id)!;
	};
	const before = { document: globalThis.document, window: globalThis.window };
	Object.assign(globalThis, { document: { getElementById: control }, window: globalThis });
	try {
		const sent: Extract<ModelRequest, { type: 'sheet-preview' }>[] = [];
		const shown: { hidden: readonly number[]; removed: readonly number[] } = { hidden: [], removed: [] };
		let request = 0;
		const workspace = {
			tool: 'select', sceneSelection: [], profileRequestSeq: 0, documents: { project, isOpening: false },
			modelTools: { canOpen: () => true }, show: () => {}, bodyName: (id: number) => `Body ${id}`, newId: () => 6, nextRequest: () => ++request,
			isSurface: (id: number) => bodies.find(body => body.id === id)?.kind === 'surface', constructionResolver: () => ({ item: () => undefined }),
			resolveFacePicks: () => [], hasFace: () => true, sketchSession: { states: new Map() },
			modelBuild: { bodies, builtSteps: steps, preparedSequence: 1, buildSequence: 1, solidRevision: 1, revision: 1, filletBaseRevision: 1, rolledBackFeatureId: undefined as number | undefined, rebuild: () => {} },
			modelWorker: { send: (data: typeof sent[number]) => sent.push(data) }, checkpoint: () => ({}), history: { record: () => {} }, bodyMaterials: { syncViewportBodyMaterials: () => {} },
			insertFeature: (feature: Feature) => project.features.push(feature), holdToolPreview: () => {},
			view: {
				setSplitBodyState: () => {}, setSplitBodyPreview: (_: unknown, hidden: readonly number[] = []) => { shown.hidden = hidden; },
				setTrimmedPieces: (removed: readonly number[]) => { shown.removed = removed; },
			},
			updateInspector: () => controller.sync(),
		};
		const controller: TrimToolController = new TrimToolController(workspace as never);
		const answer = () => {
			const { request, step } = sent.at(-1)!;
			const pieces = piecesOf(steps, step);
			assert.ok(controller.receivePreview({ type: 'sheet-preview', request, pieces, bodies: pieces.map((_, index) => ({ id: index + 1, sourceBody: 1 })) } as never));
			return pieces;
		};
		const text = (id: string) => elements.get(id)!.textContent;
		controller.begin();
		assert.equal(controller.pickMode, 'splitTool');
		controller.pickBody(5);
		assert.equal(controller.pickMode, 'splitBody');
		controller.pickBody(5);
		assert.equal(controller.pickMode, 'splitBody', 'a solid is not a surface to trim');
		controller.pickBody(3);
		assert.equal(controller.pickMode, 'trimPiece');
		const pieces = answer();
		assert.deepEqual(shown, { hidden: [3], removed: [] });
		assert.ok(control('trim-ok').disabled);
		const inside = 1 + pieces.findIndex(piece => Math.abs(piece.area - 100) < 1e-3), outside = 3 - inside;
		controller.pickPiece(inside);
		assert.deepEqual([shown.removed, control('trim-ok').disabled, sent.length], [[inside], false, 1], 'a click needs no new preview');
		controller.pickPiece(outside);
		assert.deepEqual([text('trim-status'), control('trim-ok').disabled], ['Leave at least one piece.', true]);
		controller.pickPiece(outside);
		(control('trim-settings').onsubmit as (event: object) => void)({ preventDefault: () => {} });
		const saved = project.features.at(-1) as TrimFeature;
		assert.deepEqual([saved.kind, saved.id, saved.target, saved.tool, saved.remove], ['trim', 6, 3, { kind: 'body', body: 5 }, [pieces[inside - 1].pick]]);
		assert.equal(workspace.tool, 'select');

		// Opened again it marks the same piece, and a piece that is gone asks for another choice.
		workspace.modelBuild.rolledBackFeatureId = 6;
		controller.begin(saved);
		answer();
		assert.deepEqual([shown.removed, control('trim-ok').disabled], [[inside], false]);
		workspace.tool = 'select';
		controller.sync();
		controller.begin({ ...saved, remove: [...saved.remove, { faces: [{ feature: 3, role: 'gone' }], borders: [], point: [0, 0, 0] }] });
		answer();
		assert.match(text('trim-status') as string, /missing/);
		assert.ok(control('trim-ok').disabled);
	} finally {
		Object.assign(globalThis, before);
	}
});

/** The cells a Boundary Fill offers, each with its volume. */
function cellsOf(steps: readonly ModelStep[], step: object): (FillCell & { volume: number })[] {
	const part = rebuild_part(JSON.stringify(steps));
	try {
		const preview = part.preview_sheets(JSON.stringify(step));
		try {
			const bodies = summaries(preview);
			return (JSON.parse(preview.fill_cells()) as FillCell[]).map((cell, index) => ({ ...cell,
				volume: Math.round(JSON.parse(preview.measure(JSON.stringify([{ kind: 'body', body: bodies[index].id }]))).items[0].volume * 1e3) / 1e3 }));
		} finally { preview.free(); }
	} finally { part.free(); }
}

const fill = (id: number, changes: Partial<BoundaryFillFeature>): BoundaryFillFeature =>
	({ kind: 'boundary_fill', id, tools: [], cells: [], operation: 'new', target: null, removeTools: false, ...changes });
const whole = (...bodies: number[]) => bodies.map(body => ({ kind: 'body' as const, body }));
const saw = (x: number) => sawAt(x) as BoundaryFillFeature['tools'][number];

test('Boundary Fill makes solids of the cells that surfaces and planes enclose', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	const tools = [...whole(2, 3, 4), saw(10)];
	const { steps } = await build(project, state);
	const cells = cellsOf(steps, fill(5, { tools }));
	assert.deepEqual(cells.map(cell => cell.volume).sort((a, b) => a - b), [2000, 4000]);
	const small = cells.find(cell => cell.volume === 2000)!.pick, large = cells.find(cell => cell.volume === 4000)!.pick;

	project.features.push(fill(5, { tools, cells: [large, small] }));
	const both = await build(project, state);
	assert.equal(both.problem, undefined);
	assert.deepEqual(both.splitBodies.get(5), [5, split(5)].filter(id => both.splitBodies.get(5)!.includes(id)));
	near([5, split(5)].map(id => both.volumes[both.bodies.findIndex(body => body.id === id)]), [4000, 2000]);
	assert.deepEqual(solidIdsBefore(project, 4, { splitBodiesByFeature: both.splitBodies, bodies: both.bodies }), [5, split(5)]);

	project.features[3] = fill(5, { tools, cells: [small], removeTools: true });
	const used = await build(project, state);
	assert.deepEqual(used.bodies.map(({ id, kind }) => [id, kind]), [[5, 'solid']]);
	assert.deepEqual(bodyIdsBefore(project, 4, used.splitBodies), [5]);

	// The next operation can work on what was made, and one on a removed tool says that it is gone.
	project.features.push({ kind: 'pull', id: 6, faces: [{ body: 5, face: used.bodies[0].faceKeys[0]! }], distance: 1 });
	assert.equal((await build(project, state)).problem, undefined);
	project.features[4] = { kind: 'reverse_normal', id: 6, bodies: [2] };
	const late = await build(project, state);
	assert.match(late.blocked.get(6) ?? late.problem!, /unavailable/);

	assert.ok(planDeletion(project, { kind: 'body', id: 3 }, used.splitBodies)!.features.has(5), 'it needs all of its tools');
});

test('a surface of several faces splits a solid, and a solid splits a surface', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push({ ...post, point: [0, 0, 0], shape: { type: 'box', length: 50, width: 50, height: 6 } } as unknown as Feature);
	project.features.push({ kind: 'split_body', id: 6, bodies: [5], tool: { kind: 'body', body: 2 }, extendTool: true });
	const solids = await build(project, state);
	assert.equal(solids.problem, undefined);
	const pieces = solids.bodies.filter(body => body.id === 5 || body.id === split(6));
	assert.deepEqual(pieces.map(body => body.kind), ['solid', 'solid']);
	assert.equal(isSurfaceBody(project, split(6)), false);

	project.features[4] = { kind: 'split_body', id: 6, bodies: [2], tool: { kind: 'body', body: 5 }, extendTool: true };
	const sheets = await build(project, state);
	assert.equal(sheets.problem, undefined);
	assert.ok(sheets.splitBodies.get(6)!.length > 0);
	assert.ok(sheets.bodies.filter(body => [2, ...sheets.splitBodies.get(6)!].includes(body.id)).every(body => body.kind === 'surface'));
	assert.equal(isSurfaceBody(project, split(6)), true);
	assert.ok(planDeletion(project, { kind: 'body', id: 5 }, sheets.splitBodies)!.features.has(6));
});

test('Fillet and Chamfer round the edges of a surface', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	const { bodies: [walls], areas } = await build(project, state);
	const edges = walls.edges.flatMap((edge): EdgePick[] => edge && 'faces' in edge ? [{ body: 2, edge }] : []);
	assert.equal(edges.length, 4);
	project.features.push({ kind: 'fillet', id: 5, edges, parameters: { type: 'constant', radius: 2 }, tangentChain: true, cornerType: 'rolling_ball' });
	const round = await build(project, state);
	assert.equal(round.problem, undefined);
	assert.equal(round.bodies[0].kind, 'surface');
	near([round.areas[0]], [Math.round((areas[0] - (4 - Math.PI) * 2 * 2 * 10) * 1e4) / 1e4]);
	project.features[3] = { kind: 'chamfer', id: 5, edges, parameters: { type: 'equal_distance', distance: 2 }, tangentChain: true, cornerType: 'miter' };
	const cut = await build(project, state);
	assert.equal(cut.problem, undefined);
	near([cut.areas[0]], [Math.round((areas[0] - 4 * (4 - 2 * Math.SQRT2) * 10) * 1e4) / 1e4]);
});

test('a project file keeps Boundary Fill and Split by a body, and refuses broken ones', async () => {
	const cell = { faces: ['1:end', 'plane:1'], point: [1, 2, 3] as [number, number, number] };
	const plane = { origin: [0, 0, 5], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } as never;
	const second = { ...box, id: 2 } as Feature;
	const project = withFeatures(
		box, second,
		fill(3, { name: 'Core', tools: [...whole(1), { kind: 'construction', id: 20, name: 'Cut', plane }, { kind: 'datum', axis: 'YZ' }], cells: [cell, { ...cell, faces: [] }] }),
		fill(4, { tools: whole(split(3)), cells: [cell], operation: 'cut', target: 1, removeTools: true }),
		{ kind: 'split_body', id: 5, bodies: [1], tool: { kind: 'body', body: 3 }, extendTool: true },
	);
	project.construction = [{ id: 20, name: 'Cut', mode: 'offsetPlane', inputs: [{ kind: 'datum', axis: 'XY' }], values: [5] }] as never;
	const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
	const reopened = await readProjectFile(await writeProjectFile(project));
	assert.deepEqual(plain(reopened.features).slice(2), plain(project.features).slice(2));
	assert.deepEqual(reopened.features.slice(2).map(featureToolsets), [['solid', 'surface'], ['solid', 'surface'], ['solid', 'surface', 'sheet']]);
	assert.deepEqual([...planDeletion(project, { kind: 'construction', id: 20 }, new Map())!.features], [3, 4, 5]);

	const read = (feature: unknown) => readProject(JSON.stringify({ ...emptyProject(), features: [box, second, feature] }));
	const good = fill(3, { tools: whole(1), cells: [cell] });
	assert.equal(read(good).features.length, 3);
	const bad: unknown[] = [
		{ ...good, tools: [] }, { ...good, tools: whole(1, 1) }, { ...good, tools: whole(9) }, { ...good, tools: [{ kind: 'sketch', sketch: 1, curve: 'a' }] },
		{ ...good, tools: [{ kind: 'construction', id: 9 }] }, { ...good, tools: [{ kind: 'face', body: 1, face: { feature: 1, role: 'end' } }] },
		{ ...good, cells: [] }, { ...good, cells: [{ ...cell, faces: [1] }] }, { ...good, cells: [{ ...cell, point: [1, 2] }] },
		{ ...good, operation: 'cut' }, { ...good, target: 1 }, { ...good, removeTools: 1 },
		{ kind: 'split_body', id: 3, bodies: [1], tool: { kind: 'body', body: 1 }, extendTool: true },
	];
	for (const feature of bad) assert.throws(() => read(feature), undefined, JSON.stringify(feature));
});

test('surfaces under a filled cell hide, solids do not', () => {
	const project = withFeatures(box, { kind: 'patch', id: 3, boundary: [] }, { kind: 'patch', id: 4, boundary: [] });
	const scene = new SceneVisibilityController({ documents: { project }, modelBuild: { bodies: [] }, view: undefined } as unknown as ConstructorParameters<typeof SceneVisibilityController>[0]);
	const { hidden } = scene.visibility.bodies;
	scene.syncUsedItems([fill(5, { tools: [...whole(1, 3, 4), { kind: 'datum', axis: 'XY' }] }) as ModelStep]);
	assert.deepEqual([...hidden], [3, 4]);
	scene.syncUsedItems([]);
	assert.deepEqual([...hidden], []);
	scene.syncUsedItems([fill(5, { tools: whole(1, 3, 4), removeTools: true }) as ModelStep]);
	assert.deepEqual([...hidden], [], 'removed tools need no hiding');
});

/** Runs a panel without a page, on the bodies of a built model. */
async function withPanel(built: Built, project: Project, run: (panel: {
	workspace: Record<string, any>; control: (id: string) => Record<string, any>; sent: any[]; shown: Record<string, any>; attach: (sync: () => void) => void;
}) => void): Promise<void> {
	const elements = new Map<string, Record<string, any>>();
	const operations = ['new', 'cut'].map(value => ({ dataset: { value }, classList: { toggle: () => {}, contains: () => value === 'new' }, setAttribute: () => {} }));
	const control = (id: string) => {
		if (!elements.has(id)) elements.set(id, { id, textContent: '', value: '', disabled: false, options: [], classList: { toggle: () => {}, contains: () => false }, dataset: {},
			setAttribute: () => {}, toggleAttribute: () => {}, querySelector: () => ({}), querySelectorAll: () => operations, addEventListener: () => {}, reset: () => {} });
		return elements.get(id)!;
	};
	const before = { document: globalThis.document, window: globalThis.window };
	Object.assign(globalThis, { document: { getElementById: control }, window: globalThis });
	try {
		const sent: any[] = [], shown: Record<string, any> = {};
		let sync = () => {}, request = 0;
		const workspace = {
			tool: 'select', sceneSelection: [], profileRequestSeq: 0, documents: { project, isOpening: false },
			modelTools: { canOpen: () => true }, show: (text: string, error?: boolean) => { shown.message = text; shown.error = Boolean(error); }, bodyName: (id: number) => `Body ${id}`,
			newId: () => 6, nextRequest: () => ++request, bodyOptions: () => {}, constructionEntry: () => undefined, constructionResolver: () => ({ item: () => undefined }),
			resolveFacePicks: () => [], hasFace: () => true, sketchSession: { states: new Map() }, selectedBodyIds: () => [],
			modelBuild: { bodies: built.bodies, builtSteps: built.steps, preparedSequence: 1, buildSequence: 1, solidRevision: 1, revision: 1, filletBaseRevision: 1, rolledBackFeatureId: undefined, rebuild: () => {} },
			modelWorker: { send: (data: unknown) => sent.push(data) }, checkpoint: () => ({}), history: { record: () => {} }, bodyMaterials: { syncViewportBodyMaterials: () => {} },
			insertFeature: (feature: Feature) => project.features.push(feature), holdToolPreview: () => {},
			view: {
				setSplitBodyState: () => {}, setFillPlanes: (axes?: string[]) => { shown.planes = axes; },
				setSplitBodyPreview: (bodies: unknown[] = [], hidden: readonly number[] = []) => { shown.bodies = bodies.length; shown.hidden = hidden; },
				setFilledCells: (ids: readonly number[]) => { shown.filled = ids; },
			},
			updateInspector: () => sync(),
		};
		run({ workspace, control, sent, shown, attach: update => { sync = update; } });
	} finally {
		Object.assign(globalThis, before);
	}
}

test('the Boundary Fill panel fills the only cell by itself, and others by a click', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	const built = await build(project, state);
	await withPanel(built, project, ({ workspace, control, sent, shown, attach }) => {
		const controller = new BoundaryFillController(workspace as never);
		attach(() => controller.sync());
		const answer = () => {
			const { request, step } = sent.at(-1);
			let cells: ReturnType<typeof cellsOf> = [], failure: string | undefined;
			try { cells = cellsOf(built.steps, step); } catch (error) { failure = String(error); }
			assert.ok(controller.receivePreview({ type: 'sheet-preview', request, ...(failure ? { failure } : { cells, bodies: cells.map((_, index) => ({ id: index + 1 })) }) } as never));
			return cells;
		};
		const status = () => control('boundary-fill-status').textContent as string;
		const ok = control('boundary-fill-ok');
		controller.begin();
		assert.equal(controller.pickMode, 'splitTool');
		controller.pickBody(2);
		answer();
		assert.match(status(), /do not enclose/);
		assert.deepEqual([shown.error, ok.disabled], [false, true], 'one tool of several is no mistake');
		controller.pickTool({ kind: 'face', pick: { body: 3, face: 0 } });
		answer();
		controller.pickBody(4);
		answer();
		assert.deepEqual([status(), ok.disabled], ['Fills 1 of 1 cell.', false]);
		assert.deepEqual(controller.selection().map(pick => pick.body), [2, 3, 4]);

		// A plane through the middle leaves the choice to the user.
		controller.pickTool({ kind: 'plane', axis: 'YZ' });
		answer();
		assert.deepEqual([status(), shown.planes], ['Fills 1 of 1 cell.', ['YZ']], 'this one only touches the box');
		controller.pickTool({ kind: 'plane', axis: 'YZ' });
		answer();
		const tools = [...whole(2, 3, 4), saw(10)];
		(project.features as Feature[]).push(fill(5, { tools, cells: [cellsOf(built.steps, fill(5, { tools }))[1].pick] }));
		const saved = project.features.at(-1) as BoundaryFillFeature;
		workspace.tool = 'select';
		controller.sync();
		workspace.modelBuild.rolledBackFeatureId = 5;
		controller.begin(saved);
		assert.equal(controller.pickMode, 'fillCell');
		const cells = answer();
		assert.deepEqual([shown.bodies, shown.hidden, shown.filled, ok.disabled], [2, [2, 3, 4], [2], false]);
		const requests = sent.length;
		controller.pickCell(1);
		assert.deepEqual([shown.filled, status(), sent.length], [[1, 2], 'Fills 2 of 2 cells.', requests], 'a click needs no new preview');
		controller.pickCell(2);
		control('boundary-fill-settings').onsubmit({ preventDefault: () => {} });
		const updated = project.features.at(-1) as BoundaryFillFeature;
		assert.deepEqual([updated.id, updated.tools, updated.cells], [5, tools, [cells[0].pick]]);

		// Cells that the model no longer has ask for another choice.
		controller.begin(fill(5, { tools, cells: [saved.cells[0], { faces: ['9:gone'], point: [500, 0, 0] }] }));
		answer();
		assert.match(status(), /missing/);
		assert.ok(ok.disabled);
	});
});

test('Split takes a whole surface as its tool, and a surface to split', async () => {
	await ensureKernels();
	const { project, state } = await sheetBox(30, 20);
	project.features.push(post);
	const built = await build(project, state);
	await withPanel(built, project, ({ workspace, control, sent, shown, attach }) => {
		const controller = new SplitBodyController(workspace as never);
		attach(() => controller.syncSplitBody());
		controller.beginSplitBody();
		controller.pickBody(5);
		controller.splitEdit!.picking = 'tool';
		controller.pickTool({ kind: 'face', pick: { body: 2, face: 1 } });
		assert.deepEqual(sent.at(-1).step, { kind: 'split_body', id: 6, bodies: [5], tool: { kind: 'body', body: 2 }, extendTool: true });
		assert.equal(control('split-body-pick-tool').textContent, 'Body 2');
		assert.ok(control('split-body-extend-row').hidden);
		controller.pickBody(2);
		assert.match(shown.message, /is the splitting tool/);
		assert.deepEqual(controller.selection().map(pick => pick.body), [5, 2]);
		// The only face of a surface can run on past its ends.
		controller.pickTool({ kind: 'face', pick: { body: 3, face: 0 } });
		assert.equal(controller.splitEdit!.tool!.kind, 'face');
		// The tree gives a whole body, which is no longer one to split.
		controller.splitEdit!.picking = 'tool';
		controller.pickBody(5);
		assert.deepEqual([controller.splitEdit!.tool, controller.splitEdit!.bodies], [{ kind: 'body', body: 5 }, []]);
		controller.pickBody(2);
		assert.deepEqual(controller.splitEdit!.bodies, [2]);
	});
});
