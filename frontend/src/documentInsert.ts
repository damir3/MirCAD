import { Box3, Vector3 } from 'three';
import { emptyAssembly, nextJointIndex, nextOccurrenceIndex, poseMatrix, type Assembly, type Joint, type Occurrence, type Vec3 } from './assembly';
import { renamedConstruction } from './construction';
import type { MeshData } from './meshData';
import { nextMaterialId, sameMaterial, uniqueMaterialName, type DocumentMaterial } from './materials';
import { copyPartName, nextPartId, partName, partRecord, type MircadDocument, type PartRecord } from './mircadDocument';
import { mapSketchExpressions, renameExpression, usedParameters, type Expressions, type ProjectParameter } from './parameters';
import { activeFeatureCount, type TimelineMarker } from './partBuildService';
import type { Project, StepImportFeature } from './project';

/** The document a file is inserted into: its parameters, materials, parts and assembly. */
export interface InsertTarget {
	parameters: readonly ProjectParameter[];
	materials?: readonly DocumentMaterial[];
	parts: readonly PartRecord[];
	assembly?: Readonly<Assembly>;
	/** The active part as it is being edited: its record in `parts` has only a current id and name. */
	active?: PartState;
}

/** A part's modeling data and how much of its timeline is built. */
export interface PartState {
	id: number;
	project: Project;
	marker: TimelineMarker;
}

/** The document after inserting a file, and what came in. */
export interface Insertion {
	parameters: ProjectParameter[];
	materials: DocumentMaterial[];
	parts: PartRecord[];
	assembly: Assembly;
	/** The new parts' ids, in the file's order. */
	newParts: number[];
	/** The parts already here that the file has too: its components are more copies of them. */
	reused: PartState[];
	/** The new components' ids. */
	components: number[];
	/** The file's meshes, for its parts to refer to. */
	meshes?: ReadonlyMap<string, MeshData>;
	/** The file's parameters that came in under another name, as `[from, to]`. */
	renamed: [string, string][];
	/** The file's parameters that were added, under their names here. */
	added: string[];
}

function renameAll(expressions: Expressions | undefined, renames: ReadonlyMap<string, string>): Expressions | undefined {
	return expressions && Object.fromEntries(Object.entries(expressions).map(([field, expression]) => [field, renameExpression(expression, renames)]));
}

/**
 * Rename parameters through the parts and the assembly's joints. Parts and the assembly that use
 * none of the renamed parameters are kept as they are; the others are new copies.
 */
export function renameDocumentParameters(parts: readonly PartRecord[], assembly: Assembly | undefined, renames: ReadonlyMap<string, string>) {
	const mentions = (value: unknown) => usedParameters(value, [...renames.keys()].map(name => ({ name, expression: '' }))).length > 0;
	const renamedParts = parts.map(part => {
		const { construction, features, sections, sketches, sheetRule } = part.project;
		return renames.size && mentions({ construction, features, sections, sketches, sheetRule })
			? partRecord(part.id, part.name, renamedProject(part.project, renames), part.scene) : part;
	});
	let renamedAssembly = assembly;
	if (assembly && renames.size && mentions(assembly.joints.map(joint => joint.expressions))) {
		renamedAssembly = structuredClone(assembly);
		for (const joint of renamedAssembly.joints) {
			if (joint.expressions) joint.expressions = renameAll(joint.expressions, renames) as Joint['expressions'];
		}
	}
	return { parts: renamedParts, assembly: renamedAssembly };
}

