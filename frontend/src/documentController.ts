import { emptyAssembly, removeOccurrences, type Assembly, type WorkspaceMode } from './assembly';
import { camIsEmpty, copyCam, emptyCam, keepSetupsOf, type CamData } from './cam/camData';
import { contentKey } from './contentKey';
import { renameDocumentParameters, type Insertion, type InsertTarget } from './documentInsert';
import { MeshStore } from './meshStore';
import { parameterGraph } from './parameters';
import type { ImportedStep, ImportedStepBody } from './modelProtocol';
import { stepDocument } from './stepDocument';
import {
	activePartRecord, copyPartName, emptyDocument, nextPartId, nextPartName, partName, partNameLimit, partProject, partRecord,
	usedMeshes, type MircadDocument, type MircadDocumentFile, type PartRecord, type Toolset,
} from './mircadDocument';
import type { TimelineMarker } from './partBuildService';
import { emptyProject, type Project, type ProjectScene } from './project';
import { projectFileType, readDocumentFile, writeDocumentFile } from './projectFile';
import { ProjectHistory, type DocumentParts, type HistoryDirection, type HistoryEntry } from './projectHistory';
import type { EditorRequest, SketchState } from './sketchProtocol';

/** A replacement for the active part's project. */
export interface ProjectChange {
	project: Project;
	marker: TimelineMarker;
	/** Parameters to rename in the rest of the document. */
	renames: ReadonlyMap<string, string>;
	label: string;
}

type OpenSource =
	| { fileName: string; scene?: ProjectScene; assemblyCamera?: ProjectScene['camera']; camCamera?: ProjectScene['camera']; imported?: true; restore?: never; partChanged?: never; applied?: never }
	| {
		fileName?: never; imported?: never; applied?: never;
		restore: { direction: HistoryDirection; entry: HistoryEntry; current: HistoryEntry };
		/** Set when the restored state has another active part; `scene` is that part's. */
		partChanged?: true; scene?: ProjectScene;
	}
	/** The active part's project was replaced from outside its tools. The view stays; the timeline marker is given. */
	| { fileName?: never; scene?: never; imported?: never; restore?: never; partChanged?: never; applied: { marker: TimelineMarker } }
	/** Another part of the same document became active. */
	| { fileName?: never; scene?: ProjectScene; imported?: never; restore?: never; partChanged: true; applied?: never };

interface PendingOpen {
	source: OpenSource;
	project: Project;
	request: number;
	parts: DocumentParts;
	assembly: Assembly | undefined;
	cam: CamData | undefined;
	/** What a file brings besides its parts: the workspace and the tools it was saved with, and its meshes. */
	saved?: Pick<MircadDocument, 'mode' | 'toolset' | 'meshes'>;
	/** A history step to record once the open completes. */
	record?: HistoryEntry;
}

/** A file read as a document. `name` is for its only part, and `imported` says that it is not a MirCAD file. */
export interface ReadDocument {
	document: MircadDocumentFile;
	name?: string;
	imported: boolean;
	/** What of the file could not be read, for the user. */
	warnings?: string[];
}

interface DocumentFiles {
	pickProjectFile(suggestedName: string): Promise<FileSystemFileHandle | null | undefined>;
	download(contents: ArrayBuffer, name: string, type: string): void;
}

interface DocumentWorkspace {
	editorReady(): boolean;
	inModelMode(): boolean;
	canSave(): boolean;
	canRestore(direction: HistoryDirection): boolean;
	closeInteractions(): void;
	setName(name: string): void;
	beginSave(): () => void;
	confirmReplace(action: string, canSave: boolean): Promise<'save' | 'cancel' | 'discard' | undefined>;
	captureScene(): ProjectScene;
	captureAssemblyCamera?(): ProjectScene['camera'];
	captureCamCamera?(): ProjectScene['camera'];
	selectedSketch(): number | undefined;
	changed(): void;
	opened(source: OpenSource, sketches: readonly { id: number; state: SketchState }[]): void;
	created(): void;
	show(message: string, error?: boolean): void;
	/** Tell the user what of a file could not be read. */
	warn(fileName: string, warnings: readonly string[]): void;
}

