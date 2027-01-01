import assert from 'node:assert/strict';
import test from 'node:test';
import type { Assembly } from '../frontend/src/assembly';
import { editFeature, readableFeature } from '../frontend/src/automation/featureEdit';
import type { AgentError, PartOperation } from '../frontend/src/automation/protocol';
import { partRecord } from '../frontend/src/mircadDocument';
import { emptyProject, type Feature, type Project } from '../frontend/src/project';
import { near, refused, setup as bench } from './automationBench';

const base = { support: null, plane: { axis: 'XY', offset: 0 }, operation: 'new', target: null } as const;
/** A box whose width is a parameter, a pin joined to it, and one vertical edge rounded. */
const features = () => [
	{ ...base, kind: 'primitive', id: 1, name: 'Plate', point: [0, 0, 0], shape: { type: 'box', length: 60, width: 40, height: 10 }, expressions: { 'primitive-length': 'size', 'primitive-width': 'size - 20' } },
	{ ...base, kind: 'primitive', id: 2, point: [-15, 0, 10], shape: { type: 'cylinder', diameter: 8, height: 20 }, operation: 'join', target: 1 },
	{ ...base, kind: 'primitive', id: 3, name: 'Apart', point: [200, 0, 0], shape: { type: 'box', length: 5, width: 5, height: 5 } },
] as unknown as Feature[];

const setup = (list = features(), extra: Partial<Project> = {}) =>
	bench(list, { parameters: [{ name: 'size', expression: '60' }, { name: 'spare', expression: 'size / 2' }], ...extra });
const pinVolume = 16 * 20 * Math.PI;

test('a parameter changes the bodies in one step that Undo takes back', async () => {
	const { documents, run, edit, version } = setup();
	const start = version();
	const report = await edit([{ op: 'set_parameter', name: 'size', expression: 80 }], { label: 'Widen the plate' });
	assert.equal(report.applied, true);
	assert.notEqual(version(), start);
	assert.equal(report.version, version());
	assert.deepEqual(report.parameters, { size: 80, spare: 40 });
	const { changed: [plate], unchanged } = report.bodies as { changed: Record<string, number>[]; unchanged: number };
	assert.equal(unchanged, 1);
	near(plate.volume, 80 * 60 * 10 + pinVolume);
	near(plate.volumeBefore, 60 * 40 * 10 + pinVolume);
	assert.deepEqual(documents.history.labels, ['Widen the plate']);
	const undone = await run('history', { direction: 'undo' }) as Record<string, never>;
	assert.deepEqual(undone.undone, ['Widen the plate']);
	assert.equal(version(), start);
	assert.equal(documents.project.parameters[0].expression, '60');
	assert.deepEqual((await run('history', { direction: 'redo' }) as Record<string, never>).redone, ['Widen the plate']);
	assert.equal(documents.project.parameters[0].expression, '80');
	assert.equal(version(), report.version);
});

test('an error in the third operation changes nothing', async () => {
	const context = setup();
	const error = await refused(context, () => context.edit([
		{ op: 'set_parameter', name: 'size', expression: '70' },
		{ op: 'suppress', ids: [2] },
		{ op: 'edit_feature', id: 9, set: { operation: 'cut' } },
	]), 'invalid_operation', /^Operation 3 \(edit_feature\): There is no operation 9/);
	assert.equal(error.details?.operation, 3);
	await refused(context, () => context.edit([{ op: 'set_parameter', name: 'size', expression: 'size + 1' }]), 'invalid_operation');
	await refused(context, () => context.edit([{ op: 'set_parameter', name: 'size', expression: 'missing * 2' }]), 'invalid_operation', /missing/);
	await refused(context, () => context.edit([{ op: 'set_parameter', name: 'none' }]), 'invalid_operation');
	await refused(context, () => context.edit([{ op: 'edit_feature', id: 2, set: { target: 77 } }]), 'invalid_operation');
	await refused(context, () => context.edit([{ op: 'edit_feature', id: 2, set: { shape: { heigth: 5 } } }]), 'invalid_operation', /heigth/);
	await refused(context, () => context.edit([{ op: 'edit_feature', id: 2, set: { id: 5 } }]), 'invalid_operation');
	await refused(context, () => context.edit([{ op: 'explode' } as never]), 'invalid_request', /Operation 1/);
	await refused(context, () => context.edit([]), 'invalid_request');
});

