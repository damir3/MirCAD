import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { describeOperations } from '../frontend/src/automation/operationGuide';
import type { PartOperation } from '../frontend/src/automation/protocol';
import type { SketchFeature } from '../frontend/src/project';
import { near, refused, setup } from './automationBench';

interface Flat { id: number; name: string; body: number; size: [number, number]; thickness: number; bends: { direction: string; angle: number; radius: number; length: number }[]; warnings?: string[] }
interface Body { id: number; volume: number }
interface Created { id: number; as?: string; kind: string; placed: number; usedPercent: number; leftOver?: { pattern: number; quantity: number; why: string }[] }
interface Report {
	created: Created[]; edited: Created[]; bodies: { added?: Body[]; changed?: Body[]; removed?: object[] }; flatPatterns?: Flat[]; outdatedNests?: { id: number }[]; sheetRule?: Record<string, unknown>;
}

type Bench = ReturnType<typeof setup>;
const build = async (context: Bench, operations: unknown[]) => await context.edit(operations as PartOperation[]) as unknown as Report;

const base = [
	{ op: 'add_sketch', as: 'base', plane: 'XY', geometry: [{ rect: { from: [0, 0], to: [100, 60] } }] },
	{ op: 'add_feature', as: 'plate', kind: 'base_flange', profile: { sketch: '$base' } },
];
const tray = [
	{ op: 'set_parameter', name: 'wall', expression: 2 },
	{ op: 'set_sheet_rule', thickness: 'wall', radius: 2, kFactor: 0.44, gap: 0, corner: 'open' },
	...base,
	{ op: 'add_feature', as: 'walls', kind: 'flange', edges: { face: { body: '$plate', normal: 'Z' } }, length: 25 },
	{ op: 'add_feature', as: 'pattern', kind: 'flat_pattern', face: { body: '$plate', normal: '-Z' } },
];
const trayVolume = 24_378.336;
/** 90 degrees with radius 2 and thickness 2. */
const allowance = Math.PI / 2 * (2 + 0.44 * 2);

const made = async () => {
	const context = setup();
	const report = await build(context, tray);
	const ids = Object.fromEntries(report.created.map(({ as, id }) => [as, id]));
	return { context, report, ids };
};

test('an agent builds a tray, and its flat pattern comes with the answer', async () => {
	const { context, report, ids } = await made();
	assert.deepEqual(report.created.map(({ kind }) => kind), ['sketch', 'base_flange', 'flange', 'flat_pattern']);
	assert.equal(report.bodies.added!.length, 1);
	near(report.bodies.added![0].volume, trayVolume, 0.01);
	assert.deepEqual(report.sheetRule!.expressions, { thickness: 'wall' });

	const [flat] = report.flatPatterns!;
	assert.equal(report.flatPatterns!.length, 1);
	assert.deepEqual([flat.id, flat.thickness, flat.bends.length], [ids.pattern, 2, 4]);
	near(flat.size[0], 100 + 2 * (25 - 4 + allowance - 4), 0.001);
	near(flat.size[1], 60 + 2 * (25 - 4 + allowance - 4), 0.001);

	const document = await context.run('document', {}) as { part: { sheetRule: { thickness: number }; bodies: Body[]; flatPatterns: Flat[]; timeline: { id: number; operation?: string }[] } };
	assert.deepEqual(document.part.flatPatterns, report.flatPatterns);
	assert.deepEqual(document.part.bodies.map(({ id }) => id), [ids.plate]);
	assert.equal(document.part.sheetRule.thickness, 2);
	assert.equal(document.part.timeline.find(({ id }) => id === ids.plate)!.operation, 'base_flange');
});

test('a change of the rule alone changes the whole part', async () => {
	const { context, ids } = await made();
	const thinner = await build(context, [{ op: 'set_parameter', name: 'wall', expression: 1 }]);
	assert.equal(thinner.flatPatterns![0].thickness, 1);
	const softer = await build(context, [{ op: 'set_sheet_rule', thickness: 2, radius: 3, cornerRelief: { shape: 'round' } }]);
	assert.equal(softer.bodies.changed![0].id, ids.plate);
	assert.equal(softer.flatPatterns![0].bends[0].radius, 3);
	assert.equal(softer.sheetRule!.expressions, undefined);
	assert.deepEqual(softer.sheetRule!.cornerRelief, { shape: 'round', size: 2 });
	// Nothing else is told again.
	assert.equal((await build(context, [{ op: 'rename', kind: 'feature', id: ids.walls, name: 'Walls' }])).flatPatterns, undefined);
});

