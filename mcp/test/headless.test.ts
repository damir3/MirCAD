import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readDocumentFile, writeDocumentFile } from '../../frontend/src/projectFile';
import { launch, program } from './helpers';

const built = existsSync(join(dirname(program), 'headless/host.mjs'));
const options = { skip: built ? false : 'MirCAD is not built.' };

type Value = Record<string, any>;
const near = (actual: unknown, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(Number(actual) - expected) < tolerance, `${String(actual)} ≠ ${expected}`);

function folderOf(context: TestContext): string {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), 'mircad-headless-')));
	context.after(() => rmSync(folder, { recursive: true, force: true }));
	return folder;
}

async function start(context: TestContext, folder: string, file?: string) {
	const { client, call } = await launch(context, ['--headless', ...(file ? [file] : []), '--root', folder]);
	/** The answer of a call that has to work. */
	const ok = async (name: string, input?: Value): Promise<Value> => {
		const { isError, value } = await call(name, input);
		assert.ok(!isError, JSON.stringify(value));
		return value;
	};
	const version = async () => (await ok('get_status')).document.version as string;
	const edit = async (operations: Value[], tool = 'edit_part', extra: Value = {}) => ok(tool, { expectedVersion: await version(), label: 'Edit', operations, ...extra });
	return { client, call, ok, edit, version };
}

const plate = [
	{ op: 'set_parameter', name: 'width', expression: 60 },
	{
		op: 'add_sketch', as: 'base', geometry: [{ rect: { from: [0, 0], to: ['width', 40] }, as: 'r' }, { circle: { center: [20, 20], diameter: '12' }, as: 'hole' }],
	},
	{ op: 'add_feature', as: 'plate', kind: 'extrusion', profile: { sketch: '$base', at: [1, 1] }, depth: 5 },
];
const plateVolume = (width: number) => (width * 40 - Math.PI * 36) * 5;

test('without a browser, a tray is bent from sheet and written flat', options, async context => {
	const folder = folderOf(context);
	const { call, ok, edit } = await start(context, folder);
	assert.ok((await ok('describe_operations', { kinds: ['sheet_metal'] })).kinds.sheet_metal.steps.length);
	const report = await edit([
		{ op: 'set_sheet_rule', thickness: 2, radius: 2, kFactor: 0.44, gap: 0, corner: 'open' },
		{ op: 'add_sketch', as: 'base', plane: 'XY', geometry: [{ rect: { from: [0, 0], to: [100, 60] } }] },
		{ op: 'add_feature', as: 'tray', kind: 'base_flange', profile: { sketch: '$base' } },
		{ op: 'add_feature', kind: 'flange', edges: { face: { body: '$tray', normal: 'Z' } }, length: 25 },
		{ op: 'add_feature', as: 'flat', kind: 'flat_pattern', face: { body: '$tray', normal: '-Z' } },
	]);
	near(report.bodies.added[0].volume, 24_378.336);
	const [flat] = report.flatPatterns;
	near(flat.size[0], 143.048);
	near(flat.size[1], 103.048);
	assert.equal(flat.bends.length, 4);

	assert.deepEqual((await ok('export_model', { path: 'tray.dxf' })).flatPattern, flat);
	assert.match(readFileSync(join(folder, 'tray.dxf'), 'utf8'), /BEND_/);
	await ok('export_model', { path: 'tray.csv' });
	const { created: [nest] } = await edit([{ op: 'add_nest', parts: [{ pattern: flat.id, quantity: 4 }] }]);
	assert.equal(nest.placed, 4);
	assert.match(String((await call('export_model', { path: 'sheet.dxf' })).value.message), /item/);
	assert.equal((await ok('export_model', { path: 'sheet.dxf', item: nest.id })).nest.placed, 4);
});

