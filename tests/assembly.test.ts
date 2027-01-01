import assert from 'node:assert/strict';
import test from 'node:test';
import {
	addOccurrence, anglesRotation, emptyAssembly, identityPose, movePose, occurrenceName, poseAngles, readAssembly, type Pose,
} from '../frontend/src/assembly';
import { DocumentController } from '../frontend/src/documentController';
import { emptyDocument, partRecord, type MircadDocument } from '../frontend/src/mircadDocument';
import { emptyProject, type Feature } from '../frontend/src/project';
import { readDocumentFile, writeDocumentFile } from '../frontend/src/projectFile';
import type { EditorRequest } from '../frontend/src/sketchProtocol';

const noop = () => {};
const near = (actual: readonly number[], expected: readonly number[], tolerance = 1e-9) =>
	assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) < tolerance), `${actual} ≉ ${expected}`);

function box(id: number): Feature {
	return {
		kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], operation: 'new', target: null,
		shape: { type: 'box', length: 2, width: 2, height: 2 },
	};
}

function controller() {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const opened: unknown[] = [];
	const documents = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
		closeInteractions: noop, setName: noop, beginSave: () => noop,
		confirmReplace: async () => 'discard', captureScene: () => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [] }),
		selectedSketch: () => undefined, changed: noop, opened: source => opened.push(source), created: noop, show: noop,
	}, () => requests.length + 1, request => requests.push(request), async () => assert.fail(), async () => assert.fail());
	return { documents, requests, opened, complete: () => documents.completeOpen(requests.at(-1)!.request, []) };
}

test('components count up per part and keep their numbers', () => {
	const assembly = emptyAssembly();
	const first = addOccurrence(assembly, 1);
	const second = addOccurrence(assembly, 1);
	const lid = addOccurrence(assembly, 2);
	assert.equal(first.grounded, true, 'The first component is grounded');
	assert.equal(second.grounded, undefined);
	assembly.occurrences.splice(0, 1);
	const third = addOccurrence(assembly, 1);
	const parts = [{ id: 1, name: 'Base' }, { id: 2, name: 'Lid' }];
	assert.deepEqual([second, lid, third].map(entry => occurrenceName(entry, parts)), ['Base:2', 'Lid:1', 'Base:3']);
	assert.deepEqual(assembly.occurrences.map(entry => entry.id), [2, 3, 4]);
});

test('moving a pose turns it about the pivot, then shifts it', () => {
	const pose: Pose = { position: [10, 0, 0], rotation: [0, 0, 0, 1] };
	const turned = movePose(pose, [0, 0, 0], [0, 0, 5], [0, 0, 90]);
	near(turned.position, [0, 10, 5]);
	near(poseAngles(turned), [0, 0, 90], 1e-6);
	near(anglesRotation([0, 0, 90]), [0, 0, Math.SQRT1_2, Math.SQRT1_2]);
	near(poseAngles({ position: [0, 0, 0], rotation: anglesRotation([30, -20, 45]) }), [30, -20, 45], 1e-6);
});

test('assembly data is checked when read', () => {
	const valid = { occurrences: [{ id: 1, part: 1, index: 1, pose: identityPose(), grounded: true }], nextId: 2 };
	assert.deepEqual(readAssembly(valid, new Set([1])).occurrences[0].grounded, true);
	assert.throws(() => readAssembly(valid, new Set([2])), /missing part/);
	assert.throws(() => readAssembly({ ...valid, nextId: 1 }, new Set([1])), /Invalid assembly/);
	assert.throws(() => readAssembly({ ...valid, occurrences: [{ ...valid.occurrences[0], pose: { position: [0, 0], rotation: [0, 0, 0, 1] } }] }, new Set([1])), /position/);
	const scaled = readAssembly({ ...valid, occurrences: [{ ...valid.occurrences[0], pose: { position: [0, 0, 0], rotation: [0, 0, 0, 2] } }] }, new Set([1]));
	assert.deepEqual(scaled.occurrences[0].pose.rotation, [0, 0, 0, 1]);
});

