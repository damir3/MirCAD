import assert from 'node:assert/strict';
import test from 'node:test';
import { Vector3 } from 'three';
import type { MeshData } from '../frontend/src/meshData';
import { createMeshOperations } from '../frontend/src/meshOperations';
import { defaultTolerance, findRegions, meshAccuracy } from '../frontend/src/meshRecognition';
import { MeshRegions } from '../frontend/src/meshRegion';
import { ScanRegions } from '../frontend/src/meshScan';
import type { MeshFrame, SectionCurve, SectionLoop } from '../frontend/src/meshSection';
import { prepareMesh } from '../frontend/src/meshShape';
import { simplifyMesh } from '../frontend/src/meshSimplify';
import { simplifyTolerance } from '../frontend/src/referenceFile';
import type { Point3 } from '../frontend/src/modelProtocol';
import { circleOutline, extrude, meshOf, plateWithHole, revolve } from './meshFixtures';
import { normalNumbers, plateDistance, randomNumbers, scan, without } from './scanFixtures';

const plate = plateDistance(40, 30, 8, [{ x: -8, y: 0, radius: 4 }, { x: 10, y: 5, radius: 1.5 }]);
const scanPlate = (noise: number, step = 0.5, seed = 1) => scan(plate, [-20, -15, 0], [20, 15, 8], step, noise, seed);
const noisy = scanPlate(0.1);

function recognizer(data: MeshData, tolerance?: number) {
	const { neighbors, info } = prepareMesh(data);
	const accuracy = meshAccuracy(info.noise, 1, tolerance);
	return { data, info, accuracy, regions: findRegions({ data, neighbors, size: Math.max(...info.max.map((value, axis) => value - info.min[axis])) }, accuracy) };
}

/** The triangle whose middle is nearest to a point. */
function triangleAt({ positions, indices }: MeshData, ...point: number[]): number {
	let best = -1, nearest = Infinity;
	for (let at = 0; at < indices.length; at += 3) {
		const away = Math.hypot(...point.map((value, axis) => (positions[indices[at] * 3 + axis] + positions[indices[at + 1] * 3 + axis] + positions[indices[at + 2] * 3 + axis]) / 3 - value));
		if (away < nearest) [best, nearest] = [at / 3, away];
	}
	return best;
}

const near = (actual: number, expected: number, tolerance: number) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const close = (actual: readonly number[], expected: readonly number[], tolerance: number) => actual.forEach((value, index) => near(value, expected[index], tolerance));
const alike = (a: Point3, b: Point3, degrees: number) => assert.ok(Math.abs(new Vector3(...a).dot(new Vector3(...b))) > Math.cos(degrees * Math.PI / 180), `${a} is not along ${b}`);

const level = (z: number): MeshFrame => ({ origin: [0, 0, z], x: [1, 0, 0], y: [0, 1, 0] });

async function cut(data: MeshData, frame: MeshFrame, tolerance?: number): Promise<SectionLoop[]> {
	const operations = createMeshOperations();
	await operations.prepare('mesh', data);
	return operations.section('mesh', frame, tolerance);
}

const kind = (curve: SectionCurve) => curve[0].type !== 'arc' ? curve[0].type : Math.abs(curve[0].sweep) > 6.283 ? 'circle' : 'arc';
const kinds = ({ closed, curves }: SectionLoop) => `${closed ? '' : 'open '}${curves.map(kind).sort().join(' ')}`;
const circles = (loops: readonly SectionLoop[]) => loops.flatMap(({ curves }) => curves).flatMap(curve => curve[0].type === 'arc' ? [curve[0]] : []).sort((a, b) => b.radius - a.radius);
const corners = ({ curves }: SectionLoop) => curves.flatMap(curve => curve[0].type === 'line' ? [curve[0].a] : []);

test('the noise of a scan is measured, and meshes that programs make have none', () => {
	for (const noise of [0.02, 0.05, 0.1]) near(prepareMesh(scanPlate(noise)).info.noise, noise, noise * 0.2);
	const ball = scan((x, y, z) => Math.hypot(x, y, z) - 8, [-8, -8, -8], [8, 8, 8], 0.6, 0.05);
	near(prepareMesh(ball).info.noise, 0.05, 0.01);
	const made = [
		scanPlate(0), meshOf(plateWithHole(40, 6, 3, 96)), meshOf(extrude(circleOutline(5, 300), 0, 10)),
		meshOf(revolve(Array.from({ length: 41 }, (_, row): [number, number] => [row % 40 ? 9 * Math.cos(Math.PI * (row / 40 - 0.5)) : 0, 9 * Math.sin(Math.PI * (row / 40 - 0.5))]), 80)),
	];
	for (const data of made) assert.equal(prepareMesh(data).info.noise, 0);
});

