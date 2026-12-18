import { compress, decompress, init } from '@bokuweb/zstd-wasm';
import { decode, encode } from '@msgpack/msgpack';
import { activeProjectFile, documentMetadata, readDocumentData, singlePartDocument, type MircadDocument, type MircadDocumentFile } from './mircadDocument';
import type { ProjectParameter } from './parameters';
import { readProject, readProjectData, type ProjectFile } from './project';

const encoder = new TextEncoder();
const signature = encoder.encode('MIRCADB1');
const bodySignature = encoder.encode('SCBREP05');
// File header: magic and u16 block count. Each block has u8 type, u8 codec,
// then u32 block id, stored size and decoded size. Integers are little-endian.
// Version 5 metadata names a body block by its imported feature's id. From version 6 a
// document holds several parts whose feature ids may repeat, so body blocks are numbered
// in order and each imported feature names its block in `recordBlock`.
const headerSize = 10;
const blockHeaderSize = 14;
const projectBlock = 1;
const bodyBlock = 2;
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

/** Write a single-part project as a version 6 document. */
export function writeProjectFile(project: ProjectFile): Promise<ArrayBuffer> {
	const { legacy: _legacy, ...document } = singlePartDocument(project);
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

/** Read any MirCAD file and return its active part as a single project. */
export async function readProjectFile(
	contents: ArrayBuffer,
	encodeLegacyRecords: (records: string[]) => Promise<Uint8Array[]>,
	parameters: ProjectParameter[] = [],
): Promise<ProjectFile> {
	return activeProjectFile(await readDocumentFile(contents, encodeLegacyRecords, parameters));
}

/**
 * Read a MirCAD file. Files before version 6 hold one part and come back as a document with
 * that part; `parameters` fill in for files from before parameters were saved.
 */
export async function readDocumentFile(
	contents: ArrayBuffer,
	encodeLegacyRecords: (records: string[]) => Promise<Uint8Array[]>,
	parameters: ProjectParameter[] = [],
): Promise<MircadDocumentFile> {
	const bytes = new Uint8Array(contents);
	if (!startsWith(bytes, signature.subarray(0, 7))) {
		const project = readProject(new TextDecoder('utf-8', { fatal: true }).decode(bytes), parameters);
		const imports = project.features.flatMap(feature => feature.kind === 'step_import' && typeof feature.records[0] === 'string'
			? [{ feature, record: feature.records[0] }] : []);
		if (imports.length) {
			const converted = await encodeLegacyRecords(imports.map(({ record }) => record));
			if (converted.length !== imports.length || converted.some(record => !startsWith(record, bodySignature))) {
				throw new Error('Could not encode imported STEP solids.');
			}
			imports.forEach(({ feature }, index) => { feature.records = [converted[index]]; });
		}
		return singlePartDocument(project);
	}
	if (!startsWith(bytes, signature)) throw new Error('Unsupported binary MirCAD file version.');
	if (bytes.length < headerSize || bytes.length > maxDocumentSize) throw new Error('Invalid binary MirCAD file size.');
	const view = new DataView(contents);
	const count = view.getUint16(8, true);
	if (!count) throw new Error('Missing MirCAD document block.');
	const records = new Map<number, Uint8Array>();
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
		} else {
			throw new Error('Invalid MirCAD block type or identifier.');
		}
	}
	if (offset !== bytes.length) throw new Error('Unexpected bytes at the end of the MirCAD document.');
	if (metadata && typeof metadata === 'object' && 'version' in metadata && metadata.version === 6) {
		return readDocumentData(metadata, records);
	}
	if (!metadata || typeof metadata !== 'object' || !('version' in metadata) || metadata.version !== 5
		|| !('features' in metadata) || !Array.isArray(metadata.features)) {
		throw new Error('Invalid binary MirCAD project metadata.');
	}
	for (const feature of metadata.features as unknown[]) {
		if (!feature || typeof feature !== 'object' || !('kind' in feature) || feature.kind !== 'step_import') continue;
		if (!('id' in feature) || typeof feature.id !== 'number') throw new Error('Invalid imported STEP solid identifier.');
		const record = records.get(feature.id);
		if (!record || Object.hasOwn(feature, 'record')) throw new Error('Missing or invalid imported STEP solid.');
		Object.assign(feature, { record });
		records.delete(feature.id);
	}
	if (records.size) {
		throw new Error('Unexpected imported STEP solid in the MirCAD document.');
	}
	return singlePartDocument(readProjectData(metadata, parameters));
}
