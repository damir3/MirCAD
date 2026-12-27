import assert from 'node:assert/strict';
import test from 'node:test';
import { alignSnapFrame, readAlignSnap } from '../frontend/src/align';
import { constructionDependents, planeNormal, readConstruction, readPointReference, resolveConstruction, type ConstructionDefinition, type ConstructionItem } from '../frontend/src/construction';
import { meshSketchPlane, placedRound, regionAxis, regionPlane, type MeshAxisInput, type MeshPointInput } from '../frontend/src/meshInputs';
import { identityPose, type MeshPlacement, type MeshReference } from '../frontend/src/meshReference';
import { MeshRegions } from '../frontend/src/meshRegion';
import { loadMesh, prepareMesh } from '../frontend/src/meshShape';
import { datumFrame } from '../frontend/src/modelInputs';
import { emptyProject, planDeletion, readProject, usesMeshes } from '../frontend/src/project';
import { meshOf, plateWithHole } from './meshFixtures';

const near = (actual: readonly number[], expected: readonly number[]) =>
	assert.ok(actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-6), `${actual} is not ${expected}`);

/** A 40 × 20 × 5 plate with a hole of radius 4 in the middle, and what its triangles are. */
const plate = (() => {
	const data = meshOf(plateWithHole(40, 20, 4, 24));
	const mesh = loadMesh('a'.repeat(64), data, prepareMesh(data));
	const { min, max } = mesh.info;
	const regions = new MeshRegions({ data: mesh.data, neighbors: mesh.neighbors, size: 40 });
	const all = Array.from({ length: mesh.data.indices.length / 3 }, (_, triangle) => regions.at(triangle));
	const height = max[2];
	return {
		mesh, min, height,
		top: regionPlane(7, all.find(({ shape }) => shape.kind === 'plane' && shape.direction[2] > 0.99)!)!,
		bottom: regionPlane(7, all.find(({ shape }) => shape.kind === 'plane' && shape.direction[2] < -0.99)!)!,
		hole: regionAxis(7, all.find(({ shape }) => shape.kind === 'cylinder')!)!,
	};
})();

const still: MeshPlacement = { pose: identityPose(), scale: 1 };
const resolver = (placement: MeshPlacement | undefined, items: ConstructionItem[] = []) => resolveConstruction(items, {
	datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined,
	mesh: id => id === 7 ? placement : undefined,
});
const plane = (definition: ConstructionDefinition, placement: MeshPlacement | undefined = still) => {
	const geometry = resolver(placement).evaluate(definition)?.geometry;
	return geometry?.kind === 'plane' ? geometry.plane : undefined;
};

test('planes and axes are made on the faces and holes of a mesh', () => {
	const { top, bottom, hole, height } = plate;
	near(plane({ mode: 'offsetPlane', inputs: [top], values: [3] })!.origin, [...top.origin.slice(0, 2), height + 3]);
	const middle = plane({ mode: 'midplane', inputs: [top, bottom], values: [] })!;
	assert.ok(Math.abs(middle.origin[2] - height / 2) < 1e-9);
	const tangent = plane({ mode: 'tangentPlane', inputs: [hole], values: [0, 0] })!;
	const normal = planeNormal(tangent);
	assert.ok(Math.abs(Math.abs(normal.dot({ x: tangent.origin[0] - hole.points[0][0], y: tangent.origin[1] - hole.points[0][1], z: 0 } as never)) - 4) < 1e-6);
	assert.ok(Math.abs(normal.z) < 1e-9);
	const axis = resolver(still).evaluate({ mode: 'surfaceAxis', inputs: [hole], values: [] })?.geometry;
	assert.ok(axis?.kind === 'axis' && Math.abs(axis.points[0][0] - axis.points[1][0]) < 1e-9);
	assert.ok(plane({ mode: 'perpendicularPlane', inputs: [top], values: [0, 0] }));
	assert.ok(plane({ mode: 'planeAlongPath', inputs: [hole], values: [1, 0, 2, 0] }));
});

