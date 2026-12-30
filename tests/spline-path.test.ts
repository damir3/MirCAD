import assert from 'node:assert/strict';
import test from 'node:test';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { constructionModes, pathExtent, readConstruction, resolveConstruction, type ConstructionItem, type SplineGeometry, type SplineTangent } from '../frontend/src/construction';
import { datumFrame, resolveSweepPath } from '../frontend/src/modelInputs';
import type { Point3 } from '../frontend/src/modelProtocol';
import { constructionSupports, emptyProject, planDeletion, readProject, samePathItem, type Feature, type PipeFeature, type PrimitiveFeature, type Project } from '../frontend/src/project';
import { lostPathSpline, surfaceStep } from '../frontend/src/surfaceCurves';
import { deriveTimelineOrder } from '../frontend/src/timelineModel';
import { near, setup } from './automationBench';

type Body = { id: number; volume: number; bounds: { min: number[]; max: number[] } };
interface Report { bodies: { added?: Body[]; changed?: Body[]; removed?: { id: number }[] } }

const build = async (context: ReturnType<typeof setup>, operations: unknown[]) => await context.edit(operations as PartOperation[]) as unknown as Report;

const place = (id: number, point: Point3): ConstructionItem =>
	({ id, name: `Point ${id}`, mode: 'spacePoint', inputs: [{ kind: 'position', point, normal: [0, 0, 1] }], values: [0, 0, 0] });
const fit = (id: number, points: readonly number[], options: { closed?: boolean; tangents?: (SplineTangent | null)[] } = {}): ConstructionItem => ({
	id, name: 'Spline', mode: 'fitSpline', inputs: points.map(point => ({ kind: 'construction', id: point })), values: [options.closed ? 1 : 0],
	...options.tangents && { tangents: options.tangents },
});

const route: Point3[] = [[0, 0, 0], [30, 0, 10], [40, 30, 20], [10, 45, 35], [0, 20, 50]];
const spline = 9;
const construction = () => [...route.map((point, i) => place(i + 1, point)), fit(spline, [1, 2, 3, 4, 5])];
const along = { kind: 'construction', id: spline } as const;

const geometryOf = (items: readonly ConstructionItem[], id = spline): SplineGeometry => {
	const geometry = resolveConstruction(items, {
		datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined,
	}).item(id)?.geometry;
	assert.ok(geometry?.kind === 'curve');
	return geometry;
};

const pipe = (id: number, extra: Partial<PipeFeature> = {}): PipeFeature =>
	({ kind: 'pipe', id, path: [along], chainSelection: true, diameter: 4, wall: null, operation: 'new', target: null, ...extra });
const box = (id: number, length = 20): PrimitiveFeature => ({
	kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
	shape: { type: 'box', length, width: 20, height: 10 }, operation: 'new', target: null,
} as PrimitiveFeature);
const project = (features: Feature[], items = construction()): Project => ({ ...emptyProject(), construction: items, features });
const reread = (value: Project) => readProject(JSON.stringify(value));

test('a pipe follows a spline in space, and is built anew when a point of it moves', async () => {
	const context = setup([], { construction: construction() });
	const { documents } = context;
	const made = await build(context, [{ op: 'add_feature', kind: 'pipe', path: along, diameter: 4, operation: 'new' }]);
	near(made.bodies.added![0].volume / (4 * Math.PI * geometryOf(documents.project.construction).path.length), 1, 1e-3);

	const moved = await build(context, [{ op: 'edit_construction', id: 5, mode: 'spacePoint', point: [0, 20, 80] }]);
	const { length } = geometryOf(documents.project.construction).path;
	assert.ok(length > geometryOf(construction()).path.length + 20);
	near(moved.bodies.changed![0].volume / (4 * Math.PI * length), 1, 1e-3);
	assert.ok(moved.bodies.changed![0].bounds.max[2] > 79);
});

