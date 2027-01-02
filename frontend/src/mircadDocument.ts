import { readAssembly, type Assembly, type WorkspaceMode } from './assembly';
import { camIsEmpty, readCam, type CamData } from './cam/camData';
import type { MeshData } from './meshData';
import { readMaterials, type DocumentMaterial } from './materials';
import { readParameters, type ProjectParameter } from './parameters';
import { usesSheetMetal } from './sheetRule';
import { emptyProject, readProjectData, readSceneCamera, type Project, type ProjectFile, type ProjectScene } from './project';

/**
 * One part of a document. A record is never changed in place: renaming a part or storing the
 * active part's edits makes a new record, so history entries can share the records they hold.
 */
export interface PartRecord {
	readonly id: number;
	readonly name: string;
	/** The part's modeling data. Its `parameters` stay empty and it has no `materials`: the document owns them. */
	readonly project: Project;
	/** The camera, visibility and timeline marker last used while the part was active. */
	readonly scene?: ProjectScene;
}

export interface MircadDocument {
	parameters: ProjectParameter[];
	/** The materials the parts' bodies refer to. */
	materials?: DocumentMaterial[];
	parts: readonly PartRecord[];
	activePart: number;
	/** Where the parts are placed. A document has no assembly until Assembly mode is first used. */
	assembly?: Assembly;
	/** View of the whole assembly, independent of every part's scene. */
	assemblyCamera?: ProjectScene['camera'];
	/** What Manufacture keeps. A document has none until it has a setup or a tool. */
	cam?: CamData;
	/** View of Manufacture. */
	camCamera?: ProjectScene['camera'];
	/** The workspace the document was saved in. */
	mode?: WorkspaceMode;
	/** The tools it was saved with; those for solids when it does not say. */
	toolset?: Toolset;
	/** The meshes the parts refer to, by their hashes. */
	meshes?: ReadonlyMap<string, MeshData>;
}

/** Which tools the Model workspace shows: those for solids, those of Surface, or those of Sheet Metal. */
export type Toolset = 'solid' | 'surface' | 'sheet';

export interface MircadDocumentFile extends MircadDocument {
	/** Set when the file names no part, as a STEP file of one part: its part takes the file's name. */
	nameFromFile?: true;
}

export const documentVersion = 6;
/** The version of a document with meshes, which earlier builds cannot read. */
export const meshDocumentVersion = 7;
/** The version of a document with milling setups or tools, which earlier builds would drop without a word. */
export const camDocumentVersion = 8;
export const isDocumentVersion = (version: unknown): boolean => version === documentVersion || version === meshDocumentVersion || version === camDocumentVersion;
export const partNameLimit = 120;

export function partName(value: unknown): string {
	if (typeof value !== 'string') throw new Error('Invalid part name.');
	const name = value.trim().slice(0, partNameLimit);
	if (!name) throw new Error('Invalid part name.');
	return name;
}

export function nextPartId(parts: readonly PartRecord[]): number {
	return parts.reduce((max, part) => Math.max(max, part.id), 0) + 1;
}

/** The first unused name of the form "Part N". */
export function nextPartName(parts: readonly PartRecord[], base = 'Part'): string {
	const names = new Set(parts.map(part => part.name));
	for (let index = parts.length + 1; ; index++) {
		const name = `${base} ${index}`;
		if (!names.has(name)) return name;
	}
}

/** A name for a copy of `name` that no other part uses: "Name (2)", "Name (3)"… */
export function copyPartName(parts: readonly PartRecord[], name: string): string {
	const names = new Set(parts.map(part => part.name));
	const base = name.replace(/\s*\(\d+\)$/, '') || name;
	for (let index = 2; ; index++) {
		const suffix = ` (${index})`;
		const candidate = base.slice(0, partNameLimit - suffix.length) + suffix;
		if (!names.has(candidate)) return candidate;
	}
}

/** Store a part's working project: copy it and leave the parameters and materials to the document. */
export function partRecord(id: number, name: string, project: Project, scene?: ProjectScene): PartRecord {
	const { scene: _scene, materials: _materials, ...data } = project as ProjectFile;
	return {
		id, name,
		project: { ...structuredClone(data), parameters: [] },
		...(scene ? { scene: structuredClone(scene) } : {}),
	};
}

