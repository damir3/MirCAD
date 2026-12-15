import { Matrix4 } from 'three';
import { addOccurrence, emptyAssembly, matrixPose } from './assembly';
import { partName, partRecord, singlePartDocument, type MircadDocumentFile } from './mircadDocument';
import type { ImportedStep, ImportedStepBody } from './modelProtocol';
import { emptyProject, type Project } from './project';

const bodyNameLimit = 120;

/** A part that starts from imported bodies, each a STEP Import feature named as the file names it. */
function importedProject(bodies: readonly ImportedStepBody[]): Project {
	const project = emptyProject();
	project.features = bodies.map(({ record }, index) => ({ kind: 'step_import', id: index + 1, record }));
	project.bodyNames = Object.fromEntries(bodies.flatMap(({ name }, index) => {
		const label = name.trim().slice(0, bodyNameLimit);
		return label ? [[index + 1, label]] : [];
	}));
	return project;
}

/**
 * The document a STEP file opens as: one part with every body, or, for an assembly, a part per
 * product with bodies of its own and the assembly placing them, shown in Assembly.
 */
export function stepDocument(imported: ImportedStep): MircadDocumentFile {
	const layout = imported.assembly;
	if (!layout) return singlePartDocument(importedProject(imported.bodies));
	const taken = new Map<string, number>();
	const parts = layout.parts.map((part, index) => {
		const base = part.name.trim() ? partName(part.name) : `Part ${index + 1}`;
		const count = (taken.get(base) ?? 0) + 1;
		taken.set(base, count);
		const name = count > 1 ? partName(`${base} (${count})`) : base;
		return partRecord(index + 1, name, importedProject(part.bodies.map(body => imported.bodies[body])));
	});
	const assembly = emptyAssembly();
	for (const component of layout.components) {
		addOccurrence(assembly, component.part + 1, matrixPose(new Matrix4().fromArray(component.matrix)));
	}
	return { parameters: [], parts, activePart: parts[0]?.id ?? 1, assembly, mode: 'assembly' };
}