test('without a browser, a shelf locks in a plate with the clearance of the rule', options, async context => {
	const { call, edit, version } = await start(context, folderOf(context));
	const report = await edit([
		{ op: 'set_sheet_rule', thickness: 2, clearance: 0.2 }, { op: 'set_parameter', name: 'tab', expression: 8 },
		{ op: 'add_sketch', as: 'base', plane: 'XY', geometry: [{ rect: { from: [0, 0], to: [100, 60] } }] },
		{ op: 'add_feature', as: 'plate', kind: 'base_flange', profile: { sketch: '$base' } },
		{ op: 'add_sketch', as: 'rib', plane: { axis: 'XZ', offset: 30 }, geometry: [{ rect: { from: [20, 2], to: [80, 42] } }] },
		{ op: 'add_feature', as: 'shelf', kind: 'base_flange', profile: { sketch: '$rib' } },
		{ op: 'add_feature', as: 'lock', kind: 'tab_slot', edges: { body: '$shelf', near: [50, 30, 2] }, count: 2, width: 'tab' },
	]);
	const [plate, shelf] = report.bodies.added;
	near(plate.volume, 12_000 - 2 * 8.4 * 2.4 * 2);
	near(shelf.volume, 4_800 + 2 * 8 * 2 * 2);
	const [{ id, edges: [edge] }] = report.tabSlots;
	assert.deepEqual([edge.wall, edge.count, edge.slot], [plate.id, 2, [8.4, 2.4]]);
	const expectedVersion = await version();
	const { isError, value } = await call('edit_part', { expectedVersion, label: 'Edit', operations: [{ op: 'edit_feature', id, set: { edges: { body: shelf.id, near: [50, 30, 42] } } }] });
	assert.ok(isError);
	assert.match(String(value.message), /wall/);
	assert.equal(await version(), expectedVersion);
});

test('without a browser, two sheets that cross slide into each other', options, async context => {
	const { edit, ok } = await start(context, folderOf(context));
	const { example } = (await ok('describe_operations', { kinds: ['cross_slot'] })).kinds.cross_slot;
	const report = await edit(example);
	const [{ crossings: [crossing] }] = report.crossSlots;
	const [first, second] = report.bodies.added;
	assert.deepEqual(crossing.slots, [{ body: first.id, from: 'above', width: 2.2, depth: 20.05 }, { body: second.id, from: 'below', width: 2.2, depth: 20.05 }]);
	near(first.volume, 8_000 - 2.2 * 20.05 * 2);
	near(second.volume, 6_400 - 2.2 * 20.05 * 2);
});

test('without a browser, a part is built, changed, undone, saved and opened again', options, async context => {
	const folder = folderOf(context);
	const { client, call, ok, edit } = await start(context, folder);
	const { tools } = await client.listTools();
	assert.ok(!tools.some(({ name }) => name === 'screenshot'));
	assert.doesNotMatch(client.getInstructions() ?? '', /screenshot|tab/);
	const empty = await ok('get_status');
	assert.deepEqual([empty.headless, empty.build.state, empty.document.unsavedChanges, empty.folders], [true, 'empty', false, [folder]]);
	assert.ok((await ok('describe_operations', { kinds: ['hole'] })).kinds.hole);

	near((await edit(plate)).bodies.added[0].volume, plateVolume(60));
	near((await edit([{ op: 'set_parameter', name: 'width', expression: 80 }])).bodies.changed[0].volume, plateVolume(80));
	const { faces: [hole] } = await ok('find_geometry', { kind: 'face', side: 'inside' });
	const { items: [wall] } = await ok('measure', { targets: [hole.ref] });
	assert.deepEqual([wall.diameter, wall.center], [12, [20, 20, 2.5]]);

	assert.deepEqual((await call('open_file', { path: 'plate.mircad' })).value.error, 'not_found');
	await ok('save_copy', { path: 'plate.mircad' });
	assert.equal((await ok('get_status')).document.unsavedChanges, false);
	near((await ok('undo_redo', { direction: 'undo' })).bodies.changed[0].volume, plateVolume(60));
	const refused = await call('open_file', { path: 'plate.mircad' });
	assert.equal(refused.value.error, 'not_allowed');
	assert.match(String(refused.value.message), /save_copy first/);
	await ok('undo_redo', { direction: 'redo' });
	await ok('export_model', { path: 'plate.step' });
	await ok('export_model', { path: 'plate.3mf' });

	const again = await start(context, folder, join(folder, 'plate.mircad'));
	const { document, part } = await again.ok('get_document').then(value => ({ document: value, part: value.part }));
	assert.equal(document.name, 'plate');
	assert.equal(part.bodies.length, 1);
	near((await again.ok('measure', { targets: [{ body: part.bodies[0].id }] })).items[0].volume, plateVolume(80));
	const step = await again.ok('open_file', { path: 'plate.step' });
	assert.equal(step.opened, 'plate.step');
	near((await again.ok('measure', { targets: [{ body: 1 }] })).items[0].volume, plateVolume(80), 0.01);
	// A STEP file that was only opened has nothing to lose, and one that was changed has.
	assert.equal((await again.ok('open_file', { path: 'plate.mircad' })).document.name, 'plate');
	await again.ok('open_file', { path: 'plate.step' });
	await again.edit([{ op: 'set_parameter', name: 'extra', expression: 1 }]);
	assert.equal((await again.call('open_file', { path: 'plate.mircad' })).value.error, 'not_allowed');
});

