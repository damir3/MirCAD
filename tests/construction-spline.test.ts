import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Vector3 } from 'three';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import init, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import { constructionDependents, pointReferenceInputs, readConstruction, resolveConstruction, type ConstructionDefinition, type ConstructionItem, type ConstructionSources, type SplineTangent } from '../frontend/src/construction';
import { bodySources, partSnaps } from '../frontend/src/jointSnaps';
import { datumFrame } from '../frontend/src/modelInputs';
import type { BodySummary, ModelMesh, Point3 } from '../frontend/src/modelProtocol';
import { copiesConstruction } from '../frontend/src/patternObjects';
import { joinPath } from '../frontend/src/pathCurve';
import { emptyProject, planDeletion, readProject } from '../frontend/src/project';
import { readProjectFile, writeProjectFile } from '../frontend/src/projectFile';
import { leastBendRadius } from '../frontend/src/splineCurve';
import { deriveTimelineOrder } from '../frontend/src/timelineModel';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm';
import { fitPointsToBezier } from '../vendor/svg-sketcher/src/math/spline';
import { Vec2 } from '../vendor/svg-sketcher/src/math/vector';

const near = (actual: readonly number[], expected: readonly number[], tolerance = 1e-9) =>
	assert.ok(actual.length === expected.length && actual.every((value, i) => Math.abs(value - expected[i]) < tolerance), `${actual} ≉ ${expected}`);

const place = (id: number, point: Point3) => ({ id, name: `Point ${id}`, mode: 'spacePoint' as const, inputs: [{ kind: 'position' as const, point, normal: [0, 0, 1] as Point3 }], values: [0, 0, 0] });
const noSources: ConstructionSources = {
	datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined,
};

function spline(points: readonly Point3[], options: { closed?: boolean; tangents?: (SplineTangent | null)[]; sources?: Partial<ConstructionSources> } = {}) {
	const items = points.map((point, i) => place(i + 1, point));
	const definition: ConstructionDefinition = {
		mode: 'fitSpline', inputs: items.map(({ id }) => ({ kind: 'construction', id })), values: [options.closed ? 1 : 0],
		...options.tangents && { tangents: options.tangents },
	};
	const geometry = resolveConstruction(items, { ...noSources, ...options.sources }).evaluate(definition)?.geometry;
	return geometry?.kind === 'curve' ? geometry : undefined;
}

type Curve = NonNullable<ReturnType<typeof spline>>;

/** The four points of each cubic. */
const cubics = ({ curve }: Curve) => curve.map(segment => {
	assert.equal(segment.type, 'cubic');
	return segment.type === 'cubic' ? [segment.p0, segment.p1, segment.p2, segment.p3] : [];
});
/** Half the handle at a point of an open spline, from it the way the spline runs. */
const handle = (curve: Curve, index: number) => {
	const all = cubics(curve);
	const [at, to] = index < all.length ? [all[index][0], all[index][1]] : [all[index - 1][2], all[index - 1][3]];
	return new Vector3(...to).sub(new Vector3(...at));
};

const wave: Point3[] = [[0, 0, 0], [10, 8, 0], [22, -3, 0], [25, -4, 0], [40, 12, 0]];

test('on a plane a spline is the one that the sketcher draws', async () => {
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	const shapes: Point3[][] = [
		wave, wave.slice(0, 2), wave.slice(0, 3),
		// Straight on, and straight back.
		[[0, 0, 0], [5, 0, 0], [20, 0, 0]], [[0, 0, 0], [10, 0, 0], [4, 0, 0]], [[0, 0, 0], [10, 0, 0], [0, 0, 0], [3, 9, 0]],
	];
	for (const closed of [false, true]) {
		for (const points of shapes) {
			if (closed && points.length < 3) continue;
			const flat = points.map(([x, y]) => new Vec2(x, y));
			const drawn = fitPointsToBezier(closed ? [...flat, flat[0]] : flat);
			const curve = spline(points, { closed })!;
			assert.equal(curve.curve.length, drawn.length);
			assert.equal(curve.path.closed, closed);
			for (const [i, cubic] of cubics(curve).entries()) {
				for (const [j, point] of cubic.entries()) near(point, [drawn[i][j].x, drawn[i][j].y, 0], 1e-9);
			}
		}
	}
});

