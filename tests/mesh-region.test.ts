import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4, Vector3 } from 'three';
import type { MeshData } from '../frontend/src/meshData';
import { MeshRegions, regionFeatures, type MeshTopology } from '../frontend/src/meshRegion';
import { prepareMesh, triangleNormal } from '../frontend/src/meshShape';
import type { Point3 } from '../frontend/src/modelProtocol';
import { boxTriangles, extrude, meshOf, plateWithHole, revolve, turned, type Triangle } from './meshFixtures';

function topology(triangles: readonly Triangle[]): MeshTopology {
	const data = meshOf(triangles);
	const { neighbors, info } = prepareMesh(data);
	return { data, neighbors, size: Math.max(...info.max.map((value, axis) => value - info.min[axis])) };
}

/** The triangle whose middle is nearest to a point. */
function triangleAt({ positions, indices }: MeshData, ...point: number[]): number {
	const target = new Vector3(...point as [number, number, number]);
	let best = -1, nearest = Infinity;
	for (let triangle = 0; triangle < indices.length / 3; triangle++) {
		const middle = [0, 1, 2].reduce((sum, corner) => sum.add(new Vector3().fromArray(positions, indices[triangle * 3 + corner] * 3)), new Vector3()).divideScalar(3);
		const distance = middle.distanceTo(target);
		if (distance < nearest) [best, nearest] = [triangle, distance];
	}
	return best;
}

const close = (actual: readonly number[], expected: readonly number[], tolerance = 1e-3) =>
	assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) <= tolerance), `${actual} is not ${expected}`);
const alike = (a: Point3, b: Point3) => assert.ok(Math.abs(new Vector3(...a).dot(new Vector3(...b))) > 1 - 1e-6, `${a} is not along ${b}`);

test('a flat face is one plane region with its corners and edges', () => {
	const mesh = topology(boxTriangles([0, 0, 0], [10, 20, 30]));
	const region = new MeshRegions(mesh).at(triangleAt(mesh.data, 5, 10, 30));
	assert.equal(region.shape.kind, 'plane');
	assert.equal(region.triangles.length, 2);
	if (region.shape.kind !== 'plane') return;
	close(region.shape.origin, [5, 10, 30]);
	close(region.shape.direction, [0, 0, 1]);
	const { corners, edges, circles } = regionFeatures(mesh, region);
	assert.deepEqual([corners.length, edges.length, circles.length], [4, 4, 0]);
});

test('a hole is a cylinder with its exact radius, also when its facets are coarse', () => {
	for (const sides of [12, 13, 24, 96]) {
		const mesh = topology(plateWithHole(40, 6, 3, sides));
		const regions = new MeshRegions(mesh);
		const hole = regions.at(triangleAt(mesh.data, 3, 0, 3));
		assert.equal(hole.shape.kind, 'cylinder', `${sides} sides`);
		if (hole.shape.kind !== 'cylinder') return;
		assert.ok(Math.abs(hole.shape.radius - 3) < 1e-4);
		alike(hole.shape.direction, [0, 0, 1]);
		close(hole.shape.origin, [0, 0, 3]);
		assert.equal(hole.triangles.length, sides * 2);
		close(hole.extent!, [-3, 3]);
		const top = regions.at(triangleAt(mesh.data, 15, 15, 6));
		assert.equal(top.shape.kind, 'plane');
		const { circles, corners } = regionFeatures(mesh, top);
		assert.deepEqual([circles.length, corners.length], [1, 4]);
		close(circles[0].center, [0, 0, 6]);
		assert.ok(Math.abs(circles[0].radius - 3) < 1e-4);
	}
});

