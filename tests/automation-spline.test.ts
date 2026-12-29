import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { resolveTimelineEntries } from '../frontend/src/timelineModel';
import { near, refused, setup } from './automationBench';

type Context = ReturnType<typeof setup>;
interface Made { id: number; as?: string; name: string; points: number[][]; length: number; closed: boolean; leastBendRadius?: number; tangents?: { point: number; direction: number[]; length: number }[] }
interface Body { id: number; volume: number; bounds: { min: number[]; max: number[] } }
interface Report { created: Made[]; edited: Made[]; bodies: { added?: Body[]; changed?: Body[] } }

const build = async (context: Context, ...operations: unknown[]) => await context.edit(operations as PartOperation[]) as unknown as Report;
const box = { op: 'add_feature', as: 'block', kind: 'primitive', shape: { type: 'box', length: 40, width: 40, height: 10 } };
const top = { face: { normal: 'Z' } };
const spline = (fields: object) => ({ op: 'add_construction', as: 'route', mode: 'fitSpline', ...fields });
const pipe = { op: 'add_feature', as: 'cable', kind: 'pipe', path: { construction: '$route' }, diameter: 4, operation: 'new' };
const splines = async (context: Context, include = ['construction', 'bodies']) =>
	((await context.run('document', { include })) as { part: { construction: Record<string, unknown>[] } }).part.construction.filter(({ mode }) => mode === 'fitSpline');
const order = ({ documents }: Context) => resolveTimelineEntries(documents.project).map(({ id }) => id);

test('one edit runs a cable from a face through points in space, and it follows the body', async () => {
	const context = setup();
	const { documents, run } = context;
	const { created, bodies } = await build(context, box, spline({ points: [top, [0, 40, 50], [60, 60, 30]], tangents: [{ point: 'first', ...top }] }), pipe);
	const made = created.find(({ as }) => as === 'route')!;
	assert.deepEqual(documents.project.construction.map(({ id, mode, inputs }) => [id, mode, inputs.map(({ kind }) => kind)]), [[made.id, 'fitSpline', ['faceCenter', 'position', 'position']]]);
	assert.deepEqual(made.points, [[0, 0, 10], [0, 40, 50], [60, 60, 30]]);
	assert.equal(order(context).length, 3, 'The points are no steps of the timeline');
	assert.equal(made.closed, false);
	assert.ok(made.leastBendRadius! > 2);
	assert.deepEqual(made.tangents!.map(({ point, direction }) => [point, direction]), [[1, [0, 0, 1]]]);
	const cable = bodies.added!.find(({ volume }) => volume < 10000)!;
	near(cable.volume / (4 * Math.PI * made.length), 1, 1e-3);
	near(cable.bounds.min[2], 10, 1e-3);

	const raised = await build(context, { op: 'edit_feature', id: documents.project.features[0].id, set: { shape: { height: 20 } } });
	near(raised.bodies.changed!.find(({ id }) => id === cable.id)!.bounds.min[2], 20, 1e-3);
	await run('history', { direction: 'undo', steps: 2 });
	assert.deepEqual(documents.project.construction, []);
});

test('a tangent goes the way the spline runs, unless it is said', async () => {
	const context = setup();
	const [, down] = (await build(context, box, spline({ points: [[0, 60, 40], [0, 30, 60], top], tangents: [{ point: 'last', ...top, length: 9 }] }))).created;
	assert.deepEqual(down.tangents, [{ point: 3, direction: [0, 0, -1], length: 9 }]);
	const points = [...down.points.slice(0, 2), top];
	const edit = async (tangent: object) => (await build(context, { op: 'edit_construction', id: down.id, mode: 'fitSpline', points, tangents: [tangent] })).edited[0].tangents![0];
	assert.deepEqual((await edit({ point: 3, ...top, flip: false })).direction, [0, 0, 1]);
	const [x, , z] = (await edit({ point: 3, edge: { near: [20, 0, 10] } })).direction;
	assert.deepEqual([x, z], [0, 0], 'Along the edge');
	const free = await edit({ point: 2, direction: [0, -5, 0] });
	assert.deepEqual([free.point, free.direction], [2, [0, -1, 0]]);
	assert.ok(free.length > 8, `A direction does not set the length of the handle: ${free.length}`);
	assert.equal((await edit({ point: 2, direction: '-Y', length: 3 })).length, 3);
	assert.equal(context.documents.project.construction.length, 1);
});

test('a tangent runs along a curve of a sketch', async () => {
	const { created } = await build(setup(),
		{ op: 'add_sketch', as: 'base', plane: 'XY', geometry: [{ line: { from: [0, 0], to: [30, 0] }, as: 'l' }] },
		spline({ points: [{ sketch: '$base', point: 'l.end' }, [50, 30, 20]], tangents: [{ point: 1, sketch: '$base', curve: 'l' }] }));
	assert.deepEqual(created[1].tangents!.map(({ direction }) => direction), [[1, 0, 0]]);
});