test('a file keeps which construction geometry is hidden', options, async context => {
	const folder = folderOf(context);
	const { ok, edit } = await start(context, folder);
	const { created } = await edit([
		{ op: 'add_construction', as: 'low', mode: 'offsetPlane', plane: 'XY', offset: 10 },
		{ op: 'add_construction', as: 'high', mode: 'offsetPlane', plane: 'XY', offset: 20 },
	]);
	const { id } = created.find(({ as }: Value) => as === 'low');
	assert.deepEqual((await ok('set_view', { hide: { construction: [id] } })).hidden, { construction: [id] });
	await ok('save_copy', { path: 'planes.mircad' });

	const again = await start(context, folder, join(folder, 'planes.mircad'));
	assert.deepEqual((await again.ok('set_view')).hidden, { construction: [id] });
	assert.deepEqual((await again.ok('set_view', { show: { construction: 'all' } })).hidden, {});
});

test('without a browser, a coiled cable joins two plugs, follows them, and its file opens again', options, async context => {
	const folder = folderOf(context);
	const { ok, edit } = await start(context, folder);
	assert.ok((await ok('describe_operations', { kinds: ['construction'] })).kinds.construction.modes.fitSpline.fields.tangents);
	const plug = (as: string, at: number[]) => ({ op: 'add_feature', as, kind: 'primitive', shape: { type: 'box', length: 20, width: 12, height: 8 }, at });
	const coil = Array.from({ length: 25 }, (_, i) => [30 * Math.sin(i * Math.PI / 4), 30 - 30 * Math.cos(i * Math.PI / 4), 4 + i * 0.75]);
	const out = { face: { body: '$from', normal: 'X' } }, back = { face: { body: '$to', normal: '-X' } };
	const { created, bodies } = await edit([
		plug('from', [-50, 0, 0]), plug('to', [70, 0, 20]),
		{ op: 'add_construction', as: 'route', mode: 'fitSpline', points: [out, ...coil, back], tangents: [{ point: 'first', ...out }, { point: 'last', ...back }] },
		{ op: 'add_feature', as: 'cable', kind: 'pipe', path: { construction: '$route' }, diameter: 4, operation: 'new' },
	]);
	const [route, cable] = ['route', 'cable'].map(name => created.find(({ as }: Value) => as === name));
	assert.equal(route.points.length, 27);
	assert.deepEqual(route.tangents.map(({ point, direction }: Value) => [point, direction]), [[1, [1, 0, 0]], [27, [1, 0, 0]]]);
	assert.ok(route.leastBendRadius > 2, String(route.leastBendRadius));
	near(bodies.added.find(({ id }: Value) => id === cable.id).volume / (4 * Math.PI * route.length), 1, 2e-3);

	const [, to] = (await ok('get_document', { include: ['timeline'] })).part.timeline;
	const moved = await edit([{ op: 'edit_feature', id: to.id, set: { at: [90, 0, 20] } }]);
	near(moved.bodies.changed.find(({ id }: Value) => id === cable.id).bounds.max[0], 80);
	const length = async () => (await ok('get_document', { include: ['bodies', 'construction'] })).part.construction.at(-1).length;
	assert.ok(await length() > route.length + 15);
	const { edited: [pulled] } = await edit([{ op: 'edit_construction', id: route.id, mode: 'fitSpline', move: [{ point: 14, to: [0, 66, 13] }] }]);
	assert.deepEqual([pulled.points.length, pulled.points[13], pulled.tangents.length], [27, [0, 66, 13], 2]);
	const longer = await length();
	const { path } = await ok('save_copy', { path: 'cable.mircad' });
	await ok('new_document');
	await ok('open_file', { path });
	near(await length(), longer);
});