/** A part's project with its expressions using the parameters' names here. */
export function renamedProject(project: Project, renames: ReadonlyMap<string, string>): Project {
	const copy = structuredClone(project);
	if (!renames.size) return copy;
	for (const feature of copy.features) {
		if (feature.expressions) feature.expressions = renameAll(feature.expressions, renames);
	}
	copy.construction = copy.construction.map(item => renamedConstruction(item, renames));
	for (const section of copy.sections ?? []) {
		if (section.expressions) section.expressions = renameAll(section.expressions, renames);
	}
	if (copy.sheetRule?.expressions) copy.sheetRule.expressions = renameAll(copy.sheetRule.expressions, renames);
	for (const sketch of copy.sketches) {
		sketch.snapshot = mapSketchExpressions(sketch.snapshot, expression => renameExpression(expression, renames));
	}
	return copy;
}

/**
 * Bring a file's parameters in. A parameter with the same name and expression is shared; one whose
 * name is taken by a different parameter comes in under a new name. That can change the expressions
 * of others that use it, so they are compared again until nothing changes.
 */
function mergeParameters(target: readonly ProjectParameter[], source: readonly ProjectParameter[]) {
	const existing = new Map(target.map(parameter => [parameter.name, parameter]));
	const taken = new Set([...target, ...source].map(parameter => parameter.name));
	const renames = new Map<string, string>();
	const freeName = (name: string) => {
		let index = 2;
		while (taken.has(`${name}_${index}`)) index++;
		taken.add(`${name}_${index}`);
		return `${name}_${index}`;
	};
	for (let changed = true; changed;) {
		changed = false;
		for (const parameter of source) {
			const here = existing.get(parameter.name);
			if (!here || renames.has(parameter.name) || here.expression === renameExpression(parameter.expression, renames)) continue;
			renames.set(parameter.name, freeName(parameter.name));
			changed = true;
		}
	}
	const added = source.flatMap(parameter => {
		if (existing.has(parameter.name) && !renames.has(parameter.name)) return [];
		return [{ ...structuredClone(parameter), name: renames.get(parameter.name) ?? parameter.name, expression: renameExpression(parameter.expression, renames) }];
	});
	return { parameters: [...structuredClone([...target]), ...added], renames, added };
}

/**
 * Bring a file's materials in. One with the same name, look and density as a material here is shared; the
 * others are added under new ids, and under new names where theirs are taken.
 */
function mergeMaterials(target: readonly DocumentMaterial[], source: readonly DocumentMaterial[]) {
	const materials = structuredClone([...target]);
	const ids = new Map<number, number>();
	for (const material of source) {
		const same = target.find(here => sameMaterial(here, material));
		if (same) {
			ids.set(material.id, same.id);
			continue;
		}
		const id = nextMaterialId(materials);
		materials.push({ ...structuredClone(material), id, name: uniqueMaterialName(materials, material.name) });
		ids.set(material.id, id);
	}
	return { materials, ids };
}

/** A part's project with its bodies and its sheet metal rule referring to the materials by their ids here. */
function remapMaterials(source: Project, ids: ReadonlyMap<number, number>): Project {
	let project = source;
	if (source.sheetRule?.material !== undefined) {
		const { material, ...rule } = source.sheetRule;
		const id = ids.get(material);
		project = { ...source, sheetRule: { ...rule, ...(id === undefined ? {} : { material: id }) } };
	}
	if (!project.bodyMaterials) return project;
	const refs = Object.entries(project.bodyMaterials).flatMap(([body, material]) => {
		const id = ids.get(material);
		return id === undefined ? [] : [[Number(body), id] as const];
	});
	const { bodyMaterials: _refs, ...rest } = project;
	return refs.length ? { ...rest, bodyMaterials: Object.fromEntries(refs) } : rest;
}

/** The STEP Import that a part consists of, or undefined when anything else shapes its bodies. */
function soleImport({ project, marker }: Omit<PartState, 'id'>): StepImportFeature | undefined {
	const [feature, ...others] = project.features;
	if (feature?.kind !== 'step_import' || others.length || feature.suppressed || !activeFeatureCount(project, marker)) return undefined;
	return feature;
}

