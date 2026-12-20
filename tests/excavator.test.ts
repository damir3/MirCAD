import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Ray, Vector3 } from 'three';
import { poseMatrix, type Assembly, type Vec3 } from '../frontend/src/assembly';
import { armFollower } from '../frontend/src/assemblyArmDrag';
import { beginComponentDrag, type ComponentDrag } from '../frontend/src/assemblyDrag';
import { freeDofs } from '../frontend/src/assemblyMotion';
import { driveAssembly, settleAssembly, solveAssembly, type AssemblySolution } from '../frontend/src/assemblySolver';
import { readDocumentFile, writeDocumentFile } from '../frontend/src/projectFile';

const load = (bytes = new Uint8Array(readFileSync('tests/assets/excavator.mircad')).buffer) =>
	readDocumentFile(bytes, async () => assert.fail('Unexpected imported geometry'));
const joint = (assembly: Assembly, name: string) => assembly.joints.find(entry => entry.name === name)!;
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≉ ${b}`);
const drives = [['Boom pivot', 'Lift'], ['Dipper pivot', 'Crowd'], ['Bucket pivot', 'Curl']] as const;

function check(assembly: Assembly, solution: AssemblySolution, home: AssemblySolution) {
	for (const entry of assembly.joints) assert.equal(solution.joints.get(entry.id), 'ok', entry.name ?? String(entry.id));
	for (const [, name] of drives) {
		const slider = joint(assembly, name + ' stroke');
		const tube = slider.parent.occurrence, rod = slider.child.occurrence;
		// Both components have their origin at the pin, and local X along the cylinder.
		const axis = (id: number) => new Vector3(1, 0, 0).transformDirection(poseMatrix(solution.poses.get(id)!));
		const vector = (state: AssemblySolution) => new Vector3(...state.poses.get(rod)!.position)
			.sub(new Vector3(...state.poses.get(tube)!.position));
		const span = vector(solution);
		near(span.length() - vector(home).length(), solution.values.get(slider.id)!.tx!);
		near(span.normalize().dot(axis(tube)), 1);
		near(span.dot(axis(rod)), 1);
	}
}

test('Alt-dragging each excavator pivot extends and retracts its cylinder, leaving the other strokes alone', async () => {
	const { assembly } = await load();
	assert.ok(assembly);
	const home = solveAssembly(assembly);
	const y = new Vector3(0, 1, 0);
	for (const [name, actuator] of drives) {
		const pivot = joint(assembly, name);
		const center = new Vector3(...pivot.parent.frame.origin).applyMatrix4(poseMatrix(home.poses.get(pivot.parent.occurrence)!));
		const radius = new Vector3(-80, 0, 0);
		const drag: ComponentDrag = beginComponentDrag({
			assembly, solution: home, frame: origin => ({ frame: origin.frame }), occurrence: pivot.child.occurrence, alt: true,
			grab: center.clone().add(radius).toArray() as Vec3, viewDirection: [0, 1, 0],
		})!;
		assert.equal(drag.joint, pivot.id);
		for (const angle of [-90, -10, 0, 10, 90]) {
			const target = radius.clone().applyAxisAngle(y, angle * Math.PI / 180).add(center);
			const result = drag.update(new Ray(target.addScaledVector(y, -200), y), { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, 0] });
			const motion = result.joint!;
			const moved = solveAssembly(assembly, { values: new Map([[motion.id, motion.values]]) });
			check(assembly, moved, home);
			for (const [, other] of drives) {
				const slider = joint(assembly, other + ' stroke');
				const stroke = moved.values.get(slider.id)!.tx!;
				if (other === actuator && angle) assert.ok(stroke * angle < 0, other);
				else near(stroke, 0);
			}
		}
	}
});

test('the bucket four-bar and hydraulic strokes follow combined motion across save and reopen', async () => {
	const file = await load();
	const assembly = file.assembly!;
	const home = solveAssembly(assembly);
	assembly.joints.reverse();
	for (const [index, [name]] of drives.entries()) joint(assembly, name).values.ry = [-15, 20, -35][index];
	const moved = solveAssembly(assembly);
	check(assembly, moved, home);
	settleAssembly(assembly, moved);
	const reopened = (await load(await writeDocumentFile(file))).assembly!;
	const saved = solveAssembly(reopened);
	check(reopened, saved, home);
	for (const entry of reopened.joints.filter(entry => entry.passive)) {
		assert.deepEqual(freeDofs(entry, []), []);
		assert.deepEqual(entry.values, moved.values.get(entry.id));
	}
	for (const [name] of drives) joint(reopened, name).values.ry = 0;
	const restored = solveAssembly(reopened);
	check(reopened, restored, home);
	for (const [id, pose] of restored.poses) {
		const expected = poseMatrix(home.poses.get(id)!).elements;
		poseMatrix(pose).elements.forEach((value, i) => near(value, expected[i]));
	}
});

test('a stopped cylinder reports a conflict and a disconnected one falls back to saved motion', async () => {
	const assembly = (await load()).assembly!;
	const slider = joint(assembly, 'Lift stroke');
	slider.limits = { tx: { max: 2 } };
	joint(assembly, 'Boom pivot').values.ry = -10;
	const stopped = solveAssembly(assembly);
	assert.equal(stopped.values.get(slider.id)!.tx, 2);
	assert.equal(stopped.joints.get(slider.id), 'conflict');
	slider.suppressed = true;
	const open = solveAssembly(assembly);
	assert.equal(open.joints.get(slider.id), 'suppressed');
	assert.equal(open.poses.size, assembly.occurrences.length);
	assert.ok(![...open.joints.values()].includes('conflict'));
});

test('Alt-dragging either half of a cylinder drives only its own pivot and stops at its limits', async () => {
	const assembly = (await load()).assembly!;
	const home = solveAssembly(assembly);
	for (const [name, actuator] of drives) {
		const pivot = joint(assembly, name);
		const slider = joint(assembly, actuator + ' stroke');
		const axis = new Vector3(1, 0, 0).transformDirection(poseMatrix(home.poses.get(slider.parent.occurrence)!));
		for (const occurrence of [slider.parent.occurrence, slider.child.occurrence]) {
			const grab = new Vector3(...home.poses.get(occurrence)!.position);
			const drag = beginComponentDrag({
				assembly, solution: home, occurrence, alt: true, frame: origin => ({ frame: origin.frame }),
				grab: grab.toArray(), viewDirection: [0, 1, 0],
			})!;
			assert.equal(drag.mode, 'slide');
			assert.equal(drag.joint, slider.id);
			for (const distance of [-200, -12, 12, 200]) {
				const target = grab.clone().addScaledVector(axis, distance);
				const ray = new Ray(target.setY(-200), new Vector3(0, 1, 0));
				const input = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, 0] }).joint!;
				const back = driveAssembly(assembly, new Map([[input.id, input.values]]), [{ joint: input.id, dof: 'tx' }]);
				assert.deepEqual(back.heads, [{ joint: pivot.id, dof: 'ry' }]);
				const moved = solveAssembly(assembly, { values: back.values });
				check(assembly, moved, home);
				const angle = moved.values.get(pivot.id)!.ry!;
				assert.ok(angle * distance < 0);
				near(moved.values.get(slider.id)!.tx!, input.values.tx!);
				if (distance === -200) near(angle, pivot.limits!.ry!.max!);
				if (distance === 200) near(angle, pivot.limits!.ry!.min!);
			}
		}
	}
});

test('dragging any barrel or rod coordinates all three pivots from the current pose', async () => {
	const file = await load();
	const assembly = file.assembly!;
	const camera = file.assemblyCamera!;
	const view = new Vector3(...camera.target).sub(new Vector3(...camera.position)).normalize();
	const home = solveAssembly(assembly);
	const pivots = drives.map(([name]) => joint(assembly, name));
	const sliders = drives.map(([, name]) => joint(assembly, name + ' stroke'));
	assembly.joints.reverse();
	for (const [i, pivot] of pivots.entries()) pivot.values.ry = [-5, 7, -10][i];
	const start = solveAssembly(assembly);
	for (const slider of sliders) {
		for (const occurrence of [slider.parent.occurrence, slider.child.occurrence]) {
			// Use an off-axis surface point, keeping the same material point throughout.
			const local = new Vector3(occurrence === slider.parent.occurrence ? 120 : -45, -7, 3);
			const at = (state: AssemblySolution) => local.clone().applyMatrix4(poseMatrix(state.poses.get(occurrence)!));
			const drag = beginComponentDrag({
				assembly, solution: start, occurrence, frame: origin => ({ frame: origin.frame }),
				grab: at(start).toArray(), viewDirection: view.toArray(),
			})!;
			let previous = start;
			for (let k = 0; k <= 60; k++) {
				// Generate a reachable mouse path independently with forward kinematics.
				const turn = 12 * Math.sin(k * Math.PI / 30);
				const values = new Map(pivots.map((p, i) => [p.id, { ry: p.values.ry! + turn * [1, -0.4, -0.6][i] }]));
				const target = at(solveAssembly(assembly, { values }));
				const ray = new Ray(target.clone().addScaledVector(view, -2000), view);
				const { chain } = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, 0] });
				assert.ok(chain);
				assert.deepEqual(chain.heads.map(ref => ref.joint), pivots.map(p => p.id));
				const moved = solveAssembly(assembly, chain);
				check(assembly, moved, home);
				near(at(moved).distanceTo(target), 0);
				for (const [i, other] of sliders.entries()) {
					const change = moved.values.get(other.id)!.tx! - start.values.get(other.id)!.tx!;
					if (Math.abs(turn) > 1) assert.ok(Math.abs(change) > 0.01, drives[i][1]);
					else if (Math.abs(turn) < 1e-6) near(change, 0);
					const id = pivots[i].id;
					assert.ok(Math.abs(moved.values.get(id)!.ry! - (previous.values.get(id)!.ry ?? 0)) < 3);
				}
				previous = moved;
			}
		}
	}
});

test('all pivots stay continuous when a cylinder drag reverses near a dead centre', async () => {
	const assembly = (await load()).assembly!;
	const home = solveAssembly(assembly);
	for (const [, name] of drives) {
		const occurrence = joint(assembly, name + ' stroke').parent.occurrence;
		const local = new Vector3(120, -7, 3);
		const at = (state: AssemblySolution) => local.clone().applyMatrix4(poseMatrix(state.poses.get(occurrence)!));
		const grab = at(home);
		const drag = beginComponentDrag({
			assembly, solution: home, occurrence, grab: grab.toArray(),
			frame: origin => ({ frame: origin.frame }), viewDirection: [0, 1, 0],
		})!;
		let previous = home;
		for (let i = 1; i <= 160; i++) {
			const distance = Math.min(i, 160 - i);
			const ray = new Ray(grab.clone().add(new Vector3(-distance / 2, -1000, distance * Math.sqrt(3) / 2)), new Vector3(0, 1, 0));
			const { chain } = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, i] });
			assert.ok(chain);
			const moved = solveAssembly(assembly, chain);
			check(assembly, moved, home);
			for (const { joint: id } of chain.heads) {
				assert.ok(Math.abs(moved.values.get(id)!.ry! - (previous.values.get(id)!.ry ?? 0)) < 1);
			}
			assert.ok(at(moved).distanceTo(at(previous)) < 2);
			previous = moved;
		}
		near(at(previous).distanceTo(grab), 0);
	}
});

test('arm display eases coarse mouse events and settles exactly for two and three moving pivots', async () => {
	const assembly = (await load()).assembly!;
	const home = solveAssembly(assembly);
	for (const count of [2, 3]) for (const fps of [60, 120]) {
		const heads = drives.slice(0, count).map(([name]) => ({ joint: joint(assembly, name).id, dof: 'ry' as const }));
		const target = (angles: number[]) => new Map(heads.map(({ joint }, i) => [joint, { ry: angles[i] }]));
		const step = armFollower(heads, home.values);
		let previous = home;
		const end = target([-20, 14, 6]);
		const first = target([20, -35, 15]);
		for (let frame = 0; frame < fps; frame++) {
			const goal = frame < fps / 10 ? first : end;
			const values = step(goal, frame === 0 ? 500 : 1000 / fps);
			assert.equal(values.size, count);
			const moved = solveAssembly(assembly, { values });
			check(assembly, moved, home);
			for (const { joint } of heads) {
				const angle = moved.values.get(joint)!.ry!;
				const change = angle - (previous.values.get(joint)!.ry ?? 0);
				assert.ok(Math.abs(change) < 4);
				assert.ok(angle >= Math.min(0, first.get(joint)!.ry, end.get(joint)!.ry));
				assert.ok(angle <= Math.max(0, first.get(joint)!.ry, end.get(joint)!.ry));
			}
			if (!frame) assert.ok(moved.values.get(heads[0].joint)!.ry! > 0);
			if (frame === fps - 1) assert.equal(values, end);
			previous = moved;
		}
	}
});

test('a cylinder still drives its own pivot when the remaining arm is disconnected', async () => {
	const assembly = (await load()).assembly!;
	joint(assembly, 'Curl stroke').suppressed = true;
	const slider = joint(assembly, 'Crowd stroke');
	const solution = solveAssembly(assembly);
	const occurrence = slider.child.occurrence;
	const drag = beginComponentDrag({
		assembly, solution, occurrence, frame: origin => ({ frame: origin.frame }),
		grab: solution.poses.get(occurrence)!.position, viewDirection: [0, 1, 0],
	})!;
	const ray = new Ray(new Vector3(...solution.poses.get(occurrence)!.position).add(new Vector3(0, -200, 10)), new Vector3(0, 1, 0));
	const moved = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, -10] });
	assert.equal(moved.joint?.id, slider.id);
	assert.ok(moved.joint.values.tx! > 0);
});

test('stroke inputs reproduce the full arm pose through the rocker and survive committing the drive', async () => {
	const file = await load();
	const assembly = file.assembly!;
	assembly.joints.reverse();
	const home = solveAssembly(assembly);
	const sliders = drives.map(([, name]) => joint(assembly, name + ' stroke'));
	for (let i = 0; i <= 20; i++) {
		const angles = new Map(drives.map(([name], k) => {
			const pivot = joint(assembly, name);
			const { min, max } = pivot.limits!.ry!;
			return [pivot.id, { ry: min! + (max! - min!) * (k === 1 ? 20 - i : i) / 20 }] as const;
		}));
		const expected = solveAssembly(assembly, { values: angles });
		const strokes = new Map(sliders.map(j => [j.id, expected.values.get(j.id)!]));
		const actual = solveAssembly(assembly, { values: strokes });
		check(assembly, actual, home);
		for (const [id, { ry }] of angles) near(actual.values.get(id)!.ry!, ry);
	}
	// Commit a nonzero stroke using the same heads as the drag and animation controls.
	const slider = sliders[2];
	const drive = driveAssembly(assembly, new Map([[slider.id, { tx: 40 }]]), [{ joint: slider.id, dof: 'tx' }]);
	for (const ref of drive.heads) assembly.joints.find(j => j.id === ref.joint)!.values = drive.values.get(ref.joint)!;
	settleAssembly(assembly, solveAssembly(assembly));
	const reopened = (await load(await writeDocumentFile(file))).assembly!;
	const saved = solveAssembly(reopened);
	near(saved.values.get(slider.id)!.tx!, 40);
	near(saved.values.get(sliders[0].id)!.tx!, 0);
	near(saved.values.get(sliders[1].id)!.tx!, 0);
	check(reopened, saved, home);
});

test('the five yellow teeth belong to the bucket part without extra assembly joints', async () => {
	const { assembly, parts, materials } = await load();
	assert.ok(assembly);
	const bucket = parts.find(part => part.name === 'Bucket')!;
	const teeth = Object.entries(bucket.project.bodyNames!).filter(([, name]) => name.startsWith('Tooth '));
	assert.equal(teeth.length, 5);
	for (const [id] of teeth) {
		const material = bucket.project.bodyMaterials![Number(id)];
		assert.equal(materials?.find(entry => entry.id === material)?.color, '#efb731');
	}
	assert.equal(assembly.occurrences.filter(o => o.part === bucket.id).length, 1);
	assert.ok(!parts.some(part => part.name === 'Bucket tooth'));
	assert.ok(!assembly.joints.some(j => j.name?.startsWith('Tooth ')));
});

test('pulling the bucket, a tooth or the stick moves the pivots up to the grabbed link and saves the pose', async () => {
	const file = await load();
	const assembly = file.assembly!;
	const home = solveAssembly(assembly);
	const camera = file.assemblyCamera!;
	const view = new Vector3(...camera.target).sub(new Vector3(...camera.position)).normalize();
	const bucket = joint(assembly, 'Bucket pivot').child.occurrence;
	const stick = joint(assembly, 'Dipper pivot').child.occurrence;
	const grabs: [number, Vec3][] = [[bucket, [-830, -99, 532]], [bucket, [-968.9, -80.76, 496.25]], [stick, [-550, -24, 635]]];
	for (const [occurrence, grab] of grabs) {
		const start = solveAssembly(assembly);
		const local = new Vector3(...grab).applyMatrix4(poseMatrix(home.poses.get(occurrence)!).invert());
		const point = local.clone().applyMatrix4(poseMatrix(start.poses.get(occurrence)!));
		const drag = beginComponentDrag({
			assembly, solution: start, occurrence, frame: origin => ({ frame: origin.frame }),
			grab: point.toArray(), viewDirection: view.toArray(),
		})!;
		assert.equal(drag.mode, 'reach');
		const move = (dx: number, dz: number) => {
			const target = point.clone().add(new Vector3(dx, 0, dz));
			const ray = new Ray(target.clone().addScaledVector(view, -2000), view);
			const { chain } = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, 0] });
			assert.ok(chain);
			assert.equal(chain.heads.length, occurrence === stick ? 2 : 3);
			const moved = solveAssembly(assembly, { values: chain.values });
			check(assembly, moved, home);
			const actual = local.clone().applyMatrix4(poseMatrix(moved.poses.get(occurrence)!));
			return { moved, chain, error: actual.distanceTo(target) };
		};
		// No motion on press, including when starting from an already moved arm.
		for (const [id, value] of move(0, 0).chain.values) near(value.ry!, start.values.get(id)!.ry ?? 0);
		const far = move(2000, -1500);
		assert.ok(far.error > 0);
		for (const [name] of drives) {
			const pivot = joint(assembly, name);
			const angle = far.moved.values.get(pivot.id)!.ry!;
			assert.ok(angle >= pivot.limits!.ry!.min! && angle <= pivot.limits!.ry!.max!);
		}
		near(move(0, 0).error, 0);
		const { moved, chain, error } = move(60, -40);
		near(error, 0);
		if (occurrence === stick) {
			const pin = joint(assembly, 'Bucket pivot').id;
			near(moved.values.get(pin)!.ry!, start.values.get(pin)!.ry!);
			assert.ok(!chain.values.has(pin));
		} else {
			near(poseMatrix(moved.poses.get(bucket)!).elements[0], poseMatrix(start.poses.get(bucket)!).elements[0]);
		}
		for (const [, actuator] of drives) {
			const id = joint(assembly, actuator + ' stroke').id;
			const change = moved.values.get(id)!.tx! - start.values.get(id)!.tx!;
			if (occurrence === stick && actuator === 'Curl') near(change, 0);
			else assert.ok(Math.abs(change) > 0.01, actuator);
		}
		// A preview must leave the document untouched. Commit the moved angles together.
		assert.deepEqual(solveAssembly(assembly).values, start.values);
		for (const ref of chain.heads) assembly.joints.find(j => j.id === ref.joint)!.values = chain.values.get(ref.joint)!;
		settleAssembly(assembly, solveAssembly(assembly));
		const saved = solveAssembly((await load(await writeDocumentFile(file))).assembly!);
		for (const [id, expected] of moved.poses) {
			const actual = poseMatrix(saved.poses.get(id)!).elements;
			poseMatrix(expected).elements.forEach((value, i) => near(actual[i], value));
		}
	}
});

test('lifting the boom drives all three cylinders and shares bucket levelling up to the joint stops', async () => {
	const file = await load();
	const assembly = file.assembly!;
	const home = solveAssembly(assembly);
	const [boom, stick, bucket] = drives.map(([name]) => joint(assembly, name));
	const camera = file.assemblyCamera!;
	const view = new Vector3(...camera.target).sub(new Vector3(...camera.position)).normalize();
	const foot = new Vector3(...boom.parent.frame.origin);
	const grab = new Vector3(-148, -42, 378);
	const begin = () => {
		const start = solveAssembly(assembly);
		const drag = beginComponentDrag({
			assembly, solution: start, occurrence: boom.child.occurrence, frame: origin => ({ frame: origin.frame }),
			grab: grab.toArray(), viewDirection: view.toArray(),
		})!;
		return (turn: number) => {
			const target = grab.clone().sub(foot).applyAxisAngle(new Vector3(0, 1, 0), turn * Math.PI / 180).add(foot);
			const ray = new Ray(target.addScaledVector(view, -2000), view);
			const { chain } = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, 0] });
			assert.ok(chain);
			assert.deepEqual(chain.heads.map(head => head.joint), [boom.id, stick.id, bucket.id]);
			const moved = solveAssembly(assembly, { values: chain.values });
			check(assembly, moved, home);
			return moved;
		};
	};
	const move = begin();
	for (const turn of [-60, -12, 18, 60, 0]) {
		const moved = move(turn);
		const angle = Math.max(-24, Math.min(25, turn));
		near(moved.values.get(boom.id)!.ry!, angle);
		near(moved.values.get(stick.id)!.ry!, -angle / 2);
		near(moved.values.get(bucket.id)!.ry!, -angle / 2);
		for (const [, actuator] of drives) {
			const stroke = moved.values.get(joint(assembly, actuator + ' stroke').id)!.tx!;
			if (turn) assert.ok(Math.abs(stroke) > 0.01, actuator);
			else near(stroke, 0);
		}
	}
	stick.values.ry = 28;
	const limited = begin()(-20);
	near(limited.values.get(stick.id)!.ry!, 30);
	near(limited.values.get(bucket.id)!.ry!, 18);
	bucket.values.ry = 29;
	const saturated = begin()(-20);
	near(saturated.values.get(boom.id)!.ry!, -20);
	near(saturated.values.get(stick.id)!.ry!, 30);
	near(saturated.values.get(bucket.id)!.ry!, 30);
});

test('a grab at the elbow moves the boom without turning the stick about the grabbed pin', async () => {
	const assembly = (await load()).assembly!;
	const home = solveAssembly(assembly);
	const pivot = joint(assembly, 'Dipper pivot');
	const elbow = new Vector3(...home.poses.get(pivot.child.occurrence)!.position);
	const drag = beginComponentDrag({
		assembly, solution: home, occurrence: pivot.child.occurrence, grab: elbow.toArray(),
		frame: origin => ({ frame: origin.frame }), viewDirection: [0, 1, 0],
	})!;
	const ray = new Ray(elbow.add(new Vector3(80, -200, 0)), new Vector3(0, 1, 0));
	const { chain } = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [80, 0] });
	assert.ok(chain);
	const moved = solveAssembly(assembly, { values: chain.values });
	check(assembly, moved, home);
	assert.ok(moved.values.get(joint(assembly, 'Boom pivot').id)!.ry! > 0);
	near(moved.values.get(pivot.id)!.ry!, 0);
});

test('small pointer steps near the boom stop do not flip the bucket to the other bend', async () => {
	const assembly = (await load()).assembly!;
	const pivot = joint(assembly, 'Bucket pivot');
	const grab: Vec3 = [-830, -99, 532];
	const drag = beginComponentDrag({
		assembly, solution: solveAssembly(assembly), occurrence: pivot.child.occurrence,
		grab, frame: origin => ({ frame: origin.frame }), viewDirection: [0, 1, 0],
	})!;
	let last = 0;
	for (let distance = 0; distance < 320; distance += 3) {
		const point = new Vector3(...grab).addScaledVector(new Vector3(Math.cos(Math.PI / 12), 0, -Math.sin(Math.PI / 12)), distance);
		const ray = new Ray(point.setY(-200), new Vector3(0, 1, 0));
		const moved = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [distance, 0] });
		const angle = moved.chain!.values.get(pivot.id)!.ry!;
		assert.ok(Math.abs(angle - last) < 10);
		last = angle;
	}
});

test('direct arm drags stay continuous on the way to a stop and back to the grab', async () => {
	const assembly = (await load()).assembly!;
	const home = solveAssembly(assembly);
	const grabs: [string, Vec3, number][] = [
		['Boom pivot', [-148, -42, 378], -30],
		['Dipper pivot', [-550, -24, 635], 120],
		['Bucket pivot', [-830, -99, 532], 210],
		['Bucket pivot', [-968.9, -80.76, 496.25], 210],
	];
	for (const [name, grab, direction] of grabs) {
		const occurrence = joint(assembly, name).child.occurrence;
		const drag = beginComponentDrag({
			assembly, solution: home, occurrence, grab,
			frame: origin => ({ frame: origin.frame }), viewDirection: [0, 1, 0],
		})!;
		const angle = direction * Math.PI / 180;
		const step = new Vector3(Math.cos(angle), 0, Math.sin(angle));
		let previous = home.values;
		for (let i = 1; i <= 640; i++) {
			const point = new Vector3(...grab).addScaledVector(step, Math.min(i, 640 - i));
			const ray = new Ray(point.setY(-200), new Vector3(0, 1, 0));
			const { chain } = drag.update(ray, { right: [1, 0, 0], up: [0, 0, 1], pixels: [0, 0] });
			assert.ok(chain);
			for (const { joint: id, dof } of chain.heads) {
				const value: number = chain.values.get(id)![dof]!;
				assert.ok(Math.abs(value - (previous.get(id)?.[dof] ?? 0)) < 0.5, name);
				if (i === 640) near(value, home.values.get(id)?.[dof] ?? 0);
			}
			if (i % 40 === 0) check(assembly, solveAssembly(assembly, chain), home);
			previous = chain.values;
		}
	}
});
