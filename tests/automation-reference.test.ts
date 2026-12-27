import assert from 'node:assert/strict';
import test from 'node:test';
import { describeOperations } from '../frontend/src/automation/operationGuide';
import { fromBase64, toBase64 } from '../frontend/src/automation/base64';
import { readDocumentFile } from '../frontend/src/projectFile';
import { near, refused, setup, type Setup } from './automationBench';
import { binaryStl, boxTriangles, circleOutline, extrude, mesh3mf, revolve, zip3mf, type Triangle } from './meshFixtures';
import { plateDistance, scan } from './scanFixtures';
import type { MeshData } from '../frontend/src/meshData';

// Reports are JSON, and a test looks at a few of their fields.
type Report = any;

/** These fields are as expected, whatever else there is. */
const has = (actual: Report, expected: object) => assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, actual[key]])), expected);

/** 60 × 40 × 10 on XY, with a hole of 12 at [10, 5]. */
const plate = extrude([[-30, -20], [30, -20], [30, 20], [-30, 20]], 0, 10, [circleOutline(6, 96, [10, 5], true)]);
const trianglesOf = ({ positions, indices }: MeshData): Triangle[] => Array.from({ length: indices.length / 3 }, (_, triangle) =>
	[0, 1, 2].map(corner => [0, 1, 2].map(axis => positions[indices[triangle * 3 + corner] * 3 + axis])) as unknown as Triangle);

const open = (bench: Setup, data: Uint8Array, options: object = {}, name = 'plate.stl') => bench.run('openFile', { name, data: toBase64(data), use: 'reference', ...options }) as Promise<Report>;
const read = (bench: Setup, query: object) => bench.run('readReference', { reference: 1, ...query }) as Promise<Report>;
const edit = (bench: Setup, ...operations: object[]) => bench.edit(operations as never) as Promise<Report>;
const document = (bench: Setup, query: object = {}) => bench.run('document', query) as Promise<Report>;
async function withPlate(triangles = plate): Promise<Setup> {
	const bench = setup();
	await open(bench, binaryStl(triangles), { units: 'mm' });
	return bench;
}

test('an STL file is added as a reference, in one step', async () => {
	const bench = setup();
	const answer = await open(bench, binaryStl(plate));
	assert.equal(answer.created.length, 1);
	has(answer.created[0], { id: 1, kind: 'reference', name: 'plate', triangles: 400, bounds: { min: [-30, -20, 0], max: [30, 20, 10], size: [60, 40, 10] }, scale: 1, position: [0, 0, 0], rotation: [0, 0, 0] });
	assert.match(answer.notes[0], /does not say its units/);
	assert.deepEqual((await document(bench)).part.references.map(({ id, name }: Report) => [id, name]), [[1, 'plate']]);
	assert.equal((await document(bench, { include: ['timeline'] })).part.references, undefined);
	assert.deepEqual(bench.documents.history.labels, ['Import plate.stl']);
	await bench.run('history', { direction: 'undo' });
	assert.equal(bench.documents.project.references, undefined);
	await bench.run('history', { direction: 'redo' });
	assert.equal(bench.documents.project.references!.length, 1);
	near((await read(bench, { kind: 'surfaces' })).total, 7);
});

test('units and the way up are said when a file is opened', async () => {
	const bench = setup();
	const { created, notes } = await open(bench, binaryStl(boxTriangles([0, 0, 0], [1, 2, 4])), { units: 'inch', up: 'y' });
	const { bounds, scale, rotation } = created[0];
	assert.deepEqual([bounds.size, scale, notes], [[25.4, 101.6, 50.8], 25.4, undefined]);
	assert.deepEqual(rotation, [90, 0, 0]);
	const file = zip3mf({ '3D/3dmodel.model': `<model unit="centimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model" name="Lid">${mesh3mf(boxTriangles([0, 0, 0], [1, 1, 1]))}</object><object id="2" type="model" name="Base">${mesh3mf(boxTriangles([2, 0, 0], [4, 1, 1]))}</object></resources><build><item objectid="1"/><item objectid="2"/></build></model>` });
	await refused(bench, () => open(bench, file, { units: 'mm' }, 'case.3mf'), 'invalid_request', /3MF file says its units/);
	const two = await open(bench, file, {}, 'case.3mf');
	assert.deepEqual(two.created.map(({ name, bounds: { size } }: Report) => [name, size]), [['Lid', [10, 10, 10]], ['Base', [20, 10, 10]]]);
	assert.deepEqual(bench.documents.project.groups?.map(({ name, kind, items }) => [name, kind, items]), [['case', 'reference', [2, 3]]]);
});

