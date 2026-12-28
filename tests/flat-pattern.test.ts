import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part, type Model } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { bendTableCsv, flatFileName, flatSize } from '../frontend/src/bendTable';
import { defaultFeatureName } from '../frontend/src/featureName';
import { featureInputIds, projectBodyName, resolvePartFeature } from '../frontend/src/featureParameters';
import { bendPositions } from '../frontend/src/flatDisplay';
import { flatLayers, flatPatternDxf } from '../frontend/src/flatDxf';
import { flatPatternStep } from '../frontend/src/modelInputs';
import { ModelSelectionController } from '../frontend/src/modelSelectionController';
import type { BodySummary, FaceKey, FlatBend, FlatPattern, FlatPatternStep, ModelStep, OutlineSegment } from '../frontend/src/modelProtocol';
import { nest, outlineArea } from '../frontend/src/nesting';
import { laidPatterns, nestSnapshot } from '../frontend/src/nestSketch';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { parameterGraph } from '../frontend/src/parameters';
import { emptyProject, featureToolsets, FeatureChain, isFlatPatternBody, materialBodies, planDeletion, readProject, regionReference, solidIdsBefore, type Feature, type FlangeFeature, type FlatPatternFeature, type Project } from '../frontend/src/project';
import { ensureSheetRule, followsSheetRule, withSheetRule } from '../frontend/src/sheetRule';
import type { SketchState } from '../frontend/src/sketchProtocol';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function rectangle(width: number, height: number): SketchState {
	const doc = new SketchDocument();
	const ids = [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	ids.forEach((id, i) => doc.addLine(id, ids[(i + 1) % ids.length]));
	return sketchState(doc);
}

const flat = (changes: Partial<FlatPatternFeature> = {}): FlatPatternFeature => ({
	kind: 'flat_pattern', id: 5, face: { body: 3, face: { feature: 3, role: 'start' } }, kFactor: null, offset: [0, 0], ...changes,
});

/** The tray of the reference: a plate 100 × 60 with walls 25 high all round, 2 thick. */
function tray(state: SketchState, ...features: Feature[]): Project {
	const project = emptyProject();
	project.sketches.push({ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	project.features.push({
		kind: 'extrusion', id: 3, sketch: 1, region: regionReference(state.regions[0], 0), operation: 'new', target: null, reverse: false, depth: 2, sheet: 'rule',
	});
	project.features.push(...features);
	ensureSheetRule(project);
	return project;
}

async function planned(project: Project, state: SketchState): Promise<ModelStep[]> {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => parameterGraph(project.parameters).values, sketchStates: new Map([[1, state]]), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: async () => [3],
	});
	assert.deepEqual([...plan?.blocked.values() ?? []], []);
	return steps;
}

/** Builds steps, and passes the model on. */
function built<T>(steps: ModelStep[], use: (model: Model, bodies: BodySummary[]) => T): T {
	const model = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(model.failure(), undefined);
		return use(model, JSON.parse(model.bodies()) as BodySummary[]);
	} finally { model.free(); }
}

/** A tray and its walls, whose edges are those of the plate as built. */
async function walled(state: SketchState): Promise<{ project: Project; walls: FlangeFeature }> {
	const plate = tray(state);
	const edges = built(await planned(plate, state), (_, [body]) => body.edges.flatMap(edge => edge && 'faces' in edge ? [edge.faces as [FaceKey, FaceKey]] : []))
		.filter(faces => faces.some(face => face.role === 'end') && faces.some(face => face.role.startsWith('side:')))
		.map(faces => ({ body: 3, edge: { faces } }));
	assert.equal(edges.length, 4);
	const walls: FlangeFeature = {
		kind: 'flange', id: 4, edges, length: 25, measure: 'outer', angle: 90, radius: null, position: 'inside', flip: false, offsets: [0, 0],
		gap: 0, corner: 'open', cornerRelief: null, bendRelief: null,
	};
	return { project: tray(state, walls), walls };
}

