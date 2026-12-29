import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConstruction, type ConstructionDefinition, type ConstructionItem, type ConstructionSources, type OwnPoint, type SplinePoint, type SplineTangent } from '../frontend/src/construction';
import { datumFrame } from '../frontend/src/modelInputs';
import type { Point3 } from '../frontend/src/modelProtocol';
import { emptyProject, type Feature, type Project } from '../frontend/src/project';
import { splinePoint } from '../frontend/src/splineCurve';
import { nextConstructionName, SplineEdit } from '../frontend/src/splineDraft';
import { deriveTimelineOrder, insertTimelineItem, isCircular } from '../frontend/src/timelineModel';

const sources: ConstructionSources = { datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined };
const at = (point: Point3) => ({ kind: 'position', point, normal: [0, 0, 1] }) satisfies OwnPoint;
const onPlane = (point: Point3): OwnPoint => ({ ...at(point), plane: { kind: 'datum', axis: 'XY' } });
const shared = (id: number) => ({ kind: 'construction', id }) as const;
const point = (id: number, position: Point3): ConstructionItem => ({ id, name: `Point ${id}`, mode: 'spacePoint', inputs: [at(position)], values: [0, 0, 0] });
const ids = ({ inputs }: ConstructionDefinition) => inputs.map(input => input.kind === 'construction' ? input.id : undefined);

function open(inputs: readonly number[] = [], tangents?: ConstructionDefinition['tangents']) {
	const draft: ConstructionDefinition = { mode: 'fitSpline', inputs: inputs.map(id => ({ kind: 'construction', id })), values: [0], ...tangents && { tangents } };
	return { draft, edit: new SplineEdit(draft, !inputs.length) };
}

function pipe(id: number, path: number): Feature {
	return { kind: 'pipe', id, path: [{ kind: 'construction', id: path }], chainSelection: true, diameter: 4, wall: null, operation: 'new', target: null };
}

test('a drawn spline runs through points of its own and existing ones, and Undo takes them back one by one', () => {
	const items = [point(1, [0, 0, 0])];
	const { draft, edit } = open();
	assert.equal(edit.changed, false);
	const [first, last] = [at([10, 0, 0]), { ...onPlane([0, 20, 0]), offset: [0, 0, 5] as Point3 }];
	edit.addPoint(first);
	edit.addPoint(shared(1));
	edit.addPoint(last);
	assert.deepEqual(draft.inputs, [first, shared(1), last]);
	assert.equal(edit.selected, 2);
	assert.deepEqual(edit.changedPoints(), [], 'its own points are no items of the project');
	const geometry = resolveConstruction(items, sources).evaluate(draft)?.geometry;
	assert.ok(geometry?.kind === 'curve');
	assert.deepEqual(geometry.curve.map(segment => segment.type === 'cubic' && segment.p3), [[0, 0, 0], [0, 20, 5]]);

	edit.restore('undo');
	assert.deepEqual(draft.inputs, [first, shared(1)]);
	edit.restore('redo');
	assert.deepEqual(draft.inputs, [first, shared(1), last]);
	for (let i = 0; i < 5; i++) edit.restore('undo');
	assert.deepEqual(draft.inputs, []);
	assert.ok(edit.changed, 'the steps can still be done again');
	assert.equal(edit.canRestore('undo'), false);
	// A new step leaves nothing to do again.
	edit.addPoint(shared(1));
	assert.equal(edit.canRestore('redo'), false);
});

test('a dragged point moves in one step: by its coordinates, or from what it stands on', () => {
	const { draft, edit } = open();
	edit.addPoint(at([1, 2, 3]));
	edit.addPoint(onPlane([7, 0, 0]));
	assert.deepEqual([0, 1, 2, undefined].map(index => edit.pointValues(index, [])), [[1, 2, 3], [0, 0, 0], undefined, undefined]);
	edit.movePoint(0, [1, 2, 4], [], false);
	edit.movePoint(0, [1, 2, 9], [], false);
	edit.movePoint(0, [1, 2, 9], [], true);
	assert.deepEqual(draft.inputs[0], at([1, 2, 9]));
	edit.movePoint(1, [0, 0, 5], [], true);
	assert.deepEqual(draft.inputs[1], { ...onPlane([7, 0, 0]), offset: [0, 0, 5] });
	assert.deepEqual(edit.pointValues(1, []), [0, 0, 5]);
	edit.movePoint(1, [0, 0, 0], [], true);
	assert.deepEqual(draft.inputs[1], onPlane([7, 0, 0]), 'back on its place it has no offset');
	for (let i = 0; i < 3; i++) edit.restore('undo');
	assert.deepEqual(draft.inputs, [at([1, 2, 3]), onPlane([7, 0, 0])]);
});

