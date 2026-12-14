import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 } from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { cellGridSummary } from '../frontend/src/cellGridController';
import { featureInputIds, resolveFeature } from '../frontend/src/featureParameters';
import { cellGridSettingsError, defaultCellGridSettings, randomCellGridSeed, type CellGridPreview, type ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { exportStl } from '../frontend/src/printExport';
import { bodyIdsBefore, cellGridCreatesBody, emptyProject, planDeletion, readProject, type CellGridFeature, type PrimitiveFeature, type Project } from '../frontend/src/project';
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

const plate: PrimitiveFeature = {
	kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
	point: [0, 0, 0], shape: { type: 'box', length: 100, width: 60, height: 3 }, operation: 'new', target: null,
};

function rectangleSketch(width: number, height: number) {
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => doc.addPoint({ x: x * width / 2, y: y * height / 2 }));
		corners.forEach((point, index) => doc.addLine(point.id, corners[(index + 1) % corners.length].id));
	});
	return sketchState(doc);
}

function gridFeature(extra: Partial<CellGridFeature> = {}): CellGridFeature {
	return {
		kind: 'cell_grid', id: 3, ...defaultCellGridSettings,
		sources: [{ kind: 'sketch', sketch: 2, region: { signature: 'line,line,line,line', area: 6000, center: [0, 0], index: 0 } }],
		targets: [1], ...extra,
	};
}

function plateProject(feature: CellGridFeature): Project {
	const project = emptyProject();
	project.sketches.push({ id: 2, name: 'Field', support: null, plane: { axis: 'XY', offset: 3 },
		snapshot: rectangleSketch(100, 60).snapshot, links: [], constructionEdges: [] });
	project.features.push(plate, feature);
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

function meshVolume(stl: ArrayBuffer): { volume: number; size: number[] } {
	const geometry = new STLLoader().parse(stl);
	try {
		geometry.computeBoundingBox();
		const positions = geometry.getAttribute('position');
		let volume = 0;
		const a = new Vector3(), b = new Vector3(), c = new Vector3();
		for (let i = 0; i < positions.count; i += 3) {
			a.fromBufferAttribute(positions, i);
			b.fromBufferAttribute(positions, i + 1);
			c.fromBufferAttribute(positions, i + 2);
			volume += a.dot(b.cross(c)) / 6;
		}
		return { volume, size: geometry.boundingBox!.getSize(new Vector3()).toArray() };
	} finally { geometry.dispose(); }
}

test('Cell Grid defaults are valid and bad settings are named', () => {
	assert.equal(cellGridSettingsError(defaultCellGridSettings), undefined);
	assert.deepEqual(
		{ shape: defaultCellGridSettings.shape, cellSize: defaultCellGridSettings.cellSize, web: defaultCellGridSettings.web,
			margin: defaultCellGridSettings.margin, angle: defaultCellGridSettings.angle, throughAll: defaultCellGridSettings.throughAll },
		{ shape: 'hexagon', cellSize: 6, web: 1.5, margin: 2, angle: 0, throughAll: true },
	);
	assert.match(cellGridSettingsError({ ...defaultCellGridSettings, cellSize: 0 }) ?? '', /cell size/i);
	assert.match(cellGridSettingsError({ ...defaultCellGridSettings, web: 0 }) ?? '', /web/i);
	assert.match(cellGridSettingsError({ ...defaultCellGridSettings, margin: -1 }) ?? '', /margin/i);
	assert.equal(cellGridSettingsError({ ...defaultCellGridSettings, depth: 0 }), undefined, 'depth only counts without Through all');
	assert.match(cellGridSettingsError({ ...defaultCellGridSettings, throughAll: false, depth: 0 }) ?? '', /depth/i);
	const feature = gridFeature();
	const preview: CellGridPreview = { count: 12, openArea: 30, fieldArea: 100, outlines: [], large: false, targets: [1] };
	assert.equal(cellGridSummary(preview, new Intl.NumberFormat('en-US')), '12 cells · 30% open');
});

test('Cell Grid features resolve expressions and round-trip through a project file', async () => {
	await ensureKernels();
	assert.deepEqual(featureInputIds(gridFeature()), ['cell-grid-corner', 'cell-grid-size', 'cell-grid-web', 'cell-grid-margin', 'cell-grid-angle']);
	assert.ok(featureInputIds(gridFeature({ throughAll: false })).includes('cell-grid-depth'));
	const feature = gridFeature({ shape: 'circle', angle: 15, expressions: { 'cell-grid-size': 'cell' } });
	const project = plateProject(feature);
	const resolved = resolveFeature(feature, new Map([['cell', 9]]));
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind === 'cell_grid' && resolved.feature.cellSize, 9);

	const reread = readProject(JSON.stringify(project));
	assert.deepEqual(JSON.parse(JSON.stringify(reread.features[1])), feature);
	const saved = await readProjectFile(await writeProjectFile(project), async () => assert.fail('No imported solids'));
	assert.deepEqual(JSON.parse(JSON.stringify(saved.features[1])), feature);
	assert.deepEqual([...planDeletion(saved, { kind: 'sketch', id: 2 }, new Map())!.features], [3]);
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, shape: 'star' }] })));
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, clip: 'snap' }] })));
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, mode: 'raised', throughAll: false, targets: [1, 1] }] })));
});