/** A round hole of radius 1.5 through the floor. */
const hole = (x: number, y: number, depth = 20): ModelStep => ({
	kind: 'extrusion', id: 6, plane: { axis: 'XY', offset: -10 }, profile: { outer: { segs: [{ type: 'arc', center: [x, y], radius: 1.5, start: 0, sweep: 2 * Math.PI }] }, holes: [] },
	depth, taperAngle: 0, operation: 'cut', target: 3, reverse: true,
}) as unknown as ModelStep;

const patternOf = (bodies: BodySummary[]): FlatPattern => {
	const pattern = bodies.find(body => body.id === 5)?.flat;
	assert.ok(pattern);
	return pattern;
};

/** The entities of a DXF by kind and layer, with their group codes. */
function entities(dxf: string): { type: string; layer: string; tags: [number, string][] }[] {
	const lines = dxf.split('\r\n');
	const tags: [number, string][] = [];
	for (let i = 0; i + 1 < lines.length; i += 2) tags.push([Number(lines[i]), lines[i + 1]]);
	const from = tags.findIndex(([code, value]) => code === 2 && value === 'ENTITIES');
	const found: { type: string; layer: string; tags: [number, string][] }[] = [];
	for (const [code, value] of tags.slice(from + 1)) {
		if (code === 0 && value === 'ENDSEC') break;
		if (code === 0) found.push({ type: value, layer: '', tags: [] });
		else {
			if (code === 8) found.at(-1)!.layer = value;
			found.at(-1)!.tags.push([code, value]);
		}
	}
	return found;
}

test('a sketch becomes a tray, and the tray a DXF of the right size', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const { project } = await walled(state);
	project.features.push(flat());
	const pattern = built(await planned(project, state), (_, bodies) => {
		assert.deepEqual(bodies.map(body => [body.id, body.kind]), [[3, 'solid'], [5, 'solid']]);
		return patternOf(bodies);
	});
	const [width, height] = flatSize(pattern);
	near(width, 143.048);
	near(height, 103.048);
	assert.equal(pattern.bends.length, 4);
	assert.deepEqual(pattern.warnings, []);

	// The lines lie on the flat body, as its mesh does.
	const lines = bendPositions(pattern, pattern.bends);
	assert.equal(lines.length, 4 * 6);
	assert.ok(lines.every((value, index) => index % 3 === 2 ? Math.abs(value) < 1e-9 : Number.isFinite(value)), `${lines}`);

	const dxf = flatPatternDxf(pattern);
	const found = entities(dxf);
	assert.deepEqual(new Set(found.map(entity => entity.type)), new Set(['LINE']));
	assert.equal(found.filter(entity => entity.layer === flatLayers.outline).length, pattern.outline.outer.segs.length);
	// Seen from below the walls go away.
	assert.equal(found.filter(entity => entity.layer === flatLayers.down).length, 4);

	const read = new SketchDocument();
	const result = read.importDXF(dxf) as { success: boolean; assumedMillimeters?: boolean };
	assert.ok(result.success);
	assert.equal(result.assumedMillimeters, false);
	const box = read.getBoundingBox()!;
	for (const [actual, expected] of [[box.min.x, 0], [box.min.y, 0], [box.max.x, 143.048], [box.max.y, 103.048]]) near(actual, expected);
	assert.equal(read.lines.size, found.length);
});

test('four trays laid flat are cut from one sheet of 250 × 250 mm', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const { project } = await walled(state);
	project.features.push(flat());
	const pattern = built(await planned(project, state), (_, bodies) => patternOf(bodies));
	const size: [number, number] = [250, 250];
	const { places, left } = nest({ size, gap: 1, margin: 1, turns: 'quarter', parts: [{ outline: pattern.outline, quantity: 4 }] });
	assert.deepEqual([places.length, left], [4, [0]]);
	const doc = new SketchDocument();
	doc.restoreSnapshot(nestSnapshot(laidPatterns(places, [pattern]), size) as never);
	const { regions, skippedRegions } = sketchState(doc);
	// Parts that overlapped would be cut into more regions.
	assert.deepEqual([regions.length, skippedRegions], [4, 0]);
	for (const { area } of regions) near(area, outlineArea(pattern.outline));
	const box = doc.getBoundingBox()!;
	for (const [actual, expected] of [[box.min.x, 0], [box.min.y, 0], [box.max.x, 250], [box.max.y, 250]]) near(actual, expected);
});

