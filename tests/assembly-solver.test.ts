import assert from 'node:assert/strict';
import test from 'node:test';
import { Ray, Vector3 } from 'three';
import {
	addOccurrence, addRigidGroup, canLink, chainLimits, clampDof, driveBack, drivable, emptyAssembly, identityFrame, jointSuppressed, linkedValues, poseAngles, readAssembly, removeJoints,
	removeOccurrences, replacePart, type Assembly, type Frame, type Joint, type JointType, type MotionLink, type Pose,
} from '../frontend/src/assembly';
import { beginComponentDrag, dragTarget } from '../frontend/src/assemblyDrag';
import { animationRange, animationValue, freeDofs, gearRatio } from '../frontend/src/assemblyMotion';
import { settleAssembly, solveAssembly } from '../frontend/src/assemblySolver';
import type { GearShape } from '../frontend/src/primitives';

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

test('a suppressed component is left out with its joints and stays where it was saved', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const arm = addOccurrence(assembly, 2, at(50));
	const hand = addOccurrence(assembly, 3, at(80, 5));
	const shoulder = joint(assembly, arm.id, base.id);
	const wrist = joint(assembly, hand.id, arm.id);
	const a = addOccurrence(assembly, 4, at(10));
	const b = addOccurrence(assembly, 4, at(20));
	const c = addOccurrence(assembly, 4, at(30));
	addRigidGroup(assembly, [a.id, b.id, c.id]);
	settleAssembly(assembly, solveAssembly(assembly));
	const settled = structuredClone(hand.pose);

	arm.suppressed = true;
	b.suppressed = true;
	assert.ok(jointSuppressed(shoulder, assembly.occurrences) && jointSuppressed(wrist, assembly.occurrences));
	const solution = solveAssembly(assembly, { poses: new Map([[a.id, at(110)]]) });
	assert.equal(solution.joints.get(shoulder.id), 'suppressed');
	assert.equal(solution.joints.get(wrist.id), 'suppressed', 'Both joints of the suppressed component go with it');
	assert.equal(solution.roots.get(arm.id), arm.id);
	assert.equal(solution.roots.get(hand.id), hand.id, 'What the component held is free and stays where it was');
	near(solution.poses.get(hand.id)!.position, settled.position);
	assert.ok(!solution.fixed.has(hand.id));
	near(solution.poses.get(c.id)!.position, [130, 0, 0], 1e-6);
	near(solution.poses.get(b.id)!.position, [20, 0, 0], 1e-6);
	assert.equal(solution.roots.get(b.id), b.id, 'A suppressed member leaves its rigid group');

	delete arm.suppressed;
	delete b.suppressed;
	assert.ok(!jointSuppressed(shoulder, assembly.occurrences));
	assert.equal(solveAssembly(assembly).joints.get(wrist.id), 'ok', 'Unsuppressed, its joints come back');

	arm.suppressed = true;
	const read = readAssembly(JSON.parse(JSON.stringify(assembly)), new Set([1, 2, 3, 4]));
	assert.equal(read.occurrences.find(entry => entry.id === arm.id)?.suppressed, true, 'Suppression is saved');
	assert.equal(read.occurrences.find(entry => entry.id === hand.id)?.suppressed, undefined);
});

