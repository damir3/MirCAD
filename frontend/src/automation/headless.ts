import { emptyAssembly, type Assembly } from '../assembly';
import { DocumentController } from '../documentController';
import { defaultFeatureName } from '../featureName';
import { settledAssembly, type SettledAssembly } from '../jointEvaluation';
import { createMeshOperations } from '../meshOperations';
import type { MeshOperations } from '../meshProtocol';
import type { ModelWorkerClient } from '../modelWorkerClient';
import { partProject, usedMeshes } from '../mircadDocument';
import { PartBuildService, type PartBuild, type TimelineMarker } from '../partBuildService';
import { splitBodyOwner } from '../modelProtocol';
import type { Project, ProjectScene } from '../project';
import type { ResolvedSketch } from '../sketchResolver';
import type { PointLink, ProjectedEdge, SketchBuildInput, SketchBuildReport, SketchState } from '../sketchProtocol';
import { normalizedMarker, resolveTimelineEntries } from '../timelineModel';
import { createCommands, type AutomationHost } from './commands';
import type { DocumentSource, PartGeometry, PartSource } from './documentReport';
import { AgentError, type AgentStatus } from './protocol';

/** The kernel, as the application reaches it: its worker answers without a model on screen. */
export type HeadlessKernel = Pick<ModelWorkerClient, 'buildPart' | 'pointSource' | 'projectFace' | 'bodyIds' | 'sheetPieces' | 'stepSeams'
	| 'importStep' | 'measureAssembly' | 'bodySizes' | 'exportAssembly' | 'interference'>;

/** What the sketch editor does for MirCAD without being shown. */
export interface SketchSolver {
	resolve(sketches: Project['sketches'], parameters: Map<string, number>): Promise<ResolvedSketch[]>;
	solveProjection(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[], parameters: Map<string, number>): Promise<SketchState>;
	build(input: SketchBuildInput): Promise<{ state: SketchState; report: SketchBuildReport }>;
}

export interface HeadlessOptions {
	kernel: HeadlessKernel;
	sketcher: SketchSolver;
	/** Tells the versions of this document from those of another run. */
	run: string;
	/** Answers for a user about unsaved changes. Without it, they are never given up. */
	confirmReplace?(action: string): Promise<'save' | 'cancel' | 'discard'>;
	/** Takes the place of parts of the host, for tests. */
	host?: Partial<AutomationHost>;
	timeout?: number;
}

const nothing = () => {};
const emptyScene = (): ProjectScene => ({ bodies: { group: true, hidden: [] }, sketches: { group: true, hidden: [] }, sections: { group: true, hidden: [] }, sketchVisibilityOverrides: [] });

/** A document without a page: the application's own controller, builds and commands, and nothing on screen. */
export class HeadlessDocument {
	readonly documents: DocumentController;
	/** Runs a command of an agent. */
	readonly run: ReturnType<typeof createCommands>;
	marker: TimelineMarker;
	private readonly builds: PartBuildService;
	private readonly meshes: MeshOperations = createMeshOperations();
	private name = 'Untitled';
	private message = '';
	/** What the file said of the active part's view. It goes back into the file. */
	private scene = emptyScene();
	/** The active part as it was built last. */
	private built: { key: string; build: PartBuild } | undefined;
	private requests = 0;

