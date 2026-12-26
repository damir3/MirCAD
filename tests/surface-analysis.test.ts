import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { rebuild_part, type Model } from '../web/pkg/mircad_kernel.js';
import type { AnalysisView } from '../frontend/src/analysisLayer';
import type { BodySummary, CurvedMesh, Seam, SeamReport } from '../frontend/src/modelProtocol';
import { curvatureRange, curvatureValue, gradeSeams, seamClass, type SeamTolerances } from '../frontend/src/surfaceAnalysis';
import { SurfaceAnalysisController } from '../frontend/src/surfaceAnalysisController';

let ready: Promise<unknown> | undefined;
const ensureKernel = () => ready ??= initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
const tolerances: SeamTolerances = { gap: 0.01, angle: 0.1, curvature: 0.001 };

const top = { axis: 'XY', offset: 0 };
const line = (id: string, a: number[], b: number[]) => ({ id, segments: [{ type: 'line', a, b }] });
/** A wall along `curves`, `depth` high. */
const wall = (id: number, ...curves: object[]) => ({ kind: 'surface_extrusion', id, plane: top, curves, depth: 10 });
const quarter = (id: string) => ({ id, segments: [{ type: 'arc', center: [10, 5], radius: 5, start: -Math.PI / 2, sweep: Math.PI / 2 }] });
const ball = (id: number, radius: number) => ({ kind: 'primitive', id, plane: top, point: [40, 0, 0], operation: 'new', shape: { type: 'sphere', radius } });

function built(...steps: object[]): Model {
	const part = rebuild_part(JSON.stringify(steps));
	assert.equal(part.failure() ?? undefined, undefined);
	return part;
}
const seams = (part: Model, ...bodies: number[]) => JSON.parse(part.seams(BigUint64Array.from(bodies, BigInt))) as SeamReport;
function curved(part: Model, body: number): CurvedMesh {
	const found = part.curved_mesh(BigInt(body));
	const curvatures = found.curvatures();
	const mesh = found.mesh();
	return {
		curvatures, positions: mesh.positions(), normals: mesh.normals(), indices: mesh.indices(),
		faces: mesh.triangle_faces(), edgeOffsets: mesh.edge_offsets(), edgePoints: mesh.edge_points(),
	};
}

const seam = (gap: number, angle: number, curvature: number, edge = 0): Seam => {
	const worst = (value: number, x: number) => ({ value, at: [x, 0, 0] as [number, number, number] });
	return { bodies: [1], edges: [edge], gap: worst(gap, 1), angle: worst(angle, 2), curvature: worst(curvature, 3) };
};

test('a seam is as smooth as its worst place allows', () => {
	assert.equal(seamClass(seam(0.02, 0, 0), tolerances), 'gap');
	assert.equal(seamClass(seam(0, 5, 0), tolerances), 'g0');
	assert.equal(seamClass(seam(0, 0.05, 0.2), tolerances), 'g1');
	assert.equal(seamClass(seam(0, 0.05, 0.0005), tolerances), 'g2');
	assert.equal(seamClass(seam(0, 0.05, 0.2), { ...tolerances, curvature: 0.5 }), 'g2');
	const graded = gradeSeams([seam(0, 0, 0, 1), seam(0, 10, 0, 2), seam(1, 0, 0, 3), seam(0, 90, 0, 4), seam(0, 0, 1, 5)], tolerances);
	assert.deepEqual(graded.map(({ grade, seam }) => [grade, seam.edges[0]]), [['gap', 3], ['g0', 4], ['g0', 2], ['g1', 5], ['g2', 1]]);
});

test('the color range follows the curved faces, not the flat ones or one sharp spot', () => {
	assert.deepEqual(['gaussian', 'mean', 'maximum', 'minimum'].map(measure => curvatureValue(measure as never, 0.5, -0.1)), [-0.05, 0.2, 0.5, -0.1]);
	const curvatures = new Float32Array(400).fill(0);
	curvatures.set([900, 0], 0);
	for (let index = 200; index < 400; index += 2) curvatures[index] = 0.25;
	assert.equal(curvatureRange([{ curvatures }], 'maximum'), 0.25);
	assert.equal(curvatureRange([{ curvatures }], 'gaussian'), 0);
	assert.equal(curvatureRange([], 'mean'), 0);
});

