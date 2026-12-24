import assert from 'node:assert/strict';
import test from 'node:test';
import { Vector3 } from 'three';
import { addOccurrence, emptyAssembly, poseAngles, poseMatrix, type Assembly, type Joint, type JointType, type Vec3 } from '../frontend/src/assembly';
import { settleAssembly, solveAssembly, solvedValues, type AssemblySolution } from '../frontend/src/assemblySolver';
import { evaluatedJoint, savedValues } from '../frontend/src/jointEvaluation';

/** A frame at `origin` in a part, its axes the part's own. */
const point = (origin: Vec3) => ({ origin, x: [1, 0, 0] as Vec3, z: [0, 0, 1] as Vec3 });

function link(assembly: Assembly, type: JointType, parent: number, parentAt: Vec3, child: number, childAt: Vec3, extra: Partial<Joint> = {}): Joint {
	const joint: Joint = {
		id: assembly.nextId++, index: assembly.joints.length + 1, type, axis: 'z', offset: [0, 0, 0], angle: 0, values: {}, asBuilt: true,
		parent: { occurrence: parent, snap: { kind: 'fixed' }, frame: point(parentAt) },
		child: { occurrence: child, snap: { kind: 'fixed' }, frame: point(childAt) },
		...extra,
	};
	assembly.joints.push(joint);
	return joint;
}

/** Where a point of a component's part stands. */
function at(solution: AssemblySolution, occurrence: number, local: Vec3): Vector3 {
	return new Vector3(...local).applyMatrix4(poseMatrix(solution.poses.get(occurrence)!));
}

const turn = (solution: AssemblySolution, occurrence: number) => poseAngles(solution.poses.get(occurrence)!)[2];

/**
 * A four-bar linkage on the XY plane: a crank turning about the origin of the ground, a coupler, and
 * a rocker turning about a pivot `ground` along X. Each link's part runs along its X axis from its
 * pivot. Its joints: ground–crank, crank–coupler, ground–rocker, and rocker–coupler closing the loop.
 */
function fourBar(lengths: { crank: number; coupler: number; rocker: number; ground: number }, assembly = emptyAssembly()) {
	const base = assembly.occurrences.find(entry => entry.grounded) ?? addOccurrence(assembly, 1);
	const crank = addOccurrence(assembly, 2);
	const coupler = addOccurrence(assembly, 3);
	const rocker = addOccurrence(assembly, 4);
	const drive = link(assembly, 'revolute', base.id, [0, 0, 0], crank.id, [0, 0, 0], { values: { rz: 90 } });
	const elbow = link(assembly, 'revolute', crank.id, [lengths.crank, 0, 0], coupler.id, [0, 0, 0], { values: { rz: -60 } });
	const pivot = link(assembly, 'revolute', base.id, [lengths.ground, 0, 0], rocker.id, [0, 0, 0], { values: { rz: 80 } });
	const close = link(assembly, 'revolute', rocker.id, [lengths.rocker, 0, 0], coupler.id, [lengths.coupler, 0, 0], { values: { rz: 0 } });
	return { assembly, base, crank, coupler, rocker, drive, elbow, pivot, close, lengths };
}

type FourBar = ReturnType<typeof fourBar>;

/** The coupler's far end meets the rocker's tip, and each link keeps to its pivots. */
function assertClosed(bar: FourBar, solution: AssemblySolution, message = '') {
	assert.equal(solution.open.size, 0, `${message} closes`);
	for (const joint of [bar.drive, bar.elbow, bar.pivot, bar.close]) assert.equal(solution.joints.get(joint.id), 'ok', `${message} ${joint.index}`);
	const { crank, coupler, rocker, ground } = bar.lengths;
	assert.ok(at(solution, bar.coupler.id, [coupler, 0, 0]).distanceTo(at(solution, bar.rocker.id, [rocker, 0, 0])) < 1e-3, `${message} coupler meets rocker`);
	assert.ok(at(solution, bar.coupler.id, [0, 0, 0]).distanceTo(at(solution, bar.crank.id, [crank, 0, 0])) < 1e-3, `${message} coupler on the crank`);
	assert.ok(at(solution, bar.rocker.id, [0, 0, 0]).distanceTo(new Vector3(ground, 0, 0)) < 1e-6, `${message} rocker on its pivot`);
	for (const id of [bar.crank.id, bar.coupler.id, bar.rocker.id]) assert.ok(Math.abs(solution.poses.get(id)!.position[2]) < 1e-6, `${message} stays on the plane`);
}

