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
import { defaultSlotRelief, defaultTabCorners, type EdgePick, type FaceKey, type ModelStep, type SlotRelief, type TabJoint, type TabSlotMade, type TabSlotStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { parameterGraph } from '../frontend/src/parameters';
import { emptyProject, FeatureChain, featureToolsets, planDeletion, readProject, regionReference, tabSlotBodies, type Feature, type FlangeFeature, type Project, type TabSlotFeature } from '../frontend/src/project';
import { defaultSheetRule, ensureSheetRule, followsSheetRule, withSheetRule } from '../frontend/src/sheetRule';
import type { SketchState } from '../frontend/src/sketchProtocol';
import { tabSlotSummary } from '../frontend/src/tabSlotController';
import { tabSlotArrows } from '../frontend/src/tabSlotGizmo';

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
	kind: 'tab_slot', id: 9, joints, make: 'both', layout: 'tabs', ends: 'gaps', count: null, width: null, offsets: [0, 0], protrusion: 0, clearance: null,
	tabCorners: defaultTabCorners(), slotRelief: defaultSlotRelief(), ...changes,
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
	part.project.sheetRule!.clearance = -0.075;
	await check(-0.075);
	own.clearance = 0;
	await check(0);
	Object.assign(own, { count: 3, width: 8 });
	await check(0, 3, 8);
	// The corners of the tabs, and room for a cutter in those of the slots.
	own.tabCorners = { shape: 'chamfer', size: 2 };
	own.slotRelief = { shape: 'rounded', cutter: 2 };
	const { volumes } = await build(part);
	near(volumes.get(4)!, 4_800 + 3 * (8 * 2 - 4) * 2);
	near(volumes.get(3)!, 12_000 - 3 * (8 * 2 + Math.PI) * 2);
	own.make = 'slots';
	near((await build(part)).volumes.get(4)!, 4_800);
});

test('fingers go over all of the edge, as wide as their number makes them', async () => {
	await ensureKernels();
	const joint = await lower();
	// A width from before they were fingers is kept, and does not count.
	for (const [ends, count, width, changes] of [
		['gaps', 2, 12, {}], ['fingers', 2, 20, {}], ['gaps', 3, 50 / 7, { offsets: [4, 6] }], ['fingers', 3, 12, { width: 5 }],
	] as [TabSlotFeature['ends'], number, number, Partial<TabSlotFeature>][]) {
		const { volumes, lost } = await build(shelf(tabs([joint], { layout: 'fingers', ends, count, ...changes })));
		assert.deepEqual(lost, []);
		near(volumes.get(4)!, 4_800 + count * width * 4);
		near(volumes.get(3)!, 12_000 - count * (width + 0.2) * 2.2 * 2);
	}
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
		name: 'Shelf', make: 'tabs', count: 3, width: 8, offsets: [1, 2.5], protrusion: -0.5, clearance: 0, expressions: { 'tab-slot-count': '1 + 2' },
		tabCorners: { shape: 'fillet', size: 1.5 }, slotRelief: { shape: 'dogbone', cutter: 1 }, layout: 'fingers', ends: 'fingers',
	});
	for (const feature of [tabs([joint]), own]) {
		// The document keeps the materials, not the part.
		const { materials: _, ...saved } = plain(shelf(feature).project);
		assert.deepEqual(plain(readProject(JSON.stringify(saved))), saved);
	}
	const broken = (changes: object) => () => readProject(JSON.stringify(shelf({ ...own, expressions: undefined, ...changes } as Feature).project));
	assert.doesNotThrow(broken({}));
	assert.doesNotThrow(broken({ clearance: -0.075 }));
	for (const changes of [
		{ joints: [] }, { joints: [joint, joint] }, { joints: [{ edge: joint.edge }] }, { joints: [{ edge: joint.edge, wall: null }] },
		{ joints: [{ ...joint, wall: { ...joint.wall, body: 77 } }] }, { make: 'all' }, { layout: 'box' }, { ends: 'none' }, { count: 0 }, { count: 1.5 }, { count: 201 }, { width: 0 },
		{ offsets: [1] }, { offsets: [-1, 0] }, { protrusion: null }, { clearance: -1e7 }, { clearance: '-1' }, { clearance: undefined },
		{ tabCorners: { shape: 'round', size: 1 } }, { tabCorners: { shape: 'none', size: 0 } }, { slotRelief: { shape: 'dogbone' } }, { slotRelief: { shape: 'square', cutter: 2 } },
	]) assert.throws(broken(changes), undefined, JSON.stringify(changes));
});

