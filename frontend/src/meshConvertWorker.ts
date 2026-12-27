import { convert_mesh } from '../../web/pkg/mircad_kernel.js';
import { loadKernel } from './kernelLoader';
import type { ConvertRequest, ConvertResponse } from './meshConverter';

const scope = self as unknown as DedicatedWorkerGlobalScope;

/** The one conversion that the worker is started for. */
scope.onmessage = async ({ data }: MessageEvent<ConvertRequest>) => {
	const send = (message: ConvertResponse, transfer: Transferable[] = []) => scope.postMessage(message, transfer);
	try {
		await loadKernel();
		const made = convert_mesh(data.positions, data.indices, data.scale, data.placement);
		const converted = { faceted: made.faceted(), faces: made.faces(), records: made.take_records() as Uint8Array<ArrayBuffer>[] };
		send({ converted }, converted.records.map(record => record.buffer));
	} catch (error) {
		// A failure inside the kernel says nothing that helps.
		send({ error: error instanceof WebAssembly.RuntimeError ? 'The modeling kernel failed on this mesh.' : error instanceof Error ? error.message : String(error) });
	}
};
