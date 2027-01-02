import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { loadFontFromFile } from '../vendor/svg-sketcher/src/canvas/fonts.ts';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { bodyOwner, defaultEmbossSettings, type ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { countProfiles, type ProfileSelectionItem } from '../frontend/src/profileSelection';
import { ProfileSelectionController, regionParts } from '../frontend/src/profileSelectionController';
import { emptyProject, readProject, regionReference, resolvedRegion, resolvedRegions, type EmbossFeature, type ExtrusionFeature, type Project } from '../frontend/src/project';
import type { Loop, SketchState } from '../frontend/src/sketchProtocol';

let initialized = false;
async function ensureKernels(): Promise<void> {
	if (initialized) return;
	const file = (path: string) => readFileSync(resolve(process.cwd(), path));
	await initModel({ module_or_path: file('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: file('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	await loadFontFromFile(new Blob([file('vendor/svg-sketcher/public/fonts/LiberationSans-Regular.ttf')]));
	initialized = true;
}

/** An 8 mm text centred 20 up, in a sketch with a 60×2 bar below it if `bar`. */
function textSketch(text: string, { fontFamily = 'Liberation Sans', bar = false, mirrored = false } = {}): SketchState {
	const doc = new SketchDocument();
	const corners = [[-40, 26], [40, 26], [40, 14], [-40, 14]].map(([x, y]) => doc.addPoint({ x, y }, false).id);
	doc.addText({
		mode: 'text', text, fontFamily, bold: false, italic: false, height: 8, characterSpacing: 0, placement: 'above',
		fitToPath: false, flipHorizontal: mirrored, flipVertical: false, alignment: 'center',
		rectanglePointIds: corners as [string, string, string, string],
	});
	if (bar) {
		doc.withDeferredSolve(() => {
			const ends = [[-30, 5], [30, 5], [30, 7], [-30, 7]].map(([x, y]) => doc.addPoint({ x, y }));
			ends.forEach((point, index) => doc.addLine(point.id, ends[(index + 1) % 4].id));
		});
	}
	return sketchState(doc);
}

function signedArea({ segs }: Loop): number {
	const points = segs.flatMap(seg => seg.type === 'line' ? [seg.a] : seg.type === 'cubic' ? [0, 1, 2, 3, 4, 5, 6, 7].map(i => {
		const t = i / 8, s = 1 - t;
		return [0, 1].map(k => s ** 3 * seg.p0[k] + 3 * s * s * t * seg.p1[k] + 3 * s * t * t * seg.p2[k] + t ** 3 * seg.p3[k]);
	}) : assert.fail(`Unexpected ${seg.type}`));
	return points.reduce((sum, [x, y], i) => {
		const [u, v] = points[(i + 1) % points.length];
		return sum + (x * v - u * y) / 2;
	}, 0);
}

const cylinder = {
	kind: 'primitive' as const, id: 1, support: null, plane: { axis: 'XY' as const, offset: 0 },
	point: [0, 0, 0] as [number, number, number], shape: { type: 'cylinder' as const, diameter: 40, height: 40 }, operation: 'new' as const, target: null,
};

function textProject(state: SketchState, make: 'emboss' | 'extrusion'): Project {
	const project = emptyProject();
	const index = state.regions.findIndex(region => region.text);
	const source = { kind: 'sketch' as const, sketch: 2, region: regionReference(state.regions[index], index) };
	project.sketches.push({ id: 2, name: 'Label', support: null, plane: { axis: 'XZ', offset: 0, z_up: true }, snapshot: state.snapshot, links: [], constructionEdges: [] });
	const emboss: EmbossFeature = { kind: 'emboss', id: 3, ...defaultEmbossSettings, sources: [source], target: 1, faces: [{ feature: 1, role: 'side' }] };
	const extrusion: ExtrusionFeature = { kind: 'extrusion', id: 3, sketch: null, region: null, sources: [source], operation: 'new', target: null, reverse: false, depth: 2 };
	project.features.push(cylinder, make === 'emboss' ? emboss : extrusion);
	return project;
}

async function plan(project: Project, state: SketchState) {
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const result = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: new Map([[2, state]]), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected, bodyIds: unexpected, reanchorRegions: true,
	});
	return { steps, problem: result?.blocked.get(3) ?? result?.incomplete };
}

/** The volume of the bodies the feature `of` makes, and how many they are. */
function build(steps: ModelStep[], of: number): { volume: number; bodies: number } {
	const part = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(part.failure(), undefined);
		const bodies = Array.from(part.body_ids(), Number).filter(body => bodyOwner(body) === of);
		const items: { volume: number }[] = bodies.map(body => JSON.parse(part.measure(JSON.stringify([{ kind: 'body', body }]))).items[0]);
		return { volume: items.reduce((sum, { volume }) => sum + volume, 0), bodies: bodies.length };
	} finally { part.free(); }
}

test('a sketch text makes a region of every letter, with its openings', async () => {
	await ensureKernels();
	for (const mirrored of [false, true]) {
		const { regions, skippedRegions, missingFonts } = textSketch('Bio', { mirrored });
		assert.deepEqual([skippedRegions, missingFonts], [0, undefined]);
		assert.deepEqual(regions.map(region => region.profile.holes.length), [2, 0, 0, 1], 'B, the stem and the dot of i, o');
		assert.equal(new Set(regions.map(region => region.text)).size, 1);
		for (const { profile, area, sides, curveSides } of regions) {
			const rings = [signedArea(profile.outer), ...profile.holes.map(signedArea)];
			assert.ok(rings[0] > 0 && rings.slice(1).every(value => value < 0), 'the region lies left of every ring');
			assert.ok(Math.abs(rings.reduce((a, b) => a + b) - area) < 1e-9);
			const ids = [...sides, ...curveSides ?? []].map(side => side.id);
			assert.equal(new Set(ids).size, ids.length);
			assert.equal(ids.length, [profile.outer, ...profile.holes].reduce((sum, loop) => sum + loop.segs.length, 0));
		}
	}
	assert.deepEqual(textSketch(' ').regions, []);
});

test('regions of a text come after drawn ones and are referred to together', async () => {
	await ensureKernels();
	const state = textSketch('Ab', { bar: true });
	assert.deepEqual(state.regions.map(region => Boolean(region.text)), [false, true, true]);
	const [bar, letter, other] = state.regions;
	const ref = regionReference(letter, 1);
	assert.deepEqual(ref, regionReference(other, 2));
	assert.deepEqual(resolvedRegions(state, ref), [letter, other]);
	assert.equal(resolvedRegion(state, ref), undefined, 'a text is never one region');
	assert.deepEqual(resolvedRegions(state, regionReference(bar, 0)), [bar]);
	assert.deepEqual(resolvedRegions(textSketch('Longer', { bar: true }), ref).length, 6);
	assert.deepEqual(resolvedRegions(textSketch('Ab', { bar: true }), regionReference(bar, 0)).map(region => region.text), [undefined]);

	assert.deepEqual(regionParts(state.regions, 0), [0]);
	assert.deepEqual(regionParts(state.regions, 2), [1, 2]);
	assert.deepEqual(regionParts(state.regions, 'all'), [0], 'a whole sketch is what is drawn in it');
	assert.deepEqual(regionParts(textSketch('Ab').regions, 'all'), [0, 1], 'or its text, with nothing else drawn');
});

test('a click picks a whole text and another lets it go', async () => {
	await ensureKernels();
	const state = textSketch('Ab', { bar: true });
	const project = textProject(state, 'emboss');
	const plane = { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 0, 1] };
	let message = '';
	const workspace = {
		tool: 'emboss', documents: { project, isOpening: false }, sketchSession: { isReady: true, states: new Map([[2, state]]) },
		sketchPlaneFrame: () => plane, updateInspector: () => {}, show: (text: string) => { message = text; }, featureIndexById: () => -1, timelineActiveCount: () => 2,
	};
	const profiles = new ProfileSelectionController(workspace as never);
	const pick = (regionIndex: number) => profiles.pickProfileTarget({ kind: 'profile', sketchId: 2, regionIndex });
	const picked = () => profiles.profileSelection.map(item => (item as Extract<ProfileSelectionItem, { kind: 'profile' }>).regionIndex);
	await pick(1);
	assert.deepEqual(picked(), [1, 2]);
	assert.equal(countProfiles(profiles.profileSelection), 1);
	await pick(0);
	assert.equal(countProfiles(profiles.profileSelection), 2);
	assert.equal(profiles.selectedProfileSources().length, 2, 'the text is saved as one source');
	await pick(2);
	assert.deepEqual(picked(), [0]);
	workspace.tool = 'loft';
	await pick(1);
	assert.deepEqual(picked(), [0]);
	assert.match(message, /Loft/);
});

