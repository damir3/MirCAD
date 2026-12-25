import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { strFromU8, unzipSync } from 'three/addons/libs/fflate.module.js';
import { fromBase64, toBase64 } from '../frontend/src/automation/base64';
import type { FileUse, PartOperation } from '../frontend/src/automation/protocol';
import { readDocumentFile } from '../frontend/src/projectFile';
import { near, refused, setup, type Setup } from './automationBench';

const box = (length: number, extra: object = {}): PartOperation => ({ op: 'add_feature', kind: 'primitive', shape: { type: 'box', length, width: 20, height: 10 }, ...extra });
const text = (data: string) => new TextDecoder().decode(fromBase64(data));

async function exported(bench: Setup, request: object): Promise<{ data: string } & Record<string, never>> {
	return await bench.run('exportModel', request) as never;
}
const open = (bench: Setup, name: string, data: string, use?: FileUse, signal?: AbortSignal) =>
	bench.run('openFile', { name, data, use }, signal) as Promise<Record<string, never>>;
const stepOf = async (bench: Setup, request: object = {}) => (await exported(bench, { format: 'step', ...request })).data;
const parts = ({ documents }: Setup) => documents.parts.map(({ name }) => name);

/** The boxes of the objects of a 3MF, as `[name, sizes, lowest corner]`. */
function objects(data: string) {
	const model = strFromU8(unzipSync(fromBase64(data))['3D/3dmodel.model']);
	const meshes = [...model.matchAll(/<object id="(\d+)" type="model" name="([^"]*)"><mesh>(.*?)<\/mesh>/gs)].map(([, , name, mesh]) => {
		const points = [...mesh.matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"/g)].map(point => point.slice(1).map(Number));
		const min = [0, 1, 2].map(axis => Math.min(...points.map(point => point[axis])));
		return { name, min, size: min.map((low, axis) => Math.round((Math.max(...points.map(point => point[axis])) - low) * 1e6) / 1e6) };
	});
	const items = [...model.matchAll(/<item objectid="\d+"(?: transform="([^"]+)")?/g)].map(([, transform]) => transform?.split(' ').map(Number));
	return { meshes, items };
}

/** The volume in an STL, from its triangles. */
function stlVolume(data: string): number {
	const view = new DataView(fromBase64(data).buffer);
	let volume = 0;
	for (let index = 0, offset = 96; index < view.getUint32(80, true); index++, offset += 50) {
		const [a, b, c] = [0, 12, 24].map(start => [0, 4, 8].map(axis => view.getFloat32(offset + start + axis, true)));
		volume += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
	}
	return volume / 6;
}

test('base64 goes both ways at every length', () => {
	for (const length of [0, 1, 2, 3, 24_575, 24_576, 24_577, 100_000]) {
		const bytes = Uint8Array.from({ length }, (_, index) => index * 7);
		const encoded = toBase64(bytes);
		assert.equal(encoded, Buffer.from(bytes).toString('base64'));
		assert.deepEqual(fromBase64(encoded), bytes);
	}
});

test('a STEP file is opened, changed and exported as 3MF', async () => {
	const source = setup();
	await source.edit([box(60, { as: 'plate' }), { op: 'rename', kind: 'body', id: '$plate', name: 'Plate' }]);
	const step = await stepOf(source);

	const bench = setup();
	const opened = await open(bench, 'bracket.step', step);
	assert.equal(opened.opened, 'bracket.step');
	assert.deepEqual(parts(bench), ['bracket']);
	const body = bench.documents.project.features[0].id;
	const { bodies } = await bench.edit([{ op: 'add_feature', kind: 'hole', face: { body, normal: 'Z' }, at: [0, 0, 10], diameter: 8 }] as never) as never as { bodies: { changed: { volume: number }[] } };
	near(bodies.changed[0].volume, 12_000 - Math.PI * 160, 0.01);
	const { data, ...report } = await exported(bench, { format: '3mf' });
	assert.deepEqual(report.parts, [{ id: 1, name: 'bracket', bodies: ['Plate'] }]);
	const { meshes, items } = objects(data);
	assert.deepEqual([meshes[0].name, meshes[0].size, items.length], ['Plate', [60, 20, 10], 1]);
	near(stlVolume((await exported(bench, { format: 'stl' })).data), 12_000 - Math.PI * 160, 3);
});