test('replacing a part keeps where components are, how they are held and their own names', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const first = addOccurrence(assembly, 2, at(40, 0, 0));
	const second = addOccurrence(assembly, 2, at(80, 0, 0));
	const other = addOccurrence(assembly, 3, at(0, 50, 0));
	second.name = 'Left arm';
	const hinge = joint(assembly, first.id, base.id, 'revolute', { values: { rz: 30 } });
	addRigidGroup(assembly, [second.id, other.id]);
	const before = structuredClone(assembly);

	assert.equal(replacePart(assembly, [first.id, second.id, base.id], 3), 3);
	assert.deepEqual(assembly.occurrences.map(entry => [entry.part, entry.index]), [[3, 2], [3, 3], [3, 4], [3, 1]],
		'Each takes the next number of its new part');
	assert.equal(assembly.occurrences[0].grounded, true);
	assert.equal(assembly.occurrences[2].name, 'Left arm');
	assert.deepEqual(assembly.occurrences.map(entry => entry.pose), before.occurrences.map(entry => entry.pose));
	assert.deepEqual(assembly.joints, before.joints, 'Joints stay; their points are found again on the new part');
	assert.deepEqual(assembly.rigidGroups, before.rigidGroups);
	assert.equal(solveAssembly(assembly).joints.get(hinge.id), 'ok');
	assert.equal(replacePart(assembly, [other.id], 3), 0, 'A component of that part already is left alone');
	assert.equal(other.index, 1);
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
	const copied = JSON.parse(JSON.stringify(assembly));
	copied.joints[0].child.snap.reference.edge.signature = '0123456789abcdef:1';
	assert.deepEqual(readAssembly(copied, parts), copied, 'An edge of a later body copy');
	copied.joints[0].child.snap.reference.edge.signature = '0123456789abcdef:';
	assert.throws(() => readAssembly(copied, parts), /Invalid joint reference/);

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

const link = (assembly: Assembly, driver: Joint, driven: Joint, ratio: number, dofs: ['rz' | 'tz', 'rz' | 'tz'] = ['rz', 'rz']): MotionLink => {
	const entry: MotionLink = {
		id: assembly.nextId++, index: assembly.motionLinks.length + 1,
		driver: { joint: driver.id, dof: dofs[0] }, driven: { joint: driven.id, dof: dofs[1] }, ratio, offset: 0,
	};
	assembly.motionLinks.push(entry);
	return entry;
};

test('limits hold a value, and motion links drive one motion from another without circles', () => {
	assert.equal(clampDof({ limits: { rz: { min: -30, max: 45 } } }, 'rz', 90), 45);
	assert.equal(clampDof({ limits: { rz: { min: -30 } } }, 'rz', -90), -30);
	assert.equal(clampDof({}, 'tz', 1000), 1000);

	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const a = addOccurrence(assembly, 2), b = addOccurrence(assembly, 3), c = addOccurrence(assembly, 4);
	const first = joint(assembly, a.id, base.id, 'revolute', { values: { rz: 30 } });
	const second = joint(assembly, b.id, base.id, 'revolute');
	const third = joint(assembly, c.id, base.id, 'slider');
	const parts = new Set([1, 2, 3, 4]);
	const gears = link(assembly, first, second, -2);
	link(assembly, second, third, 0.5, ['rz', 'tz']);
	const values = linkedValues(assembly.joints, assembly.motionLinks);
	assert.equal(values.get(second.id)!.rz, -60);
	assert.equal(values.get(third.id)!.tz, -30);
	assert.equal(linkedValues(assembly.joints, assembly.motionLinks, new Map([[first.id, { rz: 10 }]])).get(third.id)!.tz, -10);
	third.limits = { tz: { min: -20 } };
	assert.equal(linkedValues(assembly.joints, assembly.motionLinks).get(third.id)!.tz, -20, 'within the driven joint\'s limits');
	delete third.limits;
	near(poseAngles(solveAssembly(assembly).poses.get(b.id)!), [0, 0, -60]);

	assert.equal(canLink(assembly.motionLinks, { joint: third.id, dof: 'tz' }, { joint: first.id, dof: 'rz' }), false, 'a circle');
	assert.equal(canLink(assembly.motionLinks, { joint: first.id, dof: 'rz' }, { joint: second.id, dof: 'rz' }), false, 'driven twice');
	assert.equal(canLink(assembly.motionLinks, { joint: first.id, dof: 'rz' }, { joint: second.id, dof: 'rz' }, gears.id), true, 'itself, edited');
	assert.equal(canLink(assembly.motionLinks, { joint: first.id, dof: 'rz' }, { joint: first.id, dof: 'rz' }), false);

	const saved = readAssembly(JSON.parse(JSON.stringify({ ...assembly, joints: assembly.joints.map(entry => entry.id === first.id
		? { ...entry, limits: { rz: { min: -90, max: 90, rest: 0 } }, expressions: { rz: 'turn * 2' } } : entry) })), parts);
	assert.deepEqual(saved.motionLinks, assembly.motionLinks);
	assert.deepEqual(saved.joints[0].limits, { rz: { min: -90, max: 90, rest: 0 } });
	assert.deepEqual(saved.joints[0].expressions, { rz: 'turn * 2' });
	assert.throws(() => readAssembly({ ...JSON.parse(JSON.stringify(assembly)), motionLinks: [...assembly.motionLinks, {
		id: 99, index: 3, driver: { joint: third.id, dof: 'tz' }, driven: { joint: first.id, dof: 'rz' }, ratio: 1, offset: 0,
	}] }, parts), /motion link/);
	assert.throws(() => readAssembly({ ...JSON.parse(JSON.stringify(assembly)), motionLinks: [],
		joints: [{ ...first, limits: { rz: { min: 5, max: 1 } } }] }, parts), /limit/);

	removeJoints(assembly, [second.id]);
	assert.equal(assembly.motionLinks.length, 0);
	link(assembly, first, third, 1, ['rz', 'tz']);
	removeOccurrences(assembly, [a.id]);
	assert.equal(assembly.motionLinks.length, 0);
});

const view = { right: [1, 0, 0] as [number, number, number], up: [0, 1, 0] as [number, number, number], pixels: [0, 0] as [number, number] };
const ray = (origin: [number, number, number], direction: [number, number, number]) => new Ray(new Vector3(...origin), new Vector3(...direction).normalize());

test('hover can distinguish joint motion through rigid connections from grounded and free components', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const fixed = addOccurrence(assembly, 2);
	const arm = addOccurrence(assembly, 3);
	const handle = addOccurrence(assembly, 4);
	const loose = addOccurrence(assembly, 5);
	joint(assembly, fixed.id, base.id);
	const pivot = joint(assembly, arm.id, fixed.id, 'revolute');
	joint(assembly, handle.id, arm.id);
	const solution = solveAssembly(assembly);
	const target = (id: number, alt = false) => dragTarget(assembly, solution, id, undefined, alt);
	assert.equal(target(base.id), undefined);
	assert.equal(target(fixed.id), undefined);
	assert.equal(target(base.id, true), undefined);
	assert.equal(target(fixed.id, true), undefined);
	assert.equal(target(loose.id), undefined);
	assert.deepEqual(target(loose.id, true), { root: loose.id });
	const motion = target(handle.id);
	assert.ok(motion && 'joint' in motion && motion.joint === pivot);
});