test('a scan has no edges to draw, but its holes are counted', () => {
	const { edges, info, normals } = prepareMesh(noisy);
	assert.equal(edges.length, 0);
	assert.equal(normals!.length, noisy.positions.length / 3 * 4);
	// It is lit as if it had no noise.
	const top = noisy.indices[triangleAt(noisy, 0, 10, 8) * 3];
	assert.ok(normals![top * 4 + 2] > 120);
	assert.equal(info.openEdges, 0);
	const open = prepareMesh(without(noisy, (x, y) => Math.hypot(x, y - 10) < 2));
	assert.equal(open.edges.length, 0);
	assert.ok(open.info.openEdges > 10);
	const exact = prepareMesh(scanPlate(0));
	assert.ok(exact.edges.length > 0);
	assert.equal(exact.normals, undefined);
});

test('the tolerance comes from the noise, and the user can set another', () => {
	assert.equal(defaultTolerance(0), 0.01);
	assert.equal(defaultTolerance(0.001), 0.01);
	assert.equal(defaultTolerance(0.1), 0.4);
	assert.equal(defaultTolerance(0.0263), 0.11);
	// The noise is in inches, the tolerance in millimeters.
	assert.deepEqual(meshAccuracy(0.004, 25.4), { tolerance: 0.41, noise: 0.004 });
	assert.deepEqual(meshAccuracy(0.1, 1, 0.8), { tolerance: 0.8, noise: 0.1 });
	assert.deepEqual(meshAccuracy(0.1, 1, 0.01), { tolerance: 0.01, noise: 0 });
	assert.deepEqual(meshAccuracy(0, 1, 0.02), { tolerance: 0.02, noise: 0 });
	assert.deepEqual(meshAccuracy(0, 2, 0.4), { tolerance: 0.4, noise: 0.05 });
	assert.ok(recognizer(noisy).regions instanceof ScanRegions);
	assert.ok(recognizer(noisy, 0.01).regions instanceof MeshRegions);
});

test('with 0.1 mm of noise a hole is a cylinder whose diameter is right to 0.1 mm', () => {
	for (const seed of [1, 2, 3]) {
		const { data, regions } = recognizer(scanPlate(0.1, 0.5, seed));
		for (const [x, y, radius] of [[-8, 0, 4], [10, 5, 1.5]]) {
			const hole = regions.at(triangleAt(data, x + radius, y, 4));
			assert.equal(hole.shape.kind, 'cylinder');
			if (hole.shape.kind !== 'cylinder') return;
			near(hole.shape.radius * 2, radius * 2, 0.1);
			close(hole.shape.origin.slice(0, 2), [x, y], 0.05);
			alike(hole.shape.direction, [0, 0, 1], 1);
			near(hole.extent![1] - hole.extent![0], 8, 1.2);
			// The faces at both ends give it centers, as corners and edges of a scan are ragged.
			const { circles: ends, corners: none, edges } = regions.features(hole);
			assert.deepEqual([none.length, edges.length], [0, 0]);
			assert.equal(ends.length, 2);
			for (const end of ends) close(end.center, [x, y, end.center[2] > 4 ? 8 : 0], 0.1);
		}
	}
});