test('a part is written to STEP as a part, with the names and colors of its bodies', async () => {
	const bench = setup([], { materials: [{ id: 1, name: 'Red', color: '#cc3333', opacity: 1, metalness: 0, roughness: 0.5, density: 1 }] as never });
	await bench.edit([box(60, { as: 'a' }), box(10, { point: [100, 0, 0] }), { op: 'rename', kind: 'body', id: '$a', name: 'Lid' }]);
	const [first, second] = bench.documents.project.features.map(({ id }) => id);
	bench.documents.project.bodyMaterials = { [first]: 1 };
	const step = text(await stepOf(bench));
	assert.match(step, /'Lid'/);
	assert.doesNotMatch(step, /NEXT_ASSEMBLY_USAGE_OCCURRENCE/);
	const [, red] = /COLOUR_RGB\([^,]*,\s*([\d.]+)/.exec(step)!;
	near(red, 0.8);
	const { data, parts: list } = await exported(bench, { format: 'step', bodies: [second] });
	assert.doesNotMatch(text(data), /'Lid'/);
	assert.equal((list as never as { bodies: string[] }[])[0].bodies.length, 1);
	const again = setup();
	await open(again, 'two.stp', toBase64(new TextEncoder().encode(step)));
	assert.equal(again.documents.assembly, undefined);
	assert.deepEqual(Object.values(again.documents.project.bodyNames ?? {})[0], 'Lid');
	await refused(bench, () => exported(bench, { format: 'step', bodies: [99] }), 'not_found', /no body 99/);
	await refused(bench, () => exported(bench, { format: 'step', part: 7 }), 'not_found', /no part 7/);
	await refused(bench, () => exported(bench, { format: 'step', assembly: true }), 'not_found', /no assembly/);
	await refused(bench, () => exported(bench, { format: 'step', plate: true }), 'invalid_request');
	await refused(setup(), () => exported(setup(), { format: 'stl' }), 'not_found', /no bodies/);
});

test('the user is asked about unsaved changes, and only they can drop them', async () => {
	const file = readFileSync('tests/assets/hinged-box.mircad').toString('base64');
	const bench = setup();
	await bench.edit([box(60)]);
	let answer: (choice: 'cancel' | 'discard') => void = () => {};
	const questions: string[] = [];
	bench.state.answer = question => {
		questions.push(question);
		return new Promise(resolve => { answer = resolve; });
	};
	await refused(bench, () => open(bench, 'hinged-box.mircad', file), 'needs_user', /unsaved changes/);
	assert.deepEqual(questions, ['the agent opens hinged-box.mircad']);
	answer('cancel');
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(bench.documents.history.dirty, true);
	assert.equal(bench.documents.project.features.length, 1);

	await refused(bench, () => open(bench, 'hinged-box.mircad', file), 'needs_user');
	answer('discard');
	await new Promise(resolve => setTimeout(resolve, 20));
	await bench.documents.whenOpened();
	assert.ok(bench.documents.assembly);
	assert.equal(bench.documents.history.dirty, false);
	// Nothing to lose any more.
	await open(bench, 'hinged-box.mircad', file);
	assert.equal(questions.length, 2);
});

test('a file that cannot be opened leaves the document as it is', async () => {
	const bench = setup();
	const data = toBase64(new TextEncoder().encode('not a model'));
	await refused(bench, () => open(bench, 'a.mircad', data), 'failed', /a\.mircad could not be read: Unsupported/);
	await refused(bench, () => open(bench, 'a.step', data), 'failed', /a\.step could not be read/);
	await refused(bench, () => open(bench, 'a.step', data, 'bodies'), 'failed', /a\.step could not be read/);
	await refused(bench, () => open(bench, 'a.txt', data), 'invalid_request');
	await refused(bench, () => open(bench, 'a.step', '%%%'), 'invalid_request');
	await refused(bench, () => open(bench, 'a.step', data, 'copy' as never), 'invalid_request');
	bench.state.busy = 'The user is editing a sketch.';
	await refused(bench, () => open(bench, 'a.mircad', data), 'busy', /Nothing was changed/);
	bench.state.busy = undefined;
	const file = readFileSync('tests/assets/hinged-box.mircad').toString('base64');
	const aborted = new AbortController();
	const pending = open(bench, 'hinged-box.mircad', file, 'document', aborted.signal);
	aborted.abort();
	await refused(bench, () => pending, 'failed', /Cancelled/);
	bench.state.failOpening = true;
	await refused(bench, () => open(bench, 'hinged-box.mircad', file), 'failed', /was not opened.*No editor/);
});

test('the bodies of a STEP file join the part at the marker, as one step of Undo', async () => {
	const source = setup();
	await source.edit([box(60), box(10, { point: [100, 0, 0] })]);
	const step = await stepOf(source);
	const bench = setup();
	await bench.edit([box(30, { name: 'First' }), box(5, { point: [0, 50, 0], name: 'Last' })]);
	const [first, last] = bench.documents.project.features.map(({ id }) => id);
	bench.state.marker = first;
	const { created, bodies, version } = await open(bench, 'two.step', step, 'bodies') as never as { created: { id: number; name: string }[]; bodies: { added: { volume: number }[]; unchanged: number }; version: string };
	assert.equal(version, bench.version());
	assert.deepEqual(created.map(({ name }) => name), ['two']);
	assert.deepEqual(bodies.added.map(({ volume }) => Math.round(volume)), [12_000, 2_000]);
	assert.equal(bodies.unchanged, 2);
	assert.deepEqual(bench.documents.project.timelineOrder ?? bench.documents.project.features.map(({ id }) => id), [first, created[0].id, last]);
	assert.equal(bench.documents.project.groups?.[0].name, 'two');
	assert.deepEqual(bench.documents.history.labels, ['Import two.step', 'Edit']);
	// The operation can be worked with like any other.
	await bench.edit([{ op: 'edit_feature', id: first, set: { shape: { length: 40 } } }]);
	await bench.run('history', { direction: 'undo', steps: 2 });
	assert.equal(bench.documents.project.features.length, 2);
	assert.equal(bench.documents.project.groups, undefined);
});

test('a file is inserted into the assembly beside what is there, and the assembly is exported', async () => {
	const source = setup();
	await source.edit([box(60)]);
	const step = await stepOf(source);
	const bench = setup();
	await open(bench, 'plate.step', step, 'components');
	const { components, partsReused, parts: added, version } = await open(bench, 'plate.step', step, 'components') as never as
		{ components: { id: number; name: string; position: number[] }[]; partsReused: { id: number; name: string }[]; parts: object[]; version: string };
	assert.equal(version, bench.version());
	assert.deepEqual(parts(bench), ['Part 1', 'plate']);
	assert.deepEqual([added, partsReused], [[], [{ id: 2, name: 'plate' }]]);
	// The box is 60 wide around the origin, and the gap is 5 for its diagonal of 64.
	assert.deepEqual(components.map(({ name, position }) => [name, position.map(value => Math.round(value * 1e3) / 1e3)]), [['plate:2', [65, 0, 0]]]);
	assert.deepEqual(bench.documents.history.labels, ['Insert plate.step', 'Insert plate.step']);

	const { data, components: count } = await exported(bench, { format: 'step', assembly: true });
	assert.equal(count, 2);
	assert.equal(text(data).match(/NEXT_ASSEMBLY_USAGE_OCCURRENCE/g)?.length, 2);
	near(stlVolume((await exported(bench, { format: 'stl', assembly: true })).data), 24_000, 0.1);
	const plate = objects((await exported(bench, { format: '3mf', assembly: true, plate: true })).data);
	assert.equal(plate.meshes.length, 1, 'Both components are copies of one part');
	assert.deepEqual(plate.items.map(item => item!.slice(9)).map(([, , z]) => z), Array(2).fill(-plate.meshes[0].min[2] || 0));

	bench.documents.assembly!.occurrences[1].hidden = true;
	const shown = await exported(bench, { format: 'step', assembly: true });
	assert.deepEqual([shown.components, shown.componentsLeftOut], [1, 1]);
	const again = setup();
	await open(again, 'assembly.step', data);
	assert.equal(again.documents.assembly?.occurrences.length, 2);
	await bench.run('history', { direction: 'undo', steps: 2 });
	assert.equal(bench.documents.assembly, undefined);
});

test('a part changed since its STEP file was inserted is not used again, even while it is being edited', async () => {
	const source = setup();
	await source.edit([box(60)]);
	const step = await stepOf(source);
	const bench = setup();
	await open(bench, 'plate.step', step);
	await open(bench, 'plate.step', step, 'components');
	assert.deepEqual(parts(bench), ['plate'], 'The open part is the one from the file');
	await bench.edit([box(10)]);
	await open(bench, 'plate.step', step, 'components');
	assert.deepEqual(parts(bench), ['plate', 'plate (2)']);
});

test('a copy has the whole document, and does not count as saved', async () => {
	const bench = setup();
	await bench.edit([{ op: 'set_parameter', name: 'width', expression: '60' }, box('width' as never)]);
	const before = bench.version();
	const { data, version } = await bench.run('saveCopy', undefined) as { data: string; version: string };
	assert.equal(version, before);
	assert.equal(bench.documents.history.dirty, true);
	const file = await readDocumentFile(fromBase64(data).buffer);
	assert.deepEqual([file.parameters.map(({ name }) => name), file.parts[0].project.features.length], [['width'], 1]);
	const again = setup();
	await open(again, 'copy.mircad', data);
	assert.equal(again.documents.history.dirty, false);
	near(((await again.edit([{ op: 'set_parameter', name: 'width', expression: 80 }])) as never as { bodies: { changed: { volume: number }[] } }).bodies.changed[0].volume, 16_000);
});

test('a part that does not build is not exported, and a rolled back one is with a note', async () => {
	const bench = setup();
	await bench.edit([box(60, { as: 'a' }), { op: 'add_feature', kind: 'fillet', radius: 2, edges: { body: '$a', parallelTo: 'Z' } }]);
	const [first, second] = bench.documents.project.features.map(({ id }) => id);
	bench.state.marker = first;
	assert.match(String((await exported(bench, { format: 'stl' })).note), /rolled back in Part 1/);
	bench.state.marker = undefined;
	await bench.edit([{ op: 'edit_feature', id: second, set: { radius: 500 } }], { allowBroken: true });
	await refused(bench, () => exported(bench, { format: 'stl' }), 'build_failed', /Part 1 does not build.*too large/);
});

test('a new document takes the place of the open one, and unsaved changes are the user’s to drop', async () => {
	const bench = setup();
	await bench.edit([{ op: 'set_parameter', name: 'width', expression: 60 }, box(60)]);
	const { version } = bench;
	const old = version();
	const questions: string[] = [];
	let answer: (choice: 'cancel' | 'discard') => void = () => {};
	bench.state.answer = question => {
		questions.push(question);
		return new Promise(resolve => { answer = resolve; });
	};
	const create = (signal?: AbortSignal) => bench.run('newDocument', undefined, signal) as Promise<Record<string, never>>;
	await refused(bench, () => create(), 'needs_user', /before a new one is made/);
	assert.deepEqual(questions, ['the agent makes a new document']);
	answer('discard');
	await new Promise(resolve => setTimeout(resolve, 20));
	const { documents } = bench;
	assert.deepEqual([documents.project.features.length, documents.project.parameters.length, documents.history.dirty, documents.history.labels], [0, 0, false, []]);
	assert.notEqual(version(), old);

	const made = await create();
	assert.deepEqual([made.created, (made.parts as unknown[]).length, made.document], [true, 1, { name: 'Untitled', version: version(), unsavedChanges: false }]);
	assert.equal(questions.length, 1);
	bench.state.busy = 'The user is editing a sketch.';
	await refused(bench, () => create(), 'busy');
	bench.state.busy = undefined;
	near(((await bench.edit([box(60)])) as never as { bodies: { added: { volume: number }[] } }).bodies.added[0].volume, 12_000);
});

test('a belt pulley is made, changed, written to STEP and STL, and comes back from the document', async () => {
	const bench = setup();
	const pulley = { op: 'add_feature', as: 'pulley', kind: 'primitive', shape: { type: 'gear', gearType: 'pulley', belt: 'gt2_2m', teeth: 20, width: 7, bore: 5, flanges: 'both' } } as never;
	type Report = { bodies: { added: { volume: number; bounds: { min: number[]; max: number[] } }[]; changed: { volume: number; bounds: { min: number[]; max: number[] } }[] } };
	const { bodies: { added: [made] } } = await bench.edit([pulley]) as never as Report;
	// Flanges 1 mm thick at both ends of the rim, 1.5 mm out from an outside diameter of 12.22.
	near(made.bounds.max[2] - made.bounds.min[2], 9, 1e-6);
	near(made.bounds.max[0] - made.bounds.min[0], 15.22, 0.05);
	const { id } = bench.documents.project.features[0];
	const { bodies: { changed: [wider] } } = await bench.edit([{ op: 'edit_feature', id, set: { shape: { teeth: 36, belt: 'htd_3m', flanges: 'start' } } }] as never) as never as Report;
	near(wider.bounds.max[2] - wider.bounds.min[2], 8, 1e-6);
	near(wider.bounds.max[0] - wider.bounds.min[0], 36 * 3 / Math.PI - 0.762 + 3, 0.05);

	near(stlVolume((await exported(bench, { format: 'stl' })).data), wider.volume, wider.volume * 0.005);
	const again = setup();
	await open(again, 'pulley.step', await stepOf(bench));
	near(stlVolume((await exported(again, { format: 'stl' })).data), wider.volume, wider.volume * 0.005);

	const saved = JSON.parse(JSON.stringify(bench.documents.project)) as typeof bench.documents.project;
	const [feature] = saved.features;
	assert.ok(feature.kind === 'primitive' && feature.shape.type === 'gear' && feature.shape.belt === 'htd_3m' && !('groove' in feature.shape));
	await refused(bench, () => bench.edit([{ op: 'edit_feature', id, set: { shape: { belt: 'gt9' } } }] as never), 'invalid_operation', /Unknown belt/);
	await refused(bench, () => bench.edit([{ op: 'edit_feature', id, set: { shape: { teeth: 6 } } }] as never), 'invalid_operation', /at least 10 teeth/);
});
