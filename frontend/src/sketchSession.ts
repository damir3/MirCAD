import type { DocumentController } from './documentController';
import type { ModelBuildCoordinator } from './modelBuildCoordinator';
import type { ModelStep, SketchPlane } from './modelProtocol';
import type { ModelWorkerClient } from './modelWorkerClient';
import type { SketchFeature } from './project';
import type { SketchResolver } from './sketchResolver';
import { dependentSketches, isAlreadyProjected, isPlacedBy, needsProjection, projectionSupport, sketchPrecedes, sketchReferences, sketchResolver } from './sketchReferences';
import type { SketchSections } from './sketchSections';
import { placeAfterReferences } from './timelineModel';
import type { HistoryEntry } from './projectHistory';
import type { ProjectionInput, SketchEditorClient, SketchEditorEvent } from './sketchEditorClient';
import type { Coordinates, EditorRequest, PointLink, ProjectedEdge, ProjectionResolution, SketchState, SketchViewport } from './sketchProtocol';
import type { createViewport, SketchTransitionTarget } from './viewport';

interface SketchElements {
	frame: HTMLIFrameElement;
	modelShell: HTMLElement;
	viewportHost: HTMLElement;
	modelCanvas: HTMLElement;
}

interface SketchWorkspace {
	currentSketch(): SketchFeature | undefined;
	checkpoint(): HistoryEntry;
	planeFrame(sketch: SketchFeature): SketchPlane | undefined;
	sketchFeatureIndex(id: number): number;
	projectionSteps(id: number, steps: ModelStep[]): ModelStep[];
	updateDrafts(): void;
	finishRename(): void;
	closeMenu(): void;
	historyChanged(): void;
	refresh(): void;
	refreshSketches(): void;
	selectSketch(id: number | undefined): void;
	show(message: string, error?: boolean): void;
}

export class SketchSession {
	readonly states = new Map<number, SketchState>();
	private pendingModelUpdate: number | undefined;
	private loadedId: number | undefined;
	private loadedSnapshot: unknown;
	private loadedParameterValues: ReadonlyMap<string, number> | undefined;
	private session = 0;
	private readyFlag = false;
	private curveSupport = false;
	private edit: { id: number; before: HistoryEntry; changed: boolean } | undefined;
	private currentPhase: 'model' | 'preparing' | 'sketch' = 'model';
	private pendingEntry: { session: number; sketchId: number; fitRequest?: number } | undefined;
	private initialView: SketchViewport | undefined;

	constructor(
		private readonly editor: Pick<SketchEditorClient, 'send' | 'resolveProjection' | 'load'>,
		private readonly worker: Pick<ModelWorkerClient, 'projectFace'>,
		private readonly model: Pick<ModelBuildCoordinator, 'builtSteps' | 'placements' | 'setPlacement' | 'removePlacement' | 'rebuild'>,
		private readonly documents: Pick<DocumentController, 'project' | 'parameterValues' | 'isOpening' | 'history'>,
		private readonly elements: SketchElements,
		private readonly viewport: () => ReturnType<typeof createViewport> | undefined,
		private readonly nextRequest: () => number,
		private readonly workspace: SketchWorkspace,
		private readonly sections?: SketchSections,
	) {}

	get phase(): 'model' | 'preparing' | 'sketch' { return this.currentPhase; }
	get isReady(): boolean { return this.readyFlag; }
	get hasCurves(): boolean { return this.curveSupport; }
	get hasEdit(): boolean { return this.edit !== undefined; }

	ready(curves: boolean): void {
		this.readyFlag = true;
		this.curveSupport = curves;
	}

	reload(): void {
		this.readyFlag = false;
		this.editor.load();
	}

	isActive(session: number): boolean {
		return this.phase === 'sketch' && session === this.session;
	}

	discardEdit(): void {
		this.pendingModelUpdate = undefined;
		this.edit = undefined;
	}

	reset(): void {
		this.pendingModelUpdate = undefined;
		this.loadedId = undefined;
		this.states.clear();
	}

	loadStates(sketches: readonly { id: number; state: SketchState }[]): void {
		this.reset();
		this.session++;
		for (const { id, state } of sketches) {
			this.states.set(id, state);
			const sketch = this.documents.project.sketches.find(entry => entry.id === id);
			if (sketch && !needsProjection(sketch)) sketch.snapshot = state.snapshot;
		}
	}

