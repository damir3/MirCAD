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
import { cellGridBuildSeconds, cellGridDefaultPitches, cellGridPicksCell, cellGridProfileSize, largeGridWarning, cellGridSourcesLabel, cellGridSummary } from '../frontend/src/cellGridController';
import {
	builtInCellGridPresets, cellGridPresetList, cellGridPresetNamed, cellGridPresetOf, cellGridPresetStorageKey, cellGridPresetValues,
	deleteCellGridPreset, emptyCellGridPresetStore, loadCellGridPresets, readCellGridPresetStore, restoreCellGridPresets, saveCellGridPreset,
	storeCellGridPresets, type BuiltInCellGridPresetId,
} from '../frontend/src/cellGridPresets';
import { featureInputIds, resolveFeature } from '../frontend/src/featureParameters';
import { cellGridSettingsError, defaultCellGridSettings, randomCellGridSeed, type CellGridPreview, type FaceKey, type FaceProjection, type ModelStep } from '../frontend/src/modelProtocol';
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

/** A face's projection from the wasm kernel, as the model worker gives it. */
async function projectFace(face: FaceKey, steps: readonly ModelStep[]): Promise<FaceProjection> {
	const part = rebuild_part(JSON.stringify(steps));
	try { return JSON.parse(part.projection(JSON.stringify(face))) as FaceProjection; } finally { part.free(); }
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
		solveProjection: unexpected, projectFace, pointSource: unexpected, bodyIds: unexpected,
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
	const preview: CellGridPreview = { count: 12, openArea: 30, fieldArea: 100, outlines: [], outlineCells: [], outlineSuppressed: [],
		anchor: [0, 0, 0], large: false, cost: 0, targets: [1] };
	assert.equal(cellGridSummary(preview, new Intl.NumberFormat('en-US')), '12 cells · 30% open');
	const square: [number, number, number][] = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]];
	const dimmed = { ...preview, outlines: [square, square, square], outlineCells: [[0, 0, 0], [2, 1, 1], [2, 1, 1]] as [number, number, number][],
		outlineSuppressed: [false, true, true] };
	assert.equal(cellGridSummary(dimmed, new Intl.NumberFormat('en-US')), '12 cells · 30% open · 1 suppressed');
	assert.equal(cellGridSettingsError({ ...defaultCellGridSettings, clip: 'snap', snapInset: 2 }), undefined);
	assert.match(cellGridSettingsError({ ...defaultCellGridSettings, clip: 'snap', snapInset: 1.5 }) ?? '', /snap inset/i);
	assert.match(cellGridSettingsError({ ...defaultCellGridSettings, snapInset: -1 }) ?? '', /snap inset/i);
	assert.match(cellGridSettingsError({ ...defaultCellGridSettings, shape: 'voronoi', keepOutClip: 'snap' }) ?? '', /not available for Voronoi/);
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
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, clip: 'snip' }] })));
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, suppressedCells: [[1, 2]] }] })));
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, clip: 'snap', snapInset: -1 }] })));
	// Projects saved before Snap and suppressed cells read with the defaults.
	const { snapInset: _inset, suppressedCells: _cells, ...older } = feature;
	const reopened = readProject(JSON.stringify({ ...project, features: [plate, older] })).features[1];
	assert.ok(reopened.kind === 'cell_grid' && reopened.snapInset === 0 && reopened.suppressedCells.length === 0);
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
	// The same layout the native planner gives the plate (src/timeline/tests/cells.rs, cell_grid_cuts_and_raises_voronoi_cells).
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