const untitledName = 'Untitled';
const stepExtension = /\.(step|stp)$/i;
const importedExtension = /\.(step|stp|stl|3mf)$/i;
const documentExtension = /\.mircad$/i;

function fileBaseName(fileName: string, extension: RegExp): string {
	return fileName.replace(extension, '') || fileName;
}

/** The parts of a document, with the active one as it stands, and where they are placed. */
export interface DocumentState extends DocumentParts {
	assembly: Assembly | undefined;
}

export class DocumentController {
	readonly history = new ProjectHistory();
	/** The meshes that the parts refer to, and those they did before a change that Undo can take back. */
	readonly meshes = new MeshStore();
	private current = emptyProject();
	/** Every part of the document. The active part's record is out of date: `current` holds its state. */
	private storedParts: readonly PartRecord[] = emptyDocument().parts;
	private activeId = 1;
	private assemblyState: Assembly | undefined;
	/** Never changed in place, so history shares it. */
	private camState: CamData | undefined;
	/** The workspace in use; it is saved with the document but not part of its history. */
	mode: WorkspaceMode = 'model';
	/** The tools of the Model workspace, kept as `mode` is. */
	toolset: Toolset = 'solid';
	private name = untitledName;
	private pending: PendingOpen | undefined;
	private readonly settled: (() => void)[] = [];
	private saving = false;
	private saveHandle?: FileSystemFileHandle;
	private readingStep = false;
	parameterValues = parameterGraph(this.current.parameters).values;

	constructor(
		private readonly files: DocumentFiles,
		private readonly workspace: DocumentWorkspace,
		private readonly nextRequest: () => number,
		private readonly resolveSketches: (request: Extract<EditorRequest, { type: 'mircad:resolve' }>) => void,
		private readonly importStep: (contents: string, flat: boolean, progress: (percent: number) => void) => Promise<ImportedStep>,
	) {}

	/** The active part's working project. */
	get project(): Project { return this.current; }
	/** The document's parts, in order. Only their ids and names are current for the active part. */
	get parts(): readonly PartRecord[] { return this.storedParts; }
	get activePartId(): number { return this.activeId; }
	get activePartName(): string { return this.storedParts.find(part => part.id === this.activeId)?.name ?? ''; }
	get isOpening(): boolean { return this.pending !== undefined || this.readingStep; }
	get isSaving(): boolean { return this.saving; }
	/** Where the parts are placed, or undefined before Assembly mode is first used. Change it with `editAssembly`. */
	get assembly(): Readonly<Assembly> | undefined { return this.assemblyState; }
	/** The milling setups and tools, or undefined while there are none. Change them with `editCam`. */
	get cam(): Readonly<CamData> | undefined { return this.camState; }

	private setName(name = untitledName): void {
		this.name = name;
		this.workspace.setName(name);
	}

	private documentParts(): DocumentParts {
		return { parts: this.storedParts, activePart: this.activeId };
	}

	/** The parts with the active part's working project stored, keeping its scene unless one is given. */
	private storeActivePart(scene?: ProjectScene): PartRecord[] {
		return this.storedParts.map(part => part.id === this.activeId
			? partRecord(part.id, part.name, this.current, scene ?? part.scene) : part);
	}