test('a round hole stays a circle, and one across a bend is one smooth curve', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const { project } = await walled(state);
	const steps = await planned(project, state);
	const step = flatPatternStep(withSheetRule(flat(), project.sheetRule, new Map()).feature as FlatPatternFeature);

	const round = built([...steps, hole(50, 30), step], (_, bodies) => patternOf(bodies));
	const circles = entities(flatPatternDxf(round)).filter(entity => entity.type !== 'LINE');
	assert.deepEqual(circles.map(entity => [entity.type, entity.layer]), [['CIRCLE', 'OUTLINE']]);
	near(Number(circles[0].tags.find(([code]) => code === 40)![1]), 1.5, 1e-9);

	// The bend starts 4 from the side of the plate, so the hole is partly on the floor.
	const bent = built([...steps, hole(95.5, 30), step], (_, bodies) => patternOf(bodies));
	const curved = entities(flatPatternDxf(bent)).filter(entity => entity.type !== 'LINE');
	assert.ok(curved.length >= 1 && curved.length <= 2, `${curved.map(entity => entity.type)}`);
	assert.equal(curved.filter(entity => entity.type === 'SPLINE').length, 1);
	const read = new SketchDocument();
	assert.ok(read.importDXF(flatPatternDxf(bent)).success);
	assert.equal(read.splines.size, 1);
});

test('segments of one curve are joined, also over the start of the loop, and corners are kept', () => {
	const box = (segs: OutlineSegment[]) => ({ outline: { outer: { segs }, holes: [] }, bends: [], bounds: [[-5, -5], [5, 5]] as FlatPattern['bounds'] });
	const kinds = (segs: OutlineSegment[]) => entities(flatPatternDxf(box(segs))).map(entity => entity.type);
	const arc = (start: number, sweep: number): OutlineSegment => ({ type: 'arc', center: [0, 0], radius: 5, start, sweep });
	assert.deepEqual(kinds([arc(0, 2 * Math.PI)]), ['CIRCLE']);
	assert.deepEqual(kinds([arc(0, Math.PI), arc(Math.PI, Math.PI)]), ['CIRCLE']);
	assert.deepEqual(kinds([arc(0, -Math.PI), arc(-Math.PI, -Math.PI)]), ['CIRCLE']);

	const line: OutlineSegment = { type: 'line', a: [-5, 0], b: [5, 0] };
	const half = entities(flatPatternDxf(box([arc(Math.PI / 2, Math.PI / 2), line, arc(0, Math.PI / 2)])));
	assert.deepEqual(half.map(entity => entity.type), ['ARC', 'LINE']);
	const angle = (code: number) => Number(half[0].tags.find(([tag]) => tag === code)![1]);
	near(angle(50), 0, 1e-9);
	near(angle(51), 180, 1e-9);
	// The other way round, it still runs counterclockwise in the file.
	const back = entities(flatPatternDxf(box([arc(Math.PI, -Math.PI), { type: 'line', a: [5, 0], b: [-5, 0] }])));
	assert.deepEqual(back[0].tags.filter(([code]) => code === 50 || code === 51).map(([, value]) => Number(value)), [0, 180]);

	const cubic = (...p: [number, number][]): OutlineSegment => ({ type: 'cubic', p0: p[0], p1: p[1], p2: p[2], p3: p[3] });
	const smooth = [cubic([0, 0], [1, 0], [2, 0], [3, 0]), cubic([3, 0], [4, 0], [5, 1], [5, 2])];
	assert.deepEqual(kinds([...smooth, { type: 'line', a: [5, 2], b: [0, 0] }]), ['SPLINE', 'LINE']);
	const corner = [smooth[0], cubic([3, 0], [3, 1], [3, 2], [3, 3])];
	assert.deepEqual(kinds([...corner, { type: 'line', a: [3, 3], b: [0, 0] }]), ['SPLINE', 'SPLINE', 'LINE']);
});

