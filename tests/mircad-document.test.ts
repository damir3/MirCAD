import assert from 'node:assert/strict';
import test from 'node:test';
import { encode } from '@msgpack/msgpack';
import { BodyPartCommands, type BodyPartWorkspace } from '../frontend/src/bodyPartCommands';
import { DocumentController } from '../frontend/src/documentController';
import type { DocumentMaterial } from '../frontend/src/materials';
import { encodeMesh, meshHash } from '../frontend/src/meshData';
import { identityPose, type MeshReference } from '../frontend/src/meshReference';
import { copyPartName, documentMetadata, emptyDocument, nextPartName, partRecord, type MircadDocument, type PartRecord } from '../frontend/src/mircadDocument';
import { emptyProject, type Feature, type ProjectScene } from '../frontend/src/project';
import { readDocumentFile, readProjectFile, writeDocumentFile } from '../frontend/src/projectFile';
import type { EditorRequest } from '../frontend/src/sketchProtocol';
import { boxTriangles, meshOf } from './meshFixtures';

const noop = () => {};
const unexpectedStepImport = async () => assert.fail('Unexpected STEP import');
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

/** A binary file of `metadata`, body blocks with the given ids and mesh blocks. */
function documentFile(metadata: unknown, bodies: [number, Uint8Array][], meshes: Uint8Array[] = []): ArrayBuffer {
	const blocks: [number, number, Uint8Array][] = [[1, 0, encode(metadata)], ...bodies.map(([id, data]): [number, number, Uint8Array] => [2, id, data]),
		...meshes.map((data, index): [number, number, Uint8Array] => [3, bodies.length + index + 1, data])];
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
	base.features = [{ kind: 'step_import', id: 1, records: [record('base')] }, box(2)];
	base.bodyNames = { 1: 'Base plate' };
	const lid = emptyProject();
	lid.features = [{ kind: 'step_import', id: 1, records: [record('lid'), record('hinge')] }];
	const document: MircadDocument = {
		parameters: [{ name: 'width', expression: '40' }],
		parts: [partRecord(4, 'Base', base, scene(2)), partRecord(9, 'Lid', lid)],
		activePart: 9,
	};
	const saved = await writeDocumentFile(document);
	const read = await readDocumentFile(saved);
	assert.equal(read.activePart, 9);
	assert.deepEqual(read.parameters, [{ name: 'width', expression: '40' }]);
	assert.deepEqual(read.parts.map(({ id, name }) => ({ id, name })), [{ id: 4, name: 'Base' }, { id: 9, name: 'Lid' }]);
	assert.deepEqual(plain(read.parts[0].project.features), plain(base.features));
	assert.deepEqual(read.parts[0].project.bodyNames, { 1: 'Base plate' });
	assert.deepEqual(read.parts[0].project.parameters, []);
	assert.equal(read.parts[0].scene?.timelineMarkerAfterId, 2);
	assert.deepEqual(plain(read.parts[1].project.features), plain(lid.features));
	assert.equal(read.parts[1].scene, undefined);

	const active = await readProjectFile(saved);
	assert.deepEqual(plain(active.features), plain(lid.features));
	assert.deepEqual(active.parameters, [{ name: 'width', expression: '40' }]);
});

test('files before version 6 are not read', async () => {
	const metadata = {
		format: 'mircad', version: 5, parameters: [], sketches: [], construction: [],
		features: [{ kind: 'step_import', id: 7 }, box(8)],
	};
	await assert.rejects(readDocumentFile(documentFile(metadata, [[7, record('old')]])), /Unsupported MirCAD file version/);
	const json = new TextEncoder().encode(JSON.stringify({ format: 'mircad', version: 5, sketches: [], features: [box(1)] }));
	await assert.rejects(readDocumentFile(json.buffer), /Unsupported MirCAD file version/);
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
		await assert.rejects(readDocumentFile(documentFile(metadata, bodies)), error);
	}
});

const steel: DocumentMaterial = { id: 2, name: 'Steel', color: '#9aa3ad', opacity: 1, metalness: 0.95, roughness: 0.35, specularIntensity: 1, ior: 1.5 };
const oak: DocumentMaterial = {
	id: 5, name: 'Oak', color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.25, ior: 1.45, texture: 'oak-wood', textureScale: 1.5, density: 0.75,
};

