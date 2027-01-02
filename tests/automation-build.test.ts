import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { type Model } from '../web/pkg/mircad_kernel.js';
import { describeOperations, guideKinds } from '../frontend/src/automation/operationGuide';
import { operationKinds } from '../frontend/src/automation/featureInputs';
import { ModelReplay, rebuildPart } from '../frontend/src/modelReplay';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { near, refused, setup } from './automationBench';

type Item = Record<string, never> & { id: number; names: Record<string, string>; regions: { region: number; area: number; at: [number, number] }[]; chosen: Record<string, { count: number; list: string[] }> };
type Body = { id: number; volume: number; faces: number; bounds: { min: number[]; max: number[] } };
interface Report { applied: boolean; version: string; created: Item[]; edited: Item[]; bodies: { added?: Body[]; changed?: Body[]; removed?: { id: number }[] } }

const build = async (context: ReturnType<typeof setup>, operations: unknown[], options?: object) => await context.edit(operations as PartOperation[], options) as unknown as Report;
const box = { op: 'add_feature', as: 'block', kind: 'primitive', shape: { type: 'box', length: 60, width: 40, height: 10 } };

/** The plate of the plan: 60 by 40, 10 thick, with a hole and four round corners. */
const plate = [
	{ op: 'set_parameter', name: 'width', expression: '60' },
	{
		op: 'add_sketch', as: 'base', plane: 'XY',
		geometry: [{ rect: { from: [0, 0], to: [60, 40] }, as: 'r' }, { circle: { center: [30, 20], radius: 6 }, as: 'hole' }],
		constraints: [{ distance: ['r.bottom.start', 'r.bottom.end'], expression: 'width' }],
	},
	{ op: 'add_feature', as: 'plate', kind: 'extrusion', profile: { sketch: '$base', at: [5, 5] }, depth: 10, operation: 'new' },
	{ op: 'add_feature', kind: 'fillet', radius: 5, edges: { body: '$plate', parallelTo: 'Z' } },
];
const plateVolume = (width: number) => (width * 40 - Math.PI * 36 - (4 - Math.PI) * 25) * 10;

test('one edit makes a part from an empty document, and its parameter drives it', async () => {
	const context = setup();
	const { documents, run } = context;
	const report = await build(context, plate, { label: 'Plate with a hole' });
	assert.equal(report.applied, true);
	const [sketch, extrusion, fillet] = report.created;
	assert.deepEqual([sketch.as, sketch.kind, extrusion.as, extrusion.kind, fillet.kind], ['base', 'sketch', 'plate', 'extrusion', 'fillet']);
	assert.equal(fillet.chosen.edges.count, 4);
	near(report.bodies.added![0].volume, plateVolume(60), 0.01);
	assert.deepEqual(documents.history.labels, ['Plate with a hole']);

	const wider = await build(context, [{ op: 'set_parameter', name: 'width', expression: 80 }]);
	near(wider.bodies.changed![0].volume, plateVolume(80), 0.01);

	await run('history', { direction: 'undo', steps: 2 });
	assert.deepEqual([documents.project.sketches, documents.project.features, documents.project.parameters], [[], [], []]);
});

test('edges parallel to an axis are the straight ones, and round ones have to be asked for', async () => {
	const chosen = async (edges: object) => (await build(setup(), [...plate.slice(0, 3), { op: 'add_feature', kind: 'fillet', radius: 1, edges: { body: '$plate', ...edges } }])).created[2].chosen.edges.count;
	assert.equal(await chosen({ parallelTo: 'Z' }), 4);
	assert.equal(await chosen({ parallelTo: 'Z', radius: 6 }), 2);
	assert.equal(await chosen({ parallelTo: 'Z', type: 'circle' }), 2);
	assert.equal(await chosen({ face: { body: '$plate', normal: 'Z' } }), 5);
});

for (const kind of guideKinds) {
	test(`the example of ${kind} builds`, async () => {
		const { kinds } = describeOperations([kind]) as { kinds: Record<string, { example: unknown[]; fields: object }> };
		const context = setup();
		const report = await build(context, kinds[kind].example);
		assert.equal(report.applied, true);
		if (kind !== 'sketch') {
			assert.ok(report.created.some(entry => entry.kind as string === kind));
			assert.ok(report.bodies.added!.length);
		}
		// Reading back what was made gives fields that change nothing.
		const made = report.created.at(-1)!;
		await context.run('document', { items: [made.id] });
	});
}