test('Sweep, a surface Sweep and Pattern on Path go along a spline', async () => {
	const context = setup([], { construction: construction() });
	const { length } = geometryOf(context.documents.project.construction).path;
	const { bodies } = await build(context, [
		{ op: 'add_sketch', as: 'section', plane: 'YZ', geometry: [{ rect: { from: [-1, -1], to: [1, 1] }, as: 'r' }] },
		{ op: 'add_feature', as: 'bar', kind: 'sweep', profile: { sketch: '$section' }, path: along, orientation: 'perpendicular', operation: 'new' },
		{ op: 'add_sketch', as: 'strip', plane: 'YZ', geometry: [{ line: { from: [-1, 0], to: [1, 0] }, as: 'l' }] },
		{ op: 'add_feature', as: 'band', kind: 'surface_sweep', sketch: '$strip', path: along, orientation: 'perpendicular' },
		{ op: 'add_feature', as: 'bead', kind: 'primitive', shape: { type: 'sphere', radius: 1.5 } },
		{ op: 'add_feature', kind: 'path_pattern', bodies: ['$bead'], path: along, quantity: 5, spacing: length / 4 },
	]);
	const [bar] = bodies.added!;
	// The spline does not leave square to the section, which cuts it a little.
	near(bar.volume / (4 * length), 1, 0.15);
	const bounds = (body: Body) => body.bounds.min.map((value, i) => (value + body.bounds.max[i]) / 2);
	const beads = bodies.added!.filter(({ volume }) => volume && Math.abs(volume - Math.PI * 4.5) < 0.1).map(bounds);
	assert.equal(beads.length, 5);
	for (const end of [route[0], route[4]]) {
		assert.ok(beads.some(bead => Math.hypot(...bead.map((value, i) => value - end[i])) < 0.05), `No copy at ${end}: ${JSON.stringify(beads)}`);
	}
	assert.equal(context.documents.project.features.length, 4);
});

test('a path takes its spline from the model before the operation', async () => {
	// The spline starts at the middle of the top of the box, which a later operation cuts away.
	const context = setup([box(20)], { construction: [] });
	const { documents } = context;
	await build(context, [{ op: 'add_construction', as: 'start', mode: 'vertexPoint', point: { snap: [0, 0, 10] } }]);
	const [start] = documents.project.construction;
	assert.notEqual(start.inputs[0].kind, 'position', 'The point is bound to the face');
	documents.project.construction.push(place(31, [0, 0, 30]), place(32, [20, 0, 40]), fit(33, [start.id, 31, 32]));
	const ref = { kind: 'construction', id: 33 };
	const made = await build(context, [{ op: 'add_feature', as: 'tube', kind: 'pipe', path: ref, diameter: 4, operation: 'new' }]);
	const tube = made.bodies.added![0];
	near(tube.bounds.min[2], 10, 0.05);

	const cut = await build(context, [{ op: 'add_feature', kind: 'primitive', shape: { type: 'box', length: 60, width: 60, height: 12 }, at: [0, 0, 5], operation: 'cut', target: 20 }]);
	near(cut.bodies.changed!.find(({ id }) => id !== tube.id)!.bounds.max[2], 5);
	assert.ok(!cut.bodies.changed?.some(({ id }) => id === tube.id), 'The pipe stays where it was');

	// A change of the box before the pipe takes the start of the spline with it.
	const feature = documents.project.features[0] as PrimitiveFeature;
	const higher = await build(context, [{ op: 'edit_feature', id: feature.id, set: { shape: { height: 11 } } }]);
	near(higher.bodies.changed!.find(({ id }) => id === tube.id)!.bounds.min[2], 11, 0.05);
});