test('dragging a component turns or slides its joint, within limits, or with Alt moves a free one in the screen plane', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	const arm = addOccurrence(assembly, 2);
	const loose = addOccurrence(assembly, 3, at(50));
	const hinge = joint(assembly, arm.id, base.id, 'revolute');
	const frame = (origin: Joint['child']) => ({ frame: origin.frame });
	let solution = solveAssembly(assembly);
	const begin = (occurrence: number, grab: [number, number, number], alt = false) =>
		beginComponentDrag({ assembly, solution, frame, occurrence, grab, alt, viewDirection: [0, 0, -1] });

	assert.equal(begin(base.id, [0, 0, 0]), undefined, 'grounded');
	let drag = begin(arm.id, [5, 0, 10])!;
	assert.equal(drag.mode, 'rotate');
	near([drag.update(ray([0, 5, 100], [0, 0, -1]), view).joint!.values.rz!], [90]);
	near([drag.update(ray([-5, 0, 100], [0, 0, -1]), view).joint!.values.rz!], [180]);

	hinge.type = 'cylindrical';
	hinge.limits = { tz: { max: 4 } };
	solution = solveAssembly(assembly);
	drag = begin(arm.id, [3, 0, 12], true)!;
	assert.equal(drag.mode, 'slide');
	near([drag.update(ray([100, 0, 13], [-1, 0, 0]), view).joint!.values.tz!], [1]);
	near([drag.update(ray([100, 0, 17], [-1, 0, 0]), view).joint!.values.tz!], [4]);

	assert.equal(begin(loose.id, [50, 0, 5]), undefined);
	drag = begin(loose.id, [50, 0, 5], true)!;
	assert.equal(drag.mode, 'free');
	near(drag.update(ray([53, 2, 100], [0, 0, -1]), view).pose!.pose.position, [53, 2, 0]);

	link(assembly, hinge, hinge, 1, ['rz', 'tz']);
	hinge.type = 'revolute';
	solution = solveAssembly(assembly);
	assert.equal(begin(arm.id, [5, 0, 10])!.mode, 'rotate', 'its turn is not driven');
});

