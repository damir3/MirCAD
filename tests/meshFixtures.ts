import { zipSync, strToU8 } from 'fflate';
import { weld } from '../frontend/src/meshImport';
import type { MeshData } from '../frontend/src/meshData';
import type { Point3 } from '../frontend/src/modelProtocol';
import { ShapeUtils, Vector2, Vector3, type Matrix4 } from 'three';

export type Triangle = readonly [Point3, Point3, Point3];

/** The triangles of a box with its outside outward. */
export function boxTriangles([x0, y0, z0]: Point3, [x1, y1, z1]: Point3): Triangle[] {
	const quad = (a: Point3, b: Point3, c: Point3, d: Point3): Triangle[] => [[a, b, c], [a, c, d]];
	return [
		...quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]),
		...quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]),
		...quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]),
		...quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]),
		...quad([x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]),
		...quad([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]),
	];
}

export const meshOf = (triangles: readonly Triangle[]): MeshData => weld(Float32Array.from(triangles.flat(2)));

export function binaryStl(triangles: readonly Triangle[], header = 'made by a test'): Uint8Array {
	const bytes = new Uint8Array(84 + 50 * triangles.length);
	const view = new DataView(bytes.buffer);
	bytes.set(strToU8(header).subarray(0, 80));
	view.setUint32(80, triangles.length, true);
	triangles.forEach((triangle, index) => triangle.flat().forEach((value, at) => view.setFloat32(84 + 50 * index + 12 + 4 * at, value, true)));
	return bytes;
}

export function textStl(triangles: readonly Triangle[]): string {
	return `solid test\n${triangles.map(corners => `facet normal 0 0 0\nouter loop\n${corners.map(corner => `vertex ${corner.join(' ')}\n`).join('')}endloop\nendfacet\n`).join('')}endsolid test\n`;
}

/** The `mesh` element of a 3MF object. */
export function mesh3mf(triangles: readonly Triangle[], prefix = ''): string {
	const vertices = triangles.flat();
	return `<${prefix}mesh><${prefix}vertices>${vertices.map(([x, y, z]) => `<${prefix}vertex x="${x}" y="${y}" z="${z}"/>`).join('')}</${prefix}vertices>`
		+ `<${prefix}triangles>${triangles.map((_, index) => `<${prefix}triangle v1="${index * 3}" v2="${index * 3 + 1}" v3="${index * 3 + 2}"/>`).join('')}</${prefix}triangles></${prefix}mesh>`;
}

export function zip3mf(files: Record<string, string>): Uint8Array {
	return zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));
}

type Outline = readonly (readonly [number, number])[];

/** A prism over an outline that runs counterclockwise, with holes that run clockwise. */
export function extrude(outline: Outline, bottom: number, top: number, holes: readonly Outline[] = []): Triangle[] {
	const all = [outline, ...holes].flat();
	const faces = ShapeUtils.triangulateShape(outline.map(([x, y]) => new Vector2(x, y)), holes.map(hole => hole.map(([x, y]) => new Vector2(x, y))));
	const at = (index: number, z: number): Point3 => [all[index][0], all[index][1], z];
	const triangles: Triangle[] = [];
	for (const face of faces) {
		const [a, b, c] = face.map(index => all[index]);
		const [i, j, k] = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0 ? face : [face[0], face[2], face[1]];
		triangles.push([at(i, top), at(j, top), at(k, top)], [at(i, bottom), at(k, bottom), at(j, bottom)]);
	}
	for (const loop of [outline, ...holes]) loop.forEach(([x, y], index) => {
		const [u, v] = loop[(index + 1) % loop.length];
		triangles.push([[x, y, bottom], [u, v, bottom], [u, v, top]], [[x, y, bottom], [u, v, top], [x, y, top]]);
	});
	return triangles;
}

export const circleOutline = (radius: number, sides: number, [x, y]: readonly [number, number] = [0, 0], clockwise = false) =>
	Array.from({ length: sides }, (_, index): [number, number] => {
		const angle = 2 * Math.PI * index / sides * (clockwise ? -1 : 1);
		return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
	});

/** A square plate on XY with a hole through its middle. */
export function plateWithHole(width: number, height: number, radius: number, sides: number): Triangle[] {
	const half = width / 2;
	return extrude([[-half, -half], [half, -half], [half, half], [-half, half]], 0, height, [circleOutline(radius, sides, [0, 0], true)]);
}

/** Turn a profile of radii and heights, which runs up on the outside, around Z. */
export function revolve(profile: Outline, sides: number): Triangle[] {
	const at = ([radius, z]: readonly [number, number], index: number): Point3 => {
		const angle = 2 * Math.PI * (index % sides) / sides;
		return [radius * Math.cos(angle), radius * Math.sin(angle), z];
	};
	const triangles: Triangle[] = [];
	for (let row = 1; row < profile.length; row++) for (let index = 0; index < sides; index++) {
		const a = at(profile[row - 1], index), b = at(profile[row - 1], index + 1), c = at(profile[row], index + 1), d = at(profile[row], index);
		if (profile[row - 1][0]) triangles.push([a, b, c]);
		if (profile[row][0]) triangles.push([a, c, d]);
	}
	return triangles;
}

export const turned = (triangles: readonly Triangle[], matrix: Matrix4): Triangle[] =>
	triangles.map(triangle => triangle.map(point => new Vector3(...point).applyMatrix4(matrix).toArray()) as unknown as Triangle);