test('a joint closing a loop moves the loop\'s joints until it fits, and says which it moved', () => {
	const bar = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 });
	const solution = solveAssembly(bar.assembly);
	assertClosed(bar, solution);
	assert.deepEqual([...solution.solved].sort(), [bar.drive.id, bar.elbow.id, bar.pivot.id, bar.close.id].sort());
	// Settled, the saved values close it, and solving again moves nothing.
	settleAssembly(bar.assembly, solution);
	const again = solveAssembly(bar.assembly);
	assertClosed(bar, again, 'settled');
	assert.equal(solvedValues(bar.assembly, again).size, 0, 'Nothing more to save');
	assert.deepEqual(again.values.get(bar.drive.id), bar.drive.values);
});

test('a held joint stays where it is held and the rest of the loop follows it round', () => {
	const bar = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 });
	settleAssembly(bar.assembly, solveAssembly(bar.assembly));
	let last = solveAssembly(bar.assembly);
	const start = last.values.get(bar.drive.id)!.rz!;
	const rockerTurns: number[] = [];
	// A crank-rocker: the crank turns all the way round, the rocker swings back and forth.
	for (let step = 1; step <= 72; step++) {
		const angle = start + step * 5;
		const solution = solveAssembly(bar.assembly, { values: new Map([[bar.drive.id, { rz: angle }]]), guess: last.values });
		assertClosed(bar, solution, `crank at ${angle}°`);
		assert.ok(Math.abs(solution.values.get(bar.drive.id)!.rz! - angle) < 1e-9, 'The held joint keeps its value');
		assert.ok(Math.abs(((turn(solution, bar.rocker.id) - turn(last, bar.rocker.id) + 540) % 360) - 180) < 15, 'The rocker moves on smoothly');
		rockerTurns.push(turn(solution, bar.rocker.id));
		last = solution;
	}
	assert.ok(Math.max(...rockerTurns) - Math.min(...rockerTurns) > 20 && Math.max(...rockerTurns) - Math.min(...rockerTurns) < 180, 'The rocker swings within a range');
	assert.ok(Math.abs(turn(last, bar.rocker.id) - turn(solveAssembly(bar.assembly), bar.rocker.id)) < 1e-3, 'A whole turn brings it back');
});

test('a big jump of a held joint keeps the mechanism on its branch', () => {
	const bar = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 });
	settleAssembly(bar.assembly, solveAssembly(bar.assembly));
	const shown = solveAssembly(bar.assembly);
	const start = shown.values.get(bar.drive.id)!.rz!;
	let stepped = shown;
	for (let step = 1; step <= 36; step++) {
		stepped = solveAssembly(bar.assembly, { values: new Map([[bar.drive.id, { rz: start + step * 5 }]]), guess: stepped.values });
	}
	const jumped = solveAssembly(bar.assembly, { values: new Map([[bar.drive.id, { rz: start + 180 }]]), guess: shown.values });
	assertClosed(bar, jumped, 'jumped');
	assert.ok(Math.abs(turn(jumped, bar.rocker.id) - turn(stepped, bar.rocker.id)) < 1e-2, `Jumped as if stepped: ${turn(jumped, bar.rocker.id)} vs ${turn(stepped, bar.rocker.id)}`);
});

test('a parameter that turns a loop far is followed from the saved values', () => {
	const evaluated = (assembly: Assembly, turn: number) => ({ ...assembly, joints: assembly.joints.map(joint => evaluatedJoint(joint, new Map([['turn', turn]]))) });
	const bar = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 });
	settleAssembly(bar.assembly, solveAssembly(bar.assembly));
	const saved = savedValues(bar.assembly.joints);
	const start = saved.get(bar.drive.id)!.rz!;
	const held = (by: number) => solveAssembly(bar.assembly, { values: new Map([[bar.drive.id, { rz: start + by }]]), guess: saved });
	bar.drive.expressions = { rz: 'turn' };
	for (const by of [90, 179.9, 180, -180, 270]) {
		const solution = solveAssembly(evaluated(bar.assembly, start + by), { guess: saved });
		assertClosed(bar, solution, `turned by ${by}`);
		assert.ok(Math.abs(turn(solution, bar.rocker.id) - turn(held(by), bar.rocker.id)) < 1e-3, `As when dragged by ${by}`);
	}

	// The same through a gear outside the loop, which turns half as far.
	delete bar.drive.expressions;
	const half = turn(held(180), bar.rocker.id);
	const gear = addOccurrence(bar.assembly, 5);
	const shaft = link(bar.assembly, 'revolute', bar.base.id, [0, 0, 50], gear.id, [0, 0, 0], { values: { rz: start / 2 }, expressions: { rz: 'turn' } });
	bar.assembly.motionLinks.push({ id: bar.assembly.nextId++, index: 1, driver: { joint: shaft.id, dof: 'rz' }, driven: { joint: bar.drive.id, dof: 'rz' }, ratio: 2, offset: 0 });
	const geared = solveAssembly(evaluated(bar.assembly, start / 2 + 90), { guess: savedValues(bar.assembly.joints) });
	assertClosed(bar, geared, 'geared');
	assert.ok(Math.abs(geared.values.get(bar.drive.id)!.rz! - start - 180) < 1e-9);
	assert.ok(Math.abs(turn(geared, bar.rocker.id) - half) < 1e-3);
});