test('a construction point moves only for the spline until it is applied', () => {
	const items = [point(1, [0, 0, 0]), point(2, [10, 0, 0]), { ...point(3, [20, 0, 0]), mode: 'vertexPoint' as const, values: [0] }];
	const { draft, edit } = open([1, 2, 3]);
	const second = () => edit.applied(items)[1];
	const move = (offsets: Point3, done: boolean) => edit.movePoint(1, offsets, items, done);
	move([0, 0, 1], false);
	move([0, 0, 5], false);
	move([0, 0, 5], true);
	assert.deepEqual(second().values, [0, 0, 5]);
	assert.deepEqual(items[1].values, [0, 0, 0]);
	assert.deepEqual(edit.changedPoints().map(({ id }) => id), [2]);
	move([3, 0, 5], true);
	edit.restore('undo');
	assert.deepEqual(second().values, [0, 0, 5]);
	edit.restore('undo');
	assert.deepEqual(second().values, [0, 0, 0]);
	assert.equal(edit.canRestore('undo'), false);
	// A press that moves nothing is no step, nor does a point on other geometry move from here.
	move([0, 0, 0], true);
	assert.equal(edit.pointValues(2, items), undefined);
	edit.movePoint(2, [0, 0, 4], items, true);
	assert.equal(edit.canRestore('undo'), false);

	move([0, 0, 7], true);
	edit.removePoint(1);
	assert.deepEqual(edit.changedPoints(), [], 'a point that leaves the spline stays where it was');
	assert.equal(edit.selected, undefined);
	assert.deepEqual(ids(draft), [1, 3]);
});

test('a point is taken out of the spline to where it was', () => {
	const items = [point(1, [0, 0, 0])];
	const { draft, edit } = open();
	edit.addPoint(at([1, 2, 3]));
	edit.addPoint({ ...onPlane([10, 0, 0]), offset: [0, 4, 0] });
	edit.addPoint(onPlane([20, 5, 0]));
	edit.addPoint(shared(1));
	const curve = () => {
		const geometry = resolveConstruction(edit.applied(items), sources).evaluate(draft)?.geometry;
		assert.ok(geometry?.kind === 'curve');
		return geometry.curve;
	};
	const before = curve();
	for (const index of [2, 0, 1, 3, 9]) edit.extractPoint(index, items);
	assert.deepEqual(ids(draft), [-2, -3, -1, 1]);
	assert.deepEqual(edit.changedPoints().map(({ name, mode, values, inputs }) => [name, mode, values, inputs]), [
		['Point 3', 'spacePoint', [0, 0, 0], [at([1, 2, 3])]], ['Point 4', 'spacePoint', [0, 4, 0], [onPlane([10, 0, 0])]], ['Point 2', 'spacePoint', [0, 0, 0], [onPlane([20, 5, 0])]],
	]);
	assert.deepEqual(curve(), before);
	edit.movePoint(0, [0, 0, 1], items, true);
	assert.deepEqual(edit.changedPoints()[0].values, [0, 0, 1], 'it can be moved on');
	for (let i = 0; i < 4; i++) edit.restore('undo');
	assert.deepEqual([edit.changedPoints(), draft.inputs[0]], [[], at([1, 2, 3])]);
	const onFace: OwnPoint = { kind: 'faceCenter', body: 4, face: { feature: 4, role: 'top' } };
	edit.addPoint(onFace);
	edit.extractPoint(4, items);
	assert.deepEqual(edit.changedPoints().map(({ mode, values, inputs }) => [mode, values, inputs]), [['vertexPoint', [0], [onFace]]]);
	assert.equal(nextConstructionName('Point', [{ name: 'Point 2' }]), 'Point 1');
});