	/** Solves the sketches whose fonts were missing again. Returns whether any of them changed. */
	async loadMissingFonts(resolver: Pick<SketchResolver, 'resolve'>): Promise<boolean> {
		const { project, parameterValues } = this.documents;
		const missing = project.sketches.filter(sketch => this.states.get(sketch.id)?.missingFonts);
		const before = new Map(missing.map(({ id }) => [id, this.states.get(id)]));
		const solved = await resolver.resolve(missing.map(({ id, snapshot }) => ({ id, snapshot })), parameterValues);
		if (project !== this.documents.project) return false;
		// A sketch edited meanwhile has a newer state.
		const current = solved.filter(({ id }) => this.states.get(id) === before.get(id));
		for (const { id, state } of current) this.states.set(id, state);
		return current.length > 0;
	}

	forgetDeleted(ids: ReadonlySet<number>): void {
		if (this.loadedId === undefined || !ids.has(this.loadedId)) return;
		this.loadedId = undefined;
		this.loadedSnapshot = undefined;
		this.session++;
	}

	renameLoaded(id: number, name: string): void {
		if (this.loadedId === id) this.editor.send({ type: 'mircad:name', name });
	}

	/** New sketches whose projected edges are copied into them as their own geometry when first shown. */
	readonly pendingCopies = new Set<number>();

	beginNewEdit(id: number): void {
		this.edit = { id, before: this.workspace.checkpoint(), changed: true };
	}

	openNewSketch(sketch: SketchFeature): void {
		this.loadedId = sketch.id;
		this.load({ type: 'mircad:reset', session: ++this.session, parameters: this.documents.parameterValues });
		this.editor.send({ type: 'mircad:name', name: sketch.name });
		this.prepare(sketch);
	}

	resumeEdit(sketch: SketchFeature, reload: boolean): void {
		this.edit = { id: sketch.id, before: this.workspace.checkpoint(), changed: false };
		if (reload) this.load({ type: 'mircad:parameters', session: this.session, snapshot: sketch.snapshot, parameters: this.documents.parameterValues });
	}

	private load(request: Extract<EditorRequest, { type: 'mircad:reset' | 'mircad:restore' | 'mircad:parameters' }>): void {
		this.loadedParameterValues = request.parameters;
		this.editor.send(request);
	}

	finishEdit(): void {
		const edit = this.edit;
		this.edit = undefined;
		if (!edit?.changed) return;
		const previous = edit.before.project.sketches.find(sketch => sketch.id === edit.id);
		const current = this.documents.project.sketches.find(sketch => sketch.id === edit.id);
		if (current && (JSON.stringify(previous?.snapshot) !== JSON.stringify(current.snapshot)
			|| JSON.stringify(previous?.constructionEdges) !== JSON.stringify(current.constructionEdges))) {
			this.documents.history.record(edit.before);
		}
	}

	private transitionTarget(id: number, plane: SketchPlane, viewport: SketchViewport): SketchTransitionTarget {
		const frameRect = this.elements.frame.getBoundingClientRect();
		return {
			id,
			plane,
			viewBox: viewport.viewBox,
			sketchRect: {
				x: frameRect.left + viewport.rect.x,
				y: frameRect.top + viewport.rect.y,
				width: viewport.rect.width,
				height: viewport.rect.height,
			},
		};
	}

	syncView(): void {
		const view = this.viewport();
		if (!view || this.phase !== 'sketch' || !this.initialView || this.initialView.session !== this.session) return;
		const sketch = this.documents.project.sketches.find(entry => entry.id === this.edit?.id);
		const plane = sketch && this.workspace.planeFrame(sketch);
		if (!sketch || !plane) {
			this.elements.viewportHost.hidden = true;
			return;
		}
		const frameRect = this.elements.frame.getBoundingClientRect();
		const { x, y, width, height } = this.initialView.rect;
		Object.assign(this.elements.viewportHost.style, {
			left: `${frameRect.left + x}px`, top: `${frameRect.top + y}px`, width: `${width}px`, height: `${height}px`,
		});
		this.elements.viewportHost.hidden = false;
		view.setSketchView({ id: sketch.id, plane, viewBox: this.initialView.viewBox });
	}

	private prepare(sketch: SketchFeature): void {
		const view = this.viewport();
		if (!view) {
			this.setMode('sketch');
			return;
		}
		this.workspace.finishRename();
		this.currentPhase = 'preparing';
		this.initialView = undefined;
		this.pendingEntry = { session: this.session, sketchId: sketch.id };
		this.elements.modelShell.inert = true;
		this.elements.frame.classList.add('mircad-sketch-preparing');
		this.elements.frame.setAttribute('aria-hidden', 'true');
		this.elements.frame.tabIndex = -1;
		this.elements.frame.hidden = false;
	}

