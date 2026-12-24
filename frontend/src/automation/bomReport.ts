import { bom } from '../assemblyBom';
import { resolveBodyMaterials } from '../materials';
import type { DocumentSource, PartGeometry, PartSource } from './documentReport';
import { sizedBodies, type EditHost } from './partEdit';

const rounded = (value: number | undefined, name: string) => value === undefined ? {} : { [name]: Math.round(value * 1e4) / 1e4 || 0 };

/** What the assembly is made of, as the Bill of Materials lists it: a row for each part, without suppressed components. */
export async function bomReport(host: Pick<EditHost, 'sizes'>, { assembly }: DocumentSource, partSource: (id: number) => PartSource, geometry: (part: PartSource) => Promise<PartGeometry>): Promise<Record<string, unknown>> {
	const placed = assembly?.occurrences.filter(({ suppressed }) => !suppressed) ?? [];
	const failures: string[] = [];
	const parts = [];
	for (const id of new Set(placed.map(({ part }) => part))) {
		const part = partSource(id);
		const built = await geometry(part);
		if (built.failure) failures.push(`${part.name}: ${built.failure}`);
		const sized = await sizedBodies(host, part, built);
		parts.push({
			id, name: part.name, bodies: [...sized.keys()], materials: resolveBodyMaterials(part.project.bodyMaterials, part.project.materials),
			sizes: new Map([...sized].map(([body, { size }]) => [body, size ?? null])),
		});
	}
	const rows = bom(placed, parts);
	const known = rows.length > 0 && rows.every(({ mass }) => mass !== undefined);
	return {
		rows: rows.map(({ volume, mass, area, appearance, ...row }) => ({ ...row, ...rounded(volume, 'volume'), ...rounded(mass, 'mass'), ...rounded(area, 'area'), ...(appearance ? { appearance } : {}) })),
		components: placed.length,
		// The mass is known when every part has it.
		...(known ? rounded(rows.reduce((total, { mass, quantity }) => total + mass! * quantity, 0), 'totalMass') : {}),
		...(failures.length ? { buildFailures: failures } : {}),
	};
}