test('Cell Grid checks shapes, rounded corners, clipping and raised cells', () => {
	const settings = { ...defaultCellGridSettings };
	assert.deepEqual([settings.sides, settings.cornerRadius, settings.keepOutClip], [8, 0, 'same']);
	assert.equal(cellGridSettingsError({ ...settings, shape: 'triangle' }), undefined);
	assert.equal(cellGridSettingsError({ ...settings, shape: 'polygon', sides: 12, clip: 'free', keepOutClip: 'whole' }), undefined);
	assert.match(cellGridSettingsError({ ...settings, shape: 'polygon', sides: 2 }) ?? '', /3 to 24 sides/);
	assert.match(cellGridSettingsError({ ...settings, shape: 'polygon', sides: 25 }) ?? '', /3 to 24 sides/);
	assert.match(cellGridSettingsError({ ...settings, shape: 'polygon', sides: 6.5 }) ?? '', /sides/);
	assert.equal(cellGridSettingsError({ ...settings, sides: 2 }), undefined, 'sides only count for polygons');
	// A 6 mm hexagon's flats are 3 mm from its centre; a 6 mm triangle's sides √3 mm.
	assert.equal(cellGridSettingsError({ ...settings, cornerRadius: 2.9 }), undefined);
	assert.match(cellGridSettingsError({ ...settings, cornerRadius: 3 }) ?? '', /under 3 mm/);
	assert.match(cellGridSettingsError({ ...settings, shape: 'triangle', cornerRadius: 1.8 }) ?? '', /under 1\.732 mm/);
	assert.equal(cellGridSettingsError({ ...settings, shape: 'circle', cornerRadius: 9 }), undefined, 'circles have no corners');
	assert.match(cellGridSettingsError({ ...settings, cornerRadius: -1 }) ?? '', /negative/);
	assert.match(cellGridSettingsError({ ...settings, mode: 'raised' }) ?? '', /Through all/);
	assert.equal(cellGridSettingsError({ ...settings, mode: 'raised', throughAll: false }), undefined);

	assert.deepEqual(featureInputIds(gridFeature({ shape: 'polygon' })).slice(0, 2), ['cell-grid-sides', 'cell-grid-corner']);
	assert.deepEqual(featureInputIds(gridFeature({ shape: 'circle' }))[0], 'cell-grid-size');

	// Projects saved before these settings read them as their defaults.
	const project = plateProject(gridFeature());
	const old = JSON.parse(JSON.stringify(project));
	for (const key of ['sides', 'cornerRadius', 'keepOutClip']) delete old.features[1][key];
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(old)).features[1])), gridFeature());

	// Raised cells on no chosen body make a body of their own, under the feature's id.
	const raised = plateProject(gridFeature({ mode: 'raised', throughAll: false, depth: 2, targets: [] }));
	assert.deepEqual(bodyIdsBefore(raised, 2, new Map()), [1, 3]);
	assert.ok(cellGridCreatesBody(raised.features[1]));
	assert.ok(!cellGridCreatesBody(gridFeature({ mode: 'raised', throughAll: false })));
	assert.ok(!cellGridCreatesBody(gridFeature({ targets: [] })));
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(raised)).features[1])), raised.features[1]);
});