test('Cell Grid snaps edges to the grid, anchors at a sketch point and suppresses cells', async () => {
	await ensureKernels();
	// Snap: the plate's long edges run along the hexagons' rows and move onto the grid.
	const built = async (extra: Partial<CellGridFeature>) => {
		const result = await buildVolumes(plateProject(gridFeature(extra)));
		const expected = 100 * 60 * 3 - result.preview.openArea * 3;
		assert.ok(Math.abs(result.volumes.get(1)! - expected) < 0.5, `${JSON.stringify(extra)}: ${result.volumes.get(1)} vs ${expected}`);
		console.log(`cell grid ${JSON.stringify(extra)}: ${result.preview.count} cells, wasm rebuild ${result.elapsed.toFixed(0)} ms`);
		return result.preview;
	};
	const free = await built({ clip: 'free' });
	const snap = await built({ clip: 'snap' });
	const inset = await built({ clip: 'snap', snapInset: 1 });
	assert.ok(snap.count < free.count && inset.count < snap.count, `${free.count} ${snap.count} ${inset.count}`);

	// Anchor: node (0, 0) of the lattice sits on the sketch's corner point, and follows it.
	const withPoint = (feature: CellGridFeature) => {
		const project = plateProject(feature);
		const doc = new SketchDocument();
		doc.restoreSnapshot(project.sketches[0].snapshot as never);
		const point = doc.addPoint({ x: -21.5, y: 7.25 });
		project.sketches[0].snapshot = sketchState(doc).snapshot;
		return { project, point };
	};
	const { point: corner } = withPoint(gridFeature());
	const anchorReference = { kind: 'sketchPoint' as const, id: 2, sample: JSON.stringify(['point', corner.id]) };
	const anchored = gridFeature({ anchorReference, anchorPoint: [0, 0, 3] });
	const { steps, blocked, incomplete } = await plan(withPoint(anchored).project);
	assert.equal(blocked.size, 0, `${[...blocked.values()]} ${incomplete}`);
	const step = steps[1];
	assert.ok(step.kind === 'cell_grid' && step.anchor);
	// The planner places it from the sketch, not from the point saved with the feature.
	assert.deepEqual(step.anchor.map(value => Math.abs(Math.round(value * 1e6) / 1e6)), [21.5, 7.25]);
	const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
	let centred: CellGridPreview, moved: CellGridPreview;
	try {
		const { anchor: _anchor, ...plain } = step;
		centred = JSON.parse(base.preview_cell_grid(JSON.stringify(plain)));
		moved = JSON.parse(base.preview_cell_grid(JSON.stringify(step)));
	} finally { base.free(); }
	assert.deepEqual(centred.anchor.map(Math.round), [0, 0, 3]);
	assert.deepEqual(moved.anchor.map(value => Math.round(value * 1e6) / 1e6), [step.anchor[0], step.anchor[1], 3].map(value => Math.round(value * 1e6) / 1e6));
	assert.notDeepEqual(moved.outlines[0], centred.outlines[0]);
	// A cell sits centred on the anchor.
	const centredOn = (preview: CellGridPreview) => preview.outlines.some(outline => {
		const [x, y] = [0, 1].map(axis => outline.reduce((sum, point) => sum + point[axis], 0) / outline.length);
		return Math.hypot(x - preview.anchor[0], y - preview.anchor[1]) < 1e-6;
	});
	assert.ok(centredOn(centred) && centredOn(moved));
	const reread = readProject(JSON.stringify(withPoint(anchored).project)).features[1];
	assert.deepEqual(JSON.parse(JSON.stringify(reread)), anchored);

	// Suppression: the chosen cells leave the grid and stay out through a save, a missing cell
	// is ignored.
	const keys = centred.outlineCells.filter((_, i) => i % 9 === 4).slice(0, 3);
	const suppressedCells = [...keys, [999, 999, 0] as [number, number, number]];
	const fewer = await built({ suppressedCells });
	const all = await built({});
	assert.equal(fewer.count, all.count - keys.length);
	assert.equal(fewer.outlineSuppressed.filter(Boolean).length, keys.length);
	assert.ok(Math.abs(all.openArea - fewer.openArea - keys.length * all.openArea / all.count) < 1e-6);
	const saved = await readProjectFile(await writeProjectFile(plateProject(gridFeature({ suppressedCells }))), async () => assert.fail('No imported solids'));
	assert.deepEqual(saved.features[1].kind === 'cell_grid' && saved.features[1].suppressedCells, suppressedCells);
	// A different web moves no node: the same cells stay suppressed.
	const thinner = await built({ suppressedCells, web: 1.2 });
	assert.equal(thinner.outlineSuppressed.filter(Boolean).length, keys.length);
});