test('the bend table lists the bends, and the file names what to cut', () => {
	const bend = (changes: Partial<FlatBend>): FlatBend => ({ ends: [[0, 0], [30, 40]], angle: 90, radius: 2, width: 4.523893, up: true, faces: [], ...changes });
	assert.equal(bendTableCsv({ kFactor: 0.44, bends: [bend({}), bend({ angle: 45.00000001, up: false, radius: 0.5 })] }), [
		'Bend,Direction,Angle (°),Inner radius (mm),K factor,Length (mm),Bend allowance (mm)',
		'1,Up,90,2,0.44,50,4.524',
		'2,Down,45,0.5,0.44,50,4.524',
		'',
	].join('\r\n'));
	assert.equal(flatFileName('Bracket', { thickness: 2 }, 4), 'Bracket T2 x4');
	assert.equal(flatFileName('a/b: "c"', { thickness: 1.5000001 }, 1), 'a b c T1.5 x1');
	assert.equal(flatFileName(' ? ', { thickness: 1 }, 1), 'part T1 x1');
});

test('a bend is drawn in the plane of the pattern, with where it starts and ends when marked', () => {
	const plane: FlatPattern['plane'] = { origin: [10, 0, 5], x_dir: [0, 1, 0], y_dir: [0, 0, 1] };
	const bend = { ends: [[0, 0], [4, 0]] as FlatBend['ends'], width: 2 };
	assert.deepEqual(bendPositions({ plane }, [bend]), [10, 0, 5, 10, 4, 5]);
	assert.deepEqual(bendPositions({ plane }, [bend], true), [10, 0, 5, 10, 4, 5, 10, 0, 4, 10, 4, 4, 10, 0, 6, 10, 4, 6]);
});

test('a flat pattern follows the K factor of the rule until it is given its own', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const { project } = await walled(state);
	const own = flat();
	project.features.push(own);
	const width = async () => built(await planned(project, state), (_, bodies) => flatSize(patternOf(bodies))[0]);
	const expected = (k: number) => 100 - 8 + 2 * 21 + Math.PI * (2 + k * 2);
	near(await width(), expected(0.44));
	project.sheetRule!.kFactor = 0.3;
	near(await width(), expected(0.3));
	own.kFactor = 0.5;
	near(await width(), expected(0.5));
	assert.ok(!followsSheetRule(own));
	assert.ok(followsSheetRule(flat()));
	assert.throws(() => flatPatternStep(flat()), /rule/);
});

test('a flat pattern is no material: exports leave it out, and nothing changes it', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const { project } = await walled(state);
	project.features.push(flat());
	const steps = await planned(project, state);
	built(steps, (model, bodies) => {
		assert.deepEqual(materialBodies(bodies, steps).map(body => body.id), [3]);
		const solids = (step: string) => (step.match(/MANIFOLD_SOLID_BREP/g) ?? []).length;
		assert.equal(solids(model.step()), 1);
		assert.equal(solids(model.step(5n)), 1);
		assert.notEqual(model.step(5n), model.step());
	});
	const changed = rebuild_part(JSON.stringify([...steps, { ...hole(200, 30), target: 5 }]));
	try { assert.match(changed.failure()!, /flat pattern/); } finally { changed.free(); }
	assert.ok(isFlatPatternBody(project, 5) && !isFlatPatternBody(project, 3));
	assert.deepEqual(solidIdsBefore(project, project.features.length, { splitBodiesByFeature: new Map(), bodies: [] }), [3]);
});

test('a preview gives the pattern, or what stands in its way', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const { project } = await walled(state);
	const steps = await planned(project, state);
	const step = flatPatternStep(flat({ kFactor: 0.44 }));
	const ask = (steps: ModelStep[], step: FlatPatternStep) => built(steps, model => {
		const preview = model.preview_sheets(JSON.stringify(step));
		try {
			return { trouble: JSON.parse(preview.flat_trouble()) as [string, number[]] | null, flat: (JSON.parse(preview.bodies(undefined)) as BodySummary[]).find(body => body.id === 5)?.flat };
		} finally { preview.free(); }
	});
	const good = ask(steps, step);
	assert.equal(good.trouble, null);
	assert.equal(good.flat!.bends.length, 4);
	const bad = ask(steps, { ...step, face: { body: 3, face: { feature: 3, role: 'gone' } } });
	assert.equal(bad.flat, undefined);
	assert.match(bad.trouble![0], /missing/);
	assert.deepEqual(bad.trouble![1], []);
	// What sticks out of the sheet is not on the pattern, and that is said.
	const ball = { kind: 'primitive', id: 7, plane: { axis: 'XY', offset: 0 }, point: [50, 30, 0], operation: 'join', target: 3, shape: { type: 'sphere', radius: 6 } } as unknown as ModelStep;
	assert.match(ask([...steps, ball], step).flat!.warnings.join(' '), /left out/);
});

