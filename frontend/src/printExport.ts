import { strToU8, zipSync } from 'three/addons/libs/fflate.module.js';
import type { AssemblyExportSpec } from './modelProtocol';

export interface PrintableBody {
	name: string;
	positions: Float64Array;
	indices: Uint32Array;
}

export function exportStl(bodies: readonly PrintableBody[]): ArrayBuffer {
	const triangleCount = bodies.reduce((count, body) => count + body.indices.length / 3, 0);
	if (triangleCount > 0xffffffff) throw new Error('Too many triangles for STL.');
	const buffer = new ArrayBuffer(84 + 50 * triangleCount);
	const header = new TextEncoder().encode('MirCAD STL (coordinates in mm)');
	new Uint8Array(buffer, 0, header.length).set(header);
	const data = new DataView(buffer);
	data.setUint32(80, triangleCount, true);
	let offset = 84;
	for (const { positions, indices } of bodies) {
		// Compute the normal from the same single-precision coordinates stored in the file.
		const vertices = new Float32Array(positions);
		for (let i = 0; i < indices.length; i += 3, offset += 50) {
			const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
			const ux = vertices[b] - vertices[a], uy = vertices[b + 1] - vertices[a + 1], uz = vertices[b + 2] - vertices[a + 2];
			const vx = vertices[c] - vertices[a], vy = vertices[c + 1] - vertices[a + 1], vz = vertices[c + 2] - vertices[a + 2];
			const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
			const length = Math.hypot(nx, ny, nz);
			if (!Number.isFinite(length) || length === 0) throw new Error('A triangle is too small or out of range for STL coordinates.');
			data.setFloat32(offset, nx / length, true);
			data.setFloat32(offset + 4, ny / length, true);
			data.setFloat32(offset + 8, nz / length, true);
			for (let vertex = 0; vertex < 3; vertex++) {
				for (let axis = 0; axis < 3; axis++) {
					data.setFloat32(offset + 12 + vertex * 12 + axis * 4, vertices[indices[i + vertex] * 3 + axis], true);
				}
			}
		}
	}
	return buffer;
}

const contentTypes = '<?xml version="1.0" encoding="UTF-8"?>' +
	'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
	'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
	'<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
	'</Types>';

const relationships = '<?xml version="1.0" encoding="UTF-8"?>' +
	'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
	'<Relationship Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/>' +
	'</Relationships>';

function xmlAttribute(value: string): string {
	return value.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
		.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
}

/** A 4×4 matrix, column-major as three.js keeps it. */
export type Matrix = readonly number[];

/** A part to place: its bodies' meshes in its own frame. */
export interface PrintablePart {
	name: string;
	bodies: readonly PrintableBody[];
}

/** One placement of a part. */
export interface PrintItem {
	part: number;
	transform: Matrix;
}

function transformAttribute(matrix: Matrix): string {
	// 3MF's 3×4 matrix multiplies row vectors: its rows are the images of X, Y, Z, then the origin.
	return [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14].map(index => matrix[index]).join(' ');
}

/** Positions moved by a matrix. */
export function transformed(positions: Float64Array, matrix: Matrix): Float64Array {
	const out = new Float64Array(positions.length);
	for (let i = 0; i < positions.length; i += 3) {
		const x = positions[i], y = positions[i + 1], z = positions[i + 2];
		out[i] = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
		out[i + 1] = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
		out[i + 2] = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14];
	}
	return out;
}

/** The solids of an assembly's parts, with the components that have any, and how many surfaces that leaves out. */
export function solidsOf({ parts, components }: Pick<AssemblyExportSpec, 'parts' | 'components'>, isSurface: readonly boolean[]) {
	const kept = new Map<number, number>();
	const solids: AssemblyExportSpec['parts'] = [];
	let surfaces = 0;
	parts.forEach((part, index) => {
		const bodies = part.bodies.filter(body => !isSurface[body.record]);
		surfaces += part.bodies.length - bodies.length;
		if (!bodies.length) return;
		kept.set(index, solids.length);
		solids.push({ ...part, bodies });
	});
	return {
		parts: solids,
		components: components.flatMap(component => {
			const part = kept.get(component.part);
			return part === undefined ? [] : [{ ...component, part }];
		}),
		surfaces,
	};
}

