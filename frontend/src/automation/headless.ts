import { Box3, Vector3 } from 'three';
import { emptyAssembly, poseMatrix, type Assembly } from '../assembly';
import type { ModelCameraState } from '../camera';
import { DocumentController } from '../documentController';
import { defaultFeatureName } from '../featureName';
import { settledAssembly, type SettledAssembly } from '../jointEvaluation';
import { createMeshOperations } from '../meshOperations';
import type { MeshOperations } from '../meshProtocol';
import type { ModelWorkerClient } from '../modelWorkerClient';
import { partProject, usedMeshes } from '../mircadDocument';
import { nest } from '../nesting';
import { PartBuildService, type PartBuild, type TimelineMarker } from '../partBuildService';
import { splitBodyOwner } from '../modelProtocol';
import type { Point3 } from '../modelProtocol';
import { featureSketchIds, type Project, type ProjectScene } from '../project';
import type { ResolvedSketch } from '../sketchResolver';
import { hidesItsSketches } from '../visibility';
import type { PointLink, ProjectedEdge, SketchBuildInput, SketchBuildReport, SketchState } from '../sketchProtocol';
import { normalizedMarker, resolveTimelineEntries } from '../timelineModel';
import { createCommands, type AutomationHost } from './commands';
import type { CamWorkers } from './camWork';
import { onPart } from './camProgram';
import { takeCam } from '../cam/camData';
import { starterMachines } from '../cam/camMachine';
import { setupGeometry } from '../cam/setupGeometry';
import type { DocumentSource, PartGeometry, PartSource } from './documentReport';
import { bodyBounds } from './geometryQuery';
import { AgentError, camCounts, type AgentStatus, type ViewLayer, type ViewState, type ViewWorkspace } from './protocol';
import { cameraFor, viewDirections, type LayerChange } from './viewEdit';

