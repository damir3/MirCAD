import type { FaceKey, FaceProjection, ModelRequest, ModelResult, ModelStep, PointSource, PointSourceResult } from './modelProtocol';
import type { MeasurePick, MeasureReport } from './measureProtocol';

type QueryResult = Extract<ModelResult, { type: 'projection' | 'projection-error' | 'body-ids' | 'body-ids-error' | 'point-source' | 'point-source-error' | 'measure' | 'measure-error' }>;
export type ModelWorkerEvent = Exclude<ModelResult, QueryResult>;

export class ModelWorkerClient {
	private readonly projections = new Map<number, { resolve(value: FaceProjection): void; reject(error: Error): void }>();
	private readonly pointQueries = new Map<number, { resolve(value: PointSourceResult): void; reject(error: Error): void }>();
	private readonly bodyQueries = new Map<number, { resolve(value: number[]): void; reject(error: Error): void }>();
	private readonly measurements = new Map<number, { resolve(value: MeasureReport): void; reject(error: Error): void }>();

	constructor(private readonly worker: Worker, private readonly nextRequest: () => number) {}

	connect(onResult: (data: ModelWorkerEvent) => void, onError: (error: Error) => void): void {
		this.worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
			switch (data.type) {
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
			onError(error);
		};
	}

	send(message: Exclude<ModelRequest, { type: 'projection' | 'body-ids' | 'point-source' | 'measure' }>): void {
		this.worker.postMessage(message);
	}

	measure(revision: number, picks: MeasurePick[]): Promise<MeasureReport> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.measurements.set(request, { resolve, reject });
			this.worker.postMessage({ type: 'measure', request, revision, picks } satisfies ModelRequest);
		});
	}

	projectFace(support: FaceKey, steps: ModelStep[]): Promise<FaceProjection> {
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
