import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import init, { convert_mesh, rebuild_part } from '../web/pkg/mircad_kernel.js';
import { MeshConverter, type ConvertedMesh } from '../frontend/src/meshConverter';
import { referenceMatrix, type MeshReference } from '../frontend/src/meshReference';
import { emptyProject, type Project } from '../frontend/src/project';
import { readProjectFile, writeProjectFile } from '../frontend/src/projectFile';
import { conversionProblem, conversionSummary, ReferenceConversion } from '../frontend/src/referenceConversion';

const info = { triangles: 1200, min: [0, 0, 0], max: [1, 1, 1], openEdges: 0, badEdges: 0 } as const;
const made = (faceted = 0, bodies = 1, faces = 12): ConvertedMesh => ({ records: Array.from({ length: bodies }, (_, index) => new Uint8Array([index])), faceted, faces });

test('a mesh that bounds no body, or is too large, is refused with what to do instead', () => {
	assert.equal(conversionProblem({ ...info } as never), undefined);
	assert.match(conversionProblem({ ...info, openEdges: 3 } as never)!, /not closed.*sections in a sketch/);
	assert.match(conversionProblem({ ...info, badEdges: 1 } as never)!, /faulty edges.*sections in a sketch/);
	assert.match(conversionProblem({ ...info, triangles: 50_001 } as never)!, /50,001 triangles; at most 50,000.*sections in a sketch/);
	assert.equal(conversionProblem({ ...info, triangles: 50_000 } as never), undefined);
});

test('the summary tells an exact body from a faceted one', () => {
	assert.equal(conversionSummary(made()).result, 'Exact: 12 faces.');
	assert.equal(conversionSummary(made(0, 2, 20)).result, 'Exact: 20 faces in 2 bodies.');
	assert.equal(conversionSummary(made(1, 1, 10_671)).result, 'Faceted: 10,671 faces, later operations will be slow.');
	assert.equal(conversionSummary(made(1, 1, 14)).result, 'Faceted: 14 faces.');
	assert.equal(conversionSummary(made(1, 3, 900)).result, 'Partly faceted: 900 faces in 3 bodies (1 faceted), later operations will be slow.');
});

test('the converter ends its worker with the answer, a failure or a cancel', async () => {
	const workers: any[] = [];
	const converter = new MeshConverter(() => {
		const worker = { posted: undefined as any, ended: 0, postMessage(message: unknown) { worker.posted = message; }, terminate() { worker.ended++; } };
		workers.push(worker);
		return worker as never;
	});
	const data = { positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]) };
	const placement = { pose: { position: [1, 2, 3], rotation: [0, 0, 0, 1] }, scale: 25.4 } as never;
	const first = converter.convert(data, placement);
	assert.equal(workers[0].posted.scale, 25.4);
	assert.deepEqual([...workers[0].posted.placement], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1], 'the placement does not scale');
	const converted = made();
	workers[0].onmessage({ data: { converted } });
	assert.equal(await first, converted);
	assert.equal(workers[0].ended, 1);

	const second = converter.convert(data, placement);
	workers[1].onmessage({ data: { error: 'The mesh is not closed.' } });
	await assert.rejects(second, /not closed/);
	const third = converter.convert(data, placement);
	converter.cancel();
	assert.equal(await third, undefined);
	const fourth = converter.convert(data, placement), fifth = converter.convert(data, placement);
	assert.equal(await fourth, undefined, 'a new conversion ends the one before');
	workers[4].onerror({ preventDefault() {}, message: 'Out of memory' });
	await assert.rejects(fifth, /Out of memory/);
	assert.deepEqual(workers.map(worker => worker.ended), [1, 1, 1, 1, 1]);
});

const settled = () => new Promise(resolve => { setTimeout(resolve, 5); });

