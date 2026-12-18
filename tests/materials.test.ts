import assert from 'node:assert/strict';
import test from 'node:test';
import {
	materialPresetById, presetMaterial, readMaterials, resolveBodyMaterials, uniqueMaterialName, type DocumentMaterial,
} from '../frontend/src/materials';

const paint = (id: number, name: string, color = '#ff0000'): DocumentMaterial => ({ id, name, color, opacity: 1, metalness: 0, roughness: 0.5 });

test('a library material is copied into the document once, under a name no other material uses', () => {
	const steel = materialPresetById('steel')!;
	const materials = [paint(4, 'Steel', '#000000')];
	const copy = presetMaterial(materials, steel);
	assert.deepEqual(copy, { ...steel.material, id: 5, name: 'Steel (2)', density: 7.85 });
	assert.equal(presetMaterial(materials, steel), copy, 'Picking it again uses the copy');
	assert.equal(materials.length, 2);
	assert.equal(uniqueMaterialName(materials, 'Steel (2)'), 'Steel (3)');
	assert.equal(uniqueMaterialName(materials, 'Brass'), 'Brass');
});

test('bodies resolve to the document materials they refer to', () => {
	const red = paint(4, 'Red');
	assert.deepEqual(resolveBodyMaterials({ 1: 4, 2: 9 }, [red]), { 1: red }, 'A missing material leaves the default look');
	assert.equal(resolveBodyMaterials({ 1: 4 }, []), undefined);
	assert.equal(resolveBodyMaterials(undefined, [red]), undefined);
});

test('reading materials checks their ids, names and appearance', () => {
	assert.deepEqual(readMaterials(undefined), []);
	assert.deepEqual(readMaterials([{ ...paint(2, '  Red  ') }]), [paint(2, 'Red')]);
	assert.throws(() => readMaterials([paint(1, ' ')]), /material name/);
	assert.throws(() => readMaterials([paint(1, 'A'), paint(1, 'B')]), /Duplicate material/);
	assert.throws(() => readMaterials([paint(0, 'A')]), /material identifier/);
	assert.throws(() => readMaterials([{ ...paint(1, 'A'), color: 'red' }]), /color/);
	assert.throws(() => readMaterials({}), /Invalid materials/);
	assert.deepEqual(readMaterials([{ ...paint(3, 'Steel'), density: 7.85 }]), [{ ...paint(3, 'Steel'), density: 7.85 }]);
	assert.throws(() => readMaterials([{ ...paint(3, 'Steel'), density: 0 }]), /density/);
});