test('a document keeps its materials once, and its parts refer to them by id', async () => {
	const base = emptyProject();
	base.features = [box(1), box(2)];
	base.bodyMaterials = { 1: 2, 2: 5 };
	base.materials = [steel, oak];
	const lid = emptyProject();
	lid.features = [box(1)];
	lid.bodyMaterials = { 1: 2 };
	const document: MircadDocument = { parameters: [], materials: [steel, oak], parts: [partRecord(1, 'Base', base), partRecord(2, 'Lid', lid)], activePart: 1 };
	assert.equal('materials' in document.parts[0].project, false, 'A stored part leaves the materials to the document');
	const contents = await writeDocumentFile(document);
	const read = await readDocumentFile(contents);
	assert.deepEqual(read.materials, [steel, oak]);
	assert.deepEqual(read.parts.map(part => part.project.bodyMaterials), [{ 1: 2, 2: 5 }, { 1: 2 }]);
	assert.equal(read.parts.some(part => 'materials' in part.project), false);
	const opened = await readProjectFile(contents);
	assert.deepEqual(opened.materials, [steel, oak], 'The working project carries the document materials');
});

test('a body with a missing material opens with the default look, and one with an appearance of its own is invalid', async () => {
	const part = emptyProject();
	part.features = [box(1), box(2)];
	part.bodyMaterials = { 1: 3, 2: 2 };
	const missing = await readDocumentFile(await writeDocumentFile({ parameters: [], materials: [steel], parts: [partRecord(1, 'Part', part)], activePart: 1 }));
	assert.deepEqual(missing.parts[0].project.bodyMaterials, { 2: 2 });
	part.bodyMaterials = { 1: { color: '#ff0000', opacity: 1, metalness: 0, roughness: 0.5 } } as unknown as Record<number, number>;
	await assert.rejects(readDocumentFile(await writeDocumentFile({ parameters: [], parts: [partRecord(1, 'Part', part)], activePart: 1 })), /Invalid body material/);
});

test('part names count up and copies take the next free number', () => {
	const parts: PartRecord[] = [partRecord(1, 'Part 1', emptyProject()), partRecord(2, 'Gear', emptyProject()), partRecord(3, 'Gear (2)', emptyProject())];
	assert.equal(nextPartName(parts), 'Part 4');
	assert.equal(copyPartName(parts, 'Gear'), 'Gear (3)');
	assert.equal(copyPartName(parts, 'Gear (2)'), 'Gear (3)');
	assert.equal(emptyDocument().parts[0].name, 'Part 1');
});

function partsController(assemblyCamera?: ProjectScene['camera']) {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const opened: { partChanged?: true; assemblyCamera?: ProjectScene['camera']; scene?: ProjectScene; restore?: unknown }[] = [];
	let marker: number | null = null;
	const controller = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true,
		inModelMode: () => true,
		canSave: () => true,
		canRestore: () => true,
		closeInteractions: noop,
		setName: noop,
		beginSave: () => noop,
		confirmReplace: async () => 'discard',
		captureScene: () => scene(marker),
		captureAssemblyCamera: () => assemblyCamera,
		selectedSketch: () => undefined,
		changed: noop,
		opened: source => opened.push(source),
		created: noop,
		show: noop,
	}, () => requests.length + 1, request => requests.push(request), unexpectedStepImport);
	const complete = () => controller.completeOpen(requests.at(-1)!.request, []);
	return { controller, requests, opened, complete, setMarker: (value: number | null) => { marker = value; } };
}