test('the examples make what they say', async () => {
	const example = async (kind: string) => {
		const { kinds } = describeOperations([kind]) as { kinds: Record<string, { example: unknown[] }> };
		return (await build(setup(), kinds[kind].example)).bodies.added!;
	};
	const round = (diameter: number) => Math.PI * diameter ** 2 / 4;
	const total = (bodies: Body[]) => bodies.reduce((sum, { volume }) => sum + volume, 0);
	near(total(await example('extrusion')), (2400 - round(12)) * 10 - 400, 0.01);
	near(total(await example('revolution')), Math.PI * (400 * 5 + 64 * 25), 0.01);
	near(total(await example('primitive')), 24000 + round(16) * 20, 0.01);
	near(total(await example('hole')), 24000 - round(5) * 10 - 2 * (round(4) * 6 + (round(8) - round(4)) * 2), 0.01);
	near(total(await example('fillet')), 24000 - (4 - Math.PI) * 250, 0.01);
	near(total(await example('shell')), 60 * 40 * 20 - 56 * 36 * 18, 0.01);
	near(total(await example('mirror')), 24000 - 2 * round(6) * 10, 0.01);
	near(total(await example('rectangular_pattern')), 24000 - 6 * round(5) * 10, 0.01);
	near(total(await example('circular_pattern')), round(60) * 8 - 6 * round(5) * 8, 0.01);
	const moved = await example('move');
	assert.equal(moved.length, 2);
	near(total(moved), 16000, 0.01);
	const posts = await example('path_pattern');
	near(total(posts), 4 * round(4) * 10, 0.01);
	near(total(await example('loft')), 28000, 0.01);
	near(total(await example('scale')), 24000 * 1.5 ** 3, 0.01);
	near(total(await example('split_body')), 24000, 0.01);
	near(total(await example('pull')), 26000, 0.01);
	near(total(await example('boundary_fill')), 18000, 0.01);
	near(total(await example('thicken')), 1600, 0.01);
	const thread = total(await example('thread'));
	assert.ok(thread > 1300 && thread < 1500, String(thread));
});

test('the example of a short timeline builds, and its parameters drive the pattern', async () => {
	const { design } = describeOperations() as { design: { example: unknown[] } };
	const context = setup();
	const volume = (lugs: number, pitch: number) => 60 * 8 * lugs * pitch + lugs * ((20 * 32 - 25 * Math.PI) * 8 - 9 * Math.PI * 8);
	const report = await build(context, design.example);
	assert.equal(report.bodies.added!.length, 1);
	near(report.bodies.added![0].volume, volume(3, 30), 0.01);
	const more = await build(context, [{ op: 'set_parameter', name: 'lugs', expression: 5 }, { op: 'set_parameter', name: 'pitch', expression: 25 }]);
	near(more.bodies.changed![0].volume, volume(5, 25), 0.01);
});

test('descriptions name what they do not have', () => {
	assert.deepEqual(Object.keys((describeOperations() as { kinds: object }).kinds), ['sketch', 'construction', 'reference', 'assembly', 'sheet_metal', 'milling', ...operationKinds]);
	assert.throws(() => describeOperations(['weld']), /no description of "weld"/);
});

