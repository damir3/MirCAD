import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Matrix4, Vector3 } from 'three';
import init, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import { alignMatrix, alignSnapLabel, fixedSnapFrame, readAlignment, readAlignSide, readAlignSnap, type AlignSnap } from '../frontend/src/align';
import { frameMatrix, transformFrame, type Frame, type Vec3 } from '../frontend/src/assembly';
import { jointTransform } from '../frontend/src/assemblySolver';
import { faceSnaps } from '../frontend/src/jointSnaps';
import type { BodySummary, DisplayBody, ModelMesh } from '../frontend/src/modelProtocol';
import { constructionFrame, referenceFrame, type MeshBody } from '../frontend/src/snapFrames';

const near = (actual: readonly number[], expected: readonly number[], tolerance = 1e-6) =>
	assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) < tolerance), `${actual} ≉ ${expected}`);

/** Where a frame lands after `matrix`. */
const moved = (frame: Frame, matrix: Matrix4) => transformFrame(frame, matrix);

const lidBottom: Frame = { origin: [3, 4, 0], x: [1, 0, 0], z: [0, 0, -1] };
const baseTop: Frame = { origin: [0, 0, 10], x: [1, 0, 0], z: [0, 0, 1] };

test('Align puts the From frame on the To frame, faces meeting', () => {
	const matrix = alignMatrix(lidBottom, baseTop, { offset: [0, 0, 0], angle: 0 });
	const landed = moved(lidBottom, matrix);
	near(landed.origin, [0, 0, 10]);
	near(landed.z, [0, 0, -1], 1e-9);
	near(landed.x, [1, 0, 0], 1e-9);
	near(new Vector3(3, 4, 5).applyMatrix4(matrix).toArray(), [0, 0, 15], 1e-9);

	// Any two frames: origins meet and Z axes point at each other.
	const from: Frame = { origin: [5, -2, 7], x: [0, 1, 0], z: [0.6, 0, 0.8] };
	const to: Frame = { origin: [-1, 9, 3], x: [0, 0, 1], z: [-1, 0, 0] };
	const general = moved(from, alignMatrix(from, to, { offset: [0, 0, 0], angle: 0 }));
	near(general.origin, to.origin);
	near(general.z, [1, 0, 0]);
	const rigid = alignMatrix(from, to, { offset: [0, 0, 0], angle: 0 }).determinant();
	assert.ok(Math.abs(rigid - 1) < 1e-9, 'The motion neither scales nor mirrors');
});

test('Flip, Angle and Offset place the From frame as a rigid joint would', () => {
	const flipped = moved(lidBottom, alignMatrix(lidBottom, baseTop, { offset: [0, 0, 0], angle: 0, flip: true }));
	near(flipped.z, [0, 0, 1], 1e-9);
	near(flipped.origin, [0, 0, 10]);

	const turned = moved(lidBottom, alignMatrix(lidBottom, baseTop, { offset: [0, 0, 0], angle: 90 }));
	near(turned.x, [0, 1, 0], 1e-9);

	const gap = moved(lidBottom, alignMatrix(lidBottom, baseTop, { offset: [1, 0, 2], angle: 0 }));
	near(gap.origin, [1, 0, 12], 1e-9);

	const alignment = { offset: [2, -3, 4] as Vec3, angle: 35, flip: true };
	const joint = jointTransform({ type: 'rigid', axis: 'z', values: {}, ...alignment }, baseTop, lidBottom);
	near(alignMatrix(lidBottom, baseTop, alignment).elements, joint.elements, 1e-12);

	const same = alignMatrix(baseTop, baseTop, { offset: [0, 0, 0], angle: 0, flip: true });
	near(same.elements, new Matrix4().elements, 1e-12);
});

test('Origin, axes and planes have fixed frames', () => {
	assert.deepEqual(fixedSnapFrame({ kind: 'origin' }), { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] });
	const x = fixedSnapFrame({ kind: 'globalAxis', axis: 'X' })!;
	near(x.z, [1, 0, 0]);
	near([new Vector3(...x.x).dot(new Vector3(...x.z))], [0]);
	near(fixedSnapFrame({ kind: 'datum', axis: 'XY' })!.z, [0, 0, 1]);
	near(fixedSnapFrame({ kind: 'datum', axis: 'YZ' })!.z.map(Math.abs), [1, 0, 0]);
	assert.equal(fixedSnapFrame({ kind: 'construction', id: 1 }), undefined);

	near(constructionFrame({ kind: 'axis', points: [[0, 0, 0], [0, 0, 10]] })!.origin, [0, 0, 5]);
	assert.equal(constructionFrame({ kind: 'axis', points: [[1, 1, 1], [1, 1, 1]] }), undefined);
	near(constructionFrame({ kind: 'plane', plane: { origin: [0, 0, 4], x_dir: [1, 0, 0], y_dir: [0, 1, 0] } })!.z, [0, 0, 1]);
});