	private requestEntryFit(session: number, sketchId: number): void {
		if (this.phase !== 'preparing' || this.pendingEntry?.session !== session || this.pendingEntry.sketchId !== sketchId) return;
		const fitRequest = this.nextRequest();
		this.pendingEntry.fitRequest = fitRequest;
		this.editor.send({ type: 'mircad:fit', session, request: fitRequest });
	}

	private finishEntry(initialView?: SketchViewport): void {
		const view = this.viewport();
		this.pendingEntry = undefined;
		this.currentPhase = 'sketch';
		this.elements.modelShell.inert = false;
		this.initialView = initialView;
		if (view) {
			this.elements.viewportHost.inert = true;
			this.elements.viewportHost.classList.add('mircad-sketch-underlay');
			this.elements.frame.before(this.elements.viewportHost);
			if (initialView) this.syncView();
			else {
				this.elements.viewportHost.hidden = true;
				view.setSketchView(undefined);
			}
		}
		this.elements.frame.classList.remove('mircad-sketch-preparing');
		this.elements.frame.removeAttribute('aria-hidden');
		this.elements.frame.removeAttribute('tabindex');
		this.elements.frame.hidden = false;
		this.elements.modelShell.hidden = true;
		this.elements.frame.focus();
		if (!initialView) requestAnimationFrame(() => this.editor.send({ type: 'mircad:fit' }));
	}

	setMode(value: 'model' | 'sketch', exitTarget?: SketchTransitionTarget): void {
		const view = this.viewport();
		const editing = value === 'sketch';
		if (editing) {
			this.workspace.closeMenu();
			this.workspace.finishRename();
		}
		const wasEditing = this.phase === 'sketch';
		if (!editing) {
			this.sections?.clear();
			this.lost.clear();
		}
		this.pendingEntry = undefined;
		this.currentPhase = value;
		this.elements.modelShell.inert = false;
		this.initialView = undefined;
		this.elements.frame.classList.remove('mircad-sketch-preparing');
		this.elements.frame.removeAttribute('aria-hidden');
		this.elements.frame.removeAttribute('tabindex');
		if (!wasEditing && view && editing) {
			this.elements.viewportHost.hidden = true;
			this.elements.viewportHost.inert = true;
			this.elements.viewportHost.classList.add('mircad-sketch-underlay');
			this.elements.frame.before(this.elements.viewportHost);
		}
		this.elements.frame.hidden = !editing;
		this.elements.modelShell.hidden = editing;
		if (view && !editing) {
			if (this.elements.viewportHost.parentElement !== this.elements.modelCanvas) this.elements.modelCanvas.prepend(this.elements.viewportHost);
			this.elements.viewportHost.classList.remove('mircad-sketch-underlay');
			Object.assign(this.elements.viewportHost.style, { left: '', top: '', width: '', height: '' });
			this.elements.viewportHost.inert = false;
			this.elements.viewportHost.hidden = false;
			if (exitTarget) view.leaveSketchTransition(exitTarget);
			else view.setSketchView(undefined);
		}
		if (editing) requestAnimationFrame(() => {
			this.elements.frame.focus();
			this.editor.send({ type: 'mircad:fit' });
		});
	}

	resolveProjection(input: Omit<ProjectionInput, 'parameters'>): Promise<ProjectionResolution> {
		return this.editor.resolveProjection({ ...input, parameters: this.documents.parameterValues });
	}

	async solveProjectedState(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[]): Promise<SketchState> {
		return (await this.resolveProjection({ snapshot, links, edges, constructionEdges })).state;
	}

	private support(sketch: Pick<SketchFeature, 'support' | 'plane' | 'snapshot'>) {
		return projectionSupport(sketch, sketchResolver(this.documents.project.sketches, this.states,
			({ id }) => this.model.placements.get(id)?.projection));
	}

