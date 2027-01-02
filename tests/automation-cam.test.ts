import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeOperations } from '../frontend/src/automation/operationGuide';
import { setup, type Setup } from './automationBench';
import { near, plateOperations } from './camBench';

type Value = Record<string, any>;

/** The plate of the milling tests, 60 × 40 × 10, with a window and holes. */
async function shop() {
	const context = setup();
	await context.edit(plateOperations as never);
	const { run, version } = context;
	const mill = (operations: object[], options: object = {}) => run('editCam', { expectedVersion: version(), label: 'Mill', operations, ...options } as never) as Promise<Value>;
	const refused = async (operations: object[], message: RegExp) => {
		const before = version();
		await assert.rejects(mill(operations), message, String(message));
		assert.equal(version(), before, 'Nothing changes');
	};
	return { ...context, mill, refused };
}

const basis = [
	{ op: 'add_tool', as: 'mill', kind: 'flat', diameter: 6, number: 3 }, { op: 'add_tool', as: 'drill', kind: 'drill', diameter: 5 },
	{ op: 'add_setup', as: 'top', name: 'Top', stock: { kind: 'box', side: 8, top: 1, bottom: 0 }, origin: { of: 'part', at: [-1, -1, 1] }, machine: 'linuxcnc' },
];
const window = { loop: { near: [30, 20, 10] } };
const camOf = ({ documents }: Setup) => documents.cam!;
const last = (report: Value) => report.created.at(-1).id as number;

