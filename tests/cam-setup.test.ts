import assert from 'node:assert/strict';
import test from 'node:test';
import { changeToolKind, readTool, toolKinds, toolName, toolProblem, toolProfile, toolShape } from '../frontend/src/cam/camTool';
import { defaultSetup, freeToolNumber, nextSetupName, readCam, type CamData, type CamSetup } from '../frontend/src/cam/camData';
import { starterMachines } from '../frontend/src/cam/camMachine';
import { setupAxes, setupGeometry, stockText } from '../frontend/src/cam/setupGeometry';
import { addTools, loadLibrary, newTool, readLibrary, starterLibrary, storeLibrary, toolLibraryStorageKey, writeLibrary } from '../frontend/src/cam/toolLibrary';
import { DocumentController } from '../frontend/src/documentController';
import { faceSnaps, planarFace } from '../frontend/src/jointSnaps';
import { camDocumentVersion, documentMetadata, documentVersion, emptyDocument, partRecord, type MircadDocument } from '../frontend/src/mircadDocument';
import { confirmPartDeletion } from '../frontend/src/partDeletion';
import type { PartBuild } from '../frontend/src/partBuildService';
import { emptyProject, type Feature } from '../frontend/src/project';
import { readDocumentFile, writeDocumentFile } from '../frontend/src/projectFile';
import type { EditorRequest } from '../frontend/src/sketchProtocol';
import { setup as bench } from './automationBench';

const noop = () => {};
const near = (actual: readonly number[], expected: readonly number[], tolerance = 1e-6) =>
	assert.ok(actual.length === expected.length && actual.every((value, index) => Math.abs(value - expected[index]) < tolerance), `${actual} ≉ ${expected}`);

function box(id: number, [length, width, height] = [20, 10, 5], point: [number, number, number] = [0, 0, 0]): Feature {
	return {
		kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point, operation: 'new', target: null,
		shape: { type: 'box', length, width, height },
	};
}

function controller() {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const documents = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
		closeInteractions: noop, setName: noop, beginSave: () => noop,
		confirmReplace: async () => 'discard', captureScene: () => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [] }),
		selectedSketch: () => undefined, changed: noop, opened: noop, created: noop, show: noop, warn: noop,
	}, () => requests.length + 1, request => requests.push(request), async () => assert.fail());
	return { documents, requests, complete: () => documents.completeOpen(requests.at(-1)!.request, []) };
}

const addSetup = (cam: CamData, part = 1) => { cam.setups.push(defaultSetup(cam.nextId++, nextSetupName(cam.setups), part)); };
const samples = (): CamData => ({
	nextId: 9,
	tools: [newTool(3, 1, 'flat', 6), newTool(4, 2, 'bull', 8), newTool(5, 3, 'vbit', 6), newTool(6, 4, 'drill', 3.3), newTool(7, 5, 'tap', 4)],
	setups: [
		{ ...defaultSetup(1, 'Top', 1), machine: starterMachines()[4], program: 120 },
		{
			...defaultSetup(2, 'Bottom', 1), bodies: [1, 2], stock: { kind: 'cylinder', diameter: 40, height: 20, top: 0.5 }, offset: 55,
			frame: { up: { kind: 'axis', axis: '-z' }, turn: 90, origin: { kind: 'box', of: 'model', at: [0, 1, -1] } },
		},
	],
});

test('a document keeps its setups, tools and view of Manufacture', async () => {
	const camera = { position: [1, 2, 3], target: [0, 0, 0], center: [0, 0], up: [0, 0, 1], zoom: 1, height: 10 };
	const document: MircadDocument = { ...emptyDocument(), cam: samples(), mode: 'manufacture' };
	const read = await readDocumentFile(await writeDocumentFile(document));
	assert.deepEqual(read.cam, document.cam);
	assert.equal(read.mode, 'manufacture');
	assert.equal(read.camCamera, undefined);
	assert.equal(documentMetadata(document, () => 0).version, camDocumentVersion);
	assert.ok('camCamera' in documentMetadata({ ...document, camCamera: camera as never }, () => 0));
});

test('a document without setups and tools stays one that earlier builds read', () => {
	for (const cam of [undefined, { nextId: 4, tools: [], setups: [] }]) {
		const written = documentMetadata({ ...emptyDocument(), cam, mode: 'manufacture', camCamera: {} as never }, () => 0);
		assert.equal(written.version, documentVersion);
		for (const key of ['cam', 'camCamera', 'mode']) assert.ok(!(key in written), key);
	}
});

