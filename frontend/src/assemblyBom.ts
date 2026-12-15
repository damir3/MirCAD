import type { Occurrence } from './assembly';
import { type BodyMaterial, matchingMaterialPreset, materialPresetById } from './materials';

/** A part as the BOM sees it. */
export interface BomPart {
	id: number;
	name: string;
	/** Its bodies, by id. */
	bodies: readonly number[];
	materials?: Readonly<Record<number, BodyMaterial>>;
	/** Each body's volume in mm³; missing or null where it is not known. */
	volumes?: ReadonlyMap<number, number | null>;
}

export interface BomRow {
	item: number;
	part: number;
	name: string;
	quantity: number;
	bodies: number;
	/** One part's volume in mm³, when every body's is known. */
	volume?: number;
	/** Its bodies' appearance: a preset's name, a colour, or Mixed. */
	appearance: string;
}

/** What an appearance is called: its preset's label, or its colour. */
export function appearanceName(material: BodyMaterial | undefined): string {
	const preset = matchingMaterialPreset(material);
	if (preset === 'default') return 'Default';
	if (preset === 'custom') return material!.color.toUpperCase();
	return materialPresetById(preset)?.label ?? preset;
}

/** One row per part the components use, in the order parts are first used. */
export function bom(occurrences: readonly Pick<Occurrence, 'part'>[], parts: readonly BomPart[]): BomRow[] {
	const counts = new Map<number, number>();
	for (const occurrence of occurrences) {
		counts.set(occurrence.part, (counts.get(occurrence.part) ?? 0) + 1);
	}
	const rows: BomRow[] = [];
	for (const [id, quantity] of counts) {
		const part = parts.find(entry => entry.id === id);
		if (!part) continue;
		const volumes = part.bodies.map(body => part.volumes?.get(body));
		const appearances = new Set(part.bodies.map(body => appearanceName(part.materials?.[body])));
		rows.push({
			item: rows.length + 1, part: id, name: part.name, quantity, bodies: part.bodies.length,
			...volumes.length && volumes.every(volume => typeof volume === 'number') ? { volume: (volumes as number[]).reduce((sum, value) => sum + value, 0) } : {},
			appearance: appearances.size > 1 ? 'Mixed' : [...appearances][0] ?? '',
		});
	}
	return rows;
}

function csvField(value: string | number): string {
	const text = String(value);
	return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The BOM as CSV, volumes in mm³ to 3 decimals. */
export function bomCsv(rows: readonly BomRow[]): string {
	const lines = [['Item', 'Part', 'Quantity', 'Bodies', 'Volume (mm³)', 'Total volume (mm³)', 'Appearance']];
	for (const row of rows) {
		lines.push([
			String(row.item), row.name, String(row.quantity), String(row.bodies),
			row.volume === undefined ? '' : row.volume.toFixed(3),
			row.volume === undefined ? '' : (row.volume * row.quantity).toFixed(3),
			row.appearance,
		]);
	}
	return lines.map(line => line.map(csvField).join(',')).join('\r\n') + '\r\n';
}
