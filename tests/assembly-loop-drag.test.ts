import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Ray, Vector3 } from 'three';
import { jointDofs, poseAngles, poseMatrix, type Assembly, type Vec3 } from '../frontend/src/assembly';
import { beginComponentDrag } from '../frontend/src/assemblyDrag';
import { changeAssembly } from '../frontend/src/jointEvaluation';
import { setJointValue } from '../frontend/src/.ts';
import { solveAssembly } from '../frontend/src/assemblySolver';
import { readDocumentFile } from '../frontend/src/projectFile';

const load = async (name: string) => (await readDocumentFile(new Uint8Array(readFileSync(`tests/assets/${name}.mircad`)).buffer)).assembly!;
const near = (a: number, b: number, tolerance: number) => assert.ok(Math.abs(a - b) < tolerance, `${a} ≉ ${b}`);
const component = (assembly: Assembly, name: string) => assembly.occurrences.find(entry => entry.name === name)!.id;
const view = { right: [1, 0, 0] as Vec3, up: [0, 0, 1] as Vec3, pixels: [0, 0] as [number, number] };

/** Drags seen from the front: how far the pointer goes along X and Z. */
function grabAt(assembly: Assembly, name: string, grab: Vec3, alt = false) {
	const home = solveAssembly(assembly), occurrence = component(assembly, name);
	const drag = beginComponentDrag({ assembly, solution: home, occurrence, grab, alt, frame: origin => ({ frame: origin.frame }), viewDirection: [0, 1, 0] })!;
	const local = new Vector3(...grab).applyMatrix4(poseMatrix(home.poses.get(occurrence)!).invert());
	const ray = (dx: number, dz: number) => new Ray(new Vector3(grab[0] + dx, -2000, grab[2] + dz), new Vector3(0, 1, 0));
	const to = (dx: number, dz: number) => {
		const { loop } = drag.update(ray(dx, dz), view);
		assert.ok(loop);
		const solution = solveAssembly(assembly, { values: loop.values, guess: home.values });
		assert.equal(solution.open.size, 0);
		assert.ok([...solution.joints.values()].every(status => status === 'ok'));
		for (const { id, type, axis, limits } of assembly.joints) for (const dof of jointDofs(type, axis)) {
			const value = solution.values.get(id)![dof] ?? 0;
			assert.ok(value >= (limits?.[dof]?.min ?? -Infinity) - 1e-6 && value <= (limits?.[dof]?.max ?? Infinity) + 1e-6, `joint ${id} ${dof} ${value}`);
		}
		const pose = solution.poses.get(occurrence)!;
		const point = local.clone().applyMatrix4(poseMatrix(pose));
		return { loop, solution, pose, point, angles: poseAngles(pose), miss: ray(dx, dz).distanceToPoint(point) };
	};
	return { drag, home, to };
}

/** The pointer going to a place in ten moves. */
function pull(grabbed: ReturnType<typeof grabAt>, dx: number, dz: number) {
	for (let i = 1; i < 10; i++) grabbed.to(dx * i / 10, dz * i / 10);
	return grabbed.to(dx, dz);
}

test('the platform of a hexapod tilts by its rim and shifts by its middle, with the grabbed point under the pointer', async () => {
	const assembly = await load('stewart');
	const up = pull(grabAt(assembly, 'Platform', [90, 0, 205]), 0, 30);
	assert.ok(up.miss < 0.01, `${up.miss}`);
	assert.ok(up.angles[1] < -5 && Math.abs(up.angles[0]) < 0.1, `${up.angles}`);
	const down = pull(grabAt(assembly, 'Platform', [90, 0, 205]), 0, -30);
	assert.ok(down.miss < 0.01 && down.angles[1] > 5);

	const lifted = pull(grabAt(assembly, 'Platform', [0, 0, 205]), 0, 30);
	near(lifted.point.z, 235, 0.05);
	assert.ok(lifted.angles.every(angle => Math.abs(angle) < 0.05), `${lifted.angles}`);
	const aside = pull(grabAt(assembly, 'Platform', [0, 0, 205]), 30, 0);
	assert.ok(aside.miss < 0.01);
});