test('a construction point is taken back into the spline, on what it stands on', () => {
	const standing = (id: number, mode: ConstructionItem['mode'], input: ConstructionItem['inputs'][number], values: number[]): ConstructionItem => ({ id, name: `Point ${id}`, mode, inputs: [input], values });
	const items = [
		point(1, [1, 2, 3]), standing(2, 'spacePoint', onPlane([10, 0, 0]), [0, 4, 0]), standing(3, 'spacePoint', shared(2), [0, 0, 0.5]),
		standing(4, 'vertexPoint', onPlane([20, 0, 0]), [6]), standing(5, 'vertexPoint', shared(5), [0]),
	];
	const { draft, edit } = open([1, 2, 3, 4, 5]);
	const placed = (input: SplinePoint) => resolveConstruction(edit.applied(items), sources).resolvePoint(input)?.point.toArray();
	const embed = (index: number) => edit.embedPoint(index, items, placed);
	const places = () => draft.inputs.slice(0, 4).map(input => placed(input as SplinePoint));
	const before = places();
	for (let i = 0; i < 6; i++) embed(i);
	assert.deepEqual(draft.inputs, [at([1, 2, 3]), { ...onPlane([10, 0, 0]), offset: [0, 4, 0] }, { ...onPlane([10, 0, 0]), offset: [0, 4, 0.5] },
		{ ...onPlane([20, 0, 0]), offset: [0, 0, 6] }, shared(5)], 'one that is nowhere stays');
	assert.deepEqual(places(), before);
	assert.deepEqual(edit.changedPoints(), [], 'those of the project stay as they were');
	for (let i = 0; i < 4; i++) edit.restore('undo');
	assert.equal(edit.canRestore('undo'), false);
	assert.deepEqual(ids(draft), [1, 2, 3, 4, 5]);

	// One that was made with the spline goes, with its name.
	embed(1);
	const own = structuredClone(draft.inputs[1]);
	for (let i = 0; i < 2; i++) {
		edit.extractPoint(1, items);
		assert.deepEqual(edit.changedPoints().map(({ name }) => name), ['Point 6']);
		embed(1);
		assert.deepEqual([draft.inputs[1], edit.changedPoints()], [own, []]);
	}
	// It keeps the place that it was moved to.
	edit.extractPoint(1, items);
	edit.movePoint(1, [1, 0, 0], items, true);
	embed(1);
	assert.deepEqual(draft.inputs[1], { ...onPlane([10, 0, 0]), offset: [1, 0, 0] });
});

test('tangents and the selection stay with their points', () => {
	const free = (length: number) => ({ kind: 'free' as const, vector: [length, 0, 0] as Point3 });
	const { draft, edit } = open([1, 2, 3], [free(1), null, free(3)]);
	edit.selected = 2;
	edit.reorderPoint(2, 0);
	assert.deepEqual([ids(draft), draft.tangents, edit.selected], [[3, 1, 2], [free(3), free(1), null], 0]);
	edit.reorderPoint(1, 2);
	assert.deepEqual([ids(draft), draft.tangents, edit.selected], [[3, 2, 1], [free(3), null, free(1)], 0]);
	edit.addPoint(at([1, 2, 3]), 1);
	assert.deepEqual([ids(draft), draft.tangents, edit.selected], [[3, undefined, 2, 1], [free(3), null, null, free(1)], 1]);
	edit.removePoint(0);
	assert.deepEqual([ids(draft), draft.tangents], [[undefined, 2, 1], [null, null, free(1)]]);
	edit.setClosed(true);
	edit.setClosed(true);
	assert.deepEqual(draft.values, [1]);
	for (let i = 0; i < 5; i++) edit.restore('undo');
	assert.deepEqual([ids(draft), draft.values, draft.tangents, edit.selected], [[1, 2, 3], [0], [free(1), null, free(3)], 2]);
	assert.equal(edit.canRestore('undo'), false);
	edit.addPoint(shared(9));
	edit.discard();
	assert.equal(edit.changed, false);
	assert.deepEqual(ids(draft), [1, 2, 3]);
});