test('Cell Grid takes a planar body face as its field, round-trips it and cuts into the body', async () => {
	await ensureKernels();
	const top: FaceKey = { feature: 1, role: 'end' };
	const feature = gridFeature({ sources: [{ kind: 'face', face: top }], targets: [], clip: 'free' });
	const project = plateProject(feature);
	const { steps, blocked } = await plan(project);
	assert.equal(blocked.size, 0);
	const step = steps[1];
	assert.ok(step.kind === 'cell_grid');
	assert.deepEqual(step.faces, [top]);
	assert.deepEqual(step.support, top);
	assert.equal(step.profiles.length, 0);

	// The face is saved as a reference, and reads back.
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(project)).features[1])), feature);
	const saved = await readProjectFile(await writeProjectFile(project), async () => assert.fail('No imported solids'));
	assert.deepEqual(JSON.parse(JSON.stringify(saved.features[1])), feature);
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, sources: [{ kind: 'face', face: { feature: 9, role: 'end' } }] }] })));
	// Deleting the plate takes the grid on its face with it.
	assert.ok(planDeletion(saved, { kind: 'feature', id: 1 }, new Map())!.features.has(3));

	const { preview, volumes } = await buildVolumes(project);
	assert.deepEqual(preview.targets, [1], 'the face\'s body is the one cut');
	assert.ok(Math.abs(preview.fieldArea - 6000) < 1e-6, `${preview.fieldArea}`);
	assert.ok(preview.outlines.every(outline => outline.every(point => Math.abs(point[2] - 3) < 1e-9)));
	const expected = 100 * 60 * 3 - preview.openArea * 3;
	assert.ok(Math.abs(volumes.get(1)! - expected) < 0.5, `${volumes.get(1)} vs ${expected}`);
	// Not through all, against the face's normal: into the plate.
	const into = await buildVolumes(plateProject(gridFeature({ sources: [{ kind: 'face', face: top }], targets: [], clip: 'free', throughAll: false, direction: 'reverse', depth: 1 })));
	assert.ok(Math.abs(into.volumes.get(1)! - (100 * 60 * 3 - into.preview.openArea)) < 0.5);
	assert.equal(cellGridSourcesLabel(0, 1), '1 face');
	assert.equal(cellGridSourcesLabel(2, 1), '2 profiles, 1 face');
});