test('a hexapod stays together within its strokes when the pointer leaves its reach, and comes back to where it was', async () => {
	const assembly = await load('stewart');
	for (const grab of [[90, 0, 205], [0, 0, 205]] as Vec3[]) for (const [dx, dz] of [[0, 300], [300, 0], [-200, -200]]) {
		const grabbed = grabAt(assembly, 'Platform', grab);
		const far = pull(grabbed, dx, dz);
		assert.ok(far.miss > 10);
		const back = grabbed.to(0, 0);
		assert.deepEqual(back.solution.values, grabbed.home.values);
	}
});

test('the coupler of a four-bar linkage goes to the point of its path nearest the pointer', async () => {
	const assembly = await load('four-bar');
	const home = solveAssembly(assembly), [, , coupler] = assembly.occurrences, drive = assembly.joints[0];
	const start = poseMatrix(home.poses.get(coupler.id)!);
	const down = new Vector3(0, 0, -1);
	for (const local of [[25, 3, 5], [60, 0, 5], [110, 3, 5]] as Vec3[]) {
		// Where the held point goes as the crank turns once.
		const path: Vector3[] = [];
		for (let turn = 0, guess = home.values; turn < 720; turn++) {
			const solution = solveAssembly(assembly, { values: new Map([[drive.id, { rz: drive.values.rz! + turn / 2 }]]), guess });
			guess = solution.values;
			path.push(new Vector3(...local).applyMatrix4(poseMatrix(solution.poses.get(coupler.id)!)));
		}
		const grab = new Vector3(...local).applyMatrix4(start);
		const followed = (miss: number, ray: Ray) => {
			const least = Math.min(...path.map(point => ray.distanceToPoint(point)));
			return miss < Math.max(least / 0.6, least + 1.5) + 0.5;
		};
		const along = (direction: number, aside: number, moves: number) => {
			const drag = beginComponentDrag({
				assembly, solution: home, occurrence: coupler.id, grab: grab.toArray(), frame: origin => ({ frame: origin.frame }), viewDirection: [0, 0, -1],
			})!;
			for (let move = 1; move <= moves; move++) {
				const pointer = path[(direction * move * path.length / moves + path.length) % path.length].clone().add(new Vector3(0, aside, 0));
				const ray = new Ray(pointer.clone().addScaledVector(down, -500), down);
				const solution = solveAssembly(assembly, { values: drag.update(ray, view).loop!.values, guess: home.values });
				assert.equal(solution.open.size, 0);
				const point = new Vector3(...local).applyMatrix4(poseMatrix(solution.poses.get(coupler.id)!));
				// On its path it is under the pointer, and beside it no other place is much nearer.
				const miss = ray.distanceToPoint(point);
				assert.ok(aside ? followed(miss, ray) : miss < 0.05, `${local} ${direction * move}/${moves}: ${miss}`);
			}
		};
		for (const direction of [1, -1]) {
			along(direction, 0, 60);
			along(direction, 2, 60);
		}
		// Straight across its path and beyond, it does not stay behind on the side it began.
		for (const direction of [-1, 1]) {
			const drag = beginComponentDrag({
				assembly, solution: home, occurrence: coupler.id, grab: grab.toArray(), frame: origin => ({ frame: origin.frame }), viewDirection: [0, 0, -1],
			})!;
			for (let move = 1; move <= 40; move++) {
				const ray = new Ray(grab.clone().add(new Vector3(0, direction * 2 * move, 500)), down);
				const solution = solveAssembly(assembly, { values: drag.update(ray, view).loop!.values, guess: home.values });
				const miss = ray.distanceToPoint(new Vector3(...local).applyMatrix4(poseMatrix(solution.poses.get(coupler.id)!)));
				assert.ok(followed(miss, ray), `${local} ${direction * move}: ${miss}`);
			}
		}
	}
});

