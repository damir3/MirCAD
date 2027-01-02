import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parentPort } from 'node:worker_threads';

const port = parentPort!;

/** What the workers use of a browser's worker. */
const scope = {
	onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
	postMessage: (message: unknown, transfer: ArrayBuffer[]) => port.postMessage(message, transfer),
};
Object.defineProperty(globalThis, 'self', { value: scope });
port.on('message', data => scope.onmessage?.({ data }));

/** The kernels are files next to this one, which Node's fetch does not read. */
globalThis.fetch = async url => {
	const path = fileURLToPath(String(url instanceof Request ? url.url : url));
	return new Response(await readFile(path), { headers: path.endsWith('.wasm') ? { 'Content-Type': 'application/wasm' } : {} });
};