	/** Projects the sketch's face and references into the editor. `keepView` leaves its zoom alone. */
	async showProjection(sketch: SketchFeature, keepView = false): Promise<void> {
		const session = this.session;
		const selected = () => session === this.session && sketch.id === this.loadedId && this.phase !== 'model';
		const support = this.support(sketch);
		if (!support) {
			this.editor.send({ type: 'mircad:projection', session, supported: false, constructionEdges: [], edges: [] });
			this.requestEntryFit(session, sketch.id);
			this.showSection(sketch);
			return;
		}
		let edges: ProjectedEdge[] = [];
		let failure: string | undefined;
		let positioned = false;
		const references = sketchReferences(sketch).map(({ id, source }) => ({ id, source }));
		try {
			const projected = await this.worker.projectFace(support, this.workspace.projectionSteps(sketch.id, this.model.builtSteps));
			if (!selected() || !isPlacedBy(sketch, support)) return;
			edges = projected.edges;
			this.model.setPlacement(sketch.id, { support, projection: projected });
			positioned = true;
			this.workspace.refreshSketches();
			if (this.workspace.sketchFeatureIndex(sketch.id) < 0 && sketch.links.length) {
				const state = await this.solveProjectedState(sketch.snapshot, sketch.links, edges, sketch.constructionEdges);
				if (!selected()) return;
				if (JSON.stringify(sketch.snapshot) !== JSON.stringify(state.snapshot)) {
					sketch.snapshot = state.snapshot;
					this.states.set(sketch.id, state);
					this.load({ type: 'mircad:restore', session: ++this.session, snapshot: sketch.snapshot, parameters: this.documents.parameterValues });
					if (this.pendingEntry?.sketchId === sketch.id) this.pendingEntry.session = this.session;
					return;
				}
			}
		} catch (error) {
			if (!selected()) return;
			if (!positioned) this.model.removePlacement(sketch.id);
			this.workspace.refreshSketches();
			failure = error instanceof Error ? error.message : String(error);
		}
		if (selected()) {
			const copy = this.pendingCopies.delete(sketch.id) && edges.length > 0;
			if (copy) sketch.constructionEdges = edges.map(edge => edge.key);
			this.editor.send({ type: 'mircad:projection', session, supported: true, constructionEdges: sketch.constructionEdges, edges, error: failure,
				...(copy ? { copy: true as const } : {}), ...(references.length && !failure ? { references } : {}), ...(keepView ? { keepView: true as const } : {}) });
			this.requestEntryFit(session, sketch.id);
			this.showSection(sketch);
		}
	}

	/** Curves of older sections that the new one does not have. */
	private readonly lost = new Set<string>();

	/** Show what the sketch cuts out of meshes, and whether its curves are still from there. */
	private showSection(sketch: SketchFeature): void {
		const { sections } = this;
		const plane = this.workspace.planeFrame(sketch);
		if (!sections || !plane) return;
		void sections.show(plane);
		const outdated = sections.outdated(sketchReferences(sketch), plane);
		for (const id of this.lost) if (!outdated.some(entry => entry.id === id)) this.lost.delete(id);
		this.editor.send({ type: 'mircad:section', session: this.session, available: sections.available, slice: sections.slice,
			outdated: outdated.length, lost: [...this.lost] });
	}

	setSlice(slice: boolean): void {
		if (this.sections && this.phase === 'sketch') this.sections.slice = slice;
	}

	/** Cut the sections that have changed anew and put their curves in place of the old ones, or keep those. */
	async updateSection(session: number, keep: boolean): Promise<void> {
		const { sections } = this;
		const sketch = this.documents.project.sketches.find(entry => entry.id === this.loadedId);
		const plane = sketch && this.workspace.planeFrame(sketch);
		if (!sections || !sketch || !plane || !this.isActive(session)) return;
		const references = sketchReferences(sketch);
		const outdated = sections.outdated(references, plane);
		try {
			const found = keep ? sections.kept(outdated, plane) : await sections.recut(outdated, plane);
			const support = this.support({ support: sketch.support, plane: sketch.plane,
				snapshot: { externalReferences: references.map(reference => ({ ...reference, source: found.get(reference.id) ?? reference.source })) } });
			if (!support) return;
			const { edges } = await this.worker.projectFace(support, this.workspace.projectionSteps(sketch.id, this.model.builtSteps));
			if (!this.isActive(session)) return;
			this.lost.clear();
			for (const { id } of outdated) if (!found.has(id)) this.lost.add(id);
			const replaced = [...found].flatMap(([id, source]) => {
				const edge = edges.find(entry => entry.key === id);
				return edge ? [{ id, source, edge }] : [];
			});
			if (replaced.length) this.editor.send({ type: 'mircad:replace-references', session, references: replaced });
			else this.showSection(sketch);
		} catch (error) {
			if (this.isActive(session)) this.editor.send({ type: 'mircad:reference-rejected', message: error instanceof Error ? error.message : String(error) });
		}
	}

