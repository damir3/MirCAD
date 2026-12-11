import { strToU8, zipSync } from 'three/addons/libs/fflate.module.js';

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

export function export3mf(bodies: readonly PrintableBody[]): ArrayBuffer {
	const xml = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
		'<resources>',
	];
	for (const [index, { name, positions, indices }] of bodies.entries()) {
		xml.push(`<object id="${index + 1}" type="model" name="${xmlAttribute(name)}"><mesh><vertices>`);
		for (let i = 0; i < positions.length; i += 3) {
			xml.push(`<vertex x="${positions[i]}" y="${positions[i + 1]}" z="${positions[i + 2]}"/>`);
		}
		xml.push('</vertices><triangles>');
		for (let i = 0; i < indices.length; i += 3) {
			xml.push(`<triangle v1="${indices[i]}" v2="${indices[i + 1]}" v3="${indices[i + 2]}"/>`);
		}
		xml.push('</triangles></mesh></object>');
	}
	xml.push('</resources><build>');
	for (const [index] of bodies.entries()) xml.push(`<item objectid="${index + 1}"/>`);
	xml.push('</build></model>');
	return zipSync({
		'[Content_Types].xml': strToU8(contentTypes),
		'_rels/.rels': strToU8(relationships),
		'3D/3dmodel.model': strToU8(xml.join('')),
	}).buffer as ArrayBuffer;
}
