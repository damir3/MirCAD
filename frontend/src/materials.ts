import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { resolveColor, VIEWPORT_STYLES } from './styles';

type StandardTextureId =
	| 'oak-wood'
	| 'pine-wood'
	| 'maple-wood'
	| 'walnut-wood'
	| 'wenge-wood'
	| 'plywood'
	| 'carbon-fiber'
	| 'granite'
	| 'concrete'
	| 'diamond-plate'
	| 'brushed-steel'
	| 'brushed-aluminum'
	| 'anodized-aluminum'
	| 'brushed-copper'
	| 'zinc-coated-iron'
	| 'leather';

// Retain the original texture IDs so existing documents keep their finish.
export const POWDER_FINISHES = [
	{ label: 'Matte', texture: 'powder-painted-iron-black', defaultTileMm: 30, normalStrength: 1, roughness: 0.96, metalness: 0, specularIntensity: 0.45 },
	{ label: 'Satin', texture: 'powder-satin', defaultTileMm: 32, normalStrength: 0.85, roughness: 0.62, metalness: 0, specularIntensity: 0.65 },
	{ label: 'Gloss', texture: 'powder-painted-iron', defaultTileMm: 35, normalStrength: 0.8, roughness: 0.32, metalness: 0, specularIntensity: 0.9 },
	{ label: 'Metallic', texture: 'powder-metallic', defaultTileMm: 28, normalStrength: 1.2, roughness: 0.58, metalness: 0.72, specularIntensity: 0.85 },
	{ label: 'Hammered', texture: 'powder-hammered', defaultTileMm: 45, normalStrength: 1, roughness: 0.65, metalness: 0.45, specularIntensity: 0.85 },
	{ label: 'Speckled', texture: 'powder-painted-iron-speckled', defaultTileMm: 40, normalStrength: 0.95, roughness: 0.82, metalness: 0.38, specularIntensity: 0.8 },
] as const;

type PowderFinish = typeof POWDER_FINISHES[number];
export type BodyTextureId = StandardTextureId | PowderFinish['texture'];

export const ANODIZED_COLORS = [
	{ label: 'Natural Silver', color: '#d4d8dd' },
	{ label: 'Titanium Grey', color: '#818993' },
	{ label: 'Graphite', color: '#474e58' },
	{ label: 'Black', color: '#202126' },
	{ label: 'Champagne', color: '#e1c89e' },
	{ label: 'Gold', color: '#f4bc53' },
	{ label: 'Bronze', color: '#98603d' },
	{ label: 'Orange', color: '#ea630d' },
	{ label: 'Red', color: '#c1121c' },
	{ label: 'Violet', color: '#8137b8' },
	{ label: 'Blue', color: '#0866c6' },
	{ label: 'Green', color: '#36a334' },
] as const;

// Screen approximations of the RAL Classic colours, plus the original three coatings.
export const POWDER_STYLES = [
	{ label: 'Traffic White', ral: '9016', color: '#f7fbf5', finish: 'Satin' },
	{ label: 'Light Grey', ral: '7035', color: '#cbd0cc', finish: 'Satin' },
	{ label: 'Anthracite Grey', ral: '7016', color: '#373f43', finish: 'Matte' },
	{ label: 'White Aluminium', ral: '9006', color: '#a5a8a6', finish: 'Metallic' },
	{ label: 'Gentian Blue', ral: '5010', color: '#005387', finish: 'Gloss' },
	{ label: 'Traffic Red', ral: '3020', color: '#c1121c', finish: 'Gloss' },
	{ label: 'Signal Yellow', ral: '1003', color: '#f9a800', finish: 'Gloss' },
	{ label: 'Pure Orange', ral: '2004', color: '#e25304', finish: 'Gloss' },
	{ label: 'Black', color: '#242426', finish: 'Matte' },
	{ label: 'Green', color: '#67be32', finish: 'Gloss' },
	{ label: 'Black / Silver', color: '#ffffff', finish: 'Speckled' },
] as const satisfies readonly { label: string; ral?: string; color: string; finish: PowderFinish['label'] }[];

export function powderAppearance(finish: PowderFinish, color: string) {
	const { texture, roughness, metalness, specularIntensity } = finish;
	return { texture, color, roughness, metalness, specularIntensity };
}