function sameRecords(a: readonly Uint8Array[], b: readonly Uint8Array[]): boolean {
	return a.length === b.length && a.every((record, index) => record.length === b[index].length && record.every((byte, at) => byte === b[index][at]));
}

/** A name without the number that a browser adds to a file downloaded again, or MirCAD to a name that is taken. */
const unnumbered = (name: string) => name.replace(/\s*\(\d+\)$/, '') || name;

/**
 * The part here that a part of a STEP file came in as before, if its bodies are still the file's. The
 * operation keeps the name it came with when the part is renamed. The name counts, as different products
 * can have the same shape.
 */
function importedBefore(target: InsertTarget, part: PartRecord, name: string): PartState | undefined {
	const incoming = soleImport({ project: part.project, marker: undefined });
	if (!incoming) return undefined;
	const wanted = incoming.name ?? name;
	const same = target.parts.flatMap(({ id, name, project, scene }) => {
		const state = target.active?.id === id ? target.active : { id, project, marker: scene?.timelineMarkerAfterId };
		const feature = soleImport(state);
		const known = feature?.name ?? name;
		return feature && unnumbered(known) === unnumbered(wanted) && sameRecords(feature.records, incoming.records) ? [{ state, known }] : [];
	});
	return (same.find(({ known }) => known === wanted) ?? same[0])?.state;
}

/**
 * Insert a document into another: its parts come in after the others, under names not yet taken,
 * and its assembly's components, joints, rigid groups and motion links join this assembly. A file
 * with no assembly places each of its parts once, where it was modelled. Exploded views stay behind.
 *
 * The file's grounded components stay grounded only when this assembly has no components yet;
 * otherwise what comes in is free, to be moved into place. `name` names the part of a single-part
 * file, which is how STEP parts are named. With `imported`, for a STEP file, a part that came in from
 * it before and has not been changed since is used again.
 */