test('a belt pulley is made and changed, and its file opens again', options, async context => {
	const folder = folderOf(context);
	const { call, ok, edit, version } = await start(context, folder);
	const { fields } = (await ok('describe_operations', { kinds: ['primitive'] })).kinds.primitive;
	assert.match(fields.shape, /gearType pulley.*gt2_2m.*t5.*flanges/);
	const { created: [{ id }], bodies: { added: [made] } } = await edit([{
		op: 'add_feature', kind: 'primitive', shape: { type: 'gear', gearType: 'pulley', belt: 'gt2_2m', teeth: 20, width: 7, bore: 5, flanges: 'both' },
	}]);
	near(made.bounds.max[2] - made.bounds.min[2], 9);
	const { bodies: { changed: [changed] } } = await edit([{ op: 'edit_feature', id, set: { shape: { belt: 't5', teeth: 15, flanges: 'none' } } }]);
	near(changed.bounds.max[2] - changed.bounds.min[2], 7);
	const unknown = await call('edit_part', { expectedVersion: await version(), label: 'Edit', operations: [{ op: 'edit_feature', id, set: { shape: { belt: 'gt9' } } }] });
	assert.match(String(unknown.value.message), /Unknown belt.*gt2_2m/);

	for (const name of ['pulley.mircad', 'pulley.step', 'pulley.stl']) await ok(name.endsWith('.mircad') ? 'save_copy' : 'export_model', { path: name });
	const again = await start(context, folder, join(folder, 'pulley.mircad'));
	const { part } = await again.ok('get_document', { items: [id] });
	near((await again.ok('measure', { targets: [{ body: part.bodies[0].id }] })).items[0].volume, changed.volume, 0.01);
	near((await again.edit([{ op: 'edit_feature', id, set: { shape: { flanges: 'start' } } }])).bodies.changed[0].bounds.max[2], 8);
	const solid = await start(context, folder, join(folder, 'pulley.step'));
	const [body] = (await solid.ok('get_document')).part.bodies;
	near((await solid.ok('measure', { targets: [{ body: body.id }] })).items[0].volume, changed.volume, 0.01);
});

test('a timing belt joins two pulleys, and follows them when they change', options, async context => {
	const folder = folderOf(context);
	const { ok, call, edit, version } = await start(context, folder);
	const { fields } = (await ok('describe_operations', { kinds: ['primitive'] })).kinds.primitive;
	assert.match(fields.shape, /gearType belt.*mateTeeth.*second pulley.*boreType/);
	const gear = (as: string, shape: object) => ({ op: 'add_feature', as, kind: 'primitive', shape: { type: 'gear', ...shape } });
	const { created, bodies: { added } } = await edit([
		gear('drive', { gearType: 'pulley', belt: 'htd_5m', teeth: 20, width: 10, bore: 8, flanges: 'both' }),
		gear('loop', { gearType: 'belt', teeth: 70, width: 9, mateTeeth: 20, mate: { gear: '$drive', position: 0 } }),
		gear('driven', { gearType: 'pulley', width: 10, bore: 8, mate: { gear: '$loop', position: 0 } }),
	]);
	assert.equal(added.length, 3);
	const middle = ({ bounds: { min, max } }: { bounds: { min: number[]; max: number[] } }) => (min[0] + max[0]) / 2;
	// 70 teeth less the 20 that are on the pulleys: 250 mm in two runs.
	near(middle(added[2]) - middle(added[0]), 125, 0.02);
	near(middle(added[1]), 62.5, 0.02);
	const { bodies: { changed } } = await edit([{ op: 'edit_feature', id: created[1].id, set: { shape: { teeth: 80 } } }]);
	near(Math.max(...changed.map(middle)), 150, 0.02);
	const short = await call('edit_part', { expectedVersion: await version(), label: 'Edit', operations: [{ op: 'edit_feature', id: created[1].id, set: { shape: { teeth: 20 } } }] });
	assert.match(String(short.value.message), /too short/);
	// A pulley that outgrows its belt is told by the belt.
	const large = await call('edit_part', { expectedVersion: await version(), label: 'Edit', operations: [{ op: 'edit_feature', id: created[0].id, set: { shape: { teeth: 90 } } }] });
	assert.match(String(large.value.message), /too short/);

	for (const name of ['drive.mircad', 'drive.step', 'drive.stl']) await ok(name.endsWith('.mircad') ? 'save_copy' : 'export_model', { path: name });
	const again = await start(context, folder, join(folder, 'drive.mircad'));
	assert.equal((await again.ok('get_document')).part.bodies.length, 3);
	const solid = await start(context, folder, join(folder, 'drive.step'));
	assert.equal((await solid.ok('get_document')).part.bodies.length, 3);
});