	private hoveringReference = false;

	private referenceAt([x, y]: Coordinates) {
		if (this.phase !== 'sketch') return;
		const { left, top } = this.elements.frame.getBoundingClientRect();
		return this.viewport()?.pickSketchReference(left + x, top + y);
	}

	/** Outlines what the Project tool would take from under the pointer. */
	hoverReference(client: Coordinates | null): void {
		const points = client ? this.referenceAt(client)?.points ?? [] : [];
		if (!points.length && !this.hoveringReference) return;
		this.hoveringReference = points.length > 0;
		this.editor.send({ type: 'mircad:reference-hover', points });
	}

	private lastPick: { loop: string; time: number } | undefined;

	/**
	 * Projects what is under the pointer into the open sketch, as a reference that follows the model.
	 * A second click on a curve of a section takes the rest of its outline.
	 */
	async pickReference(client: Coordinates, construction: boolean): Promise<void> {
		const { source, loop } = this.referenceAt(client) ?? {};
		const twice = loop !== undefined && this.lastPick?.loop === loop && performance.now() - this.lastPick.time < 500;
		this.lastPick = loop === undefined || twice ? undefined : { loop, time: performance.now() };
		const { project } = this.documents;
		const sketch = project.sketches.find(entry => entry.id === this.loadedId);
		if (!source || !sketch) return;
		const session = this.session;
		const reject = (message: string) => this.editor.send({ type: 'mircad:reference-rejected', message });
		const references = sketchReferences(sketch);
		const known = new Set(references.map(reference => JSON.stringify(reference.source)));
		const sources = (twice ? this.sections?.outline(loop) ?? [] : [source]).filter(entry => !known.has(JSON.stringify(entry)));
		if (!sources.length) return reject('Already projected.');
		const steps = this.workspace.projectionSteps(sketch.id, this.model.builtSteps);
		if ('sketch' in source) {
			const other = project.sketches.find(entry => entry.id === source.sketch);
			if (!other || !sketchPrecedes(project, other, sketch.id, new Set(steps.map(step => step.id)))) {
				return reject(`${other?.name ?? 'That sketch'} depends on this sketch or on later operations.`);
			}
		}
		const candidates = sources.map((entry, index) => ({ id: `candidate-${index}`, source: entry, ...(construction ? { construction } : {}) }));
		const support = this.support({ support: sketch.support, plane: sketch.plane, snapshot: { externalReferences: [...references, ...candidates] } });
		if (!support) return;
		try {
			const { edges } = await this.worker.projectFace(support, steps);
			if (session !== this.session || this.phase !== 'sketch') return;
			const found = candidates.flatMap(({ id, source: from }) => {
				const edge = edges.find(entry => entry.key === id);
				return edge ? [{ source: from, edge }] : [];
			});
			const added = found.filter(({ edge }) => !isAlreadyProjected(edges, edge));
			if (added.length) this.editor.send({ type: 'mircad:add-references', session, construction, references: added });
			else reject(found.length ? 'Already projected.' : 'That geometry comes after this sketch in the timeline.');
		} catch (error) {
			if (session === this.session) reject(error instanceof Error ? error.message : String(error));
		}
	}

	editSelected(): void {
		const sketch = this.workspace.currentSketch();
		if (!this.isReady || !sketch || sketch.snapshot === undefined || this.documents.isOpening || this.edit) return;
		this.edit = { id: sketch.id, before: this.workspace.checkpoint(), changed: false };
		this.workspace.historyChanged();
		const restore = this.loadedId !== sketch.id || this.loadedSnapshot !== sketch.snapshot;
		const refreshParameters = this.loadedParameterValues !== this.documents.parameterValues;
		if (!restore && refreshParameters) {
			this.load({ type: 'mircad:parameters', session: this.session, snapshot: sketch.snapshot, parameters: this.documents.parameterValues });
		}
		if (restore) {
			this.loadedId = sketch.id;
			this.load({ type: 'mircad:restore', session: ++this.session, snapshot: sketch.snapshot, parameters: this.documents.parameterValues });
		}
		this.editor.send({ type: 'mircad:name', name: sketch.name });
		this.prepare(sketch);
		if (!restore) void this.showProjection(sketch);
	}

