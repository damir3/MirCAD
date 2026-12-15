import assert from 'node:assert/strict';
import test from 'node:test';
import { encode } from '@msgpack/msgpack';
import { DocumentController } from '../frontend/src/documentController';
import { copyPartName, emptyDocument, nextPartName, partRecord, type MircadDocument, type PartRecord } from '../frontend/src/mircadDocument';
import { emptyProject, type Feature, type ProjectScene } from '../frontend/src/project';
import { readDocumentFile, readProjectFile, writeDocumentFile } from '../frontend/src/projectFile';
import type { EditorRequest } from '../frontend/src/sketchProtocol';

const noop = () => {};
const unexpectedStepImport = async () => assert.fail('Unexpected STEP import');
const unexpectedRecordConversion = async () => assert.fail('Unexpected imported solid conversion');
const record = (text: string) => new TextEncoder().encode(`SCBREP05 ${text}`);
/** Drop the keys a reader leaves undefined, so read features compare with written ones. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, entry) => entry instanceof Uint8Array ? [...entry] : entry));

function box(id: number, length = 2): Feature {
	return {
		kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], operation: 'new', target: null,
		shape: { type: 'box', length, width: 2, height: 2 },
	};
}

function scene(marker: number | null): ProjectScene {
	return { bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [], timelineMarkerAfterId: marker };
}

/** A binary file as MirCAD wrote it before version 6: body blocks named by their feature id. */
function versionFiveFile(metadata: unknown, bodies: [number, Uint8Array][]): ArrayBuffer {
	const blocks: [number, number, Uint8Array][] = [[1, 0, encode(metadata)], ...bodies.map(([id, data]): [number, number, Uint8Array] => [2, id, data])];
	const size = blocks.reduce((total, [, , data]) => total + 14 + data.length, 10);
	const bytes = new Uint8Array(size);
	const view = new DataView(bytes.buffer);
	bytes.set(new TextEncoder().encode('MIRCADB1'));
	view.setUint16(8, blocks.length, true);
	let offset = 10;
	for (const [type, id, data] of blocks) {
		view.setUint8(offset, type);
		view.setUint8(offset + 1, 0);
		view.setUint32(offset + 2, id, true);
		view.setUint32(offset + 6, data.length, true);
		view.setUint32(offset + 10, data.length, true);
		bytes.set(data, offset + 14);
		offset += 14 + data.length;
	}
	return bytes.buffer;
}

test('a version 6 document keeps every part, its imported solids, its scene and the shared parameters', async () => {
	const base = emptyProject();
	base.features = [{ kind: 'step_import', id: 1, record: record('base') }, box(2)];
	base.bodyNames = { 1: 'Base plate' };
	const lid = emptyProject();
	lid.features = [{ kind: 'step_import', id: 1, record: record('lid') }];
	const document: MircadDocument = {
		parameters: [{ name: 'width', expression: '40' }],
		parts: [partRecord(4, 'Base', base, scene(2)), partRecord(9, 'Lid', lid)],
		activePart: 9,
	};
	const saved = await writeDocumentFile(document);
	const read = await readDocumentFile(saved, unexpectedRecordConversion);
	assert.equal(read.legacy, undefined);
	assert.equal(read.activePart, 9);
	assert.deepEqual(read.parameters, [{ name: 'width', expression: '40' }]);
	assert.deepEqual(read.parts.map(({ id, name }) => ({ id, name })), [{ id: 4, name: 'Base' }, { id: 9, name: 'Lid' }]);
	assert.deepEqual(plain(read.parts[0].project.features), plain(base.features));
	assert.deepEqual(read.parts[0].project.bodyNames, { 1: 'Base plate' });
	assert.deepEqual(read.parts[0].project.parameters, []);
	assert.equal(read.parts[0].scene?.timelineMarkerAfterId, 2);
	assert.deepEqual(plain(read.parts[1].project.features), plain(lid.features));
	assert.equal(read.parts[1].scene, undefined);

	const active = await readProjectFile(saved, unexpectedRecordConversion);
	assert.deepEqual(plain(active.features), plain(lid.features));
	assert.deepEqual(active.parameters, [{ name: 'width', expression: '40' }]);
});

test('a version 5 binary file opens as a document with one part', async () => {
	const metadata = {
		format: 'mircad', version: 5, parameters: [{ name: 'depth', expression: '3' }], sketches: [], construction: [],
		features: [{ kind: 'step_import', id: 7 }, box(8)],
		scene: scene(7),
	};
	const read = await readDocumentFile(versionFiveFile(metadata, [[7, record('legacy')]]), unexpectedRecordConversion);
	assert.equal(read.legacy, true);
	assert.equal(read.parts.length, 1);
	assert.equal(read.activePart, read.parts[0].id);
	assert.deepEqual(read.parameters, [{ name: 'depth', expression: '3' }]);
	assert.deepEqual(plain(read.parts[0].project.features), plain([{ kind: 'step_import', id: 7, record: record('legacy') }, box(8)]));
	assert.equal(read.parts[0].scene?.timelineMarkerAfterId, 7);
});