/** The command on a part with one closed mesh. `answers` are given to the dialog in turn. */
async function withCommand(answers: string[], run: (command: {
	button: any; workspace: Record<string, any>; conversion: ReferenceConversion; asked: any[]; shown: string[]; history: Project[];
	finish: (result: ConvertedMesh | Error) => Promise<unknown>; runs: () => number; cancelled: () => number;
}) => Promise<void>) {
	const button: any = { title: '', disabled: false, textContent: '' };
	const before = globalThis.document;
	Object.assign(globalThis, { document: { getElementById: () => button } });
	try {
		const item: MeshReference = { id: 4, name: 'Plate', mesh: 'abc', pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] }, scale: 1 };
		const project = { ...emptyProject(), references: [item] };
		const asked: any[] = [], shown: string[] = [], history: Project[] = [];
		let pending: { resolve(value: ConvertedMesh | undefined): void; reject(error: Error): void } | undefined, runs = 0, cancelled = 0;
		const workspace: Record<string, any> = {
			tool: 'select', sketchSession: { phase: 'model' }, modelTools: { ready: true }, selectedFeatureId: undefined,
			documents: { project, activePartId: 1, mode: 'model', canEdit: true, isOpening: false },
			references: { selectedReferenceId: 4, entry: (id: number) => workspace.documents.project.references.find((entry: MeshReference) => entry.id === id), loadedMesh: () => ({ data: {}, info }) },
			visibility: { references: { group: true, hidden: new Set<number>() } },
			confirmDialog: { open: false, ask: async (options: any) => { asked.push(options); return answers.shift(); } },
			checkpoint: () => structuredClone(workspace.documents.project), history: { record: (entry: Project) => history.push(entry) },
			newId: () => 9, insertFeature: (feature: any) => { workspace.documents.project.features.push(feature); },
			modelBuild: { rebuild: () => {} }, updateHistoryButtons: () => {}, show: (message: string) => { shown.push(message); },
			updateInspector: () => conversion.sync(workspace.documents.project.references[0], workspace.references.loadedMesh()),
		};
		const conversion: ReferenceConversion = new ReferenceConversion(workspace as never, {
			convert: () => { runs++; return new Promise((resolve, reject) => { pending = { resolve, reject }; }); },
			cancel: () => { cancelled++; pending?.resolve(undefined); },
		});
		workspace.updateInspector();
		await run({
			button, workspace, conversion, asked, shown, history, runs: () => runs, cancelled: () => cancelled,
			finish: result => {
				if (result instanceof Error) pending!.reject(result);
				else pending!.resolve(result);
				return settled();
			},
		});
	} finally {
		globalThis.document = before;
	}
}

test('an exact body joins the timeline as one step and hides the reference while it is there', async () => {
	await withCommand(['add'], async ({ button, workspace, conversion, asked, history, finish }) => {
		assert.equal(button.textContent, 'Convert to Body');
		button.onclick();
		assert.equal(button.textContent, 'Stop Converting');
		await finish(made());
		assert.equal(button.textContent, 'Convert to Body');
		assert.equal(asked[0].message, 'Exact: 12 faces.');
		assert.deepEqual(asked[0].buttons.map((entry: any) => Boolean(entry.autofocus)), [false, true]);
		const { project } = workspace.documents;
		assert.deepEqual(project.features, [{ kind: 'step_import', id: 9, records: [new Uint8Array([0])], name: 'Plate' }]);
		assert.deepEqual(project.bodyNames, { 9: 'Plate' });
		assert.equal(project.references.length, 1);
		assert.equal(history.length, 1);
		assert.equal(history[0].features.length, 0);
		assert.deepEqual([...workspace.visibility.references.hidden], [4]);
		assert.equal(workspace.selectedFeatureId, 9);

		conversion.syncCovered();
		assert.deepEqual([...workspace.visibility.references.hidden], [4]);
		workspace.documents.activePartId = 2;
		workspace.documents.project = history[0];
		conversion.syncCovered();
		assert.deepEqual([...workspace.visibility.references.hidden], [4], 'another part says nothing of this one');
		workspace.documents.activePartId = 1;
		conversion.syncCovered();
		assert.deepEqual([...workspace.visibility.references.hidden], []);
		workspace.documents.project = structuredClone(project);
		conversion.syncCovered();
		assert.deepEqual([...workspace.visibility.references.hidden], [4], 'Redo hides it again');
		workspace.visibility.references.hidden.clear();
		conversion.syncCovered();
		assert.deepEqual([...workspace.visibility.references.hidden], [], 'the user may show it beside the body');
		workspace.documents.project = { ...history[0], features: [{ kind: 'step_import', id: 9, records: [new Uint8Array(7)] }] };
		conversion.syncCovered();
		assert.deepEqual([...workspace.visibility.references.hidden], [], 'another import with the same id is not of this mesh');
	});
});

