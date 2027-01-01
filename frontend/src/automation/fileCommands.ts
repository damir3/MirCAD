import { Box3 } from 'three';
import { occurrenceName, poseMatrix } from '../assembly';
import { besideOffset, insertDocument, moveComponents, type Insertion, type InsertTarget } from '../documentInsert';
import { partBodyMaterials } from '../bodySources';
import type { MircadDocument } from '../mircadDocument';
import { exportColor, exportSpec, type ExportPart } from '../modelExport';
import { bendTableCsv } from '../bendTable';
import { cutPattern } from '../cutPath';
import { flatPatternDxf, sheetDxf } from '../flatDxf';
import { laidPatterns, nestInput, nestProblem } from '../nestSketch';
import { errorMessage, parameterGraph } from '../parameters';
import { resolveSheetRule } from '../sheetRule';
import type { AssemblyExportFormat, AssemblyExportSpec, ExportedModel, FlatPattern, ImportedStepBody } from '../modelProtocol';
import { toBase64 } from './base64';
import { bodyNames, type PartGeometry, type PartSource } from './documentReport';
import { bodyBounds } from './geometryQuery';
import { flatPatternReport, isOutdated, layoutReport } from './sheetReport';
import { filePlacement, meshUnits, simplifyTolerance } from '../referenceFile';
import { simplifyAbove } from '../meshSimplify';
import type { AssemblyHost } from './assemblyEdit';
import { editPart } from './partEdit';
import { AgentError, maxFileSize, type AgentStatus, type ExportRequest, type FileToOpen, type MadeFile } from './protocol';

/** What the commands for files need of the application. */
export interface FileHost extends AssemblyHost {
	status(): AgentStatus | Promise<AgentStatus>;
	/**
	 * Opens a file in place of the document, and waits for the build. False if the document stayed.
	 * `asking` is called when the user is asked about unsaved changes first, and `warned` with what
	 * of the file could not be read, if anything.
	 */
	openFile(file: File, options: { asking(): void; signal?: AbortSignal; warned?(warnings: readonly string[]): void }): Promise<boolean>;
	/** Puts an empty document in place of this one. The rest is as for `openFile`. */
	newDocument(options: { asking(): void; signal?: AbortSignal }): Promise<boolean>;
	/** The bodies of a STEP file, and what of it could not be read. */
	readBodies(file: File): Promise<{ bodies: ImportedStepBody[]; warnings: string[] }>;
	/** A MirCAD or STEP file as a document; `name` is for its only part, `imported` tells that it is a STEP file. */
	readDocument(file: File): Promise<{ document: MircadDocument; name?: string; imported: boolean; warnings?: string[] }>;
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
	const done: { opened: string; notes?: readonly string[] } = { opened: file.name };
	const warned = (warnings: readonly string[]) => { done.notes = warnings; };
	return replaceDocument(host, options => reading(file, Promise.resolve().then(() => host.openFile(file, { ...options, warned }))),
		{ before: `${file.name} is opened`, done, failed: `${file.name} was not opened.` }, signal);
}

/** Puts an empty document in place of this one. */
export async function newDocument(host: FileHost, signal?: AbortSignal): Promise<Record<string, unknown>> {
	checkFree(host, signal);
	return replaceDocument(host, options => host.newDocument(options), { before: 'a new one is made', done: { created: true }, failed: 'The new document was not made.' }, signal);
}

async function addBodies(host: FileHost, file: File, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const { bodies, warnings } = await reading(file, host.readBodies(file));
	const answer = await editPart(host, {
		expectedVersion: host.document().version, label: `Import ${file.name}`, operations: [{ op: 'import_bodies', fileName: file.name, bodies }],
	}, built, signal);
	return { ...answer, ...(warnings.length ? { notes: warnings } : {}) };
}

type ReferenceFile = Pick<FileToOpen, 'units' | 'up' | 'maxTriangles'>;

/** Adds the meshes of a file for the part to be drawn after. */
async function addReferences(host: FileHost, file: File, { units, up, maxTriangles }: ReferenceFile, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const { operations } = host.meshes;
	const { version } = host.document();
	const { format, meshes } = await reading(file, file.arrayBuffer().then(contents => operations.read(new Uint8Array(contents))));
	if (format === '3mf' && (units || up)) throw new AgentError('invalid_request', 'units and up are for STL files. A 3MF file says its units, and Z is up in it. edit_reference changes the scale and turns it.');
	const placement = filePlacement({ scale: meshUnits[units ?? 'mm'], up: up ?? 'z' });
	const total = meshes.reduce((sum, { prepared }) => sum + prepared.info.triangles, 0);
	const notes = format === 'stl' && !units ? ['An STL file does not say its units: these are taken for mm. If the size is wrong, set the scale with edit_reference.'] : [];
	/** By the hash of the mesh as it is in the file, which may have the same one several times. */
	const taken = new Map(meshes.map(({ hash, data }) => [hash, { hash, data }]));
	if (maxTriangles !== undefined && total > maxTriangles) {
		let moved = 0, left = 0;
		for (const { hash, prepared: { info } } of meshes) {
			if (taken.get(hash)!.hash === hash) {
				const { error, ...simple } = await operations.simplify(hash, Math.round(info.triangles * maxTriangles / total), simplifyTolerance(info.noise * placement.scale) / placement.scale, !host.meshes.get(hash));
				taken.set(hash, simple);
				moved = Math.max(moved, error * placement.scale);
			}
			left += taken.get(hash)!.data.indices.length / 3;
		}
		notes.push(`Simplified from ${total} to ${left} triangles, which moved it by up to ${Number(moved.toPrecision(2))} mm.${left > maxTriangles * 1.1 ? ' Fewer would move it by more than its noise.' : ''}`);
	} else if (total > simplifyAbove) notes.push(`${total} triangles are slow to work with and make the document large. undo_redo takes the file back, and maxTriangles simplifies it when it is opened.`);
	for (const { hash, data } of taken.values()) host.meshes.set(hash, data);
	const answer = await editPart(host, {
		expectedVersion: version, label: `Import ${file.name}`,
		operations: [{ op: 'import_meshes', fileName: file.name, placement, meshes: meshes.map(({ name, hash }) => ({ ...(name ? { name } : {}), hash: taken.get(hash)!.hash })) }],
	}, built, signal);
	return { ...answer, ...(notes.length ? { notes } : {}) };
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
	const { document, name, imported, warnings } = await reading(file, host.readDocument(file));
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
		...(warnings?.length ? { notes: warnings } : {}),
	};
}