test('the kernel tells an angle, a tangent join and one curvature apart', async () => {
	await ensureKernel();
	const part = built(
		wall(1, line('a', [0, 0], [10, 0]), line('b', [10, 0], [10, 5])),
		wall(2, line('a', [0, 20], [10, 20]), { ...quarter('b'), segments: [{ type: 'arc', center: [10, 25], radius: 5, start: -Math.PI / 2, sweep: 1 }] }),
		wall(3, line('a', [0, 40], [10, 40])), wall(4, line('a', [10, 40], [20, 40])),
		ball(5, 8),
	);
	try {
		const grade = (...bodies: number[]) => gradeSeams(seams(part, ...bodies).seams, tolerances).map(entry => entry.grade);
		assert.deepEqual(grade(1), ['g0']);
		assert.deepEqual(grade(2), ['g1']);
		assert.deepEqual(grade(3), []);
		assert.deepEqual(grade(3, 4), ['g2']);
		assert.deepEqual(grade(1, 2, 3, 4), ['g0', 'g1', 'g2']);
		const between = seams(part, 3, 4).seams[0];
		assert.deepEqual(between.bodies, [3, 4]);
		assert.equal(between.points?.length, 33);

		const mesh = curved(part, 5);
		assert.equal(mesh.curvatures.length / 2, mesh.positions.length / 3);
		assert.ok(Math.abs(curvatureRange([mesh], 'mean') - 1 / 8) < 1e-4);
		assert.ok(mesh.curvatures.every(value => Math.abs(value - 1 / 8) < 1e-3));
		const usual = part.mesh(5n);
		assert.ok(mesh.positions.length > usual.positions().length, 'finer than the mesh on display');
	} finally { part.free(); }
});

/** The panel over `part`, with stand-ins for the page and the viewport. */
async function withPanel(part: Model, run: (panel: {
	control: (id: string) => Record<string, any>; choose: (type: string) => void; workspace: Record<string, any>; views: (AnalysisView | undefined)[]; asked: string[]; settled: () => Promise<void>;
}) => Promise<void>): Promise<void> {
	const elements = new Map<string, Record<string, any>>();
	const made = () => {
		const node: Record<string, any> = {
			textContent: '', value: '', hidden: false, children: [], dataset: {}, style: {}, classList: { toggle: () => {}, contains: () => false }, outerHTML: '',
			setAttribute: () => {}, focus: () => {}, append: (...items: unknown[]) => node.children.push(...items), replaceChildren: (...items: unknown[]) => { node.children = items; },
		};
		return node;
	};
	const control = (id: string) => {
		if (!elements.has(id)) elements.set(id, made());
		return elements.get(id)!;
	};
	for (const [id, values] of Object.entries({
		'analysis-type': ['zebra', 'curvature', 'continuity'],
		'analysis-direction': ['vertical', 'horizontal'],
		'analysis-measure': ['gaussian', 'mean', 'maximum', 'minimum'],
	})) {
		const options = values.map(value => Object.assign(made(), { dataset: { value } }));
		control(id).querySelectorAll = () => options;
	}
	for (const [id, value] of Object.entries({ 'analysis-stripes': '16', 'analysis-gap': '0.01', 'analysis-angle': '0.1', 'analysis-jump': '0.001' })) control(id).value = value;
	const before = globalThis.document;
	Object.assign(globalThis, { document: { getElementById: control, createElement: made } });
	try {
		const views: (AnalysisView | undefined)[] = [], asked: string[] = [];
		const workspace: Record<string, any> = {
			tool: 'select', sceneSelection: [], selectedEdges: [], documents: { isOpening: false }, sketchSession: { phase: 'model' }, modelTools: { canOpen: () => true },
			featureValueControls: { number: (field: { value: string }) => Number(field.value || NaN) }, finishInlineRename: () => {}, bodyName: (id: number) => `Body ${id}`, fit: () => asked.push('fit'),
			selectedBodyIds: () => workspace.sceneSelection.map((pick: { body: number }) => pick.body),
			visibility: { bodies: { group: true, hidden: new Set<number>() } },
			modelBuild: { bodies: JSON.parse(part.bodies(undefined)) as BodySummary[], revision: 1, solidRevision: 1 },
			modelWorker: {
				curvedMesh: async (revision: number, body: number) => { asked.push(`mesh ${body} at ${revision}`); return curved(part, body); },
				seams: async (_: number, bodies: number[]) => { asked.push(`seams ${bodies}`); return seams(part, ...bodies); },
			},
			view: { setAnalysis: (view: AnalysisView | undefined) => { views.push(view); }, edgeSegments: () => [0, 0, 0, 1, 0, 0] },
		};
		const controller = new SurfaceAnalysisController(workspace as never);
		workspace.updateInspector = () => controller.refresh();
		workspace.controller = controller;
		await run({
			control, workspace, views, asked,
			choose: type => control('analysis-type').querySelectorAll().find((entry: HTMLElement) => entry.dataset.value === type).onclick(),
			settled: () => new Promise(resolve => { setTimeout(resolve, 20); }),
		});
	} finally {
		globalThis.document = before;
	}
}