test('tabs saved before they had corners and a layout are sharp and apart', async () => {
	await ensureKernels();
	const { project } = shelf(tabs([await lower()]));
	const saved = plain(project);
	const old = saved.features[2] as Partial<TabSlotFeature>;
	delete old.tabCorners;
	delete old.slotRelief;
	delete old.layout;
	delete old.ends;
	const read = readProject(JSON.stringify(saved)).features[2] as TabSlotFeature;
	assert.deepEqual([read.layout, read.ends, read.tabCorners, read.slotRelief], ['tabs', 'gaps', { shape: 'none', size: 1 }, { shape: 'none', cutter: 2 }]);
});

test('the arrows stand at a tab and at the ends of the edge, and stop where no more fits', async () => {
	await ensureKernels();
	const { edge } = await lower();
	const { steps } = await build(shelf());
	const arrows = (changes: Partial<TabSlotStep>) => {
		const { joints: [joint] } = found(steps, edge, changes);
		const step = { ...tabSlotStep(tabs([], { clearance: 0.1 })), ...changes };
		return { joint, arrows: tabSlotArrows({ joint, step }) };
	};
	const { joint, arrows: [width, start, end] } = arrows({ count: 2, offsets: [5, 15], protrusion: 1 });
	assert.deepEqual(plain([joint.edge, joint.out]), [60, [0, 0, -1]]);
	assert.deepEqual([width, start, end].map(({ value, label }) => [label, value]), [['Width', 10], ['Start', 5], ['End', 15]]);
	// The edge is at z 2, and a tab comes 3 mm out of it. The first of two is a quarter of the way.
	const way = joint.along[0];
	assert.deepEqual(width.origin.toArray(), [joint.start[0] + 15 * way, joint.start[1], -1]);
	assert.deepEqual(end.origin.toArray(), [joint.start[0] + 60 * way, joint.start[1], 2]);
	assert.deepEqual([start.direction.x, end.direction.x], [way, -way]);
	assert.equal(arrows({ make: 'slots' }).arrows[0].origin.z, 2);

	// The kernel takes the values at the limits, and none that is more than a tenth past them.
	const reliefs: SlotRelief[] = [{ shape: 'none', cutter: 2 }, { shape: 'dogbone', cutter: 2 }, { shape: 'rounded', cutter: 2 }];
	const tabCorners = { shape: 'chamfer', size: 1.5 } as const;
	for (const clearance of [0.1, -0.1]) for (const slotRelief of reliefs) for (const sizes of [{ count: 1, width: 10 }, { count: 3, width: 10 }, { count: 3, width: null }, { count: null, width: 10 }, { count: null, width: null }]) {
		// A cutter of 2 mm does not go into a slot that is tighter than the sheet.
		const given = { ...sizes, clearance, slotRelief: { ...slotRelief, cutter: 1.5 }, tabCorners, offsets: [5, 5] as [number, number] };
		const [{ min: thinnest, max: widest }, { max: farthest }] = arrows(given).arrows as Required<ReturnType<typeof tabSlotArrows>[number]>[];
		const label = JSON.stringify(given);
		for (const [fits, beyond] of [[{ width: widest }, { width: widest + 0.11 }], [{ width: thinnest }, { width: thinnest - 0.11 }], [{ offsets: [farthest, 5] }, { offsets: [farthest + 0.11, 5] }]] as [Partial<TabSlotStep>, Partial<TabSlotStep>][]) {
			assert.doesNotThrow(() => found(steps, edge, { ...given, ...fits }), label);
			if (sizes.width !== null || 'width' in beyond) assert.throws(() => found(steps, edge, { ...given, ...beyond }), undefined, label);
		}
	}
});