test('a loop held past where it can close stays open and marks the joint closing it', () => {
	// Neither link turns all the way round: a crank this long stops where the coupler and rocker line up.
	const bar = fourBar({ crank: 45, coupler: 60, rocker: 40, ground: 50 });
	settleAssembly(bar.assembly, solveAssembly(bar.assembly));
	let last = solveAssembly(bar.assembly);
	assertClosed(bar, last);
	let angle = last.values.get(bar.drive.id)!.rz!;
	let stopped: AssemblySolution | undefined;
	for (let step = 0; step < 90 && !stopped; step++) {
		angle += 2;
		const solution = solveAssembly(bar.assembly, { values: new Map([[bar.drive.id, { rz: angle }]]), guess: last.values });
		if (solution.open.size) stopped = solution;
		else last = solution;
	}
	assert.ok(stopped, 'The crank comes to a dead point');
	assert.equal(stopped.joints.get(bar.close.id), 'conflict');
	assert.equal(solvedValues(bar.assembly, stopped).size, 0, 'An open loop saves nothing');
	assert.deepEqual(stopped.values.get(bar.pivot.id), last.values.get(bar.pivot.id), 'and leaves its joints where they were');
});

test('limits, expressions and pinned joints hold their values while a loop closes', () => {
	const bar = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 });
	bar.drive.values = { rz: 120 };
	bar.drive.expressions = { rz: 'crank' };
	let solution = solveAssembly(bar.assembly);
	assertClosed(bar, solution, 'expression');
	assert.equal(solution.values.get(bar.drive.id)!.rz, 120, 'A value an expression sets stays');
	assert.ok(!solution.solved.has(bar.drive.id));

	delete bar.drive.expressions;
	solution = solveAssembly(bar.assembly, { pinned: [bar.drive.id] });
	assertClosed(bar, solution, 'pinned');
	assert.equal(solution.values.get(bar.drive.id)!.rz, 120, 'A pinned joint stays');
	settleAssembly(bar.assembly, solution);

	// The rocker may not swing far: the crank stops where the rocker meets its limit.
	const rocker = solution.values.get(bar.pivot.id)!.rz!;
	bar.pivot.limits = { rz: { min: rocker - 5, max: rocker + 5 } };
	let last = solution;
	let reached = false;
	for (let angle = 125; angle < 300 && !reached; angle += 5) {
		const next = solveAssembly(bar.assembly, { values: new Map([[bar.drive.id, { rz: angle }]]), guess: last.values });
		const value = next.values.get(bar.pivot.id)!.rz!;
		assert.ok(value >= rocker - 5 - 1e-9 && value <= rocker + 5 + 1e-9, 'The rocker keeps within its limits');
		if (next.open.size) reached = true;
		else last = next;
	}
	assert.ok(reached, 'The limit stops the crank');
});

