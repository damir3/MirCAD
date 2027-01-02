import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { takeStep } from '../frontend/src/readStepBody';
import initModel, { AssemblyBodies, import_step_document, import_step_native } from '../web/pkg/mircad_kernel.js';
import initCam, { plan_operation, Simulation } from '../web/pkg/mircad_cam.js';
import { headlessSketcher } from '../integration/sketcher-headless';
import { HeadlessDocument, type HeadlessKernel, type SketchSolver } from '../frontend/src/automation/headless';
import type { CamWorkers } from '../frontend/src/automation/camWork';
import type { AgentError, PartOperation } from '../frontend/src/automation/protocol';
import { exportBodies } from '../frontend/src/modelExport';
import type { PathQuestion } from '../frontend/src/cam/camPaths';
import { packedPath } from '../frontend/src/cam/packedPath';
import { SimulationPlayer, startSimulation } from '../frontend/src/cam/simPlayer';
import type { SimulationQuestion } from '../frontend/src/cam/simulation';
import type { MeasureReport } from '../frontend/src/measureProtocol';
import type { BodySummary, DisplayBody, FaceProjection, ImportedStep } from '../frontend/src/modelProtocol';
import { bodySeams, pointSource, readCrossSlots, readTabSlots, sheetPieces, tabSlotMade } from '../frontend/src/modelQueries';
import { ModelReplay } from '../frontend/src/modelReplay';
import { encodeModelStep } from '../frontend/src/modelStepEncoding';
import type { Feature, Project } from '../frontend/src/project';
import { readMesh } from '../frontend/src/readMesh';

let ready: Promise<unknown> | undefined;

const startKernel = () => ready ??= initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });

/** Goes on from the last model, as the worker does. */
const replay = new ModelReplay();

/** Runs `use` on bodies that joints place, apart from the model. */
async function withBodies<T>(use: (bodies: AssemblyBodies) => T): Promise<T> {
	await startKernel();
	const bodies = new AssemblyBodies();
	try {
		return use(bodies);
	} finally {
		bodies.free();
	}
}

/** What the worker does, on this thread. */
const kernel: HeadlessKernel = {
	async buildPart(steps) {
		await startKernel();
		return replay.run(steps.map(encodeModelStep), (part, failure) => {
			const bodies = part.has_part() ? (JSON.parse(part.bodies(undefined)) as BodySummary[]).map((body): DisplayBody => ({ ...body, mesh: readMesh(part, body.id, []) })) : [];
			const records = bodies.map(({ id }) => part.body_record(BigInt(id)));
			const lost = Array.from(part.lost_edges());
			const lostEdges = lost.length ? [{ id: lost[0], missing: lost[1], total: lost[2] }] : [];
			return { bodies, records, failure, lostEdges, blockedFillets: Array.from(part.blocked_fillets()), tabSlots: part.has_part() ? readTabSlots(part, steps) : [], crossSlots: part.has_part() ? readCrossSlots(part, steps) : [] };
		});
	},
	async bodyIds(steps, validate) {
		await startKernel();
		return replay.run(steps.map(encodeModelStep), (part, failure) => {
			if (failure) throw new Error(failure);
			if (validate !== undefined && Array.from(part.blocked_fillets()).includes(validate)) throw new Error('An edge is missing.');
			return Array.from(part.body_ids(), Number);
		});
	},
	async pointSource(source, steps) {
		await startKernel();
		return replay.run(steps.map(encodeModelStep), part => pointSource(part, source));
	},
	async sheetPieces(step, steps) {
		await startKernel();
		return replay.run(steps.map(encodeModelStep), part => sheetPieces(part, step));
	},
	async tabSlotMade(step, steps) {
		await startKernel();
		return replay.run(steps.map(encodeModelStep), part => tabSlotMade(part, step));
	},
	async stepSeams(bodies, steps) {
		await startKernel();
		return replay.run(steps.map(encodeModelStep), part => bodySeams(part, bodies));
	},
	async projectFace(support, steps) {
		await startKernel();
		return replay.run(steps.map(encodeModelStep), part => JSON.parse(part.projection(JSON.stringify(support))) as FaceProjection);
	},
	importStep,
	measureAssembly: (records, placements, picks) => withBodies(bodies => {
		for (const record of records) bodies.add(record);
		return JSON.parse(bodies.measure(JSON.stringify(placements), JSON.stringify(picks))) as MeasureReport;
	}),
	bodySizes: records => withBodies(bodies => records.map(record => {
		const index = bodies.add(record);
		return bodies.is_surface(index) ? { area: bodies.area(index) } : { volume: bodies.volume(index) };
	})),
	exportAssembly: (format, spec) => withBodies(bodies => exportBodies(bodies, format, spec)),
	interference: (records, pairs) => withBodies(bodies => {
		const added = records.map(record => bodies.add(record));
		return pairs.map(({ a, b, poseA, poseB }) => {
			const overlap = bodies.overlap(added[a], new Float64Array(poseA), added[b], new Float64Array(poseB));
			if (!overlap) return null;
			const volume = overlap.volume();
			overlap.free();
			return { volume };
		});
	}),
};