test('a document saves its assembly and the workspace it was in', async () => {
	const assembly = emptyAssembly();
	addOccurrence(assembly, 1);
	addOccurrence(assembly, 2, { position: [5, 0, 0], rotation: [0, 0, 0, 1] });
	const document: MircadDocument = {
		...emptyDocument(),
		parts: [partRecord(1, 'Base', { ...emptyProject(), features: [box(1)] }), partRecord(2, 'Lid', emptyProject())],
		assembly, mode: 'assembly',
	};
	const read = await readDocumentFile(await writeDocumentFile(document));
	assert.deepEqual(read.assembly, assembly);
	assert.equal(read.mode, 'assembly');
	const model = await readDocumentFile(await writeDocumentFile({ ...emptyDocument(), mode: 'model' }));
	assert.equal(model.assembly, undefined);
	assert.equal(model.mode, undefined);
});

test('assembly edits undo without reopening the active part', () => {
	const { documents, requests } = controller();
	documents.project.features.push(box(1));
	assert.equal(documents.assembly, undefined);
	documents.editAssembly(assembly => { addOccurrence(assembly, 1); });
	documents.editAssembly(assembly => { assembly.occurrences[0].pose.position = [1, 2, 3]; });
	assert.deepEqual(documents.assembly?.occurrences[0].pose.position, [1, 2, 3]);

	documents.restore('undo', undefined);
	assert.equal(requests.length, 0, 'The part stays open');
	assert.deepEqual(documents.assembly?.occurrences[0].pose.position, [0, 0, 0]);
	documents.restore('undo', undefined);
	assert.equal(documents.assembly, undefined);
	documents.restore('redo', undefined);
	documents.restore('redo', undefined);
	assert.deepEqual(documents.assembly?.occurrences[0].pose.position, [1, 2, 3]);
	assert.equal(requests.length, 0);
	assert.equal(documents.usage(1), 1);
});

test('undoing a part edit from the assembly reopens the part and keeps the assembly', () => {
	const { documents, requests, complete } = controller();
	documents.editAssembly(assembly => { addOccurrence(assembly, 1); });
	const before = documents.checkpoint(undefined);
	documents.project.features.push(box(1));
	documents.history.record(before);
	documents.restore('undo', undefined);
	assert.equal(requests.length, 1);
	complete();
	assert.deepEqual(documents.project.features, []);
	assert.equal(documents.assembly?.occurrences.length, 1);
});

test('deleting a part removes its components, and undo brings them back', () => {
	const { documents } = controller();
	const lid = documents.createPart('Lid')!;
	documents.editAssembly(assembly => {
		addOccurrence(assembly, 1);
		addOccurrence(assembly, lid);
		addOccurrence(assembly, lid);
	});
	assert.equal(documents.usage(lid), 2);
	documents.deletePart(lid);
	assert.deepEqual(documents.assembly?.occurrences.map(entry => entry.part), [1]);
	documents.restore('undo', undefined);
	assert.equal(documents.usage(lid), 2);
	assert.deepEqual(documents.parts.map(part => part.name), ['Part 1', 'Lid']);
});

test('a part builds to its timeline marker, once per content', async () => {
	const { activeFeatureCount, PartBuildService } = await import('../frontend/src/partBuildService');
	const project = { ...emptyProject(), features: [box(1), box(2), box(3)] };
	assert.equal(activeFeatureCount(project, undefined), 3);
	assert.equal(activeFeatureCount(project, null), 0);
	assert.equal(activeFeatureCount(project, 2), 2);
	assert.equal(activeFeatureCount(project, 3), 3, 'A marker after the last item is the end');
	assert.equal(activeFeatureCount(project, 99), 3);

	const built: number[][] = [];
	const builds = new PartBuildService({
		resolveSketches: async () => [],
		solveProjection: async () => assert.fail(),
		worker: {
			buildPart: async steps => {
				built.push(steps.map(step => step.id));
				return { bodies: [] };
			},
			pointSource: async () => assert.fail(),
			projectFace: async () => assert.fail(),
			bodyIds: async () => assert.fail(),
		},
	});
	await builds.build(project, 2);
	await builds.build({ ...project, bodyNames: { 1: 'Renamed' } }, 2);
	assert.deepEqual(built, [[1, 2]], 'Names do not rebuild a part');
	await builds.build(project, undefined);
	assert.deepEqual(built, [[1, 2], [1, 2, 3]]);
	assert.deepEqual(await builds.build({ ...project, features: [] }, undefined), { bodies: [] });
	assert.equal(built.length, 2, 'An empty part needs no build');
});

