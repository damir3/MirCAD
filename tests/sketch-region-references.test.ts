import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { profileCentroid2D } from '../frontend/src/extrudeGizmo.ts';
import { faceIndex, faceIndices } from '../frontend/src/modelInputs.ts';
import { reanchorRegion, regionReference, resolvedRegion, type RegionRef } from '../frontend/src/project.ts';
import type { Region, SketchState } from '../frontend/src/sketchProtocol.ts';

let initialized = false;
async function ensureKernel(): Promise<void> {
	if (initialized) return;
	await initSketcher({ module_or_path: readFileSync(resolve(process.cwd(), 'dist/sketcher/kernel/sketcher_wasm_bg.wasm')) });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	initialized = true;
}

type Point = [number, number];

/** A sketch of closed polylines, each line made in order, then whatever `more` adds. */
function sketch(polylines: Point[][], more?: (doc: SketchDocument) => void): SketchState {
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		for (const corners of polylines) {
			const points = corners.map(([x, y]) => doc.addPoint({ x, y }));
			points.forEach((point, i) => doc.addLine(point.id, points[(i + 1) % points.length].id));
		}
		more?.(doc);
	});
	return sketchState(doc);
}

const rectangle = (x: number, y: number, w: number, h: number): Point[] => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

/** The 60 × 40 rectangle with its top right corner rounded: the lines keep their IDs, as Fillet keeps them. */
function filleted(r: number): SketchState {
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		const p = ([[0, 0], [60, 0], [60, 40 - r], [60 - r, 40], [0, 40]] as Point[]).map(([x, y]) => doc.addPoint({ x, y }));
		doc.addLine(p[0].id, p[1].id);
		doc.addLine(p[1].id, p[2].id);
		doc.addLine(p[3].id, p[4].id);
		doc.addLine(p[4].id, p[0].id);
		doc.addArc(doc.addPoint({ x: 60 - r, y: 40 - r }).id, p[2].id, p[3].id, r);
	});
	return sketchState(doc);
}

function saved(state: SketchState, pick: (region: Region) => boolean = () => true): RegionRef {
	const index = state.regions.findIndex(pick);
	assert.ok(index >= 0, 'no region to save');
	return regionReference(state.regions[index], index);
}

function centroid(region: Region | undefined): Point {
	assert.ok(region, 'the profile was lost');
	const [x, y] = profileCentroid2D(region.profile);
	return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
}

test('a profile keeps its reference when curves are added around it or it changes size', async () => {
	await ensureKernel();
	const ref = saved(sketch([rectangle(0, 0, 60, 40)]));
	assert.equal(ref.orientedBoundary, '+Line-1,+Line-2,+Line-3,+Line-4');

	assert.equal(resolvedRegion(sketch([rectangle(0, 0, 80, 40)]), ref)?.area, 3200);
	for (const r of [1, 2, 5]) {
		const state = filleted(r);
		assert.equal(resolvedRegion(state, ref), state.regions[0], `fillet r=${r}`);
	}

	const holed = sketch([rectangle(0, 0, 60, 40)], doc => { doc.addCircle(doc.addPoint({ x: 20, y: 20 }).id, 5); });
	assert.equal(resolvedRegion(holed, ref)?.profile.holes.length, 1, 'a new hole stays out of the profile');

	const notched = sketch([rectangle(0, 0, 60, 40)], doc => {
		const [a, b, c] = ([[20, 45], [25, 35], [30, 45]] as Point[]).map(([x, y]) => doc.addPoint({ x, y }));
		doc.addLine(a.id, b.id);
		doc.addLine(b.id, c.id);
	});
	assert.ok(Math.abs(resolvedRegion(notched, ref)!.area - 2387.5) < 1e-6, 'the notched rectangle, not the notch');

	const bumped = sketch([rectangle(0, 0, 60, 40)], doc => { doc.addCircle(doc.addPoint({ x: 60, y: 20 }).id, 5); });
	assert.ok(resolvedRegion(bumped, ref)!.area > 2000, 'the rectangle, not a piece of the circle on its edge');
});

test('a profile cut in two by a new line is ambiguous', async () => {
	await ensureKernel();
	const ref = saved(sketch([rectangle(0, 0, 60, 40)]));
	const cut = sketch([rectangle(0, 0, 60, 40)], doc => {
		doc.addLine(doc.addPoint({ x: 30, y: -5 }).id, doc.addPoint({ x: 30, y: 45 }).id);
	});
	assert.equal(cut.regions.length, 2);
	assert.equal(resolvedRegion(cut, ref), undefined);
});

test('the way the boundary runs tells apart the regions on either side of the same curves', async () => {
	await ensureKernel();
	const halves = (y: number) => sketch([], doc => {
		doc.addCircle(doc.addPoint({ x: 0, y: 0 }).id, 10);
		doc.addLine(doc.addPoint({ x: -12, y }).id, doc.addPoint({ x: 12, y }).id);
	});
	const before = halves(0);
	assert.equal(before.regions.length, 2);
	assert.equal(before.regions[0].boundary, before.regions[1].boundary);
	const top = saved(before, region => profileCentroid2D(region.profile)[1] > 0);
	const bottom = saved(before, region => profileCentroid2D(region.profile)[1] < 0);
	assert.notEqual(top.orientedBoundary, bottom.orientedBoundary);
	// Moving the line changes both areas and centers; each half still finds its own side.
	const after = halves(3);
	assert.ok(centroid(resolvedRegion(after, top))[1] > 3);
	assert.ok(centroid(resolvedRegion(after, bottom))[1] < 3);
});

