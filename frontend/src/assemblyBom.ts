import type { Occurrence } from './assembly';
import type { DocumentMaterial } from './materials';
import type { BodySize } from './modelProtocol';

/** A part as the BOM sees it. */
export interface BomPart {
	id: number;
	name: string;
	/** Its bodies, by id. */
	bodies: readonly number[];
	/** Its bodies' materials, by body. */
	materials?: Readonly<Record<number, DocumentMaterial>>;
	/** Each body's volume or area; missing or null where it is not known. */
	sizes?: ReadonlyMap<number, BodySize | null>;
}

export interface BomRow {
	item: number;
	part: number;
	name: string;
	quantity: number;
	bodies: number;
	/** One part's volume in mm³, when it has solids and every body's size is known. */
	volume?: number;
	/** One part's mass in grams, when its volume and its solids' densities are known. */
	mass?: number;
	/** The area of one part's surfaces in mm², when it has them and every body's size is known. */
	area?: number;
	/** Its bodies' appearance: their material's name, Default, or Mixed. */
	appearance: string;
}

/** What an appearance is called: its material's name, or Default for the theme's. */
export function appearanceName(material: DocumentMaterial | undefined): string {
	return material?.name ?? 'Default';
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
		const sizes = part.bodies.map(body => ({ size: part.sizes?.get(body), density: part.materials?.[body]?.density }));
		const appearances = new Set(part.bodies.map(body => appearanceName(part.materials?.[body])));
		const known = sizes.every(({ size }) => size);
		const solids = sizes.flatMap(({ size, density }) => size?.volume === undefined ? [] : [{ volume: size.volume, density }]);
		const areas = sizes.flatMap(({ size }) => size?.area ?? []);
		const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
		rows.push({
			item: rows.length + 1, part: id, name: part.name, quantity, bodies: part.bodies.length,
			...known && solids.length ? { volume: sum(solids.map(solid => solid.volume)) } : {},
			// mm³ × g/cm³ / 1000 = g.
			...known && solids.length && solids.every(solid => solid.density !== undefined) ? { mass: sum(solids.map(solid => solid.volume * solid.density! / 1000)) } : {},
			...known && areas.length ? { area: sum(areas) } : {},
			appearance: appearances.size > 1 ? 'Mixed' : [...appearances][0] ?? '',
		});
	}
	return rows;
}

function csvField(value: string | number): string {
	const text = String(value);
	return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const csv = (lines: readonly string[][]) => lines.map(line => line.map(csvField).join(',')).join('\r\n') + '\r\n';

/** The BOM as CSV, volumes in mm³ and masses in grams to 3 decimals; with areas in mm² when parts have surfaces. */
export function bomCsv(rows: readonly BomRow[]): string {
	const surfaces = rows.some(row => row.area !== undefined);
	const lines = [['Item', 'Part', 'Quantity', 'Bodies', 'Volume (mm³)', 'Total volume (mm³)', 'Mass (g)', 'Total mass (g)',
		...surfaces ? ['Surface area (mm²)', 'Total surface area (mm²)'] : [], 'Appearance']];
	for (const row of rows) {
		lines.push([
			String(row.item), row.name, String(row.quantity), String(row.bodies),
			row.volume === undefined ? '' : row.volume.toFixed(3),
			row.volume === undefined ? '' : (row.volume * row.quantity).toFixed(3),
			row.mass === undefined ? '' : row.mass.toFixed(3),
			row.mass === undefined ? '' : (row.mass * row.quantity).toFixed(3),
			...surfaces ? [row.area?.toFixed(3) ?? '', row.area === undefined ? '' : (row.area * row.quantity).toFixed(3)] : [],
			row.appearance,
		]);
	}
	return csv(lines);
}

/** A body of a part as the part's own BOM sees it. */
export interface BomBody {
	name: string;
	material?: DocumentMaterial;
	/** Its volume or area; missing or null where it is not known. */
	size?: BodySize | null;
}

export interface BodyBomRow {
	item: number;
	name: string;
	/** In mm³, when known. */
	volume?: number;
	/** In grams, when the volume and the material's density are known. */
	mass?: number;
	/** A surface's area in mm², when known. */
	area?: number;
	/** Its material's name, or Default. */
	appearance: string;
	/** Its material's color; missing for the theme's look. */
	color?: string;
}

/** One row per body of a part, in their order. */
export function bodyBom(bodies: readonly BomBody[]): BodyBomRow[] {
	return bodies.map(({ name, material, size }, index) => ({
		item: index + 1, name,
		...size,
		// mm³ × g/cm³ / 1000 = g.
		...size?.volume !== undefined && material?.density !== undefined ? { mass: size.volume * material.density / 1000 } : {},
		appearance: appearanceName(material),
		...material ? { color: material.color } : {},
	}));
}

/** The part's BOM as CSV, in the same units as the assembly's. */
export function bodyBomCsv(rows: readonly BodyBomRow[]): string {
	const surfaces = rows.some(row => row.area !== undefined);
	return csv([
		['Item', 'Body', 'Volume (mm³)', 'Mass (g)', ...surfaces ? ['Surface area (mm²)'] : [], 'Appearance'],
		...rows.map(row => [String(row.item), row.name, row.volume?.toFixed(3) ?? '', row.mass?.toFixed(3) ?? '',
			...surfaces ? [row.area?.toFixed(3) ?? ''] : [], row.appearance]),
	]);
}
