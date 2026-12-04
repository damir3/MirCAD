import type { FaceKey, FaceProjection, ModelRequest, ModelResult, ModelStep } from './modelProtocol';

type QueryResult = Extract<ModelResult, { type: 'projection' | 'projection-error' | 'body-ids' | 'body-ids-error' }>;
export type ModelWorkerEvent = Exclude<ModelResult, QueryResult>;

export class ModelWorkerClient {
	private readonly projections = new Map<number, { resolve(value: FaceProjection): void; reject(error: Error): void }>();
	private readonly bodyQueries = new Map<number, { resolve(value: number[]): void; reject(error: Error): void }>();

	constructor(private readonly worker: Worker, private readonly nextRequest: () => number) {}

	connect(onResult: (data: ModelWorkerEvent) => void, onError: (error: Error) => void): void {
		this.worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
			switch (data.type) {
				case 'projection':
				case 'projection-error': {
					const pending = this.projections.get(data.request);
					this.projections.delete(data.request);
					if (data.type === 'projection') pending?.resolve(data.projection);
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
			onError(error);
		};
	}

	send(message: Exclude<ModelRequest, { type: 'projection' | 'body-ids' }>): void {
		this.worker.postMessage(message);
	}

	projectFace(support: FaceKey, steps: ModelStep[]): Promise<FaceProjection> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.worker.postMessage({ type: 'projection', request, support, steps } satisfies ModelRequest);
			this.projections.set(request, { resolve, reject });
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