test('faces, a sphere and a cone of a scan are found where they are', () => {
	const { data, regions } = recognizer(noisy);
	for (const [point, direction] of [[[0, 10, 8], [0, 0, 1]], [[20, 0, 4], [1, 0, 0]], [[0, -15, 4], [0, -1, 0]]] as [Point3, Point3][]) {
		const face = regions.at(triangleAt(data, ...point));
		assert.equal(face.shape.kind, 'plane');
		if (face.shape.kind !== 'plane') return;
		assert.ok(new Vector3(...face.shape.direction).dot(new Vector3(...direction)) > Math.cos(1 * Math.PI / 180));
		near(new Vector3(...face.shape.origin).sub(new Vector3(...point)).dot(new Vector3(...direction)), 0, 0.03);
	}
	const top = regions.at(triangleAt(data, 0, 10, 8));
	assert.ok(top.triangles.length > 8000, `${top.triangles.length} triangles`);
	assert.equal(new Set(top.triangles).size, top.triangles.length);

	const ball = recognizer(scan((x, y, z) => Math.hypot(x, y, z) - 8, [-8, -8, -8], [8, 8, 8], 0.5, 0.1));
	const { shape: sphere } = ball.regions.at(0);
	assert.equal(sphere.kind, 'sphere');
	if (sphere.kind === 'sphere') near(sphere.radius, 8, 0.03);

	const slope = 0.7;
	const cone = recognizer(scan((x, y, z) => Math.max((Math.hypot(x, y) - (12 - z * slope)) * Math.cos(Math.atan(slope)), -z, z - 10), [-12, -12, 0], [12, 12, 10], 0.5, 0.1));
	const { shape } = cone.regions.at(triangleAt(cone.data, 8.5, 0, 5));
	assert.equal(shape.kind, 'cone');
	if (shape.kind !== 'cone') return;
	near(shape.angle, Math.atan(slope), 0.01);
	close(shape.origin, [0, 0, 12 / slope], 0.3);
});

test('points that a scanner put far away do not move a surface or a section', async () => {
	const random = randomNumbers(5), stray = normalNumbers(6);
	const positions = noisy.positions.slice();
	for (let vertex = 0; vertex < positions.length / 3; vertex++) {
		if (random() < 0.01) for (let axis = 0; axis < 3; axis++) positions[vertex * 3 + axis] += 1.5 * stray();
	}
	const data = { positions, indices: noisy.indices };
	const { regions } = recognizer(data);
	const hole = regions.at(triangleAt(data, -4, 0, 4));
	assert.equal(hole.shape.kind, 'cylinder');
	if (hole.shape.kind === 'cylinder') near(hole.shape.radius, 4, 0.05);
	const loops = await cut(data, level(4));
	assert.deepEqual(loops.map(kinds).sort(), ['circle', 'circle', 'line line line line']);
	near(circles(loops)[0].radius, 4, 0.05);
});

test('a section of a scan has the lines and circles that were scanned', async () => {
	for (const [step, seed] of [[0.5, 1], [0.5, 2], [0.25, 3], [1, 4]]) {
		const loops = await cut(scanPlate(0.1, step, seed), level(4));
		assert.deepEqual(loops.map(kinds).sort(), ['circle', 'circle', 'line line line line'], `step ${step}`);
		const [large, small] = circles(loops);
		near(large.radius * 2, 8, 0.1);
		near(small.radius * 2, 3, 0.1);
		close(large.center, [-8, 0], 0.05);
		for (const corner of corners(loops.find(({ curves }) => curves.length === 4)!)) close(corner.map(Math.abs), [20, 15], 0.12);
	}
});

test('a sketch on a face of a scan gets the outline of the face, not its bumps', async () => {
	for (const z of [0, 8]) {
		const loops = await cut(noisy, level(z));
		assert.deepEqual(loops.map(kinds).sort(), ['circle', 'circle', 'line line line line'], `at ${z}`);
		near(circles(loops)[0].radius, 4, 0.05);
	}
});

test('rounded and beveled corners of a scan are kept, sharp ones stay sharp', async () => {
	const rounded = scan((x, y, z) => {
		const dx = Math.abs(x) - 15, dy = Math.abs(y) - 10;
		return Math.max(Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - 5, -z, z - 8);
	}, [-20, -15, 0], [20, 15, 8], 0.5, 0.03);
	const [loop] = await cut(rounded, level(4));
	assert.equal(kinds(loop), 'arc arc arc arc line line line line');
	for (const { radius } of circles([loop])) near(radius, 5, 0.25);
	const beveled = scan((x, y, z) => Math.max(plate(x, y, z), (x + y - 33) * Math.SQRT1_2), [-20, -15, 0], [20, 15, 8], 0.5, 0.03);
	const outline = (await cut(beveled, level(4))).find(({ curves }) => curves.length > 1)!;
	assert.equal(kinds(outline), 'line line line line line');
	const points = corners(outline);
	for (const corner of [[20, 13], [18, 15]]) assert.ok(points.some(([x, y]) => Math.hypot(x - corner[0], y - corner[1]) < 0.15), `no corner at ${corner}`);
});