export function powderStyle(style: typeof POWDER_STYLES[number]) {
	return powderAppearance(POWDER_FINISHES.find(finish => finish.label === style.finish)!, style.color);
}

export interface BodyTextureInfo {
	id: StandardTextureId;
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
	/** How far the texture is turned on each side, in degrees counterclockwise as seen from outside. */
	textureAngle?: number;
}

export type MaterialPresetId =
	| 'matte-plastic'
	| 'glossy-plastic'
	| 'aluminum'
	| 'steel'
	| 'stainless-steel'
	| 'black-oxide-steel'
	| 'chrome'
	| 'brass'
	| 'copper'
	| 'rubber'
	| 'glass'
	| 'powder-coated-steel'
	| StandardTextureId;

/** A material of the document: what bodies refer to by `id`. */
export interface DocumentMaterial extends BodyMaterial {
	id: number;
	name: string;
	/** Mass per volume in g/cm³, when it is known. */
	density?: number;
}

/** A built-in material a document material can start from. */
export interface MaterialPreset {
	id: MaterialPresetId;
	label: string;
	category: 'solid' | 'textured';
	material: BodyMaterial;
	/** Mass per volume in g/cm³. */
	density: number;
}

export const MIN_BODY_OPACITY = 0.05;
export const MIN_IOR = 1;
export const MAX_IOR = 2.33;
export const DEFAULT_SPECULAR_INTENSITY = VIEWPORT_STYLES.solidMaterial.specularIntensity;
export const DEFAULT_IOR = VIEWPORT_STYLES.solidMaterial.ior;
export const MIN_TEXTURE_SCALE = 0.2;
export const MAX_TEXTURE_SCALE = 5;
export const DEFAULT_TEXTURE_SCALE = 1;
export const MAX_TEXTURE_ANGLE = 180;
export const DEFAULT_TEXTURE_ANGLE = 0;

const COPPER_COLOR = '#c87551';

