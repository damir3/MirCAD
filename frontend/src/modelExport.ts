import { Color, SRGBColorSpace } from 'three';
import type { AssemblyBodies } from '../../web/pkg/mircad_kernel.js';
import type { BodyMaterial } from './materials';
import { NO_SOLIDS_TO_EXPORT, type AssemblyExportFormat, type AssemblyExportSpec, type ExportedModel } from './modelProtocol';
import { export3mf, export3mfParts, exportStl, placedBodies, printLayout, solidsOf, type PrintablePart } from './printExport';

/** A body to export, with its look when it has a material. */
export interface ExportBody {
	record: Uint8Array;
	name: string;
	/** sRGB from 0 to 1, and opacity. */
	color?: [number, number, number, number];
}

export interface ExportPart {
	id: number;
	name: string;
	bodies: readonly ExportBody[];
}

export interface ExportComponent {
	/** The part's id. */
	part: number;
	name: string;
	/** A column-major 4×4 matrix. */
	pose: number[];
}

/** How a file shows a material. */
export function exportColor(material: Pick<BodyMaterial, 'color' | 'opacity'> | undefined): Pick<ExportBody, 'color'> {
	if (!material) return {};
	const { r, g, b } = new Color(material.color).getRGB(new Color(), SRGBColorSpace);
	return { color: [r, g, b, material.opacity] };
}

/** Parts placed by components, as the kernel exports them; undefined when no component has a body. Without components, the one part itself. */
export function exportSpec(name: string, parts: readonly ExportPart[], components?: readonly ExportComponent[]): AssemblyExportSpec | undefined {
	const records: Uint8Array[] = [];
	const recordIndex = new Map<Uint8Array, number>();
	const partIndex = new Map<number, number>();
	const specParts: AssemblyExportSpec['parts'] = [];
	for (const part of parts) {
		if (!part.bodies.length) continue;
		partIndex.set(part.id, specParts.length);
		specParts.push({
			name: part.name,
			bodies: part.bodies.map(({ record, ...body }) => {
				if (!recordIndex.has(record)) recordIndex.set(record, records.push(record) - 1);
				return { record: recordIndex.get(record)!, ...body };
			}),
		});
	}
	const placed = components?.flatMap(({ part, ...component }) => {
		const index = partIndex.get(part);
		return index === undefined ? [] : [{ part: index, ...component }];
	});
	return (placed ?? specParts).length ? { name, records, parts: specParts, components: placed ?? [] } : undefined;
}

const unmoved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Writes a file of bodies that the kernel reads into `bodies`. */
export function exportBodies(bodies: AssemblyBodies, format: AssemblyExportFormat, spec: AssemblyExportSpec): ExportedModel {
	const indices = spec.records.map(record => bodies.add(record));
	if (format === 'step') {
		const parts = spec.parts.map(part => ({ name: part.name, bodies: part.bodies.map(body => ({ body: indices[body.record], name: body.name, color: body.color })) }));
		return { contents: bodies.step(JSON.stringify({ name: spec.name, parts, components: spec.components })) };
	}
	const meshes = new Map<number, { positions: Float64Array; indices: Uint32Array }>();
	const mesh = (record: number) => {
		let found = meshes.get(record);
		if (!found) {
			const printed = bodies.print_mesh(indices[record]);
			try {
				found = { positions: printed.positions(), indices: printed.indices() };
			} finally {
				printed.free();
			}
			meshes.set(record, found);
		}
		return found;
	};
	const alone = !spec.components.length;
	const components = alone ? spec.parts.map((part, index) => ({ part: index, name: part.name, pose: unmoved })) : spec.components;
	const solids = solidsOf({ parts: spec.parts, components }, spec.records.map((_, record) => bodies.is_surface(indices[record])));
	if (!solids.components.length) throw new Error(NO_SOLIDS_TO_EXPORT);
	const parts: PrintablePart[] = solids.parts.map(part => ({ name: part.name, bodies: part.bodies.map(body => ({ name: body.name, ...mesh(body.record) })) }));
	const items = format === '3mf-print'
		? printLayout(parts, parts.map((_, index) => solids.components.filter(component => component.part === index).length))
		: solids.components.map(component => ({ part: component.part, transform: component.pose }));
	const contents = format === 'stl' ? exportStl(placedBodies(parts, items))
		// A slicer takes the bodies of a part one by one, as the export of the Model workspace gives them.
		: alone && format === '3mf' ? export3mf(parts.flatMap(part => part.bodies)) : export3mfParts(parts, items);
	return { contents, surfaces: solids.surfaces };
}
