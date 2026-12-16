import assert from 'node:assert/strict';
import test from 'node:test';
import { Box3, Vector3 } from 'three';
import { type Assembly, dragExplodeStep, dropExplodeMoves, explodeKeyframe, movePose, type Vec3, emptyAssembly, explodedPoses, explodeTrails, setStepAngles, setStepOffset, stepOffset, type Pose, readAssembly, removeOccurrences, stepProgress } from '../frontend/src/assembly';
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

test('exploding components again takes the place of their earlier moves instead of adding to them', () => {
	const assembly = emptyAssembly();
	assembly.explode = {
		active: true, factor: 1, steps: [
			{ id: 10, index: 1, moves: [{ occurrence: 2, translation: [5, 0, 0] }, { occurrence: 3, translation: [0, 5, 0] }] },
			{ id: 11, index: 2, moves: [{ occurrence: 2, translation: [0, 0, 5] }] },
			{ id: 12, index: 3, moves: [{ occurrence: 4, translation: [1, 1, 1] }], rotation: { pivot: [0, 0, 0], angles: [0, 0, 90] } },
		],
	};
	dropExplodeMoves(assembly, [2]);
	assert.deepEqual(assembly.explode.steps.map(step => [step.id, step.moves.map(move => move.occurrence)]), [[10, [3]], [12, [4]]],
		'A step left with no moves goes; others keep the moves of components not exploded again');
	assert.deepEqual(assembly.explode.steps[1].rotation, { pivot: [0, 0, 0], angles: [0, 0, 90] });
	const none = emptyAssembly();
	dropExplodeMoves(none, [1]);
	assert.equal(none.explode, undefined);
});

test('a trail runs from where a component is assembled through each step that moved it, done by now', () => {
	const poses = new Map([[1, at(0)], [2, at(10)], [3, at(20)]]);
	const explode = {
		active: true, factor: 1, steps: [
			{ id: 10, index: 1, moves: [{ occurrence: 2, translation: [0, 0, 5] as [number, number, number] }] },
			{ id: 11, index: 2, moves: [{ occurrence: 3, translation: [5, 0, 0] as [number, number, number] }] },
			{ id: 12, index: 3, moves: [{ occurrence: 2, translation: [0, 7, 0] as [number, number, number] }] },
		],
	};
	const path = (trails: Map<number, Pose[]>, id: number) => trails.get(id)?.map(pose => pose.position);
	const all = explodeTrails(poses, explode);
	assert.deepEqual([...all.keys()].sort(), [2, 3], 'Only moved components have trails');
	assert.deepEqual(path(all, 2), [[10, 0, 0], [10, 0, 5], [10, 7, 5]], 'A turn at each step it took part in');
	assert.deepEqual(path(all, 3), [[20, 0, 0], [25, 0, 0]]);
	const half = explodeTrails(poses, { ...explode, factor: 0.5 });
	assert.deepEqual(path(half, 2), [[10, 0, 0], [10, 0, 5]], 'Halfway, only finished steps add a turn; the view adds where it shows');
	assert.deepEqual(path(half, 3), [[20, 0, 0]]);
	assert.deepEqual(path(explodeTrails(poses, explode, [1]), 1), [[0, 0, 0]], 'A component being moved has a trail from where it is');
});

test('a step is edited as a whole: one offset per axis, one turn, components taken out one by one', () => {
	const step = {
		id: 5, index: 1, moves: [
			{ occurrence: 1, translation: [0, 0, 10] as [number, number, number] },
			{ occurrence: 2, translation: [4, 0, 10] as [number, number, number] },
		],
	};
	assert.deepEqual(stepOffset(step), [undefined, 0, 10], 'Axes where the components move apart have no single value');
	setStepOffset(step, 0, 3);
	assert.deepEqual(step.moves.map(move => move.translation), [[3, 0, 10], [3, 0, 10]]);
	setStepAngles(step, [0, 0, 90], [1, 2, 3]);
	assert.deepEqual(step.rotation, { pivot: [1, 2, 3], angles: [0, 0, 90] });
	setStepAngles(step, [0, 45, 90], [9, 9, 9]);
	assert.deepEqual(step.rotation?.pivot, [1, 2, 3], 'A step keeps the pivot it turns about');
	setStepAngles(step, [0, 0, 0], [9, 9, 9]);
	assert.equal(step.rotation, undefined);

	const assembly: Assembly = { ...emptyAssembly(), explode: { active: true, factor: 1, steps: [
		step, { id: 6, index: 2, moves: [{ occurrence: 1, translation: [1, 0, 0] }] },
	] } };
	dropExplodeMoves(assembly, [1], 5);
	assert.deepEqual(assembly.explode?.steps.map(entry => entry.moves.map(move => move.occurrence)), [[2], [1]], 'Only that step loses the component');
	dropExplodeMoves(assembly, [2], 5);
	assert.deepEqual(assembly.explode?.steps.map(entry => entry.id), [6], 'A step with no components left goes');
});