test('what a loop drag leaves is saved as it was shown', async () => {
	for (const [name, grab] of [['stewart', [90, 0, 205]], ['scissor-lift', [0, 0, 385]]] as [string, Vec3][]) {
		const assembly = await load(name);
		const { loop, solution } = pull(grabAt(assembly, 'Platform', grab), 0, 30);
		changeAssembly(assembly, draft => {
			for (const { joint, dof } of loop.heads) draft.joints.find(entry => entry.id === joint)!.values[dof] = loop.values.get(joint)![dof] ?? 0;
		}, { parameters: new Map(), frame: origin => ({ frame: origin.frame }), guess: solution.values });
		for (const { id, pose } of assembly.occurrences) {
			const shown = solution.poses.get(id)!;
			pose.position.forEach((value, index) => near(value, shown.position[index], 1e-3));
			pose.rotation.forEach((value, index) => near(value, shown.rotation[index], 1e-5));
		}
		assert.equal(solveAssembly(assembly).open.size, 0);
	}
});

test('a small circle by the edge of its reach does not make a hexapod lag behind and leap', async () => {
	const grabbed = grabAt(await load('stewart'), 'Platform', [90, 0, 205]);
	let last = new Vector3(90, 0, 205);
	for (let move = 1; move <= 120; move++) {
		const turn = move / 120 * 2 * Math.PI;
		const { point, miss } = grabbed.to(30 * Math.sin(turn), 30 * (Math.cos(turn) - 1));
		assert.ok(miss < 0.1, `${move}: ${miss} away`);
		assert.ok(point.distanceTo(last) < 8, `${move}: leaps ${point.distanceTo(last)}`);
		last = point;
	}
});

test('frame by frame, a mechanism glides to where it would leap, and gets to the same place', async () => {
	for (const [name, index, local, dx, dy] of [['four-bar', 2, [25, 3, 5], 0, -60], ['four-bar', 2, [60, 0, 5], 0, -45], ['stewart', 1, [0, 0, 205], 200, 150]] as [string, number, Vec3, number, number][]) {
		const assembly = await load(name);
		const home = solveAssembly(assembly), occurrence = assembly.occurrences[index].id;
		const grab = new Vector3(...local).applyMatrix4(poseMatrix(home.poses.get(occurrence)!));
		const begin = () => beginComponentDrag({
			assembly, solution: home, occurrence, grab: grab.toArray(), frame: origin => ({ frame: origin.frame }), viewDirection: [0, 0, -1],
		})!;
		const ray = (part: number) => new Ray(grab.clone().add(new Vector3(dx * part, dy * part, 500)), new Vector3(0, 0, -1));
		const paced = begin(), whole = begin();
		let last = grab.clone(), frames = 0;
		const step = (part: number) => {
			const { loop, more } = paced.update(ray(part), view, Infinity);
			const solution = solveAssembly(assembly, { values: loop!.values, guess: home.values });
			assert.equal(solution.open.size, 0);
			const point = new Vector3(...local).applyMatrix4(poseMatrix(solution.poses.get(occurrence)!));
			assert.ok(point.distanceTo(last) < 45, `${name} leaps ${point.distanceTo(last)}`);
			last = point;
			return more;
		};
		for (let move = 1; move <= 40; move++) {
			step(move / 40);
			whole.update(ray(move / 40), view);
		}
		while (step(1)) assert.ok(++frames < 40, `${name} does not arrive`);
		const { moved } = whole.update(ray(1), view).loop!;
		near(ray(1).distanceToPoint(last), ray(1).distanceToPoint(grab.clone().add(new Vector3(...moved))), name === 'four-bar' ? 0.05 : 3);
	}
});