test('an operation takes another shape and target', async () => {
	const { documents, edit } = setup();
	const report = await edit([
		{ op: 'edit_feature', id: 3, set: { shape: { type: 'cylinder', diameter: 'size / 6', height: 4 } } },
		{ op: 'edit_feature', id: 2, set: { operation: 'cut', point: [-15, 0, 0] } },
	]);
	assert.deepEqual({ ...(documents.project.features[2] as unknown as { shape: object }).shape }, { type: 'cylinder', diameter: 10, height: 4 });
	const [plate, pin] = report.bodies.changed as Record<string, number>[];
	near(plate.volume, 24000 - 160 * Math.PI);
	near(pin.volume, 100 * Math.PI);
	const wall = await edit([{ op: 'edit_feature', id: 3, set: { shape: { diameter: 6 } } }]);
	near((wall.bodies.changed as Record<string, number>[])[0].volume, 36 * Math.PI);
	assert.equal(documents.project.features[2].expressions, undefined);
});

test('an operation that would fail stops the edit, unless it may', async () => {
	const context = setup();
	const error = await refused(context, () => context.edit([{ op: 'suppress', ids: [1] }]), 'build_failed', /build\. “Cylinder 2”.*unavailable\. Nothing/);
	assert.deepEqual((error.details?.problems as { id: number }[]).map(({ id }) => id), [2]);
	const report = await context.edit([{ op: 'suppress', ids: [1] }], { allowBroken: true });
	assert.equal(report.applied, true);
	assert.deepEqual((report.problems as { id: number }[]).map(({ id }) => id), [2]);
	assert.deepEqual((report.bodies as { removed: unknown[] }).removed, [{ id: 1, name: 'Body 1' }]);
	const again = await context.edit([{ op: 'rename', kind: 'feature', id: 3, name: 'Block' }]);
	assert.equal(again.applied, true, 'What failed before does not stop another edit');
	await context.edit([{ op: 'suppress', ids: [1], suppressed: false }]);
	assert.notEqual(context.documents.project.features[0].suppressed, true);
});

test('an edge that the edit takes away is reported', async () => {
	const { edit, documents, run } = setup();
	const { edges: [corner] } = await run('findGeometry', { kind: 'edge', type: 'line', parallelTo: [0, 0, 1], body: 1, near: [30, 20, 5] }) as { edges: { ref: { body: number; edge: unknown } }[] };
	const { edges: [rim] } = await run('findGeometry', { kind: 'edge', type: 'circle', body: 1, near: [-15, 0, 30] }) as typeof corner extends infer T ? { edges: T[] } : never;
	documents.project.features.push({
		kind: 'fillet', id: 4, edges: [corner, rim].map(({ ref }) => ({ body: ref.body, edge: ref.edge })), parameters: { type: 'constant', radius: 1 }, tangentChain: false, cornerType: 'rolling_ball',
	} as unknown as Feature);
	const rounded = await edit([{ op: 'edit_feature', id: 4, set: { parameters: { radius: 'size / 30' } } }]);
	assert.equal(rounded.problems, undefined);
	assert.deepEqual(documents.project.features[3].expressions, { 'fillet-radius': 'size / 30' });
	await assert.rejects(edit([{ op: 'suppress', ids: [2] }]), (error: AgentError) => {
		assert.equal(error.code, 'build_failed');
		assert.deepEqual((error.details?.problems as { id: number }[]).map(({ id }) => id), [4]);
		return true;
	});
});

