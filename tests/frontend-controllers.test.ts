import assert from 'node:assert/strict';
import test from 'node:test';
import { Box3, BoxGeometry, BufferGeometry, InstancedMesh, Matrix4, MeshBasicMaterial, Plane, Quaternion, Scene, Vector3 } from 'three';
import type { ModelCameraState } from '../frontend/src/camera';
import { documentShortcut, viewShortcut } from '../frontend/src/workspaceKeyboard';
import { DocumentController } from '../frontend/src/documentController';
import { ModelBuildCoordinator } from '../frontend/src/modelBuildCoordinator';
import type { ModelRequest, ModelResult } from '../frontend/src/modelProtocol';
import { computeCircularPatternInstances, computePathPatternInstances, computePatternInstances, defaultBodyName, evaluateSampledPath, isIdentityScale, perpendicularPatternAxis, resolvedScaleFactors, reverseSampledPath, validScaleFactors, type SampledPath } from '../frontend/src/modelProtocol';
import { closestArcLengthOnPath } from '../frontend/src/pathPatternGizmo';
import { bodySnapPoints, isCircularLoop, meshEdgePoints, sketchSnapPoints } from '../frontend/src/constructionSnap';
import { constructionPickMode, readConstruction, resolveConstruction } from '../frontend/src/construction';
import { datumFrame, resolveSplitBodyTool, sketchPlaneFacingCamera } from '../frontend/src/modelInputs';
import { projectBodyName, resolveFeature } from '../frontend/src/featureParameters';
import { ModelWorkerClient, type ModelWorkerEvent } from '../frontend/src/modelWorkerClient';
import { PatternGhosts } from '../frontend/src/patternGhosts';
import { dimensionId } from '../frontend/src/primitives';
import { emptyProject, FeatureChain, featureSupports, planDeletion, readProject, type Feature } from '../frontend/src/project';
import { projectFileType, readProjectFile, writeProjectFile } from '../frontend/src/projectFile';
import { adjustAnchorOffsetForAngles, computeSectionPlaneBounds, gizmoToSectionValues, normalizeSectionAngle, resolveSectionPlane, sectionClipPlane, sectionGizmoFrame } from '../frontend/src/section';
import { deriveSectionColors, extractSectionCutPerimeter } from '../frontend/src/sectionRenderer';
import { getTheme } from '../vendor/svg-sketcher/src/theme/themeController';
import { mircadIcons } from '../frontend/src/icons';
import { SketchEditorClient, type SketchEditorEvent } from '../frontend/src/sketchEditorClient';
import type { EditorEvent, EditorRequest, SketchState } from '../frontend/src/sketchProtocol';
import { describeConstruction, describeFeature, describeSketch } from '../frontend/src/featurePresentation';
import { TimelineController } from '../frontend/src/timelineController';
import { nearestThreadEntry, threadEntries, threadEntry, threadMajorDiameter } from '../frontend/src/threadCatalog';
import { threadError, threadStep } from '../frontend/src/threadParameters';
import { countActiveFeatures, deriveTimelineOrder, resolveFeatureHoverGeometry, resolveTimelineEntries } from '../frontend/src/timelineModel';

const noop = () => {};
const unexpectedStepImport = async () => assert.fail('Unexpected STEP import');

test('sketch planes face the camera from either side and keep vertical Z up', () => {
	const camera: ModelCameraState = { projection: 'orthographic', position: [-5, 5, -5], target: [0, 0, 0],
		zoom: 1, near: 0.1, far: 100, halfHeight: 10, center: [0, 0], framingPlaneZ: 0 };
	for (const axis of ['XY', 'XZ', 'YZ'] as const) {
		const datum = { axis, offset: 0, z_up: true } as const;
		const reverse = sketchPlaneFacingCamera(datum, camera);
		assert.ok(!('axis' in reverse));
		const normal = new Vector3(...reverse.x_dir).cross(new Vector3(...reverse.y_dir));
		assert.ok(normal.dot(new Vector3(...camera.position)) > 0);
		if (axis !== 'XY') assert.equal(reverse.y_dir[2], 1);
		assert.equal(sketchPlaneFacingCamera(datum, { ...camera, position: [5, -5, 5] }), datum);
	}
	const offset = datumFrame({ axis: 'XZ', offset: 8 });
	const perspective: ModelCameraState = { projection: 'perspective', position: camera.position, target: camera.target,
		zoom: 1, near: 0.1, far: 100, center: [0, 0], framingPlaneZ: 0 };
	const side = sketchPlaneFacingCamera(offset, perspective);
	assert.ok(!('axis' in side));
	assert.deepEqual(side.origin, offset.origin);
	assert.equal(side.y_dir[2], 1);
	assert.equal(side.x_dir[0], 1);
});

test('project round trip preserves reversed planes, upright face sketches and legacy face axes', () => {
	const base = { snapshot: { points: [], constraints: [] }, links: [], constructionEdges: [] };
	const support = { feature: 1, role: 'back' };
	const plane = { origin: [0, 0, 0], x_dir: [-1, 0, 0], y_dir: [0, 0, 1] };
	const loaded = readProject(JSON.stringify({
		...emptyProject(),
		features: [{ kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
			point: [0, 0, 0], shape: { type: 'box', length: 20, width: 16, height: 10 }, operation: 'new', target: null }],
		sketches: [
			{ ...base, id: 2, support: null, plane },
			{ ...base, id: 3, support: { ...support, z_up: true } },
			{ ...base, id: 4, support },
		],
	}));
	assert.deepEqual(loaded.sketches[0].plane, plane);
	assert.deepEqual(loaded.sketches[1].support, { ...support, z_up: true });
	assert.deepEqual(loaded.sketches[2].support, support);
});

test('Plane at Angle resolves the saved X, Y, and Z axes through the origin', () => {
	const axes = ['X', 'Y', 'Z'] as const;
	const project = readProject(JSON.stringify({
		...emptyProject(),
		construction: axes.map((axis, index) => ({
			id: index + 1, name: `Plane around ${axis}`, mode: 'angledPlane',
			inputs: [{ kind: 'global', axis }], values: [30, 0],
		})),
	}));
	const resolver = resolveConstruction(project.construction, {
		datum: axis => datumFrame({ axis, offset: 0 }),
		sketch: () => undefined, face: () => undefined, center: () => undefined,
		axis: () => { throw new Error('A global axis needs no geometry lookup'); },
	});
	const cosine = Math.cos(Math.PI / 6);
	const sine = Math.sin(Math.PI / 6);
	const radial = [[0, cosine, sine], [cosine, 0, -sine], [cosine, sine, 0]];
	for (const [index, axis] of axes.entries()) {
		const item = project.construction[index];
		assert.deepEqual(item.inputs, [{ kind: 'global', axis }]);
		const result = resolver.item(item.id);
		assert.ok(result?.geometry.kind === 'plane');
		assert.deepEqual(result.geometry.plane.origin, [0, 0, 0]);
		const direction = [0, 0, 0];
		direction[index] = 1;
		assert.deepEqual(result.geometry.plane.x_dir, direction);
		assert.ok(new Vector3(...result.geometry.plane.y_dir).distanceTo(new Vector3().fromArray(radial[index])) < 1e-10);
		assert.deepEqual(result.handle?.direction, direction);
		assert.equal(result.handle?.angle, 30);
	}
});

test('Construct Point resolves XY points, surface points, and linked points below XY', () => {
	assert.equal(constructionPickMode('spacePoint', 0), constructionPickMode('vertexPoint', 0));
	const items = readConstruction([
		{
			id: 1, name: 'XY point', mode: 'spacePoint', values: [0, 0, 0],
			inputs: [{ kind: 'position', point: [3, 4, 0], normal: [0, 0, 1], plane: { kind: 'datum', axis: 'XY' } }],
		},
		{
			id: 2, name: 'Lower center', mode: 'vertexPoint', values: [0],
			inputs: [{ kind: 'faceCenter', body: 4, face: { feature: 4, role: 'end' } }],
		},
		{
			id: 3, name: 'Linked center', mode: 'vertexPoint', values: [0],
			inputs: [{ kind: 'construction', id: 2 }],
		},
		{
			id: 5, name: 'Surface point', mode: 'spacePoint', values: [0, 0, 0],
			inputs: [{ kind: 'facePoint', body: 4, face: { feature: 4, role: 'end' }, triangle: 0, triangleCount: 2, weights: [0.25, 0.25, 0.5] }],
		},
	], id => Number(id));
	const resolver = resolveConstruction(items, {
		datum: axis => datumFrame({ axis, offset: 0 }),
		sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined,
		point: reference => ({ point: reference.kind === 'facePoint' ? [5, 6, -5] : [3, 4, -5], normal: [0, 0, 1] }),
	});
	assert.deepEqual(resolver.item(1)?.geometry, { kind: 'point', point: [3, 4, 0] });
	assert.deepEqual(resolver.item(2)?.geometry, { kind: 'point', point: [3, 4, -5] });
	assert.deepEqual(resolver.item(3)?.geometry, resolver.item(2)?.geometry);
	assert.deepEqual(resolver.item(5)?.geometry, { kind: 'point', point: [5, 6, -5] });
});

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

	const face = { feature: 1, role: 'top' };
	const point = client.pointSource({ kind: 'faceCenter', body: 1, face }, []);
	const pending = client.projectFace(face, []);
	const rejected = assert.rejects(pending, /modelling worker could not load/);
	const result = { sample: { point: [1, 2, 3], normal: [0, 0, 1] } } as const;
	worker.onmessage({ data: { type: 'point-source', request: 3, result } });
	assert.deepEqual(await point, result);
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

function documentWorkspace(setName: (name: string) => void): ConstructorParameters<typeof DocumentController>[1] {
	return {
		editorReady: () => true,
		inModelMode: () => true,
		canSave: () => true,
		canRestore: () => true,
		closeInteractions: noop,
		setName,
		beginSave: () => noop,
		confirmReplace: async () => 'discard',
		captureScene: () => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sketchVisibilityOverrides: [] }),
		selectedSketch: () => undefined,
		changed: noop,
		opened: noop,
		created: noop,
		show: noop,
	};
}