test('Cell Grid repeats a sketch profile as its cell, follows edits to it and round-trips', async () => {
	await ensureKernels();
	const cellSource = { kind: 'sketch' as const, sketch: 4, region: { signature: 'line,line,line,line', area: 12, center: [0, 0] as [number, number], index: 0 } };
	const feature = gridFeature({
		shape: 'sketch', cellSource, pitchX: 7, pitchY: 3, stagger: 0.5, web: 1, clip: 'free', targets: [1],
	});
	const project = plateProject(feature);
	// The cell drawn in a sketch of its own, on another plane: only its own coordinates count.
	project.sketches.push({ id: 4, name: 'Brick', support: null, plane: { axis: 'XZ', offset: 40 },
		snapshot: rectangleSketch(6, 2).snapshot, links: [], constructionEdges: [] });
	const { steps, blocked } = await plan(project);
	assert.equal(blocked.size, 0);
	const step = steps[1];
	assert.ok(step.kind === 'cell_grid' && step.cellProfile);
	assert.equal(step.cellProfile.outer.segs.length, 4);
	assert.deepEqual([step.pitchX, step.pitchY, step.stagger, step.flip], [7, 3, 0.5, false]);

	const { preview, volumes, elapsed } = await buildVolumes(project);
	assert.ok(preview.count > 100, `${preview.count}`);
	const expected = 100 * 60 * 3 - preview.openArea * 3;
	assert.ok(Math.abs(volumes.get(1)! - expected) < 0.5, `${volumes.get(1)} vs ${expected}`);
	console.log(`cell grid sketch bricks: ${preview.count} cells, wasm rebuild ${elapsed.toFixed(0)} ms`);

	// Saved with its cell reference; deleting the cell's sketch takes the grid with it.
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(project)).features[1])), feature);
	const saved = await readProjectFile(await writeProjectFile(project), async () => assert.fail('No imported solids'));
	assert.deepEqual(JSON.parse(JSON.stringify(saved.features[1])), feature);
	assert.ok(planDeletion(saved, { kind: 'sketch', id: 4 }, new Map())!.features.has(3));
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [plate, { ...feature, cellSource: { ...cellSource, sketch: 9 } }] })));
	// Projects saved before sketch cells read with the defaults.
	const { pitchX: _x, pitchY: _y, stagger: _s, cellAngle: _a, flip: _f, cellSource: _c, ...older } = gridFeature();
	const reopened = readProject(JSON.stringify({ ...project, features: [plate, older] })).features[1];
	assert.ok(reopened.kind === 'cell_grid' && reopened.pitchX === defaultCellGridSettings.pitchX && reopened.flip === false && !reopened.cellSource);

	// Editing the cell's sketch changes every cell.
	const narrower = structuredClone(project);
	narrower.sketches[1].snapshot = rectangleSketch(5, 2).snapshot;
	const cell = narrower.features[1];
	assert.ok(cell.kind === 'cell_grid' && cell.cellSource?.region);
	cell.cellSource.region.area = 10;
	const changed = await buildVolumes(narrower);
	assert.ok(Math.abs(changed.preview.openArea / changed.preview.count - 10) < 1 && changed.preview.openArea < preview.openArea,
		`${changed.preview.openArea} / ${changed.preview.count}`);

	// Without its cell profile, or with too tight a pitch, the grid says why.
	const missing = await plan(plateProject(gridFeature({ shape: 'sketch', web: 1 })));
	assert.match(missing.blocked.get(3) ?? missing.incomplete ?? '', /sketch profile of a cell/);
	const tight = structuredClone(project);
	const tightFeature = tight.features[1];
	assert.ok(tightFeature.kind === 'cell_grid');
	tightFeature.pitchX = 6.5;
	const tightSteps = (await plan(tight)).steps;
	const base = rebuild_part(JSON.stringify(tightSteps.slice(0, 1)));
	try { assert.throws(() => base.preview_cell_grid(JSON.stringify(tightSteps[1])), /closer than the web/); } finally { base.free(); }
	assert.equal(cellGridSettingsError({ ...defaultCellGridSettings, shape: 'sketch', clip: 'snap' }), 'Snap clipping is not available for sketch cells: choose Whole or Free.');
	assert.deepEqual(cellGridProfileSize(step.cellProfile), [6, 2]);
});