test('an edit from an old version, or while the user works, is refused', async () => {
	const context = setup();
	const { documents, state, edit, version } = context;
	const operations: PartOperation[] = [{ op: 'set_parameter', name: 'size', expression: 70 }];
	const conflict = await refused(context, () => edit(operations, { expectedVersion: 'other-0' }), 'version_conflict');
	assert.equal(conflict.details?.version, version());
	state.busy = 'The user is editing a sketch.';
	await refused(context, () => edit(operations), 'busy', /sketch/);
	await refused(context, () => context.run('history', { direction: 'undo' }), 'busy');
	state.busy = undefined;
	// The user changes the document while the copy is being built.
	const late = edit(operations);
	const user = documents.checkpoint(undefined);
	documents.project.parameters[1] = { name: 'spare', expression: '1' };
	documents.history.record(user);
	await assert.rejects(late, (error: AgentError) => error.code === 'version_conflict');
	assert.equal(documents.project.parameters[0].expression, '60');
	const stop = new AbortController();
	const cancelled = edit(operations, {}, stop.signal);
	stop.abort();
	await refused(context, () => cancelled, 'failed', /Cancelled/);
	state.failOpening = true;
	await refused(context, () => edit(operations), 'busy');
	state.failOpening = false;
	assert.equal((await edit(operations)).applied, true);
});

test('two edits at once run one after another', async () => {
	const { edit, documents, version } = setup();
	const expectedVersion = version();
	const results = await Promise.allSettled([1, 2].map(size => edit([{ op: 'set_parameter', name: 'size', expression: 60 + size }], { expectedVersion })));
	assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected']);
	assert.equal(documents.project.parameters[0].expression, '61');
});

test('a trial reports what the edit would do and changes nothing', async () => {
	const { edit, documents, version } = setup();
	const [before, at] = [JSON.stringify(documents.project), version()];
	const report = await edit([{ op: 'set_parameter', name: 'size', expression: 80 }, { op: 'delete', kind: 'feature', id: 3 }], { dryRun: true });
	assert.equal(report.applied, false);
	assert.equal(report.version, at);
	assert.deepEqual((report.bodies as { removed: unknown[] }).removed, [{ id: 3, name: 'Body 3' }]);
	assert.equal(JSON.stringify(documents.project), before);
	assert.equal(version(), at);
});

test('deletion names what depends on the item, and takes it along when asked', async () => {
	const context = setup(features(), { bodyNames: { 1: 'Base', 3: 'Cube' }, groups: [{ id: 1, name: 'Loose', kind: 'body', items: [3] }] });
	const { documents, state, edit } = context;
	state.marker = 2;
	const error = await refused(context, () => edit([{ op: 'delete', kind: 'feature', id: 1 }]), 'invalid_operation', /cascade/);
	assert.ok((error.details?.dependents as { id: number }[]).some(({ id }) => id === 2));
	const report = await edit([{ op: 'delete', kind: 'feature', id: 1, cascade: true }]);
	assert.match(String(report.note), /rolled back/);
	assert.deepEqual(documents.project.features.map(({ id }) => id), [3]);
	assert.deepEqual(documents.project.bodyNames, { 3: 'Cube' });
	assert.equal(state.marker, null, 'Nothing is left before the marker');
	await edit([{ op: 'delete', kind: 'body', id: 3 }]);
	assert.deepEqual([documents.project.features, documents.project.bodyNames, documents.project.groups], [[], undefined, undefined]);
});