	/** The whole document as it stands, with `scene` as the active part's scene. */
	snapshot(scene?: ProjectScene): MircadDocument {
		const assemblyCamera = this.assemblyState && this.workspace.captureAssemblyCamera?.();
		const camCamera = this.camState && this.workspace.captureCamCamera?.();
		const parts = this.storeActivePart(scene);
		const meshes = this.meshes.pick(usedMeshes(parts));
		return {
			parameters: this.current.parameters, parts, activePart: this.activeId,
			...(meshes.size ? { meshes } : {}),
			...(this.current.materials?.length ? { materials: structuredClone(this.current.materials) } : {}),
			...(this.assemblyState ? { assembly: structuredClone(this.assemblyState) } : {}),
			...(assemblyCamera ? { assemblyCamera } : {}),
			...(this.camState ? { cam: copyCam(this.camState) } : {}),
			...(camCamera ? { camCamera } : {}),
			mode: this.mode,
			toolset: this.toolset,
		};
	}

	checkpoint(sketch: number | undefined): HistoryEntry {
		return this.history.checkpoint(this.current, sketch, this.documentParts(), this.assemblyState, this.camState);
	}

	/**
	 * Open a part. `assembly` and `cam` are the document's after, none when it has none. Setups of parts that
	 * are gone go with them.
	 */
	private beginOpen(project: Project, source: OpenSource, parts: DocumentParts, assembly: Assembly | undefined, cam: CamData | undefined,
		record?: HistoryEntry, saved?: PendingOpen['saved']): void {
		this.workspace.closeInteractions();
		const request = this.nextRequest();
		this.pending = { source, request, project, parts, assembly, cam: keepSetupsOf(cam, parts.parts), saved, record };
		this.workspace.changed();
		this.workspace.show(source.restore ? (source.restore.direction === 'undo' ? 'Undoing change…' : 'Redoing change…')
			: source.applied ? 'Changing part…' : 'Opening part…');
		this.resolveSketches({ type: 'mircad:resolve', request, sketches: project.sketches, parameters: parameterGraph(project.parameters).values });
	}

	completeOpen(request: number, sketches: readonly { id: number; state: SketchState }[]): void {
		const pending = this.pending;
		if (pending?.request !== request) return;
		const { source } = pending;
		this.current = pending.project;
		this.storedParts = pending.parts.parts;
		this.activeId = pending.parts.activePart;
		this.assemblyState = pending.assembly;
		this.camState = pending.cam;
		this.parameterValues = parameterGraph(this.current.parameters).values;
		this.pending = undefined;
		if (source.fileName !== undefined) {
			this.mode = pending.saved?.mode ?? 'model';
			this.toolset = pending.saved?.toolset ?? 'solid';
			this.meshes.replace(pending.saved?.meshes);
		}
		if (source.restore) {
			this.history.restore(source.restore.direction, source.restore.current);
		} else if (source.fileName !== undefined) {
			this.saveHandle = undefined;
			this.setName(fileBaseName(source.fileName, source.imported ? importedExtension : documentExtension));
			this.history.reset(source.imported);
		} else if (pending.record) {
			this.history.record(pending.record);
		}
		this.workspace.opened(source, sketches);
		this.settle();
	}

	failOpen(request: number, message: string): void {
		if (this.pending?.request !== request) return;
		this.pending = undefined;
		this.workspace.changed();
		this.workspace.show(message, true);
		this.settle();
	}

	private settle(): void {
		for (const resolve of this.settled.splice(0)) resolve();
	}

	/** Resolves once no part is being opened. */
	async whenOpened(): Promise<void> {
		while (this.pending) await new Promise<void>(resolve => this.settled.push(resolve));
	}

	/**
	 * Replace the active part's project as one undoable step with a label, renaming parameters in the rest of
	 * the document. Returns whether it began; it completes like opening a file.
	 */
	applyProject({ project, marker, renames, label }: ProjectChange): boolean {
		if (!this.canEditParts()) return false;
		const others = renameDocumentParameters(this.storedParts, this.assemblyState, renames);
		this.beginOpen(project, { applied: { marker } }, { parts: others.parts, activePart: this.activeId }, others.assembly, this.camState,
			{ ...this.checkpoint(this.workspace.selectedSketch()), label });
		return true;
	}

