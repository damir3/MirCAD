import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Matrix4, Vector3 } from 'three';
import init, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import { alignMatrix, alignSnapLabel, fixedSnapFrame, readAlignment, readAlignSide, readAlignSnap, type AlignPointReference, type AlignSnap } from '../frontend/src/align';
import { partialAlign, quarterTurn } from '../frontend/src/alignController';
import { faceCandidate, nearestCandidate, snapOnBodies, type AlignCandidate } from '../frontend/src/alignSnapPicker';
import { featureInputIds, resolveFeature } from '../frontend/src/featureParameters';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { bodyIdsBefore, emptyProject, planDeletion, readProject, type AlignFeature, type PrimitiveFeature, type Project } from '../frontend/src/project';
import { frameMatrix, transformFrame, type Frame, type Vec3 } from '../frontend/src/assembly';
import { jointTransform } from '../frontend/src/assemblySolver';
import { bodySnapPositions, faceSnaps } from '../frontend/src/jointSnaps';
import type { BodySummary, DisplayBody, ModelMesh, ModelStep, MoveStep, PointSource, PointSourceResult } from '../frontend/src/modelProtocol';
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
	for (const face of [top, round]) {
		const snaps = faceSnaps({ bodies }, cylinder.id, face);
		assert.ok(snaps.every(({ reference }) => reference.kind !== 'edgePoint' || reference.at === 'center'));
	}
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

const box = (height = 5): PrimitiveFeature => ({
	kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
	point: [0, 0, 0], shape: { type: 'box', length: 20, width: 10, height }, operation: 'new', target: null,
});

/** The box's top face as the kernel names it, and its frame. */
function boxTop(height = 5): { reference: AlignPointReference; frame: Frame } {
	const [body] = buildBodies([box(height)]);
	const top = body.faceAxes.findIndex(axis => axis?.planar && axis.direction[2] > 0.5);
	const reference: AlignPointReference = { kind: 'faceCenter', body: body.id, face: body.faceKeys[top]! };
	return { reference, frame: referenceFrame(body, reference)! };
}

function alignFeature(reference: AlignPointReference, from: Frame, extra: Partial<AlignFeature> = {}): AlignFeature {
	return {
		kind: 'align', id: 2, bodies: [1], createCopy: false, offset: [0, 0, 0], angle: 0,
		from: { snap: { kind: 'point', reference }, frame: from },
		to: { snap: { kind: 'datum', axis: 'XY' }, frame: { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] } },
		...extra,
	};
}

function project(...features: Project['features']): Project {
	const result = emptyProject();
	result.features.push(...features);
	return result;
}

/** Body point sources as the model worker answers them, through the same snap frames. */
async function pointSource(source: PointSource, steps: readonly ModelStep[]): Promise<PointSourceResult> {
	assert.ok('snapFrame' in source && source.snapFrame, 'Align asks for snap frames');
	const reference = source as AlignPointReference;
	const body = buildBodies([...steps]).find(entry => entry.id === reference.body);
	return { snap: body && referenceFrame(body, reference) };
}

async function plan(input: Project, parameters = new Map<string, number>()) {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const result = await prepareModelSteps({
		project: input, targetFeatures: input.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => parameters, sketchStates: new Map(), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource,
		bodyIds: async built => buildBodies([...built]).map(body => body.id),
	});
	return { steps, blocked: result?.blocked ?? new Map<number, string>() };
}

function zRange(body: MeshBody): [number, number] {
	const z = Array.from(body.mesh.positions).filter((_, index) => index % 3 === 2);
	return [Math.min(...z), Math.max(...z)];
}

