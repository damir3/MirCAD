import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { AssemblyEdit, AssemblyOperation, DocumentOperation, PartOperation } from '../frontend/src/automation/protocol';
import { assemblyGuide } from '../frontend/src/automation/assemblyEdit';
import { describeOperations } from '../frontend/src/automation/operationGuide';
import { near, refused, setup, type Setup } from './automationBench';

type Answer = Record<string, never>;
const parts = ({ run, version }: Setup, operations: DocumentOperation[], label = 'Parts') =>
	run('editDocument', { expectedVersion: version(), label, operations }) as Promise<Answer>;
const assemble = ({ run, version }: Setup, operations: AssemblyOperation[], options: Partial<AssemblyEdit> = {}) =>
	run('editAssembly', { expectedVersion: version(), label: 'Assemble', operations, ...options }) as Promise<Answer>;
const check = ({ run }: Setup, request: object) => run('check', request) as Promise<Answer>;
const positions = ({ documents }: Setup) => documents.assembly!.occurrences.map(({ pose }) => pose.position.map(value => Math.round(value * 1e4) / 1e4 || 0));
const box = (length: number, width: number, height: number, extra: object = {}): PartOperation => ({ op: 'add_feature', kind: 'primitive', shape: { type: 'box', length, width, height }, ...extra });
const rod = (diameter: number, height: number, extra: object = {}): PartOperation => ({ op: 'add_feature', kind: 'primitive', shape: { type: 'cylinder', diameter, height }, ...extra });

/** A plate with a hole ⌀10 in the middle, and a pin that fits it. */
async function plateAndPin(): Promise<Setup> {
	const bench = setup();
	await bench.edit([box(40, 40, 10, { as: 'plate' }), { op: 'add_feature', kind: 'hole', face: { body: '$plate', normal: 'Z' }, at: [0, 0, 10], diameter: 10 } as PartOperation]);
	await parts(bench, [{ op: 'add_part', as: 'pin', name: 'Pin' }, { op: 'activate_part', id: '$pin' }]);
	await bench.edit([rod(10, 30)]);
	return bench;
}

test('parts are added, copied, named, opened and deleted as one step', async () => {
	const bench = setup();
	const { documents } = bench;
	const made = await parts(bench, [
		{ op: 'rename_part', id: 1, name: 'Base' }, { op: 'add_part', as: 'lid', name: 'Lid' }, { op: 'duplicate_part', id: 1, as: 'copy' }, { op: 'activate_part', id: '$lid' },
	]);
	assert.deepEqual(made.parts, [{ id: 1, name: 'Base' }, { id: 3, name: documents.parts[1].name }, { id: 2, name: 'Lid', active: true }]);
	assert.equal(documents.history.peek('undo')?.label, 'Parts');
	await bench.edit([box(10, 10, 10)]);
	assert.equal(documents.parts.find(({ id }) => id === 1)!.project.features.length, 0, 'only the active part changes');

	const before = bench.version();
	await parts(bench, [{ op: 'activate_part', id: 1 }]);
	assert.equal(documents.activePartId, 1);
	assert.equal(bench.version(), before, 'opening a part is no change of the document');

	await parts(bench, [{ op: 'activate_part', id: 2 }, { op: 'delete_part', id: 2 }]);
	assert.deepEqual(documents.parts.map(({ id }) => id), [1, 3]);
	await bench.run('history', { direction: 'undo' });
	assert.deepEqual(documents.parts.map(({ id }) => id), [1, 3, 2]);
	assert.equal(documents.parts.find(({ id }) => id === 2)!.project.features.length, 1, 'with what was built in it');
	await bench.run('history', { direction: 'undo', steps: 2 });
	assert.deepEqual(documents.parts.map(({ id }) => id), [1]);
});

test('mistakes with parts are refused', async () => {
	const bench = setup();
	await refused(bench, () => parts(bench, [{ op: 'delete_part', id: 1 }]), 'invalid_operation', /at least one part/);
	await refused(bench, () => parts(bench, [{ op: 'add_part', as: 'a' }, { op: 'activate_part', id: '$b' }]), 'invalid_operation', /Operation 2 .*Names: \$a/);
	await refused(bench, () => parts(bench, [{ op: 'rename_part', id: 7, name: 'x' }]), 'invalid_operation', /no part 7/);
	await refused(bench, () => parts(bench, [{ op: 'rename_part', id: 1 } as never]), 'invalid_request', /name/);
	await refused(bench, () => parts(bench, [{ op: 'add_part', color: 'red' } as never]), 'invalid_request', /no "color"/);
	await refused(bench, () => bench.run('editDocument', { expectedVersion: 'old', label: 'x', operations: [{ op: 'add_part' }] }), 'version_conflict');
	bench.state.busy = 'A dialog is open.';
	await refused(bench, () => parts(bench, [{ op: 'add_part' }]), 'busy', /dialog/);
	bench.state.busy = undefined;
	await assemble(bench, [{ op: 'add_component', part: 1 }]);
	await parts(bench, [{ op: 'add_part' }]);
	await refused(bench, () => parts(bench, [{ op: 'delete_part', id: 1 }]), 'invalid_operation', /cascade/);
	const deleted = await parts(bench, [{ op: 'delete_part', id: 1, cascade: true }]);
	assert.equal((deleted.deleted as { components: number[] }[])[0].components.length, 1);
	assert.equal(bench.documents.assembly!.occurrences.length, 0);
});