export const BODY_TEXTURES: readonly BodyTextureInfo[] = [
	{
		id: 'anodized-aluminum',
		label: 'Anodized Aluminum',
		defaultTileMm: 18,
		normalStrength: 0.55,
		defaultMaterial: { color: ANODIZED_COLORS[0].color, opacity: 1, metalness: 0.8, roughness: 0.5, specularIntensity: 0.9, ior: 1.5, texture: 'anodized-aluminum', textureScale: 1 },
	},
	{
		id: 'brushed-steel',
		label: 'Brushed Steel',
		defaultTileMm: 30,
		normalStrength: 0.8,
		defaultMaterial: { color: '#b9b9b7', opacity: 1, metalness: 0.94, roughness: 0.65, specularIntensity: 1, ior: 1.5, texture: 'brushed-steel', textureScale: 1 },
	},
	{
		id: 'brushed-aluminum',
		label: 'Brushed Aluminum',
		defaultTileMm: 27.5,
		normalStrength: 0.65,
		defaultMaterial: { color: '#e2e7eb', opacity: 1, metalness: 0.9, roughness: 0.58, specularIntensity: 1, ior: 1.5, texture: 'brushed-aluminum', textureScale: 1 },
	},
	{
		id: 'brushed-copper',
		label: 'Brushed Copper',
		defaultTileMm: 35,
		normalStrength: 0.9,
		defaultMaterial: { color: COPPER_COLOR, opacity: 1, metalness: 0.92, roughness: 0.6, specularIntensity: 1, ior: 1.5, texture: 'brushed-copper', textureScale: 1 },
	},
	{
		id: 'zinc-coated-iron',
		label: 'Galvanized Steel',
		defaultTileMm: 100,
		normalStrength: 0.65,
		defaultMaterial: { color: '#cdd5db', opacity: 1, metalness: 0.8, roughness: 0.7, specularIntensity: 0.85, ior: 1.5, texture: 'zinc-coated-iron', textureScale: 1 },
	},
	{
		id: 'oak-wood',
		label: 'Oak Wood',
		defaultTileMm: 120,
		normalStrength: 0.75,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.25, ior: 1.45, texture: 'oak-wood', textureScale: 1 },
	},
	{
		id: 'pine-wood',
		label: 'Pine Wood',
		defaultTileMm: 160,
		normalStrength: 0.65,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.25, ior: 1.45, texture: 'pine-wood', textureScale: 1 },
	},
	{
		id: 'maple-wood',
		label: 'Maple Wood',
		defaultTileMm: 160,
		normalStrength: 0.6,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.25, ior: 1.45, texture: 'maple-wood', textureScale: 1 },
	},
	{
		id: 'walnut-wood',
		label: 'Walnut Wood',
		defaultTileMm: 160,
		normalStrength: 0.75,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.25, ior: 1.45, texture: 'walnut-wood', textureScale: 1 },
	},
	{
		id: 'wenge-wood',
		label: 'Wenge Wood',
		defaultTileMm: 160,
		normalStrength: 0.75,
		defaultMaterial: { color: '#ffffff', opacity: 1, metalness: 0, roughness: 1, specularIntensity: 0.25, ior: 1.45, texture: 'wenge-wood', textureScale: 1 },
	},
	{
		id: 'plywood',
		label: 'Plywood',
		defaultTileMm: 400,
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

const BODY_TEXTURE_IDS = new Set<string>([
	...BODY_TEXTURES.map(entry => entry.id),
	...POWDER_FINISHES.map(entry => entry.texture),
]);

export function isBodyTextureId(value: unknown): value is BodyTextureId {
	return typeof value === 'string' && BODY_TEXTURE_IDS.has(value);
}

export function bodyTextureInfo(id: BodyTextureId): BodyTextureInfo | PowderFinish {
	return POWDER_FINISHES.find(entry => entry.texture === id) ?? BODY_TEXTURES.find(entry => entry.id === id) ?? BODY_TEXTURES[0];
}

/** What the textured library materials weigh, in g/cm³. */
const TEXTURE_DENSITIES: Record<StandardTextureId, number> = {
	'oak-wood': 0.75, 'pine-wood': 0.52, 'maple-wood': 0.7, 'walnut-wood': 0.64, 'wenge-wood': 0.87,
	plywood: 0.6, 'carbon-fiber': 1.6, granite: 2.7, concrete: 2.4, 'diamond-plate': 7.85, leather: 0.86,
	'brushed-steel': 7.85,
	'brushed-aluminum': 2.7,
	'anodized-aluminum': 2.7,
	'brushed-copper': 8.96,
	'zinc-coated-iron': 7.85,
};

export const MATERIAL_PRESETS: readonly MaterialPreset[] = [
	{
		id: 'matte-plastic',
		density: 1.05,
		label: 'Matte Plastic',
		category: 'solid',
		material: { color: '#d8dde3', opacity: 1, metalness: 0, roughness: 0.72, specularIntensity: 0.35, ior: 1.46 },
	},
	{
		id: 'glossy-plastic',
		density: 1.2,
		label: 'Glossy Plastic',
		category: 'solid',
		material: { color: '#3b82f6', opacity: 1, metalness: 0, roughness: 0.18, specularIntensity: 0.9, ior: 1.5 },
	},
	{
		id: 'aluminum',
		density: 2.7,
		label: 'Aluminum',
		category: 'solid',
		material: { color: '#d4d8dd', opacity: 1, metalness: 0.9, roughness: 0.28, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'steel',
		density: 7.85,
		label: 'Steel',
		category: 'solid',
		material: { color: '#9aa3ad', opacity: 1, metalness: 0.95, roughness: 0.35, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'stainless-steel',
		density: 7.93,
		label: 'Stainless Steel',
		category: 'solid',
		material: { color: '#c3c8cd', opacity: 1, metalness: 0.95, roughness: 0.22, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'black-oxide-steel',
		density: 7.85,
		label: 'Black Oxide Steel',
		category: 'solid',
		material: { color: '#2b2d31', opacity: 1, metalness: 0.85, roughness: 0.42, specularIntensity: 0.8, ior: 1.5 },
	},
	{
		id: 'chrome',
		density: 7.19,
		label: 'Chrome',
		category: 'solid',
		material: { color: '#e8ebee', opacity: 1, metalness: 1, roughness: 0.04, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'brass',
		density: 8.5,
		label: 'Brass',
		category: 'solid',
		material: { color: '#d4af5a', opacity: 1, metalness: 0.92, roughness: 0.25, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'copper',
		density: 8.96,
		label: 'Copper',
		category: 'solid',
		material: { color: COPPER_COLOR, opacity: 1, metalness: 0.92, roughness: 0.26, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'rubber',
		density: 1.1,
		label: 'Rubber',
		category: 'solid',
		material: { color: '#32363c', opacity: 1, metalness: 0, roughness: 0.9, specularIntensity: 0.15, ior: 1.45 },
	},
	{
		id: 'glass',
		density: 2.5,
		label: 'Glass / Acrylic',
		category: 'solid',
		material: { color: '#cfe8f7', opacity: 0.32, metalness: 0, roughness: 0.08, specularIntensity: 1, ior: 1.5 },
	},
	{
		id: 'powder-coated-steel',
		label: 'Powder Coated Steel',
		category: 'textured',
		density: 7.85,
		material: { ...powderStyle(POWDER_STYLES.find(style => style.label === 'Black')!), opacity: 1, ior: 1.5, textureScale: 1 },
	},
	...BODY_TEXTURES.map((entry): MaterialPreset => ({
		id: entry.id,
		label: entry.label,
		category: 'textured',
		material: { ...entry.defaultMaterial },
		density: TEXTURE_DENSITIES[entry.id],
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

export function clampTextureAngle(value: number): number {
	return roundPercent(Math.min(MAX_TEXTURE_ANGLE, Math.max(-MAX_TEXTURE_ANGLE, value)));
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
	const textureAngle = clampTextureAngle(material.textureAngle ?? DEFAULT_TEXTURE_ANGLE);
	return {
		color,
		opacity: clampOpacity(material.opacity),
		metalness: clampUnit(material.metalness),
		roughness: clampUnit(material.roughness),
		specularIntensity: clampUnit(material.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY),
		ior: clampIor(material.ior ?? DEFAULT_IOR),
		...(texture ? { texture, textureScale: clampTextureScale(material.textureScale ?? DEFAULT_TEXTURE_SCALE), ...(textureAngle ? { textureAngle } : {}) } : {}),
	};
}

export function sameBodyMaterial(a: BodyMaterial | undefined, b: BodyMaterial | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const aTexture = a.texture;
	const bTexture = b.texture;
	if (aTexture !== bTexture) return false;
	const placementSame = !aTexture
		|| (Math.abs((a.textureScale ?? DEFAULT_TEXTURE_SCALE) - (b.textureScale ?? DEFAULT_TEXTURE_SCALE)) < 1e-4
			&& Math.abs((a.textureAngle ?? DEFAULT_TEXTURE_ANGLE) - (b.textureAngle ?? DEFAULT_TEXTURE_ANGLE)) < 1e-4);
	return a.color.toLowerCase() === b.color.toLowerCase()
		&& Math.abs(a.opacity - b.opacity) < 1e-4
		&& Math.abs(a.metalness - b.metalness) < 1e-4
		&& Math.abs(a.roughness - b.roughness) < 1e-4
		&& Math.abs((a.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY) - (b.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY)) < 1e-4
		&& Math.abs((a.ior ?? DEFAULT_IOR) - (b.ior ?? DEFAULT_IOR)) < 1e-4
		&& placementSame;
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
	const { opacity, metalness, roughness, specularIntensity, ior, texture, textureScale, textureAngle } = data;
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
	if (textureAngle !== undefined
		&& (typeof textureAngle !== 'number' || !Number.isFinite(textureAngle) || Math.abs(textureAngle) > MAX_TEXTURE_ANGLE)) {
		throw new Error('Invalid body material texture angle.');
	}
	return {
		color,
		opacity,
		metalness,
		roughness,
		...(specularIntensity !== undefined ? { specularIntensity } : {}),
		...(ior !== undefined ? { ior } : {}),
		...(texture ? { texture, textureScale: textureScale ?? DEFAULT_TEXTURE_SCALE, ...(textureAngle ? { textureAngle } : {}) } : {}),
	};
}

export const materialNameLimit = 80;
export const MAX_DENSITY = 25;

/** A density in g/cm³, rounded to a thousandth, or undefined when it is not a positive number up to MAX_DENSITY. */
export function normalizeDensity(value: number): number | undefined {
	return Number.isFinite(value) && value > 0 && value <= MAX_DENSITY ? Math.round(value * 1000) / 1000 || undefined : undefined;
}

export function materialName(value: unknown): string {
	if (typeof value !== 'string') throw new Error('Invalid material name.');
	const name = value.trim().slice(0, materialNameLimit);
	if (!name) throw new Error('Invalid material name.');
	return name;
}

export function isMaterialId(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
}

export function readMaterialId(value: unknown): number {
	if (!isMaterialId(value)) throw new Error('Invalid material identifier.');
	return value;
}

/** Read a document's materials; none when the value is missing. */
export function readMaterials(value: unknown): DocumentMaterial[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error('Invalid materials.');
	const ids = new Set<number>();
	return value.map(entry => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid material.');
		const { id, name, density, ...appearance } = entry as Record<string, unknown>;
		const materialId = readMaterialId(id);
		if (ids.has(materialId)) throw new Error('Duplicate material identifier.');
		ids.add(materialId);
		if (density !== undefined && (typeof density !== 'number' || !Number.isFinite(density) || density <= 0 || density > MAX_DENSITY)) {
			throw new Error('Invalid material density.');
		}
		return { id: materialId, name: materialName(name), ...readBodyMaterial(appearance), ...(density !== undefined ? { density } : {}) };
	});
}

/** How a material looks, without what names it. */
export function materialAppearance(material: DocumentMaterial): BodyMaterial {
	const { id: _id, name: _name, density: _density, ...appearance } = material;
	return appearance;
}

export function nextMaterialId(materials: readonly { id: number }[]): number {
	return materials.reduce((max, material) => Math.max(max, material.id), 0) + 1;
}

/** `name`, or "name (2)", "name (3)"…: the first that no material uses. */
export function uniqueMaterialName(materials: readonly { name: string }[], name: string): string {
	const names = new Set(materials.map(material => material.name));
	if (!names.has(name)) return name;
	const base = name.replace(/\s*\(\d+\)$/, '') || name;
	for (let index = 2; ; index++) {
		const suffix = ` (${index})`;
		const candidate = base.slice(0, materialNameLimit - suffix.length) + suffix;
		if (!names.has(candidate)) return candidate;
	}
}

/** Each body's material, for the bodies that refer to one of `materials`. */
export function resolveBodyMaterials(
	refs: Readonly<Record<number, number>> | undefined,
	materials: readonly DocumentMaterial[] | undefined,
): Record<number, DocumentMaterial> | undefined {
	if (!refs || !materials?.length) return;
	const byId = new Map(materials.map(material => [material.id, material]));
	let resolved: Record<number, DocumentMaterial> | undefined;
	for (const [body, id] of Object.entries(refs)) {
		const material = byId.get(id);
		if (material) (resolved ??= {})[Number(body)] = material;
	}
	return resolved;
}

/** Whether two materials are the same but for their ids: same name, look and density. */
export function sameMaterial(a: DocumentMaterial, b: DocumentMaterial): boolean {
	return a.name === b.name && a.density === b.density && sameBodyMaterial(a, b);
}

/** The document's unchanged copy of a preset: named after it, or "name (N)", with its look and density. */
export function presetCopy(materials: readonly DocumentMaterial[], preset: MaterialPreset): DocumentMaterial | undefined {
	return materials.find(material => material.name.replace(/\s*\(\d+\)$/, '') === preset.label
		&& material.density === preset.density && sameBodyMaterial(material, preset.material));
}

/** The document material a preset gives: its copy in `materials`, or else a new copy added under a name no other material uses. */
export function presetMaterial(materials: DocumentMaterial[], preset: MaterialPreset): DocumentMaterial {
	const existing = presetCopy(materials, preset);
	if (existing) return existing;
	const material: DocumentMaterial = {
		...structuredClone(preset.material), id: nextMaterialId(materials), name: uniqueMaterialName(materials, preset.label), density: preset.density,
	};
	materials.push(material);
	return material;
}
