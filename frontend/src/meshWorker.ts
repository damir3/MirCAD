import { createMeshOperations } from './meshOperations';
import type { Deviations } from './meshCompare';
import type { MeshRequest, MeshResponse, ReadMesh, ReadMeshes } from './meshProtocol';
import { preparedBuffers, type PreparedMesh } from './meshShape';

const operations = createMeshOperations() as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>;
const post = (message: MeshResponse, transfer: ArrayBuffer[] = []) => self.postMessage(message, { transfer });

self.onmessage = async ({ data: { request, operation, input } }: MessageEvent<MeshRequest>) => {
	try {
		const result = await operations[operation](...input, (progress: number) => post({ request, progress }));
		// The meshes themselves are copied: this worker goes on using them.
		const transfer = operation === 'prepare' ? preparedBuffers(result as PreparedMesh)
			: operation === 'simplify' ? preparedBuffers((result as ReadMesh).prepared)
			: operation === 'read' ? (result as ReadMeshes).meshes.flatMap(({ prepared }) => preparedBuffers(prepared))
				: operation === 'compareBody' || operation === 'compareMesh' ? [...new Set(Object.values(result as Deviations).map(array => (array as Float32Array).buffer as ArrayBuffer))] : [];
		post({ request, result }, transfer);
	} catch (error) {
		post({ request, error: error instanceof Error ? error.message : String(error) });
	}
};