test('a pipe leaves a face squarely, also after the body turns', async () => {
	const context = setup([box(20)], { construction: [] });
	const { documents } = context;
	await build(context, [{ op: 'add_construction', as: 'start', mode: 'vertexPoint', point: { snap: [0, 0, 10] } }]);
	const [start] = documents.project.construction;
	const [input] = start.inputs;
	assert.ok(input.kind === 'faceCenter');
	const normal: SplineTangent = { kind: 'face', face: { kind: 'face', face: input.face }, align: 'normal', flip: false, length: null };
	const rest = [place(31, [0, 40, 40]), place(32, [0, 80, 40])];
	documents.project.construction.push(...rest, fit(33, [start.id, 31, 32], { tangents: [normal, null, null] }), fit(34, [start.id, 31, 32]));
	const tube = (id: number) => ({ op: 'add_feature', kind: 'pipe', path: { kind: 'construction', id }, diameter: 4, operation: 'new' });
	const [square, slanted] = (await build(context, [tube(33), tube(34)])).bodies.added!;
	// Its end lies flat on the face. That of a pipe that leaves at a slant dips into the box.
	near(square.bounds.min[2], 10, 1e-3);
	assert.ok(slanted.bounds.min[2] < 9);

	const { id } = documents.project.features[0];
	const turned = await build(context, [{ op: 'edit_feature', id, set: { plane: 'XZ' } }]);
	near(turned.bodies.changed!.find(body => body.id === square.id)!.bounds.min[1], 10, 1e-3);
	assert.ok(turned.bodies.changed!.find(body => body.id === slanted.id)!.bounds.min[1] < 9);
});

test('without its spline an operation is not built, and says so', () => {
	const splines: Record<number, SplineGeometry> = { 9: geometryOf(construction()) };
	const live = (path: Parameters<typeof resolveSweepPath>[1]) => resolveSweepPath([], path, true, () => true, () => undefined, id => splines[id]);
	const found = live([along]);
	assert.deepEqual(found.pathSteps.map(({ kind }) => kind), ['space']);
	assert.equal(found.pathSteps[0].kind === 'space' && found.pathSteps[0].segments.length, 4);
	assert.deepEqual([found.polylines[0][0], found.polylines[0].at(-1)!.map(Math.round)], [route[0], route[4]]);
	// A path with a hole in it goes elsewhere than was meant.
	assert.deepEqual(live([along, { kind: 'construction', id: 10 }]).pathSteps, []);

	const state = { drawing: { entities: [] } } as never;
	const step = surfaceStep({
		kind: 'surface_sweep', id: 1, sketch: 2, curves: [], path: [along], chainSelection: true, orientation: 'parallel', twist: 0, endScale: 1,
	}, () => ({ state, frame: datumFrame({ axis: 'XY', offset: 0 }) }), () => undefined);
	assert.equal(typeof step, 'string');
	assert.match(lostPathSpline, /unavailable/);
});

test('a document keeps a path along a spline, and refuses one that is not there', () => {
	const saved = reread(project([pipe(20)]));
	assert.deepEqual((saved.features[0] as PipeFeature).path, [along]);
	const point = { kind: 'construction', id: 1 } as const;
	for (const path of [[{ ...along, id: 77 }], [point]]) {
		assert.throws(() => reread(project([pipe(20, { path })])), /spline dependency/);
	}
	const loft: Feature = { kind: 'surface_loft', id: 20, profiles: [[along], [{ ...along, id: 10 }]] };
	const file = reread(project([loft], [...construction(), fit(10, [2, 4, 5])]));
	assert.ok(file.features[0].kind === 'surface_loft');
	assert.deepEqual(file.features[0].profiles, loft.profiles);
	assert.deepEqual([...planDeletion(file, { kind: 'construction', id: spline }, new Map())!.features], [20]);
	assert.throws(() => reread(project([loft])), /spline dependency/);
	const patch: Feature = { kind: 'patch', id: 20, boundary: [along] };
	const ruled: Feature = { kind: 'ruled', id: 20, edges: [along], mode: 'direction', distance: 5, angle: 0, axis: { kind: 'global', axis: 'Z' } };
	for (const surface of [patch, ruled]) {
		const kept = reread(project([surface]));
		assert.deepEqual(kept.features[0].kind === 'patch' ? kept.features[0].boundary : kept.features[0].kind === 'ruled' && kept.features[0].edges, [along]);
		assert.deepEqual([...planDeletion(kept, { kind: 'construction', id: spline }, new Map())!.features], [20]);
		assert.throws(() => reread(project([surface], [])), /spline dependency/);
	}
	const profile = [along];
	const turned: Feature = { kind: 'surface_revolution', id: 20, sketch: null, curves: [], profile, axis: { kind: 'global', axis: 'Z' }, extent: 'full', direction: 'one', angle: 360, angle2: 0 };
	const carried: Feature = { kind: 'surface_sweep', id: 20, sketch: null, curves: [], profile, path: [{ ...along, id: 10 }], chainSelection: true, orientation: 'parallel', twist: 0, endScale: 1 };
	for (const [surface, items] of [[turned, construction()], [carried, [...construction(), fit(10, [2, 4, 5])]]] as const) {
		const kept = reread(project([surface], [...items]));
		const made = kept.features[0];
		assert.ok(made.kind === 'surface_revolution' || made.kind === 'surface_sweep');
		assert.deepEqual([made.sketch, made.curves, made.profile], [null, [], profile]);
		assert.deepEqual([...planDeletion(kept, { kind: 'construction', id: spline }, new Map())!.features], [20]);
		assert.throws(() => reread(project([surface], [])), /spline dependency/);
		for (const wrong of [[], [along, along], [{ kind: 'sketch', sketch: 1, curve: 'a' } as never]]) {
			assert.throws(() => reread(project([{ ...surface, profile: wrong }], [...items])), /edges and splines of the surface|sketch/i);
		}
	}
	// An edge of a profile ties the surface to its body.
	const rim = { kind: 'edge', body: 20, edge: { face: { feature: 20, role: 'top' }, border: 'side' } } as const;
	const trimmed = reread(project([box(20), { ...turned, id: 21, profile: [rim, along] }]));
	assert.deepEqual([...planDeletion(trimmed, { kind: 'feature', id: 20 }, new Map())!.features], [20, 21]);
	assert.ok(samePathItem(along, { ...along }) && !samePathItem(along, { ...along, id: 1 }) && !samePathItem(along, { kind: 'sketch', sketch: spline, curve: 'a' }));
});