test('an edited spline takes later construction points before it, and nothing made from it', async () => {
	const context = setup();
	const { documents } = context;
	const { created: [first] } = await build(context, spline({ points: [[0, 0, 0], [40, 0, 0]] }), pipe);
	const { created: [later] } = await build(context, { op: 'add_construction', mode: 'spacePoint', point: [40, 40, 0] });
	const [a, b] = first.points;
	const edit = (points: unknown[], closed = false) => build(context, { op: 'edit_construction', id: first.id, mode: 'fitSpline', points, closed });
	const { edited: [changed], bodies } = await edit([a, b, { construction: later.id }, [0, 40, 20]], true);
	assert.equal(changed.closed, true);
	assert.deepEqual(changed.points, [a, b, [40, 40, 0], [0, 40, 20]]);
	near(bodies.changed![0].volume / (4 * Math.PI * changed.length), 1, 2e-3);
	const at = order(context);
	assert.ok(at.indexOf(later.id) < at.indexOf(first.id), at.join());
	assert.equal(documents.project.construction.length, 2);
	const { edited: [pulled] } = await build(context, { op: 'edit_construction', id: later.id, mode: 'spacePoint', point: [60, 60, 0] });
	assert.ok(pulled.id);
	const [shape] = await splines(context);
	assert.ok((shape.length as number) > changed.length + 10, 'It follows a construction point');

	const { created: [on] } = await build(context, { op: 'add_construction', mode: 'planeAlongPath', path: { construction: first.id }, fraction: 0 });
	assert.ok(on.id);
	const [end] = (await build(context, { op: 'add_construction', mode: 'offsetPlane', plane: { construction: on.id }, offset: 5 })).created;
	assert.ok(end.id);
	await refused(context, () => build(context, { op: 'add_construction', mode: 'offsetPlane', plane: { construction: first.id } }), 'invalid_operation', /is a spline/);
	// A point on the pipe hangs on the spline.
	const [stuck] = (await build(context, { op: 'edit_construction', id: first.id, mode: 'fitSpline', points: [a, b] },
		{ op: 'add_construction', mode: 'vertexPoint', point: { face: { near: [40, 0, 0], type: 'plane' } } })).created;
	await refused(context, () => edit([a, { construction: stuck.id }]), 'invalid_operation', /from something that is made from it/);
});

test('some points of a spline move, and the rest stays', async () => {
	const context = setup();
	const { created: [, made] } = await build(context, box, spline({ points: [top, [0, 40, 50], { ...top, offset: [60, 0, 20] }], tangents: [{ point: 'first', ...top, length: 9 }] }), pipe);
	assert.deepEqual(made.points[2], [60, 0, 30], 'An offset is from the place');
	const stored = () => context.documents.project.construction[0];
	const before = structuredClone(stored());
	const move = (move: unknown, more: object = {}) => build(context, { op: 'edit_construction', id: made.id, mode: 'fitSpline', move, ...more });
	const { edited: [now], bodies } = await move([{ point: 2, to: [0, 60, 50] }, { point: 'last', to: { ...top, offset: [60, 0, 40] } }]);
	assert.deepEqual(now.points, [[0, 0, 10], [0, 60, 50], [60, 0, 50]]);
	assert.deepEqual([stored().inputs[0], stored().tangents, stored().values], [before.inputs[0], before.tangents, before.values]);
	assert.equal(bodies.changed!.length, 1);
	const kept = JSON.stringify(context.documents.project);
	const wrong: [unknown, RegExp, object?][] = [
		[[], /move is a list/], [[{ point: 2 }], /"to"/], [[{ point: 4, to: [0, 0, 0] }], /from 1 to 3/], [[{ point: 2, to: [0, 0, 0], at: 1 }], /has no "at"/],
		[[{ point: 1, to: [0, 0, 0] }, { point: 'first', to: [0, 0, 1] }], /same point twice/], [[{ point: 2, to: [0, 0, 0] }], /with move, has no "closed"/, { closed: true }],
		[[{ point: 2, to: { ...top, offset: 5 } }], /offset is \[x, y, z\]/], [[{ point: 2, to: [0, 0, 10] }], /same place/],
	];
	for (const [entries, message, more] of wrong) await refused(context, () => move(entries, more), 'invalid_operation', message);
	await refused(context, () => build(context, { op: 'add_construction', mode: 'fitSpline', move: [{ point: 1, to: [0, 0, 0] }] }), 'invalid_operation', /edit_construction of a spline/);
	assert.equal(JSON.stringify(context.documents.project), kept);
});

