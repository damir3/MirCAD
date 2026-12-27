import { compress, decompress, init } from '@bokuweb/zstd-wasm';
import { decode, encode } from '@msgpack/msgpack';
import { decodeMesh, encodeMesh, meshHash, type MeshData } from './meshData';
import { activeProjectFile, documentMetadata, documentVersion, meshDocumentVersion, readDocumentData, singlePartDocument, usedMeshes, type MircadDocument } from './mircadDocument';
import type { ProjectFile } from './project';

const encoder = new TextEncoder();
const signature = encoder.encode('MIRCADB1');
const bodySignature = encoder.encode('SCBREP05');
// File header: magic and u16 block count. Each block has u8 type, u8 codec,
// then u32 block id, stored size and decoded size. Integers are little-endian.
// A document holds several parts whose feature ids may repeat, so body blocks are numbered
// in order and each imported feature names its block in `recordBlock`. Mesh blocks follow them;
// a reference names its mesh by the SHA-256 hash of the block's decoded bytes.
const headerSize = 10;
const blockHeaderSize = 14;
const projectBlock = 1;
const bodyBlock = 2;
const meshBlock = 3;
const maxBlockSize = 256 * 1024 ** 2;
const maxDocumentSize = 512 * 1024 ** 2;
export const projectFileType = 'application/octet-stream';

let zstd: Promise<void> | undefined;

function initializeCompression(): Promise<void> {
	return zstd ??= init().catch(error => {
		zstd = undefined;
		throw error;
	});
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
	return prefix.every((byte, index) => bytes[index] === byte);
}

// The writer emits standard Zstd frames with a content size and no dictionary.
// Compare that size before the decompressor allocates its output buffer.
function checkFrameSize(bytes: Uint8Array, size: number): void {
	if (bytes.length < 6) throw new Error('Truncated MirCAD compression frame.');
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const descriptor = bytes[4];
	const singleSegment = (descriptor & 32) !== 0;
	const flag = descriptor >>> 6;
	const sizeBytes = flag === 0 ? Number(singleSegment) : 1 << flag;
	const offset = singleSegment ? 5 : 6;
	if (view.getUint32(0, true) !== 0xfd2fb528 || (descriptor & 0x1b) !== 0
		|| !sizeBytes || offset + sizeBytes > bytes.length) {
		throw new Error('Invalid MirCAD compression frame.');
	}
	const declaredSize = sizeBytes === 1 ? bytes[offset]
		: sizeBytes === 2 ? view.getUint16(offset, true) + 256
			: sizeBytes === 4 ? view.getUint32(offset, true)
				: Number(view.getBigUint64(offset, true));
	if (declaredSize !== size) throw new Error('Invalid MirCAD decompressed size.');
}

interface Block {
	type: number;
	id: number;
	size: number;
	data: Uint8Array;
	compressed: boolean;
}

/** Write a single-part project as a document. Its references need their meshes. */
export function writeProjectFile(project: ProjectFile, meshes?: ReadonlyMap<string, MeshData>): Promise<ArrayBuffer> {
	const { nameFromFile: _nameFromFile, ...document } = singlePartDocument(project, undefined, meshes);
	return writeDocumentFile(document);
}