test('a flat pattern is saved whole, and a broken one is refused', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const own = flat({ name: 'Blank', kFactor: 0.4, offset: [5, -2.5], expressions: { 'flat-pattern-offset-x': '2 + 3' } } as Partial<FlatPatternFeature>);
	for (const feature of [flat(), own]) {
		// The document keeps the materials, not the part.
		const { materials: _, ...saved } = plain(tray(state, feature));
		assert.deepEqual(plain(readProject(JSON.stringify(saved))), saved);
	}
	for (const changes of [{ kFactor: -0.1 }, { kFactor: 1.1 }, { kFactor: undefined }, { kFactor: '0.4' }, { offset: [1] }, { offset: [1, null] }, { offset: undefined }, { face: undefined }, { face: { body: 9, face: own.face.face } }]) {
		assert.throws(() => readProject(JSON.stringify(tray(state, { ...flat(), ...changes } as Feature))), undefined, JSON.stringify(changes));
	}
});

test('a flat pattern tells its inputs, name, toolset and dependents', async () => {
	await ensureKernels();
	const state = rectangle(100, 60);
	const feature = flat();
	assert.deepEqual(featureInputIds(feature).sort(), ['flat-pattern-offset-x', 'flat-pattern-offset-y']);
	assert.deepEqual(featureInputIds(flat({ kFactor: 0.4 })).sort(), ['flat-pattern-k-factor', 'flat-pattern-offset-x', 'flat-pattern-offset-y']);
	assert.equal(defaultFeatureName(feature, 1), 'Flat Pattern 2');
	assert.equal(projectBodyName(tray(state, feature), 5), 'Flat Pattern 2');
	assert.equal(projectBodyName(tray(state, flat({ name: 'Blank' })), 5), 'Blank');
	assert.deepEqual(featureToolsets(feature), ['sheet']);
	const project = tray(state, feature);
	const resolved = resolvePartFeature(project, { ...feature, expressions: { 'flat-pattern-offset-y': 'w * 2' } }, new Map([['w', 7]])).feature as FlatPatternFeature;
	assert.deepEqual([resolved.offset, resolved.kFactor, feature.offset], [[0, 14], 0.44, [0, 0]]);

	assert.deepEqual([...planDeletion(project, { kind: 'feature', id: 3 }, new Map())!.features].sort(), [3, 5]);
	// Deleting the body of the pattern deletes the operation, and the tray stays.
	assert.deepEqual([...planDeletion(project, { kind: 'body', id: 5 }, new Map())!.features], [5]);
	const chain = new FeatureChain();
	assert.match(chain.missingInput(feature)!, /unavailable/);
	chain.add(project.features[0]);
	assert.equal(chain.missingInput(feature), undefined);
	chain.add(feature);
	assert.deepEqual([...chain.bodies], [3, 5]);
});

test('tools that change bodies do not start with a flat pattern that is selected', () => {
	const bodies = [{ id: 3, kind: 'solid', faceKeys: [{ feature: 3, role: 'end' }] }, { id: 5, kind: 'solid', flat: {}, faceKeys: [{ feature: 3, role: 'end' }] }];
	const selection = new ModelSelectionController({ modelBuild: { bodies } } as never);
	selection.sceneSelection = [{ body: 5, face: 0 }, { body: 3, face: 0 }];
	assert.deepEqual(selection.selectedBodyIds(), [5, 3]);
	assert.deepEqual(selection.selectedBodyIds(true), [3]);
	assert.deepEqual(selection.selectedFaceRefs().map(pick => pick.body), [3]);
});
