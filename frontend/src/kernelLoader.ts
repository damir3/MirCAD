import { gunzipSync } from 'three/addons/libs/fflate.module.js';
import initKernel from '../../web/pkg/mircad_kernel.js';
import kernelUrl from '../../web/pkg/mircad_kernel_bg.wasm.gz?url';

/** Loads the modeling kernel into the worker that calls this. */
export async function loadKernel(): ReturnType<typeof initKernel> {
	const response = await fetch(kernelUrl);
	if (!response.ok) throw new Error(`Could not load the modeling kernel (${response.status}).`);
	if (response.headers.get('Content-Type') === 'application/wasm' && response.headers.get('Content-Encoding') === 'gzip') {
		return initKernel({ module_or_path: response });
	}
	if (response.body && typeof DecompressionStream === 'function') {
		const wasm = response.body.pipeThrough(new DecompressionStream('gzip'));
		return initKernel({ module_or_path: new Response(wasm, { headers: { 'Content-Type': 'application/wasm' } }) });
	}
	return initKernel({ module_or_path: gunzipSync(new Uint8Array(await response.arrayBuffer())) });
}
