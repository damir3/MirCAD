import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Ray, Vector3 } from 'three';
import { addOccurrence, emptyAssembly, identityFrame, poseMatrix, type Assembly, type Joint, type Vec3 } from '../frontend/src/assembly';
import { findCylinders } from '../frontend/src/assemblyCylinders';
import { beginComponentDrag, dragTarget } from '../frontend/src/assemblyDrag';
import { solveAssembly, type AssemblySolution } from '../frontend/src/assemblySolver';
import { readDocumentFile } from '../frontend/src/projectFile';

const excavator = async () => (await readDocumentFile(new Uint8Array(readFileSync('tests/assets/excavator.mircad')).buffer)).assembly!;
const joint = (assembly: Assembly, name: string) => assembly.joints.find(entry => entry.name === name)!;
const near = (a: number, b: number, tolerance = 1e-5) => assert.ok(Math.abs(a - b) < tolerance, `${a} ≉ ${b}`);
const view = { right: [1, 0, 0] as Vec3, up: [0, 0, 1] as Vec3, pixels: [0, 0] as [number, number] };

/** The same joint, picked on its other component first. */
function turnOver(entry: Joint) {
	[entry.parent, entry.child] = [entry.child, entry.parent];
	entry.values = Object.fromEntries(Object.entries(entry.values).map(([dof, value]) => [dof, -value]));
	entry.limits = entry.limits && Object.fromEntries(Object.entries(entry.limits).map(([dof, { min, max }]) => [dof, {
		...max === undefined ? {} : { min: -max }, ...min === undefined ? {} : { max: -min },
	}]));
}

/** The excavator as if put together by hand, from ordinary joints. */
async function byHand(turned: (index: number) => boolean) {
	const assembly = await excavator();
	assembly.joints.forEach((entry, index) => {
		delete entry.passive;
		if (turned(index)) turnOver(entry);
	});
	return assembly;
}

function drag(assembly: Assembly, start: AssemblySolution, occurrence: number, grab: Vec3) {
	const moving = beginComponentDrag({ assembly, solution: start, occurrence, grab, frame: origin => ({ frame: origin.frame }), viewDirection: [0, 1, 0] })!;
	let shown = start;
	return {
		mode: moving.mode, joint: moving.joint,
		to(dx: number, dz: number) {
			const { chain, joint } = moving.update(new Ray(new Vector3(grab[0] + dx, -2000, grab[2] + dz), new Vector3(0, 1, 0)), view);
			assert.ok(chain ?? joint);
			return shown = solveAssembly(assembly, { values: chain?.values ?? new Map([[joint!.id, joint!.values]]), guess: shown.values });
		},
	};
}

const orders: [string, (index: number) => boolean][] = [
	['as picked', () => false], ['all the other way', () => true], ['every second one', index => index % 2 === 0], ['every third one', index => index % 3 === 0],
];

test('the cylinders of an excavator made of ordinary joints are found, whichever way the joints were picked', async () => {
	for (const [order, turned] of orders) {
		const assembly = await byHand(turned);
		const { list } = findCylinders(assembly, solveAssembly(assembly));
		const found = new Map(list.map(({ slider, pivot, rocker }) => [slider.name, [pivot.name, rocker?.pin.name]]));
		assert.deepEqual([...found].sort(), [
			['Crowd stroke', ['Dipper pivot', undefined]], ['Curl stroke', ['Bucket pivot', 'Left rocker']], ['Lift stroke', ['Boom pivot', undefined]],
		], order);
	}
});

test('dragging an excavator made of ordinary joints moves it just like the one with passive joints', async () => {
	const reference = await excavator();
	const home = solveAssembly(reference);
	const stroke = (name: string) => joint(reference, name + ' stroke');
	const at = (id: number) => home.poses.get(id)!.position;
	const grabs: [number, Vec3][] = [
		[joint(reference, 'Bucket pivot').child.occurrence, [-830, -99, 532]],
		[joint(reference, 'Dipper pivot').child.occurrence, [-550, -24, 635]],
		[joint(reference, 'Boom pivot').child.occurrence, [-148, -42, 378]],
		...['Lift', 'Crowd', 'Curl'].flatMap((name): [number, Vec3][] => [
			[stroke(name).parent.occurrence, at(stroke(name).parent.occurrence)], [stroke(name).child.occurrence, at(stroke(name).child.occurrence)],
		]).slice(1),
	];
	for (const [order, turned] of orders) {
		const assembly = await byHand(turned);
		const start = solveAssembly(assembly);
		for (const [occurrence, grab] of grabs) {
			const expected = drag(reference, home, occurrence, grab), actual = drag(assembly, start, occurrence, grab);
			assert.equal(actual.mode, expected.mode);
			for (let step = 1; step <= 30; step++) {
				const [dx, dz] = [5 * step, -4 * step];
				const a = expected.to(dx, dz), b = actual.to(dx, dz);
				for (const [id, status] of b.joints) assert.equal(status, 'ok', `${order}, ${id}`);
				for (const [id, pose] of a.poses) {
					const other = poseMatrix(b.poses.get(id)!).elements;
					poseMatrix(pose).elements.forEach((value, index) => near(other[index], value, 1e-4));
				}
			}
		}
	}
});

test('the strokes alone stop an arm whose pivots have no limits', async () => {
	const assembly = await byHand(() => false);
	const pivots = ['Boom pivot', 'Dipper pivot', 'Bucket pivot'].map(name => joint(assembly, name));
	const limits = pivots.map(pivot => pivot.limits!.ry!);
	for (const pivot of pivots) delete pivot.limits;
	const start = solveAssembly(assembly);
	const boom = drag(assembly, start, pivots[0].child.occurrence, [-148, -42, 378]);
	for (const direction of [1, -1]) {
		let solution = start;
		for (let step = 1; step <= 40; step++) {
			solution = boom.to(-10 * step * direction, -10 * step * direction);
			for (const status of solution.joints.values()) assert.equal(status, 'ok');
		}
		const angle = solution.values.get(pivots[0].id)!.ry!;
		near(angle, angle < 0 ? limits[0].min! : limits[0].max!, 1e-3);
		boom.to(0, 0);
	}
});