test('dragged again and again, a hexapod slides along its limits and does not stick', async () => {
	const assembly = await load('stewart');
	const right = new Vector3(1, 1, 0).normalize(), ahead = new Vector3(-0.6, 0.6, -0.5).normalize(), up = right.clone().cross(ahead);
	let frames = 0, stuck = 0;
	for (let drag = 0; drag < 24; drag++) {
		const home = solveAssembly(assembly), occurrence = assembly.occurrences[1].id;
		const local = new Vector3(80 * Math.cos(drag * 2.4), 80 * Math.sin(drag * 2.4), 205);
		const grab = local.clone().applyMatrix4(poseMatrix(home.poses.get(occurrence)!));
		const dragged = beginComponentDrag({
			assembly, solution: home, occurrence, grab: grab.toArray(), frame: origin => ({ frame: origin.frame }), viewDirection: ahead.toArray(),
		})!;
		let last = grab, solution = home, loop;
		for (let move = 1; move <= 30; move++) {
			const part = move / 30 * (40 + drag * 37 % 90);
			const ray = new Ray(grab.clone().addScaledVector(right, part * Math.cos(drag * 1.7)).addScaledVector(up, part * Math.sin(drag * 1.7)).addScaledVector(ahead, -2000), ahead);
			loop = dragged.update(ray, view).loop!;
			solution = solveAssembly(assembly, { values: loop.values, guess: home.values });
			const point = local.clone().applyMatrix4(poseMatrix(solution.poses.get(occurrence)!));
			frames++;
			if (point.distanceTo(last) < 0.05 && ray.distanceToPoint(point) > 1) stuck++;
			last = point;
		}
		for (const { joint, dof } of loop!.heads) assembly.joints.find(entry => entry.id === joint)!.values[dof] = loop!.values.get(joint)![dof] ?? 0;
	}
	assert.ok(stuck < frames * 0.15, `stands still on ${stuck} of ${frames} moves`);
});

test('motion links hold while a loop is dragged: a hexapod with linked legs only rises', async () => {
	const assembly = await load('stewart');
	const [first, ...others] = assembly.joints.filter(joint => joint.type === 'slider');
	others.forEach((joint, index) => assembly.motionLinks.push({
		id: assembly.nextId++, index: index + 1, driver: { joint: first.id, dof: 'tz' }, driven: { joint: joint.id, dof: 'tz' }, ratio: 1, offset: 0,
	}));
	const { point, angles, solution } = pull(grabAt(assembly, 'Platform', [90, 0, 205]), 0, 30);
	near(point.z, 235, 0.1);
	assert.ok(angles.every(angle => Math.abs(angle) < 1e-3), `${angles}`);
	for (const joint of others) near(solution.values.get(joint.id)!.tz!, solution.values.get(first.id)!.tz!, 1e-6);
	near(solution.values.get(first.id)!.tz!, 26.705, 0.1);
});

test('the platform of a scissor lift is lifted by itself, and stays level', async () => {
	const assembly = await load('scissor-lift');
	const at = solveAssembly(assembly).poses.get(component(assembly, 'Platform'))!.position;
	for (const dz of [60, -60]) {
		const { point, angles, miss } = pull(grabAt(assembly, 'Platform', at), 0, dz);
		near(point.z, at[2] + dz, 0.2);
		assert.ok(miss < 0.2 && angles.every(angle => Math.abs(angle) < 1e-3));
	}
});

test('levers and slides on what stands still, and Alt, move one joint as before', async () => {
	const engine = await load('engine'), hexapod = await load('stewart'), lid = await load('strut-lid');
	const mode = (assembly: Assembly, name: string, alt = false) => {
		const at = solveAssembly(assembly).poses.get(component(assembly, name))!.position;
		const { drag } = grabAt(assembly, name, [at[0] + 5, at[1], at[2] + 5], alt);
		return [drag.mode, assembly.joints.find(joint => joint.id === drag.joint)?.type];
	};
	assert.deepEqual(mode(engine, 'Crankshaft'), ['rotate', 'revolute']);
	assert.deepEqual(mode(engine, 'Piston 1'), ['slide', 'slider']);
	assert.equal(mode(engine, 'Rod 1')[0], 'reach');
	for (const half of ['Left strut tube', 'Left strut rod']) assert.deepEqual(mode(lid, half), ['slide', 'slider']);
	assert.deepEqual(mode(hexapod, 'Leg 1 rod', true), ['slide', 'slider']);
	assert.deepEqual(mode(hexapod, 'Platform', true), ['ball', 'ball']);
});
