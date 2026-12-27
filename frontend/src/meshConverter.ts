import type { MeshData } from './meshData';
import { referenceMatrix, type MeshPlacement } from './meshReference';

/** The most triangles that the kernel makes a body of, as in SolidCore's mesh reconstruction. */
export const maxConvertTriangles = 50_000;

export interface ConvertRequest extends MeshData {
	scale: number;
	/** The turn and the move, by columns. */
	placement: Float64Array;
}

export interface ConvertedMesh {
	/** Native records, one for each solid. */
	records: Uint8Array<ArrayBuffer>[];
	/** How many of the solids kept the flat facets of the mesh. */
	faceted: number;
	/** The faces of all the solids. */
	faces: number;
}

export type ConvertResponse = { converted: ConvertedMesh } | { error: string };

/** Makes bodies of meshes. */
export interface MeshConversion {
	/** Undefined when it was cancelled. */
	convert(data: MeshData, placement: MeshPlacement): Promise<ConvertedMesh | undefined>;
	cancel(): void;
}

/**
 * Runs each conversion in a worker with a kernel of its own. One can take many seconds: the model
 * goes on building meanwhile, and ending the worker cancels it.
 */
export class MeshConverter implements MeshConversion {
	private stop: (() => void) | undefined;

	constructor(private readonly start: () => Worker) {}

	convert({ positions, indices }: MeshData, { pose, scale }: MeshPlacement): Promise<ConvertedMesh | undefined> {
		this.cancel();
		const worker = this.start();
		return new Promise<ConvertedMesh | undefined>((resolve, reject) => {
			const stop = () => {
				worker.terminate();
				if (this.stop === stop) this.stop = undefined;
				resolve(undefined);
			};
			this.stop = stop;
			worker.onmessage = ({ data }: MessageEvent<ConvertResponse>) => {
				if ('error' in data) reject(new Error(data.error));
				else resolve(data.converted);
				stop();
			};
			worker.onerror = event => {
				event.preventDefault();
				reject(new Error(event.message || 'The conversion stopped.'));
				stop();
			};
			const placement = Float64Array.from(referenceMatrix({ pose, scale: 1 }).elements);
			worker.postMessage({ positions, indices, scale, placement } satisfies ConvertRequest);
		});
	}

	cancel(): void {
		this.stop?.();
	}
}