	/** Open a file in place of the document. Shows why it could not. `read` is that of `openFile`. */
	async open(file: File, read?: () => Promise<ReadDocument | undefined>): Promise<void> {
		try {
			await this.openFile(file, { read, warned: warnings => this.workspace.warn(file.name, warnings) });
		} catch (error) {
			this.workspace.show(error instanceof Error ? error.message : String(error), true);
		}
	}

	/**
	 * Open a file in place of the document. Returns whether it began; it completes later. Fails when the
	 * file cannot be read. `asking` is called before the user is asked about unsaved changes, and `action`
	 * says to them what comes after. Nothing is opened once `signal` aborts. `read` makes a document
	 * of a file of another kind, or none when the user gives it up. `warned` gets what of the file
	 * could not be read, if anything, once it opens.
	 */
	async openFile(file: File, { asking, action = 'opening another document', signal, read = () => this.readFile(file), warned }: {
		asking?(): void; action?: string; signal?: AbortSignal; read?(): Promise<ReadDocument | undefined>; warned?(warnings: readonly string[]): void;
	} = {}): Promise<boolean> {
		if (!this.workspace.editorReady() || this.isOpening || this.saving) return false;
		const current = this.current;
		const contents = await read();
		if (!contents) return false;
		const { document, name, imported, warnings } = contents;
		if (signal?.aborted || this.current !== current || this.isOpening || this.saving) return false;
		if (this.history.dirty) asking?.();
		if (!(await this.confirmUnsavedChanges(action))) return false;
		if (this.current !== current || !this.workspace.editorReady() || this.isOpening || this.saving) return false;
		// A file with a single part names that part after itself.
		const parts = name ? document.parts.map(part => ({ ...part, name })) : document.parts;
		const part = activePartRecord({ ...document, parts });
		this.beginOpen(partProject(part, document.parameters, document.materials), { fileName: file.name, scene: part.scene, assemblyCamera: document.assemblyCamera, camCamera: document.camCamera, imported: imported || undefined },
			{ parts, activePart: document.activePart }, document.assembly, document.cam, undefined, document);
		if (warnings?.length) warned?.(warnings);
		return true;
	}

	/** The document as a file, as it is now. It does not count as saved. */
	copy(): Promise<ArrayBuffer> {
		return writeDocumentFile(this.snapshot(this.workspace.captureScene()));
	}

	/**
	 * Read a MirCAD or STEP file as a document. `name` is set for a STEP file of a single part:
	 * that part is named after the file.
	 */
	async readFile(file: File): Promise<ReadDocument> {
		const imported = stepExtension.test(file.name);
		const step = imported ? await this.readStep(file, false) : undefined;
		const document: MircadDocumentFile = step
			? stepDocument(step, fileBaseName(file.name, stepExtension).trim())
			: await readDocumentFile(await file.arrayBuffer());
		const name = document.nameFromFile ? fileBaseName(file.name, stepExtension).trim().slice(0, partNameLimit) : '';
		return { document, imported, ...name ? { name } : {}, ...step?.warnings ? { warnings: step.warnings } : {} };
	}

	/** Tell the user what of a file could not be read, if anything. */
	warn(file: File, warnings: readonly string[] = []): void {
		if (warnings.length) this.workspace.warn(file.name, warnings);
	}

	/**
	 * A STEP file's bodies to add to the active part. An assembly's come placed in its world
	 * frame, as one part's. `warnings` tell what of the file could not be read.
	 */
	async readStepBodies(file: File): Promise<{ bodies: ImportedStepBody[]; warnings: string[] }> {
		if (!stepExtension.test(file.name)) throw new Error('Import adds the bodies of a STEP file (.step or .stp).');
		const { bodies, warnings = [] } = await this.readStep(file, true);
		if (!bodies.length) throw new Error(`${file.name} has no solids to import.`);
		return { bodies, warnings };
	}