test('opening a document commits only the matching successful sketch solve', async () => {
	const requests: Extract<EditorRequest, { type: 'mircad:resolve' }>[] = [];
	const opened: string[] = [];
	const controller = new DocumentController({
		pickProjectFile: async () => null, download: noop,
	}, documentWorkspace(name => opened.push(name)), () => requests.length + 1, request => requests.push(request),
	unexpectedStepImport);
	const original = controller.project;
	const contents = await writeProjectFile(emptyProject());
	const open = () => controller.open(new File([contents], 'example.mircad'));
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

test('document shortcuts use Ctrl or Cmd and reserve Shift for Save As', () => {
	for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
		const shortcut = (code: string, options = {}) => documentShortcut({ code, ...modifier, ...options } as KeyboardEvent);
		assert.equal(shortcut('KeyN'), 'new');
		assert.equal(shortcut('KeyO'), 'open');
		assert.equal(shortcut('KeyI'), 'import');
		assert.equal(shortcut('KeyS'), 'save');
		assert.equal(shortcut('KeyS', { shiftKey: true }), 'saveAs');
		assert.equal(shortcut('KeyE'), 'export');
		assert.equal(shortcut('KeyP'), 'parameters');
		assert.equal(shortcut('KeyN', { shiftKey: true }), undefined);
		assert.equal(shortcut('KeyS', { altKey: true }), undefined);
		assert.equal(shortcut('KeyE', { isComposing: true }), undefined);
	}
	assert.equal(documentShortcut({ code: 'KeyS' } as KeyboardEvent), undefined);
});

test('view shortcuts are Shift alone with a letter', () => {
	const shortcut = (code: string, options = {}) => viewShortcut({ code, shiftKey: true, ...options } as KeyboardEvent);
	assert.equal(shortcut('KeyG'), 'grid');
	assert.equal(shortcut('KeyN'), 'navigationCube');
	assert.equal(shortcut('KeyP'), 'projection');
	assert.equal(shortcut('KeyJ'), undefined);
	for (const other of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey', 'isComposing']) {
		assert.equal(shortcut('KeyG', { [other]: other !== 'shiftKey' }), undefined, other);
	}
});

test('Save reuses the last successful destination until a different document is opened or created', async () => {
	const writes: string[] = [];
	const handle = (name: string) => ({
		name,
		createWritable: async () => ({ write: async () => { writes.push(name); }, close: async () => {} }),
	} as unknown as FileSystemFileHandle);
	const choices = [handle('first.mircad'), null, handle('copy.mircad'), handle('opened.mircad'), handle('new.mircad')];
	const controller = new DocumentController({
		pickProjectFile: async () => choices.shift(),
		download: () => assert.fail('Unexpected download'),
	}, documentWorkspace(noop), () => 1, noop, unexpectedStepImport);

	assert.equal(await controller.save(), true);
	assert.equal(await controller.save(true), false);
	assert.equal(await controller.save(), true);
	assert.equal(await controller.save(true), true);
	assert.equal(await controller.save(), true);
	await controller.open(new File([await writeProjectFile(emptyProject())], 'opened.mircad'));
	controller.completeOpen(1, []);
	assert.equal(await controller.save(), true);
	await controller.create();
	assert.equal(await controller.save(), true);
	assert.deepEqual(writes, ['first.mircad', 'first.mircad', 'copy.mircad', 'copy.mircad', 'opened.mircad', 'new.mircad']);
});

test('a project downloads directly when the save picker is unavailable', async () => {
	const names: string[] = [];
	const downloads: string[] = [];
	const controller = new DocumentController({
		pickProjectFile: async () => undefined,
		download: (_contents, name) => downloads.push(name),
	}, documentWorkspace(name => names.push(name)), () => 1, noop, unexpectedStepImport);
	controller.history.record(controller.history.checkpoint(controller.project, undefined));

	assert.equal(await controller.save(), true);
	assert.deepEqual(downloads, ['Untitled.mircad']);
	assert.deepEqual(names, []);
	assert.equal(controller.history.dirty, false);
});

test('a downloaded document is not asked about again, and Save in the question goes on to open the file', async () => {
	const downloads: string[] = [];
	let asked = 0;
	const controller = new DocumentController({
		pickProjectFile: async () => undefined,
		download: (_contents, name) => downloads.push(name),
	}, {
		...documentWorkspace(noop),
		confirmReplace: async () => { asked++; return 'save'; },
	}, () => 1, noop, unexpectedStepImport);
	const file = new File([await writeProjectFile(emptyProject())], 'next.mircad');
	const change = () => controller.history.record(controller.history.checkpoint(controller.project, undefined));

	change();
	await controller.save();
	assert.equal(await controller.openFile(file), true);
	controller.completeOpen(1, []);
	assert.equal(asked, 0);

	change();
	assert.equal(await controller.openFile(file), true);
	assert.equal(asked, 1);
	assert.deepEqual(downloads, ['Untitled.mircad', 'next.mircad']);
});

test('native file opening accepts only version 6 documents', async () => {
	const encoder = new TextEncoder();
	for (const version of [1, 2, 3, 4, 5]) {
		const content = encoder.encode(JSON.stringify({ format: 'mircad', version, sketches: [], features: [] }));
		await assert.rejects(readProjectFile(content.buffer), /Unsupported MirCAD file version/);
	}
	assert.throws(() => readProject(JSON.stringify({ format: 'mircad', version: 4, sketches: [], features: [] })), /Unsupported MirCAD file version/);
});

test('saving as binary keeps the same signed zero and fractional values', async () => {
	const project = readProject(`{
		"format":"mircad","version":5,"sketches":[],"features":[],
		"sections":[{"id":1,"name":"Section","plane":{"kind":"datum","axis":"XY"},
			"distance":-0,"angle1":-0,"angle2":1.2345678901234567,"flip":false,"showHatch":true,"showPlane":true}]
	}`);
	const section = project.sections?.[0];
	assert.equal(section?.angle1, -0);
	assert.equal(section?.angle2, 1.2345678901234567);
	const restored = await readProjectFile(await writeProjectFile(project));
	assert.deepEqual(restored.sections?.[0], section);
});

test('saving and reopening through the file picker preserves the document float64 values', async () => {
	const names: string[] = [];
	let saved: ArrayBuffer | undefined;
	const handle = {
		name: 'Assembly.MIRCAD',
		createWritable: async () => ({ write: async (contents: ArrayBuffer) => { saved = contents; }, close: async () => {} }),
	} as FileSystemFileHandle;
	const controller = new DocumentController({
		pickProjectFile: async () => handle,
		download: () => assert.fail('Expected the selected file to be written directly'),
	}, documentWorkspace(name => names.push(name)), () => 1, noop, unexpectedStepImport);
	const vector: [number, number, number] = [-0, Number.MIN_VALUE, Number.MAX_VALUE];
	controller.project.features.push({
		kind: 'primitive', id: 1, shape: { type: 'box', length: 1.0000000000000002, width: 2, height: 3 },
		support: null, plane: { axis: 'XY', offset: -0 }, point: vector, operation: 'new', target: null,
	});
	controller.project.materials = [{ id: 1, name: 'Paint', color: '#ffffff', opacity: 1, metalness: -0, roughness: 0.12345678901234567 }];
	controller.project.bodyMaterials = { 1: 1 };
	controller.project.sections = [{
		id: 2, name: 'Section', plane: { kind: 'datum', axis: 'XY' }, distance: -0,
		angle1: -0, angle2: 1.2345678901234567, flip: false, showHatch: true, showPlane: true,
	}];
	const snapshot = { points: [{ id: 'point-1', x: -0, y: 0.12345678901234567 }], constraints: [] };
	controller.project.sketches = [{
		id: 3, name: 'Sketch', support: null, plane: { axis: 'XY', offset: -0 }, snapshot, links: [], constructionEdges: [],
	}];
	controller.project.features.push({
		kind: 'extrusion', id: 4, sketch: 3, region: null, operation: 'new', target: null,
		direction: 'two', depth: 1.0000000000000002, depth2: -0, taperAngle: -0, taperAngle2: -0, offset: -0, reverse: false,
	});
	const originalFeature = controller.project.features[0];
	const originalMaterial = controller.project.materials[0];
	const originalSection = controller.project.sections[0];

	assert.equal(await controller.save(), true);
	assert.deepEqual(names, ['Assembly']);
	assert.ok(saved);
	const view = new DataView(saved);
	assert.equal(new TextDecoder().decode(saved.slice(0, 8)), 'MIRCADB1');
	assert.equal(view.getUint8(11), 1, 'Expected a Zstd-compressed project block');
	await controller.open(new File([saved], 'Reopened.mircad'));
	assert.equal(controller.isOpening, true);
	controller.completeOpen(1, []);
	assert.deepEqual(names, ['Assembly', 'Reopened']);
	const restored = controller.project.features[0];
	assert.equal(restored.kind, 'primitive');
	assert.equal(originalFeature.kind, 'primitive');
	if (restored.kind !== 'primitive' || originalFeature.kind !== 'primitive') assert.fail('Expected a primitive');
	assert.deepEqual(restored.point, vector);
	assert.deepEqual(restored.plane, originalFeature.plane);
	assert.deepEqual(restored.shape, originalFeature.shape);
	assert.deepEqual(controller.project.materials?.[0], originalMaterial);
	assert.equal(Object.is(controller.project.materials?.[0].metalness, -0), true);
	assert.deepEqual(controller.project.bodyMaterials, { 1: 1 });
	assert.deepEqual(controller.project.sections?.[0], originalSection);
	assert.deepEqual(controller.project.sketches[0].snapshot, snapshot);
	const extrusion = controller.project.features[1];
	if (extrusion.kind !== 'extrusion') assert.fail('Expected an extrusion');
	assert.equal(extrusion.depth, 1.0000000000000002);
	assert.equal(extrusion.depth2, -0);
	assert.equal(extrusion.taperAngle, -0);
	assert.equal(extrusion.taperAngle2, -0);
	assert.equal(extrusion.offset, -0);
	await assert.rejects(readProjectFile(saved.slice(0, -1)), /Invalid MirCAD block size/);
});

test('opening STEP preserves the document on failure and saves imported bodies inside a MirCAD project', async () => {
	const downloads: { name: string; type: string; contents: ArrayBuffer }[] = [];
	const record = new TextEncoder().encode('SCBREP05 test payload');
	const errors: string[] = [];
	const names: string[] = [];
	const controller = new DocumentController({
		pickProjectFile: async () => undefined,
		download: (contents, name, type) => downloads.push({ name, type, contents }),
	}, {
		...documentWorkspace(name => names.push(name)),
		show: (message, error) => { if (error) errors.push(message); },
	}, () => 1, noop, async contents => {
		if (contents === 'invalid') throw new Error('Could not read STEP');
		return { bodies: [{ name: 'Imported plate', record }] };
	});
	const original = controller.project;
	await controller.open({ name: 'plate.STP', text: async () => 'invalid' } as File);
	assert.equal(controller.project, original);
	assert.equal(controller.isOpening, false);
	assert.deepEqual(errors, ['Could not read STEP']);

	await controller.open({ name: 'plate.STP', text: async () => 'valid' } as File);
	controller.completeOpen(1, []);
	assert.deepEqual(names, ['plate']);
	assert.equal(controller.history.dirty, true);
	await controller.save();
	assert.equal(downloads[0].name, 'plate.mircad');
	assert.equal(downloads[0].type, projectFileType);
	const reopened = await readProjectFile(downloads[0].contents);
	assert.deepEqual(reopened.bodyNames, { 1: 'Imported plate' });
	assert.deepEqual(reopened.features.map(({ kind, id }) => ({ kind, id })), [{ kind: 'step_import', id: 1 }]);
	assert.deepEqual(reopened.features[0].kind === 'step_import' && reopened.features[0].records, [record]);
});

test('a rebuild shows how much of the part is built, and the percent only rises', async () => {
	const project = emptyProject();
	const box = (id: number): Feature => ({
		kind: 'primitive', id, support: null, point: [0, 0, 0], operation: 'new', target: null,
		shape: { type: 'box', length: 2, width: 2, height: 2 },
	});
	project.features.push(box(1), { kind: 'step_import', id: 2, records: [new Uint8Array(1), new Uint8Array(1), new Uint8Array(1)] });
	const shown: string[] = [];
	const model = new ModelBuildCoordinator({
		send: noop,
		projectFace: async () => { throw new Error('Unexpected projection'); },
		pointSource: async () => { throw new Error('Unexpected point source'); },
		bodyIds: async (_steps, _validate, progress) => {
			progress?.(1);
			return [1];
		},
	}, () => project, () => new Map(), () => false, {
		editingFeatureId: () => undefined, normalizeMarker: noop, activeCount: () => project.features.length, status: () => undefined,
		blockedStatus: id => `Operation ${id} is blocked`, lostEdgesStatus: () => 'Part built.',
	}, {
		states: new Map(), setState: noop,
		solveProjection: async () => { throw new Error('Unexpected solve'); }, updateDrafts: async () => {},
	}, {
		setExportEnabled: noop, buildTime: noop, show: message => shown.push(message), status: () => ({ message: '', error: false }),
		clearSelection: noop, clearEdgeSelection: noop, pruneEdgeSelection: noop, clearScene: noop, showBodies: noop,
		releasePreview: noop, clearPreview: noop, syncSketchVisibility: noop, revealUnusedSurfaces: noop, refresh: noop, refreshConstruction: noop,
		downloadModel: noop,
	});
	await model.rebuild();
	shown.length = 0;
	const progress = (stage: 'operations' | 'meshes', done: number, total: number, revision = model.revision) =>
		model.receive({ type: 'build-progress', revision, stage, done, total });
	progress('operations', 2, 4);
	progress('operations', 1, 4);
	progress('operations', 4, 4, model.revision - 1);
	progress('operations', 4, 4);
	progress('meshes', 1, 2);
	progress('meshes', 2, 2);
	assert.deepEqual(shown, ['Rebuilding part… 40%', 'Rebuilding part… 80%', 'Rebuilding part… 90%', 'Rebuilding part… 100%']);

	// What is built while the steps are prepared counts too: here one of two boxes and three imported bodies.
	shown.length = 0;
	project.features.unshift({ ...box(3), expressions: { [dimensionId('length')]: '2' } } as Feature);
	await model.rebuild();
	assert.ok(shown.includes('Rebuilding part… 16%'), shown.join(', '));
	assert.equal(shown.at(-1), 'Rebuilding part… 16%');
});

test('what stands on bodies is missing only once they are built', async () => {
	const project = emptyProject();
	const box: Feature = {
		kind: 'primitive', id: 1, support: null, point: [0, 0, 0], operation: 'new', target: null,
		shape: { type: 'box', length: 2, width: 2, height: 2 },
	};
	project.features.push(box);
	let opening = true;
	const refreshed: boolean[] = [];
	const model: ModelBuildCoordinator = new ModelBuildCoordinator({
		send: noop,
		projectFace: async () => { throw new Error('Unexpected projection'); },
		pointSource: async () => { throw new Error('Unexpected point source'); },
		bodyIds: async () => [1],
	}, () => project, () => new Map(), () => opening, {
		editingFeatureId: () => undefined, normalizeMarker: noop, activeCount: () => project.features.length, status: () => undefined,
		blockedStatus: id => `Operation ${id} is blocked`, lostEdgesStatus: () => 'Part built.',
	}, {
		states: new Map(), setState: noop,
		solveProjection: async () => { throw new Error('Unexpected solve'); }, updateDrafts: async () => {},
	}, {
		setExportEnabled: noop, buildTime: noop, show: noop, status: () => ({ message: '', error: false }),
		clearSelection: noop, clearEdgeSelection: noop, pruneEdgeSelection: noop, clearScene: noop, showBodies: noop,
		releasePreview: noop, clearPreview: noop, syncSketchVisibility: noop, revealUnusedSurfaces: noop, refreshConstruction: noop,
		downloadModel: noop, refresh: () => refreshed.push(model.awaitingBodies),
	});
	assert.equal(model.awaitingBodies, true, 'a document is being opened');
	opening = false;
	model.clear(false, true);
	const built = () => model.receive({ type: 'mesh', revision: model.revision, bodies: [], placements: [], blockedFillets: [], lostEdges: [] });
	await model.rebuild();
	assert.ok(refreshed.length > 1 && refreshed.every(Boolean), 'the part has no bodies yet');
	built();
	assert.equal(refreshed.at(-1), false);

	// These end without an answer of the worker: the same steps, none that is active, and no operations.
	for (const change of [noop, () => { box.suppressed = true; }, () => { project.features.length = 0; }]) {
		change();
		refreshed.length = 0;
		await model.rebuild();
		assert.equal(refreshed.at(-1), false);
	}
	model.clear(false, true);
	model.workerFailed(new Error('The kernel stopped'));
	assert.equal(refreshed.at(-1), false);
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
	const downloads: (string | ArrayBuffer)[] = [];
	const model = new ModelBuildCoordinator({
		send: data => sent.push(data),
		projectFace: async () => { throw new Error('Unexpected projection'); },
		pointSource: async () => { throw new Error('Unexpected point source'); },
		bodyIds: () => new Promise(resolve => pending.push(resolve)),
	}, () => project, () => new Map([['length', length]]), () => false, {
		editingFeatureId: () => undefined, normalizeMarker: noop, activeCount: () => 1, status: () => undefined,
		blockedStatus: id => `Operation ${id} is blocked`, lostEdgesStatus: () => 'Part built.',
	}, {
		states: new Map(), setState: noop,
		solveProjection: async () => { throw new Error('Unexpected solve'); }, updateDrafts: async () => {},
	}, {
		setExportEnabled: noop, buildTime: noop, show: noop, status: () => ({ message: '', error: false }),
		clearSelection: noop, clearEdgeSelection: noop, pruneEdgeSelection: noop, clearScene: noop, showBodies: noop,
		releasePreview: noop, clearPreview: noop, syncSketchVisibility: noop, revealUnusedSurfaces: noop, refresh: noop, refreshConstruction: noop,
		downloadModel: (_format, contents) => downloads.push(contents),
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
	model.receive({ type: 'mesh', revision: model.revision, bodies: [], placements: [], blockedFillets: [], lostEdges: [] });
	model.receive({ type: 'mesh', revision: model.revision - 1, bodies: [], placements: [], blockedFillets: [], lostEdges: [], failure: 'Outdated error' });
	assert.equal(model.solidRevision, model.revision);

	const body = { id: 1, faces: [], faceKeys: [], faceAxes: [], edges: [], straightEdges: [] };
	model.receive({ type: 'mesh', revision: model.revision, bodies: [body], placements: [], blockedFillets: [], lostEdges: [] });
	const flat = { source: 1 } as never;
	model.receive({ type: 'mesh', revision: model.revision, bodies: [body, { ...body, id: 2, flat }], placements: [], blockedFillets: [], lostEdges: [] });
	assert.deepEqual(model.bodies.map(built => built.flat), [undefined, flat], 'the page learns which body is a flat pattern');
	const exported = { type: 'exported', revision: model.revision, format: '3mf', contents: new ArrayBuffer(16) } as const;
	model.exportModel('3mf', { 1: 'Part' });
	assert.deepEqual(sent.at(-1), { type: 'export', revision: model.revision, format: '3mf', names: { 1: 'Part' } });
	model.receive(exported);
	assert.deepEqual(downloads, [exported.contents]);

	model.exportModel('3mf');
	const exportCount = sent.length;
	length = 9;
	const rebuilding = model.rebuild();
	model.receive(exported);
	model.exportModel('stl');
	assert.equal(sent.length, exportCount);
	assert.equal(downloads.length, 1);
	pending[2]([1]);
	await rebuilding;
	assert.equal(sent.at(-1)?.type, 'rebuild');
});

test('Thread preserves its reference and class and resolves the saved length expression', () => {
	const project = emptyProject();
	const face = { feature: 1, role: 'wall' };
	const rim = { feature: 1, role: 'top' };
	const startEdge = { faces: [rim, face] as [typeof face, typeof face] };
	const first = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: { type: 'cylinder', diameter: 8, height: 20 } };
	const legacy = { kind: 'thread', id: 2, target: 1, face, startEdge, expressions: { 'thread-length': 'length' },
		settings: { catalog: 1, designation: 'iso:M8×1.25', fit: '6g', internal: false, modeled: true,
			left: true, reverse: true, offset: 1, length: 8 } };
	const loaded = readProject(JSON.stringify({ ...project, features: [first, legacy] }));
	const feature = loaded.features[1];
	assert.equal(feature.kind, 'thread');
	assert.deepEqual(feature.faces, [{ body: 1, face, startEdge, internal: false, reverse: true }]);
	assert.equal(feature.settings.fit, '6g');
	assert.deepEqual(planDeletion(loaded, { kind: 'body', id: 1 }, new Map())?.features, new Set([1, 2]));
	const resolved = resolveFeature(feature, new Map([['length', 12]]));
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind, 'thread');
	const step = threadStep(resolved.feature);
	assert.equal(step?.length, 12);
	assert.equal(step?.targets[0].profile.crestDiameter, 7.971);
	assert.equal(step?.left, true);
	assert.deepEqual(threadEntries('iso_coarse', false).filter(entry => entry.label.startsWith('M8×')).map(entry => entry.label), ['M8×1.25']);
	assert.deepEqual(threadEntries('iso_fine', false).filter(entry => entry.label.startsWith('M8×')).map(entry => entry.label), ['M8×1', 'M8×0.75']);
	assert.equal(threadEntry('iso:M8×1', false)?.series, 'iso_fine');
	assert.equal(nearestThreadEntry(threadEntries('iso_coarse', true), 5)?.label, 'M5×0.8');
	const currentM8 = threadMajorDiameter(threadEntry('iso:M8×1.25', true)!);
	assert.equal(nearestThreadEntry(threadEntries('iso_fine', true), currentM8, 'major')?.label, 'M8×1');
	assert.equal(nearestThreadEntry(threadEntries('unc', false), currentM8, 'major')?.label, '5/16-18 UNC');
	const pipeEntries = threadEntries('npt', false);
	assert.equal(nearestThreadEntry(pipeEntries, 11.95)?.label, '1/8-27 NPT');
	assert.equal(nearestThreadEntry(pipeEntries, 11.95, 'major')?.label, '1/4-18 NPT');
	const fine = { ...feature, settings: { ...feature.settings, designation: 'iso:M8×1' } };
	assert.equal(threadStep(fine)?.targets[0]?.profile.pitch, 1);
	assert.ok(threadEntries('bspt', true).some(entry => entry.label === 'Rc 1/2' && entry.profile.taper === 1 / 16));
	assert.ok(threadEntries('bspt', true).some(entry => entry.label === 'Rp 1/2' && entry.profile.taper === 0));
	const second = { ...first, id: 3, point: [20, 0, 0] };
	const twoFaces = [...feature.faces, { body: 3, face: { feature: 3, role: 'bore' }, internal: true, reverse: false }];
	const multiple = { ...feature, id: 4, faces: twoFaces, settings: { ...feature.settings, fit: '6G/6g' as const } };
	const reloaded = readProject(JSON.stringify({ ...project, features: [first, second, multiple] }));
	const threads = reloaded.features[2];
	assert.equal(threads.kind, 'thread');
	assert.equal(threads.settings.fit, '6G/6g');
	assert.deepEqual(JSON.parse(JSON.stringify(threads.faces)), JSON.parse(JSON.stringify(twoFaces)));
	const targets = threadStep(threads)?.targets;
	assert.deepEqual(targets?.map(pick => [pick.target, pick.internal, pick.reverse]), [[1, false, true], [3, true, false]]);
	const insideDiameter = threadEntry(threads.settings.designation, true)!.profile.crestDiameter;
	assert.deepEqual(targets?.map(({ profile }) => profile.crestDiameter), [7.971, insideDiameter + 0.029]);
	assert.deepEqual(planDeletion(reloaded, { kind: 'body', id: 3 }, new Map())?.features, new Set([3, 4]));

	const custom = { ...multiple, expressions: { 'thread-diameter-offset': 'clearance' },
		settings: { ...multiple.settings, fit: 'custom' as const, diameterOffset: 0.1, length: null, flipStart: true } };
	const withCustom = readProject(JSON.stringify({ ...project, features: [first, second, custom] })).features[2];
	assert.equal(withCustom.kind, 'thread');
	assert.equal(withCustom.settings.diameterOffset, 0.1);
	assert.equal(withCustom.settings.flipStart, true);
	const adjusted = resolveFeature(withCustom, new Map([['clearance', 0.2]]));
	assert.equal(adjusted.error, undefined);
	assert.equal(adjusted.feature.kind, 'thread');
	assert.deepEqual(threadStep(adjusted.feature)?.targets.map(({ profile }) => profile.crestDiameter), [7.8, insideDiameter + 0.2]);
	assert.match(threadError({ ...withCustom.settings, diameterOffset: -0.2 }, twoFaces) ?? '', /nonnegative/);
	assert.match(threadError({ ...withCustom.settings, diameterOffset: 8 }, twoFaces) ?? '', /too large/);
});

test('mirror features round-trip through project serialization, track dependencies, and plan deletions', () => {
	assert.ok(mircadIcons.mirror.includes('<svg'));
	const project = emptyProject();
	project.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [10, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 },
		},
		{
			kind: 'primitive', id: 2, support: null, plane: { axis: 'XY', offset: 0 }, point: [10, 20, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 },
		},
		{
			kind: 'mirror', id: 3, object: 'bodies', faces: [], features: [], bodies: [1, 2], plane: { kind: 'datum', axis: 'YZ' }, operation: 'new',
		},
		{
			kind: 'mirror', id: 4, object: 'bodies', faces: [], features: [], bodies: [3], plane: { kind: 'face', body: 1, face: { feature: 1, role: 'top' } }, operation: 'join',
		},
		{
			kind: 'mirror', id: 5, object: 'bodies', faces: [], features: [], bodies: [1], plane: { kind: 'datum', axis: 'XZ' }, operation: 'cut',
		},
		{
			kind: 'mirror', id: 6, object: 'bodies', faces: [], features: [], bodies: [2], plane: { kind: 'datum', axis: 'XY' }, operation: 'intersect',
		},
	);
	const loaded = readProject(JSON.stringify(project));
	assert.equal(loaded.features.length, 6);
	assert.deepEqual(loaded.features[2], { kind: 'mirror', id: 3, object: 'bodies', faces: [], features: [], bodies: [1, 2], plane: { kind: 'datum', axis: 'YZ' }, operation: 'new', suppressed: undefined });
	assert.deepEqual(loaded.features[3], { kind: 'mirror', id: 4, object: 'bodies', faces: [], features: [], bodies: [3], plane: { kind: 'face', body: 1, face: { feature: 1, role: 'top' } }, operation: 'join', suppressed: undefined });
	assert.deepEqual(loaded.features[4], { kind: 'mirror', id: 5, object: 'bodies', faces: [], features: [], bodies: [1], plane: { kind: 'datum', axis: 'XZ' }, operation: 'cut', suppressed: undefined });
	assert.deepEqual(loaded.features[5], { kind: 'mirror', id: 6, object: 'bodies', faces: [], features: [], bodies: [2], plane: { kind: 'datum', axis: 'XY' }, operation: 'intersect', suppressed: undefined });

	const chain = new FeatureChain();
	const splitBody = 2 ** 32 + 3 * 2 ** 20;
	chain.add(loaded.features[0]);
	chain.add(loaded.features[1]);
	assert.equal(chain.missingInput(loaded.features[2]), undefined);
	chain.add(loaded.features[2], [splitBody]);
	assert.ok(chain.bodies.has(3));
	assert.ok(chain.bodies.has(splitBody));
	assert.equal(chain.missingInput(loaded.features[3]), undefined);

	const splitMap = new Map([[3, [splitBody]]]);
	const deleteBody1 = planDeletion(loaded, { kind: 'body', id: 1 }, splitMap);
	assert.deepEqual([...(deleteBody1?.features ?? [])], [1, 3, 4, 5]);
	assert.deepEqual([...(deleteBody1?.bodies ?? [])], [1, 3, splitBody]);

	const deleteMirrorBody = planDeletion(loaded, { kind: 'body', id: 3 }, splitMap);
	assert.deepEqual([...(deleteMirrorBody?.features ?? [])], [3, 4]);
	assert.deepEqual([...(deleteMirrorBody?.bodies ?? [])], [3, splitBody]);
});