test('one operation can leave the rule and follow it again', async () => {
	const { context, ids } = await made();
	const own = await build(context, [{ op: 'edit_feature', id: ids.walls, set: { radius: 'wall * 2', cornerRelief: { shape: 'square' } } }]);
	assert.equal(own.flatPatterns![0].bends[0].radius, 4);
	const back = await build(context, [{ op: 'edit_feature', id: ids.walls, set: { radius: null, cornerRelief: null } }]);
	near(back.bodies.changed![0].volume, trayVolume, 0.01);

	const plate = setup();
	const { created: [, flange] } = await build(plate, [base[0], { ...base[1], thickness: 3 }]);
	near((await build(plate, [{ op: 'edit_feature', id: flange.id, set: { thickness: null } }])).bodies.changed![0].volume, 12_000, 1e-6);
	near((await build(plate, [{ op: 'edit_feature', id: flange.id, set: { thickness: '1 + 3' } }])).bodies.changed![0].volume, 24_000, 1e-6);
});

test('lines of a contour flange are its outer side, however they are drawn', async () => {
	const points = [[0, 40], [0, 0], [60, 0], [60, 40]];
	const volume = async (points: number[][], flip?: boolean) => {
		const { bodies } = await build(setup(), [
			{ op: 'add_sketch', as: 'side', plane: 'XZ', geometry: [{ polyline: { points } }] },
			{ op: 'add_feature', kind: 'contour_flange', sketch: '$side', length: 50, ...(flip === undefined ? {} : { flip }) },
		]);
		return bodies.added![0].volume;
	};
	near(await volume(points), 13_342.5, 0.1);
	near(await volume([...points].reverse()), 13_342.5, 0.1);
	assert.ok(await volume(points, true) > 13_900);
});

test('a sheet is unfolded, cut across a bend and bent back', async () => {
	const { example } = (describeOperations(['refold']) as unknown as { kinds: Record<string, { example: PartOperation[] }> }).kinds.refold;
	const context = setup();
	const report = await build(context, example);
	assert.equal(report.created.at(-1)!.kind, 'refold');
	const whole = await build(setup(), example.slice(0, 3));
	// The hole is in the bend, which is longer in the middle of the sheet than where it stays as long.
	assert.ok(whole.bodies.added![0].volume - report.bodies.added![0].volume > Math.PI * 25 * 2);
	await refused(context, () => build(context, [{ op: 'add_feature', kind: 'refold' }]), 'invalid_operation', /no unfolded sheet/);
});

test('flat patterns are laid out on a sheet, and an outdated nest is told of', async () => {
	const { context, ids } = await made();
	const first = await build(context, [{ op: 'add_nest', as: 'sheet', parts: [{ pattern: ids.pattern, quantity: 5 }], size: [320, 250] }]);
	const [nest] = first.created;
	assert.equal(nest.kind, 'nest');
	assert.equal(nest.placed + (nest.leftOver?.[0].quantity ?? 0), 5);
	assert.ok(nest.placed >= 4);
	const saved = () => context.documents.project.sketches.find(({ id }) => id === nest.id) as SketchFeature;
	assert.deepEqual(saved().nest!.size, [320, 250]);

	const changed = await build(context, [{ op: 'edit_feature', id: ids.walls, set: { length: 15 } }]);
	assert.deepEqual(changed.outdatedNests!.map(({ id }) => id), [nest.id]);
	await refused(context, () => context.run('exportModel', { format: 'dxf', item: nest.id }), 'invalid_operation', /outdated/);
	const again = await build(context, [{ op: 'edit_nest', id: nest.id }]);
	assert.equal(again.outdatedNests, undefined);
	assert.equal(again.edited[0].placed, 5);

	await refused(context, () => build(context, [{ op: 'edit_nest', id: nest.id, size: [50, 50] }]), 'invalid_operation', /No part fits/);
	await refused(context, () => build(context, [{ op: 'add_nest', parts: [{ pattern: ids.plate }] }]), 'invalid_operation', /no flat pattern/);
	const empty = setup();
	await refused(empty, () => build(empty, [...base, { op: 'add_nest' }]), 'invalid_operation', /Add a flat_pattern first/);
});

test('flat patterns and nests are exported as DXF, and bends as CSV', async () => {
	const { context, ids } = await made();
	const file = async (params: object) => {
		const { data, ...report } = await context.run('exportModel', params) as { data: string } & Record<string, unknown>;
		return { text: Buffer.from(data, 'base64').toString(), report };
	};
	const { text, report } = await file({ format: 'dxf' });
	assert.match(text, /OUTLINE/);
	assert.match(text, /BEND_/);
	assert.equal((report.flatPattern as Flat).id, ids.pattern);
	assert.equal((await file({ format: 'csv' })).text.trim().split('\n').length, 5);

	const { created: [nest] } = await build(context, [{ op: 'add_nest' }]);
	await refused(context, () => context.run('exportModel', { format: 'dxf' }), 'invalid_request', new RegExp(`${ids.pattern} .*${nest.id} `));
	assert.match((await file({ format: 'dxf', item: nest.id })).text, /SHEET/);
	await refused(context, () => context.run('exportModel', { format: 'dxf', bodies: [ids.plate] }), 'invalid_request', /item/);
	await refused(context, () => context.run('exportModel', { format: 'step', item: ids.pattern }), 'invalid_request', /DXF and CSV/);
	const empty = setup();
	await refused(empty, () => empty.run('exportModel', { format: 'dxf' }), 'not_found', /no flat pattern/);
});