test('Cell Grid starts a sketch cell at pitches that keep the web, however its size rounds', async () => {
	await ensureKernels();
	// The regular pentagon of a user's project: its extent plus the web, rounded to the
	// nearest thousandth, put neighbours just closer than the web and the grid refused it.
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		const corners = [0, 1, 2, 3, 4].map(k => {
			const t = Math.PI / 2 + k * 2 * Math.PI / 5;
			return doc.addPoint({ x: Math.cos(t) * 1.2360679774997896, y: Math.sin(t) * 1.2360679774997896 });
		});
		corners.forEach((point, index) => doc.addLine(point.id, corners[(index + 1) % corners.length].id));
	});
	const cellSource = { kind: 'sketch' as const, sketch: 4, region: { signature: 'line,line,line,line,line', area: 3.63, center: [0, 0] as [number, number], index: 0 } };
	const project = plateProject(gridFeature({ shape: 'sketch', cellSource, web: 0.5, clip: 'free', targets: [1] }));
	project.sketches.push({ id: 4, name: 'Sketch 2', support: null, plane: { axis: 'XY', offset: 0 },
		snapshot: sketchState(doc).snapshot, links: [], constructionEdges: [] });
	const { steps } = await plan(project);
	const step = steps[1];
	assert.ok(step.kind === 'cell_grid' && step.cellProfile);
	const [width, height] = cellGridProfileSize(step.cellProfile);
	const [pitchX, pitchY] = cellGridDefaultPitches(width, height, 0.5);
	assert.deepEqual([pitchX, pitchY], [2.852, 2.737]);
	const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
	try {
		const preview: CellGridPreview = JSON.parse(base.preview_cell_grid(JSON.stringify({ ...step, pitchX, pitchY })));
		assert.ok(preview.count > 500, `${preview.count}`);
		const rounded = (value: number) => Math.round(value * 1000) / 1000;
		assert.throws(() => base.preview_cell_grid(JSON.stringify({ ...step, pitchX: rounded(width + 0.5), pitchY: rounded(height + 0.5) })),
			/closer than the web/);
	} finally { base.free(); }
});

test('Cell Grid takes a sketch profile off the field plane as the cell, wherever its sketch lies', () => {
	// A user's project: the field is the top of a 10×10×2 box, the cell sketch lies on XY at 0.
	const top = { origin: [0, 0, 2], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } as const;
	const xy = { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } as const;
	const front = { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 0, 1] } as const;
	// Clicked without the Cell Profile picker on, it was refused as off the field's plane.
	assert.equal(cellGridPicksCell(false, 'sketch', top, xy), true);
	assert.equal(cellGridPicksCell(false, 'sketch', top, front), true);
	// On the field's plane, or before any field, it adds to the field.
	assert.equal(cellGridPicksCell(false, 'sketch', top, top), false);
	assert.equal(cellGridPicksCell(false, 'sketch', undefined, xy), false);
	// Other shapes have no sketch cell; with the picker on, every profile is the cell.
	assert.equal(cellGridPicksCell(false, 'hexagon', top, xy), false);
	assert.equal(cellGridPicksCell(true, 'sketch', top, top), true);
});

test('Cell Grid presets set only the cells, turn Custom when edited and survive saving', async () => {
	await ensureKernels();
	// Old projects, and the defaults, match no preset: they show Custom.
	assert.equal(cellGridPresetOf(defaultCellGridSettings), undefined);
	for (const id of Object.keys(builtInCellGridPresets) as BuiltInCellGridPresetId[]) {
		const { values } = builtInCellGridPresets[id];
		for (const key of ['mode', 'suppressedCells', 'depth', 'throughAll', 'direction', 'seed', 'pitchX'] as const) assert.ok(!(key in values), `${id} sets ${key}`);
		// Applied over a raised grid with cells left out, it keeps both.
		const settings = { ...defaultCellGridSettings, mode: 'raised' as const, throughAll: false, suppressedCells: [[1, 2, 0]] as [number, number, number][], ...values };
		assert.equal(cellGridPresetOf(settings)?.id, id);
		assert.equal(cellGridSettingsError(settings), undefined, id);
		assert.equal(cellGridPresetOf({ ...settings, web: settings.web + 0.1 }), undefined, `${id}: edited web`);
		assert.equal(cellGridPresetOf({ ...settings, shape: settings.shape === 'square' ? 'hexagon' : 'square' }), undefined, `${id}: edited shape`);
		assert.equal(cellGridPresetOf({ ...settings, seed: 7, depth: 9, mode: 'cut' })?.id, id, `${id}: what it does not set`);

		// Saved and opened, the grid is still the preset's; each one cuts the plate.
		const feature = gridFeature({ ...values, targets: [1] });
		const reopened = readProject(JSON.stringify(plateProject(feature))).features[1];
		assert.ok(reopened.kind === 'cell_grid');
		assert.equal(cellGridPresetOf(reopened)?.id, id);
		const { preview, volumes } = await buildVolumes(plateProject(feature));
		assert.ok(preview.count > 20, `${id}: ${preview.count}`);
		const expected = 100 * 60 * 3 - preview.openArea * 3;
		assert.ok(Math.abs(volumes.get(1)! - expected) < 0.01 * expected, `${id}: ${volumes.get(1)} vs ${expected}`);
		console.log(`cell grid preset ${id}: ${preview.count} cells, ${(100 * preview.openArea / preview.fieldArea).toFixed(0)}% open`);
	}
});