test('rectangular pattern computes offsets, serializes, resolves expressions, and plans deletions', () => {
	assert.ok(mircadIcons.rectangularPattern.includes('<svg'));
	assert.deepEqual(perpendicularPatternAxis([1, 0, 0]), [0, 1, 0]);
	assert.deepEqual(perpendicularPatternAxis([0, 1, 0]), [0, 0, 1]);
	assert.deepEqual(perpendicularPatternAxis([0, 0, 1]), [1, 0, 0]);

	// spacing2 = 0 collapses quantity2 to 1; symmetric order is 0, +s, -s.
	const instances = computePatternInstances([1, 0, 0], [0, 1, 0], {
		direction1: 'symmetric', quantity1: 3, spacing1: 15,
		direction2: 'one_direction', quantity2: 4, spacing2: 0,
		suppression: true, suppressedIndices: [2000],
	});
	assert.equal(instances.length, 2);
	assert.deepEqual(instances[0], { copyIndex: 1000, i: 1, j: 0, offset: [15, 0, 0], suppressed: false });
	assert.deepEqual(instances[1], { copyIndex: 2000, i: 2, j: 0, offset: [-15, 0, 0], suppressed: true });

	const project = emptyProject();
	project.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 },
		},
		{
			kind: 'rectangular_pattern', id: 2, object: 'bodies', features: [], bodies: [1], faces: [],
			axis1: { kind: 'global', axis: 'X' },
			direction1: 'symmetric', quantity1: 3, spacing1: 20,
			direction2: 'one_direction', quantity2: 2, spacing2: 15,
			suppression: true, suppressedIndices: [1001], operation: 'new',
			expressions: { 'pattern-spacing-1': 'step', 'pattern-quantity-1': 'count' },
		},
	);
	const loaded = readProject(JSON.stringify(project));
	assert.equal(loaded.features.length, 2);
	const pattern = loaded.features[1];
	assert.equal(pattern.kind, 'rectangular_pattern');
	const resolved = resolveFeature(pattern, new Map([['step', 25], ['count', 4]]));
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind === 'rectangular_pattern' && resolved.feature.spacing1, 25);
	assert.equal(resolved.feature.kind === 'rectangular_pattern' && resolved.feature.quantity1, 4);

	const splitBody = 2 ** 32 + 2 * 2 ** 20;
	const chain = new FeatureChain();
	chain.add(loaded.features[0]);
	assert.equal(chain.missingInput(loaded.features[1]), undefined);
	chain.add(loaded.features[1], [splitBody]);
	assert.ok(chain.bodies.has(2));
	assert.ok(chain.bodies.has(splitBody));

	const deletion = planDeletion(loaded, { kind: 'body', id: 1 }, new Map([[2, [splitBody]]]));
	assert.deepEqual([...(deletion?.features ?? [])], [1, 2]);
	assert.deepEqual([...(deletion?.bodies ?? [])], [1, 2, splitBody]);

	// 2D pattern names new bodies as <source>-n1-n2 (0-based, honoring suppression, expressions, and custom source names).
	const splitId = (owner: number, index: number) => index === 0 ? owner : 2 ** 32 + owner * 2 ** 20 + index - 1;
	const params = new Map([['step', 25], ['count', 3]]);
	// quantity1=3, quantity2=2, suppressedIndices=[1001] -> active instances: (0,1), (1,0), (2,0), (2,1).
	assert.equal(projectBodyName(loaded, splitId(2, 0), params), 'Body 1-0-1');
	assert.equal(projectBodyName(loaded, splitId(2, 1), params), 'Body 1-1-0');
	assert.equal(projectBodyName(loaded, splitId(2, 2), params), 'Body 1-2-0');
	assert.equal(projectBodyName(loaded, splitId(2, 3), params), 'Body 1-2-1');
	loaded.bodyNames = { 1: 'Pin' };
	assert.equal(projectBodyName(loaded, splitId(2, 1), params), 'Pin-1-0');

	// 1D pattern omits the axis whose effective quantity is 1.
	const oneAxis = emptyProject();
	oneAxis.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 },
		},
		{
			kind: 'rectangular_pattern', id: 2, object: 'bodies', features: [], bodies: [1], faces: [],
			direction1: 'one_direction', quantity1: 3, spacing1: 15,
			direction2: 'one_direction', quantity2: 3, spacing2: 0,
			suppression: false, suppressedIndices: [], operation: 'new',
		},
		{
			kind: 'rectangular_pattern', id: 3, object: 'bodies', features: [], bodies: [1], faces: [],
			direction1: 'one_direction', quantity1: 1, spacing1: 15,
			direction2: 'one_direction', quantity2: 3, spacing2: 12,
			suppression: false, suppressedIndices: [], operation: 'new',
		},
	);
	assert.equal(projectBodyName(oneAxis, splitId(2, 0)), 'Body 1-1');
	assert.equal(projectBodyName(oneAxis, splitId(2, 1)), 'Body 1-2');
	assert.equal(projectBodyName(oneAxis, splitId(3, 0)), 'Body 1-1');
	assert.equal(projectBodyName(oneAxis, splitId(3, 1)), 'Body 1-2');
});

