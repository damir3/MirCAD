import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setBlocked } from '../frontend/src/blocked';
import { ModelBuildCoordinator } from '../frontend/src/modelBuildCoordinator';
import type { BodySummary, FlatPattern } from '../frontend/src/modelProtocol';
import { emptyProject, type Project } from '../frontend/src/project';
import { TimelineController } from '../frontend/src/timelineController';
import { assemblyToolBlock, modelToolBlock, ModelTools, setToolButton, takesSurfacesOnly, toolButtonReason,
	type AssemblyContents, type AssemblyTool, type ModelContents, type ModelTool } from '../frontend/src/toolAvailability';

const noop = () => {};
const model = (contents: Partial<ModelContents> = {}): ModelContents => ({
	failed: false, bodies: 0, solidBodies: contents.bodies ?? 0, surfaces: 0, builtBodies: contents.bodies ?? 0, sketches: 0, construction: 0, constructionPoints: 0, splines: 0, references: 0, unfolded: 0, flatPatterns: 0, ...contents,
});
const assembly = (contents: Partial<AssemblyContents> = {}): AssemblyContents => ({ components: 0, solids: contents.components ?? 0, motions: 0, selected: 0, exploded: false, ...contents });

const modelTools: ModelTool[] = ['sketch', 'primitive', 'construct', 'sheetRule', 'extrude', 'revolve', 'sweep', 'pipe', 'baseFlange', 'contourFlange', 'flange', 'hem', 'bend', 'unfold', 'refold', 'flatPattern', 'nest', 'surfaceExtrude', 'surfaceRevolve', 'surfaceSweep', 'surfaceLoft', 'ruled', 'patch', 'stitch', 'unstitch', 'reverseNormal', 'thicken', 'boundaryFill', 'offsetSurface', 'trim', 'extend', 'untrim', 'loft', 'hole', 'cellGrid', 'emboss', 'thread',
	'circularPattern', 'pattern', 'pathPattern', 'mirror', 'fillet', 'chamfer', 'pull', 'draft', 'shell', 'combine', 'splitBody', 'move', 'align', 'scale',
	'remove', 'section', 'measure', 'interference', 'analysis', 'compare', 'bom'];
const assemblyTools: AssemblyTool[] = ['insert', 'insertFile', 'newPart', 'move', 'align', 'joint', 'asBuilt', 'ground', 'rigidGroup', 'motionLink', 'explode',
	'autoExplode', 'section', 'measure', 'interference', 'bom'];
const startable = (contents: ModelContents) => modelTools.filter(tool => modelToolBlock(tool, contents) === undefined);
const placeable = (contents: AssemblyContents) => assemblyTools.filter(tool => assemblyToolBlock(tool, contents) === undefined);