test('moving a driven motion moves what drives it, back up the chain of links, within every limit on the way', () => {
	const assembly = emptyAssembly();
	const base = addOccurrence(assembly, 1);
	base.grounded = true;
	const a = addOccurrence(assembly, 2), b = addOccurrence(assembly, 3), c = addOccurrence(assembly, 4);
	const drive = joint(assembly, a.id, base.id, 'revolute', { limits: { rz: { min: -90, max: 90 } } });
	const idler = joint(assembly, b.id, base.id, 'revolute');
	const rack = joint(assembly, c.id, base.id, 'slider');
	link(assembly, drive, idler, -2);
	const slide = link(assembly, idler, rack, 0.5, ['rz', 'tz']);
	slide.offset = 3;
	const links = assembly.motionLinks;

	// The rack follows the drive: tz = 0.5 · (−2 · rz) + 3.
	assert.equal(drivable(links, { joint: rack.id, dof: 'tz' }), true);
	assert.deepEqual(chainLimits(assembly.joints, links, { joint: rack.id, dof: 'tz' }), { min: -87, max: 93 });
	assert.deepEqual(chainLimits(assembly.joints, links, { joint: idler.id, dof: 'rz' }), { min: -180, max: 180 });
	const moved = driveBack(assembly.joints, links, new Map([[rack.id, { tz: 13 }]]), [{ joint: rack.id, dof: 'tz' }]);
	assert.deepEqual(moved.heads, [{ joint: drive.id, dof: 'rz' }]);
	assert.equal(moved.values.get(drive.id)!.rz, -10);
	assert.equal(linkedValues(assembly.joints, links, moved.values).get(rack.id)!.tz, 13);
	assert.equal(driveBack(assembly.joints, links, new Map([[rack.id, { tz: 500 }]]), [{ joint: rack.id, dof: 'tz' }]).values.get(drive.id)!.rz, -90,
		'stops at the drive\'s limit');
	rack.limits = { tz: { max: 10 } };
	assert.deepEqual(chainLimits(assembly.joints, links, { joint: rack.id, dof: 'tz' }), { min: -87, max: 10 });
	delete rack.limits;
	const free = driveBack(assembly.joints, links, new Map([[drive.id, { rz: 20 }]]), [{ joint: drive.id, dof: 'rz' }]);
	assert.deepEqual(free.heads, [{ joint: drive.id, dof: 'rz' }], 'a free motion moves itself');

	// Animate and drags offer every motion that moves something.
	assert.deepEqual(freeDofs(rack, links), ['tz']);
	const frame = (origin: Joint['child']) => ({ frame: origin.frame });
	const solution = solveAssembly(assembly);
	const drag = beginComponentDrag({ assembly, solution, frame, occurrence: b.id, grab: [5, 0, 10], viewDirection: [0, 0, -1] })!;
	assert.equal(drag.joint, idler.id);
	near([drag.update(ray([0, 5, 100], [0, 0, -1]), view).joint!.values.rz!], [90]);
	// Held by the drive's limit.
	near([drag.update(ray([-5, -0.01, 100], [0, 0, -1]), view).joint!.values.rz!], [180]);

	// A link with no ratio cannot turn back.
	slide.ratio = 0;
	assert.equal(drivable(links, { joint: rack.id, dof: 'tz' }), false);
	assert.deepEqual(freeDofs(rack, links), []);
	assert.deepEqual(driveBack(assembly.joints, links, new Map([[rack.id, { tz: 1 }]]), [{ joint: rack.id, dof: 'tz' }]).heads, []);
});

const gear = (teeth: number, gearType: GearShape['gearType'] = 'spur') => ({ type: 'gear', gearType, module: 1, teeth } as GearShape);

test('gears give motion link ratios, and animation sweeps limits back and forth or round', () => {
	assert.equal(gearRatio({ gear: gear(20), dof: 'rz' }, { gear: gear(40), dof: 'rz' }), -0.5);
	assert.equal(gearRatio({ gear: gear(20), dof: 'rz' }, { gear: gear(60, 'internal'), dof: 'rz' }), 1 / 3);
	near([gearRatio({ gear: gear(18), dof: 'rz' }, { gear: gear(40, 'rack'), dof: 'tx' })!], [Math.PI * 18 / 360]);
	assert.equal(gearRatio({ gear: gear(20), dof: 'rz' }, { gear: { ...gear(40), module: 2 }, dof: 'rz' }), undefined);
	// Two pulleys of one belt turn the same way.
	const pulley = (teeth: number, belt: GearShape['belt'] = 'gt2_2m') => ({ ...gear(teeth, 'pulley'), belt });
	assert.equal(gearRatio({ gear: pulley(20), dof: 'rz' }, { gear: pulley(60), dof: 'rz' }), 1 / 3);
	assert.equal(gearRatio({ gear: pulley(20), dof: 'rz' }, { gear: pulley(60, 't5'), dof: 'rz' }), undefined);
	assert.equal(gearRatio({ gear: pulley(20), dof: 'rz' }, { gear: gear(40), dof: 'rz' }), undefined);
	assert.equal(gearRatio({ gear: pulley(20), dof: 'rz' }, { gear: gear(40, 'rack'), dof: 'tx' }), undefined);

	assert.deepEqual(animationRange({ limits: { rz: { min: -30, max: 60 } } }, 'rz', 0), { from: -30, to: 60 });
	assert.deepEqual(animationRange({}, 'rz', 15), { from: 15, to: 375 });
	assert.deepEqual(animationRange({}, 'tz', 2), { from: 2, to: 22 });
	const range = { from: 0, to: 90 };
	assert.equal(animationValue(range, 'pingPong', 90, 0.5), 45);
	assert.equal(animationValue(range, 'pingPong', 90, 1.5), 45);
	assert.equal(animationValue(range, 'pingPong', 90, 2), 0);
	assert.equal(animationValue(range, 'loop', 90, 1.5), 45);
});