test('circular pattern computes angles, serializes, names bodies, and plans deletions', () => {
	assert.ok(mircadIcons.circularPattern.includes('<svg'));

	const full = computeCircularPatternInstances({
		distribution: 'full', totalAngle: 180, quantity: 4, suppression: false, suppressedIndices: [],
	});
	assert.deepEqual(full.map(i => i.angleDeg), [90, 180, 270]);

	const partial = computeCircularPatternInstances({
		distribution: 'partial', totalAngle: 180, quantity: 4, suppression: false, suppressedIndices: [],
	});
	assert.deepEqual(partial.map(i => i.angleDeg), [60, 120, 180]);

	const symmetric = computeCircularPatternInstances({
		distribution: 'symmetric', totalAngle: 180, quantity: 5, suppression: true, suppressedIndices: [2],
	});
	assert.deepEqual(symmetric.map(i => [i.copyIndex, i.angleDeg, i.suppressed]), [
		[1, 45, false],
		[2, -45, true],
		[3, 90, false],
		[4, -90, false],
	]);

	const project = emptyProject();
	project.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [20, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 6, width: 6, height: 6 },
		},
		{
			kind: 'circular_pattern', id: 2, object: 'bodies', bodies: [1], faces: [], features: [],
			axis: { kind: 'global', axis: 'Z' },
			distribution: 'symmetric', totalAngle: 180, quantity: 4,
			suppression: true, suppressedIndices: [2], operation: 'new',
			expressions: { 'circular-pattern-angle': 'span', 'circular-pattern-quantity': 'count' },
		},
		{
			kind: 'circular_pattern', id: 3, object: 'features', bodies: [], faces: [], features: [1],
			axis: { kind: 'global', axis: 'Z' },
			distribution: 'full', totalAngle: 180, quantity: 3,
			suppression: false, suppressedIndices: [], operation: 'new',
		},
	);
	const loaded = readProject(JSON.stringify(project));
	assert.equal(loaded.features.length, 3);
	const cpat = loaded.features[1];
	assert.equal(cpat.kind, 'circular_pattern');
	const params = new Map([['span', 120], ['count', 4]]);
	const resolved = resolveFeature(cpat, params);
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind === 'circular_pattern' && resolved.feature.totalAngle, 120);

	// Naming skips suppressed copyIndex 2 -> active copyIndices: 1, 3.
	const splitId = (owner: number, index: number) => index === 0 ? owner : 2 ** 32 + owner * 2 ** 20 + index - 1;
	assert.equal(projectBodyName(loaded, splitId(2, 0), params), 'Body 1-1');
	assert.equal(projectBodyName(loaded, splitId(2, 1), params), 'Body 1-3');
	loaded.bodyNames = { 1: 'Spoke' };
	assert.equal(projectBodyName(loaded, splitId(2, 0), params), 'Spoke-1');

	const chain = new FeatureChain();
	chain.add(loaded.features[0]);
	assert.equal(chain.missingInput(loaded.features[1]), undefined);
	const splitBody = splitId(2, 1);
	chain.add(loaded.features[1], [splitBody]);
	assert.equal(chain.missingInput(loaded.features[2]), undefined);
	const deletion = planDeletion(loaded, { kind: 'feature', id: 1 }, new Map([[2, [splitBody]]]));
	assert.deepEqual([...(deletion?.features ?? [])], [1, 2, 3]);
});

test('path pattern evaluates sampled paths, computes instances, serializes, names bodies, and plans deletions', () => {
	assert.ok(mircadIcons.pathPattern.includes('<svg'));

	const openLine: SampledPath = {
		points: [[0, 0, 0], [50, 0, 0], [100, 0, 0]],
		tangents: [[1, 0, 0], [1, 0, 0], [1, 0, 0]],
		normals: [[0, 1, 0], [0, 1, 0], [0, 1, 0]],
		distances: [0, 50, 100],
		length: 100,
		closed: false,
	};
	assert.deepEqual(evaluateSampledPath(openLine, 25).point, [25, 0, 0]);
	assert.deepEqual(evaluateSampledPath(openLine, -15).point, [-15, 0, 0]);
	assert.deepEqual(evaluateSampledPath(openLine, 120).point, [120, 0, 0]);

	const closedPath: SampledPath = { ...openLine, closed: true };
	assert.deepEqual(evaluateSampledPath(closedPath, 125).point, [25, 0, 0]);
	assert.deepEqual(evaluateSampledPath(closedPath, -20).point, [80, 0, 0]);

	const flippedLine = reverseSampledPath(openLine);
	assert.deepEqual(evaluateSampledPath(flippedLine, 0).point, [100, 0, 0]);
	assert.deepEqual(evaluateSampledPath(flippedLine, 25).point, [75, 0, 0]);
	assert.deepEqual(evaluateSampledPath(flippedLine, 0).tangent, [-1, 0, 0]);
	assert.equal(closestArcLengthOnPath(openLine, [37, 15, 0]), 37);
	assert.equal(closestArcLengthOnPath(flippedLine, [37, 15, 0]), 63);

	// Quantity starts from 0 (original object), so quantity=4 always produces 3 copies (k=1..3).
	const atOrigin = computePathPatternInstances({
		quantity: 4, spacing: 10, startDistance: 0,
		distribution: 'one_direction', suppression: false, suppressedIndices: [],
	});
	assert.deepEqual(atOrigin.map(i => [i.copyIndex, i.distance]), [[1, 10], [2, 20], [3, 30]]);

	const shifted = computePathPatternInstances({
		quantity: 4, spacing: 10, startDistance: 20,
		distribution: 'symmetric', suppression: true, suppressedIndices: [1],
	});
	assert.deepEqual(shifted.map(i => [i.copyIndex, i.distance, i.suppressed]), [
		[1, 30, true],
		[2, 10, false],
		[3, 40, false],
	]);

	const project = emptyProject();
	project.sketches.push({
		id: 10, name: 'Path Sketch', plane: { axis: 'XY', offset: 0 }, support: null, snapshot: { points: [], constraints: [] }, links: [],
	});
	project.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 6, width: 6, height: 6 },
		},
		{
			kind: 'path_pattern', id: 2, object: 'bodies', bodies: [1], faces: [], features: [],
			path: [{ kind: 'sketch', sketch: 10, curve: 'line-1' }],
			tangentChain: true, quantity: 4, spacing: 12,
			startType: 'fraction', startDistance: 0, startFraction: 0.25, flipDirection: true,
			distribution: 'one_direction', orientation: 'path_direction',
			suppression: true, suppressedIndices: [1], operation: 'new',
			expressions: { 'path-pattern-spacing': 'step', 'path-pattern-start-fraction': 'frac' },
		},
	);
	const loaded = readProject(JSON.stringify(project));
	assert.equal(loaded.features.length, 2);
	const ppat = loaded.features[1];
	assert.equal(ppat.kind, 'path_pattern');
	assert.equal(ppat.flipDirection, true);
	const params = new Map([['step', 15], ['frac', 0.2]]);
	const resolved = resolveFeature(ppat, params);
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind === 'path_pattern' && resolved.feature.spacing, 15);
	assert.equal(resolved.feature.kind === 'path_pattern' && resolved.feature.startFraction, 0.2);

	const splitId = (owner: number, index: number) => index === 0 ? owner : 2 ** 32 + owner * 2 ** 20 + index - 1;
	// Quantity 4 with suppressed copyIndex 1 -> active copyIndices: 2, 3 -> named -2, -3.
	assert.equal(projectBodyName(loaded, splitId(2, 0), params), 'Body 1-2');
	assert.equal(projectBodyName(loaded, splitId(2, 1), params), 'Body 1-3');

	// Deleting the path sketch cascades deletion to path_pattern.
	const chain = new FeatureChain();
	chain.add(loaded.features[0]);
	assert.equal(chain.missingInput(loaded.features[1]), undefined);
	const delSketch = planDeletion(loaded, { kind: 'sketch', id: 10 }, new Map());
	assert.deepEqual([...(delSketch?.features ?? [])], [2]);
});

test('pending pattern copies translate only the selected faces and keep source body geometry alive', () => {
	const scene = new Scene();
	const material = new MeshBasicMaterial();
	const sourceGeometry = new BufferGeometry();
	const source = (body: number) => body === 1 ? {
		surface: { geometry: sourceGeometry },
		mesh: {
			positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
			indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
		},
		faceTriangles: new Map([[0, [0]], [1, [3]]]),
	} : undefined;
	const faces = new PatternGhosts(scene, {
		kind: 'pending', faces: [{ body: 1, face: 1 }], offsets: [[5, 0, 0], [0, 10, 0]],
	}, source, material);
	const [faceCopies] = scene.children;
	assert.ok(faceCopies instanceof InstancedMesh);
	assert.equal(faceCopies.count, 2);
	assert.deepEqual(Array.from(faceCopies.geometry.getAttribute('position').array), [0, 0, 0, 0, 1, 0, 0, 0, 1]);
	const matrix = new Matrix4();
	faceCopies.getMatrixAt(1, matrix);
	assert.deepEqual(new Vector3().setFromMatrixPosition(matrix).toArray(), [0, 10, 0]);
	faces.updateVisibility(true, () => false);
	assert.equal(faceCopies.visible, false);
	let faceDisposed = false;
	faceCopies.geometry.addEventListener('dispose', () => { faceDisposed = true; });
	faces.dispose();
	assert.equal(faceDisposed, true);
	assert.equal(scene.children.length, 0);

	const bodies = new PatternGhosts(scene, { kind: 'pending', bodies: [1], offsets: [[5, 0, 0]] }, source, material);
	const [bodyCopies] = scene.children;
	assert.ok(bodyCopies instanceof InstancedMesh);
	assert.equal(bodyCopies.geometry, sourceGeometry);
	let sourceDisposed = false;
	sourceGeometry.addEventListener('dispose', () => { sourceDisposed = true; });
	bodies.dispose();
	assert.equal(sourceDisposed, false);
	assert.equal(scene.children.length, 0);
});

test('scale feature supports uniform and per-axis modes, parameters, persistence, and dependency deletion', () => {
	assert.match(mircadIcons.scale, /<svg/);
	assert.deepEqual(resolvedScaleFactors({ scaleType: 'uniform', scaleFactor: 2.5, xScale: 1, yScale: 1, zScale: 1 }), [2.5, 2.5, 2.5]);
	assert.deepEqual(resolvedScaleFactors({ scaleType: 'per_axis', scaleFactor: 2.5, xScale: 2, yScale: 0.5, zScale: 3 }), [2, 0.5, 3]);
	assert.equal(validScaleFactors([2, 0.5, 3]), true);
	assert.equal(validScaleFactors([0, 1, 1]), false);
	assert.equal(validScaleFactors([-1, 1, 1]), false);
	assert.equal(isIdentityScale([1, 1, 1]), true);
	assert.equal(isIdentityScale([1, 1.5, 1]), false);

	const project = emptyProject();
	project.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 },
		},
		{
			kind: 'scale', id: 2, bodies: [1], point: [5, 5, 0],
			scaleType: 'uniform', scaleFactor: 2, xScale: 1, yScale: 1, zScale: 1,
			expressions: { 'scale-factor': 'k' },
		},
		{
			kind: 'scale', id: 3, bodies: [1],
			scaleType: 'per_axis', scaleFactor: 1, xScale: 2, yScale: 0.5, zScale: 1.5,
			expressions: { 'scale-x': 'sx', 'scale-y': 'sy', 'scale-z': 'sz' },
		},
	);
	const loaded = readProject(JSON.stringify(project));
	assert.equal(loaded.features.length, 3);
	const uniform = loaded.features[1];
	const perAxis = loaded.features[2];
	assert.equal(uniform.kind, 'scale');
	assert.equal(uniform.scaleType, 'uniform');
	assert.deepEqual(uniform.point, [5, 5, 0]);
	assert.equal(perAxis.kind, 'scale');
	assert.equal(perAxis.scaleType, 'per_axis');
	assert.equal(perAxis.point, undefined);

	const params = new Map([['k', 3], ['sx', 1.2], ['sy', 0.8], ['sz', 2.5]]);
	const resolvedUniform = resolveFeature(uniform, params);
	assert.equal(resolvedUniform.error, undefined);
	assert.equal(resolvedUniform.feature.kind === 'scale' && resolvedUniform.feature.scaleFactor, 3);

	const resolvedPerAxis = resolveFeature(perAxis, params);
	assert.equal(resolvedPerAxis.error, undefined);
	assert.deepEqual(
		resolvedPerAxis.feature.kind === 'scale' ? [resolvedPerAxis.feature.xScale, resolvedPerAxis.feature.yScale, resolvedPerAxis.feature.zScale] : [],
		[1.2, 0.8, 2.5],
	);

	const badResolved = resolveFeature(uniform, new Map([['k', 0]]));
	assert.ok(badResolved.error);

	const chain = new FeatureChain();
	chain.add(loaded.features[0]);
	assert.equal(chain.missingInput(uniform), undefined);
	chain.add(uniform);
	assert.equal(chain.missingInput(perAxis), undefined);

	const deletion = planDeletion(loaded, { kind: 'body', id: 1 }, new Map());
	assert.deepEqual([...(deletion?.features ?? [])], [1, 2, 3]);

	const invalidZero = structuredClone(project);
	(invalidZero.features[1] as Extract<typeof invalidZero.features[number], { kind: 'scale' }>).scaleFactor = 0;
	assert.throws(() => readProject(JSON.stringify(invalidZero)), /Invalid scale factors/);
});