/** The kernel, as the application reaches it: its worker answers without a model on screen. */
export type HeadlessKernel = Pick<ModelWorkerClient, 'buildPart' | 'pointSource' | 'projectFace' | 'bodyIds' | 'sheetPieces' | 'tabSlotMade' | 'stepSeams'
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
	/** The threads for milling. */
	cam?: CamWorkers;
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
	private assemblyCamera: ModelCameraState | undefined;
	private camCamera: ModelCameraState | undefined;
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
				[this.message, this.scene, this.assemblyCamera, this.camCamera, this.marker] = ['', emptyScene(), undefined, undefined, undefined];
			},
			setName: name => { this.name = name; },
			// With nobody to ask, openFile refuses to lose changes before it comes to this.
			confirmReplace: async action => confirmReplace ? await confirmReplace(action) : 'discard',
			captureScene: () => this.captureScene(),
			captureAssemblyCamera: () => this.assemblyCamera,
			captureCamCamera: () => this.camCamera,
			opened: source => {
				const { restore, applied, scene, partChanged, fileName } = source;
				if (fileName !== undefined) {
					this.assemblyCamera = source.assemblyCamera;
					this.camCamera = source.camCamera;
					void this.meshes.keep([...usedMeshes(this.documents.snapshot().parts)]);
				}
				this.message = '';
				if (applied) this.marker = applied.marker;
				else if (!restore || partChanged) {
					this.scene = scene ?? emptyScene();
					this.marker = scene?.timelineMarkerAfterId;
				}
				this.marker = normalizedMarker(resolveTimelineEntries(this.documents.project), this.marker);
			},
			show: message => { this.message = message; },
			// Commands answer with the warnings themselves.
			warn: nothing,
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
		const { features, sketches, construction: constructed, sections: cuts = [], references: drawnAfter = [] } = this.documents.project;
		const { bodies, sketches: drawn, construction, sections, references, sketchVisibilityOverrides, ...rest } = this.scene;
		/** What was deleted is not hidden any more: a new item may get the same id. */
		const kept = (ids: readonly number[], items: readonly { id: number }[]) => ids.filter(id => items.some(item => item.id === (splitBodyOwner(id) ?? id)));
		return {
			...rest, bodies: { ...bodies, hidden: kept(bodies.hidden, features) }, sketches: { ...drawn, hidden: kept(drawn.hidden, sketches) },
			...(construction ? { construction: { ...construction, hidden: kept(construction.hidden, constructed) } } : {}),
			...(sections ? { sections: { ...sections, hidden: kept(sections.hidden, cuts) } } : {}),
			...(references && drawnAfter.length ? { references: { ...references, hidden: kept(references.hidden, drawnAfter) } } : {}),
			sketchVisibilityOverrides: kept(sketchVisibilityOverrides, sketches), timelineMarkerAfterId: this.marker,
		};
	}

	private view(): ViewState {
		const { mode, toolset } = this.documents;
		const scene = this.captureScene();
		const layer = (name: ViewLayer) => ({ group: scene[name]?.group ?? true, hidden: new Set(scene[name]?.hidden) });
		const sketches = layer('sketches');
		// The application does the same with the file: a sketch hides once an operation uses it, unless someone chose otherwise.
		for (const id of this.documents.project.features.flatMap(feature => hidesItsSketches(feature) ? [...featureSketchIds(feature)] : [])) {
			if (!scene.sketchVisibilityOverrides.includes(id)) sketches.hidden.add(id);
		}
		return {
			workspace: mode !== 'model' ? mode : toolset === 'solid' ? 'model' : toolset === 'sheet' ? 'sheet_metal' : toolset,
			layers: { bodies: layer('bodies'), sketches, construction: layer('construction'), sections: layer('sections'), references: layer('references') },
		};
	}

	/** The workspace that the file opens in. */
	private openWorkspace(workspace: ViewWorkspace): void {
		const { documents } = this;
		if (workspace === 'assembly') {
			if (!documents.assembly) throw new AgentError('not_found', 'The document has no assembly yet. Place parts with edit_assembly.');
			documents.mode = 'assembly';
			return;
		}
		if (workspace === 'manufacture') {
			if (!documents.cam?.setups.length) throw new AgentError('not_found', 'The document has no milling setup yet, and a file without one does not open in Manufacture. Make one with edit_cam.');
			documents.mode = 'manufacture';
			return;
		}
		documents.mode = 'model';
		documents.toolset = workspace === 'model' ? 'solid' : workspace === 'sheet_metal' ? 'sheet' : workspace;
	}

	private setLayers(changes: readonly LayerChange[]): void {
		for (const { layer, hidden, chosen } of changes) {
			this.scene = {
				...this.scene, [layer]: { group: true, hidden: [...hidden] },
				...(layer === 'sketches' ? { sketchVisibilityOverrides: [...new Set([...this.scene.sketchVisibilityOverrides, ...chosen])] } : {}),
			};
		}
	}

	/** Sets the camera that the file opens with. False when there is nothing to look at. */
	private async lookFrom(direction: Point3 | undefined, frame: readonly number[] | undefined): Promise<boolean> {
		const { documents } = this;
		const inAssembly = documents.mode === 'assembly', setup = documents.mode === 'manufacture' ? documents.cam?.setups[0] : undefined;
		const box = new Box3();
		if (setup) {
			const source = this.part(setup.part)!, geometry = setupGeometry(setup, await this.builds.build(source.project, source.marker));
			const { stock, model } = geometry;
			// These boxes lie along the axes of the setup, with the part's origin in them.
			for (const { min, max } of [stock, model].flatMap(found => found ?? [])) {
				for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) box.expandByPoint(new Vector3(...onPart(geometry, [x, y, z], true)));
			}
		} else if (inAssembly) {
			const { poses } = await this.settledAssembly();
			for (const { id, part, hidden, suppressed } of documents.assembly?.occurrences ?? []) {
				const source = (frame ? frame.includes(id) : !hidden && !suppressed) && this.part(part);
				const pose = poses.get(id);
				if (!source || !pose) continue;
				const { bodies } = await this.builds.build(source.project, source.marker);
				for (const body of bodies) box.union(bodyBounds(body, poseMatrix(pose)));
			}
		} else {
			const { layers: { bodies: { group, hidden } } } = this.view();
			const { bodies, flatBodies = [] } = await this.settle();
			for (const body of [...bodies, ...flatBodies]) {
				if (frame ? frame.includes(body.id) : group && !hidden.has(body.id)) box.union(bodyBounds(body));
			}
		}
		if (box.isEmpty()) return false;
		const before = setup ? this.camCamera : inAssembly ? this.assemblyCamera : this.scene.camera;
		const [x, y, z] = [0, 1, 2].map(axis => before ? before.position[axis] - before.target[axis] : viewDirections.home[axis]);
		const camera = cameraFor(box, direction ?? [x, y, z]);
		if (setup) this.camCamera = camera;
		else if (inAssembly) this.assemblyCamera = camera;
		else this.scene = { ...this.scene, camera };
		return true;
	}

	private async build(project: Project, marker?: TimelineMarker): Promise<PartGeometry> {
		const { bodies, flats, tabSlots, crossSlots, records, failure, problems } = await this.builds.build(project, marker);
		return { bodies, flats, tabSlots, crossSlots, records: async ids => ids.map(id => records?.get(id)), failure, problems };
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
		const { project, assembly, activePartId, cam } = documents;
		const { bodies, failure } = await this.settle();
		return {
			document: { name: this.name, version: this.version, unsavedChanges: documents.history.dirty },
			parts: documents.parts.map(({ id, name }) => ({ id, name, ...(id === activePartId ? { active: true as const } : {}) })),
			activePart: { sketches: project.sketches.length, features: project.features.length, bodies: bodies.length },
			build: { state: !project.features.length ? 'empty' : failure ? 'failed' : 'ready', message: failure ?? this.message },
			...(assembly ? { assembly: { components: assembly.occurrences.length, joints: assembly.joints.length } } : {}),
			...(cam ? { cam: camCounts(cam) } : {}),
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

	private camWorkers(): CamWorkers {
		const { cam } = this.options;
		if (!cam) throw new AgentError('unavailable', 'There is no milling module here.');
		return cam;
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
			shownSetup: () => documents.cam?.setups[0]?.id,
			showSetup: async () => {},
			showProgram: async () => false,
			cam: () => documents.cam,
			changeCam: (cam, label) => this.change(() => documents.editCam(state => takeCam(state, cam), label)),
			machines: starterMachines,
			startPaths: () => this.camWorkers().startPaths(),
			startSimulation: () => this.camWorkers().startSimulation(),
			view: () => this.view(),
			openWorkspace: async workspace => this.openWorkspace(workspace),
			setLayers: changes => this.setLayers(changes),
			lookFrom: (direction, frame) => this.lookFrom(direction, frame),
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
			tabSlotMade: (...args) => builds.tabSlotMade(...args),
			seams: (...args) => builds.seams(...args),
			buildSketch: input => sketcher.build(input),
			nest: async input => nest(input),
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
			openFile: (file, { asking, signal, warned }) => {
				this.keepChanges(`opening ${file.name}`);
				return this.change(() => documents.openFile(file, { ...(this.options.confirmReplace ? { asking } : {}), signal, warned, action: `the agent opens ${file.name}` }));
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