test('the sides of a polygon stay flat', () => {
	for (const sides of [4, 6, 8]) {
		const outline = Array.from({ length: sides }, (_, index): [number, number] => [5 * Math.cos(2 * Math.PI * index / sides), 5 * Math.sin(2 * Math.PI * index / sides)]);
		const mesh = topology(extrude(outline, 0, 10));
		const middle = Math.PI / sides;
		const region = new MeshRegions(mesh).at(triangleAt(mesh.data, 5 * Math.cos(middle) ** 2, 5 * Math.cos(middle) * Math.sin(middle), 5));
		assert.equal(region.shape.kind, 'plane', `${sides} sides`);
	}
});

test('a flat side and the round corners it runs into are told apart', () => {
	const outline: [number, number][] = [];
	for (const [x, y, from] of [[8, 8, 0], [-8, 8, 90], [-8, -8, 180], [8, -8, 270]]) {
		for (let step = 0; step <= 6; step++) {
			const angle = (from + step * 15) * Math.PI / 180;
			outline.push([x + 2 * Math.cos(angle), y + 2 * Math.sin(angle)]);
		}
	}
	const mesh = topology(extrude(outline, 0, 5));
	const regions = new MeshRegions(mesh);
	const side = regions.at(triangleAt(mesh.data, 10, 0, 2.5));
	assert.equal(side.shape.kind, 'plane');
	assert.equal(side.triangles.length, 2);
	const corner = regions.at(triangleAt(mesh.data, 8 + Math.SQRT2, 8 + Math.SQRT2, 2.5));
	assert.equal(corner.shape.kind, 'cylinder');
	assert.equal(corner.triangles.length, 12);
	if (corner.shape.kind !== 'cylinder') return;
	assert.ok(Math.abs(corner.shape.radius - 2) < 1e-4);
	close(corner.shape.origin, [8, 8, 2.5]);
});

test('a sphere and a cone are recognized wherever they stand', () => {
	const place = new Matrix4().makeRotationAxis(new Vector3(1, 2, 3).normalize(), 0.7).setPosition(30, -20, 10);
	const ball = topology(turned(revolve(Array.from({ length: 13 }, (_, index): [number, number] => {
		const angle = -Math.PI / 2 + Math.PI * index / 12;
		return [index % 12 ? 7 * Math.cos(angle) : 0, 7 * Math.sin(angle)];
	}), 24), place));
	const seed = triangleAt(ball.data, ...new Vector3(7, 0, 1).applyMatrix4(place).toArray());
	const sphere = new MeshRegions(ball).at(seed);
	assert.equal(sphere.shape.kind, 'sphere');
	assert.equal(sphere.triangles.length, ball.data.indices.length / 3);
	if (sphere.shape.kind === 'sphere') {
		assert.ok(Math.abs(sphere.shape.radius - 7) < 1e-3);
		close(sphere.shape.origin, [30, -20, 10]);
	}
	const sink = topology(turned(revolve([[0, 0], [2, 0], [6, 4], [0, 4]], 24), place));
	const cone = new MeshRegions(sink).at(triangleAt(sink.data, ...new Vector3(4, 0, 2).applyMatrix4(place).toArray()));
	assert.equal(cone.shape.kind, 'cone');
	if (cone.shape.kind !== 'cone') return;
	assert.ok(Math.abs(cone.shape.angle - Math.PI / 4) < 1e-4);
	close(cone.shape.origin, new Vector3(0, 0, -2).applyMatrix4(place).toArray());
	alike(cone.shape.direction, new Vector3(0, 0, 1).transformDirection(place).toArray());
});

test('every triangle of a region finds the same region', () => {
	const mesh = topology(plateWithHole(40, 6, 3, 24));
	const regions = new MeshRegions(mesh);
	const kinds = new Set<object>();
	for (let triangle = 0; triangle < mesh.data.indices.length / 3; triangle++) {
		const region = regions.at(triangle);
		assert.ok(region.triangles.includes(triangle));
		if (region.shape.kind === 'plane') assert.ok(triangleNormal(mesh.data, triangle).dot(new Vector3(...region.shape.direction)) > 0.999);
		kinds.add(region);
	}
	assert.equal(kinds.size, 7);
});
