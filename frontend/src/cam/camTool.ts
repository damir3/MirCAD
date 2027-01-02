import { metricThreadSizes } from '../threadCatalog';
import type { ToolShape } from './toolpath';

export const toolKinds = ['flat', 'ball', 'bull', 'vbit', 'drill', 'countersink', 'tap'] as const;
export type ToolKind = typeof toolKinds[number];

export const toolKindLabels: Record<ToolKind, string> = {
	flat: 'Flat End Mill', ball: 'Ball End Mill', bull: 'Bull Nose End Mill', vbit: 'V-Bit',
	drill: 'Drill', countersink: 'Countersink', tap: 'Tap',
};

/** A cutter with its holder. Lengths are in mm and go up from the tip, speeds in rpm, feeds in mm/min. */
export interface CamTool {
	id: number;
	kind: ToolKind;
	/** Absent when the tool goes by its kind and size. */
	name?: string;
	/** Its place in the tool changer, T in G-code. */
	number: number;
	diameter: number;
	/** The corner radius of a bull nose end mill. */
	corner: number;
	/** The angle of the whole point, of the kinds that have one. */
	angle: number;
	/** The diameter of the flat end of a V-bit or a countersink. */
	tip: number;
	/** The pitch of a tap. */
	pitch: number;
	flutes: number;
	/** How far up the flutes go. */
	cutLength: number;
	/** How far it stands out of the holder. */
	stickout: number;
	shank: number;
	holder: { diameter: number; length: number };
	speed: number;
	feed: number;
	plunge: number;
}

export type ToolField = 'corner' | 'angle' | 'tip' | 'pitch';

/** The sizes that only some kinds have. */
export const toolFields: Record<ToolKind, readonly ToolField[]> = {
	flat: [], ball: [], bull: ['corner'], vbit: ['angle', 'tip'], drill: ['angle'], countersink: ['angle', 'tip'], tap: ['pitch'],
};

const nameLimit = 80;
/** The coarse pitch of the largest metric thread that is not larger than a diameter. */
const coarsePitch = (diameter: number) => metricThreadSizes.findLast(([size]) => size <= diameter)?.[1][0][0] ?? 0.25;

const size = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false });

export function toolName(tool: Pick<CamTool, 'kind' | 'name' | 'diameter' | 'corner' | 'angle' | 'pitch'>): string {
	if (tool.name) return tool.name;
	const diameter = size.format(tool.diameter);
	const label = toolKindLabels[tool.kind];
	switch (tool.kind) {
		case 'bull': return `Ø${diameter} R${size.format(tool.corner)} ${label}`;
		case 'vbit': case 'countersink': return `Ø${diameter} ${size.format(tool.angle)}° ${label}`;
		case 'tap': return `M${diameter}×${size.format(tool.pitch)} ${label}`;
		default: return `Ø${diameter} ${label}`;
	}
}

/** Why a tool cannot be as it is, or undefined when it can. */
export function toolProblem(tool: Omit<CamTool, 'id'>): string | undefined {
	const has = (field: ToolField) => toolFields[tool.kind].includes(field);
	const positive: [number, string][] = [
		[tool.diameter, 'The diameter'], [tool.cutLength, 'The cutting length'], [tool.stickout, 'The stickout'], [tool.shank, 'The shank diameter'],
		[tool.holder.diameter, 'The holder diameter'], [tool.holder.length, 'The holder length'],
		[tool.speed, 'The spindle speed'], [tool.feed, 'The cutting feed'], [tool.plunge, 'The plunge feed'],
		...has('pitch') ? [[tool.pitch, 'The pitch'] as [number, string]] : [],
	];
	for (const [value, label] of positive) if (!(value > 0 && value <= 1e6)) return `${label} must be above 0.`;
	if (!Number.isInteger(tool.number) || tool.number < 1 || tool.number > 9999) return 'The tool number must be from 1 to 9999.';
	if (!Number.isInteger(tool.flutes) || tool.flutes < 1 || tool.flutes > 99) return 'The number of flutes must be from 1 to 99.';
	if (has('corner') && !(tool.corner > 0 && tool.corner <= tool.diameter / 2)) return 'The corner radius must be above 0 and fit the diameter.';
	if (has('angle') && !(tool.angle > 0 && tool.angle < 180)) return 'The point angle must be between 0° and 180°.';
	if (has('tip') && !(tool.tip >= 0 && tool.tip < tool.diameter)) return 'The tip must be narrower than the tool.';
	if (tool.cutLength > tool.stickout) return 'The cutting length must not exceed the stickout.';
	return undefined;
}

