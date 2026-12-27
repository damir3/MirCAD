import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Box3 } from 'three';
import initModel, { AssemblyBodies, rebuild_part } from '../web/pkg/mircad_kernel.js';
import type { Assembly, Pose } from '../frontend/src/assembly';
import { createCommands, type AutomationHost } from '../frontend/src/automation/commands';
import { brief, type PartSource } from '../frontend/src/automation/documentReport';
import { edgeShapes, faceShapes, hasMesh } from '../frontend/src/automation/geometryQuery';
import type { AgentError, AgentStatus, GeometryRef, Triple } from '../frontend/src/automation/protocol';
import type { MeasureReport } from '../frontend/src/measureProtocol';
import type { BodySummary, DisplayBody } from '../frontend/src/modelProtocol';
import { emptyProject, type Feature, type Project } from '../frontend/src/project';
import { ModelBuildCoordinator } from '../frontend/src/modelBuildCoordinator';
import { readMesh } from '../frontend/src/readMesh';

const base = { support: null, plane: { axis: 'XY', offset: 0 }, operation: 'new', target: null } as const;
/** A plate 60 × 40 × 10 with a through hole of 12 at [10, 5], a pin of 8 on top at [-15, 0], and a rounded vertical edge. */
const plate = [
	{ ...base, kind: 'primitive', id: 1, name: 'Plate', point: [0, 0, 0], shape: { type: 'box', length: 60, width: 40, height: 10 } },
	{ ...base, kind: 'primitive', id: 2, name: 'Bore', point: [10, 5, 0], shape: { type: 'cylinder', diameter: 12, height: 10 }, operation: 'cut', target: 1 },
	{ ...base, kind: 'primitive', id: 3, point: [-15, 0, 10], shape: { type: 'cylinder', diameter: 8, height: 20 }, operation: 'join', target: 1 },
] as unknown as Feature[];
const pin = [{ ...base, kind: 'primitive', id: 1, point: [0, 0, 0], shape: { type: 'cylinder', diameter: 12, height: 30 } }] as unknown as Feature[];

let ready: Promise<unknown> | undefined;