	private async readStep(file: File, flat: boolean): Promise<ImportedStep> {
		this.readingStep = true;
		this.workspace.changed();
		this.workspace.show('Reading STEP…');
		try {
			return await this.importStep(await file.text(), flat, percent => {
				if (this.readingStep) this.workspace.show(`Reading STEP… ${percent}%`);
			});
		} finally {
			this.readingStep = false;
			this.workspace.changed();
		}
	}

	/** Put an empty document in place of this one. Returns whether it did. The options are those of `openFile`. */
	async create({ asking, action = 'creating a new document', signal }: { asking?(): void; action?: string; signal?: AbortSignal } = {}): Promise<boolean> {
		if (!this.workspace.editorReady() || this.isOpening || this.saving) return false;
		if (this.history.dirty) asking?.();
		if (!(await this.confirmUnsavedChanges(action))) return false;
		if (signal?.aborted || !this.workspace.editorReady() || this.isOpening || this.saving) return false;
		this.workspace.closeInteractions();
		const document = emptyDocument();
		this.current = partProject(activePartRecord(document), document.parameters, document.materials);
		this.storedParts = document.parts;
		this.activeId = document.activePart;
		this.assemblyState = undefined;
		this.camState = undefined;
		this.mode = 'model';
		this.toolset = 'solid';
		this.meshes.replace(undefined);
		this.saveHandle = undefined;
		this.setName();
		this.parameterValues = parameterGraph(this.current.parameters).values;
		this.history.reset();
		this.workspace.created();
		return true;
	}

	restore(direction: HistoryDirection, selectedSketch: number | undefined): void {
		if (!this.workspace.inModelMode() || !this.workspace.canRestore(direction)) return;
		const entry = this.history.peek(direction);
		if (!entry) return;
		const current = this.checkpoint(selectedSketch);
		const parts = entry.parts ?? this.documentParts();
		const assembly = entry.assembly && structuredClone(entry.assembly);
		if (parts.activePart === this.activeId && contentKey(entry.project) === contentKey(this.current)) {
			// The active part is as it was: only the other parts, the assembly or the setups change, with no reopening.
			this.workspace.closeInteractions();
			this.storedParts = parts.parts;
			this.assemblyState = assembly;
			this.camState = entry.cam;
			this.history.restore(direction, current);
			this.workspace.changed();
			this.workspace.show(direction === 'undo' ? 'Undid change.' : 'Redid change.');
			return;
		}
		const restore = { direction, entry, current };
		const source: OpenSource = parts.activePart === this.activeId ? { restore }
			: { restore, partChanged: true, scene: parts.parts.find(part => part.id === parts.activePart)?.scene };
		this.beginOpen(structuredClone(entry.project), source, parts, assembly, entry.cam);
	}

	/**
	 * Change the parts, which of them is active and the assembly as one undoable step with a label. Making another
	 * part active is no step by itself, and completes like opening a file. Returns whether it began. What
	 * `change` throws leaves the document as it was.
	 */
	changeDocument(change: (state: DocumentState) => DocumentState, label: string): boolean {
		if (!this.canEditParts()) return false;
		const parts = this.storeActivePart(this.workspace.captureScene());
		const next = change({ parts, activePart: this.activeId, assembly: this.assemblyState && structuredClone(this.assemblyState) });
		const changed = next.parts !== parts || contentKey(next.assembly) !== contentKey(this.assemblyState);
		const before = { ...this.checkpoint(this.workspace.selectedSketch()), label };
		if (next.activePart !== this.activeId) {
			const target = next.parts.find(part => part.id === next.activePart)!;
			this.beginOpen(partProject(target, this.current.parameters, this.current.materials), { partChanged: true, scene: target.scene },
				{ parts: next.parts, activePart: target.id }, next.assembly, this.camState, changed ? before : undefined);
			return true;
		}
		if (!changed) return true;
		this.storedParts = next.parts;
		this.assemblyState = next.assembly;
		this.camState = keepSetupsOf(this.camState, next.parts);
		this.history.record(before);
		this.workspace.changed();
		return true;
	}