test('names and parameters are renamed through the whole document', async () => {
	const context = setup();
	const { documents, edit } = context;
	const other = { ...emptyProject(), features: [{ ...features()[2], expressions: { 'primitive-length': 'size' } }] as Feature[] };
	const parts = documents.parts as ReturnType<typeof partRecord>[];
	parts.push(partRecord(2, 'Other', other));
	const report = await edit([
		{ op: 'rename_parameter', name: 'size', to: 'side' }, { op: 'rename_parameter', name: 'side', to: 'length' },
		{ op: 'set_parameter', name: 'length', expression: 90, comment: 'Of the plate' },
		{ op: 'rename', kind: 'feature', id: 2, name: ' Pin ' }, { op: 'rename', kind: 'body', id: 1, name: 'Base' },
	]);
	assert.deepEqual(report.alsoChanges, ['Other']);
	assert.deepEqual(documents.project.parameters, [{ name: 'length', expression: '90', comment: 'Of the plate' }, { name: 'spare', expression: 'length / 2' }]);
	assert.deepEqual(documents.project.features[0].expressions, { 'primitive-length': 'length', 'primitive-width': 'length - 20' });
	assert.deepEqual(documents.parts[1].project.features[0].expressions, { 'primitive-length': 'length' });
	assert.equal(documents.project.features[1].name, 'Pin');
	assert.deepEqual(documents.project.bodyNames, { 1: 'Base' });
	await refused(context, () => edit([{ op: 'delete_parameter', name: 'length' }]), 'invalid_operation', /spare.*Plate.*Other/s);
	await refused(context, () => edit([{ op: 'rename_parameter', name: 'spare', to: 'length' }]), 'invalid_operation');
	await edit([{ op: 'delete_parameter', name: 'spare' }]);
	assert.equal(documents.project.parameters.length, 1);
});

test('undo stops at a change of the user', async () => {
	const context = setup();
	const { documents, edit, run } = context;
	const user = documents.checkpoint(undefined);
	documents.project.parameters.push({ name: 'mine', expression: '1' });
	documents.history.record(user);
	await edit([{ op: 'set_parameter', name: 'size', expression: 70 }], { label: 'First' });
	await edit([{ op: 'set_parameter', name: 'size', expression: 75 }], { label: 'Second' });
	assert.deepEqual(documents.history.labels, ['Second', 'First']);
	const report = await run('history', { direction: 'undo', steps: 5 }) as Record<string, never>;
	assert.deepEqual(report.undone, ['Second', 'First']);
	assert.match(String(report.stopped), /user/);
	assert.equal(documents.project.parameters.length, 3);
	await refused(context, () => run('history', { direction: 'undo' }), 'invalid_operation', /includeUser/);
	await run('history', { direction: 'undo', includeUser: true });
	assert.equal(documents.project.parameters.length, 2);
	const redone = await run('history', { direction: 'redo', steps: 5, includeUser: true }) as Record<string, never>;
	assert.deepEqual(redone.redone, ['A change of the user', 'First', 'Second']);
	assert.equal(documents.project.parameters[0].expression, '75');
});

test('a joint keeps its expression when a parameter is renamed', async () => {
	const { documents, edit } = setup();
	documents.editAssembly(assembly => {
		(assembly as Assembly).joints.push({ id: 1, index: 1, name: 'Slide', expressions: { tz: 'size / 2' } } as never);
	});
	const report = await edit([{ op: 'rename_parameter', name: 'size', to: 'side' }, { op: 'set_parameter', name: 'side', expression: 61 }]);
	assert.deepEqual(report.alsoChanges, ['the joints of the assembly']);
	assert.deepEqual(documents.assembly?.joints[0].expressions, { tz: 'side / 2' });
});