test('a version 6 document rejects broken parts and solid blocks', async () => {
	const valid = (parts: unknown, activePart: unknown = 1) => ({ format: 'mircad', version: 6, parameters: [], activePart, parts });
	const part = (id: number, features: unknown[] = []) => ({ id, name: `Part ${id}`, project: { sketches: [], features, construction: [] } });
	const cases: [unknown, [number, Uint8Array][], RegExp][] = [
		[valid([]), [], /at least one part/],
		[valid([part(1), part(1)]), [], /Duplicate part identifier/],
		[valid([part(1)], 2), [], /active part is missing/],
		[valid([part(1, [{ kind: 'step_import', id: 1, recordBlock: 2 }])]), [[1, record('a')]], /Missing or invalid imported STEP solid/],
		[valid([part(1, [{ kind: 'step_import', id: 1, recordBlock: 1 }]), part(2, [{ kind: 'step_import', id: 1, recordBlock: 1 }])]),
			[[1, record('a')]], /Missing or invalid imported STEP solid/],
		[valid([part(1)]), [[1, record('a')]], /Unexpected imported STEP solid/],
		[valid([{ ...part(1), project: { ...part(1).project, parameters: [] } }]), [], /Invalid MirCAD part/],
		[valid([{ ...part(1), name: '  ' }]), [], /Invalid part name/],
	];
	for (const [metadata, bodies, error] of cases) {
		await assert.rejects(readDocumentFile(versionFiveFile(metadata, bodies), unexpectedRecordConversion), error);
	}
});

test('part names count up and copies take the next free number', () => {
	const parts: PartRecord[] = [partRecord(1, 'Part 1', emptyProject()), partRecord(2, 'Gear', emptyProject()), partRecord(3, 'Gear (2)', emptyProject())];
	assert.equal(nextPartName(parts), 'Part 4');
	assert.equal(copyPartName(parts, 'Gear'), 'Gear (3)');
	assert.equal(copyPartName(parts, 'Gear (2)'), 'Gear (3)');
	assert.equal(emptyDocument().parts[0].name, 'Part 1');
});

function partsController() {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const opened: { partChanged?: true; scene?: ProjectScene; restore?: unknown }[] = [];
	let marker: number | null = null;
	const controller = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true,
		inModelMode: () => true,
		canSave: () => true,
		canRestore: () => true,
		commitMaterialHistory: noop,
		closeInteractions: noop,
		setName: noop,
		beginSave: () => noop,
		confirmReplace: async () => 'discard',
		captureScene: () => scene(marker),
		selectedSketch: () => undefined,
		changed: noop,
		opened: source => opened.push(source),
		created: noop,
		show: noop,
	}, () => requests.length + 1, request => requests.push(request), unexpectedStepImport, unexpectedRecordConversion);
	const complete = () => controller.completeOpen(requests.at(-1)!.request, []);
	return { controller, requests, opened, complete, setMarker: (value: number | null) => { marker = value; } };
}

test('switching parts stores the active part and carries the document parameters', () => {
	const { controller, requests, opened, complete, setMarker } = partsController();
	controller.project.features.push(box(1));
	controller.project.parameters.push({ name: 'width', expression: '10' });
	const lid = controller.createPart('Lid');
	assert.equal(lid, 2);
	assert.deepEqual(controller.parts.map(part => part.name), ['Part 1', 'Lid']);
	assert.equal(controller.activePartId, 1);

	setMarker(1);
	assert.equal(controller.activatePart(2), true);
	assert.equal(controller.activePartId, 1, 'The switch completes after the sketches are solved');
	assert.deepEqual(requests.at(-1)?.sketches, []);
	complete();
	assert.equal(controller.activePartId, 2);
	assert.equal(controller.activePartName, 'Lid');
	assert.deepEqual(controller.project.features, []);
	assert.deepEqual(controller.project.parameters, [{ name: 'width', expression: '10' }]);
	assert.equal(opened.at(-1)?.partChanged, true);
	assert.equal(opened.at(-1)?.scene, undefined);
	assert.deepEqual(controller.parts[0].project.features, [box(1)]);
	assert.deepEqual(controller.parts[0].project.parameters, []);

	// Parameter edits in one part reach the others.
	controller.project.parameters[0].expression = '12';
	setMarker(null);
	controller.activatePart(1);
	complete();
	assert.deepEqual(controller.project.features, [box(1)]);
	assert.deepEqual(controller.project.parameters, [{ name: 'width', expression: '12' }]);
	assert.equal(opened.at(-1)?.scene?.timelineMarkerAfterId, 1);

	const document = controller.snapshot();
	assert.deepEqual(document.parameters, [{ name: 'width', expression: '12' }]);
	assert.deepEqual(document.parts.map(part => part.project.features.length), [1, 0]);
});

