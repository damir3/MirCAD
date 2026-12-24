import { Box3 } from 'three';
import { occurrenceName, poseMatrix } from '../assembly';
import { besideOffset, insertDocument, moveComponents, type Insertion, type InsertTarget } from '../documentInsert';
import { resolveBodyMaterials } from '../materials';
import type { MircadDocument } from '../mircadDocument';
import { exportColor, exportSpec, type ExportPart } from '../modelExport';
import type { AssemblyExportFormat, AssemblyExportSpec, ExportedModel, ImportedStepBody } from '../modelProtocol';
import { toBase64 } from './base64';
import { bodyNames, type PartGeometry, type PartSource } from './documentReport';
import { bodyBounds } from './geometryQuery';
import type { AssemblyHost } from './assemblyEdit';
import { editPart } from './partEdit';
import { AgentError, maxFileSize, type AgentStatus, type ExportRequest, type FileUse, type MadeFile } from './protocol';

/** What the commands for files need of the application. */
export interface FileHost extends AssemblyHost {
	status(): AgentStatus | Promise<AgentStatus>;
	/**
	 * Opens a file in place of the document, and waits for the build. False if the document stayed.
	 * `asking` is called when the user is asked about unsaved changes first.
	 */
	openFile(file: File, options: { asking(): void; signal?: AbortSignal }): Promise<boolean>;
	/** Puts an empty document in place of this one. The rest is as for `openFile`. */
	newDocument(options: { asking(): void; signal?: AbortSignal }): Promise<boolean>;
	/** The bodies of a STEP file. */
	readBodies(file: File): Promise<ImportedStepBody[]>;
	/** A MirCAD or STEP file as a document; `name` is for its only part, `imported` tells that it is a STEP file. */
	readDocument(file: File): Promise<{ document: MircadDocument; name?: string; imported: boolean }>;
	/** What a file is inserted into. */
	insertTarget(): InsertTarget;
	/** Takes in what an insertion made, as one undoable step. False if it could not. */
	insert(insertion: Insertion, label: string): boolean;
	/** The document as a file. Fails with `busy` when it cannot be saved now. */
	saveCopy(): Promise<ArrayBuffer>;
	exportBodies(format: AssemblyExportFormat, spec: AssemblyExportSpec): Promise<ExportedModel>;
}

type Built = <T>(work: Promise<T>) => Promise<T>;
type Geometry = (part: PartSource) => Promise<PartGeometry>;

const cancelled = () => new AgentError('failed', 'Cancelled. Nothing was changed.');

function checkFree(host: FileHost, signal?: AbortSignal): void {
	if (signal?.aborted) throw cancelled();
	const reason = host.blocked();
	if (reason) throw new AgentError('busy', `${reason} Nothing was changed.`);
}

