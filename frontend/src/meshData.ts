/** Triangles of an STL or 3MF file. Every vertex is there once, so triangles that touch share it. */
export interface MeshData {
	/** Three coordinates a vertex, in the units of the file. */
	readonly positions: Float32Array;
	/** Three vertices a triangle, counterclockwise from outside. */
	readonly indices: Uint32Array;
}

export const maxMeshTriangles = 5_000_000;

const signature = new TextEncoder().encode('MIRMESH1');
const headerSize = signature.length + 8;

/** Bytes of the same weight together, which compress better than whole numbers do. */
function split(words: Uint32Array, target: Uint8Array): void {
	const count = words.length;
	for (let index = 0; index < count; index++) {
		const word = words[index];
		target[index] = word;
		target[count + index] = word >>> 8;
		target[2 * count + index] = word >>> 16;
		target[3 * count + index] = word >>> 24;
	}
}

function join(bytes: Uint8Array): Uint32Array {
	const count = bytes.length / 4;
	const words = new Uint32Array(count);
	for (let index = 0; index < count; index++) {
		words[index] = bytes[index] | bytes[count + index] << 8 | bytes[2 * count + index] << 16 | bytes[3 * count + index] << 24;
	}
	return words;
}

/** The mesh as a document stores it. The same mesh always gives the same bytes. */
export function encodeMesh({ positions, indices }: MeshData): Uint8Array {
	const bytes = new Uint8Array(headerSize + positions.byteLength + indices.byteLength);
	const view = new DataView(bytes.buffer);
	bytes.set(signature);
	view.setUint32(signature.length, positions.length / 3, true);
	view.setUint32(signature.length + 4, indices.length / 3, true);
	split(new Uint32Array(positions.buffer, positions.byteOffset, positions.length), bytes.subarray(headerSize, headerSize + positions.byteLength));
	// A triangle mostly uses vertices close to those of the one before it.
	const steps = new Uint32Array(indices.length);
	for (let index = 0, previous = 0; index < indices.length; index++) {
		const step = indices[index] - previous | 0;
		steps[index] = step << 1 ^ step >> 31;
		previous = indices[index];
	}
	split(steps, bytes.subarray(headerSize + positions.byteLength));
	return bytes;
}

export function decodeMesh(bytes: Uint8Array): MeshData {
	if (bytes.length < headerSize || !signature.every((byte, index) => bytes[index] === byte)) throw new Error('Invalid mesh in the MirCAD document.');
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const vertices = view.getUint32(signature.length, true), triangles = view.getUint32(signature.length + 4, true);
	if (!vertices || !triangles || triangles > maxMeshTriangles || bytes.length !== headerSize + 12 * vertices + 12 * triangles) {
		throw new Error('Invalid mesh in the MirCAD document.');
	}
	const positions = new Float32Array(join(bytes.subarray(headerSize, headerSize + 12 * vertices)).buffer);
	const indices = join(bytes.subarray(headerSize + 12 * vertices));
	for (let index = 0, previous = 0; index < indices.length; index++) {
		const step = indices[index];
		previous = previous + (step >>> 1 ^ -(step & 1)) >>> 0;
		if (previous >= vertices) throw new Error('Invalid mesh in the MirCAD document.');
		indices[index] = previous;
	}
	if (!positions.every(Number.isFinite)) throw new Error('Invalid mesh in the MirCAD document.');
	return { positions, indices };
}

/** The name of a stored mesh: the SHA-256 hash of its bytes. */
export async function meshHash(encoded: Uint8Array): Promise<string> {
	if (!globalThis.crypto?.subtle) throw new Error('Meshes need a secure connection: open MirCAD over HTTPS or on this computer.');
	const digest = await crypto.subtle.digest('SHA-256', encoded as Uint8Array<ArrayBuffer>);
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const isMeshHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
