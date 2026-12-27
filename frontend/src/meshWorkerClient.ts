import type { MeshOperation, MeshOperations, MeshRequest, MeshResponse, PlacedMesh } from './meshProtocol';

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	progress?(share: number): void;
}

/** Runs the work on meshes in a worker of its own, so that it does not wait for the model to build. */
export class MeshWorkerClient implements MeshOperations {
	private readonly pending = new Map<number, Pending>();
	private worker: Worker | undefined;
	private requests = 0;

	/** The worker starts with the first question: most documents have no meshes. */
	constructor(private readonly start: () => Worker) {}

	private call<Operation extends MeshOperation>(operation: Operation, input: unknown[], transfer: ArrayBuffer[] = [], progress?: Pending['progress']): ReturnType<MeshOperations[Operation]> {
		const worker = this.worker ??= this.connect();
		const request = ++this.requests;
		return new Promise((resolve, reject) => {
			this.pending.set(request, { resolve, reject, progress });
			worker.postMessage({ request, operation, input } satisfies MeshRequest, transfer);
		}) as ReturnType<MeshOperations[Operation]>;
	}

	private connect(): Worker {
		const worker = this.start();
		worker.onmessage = ({ data }: MessageEvent<MeshResponse>) => {
			const pending = this.pending.get(data.request);
			if (!pending) return;
			if ('progress' in data) {
				pending.progress?.(data.progress);
				return;
			}
			this.pending.delete(data.request);
			if ('error' in data) pending.reject(new Error(data.error));
			else pending.resolve(data.result);
		};
		worker.onerror = event => {
			event.preventDefault();
			const error = new Error(event.message || 'The mesh worker stopped.');
			for (const { reject } of this.pending.values()) reject(error);
			this.pending.clear();
		};
		return worker;
	}

	read(bytes: Uint8Array) { return this.call('read', [bytes], [bytes.buffer as ArrayBuffer]); }
	simplify(...input: Parameters<MeshOperations['simplify']>) { return this.call('simplify', input); }
	prepare(...input: Parameters<MeshOperations['prepare']>) { return this.call('prepare', input); }
	section(...input: Parameters<MeshOperations['section']>) { return this.call('section', input); }
	info(...input: Parameters<MeshOperations['info']>) { return this.call('info', input); }
	surfaces(...input: Parameters<MeshOperations['surfaces']>) { return this.call('surfaces', input); }
	surface(...input: Parameters<MeshOperations['surface']>) { return this.call('surface', input); }
	compareBody(surface: Parameters<MeshOperations['compareBody']>[0], meshes: PlacedMesh[], progress?: Pending['progress']) {
		return this.call('compareBody', [surface, meshes], [], progress);
	}
	compareMesh(mesh: PlacedMesh, bodies: Parameters<MeshOperations['compareMesh']>[1], progress?: Pending['progress']) {
		return this.call('compareMesh', [mesh, bodies], [], progress);
	}
	keep(...input: Parameters<MeshOperations['keep']>) { return this.worker ? this.call('keep', input) : Promise.resolve(); }
}