test('fingers have arrows for the offsets alone, which stop where the fingers get too thin', async () => {
	await ensureKernels();
	const { edge } = await lower();
	const { steps } = await build(shelf());
	const reliefs: SlotRelief[] = [{ shape: 'none', cutter: 2 }, { shape: 'dogbone', cutter: 2 }, { shape: 'rounded', cutter: 2 }];
	for (const clearance of [0.1, -0.1]) for (const slotRelief of reliefs) for (const ends of ['gaps', 'fingers'] as const) for (const count of [2, 3]) {
		const given: Partial<TabSlotStep> = { layout: 'fingers', ends, count, clearance, slotRelief: { ...slotRelief, cutter: 1.5 }, tabCorners: { shape: 'chamfer', size: 1.5 }, offsets: [5, 5] };
		const { joints: [joint] } = found(steps, edge, given);
		const arrows = tabSlotArrows({ joint, step: { ...tabSlotStep(tabs([], { clearance: 0.1 })), ...given } });
		assert.deepEqual(arrows.map(({ key }) => key), ['start', 'end']);
		const farthest = arrows[0].max!, label = JSON.stringify(given);
		assert.doesNotThrow(() => found(steps, edge, { ...given, offsets: [farthest, 5] }), label);
		assert.throws(() => found(steps, edge, { ...given, offsets: [farthest + 0.11, 5] }), undefined, label);
	}
});

test('a rule saved before there were slots gets a clearance', () => {
	const project = plain(shelf().project);
	delete (project.sheetRule as Partial<typeof project.sheetRule>)!.clearance;
	assert.equal(readProject(JSON.stringify(project)).sheetRule!.clearance, 0.1);
	project.sheetRule!.clearance = -0.075;
	assert.equal(readProject(JSON.stringify(project)).sheetRule!.clearance, -0.075);
	project.sheetRule!.clearance = -1e7;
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
	// A size counts only where something is made with it.
	const shaped = { tabCorners: { shape: 'fillet', size: 1 }, slotRelief: { shape: 'dogbone', cutter: 1 } } as const;
	for (const [make, more] of [['both', ['tab-slot-corner-size', 'tab-slot-cutter']], ['tabs', ['tab-slot-corner-size']], ['slots', ['tab-slot-cutter']]] as const) {
		assert.deepEqual(featureInputIds(tabs([joint], { ...shaped, make })).sort(), [...always, ...more].sort());
	}
	assert.ok(!featureInputIds(tabs([joint], { layout: 'fingers', width: 5 })).includes('tab-slot-width'));
	assert.equal(defaultFeatureName(feature, 1), 'Tab & Slot 2');
	assert.deepEqual(featureToolsets(feature), ['sheet']);
	assert.ok(followsSheetRule(feature) && !followsSheetRule(own));
	assert.equal(withSheetRule(own, undefined, new Map()).feature, own);
	assert.throws(() => tabSlotStep(feature), /rule/);

	const resolve = (expressions: Record<string, string>) => resolvePartFeature({ sheetRule: defaultSheetRule() }, { ...own, expressions }, new Map([['w', 7]]));
	const resolved = resolve({ 'tab-slot-count': 'w / 2', 'tab-slot-protrusion': '-w', 'tab-slot-offset-end': 'w' }).feature as TabSlotFeature;
	assert.deepEqual([resolved.count, resolved.protrusion, resolved.offsets], [4, -7, [0, 7]]);
	assert.equal((resolve({ 'tab-slot-clearance': '-w / 70' }).feature as TabSlotFeature).clearance, -0.1);
	assert.match(resolve({ 'tab-slot-offset-end': '-w' }).error!, /at least 0/);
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
	const both = { make: 'both', layout: 'tabs' } as const;
	assert.equal(tabSlotSummary(made, both), '2 tabs · 10 mm wide · slots 10.2 × 2.2 mm');
	assert.equal(tabSlotSummary(made, { ...both, make: 'slots' }), '2 slots · 10.2 × 2.2 mm');
	assert.equal(tabSlotSummary(made, { ...both, layout: 'fingers' }), '2 fingers · 10 mm wide · slots 10.2 × 2.2 mm');
	const one = { ...made.joints[0], count: 1, width: 5, slot: [5.2, 2.2] as [number, number] };
	assert.equal(tabSlotSummary({ ...made, joints: [one] }, { ...both, make: 'tabs' }), '1 tab · 5 mm wide');
	assert.equal(tabSlotSummary({ ...made, joints: [one, made.joints[0]] }, both), '3 tabs on 2 edges · 5–10 mm wide · slots 5.2–10.2 × 2.2 mm');
	assert.equal(tabSlotSummary({ ...made, joints: [{ ...one, slot: [5.2, 3.66], angle: 60 }] }, both), '1 tab · 5 mm wide · slots 5.2 × 3.66 mm · at\u00a060°');
	assert.equal(tabSlotSummary({ ...made, joints: [{ ...one, angle: 60 }, { ...one, angle: 90 }] }, { ...both, make: 'tabs' }), '2 tabs on 2 edges · 5 mm wide · at\u00a060–90°');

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
