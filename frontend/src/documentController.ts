import { parameterGraph } from './parameters';
import { emptyProject, readProject, type Project, type ProjectFile, type ProjectScene } from './project';
import { ProjectHistory, type HistoryDirection, type HistoryEntry } from './projectHistory';
import type { EditorRequest, SketchState } from './sketchProtocol';

type OpenSource =
	| { fileName: string; scene?: ProjectScene; restore?: never }
	| { fileName?: never; scene?: never; restore: { direction: HistoryDirection; entry: HistoryEntry; current: HistoryEntry } };

interface DocumentFiles {
	pickProjectFile(suggestedName: string): Promise<FileSystemFileHandle | null | undefined>;
	download(contents: string, name: string, type: string): void;
}

interface DocumentWorkspace {
	editorReady(): boolean;
	inModelMode(): boolean;
	canSave(): boolean;
	canRestore(direction: HistoryDirection): boolean;
	commitMaterialHistory(): void;
	closeInteractions(): void;
	setName(name: string): void;
	beginSave(): () => void;
	confirmReplace(action: string, canSave: boolean): Promise<'save' | 'cancel' | 'discard' | undefined>;
	captureScene(): ProjectScene;
	changed(): void;
	opened(source: OpenSource, sketches: readonly { id: number; state: SketchState }[]): void;
	created(): void;
	show(message: string, error?: boolean): void;
}

const untitledName = 'Untitled';

export class DocumentController {
	readonly history = new ProjectHistory();
	private current = emptyProject();
	private name = untitledName;
	private pending: (OpenSource & { project: Project; request: number }) | undefined;
	private saving = false;
	parameterValues = parameterGraph(this.current.parameters).values;

	constructor(
		private readonly files: DocumentFiles,
		private readonly workspace: DocumentWorkspace,
		private readonly nextRequest: () => number,
		private readonly resolveSketches: (request: Extract<EditorRequest, { type: 'mircad:resolve' }>) => void,
	) {}

	get project(): Project { return this.current; }
	get isOpening(): boolean { return this.pending !== undefined; }
	get isSaving(): boolean { return this.saving; }

	private setName(name = untitledName): void {
		this.name = name;
		this.workspace.setName(name);
	}

	private beginOpen(project: Project, source: OpenSource): void {
		this.workspace.closeInteractions();
		const request = this.nextRequest();
		this.pending = { ...source, request, project };
		this.workspace.changed();
		this.workspace.show(source.restore ? (source.restore.direction === 'undo' ? 'Undoing change…' : 'Redoing change…') : 'Opening part…');
		this.resolveSketches({ type: 'mircad:resolve', request, sketches: project.sketches, parameters: parameterGraph(project.parameters).values });
	}

	completeOpen(request: number, sketches: readonly { id: number; state: SketchState }[]): void {
		const pending = this.pending;
		if (pending?.request !== request) return;
		this.current = pending.project;
		this.parameterValues = parameterGraph(this.current.parameters).values;
		this.pending = undefined;
		if (pending.restore) {
			this.history.restore(pending.restore.direction, pending.restore.current);
		} else {
			this.setName(pending.fileName.replace(/\.(mircad|json)$/i, '') || pending.fileName);
			this.history.reset();
		}
		this.workspace.opened(pending, sketches);
	}

	failOpen(request: number, message: string): void {
		if (this.pending?.request !== request) return;
		this.pending = undefined;
		this.workspace.changed();
		this.workspace.show(message, true);
	}

	async open(file: File): Promise<void> {
		if (!this.workspace.editorReady() || this.saving) return;
		try {
			const { scene, ...next } = readProject(await file.text(), this.current.parameters);
			if (this.isOpening || this.saving || !(await this.confirmUnsavedChanges('opening another document'))) return;
			if (!this.workspace.editorReady() || this.isOpening || this.saving) return;
			this.beginOpen(next, { fileName: file.name, scene });
		} catch (error) {
			this.workspace.show(error instanceof Error ? error.message : String(error), true);
		}
	}

	async create(): Promise<void> {
		if (!this.workspace.editorReady() || this.isOpening || this.saving) return;
		if (!(await this.confirmUnsavedChanges('creating a new document'))) return;
		if (!this.workspace.editorReady() || this.isOpening || this.saving) return;
		this.workspace.closeInteractions();
		this.current = emptyProject();
		this.setName();
		this.parameterValues = parameterGraph(this.current.parameters).values;
		this.history.reset();
		this.workspace.created();
	}

	restore(direction: HistoryDirection, selectedSketch: number | undefined): void {
		this.workspace.commitMaterialHistory();
		if (!this.workspace.inModelMode() || !this.workspace.canRestore(direction)) return;
		const entry = this.history.peek(direction);
		if (entry) {
			const current = this.history.checkpoint(this.current, selectedSketch);
			this.beginOpen(structuredClone(entry.project), { restore: { direction, entry, current } });
		}
	}

	async save(): Promise<boolean> {
		if (this.saving || !this.workspace.canSave() || !this.workspace.inModelMode()) return false;
		this.workspace.commitMaterialHistory();
		const name = this.name.replace(/(?:\s*\(\d+\))+$/, '') || untitledName;
		const suggestedName = `${name}.mircad`;
		const activeProject = this.current;
		this.saving = true;
		const finishSave = this.workspace.beginSave();
		try {
			const handle = await this.files.pickProjectFile(suggestedName);
			if (handle === null || this.current !== activeProject) return false;
			const file: ProjectFile = { ...activeProject, scene: this.workspace.captureScene() };
			const contents = JSON.stringify(file);
			if (!handle) {
				this.files.download(contents, suggestedName, 'application/json');
				this.workspace.show('Document download started.');
				// The browser does not report whether a download completes or is canceled.
				return false;
			}
			const version = this.history.currentVersion;
			const stream = await handle.createWritable();
			await stream.write(contents);
			await stream.close();
			if (this.current !== activeProject) return false;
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
		this.workspace.commitMaterialHistory();
		if (!this.history.dirty) return true;
		const activeProject = this.current;
		const choice = await this.workspace.confirmReplace(action, this.workspace.canSave());
		if (this.isOpening || this.saving || activeProject !== this.current) return false;
		if (choice === 'save') return await this.save() && !this.history.dirty;
		return choice === 'discard';
	}
}