test('the panel paints the visible bodies, or only those clicked, and asks for each once', async () => {
	await ensureKernel();
	const part = built(wall(1, line('a', [0, 0], [10, 0]), quarter('b')), ball(2, 8));
	try {
		await withPanel(part, async ({ control, choose, workspace, views, asked, settled }) => {
			control('analysis-tool').onclick();
			await settled();
			assert.deepEqual(asked, ['mesh 1 at 1', 'mesh 2 at 1']);
			assert.deepEqual(views.at(-1)?.paint, { kind: 'zebra', stripes: 16, direction: 'vertical' });
			assert.deepEqual(views.at(-1)?.bodies.map(body => body.id), [1, 2]);
			control('analysis-direction').querySelectorAll()[1].onclick();
			assert.deepEqual(views.at(-1)?.paint, { kind: 'zebra', stripes: 16, direction: 'horizontal' });

			choose('curvature');
			assert.equal(control('analysis-range-unit').textContent, '1/mm²');
			control('analysis-range').value = '2';
			control('analysis-measure').querySelectorAll()[1].onclick();
			assert.equal(control('analysis-range').value, '');
			assert.equal(control('analysis-range-unit').textContent, '1/mm');
			workspace.controller.pickBody(2);
			await settled();
			assert.equal(asked.length, 2, 'the meshes serve both looks');
			assert.deepEqual(views.at(-1)?.bodies.map(body => body.id), [2]);
			const paint = views.at(-1)!.paint!;
			assert.ok(paint.kind === 'curvature' && Math.abs(paint.range - 1 / 8) < 1e-4);
			assert.equal(control('analysis-legend-high').textContent, '0.125');
			control('analysis-range').value = '0.5';
			control('analysis-range').oninput();
			assert.equal((views.at(-1)!.paint as { range: number }).range, 0.5);

			workspace.controller.pickBody(2);
			workspace.visibility.bodies.hidden.add(1);
			workspace.controller.refresh();
			assert.deepEqual(views.at(-1)?.bodies.map(body => body.id), [2], 'a hidden body is left out');

			workspace.modelBuild.revision = 2;
			workspace.controller.refresh();
			assert.equal(views.at(-1), undefined, 'nothing old over a model that is being built');
			workspace.modelBuild.solidRevision = 2;
			workspace.controller.refresh();
			await settled();
			assert.equal(asked.at(-1), 'mesh 2 at 2');

			control('analysis-close').onclick();
			assert.equal(workspace.tool, 'select');
			assert.equal(views.at(-1), undefined);
		});
	} finally { part.free(); }
});

test('the panel lists the seams, and tolerances sort them anew without the kernel', async () => {
	await ensureKernel();
	const part = built(wall(1, line('a', [0, 0], [10, 0]), quarter('b')), wall(2, line('a', [0, 0], [0, 10])));
	try {
		await withPanel(part, async ({ control, choose, workspace, views, asked, settled }) => {
			choose('continuity');
			control('analysis-tool').onclick();
			await settled();
			assert.deepEqual(asked, ['seams 1,2']);
			assert.deepEqual(views.at(-1)?.seams.map(line => line.grade), ['g0', 'g1']);
			const counts = () => control('analysis-counts').children.map((row: any) => row.children[2].textContent);
			assert.deepEqual(counts(), ['0', '1', '1', '0']);
			control('analysis-jump').value = '0.5';
			control('analysis-jump').oninput();
			assert.deepEqual(counts(), ['0', '1', '0', '1']);
			control('analysis-jump').value = '';
			control('analysis-jump').oninput();
			assert.deepEqual(counts(), ['0', '1', '0', '1'], 'an unfinished value changes nothing');
			assert.equal(asked.length, 1);

			const row = control('analysis-seams').children[0];
			row.children[0].children[0].onclick();
			assert.equal(asked.at(-1), 'fit');
			assert.deepEqual(views.at(-1)!.seams.map(line => Boolean(line.focus)), [true, false]);
			assert.match(control('analysis-seam').textContent, /angle 90°/);
			assert.deepEqual(workspace.selectedBodyIds(), [], 'a click on a seam does not change what is analyzed');
		});
	} finally { part.free(); }
});