test('point snapping includes arc and circle centers on bodies and sketches', () => {
	// 1. Sketch with an open arc and a closed circle
	const sketchSnaps = sketchSnapPoints({
		id: 1,
		plane: { origin: [0, 0, 5], x_dir: [1, 0, 0], y_dir: [0, 1, 0] },
		drawing: {
			points: [],
			paths: [
				{
					points: [[10, 0], [0, 10]],
					segments: [{ type: 'arc', center: [0, 0], radius: 10, start: 0, sweep: Math.PI / 2 }],
					construction: false,
				},
				{
					points: [[25, 4], [15, 4], [25, 4]],
					segments: [{ type: 'arc', center: [20, 4], radius: 5, start: 0, sweep: Math.PI * 2 }],
					construction: true,
				},
			],
		},
	});
	const hasPoint = (samples: readonly { point: [number, number, number] }[], target: [number, number, number]) =>
		samples.some(({ point }) => Math.hypot(point[0] - target[0], point[1] - target[1], point[2] - target[2]) < 1e-3);
	assert.equal(hasPoint(sketchSnaps, [0, 0, 5]), true);
	assert.equal(hasPoint(sketchSnaps, [20, 4, 5]), true);
	assert.equal(hasPoint(sketchSnaps, [25, 4, 5]), false);
	assert.equal(hasPoint(sketchSnaps, [15, 4, 5]), false);
	assert.equal(hasPoint(sketchSnaps, [10, 0, 5]), true);
	assert.equal(hasPoint(sketchSnaps, [0, 10, 5]), true);

	// 2. Body face with an exact arcCenter AND a tessellated circular arc fallback
	const arcPts: number[] = [];
	for (let i = 0; i <= 8; i++) {
		const a = (i / 8) * (Math.PI / 2);
		arcPts.push(10 + 4 * Math.cos(a), 20 + 4 * Math.sin(a), 0);
	}
	const exactEdgePts = [0, 0, 0, 2, 0, 0];
	const mesh = {
		positions: new Float32Array([0, 0, 0, 30, 0, 0, 0, 30, 0]),
		normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
		indices: new Uint32Array([0, 1, 2]),
		faces: new Uint32Array([0]),
		edgeOffsets: new Uint32Array([0, 2, 2 + 9]),
		edgePoints: new Float32Array([...exactEdgePts, ...arcPts]),
	};
	const bodySnaps = bodySnapPoints(mesh, [0], [0, 1], [[5, 6, 0], null]);
	assert.equal(hasPoint(bodySnaps, [5, 6, 0]), true);
	assert.equal(hasPoint(bodySnaps, [10, 20, 0]), true);
	assert.equal(isCircularLoop(meshEdgePoints(mesh, 1)), false);

	const circleMesh = {
		...mesh, edgeOffsets: new Uint32Array([0, 5]),
		edgePoints: new Float32Array([7, 6, 0, 5, 8, 0, 3, 6, 0, 5, 4, 0, 7, 6, 0]),
	};
	assert.ok(isCircularLoop(meshEdgePoints(circleMesh, 0)));
	const circleSnaps = bodySnapPoints(circleMesh, [0], [0]);
	assert.ok(hasPoint(circleSnaps, [5, 6, 0]));
	assert.ok(!hasPoint(circleSnaps, [7, 6, 0]));
	assert.ok(!hasPoint(circleSnaps, [3, 6, 0]));
});

test('section analysis resolves plane transforms, bbox-adaptive bounds, expressions, persistence, and deletion', () => {
	// 1. Angle wrapping modulo 360
	assert.equal(normalizeSectionAngle(0), 0);
	assert.equal(normalizeSectionAngle(-0), 0);
	assert.equal(normalizeSectionAngle(360), 0);
	assert.equal(normalizeSectionAngle(-360), 0);
	assert.equal(normalizeSectionAngle(375), 15);
	assert.equal(normalizeSectionAngle(-375), -15);
	assert.equal(normalizeSectionAngle(720), 0);
	assert.equal(normalizeSectionAngle(-461), -101);
	assert.equal(gizmoToSectionValues({ translation: [0, 0, 0], rotation: [405, -461, 0] }, false).angle1, -101);
	assert.equal(gizmoToSectionValues({ translation: [0, 0, 0], rotation: [405, -461, 0] }, false).angle2, 45);

	// 1b. Datum plane with expressions, yaw (Angle 1), pitch (Angle 2), distance, and flip
	const xy = datumFrame({ axis: 'XY', offset: 0 });
	const xz = datumFrame({ axis: 'XZ', offset: 0, z_up: true });
	const params = new Map([['cutDepth', 12], ['tilt', 30]]);
	const resolvedDatum = resolveSectionPlane(
		{
			id: 10,
			name: 'Section 1',
			plane: { kind: 'datum', axis: 'XZ' },
			distance: 0,
			angle1: 0,
			angle2: 0,
			flip: false,
			showHatch: true,
			showPlane: true,
			expressions: { 'section-distance': 'cutDepth / 2', 'section-angle-1': 'tilt' },
		},
		xz,
		undefined,
		params,
	);
	assert.equal(resolvedDatum.distance, 6);
	assert.equal(resolvedDatum.angle1, 30);
	assert.equal(resolvedDatum.angle2, 0);
	// Angle 1 = yaw (+30 deg around world +Z): XZ normal (0,-1,0) -> (sin(30), -cos(30), 0), xDir stays horizontal (z=0)
	assert.ok(Math.abs(resolvedDatum.normal[0] - 0.5) < 1e-6);
	assert.ok(Math.abs(resolvedDatum.normal[1] - (-Math.cos(Math.PI / 6))) < 1e-6);
	assert.ok(Math.abs(resolvedDatum.normal[2]) < 1e-6);
	assert.ok(Math.abs(resolvedDatum.xDir[2]) < 1e-12);
	// Origin shifts along the outward arrow (-normal) by distance=6
	assert.ok(Math.abs(resolvedDatum.origin[0] - (-3)) < 1e-6);
	assert.ok(Math.abs(resolvedDatum.origin[1] - 6 * Math.cos(Math.PI / 6)) < 1e-6);
	assert.ok(Math.abs(resolvedDatum.origin[2]) < 1e-6);

	// Verify Angle 2 = pitch (+30 deg around horizontal xDir): XZ normal (0,-1,0) -> (0, -cos(30), -sin(30)), xDir stays +X (horizontal)
	const resolvedAngle2 = resolveSectionPlane(
		{ id: 14, name: 'A2', plane: { kind: 'datum', axis: 'XZ' }, distance: 0, angle1: 0, angle2: 30, flip: false, showHatch: true, showPlane: true },
		xz, undefined,
	);
	assert.ok(Math.abs(resolvedAngle2.normal[0]) < 1e-6);
	assert.ok(Math.abs(resolvedAngle2.normal[1] - (-Math.cos(Math.PI / 6))) < 1e-6);
	assert.ok(Math.abs(resolvedAngle2.normal[2] - (-0.5)) < 1e-6);
	assert.ok(Math.abs(resolvedAngle2.xDir[0] - 1) < 1e-6 && Math.abs(resolvedAngle2.xDir[1]) < 1e-6 && Math.abs(resolvedAngle2.xDir[2]) < 1e-12);

	// Combined (angle1=45 yaw, angle2=45 pitch): horizontal axis xDir stays strictly horizontal (z === 0)
	const combined = resolveSectionPlane(
		{ id: 15, name: 'Both', plane: { kind: 'datum', axis: 'XZ' }, distance: 0, angle1: 45, angle2: 45, flip: false, showHatch: true, showPlane: true },
		xz, undefined,
	);
	assert.ok(Math.abs(combined.xDir[2]) < 1e-12);
	assert.ok(Math.abs(combined.xDir[0] - Math.SQRT1_2) < 1e-6);
	assert.ok(Math.abs(combined.xDir[1] - Math.SQRT1_2) < 1e-6);

	// Rotating from (distance=-10, angle2=0) -> angle2=45 on XY with anchor adjustment keeps origin fixed at (0,0,10),
	// AND then moving distance from -10 -> -15 moves origin strictly +5 along the 45° rotated normal (or -5 along outward arrow)!
	const anchor = adjustAnchorOffsetForAngles(
		{ plane: { kind: 'datum', axis: 'XY' }, anchorOffset: undefined, distance: -10, flip: false, angle1: 0, angle2: 0 },
		xy, 0, 45,
	);
	const rotatedInPlace = resolveSectionPlane(
		{ id: 13, name: 'Rot', plane: { kind: 'datum', axis: 'XY' }, distance: -10, angle1: 0, angle2: 45, flip: false, showHatch: true, showPlane: true, anchorOffset: anchor },
		xy, undefined,
	);
	assert.ok(Math.hypot(rotatedInPlace.origin[0], rotatedInPlace.origin[1], rotatedInPlace.origin[2] - 10) < 1e-6);
	const draggedAlongTilted = resolveSectionPlane(
		{ id: 13, name: 'Rot', plane: { kind: 'datum', axis: 'XY' }, distance: -15, angle1: 0, angle2: 45, flip: false, showHatch: true, showPlane: true, anchorOffset: anchor },
		xy, undefined,
	);
	const moveDelta = new Vector3(...draggedAlongTilted.origin).sub(new Vector3(...rotatedInPlace.origin));
	const expectedDelta = new Vector3(...rotatedInPlace.normal).multiplyScalar(5);
	assert.ok(moveDelta.distanceTo(expectedDelta) < 1e-6);

	const flipped = resolveSectionPlane(
		{
			id: 11,
			name: 'Section Flipped',
			plane: { kind: 'datum', axis: 'XZ' },
			distance: 6,
			angle1: 30,
			angle2: 0,
			flip: true,
			showHatch: false,
			showPlane: true,
		},
		xz,
		undefined,
	);
	assert.ok(Math.abs(flipped.cutNormal[0] + resolvedDatum.cutNormal[0]) < 1e-6);
	assert.ok(Math.abs(flipped.cutNormal[1] + resolvedDatum.cutNormal[1]) < 1e-6);

	// 2. Planar face orients inward so body stays visible at distance=0 and negative distance slices into body (matching outward arrow)
	const topFacePlane = { origin: [0, 0, 20] as [number, number, number], x_dir: [1, 0, 0] as [number, number, number], y_dir: [0, 1, 0] as [number, number, number] };
	const resolvedFace = resolveSectionPlane(
		{
			id: 12,
			name: 'Face Section',
			plane: { kind: 'face', face: { feature: 1, role: 'top' } },
			distance: -5,
			angle1: 0,
			angle2: 0,
			flip: false,
			showHatch: true,
			showPlane: true,
		},
		topFacePlane,
		[10, 15, 20],
	);
	assert.deepEqual(resolvedFace.pivot, [10, 15, 20]);
	// Inward normal is (0, 0, -1), outward arrow is (0, 0, +1), so distance=-5 puts origin at z=15 and gizmo popup matches sidebar (-5)
	assert.ok(Math.abs(resolvedFace.normal[2] - (-1)) < 1e-6);
	assert.ok(Math.abs(resolvedFace.origin[2] - 15) < 1e-6);
	assert.equal(sectionGizmoFrame(resolvedFace).translation[2], -5);
	const clip = sectionClipPlane(resolvedFace);
	// Point inside body below cut (z=5) is kept (>= 0); point above cut (z=18) is clipped (< 0)
	assert.ok(clip.distanceToPoint(new Vector3(10, 15, 5)) > 0);
	assert.ok(clip.distanceToPoint(new Vector3(10, 15, 18)) < 0);

	// 3. Plane bounds adapt to visible body bbox AND tilt to cover all 8 corners
	const box = new Box3(new Vector3(-10, -20, 0), new Vector3(30, 40, 100));
	const flatBounds = computeSectionPlaneBounds(
		resolveSectionPlane({ id: 1, name: 'Flat', plane: { kind: 'datum', axis: 'XY' }, distance: 0, angle1: 0, angle2: 0, flip: false, showHatch: true, showPlane: true }, xy, undefined),
		box,
	);
	const tilted = resolveSectionPlane(
		{ id: 2, name: 'Tilted', plane: { kind: 'datum', axis: 'XY' }, distance: 0, angle1: 0, angle2: 45, flip: false, showHatch: true, showPlane: true },
		xy,
		undefined,
	);
	const tiltedBounds = computeSectionPlaneBounds(tilted, box);
	// Tilting a tall box (z up to 100) by 45 deg increases projected V extent significantly
	assert.ok(tiltedBounds.height > flatBounds.height);
	// Verify every corner of the box projects inside [minU, maxU] x [minV, maxV]
	const origin = new Vector3(...tilted.origin);
	const xDir = new Vector3(...tilted.xDir);
	const yDir = new Vector3(...tilted.yDir);
	for (const x of [box.min.x, box.max.x]) {
		for (const y of [box.min.y, box.max.y]) {
			for (const z of [box.min.z, box.max.z]) {
				const rel = new Vector3(x, y, z).sub(origin);
				const u = rel.dot(xDir);
				const v = rel.dot(yDir);
				assert.ok(u >= tiltedBounds.minU && u <= tiltedBounds.maxU);
				assert.ok(v >= tiltedBounds.minV && v <= tiltedBounds.maxV);
			}
		}
	}

	// 4. Material-dependent cross-section base colors with black hatch
	const theme = getTheme();
	const blueCut = deriveSectionColors({ color: '#3b82f6', opacity: 1, metalness: 0, roughness: 0.2 }, theme);
	const darkCut = deriveSectionColors({ color: '#222428', opacity: 1, metalness: 0, roughness: 0.9 }, theme);
	assert.ok(blueCut.base.b > blueCut.base.r);
	assert.ok(darkCut.base.r < blueCut.base.b);
	assert.equal(blueCut.hatch.getHex(), 0x000000);
	assert.equal(darkCut.hatch.getHex(), 0x000000);

	// 4b. Exact cut perimeter extraction (single plane & two simultaneous planes)
	const cubeGeom = new BoxGeometry(10, 10, 10);
	const zPlane = new Plane(new Vector3(0, 0, 1), 0); // z = 0 cuts cube in half -> 10x10 square (perimeter = 40)
	const singlePerimeter = extractSectionCutPerimeter(cubeGeom, new Matrix4(), zPlane, []);
	let totalLen = 0;
	for (let i = 0; i < singlePerimeter.length; i += 6) {
		totalLen += Math.hypot(
			singlePerimeter[i + 3] - singlePerimeter[i],
			singlePerimeter[i + 4] - singlePerimeter[i + 1],
			singlePerimeter[i + 5] - singlePerimeter[i + 2],
		);
	}
	assert.ok(Math.abs(totalLen - 40) < 1e-4, `Expected perimeter 40, got ${totalLen}`);

	// Add a second perpendicular plane x = 0 keeping x >= 0 -> 5x10 rectangle on z = 0 (perimeter = 30, including crease along x = 0)
	const xPlane = new Plane(new Vector3(1, 0, 0), 0);
	const dualPerimeter = extractSectionCutPerimeter(cubeGeom, new Matrix4(), zPlane, [xPlane]);
	let dualLen = 0;
	for (let i = 0; i < dualPerimeter.length; i += 6) {
		dualLen += Math.hypot(
			dualPerimeter[i + 3] - dualPerimeter[i],
			dualPerimeter[i + 4] - dualPerimeter[i + 1],
			dualPerimeter[i + 5] - dualPerimeter[i + 2],
		);
	}
	assert.ok(Math.abs(dualLen - 30) < 1e-4, `Expected dual-cut perimeter 30, got ${dualLen}`);
	cubeGeom.dispose();

	// 5. Project serialization & deletion planning with multiple sections
	const project = {
		...emptyProject(),
		parameters: [{ name: 'offset', expression: '10' }],
		construction: [
			{ id: 2, name: 'Plane 1', mode: 'offsetPlane' as const, inputs: [{ kind: 'datum' as const, axis: 'XY' as const }], values: [5] },
		],
		sections: [
			{
				id: 3, name: 'Section 1', plane: { kind: 'datum' as const, axis: 'XY' as const },
				distance: 10, angle1: 15, angle2: -10, flip: true, showHatch: true, showPlane: false,
				expressions: { 'section-distance': 'offset' },
			},
			{
				id: 4, name: 'Section 2', plane: { kind: 'construction' as const, id: 2 },
				distance: 0, angle1: 0, angle2: 0, flip: false, showHatch: false, showPlane: true,
			},
		],
		scene: {
			bodies: { group: true, hidden: [] },
			sketches: { group: true, hidden: [] },
			construction: { group: false, hidden: [2] },
			sections: { group: true, hidden: [4] },
			sketchVisibilityOverrides: [],
		},
	};
	const loaded = readProject(JSON.stringify(project));
	assert.equal(loaded.sections?.length, 2);
	assert.equal(loaded.sections?.[0].expressions?.['section-distance'], 'offset');
	assert.equal(loaded.sections?.[0].flip, true);
	assert.equal(loaded.sections?.[0].showPlane, false);
	assert.deepEqual(loaded.scene?.sections, { group: true, hidden: [4] });
	assert.deepEqual(loaded.scene?.construction, { group: false, hidden: [2] });

	// Direct deletion of Section 1 removes only Section 1
	const delDirect = planDeletion(loaded, { kind: 'section', id: 3 }, new Map());
	assert.deepEqual([...(delDirect?.sections ?? [])], [3]);
	assert.equal(delDirect?.construction.size, 0);

	// Deleting Plane 1 cascades to dependent Section 2
	const delPlane = planDeletion(loaded, { kind: 'construction', id: 2 }, new Map());
	assert.deepEqual([...(delPlane?.construction ?? [])], [2]);
	assert.deepEqual([...(delPlane?.sections ?? [])], [4]);
});