test('Cell Grid load in WebAssembly near 500, 1000 and the 2000-cell limit', { skip: !process.env.CELL_GRID_LOAD && 'set CELL_GRID_LOAD=1' }, async () => {
	await ensureKernels();
	const counts = (process.env.CELL_GRID_LOAD ?? '').split(',').map(Number).filter(n => n > 1);
	const project = (shape: 'hexagon' | 'voronoi', clip: 'whole' | 'free', scale: number) => {
		const [w, h] = [100 * scale, 60 * scale];
		const result = emptyProject();
		result.sketches.push({ id: 2, name: 'Field', support: null, plane: { axis: 'XY', offset: 3 },
			snapshot: rectangleSketch(w, h).snapshot, links: [], constructionEdges: [] });
		result.features.push({ ...plate, shape: { type: 'box', length: w, width: h, height: 3 } },
			gridFeature({ shape, clip, cellSize: 6, web: 1.5, margin: 2, targets: [1],
				sources: [{ kind: 'sketch', sketch: 2, region: { signature: 'line,line,line,line', area: w * h, center: [0, 0], index: 0 } }] }));
		return result;
	};
	for (const [shape, clip] of [['hexagon', 'whole'], ['voronoi', 'free']] as const) {
		for (const n of counts.length ? counts : [500, 1000, 1950]) {
			let scale = Math.sqrt(n / 120);
			let steps: ModelStep[] = [];
			let base = rebuild_part('[]');
			let preview: CellGridPreview | undefined;
			let previewMs = 0;
			for (let round = 0; round < 6; round++) {
				steps = (await plan(project(shape, clip, scale))).steps;
				base.free();
				base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
				const started = performance.now();
				try {
					preview = JSON.parse(base.preview_cell_grid(JSON.stringify(steps[1]))) as CellGridPreview;
				} catch {
					// Past the limit the plan is refused: come back under it.
					scale *= 0.99;
					continue;
				}
				previewMs = performance.now() - started;
				scale *= Math.sqrt(n / preview.count);
			}
			base.free();
			const started = performance.now();
			const part = rebuild_part(JSON.stringify(steps));
			const buildMs = performance.now() - started;
			try {
				assert.equal(part.failure(), undefined);
				const meshStarted = performance.now();
				const mesh = part.print_mesh(1n);
				const meshMs = performance.now() - meshStarted;
				mesh.free();
				console.log(`wasm ${shape} ${clip}: ${preview!.count} cells, plan+preview ${previewMs.toFixed(0)} ms, build ${buildMs.toFixed(0)} ms, mesh ${meshMs.toFixed(0)} ms, large ${preview!.large}`);
			} finally { part.free(); }
		}
	}
});