interface Pin { type?: Joint['type']; axis?: Joint['axis']; at: Vec3; limits?: Joint['limits'] }

/** An assembly of numbered components, all with their origins at the world's, the first one grounded. */
function mechanism(count: number, connections: [parent: number, child: number, pin: Pin][]) {
	const assembly = emptyAssembly();
	const components = Array.from({ length: count }, () => addOccurrence(assembly, 1));
	components.forEach((entry, index) => {
		if (index) delete entry.grounded;
		else entry.grounded = true;
	});
	for (const [parent, child, { type = 'revolute', axis = 'y', at, limits }] of connections) {
		const end = (index: number) => ({ occurrence: components[index].id, snap: { kind: 'fixed' as const }, frame: { ...identityFrame(), origin: at } });
		assembly.joints.push({
			id: assembly.nextId++, index: assembly.joints.length + 1, type, axis, asBuilt: true,
			parent: end(parent), child: end(child), offset: [0, 0, 0], angle: 0, values: {}, limits,
		});
	}
	return { assembly, components: components.map(entry => entry.id), solution: solveAssembly(assembly) };
}

test('a strut on a lid is a cylinder, through pins that are components of their own', () => {
	// Base 0, lid 1, barrel 2, rod 3, and the pins 4 and 5 fixed to the base and the lid.
	const { assembly, components, solution } = mechanism(6, [
		[1, 0, { at: [0, 0, 0] }], [0, 4, { type: 'rigid', at: [50, 0, 0] }], [5, 1, { type: 'rigid', at: [50, 0, 80] }],
		[2, 4, { at: [50, 0, 0] }], [5, 3, { type: 'cylindrical', at: [50, 0, 80] }], [3, 2, { type: 'slider', axis: 'z', at: [50, 0, 40], limits: { tz: { min: -20, max: 10 } } }],
	]);
	const { list } = findCylinders(assembly, solution);
	assert.deepEqual(list.map(({ slider, pivot }) => [slider.id, pivot.id]), [[assembly.joints[5].id, assembly.joints[0].id]]);
	for (const half of [2, 3]) {
		const strut = drag(assembly, solution, components[half], [50, 0, 40]);
		assert.equal(strut.joint, assembly.joints[5].id);
		const moved = strut.to(0, 8);
		near(moved.values.get(assembly.joints[5].id)!.tz!, 8);
		assert.ok(Math.abs(moved.values.get(assembly.joints[0].id)!.ry!) > 1);
		for (const status of moved.joints.values()) assert.equal(status, 'ok');
	}
});

test('the piston of a crank mechanism is not a cylinder', () => {
	// Block 0, crank 1, rod 2, piston 3.
	const { assembly, components, solution } = mechanism(4, [
		[0, 1, { at: [0, 0, 0] }], [1, 2, { at: [0, 0, 20] }], [2, 3, { at: [80, 0, 0] }], [0, 3, { type: 'slider', axis: 'x', at: [80, 0, 0] }],
	]);
	assert.deepEqual(findCylinders(assembly, solution).list, []);
	const target = dragTarget(assembly, solution, components[1]);
	assert.ok(target && 'joint' in target && target.joint === assembly.joints[0]);
});

test('a tie may hang on the cylinder pin, and a guided lever is not the arm', () => {
	// Carrier 0, lever 1, bucket 2, tie 3, barrel 4, rod 5.
	const parts: [number, number, Pin][] = [
		[0, 1, { at: [0, 0, 0] }], [0, 2, { at: [60, 0, 0] }], [3, 2, { at: [70, 0, 40] }],
		[0, 4, { at: [-100, 0, 40] }], [1, 5, { at: [0, 0, 40] }], [4, 5, { type: 'slider', axis: 'x', at: [-50, 0, 40] }],
	];
	for (const holder of [1, 5]) {
		const { assembly, solution } = mechanism(6, [...parts, [holder, 3, { at: [0, 0, 40] }]]);
		const [found] = findCylinders(assembly, solution).list;
		assert.equal(found.pivot, assembly.joints[1]);
		assert.equal(found.rocker?.pin, assembly.joints[0]);
	}
	// With another arm hinged on it, the lever is the arm, and the tie only guides component 2.
	const { assembly, solution } = mechanism(7, [...parts, [1, 3, { at: [0, 0, 40] }], [1, 6, { at: [0, 0, 90] }]]);
	const [found] = findCylinders(assembly, solution).list;
	assert.equal(found.pivot, assembly.joints[0]);
	assert.equal(found.rocker, undefined);
});

test('a stroke that an expression or a motion link sets keeps the arm from being dragged as a whole', async () => {
	for (const by of ['expression', 'link']) {
		const assembly = await byHand(() => false);
		const slider = joint(assembly, 'Lift stroke');
		if (by === 'expression') slider.expressions = { tx: '0' };
		else assembly.motionLinks.push({ id: assembly.nextId++, index: 1, driver: { joint: joint(assembly, 'Crowd stroke').id, dof: 'tx' }, driven: { joint: slider.id, dof: 'tx' }, ratio: 0.1, offset: 0 });
		const start = solveAssembly(assembly);
		const moving = drag(assembly, start, joint(assembly, 'Boom pivot').child.occurrence, [-148, -42, 378]);
		assert.equal(moving.mode, 'rotate', by);
	}
});