test('mistakes in a rule are told, and nothing is changed', async () => {
	const { context } = await made();
	for (const [rule, message] of [
		[{ thickness: 0 }, /thickness/i], [{ corner: 'round' }, /corner is miter/], [{ kFactor: 'nothing' }, /nothing/],
		[{}, /Nothing to change/], [{ bend: 2 }, /bend/], [{ bendRelief: { shape: 'oval' } }, /shape/],
	] as const) await refused(context, () => build(context, [{ op: 'set_sheet_rule', ...rule }]), 'bend' in rule ? 'invalid_request' : 'invalid_operation', message);
});

test('the example enclosure opens, builds and follows its parameters', async () => {
	const context = setup();
	await context.run('openFile', { name: 'sheet-metal-box.mircad', data: readFileSync('tests/assets/sheet-metal-box.mircad').toString('base64'), use: 'document' });
	assert.equal(context.documents.toolset, 'sheet');
	const read = async () => (await context.run('document', {}) as { part: { timeline: { id: number; problem?: string; outdated?: true }[]; bodies: { id: number; bounds: { size: number[] } }[]; flatPatterns: Flat[] } }).part;
	const { timeline, bodies, flatPatterns: [flat] } = await read();
	assert.deepEqual(timeline.filter(({ problem, outdated }) => problem || outdated), []);
	assert.equal(bodies.length, 1);
	assert.equal(flat.bends.length, 8);
	// The hems do not stick out of the walls, which are 35 high.
	near(bodies[0].bounds.size[0], 153);
	near(bodies[0].bounds.size[2], 35);
	// The slot and the holes are there.
	const { items: [{ volume }] } = await context.run('measure', { targets: [{ body: bodies[0].id }] }) as { items: { volume: number }[] };
	near(volume, 38_964.562, 0.01);
	// The solver leaves the sides of this one a little off, which the kernel has to bear.
	const wide = await build(context, [{ op: 'set_parameter', name: 'length', expression: 150 }]);
	near(wide.flatPatterns![0].size[0], flat.size[0] + 30);
	assert.ok(wide.bodies.changed![0].volume > 44_000);
	assert.equal(wide.outdatedNests!.length, 1);
	assert.deepEqual((await read()).timeline.filter(({ problem }) => problem), []);
});

test('the example of the skill makes what it says', async () => {
	const [, example] = [...readFileSync('skills/mircad/SKILL.md', 'utf8').matchAll(/```json\n([\s\S]*?)```/g)].map(([, code]) => JSON.parse(code) as PartOperation[]);
	const { flatPatterns: [flat] = [] } = await build(setup(), example);
	near(flat.size[0], 143.05, 0.01);
	near(flat.size[1], 103.05, 0.01);
	assert.equal(flat.bends.length, 4);
});

test('the example of the sheet metal guide works as a whole', async () => {
	const { example } = (describeOperations(['sheet_metal']) as unknown as { kinds: Record<string, { example: PartOperation[] }> }).kinds.sheet_metal;
	const report = await build(setup(), example);
	assert.equal(report.flatPatterns![0].thickness, 1.5);
	const nest = report.created.at(-1)!;
	assert.deepEqual([nest.kind, nest.placed], ['nest', 4]);
});

test('an operation in the middle of the timeline leaves the others in their order', async () => {
	const { context, ids } = await made();
	const order = () => context.documents.project.timelineOrder;
	const { created: [nest] } = await build(context, [{ op: 'add_nest' }]);
	const before = [...order()!];
	const { created: [hole, cut] } = await build(context, [
		{ op: 'set_marker', after: ids.plate },
		{ op: 'add_sketch', as: 'hole', plane: 'XY', geometry: [{ circle: { center: [50, 30], radius: 5 } }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$hole' }, depth: 5, reverse: true, operation: 'cut' },
		{ op: 'set_marker', after: 'end' },
	]);
	assert.equal(before.at(-1), nest.id);
	assert.deepEqual(order(), before.toSpliced(before.indexOf(ids.plate) + 1, 0, hole.id, cut.id));
});
