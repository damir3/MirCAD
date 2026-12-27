/** The sketcher's fonts, in place of its module that loads them for a page: here they are files. */
import { parse, type Font } from 'opentype.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

// The npm package ships the Liberation families. Local builds use the sketcher's fonts.
const files = new Map([
	['arial', ['Arial', 'LiberationSans']],
	['times new roman', ['TimesNewRoman', 'LiberationSerif']],
	['courier new', ['CourierNew', 'LiberationMono']],
]);
const loaded = new Map<string, Font>();
const key = (family: string, bold: boolean, italic: boolean) => `${family}_${bold}_${italic}`;

/** The font itself if it is loaded, never another one in its place. */
export function getLoadedFont(family = 'Arial', bold = false, italic = false): Font | null {
	return loaded.get(key(family, bold, italic)) ?? null;
}

/** The font, or while it is not loaded any other one that is. */
export function getFontSync(family = 'Arial', bold = false, italic = false): Font | null {
	return getLoadedFont(family, bold, italic) ?? loaded.values().next().value ?? null;
}

/** Null if this very font cannot be had: only those that come with MirCAD can. */
export async function loadFontAsync(family = 'Arial', bold = false, italic = false): Promise<Font | null> {
	const known = getLoadedFont(family, bold, italic);
	const names = files.get(family.toLowerCase());
	if (known || !names) return known;
	const [name, liberation] = names;
	const style = `${bold ? 'Bold' : ''}${italic ? 'Italic' : ''}`;
	const original = new URL(`./fonts/${name}${style && `-${style}`}.ttf`, import.meta.url);
	const alternate = new URL(`./fonts/${liberation}-${style || 'Regular'}.ttf`, import.meta.url);
	const { buffer, byteOffset, byteLength } = await readFile(existsSync(original) ? original : alternate);
	const font = parse(buffer.slice(byteOffset, byteOffset + byteLength) as ArrayBuffer);
	loaded.set(key(family, bold, italic), font);
	return font;
}

// The panels of the sketcher come along with its sketches, though nothing shows them.
export const AVAILABLE_FONTS: readonly never[] = [];
export const isLocalFontAccessSupported = () => false;
export const querySystemFonts = async (): Promise<never[]> => [];
export const loadFontFromFile = () => Promise.reject(new Error('There is no page to load a font for.'));
export function setOnFontLoaded(): void {}