test('a part build tells its percent, which only rises, by its key', async () => {
	const { PartBuildService } = await import('../frontend/src/partBuildService');
	const heard: [string, number][] = [];
	const builds = new PartBuildService({
		resolveSketches: async () => [],
		solveProjection: async () => assert.fail(),
		worker: {
			buildPart: async (_steps, progress) => {
				progress?.('operations', 1, 4);
				progress?.('operations', 4, 4);
				progress?.('operations', 2, 4);
				progress?.('meshes', 1, 2);
				progress?.('meshes', 2, 2);
				return { bodies: [], records: [] };
			},
			pointSource: async () => assert.fail(), projectFace: async () => assert.fail(),
			sheetPieces: async () => assert.fail(), tabSlotMade: async () => assert.fail(), stepSeams: async () => assert.fail(),
			// Asked about the box while the steps are prepared: one operation of two.
			bodyIds: async (_steps, _validate, progress) => {
				progress?.(1);
				return [1];
			},
		},
		progress: (key, percent) => heard.push([key, percent]),
	});
	const project = { ...emptyProject(), features: [{ ...box(1), expressions: { 'primitive-height': '2 * 5' } }, box(2)] };
	await builds.build(project, undefined);
	const key = builds.key(project, undefined);
	assert.deepEqual(heard, [[key, 40], [key, 80], [key, 90], [key, 100]]);
	await builds.build(project, undefined);
	assert.equal(heard.length, 4, 'A build that is kept tells nothing');
});

test('a part build depends only on the parameters the part uses', async () => {
	const { PartBuildService } = await import('../frontend/src/partBuildService');
	const { usedParameters } = await import('../frontend/src/parameters');
	const parameters = [
		{ name: 'w', expression: '40' },
		{ name: 'h', expression: 'w / 4' },
		{ name: 'depth', expression: 'h + 1' },
		{ name: 'other', expression: '7' },
		{ name: 'unused', expression: 'other * 2' },
	];
	const feature: Feature = { ...box(1), expressions: { 'primitive-height': 'depth * 2' } };
	const sketch = { id: 2, snapshot: { constraints: [{ expression: 'other' }] } };
	assert.deepEqual(usedParameters({ features: [feature] }, parameters).map(entry => entry.name), ['w', 'h', 'depth'],
		'A parameter counts through the parameters that use it');
	assert.deepEqual(usedParameters({ sketches: [sketch] }, parameters).map(entry => entry.name), ['other']);
	assert.deepEqual(usedParameters({ features: [box(1)] }, parameters), []);

	const builds = new PartBuildService({
		resolveSketches: async () => [],
		solveProjection: async () => assert.fail(),
		worker: { buildPart: async () => ({ bodies: [] }), pointSource: async () => assert.fail(), projectFace: async () => assert.fail(), bodyIds: async () => assert.fail() },
	});
	const project = { ...emptyProject(), features: [feature], parameters };
	const key = builds.key(project, undefined);
	const change = (name: string, expression: string) =>
		builds.key({ ...project, parameters: parameters.map(entry => entry.name === name ? { ...entry, expression } : entry) }, undefined);
	assert.equal(change('other', '8'), key, 'A parameter the part does not use keeps its build');
	assert.equal(builds.key({ ...project, parameters: [...parameters, { name: 'extra', expression: '1' }] }, undefined), key);
	assert.notEqual(change('w', '60'), key, 'A parameter the part uses through another rebuilds it');
	assert.notEqual(change('depth', '3'), key);
});
