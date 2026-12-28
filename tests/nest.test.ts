import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { sheetFileName } from '../frontend/src/bendTable';
import { flatLayers, sheetDxf, sheetLayer } from '../frontend/src/flatDxf';
import type { FlatPattern, OutlineSegment } from '../frontend/src/modelProtocol';
import { nest, outlineArea, type NestInput } from '../frontend/src/nesting';
import { nestLeftover, nestSummary } from '../frontend/src/nestController';
import { NestRunner } from '../frontend/src/nestRunner';
import { laidPatterns, nestOutdated, nestSnapshot, nestStamp } from '../frontend/src/nestSketch';
import { emptyProject, planDeletion, readProject, type Nest, type Project } from '../frontend/src/project';
import { removeFromProject } from '../frontend/src/projectDeletion';
import type { SketchState } from '../frontend/src/sketchProtocol';

type XY = [number, number];
let ready: Promise<void> | undefined;
const ensureKernel = () => ready ??= (async () => {
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();
const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const lines = (...points: XY[]): OutlineSegment[] => points.map((a, i) => ({ type: 'line', a, b: points[(i + 1) % points.length] }));
/** A smooth closed curve of two cubics, as a round hole that a bend goes through. */
const oval = (x: number, y: number, w: number, h: number): OutlineSegment[] => [
	{ type: 'cubic', p0: [x + w, y], p1: [x + w, y + h], p2: [x - w, y + h], p3: [x - w, y] },
	{ type: 'cubic', p0: [x - w, y], p1: [x - w, y - h], p2: [x + w, y - h], p3: [x + w, y] },
];

/** A plate with a round corner, a wavy side, two holes and two bends. */
function plate(x = 0, y = 0, width = 60): FlatPattern {
	const outer: OutlineSegment[] = [
		{ type: 'line', a: [0, 0], b: [width, 0] }, { type: 'cubic', p0: [width, 0], p1: [width - 5, 10], p2: [width - 5, 20], p3: [width, 30] },
		{ type: 'line', a: [width, 30], b: [8, 30] }, { type: 'arc', center: [8, 22], radius: 8, start: Math.PI / 2, sweep: Math.PI / 2 }, { type: 'line', a: [0, 22], b: [0, 0] },
	];
	const holes: OutlineSegment[][] = [[{ type: 'arc', center: [12, 12], radius: 4, start: 1, sweep: -2 * Math.PI }], oval(30, 15, 5, 4)];
	const move = (segs: OutlineSegment[]) => segs.map(segment => Object.fromEntries(Object.entries(segment)
		.map(([key, value]) => [key, Array.isArray(value) ? [value[0] + x, value[1] + y] : value])) as OutlineSegment);
	return {
		source: 3, plane: { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] }, outline: { outer: { segs: move(outer) }, holes: holes.map(segs => ({ segs: move(segs) })) },
		bounds: [[x, y], [x + width, y + 30]], thickness: 2, kFactor: 0.44, warnings: [],
		bends: [{ ends: [[x + 30, y], [x + 30, y + 30]], angle: 90, radius: 2, width: 4, up: true, faces: [] }, { ends: [[x + 45, y], [x + 45, y + 30]], angle: 90, radius: 2, width: 4, up: false, faces: [] }],
	};
}

const sheet: Omit<NestInput, 'parts'> = { size: [150, 80], gap: 2, margin: 1, turns: 'quarter' };
const laid = (flats: FlatPattern[], quantity: number) => {
	const layout = nest({ ...sheet, parts: flats.map(({ outline }) => ({ outline, quantity })) });
	return { layout, patterns: laidPatterns(layout.places, flats) };
};

function resolved(snapshot: unknown): SketchState {
	const doc = new SketchDocument();
	doc.restoreSnapshot(plain(snapshot) as never);
	return sketchState(doc);
}

test('a nest becomes a sketch with every part a profile, and stays so when it is solved again', async () => {
	await ensureKernel();
	const flat = plate(-7, 90);
	const { layout, patterns } = laid([flat], 4);
	assert.deepEqual([layout.places.length, layout.left], [4, [0]]);
	const state = resolved(nestSnapshot(patterns, sheet.size));
	assert.deepEqual([state.skippedRegions, state.projectionError, state.parameterSolveError], [0, undefined, undefined]);
	// The parts, and what falls out of their holes.
	const area = outlineArea(flat.outline);
	const parts = state.regions.filter(({ profile }) => profile.holes.length === 2);
	assert.deepEqual([parts.length, state.regions.length], [4, 12]);
	for (const part of parts) near(part.area, area, 0.1);
	assert.deepEqual(resolved(state.snapshot).regions, state.regions);
	const { lines: drawn, points } = state.snapshot as { lines: { lineType: string }[]; points: { x: number; y: number; fixed: boolean }[] };
	assert.deepEqual(['construction', 'centerline'].map(type => drawn.filter(({ lineType }) => lineType === type).length), [4, 8]);
	assert.ok(points.every(({ fixed }) => fixed));
	assert.deepEqual(points.slice(0, 4).map(({ x, y }) => [x, y]), [[0, 0], [150, 0], [150, 80], [0, 80]]);
});

test('parts that touch are profiles of their own', async () => {
	await ensureKernel();
	const flat: FlatPattern = { ...plate(), outline: { outer: { segs: lines([0, 0], [40, 0], [40, 20], [0, 20]) }, holes: [] }, bends: [] };
	const layout = nest({ size: [100, 60], gap: 0, margin: 0, turns: 'quarter', parts: [{ outline: flat.outline, quantity: 7 }] });
	assert.equal(layout.places.length, 7);
	const { regions } = resolved(nestSnapshot(laidPatterns(layout.places, [flat]), [100, 60]));
	near(regions.reduce((sum, { area }) => sum + area, 0), 5600, 0.01);
});

test('the DXF of a sheet has the parts, the bends and the sheet on layers of their own', async () => {
	await ensureKernel();
	const { patterns } = laid([plate()], 4);
	const dxf = sheetDxf(patterns, sheet.size);
	const tags = dxf.split('\r\n');
	const count = (type: string, layer: string) => tags.reduce((sum, tag, i) => sum + Number(tag === type && tags[i - 1] === '0' && tags.indexOf(layer, i) === i + 8), 0);
	assert.deepEqual([count('LINE', sheetLayer), count('CIRCLE', flatLayers.outline), count('SPLINE', flatLayers.outline), count('ARC', flatLayers.outline), count('LINE', flatLayers.up), count('LINE', flatLayers.down)],
		[4, 4, 8, 4, 4, 4]);
	const doc = new SketchDocument();
	assert.equal(doc.importDXF(dxf).success, true);
	const { min, max } = doc.getBoundingBox()!;
	for (const [actual, expected] of [[min.x, 0], [min.y, 0], [max.x, 150], [max.y, 80]]) near(actual, expected);
	const area = outlineArea(plate().outline);
	assert.equal(sketchState(doc).regions.filter(region => Math.abs(region.area - area) < 0.1).length, 4);
});

const parts: Nest['parts'] = [{ pattern: 5, quantity: 2 }, { pattern: 6, quantity: 0 }];

test('a nest is out of date when a pattern looks different, not when it lies elsewhere or is not built', () => {
	const made = nestStamp(parts, () => plate())!;
	const nested: Nest = { ...sheet, parts, made };
	const now = (flat?: FlatPattern) => nestOutdated(nested, id => id === 5 ? flat : undefined);
	assert.equal(now(plate()), false);
	assert.equal(now(plate(100.25, -3)), false);
	assert.equal(now(undefined), false);
	assert.equal(now(plate(0, 0, 61)), true);
	assert.equal(now({ ...plate(), thickness: 3 }), true);
	assert.equal(now({ ...plate(), bends: plate().bends.slice(1) }), true);
	assert.equal(nestStamp(parts, () => undefined), undefined);
});

function document(): Project {
	const project = emptyProject();
	const pattern = (id: number) => ({ kind: 'flat_pattern' as const, id, face: { body: 3, face: { feature: 3, role: 'start' } }, kFactor: null, offset: [0, 0] as XY });
	project.sketches.push({ id: 1, name: 'Sketch 1', support: null, plane: { axis: 'XY', offset: 0 }, snapshot: nestSnapshot([], [50, 40]), links: [], constructionEdges: [] });
	project.features.push({
		kind: 'extrusion', id: 3, sketch: 1, region: { signature: 'line,line,line,line', area: 2000 }, operation: 'new', target: null, reverse: false, depth: 2,
	}, pattern(5), pattern(6));
	project.sketches.push({ id: 7, name: 'Nest 1', support: null, plane: { origin: [100, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] }, snapshot: nestSnapshot([], sheet.size), links: [], constructionEdges: [],
		nest: { ...sheet, parts: plain(parts), made: 'x' } });
	return project;
}

test('a nest is saved with its sketch, and forgets the patterns that are deleted', () => {
	const project = document();
	const { nest: read } = readProject(JSON.stringify(project)).sketches[1];
	assert.deepEqual(read, project.sketches[1].nest);
	for (const broken of [{ size: [0, 10] }, { size: [10] }, { gap: -1 }, { margin: null }, { turns: 'toString' }, { made: 1 }, { parts: [{ pattern: 5, quantity: 1.5 }] }, { parts: [{ pattern: 5, quantity: 501 }] }]) {
		assert.throws(() => readProject(JSON.stringify({ ...project, sketches: [project.sketches[0], { ...project.sketches[1], nest: { ...read, ...broken } }] })), /Invalid nest/, JSON.stringify(broken));
	}
	removeFromProject(project, planDeletion(project, { kind: 'feature', id: 5 }, new Map())!);
	assert.deepEqual(project.sketches[1].nest?.parts, [{ pattern: 6, quantity: 0 }]);
	removeFromProject(project, planDeletion(project, { kind: 'feature', id: 6 }, new Map())!);
	assert.deepEqual([project.sketches.length, 'nest' in project.sketches[1]], [2, false]);
});

test('a sheet of many parts does not take long to solve', async () => {
	await ensureKernel();
	const flat = plate();
	const layout = nest({ size: [2000, 1000], gap: 2, margin: 1, turns: 'quarter', parts: [{ outline: flat.outline, quantity: 500 }] });
	const start = performance.now();
	const state = resolved(nestSnapshot(laidPatterns(layout.places, [flat]), [2000, 1000]));
	const took = performance.now() - start;
	assert.ok(took < 10000, `${took} ms`);
	assert.equal(state.regions.length, layout.places.length * 3);
});

test('the panel tells what lies on the sheet, what does not and what the file is called', () => {
	const layout = nest({ ...sheet, size: [100, 80], parts: [{ outline: plate().outline, quantity: 5 }, { outline: plate(0, 0, 200).outline, quantity: 1 }] });
	assert.equal(nestSummary(layout), `${layout.places.length} of 6 parts, ${Number((layout.used * 100).toFixed(1))}% used`);
	assert.equal(nestLeftover(layout, part => `Pattern ${part + 1}`), `${5 - layout.places.length} of Pattern 1 left over. Pattern 2 is larger than the sheet.`);
	assert.equal(nestSummary({ places: [{ part: 0, turn: 0, x: 0, y: 0 }], left: [0], oversize: [], used: 0.5 }), '1 of 1 part, 50% used');
	assert.equal(nestLeftover({ places: [], left: [0], oversize: [], used: 0 }, String), '');
	assert.equal(sheetFileName('Box: left/right', { thickness: 1.5 }, [250, 1000.5]), 'Box left right nest 250x1000.5 T1.5');
});

test('only the last question to the worker is answered', async () => {
	const workers: { stopped: boolean; onmessage?: (event: { data: unknown }) => void; onerror?: (event: { preventDefault(): void }) => void }[] = [];
	const runner = new NestRunner(() => {
		const worker = { stopped: false, postMessage: () => {}, terminate() { this.stopped = true; } };
		workers.push(worker);
		return worker as never;
	});
	const input = { ...sheet, parts: [] };
	const first = runner.run(input), second = runner.run(input);
	assert.equal(await first, undefined);
	assert.deepEqual(workers.map(({ stopped }) => stopped), [true, false]);
	workers[1].onmessage!({ data: 'layout' });
	assert.equal(await second, 'layout');
	// An idle worker is used again, and a broken one is not.
	const third = runner.run(input);
	assert.equal(workers.length, 2);
	workers[1].onerror!({ preventDefault: () => {} });
	await assert.rejects(third, /could not be laid out/);
	const fourth = runner.run(input);
	assert.equal(workers.length, 3);
	runner.cancel();
	assert.equal(await fourth, undefined);
});