	constructor(private readonly options: HeadlessOptions) {
		const { kernel, sketcher, confirmReplace } = options;
		this.builds = new PartBuildService({ resolveSketches: sketcher.resolve, solveProjection: sketcher.solveProjection, worker: kernel });
		this.documents = new DocumentController({ pickProjectFile: async () => null, download: nothing }, {
			editorReady: () => true, inModelMode: () => true, canSave: () => true, canRestore: () => true,
			closeInteractions: nothing, beginSave: () => nothing, selectedSketch: () => undefined, changed: nothing,
			created: () => {
				[this.message, this.scene, this.marker] = ['', emptyScene(), undefined];
			},
			setName: name => { this.name = name; },
			// With nobody to ask, openFile refuses to lose changes before it comes to this.
			confirmReplace: async action => confirmReplace ? await confirmReplace(action) : 'discard',
			captureScene: () => this.captureScene(),
			opened: ({ restore, applied, scene, partChanged, fileName }) => {
				if (fileName !== undefined) void this.meshes.keep([...usedMeshes(this.documents.snapshot().parts)]);
				this.message = '';
				if (applied) this.marker = applied.marker;
				else if (!restore || partChanged) {
					this.scene = scene ?? emptyScene();
					this.marker = scene?.timelineMarkerAfterId;
				}
				this.marker = normalizedMarker(resolveTimelineEntries(this.documents.project), this.marker);
			},
			show: message => { this.message = message; },
		}, () => ++this.requests, ({ request, sketches, parameters }) => {
			sketcher.resolve(sketches as Project['sketches'], parameters).then(
				states => this.documents.completeOpen(request, states),
				(error: unknown) => this.documents.failOpen(request, error instanceof Error ? error.message : String(error)),
			);
		}, (contents, flat, progress) => kernel.importStep(contents, flat, progress));
		this.run = createCommands({ ...this.host(), ...options.host }, options.timeout);
	}

	get version(): string { return `${this.options.run}-${this.documents.history.currentVersion}`; }

	/** The document was written to a file as it was in this version. */
	saved(version: string): void {
		if (version === this.version) this.documents.history.save(this.documents.history.currentVersion);
	}

	private captureScene(): ProjectScene {
		const { features } = this.documents.project;
		const present = new Set(features.map(({ id }) => id));
		const { bodies, ...rest } = this.scene;
		return { ...rest, bodies: { ...bodies, hidden: bodies.hidden.filter(id => present.has(splitBodyOwner(id) ?? id)) }, timelineMarkerAfterId: this.marker };
	}

	private async build(project: Project, marker?: TimelineMarker): Promise<PartGeometry> {
		const { bodies, records, failure, problems } = await this.builds.build(project, marker);
		return { bodies, records: async ids => ids.map(id => records?.get(id)), failure, problems };
	}

	/** Builds the active part, so that what is wrong with it is known. */
	private async settle(): Promise<PartBuild> {
		const { project } = this.documents;
		const key = this.builds.key(project, this.marker);
		const build = await this.builds.build(project, this.marker, key);
		this.built = { key, build };
		return build;
	}

	/** Waits for a change of the document that began, and for its build. False if the document stayed as it was. */
	private async change(begin: () => boolean | Promise<boolean>): Promise<boolean> {
		const before = this.documents.history.currentVersion;
		if (!await begin()) return false;
		await this.documents.whenOpened();
		if (this.documents.history.currentVersion === before) return false;
		await this.settle();
		return true;
	}

	/** There is nobody to ask about changes. A file that was only read is not worth keeping. */
	private keepChanges(what: string): void {
		const { history } = this.documents;
		if (!this.options.confirmReplace && history.dirty && history.peek('undo')) {
			throw new AgentError('not_allowed', `The document has changes that are in no file, and ${what} would lose them. Write them with save_copy first, or take them back with undo_redo.`);
		}
	}

	private async status(): Promise<AgentStatus> {
		const { documents } = this;
		const { project, assembly, activePartId } = documents;
		const { bodies, failure } = await this.settle();
		return {
			document: { name: this.name, version: this.version, unsavedChanges: documents.history.dirty },
			parts: documents.parts.map(({ id, name }) => ({ id, name, ...(id === activePartId ? { active: true as const } : {}) })),
			activePart: { sketches: project.sketches.length, features: project.features.length, bodies: bodies.length },
			build: { state: !project.features.length ? 'empty' : failure ? 'failed' : 'ready', message: failure ?? this.message },
			...(assembly ? { assembly: { components: assembly.occurrences.length, joints: assembly.joints.length } } : {}),
		};
	}