test('a spline runs through its points in space, smooth at each', () => {
	const points: Point3[] = [[0, 0, 0], [10, 8, 5], [22, -3, 9], [40, 12, -6]];
	for (const closed of [false, true]) {
		const curve = spline(points, { closed })!;
		const all = cubics(curve);
		assert.equal(all.length, closed ? 4 : 3);
		for (const [i, [start, out]] of all.entries()) {
			near(start, points[i], 1e-12);
			if (!i && !closed) continue;
			const before = all[(i || all.length) - 1];
			near(new Vector3(...out).sub(new Vector3(...start)).toArray(), new Vector3(...before[3]).sub(new Vector3(...before[2])).toArray());
		}
	}
	// Turned in space, the spline turns with its points.
	const turn = (point: readonly number[]) => new Vector3(...point as Point3).applyAxisAngle(new Vector3(1, 2, 3).normalize(), 0.7).toArray();
	const [flat, turned] = [spline(wave)!, spline(wave.map(turn))!];
	for (const [i, cubic] of cubics(turned).entries()) for (const [j, point] of cubic.entries()) near(point, turn(cubics(flat)[i][j]));
});

test('a spline closes by its option or when its last point comes to the first', () => {
	const square: Point3[] = [[0, 0, 0], [10, 0, 0], [10, 10, 4], [0, 10, 0]];
	const byOption = spline(square, { closed: true })!;
	const byPoint = spline([...square, square[0]])!;
	assert.ok(byOption.path.closed && byPoint.path.closed);
	assert.deepEqual(byPoint.curve, byOption.curve);
	assert.equal(spline(square)!.path.closed, false);
	assert.equal(spline(square.slice(0, 2), { closed: true }), undefined, 'Two points close nothing');
});

test('a spline is refused without a point, or with two neighbours in one place', () => {
	assert.equal(spline([[0, 0, 0], [0, 0, 0], [5, 0, 0]]), undefined);
	assert.equal(spline([[0, 0, 0], [5, 0, 0], [5, 5, 0], [0, 0, 0]], { closed: true }), undefined);
	const lost: ConstructionDefinition = { mode: 'fitSpline', inputs: [{ kind: 'construction', id: 1 }, { kind: 'construction', id: 9 }], values: [0] };
	assert.equal(resolveConstruction([place(1, [0, 0, 0])], noSources).evaluate(lost), undefined);
	// The same point again, further on, is a spline that crosses itself.
	assert.ok(spline([[0, 0, 0], [5, 0, 0], [5, 5, 0], [0, 0, 0], [-5, -5, 2]]));
});

const edge = { kind: 'edge' as const, body: 1, edge: { feature: 1, signature: '0123456789abcdef', index: 0 } };
const face = { feature: 1, role: 'side' };

test('a tangent follows an edge, turned round and as long as asked', () => {
	const sources: Partial<ConstructionSources> = {
		// A half circle through the first point, and a line of a sketch.
		curve: input => input.kind === 'edge' ? [{ type: 'arc', center: [0, 0, 0], start: [5, 0, 0], normal: [0, 0, 1], sweep: Math.PI }]
			: input.kind === 'sketchLine' ? [{ type: 'line', a: [0, 0, 0], b: [0, 0, 7] }] : undefined,
	};
	const points: Point3[] = [[0, 5, 0], [10, 8, 5], [22, -3, 9]];
	const natural = handle(spline(points)!, 0).length();
	const at = (tangent: SplineTangent, index = 0) =>
		handle(spline(points, { sources, tangents: points.map((_, i) => i === index ? tangent : null) })!, index).toArray();
	near(at({ kind: 'edge', edge, flip: false, length: null }), [-natural, 0, 0]);
	near(at({ kind: 'edge', edge, flip: true, length: 4 }), [4, 0, 0]);
	const line = { kind: 'sketchLine' as const, id: 9, line: 'l' };
	near(at({ kind: 'edge', edge: line, flip: false, length: 2 }, 2), [0, 0, 2]);
	near(at({ kind: 'edge', edge: line, flip: true, length: 3 }, 1), [0, 0, -3]);
	near(at({ kind: 'free', vector: [1, 2, 3] }, 1), [1, 2, 3]);
	assert.equal(spline(points, { tangents: [{ kind: 'edge', edge, flip: false, length: null }, null, null] }), undefined, 'The edge is gone');
	// The points without a tangent keep their own handles.
	const bound = spline(points, { sources, tangents: [{ kind: 'edge', edge, flip: true, length: 4 }, null, null] })!;
	near(handle(bound, 1).toArray(), handle(spline(points)!, 1).toArray());
});

