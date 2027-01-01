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
import { lostEdgesMessage } from '../frontend/src/featurePresentation';
import { tabSlotStep } from '../frontend/src/modelInputs';
import type { EdgePick, FaceKey, ModelStep, TabJoint, TabSlotMade, TabSlotStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { parameterGraph } from '../frontend/src/parameters';
import { emptyProject, FeatureChain, featureToolsets, planDeletion, readProject, regionReference, tabSlotBodies, type Feature, type FlangeFeature, type Project, type TabSlotFeature } from '../frontend/src/project';
import { defaultSheetRule, ensureSheetRule, followsSheetRule, withSheetRule } from '../frontend/src/sheetRule';
import type { SketchState } from '../frontend/src/sketchProtocol';
import { tabSlotSummary } from '../frontend/src/tabSlotController';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function rectangle([x, y]: [number, number], [width, height]: [number, number]): SketchState {
	const doc = new SketchDocument();
	const ids = [[x, y], [x + width, y], [x + width, y + height], [x, y + height]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	ids.forEach((id, i) => doc.addLine(id, ids[(i + 1) % ids.length]));
	return sketchState(doc);
}

/** A plate 100 × 60 on XY, and a sheet 60 wide and 40 high that stands on it. */
function shelf(...features: Feature[]): { project: Project; states: Map<number, SketchState> } {
	const states = new Map([[1, rectangle([0, 0], [100, 60])], [2, rectangle([20, 30], [60, 2])]]);
	const project = emptyProject();
	for (const [id, state] of states) {
		project.sketches.push({ id, name: `Sketch ${id}`, support: null, plane: { axis: 'XY', offset: id === 1 ? 0 : 2 }, snapshot: state.snapshot, links: [], constructionEdges: [] });
		project.features.push({
			kind: 'extrusion', id: id + 2, sketch: id, region: regionReference(state.regions[0], 0), operation: 'new', target: null, reverse: false,
			depth: id === 1 ? 2 : 40, ...(id === 1 ? { sheet: 'own' as const } : {}),
		});
	}
	project.features.push(...features);
	ensureSheetRule(project);
	return { project, states };
}

const tabs = (joints: TabJoint[], changes: Partial<TabSlotFeature> = {}): TabSlotFeature => ({
	kind: 'tab_slot', id: 9, joints, make: 'both', count: null, width: null, offsets: [0, 0], protrusion: 0, clearance: null, ...changes,
});

interface Built { steps: ModelStep[]; volumes: Map<number, number>; lost: number[]; edges: { body: number; faces: [FaceKey, FaceKey] }[] }

async function planned({ project, states }: ReturnType<typeof shelf>) {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => parameterGraph(project.parameters).values, sketchStates: states, setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: async () => [3],
	});
	return { steps, blocked: [...plan?.blocked.keys() ?? []] };
}

async function build(part: ReturnType<typeof shelf>): Promise<Built> {
	const { steps, blocked } = await planned(part);
	assert.deepEqual(blocked, []);
	const built = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(built.failure(), undefined);
		assert.deepEqual([...built.blocked_fillets()], []);
		const bodies = JSON.parse(built.bodies()) as { id: number; edges: ({ faces?: [FaceKey, FaceKey] } | null)[] }[];
		const volume = (body: number) => (JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body }]))).items[0] as { volume: number }).volume;
		return {
			steps, lost: [...built.lost_edges()].map(Number), volumes: new Map(bodies.map(({ id }) => [id, volume(id)])),
			edges: bodies.flatMap(({ id, edges }) => edges.flatMap(edge => edge?.faces ? [{ body: id, faces: edge.faces }] : [])),
		};
	} finally { built.free(); }
}

/** What the panel gets for an edge without a wall. */
function found(steps: ModelStep[], edge: EdgePick, changes: Partial<TabSlotStep> = {}): TabSlotMade {
	const step: TabSlotStep = { ...tabSlotStep(tabs([], { clearance: 0.1 })), joints: [{ edge, wall: null }], ...changes };
	const base = rebuild_part(JSON.stringify(steps));
	try {
		const preview = base.preview_sheets(JSON.stringify(step));
		try { return JSON.parse(preview.tab_slot(step.id)) as TabSlotMade; } finally { preview.free(); }
	} finally { base.free(); }
}

/** The lower edge of the sheet that stands on the plate, with the plate. */
async function lower(): Promise<TabJoint> {
	const { steps, edges } = await build(shelf());
	const ends = edges.filter(({ body, faces }) => body === 4 && faces.some(({ role }) => role === 'start'));
	for (const { body, faces } of ends) {
		const edge: EdgePick = { body, edge: { faces } };
		try {
			const { joints: [joint] } = found(steps, edge);
			if (joint.count === 2) return { edge, wall: joint.wall };
		} catch { /* A narrow side of the sheet. */ }
	}
	return assert.fail('No edge faces the plate');
}

