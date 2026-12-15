import assert from 'node:assert/strict';
import test from 'node:test';
import { Box3, Vector3 } from 'three';
import { type Assembly, explodedPoses, type Pose, readAssembly, removeOccurrences, stepProgress } from '../frontend/src/assembly';
import { autoExplode } from '../frontend/src/assemblyExplode';

const at = (x: number, y = 0, z = 0): Pose => ({ position: [x, y, z], rotation: [0, 0, 0, 1] });
const close = (actual: readonly number[], expected: readonly number[]) =>
	actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < 1e-9, `${actual} ≈ ${expected}`));

test('steps play one after another as the factor goes from 0 to 1', () => {
	assert.equal(stepProgress(0, 0, 2), 0);
	assert.equal(stepProgress(0.25, 0, 2), 0.5);
	assert.equal(stepProgress(0.25, 1, 2), 0);
	assert.equal(stepProgress(0.75, 0, 2), 1);
	assert.equal(stepProgress(0.75, 1, 2), 0.5);
	assert.equal(stepProgress(1, 1, 2), 1);
});

test('exploded poses add up the steps over the assembled ones', () => {
	const poses = new Map([[1, at(0)], [2, at(10)], [3, at(20)]]);
	const explode = {
		active: true, factor: 1,
		steps: [
			{ id: 4, index: 1, moves: [{ occurrence: 2, translation: [0, 0, 5] as [number, number, number] }, { occurrence: 3, translation: [0, 0, 5] as [number, number, number] }] },
			{ id: 5, index: 2, moves: [{ occurrence: 3, translation: [5, 0, 0] as [number, number, number] }], rotation: { pivot: [20, 0, 5] as [number, number, number], angles: [0, 0, 90] as [number, number, number] } },
		],
	};
	const shown = explodedPoses(poses, explode);
	close(shown.get(1)!.position, [0, 0, 0]);
	close(shown.get(2)!.position, [10, 0, 5]);
	// Turned about its own spot, then moved along X.
	close(shown.get(3)!.position, [25, 0, 5]);
	close(shown.get(3)!.rotation, [0, 0, Math.SQRT1_2, Math.SQRT1_2]);
	// Half way: the first step done, the second not begun.
	close(explodedPoses(poses, { ...explode, factor: 0.5 }).get(3)!.position, [20, 0, 5]);
	close(explodedPoses(poses, { ...explode, factor: 0.25 }).get(2)!.position, [10, 0, 2.5]);
	// Collapsed: as assembled.
	assert.deepEqual(explodedPoses(poses, { ...explode, active: false }), poses);
});

test('explode steps are read and kept to the components that remain', () => {
	const data = {
		occurrences: [{ id: 1, part: 1, index: 1, pose: at(0), grounded: true }, { id: 2, part: 1, index: 2, pose: at(10) }],
		joints: [], rigidGroups: [], motionLinks: [],
		explode: {
			active: true, factor: 0.5,
			steps: [
				{ id: 3, index: 1, moves: [{ occurrence: 2, translation: [0, 0, 5] }] },
				{ id: 4, index: 2, moves: [{ occurrence: 1, translation: [1, 0, 0] }, { occurrence: 2, translation: [1, 0, 0] }], rotation: { pivot: [0, 0, 0], angles: [0, 0, 45] } },
			],
		},
		nextId: 5,
	};
	const assembly: Assembly = readAssembly(data, new Set([1]));
	assert.equal(assembly.explode?.steps.length, 2);
	assert.equal(assembly.explode?.factor, 0.5);
	assert.deepEqual(assembly.explode?.steps[1].rotation, { pivot: [0, 0, 0], angles: [0, 0, 45] });
	assert.equal(readAssembly({ ...data, explode: undefined }, new Set([1])).explode, undefined);
	assert.throws(() => readAssembly({ ...data, explode: { ...data.explode, factor: 2 } }, new Set([1])), /exploded view/);
	assert.throws(() => readAssembly({ ...data, explode: { ...data.explode, steps: [{ id: 3, index: 1, moves: [{ occurrence: 9, translation: [0, 0, 1] }] }] } }, new Set([1])), /exploded view/);
	assert.throws(() => readAssembly({ ...data, explode: { ...data.explode, steps: [{ id: 3, index: 1, moves: [] }] } }, new Set([1])), /exploded view/);
	assert.throws(() => readAssembly({ ...data, nextId: 4 }, new Set([1])), /Invalid assembly/);

	removeOccurrences(assembly, [2]);
	assert.deepEqual(assembly.explode?.steps.map(step => [step.id, step.moves.map(move => move.occurrence)]), [[4, [1]]]);
});

test('auto explode moves components away from the centre, the deepest first', () => {
	const box = (x: number, y = 0, z = 0, size = 10) => new Box3(new Vector3(x, y, z), new Vector3(x + size, y + size, z + size));
	const bounds = new Map([[1, box(0)], [2, box(20)], [3, box(-20)], [4, box(2, 2, 2, 6)]]);
	const whole = new Box3();
	for (const entry of bounds.values()) whole.union(entry);
	const depth = new Map([[2, 1], [3, 2], [4, 1]]);
	const levels = autoExplode({ ids: [2, 3, 4], bounds, depth, whole });
	assert.deepEqual(levels.map(moves => moves.map(move => move.occurrence)), [[3], [2, 4]]);
	const [[left], [right, inner]] = levels;
	assert.ok(left.translation[0] < -20 && Math.abs(left.translation[1]) < 1e-9, `${left.translation}`);
	assert.ok(right.translation[0] > 20 && Math.abs(right.translation[2]) < 1e-9, `${right.translation}`);
	// At the centre: out along Z, clear of the others.
	assert.ok(Math.abs(inner.translation[0]) < 1e-9 && inner.translation[2] > 5, `${inner.translation}`);
	assert.deepEqual(autoExplode({ ids: [2], bounds, depth, whole: new Box3() }), []);
	// Away from what stays: a row beside a grounded box spreads out along the row, none toward it.
	const row = new Map([[1, box(0)], [2, box(10)], [3, box(20)]]);
	const rowWhole = box(0).union(box(20));
	const spread = autoExplode({ ids: [2, 3], bounds: row, depth: new Map(), whole: rowWhole, base: box(0) }).flat();
	assert.ok(spread.every(move => move.translation[0] > 10), JSON.stringify(spread));
	assert.ok(spread[1].translation[0] > spread[0].translation[0] + 5, 'the farther one moves farther');
});