async function buildVolumes(project: Project): Promise<{ preview: CellGridPreview; volumes: Map<number, number>; elapsed: number }> {
	const { steps, blocked } = await plan(project);
	assert.equal(blocked.size, 0);
	const step = steps[1];
	assert.ok(step.kind === 'cell_grid');
	const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
	let preview: CellGridPreview;
	try { preview = JSON.parse(base.preview_cell_grid(JSON.stringify(step))); } finally { base.free(); }
	const started = performance.now();
	const part = rebuild_part(JSON.stringify(steps));
	const elapsed = performance.now() - started;
	const volumes = new Map<number, number>();
	try {
		assert.equal(part.failure(), undefined);
		for (const id of Array.from(part.body_ids(), Number)) {
			const mesh = part.print_mesh(BigInt(id));
			try { volumes.set(id, meshVolume(exportStl([{ name: 'Body', positions: mesh.positions(), indices: mesh.indices() }])).volume); }
			finally { mesh.free(); }
		}
	} finally { part.free(); }
	return { preview, volumes, elapsed };
}

test('Cell Grid cuts triangles, rounded polygons and freely clipped cells', async () => {
	await ensureKernels();
	for (const extra of [
		{ shape: 'triangle' as const },
		{ shape: 'polygon' as const, sides: 8, cornerRadius: 1 },
		{ shape: 'square' as const, clip: 'free' as const, angle: 20 },
	]) {
		const { preview, volumes, elapsed } = await buildVolumes(plateProject(gridFeature(extra)));
		assert.ok(preview.count > 40, `${JSON.stringify(extra)}: ${preview.count}`);
		assert.equal(preview.outlines.length, preview.count);
		const expected = 100 * 60 * 3 - preview.openArea * 3;
		// Rounded corners are meshed as chords, which leave a little more material.
		const slack = 'cornerRadius' in extra ? 30 : 0.5;
		assert.ok(Math.abs(volumes.get(1)! - expected) < slack, `${JSON.stringify(extra)}: ${volumes.get(1)} vs ${expected}`);
		console.log(`cell grid ${JSON.stringify(extra)}: ${preview.count} cells, wasm rebuild ${elapsed.toFixed(0)} ms`);
	}
});

test('Cell Grid Voronoi cells match the native build and repeat with their seed', async () => {
	await ensureKernels();
	const settings = { ...defaultCellGridSettings, shape: 'voronoi' as const };
	assert.equal(cellGridSettingsError(settings), undefined);
	assert.match(cellGridSettingsError({ ...settings, irregularity: 1.2 }) ?? '', /Irregularity/);
	assert.match(cellGridSettingsError({ ...settings, seed: 1.5 }) ?? '', /Seed/);
	assert.match(cellGridSettingsError({ ...settings, seed: -1 }) ?? '', /Seed/);
	assert.match(cellGridSettingsError({ ...settings, cornerRadius: 2.25 }) ?? '', /under 2\.25 mm/);
	assert.equal(cellGridSettingsError({ ...settings, cornerRadius: 2.2 }), undefined);
	assert.deepEqual(featureInputIds(gridFeature({ shape: 'voronoi' })).slice(0, 3), ['cell-grid-seed', 'cell-grid-irregularity', 'cell-grid-corner']);
	const seed = randomCellGridSeed();
	assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);

	const preview = async (extra: Partial<CellGridFeature>) => {
		const { steps } = await plan(plateProject(gridFeature({ shape: 'voronoi', ...extra })));
		const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
		try { return JSON.parse(base.preview_cell_grid(JSON.stringify(steps[1]))) as CellGridPreview; } finally { base.free(); }
	};
	// The same layout the native planner gives the plate (src/timeline.rs, cell_grid_cuts_and_raises_voronoi_cells).
	const defaults = await preview({});
	assert.equal(defaults.count, 149);
	assert.ok(Math.abs(defaults.openArea - 2503.203445366) < 1e-6, `${defaults.openArea}`);
	assert.deepEqual((await preview({})).outlines, defaults.outlines);
	assert.notDeepEqual((await preview({ seed: 1 })).outlines, defaults.outlines);

	// Projects saved before Voronoi read the new settings as their defaults.
	const project = plateProject(gridFeature({ shape: 'voronoi', seed: 42, irregularity: 0.3 }));
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(project)).features[1])), project.features[1]);
	const old = JSON.parse(JSON.stringify(plateProject(gridFeature())));
	for (const key of ['seed', 'irregularity']) delete old.features[1][key];
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(old)).features[1])), gridFeature());

	const { volumes, elapsed } = await buildVolumes(plateProject(gridFeature({ shape: 'voronoi' })));
	const expected = 100 * 60 * 3 - defaults.openArea * 3;
	assert.ok(Math.abs(volumes.get(1)! - expected) < 0.5, `${volumes.get(1)} vs ${expected}`);
	console.log(`cell grid voronoi: ${defaults.count} cells, wasm rebuild ${elapsed.toFixed(0)} ms`);
});