test('a hinged box is made from an empty document', async () => {
	const bench = setup();
	const { documents } = bench;
	await parts(bench, [{ op: 'rename_part', id: 1, name: 'Box' }, { op: 'add_part', name: 'Lid', as: 'lid' }, { op: 'add_part', name: 'Hinge', as: 'hinge' }]);
	const volume = (answer: Answer) => (answer.bodies as { volume: { after: number } | number }[]);
	await bench.edit([
		box(80, 50, 30, { as: 'box' }),
		{ op: 'add_feature', kind: 'shell', target: '$box', faces: [{ normal: 'Z' }], thickness: 2 } as PartOperation,
		{ op: 'rename', kind: 'body', id: '$box', name: 'Box' },
		{ op: 'set_material', bodies: ['$box'], material: { name: 'Box', color: '#c8a165' } },
	]);
	await parts(bench, [{ op: 'activate_part', id: 2 }]);
	assert.ok(volume(await bench.edit([
		box(80, 50, 4, { as: 'lid', at: [0, -28, 0] }),
		rod(8, 4, { at: [0, -47, 4], operation: 'join', target: '$lid' }),
		{ op: 'set_material', bodies: ['$lid'], material: { name: 'Lid', color: '#a07c48' } },
	])));
	await parts(bench, [{ op: 'activate_part', id: 3 }]);
	await bench.edit([
		rod(6, 16, { as: 'barrel', plane: 'YZ', at: [-8, 0, 0] }),
		box(16, 1.5, 12, { at: [0, -2.25, -12], operation: 'join', target: '$barrel' }),
		{ op: 'set_material', bodies: ['$barrel'], material: { name: 'Hinge', color: '#9aa3ad' } },
	]);
	const made = await assemble(bench, [
		{ op: 'add_component', as: 'box', part: 1 },
		{ op: 'add_component', as: 'left', part: 3, position: [-25, 28, 30] },
		{ op: 'add_component', as: 'right', part: 3, position: [25, 28, 30] },
		{ op: 'add_component', as: 'lid', part: 2, position: [0, 28, 30] },
		{ op: 'add_joint', type: 'rigid', asBuilt: true, child: { component: '$left' }, parent: { component: '$box' }, name: 'Left hinge' },
		{ op: 'add_joint', type: 'rigid', asBuilt: true, child: { component: '$right' }, parent: { component: '$box' }, name: 'Right hinge' },
		{ op: 'add_joint', as: 'turn', type: 'revolute', axis: 'x', asBuilt: true, child: { component: '$lid' }, parent: { component: '$left' }, name: 'Lid hinge', limits: { rx: { min: -110, max: 0, rest: 0 } } },
	]);
	assert.equal(made.notHeld, undefined, 'everything is held by the box');
	assert.deepEqual(positions(bench), [[0, 0, 0], [-25, 28, 30], [25, 28, 30], [0, 28, 30]]);
	const joint = documents.assembly!.joints[2];
	const open = async (rx: number) => assemble(bench, [{ op: 'edit_joint', id: joint.id, values: { rx } }]);
	assert.equal((await check(bench, { kind: 'interference', assembly: true })).clear, true, 'the lid closes');

	const opened = await open(-90);
	assert.deepEqual((opened.moved as { name: string; angles: number[] }[]).map(({ angles }) => angles), [[-90, 0, 0]]);
	const { faces } = await bench.run('findGeometry', { kind: 'face', component: documents.assembly!.occurrences[3].id, type: 'cylinder' }) as { faces: { center: number[] }[] };
	near(faces[0].center[1], 28 + 6, 1);
	near(faces[0].center[2], 30 + 47, 1);
	await refused(bench, () => open(-120), 'invalid_operation', /limits are -110 to 0/);

	const { assembly } = await bench.run('document', { include: ['assembly'] }) as { assembly: { joints: { name: string }[]; components: { name: string }[] } };
	assert.deepEqual(assembly.joints.map(({ name }) => name), ['Left hinge', 'Right hinge', 'Lid hinge']);
	await bench.run('history', { direction: 'undo' });
	assert.equal(documents.assembly!.joints[2].values.rx ?? 0, 0);
});

test('a joint puts a pin into a hole, by faces found with filters', async () => {
	const bench = await plateAndPin();
	const place = { edge: { type: 'circle', near: [0, 0, 10] }, at: 'center' };
	const made = await assemble(bench, [
		{ op: 'add_component', as: 'plate', part: 1 }, { op: 'add_component', as: 'pin', part: 2, position: [100, 0, 0], rotation: [0, 90, 0] },
		{ op: 'add_joint', as: 'fit', type: 'cylindrical', child: { component: '$pin', place: { face: { normal: '-Z' } } }, parent: { component: '$plate', place }, offset: [0, 0, -10], values: { rz: 45 }, limits: { tz: { min: -5, max: 5 } } },
	]);
	const [, pin, fit] = made.created as { at: number[]; position: number[]; child: { at: number[]; z: number[] }; parent: { at: number[]; z: number[] }; values: object }[];
	near(fit.parent.at[2], 10);
	near(Math.abs(fit.parent.z[2]), 1);
	near(Math.abs(pin.position[2]) % 10, 0);
	near(fit.child.z[2], -fit.parent.z[2]);
	assert.deepEqual(fit.values, { rz: 45, tz: 0 });
	const moved = await assemble(bench, [{ op: 'edit_joint', id: 3, values: { tz: 5 }, flip: true }]);
	assert.equal((moved.edited as unknown[]).length, 1);
	assert.deepEqual((await check(bench, { kind: 'interference', assembly: true })).interferences, [], 'the pin fits the hole');
	const larger = await bench.edit([{ op: 'edit_feature', id: 1, set: { shape: { diameter: 12 } } }]);
	assert.ok(larger.applied);
	const hit = await check(bench, { kind: 'interference', assembly: true });
	assert.equal(hit.clear, false);
	assert.equal((hit.interferences as unknown[]).length, 1);
});