test('opening a file delivers its assembly camera independently of the part camera and previous file', async () => {
	const camera: ProjectScene['camera'] = {
		projection: 'perspective', position: [40, -20, 35], target: [5, 3, 2], center: [0.1, -0.2],
		near: 0.1, far: 1000, zoom: 1.5, framingPlaneZ: 2,
	};
	const partCamera: ProjectScene['camera'] = { ...camera, projection: 'orthographic', halfHeight: 12, position: [0, 0, 100] };
	const { controller, opened, complete } = partsController(camera);
	controller.editAssembly(() => {});
	controller.mode = 'assembly';
	const snapshot = controller.snapshot({ ...scene(null), camera: partCamera });
	assert.deepEqual(snapshot.assemblyCamera, camera);
	const open = async (document: MircadDocument) => {
		await controller.open(new File([await writeDocumentFile(document)], 'Assembly.mircad'));
		complete();
		return opened.at(-1);
	};
	const first = await open(snapshot);
	assert.equal(controller.mode, 'assembly');
	assert.deepEqual(first?.assemblyCamera, camera);
	assert.deepEqual(first?.scene?.camera, partCamera);
	const second = await open({ ...snapshot, assemblyCamera: undefined });
	assert.equal(controller.mode, 'assembly');
	assert.equal(second?.assemblyCamera, undefined);
	assert.deepEqual(second?.scene?.camera, partCamera);
	const model = await open({ ...snapshot, mode: 'model' });
	assert.equal(controller.mode, 'model');
	assert.equal(controller.toolset, 'solid', 'files that do not say open with the tools for solids');
	await open({ ...snapshot, mode: 'model', toolset: 'surface' });
	assert.equal(controller.toolset, 'surface');
	assert.equal(controller.snapshot(scene(null)).toolset, 'surface');
	await open({ ...snapshot, mode: 'model' });
	assert.equal(controller.toolset, 'solid');
	assert.deepEqual(model?.assemblyCamera, camera);
	const invalid = await writeDocumentFile({ ...snapshot, assemblyCamera: { ...camera, zoom: 0 } });
	await assert.rejects(readDocumentFile(invalid), /Invalid saved camera/);
});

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

