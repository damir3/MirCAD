import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BufferAttribute, BufferGeometry, Matrix4, MeshPhysicalMaterial, Plane, Vector3 } from 'three';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { bodyBom, bodyBomCsv, bom, bomCsv } from '../frontend/src/assemblyBom';
import { MATERIAL_PRESETS, type DocumentMaterial } from '../frontend/src/materials';
import { exportStatus, sketchCurves, type BodySummary, type ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { patternableFeatureIds } from '../frontend/src/patternFeatures';
import { solidsOf } from '../frontend/src/printExport';
import { bodyIdsBefore, emptyProject, isSurfaceBody, planDeletion, readProject, solidIdsBefore, type Feature, type Project, type SurfaceExtrusionFeature } from '../frontend/src/project';
import { extractSectionCutPerimeter } from '../frontend/src/sectionRenderer';
import { openEdgePositions, SheetMaterials } from '../frontend/src/sheetDisplay';
import type { SketchState } from '../frontend/src/sketchProtocol';
import { modelToolBlock, takesSolidsOnly, type ModelContents } from '../frontend/src/toolAvailability';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

/** Two lines in an L, 30 and 20 long. */
function cornerSketch(): { state: SketchState; curves: string[] } {
	const doc = new SketchDocument();
	const points = [[0, 0], [30, 0], [30, 20]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	doc.addLine(points[0], points[1]);
	doc.addLine(points[1], points[2]);
	const state = sketchState(doc);
	return { state, curves: [...sketchCurves(state.drawing).keys()] };
}

const extrusion = (curves: string[], changes: Partial<SurfaceExtrusionFeature> = {}): SurfaceExtrusionFeature =>
	({ kind: 'surface_extrusion', id: 3, sketch: 1, curves, depth: 10, reverse: false, ...changes });
const box: Feature = { kind: 'primitive', id: 2, support: null, plane: { axis: 'XY', offset: 0 }, point: [60, 0, 0],
	operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 } };
const mirrored: Feature = { kind: 'mirror', id: 4, object: 'bodies', bodies: [3], faces: [], features: [],
	plane: { kind: 'datum', axis: 'YZ' }, operation: 'new', target: null } as unknown as Feature;

function sheetProject(state: SketchState, curves: string[], ...after: Feature[]): Project {
	const project = emptyProject();
	project.sketches.push({ id: 1, name: 'Corner', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	project.features.push(box, extrusion(curves), ...after);
	return project;
}

async function plan(project: Project, state: SketchState) {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const result = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: new Map([[1, state]]), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: unexpected,
	});
	return { steps, problem: result?.blocked.get(3) ?? result?.incomplete };
}

test('a project file keeps an extruded surface and refuses a broken one', async () => {
	await ensureKernels();
	const { state, curves } = cornerSketch();
	assert.equal(curves.length, 2);
	const project = sheetProject(state, curves);
	project.features[1] = extrusion(curves, { direction: 'two', depth2: 4, offset: 1, reverse: true });
	const saved = (feature: unknown) => JSON.stringify({ ...project, features: [box, feature] });
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(saved(project.features[1])).features[1])), JSON.parse(JSON.stringify(project.features[1])));
	for (const broken of [{ sketch: 9 }, { curves: [] }, { curves: [3] }, { depth: 'deep' }]) {
		assert.throws(() => readProject(saved({ ...extrusion(curves), ...broken })), JSON.stringify(broken));
	}
});

test('the kernel builds the surface a document describes', async () => {
	await ensureKernels();
	const { state, curves } = cornerSketch();
	const { steps, problem } = await plan(sheetProject(state, curves, mirrored), state);
	assert.equal(problem, undefined);
	const part = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(part.failure(), undefined);
		const bodies = JSON.parse(part.bodies()) as BodySummary[];
		const sheets = bodies.filter(body => body.kind === 'surface');
		assert.equal(bodies.length, 3);
		assert.equal(sheets.length, 2, 'the surface and its mirror image');
		for (const sheet of sheets) {
			assert.equal(sheet.faceKeys.length, 2);
			assert.equal(sheet.openEdges.length, 6, 'all but the edge the two faces share');
			const [item] = JSON.parse(part.measure(JSON.stringify([{ kind: 'body', body: sheet.id }]))).items;
			assert.ok(Math.abs(item.area - 500) < 1e-6);
			assert.equal(item.volume, null);
		}
	} finally { part.free(); }

	const lost = await plan(sheetProject(state, [curves[0], 'gone']), state);
	assert.match(lost.problem!, /curve to extrude is missing/);
});

