import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { resolveColor, VIEWPORT_STYLES } from './styles';

export type BodyTextureId =
	| 'oak-wood'
	| 'plywood'
	| 'carbon-fiber'
	| 'granite'
	| 'concrete'
	| 'diamond-plate'
	| 'leather';

export interface BodyTextureInfo {
	id: BodyTextureId;
	label: string;
	defaultTileMm: number;
	normalStrength: number;
	defaultMaterial: BodyMaterial;
}

export interface BodyMaterial {
	color: string;
	opacity: number;
	metalness: number;
	roughness: number;
	specularIntensity?: number;
	ior?: number;
	texture?: BodyTextureId;
	textureScale?: number;
}

export type MaterialPresetId =
	| 'default'
	| 'matte-plastic'
	| 'glossy-plastic'
	| 'aluminum'
	| 'steel'
	| 'brass'
	| 'copper'
	| 'rubber'
	| 'glass'
	| 'oak-wood'
	| 'plywood'
	| 'carbon-fiber'
	| 'granite'
	| 'concrete'
	| 'diamond-plate'
	| 'leather';

export interface MaterialPreset {
	id: Exclude<MaterialPresetId, 'default'>;
	label: string;
	category: 'solid' | 'textured';
	material: BodyMaterial;
}

export const MIN_BODY_OPACITY = 0.05;
export const MIN_IOR = 1;
export const MAX_IOR = 2.33;
export const DEFAULT_SPECULAR_INTENSITY = VIEWPORT_STYLES.solidMaterial.specularIntensity;
export const DEFAULT_IOR = VIEWPORT_STYLES.solidMaterial.ior;
export const MIN_TEXTURE_SCALE = 0.2;
export const MAX_TEXTURE_SCALE = 5;
export const DEFAULT_TEXTURE_SCALE = 1;

export const BODY_TEXTURES: readonly BodyTextureInfo[] = [
	{
		id: 'oak-wood',
		label: 'Oak Wood',
		defaultTileMm: 120,
		normalStrength: 0.75,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.25, ior: 1.45, texture: 'oak-wood', textureScale: 1 },
	},
	{
		id: 'plywood',
		label: 'Plywood',
		defaultTileMm: 80,
		normalStrength: 0.7,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.2, ior: 1.45, texture: 'plywood', textureScale: 1 },
	},
	{
		id: 'carbon-fiber',
		label: 'Carbon Fiber',
		defaultTileMm: 28,
		normalStrength: 1.4,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0.11, roughness: 1, specularIntensity: 0.55, ior: 1.5, texture: 'carbon-fiber', textureScale: 1 },
	},
	{
		id: 'granite',
		label: 'Granite',
		defaultTileMm: 90,
		normalStrength: 0.85,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 0.85, specularIntensity: 0.4, ior: 1.5, texture: 'granite', textureScale: 1 },
	},
	{
		id: 'concrete',
		label: 'Concrete',
		defaultTileMm: 120,
		normalStrength: 0.8,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.15, ior: 1.45, texture: 'concrete', textureScale: 1 },
	},
	{
		id: 'diamond-plate',
		label: 'Diamond Plate',
		defaultTileMm: 60,
		normalStrength: 1.0,
		defaultMaterial: { color: '#d4d8dd', opacity: 1, metalness: 0.88, roughness: 0.9, specularIntensity: 0.8, ior: 1.5, texture: 'diamond-plate', textureScale: 1 },
	},
	{
		id: 'leather',
		label: 'Leather',
		defaultTileMm: 80,
		normalStrength: 0.9,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.3, ior: 1.45, texture: 'leather', textureScale: 1 },
	},
];

const BODY_TEXTURE_IDS = new Set<string>(BODY_TEXTURES.map(entry => entry.id));

export function isBodyTextureId(value: unknown): value is BodyTextureId {
	return typeof value === 'string' && BODY_TEXTURE_IDS.has(value);
}

export function bodyTextureInfo(id: BodyTextureId): BodyTextureInfo {
	return BODY_TEXTURES.find(entry => entry.id === id) ?? BODY_TEXTURES[0];
}

