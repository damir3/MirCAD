import { Matrix4 } from 'three';
import { addOccurrence, emptyAssembly, matrixPose } from './assembly';
import { partName, partRecord, singlePartDocument, type MircadDocumentFile } from './mircadDocument';
import { splitBodyId, type ImportedStep, type ImportedStepBody } from './modelProtocol';
import { emptyProject, type Project, type StepImportFeature } from './project';
import { importGroup } from './itemGroups';
import { MATERIAL_PRESETS, materialName, nextMaterialId, normalizeBodyMaterial, normalizeDensity, sameMaterial, uniqueMaterialName, type DocumentMaterial } from './materials';

/** Share the document's palette across parts and repeated imports. A style can
 * supply a colour without claiming a physical material or a density. */
function assignMaterials(project: Project, id: number, bodies: readonly ImportedStepBody[], materials: DocumentMaterial[]): void {
	const assigned = new Map<string, number>();
	bodies.forEach(({ material }, index) => {
		if (!material) return;
		const key = JSON.stringify(material);
		let ref = assigned.get(key);
		if (ref === undefined) {
			const label = material.name?.trim();
			const color = material.color && '#' + material.color.map(c => c.toString(16).padStart(2, '0')).join('');
			const preset = MATERIAL_PRESETS.find(p => p.label.toLowerCase() === label?.toLowerCase());
			const appearance = normalizeBodyMaterial({
				...(color ? { color, metalness: 0, roughness: 0.6 } : preset?.material ?? MATERIAL_PRESETS[0].material),
				opacity: material.opacity ?? 1,
			});
			const density = normalizeDensity(material.density ?? 0);
			const name = materialName([label ?? 'STEP', color].filter(Boolean).join(' '));
			const candidate = { ...appearance, name, ...(density && { density }), id: 0 };
			ref = materials.find(m => sameMaterial(m, candidate))?.id;
			if (ref === undefined) {
				ref = nextMaterialId(materials);
				materials.push({ ...candidate, id: ref, name: uniqueMaterialName(materials, name) });
			}
			assigned.set(key, ref);
		}
		(project.bodyMaterials ??= {})[splitBodyId(id, index)] = ref;
	});
	if (materials.length) project.materials = materials;
}

const bodyNameLimit = 120;

/**
 * A STEP Import feature `id` of the file's bodies, and their names as the file has them, by the
 * bodies the feature makes.
 */
export function stepImportFeature(id: number, bodies: readonly ImportedStepBody[]): { feature: StepImportFeature; bodyNames: Record<number, string> } {
	return {
		feature: { kind: 'step_import', id, records: bodies.map(({ record }) => record) },
		bodyNames: Object.fromEntries(bodies.flatMap(({ name }, index) => {
			const label = name.trim().slice(0, bodyNameLimit);
			return label ? [[splitBodyId(id, index), label]] : [];
		})),
	};
}

/** Names and groups, in a part, the bodies that a file brings, and returns the operation that makes them, for the timeline. */
export function importIntoProject(project: Project, id: number, bodies: readonly ImportedStepBody[], fileName: string): StepImportFeature {
	const { feature, bodyNames } = stepImportFeature(id, bodies);
	const name = fileName.replace(/\.(step|stp)$/i, '').trim().slice(0, bodyNameLimit);
	if (name) feature.name = name;
	const group = importGroup(id, bodies.length, project.groups, name);
	if (group) project.groups = [...project.groups ?? [], group];
	if (Object.keys(bodyNames).length) project.bodyNames = { ...project.bodyNames, ...bodyNames };
	assignMaterials(project, id, bodies, [...project.materials ?? []]);
	return feature;
}

/** A part that starts from imported bodies, in one STEP Import feature called `name`, grouped as `name` when several. */
function importedProject(bodies: readonly ImportedStepBody[], name: string, materials: DocumentMaterial[] = []): Project {
	const project = emptyProject();
	const { feature, bodyNames } = stepImportFeature(1, bodies);
	const label = name.trim().slice(0, bodyNameLimit);
	if (label) feature.name = label;
	project.features = [feature];
	project.bodyNames = bodyNames;
	assignMaterials(project, feature.id, bodies, materials);
	const group = importGroup(feature.id, bodies.length, undefined, name);
	if (group) project.groups = [group];
	return project;
}

/**
 * The document a STEP file opens as: one part with every body, or, for an assembly, a part per
 * product with bodies of its own and the assembly placing them, shown in Assembly.
 */
export function stepDocument(imported: ImportedStep, fileName = ''): MircadDocumentFile {
	const layout = imported.assembly;
	if (!layout) return singlePartDocument(importedProject(imported.bodies, fileName));
	const materials: DocumentMaterial[] = [];
	const taken = new Map<string, number>();
	const parts = layout.parts.map((part, index) => {
		const base = part.name.trim() ? partName(part.name) : `Part ${index + 1}`;
		const count = (taken.get(base) ?? 0) + 1;
		taken.set(base, count);
		const name = count > 1 ? partName(`${base} (${count})`) : base;
		return partRecord(index + 1, name, importedProject(part.bodies.map(body => imported.bodies[body]), name, materials));
	});
	const assembly = emptyAssembly();
	for (const component of layout.components) {
		addOccurrence(assembly, component.part + 1, matrixPose(new Matrix4().fromArray(component.matrix)));
	}
	return { parameters: [], ...(materials.length ? { materials } : {}), parts, activePart: parts[0]?.id ?? 1, assembly, mode: 'assembly' };
}