	fitted(data: Extract<SketchEditorEvent, { type: 'sketcher:fitted' }>): void {
		const view = this.viewport();
		if (this.phase !== 'preparing' || !this.pendingEntry
			|| data.request !== this.pendingEntry.fitRequest || data.session !== this.pendingEntry.session) return;
		const entry = this.pendingEntry;
		const sketch = this.documents.project.sketches.find(candidate => candidate.id === entry.sketchId);
		const plane = sketch && this.workspace.planeFrame(sketch);
		const targetView = data.viewport;
		if (!view || !sketch || !plane || !targetView) {
			this.finishEntry(targetView);
			return;
		}
		const target = this.transitionTarget(sketch.id, plane, targetView);
		void view.enterSketchTransition(target).then(completed => {
			if (!completed || this.phase !== 'preparing' || this.pendingEntry !== entry) return;
			this.finishEntry(targetView);
		});
	}

	showModel(): void {
		const exitSketch = this.documents.project.sketches.find(entry => entry.id === this.edit?.id);
		const exitPlane = exitSketch && this.workspace.planeFrame(exitSketch);
		const exitTarget = exitSketch && exitPlane && this.initialView
			? this.transitionTarget(exitSketch.id, exitPlane, this.initialView)
			: undefined;
		this.finishEdit();
		this.workspace.selectSketch(this.workspace.currentSketch()?.id);
		this.setMode('model', exitTarget);
		this.flushModelUpdate();
		this.workspace.historyChanged();
	}

	receiveState(data: Extract<SketchEditorEvent, { type: 'sketcher:state' }>): void {
		if (data.session !== this.session) return;
		const sketch = this.documents.project.sketches.find(entry => entry.id === this.loadedId);
		if (!sketch) return;
		const replaced = data.replaced;
		const snapshotChanged = JSON.stringify(data.state.snapshot) !== JSON.stringify(sketch.snapshot);
		if (!replaced && JSON.stringify(data.state) === JSON.stringify(this.states.get(sketch.id))) return;
		const references = JSON.stringify(sketchReferences(sketch));
		sketch.snapshot = data.state.snapshot;
		const referencesChanged = !replaced && references !== JSON.stringify(sketchReferences(sketch));
		if (referencesChanged) placeAfterReferences(this.documents.project, sketch);
		this.loadedSnapshot = sketch.snapshot;
		this.states.set(sketch.id, data.state);
		if (this.edit?.id === sketch.id && !replaced && data.edited && snapshotChanged) {
			this.edit.changed = true;
		}
		if (this.phase !== 'model') {
			// Keep the draft current. Selecting the sketch on exit refreshes the inspector and viewport.
			if (!data.parametersApplied) this.pendingModelUpdate = sketch.id;
			if (replaced || referencesChanged) void this.showProjection(sketch, referencesChanged);
			return;
		}
		if (sketch.id === this.workspace.currentSketch()?.id) this.workspace.refresh();
		else this.workspace.refreshSketches();
		if (!data.parametersApplied) this.updateModel(sketch.id, data.state);
	}

	private flushModelUpdate(): void {
		const id = this.pendingModelUpdate;
		this.pendingModelUpdate = undefined;
		if (id === undefined) return;
		const state = this.states.get(id);
		if (state) this.updateModel(id, state);
	}

	private updateModel(id: number, state: SketchState): void {
		const { sketches } = this.documents.project;
		const dependents = dependentSketches(sketches, id);
		if ([id, ...dependents.map(sketch => sketch.id)].some(used => this.workspace.sketchFeatureIndex(used) >= 0)) {
			this.model.rebuild();
			return;
		}
		const sketch = sketches.find(entry => entry.id === id);
		if (dependents.length || (sketch && sketchReferences(sketch).length)) this.workspace.updateDrafts();
		if (state.projectionError) this.workspace.show(state.projectionError, true);
		else this.workspace.show(state.regions.length ? 'Choose a profile to extrude, revolve, loft or sweep.'
			: state.skippedRegions ? 'No supported closed profile. Try lines, circles or arcs.'
				: 'Draw a closed profile in the sketch.');
	}

	receiveError(data: Extract<SketchEditorEvent, { type: 'sketcher:error' }>): void {
		if (this.phase === 'preparing' && this.pendingEntry?.fitRequest === undefined) {
			this.finishEdit();
			this.setMode('model');
			this.flushModelUpdate();
			this.workspace.historyChanged();
		}
		this.workspace.show(data.message, true);
	}

	receiveViewport(viewport: SketchViewport): void {
		if (this.phase !== 'sketch' || viewport.session !== this.session) return;
		this.initialView = viewport;
		this.syncView();
	}
}