	/** Whether parts and the assembly can change now. */
	get canEdit(): boolean {
		return this.canEditParts();
	}

	/** Change the assembly as one undoable step, creating it if the document has none. */
	editAssembly(change: (assembly: Assembly) => void): boolean {
		if (!this.canEditParts()) return false;
		const before = this.checkpoint(this.workspace.selectedSketch());
		const next = structuredClone(this.assemblyState ?? emptyAssembly());
		change(next);
		this.assemblyState = next;
		this.history.record(before);
		this.workspace.changed();
		return true;
	}

	/** Change the milling setups and tools as one undoable step, with the label of an agent's edit. Returns whether they could change now. */
	editCam(change: (cam: CamData) => void, label?: string): boolean {
		if (!this.canEditParts()) return false;
		const before = { ...this.checkpoint(this.workspace.selectedSketch()), ...(label === undefined ? {} : { label }) };
		const next = copyCam(this.camState ?? emptyCam());
		change(next);
		this.camState = camIsEmpty(next) ? undefined : next;
		this.history.record(before);
		this.workspace.changed();
		return true;
	}

	/**
	 * Keep what the assembly saves of its solved state up to date: where joints place components
	 * and the frames their snaps resolve to. This follows from the parts, so it is no undo step;
	 * history keeps its own copies, so they are not changed.
	 */
	refreshAssembly(update: (assembly: Assembly) => void): void {
		if (this.assemblyState && !this.isOpening && !this.saving) update(this.assemblyState);
	}

	/** How many components of the assembly place a part. */
	usage(part: number): number {
		return this.assemblyState?.occurrences.filter(occurrence => occurrence.part === part).length ?? 0;
	}

	/** How many milling setups make a part. */
	setupUsage(part: number): number {
		return this.camState?.setups.filter(setup => setup.part === part).length ?? 0;
	}

	private canEditParts(): boolean {
		return this.workspace.editorReady() && this.workspace.inModelMode() && !this.isOpening && !this.saving;
	}

	private changeParts(parts: readonly PartRecord[], assembly = this.assemblyState): void {
		const before = this.checkpoint(this.workspace.selectedSketch());
		this.storedParts = parts;
		this.assemblyState = assembly;
		this.camState = keepSetupsOf(this.camState, parts);
		this.history.record(before);
		this.workspace.changed();
	}

	/** Make another part active. Returns whether the switch began; it completes like opening a file. */
	activatePart(id: number): boolean {
		if (!this.canEditParts() || id === this.activeId) return false;
		const target = this.storedParts.find(part => part.id === id);
		if (!target) return false;
		const parts = this.storeActivePart(this.workspace.captureScene());
		this.beginOpen(partProject(target, this.current.parameters, this.current.materials), { partChanged: true, scene: target.scene }, { parts, activePart: id }, this.assemblyState, this.camState);
		return true;
	}

	/** Add an empty part after the others. It does not become active. */
	createPart(name?: string): number | undefined {
		if (!this.canEditParts()) return;
		const id = nextPartId(this.storedParts);
		this.changeParts([...this.storedParts, partRecord(id, name === undefined ? nextPartName(this.storedParts) : partName(name), emptyProject())]);
		return id;
	}

	/**
	 * Add parts after the others as one undoable step. `editActive` changes the active part in the
	 * same step, as moving bodies out of it does. The new parts do not become active.
	 */
	addParts(entries: readonly { name: string; project: Project }[], editActive?: (project: Project) => void): number[] {
		if (!this.canEditParts() || !entries.length) return [];
		const before = this.checkpoint(this.workspace.selectedSketch());
		let parts = this.storedParts;
		const ids: number[] = [];
		for (const { name, project } of entries) {
			const id = nextPartId(parts);
			const unique = parts.some(part => part.name === partName(name)) ? copyPartName(parts, partName(name)) : partName(name);
			parts = [...parts, partRecord(id, unique, project)];
			ids.push(id);
		}
		this.storedParts = parts;
		editActive?.(this.current);
		this.history.record(before);
		this.workspace.changed();
		return ids;
	}