test('Cell Grid estimates the build time of large grids and refuses over 2000 cells', async () => {
	// About 70 s at 1000 plain cells in the browser, growing as the count to the power 2.1.
	assert.ok(Math.abs(cellGridBuildSeconds(1000) - 70) < 1e-9);
	assert.ok(Math.abs(cellGridBuildSeconds(2000) / cellGridBuildSeconds(1000) - 2 ** 2.1) < 1e-9);
	// Rounded cells weigh four each: four times as long.
	assert.ok(Math.abs(cellGridBuildSeconds(500, 2000) - 4 * cellGridBuildSeconds(500)) < 1e-9);
	assert.equal(cellGridBuildSeconds(0), 0);
	assert.equal(largeGridWarning(301), 'Large grid: a few seconds to build.');
	assert.equal(largeGridWarning(500), 'Large grid: about 15 s to build.');
	assert.equal(largeGridWarning(1000), 'Large grid: about 70 s to build.');
	assert.equal(largeGridWarning(1200), 'Large grid: about 2 min to build.');
	assert.equal(largeGridWarning(2000), 'Large grid: about 5 min to build.');
	assert.equal(largeGridWarning(400, 1600), 'Large grid: about 40 s to build.');

	// The kernel says the same through the preview, and refuses a grid over the limit.
	await ensureKernels();
	const { steps } = await plan(plateProject(gridFeature({ cellSize: 2, web: 0.5, margin: 1 })));
	const base = rebuild_part(JSON.stringify(steps.slice(0, 1)));
	try {
		const preview: CellGridPreview = JSON.parse(base.preview_cell_grid(JSON.stringify(steps[1])));
		assert.ok(preview.count > 300 && preview.count <= 2000 && preview.large && preview.cost === preview.count, `${preview.count} ${preview.cost}`);
		const rounded: CellGridPreview = JSON.parse(base.preview_cell_grid(JSON.stringify({ ...steps[1], cornerRadius: 0.3 })));
		assert.equal(rounded.cost, 4 * rounded.count);
		const over = { ...steps[1], cellSize: 1.2, web: 0.4 };
		assert.throws(() => base.preview_cell_grid(JSON.stringify(over)), /over 2000 cells/);
	} finally { base.free(); }
});