test('tabs and slots follow the rule until they are given their own values', async () => {
	await ensureKernels();
	const joint = await lower();
	assert.equal(joint.wall.body, 3);
	const part = shelf(tabs([joint]));
	const own = part.project.features[2] as TabSlotFeature;
	const check = async (clearance: number, count = 2, width = 10) => {
		const { volumes, lost } = await build(part);
		assert.deepEqual(lost, []);
		near(volumes.get(3)!, 12_000 - count * (width + 2 * clearance) * (2 + 2 * clearance) * 2);
		near(volumes.get(4)!, 4_800 + count * width * 4);
	};
	await check(0.1);
	part.project.sheetRule!.clearance = 0.25;
	await check(0.25);
	own.clearance = 0;
	await check(0);
	Object.assign(own, { count: 3, width: 8 });
	await check(0, 3, 8);
	own.make = 'slots';
	near((await build(part)).volumes.get(4)!, 4_800);
});

test('the walls of a box lock at the corner, whatever the sheet is', async () => {
	await ensureKernels();
	const part = shelf();
	part.project.features.pop();
	const sheet = part.project.features[0];
	if (sheet.kind !== 'extrusion') return assert.fail();
	sheet.sheet = 'rule';
	const sides = (await build(part)).edges.filter(({ body, faces }) => body === 3 && faces.some(({ role }) => role === 'end'));
	const walls: FlangeFeature = {
		kind: 'flange', id: 5, edges: sides.slice(0, 2).map(({ body, faces }) => ({ body, edge: { faces } })), length: 25, measure: 'outer', angle: 90, radius: null,
		position: 'inside', flip: false, offsets: [0, 0], gap: 0.1, corner: 'overlap', cornerRelief: null, bendRelief: null,
	};
	part.project.features.push(walls);
	const bent = await build(part);
	const joints = bent.edges.flatMap(({ body, faces }): TabJoint[] => {
		if (!faces.some(({ role }) => /\/wall$/.test(role)) || !faces.some(({ role }) => /\/(start|end)$/.test(role))) return [];
		const edge: EdgePick = { body, edge: { faces } };
		try { return [{ edge, wall: found(bent.steps, edge).joints[0].wall }]; } catch { return []; }
	});
	assert.equal(joints.length, 1, 'one end faces the other wall');
	const lock = tabs(joints, { width: 6 });
	// The tab also crosses the gap between the walls, and its slot is open at the end of the wall.
	for (const thickness of [2, 1.5]) {
		part.project.sheetRule!.thickness = thickness;
		const without = (await build(part)).volumes.get(3)!;
		part.project.features.push(lock);
		const { lost, volumes } = await build(part);
		part.project.features.pop();
		assert.deepEqual(lost, []);
		near(volumes.get(3)! - without, (6 - 6.2) * thickness * (thickness + 0.1));
	}
});

test('tabs and slots are saved whole, and broken ones are refused', async () => {
	await ensureKernels();
	const joint = await lower();
	const own = tabs([joint], {
		name: 'Shelf', make: 'tabs', count: 3, width: 8, offsets: [1, 2.5], protrusion: -0.5, clearance: 0, expressions: { 'tab-slot-width': '4 * 2' },
	});
	for (const feature of [tabs([joint]), own]) {
		// The document keeps the materials, not the part.
		const { materials: _, ...saved } = plain(shelf(feature).project);
		assert.deepEqual(plain(readProject(JSON.stringify(saved))), saved);
	}
	const broken = (changes: object) => () => readProject(JSON.stringify(shelf({ ...own, expressions: undefined, ...changes } as Feature).project));
	assert.doesNotThrow(broken({}));
	for (const changes of [
		{ joints: [] }, { joints: [joint, joint] }, { joints: [{ edge: joint.edge }] }, { joints: [{ edge: joint.edge, wall: null }] },
		{ joints: [{ ...joint, wall: { ...joint.wall, body: 77 } }] }, { make: 'all' }, { count: 0 }, { count: 1.5 }, { count: 201 }, { width: 0 },
		{ offsets: [1] }, { offsets: [-1, 0] }, { protrusion: null }, { clearance: -1 }, { clearance: undefined },
	]) assert.throws(broken(changes), undefined, JSON.stringify(changes));
});

test('a rule saved before there were slots gets a clearance', () => {
	const project = plain(shelf().project);
	delete (project.sheetRule as Partial<typeof project.sheetRule>)!.clearance;
	assert.equal(readProject(JSON.stringify(project)).sheetRule!.clearance, 0.1);
	project.sheetRule!.clearance = -1;
	assert.throws(() => readProject(JSON.stringify(project)), /rule/);
});