/** A working copy of a stored part that carries the document's parameters and materials. */
export function partProject(part: PartRecord, parameters: readonly ProjectParameter[], materials?: readonly DocumentMaterial[]): Project {
	return {
		...structuredClone(part.project), parameters: structuredClone([...parameters]),
		...(materials?.length ? { materials: structuredClone([...materials]) } : {}),
	};
}

export function emptyDocument(name = 'Part 1'): MircadDocument {
	return { parameters: [], parts: [partRecord(1, name, emptyProject())], activePart: 1 };
}

/** Wrap a single-part project, as read from a STEP file. */
export function singlePartDocument(project: ProjectFile, name = 'Part 1', meshes?: ReadonlyMap<string, MeshData>): MircadDocumentFile {
	const { scene, parameters, materials, ...data } = project;
	return {
		parameters,
		...(materials?.length ? { materials } : {}),
		parts: [partRecord(1, partName(name), { ...data, parameters: [] }, scene)],
		activePart: 1,
		nameFromFile: true,
		...(meshes?.size ? { meshes } : {}),
	};
}

export function activePartRecord(document: MircadDocument): PartRecord {
	const part = document.parts.find(entry => entry.id === document.activePart);
	if (!part) throw new Error('The active part is missing.');
	return part;
}

/** The active part as a single project with the document's parameters and the part's scene. */
export function activeProjectFile(document: MircadDocument): ProjectFile {
	const part = activePartRecord(document);
	return { ...partProject(part, document.parameters, document.materials), ...(part.scene ? { scene: structuredClone(part.scene) } : {}) };
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MirCAD document.');
	return value as Record<string, unknown>;
}

function partId(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) {
		throw new Error('Invalid part identifier.');
	}
	return value;
}

/**
 * Validate the metadata of a document. Each imported solid's record sits in its own file
 * block, and its feature names that block in `recordBlock`, or its blocks in order in
 * `recordBlocks` where it holds several solids. `meshes` are those of the file.
 */
export function readDocumentData(value: unknown, records: ReadonlyMap<number, Uint8Array>, meshes: ReadonlyMap<string, MeshData> = new Map()): MircadDocument {
	const data = object(value);
	if (data.format !== 'mircad' || !isDocumentVersion(data.version)) throw new Error('Unsupported MirCAD file version.');
	if (!Array.isArray(data.parts) || !data.parts.length) throw new Error('A MirCAD document needs at least one part.');
	const parameters = readParameters(data.parameters);
	const materials = readMaterials(data.materials);
	const materialIds = new Set(materials.map(material => material.id));
	const ids = new Set<number>();
	const used = new Set<number>();
	const parts = data.parts.map((value): PartRecord => {
		const entry = object(value);
		const id = partId(entry.id);
		if (ids.has(id)) throw new Error('Duplicate part identifier.');
		ids.add(id);
		const project = object(entry.project);
		if ('parameters' in project || 'materials' in project || 'scene' in project || 'format' in project || 'version' in project) {
			throw new Error('Invalid MirCAD part.');
		}
		const features = Array.isArray(project.features) ? project.features.map(value => {
			const feature = object(value);
			if (feature.kind !== 'step_import') return feature;
			const { recordBlock, recordBlocks, ...rest } = feature;
			const blocks = recordBlocks === undefined ? [recordBlock] : recordBlock === undefined ? recordBlocks : undefined;
			if ('record' in rest || 'records' in rest || !Array.isArray(blocks) || !blocks.length) {
				throw new Error('Missing or invalid imported STEP solid.');
			}
			return {
				...rest,
				records: blocks.map(block => {
					const record = typeof block === 'number' ? records.get(block) : undefined;
					if (!record || used.has(block as number)) throw new Error('Missing or invalid imported STEP solid.');
					used.add(block as number);
					return record;
				}),
			};
		}) : project.features;
		const { scene, ...read } = readProjectData({ ...project, features, format: 'mircad', version: 5, parameters: [], scene: entry.scene });
		// A body whose material the document does not have gets the default look.
		if (read.bodyMaterials) {
			const kept = Object.entries(read.bodyMaterials).filter(([, material]) => materialIds.has(material));
			if (kept.length) read.bodyMaterials = Object.fromEntries(kept.map(([body, material]) => [Number(body), material]));
			else delete read.bodyMaterials;
		}
		if (read.sheetRule?.material !== undefined && !materialIds.has(read.sheetRule.material)) delete read.sheetRule.material;
		return { id, name: partName(entry.name), project: read, ...(scene ? { scene } : {}) };
	});
	if (used.size !== records.size) throw new Error('Unexpected imported STEP solid in the MirCAD document.');
	const meshesUsed = usedMeshes(parts);
	if (meshesUsed.size && data.version === documentVersion) throw new Error('Unsupported MirCAD file version.');
	for (const hash of meshesUsed) if (!meshes.has(hash)) throw new Error('A mesh is missing in the MirCAD document.');
	if (meshes.size !== meshesUsed.size) throw new Error('Unexpected mesh in the MirCAD document.');
	const activePart = partId(data.activePart);
	if (!ids.has(activePart)) throw new Error('The active part is missing.');
	if (data.cam !== undefined && data.version !== camDocumentVersion) throw new Error('Unsupported MirCAD file version.');
	const cam = data.cam === undefined ? undefined : readCam(data.cam, ids);
	if (data.mode !== undefined && data.mode !== 'model' && data.mode !== 'assembly' && data.mode !== 'manufacture') throw new Error('Invalid workspace mode.');
	if (data.toolset !== undefined && data.toolset !== 'solid' && data.toolset !== 'surface' && data.toolset !== 'sheet') throw new Error('Invalid toolset.');
	return {
		parameters, parts, activePart,
		...(materials.length ? { materials } : {}),
		...(data.assembly === undefined ? {} : { assembly: readAssembly(data.assembly, ids) }),
		...(data.assemblyCamera === undefined ? {} : { assemblyCamera: readSceneCamera(data.assemblyCamera) }),
		...(camIsEmpty(cam) ? {} : { cam }),
		...(data.camCamera === undefined ? {} : { camCamera: readSceneCamera(data.camCamera) }),
		...(data.mode === 'assembly' || data.mode === 'manufacture' ? { mode: data.mode } : {}),
		...(data.toolset === 'surface' || data.toolset === 'sheet' ? { toolset: data.toolset } : {}),
		...(meshes.size ? { meshes } : {}),
	};
}

