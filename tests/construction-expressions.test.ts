import assert from 'node:assert/strict';
import test from 'node:test';
import { computedConstruction, constructionExpressionError, fromOrigin, readConstruction, renamedConstruction, resolveConstruction, type ConstructionDefinition, type ConstructionItem, type ConstructionSources, type OwnPoint } from '../frontend/src/construction';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { renameDocumentParameters } from '../frontend/src/documentInsert';
import { datumFrame } from '../frontend/src/modelInputs';
import type { Point3 } from '../frontend/src/modelProtocol';
import { SplineEdit } from '../frontend/src/splineDraft';
import { parameterGraph, sketchParameterResults } from '../frontend/src/parameters';
import { sumOf } from '../frontend/src/valueExpressions';
import { near, setup } from './automationBench';

const sources = (parameters: Record<string, number>): ConstructionSources => ({
	parameters: new Map(Object.entries(parameters)), datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined,
});
const at = (point: Point3, ...expressions: (string | null)[]): OwnPoint => ({ kind: 'position', point, normal: [0, 0, 1], ...(expressions.length ? { expressions } : {}) });
const spline = (...inputs: OwnPoint[]): ConstructionDefinition => ({ mode: 'fitSpline', inputs, values: [0] });
const reader = (value: unknown) => readConstruction(value, id => id as number);

test('coordinates, offsets and values follow the parameters, also below zero', () => {
	const items: ConstructionItem[] = [
		{ id: 1, name: 'Point', mode: 'spacePoint', inputs: [at([0, 0, 0])], values: [0, 0, 7], expressions: ['-r * cos(180)', '-r', null] },
		{ id: 2, name: 'Plane', mode: 'offsetPlane', inputs: [{ kind: 'datum', axis: 'XY' }], values: [0], expressions: ['r / 2'] },
		{ id: 3, name: 'Spline', ...spline(at([0, 0, 0], null, 'r - 10', null), { ...at([1, 1, 1], '-r', null, null), offset: [0, 5, 0] }) },
	];
	const { item, resolvePoint } = resolveConstruction(items, sources({ r: 10 }));
	assert.deepEqual(item(1)?.geometry, { kind: 'point', point: [10, -10, 7] });
	const plane = item(2)?.geometry;
	assert.ok(plane?.kind === 'plane');
	assert.deepEqual(plane.plane.origin, [0, 0, 5]);
	assert.deepEqual(items[2].inputs.map(input => resolvePoint(input)?.point.toArray()), [[0, 0, 0], [-9, 6, 1]]);
	assert.equal(item(3)?.geometry.kind, 'curve');

	// An expression without a result leaves the item without a place, and says which one it is.
	const lost = resolveConstruction(items, sources({}));
	assert.deepEqual([1, 2, 3].map(id => lost.item(id)), [undefined, undefined, undefined]);
	assert.match(constructionExpressionError(items[2], new Map())!, /^Point 1, Y: .*r/);
	assert.throws(() => computedConstruction(items[0], new Map()), /^Error: X offset: /);
});

test('a file keeps expressions, and wrong ones are refused', () => {
	const items = [
		{ id: 1, name: 'Point', mode: 'spacePoint', inputs: [at([0, 0, 0])], values: [1, 2, 3], expressions: [' r ', null, null] },
		{ id: 2, name: 'Spline', ...spline(at([0, 0, 0], 'r', null, null), { ...at([1, 1, 1], null, 'r', null), plane: { kind: 'datum', axis: 'XY' }, offset: [0, 5, 0] } as OwnPoint) },
	];
	const read = reader(JSON.parse(JSON.stringify(items)));
	assert.deepEqual(read[0].expressions, ['r', null, null]);
	assert.deepEqual(read[1].inputs, items[1].inputs);
	assert.deepEqual(reader(read), read);
	const wrong = (change: object, index = 0) => assert.throws(() => reader(items.map((item, i) => i === index ? { ...item, ...change } : item)));
	wrong({ expressions: ['r'] });
	wrong({ expressions: ['', null, null] });
	wrong({ expressions: [1, null, null] });
	wrong({ expressions: ['r'] }, 1);
	// An offset has to be there for its expressions, and only a spline has points with them.
	wrong({ inputs: [at([0, 0, 0]), { ...at([1, 1, 1], 'r', null, null), plane: { kind: 'datum', axis: 'XY' } }] }, 1);
	wrong({ inputs: [at([0, 0, 0], 'r', null, null)] });
});

test('a new name of a parameter reaches every expression', () => {
	const renames = new Map([['r', 'radius']]);
	const definition = { ...spline(at([0, 0, 0], 'r + round(r)', null, null), at([1, 1, 1])) };
	assert.deepEqual(renamedConstruction(definition, renames).inputs, [at([0, 0, 0], 'radius + round(radius)', null, null), at([1, 1, 1])]);
	assert.equal(renamedConstruction(spline(at([0, 0, 0])), renames).inputs.length, 1);
	const { documents } = setup();
	const project = { ...structuredClone(documents.project), construction: [{ id: 1, name: 'Spline', ...definition }] };
	const { parts } = renameDocumentParameters([{ ...documents.parts[0], project }], undefined, renames);
	assert.deepEqual(parts[0].project.construction[0].inputs[0], at([0, 0, 0], 'radius + round(radius)', null, null));
});