test('section horizontal axis stays strictly horizontal regardless of angle1 (yaw) and angle2 (pitch)', () => {
	const planeConfigs = [
		{ name: 'datum XY', plane: { kind: 'datum' as const, axis: 'XY' as const }, base: datumFrame({ axis: 'XY', offset: 0, z_up: true }), expectedNormal: new Vector3(0, 0, 1) },
		{ name: 'datum XZ', plane: { kind: 'datum' as const, axis: 'XZ' as const }, base: datumFrame({ axis: 'XZ', offset: 0, z_up: true }), expectedNormal: new Vector3(0, -1, 0) },
		{ name: 'datum YZ', plane: { kind: 'datum' as const, axis: 'YZ' as const }, base: datumFrame({ axis: 'YZ', offset: 0, z_up: true }), expectedNormal: new Vector3(1, 0, 0) },
		{
			name: 'vertical +X face',
			plane: { kind: 'face' as const, face: { feature: 1, role: 'side' } },
			base: { origin: [5, -20, 5] as [number, number, number], x_dir: [0, 1, 0] as [number, number, number], y_dir: [0, 0, 1] as [number, number, number] },
			expectedNormal: new Vector3(-1, 0, 0),
		},
		{
			name: '45-deg sloped face',
			plane: { kind: 'face' as const, face: { feature: 2, role: 'bevel' } },
			base: { origin: [0, 0, 0] as [number, number, number], x_dir: [0, 1, 0] as [number, number, number], y_dir: [-Math.SQRT1_2, 0, Math.SQRT1_2] as [number, number, number] },
			expectedNormal: new Vector3(-Math.SQRT1_2, 0, -Math.SQRT1_2),
		},
		{
			name: 'top horizontal face',
			plane: { kind: 'face' as const, face: { feature: 3, role: 'top' } },
			base: { origin: [0, 0, 10] as [number, number, number], x_dir: [1, 0, 0] as [number, number, number], y_dir: [0, 1, 0] as [number, number, number] },
			expectedNormal: new Vector3(0, 0, -1),
		},
	];

	const yaws = [-180, -135, -101, -90, -45, 0, 17, 30, 45, 90, 135];
	const pitches = [-90, -60, -45, -30, 0, 22.5, 30, 45, 60, 89, 90, 120];

	for (const cfg of planeConfigs) {
		const atZero = resolveSectionPlane(
			{ id: 1, name: cfg.name, plane: cfg.plane, distance: 0, angle1: 0, angle2: 0, flip: false, showHatch: true, showPlane: true },
			cfg.base, undefined,
		);
		assert.ok(new Vector3(...atZero.normal).distanceTo(cfg.expectedNormal) < 1e-6, `${cfg.name}: base normal mismatch at (0,0)`);

		for (const angle1 of yaws) {
			for (const angle2 of pitches) {
				for (const flip of [false, true]) {
					const resolved = resolveSectionPlane(
						{ id: 1, name: cfg.name, plane: cfg.plane, distance: 0, angle1, angle2, flip, showHatch: true, showPlane: true },
						cfg.base, undefined,
					);
					const x = new Vector3(...resolved.xDir);
					const y = new Vector3(...resolved.yDir);
					const n = new Vector3(...resolved.normal);
					// Horizontal axis must stay strictly horizontal (z === 0) for every (angle1, angle2)
					assert.ok(
						Math.abs(x.z) < 1e-12,
						`${cfg.name} (angle1=${angle1}, angle2=${angle2}, flip=${flip}): xDir.z=${x.z} must be 0`,
					);
					assert.ok(Math.abs(x.length() - 1) < 1e-6);
					assert.ok(Math.abs(y.length() - 1) < 1e-6);
					assert.ok(Math.abs(n.length() - 1) < 1e-6);
					assert.ok(x.clone().cross(y).distanceTo(n) < 1e-6);
				}
			}
		}
	}
});

