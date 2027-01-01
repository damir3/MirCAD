import type { BuildProgress } from './buildProgress';
import type { AssemblyExportFormat, AssemblyExportSpec, BodySize, CrossSlotMade, CurvedMesh, DisplayBody, ExportedModel, FaceProjection, ImportedStep, InterferencePair, InterferenceResult, ModelRequest, ModelResult, ModelStep, PointSource, PointSourceResult, ProjectionSupport, SeamReport, SheetPiece, SheetPieceStep, LostEdges, TabSlotMade, TabSlotStep } from './modelProtocol';
import type { MeasurePick, MeasurePlacement, MeasureReport, PlacedMeasurePick } from './measureProtocol';

type QueryResult = Extract<ModelResult, { type: 'projection' | 'projection-error' | 'body-ids' | 'body-ids-error' | 'point-source' | 'point-source-error' | 'sheet-pieces' | 'sheet-pieces-error' | 'tab-slot-made' | 'tab-slot-made-error' | 'measure' | 'measure-error' | 'curved-mesh' | 'seams' | 'analysis-error' | 'import-step' | 'import-step-error' | 'import-step-progress' | 'query-progress' | 'body-records' | 'body-records-error' | 'part-progress' | 'part-built' | 'build-part-error' | 'interference' | 'interference-error' | 'interference-progress' | 'body-sizes' | 'assembly-exported' }>;

export interface PartBodies {
	bodies: DisplayBody[];
	/** Each body's native record, for checks that need its exact shape; null where it could not be read. */
	records: (Uint8Array | null)[];
	failure?: string;
	blockedFillets?: readonly number[];
	lostEdges?: readonly LostEdges[];
	/** What each Tab & Slot made, by id. */
	tabSlots?: readonly [number, TabSlotMade][];
	crossSlots?: readonly [number, CrossSlotMade][];
}

interface InterferenceQuery {
	resolve(value: InterferenceResult[]): void;
	reject(error: Error): void;
	progress?(done: number): void;
}
export type ModelWorkerEvent = Exclude<ModelResult, QueryResult>;

export class ModelWorkerClient {
	private readonly projections = new Map<number, { resolve(value: FaceProjection): void; reject(error: Error): void }>();
	private readonly pointQueries = new Map<number, { resolve(value: PointSourceResult): void; reject(error: Error): void }>();
	private readonly pieceQueries = new Map<number, { resolve(value: SheetPiece[]): void; reject(error: Error): void }>();
	private readonly tabSlotQueries = new Map<number, { resolve(value: TabSlotMade): void; reject(error: Error): void }>();
	private readonly bodyQueries = new Map<number, { resolve(value: number[]): void; reject(error: Error): void }>();
	private readonly measurements = new Map<number, { resolve(value: MeasureReport): void; reject(error: Error): void }>();
	private readonly curvedMeshes = new Map<number, { resolve(value: CurvedMesh): void; reject(error: Error): void }>();
	private readonly seamQueries = new Map<number, { resolve(value: SeamReport): void; reject(error: Error): void }>();
	private readonly bodyRecordQueries = new Map<number, { resolve(value: Uint8Array[]): void; reject(error: Error): void }>();
	private readonly partBuilds = new Map<number, { resolve(value: PartBodies): void; reject(error: Error): void; progress?: BuildProgress }>();
	private readonly interferenceQueries = new Map<number, InterferenceQuery>();
	private readonly sizeQueries = new Map<number, (sizes: (BodySize | null)[]) => void>();
	private readonly assemblyExports = new Map<number, { resolve(value: ExportedModel): void; reject(error: Error): void }>();
	private readonly imports = new Map<number, { resolve(value: ImportedStep): void; reject(error: Error): void; progress?(percent: number): void }>();

	/** Who hears how much is built for a question about the model on the way, until it is answered. */
	private readonly buildListeners = new Map<number, (built: number) => void>();

	constructor(private readonly worker: Worker, private readonly nextRequest: () => number) {}