test('setups and tools of a file are checked', () => {
	const parts = new Set([1]);
	const broken = (change: (cam: CamData) => void) => {
		const cam = samples();
		change(cam);
		return () => readCam(JSON.parse(JSON.stringify(cam)), parts);
	};
	assert.deepEqual(readCam(JSON.parse(JSON.stringify(samples())), parts), samples());
	assert.throws(broken(cam => { cam.setups[0].part = 2; }), /missing part/);
	assert.throws(broken(cam => { cam.nextId = 7; }), /Duplicate/);
	assert.throws(broken(cam => { cam.setups[1].id = 3; }), /Duplicate/);
	assert.throws(broken(cam => { cam.setups[0].offset = 60; }), /Invalid milling setup/);
	assert.throws(broken(cam => { cam.setups[0].stock = { kind: 'box', side: -1, top: 0, bottom: 0 }; }), /allowance/);
	assert.throws(broken(cam => { cam.setups[0].frame.turn = 45 as never; }), /Invalid milling setup/);
	assert.throws(broken(cam => { cam.setups[0].bodies = []; }), /Invalid milling setup/);
	assert.throws(broken(cam => { cam.setups[0].frame.origin = { kind: 'point', point: { kind: 'facePoint' } } as never; }), /./);
	assert.throws(broken(cam => { cam.tools[0].diameter = 0; }), /diameter/);
	assert.throws(broken(cam => { cam.tools[1].corner = 5; }), /corner radius/);
});

test('a change of the setups is one step that undo and redo move across, without building the part again', () => {
	const { documents, requests } = controller();
	documents.editCam(cam => addSetup(cam));
	const first = documents.cam;
	documents.editCam(cam => { cam.setups[0].name = 'Top'; });
	assert.equal(first?.setups[0].name, 'Setup 1', 'History shares what it holds');
	documents.restore('undo', undefined);
	assert.equal(documents.cam?.setups[0].name, 'Setup 1');
	documents.restore('undo', undefined);
	assert.equal(documents.cam, undefined);
	assert.equal(documents.history.dirty, false);
	documents.restore('redo', undefined);
	documents.restore('redo', undefined);
	assert.equal(documents.cam?.setups[0].name, 'Top');
	assert.equal(requests.length, 0);
});

test('undoing a change of the part keeps the setups made before it', () => {
	const { documents, complete } = controller();
	documents.editCam(cam => addSetup(cam));
	const before = documents.checkpoint(undefined);
	documents.project.features.push(box(1));
	documents.history.record(before);
	documents.restore('undo', undefined);
	complete();
	assert.deepEqual(documents.project.features, []);
	assert.equal(documents.cam?.setups.length, 1);
});

test('deleting a part takes its setups with it, and undo brings them back', async () => {
	const { documents, complete } = controller();
	const lid = documents.createPart('Lid')!;
	documents.editCam(cam => { addSetup(cam, 1); addSetup(cam, lid); addSetup(cam, lid); });
	assert.equal(documents.setupUsage(lid), 2);
	let asked = '';
	await confirmPartDeletion({ ask: async ({ message }) => { asked = message; return 'cancel'; } }, documents, lid);
	assert.equal(asked, 'Delete Lid, everything in it and its 2 milling setups? You can undo this.');
	documents.deletePart(lid);
	assert.deepEqual(documents.cam?.setups.map(setup => setup.part), [1]);
	documents.restore('undo', undefined);
	assert.equal(documents.setupUsage(lid), 2);
	// The active part goes through opening its neighbor.
	documents.deletePart(1);
	complete();
	assert.deepEqual(documents.cam?.setups.map(setup => setup.part), [lid, lid]);
});

test('a file brings its setups, and another document starts without them', async () => {
	const { documents, complete } = controller();
	const file = await writeDocumentFile({ ...emptyDocument(), parts: [partRecord(1, 'Part 1', emptyProject())], cam: samples(), mode: 'manufacture' });
	assert.equal(await documents.openFile(new File([file], 'plate.mircad')), true);
	complete();
	assert.deepEqual([documents.mode, documents.cam?.setups.length, documents.cam?.tools.length], ['manufacture', 2, 5]);
	assert.deepEqual(documents.snapshot().cam, samples());
	assert.equal(await documents.create(), true);
	assert.deepEqual([documents.mode, documents.cam], ['model', undefined]);
});

