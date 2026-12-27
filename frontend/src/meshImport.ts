import { unzipSync } from 'fflate';
import { maxMeshTriangles, type MeshData } from './meshData';

/** A mesh read from a file. */
export interface ImportedMesh {
	/** Its name in the file, which only 3MF gives. */
	name?: string;
	data: MeshData;
}

export interface ImportedMeshFile {
	format: 'stl' | '3mf';
	/** The meshes, in millimeters for a 3MF file and in unknown units for an STL file. */
	meshes: ImportedMesh[];
}

export const maxMeshFileSize = 256 * 1024 ** 2;
const maxUnpackedSize = 512 * 1024 ** 2;

export function isMeshFile(name: string): boolean {
	return /\.(stl|3mf)$/i.test(name);
}

/** Read an STL or 3MF file. The contents say which one it is. */
export function readMeshFile(bytes: Uint8Array): ImportedMeshFile {
	if (bytes.length > maxMeshFileSize) throw new Error('The mesh file is larger than 256 MB.');
	if (!bytes.length) throw new Error('The mesh file is empty.');
	// A 3MF file is a ZIP archive.
	const file: ImportedMeshFile = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4
		? { format: '3mf', meshes: read3mf(bytes) }
		: { format: 'stl', meshes: [{ data: weld(readStl(bytes)) }] };
	const meshes = file.meshes.filter(({ data }) => data.indices.length > 0);
	if (!meshes.length) throw new Error(file.format === '3mf' ? 'The 3MF file has no triangles: it may hold only a project or sliced layers.' : 'The STL file has no triangles.');
	return { ...file, meshes };
}

function checkTriangles(count: number): void {
	if (count > maxMeshTriangles) throw new Error(`The mesh has more than ${maxMeshTriangles / 1e6} million triangles. Simplify it first.`);
}

/** The corners of an STL file's triangles, nine numbers a triangle. */
function readStl(bytes: Uint8Array): Float32Array {
	const text = new TextDecoder('latin1');
	const textual = /^\s*solid/i.test(text.decode(bytes.subarray(0, 512)));
	if (bytes.length >= 84) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const count = view.getUint32(80, true);
		const size = 84 + 50 * count;
		// Some programs start a binary file with "solid" too, so its size decides.
		if (size === bytes.length || (!textual && count > 0 && size < bytes.length)) {
			checkTriangles(count);
			const corners = new Float32Array(count * 9);
			for (let triangle = 0, at = 0; triangle < count; triangle++) {
				const start = 84 + 50 * triangle + 12;
				for (let index = 0; index < 9; index++) corners[at++] = view.getFloat32(start + 4 * index, true);
			}
			return checkCorners(corners, 'STL');
		}
		if (!textual && count > 0 && count <= maxMeshTriangles) throw new Error('The STL file is cut off.');
	}
	if (!textual) throw new Error('This is not an STL or 3MF file.');
	const corners: number[] = [];
	const vertex = /\bvertex\s+(\S+)\s+(\S+)\s+(\S+)/gi;
	const contents = text.decode(bytes);
	for (let match = vertex.exec(contents); match; match = vertex.exec(contents)) {
		corners.push(Number(match[1]), Number(match[2]), Number(match[3]));
		if (corners.length > maxMeshTriangles * 9) checkTriangles(corners.length / 9);
	}
	const facets = contents.match(/\bouter\s+loop\b/gi)?.length ?? 0;
	if (corners.length % 9 || corners.length / 9 !== facets) throw new Error('The STL file is cut off or damaged.');
	return checkCorners(Float32Array.from(corners), 'STL');
}

function checkCorners(corners: Float32Array, format: string): Float32Array {
	if (!corners.every(Number.isFinite)) throw new Error(`The ${format} file has invalid coordinates.`);
	return corners;
}

type Transform = readonly number[];
const identity: Transform = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

/** `first`, then `second`: 3MF multiplies row vectors. */
function chain(first: Transform, second: Transform): Transform {
	const result: number[] = [];
	for (let row = 0; row < 4; row++) for (let column = 0; column < 3; column++) {
		result.push(first[row * 3] * second[column] + first[row * 3 + 1] * second[3 + column] + first[row * 3 + 2] * second[6 + column]
			+ (row === 3 ? second[9 + column] : 0));
	}
	return result;
}

const millimeters: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

