import { Matrix4 } from 'three';
import { addOccurrence, emptyAssembly, matrixPose } from './assembly';
import { partName, partRecord, singlePartDocument, type MircadDocumentFile } from './mircadDocument';
import { splitBodyId, type ImportedStep, type ImportedStepBody } from './modelProtocol';
import { emptyProject, type Project, type StepImportFeature } from './project';
import { importGroup } from './itemGroups';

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
	return feature;
}

/** A part that starts from imported bodies, in one STEP Import feature called `name`, grouped as `name` when several. */
function importedProject(bodies: readonly ImportedStepBody[], name: string): Project {
	const project = emptyProject();
	const { feature, bodyNames } = stepImportFeature(1, bodies);
	const label = name.trim().slice(0, bodyNameLimit);
	if (label) feature.name = label;
	project.features = [feature];
	project.bodyNames = bodyNames;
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
	const taken = new Map<string, number>();
	const parts = layout.parts.map((part, index) => {
		const base = part.name.trim() ? partName(part.name) : `Part ${index + 1}`;
		const count = (taken.get(base) ?? 0) + 1;
		taken.set(base, count);
		const name = count > 1 ? partName(`${base} (${count})`) : base;
		return partRecord(index + 1, name, importedProject(part.bodies.map(body => imported.bodies[body]), name));
	});
	const assembly = emptyAssembly();
	for (const component of layout.components) {
		addOccurrence(assembly, component.part + 1, matrixPose(new Matrix4().fromArray(component.matrix)));
	}
	return { parameters: [], parts, activePart: parts[0]?.id ?? 1, assembly, mode: 'assembly' };
}
