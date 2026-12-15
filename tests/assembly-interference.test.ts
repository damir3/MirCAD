import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pose } from '../frontend/src/assembly';
import { candidatePairs, interferenceKey, interferenceRequest, interferences, type PlacedBody } from '../frontend/src/assemblyInterference';

const at = (x: number, y = 0, z = 0): Pose => ({ position: [x, y, z], rotation: [0, 0, 0, 1] });
// A 10 mm cube's corners, enough for its bounds.
const cube = [0, 0, 0, 10, 10, 10];
const body = (occurrence: number, id: number, pose: Pose, positions = cube): PlacedBody =>
	({ occurrence, body: id, record: new Uint8Array([occurrence, id]), positions, pose });

test('only bodies of different components whose boxes meet are checked', () => {
	const bodies = [
		body(1, 1, at(0)),
		body(1, 2, at(5)), // the same component: never paired with its own bodies
		body(2, 1, at(8)), // overlaps both bodies of component 1
		body(3, 1, at(18)), // touches component 2's face only
		body(4, 1, at(100)), // far away
	];
	assert.deepEqual(candidatePairs(bodies), [[0, 2], [1, 2], [2, 3]]);
	// A turned pose counts: a quarter turn about Z puts the cube at x ∈ [−10, 0].
	const turned: Pose = { position: [0, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] };
	assert.deepEqual(candidatePairs([body(1, 1, at(-5)), body(2, 1, turned)]), [[0, 1]]);
	assert.deepEqual(candidatePairs([body(1, 1, at(-25)), body(2, 1, turned)]), []);
});

test('a request sends each record once and places each pair; results become a list, largest first', () => {
	const bodies = [body(1, 1, at(0)), body(2, 1, at(8)), body(3, 1, at(5, 5))];
	const pairs: [number, number][] = [[0, 1], [0, 2], [1, 2]];
	const request = interferenceRequest(bodies, pairs);
	assert.equal(request.records.length, 3);
	assert.deepEqual(request.pairs.map(pair => [pair.a, pair.b]), [[0, 1], [0, 2], [1, 2]]);
	assert.deepEqual(request.pairs[0].poseB, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 8, 0, 0, 1]);

	const results = [{ volume: 200 }, { volume: 1e-6 }, { failure: 'Intersect bodies: refused' }];
	const found = interferences(bodies, pairs, results);
	assert.deepEqual(found.map(entry => [entry.a.occurrence, entry.b.occurrence, entry.volume]), [[1, 2, 200], [2, 3, 0]]);
	assert.equal(found[1].failure, 'Intersect bodies: refused');
	assert.equal(interferences(bodies, pairs, results, true).length, 3, 'contact too');
	assert.equal(interferences(bodies, pairs, [null, null, null]).length, 0);
});

test('results go out of date when a part or a pose changes', () => {
	const occurrences = [{ id: 1, part: 1 }, { id: 2, part: 2 }];
	const poses = new Map([[1, at(0)], [2, at(8)]]);
	const parts = new Map([[1, 'a'], [2, 'b']]);
	const key = interferenceKey(occurrences, poses, parts);
	assert.equal(interferenceKey(occurrences, new Map(poses), new Map(parts)), key);
	assert.notEqual(interferenceKey(occurrences, new Map([[1, at(0)], [2, at(9)]]), parts), key);
	assert.notEqual(interferenceKey(occurrences, poses, new Map([[1, 'a'], [2, 'c']])), key);
});