test('the axes of a program are right-handed, with X along the part where it can be', () => {
	for (const up of [[0, 0, 1], [0, 0, -1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0.6, 0, 0.8]] as const) for (const turn of [0, 90, 180, 270]) {
		const [x, y, z] = setupAxes(up, turn);
		near(z, up);
		near([x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]], z);
	}
	near(setupAxes([0, 0, 1])[0], [1, 0, 0]);
	near(setupAxes([0, 0, 1], 90)[0], [0, 1, 0]);
	near(setupAxes([0, 0, -1])[1], [0, -1, 0]);
});

/** Two boxes: 20 × 10 × 5 around the origin, and a cube of 4 beside it. */
let built: Promise<PartBuild> | undefined;
const twoBoxes = () => built ??= bench().partBuild({ id: 1, name: 'Part', project: { ...emptyProject(), features: [box(1), box(2, [4, 4, 4], [30, 0, 0])] }, marker: undefined } as never);

async function geometry(change: (setup: CamSetup, build: PartBuild) => void) {
	const build = await twoBoxes();
	const setup = { ...defaultSetup(1, 'Setup 1', 1), bodies: [1] };
	change(setup, build);
	return setupGeometry(setup, build);
}

test('a stock stands around the part, and the program starts from it', async () => {
	const { model, stock, origin, problems } = await geometry(() => {});
	const [low, high] = [model!.min, model!.max];
	near(high.map((value, axis) => value - low[axis]), [20, 10, 5], 1e-4);
	near(stock!.min, [low[0] - 1, low[1] - 1, low[2]]);
	near(stock!.max, [high[0] + 1, high[1] + 1, high[2] + 1]);
	near(origin, [low[0] - 1, low[1] - 1, high[2] + 1]);
	assert.equal(stockText(stock!), '22 × 12 × 6 mm');
	assert.deepEqual(problems, []);
	const center = await geometry(setup => { setup.frame.origin = { kind: 'box', of: 'model', at: [0, 0, 1] }; });
	near(center.origin, [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, high[2]]);
});

test('turned over, the top of the stock is under the part', async () => {
	const up = await geometry(() => {});
	const { origin, axes } = await geometry(setup => { setup.frame.up = { kind: 'axis', axis: '-z' }; });
	near(axes[2], [0, 0, -1]);
	near([origin[2]], [up.model!.min[2] - 1]);
	const side = await geometry(setup => { setup.frame.up = { kind: 'axis', axis: '+x' }; });
	near(side.stock!.max.map((value, axis) => value - side.stock!.min[axis]), [12, 7, 21], 1e-4);
});

test('a block and a cylinder keep the part in their middle, and say when it does not fit', async () => {
	const block = await geometry(setup => { setup.stock = { kind: 'block', x: 30, y: 20, z: 10, top: 2 }; });
	assert.deepEqual(block.problems, []);
	near([block.stock!.min[0] + block.stock!.max[0], block.stock!.max[2]], [block.model!.min[0] + block.model!.max[0], block.model!.max[2] + 2]);
	const small = await geometry(setup => { setup.stock = { kind: 'block', x: 16, y: 20, z: 10, top: 2 }; });
	assert.deepEqual(small.problems, ['The part sticks out of the stock by 2 mm.']);
	const round = (diameter: number) => geometry(setup => { setup.stock = { kind: 'cylinder', diameter, height: 10, top: 1 }; });
	assert.deepEqual((await round(23)).problems, []);
	// Corner to corner the part is 22.36 mm.
	assert.deepEqual((await round(22)).problems, ['The part sticks out of the stock by 0.18 mm.']);
});

test('another body can be the stock, and is then not made', async () => {
	const other = await geometry(setup => { setup.bodies = 'all'; setup.stock = { kind: 'body', body: 2 }; });
	assert.deepEqual(other.bodies, [1]);
	assert.equal(other.stock!.kind, 'body');
	assert.match(other.problems[0], /sticks out/);
	assert.match((await geometry(setup => { setup.stock = { kind: 'body', body: 7 }; })).problems[0], /stock is gone/);
	assert.match((await geometry(setup => { setup.bodies = [7]; })).problems[0], /no solid/);
});