test('a profile changed by an edit never turns into another profile of the same kind', async () => {
	await ensureKernel();
	const two = sketch([rectangle(0, 0, 60, 40), rectangle(100, 0, 60, 40)]);
	const left = saved(two, region => profileCentroid2D(region.profile)[0] < 50);
	// Round a corner of the left rectangle: only the right one still has four lines.
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		const p = ([[0, 0], [60, 0], [60, 35], [55, 40], [0, 40]] as Point[]).map(([x, y]) => doc.addPoint({ x, y }));
		doc.addLine(p[0].id, p[1].id);
		doc.addLine(p[1].id, p[2].id);
		doc.addLine(p[3].id, p[4].id);
		doc.addLine(p[4].id, p[0].id);
		const q = rectangle(100, 0, 60, 40).map(([x, y]) => doc.addPoint({ x, y }));
		q.forEach((point, i) => doc.addLine(point.id, q[(i + 1) % 4].id));
		doc.addArc(doc.addPoint({ x: 55, y: 35 }).id, p[2].id, p[3].id, 5);
	});
	assert.ok(centroid(resolvedRegion(sketchState(doc), left))[0] < 50);
});

/** Lines with the given numbers in their IDs (`Line-n`), as a sketch has them after edits deleted others. */
function numbered(lines: [number, Point, Point][]): SketchState {
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		const corners = new Map<string, string>();
		const corner = ([x, y]: Point) => {
			const key = `${x},${y}`;
			if (!corners.has(key)) corners.set(key, doc.addPoint({ x, y }).id);
			return corners.get(key)!;
		};
		const spare: string[] = [];
		const top = Math.max(...lines.map(([n]) => n));
		for (let n = 1; n <= top; n++) {
			const line = lines.find(([number]) => number === n);
			const made = line
				? doc.addLine(corner(line[1]), corner(line[2]))
				: doc.addLine(doc.addPoint({ x: 1000 + n, y: 1000 }).id, doc.addPoint({ x: 1000 + n, y: 1001 }).id);
			assert.equal(made.id, `Line-${n}`);
			if (!line) spare.push(made.id);
		}
		for (const id of spare) doc.removeEntity(id);
	});
	return sketchState(doc);
}

/** A rectangle's lines, counterclockwise from the bottom, numbered as given. */
function rectangleLines(numbers: [number, number, number, number], w = 60, h = 40): [number, Point, Point][] {
	const corners = rectangle(0, 0, w, h);
	return numbers.map((n, i) => [n, corners[i], corners[(i + 1) % 4]]);
}

test('a profile drawn anew is found only where the old one was', async () => {
	await ensureKernel();
	const ref = saved(numbered(rectangleLines([1, 2, 3, 4])));
	const redrawn = numbered(rectangleLines([5, 6, 7, 8]));
	assert.equal(redrawn.regions.length, 1);
	assert.equal(resolvedRegion(redrawn, ref), redrawn.regions[0]);
	assert.equal(resolvedRegion(numbered(rectangleLines([5, 6, 7, 8], 90)), ref), undefined, 'a different size elsewhere');
});

test('a reanchored reference follows a sketch through edits that replace all its curves', async () => {
	await ensureKernel();
	const ref = saved(numbered(rectangleLines([1, 2, 3, 4])));
	const stale = structuredClone(ref);
	// Two lines are drawn anew, then the other two, and the rectangle grows.
	const halfway = numbered(rectangleLines([5, 6, 3, 4]));
	const region = resolvedRegion(halfway, ref);
	assert.ok(region);
	reanchorRegion(ref, halfway, region);
	const end = numbered(rectangleLines([5, 6, 7, 8], 90));
	assert.equal(resolvedRegion(end, stale), undefined, 'none of the first curves is left');
	assert.equal(resolvedRegion(end, ref), end.regions[0]);
	reanchorRegion(ref, end, end.regions[0]);
	assert.equal(ref.boundary, 'Line-5,Line-6,Line-7,Line-8');
	assert.equal(ref.area, 3600);
});

test('a saved reference without curve IDs still resolves by its curve kinds', async () => {
	await ensureKernel();
	const state = sketch([rectangle(0, 0, 60, 40)]);
	assert.equal(resolvedRegion(state, { signature: 'line,line,line,line', area: 2400, center: [30, 30], index: 0 }), state.regions[0]);
});

test('a profile lists its splines and ellipses, so the walls made from them can be named by them', async () => {
	await ensureKernel();
	const state = sketch([], doc => {
		const center = doc.addPoint({ x: 0, y: 0 });
		doc.addEllipse(center.id, doc.addPoint({ x: 10, y: 0 }).id, doc.addPoint({ x: 0, y: 5 }).id);
	});
	assert.equal(state.regions.length, 1);
	const [curve] = state.regions[0].curveSides ?? [];
	assert.equal(curve?.id, 'Ellipse-1');
	assert.ok(curve.segments.length >= 4 && curve.segments.every(segment => segment.type === 'conic'));
	assert.equal(state.regions[0].sides.length, 0);
});

test('a face is found by its name only', () => {
	const key = (feature: number, role: string) => ({ feature, role });
	const body = { faceKeys: [key(1, 'end'), key(2, 'side:Circle-1'), null, key(2, 'side:Circle-1')] };
	assert.deepEqual(faceIndices(body, key(2, 'side:Circle-1')), [1, 3]);
	assert.equal(faceIndex(body, key(2, 'side:Circle-1')), -1);
	assert.equal(faceIndex(body, key(1, 'end')), 0);
	assert.deepEqual(faceIndices(body, key(2, 'axis:cylinder:1')), []);
});
