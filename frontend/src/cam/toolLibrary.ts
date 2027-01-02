import { changeToolKind, readTool, type CamTool, type ToolKind } from './camTool';

/** The tools of this browser. Documents hold copies of those they use. */
export interface ToolLibrary {
	nextId: number;
	tools: CamTool[];
}

export const toolLibraryStorageKey = 'mircad-tool-library';
const fileFormat = 'mircad-tools';

/** How fast the edge of a starter tool goes, in m/min, and the fastest spindle it is set for. */
const edgeSpeed = 100, topSpeed = 12000;

/** A tool with usual proportions. Its speeds are careful ones to start from, not ones for a material. */
export function newTool(id: number, number: number, kind: ToolKind, diameter: number): CamTool {
	const round = (value: number, step: number) => Math.max(step, Math.round(value / step) * step);
	const long = kind === 'drill' || kind === 'tap';
	const flutes = kind === 'drill' || kind === 'ball' ? 2 : kind === 'tap' ? 3 : kind === 'vbit' ? 1 : diameter < 3 ? 2 : 3;
	const cutLength = round(long ? diameter * 6 + 6 : diameter * 2.5 + 2, 1);
	const shank = kind === 'drill' || diameter >= 6 ? diameter : Math.max(3, Math.ceil(diameter));
	const speed = kind === 'tap' ? 300 : Math.min(topSpeed, round(edgeSpeed * 1000 / (Math.PI * diameter) / (kind === 'drill' ? 2 : 1), 100));
	const feed = round(speed * flutes * diameter * (kind === 'drill' ? 0.008 : 0.004), 10);
	const tool = changeToolKind({
		id, kind: 'flat', number, diameter, corner: 0, angle: 0, tip: 0, pitch: 0, flutes, cutLength, stickout: cutLength + round(diameter + 8, 1), shank,
		holder: { diameter: Math.max(25, round(shank * 2.5, 1)), length: 40 },
		speed, feed, plunge: kind === 'drill' ? feed : round(feed / 3, 10),
	}, kind);
	return kind === 'tap' ? { ...tool, feed: tool.speed * tool.pitch, plunge: tool.speed * tool.pitch } : tool;
}

/** What a browser starts with. */
export function starterLibrary(): ToolLibrary {
	const tools: CamTool[] = [];
	const add = (kind: ToolKind, diameters: readonly number[], change: Partial<CamTool> = {}) => {
		for (const diameter of diameters) tools.push({ ...newTool(tools.length + 1, tools.length + 1, kind, diameter), ...change });
	};
	add('flat', [1, 2, 3, 4, 5, 6, 8, 10, 12]);
	add('ball', [2, 3, 4, 6]);
	add('vbit', [6], { angle: 60 });
	add('vbit', [6], { angle: 90 });
	add('drill', [1, 2, 2.5, 3, 3.3, 4, 4.2, 5, 6, 6.8, 8, 8.5, 10, 10.2, 12, 13]);
	return { nextId: tools.length + 1, tools };
}

/** The tools of a library file or of the storage. Fails when one of them is broken. */
export function readLibrary(text: string): CamTool[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error('This is not a tool library file.');
	}
	const { format, tools } = (data ?? {}) as Record<string, unknown>;
	if (format !== fileFormat || !Array.isArray(tools)) throw new Error('This is not a tool library file.');
	return tools.map(readTool);
}

export const writeLibrary = (tools: readonly CamTool[]): string => JSON.stringify({ format: fileFormat, version: 1, tools }, undefined, '\t');

export function addTools(library: ToolLibrary, tools: readonly CamTool[]): ToolLibrary {
	return { nextId: library.nextId + tools.length, tools: [...library.tools, ...tools.map((tool, index) => ({ ...structuredClone(tool), id: library.nextId + index }))] };
}

/** The library of this browser; the starter one before it is first changed, or when it cannot be read. */
export function loadLibrary(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = globalThis.localStorage): ToolLibrary {
	let saved: string | null | undefined;
	try {
		saved = storage?.getItem(toolLibraryStorageKey);
		if (typeof saved === 'string') return addTools({ nextId: 1, tools: [] }, readLibrary(saved));
	} catch {
		// The next change writes over it, and it may be one of a later version.
		if (saved) try { storage?.setItem(`${toolLibraryStorageKey}-unreadable`, saved); } catch { /* There is no room for a copy. */ }
	}
	return starterLibrary();
}

/** Returns whether the browser kept it. */
export function storeLibrary({ tools }: ToolLibrary, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): boolean {
	try {
		storage?.setItem(toolLibraryStorageKey, writeLibrary(tools));
		return Boolean(storage);
	} catch {
		return false;
	}
}