	connect(onResult: (data: ModelWorkerEvent) => void, onError: (error: Error) => void): void {
		this.worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
			switch (data.type) {
				case 'import-step-progress':
					this.imports.get(data.request)?.progress?.(data.percent);
					break;
				case 'query-progress':
					this.buildListeners.get(data.request)?.(data.built);
					break;
				case 'import-step':
				case 'import-step-error': {
					const pending = this.imports.get(data.request);
					this.imports.delete(data.request);
					if (data.type === 'import-step') pending?.resolve(data.imported);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'body-records':
				case 'body-records-error': {
					const pending = this.bodyRecordQueries.get(data.request);
					this.bodyRecordQueries.delete(data.request);
					if (data.type === 'body-records') pending?.resolve(data.records);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'part-progress':
					this.partBuilds.get(data.request)?.progress?.(data.stage, data.done, data.total);
					break;
				case 'part-built':
				case 'build-part-error': {
					const pending = this.partBuilds.get(data.request);
					this.partBuilds.delete(data.request);
					if (data.type === 'part-built') pending?.resolve({ bodies: data.bodies, records: data.records, failure: data.failure, blockedFillets: data.blockedFillets, lostEdges: data.lostEdges, tabSlots: data.tabSlots, crossSlots: data.crossSlots });
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'interference-progress':
					this.interferenceQueries.get(data.request)?.progress?.(data.done);
					break;
				case 'interference':
				case 'interference-error': {
					const pending = this.interferenceQueries.get(data.request);
					this.interferenceQueries.delete(data.request);
					if (data.type === 'interference') pending?.resolve(data.results);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'body-sizes':
					this.sizeQueries.get(data.request)?.(data.sizes);
					this.sizeQueries.delete(data.request);
					break;
				case 'assembly-exported': {
					const pending = this.assemblyExports.get(data.request);
					this.assemblyExports.delete(data.request);
					if (data.exported) pending?.resolve(data.exported);
					else pending?.reject(new Error(data.failure ?? 'Export failed.'));
					break;
				}
				case 'measure':
				case 'measure-error': {
					const pending = this.measurements.get(data.request);
					this.measurements.delete(data.request);
					if (data.type === 'measure') pending?.resolve(data.report);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'curved-mesh':
					this.curvedMeshes.get(data.request)?.resolve(data.mesh);
					this.curvedMeshes.delete(data.request);
					break;
				case 'seams':
					this.seamQueries.get(data.request)?.resolve(data.report);
					this.seamQueries.delete(data.request);
					break;
				case 'analysis-error': {
					const pending = this.curvedMeshes.get(data.request) ?? this.seamQueries.get(data.request);
					this.curvedMeshes.delete(data.request);
					this.seamQueries.delete(data.request);
					pending?.reject(new Error(data.message));
					break;
				}
				case 'projection':
				case 'projection-error': {
					const pending = this.projections.get(data.request);
					this.projections.delete(data.request);
					if (data.type === 'projection') pending?.resolve(data.projection);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'point-source':
				case 'point-source-error': {
					const pending = this.pointQueries.get(data.request);
					this.pointQueries.delete(data.request);
					if (data.type === 'point-source') pending?.resolve(data.result);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'sheet-pieces':
				case 'sheet-pieces-error': {
					const pending = this.pieceQueries.get(data.request);
					this.pieceQueries.delete(data.request);
					if (data.type === 'sheet-pieces') pending?.resolve(data.pieces);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'tab-slot-made':
				case 'tab-slot-made-error': {
					const pending = this.tabSlotQueries.get(data.request);
					this.tabSlotQueries.delete(data.request);
					if (data.type === 'tab-slot-made') pending?.resolve(data.made);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'body-ids':
				case 'body-ids-error': {
					const pending = this.bodyQueries.get(data.request);
					this.bodyQueries.delete(data.request);
					if (data.type === 'body-ids') pending?.resolve(data.bodies);
					else pending?.reject(new Error(data.message));
					break;
				}
				default:
					onResult(data);
			}
		};
		this.worker.onerror = () => {
			const error = new Error('The modelling worker could not load.');
			for (const pending of this.projections.values()) pending.reject(error);
			this.projections.clear();
			for (const pending of this.bodyQueries.values()) pending.reject(error);
			this.bodyQueries.clear();
			for (const pending of this.pointQueries.values()) pending.reject(error);
			this.pointQueries.clear();
			for (const pending of this.pieceQueries.values()) pending.reject(error);
			this.pieceQueries.clear();
			for (const pending of this.measurements.values()) pending.reject(error);
			this.measurements.clear();
			for (const pending of this.curvedMeshes.values()) pending.reject(error);
			this.curvedMeshes.clear();
			for (const pending of this.seamQueries.values()) pending.reject(error);
			this.seamQueries.clear();
			for (const pending of this.bodyRecordQueries.values()) pending.reject(error);
			this.bodyRecordQueries.clear();
			for (const pending of this.partBuilds.values()) pending.reject(error);
			this.partBuilds.clear();
			for (const pending of this.assemblyExports.values()) pending.reject(error);
			this.assemblyExports.clear();
			for (const resolve of this.sizeQueries.values()) resolve([]);
			this.sizeQueries.clear();
			for (const pending of this.interferenceQueries.values()) pending.reject(error);
			this.interferenceQueries.clear();
			for (const pending of this.imports.values()) pending.reject(error);
			this.imports.clear();
			onError(error);
		};
	}

	send(message: Exclude<ModelRequest, { type: 'projection' | 'body-ids' | 'point-source' | 'sheet-pieces' | 'tab-slot-made' | 'measure' | 'curved-mesh' | 'seams' | 'step-seams' | 'import-step' | 'body-records' | 'build-part' | 'interference' | 'cancel-interference' }>): void {
		this.worker.postMessage(message);
	}

	/**
	 * A STEP file's bodies; with `flat`, an assembly's too, placed in its world frame. `progress`
	 * gets the percent read each time it rises.
	 */
	importStep(contents: string, flat = false, progress?: (percent: number) => void): Promise<ImportedStep> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.worker.postMessage({ type: 'import-step', request, contents, ...flat ? { flat } : {} } satisfies ModelRequest);
			this.imports.set(request, { resolve, reject, progress });
		});
	}

	/** Native records of bodies in the built model at `revision`. */
	bodyRecords(revision: number, bodies: number[]): Promise<Uint8Array[]> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.bodyRecordQueries.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'body-records', request, revision, bodies } satisfies ModelRequest);
		});
	}