test('Align features read back, check their references and take Angle and Offset as expressions', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const { reference, frame } = boxTop();
	const feature = alignFeature(reference, frame, { angle: 30, offset: [1, 2, 3], flip: true, expressions: { 'align-oz': 'lift' } });
	const document = project(box(), feature);
	const reread = readProject(JSON.stringify(document));
	assert.deepEqual(JSON.parse(JSON.stringify(reread.features[1])), feature);

	assert.deepEqual(featureInputIds(feature), ['align-angle', 'align-ox', 'align-oy', 'align-oz']);
	const resolved = resolveFeature(feature, new Map([['lift', 7]]));
	assert.equal(resolved.error, undefined);
	assert.deepEqual(resolved.feature.kind === 'align' && resolved.feature.offset, [1, 2, 7]);
	assert.match(resolveFeature(feature, new Map([['lift', 2e6]])).error ?? '', /at most/);

	const bad = (extra: Record<string, unknown>) => () => readProject(JSON.stringify(project(box(), { ...feature, ...extra } as AlignFeature)));
	assert.throws(bad({ bodies: [] }), /at least one body/);
	assert.throws(bad({ bodies: [1, 1] }), /Duplicate Align body/);
	assert.throws(bad({ bodies: [5] }));
	assert.throws(bad({ to: { ...feature.to, snap: { kind: 'construction', id: 9 } } }), /construction/);
	assert.throws(bad({ from: { ...feature.from, snap: { kind: 'point', reference: { ...reference, face: { feature: 3, role: reference.face.role } } } } }));
	assert.throws(bad({ angle: 1e5 }), /angle/);

	// A copy is a body of its own that later features can use; deleting the box takes Align with it.
	const copy = alignFeature(reference, frame, { createCopy: true });
	assert.deepEqual(bodyIdsBefore(project(box(), copy), 2, new Map()).sort(), [1, 2]);
	assert.deepEqual([...planDeletion(project(box(), copy), { kind: 'feature', id: 1 }, new Map())!.features].sort(), [1, 2]);
	assert.equal(planDeletion(project(box(), copy), { kind: 'body', id: 2 }, new Map())!.features.has(2), true);
});

test('Align plans a move by the matrix its frames resolve to, and follows the box when it grows', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const { reference, frame } = boxTop();
	const feature = alignFeature(reference, frame);
	const { steps, blocked } = await plan(project(box(), feature));
	assert.equal(blocked.size, 0);
	const step = steps[1] as MoveStep;
	assert.equal(step.kind, 'move');
	assert.deepEqual([step.object, step.bodies, step.createCopy], ['bodies', [1], false]);
	assert.equal(step.matrix?.length, 16);
	// The top face meets the XY plane, so the box stands upside down on it.
	const [placed] = buildBodies(steps);
	near(zRange(placed), [0, 5], 1e-6);

	// The saved frames are only a record: a taller box is aligned by where its top is now.
	const taller = await plan(project(box(8), feature));
	assert.notDeepEqual((taller.steps[1] as MoveStep).matrix, step.matrix);
	near(zRange(buildBodies(taller.steps)[0]), [0, 8], 1e-6);

	// Flip keeps the axes together, so the box hangs under the plane; Offset and Angle move it on To's axes.
	const flipped = await plan(project(box(), { ...feature, flip: true, offset: [0, 0, -2], angle: 90 }));
	const [hanging] = buildBodies(flipped.steps);
	near(zRange(hanging), [-7, -2], 1e-6);
	const xs = Array.from(hanging.mesh.positions).filter((_, index) => index % 3 === 0);
	near([Math.max(...xs) - Math.min(...xs)], [10], 1e-6);

	// Offset as an expression of the document's parameters.
	const lifted = await plan(project(box(), { ...feature, expressions: { 'align-oz': 'lift' } }), new Map([['lift', 4]]));
	near(zRange(buildBodies(lifted.steps)[0]), [4, 9], 1e-6);

	const copied = await plan(project(box(), { ...feature, createCopy: true }));
	assert.equal(buildBodies(copied.steps).length, 2);
});

test('Align is blocked when its From or To geometry is gone', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const { reference, frame } = boxTop();
	const lostFrom = alignFeature({ ...reference, face: { feature: 1, role: 'gone' } }, frame);
	const from = await plan(project(box(), lostFrom));
	assert.equal(from.blocked.get(2), 'The Align From geometry is unavailable. Select it again.');
	assert.equal(from.steps.length, 1);

	const lostTo = alignFeature(reference, frame, { to: { snap: { kind: 'construction', id: 9 }, frame } });
	const to = await plan(project(box(), lostTo));
	assert.equal(to.blocked.get(2), 'The Align To geometry is unavailable. Select it again.');

	// Both ends on fixed geometry need no body at all, and an Align that changes nothing still builds.
	const still = alignFeature(reference, frame, {
		from: { snap: { kind: 'origin' }, frame: { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] } }, flip: true,
		to: { snap: { kind: 'origin' }, frame: { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] } },
	});
	const unmoved = await plan(project(box(), still));
	assert.equal(unmoved.blocked.size, 0);
	near((unmoved.steps[1] as MoveStep).matrix!, new Matrix4().elements, 1e-12);
	near(zRange(buildBodies(unmoved.steps)[0]), zRange(buildBodies([box()])[0]), 1e-9);
});