test('a bound tangent does not fold a short segment beside a long one', () => {
	// The last two points are near each other, and the segment that closes the spline is long.
	const points: Point3[] = [[0, 0, 0], [50, -20, 0], [100, 40, 0], [21, 105, 0], [0, 107, 0]];
	const sources: Partial<ConstructionSources> = { curve: () => [{ type: 'line', a: [0, 0, 0], b: [1, 0, 0] }] };
	const closed = (length: number | null) => cubics(spline(points, {
		closed: true, sources, tangents: [null, null, null, null, { kind: 'edge', edge, flip: true, length }],
	})!);
	const reach = (from: Point3, to: Point3) => new Vector3(...to).sub(new Vector3(...from));
	const [, , , short, long] = closed(null);
	const chord = Math.hypot(21, 2);
	near(reach(short[2], short[3]).toArray(), [-2 * chord / 3, 0, 0]);
	const natural = reach(long[0], long[1]);
	assert.ok(natural.x < -chord && Math.abs(natural.y) < 1e-9, 'The long side keeps its handle');
	const radius = (all: Point3[][]) => leastBendRadius([all[3]].map(([p0, p1, p2, p3]) => ({ type: 'cubic', p0, p1, p2, p3 })));
	const asked = closed(-natural.x);
	near(reach(asked[3][2], asked[3][3]).toArray(), natural.toArray());
	assert.ok(radius(closed(null)) > 5 * radius(asked), `${radius(closed(null))} is not much wider than ${radius(asked)}`);
	// Between segments of the same length nothing is held back, however sharp the turn.
	const even = resolveConstruction([], { ...noSources, ...sources }).evaluate({
		mode: 'fitSpline', values: [0], inputs: [[0, 0, 0], [30, 0, 0], [0.5, 5, 0]].map(point => ({ kind: 'position', point: point as Point3, normal: [0, 0, 1] })),
		tangents: [null, { kind: 'edge', edge, flip: false, length: null }, null],
	})!;
	assert.ok(even.reaches![1].every(share => share > 0.98), String(even.reaches![1]));
});

test('a tangent stands on a face or lies in it', () => {
	const flat = { kind: 'face' as const, face };
	const round = { kind: 'faceAxis' as const, face };
	const points: Point3[] = [[4, 0, 5], [10, 6, 8], [20, 0, 0]];
	const start = (tangent: Omit<Extract<SplineTangent, { kind: 'face' }>, 'kind'>, sources: Partial<ConstructionSources>) => {
		const curve = spline(points, { sources, tangents: [{ kind: 'face', ...tangent }, null, null] });
		return curve && handle(curve, 0).toArray();
	};
	const floor: Partial<ConstructionSources> = { face: () => datumFrame({ axis: 'XY', offset: 5 }) };
	near(start({ face: flat, align: 'normal', flip: false, length: 3 }, floor)!, [0, 0, 3]);
	near(start({ face: flat, align: 'normal', flip: true, length: 3 }, floor)!, [0, 0, -3]);
	// The chord to the next point is [6, 6, 3].
	near(start({ face: flat, align: 'tangent', flip: false, length: Math.SQRT2 }, floor)!, [1, 1, 0]);
	const wall = { origin: [0, 0, 0] as Point3, direction: [0, 0, 1] as Point3, radius: 4, slope: 0 };
	near(start({ face: round, align: 'normal', flip: false, length: 2 }, { round: () => wall })!, [2, 0, 0]);
	near(start({ face: round, align: 'tangent', flip: false, length: Math.sqrt(5) }, { round: () => wall })!, [0, 2, 1]);
	near(start({ face: round, align: 'normal', flip: false, length: Math.SQRT2 }, { round: () => ({ ...wall, slope: 1 }) })!, [1, 0, -1]);
	// A ring of radius 1 round the circle of radius 3, seen from its top.
	near(start({ face: round, align: 'normal', flip: false, length: 2 }, { round: () => ({ ...wall, origin: [0, 0, 4], radius: 4, tube: 1 }) })!, [0, 0, 2]);
	assert.equal(start({ face: round, align: 'normal', flip: false, length: 2 }, { round: () => ({ ...wall, origin: [4, 0, 0] }) }), undefined, 'On the axis no way is out');
	// A spline that leaves square to the face has no way along it.
	const square = spline([[0, 0, 5], [0, 0, 9], [5, 0, 9]], { sources: floor, tangents: [{ kind: 'face', face: flat, align: 'tangent', flip: false, length: null }, null, null] });
	assert.equal(square, undefined);
});

