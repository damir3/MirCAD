import assert from 'node:assert/strict';
import test from 'node:test';
import { copyProjection, joinCubics } from '../integration/sketcher-projection.ts';
import type { ProjectedEdge } from '../frontend/src/sketchProtocol.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';

const edge = (key: string, segments: ProjectedEdge['segments']): ProjectedEdge =>
	({ key, segments, approximate: false, vertices: [[0, 0], [0, 0]], points: [], line: null });

test('a copied projection is the sketch\'s own fixed geometry joined at shared ends', async () => {
	await initSketcher({ module_or_path: readFileSync(resolve(process.cwd(), 'dist/sketcher/kernel/sketcher_wasm_bg.wasm')) });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	const sketch = new SketchDocument();
	const count = copyProjection(sketch, [
		edge('a', [{ type: 'line', a: [0, 0], b: [10, 0] }]),
		edge('b', [{ type: 'cubic', p0: [10, 0], p1: [12, 3], p2: [8, 7], p3: [10, 10] }]),
		edge('c', [{ type: 'arc', center: [5, 10], radius: 5, start: 0, sweep: Math.PI }]),
		edge('d', [{ type: 'line', a: [0, 10], b: [0, 0] }]),
		edge('bore', [{ type: 'arc', center: [5, 5], radius: 1, start: 0, sweep: 2 * Math.PI }]),
	]);
	assert.equal(count, 5);
	const snapshot = sketch.takeSnapshot();
	assert.equal(snapshot.lines.filter(line => line.lineType === 'solid').length, 2);
	assert.equal(snapshot.arcs.length, 1);
	assert.equal(snapshot.circles.length, 1);
	assert.equal(snapshot.splines?.length, 1);
	assert.ok(snapshot.points.every(point => point.fixed));
	// The four corners are shared, plus the spline's two inner controls and the arc's and circle's centres.
	assert.equal(snapshot.points.length, 4 + 2 + 2);
	assert.ok(snapshot.constraints.some(constraint => constraint.type === 'radius'));
});

test('the spans of one B-spline join back into it, and cubics that only touch do not', async () => {
	await initSketcher({ module_or_path: readFileSync(resolve(process.cwd(), 'dist/sketcher/kernel/sketcher_wasm_bg.wasm')) });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	// A non-uniform clamped B-spline, split into Béziers by the sketcher itself.
	const points: [number, number][] = [[0, 0], [1, 3], [4, 4], [6, 1], [9, 2], [10, 6], [12, 5]];
	const knots = [0, 0, 0, 0, 0.1, 0.45, 0.7, 1, 1, 1, 1];
	const source = new SketchDocument();
	const ids = points.map(([x, y]) => source.addPoint({ x, y }, true).id);
	const curve = source.toGeoCurve(source.addControlSpline(ids, false, undefined, false, knots).id);
	assert.ok(curve?.type === 'spline');
	const cubics = curve.bezierSegments.map(([p0, p1, p2, p3]) => ({ p0: [p0.x, p0.y], p1: [p1.x, p1.y], p2: [p2.x, p2.y], p3: [p3.x, p3.y] }) as const);
	assert.equal(cubics.length, 4);
	const joined = joinCubics(cubics as never);
	assert.ok(joined);
	joined.points.forEach((p, i) => assert.ok(Math.hypot(p.x - points[i][0], p.y - points[i][1]) < 1e-9, `point ${i}`));
	joined.knots.forEach((k, i) => assert.ok(Math.abs(k - knots[i]) < 1e-9, `knot ${i}`));

	const sketch = new SketchDocument();
	assert.equal(copyProjection(sketch, [edge('flank', cubics.map(c => ({ type: 'cubic', ...c })) as never)]), 1);
	const snapshot = sketch.takeSnapshot();
	assert.equal(snapshot.splines?.length, 1);
	assert.equal(snapshot.points.length, points.length);

	// Two cubics meeting at a corner stay two splines.
	const corner = [{ p0: [0, 0], p1: [1, 0], p2: [2, 0], p3: [3, 0] }, { p0: [3, 0], p1: [3, 1], p2: [3, 2], p3: [3, 3] }];
	assert.equal(joinCubics(corner as never), undefined);
});