/** The hashes of the meshes that the parts refer to. */
export function usedMeshes(parts: readonly Pick<PartRecord, 'project'>[]): Set<string> {
	return new Set(parts.flatMap(({ project }) => (project.references ?? []).map(({ mesh }) => mesh)));
}

/**
 * Metadata for a file. Imported solid records leave the metadata: `addRecord` stores
 * each one and returns the block that holds it.
 */
export function documentMetadata(document: MircadDocument, addRecord: (record: string | Uint8Array) => number): Record<string, unknown> {
	const cam = camIsEmpty(document.cam) ? undefined : document.cam;
	return {
		format: 'mircad',
		version: cam ? camDocumentVersion : usedMeshes(document.parts).size ? meshDocumentVersion : documentVersion,
		parameters: document.parameters,
		...(document.materials?.length ? { materials: document.materials } : {}),
		activePart: document.activePart,
		...(document.assembly ? { assembly: document.assembly } : {}),
		...(document.assemblyCamera ? { assemblyCamera: document.assemblyCamera } : {}),
		...(cam ? { cam, ...(document.camCamera ? { camCamera: document.camCamera } : {}) } : {}),
		// Earlier builds refuse the mode, so a document they can read never names it.
		...(document.mode === 'assembly' || (document.mode === 'manufacture' && cam) ? { mode: document.mode } : {}),
		// Builds without sheet metal refuse its toolset, so a document they can read never names it.
		...(document.toolset === 'surface' || (document.toolset === 'sheet' && document.parts.some(({ project }) => usesSheetMetal(project)))
			? { toolset: document.toolset } : {}),
		parts: document.parts.map(({ id, name, project, scene }) => {
			const { format: _format, version: _version, parameters: _parameters, materials: _materials, ...data } = project;
			return {
				id, name, scene,
				project: {
					...data,
					features: data.features.map(feature => {
						if (feature.kind !== 'step_import') return feature;
						const { records, ...rest } = feature;
						const blocks = records.map(record => addRecord(record));
						return blocks.length === 1 ? { ...rest, recordBlock: blocks[0] } : { ...rest, recordBlocks: blocks };
					}),
				},
			};
		}),
	};
}