/** A file that cannot be read is the file's fault, and is said as such. */
async function reading<T>(file: File, work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		throw error instanceof AgentError ? error : new AgentError('failed', `${file.name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Replaces the document. When the user is asked first, says so at once: they may take their time. */
function replaceDocument(host: FileHost, replace: (options: { asking(): void; signal?: AbortSignal }) => Promise<boolean>, { before, done, failed }: { before: string; done: object; failed: string }, signal?: AbortSignal): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const asking = () => reject(new AgentError('needs_user', `The document has unsaved changes, so MirCAD now asks the user whether to save them before ${before}. `
			+ 'Tell the user to answer there and wait for them; then get_status shows which document is open. If they chose Cancel, leave it.'));
		Promise.resolve().then(() => replace({ asking, signal })).then(async replaced => {
			const status = await host.status();
			if (replaced) resolve({ ...done, ...status });
			else reject(signal?.aborted ? cancelled() : new AgentError('failed', `${failed} MirCAD says: ${status.build.message}`));
		}).catch(reject);
	});
}

function openDocument(host: FileHost, file: File, signal?: AbortSignal): Promise<Record<string, unknown>> {
	return replaceDocument(host, options => reading(file, Promise.resolve().then(() => host.openFile(file, options))),
		{ before: `${file.name} is opened`, done: { opened: file.name }, failed: `${file.name} was not opened.` }, signal);
}

/** Puts an empty document in place of this one. */
export async function newDocument(host: FileHost, signal?: AbortSignal): Promise<Record<string, unknown>> {
	checkFree(host, signal);
	return replaceDocument(host, options => host.newDocument(options), { before: 'a new one is made', done: { created: true }, failed: 'The new document was not made.' }, signal);
}

async function addBodies(host: FileHost, file: File, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const bodies = await reading(file, host.readBodies(file));
	return editPart(host, {
		expectedVersion: host.document().version, label: `Import ${file.name}`, operations: [{ op: 'import_bodies', fileName: file.name, bodies }],
	}, built, signal);
}

function boxOf({ bodies }: PartGeometry): Box3 {
	return bodies.reduce((box, body) => box.union(bodyBounds(body)), new Box3());
}

/** The box of the components that show, as the joints place them. */
async function assemblyBox(host: FileHost, geometry: Geometry): Promise<Box3> {
	const box = new Box3();
	const { poses } = await host.settled();
	for (const { id, part, hidden, suppressed } of host.document().assembly?.occurrences ?? []) {
		const source = hidden || suppressed ? undefined : host.part(part);
		if (!source) continue;
		const own = boxOf(await geometry(source));
		if (!own.isEmpty()) box.union(own.applyMatrix4(poseMatrix(poses.get(id)!)));
	}
	return box;
}

async function addComponents(host: FileHost, file: File, geometry: Geometry, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const { document, name, imported } = await reading(file, host.readDocument(file));
	const { version } = host.document();
	const insertion = insertDocument(host.insertTarget(), document, { imported, ...(name ? { name } : {}) });
	if (!insertion.components.length) throw new AgentError('failed', `${file.name} has no parts to insert. Nothing was changed.`);
	const taken = await assemblyBox(host, geometry);
	const delta = taken.isEmpty() ? undefined : await besideOffset(insertion, () => taken, async (project, marker) => boxOf(await built(host.tryBuild(project, marker))));
	if (delta) moveComponents(insertion.assembly, insertion.components, delta);
	checkFree(host, signal);
	if (host.document().version !== version) throw new AgentError('version_conflict', 'The document changed while the file was read. Nothing was changed. Try again.');
	if (!host.insert(insertion, `Insert ${file.name}`)) throw new AgentError('busy', 'MirCAD could not take the file in now. Nothing was changed. Try again.');
	const named = (id: number) => ({ id, name: insertion.parts.find(part => part.id === id)!.name });
	return {
		version: host.document().version,
		parts: insertion.newParts.map(named),
		...(insertion.reused.length ? { partsReused: insertion.reused.map(({ id }) => named(id)) } : {}),
		components: insertion.assembly.occurrences.filter(({ id }) => insertion.components.includes(id))
			.map(occurrence => ({ id: occurrence.id, name: occurrenceName(occurrence, insertion.parts), part: occurrence.part, position: occurrence.pose.position.map(value => Math.round(value * 1e4) / 1e4) })),
		...(insertion.added.length ? { parametersAdded: insertion.added } : {}),
		...(insertion.renamed.length ? { parametersRenamed: Object.fromEntries(insertion.renamed) } : {}),
	};
}

export async function openFile(host: FileHost, file: File, use: FileUse, geometry: Geometry, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	checkFree(host, signal);
	return use === 'document' ? openDocument(host, file, signal)
		: use === 'bodies' ? addBodies(host, file, built, signal) : addComponents(host, file, geometry, built, signal);
}

function made(contents: string | ArrayBuffer, report: Record<string, unknown>): MadeFile {
	const bytes = typeof contents === 'string' ? new TextEncoder().encode(contents) : new Uint8Array(contents);
	if (bytes.length > maxFileSize) throw new AgentError('failed', `The file would have ${Math.ceil(bytes.length / 1024 ** 2)} MB. The limit is ${maxFileSize / 1024 ** 2} MB. Nothing was written.`);
	return { data: toBase64(bytes), ...report };
}

export async function saveCopy(host: FileHost): Promise<MadeFile> {
	const { name, version } = host.document();
	return made(await host.saveCopy(), { document: name, version });
}

/** A part as it is built now, whole or with some of its bodies. Refuses one that does not build to its end. */
async function exportPart(part: PartSource, wanted: readonly number[] | undefined, geometry: Geometry): Promise<{ part: ExportPart; problems: { id: number; problem: string }[] }> {
	const { bodies, records, failure, problems } = await geometry(part);
	if (failure) throw new AgentError('build_failed', `${part.name} does not build, so it cannot be exported: ${failure}`);
	const missing = wanted?.find(id => !bodies.some(body => body.id === id));
	if (missing !== undefined) throw new AgentError('not_found', `${part.name} has no body ${missing}. Bodies: ${bodies.map(({ id }) => id).join(', ') || 'none'}.`);
	const kept = bodies.filter(({ id }) => !wanted || wanted.includes(id));
	const read = kept.length ? await records(kept.map(({ id }) => id)) : [];
	const lost = kept.find((_, index) => !read[index]);
	if (lost) throw new AgentError('unavailable', `Body ${lost.id} of ${part.name} cannot be exported.`);
	const name = bodyNames(part, bodies);
	const materials = resolveBodyMaterials(part.project.bodyMaterials, part.project.materials);
	return {
		part: { id: part.id, name: part.name, bodies: kept.map(({ id }, index) => ({ record: read[index]!, name: name(id), ...exportColor(materials?.[id]) })) },
		problems: [...problems ?? part.problems ?? []].map(([id, problem]) => ({ id, problem })),
	};
}

export async function exportModel(host: FileHost, { format, part: wantedPart, assembly = false, bodies, plate = false }: ExportRequest, partSource: (id: number) => PartSource, geometry: Geometry): Promise<MadeFile> {
	const document = host.document();
	const { version } = document;
	const placed = assembly ? document.assembly?.occurrences ?? [] : [];
	const shown = placed.filter(({ hidden, suppressed }) => !hidden && !suppressed);
	if (assembly && !shown.length) throw new AgentError('not_found', placed.length ? 'Every component of the assembly is hidden or suppressed.' : 'The document has no assembly to export. Leave assembly out to export a part.');
	const ids = assembly ? [...new Set(shown.map(({ part }) => part))] : [wantedPart ?? document.activePart];
	const parts: ExportPart[] = [];
	const problems: Record<string, unknown>[] = [];
	const rolledBack: string[] = [];
	for (const id of ids) {
		const source = partSource(id);
		const read = await exportPart(source, bodies, geometry);
		parts.push(read.part);
		problems.push(...read.problems.map(problem => ({ part: id, ...problem })));
		if (source.marker !== undefined) rolledBack.push(source.name);
	}
	const poses = assembly ? (await host.settled()).poses : undefined;
	if (host.document().version !== version) throw new AgentError('version_conflict', 'The document changed while it was exported. Nothing was written. Try again.');
	const spec = exportSpec(assembly ? document.name : parts[0].name, parts, assembly ? shown.map(occurrence => ({
		part: occurrence.part, name: occurrenceName(occurrence, document.parts), pose: poseMatrix(poses!.get(occurrence.id)!).elements.slice(),
	})) : undefined);
	if (!spec) throw new AgentError('not_found', `${assembly ? 'The assembly' : parts[0].name} has no bodies to export.`);
	const { contents, surfaces } = await host.exportBodies(plate ? '3mf-print' : format, spec);
	return made(contents, {
		version,
		...(assembly ? { components: spec.components.length } : {}),
		parts: parts.map(({ id, name, bodies: list }) => ({ id, name, bodies: list.map(body => body.name) })),
		...(surfaces ? { surfacesLeftOut: surfaces } : {}),
		...(placed.length > shown.length ? { componentsLeftOut: placed.length - shown.length } : {}),
		...(problems.length ? { problems } : {}),
		...(rolledBack.length ? { note: `The timeline is rolled back in ${rolledBack.join(', ')}: what comes after the marker is not in the file.` } : {}),
	});
}