test('the least bend radius is that of the tightest place', () => {
	const k = 4 / 3 * Math.tan(Math.PI / 8) * 5;
	const quarter = leastBendRadius([{ type: 'cubic', p0: [5, 0, 0], p1: [5, k, 0], p2: [k, 5, 0], p3: [0, 5, 0] }]);
	assert.ok(Math.abs(quarter - 5) < 0.05, `${quarter}`);
	assert.equal(leastBendRadius(spline([[0, 0, 0], [5, 0, 0], [20, 0, 0]])!.curve), Infinity);
	// Against the turn of the tangent along the path, which steps round the tightest places in chords.
	for (const points of [wave, wave.map(([x, y], i): Point3 => [x, y, i * i]), [[0, 0, 0], [10, 0, 0], [0, 0.5, 0]] as Point3[]]) {
		const { curve, path } = spline(points)!;
		const step = path.length / 20000;
		let turn = 0;
		for (let i = 0; i < 20000; i++) turn = Math.max(turn, path.at(i * step).tangent.angleTo(path.at((i + 1) * step).tangent) / step);
		assert.ok(Math.abs(leastBendRadius(curve) * turn - 1) < 1e-2, `${leastBendRadius(curve)} is not ${1 / turn}`);
	}
});

const tangents: (SplineTangent | null)[] = [
	{ kind: 'edge', edge, flip: true, length: null }, null, { kind: 'face', face: { kind: 'faceAxis', face: { feature: 2, role: 'side' } }, align: 'tangent', flip: false, length: 4 },
	{ kind: 'edge', edge: { kind: 'sketchLine', id: 30, line: 'l' }, flip: false, length: 2 }, { kind: 'free', vector: [1, 0, 2] },
];
const points = wave.map((point, i) => place(i + 10, point));
const curve: ConstructionItem = { id: 20, name: 'Spline 1', mode: 'fitSpline', inputs: points.map(({ id }) => ({ kind: 'construction', id })), values: [0], tangents };

test('a spline reads back with its tangents, and a wrong one is refused', () => {
	const read = (item: object, others: object[] = points) => readConstruction([...others, { ...curve, ...item }], id => Number(id)).at(-1)!;
	assert.deepEqual(read({}), curve);
	const plain = read({ tangents: undefined });
	assert.ok(!('tangents' in plain));
	assert.deepEqual(read({ tangents: points.map(() => null) }), plain, 'No tangent is as good as none');
	const one = (tangent: unknown) => () => read({ tangents: [tangent, null, null, null, null] });
	assert.throws(() => read({ tangents: tangents.slice(1) }), /tangents/);
	assert.throws(one({ kind: 'free', vector: [0, 0, 0] }), /tangent/);
	assert.throws(one({ kind: 'edge', edge, flip: true, length: 0 }), /tangent/);
	assert.throws(one({ kind: 'edge', edge, length: null }), /tangent/);
	assert.throws(one({ kind: 'edge', edge: { kind: 'construction', id: 10 }, flip: true, length: null }), /axis/);
	assert.throws(one({ kind: 'face', face: { kind: 'face', face }, align: 'along', flip: true, length: null }), /tangent/);
	assert.throws(one({ kind: 'face', face: { kind: 'datum', axis: 'XY' }, align: 'normal', flip: true, length: null }), /tangent/);
	assert.throws(() => read({ inputs: curve.inputs.slice(0, 1), tangents: undefined }), /definition/);
	assert.throws(() => read({ values: [2] }), /definition/);
	const own = [{ kind: 'position', point: [0, 0, 0], normal: [0, 0, 1] }, { kind: 'faceCenter', body: 1, face, offset: [0, 0, 2] }, curve.inputs[0]];
	assert.deepEqual(read({ inputs: own, tangents: undefined }).inputs, own, 'It has points of its own, some away from what they stand on');
	assert.throws(() => read({ inputs: [own[0], { ...own[1], offset: [0, 1] }], tangents: undefined }), /coordinates/);
	assert.throws(() => read({ inputs: [own[0], { ...curve.inputs[0], offset: [0, 0, 1] }], tangents: undefined }), /point/, 'A construction point has none');
	assert.throws(() => readConstruction([{ ...points[0], inputs: [own[1]] }], id => Number(id)), /point/, 'Nor do other items');
	assert.throws(() => read({ inputs: [curve.inputs[0], { kind: 'construction', id: 20 }], tangents: undefined }), /reference/);
	const plane = { id: 5, name: 'Plane', mode: 'offsetPlane', inputs: [{ kind: 'datum', axis: 'XY' }], values: [1] };
	assert.throws(() => read({ inputs: [curve.inputs[0], { kind: 'construction', id: 5 }], tangents: undefined }, [...points, plane]), /reference/);
	assert.throws(() => readConstruction([{ ...plane, tangents: [null] }], id => Number(id)), /tangents/);
});

