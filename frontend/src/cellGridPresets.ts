import { cellGridClips, cellGridHasCorners, cellGridKeepOutClips, cellGridShapes, type CellGridSettings } from './modelProtocol';

/**
 * Cell Grid presets: the built-in ones, and the user's own, kept in this browser for every
 * project. A grid stores its values, never a preset: the preset it shows is the one whose
 * every value it has, so deleting a preset leaves grids as they were, shown as Custom.
 */

export type BuiltInCellGridPresetId = 'vent' | 'honeycomb' | 'voronoi' | 'square' | 'round';

/**
 * Starting points for common grids, sized for FDM printing: webs of three or more 0.4 mm
 * perimeters and holes that bridge cleanly. A preset sets only the cell's own parameters:
 * never the profiles, bodies, anchor, mode, depth or left-out cells.
 */
export const builtInCellGridPresets: Record<BuiltInCellGridPresetId, { name: string; values: Partial<CellGridSettings> }> = {
	vent: { name: 'Vent Grille', values: { shape: 'hexagon', cellSize: 5, web: 1.2, margin: 3, cornerRadius: 0, angle: 0, clip: 'whole' } },
	honeycomb: { name: 'Lightweight Honeycomb', values: { shape: 'hexagon', cellSize: 10, web: 2, margin: 4, cornerRadius: 0, angle: 0, clip: 'snap', snapInset: 0 } },
	voronoi: { name: 'Voronoi', values: { shape: 'voronoi', cellSize: 8, web: 1.5, irregularity: 0.7, cornerRadius: 1, margin: 3, angle: 0, clip: 'free' } },
	square: { name: 'Square Grid', values: { shape: 'square', cellSize: 4, web: 1.5, margin: 3, cornerRadius: 0, angle: 0, clip: 'whole' } },
	round: { name: 'Round Perforation', values: { shape: 'circle', cellSize: 3, web: 1.5, margin: 3, angle: 0, clip: 'whole' } },
};

export interface CellGridPreset {
	id: string;
	name: string;
	values: Partial<CellGridSettings>;
	builtIn: boolean;
}

/** What this browser keeps: the user's presets, and the built-in ones they deleted. */
export interface CellGridPresetStore {
	custom: { id: string; name: string; values: Partial<CellGridSettings> }[];
	hidden: BuiltInCellGridPresetId[];
}

export const cellGridPresetStorageKey = 'mircad.cellGridPresets';
export const maxCellGridPresetName = 60;

export function emptyCellGridPresetStore(): CellGridPresetStore {
	return { custom: [], hidden: [] };
}

const numberKeys = ['cellSize', 'web', 'margin', 'angle', 'snapInset', 'cornerRadius', 'sides', 'irregularity'] as const;

/** A preset's values as saved, if every one is a value the grid takes; sketch cells never. */
function validValues(raw: unknown): Partial<CellGridSettings> | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const values = raw as Record<string, unknown>;
	const shape = values.shape;
	if (typeof shape !== 'string' || !(cellGridShapes as readonly string[]).includes(shape) || shape === 'sketch') return undefined;
	const result: Partial<CellGridSettings> = { shape: shape as CellGridSettings['shape'] };
	for (const key of numberKeys) {
		if (!(key in values)) continue;
		const value = values[key];
		if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
		result[key] = value;
	}
	for (const [key, allowed] of [['clip', cellGridClips], ['keepOutClip', cellGridKeepOutClips]] as const) {
		if (!(key in values)) continue;
		const value = values[key];
		if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) return undefined;
		(result as Record<string, unknown>)[key] = value;
	}
	return result;
}

/** The store as saved, keeping every entry that still reads: a damaged one is dropped. */
export function readCellGridPresetStore(raw: string | null | undefined): CellGridPresetStore {
	const store = emptyCellGridPresetStore();
	if (!raw) return store;
	let parsed: unknown;
	try { parsed = JSON.parse(raw); } catch { return store; }
	if (!parsed || typeof parsed !== 'object') return store;
	const { custom, hidden } = parsed as { custom?: unknown; hidden?: unknown };
	if (Array.isArray(custom)) {
		for (const entry of custom) {
			if (!entry || typeof entry !== 'object') continue;
			const { id, name, values } = entry as Record<string, unknown>;
			const valid = validValues(values);
			if (typeof id !== 'string' || !id || typeof name !== 'string' || !name.trim() || !valid) continue;
			if (store.custom.some(other => other.id === id)) continue;
			store.custom.push({ id, name: name.trim().slice(0, maxCellGridPresetName), values: valid });
		}
	}
	if (Array.isArray(hidden)) {
		store.hidden = [...new Set(hidden.filter((id): id is BuiltInCellGridPresetId => typeof id === 'string' && id in builtInCellGridPresets))];
	}
	return store;
}