test('a joint on straight edges tells which way it turns', async () => {
	const context = setup();
	await context.edit([box(100, 60, 10)]);
	const part = context.documents.activePartId;
	const side = (component: string, z: number) => ({ component, place: { edge: { type: 'line', parallelTo: 'X', near: [0, -30, z] } } });
	const hinge = async (axis: string) => {
		const { created } = await context.run('editAssembly', {
			expectedVersion: context.version(), label: 'Hinge', dryRun: true,
			operations: [
				{ op: 'add_component', as: 'case', part }, { op: 'add_component', as: 'lid', part },
				{ op: 'add_joint', type: 'revolute', axis, child: side('$lid', 0), parent: side('$case', 10), flip: true, values: { [`r${axis}`]: 60 } },
			],
		}) as { created: { kind: string; axis?: number[]; position?: number[] }[] };
		return { axis: created.at(-1)!.axis!, lid: created[1].position! };
	};
	const { axis, lid } = await hinge('x');
	assert.deepEqual(axis.map(Math.abs), [1, 0, 0]);
	// Counterclockwise about X lifts what is on the far side of the edge.
	near(lid[2] - 10, 30 * Math.sin(axis[0] * Math.PI / 3), 1e-3);
	assert.equal((await hinge('z')).axis[0], 0);
});

test('expressions, links and groups follow, and the rest is refused with a reason', async () => {
	const bench = setup();
	const { documents } = bench;
	await bench.edit([{ op: 'set_parameter', name: 'angle', expression: 40 }, box(10, 10, 10)]);
	await assemble(bench, [
		{ op: 'add_component', as: 'a', part: 1, name: 'Base' }, { op: 'add_component', as: 'b', part: 1 }, { op: 'add_component', as: 'c', part: 1 }, { op: 'add_component', as: 'd', part: 1, position: [0, 0, 90] },
		{ op: 'add_joint', as: 'one', type: 'revolute', child: { component: '$b' }, parent: { component: '$a', place: [30, 0, 0] }, values: { rz: 'angle' } },
		{ op: 'add_joint', as: 'two', type: 'revolute', child: { component: '$c' }, parent: { component: '$a', place: [60, 0, 0] } },
		{ op: 'add_motion_link', driver: { joint: '$one' }, driven: { joint: '$two' }, ratio: -0.5 },
		{ op: 'add_rigid_group', components: ['$c', '$d'] },
	]);
	const [one, two] = documents.assembly!.joints;
	near(one.values.rz, 40);
	const report = await bench.run('document', { include: ['assembly'] }) as { assembly: { joints: { values: { rz: number } }[]; components: { angles: number[] }[] } };
	assert.deepEqual(report.assembly.joints.map(({ values }) => values.rz), [40, -20], 'the value that the link gives');
	near(Math.abs(report.assembly.components[2].angles[2]), 20);
	near(positions(bench)[1][0], 30);
	const [a, b] = documents.assembly!.occurrences;
	const wrong = (operation: AssemblyOperation, message: RegExp, code = 'invalid_operation') => refused(bench, () => assemble(bench, [operation]), code, message);
	await wrong({ op: 'edit_joint', id: two.id, values: { rz: 5 } }, /Set the value of its driver/);
	await wrong({ op: 'edit_joint', id: one.id, values: { tx: 5 } }, /moves in rz, not in tx/);
	await wrong({ op: 'edit_component', id: b.id, position: [0, 0, 0] }, /no position of its own/);
	await wrong({ op: 'delete', id: a.id }, /cascade/);
	await wrong({ op: 'add_joint', type: 'rigid', child: { component: a.id }, parent: { component: a.id } }, /two different/);
	await wrong({ op: 'add_joint', type: 'rigid', child: { component: a.id, place: { face: { type: 'cylinder' } } }, parent: { component: b.id } }, /./);
	await wrong({ op: 'add_motion_link', driver: { joint: two.id }, driven: { joint: one.id } }, /circle/);
	await wrong({ op: 'add_component', part: 9 }, /no part 9/);
	await wrong({ op: 'edit_joint', id: one.id, values: { rz: 'missing + 1' } }, /./);
	await wrong({ op: 'add_joint', type: 'hinge' } as never, /one of rigid/, 'invalid_request');
	await wrong({ op: 'add_joint', type: 'rigid', child: { component: b.id, place: [0, 0, 0] }, parent: { component: a.id } }, /do not fit|close|conflict/i, 'build_failed');

	const before = bench.version();
	const tried = await assemble(bench, [{ op: 'edit_joint', id: one.id, values: { rz: 10 } }], { dryRun: true });
	assert.deepEqual([tried.applied, bench.version()], [false, before]);
	const gone = await assemble(bench, [{ op: 'delete', id: one.id, cascade: true }]);
	assert.equal((gone.deleted as unknown[]).length, 2);
	assert.deepEqual([documents.assembly!.joints.length, documents.assembly!.motionLinks.length], [1, 0]);
});