test('a surface and its copies count as surfaces before the part is built', () => {
	const copy = { kind: 'move', id: 5, object: 'bodies', bodies: [3], createCopy: true } as unknown as Feature;
	const moved = { ...copy, id: 6, createCopy: false } as Feature;
	const boxCopy = { ...copy, id: 7, bodies: [2] } as Feature;
	const project = { ...emptyProject(), features: [box, extrusion(['a']), mirrored, copy, moved, boxCopy] };
	const ids = bodyIdsBefore(project, project.features.length, new Map());
	const solids = solidIdsBefore(project, project.features.length, { splitBodiesByFeature: new Map(), bodies: [] });
	assert.ok(solids.includes(2) && !solids.includes(3));
	assert.ok(isSurfaceBody(project, 3));
	assert.equal(ids.length - solids.length, 3, 'the surface, its mirror image and its copy');
	assert.equal(solids.length, 2, 'the box and its copy');
});

test('deleting the sketch of a surface deletes the surface', async () => {
	await ensureKernels();
	const { state, curves } = cornerSketch();
	const deletion = planDeletion(sheetProject(state, curves), { kind: 'sketch', id: 1 }, new Map());
	assert.ok(deletion);
	assert.deepEqual([...deletion.features], [3]);
	assert.ok(deletion.bodies.has(3) && !deletion.bodies.has(2));
});

test('tools that work on material need solids', () => {
	const contents = (bodies: number, solidBodies: number): ModelContents =>
		({ failed: false, bodies, solidBodies, surfaces: bodies - solidBodies, builtBodies: bodies, sketches: 1, construction: 0, constructionPoints: 0, splines: 0, references: 0 });
	const solidTools = ['hole', 'cellGrid', 'emboss', 'thread', 'pull', 'draft', 'shell', 'combine', 'interference'] as const;
	const anyTools = ['fillet', 'chamfer', 'splitBody', 'boundaryFill', 'move', 'align', 'scale', 'mirror', 'pattern', 'remove', 'section', 'measure', 'analysis', 'bom', 'extrude'] as const;
	for (const tool of solidTools) {
		assert.ok(modelToolBlock(tool, contents(2, 0)), tool);
		assert.equal(modelToolBlock(tool, contents(3, 2)), undefined, tool);
		assert.ok(takesSolidsOnly(tool), tool);
	}
	for (const tool of anyTools) {
		assert.equal(modelToolBlock(tool, contents(1, 0)), undefined, tool);
		assert.ok(!takesSolidsOnly(tool), tool);
	}
	assert.equal(modelToolBlock('pull', contents(1, 0)), 'Needs a solid.');
	assert.equal(modelToolBlock('combine', contents(2, 1)), 'Needs two solids.');
});

test('a feature pattern does not offer an extruded surface', () => {
	const key = (feature: number) => ({ feature, role: 'side' });
	const bodies = [{ id: 2, kind: 'solid' as const, faceKeys: [key(2)] }, { id: 3, kind: 'surface' as const, faceKeys: [key(3)] }];
	assert.deepEqual([...patternableFeatureIds([box, extrusion(['a'])], 2, bodies)], [2]);
});