const box = (id: number, x: number) => ({ kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [x, 0, 0],
	operation: 'new', target: null, shape: { type: 'box', length: 6, width: 6, height: 6 } });
const document = () => readProject(JSON.stringify({ ...emptyProject(), features: [box(1, 0), box(2, 20)], construction: [curve, ...points] }));

test('a document keeps a spline', async () => {
	const project = document();
	assert.deepEqual(project.construction[0], curve);
	const file = await writeProjectFile(project);
	const opened = await readProjectFile(file as never);
	assert.deepEqual(('project' in opened ? opened.project as typeof project : opened).construction, project.construction);
});

test('a spline goes with the points, edges and faces that it stands on', () => {
	const project = document();
	const order = deriveTimelineOrder(project);
	for (const id of [1, 2, 10, 14]) assert.ok(order.indexOf(id) < order.indexOf(20), `${id} is before the spline in ${order}`);
	const removes = (kind: 'construction' | 'feature', id: number) => planDeletion(project, { kind, id }, new Map())!.construction.has(20);
	assert.ok(removes('construction', 12));
	assert.ok(removes('feature', 1), 'an edge of the body');
	assert.ok(removes('feature', 2), 'a face of the body');
	assert.deepEqual([...constructionDependents(project.construction, new Set(), new Set([30]))], [20]);
	assert.deepEqual([...planDeletion(project, { kind: 'construction', id: 20 }, new Map())!.construction], [20], 'The points stay');
	const held: ConstructionItem = { ...curve, id: 21, tangents: undefined, inputs: [curve.inputs[0], { kind: 'faceCenter', body: 2, face: { feature: 2, role: 'top' }, offset: [0, 0, 2] }] };
	const own = { ...project, construction: [...project.construction, held] };
	assert.ok(planDeletion(own, { kind: 'feature', id: 2 }, new Map())!.construction.has(21), 'a face that a point of its own is on');
	assert.ok(deriveTimelineOrder(own).indexOf(2) < deriveTimelineOrder(own).indexOf(21));
	const inputs = pointReferenceInputs(project.construction, [{ kind: 'construction', id: 20 }]).map(({ kind }) => kind);
	assert.ok(inputs.includes('edge') && inputs.includes('faceAxis') && inputs.includes('sketchLine'));
	assert.ok(!copiesConstruction(curve) && copiesConstruction(points[0]));
});