test('tabs and slots tell their inputs, name, toolset and dependents', async () => {
	await ensureKernels();
	const joint = await lower();
	const feature = tabs([joint]);
	const always = ['tab-slot-offset-start', 'tab-slot-offset-end', 'tab-slot-protrusion'];
	assert.deepEqual(featureInputIds(feature).sort(), [...always].sort());
	const own = tabs([joint], { count: 2, width: 5, clearance: 0.2 });
	assert.deepEqual(featureInputIds(own).sort(), [...always, 'tab-slot-count', 'tab-slot-width', 'tab-slot-clearance'].sort());
	assert.equal(defaultFeatureName(feature, 1), 'Tab & Slot 2');
	assert.deepEqual(featureToolsets(feature), ['sheet']);
	assert.ok(followsSheetRule(feature) && !followsSheetRule(own));
	assert.equal(withSheetRule(own, undefined, new Map()).feature, own);
	assert.throws(() => tabSlotStep(feature), /rule/);

	const resolve = (expressions: Record<string, string>) => resolvePartFeature({ sheetRule: defaultSheetRule() }, { ...own, expressions }, new Map([['w', 7]]));
	const resolved = resolve({ 'tab-slot-count': 'w / 2', 'tab-slot-protrusion': '-w', 'tab-slot-offset-end': 'w' }).feature as TabSlotFeature;
	assert.deepEqual([resolved.count, resolved.protrusion, resolved.offsets], [4, -7, [0, 7]]);
	assert.match(resolve({ 'tab-slot-clearance': '-w' }).error!, /at least 0/);
	assert.match(resolve({ 'tab-slot-count': 'w * 100' }).error!, /200/);

	assert.deepEqual([tabSlotBodies(feature), tabSlotBodies(tabs([joint], { make: 'tabs' })), tabSlotBodies(tabs([joint], { make: 'slots' }))], [[4, 3], [4], [3]]);
	const { project } = shelf(feature);
	for (const id of [3, 4]) assert.ok(planDeletion(project, { kind: 'feature', id }, new Map())!.features.has(9), `without ${id}`);
	assert.match(lostEdgesMessage(feature, { missing: 1, total: 2 }), /^1 of 2 edges was left out: the edge or its wall/);
});

test('a part that lacks one of the sheets blocks the tabs, and then what they change', async () => {
	await ensureKernels();
	const joint = await lower();
	const feature = tabs([joint], { make: 'tabs' });
	const [plate, sheet] = shelf().project.features;
	const chain = new FeatureChain();
	assert.match(chain.missingInput(feature)!, /unavailable/);
	chain.add(sheet);
	assert.match(chain.missingInput(feature)!, /unavailable/, 'tabs are as long as the wall is thick');
	chain.add(plate);
	assert.equal(chain.missingInput(feature), undefined);
	chain.block(feature);
	assert.match(chain.missingInput(tabs([joint], { id: 10 }))!, /blocked/);
	assert.equal(chain.missingInput({ kind: 'flat_pattern', id: 11, face: joint.wall, kFactor: null, offset: [0, 0] }), undefined, 'the plate is as it was');

	const part = shelf(tabs([joint]));
	part.project.features[1].suppressed = true;
	assert.deepEqual((await planned(part)).blocked, [9]);
});

test('the panel tells what was made', async () => {
	await ensureKernels();
	const joint = await lower();
	const { steps } = await build(shelf());
	const made = found(steps, joint.edge);
	assert.equal(tabSlotSummary(made, 'both'), '2 tabs · 10 mm wide · slots 10.2 × 2.2 mm');
	assert.equal(tabSlotSummary(made, 'slots'), '2 slots · 10.2 × 2.2 mm');
	const one = { ...made.joints[0], count: 1, width: 5, slot: [5.2, 2.2] as [number, number] };
	assert.equal(tabSlotSummary({ ...made, joints: [one] }, 'tabs'), '1 tab · 5 mm wide');
	assert.equal(tabSlotSummary({ ...made, joints: [one, made.joints[0]] }, 'both'), '3 tabs on 2 edges · 5–10 mm wide · slots 5.2–10.2 × 2.2 mm');

	// The first offset is from the start the panel marks: it moves the tabs away from there.
	const { start } = made.joints[0];
	const moved = await build(shelf(tabs([joint], { count: 1, width: 10, offsets: [40, 0] })));
	const built = rebuild_part(JSON.stringify(moved.steps));
	try {
		const { centerOfMass: center } = JSON.parse(built.measure(JSON.stringify([{ kind: 'body', body: 4 }]))).items[0] as { centerOfMass: number[] };
		const tab = (center[0] * 4_840 - 50 * 4_800) / 40;
		near(Math.abs(tab - start[0]), 50);
	} finally { built.free(); }
});
