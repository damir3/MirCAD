import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'three/addons/libs/fflate.module.js';
import { appearanceName, bodyBom, bodyBomCsv, bom, bomCsv } from '../frontend/src/assemblyBom';
import { MATERIAL_PRESETS, type DocumentMaterial } from '../frontend/src/materials';
import { export3mfParts, placedBodies, printLayout, type PrintablePart } from '../frontend/src/printExport';

const occurrences = [{ part: 2 }, { part: 1 }, { part: 2 }, { part: 2 }];

test('the BOM lists each used part once with how many components use it', () => {
	const aluminum: DocumentMaterial = { ...MATERIAL_PRESETS.find(preset => preset.id === 'aluminum')!.material, id: 1, name: 'Aluminum', density: 2.7 };
	const red: DocumentMaterial = { ...aluminum, id: 2, name: 'Red anodized', color: '#ff0000', density: 2 };
	const rows = bom(occurrences, [
		{ id: 1, name: 'Housing, left', bodies: [1, 2], sizes: new Map([[1, { volume: 100 }], [2, { volume: 50.5 }]]), materials: { 1: aluminum, 2: red } },
		{ id: 2, name: 'Pin', bodies: [4], sizes: new Map([[4, null]]), materials: { 4: aluminum } },
		{ id: 3, name: 'Unused', bodies: [1] },
	]);
	assert.deepEqual(rows, [
		{ item: 1, part: 2, name: 'Pin', quantity: 3, bodies: 1, appearance: 'Aluminum' },
		{ item: 2, part: 1, name: 'Housing, left', quantity: 1, bodies: 2, volume: 150.5, mass: 0.371, appearance: 'Mixed' },
	]);
	assert.equal(appearanceName(undefined), 'Default');
	assert.equal(appearanceName(red), 'Red anodized');
	// A body without a density leaves the part's mass unknown, though its volume is known.
	const [row] = bom([{ part: 1 }], [{ id: 1, name: 'Bracket', bodies: [1, 2], sizes: new Map([[1, { volume: 1000 }], [2, { volume: 500 }]]), materials: { 1: aluminum, 2: { ...red, density: undefined } } }]);
	assert.equal(row.volume, 1500);
	assert.equal(row.mass, undefined);
	assert.equal(bomCsv(rows), [
		'Item,Part,Quantity,Bodies,Volume (mm³),Total volume (mm³),Mass (g),Total mass (g),Appearance',
		'1,Pin,3,1,,,,,Aluminum',
		'2,"Housing, left",1,2,150.500,150.500,0.371,0.371,Mixed',
		'',
	].join('\r\n'));
});

test("a part's BOM lists each body with its volume and mass", () => {
	const brass: DocumentMaterial = { ...MATERIAL_PRESETS.find(preset => preset.id === 'aluminum')!.material, id: 1, name: 'Brass', color: '#c9a227', density: 8.5 };
	const rows = bodyBom([
		{ name: 'Base, upper', material: brass, size: { volume: 2000 } },
		{ name: 'Pin', size: { volume: 10 } },
		{ name: 'Cap', material: { ...brass, density: undefined }, size: null },
	]);
	assert.deepEqual(rows, [
		{ item: 1, name: 'Base, upper', volume: 2000, mass: 17, appearance: 'Brass', color: '#c9a227' },
		{ item: 2, name: 'Pin', volume: 10, appearance: 'Default' },
		{ item: 3, name: 'Cap', appearance: 'Brass', color: '#c9a227' },
	]);
	assert.equal(bodyBomCsv(rows), [
		'Item,Body,Volume (mm³),Mass (g),Appearance',
		'1,"Base, upper",2000.000,17.000,Brass',
		'2,Pin,10.000,,Default',
		'3,Cap,,,Brass',
		'',
	].join('\r\n'));
});

const cube = (size: number, x = 0): PrintablePart['bodies'][number] => ({
	name: 'Cube',
	positions: new Float64Array([x, 0, 0, x + size, 0, 0, x, size, 0, x, 0, size]),
	indices: new Uint32Array([0, 1, 2, 0, 2, 3, 0, 3, 1, 1, 3, 2]),
});
const at = (x: number, y = 0, z = 0) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

test('an assembled 3MF writes each part once and places it by each component', () => {
	const parts: PrintablePart[] = [{ name: 'Base', bodies: [cube(10), cube(5, 20)] }, { name: 'Pin & cap', bodies: [cube(2)] }];
	const xml = strFromU8(unzipSync(new Uint8Array(export3mfParts(parts, [{ part: 0, transform: at(0) }, { part: 1, transform: at(1, 2, 3) }, { part: 1, transform: at(5, 0, 0) }])))['3D/3dmodel.model']);
	assert.equal(xml.match(/<mesh>/g)?.length, 3);
	assert.match(xml, /<object id="3" type="model" name="Base"><components><component objectid="1"\/><component objectid="2"\/><\/components><\/object>/);
	assert.match(xml, /name="Pin &amp; cap"/);
	assert.deepEqual([...xml.matchAll(/<item objectid="(\d+)" transform="([^"]+)"\/>/g)].map(match => [match[1], match[2]]), [
		['3', '1 0 0 0 1 0 0 0 1 0 0 0'],
		['5', '1 0 0 0 1 0 0 0 1 1 2 3'],
		['5', '1 0 0 0 1 0 0 0 1 5 0 0'],
	]);
	// STL takes the same placements as one list of meshes.
	const placed = placedBodies(parts, [{ part: 1, transform: at(1, 2, 3) }]);
	assert.deepEqual([...placed[0].positions.slice(0, 6)], [1, 2, 3, 3, 2, 3]);
});

test('a print plate lays out each part as many times as it is used, on the bed and apart', () => {
	const parts: PrintablePart[] = [
		{ name: 'Big', bodies: [{ ...cube(20), positions: new Float64Array([-5, -5, -2, 15, -5, -2, -5, 15, -2, -5, -5, 18]) }] },
		{ name: 'Small', bodies: [cube(4)] },
	];
	const items = printLayout(parts, [1, 3], 5);
	assert.deepEqual(items.map(item => item.part), [0, 1, 1, 1]);
	const boxes = items.map(item => {
		const size = item.part === 0 ? 20 : 4;
		const min = item.part === 0 ? [-5, -5, -2] : [0, 0, 0];
		const [x, y, z] = [12, 13, 14].map((index, axis) => item.transform[index] + min[axis]);
		return { x, y, z, size };
	});
	for (const box of boxes) assert.equal(box.z, 0);
	for (const [i, a] of boxes.entries()) {
		for (const b of boxes.slice(i + 1)) {
			const apart = a.x + a.size + 5 <= b.x + 1e-9 || b.x + b.size + 5 <= a.x + 1e-9 || a.y + a.size + 5 <= b.y + 1e-9 || b.y + b.size + 5 <= a.y + 1e-9;
			assert.ok(apart, `${JSON.stringify(a)} ${JSON.stringify(b)}`);
		}
	}
	assert.deepEqual(printLayout(parts, [0, 0]), []);
});
