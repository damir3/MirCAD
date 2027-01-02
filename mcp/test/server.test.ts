import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AgentError, readConnectionCode, type AgentStatus } from '../../frontend/src/automation/protocol';
import { readPairing } from '../src/pairing';
import { FakeTab, launch, pairingFile } from './helpers';

const status: AgentStatus = {
	document: { name: 'Bracket', version: 'tab-3', unsavedChanges: true },
	workspace: 'model',
	parts: [{ id: 1, name: 'Part 1', active: true }],
	activePart: { sketches: 1, features: 2, bodies: 1 },
	build: { state: 'ready', message: '' },
	tabVisible: false,
};

test('a client connects a tab with the link and sees the document', async context => {
	const file = pairingFile(context);
	const { client, call } = await launch(context, ['--pairing', file]);
	const { tools } = await client.listTools();
	assert.deepEqual(tools.map(({ name }) => name).sort(), ['check', 'describe_operations', 'edit_assembly', 'edit_cam', 'edit_document', 'edit_part', 'export_gcode', 'export_model', 'find_geometry', 'get_document', 'get_status', 'measure', 'new_document', 'open_file', 'read_reference', 'save_copy', 'screenshot', 'set_view', 'simulate', 'try_motion', 'undo_redo']);
	assert.deepEqual(tools.filter(({ annotations }) => !annotations?.readOnlyHint).map(({ name }) => name).sort(), ['edit_assembly', 'edit_cam', 'edit_document', 'edit_part', 'export_gcode', 'export_model', 'new_document', 'open_file', 'save_copy', 'set_view', 'undo_redo']);

	const before = await call('get_status');
	assert.equal(before.isError, false);
	assert.equal(before.value.connected, false);
	assert.ok(String(before.value.link).startsWith('https://damir3.github.io/MirCAD/'));
	const code = readConnectionCode(String(before.value.link));
	assert.ok(code);
	assert.deepEqual(readPairing(file), code);
	assert.equal((await call('screenshot')).value.error, 'not_connected');

	const asked: unknown[] = [];
	const tab = await FakeTab.open(code, (command, params) => {
		asked.push([command, params]);
		return command === 'status' ? status : { data: 'iVBORw0KGgo=', width: 640, height: 480 };
	});
	context.after(() => tab.socket.terminate());
	await tab.welcomed();
	assert.deepEqual((await call('get_status')).value, { connected: true, tabs: 1, ...status, folders: [realpathSync(process.cwd())] });
	const { image, value } = await call('screenshot', { view: 'front', maxSize: 640 });
	assert.deepEqual(image, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
	assert.deepEqual(value, { view: 'front', width: 640, height: 480 });
	assert.deepEqual(asked, [['status', undefined], ['screenshot', { view: 'front', fit: false, maxSize: 640 }]]);
});

test('what the reading tools are asked reaches the tab, and references pass unchanged', async context => {
	const file = pairingFile(context);
	const { client, call } = await launch(context, ['--pairing', file]);
	const asked: unknown[] = [];
	const tab = await FakeTab.open(readPairing(file)!, (command, params) => {
		asked.push([command, params]);
		return command === 'screenshot' ? { data: 'iVBORw0KGgo=', width: 1, height: 1 } : { done: command };
	});
	context.after(() => tab.socket.terminate());
	await tab.welcomed();
	const hole = { part: 1, body: 2, face: { feature: 3, role: 'side:0' }, index: 4 };
	const edge = { component: 5, body: 1, edge: { faces: [{ feature: 1, role: 'top' }, { feature: 1, role: 'side' }] } };
	assert.deepEqual((await call('get_document', { include: ['bodies'], items: [4] })).value, { done: 'document' });
	await call('find_geometry', { kind: 'face', type: 'cylinder', side: 'inside', radius: 5 });
	await call('find_geometry', { kind: 'edge', face: hole, radius: { min: 1, max: 2 }, limit: 3 });
	await call('measure', { targets: [{ ...edge, end: 'end' }, { point: [1, 2, 3] }] });
	await call('measure', { targets: [hole] });
	await call('screenshot', { zoom: { at: hole, size: 12 } });
	await call('screenshot', { zoom: { at: [1, 2, 3] } });
	const positions = [[{ joint: 4, values: { rz: 0 } }], [{ joint: 4, values: { rz: 60 } }]];
	await call('check', { kind: 'interference', positions });
	const wrong = await client.callTool({ name: 'check', arguments: { kind: 'interference', positions: [[{ joint: 4, values: { turn: 60 } }]] } });
	assert.equal(wrong.isError, true);
	assert.deepEqual(asked, [
		['document', { include: ['bodies'], items: [4] }],
		['findGeometry', { kind: 'face', type: 'cylinder', side: 'inside', radius: { min: 5, max: 5 }, limit: 20 }],
		['findGeometry', { kind: 'edge', face: hole, radius: { min: 1, max: 2 }, limit: 3 }],
		['measure', { targets: [{ ...edge, end: 'end' }, { point: [1, 2, 3] }] }],
		['measure', { targets: [hole] }],
		['screenshot', { view: 'current', fit: false, maxSize: 1024, zoom: { at: hole, size: 12 } }],
		['screenshot', { view: 'current', fit: false, maxSize: 1024, zoom: { at: [1, 2, 3] } }],
		['check', { kind: 'interference', positions }],
	]);
});

test('an edit reaches the tab as it was given, and its error comes with the details', async context => {
	const file = pairingFile(context);
	const { client, call } = await launch(context, ['--pairing', file]);
	const tab = await FakeTab.open(readPairing(file)!);
	context.after(() => tab.socket.terminate());
	await tab.welcomed();
	const operations = [
		{ op: 'set_parameter', name: 'wall', expression: 'width / 20' }, { op: 'edit_feature', id: 4, set: { depth: 'wall * 2', parameters: { radius: 2 } }, unset: ['name'] },
		{ op: 'suppress', ids: [5] }, { op: 'delete', kind: 'sketch', id: 6, cascade: true },
		{ op: 'add_sketch', as: 'base', plane: { face: { body: 1, normal: 'Z' } }, geometry: [{ rect: { from: [0, 0], to: ['wall', 5] }, as: 'r' }], constraints: [{ distance: 'r.right', expression: 5 }] },
		{ op: 'add_construction', as: 'top', mode: 'offsetPlane', plane: 'XY', offset: 5 }, { op: 'edit_construction', id: '$top', mode: 'offsetPlane', plane: 'XY', offset: 6 }, { op: 'set_material', bodies: [1], material: { name: 'Oak', color: '#c8a165' } }, { op: 'set_marker', after: 'end' },
		{ op: 'add_feature', as: 'rib', kind: 'extrusion', profile: { sketch: '$base' }, depth: 'wall', operation: 'join' }, { op: 'edit_sketch', id: '$base', remove: ['r.top'] },
	];
	const answer = call('edit_part', { expectedVersion: 'tab-3', label: 'Thicker walls', operations });
	await tab.until(() => tab.received.length === 2);
	const [, request] = tab.received;
	assert.ok(request.type === 'request');
	assert.deepEqual([request.command, request.params], ['editPart', { expectedVersion: 'tab-3', label: 'Thicker walls', operations, dryRun: false, allowBroken: false }]);
	tab.send({ type: 'error', id: request.id, code: 'build_failed', message: 'It would not build.', details: { problems: [{ id: 4 }] } });
	assert.deepEqual((await answer).value, { error: 'build_failed', message: 'It would not build.', problems: [{ id: 4 }] });

	const wrong = await client.callTool({ name: 'edit_part', arguments: { expectedVersion: 'tab-3', label: 'x', operations: [{ op: 'explode' }] } }).catch(() => ({ isError: true }));
	assert.equal(wrong.isError, true);
	const unnamed = await client.callTool({ name: 'edit_part', arguments: { expectedVersion: 'tab-3', label: 'x', operations: [{ op: 'edit_sketch', id: 'base' }] } }).catch(() => ({ isError: true }));
	assert.equal(unnamed.isError, true);
	assert.equal(tab.received.length, 2, 'What the schema refuses does not reach the tab');
});

test('edits of the document and the assembly reach the tab as they were given', async context => {
	const file = pairingFile(context);
	const { client, call } = await launch(context, ['--pairing', file]);
	const asked: [string, unknown][] = [];
	const tab = await FakeTab.open(readPairing(file)!, (command, params) => {
		asked.push([command, params]);
		return { applied: true };
	});
	context.after(() => tab.socket.terminate());
	await tab.welcomed();
	const base = { expectedVersion: 'tab-3', label: 'Lid' };
	const parts = { ...base, operations: [{ op: 'add_part', as: 'lid', name: 'Lid' }, { op: 'activate_part', id: '$lid' }, { op: 'delete_part', id: 2, cascade: true }] };
	const assembly = {
		...base, dryRun: true, allowBroken: false,
		operations: [
			{ op: 'add_component', as: 'lid', part: 1, position: [0, 1, 2], rotation: [0, 0, 90] }, { op: 'edit_component', id: 3, hidden: true },
			{
				op: 'add_joint', as: 'turn', type: 'revolute', axis: 'x', child: { component: '$lid', place: { face: { type: 'cylinder', near: [0, 0, 1] } } }, parent: { component: 1, place: [1, 2, 3] },
				offset: [0, 'gap', 0], values: { rx: 'open' }, limits: { rx: { min: -110, max: 0 } },
			},
			{ op: 'edit_joint', id: '$turn', limits: { rx: null }, values: { rx: 5 } }, { op: 'add_motion_link', driver: { joint: '$turn' }, driven: { joint: 7, dof: 'rz' }, ratio: -2 },
			{ op: 'add_explode_step', as: 'up', moves: [{ components: ['$lid'], translation: [0, 0, 50] }], after: null }, { op: 'edit_explode_step', id: '$up', turn: null }, { op: 'set_explode', shown: true, factor: 0.5 },
			{ op: 'add_rigid_group', components: [3, '$lid'] }, { op: 'delete', id: 9, cascade: true },
		],
	};
	for (const [tool, input] of [['edit_document', parts], ['edit_assembly', assembly], ['check', { kind: 'interference', components: [1, 2] }], ['check', { kind: 'seams', tolerances: { angle: 1 }, limit: 5 }]] as const) {
		assert.equal((await call(tool, input)).isError, false, tool);
	}
	const motion = { drive: [{ joint: 4, to: 90, as: 'turn' }], watch: [{ as: 'tip', component: 2, at: [0, 0, 5] }], expect: [{ value: 'tip_z', equals: '5 * cos(turn)' }] };
	assert.equal((await call('try_motion', motion)).isError, false);
	assert.equal((await call('new_document')).isError, false);
	assert.deepEqual(asked.splice(4), [['tryMotion', { ...motion, steps: 20, rows: 11 }], ['newDocument', undefined]]);
	assert.deepEqual(asked, [['editDocument', parts], ['editAssembly', assembly], ['check', { kind: 'interference', components: [1, 2] }], ['check', { kind: 'seams', tolerances: { angle: 1 }, limit: 5 }]]);

	const wrong = [
		['edit_assembly', { op: 'add_joint', type: 'revolute', child: { component: 1 }, parent: { component: 2 }, value: { rz: 1 } }], ['edit_assembly', { op: 'edit_joint', id: 1, values: { angle: 5 } }],
		['edit_document', { op: 'rename_part', id: 1 }], ['edit_part', { op: 'add_sketch', curves: [] }],
	] as const;
	for (const [name, operation] of wrong) {
		const answer = await client.callTool({ name, arguments: { ...base, operations: [operation] } }).catch(() => ({ isError: true }));
		assert.equal(answer.isError, true, `${name} ${operation.op}`);
	}
	assert.equal(asked.length, 4, 'A misspelt field is refused, not dropped');
});

test('an error of the tab reaches the client with its code', async context => {
	const file = pairingFile(context);
	const { call } = await launch(context, ['--pairing', file]);
	const tab = await FakeTab.open(readPairing(file)!);
	context.after(() => tab.socket.terminate());
	await tab.welcomed();
	const answer = call('screenshot');
	await tab.until(() => tab.received.length === 2);
	const [, request] = tab.received;
	const { code, message } = new AgentError('unavailable', 'A sketch is open.');
	tab.send({ type: 'error', id: request.type === 'request' ? request.id : 0, code, message });
	const { isError, value } = await answer;
	assert.equal(isError, true);
	assert.deepEqual(value, { error: 'unavailable', message: 'A sketch is open.' });
});

test('the code survives a restart, and a second server does not take it over', async context => {
	const file = pairingFile(context);
	const first = await launch(context, ['--pairing', file]);
	const { code } = (await first.call('get_status')).value;
	assert.ok(existsSync(file));
	const second = await launch(context, ['--pairing', file]);
	const other = (await second.call('get_status')).value.code;
	assert.notEqual(other, code, 'The port is taken, so the second one has its own');
	await second.client.close();
	await first.client.close();
	const again = await launch(context, ['--pairing', file]);
	assert.equal((await again.call('get_status')).value.code, code);
});

test('files go through the server, in the allowed folders only', async context => {
	const file = pairingFile(context);
	const outside = realpathSync(join(file, '..'));
	const folder = join(outside, 'models');
	mkdirSync(folder);
	writeFileSync(join(folder, 'bracket.step'), 'STEP text');
	writeFileSync(join(outside, 'secret.step'), 'secret');
	const { call } = await launch(context, ['--pairing', file, '--root', folder]);
	assert.equal((await call('open_file', { path: 'bracket.step' })).value.error, 'not_connected');
	const asked: [string, unknown][] = [];
	const tab = await FakeTab.open(readPairing(file)!, (command, params) => {
		asked.push([command, params]);
		return command === 'openFile' ? { opened: true } : { data: Buffer.from([0, 255, 7]).toString('base64'), version: 'tab-4' };
	});
	context.after(() => tab.socket.terminate());
	await tab.welcomed();

	const path = join(folder, 'bracket.step');
	assert.deepEqual((await call('open_file', { path: 'bracket.step', as: 'bodies' })).value, { path, opened: true });
	assert.deepEqual((await call('save_copy', { path: join(folder, 'copy.mircad') })).value, { path: join(folder, 'copy.mircad'), bytes: 3, version: 'tab-4' });
	assert.deepEqual([...readFileSync(join(folder, 'copy.mircad'))], [0, 255, 7]);
	assert.equal((await call('export_model', { path: 'out.3MF', assembly: true, plate: true })).isError, false);
	assert.equal((await call('export_model', { path: 'out.stp', bodies: [4] })).isError, false);
	assert.equal((await call('export_model', { path: 'flat.dxf', item: 9, overwrite: true })).isError, false);
	rmSync(join(folder, 'flat.dxf'));
	writeFileSync(join(folder, 'scan.STL'), 'solid');
	assert.equal((await call('open_file', { path: 'scan.STL', as: 'reference', units: 'inch', maxTriangles: 5000 })).isError, false);
	assert.equal((await call('read_reference', { kind: 'surfaces', reference: 3, radius: 6 })).isError, false);
	assert.deepEqual(asked.splice(5), [
		['openFile', { name: 'scan.STL', data: Buffer.from('solid').toString('base64'), use: 'reference', units: 'inch', maxTriangles: 5000 }],
		['readReference', { kind: 'surfaces', reference: 3, radius: { min: 6, max: 6 } }],
	]);
	rmSync(join(folder, 'scan.STL'));
	assert.deepEqual(asked, [
		['openFile', { name: 'bracket.step', data: Buffer.from('STEP text').toString('base64'), use: 'bodies' }],
		['saveCopy', undefined],
		['exportModel', { format: '3mf', assembly: true, plate: true }],
		['exportModel', { format: 'step', assembly: false, bodies: [4], plate: false }],
		['exportModel', { format: 'dxf', item: 9, assembly: false, plate: false }],
	]);

	// The tab is not asked for what cannot be written.
	const refusals = [
		await call('save_copy', { path: 'copy.mircad' }), await call('save_copy', { path: '../copy.mircad' }), await call('save_copy', { path: 'copy.step' }),
		await call('export_model', { path: 'none/out.stl' }), await call('open_file', { path: join(outside, 'secret.step') }), await call('open_file', { path: 'lost.step' }),
		await call('open_file', { path: 'copy.mircad', as: 'bodies' }), await call('open_file', { path: 'bracket.step', as: 'reference' }), await call('open_file', { path: 'out.3MF' }),
	];
	assert.deepEqual(refusals.map(({ value }) => value.error), ['file_exists', 'not_allowed', 'invalid_request', 'not_found', 'not_allowed', 'not_found', 'invalid_request', 'invalid_request', 'invalid_request']);
	assert.deepEqual(refusals[5].value.filesThere, ['bracket.step', 'copy.mircad', 'out.stp']);
	assert.equal(asked.length, 5);
	assert.equal((await call('save_copy', { path: 'copy.mircad', overwrite: true })).isError, false);
	assert.deepEqual(readdirSync(folder).sort(), ['bracket.step', 'copy.mircad', 'out.3MF', 'out.stp']);
	assert.deepEqual((await call('get_status')).value.folders, [folder]);
});

test('the programs of a milling setup are written together or not at all', async context => {
	const file = pairingFile(context), folder = join(realpathSync(join(file, '..')), 'programs');
	mkdirSync(folder);
	const { client, call } = await launch(context, ['--pairing', file, '--root', folder]);
	const asked: [string, unknown][] = [];
	const encode = (text: string) => Buffer.from(text).toString('base64');
	const tab = await FakeTab.open(readPairing(file)!, (command, params) => {
		asked.push([command, params]);
		if (command === 'simulate') return { clock: '1:00', collisions: [], picture: { data: 'iVBORw0KGgo=', width: 4, height: 3 } };
		return command === 'editCam' ? { applied: true } : { files: [{ name: 'Plate 1.nc', data: encode('G0') }, { name: 'Plate 2.nc', data: encode('G1 X1') }], off: 0 };
	});
	context.after(() => tab.socket.terminate());
	await tab.welcomed();

	const operations = [
		{ op: 'add_tool', as: 'mill', kind: 'flat', diameter: 6 }, { op: 'add_setup', as: 'top', stock: { kind: 'box', side: 5 }, machine: 'grbl' },
		{ op: 'add_operation', setup: '$top', kind: 'contour', tool: '$mill', geometry: 'outline', tabs: { count: 4 } }, { op: 'edit_operation', id: 4, heights: { bottom: -1 } }, { op: 'move', id: 4, after: null },
	];
	assert.deepEqual((await call('edit_cam', { expectedVersion: 'tab-3', label: 'Mill', operations })).value, { applied: true });
	const played = await call('simulate', { at: { operation: 4 }, picture: { view: 'top' } });
	assert.equal(played.image?.data, 'iVBORw0KGgo=');
	assert.deepEqual(played.value, { clock: '1:00', collisions: [] });
	assert.deepEqual(asked.splice(0), [
		['editCam', { expectedVersion: 'tab-3', label: 'Mill', operations, dryRun: false, allowBroken: false }],
		['simulate', { at: { operation: 4 }, tolerance: 0.1, picture: { view: 'top', maxSize: 1024, colors: 'operation', tool: true } }],
	]);
	const wrong = await client.callTool({ name: 'edit_cam', arguments: { expectedVersion: 'tab-3', label: 'x', operations: [{ op: 'add_setup', stok: {} }] } });
	assert.equal(wrong.isError, true);

	writeFileSync(join(folder, 'Plate 2.nc'), 'mine');
	assert.equal((await call('export_gcode')).value.error, 'file_exists');
	assert.deepEqual(readdirSync(folder), ['Plate 2.nc'], 'The first one is not written either');
	assert.equal(readFileSync(join(folder, 'Plate 2.nc'), 'utf8'), 'mine');
	assert.deepEqual((await call('export_gcode', { overwrite: true, setupSheet: true })).value, {
		files: [{ path: join(folder, 'Plate 1.nc'), bytes: 2 }, { path: join(folder, 'Plate 2.nc'), bytes: 5 }], off: 0,
	});
	assert.equal(readFileSync(join(folder, 'Plate 2.nc'), 'utf8'), 'G1 X1');
	assert.deepEqual(asked.splice(0).map(([, params]) => params), [{ setupSheet: false, allowCollisions: false, riskAccepted: false }, { setupSheet: true, allowCollisions: false, riskAccepted: false }]);
	assert.equal((await call('export_gcode', { folder: '..' })).value.error, 'not_allowed');
	assert.equal((await call('export_gcode', { folder: 'none' })).value.error, 'not_found');
	assert.equal(asked.length, 0, 'The tab is not asked for what cannot be written');
});