test('the example of the assembly guide works', async () => {
	const { kinds } = describeOperations(['assembly']) as { kinds: Record<string, { example: unknown }> };
	assert.equal(kinds.assembly.example, assemblyGuide.example);
	const bench = setup();
	await bench.edit([box(40, 40, 4, { as: 'base' }), rod(10, 20, { operation: 'join', target: '$base' })]);
	await parts(bench, [{ op: 'add_part', as: 'arm' }, { op: 'activate_part', id: '$arm' }]);
	await bench.edit([box(60, 20, 5, { as: 'arm' }), { op: 'add_feature', kind: 'hole', face: { body: '$arm', normal: 'Z' }, at: [0, 0, 5], diameter: 10 } as PartOperation]);
	await assemble(bench, assemblyGuide.example);
	near(bench.documents.assembly!.joints[0].values.rz, 30);
	assert.equal((await check(bench, { kind: 'interference', assembly: true })).clear, true, 'the arm turns on the pin, above the base');
	assert.ok(positions(bench)[1][2] > 4);
});

test('bodies of a part are checked for overlaps, and their edges for how smooth they are', async () => {
	const bench = setup();
	await bench.edit([box(20, 20, 20), box(20, 20, 20, { at: [15, 0, 0] }), box(20, 20, 20, { at: [35, 0, 0] }), box(5, 5, 5, { at: [0, 0, 80] })]);
	const found = await check(bench, { kind: 'interference' });
	assert.deepEqual(found.checked, { bodies: 4 });
	assert.deepEqual((found.interferences as { a: { body: number }; b: { body: number }; volume: number }[]).map(({ a, b, volume }) => [a.body, b.body, Math.round(volume)]), [[1, 2, 2000]]);
	assert.equal((await check(bench, { kind: 'interference', bodies: [1, 4] })).clear, true);
	const seams = await check(bench, { kind: 'seams', bodies: [1] });
	assert.deepEqual([seams.total, seams.counts], [12, { gap: 0, sharp: 12, tangent: 0, smooth: 0 }]);
	await bench.edit([{ op: 'add_feature', kind: 'fillet', edges: { body: 1, parallelTo: 'Z', near: [-10, -10, 10] }, radius: 3 } as PartOperation]);
	const { counts, seams: list } = await check(bench, { kind: 'seams', bodies: [1], limit: 200 }) as unknown as { counts: Record<string, number>; seams: { grade: string; angle: number; edges: { body: number; edge: unknown }[] }[] };
	assert.ok(counts.tangent > 0 && counts.sharp > 0, JSON.stringify(counts));
	assert.equal(list[0].grade, 'sharp');
	near(list[0].angle, 90);
	const { edges } = list.at(-1)!;
	assert.equal(edges[0].body, 1);

	await refused(bench, () => check(bench, { kind: 'interference', bodies: [1] }), 'invalid_request', /not two solids/);
	await refused(bench, () => check(bench, { kind: 'interference', bodies: [1, 99] }), 'not_found', /no body 99/);
	await refused(bench, () => check(bench, { kind: 'seams', assembly: true }), 'invalid_request', /has no "assembly"/);
	await refused(bench, () => check(bench, { kind: 'interference', assembly: true }), 'invalid_request', /not two components/);
	await refused(bench, () => check(bench, { kind: 'interference', part: 1, components: [1, 2] }), 'invalid_request', /not both/);
});

interface Place { type: string; approxArea?: number; center: number[]; bounds?: { min: number[]; max: number[] }; faces: { part?: number; component?: number; body: number; face: object }[] }
const touching = (answer: Answer) => answer.touching as { a: { body: number }; b: { body: number }; at?: Place[] }[];

test('bodies that touch are told with the faces and the place', async () => {
	const bench = setup();
	await bench.edit([
		box(20, 20, 20), box(10, 20, 20, { at: [15, 5, 10] }), box(20, 20, 20, { at: [-20, 20, 0] }),
		{ op: 'add_feature', kind: 'primitive', shape: { type: 'sphere', radius: 4 }, at: [0, 0, 24] } as PartOperation,
	]);
	const pairs = touching(await check(bench, { kind: 'interference' }));
	assert.deepEqual(pairs.map(({ a, b }) => [a.body, b.body]).sort(), [[1, 2], [1, 3], [1, 4]]);
	const at = (body: number) => pairs.find(({ b }) => b.body === body)!.at!;

	const [side, ...others] = at(2);
	assert.equal(others.length, 0, 'only the faces that lie on each other');
	assert.equal(side.type, 'plane');
	near(side.approxArea, 15 * 10);
	assert.deepEqual(side.center, [10, 2.5, 15]);
	assert.deepEqual([side.bounds!.min, side.bounds!.max], [[10, -5, 10], [10, 10, 20]]);
	assert.deepEqual(side.faces.map(({ part, body }) => [part, body]), [[1, 1], [1, 2]]);
	const measured = await bench.run('measure', { targets: side.faces }) as { items: { area: number }[]; between: { minimumDistance: { value: number } } };
	assert.deepEqual(measured.items.map(({ area }) => Math.round(area)), [400, 400], 'measure takes the faces as they are');
	near(measured.between.minimumDistance.value, 0);

	assert.equal(at(3)[0].type, 'line or point');
	near(at(3)[0].center[0], -10);
	near(at(3)[0].center[1], 10);
	assert.equal(at(4)[0].type, 'line or point');
	at(4)[0].center.forEach((value, axis) => near(value, [0, 0, 20][axis], 1e-2));
});