test('a face turns the program and a point places it, until they are gone', async () => {
	const build = await twoBoxes();
	const body = build.bodies.find(({ id }) => id === 1)!;
	const face = body.faceKeys.findIndex((_key, index) => (planarFace(build, 1, index)?.axis.direction[0] ?? 0) > 0.99);
	const key = body.faceKeys[face]!;
	const turned = await geometry(setup => { setup.frame.up = { kind: 'face', body: 1, face: key }; });
	near(turned.axes[2], [1, 0, 0]);
	near((await geometry(setup => { setup.frame.up = { kind: 'face', body: 1, face: key }; setup.frame.flip = true; })).axes[2], [-1, 0, 0]);
	const corner = faceSnaps(build, 1, face).find(({ reference }) => reference.kind === 'edgePoint' && reference.at === 'start')!;
	const point = corner.reference as Extract<CamSetup['frame']['origin'], { kind: 'point' }>['point'];
	const placed = await geometry(setup => { setup.frame.origin = { kind: 'point', point }; });
	near(placed.origin, corner.frame.origin);
	assert.deepEqual(placed.problems, []);
	const lost = setupGeometry({
		...defaultSetup(1, 'Setup 1', 1), frame: { up: { kind: 'face', body: 9, face: key }, turn: 0, origin: { kind: 'point', point: { ...point, body: 9 } } },
	}, build);
	assert.deepEqual(lost.problems.map(problem => /gone/.test(problem)), [true, true]);
	// What was picked comes back from a file as it was.
	const cam: CamData = { nextId: 2, tools: [], setups: [{ ...defaultSetup(1, 'A', 1), frame: { up: { kind: 'face', body: 1, face: key }, flip: true, turn: 0, origin: { kind: 'point', point } } }] };
	assert.deepEqual(readCam(JSON.parse(JSON.stringify(cam)), new Set([1])), JSON.parse(JSON.stringify(cam)));
});

test('tools of every kind are sound and cut as the simulation has them', () => {
	for (const kind of toolKinds) for (const diameter of [0.5, 1, 3.3, 6, 20]) {
		const tool = newTool(1, 1, kind, diameter);
		assert.equal(toolProblem(tool), undefined, `${kind} ${diameter}`);
		assert.deepEqual(readTool(JSON.parse(JSON.stringify(tool))), tool);
		if (kind !== 'tap') assert.equal(toolShape(tool).diameter, diameter);
		const { cutter, holder } = toolProfile(tool);
		assert.ok(cutter.every(([radius, height]) => radius >= 0 && radius <= diameter / 2 + 1e-9 && height >= 0));
		near([holder.at(-1)![1]], [tool.stickout + tool.holder.length]);
	}
	assert.deepEqual(toolShape(newTool(1, 1, 'drill', 8)), { kind: 'cone', diameter: 8, angle: 118, tip: 0 });
	assert.equal(toolName(newTool(1, 1, 'tap', 4)), 'M4×0.7 Tap');
	// It follows a drill of 3.3 mm, and its thread is no cut into the part.
	near([(toolShape(newTool(1, 1, 'tap', 4)) as { diameter: number }).diameter], [3.24225]);
	assert.equal(toolName(changeToolKind(newTool(1, 1, 'flat', 6), 'vbit')), 'Ø6 90° V-Bit');
	assert.match(toolProblem({ ...newTool(1, 1, 'flat', 6), cutLength: 99 })!, /stickout/);
	assert.match(toolProblem({ ...newTool(1, 1, 'flat', 6), diameter: NaN })!, /diameter/);
	assert.deepEqual([freeToolNumber([newTool(1, 1, 'flat', 6), newTool(2, 3, 'flat', 6)], 1), freeToolNumber([], 7)], [2, 7]);
});

test('the library goes to a file and to the browser and comes back', () => {
	const starter = starterLibrary();
	for (const tool of starter.tools) assert.equal(toolProblem(tool), undefined, toolName(tool));
	assert.deepEqual(readLibrary(writeLibrary(starter.tools)), starter.tools);
	for (const text of ['', '[]', '{"format":"other","tools":[]}']) assert.throws(() => readLibrary(text), /not a tool library/);

	const kept = new Map<string, string>();
	const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
	assert.deepEqual(loadLibrary(storage), starter);
	storeLibrary(addTools({ nextId: 1, tools: [] }, starter.tools.slice(0, 2)), storage);
	assert.deepEqual(loadLibrary(storage).tools, starter.tools.slice(0, 2));
	storeLibrary({ nextId: 1, tools: [] }, storage);
	assert.deepEqual(loadLibrary(storage).tools, [], 'An emptied library stays empty');
	kept.set(toolLibraryStorageKey, 'broken');
	assert.deepEqual(loadLibrary(storage), starter);
	assert.ok([...kept.values()].includes('broken') && kept.size === 2, 'What could not be read is kept aside');
	assert.equal(storeLibrary(starter, { setItem: () => { throw new Error('full'); } }), false);
});