test('mistakes are refused with what to do about them', async () => {
	const context = setup();
	const wrong = (operations: unknown[], message: RegExp) => refused(context, () => build(context, operations), 'invalid_operation', message);
	await wrong([box, { op: 'add_feature', kind: 'fillet', radius: 1, edges: { body: '$plate' } }], /Operation 2 \(add_feature fillet\).*\$plate.*Names: \$block/);
	await wrong([box, { op: 'add_feature', kind: 'fillet', radius: 1, edges: { body: '$block', type: 'circle' } }], /no edge fits this filter/);
	await wrong([box, { op: 'add_feature', kind: 'fillet', radius: 1, edges: {} }], /edges is empty/);
	await wrong([box, { op: 'add_feature', kind: 'fillet', edges: { body: '$block' } }], /fillet needs radius/);
	await wrong([box, { op: 'add_feature', kind: 'fillet', radius: 1, edges: { body: '$block' }, smooth: true }], /no use for smooth.*It takes: edges, radius/);
	await wrong([box, { op: 'add_feature', kind: 'fillet', radius: 1, edges: { body: '$block', paralel: 'Z' } }], /has no "paralel"/);
	await wrong([{ op: 'add_feature', kind: 'weld' }], /no weld to add.*extrusion/);
	await wrong([box, { ...box }], /\$block already/);
	await wrong([{ op: 'add_feature', kind: 'hole', face: { normal: 'Z' }, at: [0, 0, 0], diameter: 2 }], /no face fits/);
	await wrong(plate.slice(0, 2).concat([{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$base', at: [90, 5] }, depth: 1 } as never]), /has the point \[90, 5\] in it.*"approxArea"/);
	await wrong(plate.slice(0, 2).concat([{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$base' }, depth: 1 } as never]), /2 closed areas/);
	await wrong([{ op: 'add_sketch', geometry: [{ rect: { from: [0, 0], to: [5, 5] }, as: 'r' }], constraints: [{ distance: 'r.up', expression: 3 }] }], /constraints\[0\]/);
	await refused(context, () => build(context, [{ op: 'add_sketch', shapes: [] }]), 'invalid_request', /no "shapes"/);
	await refused(context, () => build(context, [{ op: 'edit_feature', id: 'plate', set: {} }]), 'invalid_request', /\$name/);
});

test('a sketch on a face keeps the face’s edges, takes points of the part, and follows new parameters in the trial build', async () => {
	const context = setup();
	const face = await build(context, [
		{ op: 'set_parameter', name: 'size', expression: 10 }, box,
		{
			op: 'add_sketch', as: 'top', plane: { face: { body: '$block', normal: 'Z' } },
			geometry: [{ rect: { center: [10, 5, 10], width: 'size', height: 6 }, as: 'pad' }],
		},
		{ op: 'add_feature', as: 'boss', kind: 'extrusion', profile: { sketch: '$top', at: [10, 5, 10] }, depth: 3, operation: 'join' },
	]);
	const [block, top, boss] = face.created;
	assert.equal(top.regions.length, 2);
	assert.deepEqual((top.plane as { normal: number[] }).normal, [0, 0, 1]);
	const solid = face.bodies.added![0];
	assert.equal(solid.id, block.id);
	near(solid.volume, 24000 + 10 * 6 * 3, 0.01);
	near(solid.bounds.max[2], 13);
	// The trial build has to take the size of the edit, not of the open document.
	const wider = await build(context, [{ op: 'set_parameter', name: 'size', expression: 14 }], { dryRun: true });
	near(wider.bodies.changed![0].volume, 24000 + 14 * 6 * 3, 0.01);
	const cut = await build(context, [{ op: 'edit_feature', id: boss.id, set: { operation: 'cut' } }]);
	near(cut.bodies.changed![0].volume, 24000 - 180, 0.01);
	const deeper = await build(context, [{ op: 'edit_feature', id: boss.id, set: { depth: 'size / 2' } }]);
	near(deeper.bodies.changed![0].volume, 24000 - 300, 0.01);
	const added = await build(context, [{ op: 'add_feature', kind: 'extrusion', profile: { sketch: top.id, at: [10, 5, 10] }, depth: 'size - 3', operation: 'cut' }]);
	near(added.bodies.changed![0].volume, 24000 - 420, 0.01);
});

test('a sketch goes on from what get_document shows of it', async () => {
	const context = setup();
	const { created: [sketch] } = await build(context, plate);
	const read = async () => ((await context.run('document', { items: [sketch.id], include: [] })) as { part: { items: [{ data: Record<string, { id: string; type: string; value: number; expression?: string }[]> }] } }).part.items[0].data;
	const before = await read();
	assert.deepEqual(before.curves.map(({ type }) => type).sort(), ['circle', 'line', 'line', 'line', 'line']);
	const [width] = before.dimensions;
	assert.deepEqual([width.value, width.expression], [60, 'width']);
	const circle = before.curves.find(({ type }) => type === 'circle')!;
	const report = await build(context, [
		{ op: 'edit_sketch', id: sketch.id, dimensions: [{ id: width.id, expression: 'width + 10' }], constraints: [{ diameter: circle.id, expression: 20, as: 'bore' }] },
	]);
	assert.equal(report.edited[0].id, sketch.id);
	assert.ok(report.edited[0].names.bore);
	near(report.bodies.changed![0].volume, (70 * 40 - Math.PI * 100 - (4 - Math.PI) * 25) * 10, 0.01);
	assert.equal((await read()).dimensions.length, 2);
	await refused(context, () => build(context, [{ op: 'edit_sketch', id: sketch.id }]), 'invalid_operation', /Nothing to change/);
	await refused(context, () => build(context, [{ op: 'edit_sketch', id: sketch.id, remove: ['nothing'] }]), 'invalid_operation', /no nothing in the sketch/);
	// The sketch without its rectangle leaves the extrusion with nothing to extrude.
	const lines = (await read()).curves.filter(({ type }) => type === 'line').map(({ id }) => id);
	await refused(context, () => build(context, [{ op: 'edit_sketch', id: sketch.id, remove: lines }]), 'build_failed');
});

test('a model that goes on from the last one is the same as one built from the start', async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const box = { kind: 'primitive', id: 1, support: null, point: [0, 0, 0], plane: { axis: 'XY', offset: 0 }, shape: { type: 'box', length: 60, width: 40, height: 10 }, operation: 'new', target: null };
	const pin = { ...box, id: 2, point: [30, 0, 0], shape: { type: 'cylinder', diameter: 20, height: 30 }, operation: 'join', target: 1 };
	const missing = { ...pin, id: 3, target: 9 };
	const steps = [box, pin, missing].map(step => JSON.stringify(step));
	const read = (part: Model, failure?: string) => [failure, part.bodies(undefined), Array.from(part.body_ids())].map(String);
	const replay = new ModelReplay();
	const fresh = (count: number) => new ModelReplay().run(steps.slice(0, count), read);
	for (const count of [1, 2, 2, 3]) assert.deepEqual(replay.run(steps.slice(0, count), read), fresh(count));
	assert.equal(replay.reach(steps), undefined, 'What failed is not gone on from');
	assert.deepEqual(replay.run(steps.slice(0, 2), read), fresh(2));
	assert.equal(replay.reach(steps), 2);
	assert.deepEqual(replay.run(steps.slice(0, 1), read), fresh(1));
	replay.clear();
	assert.equal(replay.reach(steps), undefined);

	// A model built elsewhere is gone on from when it goes further, and only the rest is built.
	const built = (count: number) => ({ part: rebuildPart(steps.slice(0, count)), steps: steps.slice(0, count) });
	const other = { part: rebuildPart([steps[1]]), steps: [steps[1]] };
	assert.equal(replay.adopt(other, steps), false, 'It does not begin these steps');
	other.part.free();
	assert.equal(replay.adopt(built(1), steps), true);
	const counts: number[] = [];
	assert.deepEqual(replay.run(steps.slice(0, 2), read, count => counts.push(count)), fresh(2));
	assert.deepEqual(counts, [2]);
	const shorter = built(1);
	assert.equal(replay.adopt(shorter, steps), false, 'Its own goes further');
	shorter.part.free();
	assert.equal(replay.reach(steps), 2);
	replay.clear();
});

test('patterns leave out the copies named in skip', async () => {
	const bodies = async (kind: string, input: object) => (await build(setup(), [box, { op: 'add_feature', kind, bodies: ['$block'], ...input }])).bodies.added!.map(({ bounds: { min } }) => min.slice(0, 2));
	const grid = { axis1: 'X', quantity1: 3, spacing1: 100, axis2: 'Y', quantity2: 2, spacing2: 50 };
	assert.deepEqual(await bodies('rectangular_pattern', { ...grid, skip: [[1, 0], [2, 1]] }), [[-30, -20], [-30, 30], [70, 30], [170, -20]]);
	assert.deepEqual(await bodies('rectangular_pattern', { axis1: 'X', quantity1: 4, spacing1: 100, skip: [2] }), [[-30, -20], [70, -20], [270, -20]]);
	assert.equal((await bodies('circular_pattern', { axis: { through: [100, 0, 0], direction: 'Z' }, quantity: 6, skip: [1, 5] })).length, 4);
	await assert.rejects(bodies('rectangular_pattern', { ...grid, skip: [0] }), /The original is \[0, 0\] and stays/);
});

test('edit_feature takes the fields of describe_operations', async () => {
	const context = setup();
	const { created: [, fillet] } = await build(context, [box, { op: 'add_feature', kind: 'fillet', radius: 5, edges: { body: '$block', parallelTo: 'Z' } }]);
	const report = await build(context, [{ op: 'edit_feature', id: fillet.id, set: { radius: 3, edges: { near: [30, 20, 5], parallelTo: 'Z' } } }]);
	assert.equal(report.edited[0].chosen.edges.count, 1);
	near(report.bodies.changed![0].volume, 24000 - (4 - Math.PI) * 9 / 4 * 10, 0.01);
});

test('text for a size holds it, with a parameter or without', async () => {
	const context = setup();
	const report = await build(context, [
		{ op: 'set_parameter', name: 'bore', expression: 30 },
		{
			op: 'add_sketch', as: 'ring',
			geometry: [
				{ circle: { center: [0, 0], diameter: '80' }, as: 'outer' }, { circle: { center: [0, 0], diameter: 'bore' }, as: 'inner' },
				{ circle: { center: ['5 * 12', '0'], radius: '2 * 2' }, as: 'pin' },
			],
		},
	]);
	const [{ id }] = report.created;
	// Zero across is only a place: the pin can still leave the axis.
	assert.equal((report.created[0] as { degreesOfFreedom?: number }).degreesOfFreedom, 1);
	const written = JSON.stringify(await context.run('document', { include: [], items: [id] }));
	assert.match(written, /"expression":"bore"/);
	assert.match(written, /"expression":"2 \* 2"/);
	assert.doesNotMatch(written, /"expression":"80"/);
});

test('a threaded end is beveled by a revolved cut, and a hole stays on a face that moves', async () => {
	const [bolt] = (await build(setup(), [
		{ op: 'add_feature', as: 'bolt', kind: 'primitive', shape: { type: 'cylinder', diameter: 12, height: 25 } },
		{ op: 'add_feature', kind: 'thread', faces: { body: '$bolt', type: 'cylinder' }, size: 'M12', start: [0, 0, 25] },
		{ op: 'add_sketch', as: 'bevel', plane: 'XZ', geometry: [{ polyline: { points: [[4.9, 25.1], [6.1, 25.1], [6.1, 23.9]], closed: true } }] },
		{ op: 'add_feature', kind: 'revolution', profile: { sketch: '$bevel' }, axis: 'Z', operation: 'cut', target: '$bolt' },
	])).bodies.added!;
	assert.ok(bolt.volume > 2200 && bolt.volume < 2400);
	const context = setup();
	await build(context, [
		{ op: 'set_parameter', name: 't', expression: 8 },
		{ op: 'add_feature', as: 'block', kind: 'primitive', shape: { type: 'box', length: 40, width: 40, height: 't' } },
		{ op: 'add_feature', kind: 'hole', face: { body: '$block', normal: 'Z' }, at: [5, 5, 8], diameter: 6, depth: 4 },
	]);
	const { bodies: { changed } } = await build(context, [{ op: 'set_parameter', name: 't', expression: 12 }]) as unknown as { bodies: { changed: Body[] } };
	near(changed[0].volume, 1600 * 12 - Math.PI * 36, 0.01);
});

test('new items go in at the marker, which moves after them', async () => {
	const context = setup();
	const { created: [first, second] } = await build(context, [box, { op: 'add_feature', kind: 'fillet', radius: 2, edges: { body: '$block', parallelTo: 'Z' } }]);
	context.state.marker = first.id;
	const report = await build(context, [{ op: 'add_feature', kind: 'hole', face: { normal: 'Z' }, at: [0, 0, 10], diameter: 10 }]);
	const hole = report.created[0].id;
	assert.equal(context.state.marker, hole);
	assert.deepEqual(context.documents.project.features.map(({ id }) => id), [first.id, hole, second.id]);
});

test('expressions, planes and axes stand where they are said to', async () => {
	const context = setup();
	const { bodies: { added } } = await build(context, [
		{ op: 'set_parameter', name: 'h', expression: 12 },
		{ op: 'add_feature', kind: 'primitive', shape: { type: 'cylinder', diameter: 'h / 2', height: 'h' }, plane: 'XZ', at: [10, 'h', 30] },
		{ op: 'add_feature', kind: 'primitive', shape: { type: 'box', length: 2, width: 4, height: 6 }, plane: 'YZ', at: [100, 0, 0] },
		{ op: 'add_sketch', as: 'wall', plane: { axis: 'XZ', offset: 50 }, geometry: [{ circle: { center: [0, 20], diameter: 'h' } }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$wall' }, depth: 5 },
		{ op: 'add_sketch', as: 'tilted', plane: { origin: [200, 0, 0], normal: [1, 0, 1] }, geometry: [{ polygon: { center: [0, 0], radius: 5, sides: 6 } }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$tilted' }, depth: 2 },
	]);
	const [pin, block, disc, hex] = added!;
	[7, 12, 27].forEach((value, axis) => near(pin.bounds.min[axis], value, 0.05));
	[13, 24, 33].forEach((value, axis) => near(pin.bounds.max[axis], value, 0.05));
	near(block.bounds.min[0], 100);
	near(block.bounds.max[0], 106);
	near(disc.volume, Math.PI * 36 * 5, 0.01);
	near((disc.bounds.min[2] + disc.bounds.max[2]) / 2, 20, 0.05);
	near(disc.bounds.max[1] - disc.bounds.min[1], 5);
	near(hex.volume, 6 * Math.sqrt(3) / 4 * 25 * 2, 0.01);
});

test('construction items are made, changed and used by what comes after', async () => {
	const context = setup();
	const { documents } = context;
	const report = await build(context, [
		box, { op: 'add_construction', as: 'top', mode: 'offsetPlane', plane: 'XY', offset: 25, name: 'Top' },
		{ op: 'add_sketch', as: 'ring', plane: { construction: '$top' }, geometry: [{ circle: { center: [0, 0], radius: 4 }, as: 'c' }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$ring' }, depth: 5, operation: 'new' },
		{ op: 'add_construction', as: 'cut', mode: 'offsetPlane', plane: 'XY', offset: 4 }, { op: 'add_feature', kind: 'split_body', bodies: ['$block'], tool: { construction: '$cut' } },
	]);
	near(report.bodies.added!.find(({ faces }) => faces === 3)!.bounds.min[2], 25);
	const [item, cut] = documents.project.construction;
	assert.equal(item.name, 'Top');
	const moved = await build(context, [{ op: 'edit_construction', id: cut.id, mode: 'offsetPlane', plane: 'XY', offset: 7 }, { op: 'edit_construction', id: item.id, mode: 'offsetPlane', plane: 'XY', offset: 40 }]);
	assert.deepEqual(moved.bodies.changed!.map(({ volume }) => volume).sort((a, b) => a - b), [7200, 16800], 'Split Body follows its plane, and the sketch keeps its own');
	await refused(context, () => build(context, [{ op: 'add_construction', mode: 'offsetPlane', offset: 5 }]), 'invalid_operation', /needs plane/);
	await refused(context, () => build(context, [{ op: 'add_construction', mode: 'nearby' }]), 'invalid_operation', /mode is one of/);
});

test('materials come from the document, from the built-in ones, or are new', async () => {
	const context = setup();
	const { documents, run } = context;
	await build(context, [box, { ...box, as: 'second', at: [100, 0, 0] }, { op: 'set_material', bodies: ['$block'], material: { name: 'Oak', color: '#c8a165', density: 0.7 } }]);
	await build(context, [{ op: 'set_material', bodies: [2], material: 'oak' }]);
	assert.equal(documents.project.materials!.length, 1, 'the one of this name is taken again');
	const materials = async () => ((await run('document', { include: ['bodies'] })) as { part: { bodies: { material?: string }[] } }).part.bodies.map(({ material }) => material);
	assert.deepEqual(await materials(), ['Oak', 'Oak']);
	await build(context, [{ op: 'set_material', bodies: [2], material: null }]);
	assert.deepEqual(await materials(), ['Oak', undefined]);
	await refused(context, () => build(context, [{ op: 'set_material', bodies: [1], material: 'unobtainium' }]), 'invalid_operation', /unobtainium/);
	await refused(context, () => build(context, [{ op: 'set_material', bodies: [9], material: 'aluminum' }]), 'invalid_operation', /9/);
});

test('the marker is moved for an operation to go in earlier', async () => {
	const context = setup();
	const { documents, state } = context;
	await build(context, [box, { op: 'add_feature', kind: 'shell', target: '$block', faces: [{ normal: 'Z' }], thickness: 2 }]);
	const report = await build(context, [{ op: 'set_marker', after: 1 }, { op: 'add_feature', kind: 'fillet', edges: { body: 1, parallelTo: 'Z' }, radius: 4 }, { op: 'set_marker', after: 'end' }]);
	assert.equal(report.applied, true);
	assert.deepEqual(documents.project.features.map(({ kind }) => kind), ['primitive', 'fillet', 'shell']);
	assert.equal(state.marker, undefined);
	await build(context, [{ op: 'set_marker', after: null }]);
	assert.equal(state.marker, null);
	await refused(context, () => build(context, [{ op: 'set_marker', after: 77 }]), 'invalid_operation', /77/);
});
