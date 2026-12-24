import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Vector3 } from 'three';
import { poseMatrix, type Assembly, type JointOrigin, type Pose } from '../frontend/src/assembly';
import { glidePoses } from '../frontend/src/assemblyGlide';
import { solveAssembly } from '../frontend/src/assemblySolver';
import { readDocumentFile } from '../frontend/src/projectFile';

const load = async (name: string) => (await readDocumentFile(new Uint8Array(readFileSync(`tests/assets/${name}.mircad`)).buffer)).assembly!;

/** How far apart the pins of a mechanism stand, across what they turn about. */
function gaps(assembly: Assembly, poses: ReadonlyMap<number, Pose>): number {
	const at = ({ occurrence, frame }: JointOrigin) => new Vector3(...frame.origin).applyMatrix4(poseMatrix(poses.get(occurrence)!));
	return Math.max(...assembly.joints.filter(joint => joint.type === 'revolute').map(joint => at(joint.child).distanceTo(at(joint.parent))));
}

test('a lid that falls back to its rest value stays on its hinge and struts all the way', async () => {
	const assembly = await load('strut-lid');
	const hinge = assembly.joints.find(joint => joint.name === 'Lid hinge')!;
	const down = solveAssembly(assembly);
	const up = solveAssembly(assembly, { values: new Map([[hinge.id, { rx: -60 }]]), guess: down.values });
	assert.equal(up.open.size, 0);
	const heads = [{ joint: hinge.id, dof: 'rx' as const }];
	let last = Infinity;
	for (let step = 0; step <= 20; step++) {
		const poses = glidePoses(assembly, up.values, down, step / 20, heads)!;
		assert.ok(gaps(assembly, poses) < 0.01, `${step}: ${gaps(assembly, poses)} apart`);
		// It only goes down, from where it was to where it rests.
		const height = new Vector3(0, -300, 200).applyMatrix4(poseMatrix(poses.get(hinge.child.occurrence)!)).z;
		assert.ok(height < last, `${step}: ${height}`);
		if (!step) assert.ok(Math.abs(height - 200 - 300 * Math.sin(Math.PI / 3)) < 0.01, `starts at ${height}`);
		last = height;
	}
	assert.ok(Math.abs(last - 200) < 0.01, `ends at ${last}`);
});

test('joints turn the short way on a glide, and what springs back unwinds all its turns', async () => {
	const assembly = await load('hinged-box');
	const joint = assembly.joints.find(entry => entry.type === 'revolute')!, dof = `r${joint.axis}` as const;
	const to = solveAssembly({ ...assembly, joints: assembly.joints.map(entry => ({ ...entry, limits: undefined, values: { [dof]: 0 } })) });
	const free = { ...assembly, joints: assembly.joints.map(entry => ({ ...entry, limits: undefined })) };
	const from = new Map([[joint.id, { [dof]: 350 }]]);
	const turned = (heads: { joint: number; dof: typeof dof }[]) => glidePoses(free, from, to, 0.5, heads)!.get(joint.child.occurrence)!;
	const at = (value: number) => solveAssembly({ ...free, joints: free.joints.map(entry => ({ ...entry, values: { [dof]: value } })) }).poses.get(joint.child.occurrence)!;
	const close = (a: Pose, b: Pose) => a.position.every((value, i) => Math.abs(value - b.position[i]) < 1e-6)
		&& Math.abs(Math.abs(a.rotation.reduce((sum, value, i) => sum + value * b.rotation[i], 0)) - 1) < 1e-9;
	assert.ok(close(turned([]), at(-5)));
	assert.ok(close(turned([{ joint: joint.id, dof }]), at(175)));
});