interface ObjectUse {
	id: string;
	path?: string;
	transform: Transform;
}

interface ModelObject {
	type: string;
	name?: string;
	vertices: number[];
	triangles: number[];
	components: ObjectUse[];
}

interface ModelPart {
	unit: string;
	objects: Map<string, ModelObject>;
	items: ObjectUse[];
}

const entities: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: '\'' };

/** The attributes of a tag by their local names. */
function attributes(source: string): Record<string, string | undefined> {
	const result: Record<string, string> = {};
	const attribute = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
	for (let match = attribute.exec(source); match; match = attribute.exec(source)) {
		result[match[1].slice(match[1].indexOf(':') + 1)] = match[2] ?? match[3];
	}
	return result;
}

const unescape = (value: string) => value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, name) => {
	const code = hex ? parseInt(hex, 16) : decimal ? Number(decimal) : undefined;
	return code === undefined ? entities[name] ?? whole : code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

function readTransform(value: string | undefined): Transform {
	if (value === undefined) return identity;
	const transform = value.trim().split(/\s+/).map(Number);
	if (transform.length !== 12 || !transform.every(Number.isFinite)) throw new Error('The 3MF file has an invalid transform.');
	return transform;
}

/**
 * Read one model part of a 3MF archive. Workers have no XML parser, and the format needs little
 * of one. Elements are known by their local names, as files declare various namespaces.
 */
function readModelPart(source: string): ModelPart {
	const text = source.includes('<!--') ? source.replace(/<!--[\s\S]*?-->/g, '') : source;
	const objects = new Map<string, ModelObject>();
	const items: ObjectUse[] = [];
	let unit = 'millimeter';
	let current: ModelObject | undefined;
	const use = (tag: string): ObjectUse => {
		const { objectid, path, transform } = attributes(tag);
		if (objectid === undefined) throw new Error('The 3MF file refers to no object.');
		return { id: objectid, ...(path === undefined ? {} : { path }), transform: readTransform(transform) };
	};
	const element = /<(\/?)([\w:.-]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
	for (let match = element.exec(text); match; match = element.exec(text)) {
		const [, closing, qualified, tag] = match;
		const name = qualified.slice(qualified.indexOf(':') + 1);
		if (closing) {
			if (name === 'object') current = undefined;
			continue;
		}
		switch (name) {
			case 'model':
				unit = attributes(tag).unit ?? unit;
				break;
			case 'object': {
				const { id, type = 'model', name } = attributes(tag);
				if (id === undefined || objects.has(id)) throw new Error('The 3MF file has an invalid object.');
				const object: ModelObject = { type, name: name && unescape(name).trim(), vertices: [], triangles: [], components: [] };
				objects.set(id, object);
				current = tag.endsWith('/') ? undefined : object;
				break;
			}
			case 'vertex': {
				const { x, y, z } = attributes(tag);
				current?.vertices.push(Number(x), Number(y), Number(z));
				break;
			}
			case 'triangle': {
				const { v1, v2, v3 } = attributes(tag);
				current?.triangles.push(Number(v1), Number(v2), Number(v3));
				break;
			}
			case 'component':
				current?.components.push(use(tag));
				break;
			case 'item':
				items.push(use(tag));
				break;
		}
	}
	return { unit, objects, items };
}

const partPath = (path: string) => `/${path.replace(/^\/+/, '')}`.toLowerCase();

/** The meshes of a 3MF archive, one for each item placed on its build plate. */
function read3mf(bytes: Uint8Array): ImportedMesh[] {
	let unpacked = 0;
	let archive: ReturnType<typeof unzipSync>;
	try {
		archive = unzipSync(bytes, {
			filter: ({ name, originalSize }) => {
				if (!/\.(model|rels)$/i.test(name)) return false;
				unpacked += originalSize;
				return unpacked <= maxUnpackedSize;
			},
		});
	} catch {
		throw new Error('The 3MF file is damaged.');
	}
	if (unpacked > maxUnpackedSize) throw new Error('The 3MF file is too large to unpack.');
	const files = new Map(Object.entries(archive).map(([name, contents]) => [partPath(name), contents]));
	const decoder = new TextDecoder();
	let root = '/3d/3dmodel.model';
	const relationships = files.get('/_rels/.rels');
	for (const [, tag] of relationships ? decoder.decode(relationships).matchAll(/<(?:[\w.-]+:)?Relationship\b([^>]*)>/g) : []) {
		const { Type, Target } = attributes(tag);
		if (Type?.endsWith('/3dmodel') && Target) root = partPath(unescape(Target));
	}
	const parts = new Map<string, ModelPart>();
	const part = (path: string): ModelPart => {
		const known = parts.get(path);
		if (known) return known;
		const contents = files.get(path);
		if (!contents) throw new Error('The 3MF file has no model in it.');
		const read = readModelPart(decoder.decode(contents));
		parts.set(path, read);
		return read;
	};
	const main = part(root);
	const scale = millimeters[main.unit];
	if (!scale) throw new Error('The 3MF file uses an unknown unit.');

	function append(path: string, use: ObjectUse, outer: Transform, corners: number[], depth: number): void {
		if (depth > 32) throw new Error('The 3MF file nests its objects too deeply.');
		const at = use.path === undefined ? path : partPath(use.path);
		const object = part(at).objects.get(use.id);
		if (!object) throw new Error('The 3MF file refers to a missing object.');
		// Supports and the like are not part of the model.
		if (object.type !== 'model') return;
		const m = chain(use.transform, outer);
		// A mirrored object keeps its outside outside.
		const mirrored = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]) < 0;
		const { vertices, triangles } = object;
		checkTriangles((corners.length + triangles.length * 3) / 9);
		for (let index = 0; index < triangles.length; index++) {
			const corner = index % 3;
			const start = triangles[mirrored && corner ? index - corner + 3 - corner : index] * 3;
			if (!(start >= 0 && start + 2 < vertices.length)) throw new Error('The 3MF file has an invalid triangle.');
			const x = vertices[start], y = vertices[start + 1], z = vertices[start + 2];
			corners.push(
				(x * m[0] + y * m[3] + z * m[6] + m[9]) * scale,
				(x * m[1] + y * m[4] + z * m[7] + m[10]) * scale,
				(x * m[2] + y * m[5] + z * m[8] + m[11]) * scale,
			);
		}
		for (const component of object.components) append(at, component, m, corners, depth + 1);
	}

	let total = 0;
	return main.items.map(item => {
		const corners: number[] = [];
		append(root, item, identity, corners, 0);
		total += corners.length / 9;
		checkTriangles(total);
		const name = part(item.path === undefined ? root : partPath(item.path)).objects.get(item.id)?.name;
		return { ...(name ? { name } : {}), data: weld(checkCorners(Float32Array.from(corners), '3MF')) };
	});
}

