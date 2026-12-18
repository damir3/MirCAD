import assert from 'node:assert/strict';
import test from 'node:test';
import {
	addOccurrence, emptyAssembly, poseAngles, poseMatrix, transformFrame, type Assembly, type Frame, type Joint, type Occurrence, type Pose,
} from '../frontend/src/assembly';
import { fixedSnapFrame, originSnaps } from '../frontend/src/align';
import { alignedPose, alignGroup, applyAlign } from '../frontend/src/assemblyAlign';
import { solveAssembly } from '../frontend/src/assemblySolver';

const near = (actual: readonly number[], expected: readonly number[], tolerance = 1e-6) =>
	assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) < tolerance), `${actual} ≉ ${expected}`);

const top: Frame = { origin: [0, 0, 10], x: [1, 0, 0], z: [0, 0, 1] };
const bottom: Frame = { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, -1] };
const at = (x: number, y = 0, z = 0): Pose => ({ position: [x, y, z], rotation: [0, 0, 0, 1] });
const world = (frame: Frame, occurrence: Occurrence) => transformFrame(frame, poseMatrix(occurrence.pose));

/** The draft joint Align keeps its alignment in: rigid, From on the child, To on the parent. */
function draft(child: Occurrence, parent: Occurrence, extra: Partial<Joint> = {}): Joint {
	return {
		id: 0, index: 0, type: 'rigid', axis: 'z', offset: [0, 0, 0], angle: 0, values: {},
		child: { occurrence: child.id, snap: { kind: 'fixed' }, frame: bottom },
		parent: { occurrence: parent.id, snap: { kind: 'fixed' }, frame: top },
		...extra,
	};
}

function hinge(assembly: Assembly, child: Occurrence, parent: Occurrence): void {
	assembly.joints.push({ ...draft(child, parent), id: assembly.nextId++, index: assembly.joints.length + 1, type: 'revolute' });
}

test('Align puts the From frame on the To frame, faces meeting, and moves no joint into being', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const lid = addOccurrence(assembly, 2, at(50, 20, 0));
	const group = alignGroup(assembly, solveAssembly(assembly), lid.id);
	assert.ok(typeof group !== 'string');
	assert.equal(group.root, lid.id);
	const pose = alignedPose(lid.pose, world(bottom, lid), world(top, base), { offset: [0, 0, 0], angle: 0 });
	applyAlign(assembly, group.root, pose);
	assert.equal(assembly.joints.length, 0);
	near(solveAssembly(assembly).poses.get(lid.id)!.position, [0, 0, 10]);
	near(poseAngles(lid.pose), [0, 0, 0]);

	// Flipped, the Z axes point the same way; the offset is along the To frame's axes.
	const start = { ...lid, pose: at(50, 20, 0) };
	const flipped = alignedPose(start.pose, world(bottom, start), world(top, base), { offset: [0, 0, 2], angle: 90, flip: true });
	const moved = world(bottom, { ...lid, pose: flipped });
	near(moved.origin, [0, 0, 12]);
	near(moved.z, [0, 0, 1]);
	near(moved.x, [0, 1, 0]);
});

test('Create joint adds a rigid joint that holds the components where Align put them', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1, at(5, 5, 0));
	const lid = addOccurrence(assembly, 2, at(50, 20, 0));
	const alignment = { offset: [1, 2, 3] as [number, number, number], angle: 30 };
	const pose = alignedPose(lid.pose, world(bottom, lid), world(top, base), alignment);
	const joint = applyAlign(assembly, lid.id, pose, draft(lid, base, { ...alignment, type: 'revolute', asBuilt: true }));
	assert.ok(joint);
	assert.equal(assembly.joints.length, 1);
	assert.equal(joint.type, 'rigid');
	assert.equal(joint.asBuilt, undefined);
	assert.ok(joint.id > 0);
	const solution = solveAssembly(assembly);
	assert.equal(solution.joints.get(joint.id), 'ok');
	near(solution.poses.get(lid.id)!.position, pose.position);
	near(solution.poses.get(lid.id)!.rotation, pose.rotation);
	near(solution.poses.get(base.id)!.position, [5, 5, 0]);
});

test('Align moves the From component\'s whole free group, and never a grounded one', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const lid = addOccurrence(assembly, 2, at(50, 0, 0));
	const knob = addOccurrence(assembly, 3, at(80, 0, 0));
	hinge(assembly, knob, lid);
	const before = solveAssembly(assembly);
	const group = alignGroup(assembly, before, knob.id);
	assert.ok(typeof group !== 'string');
	assert.equal(group.root, lid.id);
	assert.deepEqual([...group.members].sort(), [lid.id, knob.id].sort());
	const knobBefore = before.poses.get(knob.id)!;
	const knobWorld = transformFrame(bottom, poseMatrix(knobBefore));
	applyAlign(assembly, group.root, alignedPose(lid.pose, knobWorld, world(top, base), { offset: [0, 0, 0], angle: 0 }));
	const after = solveAssembly(assembly);
	near(after.poses.get(knob.id)!.position, [0, 0, 10]);
	near(after.poses.get(base.id)!.position, [0, 0, 0]);

	base.grounded = true;
	hinge(assembly, lid, base);
	const held = solveAssembly(assembly);
	assert.equal(alignGroup(assembly, held, base.id), 'grounded');
	assert.equal(alignGroup(assembly, held, knob.id), 'held');
});

test('Align puts a component on the assembly\'s origin, an axis or a plane, with no joint', () => {
	const assembly = emptyAssembly();
	const lid = addOccurrence(assembly, 2, { position: [50, 20, 7], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
	const xy = fixedSnapFrame({ kind: 'datum', axis: 'XY' })!;
	const pose = alignedPose(lid.pose, world(bottom, lid), xy, { offset: [0, 0, 0], angle: 0 });
	applyAlign(assembly, lid.id, pose);
	assert.equal(assembly.joints.length, 0);
	// The bottom face lies on XY at the origin, facing down, so the lid stands on the plane.
	const placed = world(bottom, lid);
	near(placed.origin, [0, 0, 0]);
	near(placed.z, [0, 0, -1]);

	const yz = fixedSnapFrame({ kind: 'datum', axis: 'YZ' })!;
	const onYz = world(bottom, { ...lid, pose: alignedPose(lid.pose, placed, yz, { offset: [0, 0, 5], angle: 0 }) });
	near(onYz.origin, [5, 0, 0]);
	near(onYz.z, [-1, 0, 0]);
	assert.deepEqual(originSnaps.map(({ snap }) => fixedSnapFrame(snap) !== undefined), originSnaps.map(() => true));
});
