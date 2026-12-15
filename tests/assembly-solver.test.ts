import assert from 'node:assert/strict';
import test from 'node:test';
import {
	addOccurrence, addRigidGroup, emptyAssembly, identityFrame, poseAngles, readAssembly, removeOccurrences,
	type Assembly, type Frame, type Joint, type JointType, type Pose,
} from '../frontend/src/assembly';
import { settleAssembly, solveAssembly } from '../frontend/src/assemblySolver';

const near = (actual: readonly number[], expected: readonly number[], tolerance = 1e-6) =>
	assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) < tolerance), `${actual} ≉ ${expected}`);

const top: Frame = { origin: [0, 0, 10], x: [1, 0, 0], z: [0, 0, 1] };
const bottom: Frame = { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, -1] };
const at = (x: number, y = 0, z = 0): Pose => ({ position: [x, y, z], rotation: [0, 0, 0, 1] });

function joint(assembly: Assembly, child: number, parent: number, type: JointType = 'rigid', extra: Partial<Joint> = {}): Joint {
	const entry: Joint = {
		id: assembly.nextId++, index: assembly.joints.length + 1, type, axis: 'z', offset: [0, 0, 0], angle: 0, values: {},
		child: { occurrence: child, snap: { kind: 'fixed' }, frame: bottom },
		parent: { occurrence: parent, snap: { kind: 'fixed' }, frame: top },
		...extra,
	};
	assembly.joints.push(entry);
	return entry;
}

test('a joint puts the child\'s frame on the parent\'s, faces meeting', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const lid = addOccurrence(assembly, 2, at(50, 20, 0));
	const rigid = joint(assembly, lid.id, base.id);
	let solution = solveAssembly(assembly);
	near(solution.poses.get(lid.id)!.position, [0, 0, 10]);
	near(poseAngles(solution.poses.get(lid.id)!), [0, 0, 0]);
	assert.equal(solution.joints.get(rigid.id), 'ok');
	assert.equal(solution.roots.get(lid.id), base.id);
	assert.ok(solution.fixed.has(lid.id));

	rigid.offset = [5, 0, 2];
	rigid.angle = 90;
	solution = solveAssembly(assembly);
	near(solution.poses.get(lid.id)!.position, [5, 0, 12]);
	near(poseAngles(solution.poses.get(lid.id)!), [0, 0, 90]);

	rigid.offset = [0, 0, 0];
	rigid.angle = 0;
	rigid.flip = true;
	solution = solveAssembly(assembly);
	near(solution.poses.get(lid.id)!.position, [0, 0, 10]);
	near(poseAngles(solution.poses.get(lid.id)!), [180, 0, 0]);
});

test('joint types move along their own degrees of freedom only', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const arm = addOccurrence(assembly, 2);
	const entry = joint(assembly, arm.id, base.id, 'revolute', { values: { rz: 90, tz: 7 } });
	let pose = solveAssembly(assembly).poses.get(arm.id)!;
	near(pose.position, [0, 0, 10], 1e-6);
	near(poseAngles(pose), [0, 0, 90]);

	entry.type = 'cylindrical';
	pose = solveAssembly(assembly).poses.get(arm.id)!;
	near(pose.position, [0, 0, 17]);

	entry.type = 'slider';
	entry.axis = 'x';
	entry.values = { tx: 4, rz: 30 };
	pose = solveAssembly(assembly).poses.get(arm.id)!;
	near(pose.position, [4, 0, 10]);
	near(poseAngles(pose), [0, 0, 0]);

	entry.type = 'planar';
	entry.axis = 'z';
	entry.values = { tx: 1, ty: 2, tz: 3, rz: 45 };
	pose = solveAssembly(assembly).poses.get(arm.id)!;
	near(pose.position, [1, 2, 10]);
	near(poseAngles(pose), [0, 0, 45]);
});

test('a joint is followed backwards when its child is the one held', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1, at(0, 0, 100));
	const lid = addOccurrence(assembly, 2);
	delete base.grounded;
	lid.grounded = true;
	joint(assembly, lid.id, base.id);
	const solution = solveAssembly(assembly);
	near(solution.poses.get(lid.id)!.position, [0, 0, 0]);
	near(solution.poses.get(base.id)!.position, [0, 0, -10]);
	assert.equal(solution.roots.get(base.id), lid.id);
});

test('a free group is placed from the component that is no joint\'s child', () => {
	const assembly = emptyAssembly();
	addOccurrence(assembly, 1, at(-100));
	const lid = addOccurrence(assembly, 2, at(1, 2, 3));
	const base = addOccurrence(assembly, 1, at(40));
	joint(assembly, lid.id, base.id);
	const moved = solveAssembly(assembly, { poses: new Map([[base.id, at(60)]]) });
	assert.equal(moved.roots.get(lid.id), base.id);
	assert.ok(!moved.fixed.has(lid.id));
	near(moved.poses.get(lid.id)!.position, [60, 0, 10]);

	settleAssembly(assembly, moved);
	near(assembly.occurrences.find(entry => entry.id === lid.id)!.pose.position, [60, 0, 10]);
	near(assembly.occurrences.find(entry => entry.id === base.id)!.pose.position, [40, 0, 0]);
});