test('a setup with its operations is one step that can be taken back', async () => {
	const context = await shop(), { mill, run, documents } = context;
	const report = await mill([
		...basis,
		{ op: 'add_operation', setup: '$top', kind: 'adaptive', tool: '$mill', geometry: window, leave: 0.2 },
		{ op: 'add_operation', setup: '$top', kind: 'drill', tool: '$drill', holes: { diameter: 5 }, cycle: 'peck', peck: 2 },
		{ op: 'add_operation', as: 'outside', setup: '$top', kind: 'contour', name: 'Outside', tool: '$mill', geometry: 'outline', tabs: { count: 3, width: 5, height: 1.5 }, heights: { bottom: { from: 'modelBottom', offset: 0 } }, feeds: { cut: 700 } },
	]);
	assert.equal(report.applied, true);
	const [made] = report.setups;
	assert.deepEqual([made.up, made.origin, made.machine.control, made.offset], ['Z', { of: 'part', at: [-1, -1, 1] }, 'linuxcnc', 54]);
	assert.deepEqual([made.onPart.zero, made.stockBox.min, made.stockBox.max], [[0, 0, 10], [-8, -8, -10], [68, 48, 1]]);
	const blind = made.holes.find(({ diameter }: Value) => diameter === 5);
	assert.deepEqual([blind.top, blind.bottom, blind.at], [0, -6, [[10, 20]]]);
	const [clear, drill, outside] = made.operations;
	assert.equal(clear.toolpath.lowest, -10);
	assert.deepEqual([drill.cycle, drill.peck, drill.holes, drill.toolpath.lowest], ['peck', 2, 1, -6]);
	assert.deepEqual([outside.name, outside.tabs, outside.feeds.cut, outside.heights.bottom], ['Outside', { count: 3, width: 5, height: 1.5 }, 700, { from: 'modelBottom', offset: 0, z: -10 }]);
	assert.match(report.chosen[0].list[0], /from \[30, /);
	assert.deepEqual((await run('status')).cam, { setups: 1, operations: 3, tools: 2 });

	const document = await run('document', { include: ['cam'] }) as unknown as Value;
	assert.deepEqual(document.cam, { tools: report.tools, setups: report.setups });
	assert.equal((await run('document', {}) as unknown as Value).cam, undefined, 'It is told of when it is asked for');

	await run('history', { direction: 'undo', steps: 1 } as never);
	assert.equal(documents.cam, undefined);
	await run('history', { direction: 'redo', steps: 1 } as never);
	assert.equal(camOf(context).setups[0].operations.length, 3);
});

test('what cannot be milled is refused, and says why', async () => {
	const { mill, refused, documents, version } = await shop();
	await refused([...basis, { op: 'add_operation', setup: '$top', kind: 'pocket', tool: '$drill', geometry: window }], /Operation 4 .*Drill/);
	await refused([...basis, { op: 'add_operation', setup: '$top', kind: 'pocket', tool: '$mill', geometry: 'outline' }], /take a contour/);
	await refused([...basis, { op: 'add_operation', setup: '$top', kind: 'pocket', tool: '$mill', geometry: window, width: 3 }], /width/);
	await refused([...basis, { op: 'add_operation', setup: '$top', kind: 'drill', tool: '$drill', holes: { diameter: 7 } }], /No hole fits .*Ø5/);
	await refused([...basis, { op: 'edit_setup', id: '$top', up: 'sideways' }], /up is Z/);
	await refused([...basis, { op: 'edit_setup', id: '$top', machine: 'lathe' }], /grbl/);
	await refused([{ op: 'add_tool', kind: 'flat', diameter: 6, corner: 2 }], /corner/);
	await refused([{ op: 'add_setup', stok: {} }], /add_setup has no "stok"/);
	await refused([{ op: 'paint' }], /there is no operation "paint"/);
	// What a tool is too wide for is left, and the answer says so.
	const wide = await mill([{ op: 'add_tool', as: 'wide', kind: 'flat', diameter: 25 }, basis[2], { op: 'add_operation', setup: '$top', kind: 'pocket', tool: '$wide', geometry: window }], { dryRun: true });
	assert.equal(wide.setups[0].operations[0].toolpath, undefined);
	assert.match(wide.setups[0].operations[0].notes.join(' '), /too narrow .*cuts nothing/);
	const wrong = [basis[0], basis[2], { op: 'add_operation', setup: '$top', kind: 'contour', tool: '$mill', geometry: 'outline', heights: { bottom: { from: 'stockTop', offset: 2 } } }];
	await refused(wrong, /Not all toolpaths can be made/);
	assert.equal(documents.cam, undefined);
	const before = version(), tried = await mill(wrong, { dryRun: true, allowBroken: true });
	assert.deepEqual([tried.applied, tried.problems.length, version()], [false, 1, before]);
	const broken = await mill(wrong, { allowBroken: true });
	// A problem that was there before does not stop an edit of something else.
	await mill([{ op: 'edit_setup', id: broken.created[1].id, name: 'Later' }]);
	await refused([{ op: 'delete', id: broken.created[0].id }], /is used by/);
});

test('operations are changed, moved and deleted by themselves', async () => {
	const context = await shop(), { mill } = context;
	const report = await mill([
		...basis, { op: 'add_operation', as: 'holes', setup: '$top', kind: 'drill', tool: '$drill', holes: { diameter: 5 } },
		{ op: 'add_operation', as: 'outline', setup: '$top', kind: 'contour', tool: '$mill', geometry: 'outline', tabs: { count: 4 } },
		{ op: 'add_operation', as: 'face', setup: '$top', kind: 'face', tool: '$mill', after: null },
	]);
	const id = Object.fromEntries(report.created.map(({ as, id }: Value) => [as, id])) as Record<string, number>;
	const order = () => camOf(context).setups[0].operations.map(operation => operation.id);
	assert.deepEqual(order(), [id.face, id.holes, id.outline]);
	const changed = await mill([
		{ op: 'move', id: id.holes, after: id.outline }, { op: 'edit_operation', id: id.outline, tabs: null, stepdown: 2.5, heights: { bottom: -0.5 } }, { op: 'edit_operation', id: id.face, suppressed: true },
		{ op: 'edit_tool', id: id.mill, diameter: 5 },
	]);
	assert.deepEqual(order(), [id.face, id.outline, id.holes]);
	const [face, outline] = changed.setups[0].operations;
	assert.deepEqual([face.suppressed, face.toolpath], [true, undefined]);
	assert.deepEqual([outline.tabs, outline.stepdown, outline.toolpath.lowest, outline.toolName], [undefined, 2.5, -10.5, 'T3 Ø5 Flat End Mill']);
	await mill([{ op: 'delete', id: id.top }, { op: 'delete', id: id.mill }, { op: 'delete', id: id.drill }]);
	assert.equal(context.documents.cam, undefined, 'Nothing is left of milling');
});

test('a program is played to a moment, and what goes wrong is told', async () => {
	const { mill, run } = await shop();
	await assert.rejects(run('simulate', {}), /no milling setup yet/);
	const report = await mill([...basis, { op: 'add_operation', as: 'window', setup: '$top', kind: 'pocket', tool: '$mill', geometry: window }, { op: 'add_operation', setup: '$top', kind: 'face', tool: '$mill' }]);
	const first = report.created[3].id as number, play = (params: object = {}) => run('simulate', { tolerance: 0.1, ...params } as never) as unknown as Promise<Value>;
	const whole = await play();
	assert.deepEqual(whole.collisions, []);
	assert.deepEqual(whole.operations.map(({ id }: Value) => id), [first, last(report)]);
	// The part with its border of stock, all at the height of the part.
	const window20 = (400 - (4 - Math.PI) * 9) * 10;
	near(whole.moment.stockVolume, 76 * 56 * 10 - window20, 60);
	const before = await play({ at: { operation: first } });
	near(before.moment.stockVolume, 76 * 56 * 11 - window20 * 1.1, 60);
	assert.equal(before.moment.operation, first);
	assert.deepEqual([(await play({ at: { time: 0 } })).moment.stockVolume, (await play({ at: { move: 0 } })).moment.seconds], [76 * 56 * 11, 0]);
	await assert.rejects(play({ at: { operation: 99 } }), /no operation 99/);
	await assert.rejects(play({ at: { time: 1, move: 2 } }), /at is/);
	await assert.rejects(play({ picture: {} }), /needs a MirCAD tab/);

	const { setups: [{ id: setup }] } = report;
	await mill([{ op: 'edit_operation', id: last(report), heights: { bottom: -1 } }]);
	const [gouge] = (await play({ setup })).collisions;
	assert.deepEqual([gouge.kind, gouge.operation], ['gouge', last(report)]);
	near(gouge.amount, 1, 0.01);
	await assert.rejects(run('exportProgram', { setup, riskAccepted: true } as never), /Nothing was written.*allowCollisions/);
	const forced = await run('exportProgram', { setup, allowCollisions: true, riskAccepted: true } as never) as unknown as Value;
	assert.ok(forced.collisions.length);
});

test('a program is given out for its machine, with a sheet to set it up by', async () => {
	const { mill, run, documents } = await shop();
	const report = await mill([...basis.slice(0, 2), { op: 'add_setup', as: 'top', name: 'Top', stock: { kind: 'box', side: 8, top: 0, bottom: 0 } }, { op: 'add_operation', setup: '$top', kind: 'drill', tool: '$drill', holes: 'all' }]);
	assert.equal(report.setups[0].machine.control, 'grbl', 'The first machine of the list');
	delete documents.cam!.setups[0].machine;
	await assert.rejects(run('exportProgram', {} as never), ({ code, message }) => code === 'needs_user' && /Nothing was written.*at your own risk.*permitted by applicable law.*no liability.*dry run/s.test(message));
	await assert.rejects(run('exportProgram', { riskAccepted: 'yes' } as never), /riskAccepted are true or false/);
	await assert.rejects(run('exportProgram', { riskAccepted: true } as never), /has no machine/);
	await mill([{ op: 'edit_setup', id: report.created[2].id, machine: { control: 'haas', name: 'Our Mill' }, offset: 55, program: 42 }]);
	const made = await run('exportProgram', { setupSheet: true, riskAccepted: true } as never) as unknown as Value;
	const texts = made.files.map(({ data }: Value) => Buffer.from(data, 'base64').toString());
	assert.match(texts[0], /^%\r?\nO0*42/);
	assert.match(texts[0], /\(WARNING: GENERATED BY MIRCAD CAM\)/);
	assert.match(texts[0], /G55/);
	assert.match(texts[1], /Our Mill/);
	assert.deepEqual([made.offset, made.control, made.programs[0].number, made.programs[0].operations.length], ['G55', 'haas', 42, 1]);
	assert.ok(made.off < 0.01);
});

test('a part turned over is given in the axes of the program', async () => {
	const { mill } = await shop();
	const { setups: [made] } = await mill([...basis.slice(0, 2), { op: 'add_setup', as: 'under', up: '-Z', stock: { kind: 'block', x: 80, y: 60, z: 12, top: 2 }, origin: { snap: [60, 0, 0] } }]);
	assert.deepEqual([made.up, made.onPart.zero, made.onPart.z, made.stockBox.size], ['-Z', [60, 0, 0], [0, 0, -1], [80, 60, 12]]);
	assert.deepEqual([made.partBox.min[2], made.partBox.max[2], made.stockBox.max[2]], [-10, 0, 2]);
	assert.ok(!made.holes.some(({ diameter }: Value) => diameter === 5), 'A blind hole does not open to this side');
});

test('the guide to milling has an example that works', async () => {
	const { run, edit, version } = setup();
	await edit([
		{ op: 'add_sketch', as: 's', geometry: [{ rect: { from: [0, 0], to: [60, 40] } }, { rect: { from: [15, 10], to: [45, 30] } }] },
		{ op: 'add_feature', as: 'plate', kind: 'extrusion', profile: [{ sketch: '$s', at: [2, 2] }, { sketch: '$s', at: [30, 20] }], depth: 10 },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$s', at: [30, 20] }, depth: 4, offset: 6, operation: 'cut', reverse: true },
		{ op: 'add_feature', kind: 'hole', face: { body: '$plate', normal: 'Z', near: [5, 5, 10] }, at: [7, 7, 10], diameter: 5 },
	] as never);
	const { kinds } = describeOperations(['milling']) as Value;
	const { applied } = await run('editCam', { expectedVersion: version(), label: 'Example', operations: kinds.milling.example } as never) as unknown as Value;
	assert.equal(applied, true);
});

test('a program from a file is opened with its tools, played, and told of', async () => {
	const context = await shop(), { mill, refused, run } = context;
	const text = [
		'%', 'O0100 (OTHER CAM)', '(T1 D=6. CR=0. - ZMIN=-3. - FLAT END MILL)', 'G90 G94 G17 G21', '(FIRST)', 'T1 M6', 'S8000 M3', 'G54', 'G0 X-15. Y20.', 'G43 Z5. H1', 'G1 Z-3. F200.', 'X10. F600.', 'G0 X20.', 'G0 Z5.', 'M77',
		'(SECOND)', 'T9 M6', 'S8000 M3', 'G0 X30. Y-5.', 'G43 Z5. H9', 'G1 Z-1. F200.', 'X40.', 'G0 Z5.', 'M30', '%',
	].join('\n');
	await refused([{ op: 'add_program', setup: 1, text }], /no setup 1/);
	const made = await mill([...basis, { op: 'add_program', as: 'other', setup: '$top', name: 'Other', text }]), id = last(made);
	const [setup] = made.setups, [program] = setup.programs;
	assert.deepEqual([program.id, program.name, program.unit, program.lines], [id, 'Other', 'mm', 25]);
	// T1 is a mill like one of the document; nothing tells what T9 is.
	assert.deepEqual(program.tools.map(({ number, tool }: Value) => [number, tool]), [[1, made.created[0].id], [9, undefined]]);
	assert.match(program.cannotPlay, /T9/);
	assert.deepEqual(program.notFollowed.map(({ text, lines }: Value) => [/M77/.test(text), lines]), [[true, [15]]]);
	assert.deepEqual(program.parts.map(({ name }: Value) => name), ['FIRST', 'SECOND']);
	await assert.rejects(run('simulate', { program: id }), /Choose the tool for T9/);
	await refused([{ op: 'edit_program', id, tools: [{ number: 4, tool: made.created[1].id }] }], /uses T1, T9/);
	const ready = await mill([{ op: 'add_tool', as: 'small', kind: 'flat', diameter: 3 }, { op: 'edit_program', id, tools: [{ number: 9, tool: '$small' }] }]), small = ready.created[0].id as number;
	assert.equal(ready.setups[0].programs[0].cannotPlay, undefined);

	// A setup without operations has this one to play.
	const played = await run('simulate', {}) as unknown as Value, rapid = played.collisions.find(({ kind }: Value) => kind === 'rapid');
	assert.deepEqual([played.program, played.toolChanges, rapid.line, rapid.name], [id, 1, 13, 'FIRST']);
	const moment = (await run('simulate', { program: id, at: { line: 12 } }) as unknown as Value).moment;
	assert.deepEqual([moment.line, moment.text, moment.tip], [12, 'X10. F600.', [10, 20, -3]]);
	await assert.rejects(run('simulate', { at: { operation: 1 } }), /has no operations/);
	await assert.rejects(run('simulate', { program: 99 }), /no program 99/);

	await refused([{ op: 'delete', id: small }], /used by Other/);
	await refused([{ op: 'move', id, after: null }], /no order/);
	await refused([{ op: 'edit_program', id, text: 'hello' }], /no G-code/);
	assert.equal((await run('status')).cam!.programs, 1);
	assert.equal((await run('document', { include: ['cam'] }) as unknown as Value).cam.setups[0].programs[0].id, id);
	const gone = await mill([{ op: 'delete', id }, { op: 'delete', id: small }]);
	assert.deepEqual([gone.deleted.length, gone.setups[0].programs, camOf(context).programs], [2, undefined, undefined]);
});

test('tools that only comments of a program tell of are made with it', async () => {
	const { mill } = await shop();
	const report = await mill([...basis, { op: 'add_program', setup: '$top', text: '(T5 D=12. CR=0. - FLAT END MILL)\nG21 G90\nT5 M6\nS5000 M3\nG0 X-20. Y0. Z5.\nG1 Z-1. F300.\nX-10.\nM30' }]);
	const made = report.tools.find(({ number }: Value) => number === 5);
	assert.deepEqual([made.kind, made.diameter], ['flat', 12]);
	assert.equal(report.setups[0].programs[0].tools[0].tool, made.id);
});

test('a shape is roughed and finished, and filters take faces only of what the setup makes', async () => {
	const context = setup(), { run, version } = context;
	await context.edit([
		{ op: 'add_sketch', as: 'base', geometry: [{ rect: { from: [-15, -10], to: [15, 10] } }] }, { op: 'add_feature', as: 'soap', kind: 'extrusion', profile: { sketch: '$base' }, depth: 10 },
		{ op: 'add_feature', kind: 'fillet', radius: 3, edges: { face: { body: '$soap', normal: 'Z' } } },
		{ op: 'add_feature', as: 'blank', kind: 'move', bodies: ['$soap'], createCopy: true, translation: [0, 0, 0] },
	] as never);
	const [soap, blank] = context.documents.project.features.filter(({ kind }) => kind === 'extrusion' || kind === 'move').map(({ id }) => id);
	const mill = (operations: object[]) => run('editCam', { expectedVersion: version(), label: 'Mill', operations } as never) as Promise<Value>;
	const round = { face: { type: 'cylinder' } };
	const report = await mill([
		{ op: 'add_tool', as: 'mill', kind: 'flat', diameter: 8 }, { op: 'add_tool', as: 'ball', kind: 'ball', diameter: 6 }, { op: 'add_tool', as: 'small', kind: 'ball', diameter: 3 },
		{ op: 'add_setup', as: 'top', bodies: [soap], stock: { kind: 'box', side: 4, top: 1, bottom: 3 } },
		{ op: 'add_operation', setup: '$top', kind: 'rough', tool: '$mill', stepdown: 2 },
		{ op: 'add_operation', setup: '$top', kind: 'parallel', tool: '$ball', scallop: 0.03, angle: 90 },
		{ op: 'add_operation', setup: '$top', kind: 'waterline', tool: '$ball', scallop: 0.03, faces: round },
		{ op: 'add_operation', as: 'even', setup: '$top', kind: 'parallel', tool: '$small', stepover: 1, rest: { tool: '$ball' } },
	]);
	const [rough, parallel, waterline, even] = report.setups[0].operations;
	assert.deepEqual([rough.heights.bottom.from, rough.leave, parallel.faces, parallel.heights.top, parallel.scallop], ['modelBottom', 0.3, 'all', undefined, 0.03]);
	assert.ok(rough.toolpath.lowest < parallel.toolpath.lowest && waterline.faces.every(({ body }: Value) => body === soap), JSON.stringify(waterline));
	assert.deepEqual([even.scallop, even.stepover, even.rest], [undefined, 1, { tool: report.tools[1].id }]);
	await assert.rejects(mill([{ op: 'edit_operation', id: waterline.id, faces: { face: { body: blank, type: 'cylinder' } } }]), /not on a body that the setup makes/);
	await assert.rejects(mill([{ op: 'edit_operation', id: rough.id, scallop: 1 }]), /scallop/);
	await assert.rejects(mill([{ op: 'edit_operation', id: rough.id, rest: { tool: report.tools[0].id } }]), /No roughing with the earlier tool/);
	const edited = await mill([{ op: 'edit_operation', id: even.id, scallop: 0.02, rest: null, slope: 30 }, { op: 'edit_operation', id: waterline.id, faces: 'all' }]);
	assert.deepEqual([edited.setups[0].operations[3].scallop, edited.setups[0].operations[3].rest, edited.setups[0].operations[2].faces], [0.02, undefined, 'all']);
	const played = await run('simulate', { setup: report.setups[0].id, tolerance: 0.1 } as never) as unknown as Value;
	assert.deepEqual(played.collisions, []);
});
