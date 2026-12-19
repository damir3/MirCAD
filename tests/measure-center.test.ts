import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Matrix4, OrthographicCamera, Vector3 } from 'three';
import { enclosingMeasureCenter, measureCenterPreview, pickMeasureCenter } from '../frontend/src/measureCenter';
import type { Point3 } from '../frontend/src/modelProtocol';
import init, { AssemblyBodies, rebuild_part } from '../web/pkg/mircad_kernel.js';

const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
camera.position.z = 20;
const rect = { left: 10, top: 30, width: 200, height: 200 };

test('Measure finds the front center away from the edge and respects visibility and sections', () => {
	const body = { arcCenters: [null, [0, 0, 0], [0, 0, 5]] as (Point3 | null)[] };
	const pick = (x: number, kept = (_: Vector3) => true, surface?: () => Vector3) =>
		pickMeasureCenter([body], camera, rect, x, 130, 8, kept, surface);
	assert.equal(pick(112)?.edge, 2);
	assert.equal(pick(119), undefined);
	assert.equal(pick(110, point => point.z < 1)?.edge, 1);
	assert.equal(pick(110, undefined, () => new Vector3(0, 0, 9)), undefined);
	assert.equal(pick(110, undefined, () => new Vector3(0, 0, 5))?.edge, 2);
});

test('Measure uses model and placed center coordinates for point distances', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const body = { arcCenters: [[1, 0, 0] as Point3] };
	const placed = { ...body, matrix: new Matrix4().makeRotationZ(Math.PI / 2).setPosition(4, 3, 0) };
	const a = pickMeasureCenter([body], camera, rect, 120, 130, 8, () => true);
	const b = pickMeasureCenter([placed], camera, rect, 150, 90, 8, () => true);
	assert.deepEqual(a?.point, [1, 0, 0]);
	assert.deepEqual(b?.point, [4, 4, 0]);
	const picks = JSON.stringify([a, b].map(hit => ({ kind: 'point', point: hit!.point })));
	const model = rebuild_part('[]');
	const assembly = new AssemblyBodies();
	try {
		assert.equal(JSON.parse(model.measure(picks)).minimum.value, 5);
		assert.equal(JSON.parse(assembly.measure('[]', picks)).minimum.value, 5);
	} finally {
		assembly.free();
		model.free();
	}
});

test('Measure previews only round edge centers and keeps the marker at the snap location', () => {
	const body = { arcCenters: [null, [1, 0, 0], [2, 1, 0]] as (Point3 | null)[] };
	const kept = (point: Vector3) => point.x >= 0;
	assert.equal(measureCenterPreview(body, 0, kept), undefined);
	assert.deepEqual(measureCenterPreview(body, 2, kept), [2, 1, 0]);
	const placed = { ...body, matrix: new Matrix4().makeRotationZ(Math.PI / 2).setPosition(4, 3, 0) };
	const preview = measureCenterPreview(placed, 1, kept);
	assert.deepEqual(preview, [4, 4, 0]);
	assert.deepEqual(preview, pickMeasureCenter([placed], camera, rect, 150, 90, 8, kept)?.point);
	assert.equal(measureCenterPreview(placed, 1, point => point.x < 0), undefined);
});

/** Arcs about z, as [center, radius, sweep]. */
function arcs(...edges: [Point3, number, number][]) {
	const points: number[] = [], offsets = [0];
	for (const [center, radius, sweep] of edges) {
		for (let i = 0; i <= 32; i++) {
			const angle = sweep * i / 32;
			points.push(center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle), center[2]);
		}
		offsets.push(points.length / 3);
	}
	return { arcCenters: edges.map(([center]) => center), mesh: { edgePoints: new Float32Array(points), edgeOffsets: new Uint32Array(offsets) } };
}

test('Measure leads to the center of the circle or arc the pointer is inside', () => {
	type Source = ReturnType<typeof arcs> & { matrix?: Matrix4 };
	// The pointer in world coordinates: 10 pixels are one unit.
	const at = (source: Source, x: number, y: number, kept = (_: Vector3) => true, surface?: () => Vector3) =>
		enclosingMeasureCenter([source], camera, rect, 110 + x * 10, 130 - y * 10, kept, surface);
	const circle = arcs([[0, 0, 0], 5, 2 * Math.PI]);
	assert.deepEqual(at(circle, 4, 1), [0, 0, 0]);
	assert.deepEqual(at(circle, -3, -3), [0, 0, 0]);
	assert.equal(at(circle, 4, 4), undefined);
	assert.equal(at(circle, 4, 1, () => false), undefined);
	assert.equal(at(circle, 4, 1, undefined, () => new Vector3(0, 0, 3)), undefined);
	assert.deepEqual(at({ ...circle, matrix: new Matrix4().makeTranslation(4, 3, 0) }, 8, 4), [4, 3, 0]);

	const quarter = arcs([[0, 0, 0], 5, Math.PI / 2]);
	assert.deepEqual(at(quarter, 2, 2), [0, 0, 0]);
	assert.equal(at(quarter, -2, 2), undefined);

	// A small hole inside a disc, and the two ends of a cylinder.
	const nested = arcs([[0, 0, 0], 8, 2 * Math.PI], [[4, 0, 0], 2, 2 * Math.PI]);
	assert.deepEqual(at(nested, 5, 0.5), [4, 0, 0]);
	assert.deepEqual(at(nested, -5, 0.5), [0, 0, 0]);
	assert.deepEqual(at(arcs([[0, 0, 0], 5, 2 * Math.PI], [[0, 0, 6], 5, 2 * Math.PI]), 3, 1), [0, 0, 6]);
	assert.deepEqual(at(arcs([[0, 0, 6], 5, 2 * Math.PI], [[0, 0, 0], 5, 2 * Math.PI]), 3, 1), [0, 0, 6]);
});