test('a point of a spline keeps the expressions of the coordinates that do not move', () => {
	const draft = spline(), edit = new SplineEdit(draft, true);
	edit.addPoint(at([1, 2, 3]));
	edit.movePoint(0, [10, 2, 3], [], false, ['r', null, null]);
	edit.movePoint(0, [20, 2, 3], [], true, ['2 * r', null, null]);
	assert.deepEqual(draft.inputs, [at([20, 2, 3], '2 * r', null, null)]);
	edit.movePoint(0, [20, 2, 8], [], true);
	assert.deepEqual(edit.pointExpressions(0, []), ['2 * r', null, null]);
	edit.movePoint(0, [21, 2, 8], [], true);
	assert.deepEqual(draft.inputs, [at([21, 2, 8])]);
	edit.restore('undo');
	assert.deepEqual(draft.inputs, [at([20, 2, 8], '2 * r', null, null)]);

	edit.changeParameters(new Map([['r', 'radius']]), new Map([['radius', 7]]));
	edit.restore('undo');
	assert.deepEqual(draft.inputs, [at([14, 2, 3], '2 * radius', null, null)], 'the steps have the new name and number too');
	edit.restore('undo');
	assert.deepEqual(draft.inputs, [at([1, 2, 3])]);
});

test('expressions go with a point that becomes a construction point, and come back', () => {
	const draft = spline(at([10, 0, 5], 'r', null, null), { ...at([1, 1, 1], null, '-r', null), offset: [0, -10, 0] }), edit = new SplineEdit(draft, false);
	const { inputs } = structuredClone(draft);
	const place = (items: ConstructionItem[]) => resolveConstruction(edit.applied(items), sources({ r: 10 }));
	const before = draft.inputs.map(input => place([]).resolvePoint(input)!.point.toArray());
	edit.extractPoint(0, []);
	edit.extractPoint(1, []);
	assert.deepEqual(edit.changedPoints().map(({ values, expressions }) => [values, expressions]), [[[10, 0, 5], ['r', null, null]], [[0, -10, 0], [null, '-r', null]]]);
	assert.deepEqual(draft.inputs.map(input => place([]).resolvePoint(input)!.point.toArray()), before);
	for (const index of [0, 1]) edit.embedPoint(index, [], point => place([]).resolvePoint(point)?.point.toArray());
	assert.deepEqual(draft.inputs[0], inputs[0]);
	assert.deepEqual(draft.inputs.map(input => place([]).resolvePoint(input)!.point.toArray()), before);
	assert.deepEqual(edit.pointExpressions(1, []), [null, '1 + (-r)', null], 'a point on nothing has its coordinates');
});

test('a point on nothing opens with its coordinates', () => {
	const point = (anchor: OwnPoint, values: number[], expressions?: (string | null)[]): ConstructionItem => ({ id: 1, name: 'Point', mode: 'spacePoint', inputs: [anchor], values, ...(expressions ? { expressions } : {}) });
	const { inputs, values, expressions } = fromOrigin(point({ ...at([10, 20, 0]), plane: { kind: 'datum', axis: 'XY' } } as OwnPoint, [1, 0, 5], [null, 'r', null]));
	assert.deepEqual([inputs, values, expressions], [[at([0, 0, 0])], [11, 20, 5], [null, '20 + (r)', null]]);
	const onPlane = point({ ...at([10, 20, 0]), plane: { kind: 'datum', axis: 'XZ' } } as OwnPoint, [1, 0, 5]);
	assert.equal(fromOrigin(onPlane), onPlane);
	assert.deepEqual([sumOf(0, 'a'), sumOf('a', 0), sumOf(1, 2), sumOf(-1, 'a - b'), sumOf('a', 2)], ['a', 'a', 3, '(-1) + (a - b)', '(a) + 2']);
});