test('without a browser, a hinge is moved, checked and follows its parts', options, async context => {
	const folder = folderOf(context);
	const { ok, edit } = await start(context, folder);
	const block = (height: string | number) => ({ op: 'add_feature', kind: 'primitive', shape: { type: 'box', length: 80, width: 50, height } });
	await edit([{ op: 'set_parameter', name: 'tall', expression: 25 }, block('tall')]);
	await edit([{ op: 'add_part', as: 'cover', name: 'Cover' }, { op: 'activate_part', id: '$cover' }], 'edit_document');
	await edit([block(3)]);
	const edge = (component: string, z: number) => ({ component, place: { edge: { type: 'line', parallelTo: 'Y', near: [40, 0, z] } } });
	const made = await edit([
		{ op: 'add_component', as: 'box', part: 1 }, { op: 'add_component', as: 'cover', part: 2 },
		{ op: 'add_joint', as: 'hinge', type: 'revolute', axis: 'y', child: edge('$cover', 0), parent: edge('$box', 25), limits: { ry: { min: 0, max: 110 } }, values: { ry: 45 } },
	], 'edit_assembly');
	const hinge = made.created.at(-1);
	assert.deepEqual(hinge.axis, [0, 1, 0]);
	assert.equal((await ok('check', { kind: 'interference', assembly: true })).clear, true);

	// The box grows, and the cover goes up with its edge.
	const height = async () => (await ok('get_document', { include: ['assembly'] })).assembly.components[1].position[2] as number;
	const before = await height();
	await edit([{ op: 'activate_part', id: 1 }], 'edit_document');
	await edit([{ op: 'set_parameter', name: 'tall', expression: 35 }]);
	near(await height(), before + 10);
	const { items } = await ok('measure', { targets: [{ component: 1, body: 1 }, { component: 2, body: 1 }] });
	near(items[1].bounds.min[2], 35, 0.01);
});

/** Writes `name` with a text on the only line of `line.mircad`. */
async function withText(folder: string, name: string, font: { fontFamily: string; bold: boolean }): Promise<string> {
	const document = await readDocumentFile(new Uint8Array(readFileSync(join(folder, 'line.mircad'))).buffer);
	const snapshot = document.parts[0].project.sketches[0].snapshot as { lines: { id: string }[]; texts?: object[] };
	snapshot.texts = [{
		type: 'text', id: 'text_900', mode: 'text_on_path', text: 'H', ...font, italic: false, height: 10, characterSpacing: 0, placement: 'above',
		fitToPath: false, flipHorizontal: false, flipVertical: false, alignment: 'left', targetPrimitiveId: snapshot.lines[0].id, targetPrimitiveType: 'line',
	}];
	const file = join(folder, name);
	writeFileSync(file, new Uint8Array(await writeDocumentFile(document)));
	return file;
}

test('without a browser, a text in a sketch has its own font, and a missing font is told', options, async context => {
	const folder = folderOf(context);
	const { ok, edit } = await start(context, folder);
	await edit([{ op: 'add_sketch', geometry: [{ line: { from: [0, 0], to: [60, 0] } }] }]);
	await ok('save_copy', { path: 'line.mircad' });

	/** What comes of extruding the letter by 2. */
	const letter = async (name: string, font: { fontFamily: string; bold: boolean }) => {
		const { call, version } = await start(context, folder, await withText(folder, name, font));
		return (await call('edit_part', {
			expectedVersion: await version(), label: 'Letter', operations: [{ op: 'add_feature', kind: 'extrusion', profile: { sketch: 1 }, depth: 2 }],
		})).value as Value;
	};
	const [regular, bold, times, missing] = await Promise.all([
		letter('regular.mircad', { fontFamily: 'Arial', bold: false }), letter('bold.mircad', { fontFamily: 'Arial', bold: true }),
		letter('times.mircad', { fontFamily: 'Times New Roman', bold: false }),
		letter('missing.mircad', { fontFamily: 'No Such Font', bold: false }),
	]);
	const volume = ({ bodies }: Value) => bodies.added[0].volume as number;
	assert.ok(volume(bold) > volume(regular) * 1.2, `${volume(bold)} and ${volume(regular)}`);
	// The H of both has nearly the same area, but not the same.
	assert.ok(Math.abs(volume(times) - volume(regular)) > 0.1, `Times New Roman is a font of its own: ${volume(times)} and ${volume(regular)}`);
	assert.match(missing.message, /font is not available: No Such Font/);
});