	/** What a file is inserted into. `marker` is the active part's timeline marker. */
	insertTarget(marker: TimelineMarker): InsertTarget {
		const { parameters, materials } = this.current;
		return { parameters, materials, parts: this.storedParts, assembly: this.assemblyState, active: { id: this.activeId, project: this.current, marker } };
	}

	/**
	 * Take in what inserting a file made: the document's parameters and materials with the file's
	 * added, the parts with the file's after them, and the assembly with its components. One undoable step,
	 * with a label when an agent makes it.
	 */
	insertDocument({ parameters, materials, parts, assembly, meshes }: Pick<Insertion, 'parameters' | 'materials' | 'parts' | 'assembly' | 'meshes'>, label?: string): boolean {
		if (!this.canEditParts()) return false;
		this.meshes.addAll(meshes);
		const before = { ...this.checkpoint(this.workspace.selectedSketch()), ...(label === undefined ? {} : { label }) };
		if (JSON.stringify(parameters) !== JSON.stringify(this.current.parameters)) {
			this.current.parameters = parameters;
			this.parameterValues = parameterGraph(parameters).values;
		}
		if (materials.length) this.current.materials = materials;
		else delete this.current.materials;
		this.storedParts = parts;
		this.assemblyState = assembly;
		this.history.record(before);
		this.workspace.changed();
		return true;
	}

	/**
	 * Rename parameters in the parts besides the active one, whose project the caller renames, and in
	 * the assembly's joints. Part of the caller's undo step: it takes the checkpoint and records it.
	 */
	renameParameters(renames: ReadonlyMap<string, string>): void {
		if (!renames.size) return;
		const others = this.storedParts.filter(part => part.id !== this.activeId);
		const renamed = renameDocumentParameters(others, this.assemblyState, renames);
		const byId = new Map(renamed.parts.map(part => [part.id, part]));
		this.storedParts = this.storedParts.map(part => byId.get(part.id) ?? part);
		this.assemblyState = renamed.assembly;
	}

	/** How many bodies of all the parts refer to each material. */
	materialUsage(): Map<number, number> {
		const usage = new Map<number, number>();
		for (const part of this.storedParts) {
			const refs = part.id === this.activeId ? this.current.bodyMaterials : part.project.bodyMaterials;
			for (const material of Object.values(refs ?? {})) usage.set(material, (usage.get(material) ?? 0) + 1);
		}
		return usage;
	}

	/**
	 * Take the bodies and rules of the parts besides the active one, whose project the caller changes, off the
	 * given materials. Part of the caller's undo step: it takes the checkpoint and records it.
	 */
	removeMaterialReferences(materials: ReadonlySet<number>): void {
		if (!materials.size) return;
		this.storedParts = this.storedParts.map(part => {
			const { bodyMaterials: refs = {}, sheetRule } = part.project;
			const ruled = sheetRule?.material !== undefined && materials.has(sheetRule.material);
			if (part.id === this.activeId || !(ruled || Object.values(refs).some(material => materials.has(material)))) return part;
			const project = structuredClone(part.project);
			if (ruled) delete project.sheetRule!.material;
			const kept = Object.entries(refs).filter(([, material]) => !materials.has(material));
			if (kept.length) project.bodyMaterials = Object.fromEntries(kept.map(([body, material]) => [Number(body), material]));
			else delete project.bodyMaterials;
			return { ...part, project };
		});
	}

