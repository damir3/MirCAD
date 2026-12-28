import { MATERIAL_PRESETS, materialPresetById, presetCopy, type DocumentMaterial, type MaterialPreset } from './materials';

export const defaultMaterialValue = 'default';
export const materialValue = (id: number) => `material:${id}`;
const presetValue = (id: string) => `preset:${id}`;

export function materialOption(value: string, label: string): HTMLOptionElement {
	const entry = document.createElement('option');
	entry.value = value;
	entry.textContent = label;
	return entry;
}

/** What a body can be made of: the default look, or for a flat pattern that of its sheet, the document's materials, then the library's that the document has no copy of. */
export function materialOptions(materials: readonly DocumentMaterial[], defaultLabel = 'Default (Theme)'): HTMLElement[] {
	const group = (label: string, options: HTMLOptionElement[]) => {
		if (!options.length) return [];
		const entry = document.createElement('optgroup');
		entry.label = label;
		entry.append(...options);
		return [entry];
	};
	const presets = MATERIAL_PRESETS.filter(preset => !presetCopy(materials, preset));
	const library = (category: MaterialPreset['category']) => presets.filter(preset => preset.category === category)
		.map(preset => materialOption(presetValue(preset.id), preset.label));
	return [
		materialOption(defaultMaterialValue, defaultLabel),
		...group('In This Document', materials.map(material => materialOption(materialValue(material.id), material.name))),
		...group('Library: Solid', library('solid')),
		...group('Library: Textured', library('textured')),
	];
}

/** The option of a built-in material: that of the document's copy, if there is one. */
export function presetOption(materials: readonly DocumentMaterial[], preset: MaterialPreset): string {
	const copy = presetCopy(materials, preset);
	return copy ? materialValue(copy.id) : presetValue(preset.id);
}

/** What an option stands for: a material of the document by its id, a built-in one, or none. */
export function pickedMaterial(value: string): number | MaterialPreset | undefined {
	if (value.startsWith('material:')) return Number(value.slice('material:'.length));
	return value.startsWith('preset:') ? materialPresetById(value.slice('preset:'.length)) : undefined;
}