test('the Align tool glides the From frame straight onto its place and turns by quarters', () => {
	const from: Frame = { origin: [10, 0, 0], x: [1, 0, 0], z: [0, 0, 1] };
	const to: Frame = { origin: [0, 20, 5], x: [0, 1, 0], z: [1, 0, 0] };
	const matrix = alignMatrix(from, to, { offset: [0, 0, 0], angle: 0 });
	near(partialAlign(matrix, from, 0).elements, new Matrix4().elements, 1e-12);
	near(partialAlign(matrix, from, 1).elements, matrix.elements, 1e-12);
	// Half way, the From origin is half way along the straight line between the two origins.
	near(new Vector3(...from.origin).applyMatrix4(partialAlign(matrix, from, 0.5)).toArray(), [5, 10, 2.5], 1e-9);

	assert.equal(quarterTurn(0, 1), 90);
	assert.equal(quarterTurn(90, 1), 180);
	assert.equal(quarterTurn(180, 1), -90);
	assert.equal(quarterTurn(-90, -1), 180);
	assert.equal(quarterTurn(45, -1), -45);
	assert.equal(quarterTurn(Number.NaN, 1), 90);
});

test('the Align snap under the pointer is the nearest on screen, and To skips the moving bodies', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	// Looking straight down: a point's screen position is its X and -Y, ten pixels to the millimetre.
	const toScreen = ([x, y]: readonly number[]) => ({ x: x * 10, y: -y * 10 });
	const candidates: AlignCandidate[] = [
		{ snap: { kind: 'origin' }, frame: { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] } },
		{ snap: { kind: 'construction', id: 4 }, frame: { origin: [3, 0, 0], x: [1, 0, 0], z: [0, 0, 1] } },
	];
	assert.equal(nearestCandidate(candidates, toScreen, { x: 25, y: 0 }, 12)?.snap.kind, 'construction');
	assert.equal(nearestCandidate(candidates, toScreen, { x: 4, y: 3 }, 12)?.snap.kind, 'origin');
	assert.equal(nearestCandidate(candidates, toScreen, { x: 100, y: 100 }, 12), undefined);

	const [body] = buildBodies([box()]);
	const top = body.faceAxes.findIndex(axis => axis?.planar && axis.direction[2] > 0.5);
	const zTop = Math.max(...Array.from(body.mesh.positions).filter((_, index) => index % 3 === 2));
	const center = referenceFrame(body, { kind: 'faceCenter', body: body.id, face: body.faceKeys[top]! })!;
	const centerScreen = toScreen(center.origin);
	const picked = faceCandidate({ bodies: [body] }, body.id, top, toScreen, { x: centerScreen.x + 1, y: centerScreen.y })!;
	assert.equal(picked.snap.kind === 'point' && picked.snap.reference.kind, 'faceCenter');
	near(picked.frame.origin, [center.origin[0], center.origin[1], zTop], 1e-6);
	// Near a corner, the corner's vertex wins over the face centre.
	const xs = Array.from(body.mesh.positions).filter((_, index) => index % 3 === 0);
	const ys = Array.from(body.mesh.positions).filter((_, index) => index % 3 === 1);
	const corner = toScreen([Math.max(...xs), Math.max(...ys)]);
	const vertex = faceCandidate({ bodies: [body] }, body.id, top, toScreen, { x: corner.x - 2, y: corner.y + 2 })!;
	assert.ok(vertex.snap.kind === 'point' && vertex.snap.reference.kind === 'edgePoint' && vertex.snap.reference.at !== 'midpoint');

	assert.equal(snapOnBodies(picked.snap, [body.id]), true);
	assert.equal(snapOnBodies(picked.snap, [body.id + 1]), false);
	assert.equal(snapOnBodies({ kind: 'origin' }, [body.id]), false);
});

test('every snap of a body is found once, some faces at a time', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const [body] = buildBodies([box()]);
	const build = { bodies: [body] };
	let faces = 0;
	const first = bodySnapPositions(build, body.id, () => faces++ >= 1);
	assert.equal(first.done, false);
	assert.equal(first.positions.length / 3, 9, 'One face: its centre, four corners and four edge middles');
	const all = bodySnapPositions(build, body.id);
	assert.equal(all.done, true);
	assert.equal(all.positions.length / 3, 26, 'Eight corners, twelve edge middles and six face centres');
	assert.deepEqual(bodySnapPositions(build, 99), { positions: [], done: true });
});