test('snaps have labels and are read back from saved data', () => {
	const face = { feature: 3, role: 'top' };
	const snaps: AlignSnap[] = [
		{ kind: 'origin' },
		{ kind: 'globalAxis', axis: 'Y' },
		{ kind: 'datum', axis: 'XZ' },
		{ kind: 'construction', id: 7 },
		{ kind: 'sketchPoint', id: 2, sample: 'p1' },
		{ kind: 'point', reference: { kind: 'faceCenter', body: 3, face } },
		{ kind: 'point', reference: { kind: 'faceAxisCenter', body: 3, face } },
		{ kind: 'point', reference: { kind: 'edgePoint', body: 3, face, edge: { faces: [face, { feature: 3, role: 'side' }] }, at: 'center' } },
		{ kind: 'point', reference: { kind: 'edgePoint', body: 3, face, edge: { feature: 3, signature: '0123456789abcdef', index: 0 }, at: 'start' } },
	];
	assert.deepEqual(snaps.map(snap => alignSnapLabel(snap, { construction: id => id === 7 ? 'Shelf' : undefined, sketch: () => 'Sketch 2' })), [
		'Origin', 'Y axis', 'XZ plane', 'Shelf', 'Sketch 2 point', 'Face center', 'Axis center', 'Circle center', 'Vertex',
	]);
	for (const snap of snaps) assert.deepEqual(readAlignSnap(JSON.parse(JSON.stringify(snap))), snap);

	assert.throws(() => readAlignSnap({ kind: 'point', reference: { kind: 'facePoint', body: 3, face, triangle: 0, triangleCount: 1, weights: [1, 0, 0] } }), /Align reference/);
	assert.throws(() => readAlignSnap({ kind: 'globalAxis', axis: 'W' }), /Align reference/);
	assert.throws(() => readAlignSnap({ kind: 'construction', id: 0 }), /Align reference/);
	assert.throws(() => readAlignSnap({ kind: 'sketchPoint', id: 1, sample: '' }), /Align reference/);

	const side = { snap: snaps[5], frame: baseTop };
	assert.deepEqual(readAlignSide(JSON.parse(JSON.stringify(side))), side);
	assert.throws(() => readAlignSide({ snap: snaps[0], frame: { origin: [0, 0, 0], x: [1, 0, 0], z: [1, 0, 0] } }), /Align frame/);

	assert.deepEqual(readAlignment({ offset: [0, 0, 2], angle: 90, flip: true }), { offset: [0, 0, 2], angle: 90, flip: true });
	assert.deepEqual(readAlignment({ offset: [0, 0, 0], angle: 0, flip: false }), { offset: [0, 0, 0], angle: 0 });
	assert.throws(() => readAlignment({ offset: [0, 0, 2e6], angle: 0 }), /offset/);
	assert.throws(() => readAlignment({ offset: [0, 0, 0], angle: Number.NaN }), /angle/);
	assert.throws(() => readAlignment({ offset: [0, 0, 0], angle: 0, flip: 1 }), /flip/);
});

function buildBodies(steps: unknown[]): MeshBody[] {
	const part = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(part.failure(), undefined);
		const bodies = JSON.parse(part.bodies(undefined)) as BodySummary[];
		return bodies.map(body => {
			const result = part.mesh(BigInt(body.id));
			try {
				const mesh: ModelMesh = {
					positions: result.positions(), normals: result.normals(), indices: result.indices(),
					faces: result.triangle_faces(), edgeOffsets: result.edge_offsets(), edgePoints: result.edge_points(),
				};
				return { ...body, mesh };
			} finally { result.free(); }
		});
	} finally { part.free(); }
}