test('a pin touches its hole all around, also where a joint has turned it', async () => {
	const bench = await plateAndPin();
	await assemble(bench, [
		{ op: 'add_component', as: 'plate', part: 1, rotation: [30, 0, 0], position: [5, 6, 7] }, { op: 'add_component', as: 'pin', part: 2 },
		{ op: 'add_joint', type: 'revolute', child: { component: '$pin' }, parent: { component: '$plate' }, flip: true, values: { rz: 33 } },
	]);
	const [pair, ...others] = touching(await check(bench, { kind: 'interference', assembly: true }));
	assert.equal(others.length, 0);
	const [bore] = pair.at!;
	assert.equal(bore.type, 'cylinder');
	near(bore.approxArea, Math.PI * 10 * 10, 0.01);
	// Half way along the hole: 5 mm up its tilted axis.
	[5, 6 - 5 * Math.sin(Math.PI / 6), 7 + 5 * Math.cos(Math.PI / 6)].forEach((value, axis) => near(bore.center[axis], value));
	assert.deepEqual(bore.faces.map(({ component }) => component), bench.documents.assembly!.occurrences.map(({ id }) => id));
});

test('joints are tried in other positions, and the document stays as it is', async () => {
	const bench = setup();
	await bench.edit([box(60, 60, 5, { as: 'base' }), box(4, 4, 30, { at: [0, 20, 5], operation: 'join', target: '$base' })]);
	await parts(bench, [{ op: 'add_part', as: 'arm', name: 'Arm' }, { op: 'activate_part', id: '$arm' }]);
	await bench.edit([box(25, 4, 4, { at: [12.5, 0, 6] })]);
	const made = await assemble(bench, [
		{ op: 'add_component', as: 'base', part: 1 }, { op: 'add_component', as: 'arm', part: 2 },
		{ op: 'add_joint', type: 'revolute', child: { component: '$arm' }, parent: { component: '$base' }, flip: true, limits: { rz: { min: 0, max: 180 } }, values: { rz: 10 } },
	]);
	const joint = (made.created as { id: number }[])[2].id;
	const before = JSON.stringify([bench.documents.assembly, bench.version(), bench.documents.history.labels]);
	const at = (rz: number) => [{ joint, values: { rz } }];
	const tried = await check(bench, { kind: 'interference', positions: [at(0), at(90), at(180)] });
	const list = tried.positions as { joints: object; clear: boolean; interferences: { volume: number }[]; touching?: { at?: object }[] }[];
	assert.deepEqual([tried.clear, list.map(({ clear }) => clear)], [false, [true, false, true]]);
	assert.deepEqual(list[1].joints, at(90));
	near(list[1].interferences[0].volume, 4 * 4 * 4, 1e-2);
	assert.equal(tried.inEveryPosition, undefined);
	assert.equal((await check(bench, { kind: 'interference', assembly: true })).clear, true, 'as it stands');
	assert.equal(JSON.stringify([bench.documents.assembly, bench.version(), bench.documents.history.labels]), before);

	// A block that is always in the way, and one that always touches, are told once.
	await parts(bench, [{ op: 'add_part', as: 'block' }, { op: 'activate_part', id: '$block' }]);
	await bench.edit([box(8, 8, 8)]);
	await assemble(bench, [{ op: 'add_component', part: 3, position: [-25, -25, 0], grounded: true }, { op: 'add_component', part: 3, position: [25, -25, 5], grounded: true }]);
	const crowded = await check(bench, { kind: 'interference', positions: [at(0), at(90), at(180)] });
	const same = crowded.inEveryPosition as { interferences: { volume: number }[]; touching: unknown[] };
	assert.deepEqual(same.interferences.map(({ volume }) => Math.round(volume)), [8 * 8 * 5]);
	assert.equal(same.touching.length, 1);
	const others = crowded.positions as { clear: boolean; interferences: unknown[]; touching?: unknown[] }[];
	assert.deepEqual(others.map(({ clear, interferences, touching }) => [clear, interferences.length, touching]), [[false, 0, undefined], [false, 1, undefined], [false, 0, undefined]]);
	assert.deepEqual((crowded.positions as { interferencesInEveryPosition?: number }[]).map(entry => entry.interferencesInEveryPosition), [1, 1, 1]);

	await refused(bench, () => check(bench, { kind: 'interference', positions: [at(0), at(200)] }), 'invalid_request', /Position 2: rz is 200, and its limits are 0 to 180/);
	await refused(bench, () => check(bench, { kind: 'interference', positions: [[{ joint: 99, values: { rz: 1 } }]] }), 'invalid_request', /Position 1: There is no joint 99/);
	await refused(bench, () => check(bench, { kind: 'interference', positions: [[{ joint, values: { tx: 1 } }]] }), 'invalid_request', /moves in rz, not in tx/);
	await refused(bench, () => check(bench, { kind: 'interference', positions: [[{ joint, values: {} }]] }), 'invalid_request', /positions is a list/);
	await refused(bench, () => check(bench, { kind: 'interference', positions: Array.from({ length: 21 }, () => at(1)) }), 'invalid_request', /up to 20/);
	await refused(bench, () => check(bench, { kind: 'interference', part: 1, positions: [at(0)] }), 'invalid_request', /not both/);
});