test('Cell Grid presets of your own are saved in the browser, and built-in ones can be deleted and restored', () => {
	const memory = new Map<string, string>();
	const storage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => void memory.set(key, value) };
	let store = loadCellGridPresets(storage);
	assert.deepEqual(store, emptyCellGridPresetStore());
	assert.deepEqual(cellGridPresetList(store).map(preset => preset.id), ['vent', 'honeycomb', 'voronoi', 'square', 'round']);

	// Your own: the cell's values that its shape and clipping use, not the seed, mode or depth.
	const mine = { ...defaultCellGridSettings, shape: 'polygon' as const, sides: 7, cornerRadius: 0.5, cellSize: 7, web: 1.4, clip: 'snap' as const,
		snapInset: 1, seed: 42, mode: 'raised' as const, throughAll: false, depth: 2, suppressedCells: [[1, 1, 0]] as [number, number, number][] };
	assert.deepEqual(cellGridPresetValues(mine), { shape: 'polygon', cellSize: 7, web: 1.4, margin: 2, angle: 0, clip: 'snap', keepOutClip: 'same',
		snapInset: 1, cornerRadius: 0.5, sides: 7 });
	assert.deepEqual(cellGridPresetValues({ ...defaultCellGridSettings, shape: 'voronoi' }), { shape: 'voronoi', cellSize: 6, web: 1.5, margin: 2, angle: 0,
		clip: 'whole', keepOutClip: 'same', cornerRadius: 0, irregularity: 0.7 });
	assert.deepEqual(cellGridPresetValues({ ...defaultCellGridSettings, shape: 'circle' }), { shape: 'circle', cellSize: 6, web: 1.5, margin: 2, angle: 0,
		clip: 'whole', keepOutClip: 'same' });
	let saved = saveCellGridPreset(store, '  Heptagons  ', mine, 'custom-1');
	store = saved.store;
	assert.equal(saved.preset.name, 'Heptagons');
	assert.ok(storeCellGridPresets(store, storage));
	assert.deepEqual(loadCellGridPresets(storage), store);
	assert.equal(cellGridPresetOf(mine, cellGridPresetList(store))?.id, 'custom-1');
	assert.equal(cellGridPresetOf({ ...mine, seed: 1, mode: 'cut', depth: 5 }, cellGridPresetList(store))?.id, 'custom-1');
	assert.equal(cellGridPresetOf({ ...mine, sides: 8 }, cellGridPresetList(store)), undefined);

	// The same name, any case, replaces it; a built-in one's name puts yours in its place.
	assert.equal(cellGridPresetNamed(store, 'HEPTAGONS')?.id, 'custom-1');
	saved = saveCellGridPreset(store, 'heptagons', { ...mine, web: 1.6 }, 'custom-2');
	store = saved.store;
	assert.deepEqual(store.custom.map(entry => entry.id), ['custom-2']);
	store = saveCellGridPreset(store, 'vent grille', { ...defaultCellGridSettings, cellSize: 4 }, 'custom-3').store;
	assert.deepEqual(store.hidden, ['vent']);
	assert.equal(cellGridPresetNamed(store, 'Vent Grille')?.id, 'custom-3');
	assert.throws(() => saveCellGridPreset(store, ' ', mine), /Name/);
	assert.throws(() => saveCellGridPreset(store, 'Bricks', { ...defaultCellGridSettings, shape: 'sketch' }), /Sketch cells/);

	// Deleting: yours is gone, a built-in one hidden until restored; grids with its values turn Custom.
	const vent = { ...defaultCellGridSettings, ...builtInCellGridPresets.honeycomb.values };
	store = deleteCellGridPreset(store, 'honeycomb');
	assert.equal(cellGridPresetOf(vent, cellGridPresetList(store)), undefined);
	store = deleteCellGridPreset(store, 'custom-2');
	assert.deepEqual(store.custom.map(entry => entry.id), ['custom-3']);
	store = restoreCellGridPresets(store);
	assert.deepEqual(store.hidden, []);
	assert.equal(cellGridPresetOf(vent, cellGridPresetList(store))?.id, 'honeycomb');
	assert.deepEqual(cellGridPresetList(store).map(preset => preset.id), ['vent', 'honeycomb', 'voronoi', 'square', 'round', 'custom-3']);

	// What does not read is dropped, the rest kept; storage that refuses leaves the defaults.
	const damaged = JSON.stringify({ hidden: ['vent', 'nope', 3, 'vent'], custom: [
		{ id: 'ok', name: 'Fine', values: { shape: 'square', cellSize: 3, clip: 'free' } },
		{ id: 'ok', name: 'Same id', values: { shape: 'square' } },
		{ id: 'bad-shape', name: 'Bricks', values: { shape: 'sketch' } },
		{ id: 'bad-number', name: 'NaN', values: { shape: 'square', web: 'thick' } },
		{ id: 'bad-clip', name: 'Clip', values: { shape: 'square', clip: 'cut' } },
		{ id: 'no-name', name: ' ', values: { shape: 'square' } },
		null,
	] });
	assert.deepEqual(readCellGridPresetStore(damaged), { hidden: ['vent'], custom: [{ id: 'ok', name: 'Fine', values: { shape: 'square', cellSize: 3, clip: 'free' } }] });
	for (const raw of [null, '', 'not json', '[]', '{"custom": 5}']) assert.deepEqual(readCellGridPresetStore(raw), emptyCellGridPresetStore());
	assert.deepEqual(loadCellGridPresets({ getItem: () => { throw new Error('denied'); } }), emptyCellGridPresetStore());
	assert.equal(storeCellGridPresets(store, { setItem: () => { throw new Error('quota'); } }), false);
	assert.equal(cellGridPresetStorageKey, 'mircad.cellGridPresets');
});