test('a point put on a spline is on its curve, in the segment it names', () => {
	const items = [point(1, [0, 0, 0]), point(2, [10, 5, 0]), point(3, [20, 0, 8])];
	const { draft, edit } = open([1, 2, 3]);
	const curve = () => {
		const geometry = resolveConstruction(edit.applied(items), sources).evaluate(draft)?.geometry;
		assert.ok(geometry?.kind === 'curve');
		return geometry;
	};
	const before = curve();
	assert.deepEqual(splinePoint(before.curve, 1, 0), [10, 5, 0]);
	assert.deepEqual(splinePoint(before.curve, 1, 1), [20, 0, 8]);
	const middle = splinePoint(before.curve, 1, 0.5);
	edit.addPoint(at(middle), 2);
	assert.deepEqual(ids(draft), [1, 2, undefined, 3]);
	assert.ok(Math.abs(curve().path.length - before.path.length) < 0.05 * before.path.length);
});

test('points taken out of an existing spline come before it in the timeline', () => {
	const project: Project = { ...emptyProject(), construction: [point(1, [0, 0, 0]), point(2, [10, 0, 0]),
		{ id: 3, name: 'Spline 1', mode: 'fitSpline', inputs: [{ kind: 'construction', id: 1 }, { kind: 'construction', id: 2 }], values: [0] }],
		features: [pipe(4, 3)], timelineOrder: [1, 2, 3, 4] };
	insertTimelineItem(project, { kind: 'construction', item: point(5, [5, 5, 0]) }, 2);
	project.construction = project.construction.map(item => item.id === 3 ? { ...item, inputs: [1, 5, 2].map(id => ({ kind: 'construction', id })) } : item);
	assert.deepEqual(project.timelineOrder, [1, 2, 5, 3, 4]);
	assert.deepEqual(deriveTimelineOrder(project), [1, 2, 5, 3, 4]);
	assert.equal(isCircular(project), false);

	// The face of a pipe along the spline cannot carry one of its points.
	const own: OwnPoint = { kind: 'faceCenter', body: 4, face: { feature: 4, role: 'start' } };
	assert.equal(isCircular({ ...project, construction: project.construction.map(item => item.id === 3 ? { ...item, inputs: [...item.inputs, own] } : item) }), true);
	const onPipe: ConstructionItem = { id: 6, name: 'Point 6', mode: 'vertexPoint', values: [0], inputs: [{ kind: 'faceCenter', body: 4, face: { feature: 4, role: 'start' } }] };
	const looped = { ...project, construction: [...project.construction.map(item => item.id === 3 ? { ...item, inputs: [...item.inputs, { kind: 'construction' as const, id: 6 }] } : item), onPipe] };
	assert.equal(isCircular(looped), true);
	assert.equal(deriveTimelineOrder(looped).length, 6);
});

const face = { feature: 4, role: 'top' };
const onFace = { kind: 'face', face: { kind: 'face', face }, align: 'normal', length: null } as const;
const onEdge = { kind: 'edge', edge: { kind: 'sketchLine', id: 8, line: 'l' }, length: null } as const;

test('a tangent is set, dragged and taken back in single steps', () => {
	const { draft, edit } = open([1, 2, 3]);
	const free = (z: number): SplineTangent => ({ kind: 'free', vector: [1, 0, z] });
	edit.setTangent(1, null);
	assert.equal(edit.changed, false, 'It had no tangent');
	for (const z of [1, 2, 3]) edit.setTangent(1, free(z), false);
	edit.setTangent(1, free(3));
	assert.deepEqual(draft.tangents, [null, free(3), null]);
	edit.setTangent(1, free(4));
	edit.restore('undo');
	assert.deepEqual(edit.tangent(1), free(3));
	edit.restore('undo');
	assert.equal('tangents' in draft, false);
	assert.equal(edit.canRestore('undo'), false);
	edit.restore('redo');
	assert.deepEqual(edit.tangent(1), free(3));
	edit.setTangent(1, null);
	assert.equal('tangents' in draft, false, 'A spline that runs by itself keeps none');
	assert.equal(edit.tangent(undefined), null);
});

