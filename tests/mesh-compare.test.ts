import assert from 'node:assert/strict';
import test from 'node:test';
import { Vector3 } from 'three';
import { compareBody, compareMesh, compareTarget, summarize, type BodySurface, type Deviations } from '../frontend/src/meshCompare';
import { identityPose, type MeshPlacement } from '../frontend/src/meshReference';
import type { Point3 } from '../frontend/src/modelProtocol';
import { boxTriangles, circleOutline, extrude, meshOf, plateWithHole, revolve, type Triangle } from './meshFixtures';

const inPlace: MeshPlacement = { pose: identityPose(), scale: 1 };

/** A body as the kernel gives it: no vertex is shared by two faces, and round faces have the normals of the surface. */
function bodyOf(triangles: readonly Triangle[], normalAt?: (point: Point3, flat: Vector3) => Vector3): BodySurface {
	const positions: number[] = [], normals: number[] = [], seen = new Map<string, number>(), indices: number[] = [];
	for (const triangle of triangles) {
		const [a, b, c] = triangle.map(point => new Vector3(...point));
		const flat = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
		for (const point of triangle) {
			const normal = normalAt?.(point, flat) ?? flat;
			const key = [...point, ...normal.toArray()].map(value => value.toFixed(6)).join();
			if (!seen.has(key)) {
				seen.set(key, positions.length / 3);
				positions.push(...point);
				normals.push(...normal.toArray());
			}
			indices.push(seen.get(key)!);
		}
	}
	return { positions: Float32Array.from(positions), normals: Float32Array.from(normals), indices: Uint32Array.from(indices) };
}

/** Walls around Z have round normals; holes look inward. */
const aroundZ = (at: readonly [number, number] = [0, 0], inward = false) => ([x, y]: Point3, flat: Vector3) =>
	Math.abs(flat.z) > 0.9 || Math.hypot(x - at[0], y - at[1]) > 5 ? flat : new Vector3(x - at[0], y - at[1], 0).normalize().multiplyScalar(inward ? -1 : 1);

const plate = (at: readonly [number, number], sides: number) => extrude([[-20, -10], [20, -10], [20, 10], [-20, 10]], 0, 5, [circleOutline(3, sides, at, true)]);
const near = (actual: number | undefined, expected: number, tolerance: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const valueNear = ({ positions, values }: Deviations, ...place: number[]) => {
	let best = 0, nearest = Infinity;
	for (let index = 0; index < values.length; index++) {
		const distance = Math.hypot(positions[index * 3] - place[0], positions[index * 3 + 1] - place[1], positions[index * 3 + 2] - place[2]);
		if (distance < nearest) [best, nearest] = [values[index], distance];
	}
	return best;
};

test('an exact body is within the tolerance everywhere', async () => {
	const target = compareTarget(meshOf(plate([4, 0], 48)), true);
	const report = await compareBody(bodyOf(plate([4, 0], 72), aroundZ([4, 0], true)), [{ target, placement: inPlace }]);
	const summary = summarize([report], 0.05);
	assert.equal(summary.within, 1);
	assert.ok(summary.mean < 0.005, `${summary.mean}`);
	assert.ok(report.values.length > 10_000, 'the flat faces are measured in the middle too');
});

test('a hole that is off by 0.2 mm shows, with the right side', async () => {
	const target = compareTarget(meshOf(plate([4, 0], 96)), true);
	const report = await compareBody(bodyOf(plate([4.2, 0], 96), aroundZ([4.2, 0], true)), [{ target, placement: inPlace }]);
	const summary = summarize([report], 0.05);
	near(summary.above?.value, 0.2, 0.01);
	near(summary.below?.value, -0.2, 0.01);
	assert.ok(summary.within < 1 && summary.within > 0.9);
	// The hole of the body went to +X: there it took away what the mesh has, and left too much behind.
	assert.ok(valueNear(report, 7.2, 0, 2.5) > 0.15);
	assert.ok(valueNear(report, 1.2, 0, 2.5) < -0.15);
});

test('a hole that the body lacks shows in the middle of its flat face', async () => {
	const target = compareTarget(meshOf(plateWithHole(40, 5, 6, 48)), true);
	const solid = bodyOf(boxTriangles([-20, -20, 0], [20, 20, 5]));
	const report = await compareBody(solid, [{ target, placement: inPlace }]);
	near(valueNear(report, 0, 0, 5), -6, 0.5);
	assert.equal(summarize([report], 0.05).above, undefined);
	// The other way round, the walls of the hole are inside the body.
	const back = await compareMesh(target, inPlace, [{ ...solid, closed: true }]);
	near(valueNear(back, 6, 0, 2.5), -2.5, 0.1);
});

test('a mesh is measured where it stands and at its scale, and an open one too', async () => {
	const box = boxTriangles([0, 0, 0], [1, 1, 1]);
	const open = compareTarget(meshOf(box.filter(triangle => !triangle.every(([, , z]) => z === 0))), false);
	const placement: MeshPlacement = { pose: { position: [5, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] }, scale: 10 };
	// Turned by a quarter and ten times as big, the mesh is from -5 to 5 along X. The body stops 0.3 short of its top.
	const report = await compareBody(bodyOf(boxTriangles([-5, 0, 0], [5, 10, 9.7])), [{ target: open, placement }]);
	near(valueNear(report, 0, 5, 9.7), 0.3, 1e-3);
	near(valueNear(report, 5, 5, 5), 0, 1e-3);
});

test('a coarse mesh of a round body does not count as an error of the mesh', async () => {
	const ball = (radius: number, rows: number, sides: number) => revolve(Array.from({ length: rows + 1 }, (_, row): [number, number] => {
		const angle = Math.PI * row / rows - Math.PI / 2;
		return [row === 0 || row === rows ? 0 : radius * Math.cos(angle), radius * Math.sin(angle)];
	}), sides);
	const body = bodyOf(ball(50, 36, 72), point => new Vector3(...point).normalize());
	const back = await compareMesh(compareTarget(meshOf(ball(50, 120, 240)), true), inPlace, [{ ...body, closed: true }]);
	const { above, below } = summarize([back], 0.05);
	assert.ok((above?.value ?? 0) < 0.02 && (below?.value ?? 0) > -0.03, `${above?.value} ${below?.value}`);
});

test('progress grows to the end', async () => {
	const seen: number[] = [];
	await compareBody(bodyOf(boxTriangles([0, 0, 0], [9, 9, 9])), [{ target: compareTarget(meshOf(boxTriangles([0, 0, 0], [9, 9, 9])), true), placement: inPlace }], share => seen.push(share));
	assert.ok(seen.length > 2 && seen.every((share, index) => !index || share >= seen[index - 1]));
	assert.equal(seen.at(-1), 1);
});