test('tangents are bound to the edges and faces of a built part', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const part = rebuild_part(JSON.stringify([{ ...box(1, 0), shape: { type: 'cylinder', diameter: 8, height: 20 } }]));
	let body: BodySummary & { mesh: ModelMesh };
	try {
		assert.equal(part.failure(), undefined);
		[body] = JSON.parse(part.bodies(undefined));
		const mesh = part.mesh(BigInt(body.id));
		body.mesh = { positions: mesh.positions(), normals: mesh.normals(), indices: mesh.indices(), faces: mesh.triangle_faces(), edgeOffsets: mesh.edge_offsets(), edgePoints: mesh.edge_points() };
		mesh.free();
	} finally { part.free(); }
	const top = body.faceAxes.find(axis => axis?.planar && axis.direction[2] > 0.9)!.key;
	const side = body.faceKeys[body.faceAxes.findIndex(axis => axis && !axis.planar)]!;
	const rim = body.edges[body.arcNormals!.findIndex(Boolean)];
	const items: ConstructionItem[] = [place(2, [0, 0, 20]), place(3, [15, 0, 30]), place(4, [4, 0, 10]), {
		id: 5, name: 'Spline', mode: 'fitSpline', inputs: [2, 3, 4].map(id => ({ kind: 'construction', id })), values: [0], tangents: [
			{ kind: 'face', face: { kind: 'face', face: top }, align: 'normal', flip: false, length: 5 }, null,
			{ kind: 'face', face: { kind: 'faceAxis', face: side }, align: 'normal', flip: true, length: 6 },
		],
	}];
	const build = { bodies: [body], construction: items };
	const geometry = resolveConstruction(items, bodySources(build)).item(5)?.geometry;
	assert.ok(geometry?.kind === 'curve');
	near(handle(geometry, 0).toArray(), [0, 0, 5]);
	near(handle(geometry, 2).toArray(), [-6, 0, 0], 1e-6);
	items[3].tangents = [null, null, { kind: 'edge', edge: { kind: 'edge', body: 1, edge: rim }, flip: false, length: 6 }];
	const along = resolveConstruction(items, bodySources(build)).item(5)?.geometry;
	assert.ok(along?.kind === 'curve');
	const [x, y, z] = handle(along, 2).toArray();
	near([x, Math.abs(y), z], [0, 6, 0], 1e-3);
	assert.ok(!partSnaps(build).some(({ label }) => label === 'Spline'), 'A spline gives joints no frame');
});

test('a tangent follows a curved edge closely, though the edge comes as a mesh', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	// A pin with one side of its top cut round: the edge there is no circle.
	const part = rebuild_part(JSON.stringify([
		{ ...box(1, 0), shape: { type: 'cylinder', diameter: 8, height: 20 } },
		{ ...box(2, 0), plane: { axis: 'YZ', offset: -20 }, point: [0, 0, 0], shape: { type: 'cylinder', diameter: 20, height: 40 }, operation: 'intersect', target: 1 },
	]));
	let body: BodySummary & { mesh: ModelMesh };
	try {
		assert.equal(part.failure(), undefined);
		[body] = JSON.parse(part.bodies(undefined));
		const mesh = part.mesh(BigInt(body.id));
		body.mesh = { positions: mesh.positions(), normals: mesh.normals(), indices: mesh.indices(), faces: mesh.triangle_faces(), edgeOffsets: mesh.edge_offsets(), edgePoints: mesh.edge_points() };
		mesh.free();
	} finally { part.free(); }
	const curved = body.edges.filter((key, i) => key && !body.straightEdges[i] && !body.arcNormals?.[i]);
	assert.ok(curved.length, 'The edge has no simpler form');
	let worst = 0, followed = 0;
	for (let i = -15; i <= 15; i++) {
		const [cos, sin] = [Math.cos(i / 10), Math.sin(i / 10)];
		const z = Math.sqrt(100 - 16 * sin * sin);
		const way = new Vector3(-4 * sin, 4 * cos, -16 * sin * cos / z);
		const items: ConstructionItem[] = [place(11, [4 * cos, 4 * sin, z]), place(12, [30, 30, 30])];
		const { curve: curveOf } = bodySources({ bodies: [body], construction: items });
		// The edge may come in pieces: the one that the point is on.
		const at = new Vector3(4 * cos, 4 * sin, z);
		const key = curved.find(edge => {
			const path = joinPath([curveOf!({ kind: 'edge', body: body.id, edge: edge! })!]);
			return path && path.at(Math.max(0, Math.min(path.length, path.closest(at)))).point.distanceTo(at) < 0.02;
		});
		if (!key) continue;
		followed++;
		const definition: ConstructionDefinition = { mode: 'fitSpline', inputs: [11, 12].map(id => ({ kind: 'construction', id })), values: [0],
			tangents: [{ kind: 'edge', edge: { kind: 'edge', body: body.id, edge: key }, flip: false, length: 1 }, null] };
		const handles = resolveConstruction(items, bodySources({ bodies: [body], construction: items })).evaluate(definition)!.handles!;
		const angle = new Vector3(...handles[0]).angleTo(way);
		worst = Math.max(worst, Math.min(angle, Math.PI - angle) * 180 / Math.PI);
	}
	assert.equal(followed, 31);
	assert.ok(worst < 0.5, `The tangent is off by ${worst}°`);
});