test('a small gap in a scan is bridged, a large one leaves the outline open', async () => {
	const cracked = await cut(without(noisy, (x, y) => Math.abs(x) < 1.2 && y < -10), level(4));
	assert.deepEqual(cracked.map(kinds).sort(), ['circle', 'circle', 'line line line line']);
	const torn = await cut(without(noisy, (x, y) => Math.abs(x) < 8 && y < -10), level(4));
	assert.deepEqual(torn.map(kinds).sort(), ['circle', 'circle', 'open line line line line line']);
	const partial = await cut(without(noisy, (x, y, z) => Math.hypot(x + 8, y) < 4.6 && x < -11 && z > 2 && z < 6), level(4));
	const arc = partial.find(({ closed }) => !closed)!;
	assert.equal(kinds(arc), 'open arc');
	near(circles([arc])[0].radius, 4, 0.08);
});

test('a crack in an exact mesh is closed, and its outline is as exact as before', async () => {
	// One side of the slit is 0.02 mm away from the other.
	const block = extrude([[0, 0], [20, 0], [20, 10], [0, 10]], 0, 5).map(triangle => triangle.map(([x, y, z]): Point3 => [x, y, z]) as unknown as typeof triangle);
	const open = block.map(triangle => triangle.every(([x]) => x === 20) ? triangle.map(([x, y, z]): Point3 => [x, y === 0 ? 0.02 : y, z]) as unknown as typeof triangle : triangle);
	const [loop, ...rest] = await cut(meshOf(open), level(2));
	assert.equal(rest.length, 0);
	assert.equal(loop.closed, true);
	assert.ok(loop.curves.every(curve => curve[0].type === 'line'));
});

test('a mesh is simplified to a number of triangles, or as far as the tolerance lets it', async () => {
	const { data, error } = await simplifyMesh(noisy, 10_000, 1);
	const { info } = prepareMesh(data);
	near(info.triangles, 10_000, 100);
	assert.ok(error < 0.5);
	assert.equal(info.openEdges, 0);
	assert.equal(Math.max(...data.indices), data.positions.length / 3 - 1);
	const loops = await cut(data, level(4));
	assert.deepEqual(loops.map(kinds).sort(), ['circle', 'circle', 'line line line line']);
	near(circles(loops)[0].radius * 2, 8, 0.1);
	const careful = await simplifyMesh(noisy, 1000, 0.05);
	assert.ok(careful.error <= 0.05);
	assert.ok(careful.data.indices.length / 3 > 5000);
});

test('a simplified scan has the same surfaces, near to where they were', async () => {
	for (const [noise, seed, share] of [[0.04, 1, 0.6], [0.1, 1, 0.2], [0.1, 3, 0.2]]) {
		const mesh = scanPlate(noise, 0.5, seed), triangles = mesh.indices.length / 3;
		const { data } = await simplifyMesh(mesh, triangles / 10, simplifyTolerance(prepareMesh(mesh).info.noise), true);
		assert.ok(data.indices.length / 3 < triangles * share, `${data.indices.length / 3} of ${triangles}`);
		const operations = createMeshOperations();
		const { info } = await operations.prepare('mesh', data);
		assert.equal(info.openEdges, 0);
		const { surfaces } = await operations.surfaces({ hash: 'mesh', scale: 1, pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } }, undefined);
		assert.equal(surfaces.filter(({ shape }) => shape.kind === 'plane').length, 6);
		const holes = surfaces.flatMap(({ shape }) => shape.kind === 'cylinder' ? [shape.radius * 2] : []).sort((a, b) => b - a);
		assert.equal(holes.length, 2);
		close(holes, [8, 3], 0.1);
	}
});

test('the worker simplifies a mesh it has read, and goes on with the new one', async () => {
	const operations = createMeshOperations();
	await operations.prepare('large', noisy);
	const kept = await operations.simplify('large', 20_000, 1, false);
	assert.match(kept.hash, /^[0-9a-f]{64}$/);
	near(kept.prepared.info.triangles, 20_000, 100);
	assert.equal((await operations.section(kept.hash, level(4))).length, 3);
	assert.equal((await operations.section('large', level(4))).length, 3);
	const again = await operations.simplify('large', 20_000, 1, true);
	assert.equal(again.hash, kept.hash);
	await assert.rejects(operations.section('large', level(4)), /not ready/);
});