test('Model tools wait only for what the part lacks', () => {
	const fromOrigin: ModelTool[] = ['sketch', 'primitive', 'construct', 'sheetRule'];
	const fromProfiles: ModelTool[] = ['extrude', 'revolve', 'sweep', 'pipe', 'baseFlange', 'contourFlange', 'surfaceExtrude', 'surfaceRevolve', 'surfaceSweep', 'surfaceLoft', 'ruled', 'patch'];
	assert.deepEqual(startable(model()), fromOrigin);
	assert.deepEqual(startable(model({ sketches: 1 })), [...fromOrigin, ...fromProfiles]);
	assert.deepEqual(startable(model({ sketches: 2 })), [...fromOrigin, ...fromProfiles, 'loft']);
	assert.deepEqual(startable(model({ construction: 1 })), [...fromOrigin, 'boundaryFill', 'circularPattern', 'pattern', 'mirror']);
	assert.equal(modelToolBlock('pathPattern', model({ construction: 1, sketches: 1 })), undefined);
	assert.equal(modelToolBlock('measure', model({ construction: 1, constructionPoints: 1 })), undefined);
	assert.ok(startable(model({ construction: 2, splines: 2 })).includes('surfaceLoft'));
	assert.deepEqual(startable(model({ construction: 1, splines: 1 })).filter(tool => tool === 'surfaceLoft' || tool === 'ruled' || tool === 'patch'), ['ruled', 'patch'], 'One spline is enough for a side or an edge');
	const profiled = (contents: Partial<ModelContents>) => startable(model(contents)).filter(tool => tool === 'surfaceRevolve' || tool === 'surfaceSweep');
	assert.deepEqual(profiled({ construction: 1, splines: 1 }), ['surfaceRevolve'], 'A Sweep needs a path besides its profile');
	assert.deepEqual(profiled({ construction: 2, splines: 2 }), ['surfaceRevolve', 'surfaceSweep']);
	assert.deepEqual(profiled({ bodies: 1 }), ['surfaceRevolve', 'surfaceSweep'], 'Edges of a body make a profile and a path');
	assert.deepEqual(startable(model({ construction: 1, splines: 1 })).filter(tool => tool === 'pipe' || tool === 'pathPattern'), ['pipe', 'pathPattern'], 'A spline is a path by itself');
	assert.equal(modelToolBlock('pipe', model()), 'Needs a sketch, a body or a spline.');

	const one = startable(model({ bodies: 1 }));
	assert.deepEqual(modelTools.filter(tool => !one.includes(tool)), ['contourFlange', 'bend', 'refold', 'nest', 'surfaceExtrude', 'stitch', 'reverseNormal', 'trim', 'extend', 'untrim', 'emboss', 'combine', 'interference', 'compare']);
	assert.deepEqual(startable(model({ bodies: 2, surfaces: 2, sketches: 1, references: 1, unfolded: 1, flatPatterns: 1 })), modelTools);
	assert.equal(modelToolBlock('refold', model({ bodies: 1 })), 'Needs a sheet laid flat with Unfold. A flat pattern stays flat.');
	assert.equal(modelToolBlock('nest', model({ bodies: 1 })), 'Needs a flat pattern.');
	assert.equal(modelToolBlock('compare', model({ bodies: 1 })), 'Needs a mesh from an STL or 3MF file.');
	assert.equal(modelToolBlock('stitch', model({ bodies: 2, solidBodies: 1, surfaces: 1 })), 'Needs two surfaces.');
});

test('a failed build keeps tools off its bodies, but not off sketches', () => {
	const failed = model({ failed: true, builtBodies: 1, sketches: 1 });
	assert.match(modelToolBlock('fillet', failed)!, /failed/);
	assert.match(modelToolBlock('hole', failed)!, /failed/);
	assert.equal(modelToolBlock('extrude', failed), undefined);
	assert.equal(modelToolBlock('section', failed), undefined);
});

test('Assembly tools wait for components, selection and the assembled view', () => {
	const inserting: AssemblyTool[] = ['insert', 'insertFile', 'newPart'];
	assert.deepEqual(placeable(assembly()), inserting);
	assert.deepEqual(placeable(assembly({ components: 1 })), [...inserting, 'move', 'align', 'explode', 'section', 'measure', 'bom']);
	const all = assembly({ components: 2, motions: 2, selected: 2 });
	assert.deepEqual(placeable(all), assemblyTools);
	const exploded = placeable({ ...all, exploded: true });
	assert.deepEqual(assemblyTools.filter(tool => !exploded.includes(tool)), ['align', 'joint', 'asBuilt', 'rigidGroup', 'motionLink', 'interference']);
});

test('reasons name every way to meet a need', () => {
	assert.equal(modelToolBlock('extrude', model()), 'Needs a sketch or a body.');
	assert.equal(modelToolBlock('combine', model({ bodies: 1 })), 'Needs two solids.');
	assert.equal(modelToolBlock('emboss', model({ bodies: 1 })), 'Needs a sketch.');
	assert.equal(assemblyToolBlock('ground', assembly({ components: 1 })), 'Needs a selected component.');
	assert.equal(assemblyToolBlock('section', assembly({ components: 1, solids: 0 })), 'Needs a component with a body.');
	assert.equal(assemblyToolBlock('interference', assembly({ components: 2, solids: 1 })), 'Needs two components with bodies.');
	assert.equal(assemblyToolBlock('move', assembly({ components: 1, solids: 0 })), undefined);
});