/** Every part's bodies placed by each item, as one list of meshes, for STL. */
export function placedBodies(parts: readonly PrintablePart[], items: readonly PrintItem[]): PrintableBody[] {
	return items.flatMap(item => parts[item.part].bodies.map(body => ({ ...body, positions: transformed(body.positions, item.transform) })));
}

/**
 * Items for printing: each part as many times as it is used, in its own orientation, resting on
 * the bed and laid out in rows by its footprint.
 */
export function printLayout(parts: readonly PrintablePart[], counts: readonly number[], gap = 5): PrintItem[] {
	const placed: { part: number; min: number[]; size: number[] }[] = [];
	parts.forEach((part, index) => {
		const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
		for (const { positions } of part.bodies) {
			for (let i = 0; i < positions.length; i += 3) {
				for (let axis = 0; axis < 3; axis++) {
					min[axis] = Math.min(min[axis], positions[i + axis]);
					max[axis] = Math.max(max[axis], positions[i + axis]);
				}
			}
		}
		if (!Number.isFinite(min[0])) return;
		for (let copy = 0; copy < counts[index]; copy++) placed.push({ part: index, min, size: max.map((value, axis) => value - min[axis]) });
	});
	if (!placed.length) return [];
	// Rows about as wide as the whole layout is deep.
	const area = placed.reduce((sum, entry) => sum + (entry.size[0] + gap) * (entry.size[1] + gap), 0);
	const width = Math.max(Math.sqrt(area), ...placed.map(entry => entry.size[0]));
	const items: PrintItem[] = [];
	let x = 0, y = 0, row = 0;
	for (const entry of placed) {
		if (x > 0 && x + entry.size[0] > width) {
			x = 0;
			y += row + gap;
			row = 0;
		}
		items.push({ part: entry.part, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x - entry.min[0], y - entry.min[1], -entry.min[2], 1] });
		x += entry.size[0] + gap;
		row = Math.max(row, entry.size[1]);
	}
	return items;
}

/** A 3MF of parts, each written once, placed by items. */
export function export3mfParts(parts: readonly PrintablePart[], items: readonly PrintItem[]): ArrayBuffer {
	const xml = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
		'<resources>',
	];
	let next = 1;
	const objects = parts.map(part => {
		const bodies = part.bodies.map(body => {
			const id = next++;
			writeObject(xml, id, body);
			return id;
		});
		const id = next++;
		xml.push(`<object id="${id}" type="model" name="${xmlAttribute(part.name)}"><components>`);
		for (const body of bodies) xml.push(`<component objectid="${body}"/>`);
		xml.push('</components></object>');
		return id;
	});
	xml.push('</resources><build>');
	for (const item of items) xml.push(`<item objectid="${objects[item.part]}" transform="${transformAttribute(item.transform)}"/>`);
	xml.push('</build></model>');
	return package3mf(xml);
}

function writeObject(xml: string[], id: number, { name, positions, indices }: PrintableBody): void {
	xml.push(`<object id="${id}" type="model" name="${xmlAttribute(name)}"><mesh><vertices>`);
	for (let i = 0; i < positions.length; i += 3) {
		xml.push(`<vertex x="${positions[i]}" y="${positions[i + 1]}" z="${positions[i + 2]}"/>`);
	}
	xml.push('</vertices><triangles>');
	for (let i = 0; i < indices.length; i += 3) {
		xml.push(`<triangle v1="${indices[i]}" v2="${indices[i + 1]}" v3="${indices[i + 2]}"/>`);
	}
	xml.push('</triangles></mesh></object>');
}

function package3mf(xml: string[]): ArrayBuffer {
	return zipSync({
		'[Content_Types].xml': strToU8(contentTypes),
		'_rels/.rels': strToU8(relationships),
		'3D/3dmodel.model': strToU8(xml.join('')),
	}).buffer as ArrayBuffer;
}

export function export3mf(bodies: readonly PrintableBody[]): ArrayBuffer {
	const xml = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
		'<resources>',
	];
	for (const [index, body] of bodies.entries()) writeObject(xml, index + 1, body);
	xml.push('</resources><build>');
	for (const [index] of bodies.entries()) xml.push(`<item objectid="${index + 1}"/>`);
	xml.push('</build></model>');
	return package3mf(xml);
}