async function build(features: readonly Feature[]) {
	await (ready ??= initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') }));
	const part = rebuild_part(JSON.stringify(features));
	assert.equal(part.failure(), undefined);
	const bodies = (JSON.parse(part.bodies(undefined)) as BodySummary[]).map((body): DisplayBody => ({ ...body, mesh: readMesh(part, body.id, []) }));
	const records = new Map(bodies.map(({ id }) => [id, part.body_record(BigInt(id))]));
	part.free();
	return { bodies, records };
}

function project(features: Feature[], extra: Partial<Project> = {}): Project {
	return { ...emptyProject(), features, ...extra };
}

const quarter = Math.SQRT1_2;

/** A plate, and pins placed in an assembly: the first upright in the bore, the second lying along X. */
function host(overrides: Partial<AutomationHost> = {}) {
	const steel = { id: 1, name: 'Steel', color: '#888888', opacity: 1, metalness: 1, roughness: 0.3, density: 7.85 };
	const parts: PartSource[] = [
		{ id: 1, name: 'Plate', marker: undefined, hiddenBodies: new Set(), problems: new Map([[3, 'Lost.']]), project: project(plate, {
			parameters: [{ name: 'width', expression: '60' }, { name: 'half', expression: 'width / 2', comment: 'Half of it' }, { name: 'bad', expression: 'nothing + 1' }],
			materials: [steel], bodyMaterials: { 1: 1 },
		}) },
		{ id: 2, name: 'Pin', marker: undefined, project: project(pin) },
	];
	const poses = new Map<number, Pose>([
		[1, { position: [0, 0, 0], rotation: [0, 0, 0, 1] }],
		[2, { position: [10, 5, 0], rotation: [0, 0, 0, 1] }],
		[3, { position: [100, 0, 50], rotation: [0, quarter, 0, quarter] }],
	]);
	const assembly = {
		occurrences: [...poses].map(([id, pose]) => ({ id, part: id === 1 ? 1 : 2, index: id === 3 ? 2 : 1, pose })),
		joints: [], motionLinks: [], rigidGroups: [], nextId: 4,
	} as Assembly;
	const asked: number[] = [];
	const run = createCommands({
		status: () => ({}) as AgentStatus,
		whenShown: async () => {},
		screenshot: () => undefined,
		unreadable: () => undefined,
		document: () => ({
			name: 'Bench', version: 7, activePart: 1, parts, assembly,
			featureName: (feature, index) => feature.name ?? `Operation ${index + 1}`,
		}),
		part: id => parts.find(part => part.id === id),
		settled: async () => ({ poses, values: new Map() }),
		geometry: async part => {
			asked.push(part.id);
			const { bodies, records } = await build(part.project.features);
			return { bodies, records: async ids => ids.map(id => records.get(id)) };
		},
		measure: async (records, placements, picks) => {
			const bodies = new AssemblyBodies();
			try {
				for (const record of records) bodies.add(record);
				return JSON.parse(bodies.measure(JSON.stringify(placements), JSON.stringify(picks))) as MeasureReport;
			} finally {
				bodies.free();
			}
		},
		...overrides,
	}, 50_000);
	return { run, asked, parts };
}

type Found = { total: number; faces: Record<string, never>[]; edges: Record<string, never>[] };
const near = (actual: unknown, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(Number(actual) - expected) < tolerance, `${String(actual)} ≠ ${expected}`);
const fails = (promise: Promise<unknown>, code: string, message = /./) => assert.rejects(promise, (error: AgentError) => error.code === code && message.test(error.message));

test('faces are told apart by their shape', async () => {
	const [body] = (await build(plate)).bodies;
	assert.ok(hasMesh(body));
	const faces = faceShapes(body);
	const cylinders = faces.filter(({ type }) => type === 'cylinder');
	assert.deepEqual(cylinders.map(({ side, radius }) => [side, Math.round(radius! * 1e6) / 1e6]).sort(), [['inside', 6], ['outside', 4]]);
	for (const { turn } of cylinders) near(turn, 360, 0.01);
	const top = faces.find(({ normal, center }) => normal && normal.z > 0.999 && Math.abs(center.z - 10) < 1e-6)!;
	near(top.area, 60 * 40 - Math.PI * (36 + 16), 2);
	assert.equal(faces.filter(({ type }) => type === 'plane').length, 7);
	const total = edgeShapes(body);
	assert.equal(total.filter(({ type }) => type === 'line').length, 12);
	const circles = total.filter(({ type }) => type === 'circle');
	assert.equal(circles.length, 4);
	near(Math.max(...circles.map(({ length }) => length)), 12 * Math.PI);
});

test('a rounding is not a hole', async () => {
	const block = await build(plate.slice(0, 1));
	const [body] = block.bodies;
	assert.ok(hasMesh(body));
	const edge = edgeShapes(body).find(({ direction }) => direction && Math.abs(direction.z) > 0.999)!;
	const rounded = await build([plate[0], { kind: 'fillet', id: 2, edges: [{ body: 1, edge: body.edges[edge.index] }], parameters: { type: 'constant', radius: 5 }, tangentChain: false, cornerType: 'rolling_ball' } as unknown as Feature]);
	assert.ok(hasMesh(rounded.bodies[0]));
	const [round, ...others] = faceShapes(rounded.bodies[0]).filter(({ type }) => type === 'cylinder');
	assert.equal(others.length, 0);
	assert.equal(round.side, 'outside');
	near(round.radius, 5);
	near(round.turn, 90, 0.01);
});

test('a sphere and a torus are named', async () => {
	const shapes = [{ type: 'sphere', radius: 5 }, { type: 'torus', majorRadius: 10, minorRadius: 2 }];
	const found = await Promise.all(shapes.map(async shape => {
		const [body] = (await build([{ ...base, kind: 'primitive', id: 1, point: [1, 2, 3], shape } as unknown as Feature])).bodies;
		assert.ok(hasMesh(body));
		const [face] = faceShapes(body);
		return [face.type, Math.round(face.radius! * 1e4) / 1e4, ...(face.type === 'sphere' ? face.center.toArray() : [])];
	}));
	assert.deepEqual(found, [['sphere', 5, 1, 2, 3], ['torus', 2]]);
});

test('find_geometry finds a hole by its radius, and measure takes its reference', async () => {
	const { run } = host();
	const holes = await run('findGeometry', { kind: 'face', type: 'cylinder', side: 'inside', radius: { min: 6, max: 6 } }) as Found;
	assert.equal(holes.total, 1);
	const [hole] = holes.faces;
	assert.deepEqual(hole.ref, { part: 1, body: 1, face: (hole.ref as GeometryRef).face });
	assert.equal(hole.feature, 2);
	assert.deepEqual((hole.axis as { origin: Triple }).origin.slice(0, 2), [10, 5]);
	const pins = await run('findGeometry', { kind: 'face', side: 'outside' }) as Found;
	const report = await run('measure', { targets: [hole.ref, pins.faces[0].ref] }) as { items: Record<string, number>[]; between: { minimumDistance: { value: number }; centerDistance: { value: number; between: string } } };
	near(report.items[0].diameter, 12);
	near(report.items[0].area, 120 * Math.PI);
	// Half way along the axis, wherever the shortest distance is.
	assert.deepEqual((report.items[0] as unknown as { center: Triple }).center, hole.axis.origin.map((value: number, axis: number) => hole.axis.direction[axis] ? hole.center[axis] : value));
	near(report.items[1].radius, 4);
	near(report.between.centerDistance.value, Math.hypot(25, 5));
	assert.equal(report.between.centerDistance.between, 'axes');
});

test('filters by direction, operation, face and point', async () => {
	const { run } = host();
	const find = async (query: object) => await run('findGeometry', query) as Found;
	assert.equal((await find({ kind: 'face', normal: [0, 0, 5] })).total, 2, 'The top of the plate and of the pin');
	assert.equal((await find({ kind: 'face', normal: [0, 0, -1] })).total, 1);
	assert.equal((await find({ kind: 'edge', type: 'line', parallelTo: [0, 0, -2] })).total, 4);
	const upright = (await find({ kind: 'face', type: 'cylinder', parallelTo: [0, 0, 1] })).faces as unknown as { axis: { direction: number[] } }[];
	assert.ok(upright.length);
	for (const { axis } of upright) assert.deepEqual(axis.direction.map(Math.abs), [0, 0, 1]);
	assert.equal((await find({ kind: 'edge', type: 'circle', parallelTo: [0, 0, 1], radius: { min: 5, max: 7 } })).total, 2);
	assert.equal((await find({ kind: 'face', feature: 3 })).total, 2, 'The side and the end of the pin');
	const top = await find({ kind: 'face', normal: [0, 0, 1], near: [25, -15, 10] });
	near(top.faces[0].distance, 0);
	const around = await find({ kind: 'edge', face: top.faces[0].ref });
	assert.equal(around.total, 6, 'Four sides, the hole and the pin');
	const limited = await find({ kind: 'edge', limit: 3 });
	assert.deepEqual([limited.edges.length, limited.total], [3, 16]);
	const [corner] = (await find({ kind: 'edge', type: 'line', parallelTo: [0, 0, 1], near: [30, 20, 5] })).edges;
	assert.deepEqual((corner.start as Triple).slice(0, 2), [30, 20]);
});

test('a component is found and measured where it stands', async () => {
	const { run } = host();
	const { faces } = await run('findGeometry', { kind: 'face', type: 'cylinder', component: 3 }) as Found;
	assert.deepEqual((faces[0].axis as { direction: Triple }).direction.map(Math.abs), [1, 0, 0]);
	assert.equal((faces[0].ref as GeometryRef).component, 3);
	const { items: [lying] } = await run('measure', { targets: [{ component: 3, body: 1 }] }) as { items: { volume: number; bounds: { min: Triple; max: Triple } }[] };
	near(lying.volume, 36 * 30 * Math.PI);
	near(lying.bounds.min[0], 100);
	near(lying.bounds.max[0], 130);
	const [bore] = (await run('findGeometry', { kind: 'face', component: 1, side: 'inside' }) as Found).faces;
	const [shaft] = (await run('findGeometry', { kind: 'face', component: 2, side: 'outside' }) as Found).faces;
	const { between } = await run('measure', { targets: [bore.ref, shaft.ref] }) as { between: { centerDistance: { value: number } } };
	near(between.centerDistance.value, 0);
});

test('measures a body, an edge end and a point', async () => {
	const { run } = host();
	const { items: [body] } = await run('measure', { targets: [{ body: 1 }] }) as { items: Record<string, number>[] };
	const volume = 24000 - 360 * Math.PI + 16 * 20 * Math.PI;
	near(body.volume, volume);
	near(body.mass, volume * 7.85 / 1000);
	const [edge] = (await run('findGeometry', { kind: 'edge', type: 'line', parallelTo: [0, 0, 1], near: [30, 20, 5] }) as Found).edges;
	const { items, between } = await run('measure', { targets: [{ ...edge.ref as object, end: 'start' }, { point: [30, 20, 100] }] }) as { items: { position: Triple }[]; between: { minimumDistance: { value: number } } };
	near(between.minimumDistance.value, 100 - items[0].position[2]);
	const two = await run('measure', { targets: [{ component: 1, body: 1 }, { component: 2, body: 1 }] }) as { between: unknown };
	assert.match(String(two.between), /measure their faces/);
});

test('get_document describes the document in short', async () => {
	const { run, asked } = host();
	const report = await run('document', {}) as Record<string, never>;
	assert.deepEqual(report.parts, [{ id: 1, name: 'Plate', active: true }, { id: 2, name: 'Pin' }]);
	const [width, half, bad] = report.parameters as Record<string, unknown>[];
	assert.deepEqual(width, { name: 'width', expression: '60', value: 60 });
	assert.deepEqual(half, { name: 'half', expression: 'width / 2', value: 30, comment: 'Half of it' });
	assert.ok(bad.error && !('value' in bad));
	const part = report.part as { timeline: unknown[]; bodies: Record<string, unknown>[] };
	assert.deepEqual(part.timeline, [
		{ id: 1, kind: 'feature', name: 'Plate', operation: 'primitive' },
		{ id: 2, kind: 'feature', name: 'Bore', operation: 'primitive' },
		{ id: 3, kind: 'feature', name: 'Operation 3', operation: 'primitive', problem: 'Lost.' },
	]);
	assert.equal(part.bodies[0].material, 'Steel');
	assert.deepEqual(part.bodies[0].bounds, { min: [-30, -20, 0], max: [30, 20, 30], size: [60, 40, 30] });
	const { components } = report.assembly as { components: Record<string, unknown>[] };
	assert.deepEqual(components[2], { id: 3, name: 'Pin:2', part: 2, position: [100, 0, 50], angles: [0, 90, 0] });

	asked.length = 0;
	const other = await run('document', { part: 2, include: ['timeline'], items: [1] }) as Record<string, never>;
	assert.deepEqual(asked, [], 'Nothing is built for the timeline');
	assert.equal(other.assembly, undefined);
	assert.equal((other.part as { items: { data: { shape: { diameter: number } } }[] }).items[0].data.shape.diameter, 12);
});

test('operations after the timeline marker are told', async () => {
	const { run, parts } = host();
	const states = async (marker: number | null | undefined) => {
		parts[0].marker = marker;
		const { part } = await run('document', { include: ['timeline'] }) as { part: { timeline: { rolledBack?: boolean }[] } };
		return part.timeline.map(({ rolledBack }) => Boolean(rolledBack));
	};
	assert.deepEqual(await states(undefined), [false, false, false]);
	assert.deepEqual(await states(1), [false, true, true]);
	assert.deepEqual(await states(null), [true, true, true]);
});

test('what cannot be read is refused with a reason', async () => {
	const { run } = host();
	await fails(run('document', { part: 9 }), 'not_found', /1 \(Plate\), 2 \(Pin\)/);
	await fails(run('document', { items: [42] }), 'not_found');
	await fails(run('document', { include: ['secrets'] }), 'invalid_request');
	await fails(run('findGeometry', { kind: 'face', body: 5 }), 'not_found');
	await fails(run('findGeometry', { kind: 'face', type: 'line' }), 'invalid_request');
	await fails(run('findGeometry', { kind: 'edge', normal: [0, 0, 1] }), 'invalid_request');
	await fails(run('findGeometry', { kind: 'face', normal: [0, 0, 0] }), 'invalid_request');
	await fails(run('findGeometry', { kind: 'face', component: 77 }), 'not_found');
	await fails(run('measure', { targets: [] }), 'invalid_request');
	await fails(run('measure', { targets: [{ body: 1, face: { feature: 1, role: 'gone' } }] }), 'not_found', /find_geometry/);
	await fails(run('measure', { targets: [{ body: 1, edge: { faces: [] } }] }), 'invalid_request');
	await fails(run('measure', { targets: [{ part: 1, body: 1 }, { part: 2, body: 1 }] }), 'invalid_request', /different parts/);
	await fails(run('measure', { targets: [{ part: 1, body: 1 }, { component: 2, body: 1 }] }), 'invalid_request');
	await fails(run('screenshot', { only: ['1'] }), 'invalid_request');
	await fails(run('screenshot', { section: { plane: 'AB' } }), 'invalid_request');
	await fails(host({ unreadable: () => 'A document is opening.' }).run('document', {}), 'busy', /opening/);
});

test('a picture zooms to a face, an edge or a point', async () => {
	let shown: Box3 | undefined;
	const at = (workspace: 'model' | 'assembly') => {
		const { run } = host({
			status: () => ({ workspace }) as AgentStatus,
			screenshot: (_options, place) => {
				shown = place;
				return { data: '', width: 1, height: 1 };
			},
		});
		return async (zoom: object) => {
			await run('screenshot', { zoom });
			return [shown!.min, shown!.max].map(point => point.toArray().map(value => Math.round(value * 1e3) / 1e3 || 0));
		};
	};
	const bore = async (from: object) => {
		const { faces } = await host().run('findGeometry', { kind: 'face', type: 'cylinder', side: 'inside', limit: 1, ...from }) as { faces: { ref: object }[] };
		return faces[0].ref;
	};
	const model = at('model'), assembly = at('assembly');
	const hole = await bore({ part: 1 });
	const [low, high] = await model({ at: hole });
	const { faces } = await host().run('findGeometry', { kind: 'face', type: 'cylinder', side: 'inside', part: 1, limit: 1 }) as { faces: { axis: { origin: number[] }; radius: number }[] };
	const [{ axis: { origin }, radius }] = faces;
	for (const side of [0, 1]) {
		assert.ok(Math.abs((low[side] + high[side]) / 2 - origin[side]) < 0.02, 'around the middle of the hole');
		assert.ok(high[side] - low[side] > 2 * radius, 'with some of what is around it');
	}
	assert.deepEqual(await model({ at: [1, 2, 3] }), [[-9, -8, -7], [11, 12, 13]]);
	assert.deepEqual(await model({ at: [1, 2, 3], size: 4 }), [[-1, 0, 1], [3, 4, 5]]);
	const sized = await model({ at: hole, size: 6 });
	sized[0].forEach((value, axis) => assert.ok(Math.abs(sized[1][axis] - value - 6) < 2e-3));

	// The second pin lies along X, where its component stands.
	const [from, to] = await assembly({ at: { component: 3, body: 1 } });
	assert.ok(from[0] >= 85 && to[2] < 65 && from[2] > 35 && to[0] - from[0] > to[2] - from[2], JSON.stringify([from, to]));

	await fails(assembly({ at: hole }), 'invalid_request', /in a part/);
	await fails(model({ at: { component: 3, body: 1 } }), 'invalid_request', /workspace "assembly"/);
	await fails(model({ at: { part: 2, body: 1 } }), 'invalid_request', /the active one/);
	await fails(model({ at: { body: 9 } }), 'not_found', /no body 9/);
	await fails(model({ at: 'here' }), 'invalid_request');
	await fails(model({ at: [1, 2, 3], size: 0 }), 'invalid_request', /over 0/);
	await fails(host().run('screenshot', { zoom: { at: [0, 0, 0] }, fit: true }), 'invalid_request', /one of zoom, frame and fit/);
});

test('a build that takes too long is reported as busy', async () => {
	const { parts } = host();
	const run = createCommands({ ...{} as AutomationHost, unreadable: () => undefined, part: () => parts[0], document: () => ({ activePart: 1 }) as never, geometry: () => new Promise(() => {}) }, 20);
	await fails(run('findGeometry', { kind: 'face' }), 'busy', /still building/);
});

test('long data is left out', () => {
	const contents = 'x'.repeat(5000);
	assert.deepEqual(brief({ kind: 'step_import', contents, empty: [], points: new Uint8Array(9), value: 0.1 + 0.2 }),
		{ kind: 'step_import', contents: '(5000 characters left out)', points: '(9 bytes left out)', value: 0.3 });
	assert.equal((brief(new Array(300).fill(1)) as unknown[]).length, 201);
});

/** The coordinator of the active part's build. `planned` lets its steps be prepared. */
function coordinator(list = () => plate.slice(0, 1)) {
	const noop = () => {};
	const planned: ((ids: number[]) => void)[] = [];
	const model = new ModelBuildCoordinator({
		send: noop, projectFace: async () => assert.fail(), pointSource: async () => assert.fail(),
		bodyIds: () => new Promise(resolve => planned.push(resolve)),
	}, () => project(list()), () => new Map(), () => false, {
		editingFeatureId: () => undefined, normalizeMarker: noop, activeCount: () => list().length, status: () => undefined,
		blockedStatus: () => '', lostEdgesStatus: () => '',
	}, {
		states: new Map(), setState: noop, solveProjection: async () => assert.fail(), updateDrafts: async () => {},
	}, {
		setExportEnabled: noop, buildTime: noop, show: noop, status: () => ({ message: '', error: false }),
		clearSelection: noop, clearEdgeSelection: noop, pruneEdgeSelection: noop, clearScene: noop, showBodies: noop,
		releasePreview: noop, clearPreview: noop, syncSketchVisibility: noop, revealUnusedSurfaces: noop, refresh: noop, refreshConstruction: noop,
		downloadModel: noop,
	});
	return { model, planned };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test('the build tells when it is done, and keeps the meshes of the bodies that show', async () => {
	const { model, planned } = coordinator();
	await model.whenBuilt();
	let done = false;
	const rebuilt = model.rebuild();
	const waiting = model.whenBuilt().then(() => { done = true; });
	await settle();
	assert.equal(done, false, 'The steps are being prepared');
	for (const resolve of planned) resolve([1]);
	await rebuilt;
	await settle();
	assert.equal(done, false, 'The worker is building');
	const [body] = (await build(plate.slice(0, 1))).bodies;
	const answer = { type: 'mesh', revision: model.revision, placements: [], blockedFillets: [], lostEdges: [] } as const;
	model.receive({ ...answer, bodies: [body] });
	await waiting;
	assert.equal(model.displayBodies[0].mesh, body.mesh);
	model.receive({ ...answer, bodies: [{ ...body, mesh: undefined }] });
	assert.equal(model.displayBodies[0].mesh, body.mesh, 'A body that has not changed comes without its mesh');
	model.clear();
	assert.deepEqual(model.displayBodies, []);
});

test('a build that is replaced, fails or has nothing to do does not keep anyone waiting', async () => {
	let features = plate.slice(0, 1);
	const { model, planned } = coordinator(() => features);
	let done = false;
	const first = model.rebuild();
	const waiting = model.whenBuilt().then(() => { done = true; });
	const second = model.rebuild();
	for (const resolve of planned.splice(0)) resolve([1]);
	await Promise.all([first, second]);
	await settle();
	assert.equal(done, false, 'The later build is still on its way');
	model.receive({ type: 'error', revision: model.revision - 1, message: 'Old' } as never);
	await settle();
	assert.equal(done, false, 'The answer to the replaced build does not count');
	model.receive({ type: 'error', revision: model.revision, message: 'The model worker stopped.' } as never);
	await waiting;
	assert.equal(model.failed, true);

	features = plate.slice(0, 1).map(feature => ({ ...feature, suppressed: true }));
	await Promise.all([model.rebuild(), model.whenBuilt()]);
	features = [];
	await Promise.all([model.rebuild(), model.whenBuilt()]);
	assert.equal(model.building, false);
});