test('a toolbar button tells why it is disabled, and the open tool can always be closed', () => {
	const button = { disabled: true, title: 'Fillet (F)' };
	setToolButton(button, { ready: true, active: false, blocked: 'Needs a body.' });
	setToolButton(button, { ready: true, active: false, blocked: 'Needs a body.' });
	assert.deepEqual(button, { disabled: true, title: 'Fillet (F)\nNeeds a body.' });
	assert.equal(toolButtonReason(button), 'Needs a body.');
	setToolButton(button, { ready: true, active: true, blocked: 'Needs a body.' });
	assert.deepEqual(button, { disabled: false, title: 'Fillet (F)' });
	setToolButton(button, { ready: false, active: true });
	assert.deepEqual(button, { disabled: true, title: 'Fillet (F)\nWait until the document is ready.' });
	assert.equal(toolButtonReason(button), 'Wait until the document is ready.');
});

test('a button that is blocked tells why, below its name if it has one', () => {
	const button = { disabled: false, title: '' };
	setBlocked(button, 'Select edges to fillet.');
	assert.deepEqual(button, { disabled: true, title: 'Select edges to fillet.' });
	setBlocked(button, undefined);
	assert.deepEqual(button, { disabled: false, title: '' });
	setBlocked(button, 'The timeline is at its end.', 'Next step');
	assert.deepEqual(button, { disabled: true, title: 'Next step\nThe timeline is at its end.' });
	setBlocked(button, undefined, 'Next step');
	assert.deepEqual(button, { disabled: false, title: 'Next step' });
});

test('disabled buttons keep the pointer and a plain cursor, so that their tooltips show', () => {
	const css = readFileSync('frontend/src/style.css', 'utf8');
	for (const [, selector, body] of css.matchAll(/([^{}]*:disabled[^{}]*)\{([^{}]*)\}/g)) {
		assert.doesNotMatch(body, /not-allowed|pointer-events:\s*none/, selector.trim());
	}
});

test('every toolbar button starts disabled', () => {
	const page = readFileSync('frontend/index.html', 'utf8');
	const toolbar = page.slice(page.indexOf('<aside class="cad-toolbar"'), page.indexOf('</aside>', page.indexOf('<aside class="cad-toolbar"')));
	const buttons = toolbar.match(/<button\b[^>]*>/g) ?? [];
	assert.ok(buttons.length > 40);
	assert.deepEqual(buttons.filter(tag => !/\sdisabled[\s>]/.test(tag)), []);
});

function partTools(project: Project) {
	const body: BodySummary = { id: 2, faces: [], faceKeys: [], faceAxes: [], edges: [], straightEdges: [] } as unknown as BodySummary;
	const state = { editing: undefined as number | undefined, opening: false };
	const documents = { project, get isOpening() { return state.opening; } };
	const timeline = new TimelineController({ documents } as unknown as ConstructorParameters<typeof TimelineController>[0]);
	const build = new ModelBuildCoordinator({
		send: noop,
		projectFace: async () => { throw new Error('Unexpected projection'); },
		pointSource: async () => { throw new Error('Unexpected point source'); },
		bodyIds: async () => [2],
	}, () => project, () => new Map(), () => false, {
		editingFeatureId: () => state.editing, normalizeMarker: noop, activeCount: () => timeline.timelineActiveCount(), status: () => undefined,
		blockedStatus: id => `Operation ${id} is blocked`, lostEdgesStatus: () => 'Part built.',
	}, {
		states: new Map(), setState: noop,
		solveProjection: async () => { throw new Error('Unexpected solve'); }, updateDrafts: async () => {},
	}, {
		setExportEnabled: noop, buildTime: noop, show: noop, status: () => ({ message: '', error: false }),
		clearSelection: noop, clearEdgeSelection: noop, pruneEdgeSelection: noop, clearScene: noop, showBodies: noop,
		releasePreview: noop, clearPreview: noop, syncSketchVisibility: noop, revealUnusedSurfaces: noop, refresh: noop, refreshConstruction: noop, downloadModel: noop,
	});
	const workspace = { documents, modelBuild: build, timeline, sketchSession: { isReady: true }, view: {}, show: noop };
	const tools = new ModelTools(workspace as unknown as ConstructorParameters<typeof ModelTools>[0]);
	const receive = (bodies: BodySummary[], failure?: string) =>
		build.receive({ type: 'mesh', revision: build.revision, bodies, placements: [], blockedFillets: [], lostEdges: [], failure } as Parameters<typeof build.receive>[0]);
	return { body, build, receive, state, timeline, tools, workspace };
}

