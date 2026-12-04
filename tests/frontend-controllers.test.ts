import assert from 'node:assert/strict';
import test from 'node:test';
import { DocumentController } from '../frontend/src/documentController';
import { ModelBuildCoordinator } from '../frontend/src/modelBuildCoordinator';
import type { ModelRequest, ModelResult } from '../frontend/src/modelProtocol';
import { ModelWorkerClient, type ModelWorkerEvent } from '../frontend/src/modelWorkerClient';
import { dimensionId } from '../frontend/src/primitives';
import { emptyProject } from '../frontend/src/project';
import { SketchEditorClient, type SketchEditorEvent } from '../frontend/src/sketchEditorClient';
import type { EditorEvent, EditorRequest, SketchState } from '../frontend/src/sketchProtocol';

const noop = () => {};

test('worker replies settle their matching requests even when received out of order', async () => {
	const worker = {
		onmessage: (_event: { data: ModelResult }) => {},
		onerror: noop,
		postMessage: (_request: ModelRequest) => {},
	};
	let id = 0;
	const client = new ModelWorkerClient(worker as unknown as Worker, () => ++id);
	const events: ModelWorkerEvent[] = [];
	client.connect(event => events.push(event), noop);
	const first = client.bodyIds([]);
	const second = client.bodyIds([]);
	worker.onmessage({ data: { type: 'body-ids', request: 2, bodies: [12] } });
	worker.onmessage({ data: { type: 'body-ids', request: 1, bodies: [11] } });
	worker.onmessage({ data: { type: 'body-ids', request: 2, bodies: [99] } });
	assert.deepEqual(await Promise.all([first, second]), [[11], [12]]);
	assert.deepEqual(events, []);

	const pending = client.projectFace({ feature: 1, role: 'top' }, []);
	const rejected = assert.rejects(pending, /modelling worker could not load/);
	worker.onerror();
	await rejected;
});

test('the editor client checks the iframe window and origin before dispatching or resolving', async () => {
	const sent: EditorRequest[] = [];
	const source = { postMessage: (message: EditorRequest) => sent.push(message) };
	const origin = 'https://mircad.example';
	let receive: (event: MessageEvent<EditorEvent>) => void = noop;
	const host = { location: { origin }, addEventListener: (_type: string, listener: typeof receive) => { receive = listener; } };
	const frame = { contentWindow: source, addEventListener: noop };
	const client = new SketchEditorClient(frame as unknown as HTMLIFrameElement, () => 1, host as unknown as Window);
	const events: SketchEditorEvent[] = [];
	client.connect(event => events.push(event), noop);
	const deliver = (data: EditorEvent, eventOrigin = origin, eventSource: object = source) => {
		receive({ data, origin: eventOrigin, source: eventSource } as MessageEvent<EditorEvent>);
	};
	deliver({ type: 'sketcher:ready' }, 'https://elsewhere.example');
	deliver({ type: 'sketcher:ready' }, origin, {});
	assert.deepEqual(events, []);
	deliver({ type: 'sketcher:ready' });
	assert.deepEqual(events, [{ type: 'sketcher:ready' }]);

	const pending = client.resolveProjection({ snapshot: {}, links: [], edges: [], constructionEdges: [], parameters: new Map() });
	assert.equal(sent[0].type, 'mircad:resolve-projection');
	deliver({ type: 'sketcher:projection-error', request: 1, message: 'Wrong window' }, origin, {});
	deliver({ type: 'sketcher:projection-error', request: 0, message: 'Older request' });
	const state: SketchState = { snapshot: {}, drawing: { paths: [], points: [] }, regions: [], skippedRegions: 0, hasProjectionConstraints: false };
	deliver({ type: 'sketcher:projection-solved', request: 1, state });
	assert.equal((await pending).state, state);
});

test('opening a document commits only the matching successful sketch solve', async () => {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const opened: string[] = [];
	const controller = new DocumentController({ pickProjectFile: async () => null, download: noop }, {
		editorReady: () => true,
		inModelMode: () => true,
		canSave: () => true,
		canRestore: () => true,
		commitMaterialHistory: noop,
		closeInteractions: noop,
		setName: name => opened.push(name),
		beginSave: () => noop,
		confirmReplace: async () => 'discard',
		captureScene: () => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] } }),
		changed: noop,
		opened: noop,
		created: noop,
		show: noop,
	}, () => requests.length + 1, request => requests.push(request));
	const original = controller.project;
	const open = () => controller.open({ name: 'example.mircad', text: async () => JSON.stringify(emptyProject()) } as File);
	await open();
	controller.completeOpen(0, []);
	assert.equal(controller.project, original);
	assert.equal(controller.isOpening, true);
	controller.failOpen(1, 'Could not solve');
	assert.equal(controller.project, original);
	assert.equal(controller.isOpening, false);

	await open();
	controller.completeOpen(2, []);
	assert.notEqual(controller.project, original);
	assert.equal(controller.isOpening, false);
	assert.deepEqual(opened, ['example']);
});

test('completing an obsolete build plan leaves the latest geometry and worker revision intact', async () => {
	const project = emptyProject();
	project.features.push({
		kind: 'primitive', id: 1, support: null, point: [0, 0, 0], operation: 'new', target: null,
		shape: { type: 'box', length: 2, width: 2, height: 2 }, expressions: { [dimensionId('length')]: 'length' },
	});
	let length = 2;
	const pending: ((ids: number[]) => void)[] = [];
	const sent: ModelRequest[] = [];
	const model = new ModelBuildCoordinator({
		send: data => sent.push(data),
		projectFace: async () => { throw new Error('Unexpected projection'); },
		bodyIds: () => new Promise(resolve => pending.push(resolve)),
	}, () => project, () => new Map([['length', length]]), () => false, {
		editingFeatureId: () => undefined, normalizeMarker: noop, activeCount: () => 1, status: () => undefined,
	}, {
		states: new Map(), setState: noop,
		solveProjection: async () => { throw new Error('Unexpected solve'); }, updateDrafts: async () => {},
	}, {
		setExportEnabled: noop, buildTime: noop, show: noop, status: () => ({ message: '', error: false }),
		clearSelection: noop, clearEdgeSelection: noop, pruneEdgeSelection: noop, clearScene: noop, showBodies: noop,
		releasePreview: noop, clearPreview: noop, syncSketchVisibility: noop, refresh: noop, refreshConstruction: noop, downloadStep: noop,
	});
	const older = model.rebuild();
	length = 7;
	const newer = model.rebuild();
	assert.equal(pending.length, 2);
	pending[1]([1]);
	await newer;
	pending[0]([1]);
	await older;
	assert.equal(sent.length, 1);
	assert.equal(sent[0].type, 'rebuild');
	const step = model.builtSteps[0];
	assert.equal(step.kind === 'primitive' && step.shape.type === 'box' && step.shape.length, 7);
	model.receive({ type: 'mesh', revision: model.revision, bodies: [], placements: [], blockedFillets: [] });
	model.receive({ type: 'mesh', revision: model.revision - 1, bodies: [], placements: [], blockedFillets: [], failure: 'Outdated error' });
	assert.equal(model.solidRevision, model.revision);
});