test('a loop that does not close marks its joint as a conflict', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const lid = addOccurrence(assembly, 2);
	const first = joint(assembly, lid.id, base.id);
	const fits = joint(assembly, lid.id, base.id);
	let solution = solveAssembly(assembly);
	assert.equal(solution.joints.get(first.id), 'ok');
	assert.equal(solution.joints.get(fits.id), 'ok', 'The same joint twice closes');
	fits.offset = [0, 0, 1];
	solution = solveAssembly(assembly);
	assert.equal(solution.joints.get(fits.id), 'conflict');
	fits.suppressed = true;
	assert.equal(solveAssembly(assembly).joints.get(fits.id), 'suppressed');
	const lost = solveAssembly(assembly, { frame: origin => ({ frame: origin.frame, lost: origin.occurrence === lid.id }) });
	assert.equal(lost.joints.get(first.id), 'lost');
});

test('rigid groups move together and lose removed members', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const a = addOccurrence(assembly, 2, at(10));
	const b = addOccurrence(assembly, 2, at(20, 5));
	const c = addOccurrence(assembly, 2, at(30));
	delete base.grounded;
	const group = addRigidGroup(assembly, [a.id, b.id, c.id])!;
	const moved = solveAssembly(assembly, { poses: new Map([[a.id, at(110)]]) });
	near(moved.poses.get(b.id)!.position, [120, 5, 0]);
	near(moved.poses.get(c.id)!.position, [130, 0, 0]);
	near(moved.poses.get(base.id)!.position, [0, 0, 0]);

	joint(assembly, base.id, c.id);
	removeOccurrences(assembly, [a.id]);
	assert.deepEqual(assembly.rigidGroups[0].members.map(member => member.occurrence), [b.id, c.id]);
	near(assembly.rigidGroups[0].members[1].pose.position, [10, -5, 0]);
	assert.equal(assembly.joints.length, 1);
	removeOccurrences(assembly, [c.id]);
	assert.equal(assembly.rigidGroups.length, 0, 'A group of one is gone');
	assert.equal(assembly.joints.length, 0, 'Joints go with their components');
	assert.equal(group.index, 1);
});

test('joints and rigid groups are saved and checked when read', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const lid = addOccurrence(assembly, 2);
	const entry = joint(assembly, lid.id, base.id, 'revolute', { values: { rz: 15 }, flip: true, name: 'Hinge' });
	entry.child.snap = {
		kind: 'point',
		reference: { kind: 'edgePoint', body: 1, face: { feature: 3, role: 'top' }, edge: { feature: 3, signature: '0123456789abcdef', index: 2 }, at: 'center' },
	};
	entry.parent.snap = { kind: 'origin' };
	entry.parent.frame = identityFrame();
	addRigidGroup(assembly, [base.id, lid.id]);
	const parts = new Set([1, 2]);
	const read = readAssembly(JSON.parse(JSON.stringify(assembly)), parts);
	assert.deepEqual(read, assembly);

	const data = JSON.parse(JSON.stringify(assembly));
	data.joints[0].child.occurrence = 99;
	assert.throws(() => readAssembly(data, parts), /missing component/);
	const self = JSON.parse(JSON.stringify(assembly));
	self.joints[0].child.occurrence = base.id;
	assert.throws(() => readAssembly(self, parts), /two components/);
	const skewed = JSON.parse(JSON.stringify(assembly));
	skewed.joints[0].child.frame.x = [0, 0.5, 1];
	assert.throws(() => readAssembly(skewed, parts), /frame/);
	const clash = JSON.parse(JSON.stringify(assembly));
	clash.rigidGroups[0].id = entry.id;
	assert.throws(() => readAssembly(clash, parts), /Duplicate/);
	assert.deepEqual(readAssembly({ occurrences: [], nextId: 1 }, parts), emptyAssembly(), 'Older files have no joints');
});

test('a part\'s origin and construction items before its marker are joint snaps', async () => {
	const { partSnaps, resolveSnap } = await import('../frontend/src/jointSnaps');
	const { PartBuildService } = await import('../frontend/src/partBuildService');
	const { emptyProject } = await import('../frontend/src/project');
	const project = {
		...emptyProject(),
		construction: [
			{ id: 1, name: 'Shelf', mode: 'offsetPlane' as const, inputs: [{ kind: 'datum' as const, axis: 'XY' as const }], values: [5] },
			{ id: 2, name: 'Spot', mode: 'spacePoint' as const, inputs: [{ kind: 'position' as const, point: [0, 0, 0] as [number, number, number], normal: [0, 0, 1] as [number, number, number] }], values: [1, 2, 3] },
		],
	};
	const builds = new PartBuildService({
		resolveSketches: async () => [], solveProjection: async () => assert.fail(),
		worker: { buildPart: async () => assert.fail(), pointSource: async () => assert.fail(), projectFace: async () => assert.fail(), bodyIds: async () => assert.fail() },
	});
	const build = await builds.build(project, undefined);
	const snaps = partSnaps(build);
	assert.deepEqual(snaps.map(snap => snap.label), ['Origin', 'Shelf', 'Spot']);
	near(snaps[1].frame.origin, [0, 0, 5]);
	near(snaps[1].frame.z, [0, 0, 1]);
	near(snaps[2].frame.origin, [1, 2, 3]);
	near(resolveSnap(build, { kind: 'construction', id: 1 })!.origin, [0, 0, 5]);
	assert.equal(resolveSnap(build, { kind: 'construction', id: 9 }), undefined, 'A deleted item is a lost reference');

	const early = await builds.build(project, 1);
	assert.deepEqual(partSnaps(early).map(snap => snap.label), ['Origin', 'Shelf'], 'Items after the marker are rolled back');
});