test('switching parts carries the document materials, and dropping one takes it off the other parts', () => {
	const { controller, complete } = partsController();
	controller.project.features.push(box(1));
	controller.project.materials = [steel];
	controller.project.bodyMaterials = { 1: 2 };
	const lid = controller.createPart('Lid')!;
	assert.equal(controller.activatePart(lid), true);
	complete();
	assert.deepEqual(controller.project.materials, [steel]);
	assert.equal('materials' in controller.parts[0].project, false);
	controller.project.features.push(box(1), box(2));
	controller.project.bodyMaterials = { 1: 2, 2: 2 };
	assert.deepEqual([...controller.materialUsage()], [[2, 3]]);

	controller.removeMaterialReferences(new Set([2]));
	assert.equal(controller.parts[0].project.bodyMaterials, undefined, 'The other part no longer refers to it');
	assert.deepEqual(controller.project.bodyMaterials, { 1: 2, 2: 2 }, 'The caller changes the active part');
	assert.deepEqual(controller.snapshot().materials, [steel]);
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

test('a STEP file of one part names its part after the file, and saving writes every part', async () => {
	let saved: ArrayBuffer | undefined;
	const handle = {
		name: 'Gearbox.mircad',
		createWritable: async () => ({ write: async (contents: ArrayBuffer) => { saved = contents; }, close: async () => {} }),
	} as FileSystemFileHandle;
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const controller = new DocumentController({ pickProjectFile: async () => handle, download: noop }, {
		editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
		closeInteractions: noop, setName: noop, beginSave: () => noop,
		confirmReplace: async () => 'discard', captureScene: () => scene(null), selectedSketch: () => undefined,
		changed: noop, opened: noop, created: noop, show: noop,
	}, () => requests.length + 1, request => requests.push(request), async () => ({ bodies: [{ name: 'Shell', record: record('housing') }] }));
	await controller.open(new File(['ISO-10303-21;'], 'Housing.step'));
	controller.completeOpen(requests.at(-1)?.request ?? 1, []);
	assert.deepEqual(controller.parts.map(part => part.name), ['Housing']);

	controller.createPart();
	assert.equal(await controller.save(), true);
	assert.ok(saved);
	const read = await readDocumentFile(saved);
	assert.deepEqual(read.parts.map(part => part.name), ['Housing', 'Part 2']);
	assert.deepEqual(plain(read.parts[0].project.features), plain([{ kind: 'step_import', id: 1, name: 'Housing', records: [record('housing')] }]));

	await controller.open(new File([saved], 'Gearbox.mircad'));
	controller.completeOpen(requests.at(-1)!.request, []);
	assert.deepEqual(controller.parts.map(part => part.name), ['Housing', 'Part 2']);
	assert.equal(controller.activePartId, 1);
	assert.equal(controller.history.dirty, false);
});

function bodyPartSetup(revision = 3) {
	const { controller, complete } = partsController();
	controller.project.features.push(box(1), box(2, 4));
	controller.project.materials = [{ id: 3, name: 'Red', color: '#ff0000', opacity: 1, metalness: 0, roughness: 0.5 }];
	controller.project.bodyMaterials = { 2: 3 };
	const queries: { revision: number; bodies: number[] }[] = [];
	const rebuilds: number[] = [];
	const messages: string[] = [];
	const model = { bodies: [{ id: 1 }, { id: 2 }], solidRevision: revision as number | undefined, revision, rolledBackFeatureId: undefined as number | undefined,
		rebuild: async () => { rebuilds.push(1); } };
	let nextId = 10;
	const commands = new BodyPartCommands({
		documents: controller,
		modelBuild: model as unknown as BodyPartWorkspace['modelBuild'],
		modelWorker: { bodyRecords: async (revision, bodies) => { queries.push({ revision, bodies }); return bodies.map(body => record(`body ${body}`)); } },
		bodyName: id => (id === 1 ? 'Base' : 'Lid'),
		newId: () => nextId++,
		insertFeature: feature => controller.project.features.push(feature),
		available: () => true,
		show: message => messages.push(message),
	});
	return { controller, complete, commands, model, queries, rebuilds, messages };
}

test('copying a body makes a part that starts from its solid, with its name and appearance', async () => {
	const { controller, commands, queries, rebuilds } = bodyPartSetup();
	await commands.copyToNewParts([2], false);
	assert.deepEqual(queries, [{ revision: 3, bodies: [2] }]);
	assert.deepEqual(controller.parts.map(part => part.name), ['Part 1', 'Lid']);
	const copy = controller.parts[1].project;
	assert.deepEqual(plain(copy.features), plain([{ kind: 'step_import', id: 1, records: [record('body 2')] }]));
	assert.deepEqual(copy.bodyNames, { 1: 'Lid' });
	assert.deepEqual(copy.bodyMaterials, { 1: 3 }, 'The copy refers to the same document material');
	assert.equal('materials' in copy, false);
	assert.equal(controller.project.features.length, 2, 'Copying leaves the source part alone');
	assert.deepEqual(rebuilds, []);
	assert.equal(controller.activePartId, 1);
});

test('moving bodies removes them from the active part in the same undo step', async () => {
	const { controller, complete, commands, rebuilds } = bodyPartSetup();
	controller.createPart('Lid');
	await commands.copyToNewParts([1, 2], true);
	assert.deepEqual(controller.parts.map(part => part.name), ['Part 1', 'Lid', 'Base', 'Lid (2)']);
	assert.deepEqual(controller.project.features.at(-1), { kind: 'remove', id: 10, selection: [{ kind: 'body', body: 1 }, { kind: 'body', body: 2 }] });
	assert.deepEqual(rebuilds, [1]);

	controller.restore('undo', undefined);
	complete();
	assert.deepEqual(controller.parts.map(part => part.name), ['Part 1', 'Lid']);
	assert.deepEqual(controller.project.features.map(feature => feature.kind), ['primitive', 'primitive']);
});

test('bodies are not copied from a model that is building or has changed', async () => {
	const stale = bodyPartSetup();
	stale.model.solidRevision = undefined;
	assert.equal(stale.commands.canCopy([1]), false);
	await stale.commands.copyToNewParts([1], false);
	assert.deepEqual(stale.queries, []);

	const missing = bodyPartSetup();
	assert.equal(missing.commands.canCopy([7]), false);

	const changed = bodyPartSetup();
	const copying = changed.commands.copyToNewParts([1], false);
	changed.model.solidRevision = 4;
	await copying;
	assert.deepEqual(changed.controller.parts.map(part => part.name), ['Part 1']);
	assert.match(changed.messages.at(-1) ?? '', /changed before the bodies were copied/);
});

test('a document with a mesh reference keeps the mesh once, as version 7, and one without stays version 6', async () => {
	const used = meshOf(boxTriangles([0, 0, 0], [10, 20, 30])), unused = meshOf(boxTriangles([0, 0, 0], [1, 1, 1]));
	const [usedHash, unusedHash] = [await meshHash(encodeMesh(used)), await meshHash(encodeMesh(unused))];
	const meshes = new Map([[usedHash, used], [unusedHash, unused]]);
	const reference = (id: number): MeshReference => ({ id, name: `Mesh ${id}`, mesh: usedHash, pose: { ...identityPose(), position: [1, 2, 3] }, scale: 25.4, opacity: 0.5, tolerance: 0.3 });
	const base = emptyProject();
	base.features = [{ kind: 'step_import', id: 1, records: [record('base')] }];
	base.references = [reference(2), reference(3)];
	const lid = emptyProject();
	lid.references = [reference(1)];
	const document: MircadDocument = { parameters: [], parts: [partRecord(1, 'Base', base), partRecord(2, 'Lid', lid)], activePart: 1, meshes };
	const read = await readDocumentFile(await writeDocumentFile(document));
	assert.deepEqual(read.parts.map(part => part.project.references), [base.references, lid.references]);
	assert.deepEqual([...read.meshes!.keys()], [usedHash], 'A mesh that nothing uses is not written');
	assert.deepEqual(read.meshes!.get(usedHash), used);
	const plainPart = partRecord(1, 'Plain', emptyProject());
	const without = await writeDocumentFile({ parameters: [], parts: [plainPart], activePart: 1, meshes });
	assert.equal(new Uint8Array(without)[8], 1, 'It has only the block of the project');
	assert.equal((await readDocumentFile(without)).meshes, undefined);
	assert.equal((documentMetadata({ parameters: [], parts: [plainPart], activePart: 1, meshes }, () => 1) as { version: number }).version, 6);
	assert.equal((documentMetadata(document, () => 1) as { version: number }).version, 7);
	await assert.rejects(writeDocumentFile({ ...document, meshes: undefined }), /mesh of the document is missing/);
});

test('mesh blocks must be whole and match the references', async () => {
	const mesh = encodeMesh(meshOf(boxTriangles([0, 0, 0], [1, 1, 1])));
	const hash = await meshHash(mesh);
	const file = (change: object = {}, meshes = [mesh], version = 7) => documentFile({
		format: 'mircad', version, parameters: [], activePart: 1,
		parts: [{ id: 1, name: 'Part 1', project: { sketches: [], features: [], construction: [], references: [{ id: 1, name: 'Mesh', mesh: hash, ...{ pose: identityPose(), scale: 1 }, ...change }] } }],
	}, [], meshes);
	assert.equal((await readDocumentFile(file())).meshes?.size, 1);
	const damaged = mesh.slice();
	damaged[30] ^= 1;
	await assert.rejects(readDocumentFile(file({}, [damaged])), /mesh/i);
	await assert.rejects(readDocumentFile(file({}, [mesh.subarray(0, 50)])), /Invalid mesh/);
	await assert.rejects(readDocumentFile(file({}, [])), /mesh is missing/);
	await assert.rejects(readDocumentFile(file({}, [mesh, encodeMesh(meshOf(boxTriangles([0, 0, 0], [2, 2, 2])))])), /Unexpected mesh/);
	await assert.rejects(readDocumentFile(file({}, [mesh], 6)), /Unsupported/);
	for (const change of [{ scale: 0 }, { mesh: 'x' }, { pose: { position: [0, 0], rotation: [0, 0, 0, 1] } }, { pose: { position: [0, 0, 0], rotation: [0, 0, 0, 2] } }, { opacity: 4 }, { tolerance: 0 }, { tolerance: '1' }, { name: ' ' }]) {
		await assert.rejects(readDocumentFile(file(change)), /Invalid mesh reference/, JSON.stringify(change));
	}
});