/** Give triangles that touch the same vertices, and leave out those that have shrunk to a line or point. */
export function weld(corners: Float32Array): MeshData {
	const count = corners.length / 3;
	// Minus zero and zero are the same place.
	for (let index = 0; index < corners.length; index++) if (corners[index] === 0) corners[index] = 0;
	const bits = new Uint32Array(corners.buffer, corners.byteOffset, corners.length);
	let capacity = 1;
	while (capacity < count * 2) capacity *= 2;
	const table = new Int32Array(capacity).fill(-1);
	const sources = new Uint32Array(count);
	const indices = new Uint32Array(count);
	let used = 0, kept = 0;
	const find = (corner: number): number => {
		const a = bits[corner * 3], b = bits[corner * 3 + 1], c = bits[corner * 3 + 2];
		let slot = Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791);
		slot = (slot ^ slot >>> 15) & capacity - 1;
		for (; ; slot = slot + 1 & capacity - 1) {
			const vertex = table[slot];
			if (vertex < 0) {
				table[slot] = used;
				sources[used] = corner;
				return used++;
			}
			const source = sources[vertex] * 3;
			if (bits[source] === a && bits[source + 1] === b && bits[source + 2] === c) return vertex;
		}
	};
	for (let corner = 0; corner < count; corner += 3) {
		const a = find(corner), b = find(corner + 1), c = find(corner + 2);
		if (a === b || b === c || a === c) continue;
		indices[kept++] = a;
		indices[kept++] = b;
		indices[kept++] = c;
	}
	const positions = new Float32Array(used * 3);
	for (let vertex = 0; vertex < used; vertex++) {
		const source = sources[vertex] * 3;
		positions[vertex * 3] = corners[source];
		positions[vertex * 3 + 1] = corners[source + 1];
		positions[vertex * 3 + 2] = corners[source + 2];
	}
	return { positions, indices: indices.slice(0, kept) };
}
