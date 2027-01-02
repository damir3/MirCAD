/** The sketcher's fonts, in place of its module that loads them for a page: here they are files. */
import { parse, type Font } from 'opentype.js';
import { readFile } from 'node:fs/promises';

// There is no browser to give the fonts of the computer, so the server brings a free family for each of the usual three.
const files = new Map([
	['arial', 'LiberationSans'],
	['liberation sans', 'LiberationSans'],
	['times new roman', 'LiberationSerif'],
	['courier new', 'LiberationMono'],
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
	const name = files.get(family.toLowerCase());
	if (known || !name) return known;
	const style = `${bold ? 'Bold' : ''}${italic ? 'Italic' : ''}` || 'Regular';
	const { buffer, byteOffset, byteLength } = await readFile(new URL(`./fonts/${name}-${style}.ttf`, import.meta.url));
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
export function requestFont(): void {}