test('a loop of joints closes in the positions it can reach, and the others are told', async () => {
	const bench = setup();
	await bench.run('openFile', { name: 'four-bar.mircad', data: readFileSync('tests/assets/four-bar.mircad').toString('base64'), use: 'document' });
	const joint = (name: string) => bench.documents.assembly!.joints.find(entry => entry.name === name)!.id;
	const [drive, rocker] = [joint('Drive'), joint('Rocker pivot')];
	const pins = [{ joint: drive, values: { rz: 150 } }];
	const answer = await check(bench, { kind: 'interference', positions: [pins, [{ joint: rocker, values: { rz: 180 } }], [...pins, { joint: rocker, values: { rz: 65 } }]] });
	const [reached, far, both] = answer.positions as { clear: boolean; interferences?: unknown[]; notReached?: { id: number; problem: string }[] }[];
	assert.equal(answer.clear, false);
	assert.deepEqual([reached.clear, reached.notReached, reached.interferences], [true, undefined, []]);
	for (const missed of [far, both]) {
		assert.equal(missed.clear, false);
		assert.ok(missed.notReached!.length, 'the joints that do not get there');
		assert.equal(missed.interferences, undefined);
	}

	// The same as after the edit.
	const spread = (list: AssemblyOperation[]) => assemble(bench, list, { dryRun: true });
	assert.ok((await spread([{ op: 'edit_joint', id: drive, values: { rz: 150 } }])).moved);
	await refused(bench, () => spread([{ op: 'edit_joint', id: rocker, values: { rz: 180 } }]), 'build_failed', /do not fit/);

	// Half a turn from where it stands, where solving in one go gets nowhere.
	const turned = await check(bench, { kind: 'interference', positions: [240, -120, 239.9].map(rz => [{ joint: drive, values: { rz } }]) });
	assert.equal(turned.clear, true, JSON.stringify(turned));
	assert.ok((await spread([{ op: 'edit_joint', id: drive, values: { rz: 240 } }])).moved);
});

test('a linkage that a parameter drives is told as it stands, however far the parameter turns it', async () => {
	const bench = setup();
	await bench.run('openFile', { name: 'four-bar.mircad', data: readFileSync('tests/assets/four-bar.mircad').toString('base64'), use: 'document' });
	const drive = bench.documents.assembly!.joints.find(({ name }) => name === 'Drive')!.id;
	type Told = { id: number; name: string; values: { rz: number } }[];
	const told = async () => ((await bench.run('document', { include: ['assembly'] }) as { assembly: { joints: Told } }).assembly.joints);
	await bench.edit([{ op: 'set_parameter', name: 'turn', expression: 60 }]);
	await assemble(bench, [{ op: 'edit_joint', id: drive, values: { rz: 'turn' } } as AssemblyOperation]);
	for (const angle of [200, 240, -120]) {
		await bench.edit([{ op: 'set_parameter', name: 'turn', expression: angle }]);
		const joints = await told();
		near(joints.find(({ id }) => id === drive)!.values.rz, angle);
		// The coupler, 120 long, spans from the crank's tip to the rocker's.
		const [crank, rocker] = [angle, joints.find(({ name }) => name === 'Rocker pivot')!.values.rz].map(value => value * Math.PI / 180);
		near(Math.hypot(100 + 80 * Math.cos(rocker) - 40 * Math.cos(crank), 80 * Math.sin(rocker) - 40 * Math.sin(crank)), 120, 1e-3);
		const tried = await assemble(bench, [{ op: 'edit_joint', id: drive, values: { rz: angle } } as AssemblyOperation], { dryRun: true });
		assert.equal((tried.moved as unknown[] | undefined)?.length ?? 0, 0, `${angle}: it stands there already`);
		assert.equal((await check(bench, { kind: 'interference', assembly: true })).clear, true);
	}
});

type Step = { id: number; name: string; moves: { components: number[]; translation: number[] }[]; turn?: object };
const exploded = async ({ run }: Setup) => ((await run('document', { include: ['assembly'] }) as { assembly: { explode?: { shown: boolean; factor: number; steps: Step[] } } }).assembly.explode);

