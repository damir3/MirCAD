import type {
	AssemblyExportFormat, AssemblyExportSpec, DisplayBody, FaceProjection, ImportedStep, InterferencePair, InterferenceResult, ModelRequest, ModelResult, ModelStep, PointSource, PointSourceResult, ProjectionSupport,
} from './modelProtocol';
import type { MeasurePick, MeasurePlacement, MeasureReport, PlacedMeasurePick } from './measureProtocol';

type QueryResult = Extract<ModelResult, { type: 'projection' | 'projection-error' | 'body-ids' | 'body-ids-error' | 'point-source' | 'point-source-error' | 'measure' | 'measure-error' | 'import-step' | 'import-step-error' | 'import-step-progress' | 'encoded-import-records' | 'encode-import-records-error' | 'body-records' | 'body-records-error' | 'part-built' | 'build-part-error' | 'interference' | 'interference-error' | 'interference-progress' | 'assembly-volumes' | 'assembly-exported' }>;

export interface PartBodies {
	bodies: DisplayBody[];
	/** Each body's native record, for checks that need its exact shape; null where it could not be read. */
	records: (Uint8Array | null)[];
	failure?: string;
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
	private readonly bodyQueries = new Map<number, { resolve(value: number[]): void; reject(error: Error): void }>();
	private readonly measurements = new Map<number, { resolve(value: MeasureReport): void; reject(error: Error): void }>();
	private readonly bodyRecordQueries = new Map<number, { resolve(value: Uint8Array[]): void; reject(error: Error): void }>();
	private readonly partBuilds = new Map<number, { resolve(value: PartBodies): void; reject(error: Error): void }>();
	private readonly interferenceQueries = new Map<number, InterferenceQuery>();
	private readonly volumeQueries = new Map<number, (volumes: (number | null)[]) => void>();
	private readonly assemblyExports = new Map<number, { resolve(value: string | ArrayBuffer): void; reject(error: Error): void }>();
	private readonly imports = new Map<number, { resolve(value: ImportedStep): void; reject(error: Error): void; progress?(percent: number): void }>();
	private readonly encodings = new Map<number, { resolve(value: Uint8Array[]): void; reject(error: Error): void }>();

	constructor(private readonly worker: Worker, private readonly nextRequest: () => number) {}

	connect(onResult: (data: ModelWorkerEvent) => void, onError: (error: Error) => void): void {
		this.worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
			switch (data.type) {
				case 'encoded-import-records':
				case 'encode-import-records-error': {
					const pending = this.encodings.get(data.request);
					this.encodings.delete(data.request);
					if (data.type === 'encoded-import-records') pending?.resolve(data.records);
					else pending?.reject(new Error(data.message));
					break;
				}
				case 'import-step-progress':
					this.imports.get(data.request)?.progress?.(data.percent);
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
				case 'part-built':
				case 'build-part-error': {
					const pending = this.partBuilds.get(data.request);
					this.partBuilds.delete(data.request);
					if (data.type === 'part-built') pending?.resolve({ bodies: data.bodies, records: data.records, failure: data.failure });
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
				case 'assembly-volumes':
					this.volumeQueries.get(data.request)?.(data.volumes);
					this.volumeQueries.delete(data.request);
					break;
				case 'assembly-exported': {
					const pending = this.assemblyExports.get(data.request);
					this.assemblyExports.delete(data.request);
					if (data.contents !== undefined) pending?.resolve(data.contents);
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
			for (const pending of this.measurements.values()) pending.reject(error);
			this.measurements.clear();
			for (const pending of this.bodyRecordQueries.values()) pending.reject(error);
			this.bodyRecordQueries.clear();
			for (const pending of this.partBuilds.values()) pending.reject(error);
			this.partBuilds.clear();
			for (const pending of this.assemblyExports.values()) pending.reject(error);
			this.assemblyExports.clear();
			for (const resolve of this.volumeQueries.values()) resolve([]);
			this.volumeQueries.clear();
			for (const pending of this.interferenceQueries.values()) pending.reject(error);
			this.interferenceQueries.clear();
			for (const pending of this.imports.values()) pending.reject(error);
			this.imports.clear();
			for (const pending of this.encodings.values()) pending.reject(error);
			this.encodings.clear();
			onError(error);
		};
	}

	send(message: Exclude<ModelRequest, { type: 'projection' | 'body-ids' | 'point-source' | 'measure' | 'import-step' | 'encode-import-records' | 'body-records' | 'build-part' | 'interference' | 'cancel-interference' }>): void {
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

	encodeImportRecords(records: string[]): Promise<Uint8Array[]> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.worker.postMessage({ type: 'encode-import-records', request, records } satisfies ModelRequest);
			this.encodings.set(request, { resolve, reject });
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
	buildPart(steps: ModelStep[]): Promise<PartBodies> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.partBuilds.set(request, { resolve, reject });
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

	/** Each body's volume in mm³, null where it could not be measured. */
	assemblyVolumes(records: Uint8Array[]): Promise<(number | null)[]> {
		return new Promise(resolve => {
			const request = this.nextRequest();
			this.volumeQueries.set(request, resolve);
			this.worker.postMessage({ type: 'assembly-volumes', request, records } satisfies ModelRequest);
		});
	}

	exportAssembly(format: AssemblyExportFormat, spec: AssemblyExportSpec): Promise<string | ArrayBuffer> {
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
	measureAssembly(records: Uint8Array[], placements: MeasurePlacement[], picks: PlacedMeasurePick[]): Promise<MeasureReport> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.measurements.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'assembly-measure', request, records, placements, picks } satisfies ModelRequest);
		});
	}

	projectFace(support: ProjectionSupport, steps: ModelStep[]): Promise<FaceProjection> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.worker.postMessage({ type: 'projection', request, support, steps } satisfies ModelRequest);
			this.projections.set(request, { resolve, reject });
		});
	}

	pointSource(source: PointSource, steps: ModelStep[]): Promise<PointSourceResult> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.pointQueries.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'point-source', request, source, steps } satisfies ModelRequest);
		});
	}

	bodyIds(steps: ModelStep[], validate?: number): Promise<number[]> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.worker.postMessage({ type: 'body-ids', request, steps, validate } satisfies ModelRequest);
			this.bodyQueries.set(request, { resolve, reject });
		});
	}
}