test('an agent gives points by expressions, and the model follows the parameters', async () => {
	const context = setup();
	const { documents } = context;
	const edit = async (...operations: unknown[]) => await context.edit(operations as PartOperation[]) as unknown as { created: { id: number; points?: number[][]; point?: number[] }[]; bodies: Record<'added' | 'changed', { id: number; bounds: { min: number[]; max: number[] } }[]> };
	const { created, bodies } = await edit(
		{ op: 'set_parameter', name: 'r', expression: 30 }, { op: 'set_parameter', name: 'turn', expression: 0 },
		{ op: 'add_feature', kind: 'primitive', shape: { type: 'box', length: 40, width: 40, height: 10 } },
		{ op: 'add_construction', as: 'end', mode: 'spacePoint', point: ['r * cos(turn)', '-r * sin(turn)', 0], offset: [0, 0, 'r'] },
		{ op: 'add_construction', as: 'route', mode: 'fitSpline', points: [['-r', 0, '0'], { snap: [20, 20, 10], offset: [-20, 'r / 3 - 20', -10] }, { construction: '$end' }] },
		{ op: 'add_feature', kind: 'pipe', path: { construction: '$route' }, diameter: 4, operation: 'new' },
	);
	assert.deepEqual(created[1].point, [30, 0, 30]);
	assert.deepEqual(created[2].points, [[-30, 0, 0], [0, 10, 0], [30, 0, 30]]);
	const [end, route] = documents.project.construction;
	assert.deepEqual(end.expressions, ['r * cos(turn)', '-r * sin(turn)', 'r']);
	assert.deepEqual(route.inputs[0], at([-30, 0, 0], '-r', null, null));
	near(bodies.added.at(-1)!.bounds.max[2], 30, 2.1);

	const grown = await edit({ op: 'set_parameter', name: 'r', expression: 60 });
	near(grown.bodies.changed[0].bounds.max[2], 60, 2.1);
	near(grown.bodies.changed[0].bounds.min[0], -60, 2.1);
	assert.deepEqual(documents.project.construction[0].values, [60, 0, 60], 'the numbers beside the expressions are those of now');

	await assert.rejects(edit({ op: 'delete_parameter', name: 'r' }), /r is used by “.+”, “.+”/);
	await edit({ op: 'rename_parameter', name: 'r', to: 'radius' });
	assert.deepEqual(documents.project.construction[0].expressions, ['radius * cos(turn)', '-radius * sin(turn)', 'radius']);
	await edit({ op: 'edit_construction', id: route.id, mode: 'fitSpline', move: [{ point: 2, to: ['turn', 'radius / 2', 0] }] });
	assert.deepEqual(documents.project.construction[1].inputs[1], at([0, 30, 0], 'turn', 'radius / 2', null));
	assert.deepEqual(documents.project.construction[1].inputs[0], at([-60, 0, 0], '-radius', null, null));
	await assert.rejects(edit({ op: 'edit_construction', id: end.id, mode: 'spacePoint', point: ['width', 0, 0] }), /X offset: .*width/);
	await assert.rejects(edit({ op: 'edit_construction', id: route.id, mode: 'fitSpline', points: [[0, 0, 0], [0, 'width', 0]] }), /Point 2, Y: .*width/);
});

test('a plane follows a parameter', async () => {
	const context = setup();
	await context.edit([{ op: 'set_parameter', name: 'h', expression: 12 }, { op: 'add_construction', mode: 'offsetPlane', plane: 'XY', offset: '-h' }] as PartOperation[]);
	assert.deepEqual(context.documents.project.construction[0].values, [-12]);
	await context.edit([{ op: 'set_parameter', name: 'h', expression: 20 }] as PartOperation[]);
	assert.deepEqual(context.documents.project.construction[0].values, [-20]);
});

test('coordinates of a sketch follow expressions through zero and to the other side', async () => {
	const context = setup();
	const { documents } = context;
	const edit = async (...operations: unknown[]) => await context.edit(operations as PartOperation[]) as unknown as { bodies: Record<'added' | 'changed', { bounds: { min: number[]; max: number[] } }[]> };
	const bounds = ({ bodies }: Awaited<ReturnType<typeof edit>>) => (bodies.added ?? bodies.changed)[0].bounds;
	// The first corner is on the origin now, and moves away from it. The last one starts below zero.
	const made = await edit(
		{ op: 'set_parameter', name: 'a', expression: 0 },
		{ op: 'add_sketch', as: 's', geometry: [{ polyline: { points: [['a', 'a'], ['a + 20', 'a'], ['a + 20', 'a + 10'], ['a', 'a + 10']], closed: true } }, { circle: { center: ['a - 30', '-a'], radius: 5 } }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$s', at: [1, 1] }, depth: 4 },
	);
	const at = ({ min, max }: ReturnType<typeof bounds>, a: number) => {
		for (const [value, expected] of [[min[0], a], [min[1], a], [max[0], a + 20], [max[1], a + 10]]) near(value, expected, 1e-3);
	};
	at(bounds(made), 0);
	for (const a of [-50, 7, -10, 0]) {
		const next = bounds(await edit({ op: 'set_parameter', name: 'a', expression: a }));
		at(next, a);
	}
	const [{ snapshot }] = documents.project.sketches;
	assert.ok(sketchParameterResults(snapshot, parameterGraph([{ name: 'a', expression: '-50' }]).values).every(result => typeof result === 'number'));
});

test('a size of a sketch stays positive', async () => {
	const context = setup();
	const edit = (...operations: unknown[]) => context.edit(operations as PartOperation[]);
	await edit({ op: 'set_parameter', name: 'a', expression: 10 }, { op: 'add_sketch', geometry: [{ circle: { center: [0, 0], radius: 'a' } }] });
	const [{ snapshot }] = context.documents.project.sketches;
	assert.match(String(sketchParameterResults(snapshot, new Map([['a', -1]]))[0]), /must be positive/);
	await assert.rejects(edit({ op: 'add_sketch', geometry: [{ circle: { center: [0, 0], radius: 'a - 10' } }] }), /more than zero/);
});
