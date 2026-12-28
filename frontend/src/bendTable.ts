import { csv } from './csv';
import type { FlatPattern } from './modelProtocol';

/** A bend as the person at the press brake needs it: lengths in mm, the angle in degrees. */
export interface BendRow {
	number: number;
	direction: 'Up' | 'Down';
	angle: number;
	/** The inner radius. */
	radius: number;
	kFactor: number;
	length: number;
	/** How much of the flat sheet the bend takes. */
	allowance: number;
}

export function bendRows({ bends, kFactor }: Pick<FlatPattern, 'bends' | 'kFactor'>): BendRow[] {
	return bends.map(({ ends: [a, b], angle, radius, width, up }, index) => ({
		number: index + 1, direction: up ? 'Up' : 'Down', angle, radius, kFactor,
		length: Math.hypot(b[0] - a[0], b[1] - a[1]), allowance: width,
	}));
}

export function bendTableCsv(flat: Pick<FlatPattern, 'bends' | 'kFactor'>): string {
	return csv([
		['Bend', 'Direction', 'Angle (°)', 'Inner radius (mm)', 'K factor', 'Length (mm)', 'Bend allowance (mm)'],
		...bendRows(flat).map(row => [String(row.number), row.direction,
			...[row.angle, row.radius, row.kFactor, row.length, row.allowance].map(value => String(Number(value.toFixed(3))))]),
	]);
}

/** The size of the blank to cut the pattern from. */
export function flatSize({ bounds: [least, greatest] }: Pick<FlatPattern, 'bounds'>): [number, number] {
	return [greatest[0] - least[0], greatest[1] - least[1]];
}

/** What the files of a flat pattern are called: the part, the thickness of its sheet and how many to cut. */
export function flatFileName(part: string, { thickness }: Pick<FlatPattern, 'thickness'>, quantity: number): string {
	return `${fileName(part)} T${Number(thickness.toFixed(3))} x${quantity}`;
}

/** What the file of a sheet with parts laid out on it is called. */
export function sheetFileName(part: string, { thickness }: Pick<FlatPattern, 'thickness'>, size: readonly [number, number]): string {
	return `${fileName(part)} nest ${size.map(side => Number(side.toFixed(2))).join('x')} T${Number(thickness.toFixed(3))}`;
}

const fileName = (part: string) => part.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim() || 'part';