test('a faceted body is not added by default, and asking again does not convert again', async () => {
	await withCommand(['cancel', 'add'], async ({ button, workspace, asked, history, runs, finish }) => {
		button.onclick();
		await finish(made(1, 1, 2680));
		assert.equal(asked[0].message, 'Faceted: 2,680 faces, later operations will be slow.');
		assert.deepEqual(asked[0].buttons.map((entry: any) => Boolean(entry.autofocus)), [true, false]);
		assert.equal(asked[0].cancelValue, 'cancel');
		assert.equal(workspace.documents.project.features.length, 0);
		assert.equal(history.length, 0);
		button.onclick();
		await settled();
		assert.equal(runs(), 1);
		assert.equal(workspace.documents.project.features.length, 1);
	});
});

test('a conversion that is stopped, fails or comes too late adds nothing', async () => {
	await withCommand(['add'], async ({ button, workspace, conversion, asked, shown, runs, cancelled, finish }) => {
		button.onclick();
		button.onclick();
		await settled();
		assert.equal(cancelled(), 1);
		assert.equal(button.textContent, 'Convert to Body');

		button.onclick();
		await finish(new Error('The modeling kernel failed on this mesh.'));
		assert.match(shown.at(-1)!, /kernel failed on this mesh\. Take its sections/);

		button.onclick();
		workspace.documents.project.references[0].scale = 2;
		await finish(made());
		assert.match(shown.at(-1)!, /changed while it was converted/);

		button.onclick();
		conversion.documentOpened();
		await settled();
		assert.equal(cancelled(), 2);
		assert.equal(asked.length, 0);

		button.onclick();
		workspace.tool = 'extrude';
		await finish(made());
		assert.equal(asked.length, 0);
		assert.match(shown.at(-1)!, /is converted\. Finish what is open/);
		workspace.tool = 'select';
		const before = runs();
		button.onclick();
		await settled();
		assert.equal(runs(), before, 'the result has waited');
		assert.equal(workspace.documents.project.features.length, 1);
	});
});

test('the kernel makes placed bodies of a mesh, which a saved part builds again', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const cylinder = rebuild_part(JSON.stringify([{ kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: { type: 'cylinder', diameter: 8, height: 20 } }]));
	const mesh = cylinder.print_mesh(1n);
	const positions = Float32Array.from(mesh.positions()), indices = mesh.indices();
	mesh.free();
	cylinder.free();
	// Twice the size, turned from Z to -Y, and moved.
	const pose = { position: [10, 0, 5] as const, rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] as [number, number, number, number] };
	const placement = Float64Array.from(referenceMatrix({ pose, scale: 1 }).elements);
	const converted = convert_mesh(positions, indices, 2, placement);
	assert.deepEqual([converted.faces(), converted.faceted()], [3, 0]);
	const records = converted.take_records();
	converted.free();
	assert.equal(records.length, 1);

	const project = emptyProject();
	project.features = [{ kind: 'step_import', id: 3, records, name: 'Rod' }];
	const saved = await readProjectFile(await writeProjectFile(project));
	const [feature] = saved.features;
	assert.ok(feature.kind === 'step_import');
	const part = rebuild_part(JSON.stringify([{ kind: 'native_import', id: 3, count: 1 }]), feature.records);
	try {
		assert.equal(part.failure(), undefined);
		const shown = part.mesh(3n);
		const points = shown.positions();
		const range = (axis: number) => {
			const values = Array.from(points).filter((_, index) => index % 3 === axis);
			return [Math.min(...values), Math.max(...values)].map(value => Number(value.toFixed(2)));
		};
		assert.deepEqual([range(0), range(1), range(2)], [[2, 18], [-40, 0], [-3, 13]]);
		shown.free();
	} finally { part.free(); }

	assert.throws(() => convert_mesh(positions, indices.slice(3), 2, placement), /not closed: it has 3 free edges/);
});