test('Cell Grid raises cells onto the plate they stand on', async () => {
	await ensureKernels();
	const project = plateProject(gridFeature({ mode: 'raised', throughAll: false, depth: 2, targets: [] }));
	const { steps } = await plan(project);
	const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
	try {
		const auto: CellGridPreview = JSON.parse(base.preview_cell_grid(JSON.stringify(steps[1])));
		assert.deepEqual(auto.targets, [1], 'the preview finds the plate the cells stand on');
	} finally { base.free(); }
	const { preview, volumes, elapsed } = await buildVolumes(plateProject(gridFeature({ mode: 'raised', throughAll: false, depth: 2, targets: [1] })));
	assert.deepEqual([...volumes.keys()], [1]);
	const expected = 100 * 60 * 3 + preview.openArea * 2;
	assert.ok(Math.abs(volumes.get(1)! - expected) < 0.5, `${volumes.get(1)} vs ${expected}`);
	console.log(`cell grid raised: ${preview.count} cells, wasm rebuild ${elapsed.toFixed(0)} ms`);
});

test('Cell Grid plans a step from its sketch and cuts a 100×60×3 plate', async () => {
	await ensureKernels();
	const { steps, blocked } = await plan(plateProject(gridFeature()));
	assert.equal(blocked.size, 0);
	assert.deepEqual(steps.map(step => step.kind), ['primitive', 'cell_grid']);
	const step = steps[1];
	assert.ok(step.kind === 'cell_grid');
	assert.equal(step.profiles.length, 1);
	assert.deepEqual(step.targets, [1]);
	assert.deepEqual(step.plane?.origin, [0, 0, 3]);

	const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
	let preview: CellGridPreview;
	try {
		preview = JSON.parse(base.preview_cell_grid(JSON.stringify({ ...step, targets: [] })));
	} finally { base.free(); }
	assert.ok(preview.count > 50, `expected a full honeycomb, got ${preview.count}`);
	assert.deepEqual(preview.targets, [1]);
	assert.equal(preview.outlines.length, preview.count);
	assert.ok(preview.outlines.every(outline => outline.every(point => Math.abs(point[2] - 3) < 1e-9)));

	const started = performance.now();
	const part = rebuild_part(JSON.stringify(steps));
	const elapsed = performance.now() - started;
	try {
		assert.equal(part.failure(), undefined);
		assert.deepEqual(Array.from(part.body_ids(), Number), [1]);
		const mesh = part.print_mesh(1n);
		let stl: ArrayBuffer;
		try { stl = exportStl([{ name: 'Plate', positions: mesh.positions(), indices: mesh.indices() }]); }
		finally { mesh.free(); }
		const { volume, size } = meshVolume(stl);
		assert.deepEqual(size.map(value => Math.round(value * 1e6) / 1e6), [100, 60, 3]);
		const expected = 100 * 60 * 3 - preview.openArea * 3;
		assert.ok(Math.abs(volume - expected) < 0.5, `volume ${volume} vs ${expected}`);
	} finally { part.free(); }
	console.log(`cell grid: ${preview.count} cells, wasm rebuild ${elapsed.toFixed(0)} ms`);
});

test('Cell Grid blocks a feature whose sketch profile is gone', async () => {
	await ensureKernels();
	const project = plateProject(gridFeature());
	project.sketches[0].snapshot = new SketchDocument().takeSnapshot();
	const { steps, blocked, incomplete } = await plan(project);
	assert.deepEqual(steps.map(step => step.kind), ['primitive']);
	assert.ok(blocked.get(3) ?? incomplete, 'the grid reports its missing profile');
});