/** The presets offered: the built-in ones not deleted, then the user's in the order saved. */
export function cellGridPresetList(store: CellGridPresetStore): CellGridPreset[] {
	const builtIn = (Object.keys(builtInCellGridPresets) as BuiltInCellGridPresetId[])
		.filter(id => !store.hidden.includes(id))
		.map(id => ({ id, ...builtInCellGridPresets[id], builtIn: true }));
	return [...builtIn, ...store.custom.map(entry => ({ ...entry, builtIn: false }))];
}

/** The first preset whose every value these settings have: none means Custom. */
export function cellGridPresetOf(settings: CellGridSettings, presets = cellGridPresetList(emptyCellGridPresetStore())): CellGridPreset | undefined {
	return presets.find(({ values }) => Object.entries(values).every(([key, value]) => {
		const own = settings[key as keyof CellGridSettings];
		return typeof value === 'number' ? Math.abs((own as number) - value) < 1e-9 : own === value;
	}));
}

/**
 * The values a preset of these settings keeps: the cell's own, those its shape and clipping
 * use. Not the Voronoi seed (a preset is a kind of grid, not one layout), and nothing for
 * sketch cells, whose cell is a profile of the project.
 */
export function cellGridPresetValues(settings: CellGridSettings): Partial<CellGridSettings> | undefined {
	const { shape } = settings;
	if (shape === 'sketch') return undefined;
	const snapping = settings.clip === 'snap' || settings.keepOutClip === 'snap';
	return {
		shape, cellSize: settings.cellSize, web: settings.web, margin: settings.margin, angle: settings.angle,
		clip: settings.clip, keepOutClip: settings.keepOutClip,
		...(snapping ? { snapInset: settings.snapInset } : {}),
		...(cellGridHasCorners(shape) ? { cornerRadius: settings.cornerRadius } : {}),
		...(shape === 'polygon' ? { sides: settings.sides } : {}),
		...(shape === 'voronoi' ? { irregularity: settings.irregularity } : {}),
	};
}

const sameName = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

/** The preset offered under this name, if any: saving under it replaces it. */
export function cellGridPresetNamed(store: CellGridPresetStore, name: string): CellGridPreset | undefined {
	return cellGridPresetList(store).find(preset => sameName(preset.name, name));
}

/** Save these settings as a preset named `name`, in place of any offered under that name. */
export function saveCellGridPreset(store: CellGridPresetStore, name: string, settings: CellGridSettings, id = newPresetId()): { store: CellGridPresetStore; preset: CellGridPreset } {
	const trimmed = name.trim().slice(0, maxCellGridPresetName);
	const values = cellGridPresetValues(settings);
	if (!trimmed) throw new Error('Name the preset.');
	if (!values) throw new Error('Sketch cells cannot be saved as a preset: their cell is a profile of this project.');
	const replaced = cellGridPresetNamed(store, trimmed);
	const hidden = replaced?.builtIn ? [...store.hidden, replaced.id as BuiltInCellGridPresetId] : store.hidden;
	const custom = store.custom.filter(entry => entry.id !== replaced?.id);
	const entry = { id, name: trimmed, values };
	return { store: { custom: [...custom, entry], hidden }, preset: { ...entry, builtIn: false } };
}

/** Delete a preset: the user's is gone, a built-in one hidden until restored. */
export function deleteCellGridPreset(store: CellGridPresetStore, id: string): CellGridPresetStore {
	if (id in builtInCellGridPresets) {
		return { ...store, hidden: store.hidden.includes(id as BuiltInCellGridPresetId) ? store.hidden : [...store.hidden, id as BuiltInCellGridPresetId] };
	}
	return { ...store, custom: store.custom.filter(entry => entry.id !== id) };
}

/** Bring back every deleted built-in preset; the user's own stay. */
export function restoreCellGridPresets(store: CellGridPresetStore): CellGridPresetStore {
	return { ...store, hidden: [] };
}

function newPresetId(): string {
	return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The presets kept in this browser; none when storage is unavailable. */
export function loadCellGridPresets(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): CellGridPresetStore {
	try { return readCellGridPresetStore(storage?.getItem(cellGridPresetStorageKey)); } catch { return emptyCellGridPresetStore(); }
}

/** Keep the presets in this browser; false when storage refused them. */
export function storeCellGridPresets(store: CellGridPresetStore, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): boolean {
	try {
		storage?.setItem(cellGridPresetStorageKey, JSON.stringify(store));
		return Boolean(storage);
	} catch {
		return false;
	}
}