test('a file that is no reference is refused', async () => {
	const bench = setup();
	await refused(bench, () => open(bench, binaryStl(plate), { use: 'document' }), 'invalid_request', /add it as "reference"/);
	await refused(bench, () => open(bench, new Uint8Array(4), {}, 'part.step'), 'invalid_request', /\.stl or \.3mf/);
	await refused(bench, () => open(bench, binaryStl(plate), { units: 'feet' }), 'invalid_request', /units is one of/);
	await refused(bench, () => open(bench, binaryStl(plate), { maxTriangles: 10 }), 'invalid_request', /maxTriangles/);
	await refused(bench, () => open(bench, new Uint8Array([1, 2, 3])), 'failed', /plate\.stl could not be read/);
	await refused(bench, () => bench.run('openFile', { name: 'a.step', data: '', use: 'bodies', units: 'mm' }), 'invalid_request', /for a reference/);
});

test('a large mesh is simplified when it is opened', async () => {
	const bench = setup();
	const triangles = trianglesOf(scan(plateDistance(40, 30, 8, []), [-20, -15, 0], [20, 15, 8], 0.5, 0.04));
	const { created, notes } = await open(bench, binaryStl(triangles), { units: 'mm', maxTriangles: 3000 });
	assert.ok(created[0].triangles < triangles.length * 0.7, `${created[0].triangles} of ${triangles.length}`);
	assert.match(notes[0], /^Simplified from \d+ to \d+ triangles, which moved it by up to 0\.\d+ mm\./);
});

test('the surfaces of a mesh have the sizes of the part it was made from', async () => {
	const bench = await withPlate();
	const all = await read(bench, { kind: 'surfaces' });
	assert.deepEqual([all.total, all.surfaces.map(({ type }: Report) => type).sort()], [7, ['cylinder', ...Array(6).fill('plane')]]);
	const { surfaces: [hole] } = await read(bench, { kind: 'surfaces', type: 'cylinder', parallelTo: [0, 0, 1], radius: { min: 6, max: 6 } });
	has(hole, { radius: 6, diameter: 12, length: 10, side: 'inside', turn: 360 });
	assert.deepEqual([hole.axis.from.slice(0, 2), hole.axis.to.slice(0, 2)], [[10, 5], [10, 5]]);
	const { total, surfaces: [top] } = await read(bench, { kind: 'surfaces', normal: [0, 0, 1] });
	assert.deepEqual([total, top.center[2], top.bounds.size], [1, 10, [60, 40, 0]]);
	const { surfaces } = await read(bench, { kind: 'surfaces', type: 'plane', near: [31, 0, 5], limit: 2 });
	assert.deepEqual([surfaces.length, surfaces[0].normal, surfaces[0].distance], [2, [1, 0, 0], 1]);
	assert.equal((await read(bench, { kind: 'surfaces', side: 'outside' })).total, 0);
	await edit(bench, { op: 'edit_reference', id: 1, scale: 2, position: [0, 0, 100] });
	const [scaled] = (await read(bench, { kind: 'surfaces', type: 'cylinder' })).surfaces;
	assert.deepEqual([scaled.radius, scaled.length, scaled.axis.from[2], scaled.ref], [12, 20, 120, hole.ref]);
});

test('cones, spheres and shafts are told apart', async () => {
	const ball: [number, number][] = Array.from({ length: 49 }, (_, index) => {
		const angle = -Math.PI / 2 + Math.PI * index / 48;
		return [index % 48 ? 8 * Math.cos(angle) : 0, 40 + 8 * Math.sin(angle)];
	});
	const bench = await withPlate([...revolve([[0, 0], [12, 0], [12, 10], [6, 22], [0, 22]], 96), ...revolve(ball, 96)]);
	const { surfaces } = await read(bench, { kind: 'surfaces' });
	const of = (type: string) => surfaces.find((surface: Report) => surface.type === type);
	assert.deepEqual([of('cylinder').side, of('cylinder').diameter, of('cylinder').turn], ['outside', 24, 360]);
	const { radiusFrom, radiusTo, halfAngle } = of('cone');
	assert.deepEqual([radiusFrom, radiusTo].map(value => Math.round(value * 100) / 100).sort((a, b) => a - b), [6, 12]);
	near(halfAngle, Math.atan(0.5) * 180 / Math.PI, 0.05);
	near(of('sphere').radius, 8, 0.02);
	near(of('sphere').center[2], 40, 0.02);
});