test('section gizmo stays rigidly locked to plane yaw/pitch axes across arbitrary sequential drags', () => {
	const ringPoint = (u: Vector3, v: Vector3, deg: number): Vector3 => {
		const rad = (deg * Math.PI) / 180;
		return u.clone().multiplyScalar(Math.cos(rad)).addScaledVector(v, Math.sin(rad));
	};

	const planeConfigs = [
		{ name: 'datum XY', plane: { kind: 'datum' as const, axis: 'XY' as const }, base: datumFrame({ axis: 'XY', offset: 0, z_up: true }), pivot: undefined },
		{ name: 'datum XZ', plane: { kind: 'datum' as const, axis: 'XZ' as const }, base: datumFrame({ axis: 'XZ', offset: 0, z_up: true }), pivot: undefined },
		{ name: 'datum YZ', plane: { kind: 'datum' as const, axis: 'YZ' as const }, base: datumFrame({ axis: 'YZ', offset: 0, z_up: true }), pivot: undefined },
		{
			name: 'vertical +X face',
			plane: { kind: 'face' as const, face: { feature: 1, role: 'side' } },
			base: { origin: [5, -20, 5] as [number, number, number], x_dir: [0, 1, 0] as [number, number, number], y_dir: [0, 0, 1] as [number, number, number] },
			pivot: [5, -20, 5] as [number, number, number],
		},
		{
			name: '45-deg sloped face',
			plane: { kind: 'face' as const, face: { feature: 2, role: 'bevel' } },
			base: { origin: [0, 0, 0] as [number, number, number], x_dir: [0, 1, 0] as [number, number, number], y_dir: [-Math.SQRT1_2, 0, Math.SQRT1_2] as [number, number, number] },
			pivot: [0, 0, 0] as [number, number, number],
		},
	];

	const dragSequences: readonly (readonly { axis: 'x' | 'y'; delta: number }[])[] = [
		// Single-axis large drag including -101 deg and wrapping past +-360 deg
		[{ axis: 'y', delta: -101 }],
		[{ axis: 'x', delta: -101 }],
		[{ axis: 'y', delta: 405 }, { axis: 'x', delta: -390 }],
		// Sequential pitch (x) and yaw (y) drags in both orders
		[
			{ axis: 'x', delta: 30 },
			{ axis: 'y', delta: -101 },
			{ axis: 'x', delta: 25 },
			{ axis: 'y', delta: 60 },
		],
		[
			{ axis: 'y', delta: 90 },
			{ axis: 'x', delta: -45 },
			{ axis: 'y', delta: -101 },
			{ axis: 'x', delta: 30 },
		],
	];

	for (const cfg of planeConfigs) {
		for (const flip of [false, true]) {
			for (const sequence of dragSequences) {
				let distance = 12;
				let angle1 = 0;
				let angle2 = 0;
				let anchorOffset: [number, number, number] | undefined;

				const resolveCurrent = () => resolveSectionPlane(
					{
						id: 1, name: cfg.name, plane: cfg.plane,
						distance, angle1, angle2, flip, showHatch: true, showPlane: true,
						anchorOffset,
					},
					cfg.base, cfg.pivot,
				);

				const initial = resolveCurrent();
				const fixedOrigin = new Vector3(...initial.origin);

				for (const step of sequence) {
					const before = resolveCurrent();
					const gizmoBefore = sectionGizmoFrame(before);
					const bx = new Vector3(...gizmoBefore.axes.x);
					const by = new Vector3(...gizmoBefore.axes.y);
					const bz = new Vector3(...gizmoBefore.axes.z);
					const bxRingAxis = new Vector3(...gizmoBefore.rotateRingBases.x.axis);
					const bxRingU = new Vector3(...gizmoBefore.rotateRingBases.x.u);
					const bxRingV = new Vector3(...gizmoBefore.rotateRingBases.x.v);
					const byRingAxis = new Vector3(...gizmoBefore.rotateRingBases.y.axis);
					const byRingU = new Vector3(...gizmoBefore.rotateRingBases.y.u);
					const byRingV = new Vector3(...gizmoBefore.rotateRingBases.y.v);

					// 1. Gizmo frames are orthonormal; horizontal axis has z === 0; arrow points along -cutNormal
					assert.ok(Math.abs(bx.z) < 1e-12);
					assert.ok(bx.clone().cross(by).distanceTo(bz.clone().negate()) < 1e-6);
					assert.ok(bz.distanceTo(new Vector3(...before.cutNormal).negate()) < 1e-6);
					assert.ok(bxRingU.clone().cross(bxRingV).distanceTo(bxRingAxis) < 1e-6);
					assert.ok(bxRingAxis.distanceTo(bx) < 1e-6);
					assert.ok(byRingU.clone().cross(byRingV).distanceTo(byRingAxis) < 1e-6);
					assert.ok(byRingAxis.distanceTo(new Vector3(0, 0, 1)) < 1e-6);

					// 2. Simulate TransformGizmo drag on `step.axis` by `step.delta` degrees
					// x-ring (Angle 2 = pitch): rotateRingBases.x; y-ring (Angle 1 = yaw): rotateRingBases.y
					const dragU = step.axis === 'x' ? bxRingU : byRingU;
					const dragV = step.axis === 'x' ? bxRingV : byRingV;
					const nextGizmoRot: [number, number, number] = [...gizmoBefore.rotation];
					nextGizmoRot[step.axis === 'x' ? 0 : 1] += step.delta;
					const mapped = gizmoToSectionValues({ translation: gizmoBefore.translation, rotation: nextGizmoRot }, flip);

					anchorOffset = adjustAnchorOffsetForAngles(
						{ plane: cfg.plane, anchorOffset, distance, flip, angle1, angle2 },
						cfg.base, mapped.angle1, mapped.angle2,
					);
					angle1 = mapped.angle1;
					angle2 = mapped.angle2;

					const after = resolveCurrent();
					const gizmoAfter = sectionGizmoFrame(after);
					const ax = new Vector3(...gizmoAfter.axes.x);
					const ay = new Vector3(...gizmoAfter.axes.y);
					const az = new Vector3(...gizmoAfter.axes.z);
					const axRingU = new Vector3(...gizmoAfter.rotateRingBases.x.u);
					const axRingV = new Vector3(...gizmoAfter.rotateRingBases.x.v);
					const ayRingU = new Vector3(...gizmoAfter.rotateRingBases.y.u);
					const ayRingV = new Vector3(...gizmoAfter.rotateRingBases.y.v);

					// 3. Horizontal axis ALWAYS remains strictly horizontal (z === 0)
					assert.ok(Math.abs(ax.z) < 1e-12);
					if (step.axis === 'x') {
						// Pitch (Angle 2): rotates around horizontal side xAxis -> xAxis stays 100% invariant
						assert.ok(ax.distanceTo(bx) < 1e-6, `${cfg.name} flip=${flip}: x-side drifted during pitch drag`);
						assert.ok(Math.abs(az.dot(bz) - Math.cos((step.delta * Math.PI) / 180)) < 1e-6);
					} else {
						// Yaw (Angle 1): rotates around vertical +Z -> xAxis rotates by exact delta in XY plane
						assert.ok(Math.abs(ax.dot(bx) - Math.cos((step.delta * Math.PI) / 180)) < 1e-6);
					}

					// 4. Drag handle 3D point (45° + delta in locked drag-start frame) equals post-release idle handle (45° in rotated frame)
					const handleDuringDrag = ringPoint(dragU, dragV, 45 + step.delta);
					const afterU = step.axis === 'x' ? axRingU : ayRingU;
					const afterV = step.axis === 'x' ? axRingV : ayRingV;
					const handleAfterRelease = ringPoint(afterU, afterV, 45);
					assert.ok(
						handleDuringDrag.distanceTo(handleAfterRelease) < 1e-6,
						`${cfg.name} flip=${flip} axis=${step.axis} delta=${step.delta}: handle jumped by ${handleDuringDrag.distanceTo(handleAfterRelease)}`,
					);

					// 5. Both rotation handle dots (45°) lie strictly ON the section plane (perpendicular to cutNormal): red along yDir, green along xAxis
					const redIdle = ringPoint(axRingU, axRingV, 45);
					const greenIdle = ringPoint(ayRingU, ayRingV, 45);
					assert.ok(Math.abs(redIdle.dot(az)) < 1e-6, 'red pitch handle must lie on the section plane');
					assert.ok(redIdle.distanceTo(ay) < 1e-6, 'red pitch handle must align with plane yDir');
					assert.ok(Math.abs(greenIdle.dot(az)) < 1e-6, 'green yaw handle must lie on the section plane');
					assert.ok(greenIdle.distanceTo(ax) < 1e-6, 'green yaw handle must align with plane xAxis');

					// 6. Origin pivot dot stays strictly stationary during rotation even with distance != 0
					assert.ok(new Vector3(...after.origin).distanceTo(fixedOrigin) < 1e-6);
				}

				// 7. After arbitrary sequential rotations, dragging distance arrow moves strictly along arrow axis (-cutNormal)
				// and gizmo popup translation[2] ALWAYS equals section distance for both flip=false and flip=true!
				const beforeMove = resolveCurrent();
				const gizmoMove = sectionGizmoFrame(beforeMove);
				assert.equal(gizmoMove.translation[2], distance);
				const nextGizmoTrans: [number, number, number] = [gizmoMove.translation[0], gizmoMove.translation[1], gizmoMove.translation[2] + 7];
				distance = gizmoToSectionValues({ translation: nextGizmoTrans, rotation: gizmoMove.rotation }, flip).distance;
				assert.equal(distance, beforeMove.distance + 7);
				const afterMove = resolveCurrent();
				assert.equal(sectionGizmoFrame(afterMove).translation[2], distance);
				const moveDelta = new Vector3(...afterMove.origin).sub(new Vector3(...beforeMove.origin));
				const expectedMove = new Vector3(...gizmoMove.axes.z).multiplyScalar(7);
				assert.ok(moveDelta.distanceTo(expectedMove) < 1e-6);

				// 8. Flipping with negated distance keeps plane origin strictly stationary while popup & sidebar stay equal
				const flippedSection = resolveSectionPlane(
					{
						id: 1, name: cfg.name, plane: cfg.plane,
						distance: -distance, angle1, angle2, flip: !flip, showHatch: true, showPlane: true,
						anchorOffset,
					},
					cfg.base, cfg.pivot,
				);
				assert.ok(new Vector3(...flippedSection.origin).distanceTo(new Vector3(...afterMove.origin)) < 1e-6);
				assert.equal(sectionGizmoFrame(flippedSection).translation[2], -distance);
			}
		}
	}
});

test('split body round-trips all tool kinds, tracks split bodies, resolves tools, and plans deletions', () => {
	assert.ok(mircadIcons.splitBody.includes('<svg'));

	const project = emptyProject();
	project.sketches.push({
		id: 10,
		name: 'Split Sketch',
		snapshot: { points: [], constraints: [] },
		links: [],
		support: null,
		plane: { axis: 'XY', offset: 0 },
		constructionEdges: [],
	});
	project.construction.push({
		id: 20,
		name: 'Mid Plane',
		mode: 'offsetPlane',
		inputs: [{ kind: 'datum', axis: 'YZ' }],
		values: [5],
	});
	const splitId = (owner: number, extraIndex: number) => 2 ** 32 + owner * 2 ** 20 + extraIndex;
	const createdBySplit2 = splitId(2, 0);

	project.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 20, width: 20, height: 10 },
		},
		{
			kind: 'split_body', id: 2, bodies: [1], tool: { kind: 'datum', axis: 'YZ' }, extendTool: true,
		},
		{
			kind: 'split_body', id: 3, bodies: [createdBySplit2],
			tool: { kind: 'construction', id: 20, name: 'Mid Plane', plane: { origin: [5, 0, 0], x_dir: [0, 1, 0], y_dir: [0, 0, 1] } },
			extendTool: true,
		},
		{
			kind: 'split_body', id: 4, bodies: [1],
			tool: { kind: 'face', body: createdBySplit2, face: { feature: 1, role: 'top' } },
			extendTool: false,
		},
		{
			kind: 'split_body', id: 5, bodies: [1],
			tool: { kind: 'sketch', sketch: 10, curve: 'seg-1' },
			extendTool: true,
		},
	);

	// 1. Round-trip serialization preserves all 4 tool kinds and accepts references to split-created bodies
	const loaded = readProject(JSON.stringify(project));
	assert.equal(loaded.features.length, 5);
	assert.equal(loaded.features[1].kind, 'split_body');
	assert.equal(loaded.features[2].kind, 'split_body');
	assert.equal(loaded.features[3].kind, 'split_body');
	assert.equal(loaded.features[4].kind, 'split_body');
	assert.equal(loaded.features[3].kind === 'split_body' && loaded.features[3].extendTool, false);
	assert.equal(defaultBodyName(createdBySplit2), 'Body 2.2');

	// 1b. Split body default naming uses <name>-1, <name>-2, <name>-3 (including chained & multi-body splits)
	const singleSplit = emptyProject();
	singleSplit.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 20, width: 20, height: 10 },
		},
		{ kind: 'split_body', id: 2, bodies: [1], tool: { kind: 'datum', axis: 'YZ' }, extendTool: true },
	);
	assert.equal(projectBodyName(singleSplit, 1), 'Body 1-1');
	assert.equal(projectBodyName(singleSplit, splitId(2, 0)), 'Body 1-2');
	assert.equal(projectBodyName(singleSplit, splitId(2, 1)), 'Body 1-3');
	// Rolled back before split feature 2 -> original name restored
	assert.equal(projectBodyName(singleSplit, 1, new Map(), { activeFeatureIds: new Set([1]) }), 'Body 1');
	// Chained split on Body 1-2
	singleSplit.features.push(
		{ kind: 'split_body', id: 3, bodies: [splitId(2, 0)], tool: { kind: 'datum', axis: 'XZ' }, extendTool: true },
	);
	assert.equal(projectBodyName(singleSplit, 1), 'Body 1-1');
	assert.equal(projectBodyName(singleSplit, splitId(2, 0)), 'Body 1-2-1');
	assert.equal(projectBodyName(singleSplit, splitId(3, 0)), 'Body 1-2-2');
	// Multi-body split names each source's pieces independently
	const multiSplit = emptyProject();
	multiSplit.features.push(
		{
			kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 },
		},
		{
			kind: 'primitive', id: 2, support: null, plane: { axis: 'XY', offset: 0 }, point: [20, 0, 0],
			operation: 'new', target: null, shape: { type: 'box', length: 10, width: 10, height: 10 },
		},
		{ kind: 'split_body', id: 3, bodies: [1, 2], tool: { kind: 'datum', axis: 'XZ' }, extendTool: true },
	);
	const multiCtx = {
		activeFeatureIds: new Set([1, 2, 3]),
		bodies: [
			{ id: 1 }, { id: 2 },
			{ id: splitId(3, 0), sourceBody: 1 },
			{ id: splitId(3, 1), sourceBody: 2 },
		],
	};
	assert.equal(projectBodyName(multiSplit, 1, new Map(), multiCtx), 'Body 1-1');
	assert.equal(projectBodyName(multiSplit, splitId(3, 0), new Map(), multiCtx), 'Body 1-2');
	assert.equal(projectBodyName(multiSplit, 2, new Map(), multiCtx), 'Body 2-1');
	assert.equal(projectBodyName(multiSplit, splitId(3, 1), new Map(), multiCtx), 'Body 2-2');

	// ModelBuildCoordinator.receive preserves sourceBody so live body naming matches each fragment's source
	const emptySummary = (id: number, sourceBody?: number) => ({
		id, ...(sourceBody === undefined ? {} : { sourceBody }),
		faces: [], faceKeys: [], faceAxes: [], edges: [], straightEdges: [],
	});
	const coordinator = new ModelBuildCoordinator({
		send: noop,
		projectFace: async () => { throw new Error('Unexpected'); },
		pointSource: async () => { throw new Error('Unexpected'); },
		bodyIds: async () => [],
	}, () => multiSplit, () => new Map(), () => false, {
		editingFeatureId: () => undefined, normalizeMarker: noop, activeCount: () => multiSplit.features.length, status: () => undefined,
		blockedStatus: id => `Operation ${id} is blocked`, lostEdgesStatus: () => 'Part built.',
	}, {
		states: new Map(), setState: noop, solveProjection: async () => { throw new Error('Unexpected'); }, updateDrafts: async () => {},
	}, {
		setExportEnabled: noop, buildTime: noop, show: noop, status: () => ({ message: '', error: false }),
		clearSelection: noop, clearEdgeSelection: noop, pruneEdgeSelection: noop, clearScene: noop, showBodies: noop,
		releasePreview: noop, clearPreview: noop, syncSketchVisibility: noop, revealUnusedSurfaces: noop, refresh: noop, refreshConstruction: noop, downloadModel: noop,
	});
	coordinator.receive({
		type: 'mesh',
		revision: coordinator.revision,
		bodies: [
			emptySummary(1),
			emptySummary(2),
			emptySummary(splitId(3, 0), 1),
			emptySummary(splitId(3, 1), 2),
		],
		placements: [],
		blockedFillets: [],
		lostEdges: [],
	});
	const liveCtx = { activeFeatureIds: new Set([1, 2, 3]), bodies: coordinator.bodies };
	assert.equal(projectBodyName(multiSplit, 1, new Map(), liveCtx), 'Body 1-1');
	assert.equal(projectBodyName(multiSplit, splitId(3, 0), new Map(), liveCtx), 'Body 1-2');
	assert.equal(projectBodyName(multiSplit, 2, new Map(), liveCtx), 'Body 2-1');
	assert.equal(projectBodyName(multiSplit, splitId(3, 1), new Map(), liveCtx), 'Body 2-2');

	// 2. FeatureChain tracks split-created bodies and validates missing inputs
	const chain = new FeatureChain();
	chain.add(loaded.features[0]);
	assert.equal(chain.missingInput(loaded.features[1], featureSupports(loaded, loaded.features[1])), undefined);
	chain.add(loaded.features[1], [createdBySplit2]);
	assert.ok(chain.bodies.has(createdBySplit2));
	assert.equal(chain.missingInput(loaded.features[2], featureSupports(loaded, loaded.features[2])), undefined);
	assert.equal(chain.missingInput(loaded.features[3], featureSupports(loaded, loaded.features[3])), undefined);
	assert.equal(chain.missingInput(loaded.features[4], featureSupports(loaded, loaded.features[4])), undefined);

	// 3. Associative tool resolution prefers live construction plane over stored fallback
	const livePlane = { origin: [8, 0, 0] as const, x_dir: [0, 1, 0] as const, y_dir: [0, 0, 1] as const };
	const resolvedConstruction = resolveSplitBodyTool(
		{ kind: 'construction', id: 20, name: 'Mid Plane', plane: { origin: [5, 0, 0], x_dir: [0, 1, 0], y_dir: [0, 0, 1] } },
		id => id === 20 ? livePlane : undefined,
		() => undefined,
	);
	assert.deepEqual(resolvedConstruction, { kind: 'frame', plane: livePlane, name: 'Mid Plane' });

	const resolvedSketch = resolveSplitBodyTool(
		{ kind: 'sketch', sketch: 10, curve: 'seg-1' },
		() => undefined,
		(sketchId, curveId) => sketchId === 10 && curveId === 'seg-1'
			? { plane: { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] }, segments: [{ type: 'line', a: [0, 0], b: [10, 0] }] }
			: undefined,
	);
	assert.equal(resolvedSketch?.kind, 'sketch');
	assert.equal(resolvedSketch?.kind === 'sketch' && resolvedSketch.segments.length, 1);

	// 4. Deletion cascade removes dependent split_body features for construction planes, sketches, and split bodies
	const splitMap = new Map<number, number[]>([[2, [createdBySplit2]], [3, [splitId(3, 0)]]]);
	const delPlane = planDeletion(loaded, { kind: 'construction', id: 20 }, splitMap);
	assert.ok(delPlane?.features.has(3));
	assert.ok(delPlane?.bodies.has(splitId(3, 0)));
	assert.ok(!delPlane?.features.has(2));

	const delSketch = planDeletion(loaded, { kind: 'sketch', id: 10 }, splitMap);
	assert.ok(delSketch?.features.has(5));
	assert.ok(!delSketch?.features.has(2));

	const delSplitBody = planDeletion(loaded, { kind: 'body', id: createdBySplit2 }, splitMap);
	assert.ok(delSplitBody?.features.has(2));
	assert.ok(delSplitBody?.features.has(3));
	assert.ok(delSplitBody?.features.has(4));

	// 5. Reject malformed split_body definitions
	const bad = structuredClone(project);
	(bad.features[1] as { bodies: number[] }).bodies = [];
	assert.throws(() => readProject(JSON.stringify(bad)), /Select at least one body to split/);
});