test('a file that cannot be opened is told', options, async context => {
	const folder = folderOf(context);
	const wrong = spawnSync(process.execPath, [program, '--headless', join(folder, 'none.mircad'), '--root', folder], { encoding: 'utf8', input: '' });
	assert.equal(wrong.status, 1);
	assert.match(wrong.stderr, /none\.mircad/);
});

test('a part is built anew after an STL file', options, async context => {
	const folder = folderOf(context);
	const made = await start(context, folder);
	await made.edit([
		{ op: 'add_feature', as: 'plate', kind: 'primitive', shape: { type: 'box', length: 60, width: 40, height: 8 } },
		{ op: 'add_feature', kind: 'primitive', shape: { type: 'cylinder', diameter: 20, height: 12 }, at: [-12, 0, 8], operation: 'join' },
		{ op: 'add_sketch', as: 'cuts', plane: 'XY', geometry: [{ circle: { center: [-12, 0], diameter: 9 } }, { slot: { from: [14, -8], to: [14, 8], width: 6 } }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$cuts', at: [-12, 0] }, depth: 30, operation: 'cut', reverse: true },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$cuts', at: [14, 0] }, depth: 30, operation: 'cut', reverse: true },
	]);
	await made.ok('export_model', { path: 'old.stl' });

	const { ok, edit } = await start(context, folder);
	const guide = (await ok('describe_operations', { kinds: ['reference'] })).kinds.reference;
	assert.match(guide.steps[2], /read_reference/);
	const { created: [reference] } = await ok('open_file', { path: 'old.stl', as: 'reference' });
	assert.deepEqual(reference.bounds.size, [60, 40, 20]);
	const mesh = { reference: reference.id };
	const { surfaces: round } = await ok('read_reference', { kind: 'surfaces', ...mesh, type: 'cylinder', parallelTo: [0, 0, 1] });
	const [boss, bore] = [round.find(({ side }: Value) => side === 'outside'), round.find(({ side, turn }: Value) => side === 'inside' && turn === 360)];
	near(boss.diameter, 20, 0.01);
	near(bore.diameter, 9, 0.01);
	const [step] = (await ok('read_reference', { kind: 'surfaces', ...mesh, normal: [0, 0, 1] })).surfaces;
	assert.equal(step.center[2], 8);
	const { outlines } = await ok('read_reference', { kind: 'section', ...mesh, plane: { axis: 'XY', offset: 4 } });
	const slot = outlines.find(({ curves }: Value) => curves.length === 4 && curves.some(({ type }: Value) => type === 'arc'));
	assert.deepEqual(slot.curves.map(({ type }: Value) => type).sort(), ['arc', 'arc', 'line', 'line']);
	const { bodies: { added } } = await edit([
		{ op: 'set_parameter', name: 'bore', expression: Math.round(bore.diameter * 10) / 10 },
		{ op: 'add_sketch', as: 'base', plane: 'XY', geometry: [{ rect: { from: [-30, -20], to: [30, 20] } }, { circle: { center: [-12, 0], diameter: 'bore' } }] , mesh: { ...mesh, curves: [slot.outline] } },
		{ op: 'add_feature', as: 'plate', kind: 'extrusion', profile: { sketch: '$base', at: [-29, -19] }, depth: step.center[2] },
		{ op: 'add_sketch', as: 'ring', plane: { reference: reference.id, surface: step.ref.surface }, geometry: [{ circle: { center: [-12, 0], diameter: 20 } }, { circle: { center: [-12, 0], diameter: 'bore' } }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$ring', at: [-12, 7] }, depth: 12, operation: 'join' },
	]);
	const [{ part: { bodies: [original] } }] = [await made.ok('get_document')];
	const volume = async (from: typeof made, body: number) => (await from.ok('measure', { targets: [{ body }] })).items[0].volume;
	near(await volume({ ok } as typeof made, added[0].id), await volume(made, original.id), 0.5);

	await ok('save_copy', { path: 'new.mircad' });
	const again = await start(context, folder, join(folder, 'new.mircad'));
	const { part } = await again.ok('get_document');
	assert.deepEqual([part.references.length, part.references[0].name, part.bodies.length], [1, 'old', 1]);
	assert.equal((await again.ok('read_reference', { kind: 'surfaces', ...mesh, type: 'cylinder', parallelTo: [0, 0, 1] })).total, round.length);
	near((await again.edit([{ op: 'set_parameter', name: 'bore', expression: 10 }])).bodies.changed[0].volume, added[0].volume - Math.PI * (25 - 20.25) * 20, 0.5);
});

test('without a browser, a plate is milled, played and written for a router', options, async context => {
	const folder = folderOf(context);
	const { call, ok, edit } = await start(context, folder);
	await edit(plate);
	assert.equal((await call('simulate')).value.error, 'not_found');
	const report = await edit([
		{ op: 'add_tool', as: 'mill', kind: 'flat', diameter: 6 },
		{ op: 'add_setup', as: 'top', name: 'Top', stock: { kind: 'box', side: 8, top: 0, bottom: 0 }, machine: 'grbl' },
		{ op: 'add_operation', setup: '$top', kind: 'bore', tool: '$mill', holes: { diameter: 12 } },
		{ op: 'add_operation', as: 'outline', setup: '$top', kind: 'contour', tool: '$mill', geometry: 'outline', lead: 0, entry: 'ramp', tabs: { count: 2, width: 6, height: 2 } },
	], 'edit_cam');
	const [setup] = report.setups;
	assert.deepEqual(setup.holes, [{ diameter: 12, top: 0, bottom: -5, through: true, count: 1, at: [[28, 28]] }]);
	const played = await ok('simulate');
	assert.deepEqual(played.collisions, []);
	// The block without the hole and the groove around the part, in which two tabs stay, each with the round sides that the tool leaves.
	const groove = (72 * 52 - 60 * 40 - (4 - Math.PI) * 36) * 5;
	near(played.moment.stockVolume, 76 * 56 * 5 - Math.PI * 36 * 5 - groove + 2 * (12 * 6 - Math.PI * 9) * 2, 40);
	assert.deepEqual((await ok('set_view', { workspace: 'manufacture', view: 'home' })).workspace, 'manufacture');
	await ok('save_copy', { path: 'plate.mircad' });
	await ok('open_file', { path: 'plate.mircad', as: 'document' });
	assert.deepEqual((await ok('get_status')).cam, { setups: 1, operations: 2, tools: 1 });
	const { cam } = await ok('get_document', { include: ['cam'] });
	assert.deepEqual(cam.setups[0].operations, setup.operations);
	const asked = (await call('export_gcode')).value;
	assert.equal(asked.error, 'needs_user');
	assert.match(String(asked.message), /at your own risk/);
	assert.ok(!readdirSync(folder).some(name => name.endsWith('.nc')), 'Nothing is written before the user agrees');
	const written = await ok('export_gcode', { setupSheet: true, riskAccepted: true });
	assert.deepEqual(written.files.map(({ path }: Value) => path), [join(folder, 'plate Top.nc'), join(folder, 'plate Top Setup Sheet.html')]);
	assert.match(readFileSync(join(folder, 'plate Top.nc'), 'utf8'), /^G17 G21 G40 G90 G94$/m);
	assert.equal((await call('export_gcode', { riskAccepted: true })).value.error, 'file_exists');

	// The file as one of another program.
	const opened = await edit([{ op: 'add_program', as: 'own', setup: setup.id, path: 'plate Top.nc' }], 'edit_cam'), program = opened.setups[0].programs[0];
	assert.deepEqual([program.name, program.cannotPlay, program.notFollowed], ['plate Top', undefined, undefined]);
	const again = await ok('simulate', { program: program.id });
	assert.deepEqual([again.program, again.collisions, again.operations], [program.id, [], undefined]);
	near(again.moment.stockVolume, played.moment.stockVolume, 0.5);
	assert.equal((await call('edit_cam', { expectedVersion: opened.version, label: 'x', operations: [{ op: 'add_program', setup: setup.id, path: '../other.nc' }] })).value.error, 'not_allowed');
	assert.equal((await call('edit_cam', { expectedVersion: opened.version, label: 'x', operations: [{ op: 'add_program', setup: setup.id, path: 'plate.mircad' }] })).isError, true);
});