export const MATERIAL_PRESETS: readonly MaterialPreset[] = [
	{
		id: 'matte-plastic',
		label: 'Matte Plastic',
		category: 'solid',
		material: { color: '#d8dde3', opacity: 1, metalness: 0, roughness: 0.72, specularIntensity: 0.35, ior: 1.46 },
	},
	{
		id: 'glossy-plastic',
		label: 'Glossy Plastic',
		category: 'solid',
		material: { color: '#3b82f6', opacity: 1, metalness: 0, roughness: 0.18, specularIntensity: 0.9, ior: 1.5 },
	},
	{
		id: 'aluminum',
		label: 'Aluminum',
		category: 'solid',
		material: { color: '#d4d8dd', opacity: 1, metalness: 0.9, roughness: 0.28, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'steel',
		label: 'Steel',
		category: 'solid',
		material: { color: '#9aa3ad', opacity: 1, metalness: 0.95, roughness: 0.35, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'brass',
		label: 'Brass',
		category: 'solid',
		material: { color: '#d4af5a', opacity: 1, metalness: 0.92, roughness: 0.25, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'copper',
		label: 'Copper',
		category: 'solid',
		material: { color: '#c87551', opacity: 1, metalness: 0.92, roughness: 0.26, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'rubber',
		label: 'Rubber',
		category: 'solid',
		material: { color: '#32363c', opacity: 1, metalness: 0, roughness: 0.9, specularIntensity: 0.15, ior: 1.45 },
	},
	{
		id: 'glass',
		label: 'Glass / Acrylic',
		category: 'solid',
		material: { color: '#cfe8f7', opacity: 0.32, metalness: 0, roughness: 0.08, specularIntensity: 1, ior: 1.5 },
	},
	...BODY_TEXTURES.map((entry): MaterialPreset => ({
		id: entry.id,
		label: entry.label,
		category: 'textured',
		material: { ...entry.defaultMaterial },
	})),
];

const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

function roundPercent(value: number): number {
	return Math.round(value * 100) / 100;
}

export function normalizeHexColor(value: string): string | undefined {
	const trimmed = value.trim();
	return HEX_COLOR_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export function clampOpacity(value: number): number {
	return roundPercent(Math.min(1, Math.max(MIN_BODY_OPACITY, value)));
}

export function clampUnit(value: number): number {
	return roundPercent(Math.min(1, Math.max(0, value)));
}

export function clampIor(value: number): number {
	return roundPercent(Math.min(MAX_IOR, Math.max(MIN_IOR, value)));
}

export function clampTextureScale(value: number): number {
	return roundPercent(Math.min(MAX_TEXTURE_SCALE, Math.max(MIN_TEXTURE_SCALE, value)));
}

export function defaultBodyMaterial(theme: Theme): BodyMaterial {
	return {
		color: resolveColor(VIEWPORT_STYLES.body.surface.color, theme).toLowerCase(),
		opacity: 1,
		metalness: VIEWPORT_STYLES.solidMaterial.metalness,
		roughness: VIEWPORT_STYLES.solidMaterial.roughness,
		specularIntensity: DEFAULT_SPECULAR_INTENSITY,
		ior: DEFAULT_IOR,
	};
}

export function normalizeBodyMaterial(material: BodyMaterial): BodyMaterial {
	const color = normalizeHexColor(material.color);
	if (!color) throw new Error('Invalid body material color.');
	const texture = material.texture && isBodyTextureId(material.texture) ? material.texture : undefined;
	return {
		color,
		opacity: clampOpacity(material.opacity),
		metalness: clampUnit(material.metalness),
		roughness: clampUnit(material.roughness),
		specularIntensity: clampUnit(material.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY),
		ior: clampIor(material.ior ?? DEFAULT_IOR),
		...(texture ? { texture, textureScale: clampTextureScale(material.textureScale ?? DEFAULT_TEXTURE_SCALE) } : {}),
	};
}

export function sameBodyMaterial(a: BodyMaterial | undefined, b: BodyMaterial | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const aTexture = a.texture;
	const bTexture = b.texture;
	if (aTexture !== bTexture) return false;
	const scaleSame = !aTexture
		|| Math.abs((a.textureScale ?? DEFAULT_TEXTURE_SCALE) - (b.textureScale ?? DEFAULT_TEXTURE_SCALE)) < 1e-4;
	return a.color.toLowerCase() === b.color.toLowerCase()
		&& Math.abs(a.opacity - b.opacity) < 1e-4
		&& Math.abs(a.metalness - b.metalness) < 1e-4
		&& Math.abs(a.roughness - b.roughness) < 1e-4
		&& Math.abs((a.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY) - (b.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY)) < 1e-4
		&& Math.abs((a.ior ?? DEFAULT_IOR) - (b.ior ?? DEFAULT_IOR)) < 1e-4
		&& scaleSame;
}

export function matchingMaterialPreset(material: BodyMaterial | undefined): MaterialPresetId | 'custom' {
	if (!material) return 'default';
	const match = MATERIAL_PRESETS.find(preset => sameBodyMaterial(preset.material, material));
	return match ? match.id : 'custom';
}

export function materialPresetById(id: string): MaterialPreset | undefined {
	return MATERIAL_PRESETS.find(preset => preset.id === id);
}

export function readBodyMaterial(value: unknown): BodyMaterial {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('Invalid body material.');
	}
	const data = value as Record<string, unknown>;
	const color = typeof data.color === 'string' ? normalizeHexColor(data.color) : undefined;
	if (!color) throw new Error('Invalid body material color.');
	const { opacity, metalness, roughness, specularIntensity, ior, texture, textureScale } = data;
	if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < MIN_BODY_OPACITY || opacity > 1
		|| typeof metalness !== 'number' || !Number.isFinite(metalness) || metalness < 0 || metalness > 1
		|| typeof roughness !== 'number' || !Number.isFinite(roughness) || roughness < 0 || roughness > 1) {
		throw new Error('Invalid body material parameter.');
	}
	if (specularIntensity !== undefined
		&& (typeof specularIntensity !== 'number' || !Number.isFinite(specularIntensity) || specularIntensity < 0 || specularIntensity > 1)) {
		throw new Error('Invalid body material specular intensity.');
	}
	if (ior !== undefined
		&& (typeof ior !== 'number' || !Number.isFinite(ior) || ior < MIN_IOR || ior > MAX_IOR)) {
		throw new Error('Invalid body material IOR.');
	}
	if (texture !== undefined && !isBodyTextureId(texture)) {
		throw new Error('Invalid body material texture.');
	}
	if (textureScale !== undefined
		&& (typeof textureScale !== 'number' || !Number.isFinite(textureScale)
			|| textureScale < MIN_TEXTURE_SCALE || textureScale > MAX_TEXTURE_SCALE)) {
		throw new Error('Invalid body material texture scale.');
	}
	return {
		color,
		opacity: clampOpacity(opacity),
		metalness: clampUnit(metalness),
		roughness: clampUnit(roughness),
		...(specularIntensity !== undefined ? { specularIntensity: clampUnit(specularIntensity) } : {}),
		...(ior !== undefined ? { ior: clampIor(ior) } : {}),
		...(texture ? { texture, textureScale: clampTextureScale(textureScale ?? DEFAULT_TEXTURE_SCALE) } : {}),
	};
}