test('fields hold numbers or expressions', () => {
	const values = new Map([['h', 12]]);
	const extrusion = { kind: 'extrusion', id: 1, depth: 10, reverse: false, direction: 'one', extent: 'distance', offset: 0, taperAngle: 0, expressions: { 'taper-angle': 'h / 4' } } as unknown as Feature;
	const edited = editFeature(extrusion, { depth: 'h * 2', offset: 3 }, [], values) as Feature & Record<string, unknown>;
	assert.deepEqual([edited.depth, edited.offset, edited.reverse], [24, 3, false]);
	assert.deepEqual(readableFeature(edited).expressions, { depth: 'h * 2', taperAngle: 'h / 4' });
	const back = editFeature(edited, { reverse: true }, [], values) as typeof edited;
	assert.deepEqual([back.depth, back.reverse], [24, true]);
	const plain = editFeature(back, { depth: 5, taperAngle: '2' }, [], values) as typeof edited;
	assert.deepEqual([plain.depth, plain.taperAngle, plain.expressions], [5, 2, undefined]);
	const fillet = { kind: 'fillet', id: 2, edges: [], parameters: { type: 'constant', radius: 2 }, type: 'x', plane: { axis: 'XY', offset: 4 }, face: { feature: 1, role: 'top', old: 1 } } as unknown as Feature;
	const mixed = editFeature(fillet, {
		parameters: { type: 'chord', length: 'h' }, type: 'y', plane: { axis: 'XZ' }, face: { feature: 2, role: 'side' }, edges: [{ part: 1, body: 1, edge: { faces: [] }, index: 3 }],
	}, [], values) as Feature & Record<string, unknown>;
	assert.deepEqual([mixed.kind, mixed.id, mixed.parameters], ['fillet', 2, { type: 'chord', length: 12 }], 'Another type has its own fields');
	assert.deepEqual([mixed.plane, mixed.face, mixed.edges], [{ axis: 'XZ', offset: 4 }, { feature: 2, role: 'side' }, [{ body: 1, edge: { faces: [] } }]]);
	assert.throws(() => editFeature(extrusion, { depth: 'nothing' }, [], values), /nothing/);
	assert.throws(() => editFeature(extrusion, { expressions: {} }, [], values), /field/);
});

test('an extrusion starts at its offset along the normal of the sketch, whichever way it goes', async () => {
	const { edit, run } = bench();
	const plate = (extra: object) => ({ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$s' }, depth: 8, ...extra }) as PartOperation;
	await edit([
		{ op: 'add_sketch', as: 's', geometry: [{ rect: { from: [0, 0], to: [10, 10] } }] } as PartOperation,
		plate({ offset: 10 }), plate({ offset: 10, reverse: true }), plate({ offset: -10, reverse: true }),
	]);
	const { faces } = await run('findGeometry', { kind: 'face', normal: [0, 0, 1] }) as { faces: { center: number[] }[] };
	assert.deepEqual(faces.map(({ center }) => Math.round(center[2])).sort((a, b) => a - b), [-10, 10, 18]);
});

test('a name from an earlier edit of a sketch is told to be gone', async () => {
	const made = bench();
	const { edit, documents } = made;
	await edit([{ op: 'add_sketch', geometry: [{ line: { from: [0, 0], to: [10, 1] }, as: 'bar' }] } as PartOperation]);
	const id = documents.project.sketches[0].id;
	await refused(made, () => edit([{ op: 'edit_sketch', id, constraints: [{ horizontal: 'bar' }] } as PartOperation]), 'invalid_operation', /no "bar" in the sketch.*earlier edit.*IDs/);
});

test('copies an agent makes are named after their sources, which it is not told of', async () => {
	const older = { kind: 'mirror', id: 4, object: 'bodies', bodies: [3], faces: [], features: [], plane: { kind: 'datum', axis: 'YZ' }, operation: 'new' } as unknown as Feature;
	const { documents, edit } = setup([...features(), older]);
	await edit([{ op: 'add_feature', kind: 'mirror', bodies: [3], plane: 'XZ' }, { op: 'edit_feature', id: 4, set: { plane: 'XZ' } }]);
	const [before, made] = documents.project.features.filter(feature => feature.kind === 'mirror');
	assert.deepEqual([before.sourceNames, made.sourceNames], [undefined, true]);
	assert.ok(!('sourceNames' in readableFeature(made)));
	await edit([{ op: 'edit_feature', id: made.id, set: { plane: 'XY' } }]);
	assert.equal((documents.project.features.find(({ id }) => id === made.id) as typeof made).sourceNames, true);
});