test('undo and redo restore the part that was active and the list of parts', () => {
	const { controller, opened, complete } = partsController();
	controller.project.features.push(box(1));
	controller.createPart('Lid');
	controller.activatePart(2);
	complete();
	const before = controller.checkpoint(undefined);
	controller.project.features.push(box(1, 5));
	controller.history.record(before);
	controller.activatePart(1);
	complete();

	// The last edit was in the lid: undo makes it active again without that edit.
	controller.restore('undo', undefined);
	complete();
	assert.equal(controller.activePartId, 2);
	assert.deepEqual(controller.project.features, []);
	assert.equal(opened.at(-1)?.partChanged, true);

	// Undoing the new part removes it and returns to the first part.
	controller.restore('undo', undefined);
	complete();
	assert.equal(controller.activePartId, 1);
	assert.deepEqual(controller.parts.map(part => part.name), ['Part 1']);
	assert.deepEqual(controller.project.features, [box(1)]);
	assert.equal(controller.history.peek('undo'), undefined);

	controller.restore('redo', undefined);
	complete();
	assert.equal(controller.activePartId, 2);
	assert.deepEqual(controller.parts.map(part => part.name), ['Part 1', 'Lid']);
	assert.deepEqual(controller.project.features, []);
	// The second redo returns to the state before the first undo: the first part active, the lid edited.
	controller.restore('redo', undefined);
	complete();
	assert.equal(controller.activePartId, 1);
	assert.deepEqual(controller.project.features, [box(1)]);
	assert.deepEqual(controller.parts[1].project.features, [box(1, 5)]);
	assert.equal(opened.at(-1)?.partChanged, true);
});

test('renaming, duplicating and deleting parts are undoable', () => {
	const { controller, complete } = partsController();
	controller.project.features.push(box(1));
	assert.equal(controller.renamePart(1, '  Body  '), true);
	assert.equal(controller.renamePart(1, 'Body'), false);
	assert.throws(() => controller.renamePart(1, ' '), /Invalid part name/);
	const copy = controller.duplicatePart(1);
	assert.deepEqual(controller.parts.map(part => part.name), ['Body', 'Body (2)']);
	assert.deepEqual(controller.parts[1].project.features, [box(1)]);

	// Deleting the active part activates its neighbor once the switch completes.
	assert.equal(controller.deletePart(1), true);
	assert.deepEqual(controller.parts.map(part => part.name), ['Body', 'Body (2)']);
	complete();
	assert.equal(controller.activePartId, copy);
	assert.deepEqual(controller.parts.map(part => part.name), ['Body (2)']);
	assert.equal(controller.deletePart(copy!), false, 'A document keeps one part');

	controller.restore('undo', undefined);
	complete();
	assert.equal(controller.activePartId, 1);
	assert.deepEqual(controller.parts.map(part => part.name), ['Body', 'Body (2)']);
	controller.restore('undo', undefined);
	complete();
	assert.deepEqual(controller.parts.map(part => part.name), ['Body']);
	controller.restore('undo', undefined);
	complete();
	assert.deepEqual(controller.parts.map(part => part.name), ['Part 1']);
});

test('a single-part file names its part after the file, and saving writes every part', async () => {
	let saved: ArrayBuffer | undefined;
	const handle = {
		name: 'Gearbox.mircad',
		createWritable: async () => ({ write: async (contents: ArrayBuffer) => { saved = contents; }, close: async () => {} }),
	} as FileSystemFileHandle;
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const controller = new DocumentController({ pickProjectFile: async () => handle, download: noop }, {
		editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
		commitMaterialHistory: noop, closeInteractions: noop, setName: noop, beginSave: () => noop,
		confirmReplace: async () => 'discard', captureScene: () => scene(null), selectedSketch: () => undefined,
		changed: noop, opened: noop, created: noop, show: noop,
	}, () => requests.length + 1, request => requests.push(request), unexpectedStepImport, unexpectedRecordConversion);
	const legacy = JSON.stringify({ format: 'mircad', version: 5, sketches: [], features: [box(1)] });
	await controller.open(new File([legacy], 'Housing.mircad'));
	controller.completeOpen(requests.at(-1)!.request, []);
	assert.deepEqual(controller.parts.map(part => part.name), ['Housing']);

	controller.createPart();
	assert.equal(await controller.save(), true);
	assert.ok(saved);
	const read = await readDocumentFile(saved, unexpectedRecordConversion);
	assert.deepEqual(read.parts.map(part => part.name), ['Housing', 'Part 2']);
	assert.deepEqual(plain(read.parts[0].project.features), plain([box(1)]));

	await controller.open(new File([saved], 'Gearbox.mircad'));
	controller.completeOpen(requests.at(-1)!.request, []);
	assert.deepEqual(controller.parts.map(part => part.name), ['Housing', 'Part 2']);
	assert.equal(controller.activePartId, 1);
	assert.equal(controller.history.dirty, false);
});