test('what is made on a mesh goes with it, and is lost with it', () => {
	const moved: MeshPlacement = { pose: { position: [10, 0, 0], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] }, scale: 2 };
	const { top, hole, height } = plate;
	const offset = plane({ mode: 'offsetPlane', inputs: [top], values: [3] }, moved)!;
	near(planeNormal(offset).toArray(), [1, 0, 0]);
	assert.ok(Math.abs(offset.origin[0] - (10 + 2 * height + 3)) < 1e-9, 'the offset is in millimeters, whatever the scale');
	assert.ok(Math.abs(placedRound(hole, moved)!.radius - 8) < 1e-6);
	assert.equal(resolver(undefined).evaluate({ mode: 'offsetPlane', inputs: [top], values: [3] }), undefined);
	const point: MeshPointInput = { kind: 'meshPoint', reference: 7, point: [1, 2, 3], normal: [0, 0, 1] };
	near(resolver(moved).resolvePoint(point)!.point.toArray(), [16, 4, -2]);
	near(alignSnapFrame(point, { mesh: () => moved })!.z, [1, 0, 0]);
	assert.equal(alignSnapFrame(point, {}), undefined);
});

test('a cone keeps its slope and the radius in its middle', () => {
	const cone: MeshAxisInput = { kind: 'meshAxis', reference: 7, points: [[0, 0, 2], [0, 0, 6]], round: { radius: 1, slope: 0.5 } };
	const round = placedRound(cone, { ...still, scale: 3 })!;
	near([...round.origin, round.radius, round.slope], [0, 0, 12, 6, 0.5]);
});

test('a sketch on a mesh has the coordinates of the part', () => {
	const { origin, x_dir } = meshSketchPlane(plate.top, still);
	near(origin, [0, 0, plate.height]);
	near(x_dir, [1, 0, 0]);
});

test('inputs on a mesh are read back, and need their mesh', () => {
	const { top, hole } = plate;
	const items = [
		{ id: 1, name: 'Offset', mode: 'offsetPlane', inputs: [top], values: [3] },
		{ id: 2, name: 'Tangent', mode: 'tangentPlane', inputs: [hole], values: [0, 0] },
		{ id: 3, name: 'Point', mode: 'vertexPoint', inputs: [{ kind: 'meshPoint', reference: 7, point: [1, 2, 3], normal: [0, 0, 1] }], values: [0] },
		{ id: 4, name: 'On it', mode: 'offsetPlane', inputs: [{ kind: 'construction', id: 1 }], values: [1] },
	];
	const unique = (id: unknown) => id as number;
	const read = readConstruction(structuredClone(items), unique, new Set([7]));
	assert.deepEqual(read, items);
	assert.throws(() => readConstruction(structuredClone(items), unique), /Invalid construction reference/);
	const { round: _, ...edge } = hole;
	assert.throws(() => readConstruction([{ ...items[1], inputs: [edge] }], unique, new Set([7])), /Invalid/);
	assert.throws(() => readConstruction([{ id: 1, name: 'Edges', mode: 'edgeAxis', inputs: [hole], values: [] }], unique, new Set([7])), /Invalid/);
	assert.throws(() => readPointReference({ kind: 'meshPoint', reference: 7, point: [0, 0, 0], normal: [0, 0, 2] }), /Invalid/);
	assert.deepEqual(readAlignSnap({ kind: 'meshPoint', reference: 7, point: [1, 2, 3], normal: [0, 0, 1] }), items[2].inputs[0]);
	assert.deepEqual([...constructionDependents(read, new Set(), new Set(), new Set(), new Set([7]))].sort(), [1, 2, 3, 4]);

	const reference: MeshReference = { id: 7, name: 'Plate', mesh: 'a'.repeat(64), ...still };
	const project = { ...emptyProject(), references: [reference], construction: read };
	const opened = readProject(JSON.stringify(project));
	assert.deepEqual(opened.construction, items);
	assert.ok(usesMeshes(opened, 7) && !usesMeshes(opened, 8));
	assert.deepEqual([...planDeletion(opened, { kind: 'reference', id: 7 }).construction].sort(), [1, 2, 3, 4]);
	assert.throws(() => readProject(JSON.stringify({ ...project, references: [] })));
});