test('an exploded view is made, reordered, shown and undone', async () => {
	const bench = setup();
	const { documents } = bench;
	await bench.edit([box(10, 10, 10)]);
	const made = await assemble(bench, [
		{ op: 'add_component', as: 'a', part: 1 }, { op: 'add_component', as: 'b', part: 1, position: [0, 0, 10] }, { op: 'add_component', as: 'c', part: 1, position: [0, 0, 20] },
		{ op: 'add_explode_step', as: 'up', moves: [{ components: ['$b', '$c'], translation: [0, 0, 30] }] },
		{ op: 'add_explode_step', as: 'off', moves: [{ components: ['$c'], translation: [50, 0, 0] }], turn: { pivot: [0, 0, 50], angles: [0, 90, 0] } },
	]);
	const [a, b, c] = documents.assembly!.occurrences.map(({ id }) => id);
	const [up, off] = (made.created as { id: number; kind: string; leaves: { id: number; position: number[]; angles?: number[] }[] }[]).slice(3);
	assert.deepEqual([up.kind, up.leaves.map(({ id, position }) => [id, position])], ['explode_step', [[b, [0, 0, 40]], [c, [0, 0, 50]]]]);
	assert.deepEqual([off.leaves[0].position, off.leaves[0].angles], [[50, 0, 50], [0, 90, 0]], 'on top of the step before');
	assert.deepEqual(made.explode, { shown: false, factor: 1, steps: 2 });
	assert.deepEqual(positions(bench), [[0, 0, 0], [0, 0, 10], [0, 0, 20]], 'the assembly stays together');

	await assemble(bench, [{ op: 'set_explode', shown: true, factor: 0.5 }, { op: 'edit_explode_step', id: off.id, turn: null, after: null }, { op: 'add_explode_step', moves: [{ components: [a], translation: [0, 0, -5] }], after: off.id }]);
	const view = (await exploded(bench))!;
	assert.deepEqual([view.shown, view.factor], [true, 0.5]);
	assert.deepEqual(view.steps.map(({ moves }) => moves), [
		[{ components: [c], translation: [50, 0, 0] }], [{ components: [a], translation: [0, 0, -5] }], [{ components: [b, c], translation: [0, 0, 30] }],
	]);
	assert.equal(view.steps[0].turn, undefined);
	assert.equal(new Set(view.steps.map(({ name }) => name)).size, 3);
	const gone = await assemble(bench, [{ op: 'delete', id: up.id }, { op: 'delete', id: c }]);
	assert.equal((gone.deleted as unknown[]).length, 2);
	assert.deepEqual((await exploded(bench))!.steps.map(({ moves }) => moves[0].components), [[a]], 'a step without components goes');
	await bench.run('history', { direction: 'undo', steps: 2 });
	assert.deepEqual((await exploded(bench))!.steps.map(({ id }) => id), [up.id, off.id]);

	const wrong = (operation: object, message: RegExp, code = 'invalid_operation') => refused(bench, () => assemble(bench, [operation as AssemblyOperation]), code, message);
	await wrong({ op: 'add_explode_step', moves: [{ components: [b], translation: [0, 0, 1] }, { components: [b], translation: [0, 0, 2] }] }, /twice/);
	await wrong({ op: 'add_explode_step', moves: [{ components: [99], translation: [0, 0, 1] }] }, /no component 99/);
	await wrong({ op: 'edit_explode_step', id: b, after: null }, /no explode step/);
	await wrong({ op: 'edit_explode_step', id: up.id, after: up.id }, /after itself/);
	await wrong({ op: 'add_explode_step' }, /needs moves/, 'invalid_request');
	await wrong({ op: 'add_explode_step', moves: [{ components: [b], by: [0, 0, 1] }] }, /moves is/, 'invalid_request');
	await wrong({ op: 'set_explode', factor: 2 }, /from 0 to 1/, 'invalid_request');
	await wrong({ op: 'set_explode' }, /shown or factor/, 'invalid_request');
	await refused(setup(), () => assemble(setup(), [{ op: 'set_explode', shown: true }]), 'invalid_operation', /no exploded view/);
});

test('a rotation turns about X first and Z last, as the guide says', async () => {
	const bench = setup();
	await bench.edit([box(10, 10, 10)]);
	await assemble(bench, [{ op: 'add_component', part: 1, rotation: [90, 0, 90] }]);
	const looking = async (query: object) => {
		const { faces: [{ ref }] } = await bench.run('findGeometry', { kind: 'face', ...query }) as { faces: { ref: { face: object } }[] };
		return ref.face;
	};
	// Up turns about X to -Y, and that about Z to X. The other way round, up would end at -Y.
	assert.deepEqual(await looking({ component: 1, normal: [1, 0, 0] }), await looking({ part: 1, normal: [0, 0, 1] }));
	assert.match(assemblyGuide.components, /about X first, then Y, then Z/);
});

test('a mechanism is moved through its range and compared with formulas', async () => {
	const bench = setup();
	await bench.run('openFile', { name: 'four-bar.mircad', data: readFileSync('tests/assets/four-bar.mircad').toString('base64'), use: 'document' });
	const { documents } = bench;
	const joint = (name: string) => documents.assembly!.joints.find(entry => entry.name === name)!.id;
	const [drive, rocker] = [joint('Drive'), joint('Rocker pivot')];
	const motion = (request: object) => bench.run('tryMotion', request) as Promise<Answer>;
	const before = JSON.stringify([documents.assembly, bench.version(), documents.history.labels]);
	// The coupler, 120 long, spans from the crank's tip to the rocker's.
	const coupler = 'sqrt((100 + 80 * cos(rocker) - 40 * cos(crank))^2 + (80 * sin(rocker) - 40 * sin(crank))^2)';
	const turned = await motion({
		drive: [{ joint: drive, from: 0, to: 360, as: 'crank' }], steps: 72, rows: 5, watch: [{ as: 'rocker', joint: rocker }, { as: 'arm', component: documents.assembly!.occurrences[1].id, at: [10, 0, 0] }],
		expect: [{ value: coupler, equals: '120' }, { value: 'rocker', equals: '0' }],
	});
	assert.deepEqual([turned.positions, turned.reached, turned.ok, turned.notReached], [73, 73, false, undefined]);
	const [length, still] = turned.expect as { ok: boolean; largestError: number; failedPositions?: number; worst: object }[];
	assert.ok(length.ok && length.largestError < 1e-3, JSON.stringify(length));
	assert.ok(!still.ok && still.failedPositions! > 60);
	const rows = turned.rows as { step: number; crank: number; rocker: number; arm: { at: number[] } }[];
	assert.deepEqual(rows.map(({ step, crank }) => [step, crank]), [[0, 0], [18, 90], [36, 180], [54, 270], [72, 360]]);
	near(rows[4].rocker, rows[0].rocker);
	const { rocker: range } = turned.ranges as { rocker: { min: number; max: number } };
	assert.ok(range.max - range.min > 30 && range.max - range.min < 180, JSON.stringify(range));
	assert.ok((turned.joints as { id: number }[]).some(({ id }) => id === rocker));

	const far = await motion({ drive: [{ joint: rocker, to: 180 }], steps: 40, rows: 0 });
	const { first, count } = far.notReached as { first: { step: number; problems: { name: string }[] }; count: number };
	assert.ok(far.ok === false && first.step > 0 && count > 1 && first.problems.length > 0, JSON.stringify(far.notReached));
	assert.equal(far.rows, undefined);
	assert.equal(JSON.stringify([documents.assembly, bench.version(), documents.history.labels]), before);

	const wrong = (request: object, message: RegExp, code = 'invalid_request') => refused(bench, () => motion(request), code, message);
	const ok = [{ joint: drive, to: 90 }];
	await wrong({ drive: [] }, /drive has/);
	await wrong({ drive: [{ joint: 99, to: 1 }] }, /no joint 99/);
	await wrong({ drive: [{ joint: drive, dof: 'tx', to: 1 }] }, /moves in rz/);
	await wrong({ drive: [...ok, ...ok] }, /twice/);
	await wrong({ drive: ok, steps: 1000 }, /steps is/);
	await wrong({ drive: ok, watch: [{ as: 'x', component: 99 }] }, /no component 99/, 'not_found');
	await wrong({ drive: ok, watch: [{ as: 'sin', joint: rocker }] }, /cannot be a name/);
	await wrong({ drive: ok, expect: [{ value: 'nothing', equals: '1' }] }, /at step 0/);
	await refused(setup(), () => setup().run('tryMotion', { drive: ok }), 'not_found', /no joints/);
	const stopped = new AbortController();
	stopped.abort();
	await assert.rejects(bench.run('tryMotion', { drive: ok }, stopped.signal), /Cancelled/);
});