test('the exploded view stands at a frame at the end of each step, and between them at none', () => {
	const steps = [1, 2, 3].map(id => ({ id, index: id, moves: [] }));
	assert.equal(explodeKeyframe({ steps }, 0), 0);
	assert.equal(explodeKeyframe({ steps }, 2 / 3), 2);
	assert.equal(explodeKeyframe({ steps }, 1), 3);
	assert.equal(explodeKeyframe({ steps }, 0.5), undefined);
	assert.equal(explodeKeyframe({ steps: [] }, 0.5), 0, 'With no steps the view is at the start');
});

test('a drag at a frame changes the step that ends there, or adds one after it', () => {
	const base = (): Assembly => ({ ...emptyAssembly(), nextId: 20, explode: { active: true, factor: 1, steps: [
		{ id: 10, index: 1, moves: [{ occurrence: 1, translation: [0, 0, 5] }] },
		{ id: 11, index: 2, moves: [{ occurrence: 2, translation: [5, 0, 0] }], rotation: { pivot: [0, 0, 0], angles: [0, 0, 90] } },
	] } });
	const ids = (assembly: Assembly) => assembly.explode?.steps.map(step => step.id);

	let assembly = base();
	dragExplodeStep(assembly, 1, [1, 3], [0, 0, 0], [0, 2, 0], [0, 0, 0]);
	assert.deepEqual(ids(assembly), [10, 11], 'Moving at the end of step 1 changes step 1');
	assert.deepEqual(assembly.explode?.steps[0].moves, [{ occurrence: 1, translation: [0, 2, 5] }, { occurrence: 3, translation: [0, 2, 0] }]);

	assembly = base();
	const added = dragExplodeStep(assembly, 2, [3], [0, 0, 0], [1, 0, 0], [0, 0, 0]);
	assert.deepEqual(ids(assembly), [10, 11, 20], 'A step that turns takes in no new components: a new step follows it');
	assert.equal(added.index, 3);

	assembly = base();
	dragExplodeStep(assembly, 1, [1], [0, 0, 0], [1, 0, 0], [0, 0, 0], true);
	assert.deepEqual(ids(assembly), [10, 20, 11], 'Adding a step puts it after the frame');
	assert.deepEqual(assembly.explode?.steps.map(step => step.index), [1, 2, 3], 'Steps after it move up one number');
	assembly = base();
	dragExplodeStep(assembly, 0, [2], [0, 0, 0], [1, 0, 0], [0, 0, 0]);
	assert.deepEqual(ids(assembly), [20, 10, 11], 'At the start, a drag adds a step before the others');
	assert.deepEqual(assembly.explode?.steps.map(step => step.index), [1, 2, 3]);
	assembly = { ...emptyAssembly(), nextId: 20 };
	dragExplodeStep(assembly, 0, [2], [0, 0, 0], [1, 0, 0], [0, 0, 0]);
	assert.deepEqual(ids(assembly), [20], 'With no steps, a drag adds the first');
});

test('a turn at a frame shows the components where the drag left them, whatever pivots it used', () => {
	const poses = new Map([[2, at(10, 0, 0)], [4, at(10, 4, 0)]]);
	for (const rotation of [undefined, { pivot: [10, 2, 0] as Vec3, angles: [0, 0, 90] as Vec3 }]) {
		const assembly: Assembly = { ...emptyAssembly(), nextId: 20, explode: { active: true, factor: 1, steps: [
			{ id: 11, index: 1, moves: [{ occurrence: 2, translation: [5, 0, 0] }, { occurrence: 4, translation: [5, 1, 0] }], ...rotation ? { rotation } : {} },
		] } };
		const shown = explodedPoses(poses, assembly.explode);
		const pivot: Vec3 = [13, 1, 2];
		const expected = [2, 4].map(id => movePose(shown.get(id)!, pivot, [1, -2, 3], [30, 0, 45]));
		dragExplodeStep(assembly, 1, [2, 4], pivot, [1, -2, 3], [30, 0, 45]);
		assert.equal(assembly.explode?.steps.length, 1, 'The turn joins the step');
		const after = explodedPoses(poses, assembly.explode);
		[2, 4].forEach((id, index) => {
			after.get(id)!.position.forEach((value, axis) => assert.ok(Math.abs(value - expected[index].position[axis]) < 1e-6, `Position of ${id}`));
			const dot = after.get(id)!.rotation.reduce((sum, value, axis) => sum + value * expected[index].rotation[axis], 0);
			assert.ok(Math.abs(Math.abs(dot) - 1) < 1e-9, `Rotation of ${id}`);
		});
	}
});
