import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part, type Model } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import type { MircadDocument } from '../frontend/src/mircadDocument';
import type { BodySummary, ModelStep, SeamReport } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { withoutCoveredSurfaces } from '../frontend/src/project';
import { readDocumentFile } from '../frontend/src/projectFile';
import { gradeSeams } from '../frontend/src/surfaceAnalysis';

let ready: Promise<void> | undefined;
const ensureKernels = () => ready ??= (async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
})();

const load = (name: string): Promise<MircadDocument> => readDocumentFile(new Uint8Array(readFileSync(`tests/assets/${name}.mircad`)).buffer);
const summaries = (part: Model) => JSON.parse(part.bodies()) as BodySummary[];

let latest: { steps: string; part: Model } | undefined;

/** The last part is kept: the planner checks a fillet by building it, and the same steps are built again after. */
function built<T>(steps: readonly ModelStep[], use: (part: Model) => T): T {
	const text = JSON.stringify(steps);
	if (latest?.steps !== text) {
		latest?.part.free();
		latest = { steps: text, part: rebuild_part(text) };
	}
	assert.equal(latest.part.failure(), undefined);
	return use(latest.part);
}

/** Rebuilds the part of an example from its file, as the app does when it opens one. */
async function rebuild<T>({ parts: [{ project }] }: MircadDocument, parameters: Record<string, number>, use: (part: Model, bodies: BodySummary[], steps: ModelStep[]) => T): Promise<T> {
	await ensureKernels();
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const states = new Map(project.sketches.map(sketch => {
		const drawing = new SketchDocument();
		drawing.restoreSnapshot(sketch.snapshot as never);
		return [sketch.id, sketchState(drawing)];
	}));
	const plan = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(Object.entries(parameters)), sketchStates: states, setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
		solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected,
		bodyIds: async before => built(before, part => summaries(part).map(body => body.id)),
	});
	assert.deepEqual([...plan?.blocked ?? []], []);
	assert.equal(plan?.incomplete, undefined);
	return built(steps, part => use(part, summaries(part), steps));
}

const volume = (part: Model, body: number): number =>
	JSON.parse(part.measure(JSON.stringify([{ kind: 'body', body }]))).items[0].volume;

test('the vase is a solid whose wall follows its parameter', async () => {
	const document = await load('vase');
	assert.equal(document.toolset, 'surface');
	const made = (wall: number) => rebuild(document, { wall }, (part, bodies, steps) => {
		// The stitched surface stays under the solid that Thicken made of it.
		assert.deepEqual(bodies.map(body => body.kind).sort(), ['solid', 'surface']);
		const [solid, ...others] = withoutCoveredSurfaces(bodies, steps);
		assert.deepEqual([solid.kind, others], ['solid', []], 'an assembly shows the solid only');
		return volume(part, solid.id);
	});
	const [thin, thick] = [await made(2), await made(3)];
	assert.ok(Math.abs(thin - 52260) < 200, String(thin));
	assert.ok(thick > thin * 1.4 && thick < thin * 1.5, String(thick / thin));
});

test('the mouse is one solid out of its walls, crown and ground', async () => {
	await rebuild(await load('mouse'), { edge_radius: 8, grip: 8 }, (part, bodies) => {
		// The second one is the blank that the first side of its milling leaves.
		assert.deepEqual(bodies.map(body => body.kind), ['solid', 'solid']);
		const [made, blank] = bodies.map(({ id }) => volume(part, id));
		assert.ok(Math.abs(made - 210107) < 100, String(made));
		assert.ok(Math.abs(blank - made - 120 * 72 * 8) < 1, String(blank));
	});
});

test('the patches of the panel touch it, are tangent to it and keep its curvature', async () => {
	await rebuild(await load('patched-panel'), {}, (part, bodies) => {
		assert.deepEqual(bodies.map(body => [body.kind, body.openEdges.length]), [['surface', 4]]);
		const report = JSON.parse(part.seams(BigUint64Array.from([BigInt(bodies[0].id)]))) as SeamReport;
		assert.equal(report.seams.length, 12);
		const at = (x: number) => gradeSeams(report.seams.filter(seam => Math.abs(seam.gap.at[0] - x) < 20), { gap: 0.01, angle: 0.1, curvature: 0.001 })
			.map(({ grade }) => grade).sort();
		assert.deepEqual([at(-42), at(0), at(42)], [['g0', 'g0', 'g0', 'g0'], ['g1', 'g1', 'g2', 'g2'], ['g2', 'g2', 'g2', 'g2']]);
	});
});