test('a scan gives few surfaces, near to those of the part', async () => {
	const bench = await withPlate(trianglesOf(scan(plateDistance(40, 30, 8, [{ x: -8, y: 0, radius: 4 }]), [-20, -15, 0], [20, 15, 8], 0.6, 0.04)));
	const { references: [{ scan: isScan, noise, tolerance }] } = (await document(bench)).part;
	assert.ok(isScan && noise > 0.02 && noise < 0.1 && tolerance >= noise);
	const { total, surfaces } = await read(bench, { kind: 'surfaces' });
	assert.equal(total, 7);
	near(surfaces.find((surface: Report) => surface.type === 'cylinder').radius, 4, 0.05);
	const { outlines } = await read(bench, { kind: 'section', plane: { axis: 'XY', offset: 4 } });
	assert.deepEqual(outlines.map(({ curves }: Report) => curves.map(({ type }: Report) => type)).sort(), [['circle'], ['line', 'line', 'line', 'line']]);
});

test('a section is told in the coordinates of a sketch', async () => {
	const bench = await withPlate();
	const { plane, outlines: [outside, hole] } = await read(bench, { kind: 'section', plane: { axis: 'XY', offset: 5 } });
	assert.deepEqual([plane.origin, outside.closed, outside.curves.map(({ length }: Report) => length)], [[0, 0, 5], true, [40, 60, 40, 60]]);
	assert.deepEqual(hole.curves, [{ curve: '2.1', type: 'circle', center: [10, 5], radius: 6, diameter: 12 }]);
	// Up in the sketch is up in the part.
	const upright = await read(bench, { kind: 'section', plane: 'YZ' });
	assert.deepEqual(upright.outlines[0].curves.map(({ from }: Report) => from[1]).sort((a: number, b: number) => a - b), [0, 0, 10, 10]);
	const onFace = await read(bench, { kind: 'section', plane: { reference: 1, near: [-20, 0, 10] } });
	assert.deepEqual([onFace.plane.origin[2], onFace.outlines.length], [10, 2]);
	const missed = await read(bench, { kind: 'section', plane: { axis: 'XY', offset: 50 } });
	assert.deepEqual([missed.outlines, /from -50 to -40 mm/.test(missed.note)], [[], true]);
	await edit(bench, { op: 'add_sketch', plane: { axis: 'XY', offset: 2 }, geometry: [{ circle: { center: [0, 0], radius: 1 } }] });
	assert.equal((await read(bench, { kind: 'section', plane: { sketch: 2 } })).plane.origin[2], 2);
});

test('a query that makes no sense is refused', async () => {
	const bench = await withPlate();
	const wrong: [object, string, RegExp][] = [
		[{ kind: 'edges' }, 'invalid_request', /kind is surfaces or section/], [{ kind: 'section' }, 'invalid_request', /needs a plane/], [{ kind: 'surfaces', plane: 'XY' }, 'invalid_request', /has no "plane"/],
		[{ reference: 9, kind: 'surfaces' }, 'not_found', /References: 1 \(plate\)/], [{ kind: 'surfaces', type: 'torus' }, 'invalid_request', /one of: plane/], [{ kind: 'surfaces', normal: [0, 0, 0] }, 'invalid_request', /no direction/],
		[{ kind: 'section', plane: { reference: 1, near: [10, 11, 5] } }, 'invalid_request', /is round/], [{ kind: 'section', plane: { sketch: 7 } }, 'invalid_request', /no sketch 7/],
	];
	for (const [query, code, message] of wrong) await refused(bench, () => read(bench, query), code, message);
	await assert.rejects(read(setup(), { kind: 'surfaces' }), /open_file adds/);
});

