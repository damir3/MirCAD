import assert from 'node:assert/strict';
import test from 'node:test';
import { CompareController } from '../frontend/src/compareController';
import type { ComparisonView } from '../frontend/src/comparisonLayer';
import type { Deviations } from '../frontend/src/meshCompare';

/** A surface of one triangle, off by `value`. */
const off = (value: number): Deviations => ({
	positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array([0, 1, 2]),
	values: new Float32Array([0, 0, value]), areas: new Float32Array([1, 1, 1]),
});

async function withPanel(run: (panel: { control: (id: string) => any; workspace: Record<string, any>; views: (ComparisonView | undefined)[]; asked: string[]; settled: () => Promise<unknown> }) => Promise<void>) {
	const elements = new Map<string, any>();
	const made = (): any => ({ dataset: {}, style: {}, title: '', value: '', textContent: '', classList: { contains: () => false, toggle: () => {} }, setAttribute: () => {}, querySelectorAll: () => [], focus: () => {} });
	const control = (id: string) => {
		if (!elements.has(id)) elements.set(id, made());
		return elements.get(id)!;
	};
	const paints = ['body', 'mesh'].map(value => Object.assign(made(), { dataset: { value } }));
	control('compare-paint').querySelectorAll = () => paints;
	control('compare-tolerance').value = '0.05';
	const before = globalThis.document;
	Object.assign(globalThis, { document: { getElementById: control, createElement: made } });
	try {
		const views: (ComparisonView | undefined)[] = [], asked: string[] = [];
		const workspace: Record<string, any> = {
			tool: 'select', sceneSelection: [], selectedEdges: [], sketchSession: { phase: 'model' }, modelTools: { canOpen: () => true }, finishInlineRename: () => {},
			featureValueControls: { number: (field: { value: string }) => Number(field.value || NaN) },
			selectedBodyIds: () => workspace.sceneSelection.map((pick: { body: number }) => pick.body),
			documents: { project: { references: [{ id: 9, name: 'Plate', mesh: 'abc', pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] }, scale: 1 }] } },
			visibility: { bodies: { group: true, hidden: new Set() }, references: { group: true, hidden: new Set() } },
			modelBuild: { bodies: [{ id: 1, kind: 'solid' }, { id: 2, kind: 'surface' }], revision: 1, solidRevision: 1 },
			modelWorker: { curvedMesh: async (revision: number, body: number) => { asked.push(`mesh ${body} at ${revision}`); return off(0); } },
			view: { setComparison: (view: ComparisonView | undefined) => { views.push(view); } },
		};
		const controller = new CompareController(workspace as never, {
			compareBody: async (_, meshes) => { asked.push(`body to ${meshes.map(mesh => mesh.hash)}`); return off(0.2); },
			compareMesh: async (mesh, bodies) => { asked.push(`${mesh.hash} to ${bodies.map(body => body.closed)}`); return off(-0.04); },
		});
		workspace.updateInspector = () => controller.refresh();
		workspace.controller = controller;
		await run({ control, workspace, views, asked, settled: () => new Promise(resolve => { setTimeout(resolve, 20); }) });
	} finally {
		globalThis.document = before;
	}
}

test('the panel compares the visible bodies once, and values sort them anew without the worker', async () => {
	await withPanel(async ({ control, workspace, views, asked, settled }) => {
		control('compare-tool').onclick();
		await settled();
		assert.deepEqual(asked, ['mesh 1 at 1', 'body to abc', 'mesh 2 at 1', 'body to abc']);
		assert.deepEqual(views.at(-1)?.surfaces.map(surface => surface.id), [1, 2]);
		assert.equal(views.at(-1)?.range, 0.5);
		assert.equal(views.at(-1)?.spots.length, 1);
		assert.equal(control('compare-above').textContent, '+0.200 mm');
		assert.equal(control('compare-below').textContent, '0.000 mm');
		assert.equal(control('compare-within').textContent, '66.6 %');

		control('compare-tolerance').value = '0.3';
		control('compare-tolerance').oninput();
		assert.equal(control('compare-within').textContent, '100 %');
		assert.equal(views.at(-1)?.spots.length, 0);
		control('compare-tolerance').value = '';
		control('compare-tolerance').oninput();
		assert.equal(views.at(-1)?.tolerance, 0.3, 'an unfinished value changes nothing');

		workspace.controller.pickBody(2);
		await settled();
		assert.deepEqual(views.at(-1)?.surfaces.map(surface => surface.id), [2]);
		assert.equal(asked.length, 4);
	});
});

test('the mesh is compared with all bodies, and anew when it or the model changes', async () => {
	await withPanel(async ({ control, workspace, views, asked, settled }) => {
		control('compare-tool').onclick();
		await settled();
		asked.length = 0;
		control('compare-paint').querySelectorAll()[1].onclick();
		await settled();
		assert.deepEqual(asked, ['abc to true,false']);
		assert.equal(views.at(-1)?.paint, 'mesh');
		assert.equal(control('compare-below').textContent, '−0.040 mm');

		workspace.documents.project.references[0].scale = 2;
		workspace.controller.refresh();
		await settled();
		assert.equal(asked.length, 2);

		workspace.modelBuild.revision = 2;
		workspace.controller.refresh();
		assert.equal(views.at(-1)?.surfaces.length, 0, 'nothing old over a model that is being built');
		workspace.modelBuild.solidRevision = 2;
		workspace.controller.refresh();
		await settled();
		assert.equal(asked.at(-1), 'abc to true,false');
		assert.ok(asked.includes('mesh 1 at 2'));

		workspace.visibility.references.hidden.add(9);
		workspace.controller.refresh();
		assert.equal(control('compare-status').textContent, 'Show a mesh to compare with it.');
		control('compare-close').onclick();
		assert.equal(workspace.tool, 'select');
		assert.equal(views.at(-1), undefined);
	});
});