test('picking for a tangent ends with the pick, another point or a step back', () => {
	const { edit } = open([1, 2]);
	const pick = () => { edit.select(1); edit.picking = true; };
	pick();
	edit.setTangent(1, { kind: 'free', vector: [1, 0, 0] });
	assert.equal(edit.picking, false);
	pick();
	edit.select(0);
	assert.equal(edit.picking, false);
	pick();
	edit.restore('undo');
	assert.equal(edit.picking, false);
});

test('a bound tangent turns the way the spline runs', () => {
	const items = [point(1, [0, 0, 0]), point(2, [10, 0, 20]), point(3, [30, 0, 0])];
	const { draft, edit } = open([1, 2, 3]);
	const { evaluate } = resolveConstruction(items, { ...sources, face: () => datumFrame({ axis: 'XY', offset: 0 }), curve: () => [{ type: 'line', a: [0, 0, 0], b: [0, 5, 0] }] });
	const bind = (index: number, tangent: Parameters<SplineEdit['bindTangent']>[1]) => {
		edit.bindTangent(index, tangent, evaluate);
		const now = edit.tangent(index);
		return now && now.kind !== 'free' && now.flip;
	};
	assert.equal(bind(0, onFace), false, 'It leaves the floor upwards');
	assert.equal(bind(2, onFace), true, 'It comes down to the floor');
	// The edge lies across the spline: what is bound after it must not go by the edge.
	assert.equal(bind(2, onEdge), false);
	assert.equal(bind(2, onFace), true);
	assert.equal(bind(2, { ...onFace, align: 'tangent' }), false);
	edit.setTangent(2, { kind: 'free', vector: [0, 0, 4] });
	assert.equal(bind(2, { ...onFace, length: 6 }), false, 'A free handle sets the side');
	assert.deepEqual(evaluate(draft)?.handles?.[2], [0, 0, 6]);
	const alone = open([1]);
	alone.edit.bindTangent(0, onFace, evaluate);
	assert.deepEqual(alone.draft.tangents, [{ ...onFace, flip: false }], 'The first point can be bound before there is a spline');
});

test('a spline tells which tangent gives it no direction, and why', () => {
	const items = [point(1, [0, 0, 0]), point(2, [0, 0, 20]), point(3, [30, 0, 0])];
	const floor = { ...sources, face: () => datumFrame({ axis: 'XY', offset: 0 }) };
	const problem = (tangent: SplineTangent | null, from: ConstructionSources = floor) => {
		const definition: ConstructionDefinition = { ...open([1, 2, 3]).draft, tangents: [tangent, null, null] };
		const resolver = resolveConstruction(items, from);
		const found = resolver.tangentProblem(definition);
		assert.equal(resolver.evaluate(definition) === undefined, found !== undefined);
		return found;
	};
	const along = { ...onFace, align: 'tangent', flip: false } as const;
	assert.equal(problem(null), undefined);
	assert.equal(problem({ ...onFace, flip: false }), undefined);
	assert.deepEqual(problem(along), { index: 0, reason: 'square' });
	assert.deepEqual(problem(along, sources), { index: 0, reason: 'missing' });
	assert.deepEqual(problem({ ...onEdge, flip: false }), { index: 0, reason: 'missing' });
	assert.equal(resolveConstruction(items, floor).tangentProblem(open([1, 9]).draft), undefined, 'A missing point is another trouble');
});

test('a tangent cannot follow what is made along the spline', () => {
	const spline: ConstructionItem = { id: 3, name: 'Spline 1', mode: 'fitSpline', inputs: [1, 2].map(id => ({ kind: 'construction', id })), values: [0] };
	const project = { ...emptyProject(), construction: [point(1, [0, 0, 0]), point(2, [10, 0, 0]), spline], features: [pipe(4, 3)] };
	assert.equal(isCircular(project), false);
	const tangents = [{ ...onFace, flip: false }, null];
	assert.equal(isCircular({ ...project, construction: project.construction.map(item => item === spline ? { ...spline, tangents } : item) }), true);
});