test('an Emboss follows its text, is saved and names what is wrong with it', async () => {
	await ensureKernels();
	const state = textSketch('Hi');
	const project = textProject(state, 'emboss');
	const before = Math.PI * 20 ** 2 * 40;
	let last = before;
	for (const text of ['Hi', 'Hi 8']) {
		const now = textSketch(text);
		const { steps, problem } = await plan(project, now);
		assert.equal(problem, undefined);
		assert.ok(steps[1].kind === 'emboss' && steps[1].profiles.length === now.regions.length);
		const started = performance.now();
		const { volume, bodies } = build(steps, 1);
		assert.equal(bodies, 1);
		console.log(`emboss of ${JSON.stringify(text)}: ${(performance.now() - started).toFixed(0)} ms`);
		const area = now.regions.reduce((sum, region) => sum + region.area, 0);
		// Raised by 1 from a radius of 20: the area grows with the radius.
		assert.ok(Math.abs(volume - before - area * (21 ** 2 - 20 ** 2) / 40) < 0.05 * area, `${volume - before} over ${area}`);
		assert.ok(volume > last);
		last = volume;
	}
	assert.deepEqual(JSON.parse(JSON.stringify(readProject(JSON.stringify(project)).features[1])), project.features[1]);
	assert.throws(() => readProject(JSON.stringify(project).replace(/"text":"[^"]+"}/, '"text":3}')), /text/);

	assert.match((await plan(project, textSketch(''))).problem ?? '', /text in Label is empty/);
	const missing = textSketch('Hi', { fontFamily: 'Missing Sans' });
	assert.deepEqual([missing.missingFonts, missing.regions], [['Missing Sans'], []]);
	assert.match((await plan(project, missing)).problem ?? '', /Missing Sans is not available/);
});

test('a text can be extruded', async () => {
	await ensureKernels();
	const state = textSketch('Bo%');
	const { steps, problem } = await plan(textProject(state, 'extrusion'), state);
	assert.equal(problem, undefined);
	const area = state.regions.reduce((sum, region) => sum + region.area, 0);
	const { volume, bodies } = build(steps, 3);
	assert.equal(bodies, state.regions.length, 'letters apart are bodies apart');
	assert.ok(Math.abs(volume - 2 * area) < 0.02 * area, `${volume} of ${2 * area}`);
});

test('a text goes on over the rounded edges of a box', async () => {
	await ensureKernels();
	// 40 square, its corners rounded to a radius of 10.
	const segs: Loop['segs'] = [0, 1, 2, 3].flatMap((i): Loop['segs'] => {
		const [cos, sin] = [[1, 0], [0, 1], [-1, 0], [0, -1]][i];
		const at = (x: number, y: number): [number, number] => [x * cos - y * sin, x * sin + y * cos];
		return [
			{ type: 'line', a: at(-10, -20), b: at(10, -20) },
			{ type: 'arc', center: at(10, -10), radius: 10, start: (i - 1) * Math.PI / 2, sweep: Math.PI / 2 },
		];
	});
	const state = textSketch('Emboss 2026');
	const project = textProject(state, 'emboss');
	const { steps, problem } = await plan(project, state);
	assert.equal(problem, undefined);
	const box = { kind: 'extrusion', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, faces: [], profiles: [{ outer: { segs }, holes: [] }], sides: [{ id: 'front', a: [-10, -20], b: [10, -20] }], depth: 40, reverse: false, direction: 'one', operation: 'new', target: null } as unknown as ModelStep;
	const before = build([box], 1).volume;
	const area = state.regions.reduce((sum, region) => sum + region.area, 0);
	for (const effect of ['emboss', 'deboss'] as const) {
		const label = { ...steps[1], effect, faces: [{ feature: 1, role: 'side:front' }] } as ModelStep;
		const started = performance.now();
		const { volume, bodies } = build([box, label], 1);
		console.log(`${effect} over rounded edges: ${(performance.now() - started).toFixed(0)} ms`);
		assert.equal(bodies, 1);
		const layer = Math.abs(volume - before) / area;
		// The flat wall takes the area as it is, the rounded ones up to a twentieth more or less.
		assert.ok(effect === 'emboss' ? layer > 1 && layer < 1.05 : layer < 1 && layer > 0.95, `${layer}`);
	}
});