export function insertDocument(target: InsertTarget, source: MircadDocument, options: { name?: string; imported?: boolean } = {}): Insertion {
	const { parameters, renames, added } = mergeParameters(target.parameters, source.parameters);
	const { materials, ids: materialIds } = mergeMaterials(target.materials ?? [], source.materials ?? []);
	const parts = [...target.parts];
	const partIds = new Map<number, number>();
	const newParts: number[] = [];
	const reused = new Map<number, PartState>();
	for (const part of source.parts) {
		const wanted = source.parts.length === 1 && options.name?.trim() ? partName(options.name) : part.name;
		const before = options.imported ? importedBefore(target, part, wanted) : undefined;
		if (before) {
			reused.set(before.id, before);
			partIds.set(part.id, before.id);
			continue;
		}
		const id = nextPartId(parts);
		const name = parts.some(entry => entry.name === wanted) ? copyPartName(parts, wanted) : wanted;
		parts.push(partRecord(id, name, remapMaterials(renamedProject(part.project, renames), materialIds), part.scene));
		partIds.set(part.id, id);
		newParts.push(id);
	}

	const assembly: Assembly = structuredClone(target.assembly ?? emptyAssembly()) as Assembly;
	const keepGrounded = !assembly.occurrences.length;
	const from = source.assembly?.occurrences.length ? source.assembly : undefined;
	const occurrenceIds = new Map<number, number>();
	const sourceOccurrences: Occurrence[] = from
		? from.occurrences.filter(occurrence => partIds.has(occurrence.part))
		: source.parts.map((part, index) => ({ id: -1 - index, part: part.id, index: 1, pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] }, grounded: index === 0 }));
	for (const occurrence of sourceOccurrences) {
		const id = assembly.nextId++;
		occurrenceIds.set(occurrence.id, id);
		const part = partIds.get(occurrence.part)!;
		const copy: Occurrence = { ...structuredClone(occurrence), id, part };
		if (reused.has(part)) copy.index = nextOccurrenceIndex(assembly, part);
		if (!keepGrounded || !occurrence.grounded) delete copy.grounded;
		assembly.occurrences.push(copy);
	}

	if (from) {
		const jointIds = new Map<number, number>();
		const jointBase = nextJointIndex(assembly) - 1;
		for (const joint of from.joints) {
			const child = occurrenceIds.get(joint.child.occurrence), parent = occurrenceIds.get(joint.parent.occurrence);
			if (child === undefined || parent === undefined) continue;
			const id = assembly.nextId++;
			jointIds.set(joint.id, id);
			const copy: Joint = {
				...structuredClone(joint), id, index: joint.index + jointBase,
				child: { ...structuredClone(joint.child), occurrence: child },
				parent: { ...structuredClone(joint.parent), occurrence: parent },
			};
			if (copy.expressions) copy.expressions = renameAll(copy.expressions, renames) as Joint['expressions'];
			assembly.joints.push(copy);
		}
		const groupBase = assembly.rigidGroups.reduce((max, group) => Math.max(max, group.index), 0);
		for (const group of from.rigidGroups) {
			const members = group.members.flatMap(member => {
				const occurrence = occurrenceIds.get(member.occurrence);
				return occurrence === undefined ? [] : [{ occurrence, pose: structuredClone(member.pose) }];
			});
			if (members.length < 2) continue;
			assembly.rigidGroups.push({ ...structuredClone(group), id: assembly.nextId++, index: group.index + groupBase, members });
		}
		const linkBase = assembly.motionLinks.reduce((max, link) => Math.max(max, link.index), 0);
		for (const link of from.motionLinks) {
			const driver = jointIds.get(link.driver.joint), driven = jointIds.get(link.driven.joint);
			if (driver === undefined || driven === undefined) continue;
			assembly.motionLinks.push({
				...structuredClone(link), id: assembly.nextId++, index: link.index + linkBase,
				driver: { ...link.driver, joint: driver }, driven: { ...link.driven, joint: driven },
			});
		}
	}

	return {
		parameters, materials, parts, assembly,
		newParts,
		reused: [...reused.values()],
		components: [...occurrenceIds.values()],
		renamed: [...renames],
		added: added.map(parameter => parameter.name),
		...(source.meshes?.size ? { meshes: source.meshes } : {}),
	};
}

/**
 * How far to move the components of an insertion to set them down to the right of what is there.
 * `bounds` builds a part that came in and gives its box. Undefined when either side has no extent.
 */
export async function besideOffset({ parts, parameters, newParts, reused, components, assembly }: Insertion, taken: () => Box3,
	bounds: (project: Project, marker: TimelineMarker) => Promise<Box3>): Promise<Vec3 | undefined> {
	const boxes = new Map<number, Box3>();
	for (const id of newParts) {
		const part = parts.find(entry => entry.id === id)!;
		boxes.set(id, await bounds({ ...part.project, parameters }, part.scene?.timelineMarkerAfterId));
	}
	for (const { id, project, marker } of reused) boxes.set(id, await bounds({ ...project, parameters }, marker));
	const added = new Box3();
	for (const { id, part, pose } of assembly.occurrences) {
		const box = boxes.get(part);
		if (components.includes(id) && box && !box.isEmpty()) added.union(box.clone().applyMatrix4(poseMatrix(pose)));
	}
	const now = taken();
	if (added.isEmpty() || now.isEmpty()) return undefined;
	const gap = Math.max(5, now.getSize(new Vector3()).length() * 0.05);
	return [now.max.x + gap - added.min.x, 0, 0];
}

/** Move components by `delta`, as when what was inserted is set down beside the rest. */
export function moveComponents(assembly: Assembly, ids: readonly number[], delta: Vec3): void {
	const moved = new Set(ids);
	for (const occurrence of assembly.occurrences) {
		if (!moved.has(occurrence.id)) continue;
		occurrence.pose.position = occurrence.pose.position.map((value, axis) => value + delta[axis]) as Vec3;
	}
}