test('the document tells how long a spline is and how it bends', async () => {
	const context = setup();
	const { created: [, made] } = await build(context, box, spline({ points: [top, [0, 40, 50], [60, 60, 30]] }));
	const [entry] = await splines(context);
	assert.deepEqual([entry.id, entry.length, entry.leastBendRadius, entry.closed], [made.id, made.length, made.leastBendRadius, false]);
	assert.equal('length' in (await splines(context, ['construction'])).at(-1)!, false, 'Nothing is built for it');
	context.documents.project.construction[0].inputs = [{ kind: 'sketchPoint', id: 99, sample: 'gone' }];
	assert.match(String((await splines(context)).at(-1)!.problem), /no place/);
});

test('what gives no spline is refused, and says why', async () => {
	const context = setup();
	const { created: [block] } = await build(context, box, { op: 'add_construction', mode: 'offsetPlane', plane: 'XY', offset: 5 });
	const before = JSON.stringify(context.documents.project);
	const points = [top, [0, 0, 50], [60, 60, 30]];
	const wrong: [object, RegExp][] = [
		[{}, /needs points/], [{ points: [top] }, /2 to 256/], [{ points: points.slice(0, 2), closed: true }, /3 to 256 for a closed/],
		[{ points: [[0, 0, 0], [0, 0, 0]] }, /same place/], [{ points: [...points, 'X'] }, /points\[3\] is/],
		[{ points, closed: 'yes' }, /closed is true or false/], [{ points, tangent: [] }, /has no "tangent"/],
		[{ points, tangents: [{ point: 0, ...top }] }, /from 1 to 3/], [{ points, tangents: [{ point: 'first' }] }, /takes one of these/],
		[{ points, tangents: [{ point: 1, ...top, direction: 'Z' }] }, /takes one of these/],
		[{ points, tangents: [{ point: 1, ...top }, { point: 'first', direction: 'Z' }] }, /two for the same point/],
		[{ points, tangents: [{ point: 1, ...top, length: 0 }] }, /above zero/], [{ points, tangents: [{ point: 1, ...top, align: 'along' }] }, /normal or tangent/],
		[{ points, tangents: [{ point: 1, direction: 'Z', flip: true }] }, /no flip/], [{ points, tangents: [{ point: 1, direction: 'Z', align: 'normal' }] }, /align is for a face/],
		[{ points, tangents: [{ point: 1, ...top, align: 'tangent' }] }, /point 1 gives no direction: the spline runs square/],
	];
	for (const [fields, message] of wrong) await refused(context, () => build(context, spline(fields)), 'invalid_operation', message);
	await refused(context, () => build(context, { ...pipe, path: { construction: context.documents.project.construction[0].id } }), 'invalid_operation', /path takes a spline, and .* is a plane/);
	await refused(context, () => build(context, spline({ points }), { op: 'add_feature', kind: 'surface_loft', profiles: [{ construction: '$route' }, { body: block.id, near: [0, 0, 0] }] }), 'invalid_operation', /Splines of the construction are paths/);
	assert.equal(JSON.stringify(context.documents.project), before);
});

test('ends and centers of sketch curves are places for points and holes', async () => {
	const context = setup();
	const sketch = { op: 'add_sketch', as: 'base', plane: { axis: 'XY', offset: 10 }, geometry: [{ line: { from: [0, 0], to: [12, 0] }, as: 'l' }, { circle: { center: [5, 9], radius: 2 }, as: 'c' }, { point: [-7, 7], as: 'p' }] };
	const at = (point: string) => ({ op: 'add_construction', mode: 'vertexPoint', point: { sketch: '$base', point } });
	const { created } = await build(context, box, sketch, ...['l.start', 'l.end', 'c.center', 'p'].map(at)) as unknown as { created: { point?: number[] }[] };
	assert.deepEqual(created.slice(2).map(({ point }) => point), [[0, 0, 10], [12, 0, 10], [5, 9, 10], [-7, 7, 10]]);
	const { bodies } = await build(setup(), box, { ...sketch, plane: top }, { op: 'add_feature', kind: 'hole', points: { sketch: '$base', points: ['c.center', 'p'] }, diameter: 4 });
	near(bodies.added![0].volume, 16000 - 2 * Math.PI * 4 * 10, 0.01);
});

test('the cable of the skill builds', async () => {
	const [, , example] = [...readFileSync('skills/mircad/SKILL.md', 'utf8').matchAll(/```json\n([\s\S]*?)```/g)].map(([, code]) => JSON.parse(code) as unknown[]);
	const { created, bodies } = await build(setup(), ...example);
	const route = created.find(({ as }) => as === 'route')!;
	assert.deepEqual(route.tangents!.map(({ direction }) => direction), [[1, 0, 0]]);
	near(bodies.added!.find(({ id }) => id === created.at(-1)!.id)!.volume / (4 * Math.PI * route.length), 1, 1e-3);
});
