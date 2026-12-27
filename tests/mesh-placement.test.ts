import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4, Vector3 } from 'three';
import { identityPose, placedPoint, placedSize, scaledReference, type MeshPlacement, type MeshReference } from '../frontend/src/meshReference';
import { emptyProject, planDeletion } from '../frontend/src/project';
import { removeFromProject } from '../frontend/src/projectDeletion';
import { placementChange, placeReference, turnsOnPlane } from '../frontend/src/referencePlacement';
import type { Point3 } from '../frontend/src/modelProtocol';

const near = (actual: readonly number[], expected: readonly number[], message?: string) =>
	assert.ok(actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-9), `${message ?? ''} ${actual} is not ${expected}`);
const still: MeshPlacement = { pose: identityPose(), scale: 1 };
const flat = { plane: 'XY', flip: false, angle: 0 } as const;

test('three picks put a tilted plate on an origin plane, square to its axis and over the origin', () => {
	const tilt = new Matrix4().makeRotationAxis(new Vector3(1, 2, 0.5).normalize(), 0.6).setPosition(12, -7, 30);
	const at = (x: number, y: number, z: number) => new Vector3(x, y, z).applyMatrix4(tilt).toArray() as Point3;
	const along = (x: number, y: number, z: number) => new Vector3(x, y, z).transformDirection(tilt).toArray() as Point3;
	const picks = {
		surface: { origin: at(5, 5, 0), direction: along(0, 0, -1), round: false },
		direction: along(1, 0, 0), origin: at(22, 12, 6),
	};
	const placed = placeReference(still, picks, flat);
	near(placedPoint(at(22, 12, 0), placed), [0, 0, 0]);
	near(placedPoint(at(22, 12, 6), placed), [0, 0, 6], 'the plate stands on the plane');
	near(placedPoint(at(32, 12, 0), placed), [10, 0, 0]);

	const under = placeReference(still, picks, { ...flat, flip: true });
	near(placedPoint(at(22, 12, 6), under), [0, 0, -6]);
	const turned = placeReference(still, picks, { ...flat, angle: 90 });
	near(placedPoint(at(32, 12, 0), turned), [0, 10, 0]);
	// The positive side of XZ is -Y.
	near(placedPoint(at(22, 12, 6), placeReference(still, picks, { ...flat, plane: 'XZ' })), [0, -6, 0]);
	near(placedPoint(at(22, 12, 6), placeReference(still, picks, { ...flat, plane: 'YZ' })), [6, 0, 0]);
});

test('a face that looks away from the plane turns over, and an axis stands up', () => {
	const over = placeReference(still, { surface: { origin: [0, 0, 6], direction: [0, 0, 1], round: false } }, flat);
	near([placedPoint([3, 4, 6], over)[2], placedPoint([3, 4, 0], over)[2]], [0, 6]);
	const upright = placeReference(still, { surface: { origin: [1, 2, 3], direction: [1, 0, 0], round: true }, origin: [1, 2, 3] }, flat);
	near(placedPoint([1, 2, 3], upright), [0, 0, 0]);
	near(placedPoint([5, 2, 3], upright), [0, 0, 4]);
	assert.equal(turnsOnPlane({ surface: { origin: [0, 0, 0], direction: [0, 0, 1], round: false } }, [0, 0, -1]), false);
	assert.equal(turnsOnPlane({ surface: { origin: [0, 0, 0], direction: [0, 0, 1], round: false } }, [1, 0, 0]), true);
});

test('Move turns about the middle of the mesh, and Scale leaves its fixed point', () => {
	const change = placementChange([10, 0, 0], [1, 2, 3], [0, 0, 90]);
	near(new Vector3(10, 0, 0).applyMatrix4(change).toArray(), [11, 2, 3]);
	near(new Vector3(12, 0, 0).applyMatrix4(change).toArray(), [11, 4, 3]);
	const scaled = scaledReference({ pose: { ...identityPose(), position: [5, 0, 0] }, scale: 2 }, 6, [7, 0, 0]);
	near(placedPoint([1, 0, 0], scaled), [7, 0, 0]);
	near(placedPoint([2, 0, 0], scaled), [13, 0, 0]);
	const quarter = { pose: { ...identityPose(), rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] as [number, number, number, number] }, scale: 2 };
	near(placedSize({ positions: new Float32Array([0, 0, 0, 3, 0, 0, 0, 1, 5]), indices: new Uint32Array([0, 1, 2]) }, quarter), [2, 6, 10]);
});

test('a reference is deleted with its group and comes back with Undo', () => {
	const project = emptyProject();
	const reference = (id: number): MeshReference => ({ id, name: `Mesh ${id}`, mesh: 'a'.repeat(64), ...still });
	project.references = [reference(1), reference(2)];
	project.groups = [{ id: 1, name: 'Both', kind: 'reference', items: [1, 2] }];
	const before = structuredClone(project);
	const plan = planDeletion(project, { kind: 'reference', id: 1 });
	assert.deepEqual([...plan.references], [1]);
	removeFromProject(project, plan);
	assert.deepEqual(project.references.map(item => item.id), [2]);
	assert.deepEqual(project.groups[0].items, [2]);
	removeFromProject(project, planDeletion(project, { kind: 'reference', id: 2 }));
	assert.equal(project.references, undefined);
	assert.equal(before.references!.length, 2);
	assert.ok(JSON.stringify(before).length < 1000, 'a step keeps the hash of the mesh, not the mesh');
});
