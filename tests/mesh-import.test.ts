import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeMesh, encodeMesh, meshHash, type MeshData } from '../frontend/src/meshData';
import { readMeshFile } from '../frontend/src/meshImport';
import { MeshStore } from '../frontend/src/meshStore';
import { loadMesh, prepareMesh } from '../frontend/src/meshShape';
import { DoubleSide, Ray, Vector3 } from 'three';
import { binaryStl, boxTriangles, mesh3mf, meshOf, textStl, zip3mf } from './meshFixtures';

const box = boxTriangles([0, 0, 0], [10, 20, 30]);
const text = (contents: string) => new TextEncoder().encode(contents);

function size({ positions }: MeshData): { min: number[]; max: number[] } {
	const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
	positions.forEach((value, index) => {
		min[index % 3] = Math.min(min[index % 3], value);
		max[index % 3] = Math.max(max[index % 3], value);
	});
	return { min: min.map(value => Math.round(value * 1e4) / 1e4), max: max.map(value => Math.round(value * 1e4) / 1e4) };
}

/** Six times the volume inside: positive when the outside faces outward. */
function volume({ positions: p, indices }: MeshData): number {
	let total = 0;
	for (let at = 0; at < indices.length; at += 3) {
		const [a, b, c] = [0, 1, 2].map(corner => new Vector3().fromArray(p, indices[at + corner] * 3));
		total += a.dot(b.cross(c));
	}
	return total / 6;
}

const model = (body: string, attributes = '') => `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ${attributes}>${body}</model>`;

test('an STL file is read as binary or text by its contents, and triangles share their vertices', () => {
	for (const bytes of [binaryStl(box), binaryStl(box, 'solid part made by a test'), text(textStl(box))]) {
		const { format, meshes } = readMeshFile(bytes);
		assert.equal(format, 'stl');
		assert.equal(meshes.length, 1);
		assert.equal(meshes[0].data.positions.length / 3, 8);
		assert.equal(meshes[0].data.indices.length / 3, 12);
		assert.deepEqual(size(meshes[0].data), { min: [0, 0, 0], max: [10, 20, 30] });
		assert.ok(Math.abs(volume(meshes[0].data) - 6000) < 1e-3);
	}
});

test('a damaged, empty or foreign file is refused with a reason', () => {
	assert.throws(() => readMeshFile(new Uint8Array()), /empty/);
	assert.throws(() => readMeshFile(binaryStl(box).subarray(0, 400)), /cut off/);
	const cut = textStl(box);
	assert.throws(() => readMeshFile(text(cut.slice(0, cut.lastIndexOf('vertex')))), /cut off/);
	assert.throws(() => readMeshFile(text('ISO-10303-21; HEADER; this is another format altogether and not a mesh at all, long enough to have a header.')), /not an STL or 3MF|cut off/);
	assert.throws(() => readMeshFile(binaryStl([])), /no triangles/);
	const invalid = binaryStl(box);
	new DataView(invalid.buffer).setFloat32(96, NaN, true);
	assert.throws(() => readMeshFile(invalid), /invalid coordinates/);
	assert.throws(() => readMeshFile(new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3])), /damaged/);
	const huge = new Uint8Array(84);
	new DataView(huge.buffer).setUint32(80, 6_000_000, true);
	assert.throws(() => readMeshFile(huge));
});

test('triangles without an area of their own vertices are left out', () => {
	const { data } = readMeshFile(binaryStl([...box, [[1, 1, 1], [1, 1, 1], [5, 5, 5]]])).meshes[0];
	assert.equal(data.indices.length / 3, 12);
});

test('a 3MF file gives a mesh for each item, in millimeters, placed by its transforms', () => {
	const file = zip3mf({
		'3D/3dmodel.model': `<model unit="inch"><resources>
			<object id="1" name="Lid &amp; base">${mesh3mf(boxTriangles([0, 0, 0], [1, 1, 1]))}</object>
			<object id="2"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/><component objectid="1"/></components></object>
			<object id="3" type="support">${mesh3mf(box)}</object>
			</resources><build><item objectid="1"/><item objectid="2" transform="0 1 0 -1 0 0 0 0 1 0 0 10"/><item objectid="3"/></build></model>`,
	});
	const { format, meshes } = readMeshFile(file);
	assert.equal(format, '3mf');
	assert.deepEqual(meshes.map(({ name }) => name), ['Lid & base', undefined]);
	assert.deepEqual(size(meshes[0].data), { min: [0, 0, 0], max: [25.4, 25.4, 25.4] });
	// The components are 0…3 inches along X, then turned to Y and raised by ten inches.
	assert.deepEqual(size(meshes[1].data), { min: [-25.4, 0, 254], max: [0, 76.2, 279.4] });
	assert.equal(meshes[1].data.indices.length / 3, 24);
});