test('a slider-crank closes through two grounded components', () => {
	// A crank on one grounded block, a piston sliding along X on another, and a rod between.
	const assembly = emptyAssembly();
	const block = addOccurrence(assembly, 1);
	const guide = addOccurrence(assembly, 1);
	guide.grounded = true;
	guide.pose = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
	const crank = addOccurrence(assembly, 2);
	const rod = addOccurrence(assembly, 3);
	const piston = addOccurrence(assembly, 4);
	const drive = link(assembly, 'revolute', block.id, [0, 0, 0], crank.id, [0, 0, 0], { values: { rz: 30 } });
	link(assembly, 'revolute', crank.id, [15, 0, 0], rod.id, [0, 0, 0]);
	link(assembly, 'slider', guide.id, [0, 0, 0], piston.id, [0, 0, 0], { axis: 'x', values: { tx: 70 } });
	const pin = link(assembly, 'revolute', piston.id, [0, 0, 0], rod.id, [50, 0, 0]);
	let last = solveAssembly(assembly);
	assert.equal(last.open.size, 0);
	assert.equal(last.joints.get(pin.id), 'ok');
	for (let angle = 0; angle <= 360; angle += 15) {
		const solution = solveAssembly(assembly, { values: new Map([[drive.id, { rz: angle }]]), guess: last.values });
		assert.equal(solution.open.size, 0, `crank at ${angle}°`);
		// The piston stands where the rod reaches along X: 15 cos θ + √(50² − (15 sin θ)²).
		const radians = angle * Math.PI / 180;
		const expected = 15 * Math.cos(radians) + Math.sqrt(50 ** 2 - (15 * Math.sin(radians)) ** 2);
		const position = solution.poses.get(piston.id)!.position;
		assert.ok(Math.abs(position[0] - expected) < 1e-3 && Math.abs(position[1]) < 1e-6, `piston at ${position} for ${angle}°, not ${expected}`);
		last = solution;
	}
});

test('loops on the same ground close apart: one that cannot leaves the others alone', () => {
	const good = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 });
	const bad = fourBar({ crank: 20, coupler: 200, rocker: 40, ground: 50 }, good.assembly);
	const solution = solveAssembly(good.assembly);
	assert.deepEqual([...solution.open].sort(), [bad.drive, bad.elbow, bad.pivot, bad.close].map(joint => joint.id).sort());
	assert.equal(solution.joints.get(bad.close.id), 'conflict');
	for (const joint of [good.drive, good.elbow, good.pivot, good.close]) assert.equal(solution.joints.get(joint.id), 'ok');
	assert.deepEqual(solution.values.get(bad.elbow.id), bad.elbow.values, 'What cannot close is not bent out of shape');
	settleAssembly(good.assembly, solution);
	assert.deepEqual(bad.elbow.values, { rz: -60 });
	assert.equal(solvedValues(good.assembly, solveAssembly(good.assembly)).size, 0);
});

test('a motion link between loops closes them together', () => {
	const first = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 });
	const second = fourBar({ crank: 20, coupler: 60, rocker: 40, ground: 50 }, first.assembly);
	const { assembly } = first;
	settleAssembly(assembly, solveAssembly(assembly));
	assembly.motionLinks.push({ id: assembly.nextId++, index: 1, driver: { joint: first.drive.id, dof: 'rz' }, driven: { joint: second.drive.id, dof: 'rz' }, ratio: -1, offset: 0 });
	let last = solveAssembly(assembly);
	const start = last.values.get(first.drive.id)!.rz!;
	for (let angle = start; angle < start + 360; angle += 10) {
		last = solveAssembly(assembly, { values: new Map([[first.drive.id, { rz: angle }]]), guess: last.values });
		assertClosed(first, last, `driver at ${angle}°`);
		assertClosed(second, last, `driven at ${-angle}°`);
		assert.ok(Math.abs(last.values.get(second.drive.id)!.rz! + angle) < 1e-9);
	}
	// Held at its rocker, the second loop turns the crank of the first through the link.
	const rocker = last.values.get(second.pivot.id)!.rz!;
	const back = solveAssembly(assembly, { values: new Map([[second.pivot.id, { rz: rocker + 3 }]]), guess: last.values });
	assertClosed(first, back, 'driver driven back');
	assertClosed(second, back, 'driven held');
	assert.ok(Math.abs(back.values.get(first.drive.id)!.rz! - last.values.get(first.drive.id)!.rz!) > 0.1);
});

test('a loop with no other joint to give stays open when its one free joint moves', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1), arm = addOccurrence(assembly, 2);
	const hinge = link(assembly, 'revolute', base.id, [0, 0, 0], arm.id, [0, 0, 0]);
	link(assembly, 'rigid', base.id, [10, 0, 0], arm.id, [10, 0, 0]);
	assert.equal(solveAssembly(assembly).open.size, 0);
	assert.equal(solveAssembly(assembly, { values: new Map([[hinge.id, { rz: 10 }]]) }).open.size, 2);
});