export async function writeDocumentFile(document: MircadDocument): Promise<ArrayBuffer> {
	const records: { type: number; id: number; data: Uint8Array }[] = [];
	const metadata = encode(documentMetadata(document, record => {
		if (!(record instanceof Uint8Array) || !startsWith(record, bodySignature)) {
			throw new Error('Invalid binary imported solid.');
		}
		records.push({ type: bodyBlock, id: records.length + 1, data: record });
		return records.length;
	}), { forceIntegerToFloat: true, ignoreUndefined: true });

	for (const hash of usedMeshes(document.parts)) {
		const mesh = document.meshes?.get(hash);
		if (!mesh) throw new Error('A mesh of the document is missing.');
		records.push({ type: meshBlock, id: records.length + 1, data: encodeMesh(mesh) });
	}

	const rawBlocks = [{ type: projectBlock, id: 0, data: metadata }, ...records];
	if (rawBlocks.length > 0xffff || rawBlocks.some(({ data }) => data.length > maxBlockSize)
		|| rawBlocks.reduce((total, { data }) => total + data.length, 0) > maxDocumentSize) {
		throw new Error('MirCAD document is too large.');
	}
	await initializeCompression();
	const blocks: Block[] = rawBlocks.map(({ type, id, data }) => {
		const packed = compress(data, 3);
		const compressed = packed.length < data.length;
		return { type, id, data: compressed ? packed : data, size: data.length, compressed };
	});
	const total = blocks.reduce((size, block) => size + blockHeaderSize + block.data.length, headerSize);
	if (total > maxDocumentSize) throw new Error('MirCAD document is too large.');
	const bytes = new Uint8Array(total);
	const view = new DataView(bytes.buffer);
	bytes.set(signature);
	view.setUint16(8, blocks.length, true);
	let offset = headerSize;
	for (const { type, id, size, data, compressed } of blocks) {
		view.setUint8(offset, type);
		view.setUint8(offset + 1, Number(compressed));
		view.setUint32(offset + 2, id, true);
		view.setUint32(offset + 6, data.length, true);
		view.setUint32(offset + 10, size, true);
		offset += blockHeaderSize;
		bytes.set(data, offset);
		offset += data.length;
	}
	return bytes.buffer;
}

/** Read a MirCAD file and return its active part as a single project. */
export async function readProjectFile(contents: ArrayBuffer): Promise<ProjectFile> {
	return activeProjectFile(await readDocumentFile(contents));
}

/** Read a MirCAD document: version 6, or 7 when it has meshes. */
export async function readDocumentFile(contents: ArrayBuffer): Promise<MircadDocument> {
	const bytes = new Uint8Array(contents);
	if (!startsWith(bytes, signature)) throw new Error('Unsupported MirCAD file version.');
	if (bytes.length < headerSize || bytes.length > maxDocumentSize) throw new Error('Invalid binary MirCAD file size.');
	const view = new DataView(contents);
	const count = view.getUint16(8, true);
	if (!count) throw new Error('Missing MirCAD document block.');
	const records = new Map<number, Uint8Array>();
	const meshes = new Map<string, MeshData>();
	const meshIds = new Set<number>();
	let offset = headerSize;
	let unpacked = 0;
	let metadata: unknown;
	for (let index = 0; index < count; index++) {
		if (offset + blockHeaderSize > bytes.length) throw new Error('Truncated MirCAD block header.');
		const type = view.getUint8(offset);
		const codec = view.getUint8(offset + 1);
		const id = view.getUint32(offset + 2, true);
		const length = view.getUint32(offset + 6, true);
		const size = view.getUint32(offset + 10, true);
		offset += blockHeaderSize;
		unpacked += size;
		if (codec > 1 || !length || !size || size > maxBlockSize || unpacked > maxDocumentSize
			|| offset + length > bytes.length || (codec ? length >= size : length !== size)) {
			throw new Error('Invalid MirCAD block size or encoding.');
		}
		let data: Uint8Array = bytes.subarray(offset, offset + length);
		offset += length;
		if (codec) {
			checkFrameSize(data, size);
			await initializeCompression();
			data = decompress(data);
			if (data.length !== size) throw new Error('Invalid MirCAD decompressed size.');
		}
		if (index === 0 && type === projectBlock && id === 0) {
			metadata = decode(data, { maxArrayLength: 2_000_000, maxMapLength: 2_000_000, maxBinLength: maxBlockSize });
		} else if (index > 0 && type === bodyBlock && id !== 0 && !records.has(id) && startsWith(data, bodySignature)) {
			records.set(id, codec ? data : data.slice());
		} else if (index > 0 && type === meshBlock && id !== 0 && !meshIds.has(id)) {
			meshIds.add(id);
			meshes.set(await meshHash(data), decodeMesh(data));
		} else {
			throw new Error('Invalid MirCAD block type or identifier.');
		}
	}
	if (offset !== bytes.length) throw new Error('Unexpected bytes at the end of the MirCAD document.');
	if (!metadata || typeof metadata !== 'object' || !('version' in metadata)
		|| (metadata.version !== documentVersion && metadata.version !== meshDocumentVersion)) {
		throw new Error('Unsupported MirCAD file version.');
	}
	return readDocumentData(metadata, records, meshes);
}