test('an operation goes with its spline, comes after it, and stands on what it does', () => {
	const file = project([box(20), pipe(21)]);
	for (const id of [spline, 3]) {
		assert.deepEqual([...planDeletion(file, { kind: 'construction', id }, new Map())!.features], [21], `Without item ${id} there is no path`);
	}
	const order = deriveTimelineOrder({ ...file, timelineOrder: undefined });
	assert.ok(order.indexOf(spline) < order.indexOf(21) && order.indexOf(5) < order.indexOf(spline), order.join());

	const top: SplineTangent = { kind: 'face', face: { kind: 'face', face: { feature: 20, role: 'top' } }, align: 'normal', flip: false };
	const bound = project([box(20), pipe(21)], [...route.map((at, i) => place(i + 1, at)), fit(spline, [1, 2, 3], { tangents: [top, null, null] })]);
	assert.deepEqual(constructionSupports(bound, spline), [{ feature: 20, role: 'top' }]);
	assert.deepEqual([...planDeletion(bound, { kind: 'feature', id: 20 }, new Map())!.features], [20, 21]);
});

test('a plane stands square to a spline, along it', () => {
	const items: ConstructionItem[] = [...construction(), {
		id: 10, name: 'Plane', mode: 'planeAlongPath', inputs: [{ ...along, curve: true }], values: [pathExtent.proportional, 1, 0, 0],
	}];
	const read = readConstruction(JSON.parse(JSON.stringify(items)), Number);
	assert.deepEqual(read.at(-1)!.inputs, [{ ...along, curve: true }]);
	const resolver = resolveConstruction(read, { datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined });
	const plane = resolver.item(10)?.geometry;
	assert.ok(plane?.kind === 'plane');
	plane.plane.origin.forEach((value, i) => near(value, route[4][i], 1e-6));
	const { tangent } = geometryOf(items).path.at(geometryOf(items).path.length);
	for (const side of [plane.plane.x_dir, plane.plane.y_dir]) near(side.reduce((sum, value, i) => sum + value * tangent.toArray()[i], 0), 0, 1e-9);
	assert.equal(constructionModes.planeAlongPath.kind, 'plane');
	// Without the mark it would be an axis, which a spline is not.
	items[items.length - 1].inputs = [along];
	assert.throws(() => readConstruction(JSON.parse(JSON.stringify(items)), Number), /Invalid construction reference/);
});
