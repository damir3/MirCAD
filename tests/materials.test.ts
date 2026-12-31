import assert from 'node:assert/strict';
import test from 'node:test';
import {
	ANODIZED_COLORS, MATERIAL_PRESETS, POWDER_FINISHES, POWDER_STYLES, powderAppearance, powderStyle, bodyTextureInfo,
	materialPresetById, normalizeBodyMaterial, presetMaterial, readMaterials, resolveBodyMaterials, sameBodyMaterial, uniqueMaterialName, type DocumentMaterial,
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

test('metal finishes retain their textures and substrate densities when reopened', () => {
	const materials: DocumentMaterial[] = [];
	for (const [id, density] of Object.entries({
		'brushed-steel': 7.85,
		'brushed-aluminum': 2.7,
		'anodized-aluminum': 2.7,
		'brushed-copper': 8.96,
		'zinc-coated-iron': 7.85,
	})) {
		const preset = materialPresetById(id)!;
		assert.equal(preset.category, 'textured');
		const material = presetMaterial(materials, preset);
		assert.equal(material.texture, id);
		assert.equal(material.density, density);
	}
	assert.deepEqual(readMaterials(materials), materials);
});

test('wood materials keep their textures and densities when reopened', () => {
	const materials: DocumentMaterial[] = [];
	for (const [id, density] of Object.entries({ 'oak-wood': 0.75, 'pine-wood': 0.52, 'maple-wood': 0.7, 'walnut-wood': 0.64, 'wenge-wood': 0.87 })) {
		const material = presetMaterial(materials, materialPresetById(id)!);
		assert.equal(material.texture, id);
		assert.equal(material.density, density);
	}
	assert.deepEqual(readMaterials(materials), materials);
});

test('a texture angle is kept, left out when it is zero and checked when read', () => {
	const oak = { id: 1, name: 'Oak', ...materialPresetById('oak-wood')!.material };
	const turned = { ...oak, textureAngle: -37.5 };
	assert.deepEqual(readMaterials([turned]), [turned]);
	assert.deepEqual(readMaterials([{ ...oak, textureAngle: 0 }]), [oak]);
	assert.deepEqual(normalizeBodyMaterial({ ...oak, textureAngle: 200 }).textureAngle, 180);
	assert.ok(!sameBodyMaterial(oak, turned));
	assert.ok(sameBodyMaterial(oak, { ...oak, textureAngle: 0 }));
	for (const textureAngle of [181, NaN, '90', null]) assert.throws(() => readMaterials([{ ...oak, textureAngle }]), /texture angle/);
});

test('one powder coating preset supports all colour and finish combinations', () => {
	const preset = materialPresetById('powder-coated-steel')!;
	assert.deepEqual(MATERIAL_PRESETS.filter(p => p.label.startsWith('Powder Coated Steel')), [preset]);
	assert.equal(preset.density, 7.85);
	assert.equal(POWDER_STYLES.length, 11);
	assert.equal(POWDER_FINISHES.length, 6);
	const base = presetMaterial([], preset);
	for (const style of POWDER_STYLES) {
		const coating = { ...base, ...powderStyle(style) };
		assert.deepEqual(readMaterials([coating]), [coating]);
		for (const finish of POWDER_FINISHES) {
			const custom = { ...coating, ...powderAppearance(finish, style.color), textureScale: 1.5 };
			assert.equal(custom.color, style.color);
			assert.equal(bodyTextureInfo(custom.texture).label, finish.label);
			assert.deepEqual(readMaterials([custom]), [custom]);
		}
	}
});

test('existing powder coating textures keep their original finishes', () => {
	for (const [texture, label] of Object.entries({
		'powder-painted-iron-black': 'Matte',
		'powder-painted-iron': 'Gloss',
		'powder-painted-iron-speckled': 'Speckled',
	})) {
		const [material] = readMaterials([{ ...paint(1, 'Custom', '#abcdef'), texture }]);
		assert.equal(bodyTextureInfo(material.texture!).label, label);
		assert.equal(material.color, '#abcdef');
	}
});

test('anodized aluminum retains its finish and density with palette and custom colours', () => {
	const base = presetMaterial([], materialPresetById('anodized-aluminum')!);
	assert.equal(base.density, 2.7);
	assert.equal(base.texture, 'anodized-aluminum');
	for (const color of [...ANODIZED_COLORS.map(entry => entry.color), '#123456']) {
		const material = { ...base, color };
		assert.deepEqual(readMaterials([material]), [material]);
	}
});