	private document(): DocumentSource {
		const { activePartId, parts, assembly } = this.documents;
		return { name: this.name, version: this.version, activePart: activePartId, parts, assembly, featureName: (feature, index) => feature.name ?? defaultFeatureName(feature, index) };
	}

	private part(id: number): PartSource | undefined {
		const { parts, project, activePartId } = this.documents;
		const record = parts.find(part => part.id === id);
		if (!record) return;
		if (id !== activePartId) {
			return { id, name: record.name, project: partProject(record, project.parameters, project.materials), marker: record.scene?.timelineMarkerAfterId };
		}
		const known = this.built?.key === this.builds.key(project, this.marker) ? this.built.build : undefined;
		return { id, name: record.name, project, marker: this.marker, hiddenBodies: new Set(this.captureScene().bodies.hidden), problems: known?.problems, splitBodies: known?.splitBodies };
	}

	private async settledAssembly(assembly: Readonly<Assembly> = this.documents.assembly ?? emptyAssembly()): Promise<SettledAssembly> {
		return settledAssembly(assembly, this.documents.parameterValues, async id => {
			const part = this.part(id);
			return part && this.builds.build(part.project, part.marker);
		});
	}

	/** What the commands work on. */
	host(): AutomationHost {
		const { documents, builds, options: { kernel, sketcher } } = this;
		const { history } = documents;
		return {
			status: () => this.status(),
			showWorkspace: async () => {},
			whenShown: async () => {},
			screenshot: () => undefined,
			meshes: { operations: this.meshes, get: hash => documents.meshes.get(hash), set: (hash, data) => documents.meshes.set(hash, data) },
			unreadable: () => documents.isOpening ? 'A document is opening.' : undefined,
			blocked: () => documents.isOpening ? 'A document is opening.' : undefined,
			document: () => this.document(),
			part: id => this.part(id),
			geometry: ({ project, marker }) => this.build(project, marker),
			tryBuild: (project, marker) => this.build(project, marker),
			partBuild: ({ project, marker }) => builds.build(project, marker),
			placeSketch: (...args) => builds.sketch(...args),
			projectFace: (...args) => builds.projectFace(...args),
			pieces: (...args) => builds.pieces(...args),
			seams: (...args) => builds.seams(...args),
			buildSketch: input => sketcher.build(input),
			measure: (...args) => kernel.measureAssembly(...args),
			sizes: records => kernel.bodySizes(records),
			interference: (records, pairs, signal) => kernel.interference(records, pairs, { signal }),
			exportBodies: (format, spec) => kernel.exportAssembly(format, spec),
			settled: () => this.settledAssembly(),
			apply: next => this.change(() => documents.applyProject(next)),
			changeDocument: async (edit, label) => {
				const [version, active] = [history.currentVersion, documents.activePartId];
				let kept = true;
				const began = documents.changeDocument(state => {
					const next = edit(state);
					kept = next.activePart === active;
					return next;
				}, label);
				if (!began) return false;
				await documents.whenOpened();
				await this.settle();
				return kept || history.currentVersion !== version || documents.activePartId !== active;
			},
			historyStep: direction => history.peek(direction),
			restore: direction => this.change(() => {
				documents.restore(direction, undefined);
				return true;
			}),
			openFile: (file, { asking, signal }) => {
				this.keepChanges(`opening ${file.name}`);
				return this.change(() => documents.openFile(file, { ...(this.options.confirmReplace ? { asking } : {}), signal, action: `the agent opens ${file.name}` }));
			},
			newDocument: async ({ asking, signal }) => {
				this.keepChanges('a new one');
				return this.change(() => documents.create({ ...(this.options.confirmReplace ? { asking } : {}), signal, action: 'the agent makes a new document' }));
			},
			readBodies: file => documents.readStepBodies(file),
			readDocument: file => documents.readFile(file),
			insertTarget: () => documents.insertTarget(this.marker),
			insert: (insertion, label) => documents.insertDocument(insertion, label),
			saveCopy: () => documents.copy(),
		};
	}
}