	/** Build a part from its steps, apart from the active part's model. */
	buildPart(steps: ModelStep[], progress?: BuildProgress): Promise<PartBodies> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.partBuilds.set(request, { resolve, reject, progress });
			this.worker.postMessage({ type: 'build-part', request, steps } satisfies ModelRequest);
		});
	}

	/**
	 * Where pairs of placed bodies overlap. `signal` cancels the check between pairs; `progress`
	 * hears how many pairs are done.
	 */
	interference(records: Uint8Array[], pairs: InterferencePair[], options: { signal?: AbortSignal; progress?(done: number): void } = {}): Promise<InterferenceResult[]> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			const { signal, progress } = options;
			if (signal?.aborted) {
				reject(new DOMException('Cancelled', 'AbortError'));
				return;
			}
			const abort = () => {
				if (!this.interferenceQueries.delete(request)) return;
				this.worker.postMessage({ type: 'cancel-interference', request } satisfies ModelRequest);
				reject(new DOMException('Cancelled', 'AbortError'));
			};
			signal?.addEventListener('abort', abort, { once: true });
			this.interferenceQueries.set(request, {
				resolve: value => {
					signal?.removeEventListener('abort', abort);
					resolve(value);
				},
				reject: error => {
					signal?.removeEventListener('abort', abort);
					reject(error);
				},
				progress,
			});
			this.worker.postMessage({ type: 'interference', request, records, pairs } satisfies ModelRequest);
		});
	}

	/** Each solid's volume and each surface's area, null where it could not be measured. */
	bodySizes(records: Uint8Array[]): Promise<(BodySize | null)[]> {
		return new Promise(resolve => {
			const request = this.nextRequest();
			this.sizeQueries.set(request, resolve);
			this.worker.postMessage({ type: 'body-sizes', request, records } satisfies ModelRequest);
		});
	}

	exportAssembly(format: AssemblyExportFormat, spec: AssemblyExportSpec): Promise<ExportedModel> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.assemblyExports.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'assembly-export', request, format, spec } satisfies ModelRequest);
		});
	}

	measure(revision: number, picks: MeasurePick[]): Promise<MeasureReport> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.measurements.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'measure', request, revision, picks } satisfies ModelRequest);
		});
	}

	/** Measure bodies of an assembly where their components stand: `records` the bodies, `placements` where each stands. */
	/** A fine mesh of a body in the built model at `revision`, with its curvatures. */
	curvedMesh(revision: number, body: number): Promise<CurvedMesh> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.curvedMeshes.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'curved-mesh', request, revision, body } satisfies ModelRequest);
		});
	}

	/** How smoothly the faces of bodies in the built model at `revision` meet. */
	seams(revision: number, bodies: number[]): Promise<SeamReport> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.seamQueries.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'seams', request, revision, bodies } satisfies ModelRequest);
		});
	}

	/** As `seams`, of the model that these steps make. */
	stepSeams(bodies: number[], steps: ModelStep[]): Promise<SeamReport> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.seamQueries.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'step-seams', request, bodies, steps } satisfies ModelRequest);
		});
	}

	measureAssembly(records: Uint8Array[], placements: MeasurePlacement[], picks: PlacedMeasurePick[]): Promise<MeasureReport> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.measurements.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'assembly-measure', request, records, placements, picks } satisfies ModelRequest);
		});
	}

	/** Calls `progress`, if given, until the question is answered. */
	private hearing<T>(request: number, progress: ((built: number) => void) | undefined, answer: Promise<T>): Promise<T> {
		if (!progress) return answer;
		this.buildListeners.set(request, progress);
		return answer.finally(() => this.buildListeners.delete(request));
	}

	/** `progress` gets how many operations are built so far, each body of an import as one. So it does in `pointSource` and `bodyIds`. */
	projectFace(support: ProjectionSupport, steps: ModelStep[], progress?: (built: number) => void): Promise<FaceProjection> {
		const request = this.nextRequest();
		return this.hearing(request, progress, new Promise((resolve, reject) => {
			this.worker.postMessage({ type: 'projection', request, support, steps } satisfies ModelRequest);
			this.projections.set(request, { resolve, reject });
		}));
	}

	pointSource(source: PointSource, steps: ModelStep[], progress?: (built: number) => void): Promise<PointSourceResult> {
		const request = this.nextRequest();
		return this.hearing(request, progress, new Promise((resolve, reject) => {
			this.pointQueries.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'point-source', request, source, steps } satisfies ModelRequest);
		}));
	}

	/** The pieces that a Trim after these steps cuts its surface into, or the cells that a Boundary Fill finds. */
	sheetPieces(step: SheetPieceStep, steps: ModelStep[]): Promise<SheetPiece[]> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.pieceQueries.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'sheet-pieces', request, step, steps } satisfies ModelRequest);
		});
	}

	/** What a Tab & Slot after these steps would make. */
	tabSlotMade(step: TabSlotStep, steps: ModelStep[]): Promise<TabSlotMade> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.tabSlotQueries.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'tab-slot-made', request, step, steps } satisfies ModelRequest);
		});
	}

	bodyIds(steps: ModelStep[], validate?: number, progress?: (built: number) => void): Promise<number[]> {
		const request = this.nextRequest();
		return this.hearing(request, progress, new Promise((resolve, reject) => {
			this.worker.postMessage({ type: 'body-ids', request, steps, validate } satisfies ModelRequest);
			this.bodyQueries.set(request, { resolve, reject });
		}));
	}
}