test('a motion stops at the limits of the joints that follow', async () => {
	const bench = setup();
	await bench.run('openFile', { name: 'strut-lid.mircad', data: readFileSync('tests/assets/strut-lid.mircad').toString('base64'), use: 'document' });
	const joint = (name: string) => bench.documents.assembly!.joints.find(entry => entry.name === name)!.id;
	const stroke = { tz: { min: 0, max: 120 } };
	await assemble(bench, [{ op: 'edit_joint', id: joint('Left stroke'), limits: stroke }, { op: 'edit_joint', id: joint('Right stroke'), limits: stroke }, { op: 'edit_joint', id: joint('Lid hinge'), limits: { rx: { min: -100, max: 0 } } }]);
	const answer = await bench.run('tryMotion', {
		drive: [{ joint: joint('Lid hinge'), from: 0, to: -80, as: 'lid' }], steps: 160, watch: [{ as: 'left', joint: joint('Left stroke') }],
		expect: [{ value: 'left', equals: 'sqrt((60 - 180 * cos(lid))^2 + (140 - 180 * sin(lid))^2) - sqrt(120^2 + 140^2)' }],
	}) as Answer;
	assert.equal((answer.expect as { ok: boolean }[])[0].ok, true, JSON.stringify(answer.expect));
	near((answer.notReached as { first: { drive: { lid: number } } }).first.drive.lid, -66, 1);
	assert.equal((answer.cylinders as unknown[]).length, 2);
	await refused(bench, () => bench.run('tryMotion', { drive: [{ joint: joint('Lid hinge'), to: -120 }], steps: 2 }), 'invalid_request', /limits are -100 to 0/);
});

test('the BOM is told when it is asked for', async () => {
	const bench = await plateAndPin();
	await bench.edit([{ op: 'set_material', bodies: [1], material: { name: 'Steel', color: '#888888', density: 8 } }]);
	await assemble(bench, [{ op: 'add_component', part: 1 }, { op: 'add_component', part: 2 }, { op: 'add_component', part: 2 }, { op: 'add_component', as: 'spare', part: 2 }, { op: 'edit_component', id: '$spare', suppressed: true }]);
	const { bom } = await bench.run('document', { include: ['bom'] }) as { bom: { rows: { name: string; quantity: number; mass?: number; volume: number }[]; components: number; totalMass?: number } };
	assert.deepEqual([bom.components, bom.rows.map(({ name, quantity }) => [name, quantity])], [3, [['Part 1', 1], ['Pin', 2]]]);
	near(bom.rows[1].mass, Math.PI * 25 * 30 * 8 / 1000);
	assert.equal(bom.totalMass, undefined, 'the plate has no material');
	await bench.edit([{ op: 'set_material', bodies: [1], material: 'Steel' }], { part: 1 });
	const again = await bench.run('document', { include: ['bom'] }) as { bom: { totalMass: number } };
	near(again.bom.totalMass, ((1600 - Math.PI * 25) * 10 + 2 * Math.PI * 25 * 30) * 8 / 1000);
	assert.equal('bom' in (await bench.run('document', {}) as object), false);
});

test('an edit opens the part it is for', async () => {
	const bench = setup();
	await parts(bench, [{ op: 'add_part', name: 'Second' }]);
	const before = bench.version();
	const made = await bench.edit([box(10, 10, 10)], { part: 2 });
	assert.deepEqual([made.part, bench.documents.activePartId], [{ id: 2, name: 'Second' }, 2]);
	assert.deepEqual(bench.documents.history.labels, ['Edit', 'Parts']);
	await bench.run('history', { direction: 'undo' });
	assert.equal(bench.version(), before);
	await refused(bench, () => bench.edit([box(1, 1, 1)], { part: 7 }), 'not_found', /no part 7/);
	const active = bench.documents.activePartId;
	await refused(bench, () => bench.edit([box(1, 1, 1)], { part: 1, expectedVersion: 'old' }), 'version_conflict');
	assert.equal(bench.documents.activePartId, active);
});