test('snap frames on a cylinder: the end faces, the axis and the end circles', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const [cylinder] = buildBodies([{ kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: { type: 'cylinder', diameter: 8, height: 20 } }]);
	const bodies: DisplayBody[] = [cylinder];
	const planar = (direction: number) => cylinder.faceAxes.findIndex(axis => axis?.planar && Math.abs(axis.direction[2] - direction) < 1e-6);
	const top = planar(1) >= 0 ? planar(1) : planar(-1);
	const round = cylinder.faceAxes.findIndex(axis => axis && !axis.planar);
	assert.ok(top >= 0 && round >= 0);
	const topKey = cylinder.faceKeys[top]!;
	const zTop = Math.max(...Array.from(cylinder.mesh.positions).filter((_, index) => index % 3 === 2));
	const zBottom = Math.min(...Array.from(cylinder.mesh.positions).filter((_, index) => index % 3 === 2));
	const topFace = planar(1) >= 0 ? zTop : zBottom;
	const outward = planar(1) >= 0 ? 1 : -1;

	const center = referenceFrame(cylinder, { kind: 'faceCenter', body: cylinder.id, face: topKey })!;
	near(center.origin, [0, 0, topFace], 1e-4);
	near(center.z, [0, 0, outward], 1e-6);

	const axis = referenceFrame(cylinder, { kind: 'faceAxisCenter', body: cylinder.id, face: cylinder.faceKeys[round]! })!;
	near(axis.origin, [0, 0, (zTop + zBottom) / 2], 1e-4);
	near(axis.z.map(Math.abs), [0, 0, 1], 1e-6);

	// The circle at the top, picked through the round face, points out of that face's end.
	const circles = faceSnaps({ bodies }, cylinder.id, round).filter(snap => snap.reference.kind === 'edgePoint' && snap.reference.at === 'center');
	assert.equal(circles.length, 2);
	for (const circle of circles) {
		const end = Math.abs(circle.frame.origin[2] - zTop) < 1e-4 ? 1 : -1;
		near(circle.frame.z, [0, 0, end], 1e-6);
		near(referenceFrame(cylinder, circle.reference)!.z, circle.frame.z, 1e-12);
	}
	// faceSnaps and referenceFrame agree, so a preview lands where the build puts it.
	for (const snap of faceSnaps({ bodies }, cylinder.id, top)) {
		const frame = referenceFrame(cylinder, snap.reference)!;
		near(frame.origin, snap.frame.origin, 1e-12);
		near(frame.z, snap.frame.z, 1e-12);
		near(frame.x, snap.frame.x, 1e-12);
	}
	assert.equal(referenceFrame(cylinder, { kind: 'faceCenter', body: cylinder.id, face: { feature: 99, role: 'gone' } }), undefined);

	// Stand the cylinder's top on a plane 50 mm up, upside down: the top face's centre lands there.
	const shelf: Frame = { origin: [10, 0, 50], x: [1, 0, 0], z: [0, 0, 1] };
	const matrix = alignMatrix(center, shelf, { offset: [0, 0, 0], angle: 0 });
	near(new Vector3(0, 0, topFace).applyMatrix4(matrix).toArray(), [10, 0, 50], 1e-4);
	near(new Vector3(0, 0, topFace - outward * 20).applyMatrix4(matrix).toArray(), [10, 0, 70], 1e-4);
	near(frameMatrix(moved(center, matrix)).elements.slice(8, 11), [0, 0, -1], 1e-9);
});

test('a move step with a matrix moves bodies as Three.js moves points, and may leave them in place', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const cylinder = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: { type: 'cylinder', diameter: 8, height: 20 } };
	const [before] = buildBodies([cylinder]);
	const top = before.faceAxes.findIndex(axis => axis?.planar && Math.abs(Math.abs(axis.direction[2]) - 1) < 1e-6);
	const reference = { kind: 'faceCenter' as const, body: before.id, face: before.faceKeys[top]! };
	const center = referenceFrame(before, reference)!;
	const shelf: Frame = { origin: [10, -5, 50], x: [0, 1, 0], z: [0.6, 0, 0.8] };
	const matrix = alignMatrix(center, shelf, { offset: [0, 0, 1], angle: 30 });
	const move = (elements: number[], createCopy = false) => ({ kind: 'move', id: 2, object: 'bodies', bodies: [before.id], faces: [],
		pivot: [0, 0, 0], translation: [0, 0, 0], rotation: [0, 0, 0], createCopy, matrix: elements });

	const [after] = buildBodies([cylinder, move(matrix.elements)]);
	const landed = referenceFrame(after, reference)!;
	const expected = moved(center, matrix);
	near(landed.origin, expected.origin, 1e-4);
	near(landed.z, expected.z, 1e-6);
	near(landed.z, [-0.6, 0, -0.8], 1e-6);

	const [still] = buildBodies([cylinder, move(new Matrix4().elements)]);
	near(referenceFrame(still, reference)!.origin, center.origin, 1e-9);
	assert.equal(buildBodies([cylinder, move(matrix.elements, true)]).length, 2);
});