export async function openFile(host: FileHost, { file, use, ...options }: { file: File } & Pick<FileToOpen, 'use'> & ReferenceFile, geometry: Geometry, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	checkFree(host, signal);
	return use === 'document' ? openDocument(host, file, signal)
		: use === 'bodies' ? addBodies(host, file, built, signal) : use === 'reference' ? addReferences(host, file, options, built, signal) : addComponents(host, file, geometry, built, signal);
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
	const materials = partBodyMaterials(part.project);
	return {
		part: { id: part.id, name: part.name, bodies: kept.map(({ id }, index) => ({ record: read[index]!, name: name(id), ...exportColor(materials?.[id]) })) },
		problems: [...problems ?? part.problems ?? []].map(([id, problem]) => ({ id, problem })),
	};
}

/** A flat pattern or a nest as DXF, or the bend table of a flat pattern as CSV. */
async function exportFlat(host: FileHost, format: 'dxf' | 'csv', source: PartSource, item: number | undefined, geometry: Geometry): Promise<MadeFile> {
	const { version } = host.document();
	const { bodies, flats = new Map<number, FlatPattern>(), failure } = await geometry(source);
	if (failure) throw new AgentError('build_failed', `${source.name} does not build, so it cannot be exported: ${failure}`);
	const name = bodyNames(source, bodies);
	const nests = format === 'dxf' ? source.project.sketches.filter(({ nest }) => nest) : [];
	const known = [...[...flats.keys()].map(id => `${id} (${name(id)})`), ...nests.map(({ id, name }) => `${id} (${name})`)];
	if (!known.length) throw new AgentError('not_found', `${source.name} has no flat pattern. Add a flat_pattern with edit_part first.`);
	const id = item ?? (known.length === 1 ? [...flats.keys(), ...nests.map(({ id }) => id)][0] : undefined);
	if (id === undefined) throw new AgentError('invalid_request', `Say which with item: ${known.join(', ')}.`);
	const flat = flats.get(id), sketch = nests.find(entry => entry.id === id);
	const report = (contents: string, of: Record<string, unknown>) => {
		if (host.document().version !== version) throw new AgentError('version_conflict', 'The document changed while it was exported. Nothing was written. Try again.');
		return made(contents, { version, part: { id: source.id, name: source.name }, ...of });
	};
	const { rule: { kerf }, error } = resolveSheetRule(source.project.sheetRule, parameterGraph(source.project.parameters).values);
	if (error && format === 'dxf') throw new AgentError('invalid_operation', error);
	const kerfReport = kerf > 0 ? { kerf, note: 'The outlines in the file are moved by half of the cut, outwards, and inwards in holes. The sizes given here are those of the parts.' } : {};
	const cut = (pattern: FlatPattern, called?: string) => {
		try {
			return cutPattern(pattern, kerf, called);
		} catch (error) {
			throw new AgentError('invalid_operation', errorMessage(error));
		}
	};
	if (flat) {
		if (format === 'csv' && !flat.bends.length) throw new AgentError('invalid_operation', `${name(id)} has no bends to list.`);
		const of = { flatPattern: flatPatternReport(id, name(id), flat, partBodyMaterials(source.project)) };
		return format === 'csv' ? report(bendTableCsv(flat), of) : report(flatPatternDxf(cut(flat)), { ...of, ...kerfReport });
	}
	if (!sketch?.nest) throw new AgentError('not_found', `There is no ${format === 'csv' ? 'flat pattern' : 'flat pattern or nest'} ${id}. There are: ${known.join(', ')}.`);
	const { nest } = sketch;
	const laid = nest.parts.flatMap(({ pattern }) => flats.get(pattern) ?? []);
	if (laid.length !== nest.parts.length) throw new AgentError('invalid_operation', `Flat patterns of ${sketch.name} are not built now, so it cannot be exported.`);
	if (isOutdated(sketch, flats)) throw new AgentError('invalid_operation', `${sketch.name} is outdated: the part has changed since. Lay it out anew with edit_nest first.`);
	const problem = nestProblem(nest, pattern => flats.get(pattern), name, kerf);
	if (problem) throw new AgentError('invalid_operation', problem);
	const layout = await host.nest(nestInput(nest, laid));
	if (!layout) throw new AgentError('failed', 'The layout was given up. Try again.');
	const cuts = laid.map((flat, index) => cut(flat, name(nest.parts[index].pattern)));
	return report(sheetDxf(laidPatterns(layout.places, cuts), nest.size), { nest: { id, name: sketch.name, size: nest.size, ...layoutReport(nest, layout) }, ...kerfReport });
}

export async function exportModel(host: FileHost, { format, part: wantedPart, assembly = false, bodies, plate = false, item }: ExportRequest, partSource: (id: number) => PartSource, geometry: Geometry): Promise<MadeFile> {
	if (format === 'dxf' || format === 'csv') return exportFlat(host, format, partSource(wantedPart ?? host.document().activePart), item, geometry);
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