function boxProject(): Project {
	const project = emptyProject();
	project.sketches.push({ id: 1, name: 'Sketch 1', support: null, links: [], constructionEdges: [], snapshot: { points: [], constraints: [] } } as unknown as Project['sketches'][number]);
	project.features.push({ kind: 'primitive', id: 2, support: null, point: [0, 0, 0], operation: 'new', target: null, shape: { type: 'box', length: 2, width: 2, height: 2 } });
	return project;
}

test('body tools stay enabled while the model rebuilds or an operation is edited', async () => {
	const { body, build, receive, state, tools } = partTools(boxProject());
	await build.rebuild();
	assert.notEqual(build.solidRevision, build.revision);
	assert.equal(tools.canOpen('fillet'), true);
	receive([body]);
	assert.equal(tools.contents().bodies, 1);

	// Editing the box rolls the model back to before it. Another tool can still be opened instead.
	state.editing = 2;
	await build.rebuild();
	assert.equal(build.bodies.length, 0);
	assert.equal(tools.canOpen('hole'), true);

	state.opening = true;
	assert.equal(tools.canOpen('hole'), false);
	assert.equal(tools.canOpen('hole', true), false);
});

test('a flat pattern is not material: it adds no solid, and tools that change bodies refuse it', async () => {
	const project = boxProject();
	project.features.push({ kind: 'flat_pattern', id: 3, face: { body: 2, face: { feature: 2, role: 'end' } }, kFactor: null, offset: [0, 0] });
	const { body, build, receive, tools, workspace } = partTools(project);
	const { bodies, solidBodies, surfaces } = tools.contents();
	assert.deepEqual([bodies, solidBodies, surfaces], [2, 1, 0]);
	await build.rebuild();
	receive([body, { ...body, id: 3, kind: 'solid', flat: {} as FlatPattern }]);
	assert.deepEqual([tools.contents().bodies, tools.contents().solidBodies, tools.contents().surfaces], [2, 1, 0]);
	assert.match(tools.blocked('combine')!, /two solids/);
	for (const tool of modelTools) {
		Object.assign(workspace, { tool });
		const allowed = ['select', 'sketch', 'construct', 'primitive', 'extrude', 'revolve', 'loft', 'sweep', 'ruled', 'patch', 'surfaceLoft', 'surfaceSweep', 'section', 'measure', 'analysis', 'compare', 'remove'];
		assert.equal(tools.refuses(3), !allowed.includes(tool), tool);
	}
});

test('a failed build disables body tools until a build succeeds', async () => {
	const { body, build, receive, tools } = partTools(boxProject());
	await build.rebuild();
	receive([], 'The box could not be built.');
	assert.equal(build.failed, true);
	assert.match(tools.blocked('fillet')!, /failed/);
	assert.equal(tools.canOpen('fillet'), false);
	assert.equal(tools.canOpen('fillet', true), true);
	receive([body]);
	assert.equal(build.failed, false);
	assert.equal(tools.canOpen('fillet'), true);
	build.clear();
	assert.equal(build.failed, false);
});

test('what the timeline marker rolls back does not count', () => {
	const { timeline, tools } = partTools(boxProject());
	assert.deepEqual([tools.contents().sketches, tools.contents().bodies], [1, 1]);
	timeline.timelineMarkerAfterId = 1;
	assert.deepEqual([tools.contents().sketches, tools.contents().bodies], [1, 0]);
	timeline.timelineMarkerAfterId = null;
	assert.deepEqual([tools.contents().sketches, tools.contents().bodies], [0, 0]);
});

test('only tools for whole surfaces refuse solids, and Trim takes a solid to cut with', () => {
	assert.deepEqual(modelTools.filter(takesSurfacesOnly), ['stitch', 'reverseNormal', 'extend', 'untrim']);
});