test('unified timeline derives dependency-safe order across sketches, construction, and features and round-trips timelineOrder', () => {
	const emptySnapshot = { points: [], constraints: [] };
	const project = readProject(JSON.stringify({
		...emptyProject(),
		sketches: [
			{ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: emptySnapshot, links: [], constructionEdges: [] },
			{ id: 4, name: 'Sketch 2', support: { feature: 2, role: 'end' }, snapshot: emptySnapshot, links: [], constructionEdges: [] },
		],
		construction: [
			{ id: 3, name: 'Plane 1', mode: 'offsetPlane', inputs: [{ kind: 'face', face: { feature: 2, role: 'end' } }], values: [5] },
		],
		features: [
			{ kind: 'extrusion', id: 2, sketch: 1, operation: 'new', target: null, depth: 10, reverse: false, region: null },
			{ kind: 'split_body', id: 5, bodies: [2], tool: { kind: 'construction', id: 3, name: 'Plane 1' }, extendTool: true },
		],
	}));

	// Legacy project without timelineOrder derives [Sketch 1, Extrude 2, Plane 3, Sketch 4, Split 5].
	assert.deepEqual(deriveTimelineOrder(project), [1, 2, 3, 4, 5]);
	assert.deepEqual(resolveTimelineEntries(project), [
		{ kind: 'sketch', id: 1 },
		{ kind: 'feature', id: 2 },
		{ kind: 'construction', id: 3 },
		{ kind: 'sketch', id: 4 },
		{ kind: 'feature', id: 5 },
	]);
	assert.equal(countActiveFeatures(resolveTimelineEntries(project), 1), 0);
	assert.equal(countActiveFeatures(resolveTimelineEntries(project), 2), 1);
	assert.equal(countActiveFeatures(resolveTimelineEntries(project), 4), 1);
	assert.equal(countActiveFeatures(resolveTimelineEntries(project), 5), 2);

	// Explicit timelineOrder round-trips cleanly through readProject.
	const withOrder = readProject(JSON.stringify({
		...project,
		timelineOrder: [1, 2, 4, 3, 5],
	}));
	assert.deepEqual(withOrder.timelineOrder, [1, 2, 4, 3, 5]);
	assert.deepEqual(resolveTimelineEntries(withOrder).map(e => e.id), [1, 2, 4, 3, 5]);

	// Malformed timelineOrder is rejected.
	assert.throws(() => readProject(JSON.stringify({ ...project, timelineOrder: [1, 1] })), /Invalid timeline order/);
	assert.throws(() => readProject(JSON.stringify({ ...project, timelineOrder: [999] })), /Invalid timeline order/);
});

test('TimelineController handles unified rollback, mid-history insertion, transport, and async playback', async () => {
	const emptySnapshot = { points: [], constraints: [] };
	const project = emptyProject();
	let inspectorUpdates = 0;
	let rebuilds = 0;
	let playbackNotifications = 0;

	const workspace = {
		checkpoint: () => ({ project: structuredClone(project), version: 0, sketch: undefined }),
		construction: { selectedConstructionId: undefined },
		currentUnion: undefined,
		documents: { project, isOpening: false },
		extrusion: { extrudeFeatureId: undefined, extrusionTarget: { value: '' }, currentExtrusion: () => undefined, extrusionTargets: () => [], setExtrusionTargets: noop },
		featureIndexById: (id: number | undefined) => id === undefined ? -1 : project.features.findIndex(f => f.id === id),
		featureName: (feature: { name?: string; kind: string }, index: number) => feature.name ?? `${feature.kind} ${index + 1}`,
		finishInlineRename: noop,
		history: { record: noop },
		lofting: { loftTarget: { value: '' }, setLoftTargets: noop },
		modelBuild: {
			bodies: [],
			buildSequence: 0,
			rolledBackFeatureId: undefined,
			whenPrepared: Promise.resolve(),
			rebuild: () => { rebuilds++; workspace.modelBuild.buildSequence++; return Promise.resolve(); },
			clearDiagnostic: noop,
		},
		profiles: { profileRequestSeq: 0, profileSelection: [] },
		revolution: { revolveTarget: { value: '' }, setRevolveTargets: noop },
		sceneSelection: [],
		selectedEdges: [],
		show: noop,
		sketchSession: { isReady: true, phase: 'model' as const },
		sweeping: { sweepTarget: { value: '' }, setSweepTargets: noop },
		tool: 'select' as const,
		treeContextMenu: { close: noop },
		updateInspector: () => { inspectorUpdates++; },
		updateUnion: noop,
	};

	const timeline = new TimelineController(workspace as unknown as ConstructorParameters<typeof TimelineController>[0]);
	timeline.setPlaybackListener(() => { playbackNotifications++; });

	// Insert Sketch 1 -> Feature 2 -> Construction 3 at end of timeline.
	timeline.insertSketch({ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: emptySnapshot, links: [], constructionEdges: [] });
	timeline.insertFeature({ kind: 'extrusion', id: 2, sketch: 1, operation: 'new', target: null, depth: 10, reverse: false, region: null });
	timeline.insertConstruction({ id: 3, name: 'Plane 1', mode: 'offsetPlane', inputs: [{ kind: 'datum', axis: 'XY' }], values: [15] });
	assert.deepEqual(timeline.entries().map(e => `${e.kind}:${e.id}`), ['sketch:1', 'feature:2', 'construction:3']);
	assert.equal(timeline.timelineSlotCount(), 3);
	assert.equal(timeline.timelineActiveCount(), 1);
	assert.equal(timeline.isTimelineRolledBack(), false);

	// Roll back right after Sketch 1 -> Feature 2 and Construction 3 are rolled back; active features drop from 1 to 0.
	timeline.rollTimelineMarkerAfter(1);
	assert.equal(timeline.timelineSlotCount(), 1);
	assert.equal(timeline.timelineActiveCount(), 0);
	assert.equal(timeline.isItemRolledBackByMarker(1), false);
	assert.equal(timeline.isItemRolledBackByMarker(2), true);
	assert.equal(timeline.isItemRolledBackByMarker(3), true);
	assert.equal(rebuilds, 1);
	assert.match(timeline.timelineStatusMessage() ?? '', /Sketch 1.*1\/3/);

	// Insert Construction 4 while rolled back -> placed right after Sketch 1, before Feature 2.
	timeline.insertConstruction({ id: 4, name: 'Plane 2', mode: 'offsetPlane', inputs: [{ kind: 'datum', axis: 'XY' }], values: [5] });
	assert.deepEqual(timeline.entries().map(e => `${e.kind}:${e.id}`), ['sketch:1', 'construction:4', 'feature:2', 'construction:3']);
	assert.equal(timeline.timelineMarkerAfterId, 4);
	assert.equal(timeline.timelineSlotCount(), 2);

	// Transport commands: rollToStart, stepForward, rollToEnd, rollTimelineMarkerBefore.
	timeline.rollToStart();
	assert.equal(timeline.timelineSlotCount(), 0);
	timeline.stepForward();
	assert.equal(timeline.timelineSlotCount(), 1);
	timeline.rollTimelineMarkerBefore(3);
	assert.equal(timeline.timelineSlotCount(), 3);
	assert.equal(timeline.timelineActiveCount(), 1);
	timeline.rollToEnd();
	assert.equal(timeline.timelineMarkerAfterId, undefined);
	assert.equal(timeline.timelineSlotCount(), 4);

	// Playback from end restarts from 0 and advances through all 4 items to the end.
	await timeline.startPlayback(1);
	assert.equal(timeline.isPlaying, false);
	assert.equal(timeline.timelineSlotCount(), 4);
	assert.ok(playbackNotifications >= 2);
	assert.ok(inspectorUpdates > 0);
});

test('resolveFeatureHoverGeometry and featurePresentation report faces, fallback bodies, and item statuses', () => {
	const boxFeature = {
		kind: 'primitive' as const,
		id: 10,
		operation: 'new' as const,
		target: null,
		plane: { axis: 'XY' as const, offset: 0 },
		shape: { type: 'box' as const, width: 10, depth: 10, height: 10 },
	};
	const filletFeature = {
		kind: 'fillet' as const,
		id: 11,
		edges: [{ body: 10, edge: { feature: 10, signature: 'e0', index: 0 } }],
		parameters: { radius: 2 },
	};
	const moveFeature = {
		kind: 'move' as const,
		id: 12,
		object: 'bodies' as const,
		moveType: 'translate' as const,
		bodies: [10],
		faces: [],
		translation: [5, 0, 0] as const,
		rotation: [0, 0, 0] as const,
		createCopy: false,
	};

	const bodies = [{
		id: 10,
		faces: [
			{ key: { feature: 10, role: 'top' } },
			{ key: { feature: 10, role: 'bottom' } },
			{ key: { feature: 11, role: 'fillet:0' } },
		],
		faceKeys: [
			{ feature: 10, role: 'top' },
			{ feature: 10, role: 'bottom' },
			{ feature: 11, role: 'fillet:0' },
		],
		faceAxes: [null, null, null],
		edges: [],
		straightEdges: [],
	}];

	// Fillet highlights its specific face without highlighting the whole body.
	const filletHover = resolveFeatureHoverGeometry(filletFeature, bodies, new Map(), []);
	assert.deepEqual(filletHover, { faces: [{ body: 10, face: 2 }], bodies: [] });

	// Move falls back to highlighting the surviving moved body.
	const moveHover = resolveFeatureHoverGeometry(moveFeature, bodies, new Map(), []);
	assert.deepEqual(moveHover, { faces: [], bodies: [10] });

	// Suppressed or blocked feature highlights nothing.
	assert.deepEqual(resolveFeatureHoverGeometry({ ...filletFeature, suppressed: true }, bodies, new Map(), []), { faces: [], bodies: [] });
	assert.deepEqual(resolveFeatureHoverGeometry(filletFeature, bodies, new Map(), [], true), { faces: [], bodies: [] });

	// Presentation descriptions across feature, sketch, and construction.
	const num = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });
	const boxInfo = describeFeature(boxFeature, 0, {
		parameterValues: new Map(),
		number: num,
		featureName: () => 'Box 1',
		bodyName: id => `Body ${id}`,
		constructionName: () => undefined,
		filletDetail: () => '2 mm',
		chamferDetail: () => '1 mm',
		removeSelectionLabel: () => '1 body',
		blockedMessage: () => undefined,
		warningMessage: () => undefined,
	});
	assert.equal(boxInfo.icon, 'box');
	assert.equal(boxInfo.label, 'Box 1');

	const sketchInfo = describeSketch(
		{ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 10 }, snapshot: {}, links: [], constructionEdges: [] },
		num,
		undefined,
		true,
	);
	assert.equal(sketchInfo.icon, 'new');
	assert.equal(sketchInfo.detail, 'XY · 10 mm');
	assert.equal(sketchInfo.status, 'Hidden');

	// A sketch whose face is gone says so, not that its projected geometry is missing.
	const onLostFace = describeSketch(
		{ id: 2, name: 'Sketch 2', support: { feature: 1, role: 'end', z_up: true }, snapshot: {}, links: [], constructionEdges: [] },
		num,
		{ projectionError: 'Projected targets are missing.' } as never,
		false,
		true,
	);
	assert.equal(onLostFace.detail, 'Face');
	assert.equal(onLostFace.status, 'Missing reference');
	assert.match(onLostFace.blockedReason ?? '', /face this sketch is on is missing.*Double-click/);

	const missingPlane = describeConstruction(
		{ id: 3, name: 'Plane 1', mode: 'offsetPlane', inputs: [], values: [0] },
		false,
		false,
		false,
	);
	assert.equal(missingPlane.icon, 'plane');
	assert.equal(missingPlane.status, 'Missing reference');
	assert.equal(missingPlane.blockedReason, 'Missing reference');
});