test('a body is drawn after the section of a mesh, with dimensions to its curves', async () => {
	const bench = await withPlate();
	const answer = await edit(bench,
		{ op: 'add_sketch', as: 's', plane: 'XY', mesh: { reference: 1, as: 'cut' }, geometry: [{ as: 'pin', circle: { center: [-15, 0], radius: 4 } }], constraints: [{ distance: ['pin.center', 'cut.1.3'], expression: 12 }] },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$s', at: [-25, -15] }, depth: 10 });
	const [sketch] = answer.created;
	assert.equal(sketch.names['cut.2.1'], 'projection:Ref-5:0');
	assert.equal(sketch.regions.length, 3);
	near(answer.bodies.added[0].volume, (60 * 40 - Math.PI * 36 - Math.PI * 16) * 10, 0.5);
	const { items: [{ data }] } = (await document(bench, { items: [2] })).part;
	has(data.meshCurves[4], { id: 'projection:Ref-5:0', reference: 1, type: 'circle', center: [10, 5], radius: 6 });
	// A sketch goes on from them in a later edit, and lets them go.
	const later = await edit(bench, { op: 'edit_sketch', id: 2, remove: ['projection:Ref-5:0'], geometry: [{ circle: { center: 'projection:Ref-3:0.start', radius: 2 }, construction: true }] });
	near(later.bodies.changed[0].volume, (60 * 40 - Math.PI * 16) * 10, 0.5);
	assert.equal((await document(bench, { items: [2] })).part.items[0].data.meshCurves.length, 4);
});

test('curves of a mesh are chosen by outline and by name', async () => {
	const bench = await withPlate();
	const { created: [sketch] } = await edit(bench, { op: 'add_sketch', plane: { reference: 1, near: [-20, 0, 10] }, mesh: [{ reference: 1, curves: ['2'] }, { reference: 1, curves: ['1.2'], as: 'edge', construction: true }] });
	assert.deepEqual([sketch.plane.origin[2], sketch.meshCurves, sketch.names, sketch.regions.length], [10, { 2.1: 'projection:Ref-1:0' }, { 'edge.1.2': 'projection:Ref-2:0' }, 1]);
	const bad = (mesh: unknown, plane: unknown = 'XY') => () => edit(bench, { op: 'add_sketch', plane, mesh });
	await refused(bench, bad({ reference: 1, curves: ['3'] }), 'invalid_operation', /no curve "3". It has: 1 \(4 curves\), 2 \(1 curve\)/);
	await refused(bench, bad({ reference: 1 }, { axis: 'XY', offset: 50 }), 'invalid_operation', /does not cut “plate”/);
	await refused(bench, bad({ reference: 5 }), 'invalid_operation', /no reference 5/);
	await refused(bench, bad({ reference: 1, loops: [1] }), 'invalid_operation', /loops/);
	await refused(bench, bad([{ reference: 1, as: 'a b' }]), 'invalid_operation', /as is a name/);
});

test('a sketch on a face of a body takes curves of a mesh too', async () => {
	const bench = await withPlate();
	const { bodies } = await edit(bench,
		{ op: 'add_feature', as: 'block', kind: 'primitive', shape: { type: 'box', length: 60, width: 40, height: 10 } },
		{ op: 'add_sketch', as: 's', plane: { face: { body: '$block', normal: [0, 0, 1] } }, mesh: { reference: 1, curves: ['2'] } },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$s', at: [10, 5] }, depth: 10, operation: 'cut' });
	near(bodies.added[0].volume, (60 * 40 - Math.PI * 36) * 10, 0.5);
});

test('construction stands on a mesh and moves with it', async () => {
	const bench = await withPlate();
	const { surfaces: [hole] } = await read(bench, { kind: 'surfaces', type: 'cylinder' });
	const { created } = await edit(bench,
		{ op: 'add_construction', mode: 'surfaceAxis', face: hole.ref },
		{ op: 'add_construction', mode: 'offsetPlane', plane: { reference: 1, near: [-20, 0, 10] }, offset: 5 },
		{ op: 'add_construction', mode: 'edgeAxis', edge: { reference: 1, edge: [30, 0, 10] } },
		{ op: 'add_construction', mode: 'twoPoints', points: [{ reference: 1, snap: [-30, -20, 0] }, { reference: 1, snap: [15, 5, 10] }] },
		{ op: 'add_construction', mode: 'midplane', planes: [{ reference: 1, near: [-30, 0, 5] }, { reference: 1, near: [30, 0, 5] }] },
		{ op: 'add_construction', mode: 'perpendicularFace', face: { reference: 1, near: [-20, 0, 10] }, at: { reference: 1, snap: [15, 5, 10] } },
		{ op: 'add_construction', mode: 'tangentPlane', face: hole.ref },
		{ op: 'add_construction', mode: 'spacePoint', point: { reference: 1, surface: hole.ref.surface }, offset: [0, 0, 1] });
	const [axis, plane, edge, line, middle, square, , point] = created;
	assert.deepEqual([axis.origin.slice(0, 2), axis.direction.map(Math.abs)], [[10, 5], [0, 0, 1]]);
	assert.equal(plane.origin[2], 15);
	assert.deepEqual([edge.origin[0], edge.origin[2], edge.direction.map(Math.abs)], [30, 10, [0, 1, 0]]);
	assert.deepEqual([line.origin, middle.origin[0], square.origin.slice(0, 2), point.point], [[-30, -20, 0], 0, [10, 5], [10, 5, 6]]);
	const wrong: [object, RegExp][] = [
		[{ mode: 'edgeAxis', edge: hole.ref }, /surfaceAxis/], [{ mode: 'surfaceAxis', face: { reference: 1, near: [-20, 0, 10] } }, /is flat/], [{ mode: 'offsetPlane', plane: hole.ref }, /is round/],
		[{ mode: 'offsetPlane', plane: { reference: 1 } }, /give "surface"/], [{ mode: 'offsetPlane', plane: { reference: 1, surface: 1e6 } }, /no surface/],
	];
	for (const [construction, message] of wrong) await refused(bench, () => edit(bench, { op: 'add_construction', ...construction }), 'invalid_operation', message);
	// What is built on it follows.
	await edit(bench, { op: 'add_feature', as: 'b', kind: 'primitive', shape: { type: 'box', length: 5, width: 5, height: 5 } },
		{ op: 'add_feature', kind: 'mirror', object: 'bodies', bodies: ['$b'], plane: { construction: middle.id }, operation: 'new' });
	const { bodies } = await edit(bench, { op: 'edit_reference', id: 1, move: [100, 0, 0] });
	assert.deepEqual(bodies.changed.map(({ bounds: { min } }: Report) => min[0]), [197.5]);
	const { deleted } = await edit(bench, { op: 'delete', kind: 'reference', id: 1, cascade: true });
	assert.equal(deleted.filter(({ kind }: Report) => kind === 'construction').length, 8);
});

test('a body is aligned to a mesh', async () => {
	const bench = await withPlate();
	const { bodies } = await edit(bench, { op: 'add_feature', as: 'b', kind: 'primitive', shape: { type: 'cylinder', diameter: 4, height: 5 } },
		{ op: 'add_feature', kind: 'align', bodies: ['$b'], from: 'origin', to: { reference: 1, snap: [15, 5, 10] } });
	const { min, max } = bodies.added[0].bounds;
	near((min[0] + max[0]) / 2, 10, 0.02);
	near((min[1] + max[1]) / 2, 5, 0.02);
	assert.ok(Math.abs(min[2] - 10) < 1e-3 || Math.abs(max[2] - 10) < 1e-3);
});

test('a reference is put in place, renamed and deleted', async () => {
	const bench = await withPlate();
	const one = async (fields: object) => (await edit(bench, { op: 'edit_reference', id: 1, ...fields })).edited[0];
	assert.deepEqual((await one({ move: [1, 2, 3] })).bounds.min, [-29, -18, 3]);
	const turned = await one({ turn: [0, 0, 90] });
	assert.deepEqual([turned.bounds.size, turned.bounds.min[2], turned.rotation], [[40, 60, 10], 3, [0, 0, 90]]);
	assert.deepEqual((await one({ position: [0, 0, 0], rotation: [0, 0, 0] })).bounds.min, [-30, -20, 0]);
	const scaled = await one({ scale: 10 });
	assert.deepEqual([scaled.bounds.size, scaled.bounds.min], [[600, 400, 100], [-300, -200, -45]]);
	// Places are where the agent has read them, before the scale.
	const back = await one({ scale: 1, place: { surface: { near: [-250, 0, 55] }, origin: { snap: [160, 50, 55] }, angle: 90 } });
	assert.deepEqual([back.bounds.min[2], back.bounds.max[2]], [0, 10]);
	const [hole] = (await read(bench, { kind: 'surfaces', type: 'cylinder' })).surfaces;
	assert.deepEqual(hole.axis.from.slice(0, 2).map(Math.abs), [0, 0]);
	assert.deepEqual([(await one({ opacity: 0.3, tolerance: 0.2 })).tolerance, (await one({ tolerance: null })).tolerance], [0.2, 0.01]);
	const wrong: [object, RegExp][] = [
		[{}, /Nothing to change/], [{ scale: 0 }, /scale is/], [{ opacity: 2 }, /opacity is/], [{ tolerance: 1000 }, /tolerance is/], [{ move: [1, 2] }, /three numbers/], [{ pivot: [0, 0, 0] }, /pivot is for turn/],
		[{ place: {} }, /place needs/], [{ place: { surface: 5 } }, /place on the mesh/], [{ place: { surface: { near: [0, 0, 0] } }, position: [0, 0, 0] }, /Give place, or/],
	];
	for (const [fields, message] of wrong) await refused(bench, () => one(fields), 'invalid_operation', message);
	await refused(bench, () => one({ size: 1 }), 'invalid_request', /no "size"/);
	await refused(bench, () => edit(bench, { op: 'edit_reference', id: 4, scale: 1 }), 'invalid_operation', /There are: 1 \(plate\)/);
	await edit(bench, { op: 'rename', kind: 'reference', id: 1, name: 'Old lid' });
	assert.equal((await document(bench)).part.references[0].name, 'Old lid');
	const { deleted } = await edit(bench, { op: 'delete', kind: 'reference', id: 1 });
	assert.deepEqual(deleted, [{ kind: 'reference', id: 1, name: 'Old lid' }]);
	assert.equal((await document(bench)).part.references, undefined);
});

test('curves of a mesh stay when it moves, until the sketch takes them anew', async () => {
	const bench = await withPlate();
	await edit(bench, { op: 'add_sketch', as: 's', plane: 'XY', mesh: { reference: 1, as: 'cut' } }, { op: 'add_feature', kind: 'extrusion', profile: { sketch: '$s', at: [-25, -15] }, depth: 10 });
	const { bodies, edited: [moved] } = await edit(bench, { op: 'edit_reference', id: 1, move: [7, 0, 0] });
	assert.deepEqual([moved.sketchesCutBefore, bodies.changed], [[{ id: 2, name: 'Sketch 1' }], undefined]);
	assert.match(moved.note, /update_mesh/);
	const updated = await edit(bench, { op: 'edit_sketch', id: 2, update_mesh: true });
	assert.deepEqual([updated.bodies.changed[0].bounds.min, updated.edited[0].keptAsCut], [[-23, -20, 0], undefined]);
	// Moved away along the normal, the mesh has nothing there.
	const { edited: [kept] } = await edit(bench, { op: 'edit_reference', id: 1, move: [0, 0, 50] }, { op: 'edit_sketch', id: 2, update_mesh: true }).then(({ edited }) => ({ edited: edited.filter(({ id }: Report) => id === 2) }));
	assert.equal(kept.keptAsCut.length, 5);
	await edit(bench, { op: 'add_sketch', plane: 'XY', geometry: [{ circle: { center: [0, 0], radius: 1 } }] });
	await refused(bench, () => edit(bench, { op: 'edit_sketch', id: 4, update_mesh: true }), 'invalid_operation', /no curves of a mesh/);
});

test('a document keeps its meshes in the file', async () => {
	const bench = await withPlate();
	await edit(bench, { op: 'add_sketch', plane: 'XY', mesh: { reference: 1 } });
	const { data } = await bench.run('saveCopy', {}) as { data: string };
	const saved = await readDocumentFile(fromBase64(data).buffer);
	assert.equal(saved.meshes?.size, 1);
	const other = setup();
	await other.run('openFile', { name: 'plate.mircad', data });
	assert.equal((await read(other, { kind: 'surfaces' })).total, 7);
	assert.equal((await document(other, { items: [2] })).part.items[0].data.meshCurves.length, 5);
});

test('the example of the guide works', async () => {
	const bench = await withPlate();
	const { kinds: { reference: guide } } = describeOperations(['reference']) as { kinds: { reference: { example: Report[] } } };
	const { bodies, created } = await edit(bench, ...guide.example);
	near(bodies.added[0].volume, (60 * 40 - Math.PI * 36) * 10, 0.5);
	assert.equal(created.length, 3);
});