test('the BOM gives surfaces an area and no volume or mass', () => {
	const steel: DocumentMaterial = { ...MATERIAL_PRESETS[0].material, id: 1, name: 'Steel', density: 7.8 };
	const rows = bodyBom([{ name: 'Block', material: steel, size: { volume: 1000 } }, { name: 'Skin', material: steel, size: { area: 500 } }]);
	assert.deepEqual([rows[0].volume, rows[0].area, rows[1].volume, rows[1].mass, rows[1].area], [1000, undefined, undefined, undefined, 500]);
	assert.match(bodyBomCsv(rows).split('\r\n')[0], /Surface area \(mm²\)/);
	assert.doesNotMatch(bodyBomCsv(rows.slice(0, 1)), /area/);
	const parts = bom([{ part: 1 }, { part: 1 }], [{ id: 1, name: 'Part', bodies: [1, 2], sizes: new Map([[1, { volume: 1000 }], [2, { area: 500 }]]), materials: { 1: steel, 2: steel } }]);
	assert.deepEqual([parts[0].volume, parts[0].area], [1000, 500]);
	assert.ok(Math.abs(parts[0].mass! - 7.8) < 1e-9, 'the mass of the solid alone');
	assert.match(bomCsv(parts), /500\.000,1000\.000/);
});

test('STL and 3MF leave surfaces out and say so', () => {
	const body = (record: number) => ({ record, name: `Body ${record}` });
	const component = (part: number) => ({ part, transform: [] as number[] });
	const spec = { parts: [{ name: 'A', bodies: [body(0), body(1)] }, { name: 'B', bodies: [body(2)] }, { name: 'C', bodies: [body(3)] }], components: [component(0), component(1), component(2)] };
	const kept = solidsOf(spec as unknown as Parameters<typeof solidsOf>[0], [false, true, true, false]);
	assert.deepEqual(kept.parts.map(part => [part.name, part.bodies.map(entry => entry.record)]), [['A', [0]], ['C', [3]]]);
	assert.deepEqual(kept.components.map(entry => entry.part), [0, 1]);
	assert.equal(kept.surfaces, 2);
	assert.equal(exportStatus('stl'), 'STL download started.');
	assert.match(exportStatus('3mf', 2), /2 surfaces were left out/);
});

test('a cut through a surface is a line without crease chords', () => {
	// A square tube along Z without ends: the same triangles as a solid would give its cut.
	const corners = [[0, 0], [10, 0], [10, 10], [0, 10]];
	const positions = [0, 10].flatMap(z => corners.flatMap(([x, y]) => [x, y, z]));
	const indices = [0, 1, 2, 3].flatMap(i => [i, (i + 1) % 4, i + 4, (i + 1) % 4, (i + 1) % 4 + 4, i + 4]);
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
	geometry.setIndex(indices);
	const plane = new Plane(new Vector3(0, 0, 1), -5), other = new Plane(new Vector3(1, 0, 0), -5);
	const inside = (segments: number[]) => {
		let found = 0;
		for (let i = 0; i < segments.length; i += 6) if (Math.abs(segments[i] - 5) < 1e-6 && Math.abs(segments[i + 3] - 5) < 1e-6) found++;
		return found;
	};
	assert.equal(inside(extractSectionCutPerimeter(geometry, new Matrix4(), plane, [other])), 1);
	const cut = extractSectionCutPerimeter(geometry, new Matrix4(), plane, [other], true);
	assert.ok(cut.length > 0);
	assert.equal(inside(cut), 0);
});

test('a surface is drawn from both sides and follows the material of its body', () => {
	const theme = { colorScheme: 'light', canvas: {}, ui: {} } as unknown as ConstructorParameters<typeof SheetMaterials>[0];
	const materials = new SheetMaterials(theme);
	const base = new MeshPhysicalMaterial({ color: '#336699' });
	const twin = materials.of(base);
	assert.notEqual(twin, base);
	assert.equal(materials.of(base), twin);
	assert.notEqual(twin.side, base.side);
	base.color.set('#ff0000');
	base.opacity = 0.5;
	base.transparent = true;
	materials.of(base);
	assert.deepEqual([twin.color.getHex(), twin.opacity, twin.transparent], [0xff0000, 0.5, true]);
	let disposed = 0;
	twin.addEventListener('dispose', () => disposed++);
	base.dispose();
	assert.equal(disposed, 1);

	const mesh = { edgeOffsets: new Uint32Array([0, 2, 5]), edgePoints: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 2, 0]) };
	assert.deepEqual(openEdgePositions(mesh, [1]), [0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 2, 0]);
	assert.deepEqual(openEdgePositions(mesh, []), []);
});