	renamePart(id: number, name: string): boolean {
		if (!this.canEditParts()) return false;
		const next = partName(name);
		const part = this.storedParts.find(entry => entry.id === id);
		if (!part || part.name === next) return false;
		this.changeParts(this.storedParts.map(entry => entry === part ? { ...entry, name: next } : entry));
		return true;
	}

	/** Copy a part, placing the copy after it. It does not become active. */
	duplicatePart(id: number): number | undefined {
		if (!this.canEditParts()) return;
		const source = this.storeActivePart(this.workspace.captureScene()).find(part => part.id === id);
		if (!source) return;
		const copy = partRecord(nextPartId(this.storedParts), copyPartName(this.storedParts, source.name), source.project, source.scene);
		const index = this.storedParts.findIndex(part => part.id === id);
		this.changeParts([...this.storedParts.slice(0, index + 1), copy, ...this.storedParts.slice(index + 1)]);
		return copy.id;
	}

	/**
	 * Delete a part with its components in the assembly and its milling setups. Deleting the active part activates its
	 * neighbor; a document keeps at least one part.
	 */
	deletePart(id: number): boolean {
		if (!this.canEditParts() || this.storedParts.length < 2) return false;
		const index = this.storedParts.findIndex(part => part.id === id);
		if (index < 0) return false;
		const parts = this.storedParts.filter(part => part.id !== id);
		let assembly = this.assemblyState;
		if (assembly) {
			assembly = structuredClone(assembly);
			removeOccurrences(assembly, assembly.occurrences.filter(occurrence => occurrence.part === id).map(occurrence => occurrence.id));
		}
		if (id !== this.activeId) {
			this.changeParts(parts, assembly);
			return true;
		}
		const before = this.checkpoint(this.workspace.selectedSketch());
		const target = parts[Math.min(index, parts.length - 1)];
		this.beginOpen(partProject(target, this.current.parameters, this.current.materials), { partChanged: true, scene: target.scene },
			{ parts, activePart: target.id }, assembly, this.camState, before);
		return true;
	}

	async save(saveAs = false): Promise<boolean> {
		if (this.saving || !this.workspace.canSave() || !this.workspace.inModelMode()) return false;
		const name = this.name.replace(/(?:\s*\(\d+\))+$/, '') || untitledName;
		const suggestedName = `${name}.mircad`;
		const activeProject = this.current;
		this.saving = true;
		const finishSave = this.workspace.beginSave();
		try {
			const handle = saveAs || !this.saveHandle ? await this.files.pickProjectFile(suggestedName) : this.saveHandle;
			if (handle === null || this.current !== activeProject) return false;
			const file = this.snapshot(this.workspace.captureScene());
			const version = this.history.currentVersion;
			const contents = await writeDocumentFile(file);
			if (this.current !== activeProject) return false;
			if (!handle) {
				this.files.download(contents, suggestedName, projectFileType);
				// The browser does not report whether a download completes or is canceled, so it counts as saved.
				this.history.save(version);
				this.workspace.show('Document download started.');
				return true;
			}
			const stream = await handle.createWritable();
			await stream.write(contents);
			await stream.close();
			if (this.current !== activeProject) return false;
			this.saveHandle = handle;
			this.setName(handle.name.replace(/\.mircad$/i, '') || handle.name);
			this.history.save(version);
			this.workspace.show('Document saved.');
			return true;
		} catch (error) {
			this.workspace.show(`Could not save document. ${error instanceof Error ? error.message : String(error)}`, true);
			return false;
		} finally {
			this.saving = false;
			finishSave();
		}
	}

	private async confirmUnsavedChanges(action: string): Promise<boolean> {
		if (!this.history.dirty) return true;
		const activeProject = this.current;
		const choice = await this.workspace.confirmReplace(action, this.workspace.canSave());
		if (this.isOpening || this.saving || activeProject !== this.current) return false;
		if (choice === 'save') return await this.save() && !this.history.dirty;
		return choice === 'discard';
	}
}