/** Reads a STEP file as the worker does. */
async function importStep(contents: string, flat?: boolean): Promise<ImportedStep> {
	await startKernel();
	return takeStep((flat ? import_step_native : import_step_document)(contents, noop));
}

const sketcher: SketchSolver = headlessSketcher(async () => {
	await initSketcher({ module_or_path: readFileSync('dist/sketcher/kernel/sketcher_wasm_bg.wasm') });
	return sketcherBindings as never;
});

const noop = () => {};

let camReady: Promise<unknown> | undefined;

/** A worker whose work is done on this thread. */
function onThisThread<Question>(start: (answer: (data: unknown) => void) => (question: Question) => void): Worker {
	const worker = { onmessage: null as ((event: MessageEvent) => void) | null, onerror: null, terminate: noop, postMessage: (question: Question) => void (camReady ??= initCam({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') })).then(() => ask(question)) };
	const ask = start(data => worker.onmessage?.({ data } as MessageEvent));
	return worker as unknown as Worker;
}

const cam: CamWorkers = {
	startPaths: () => onThisThread<PathQuestion>(answer => ({ id, jobs, part }) => {
		try {
			answer({ id, paths: jobs.map(job => packedPath(plan_operation(JSON.stringify(job), part))) });
		} catch (error) {
			answer({ id, problem: String(error) });
		}
	}),
	startSimulation: () => onThisThread<SimulationQuestion>(answer => {
		const player = new SimulationPlayer(job => startSimulation(Simulation, job), answer, () => new Promise(resolve => setImmediate(resolve)));
		return question => player.ask(question);
	}),
};

/** A document without a page, on the real kernel. `state` stands in for what a user does around it. */
export function setup(list: Feature[] = [], extra: Partial<Project> = {}) {
	const state = {
		busy: undefined as string | undefined, failOpening: false, beforeApply: noop, answer: async (_question: string): Promise<'save' | 'cancel' | 'discard'> => 'discard',
		get marker() { return document.marker; },
		set marker(marker) { document.marker = marker; },
	};
	const document: HeadlessDocument = new HeadlessDocument({
		kernel, cam, run: 'tab', timeout: 50_000,
		sketcher: { ...sketcher, resolve: (...args) => state.failOpening && document.documents.isOpening ? Promise.reject(new Error('No editor.')) : sketcher.resolve(...args) },
		confirmReplace: question => state.answer(question),
		host: {
			blocked: () => state.busy,
			apply: async next => {
				state.beforeApply();
				return apply(next);
			},
		},
	});
	const { documents, run } = document;
	const { apply, part, partBuild, sizes } = document.host();
	documents.project.features = list;
	Object.assign(documents.project, extra);
	const version = () => document.version;
	const edit = (operations: PartOperation[], options: object = {}, signal?: AbortSignal) =>
		run('editPart', { expectedVersion: version(), label: 'Edit', operations, ...options }, signal) as Promise<Record<string, never>>;
	return { documents, state, run, edit, version, part, partBuild, sizes };
}

export type Setup = ReturnType<typeof setup>;
export const near = (actual: unknown, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(Number(actual) - expected) < tolerance, `${String(actual)} ≠ ${expected}`);

/** The edit fails, and the document, its history and its version stay as they were. */
export async function refused({ documents, version }: Setup, promise: () => Promise<unknown>, code: string, message = /./): Promise<AgentError> {
	const before = JSON.stringify([documents.project, documents.parts, documents.assembly]);
	const [at, labels] = [version(), documents.history.labels];
	let caught: AgentError | undefined;
	await assert.rejects(promise(), (error: AgentError) => {
		caught = error;
		assert.deepEqual([error.code, message.test(error.message)], [code, true], error.message);
		return true;
	});
	assert.equal(JSON.stringify([documents.project, documents.parts, documents.assembly]), before);
	assert.deepEqual([version(), documents.history.labels], [at, labels]);
	return caught!;
}