/** The end of the tool as the simulation cuts with it. */
export function toolShape({ kind, diameter, corner, angle, tip, pitch }: CamTool): ToolShape {
	switch (kind) {
		case 'ball': return { kind, diameter };
		case 'bull': return { kind, diameter, corner };
		case 'vbit': case 'countersink': return { kind: 'cone', diameter, angle, tip };
		case 'drill': return { kind: 'cone', diameter, angle, tip: 0 };
		// A hole is modelled as it is drilled, and the thread in its wall is no cut into the part.
		case 'tap': return { kind: 'flat', diameter: Math.max(diameter / 2, diameter - 1.0825 * pitch) };
		default: return { kind: 'flat', diameter };
	}
}

/** How high the end of the tool, its flutes and the part out of the holder go up from its tip. */
export function toolHeights(tool: CamTool): { end: number; flutes: number; stickout: number } {
	const shape = toolShape(tool);
	const end = shape.kind === 'ball' ? shape.diameter / 2 : shape.kind === 'bull' ? shape.corner
		: shape.kind === 'cone' ? (shape.diameter - shape.tip) / 2 / Math.tan(shape.angle * Math.PI / 360) : 0;
	const flutes = Math.max(tool.cutLength, end);
	return { end, flutes, stickout: Math.max(tool.stickout, flutes) };
}

/** Half of the tool from the side, from the tip up: pairs of a radius and a height. */
export function toolProfile(tool: CamTool): { cutter: [number, number][]; shank: [number, number][]; holder: [number, number][] } {
	const radius = tool.diameter / 2;
	const end: [number, number][] = [];
	const arc = (corner: number) => {
		for (let step = 0; step <= 12; step++) {
			const angle = step / 12 * Math.PI / 2;
			end.push([radius - corner + corner * Math.sin(angle), corner - corner * Math.cos(angle)]);
		}
	};
	const shape = toolShape(tool);
	if (shape.kind === 'ball') arc(radius);
	else if (shape.kind === 'bull') arc(shape.corner);
	else if (shape.kind === 'cone') end.push([shape.tip / 2, 0], [radius, toolHeights(tool).end]);
	else end.push([radius, 0]);
	const { flutes: tall, stickout: top } = toolHeights(tool);
	return {
		cutter: [[0, 0], ...end, [radius, tall], [0, tall]],
		shank: [[0, tall], [tool.shank / 2, tall], [tool.shank / 2, top], [0, top]],
		holder: [[0, top], [tool.holder.diameter / 2, top], [tool.holder.diameter / 2, top + tool.holder.length], [0, top + tool.holder.length]],
	};
}

/** Put a tool of another kind in its place: what both have stays, and what only the new one has gets a usual value. */
export function changeToolKind(tool: CamTool, kind: ToolKind): CamTool {
	const { diameter } = tool;
	return {
		...tool, kind, corner: 0, angle: 0, tip: 0, pitch: 0,
		...(kind === 'bull' ? { corner: Math.round(diameter * 100 / 8) / 100 } : {}),
		...(kind === 'vbit' || kind === 'countersink' ? { angle: 90 } : {}),
		...(kind === 'drill' ? { angle: 118 } : {}),
		...(kind === 'tap' ? { pitch: coarsePitch(diameter) } : {}),
	};
}

function number(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid milling tool.');
	return value;
}

/** Check a tool from a file. */
export function readTool(value: unknown): CamTool {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid milling tool.');
	const data = value as Record<string, unknown>;
	const kind = toolKinds.find(entry => entry === data.kind);
	const holder = data.holder as Record<string, unknown> | null | undefined;
	if (!kind || !holder || typeof holder !== 'object') throw new Error('Invalid milling tool.');
	const id = number(data.id);
	if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) throw new Error('Invalid milling tool.');
	if (data.name !== undefined && typeof data.name !== 'string') throw new Error('Invalid milling tool.');
	const name = toolNameText(data.name);
	const own = (field: ToolField) => toolFields[kind].includes(field) ? number(data[field]) : 0;
	const tool: CamTool = {
		id, kind, ...(name ? { name } : {}), number: number(data.number), diameter: number(data.diameter),
		corner: own('corner'), angle: own('angle'), tip: own('tip'), pitch: own('pitch'),
		flutes: number(data.flutes), cutLength: number(data.cutLength), stickout: number(data.stickout), shank: number(data.shank),
		holder: { diameter: number(holder.diameter), length: number(holder.length) },
		speed: number(data.speed), feed: number(data.feed), plunge: number(data.plunge),
	};
	const problem = toolProblem(tool);
	if (problem) throw new Error(`Invalid milling tool. ${problem}`);
	return tool;
}

/** A name as it is stored, or undefined for none. */
export function toolNameText(value: string | undefined): string | undefined {
	return value?.trim().slice(0, nameLimit) || undefined;
}