test('a mirrored 3MF object keeps its outside outward', () => {
	const file = zip3mf({ '3D/3dmodel.model': model(`<resources><object id="1">${mesh3mf(box)}</object></resources><build><item objectid="1" transform="-1 0 0 0 1 0 0 0 1 0 0 0"/></build>`) });
	const { data } = readMeshFile(file).meshes[0];
	assert.deepEqual(size(data), { min: [-10, 0, 0], max: [0, 20, 30] });
	assert.ok(volume(data) > 0);
});

test('3MF elements are known by their local names and objects may lie in other parts of the archive', () => {
	const file = zip3mf({
		'_rels/.rels': '<Relationships><Relationship Target="/3D/main.model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>',
		'3D/main.model': '<m:model xmlns:m="core" xmlns:p="production"><m:resources><m:object id="8"><m:components><m:component objectid="1" p:path="/3D/Objects/one.model"/></m:components></m:object></m:resources><m:build><m:item objectid="8"/></m:build></m:model>',
		'3D/Objects/one.model': model(`<!-- <object id="1"/> --><resources><object id="1">${mesh3mf(box)}</object></resources><build/>`),
	});
	assert.deepEqual(size(readMeshFile(file).meshes[0].data), { min: [0, 0, 0], max: [10, 20, 30] });
});

test('a 3MF file without triangles, with a loop of components or a missing object says so', () => {
	const wrap = (body: string) => zip3mf({ '3D/3dmodel.model': model(body) });
	assert.throws(() => readMeshFile(wrap('<resources/><build/>')), /no triangles/);
	assert.throws(() => readMeshFile(wrap('<resources><object id="1"><components><component objectid="1"/></components></object></resources><build><item objectid="1"/></build>')), /too deeply/);
	assert.throws(() => readMeshFile(wrap('<resources/><build><item objectid="4"/></build>')), /missing object/);
	assert.throws(() => readMeshFile(zip3mf({ 'Metadata/plate.gcode': 'G1' })), /no model/);
	assert.throws(() => readMeshFile(wrap('<resources><object id="1"><mesh><vertices><vertex x="0" y="0" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/></build>')), /invalid triangle/);
});

test('a stored mesh reads back the same, and a damaged one is refused', async () => {
	const mesh = meshOf(box);
	const bytes = encodeMesh(mesh);
	assert.deepEqual(decodeMesh(bytes), mesh);
	assert.equal(await meshHash(bytes), await meshHash(encodeMesh(meshOf(box))));
	assert.throws(() => decodeMesh(bytes.subarray(0, bytes.length - 1)), /Invalid mesh/);
	const broken = bytes.slice();
	broken[bytes.length - 36 * 4] = 200;
	assert.throws(() => decodeMesh(broken), /Invalid mesh/);
	const store = new MeshStore();
	const hash = await store.add(mesh);
	assert.equal(await store.add(meshOf(box)), hash);
	assert.equal(store.get(hash), mesh);
	assert.deepEqual([...store.pick([hash, 'other']).keys()], [hash]);
});

test('a prepared mesh knows its neighbors, sharp edges, holes and what a ray hits', () => {
	const mesh = meshOf(box);
	const prepared = prepareMesh(mesh);
	assert.equal(prepared.info.openEdges + prepared.info.badEdges, 0);
	assert.ok(prepared.neighbors.every(triangle => triangle >= 0));
	assert.equal(prepared.edges.length / 6, 12, 'The diagonals of the sides are not drawn');
	assert.deepEqual([prepared.info.min, prepared.info.max], [[0, 0, 0], [10, 20, 30]]);
	const { tree } = loadMesh('', mesh, structuredClone(prepared));
	const hit = tree.raycastFirst(new Ray(new Vector3(4, 5, 100), new Vector3(0, 0, -1)), DoubleSide)!;
	assert.equal(hit.point.z, 30);
	const open = prepareMesh(meshOf(box.slice(2)));
	assert.equal(open.info.openEdges, 4);
	assert.equal(open.edges.length / 6, 12);
	// Two boxes that share an edge: four triangles meet at it.
	const touching = prepareMesh(meshOf([...boxTriangles([0, 0, 0], [1, 1, 1]), ...boxTriangles([1, 1, 0], [2, 2, 1])]));
	assert.equal(touching.info.badEdges, 1);
	assert.equal(touching.info.openEdges, 0);
});
