import { waitFor } from './blocked';
import { buildPercent, timelineSize, type BuildProgress } from './buildProgress';
import { encodeModelStep, matchesStepPrefix, type EncodedModelStep } from './modelStepEncoding';
import { prepareModelSteps, type Placement } from './modelStepPlanner';
import { exportStatus } from './modelProtocol';
import type { BodySummary, DisplayBody, ExportFormat, LostEdges, ModelMesh, ModelResult, ModelStep, ProjectionSupport, SketchSupport, CrossSlotMade, TabSlotMade } from './modelProtocol';
import type { ModelWorkerClient } from './modelWorkerClient';
import { sketchFeatureIndex } from './modelInputs';
import { isPlacedBy, needsProjection, projectionSupport, sketchResolver } from './sketchReferences';
import type { Feature, Project, SketchFeature } from './project';
import type { PointLink, ProjectedEdge, SketchState } from './sketchProtocol';

interface BuildTimeline {
	editingFeatureId(): number | undefined;
	normalizeMarker(): void;
	activeCount(): number;
	status(): string | undefined;
	/** What the status bar says of operation `id` that could not be built, as `reason` says. */
	blockedStatus(id: number, reason?: string): string;
	/** What the status bar says of a fillet or chamfer built without some of its edges. */
	lostEdgesStatus(lost: LostEdges): string;
}

interface BuildSketches {
	readonly states: ReadonlyMap<number, SketchState>;
	setState(id: number, state: SketchState): void;
	solveProjection(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[]): Promise<SketchState>;
	updateDrafts(): Promise<void>;
}

interface BuildDisplay {
	setExportEnabled(enabled: boolean): void;
	buildTime(value?: string): void;
	show(message: string, error?: boolean): void;
	status(): { message: string; error: boolean };
	clearSelection(): void;
	clearEdgeSelection(): void;
	pruneEdgeSelection(): void;
	clearScene(): void;
	showBodies(bodies: DisplayBody[]): void;
	releasePreview(): void;
	clearPreview(rerender: boolean): void;
	syncSketchVisibility(steps: readonly ModelStep[]): void;
	/** Called instead while the model is rolled back to edit an operation. */
	revealUnusedSurfaces(steps: readonly ModelStep[]): void;
	refresh(): void;
	refreshConstruction(): void;
	downloadModel(format: ExportFormat, contents: string | ArrayBuffer, fileName?: string): void;
}

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });

export class ModelBuildCoordinator {
	private currentRevision = 0;
	private completeRevision: number | undefined;
	private baseRevision: number | undefined;
	private buildFailed = false;
	private startedAt: number | undefined;
	private lastRequest?: { steps: EncodedModelStep[]; options: string };
	private sequence = 0;
	private prepared: number | undefined;
	/** How many rebuilds are preparing their steps, and the revision the worker is building. */
	private preparing = 0;
	private pendingRevision: number | undefined;
	/** Whether the caller of `clear` is about to build the part. */
	private awaited = false;
	/** The percent of the rebuild on its way that the status bar shows. */
	private percent = 0;
	private readonly settled: (() => void)[] = [];
	private readonly meshes = new Map<number, ModelMesh>();
	private exportingSequence: number | undefined;
	private exportingName: string | undefined;
	private steps: ModelStep[] = [];
	private splitBodies = new Map<number, number[]>();
	private currentBodies: BodySummary[] = [];
	private blocked = new Map<number, string>();
	private blockedFillets: readonly number[] = [];
	private lostEdges = new Map<number, LostEdges>();
	private tabSlots: ReadonlyMap<number, TabSlotMade> = new Map();
	private crossSlots: ReadonlyMap<number, CrossSlotMade> = new Map();
	private lostFaces = new Set<number>();
	private sketchPlacements = new Map<number, Placement>();
	private editingFeature: number | undefined;
	private active: Promise<void> = Promise.resolve();

	constructor(
		private readonly worker: Pick<ModelWorkerClient, 'send' | 'bodyIds' | 'projectFace' | 'pointSource'>,
		private readonly project: () => Project,
		private readonly parameters: () => Map<string, number>,
		private readonly isOpening: () => boolean,
		private readonly timeline: BuildTimeline,
		private readonly sketches: BuildSketches,
		private readonly display: BuildDisplay,
	) {}

	get revision(): number { return this.currentRevision; }
	get solidRevision(): number | undefined { return this.completeRevision; }
	/** Whether the last build of the whole timeline stopped at an operation. It stays so while the next one runs. */
	get failed(): boolean { return this.buildFailed; }
	/** Whether a build is on its way: its steps are being prepared, or the worker builds them. */
	get building(): boolean {
		return this.preparing > 0 || this.pendingRevision !== undefined;
	}
	/** Whether the bodies are still to come: until then, a face or an edge that is not there is not missing. */
	get awaitingBodies(): boolean {
		return this.building || this.awaited || this.isOpening();
	}
	/** Resolves once no build is on its way. */
	async whenBuilt(): Promise<void> {
		while (this.building) await new Promise<void>(resolve => this.settled.push(resolve));
	}
	private settle(): void {
		if (!this.building) for (const resolve of this.settled.splice(0)) resolve();
	}
	/** The bodies as they show, with their meshes. */
	get displayBodies(): DisplayBody[] {
		return this.currentBodies.map(body => ({ ...body, mesh: this.meshes.get(body.id) }));
	}
	get filletBaseRevision(): number | undefined { return this.baseRevision; }
	get buildSequence(): number { return this.sequence; }
	get preparedSequence(): number | undefined { return this.prepared; }
	get builtSteps(): ModelStep[] { return this.steps; }
	get bodies(): readonly BodySummary[] { return this.currentBodies; }
	get splitBodiesByFeature(): ReadonlyMap<number, number[]> { return this.splitBodies; }
	get blockedFeatures(): ReadonlyMap<number, string> { return this.blocked; }
	get kernelBlockedFillets(): readonly number[] { return this.blockedFillets; }
	/** Fillets and chamfers built without some of their edges, by id. */
	get kernelLostEdges(): ReadonlyMap<number, LostEdges> { return this.lostEdges; }
	/** What each Tab & Slot made, by id. */
	get tabSlotsMade(): ReadonlyMap<number, TabSlotMade> { return this.tabSlots; }
	get crossSlotsMade(): ReadonlyMap<number, CrossSlotMade> { return this.crossSlots; }
	/** Sketches whose face the model no longer has, by id. */
	get sketchesWithoutFace(): ReadonlySet<number> { return this.lostFaces; }
	get placements(): ReadonlyMap<number, Placement> { return this.sketchPlacements; }
	get rolledBackFeatureId(): number | undefined { return this.editingFeature; }
	get whenPrepared(): Promise<void> { return this.active; }

	track(): void {
		this.active = this.rebuild();
	}

	setPlacement(id: number, placement: Placement): void {
		this.sketchPlacements.set(id, placement);
	}

	removePlacement(id: number): void {
		this.sketchPlacements.delete(id);
	}

	/** What to project into a sketch, given where the other sketches are placed. */
	projectionSupport(sketch: SketchFeature, placements: ReadonlyMap<number, Placement> = this.sketchPlacements): ProjectionSupport | undefined {
		return projectionSupport(sketch, sketchResolver(this.project().sketches, this.sketches.states, ({ id }) => placements.get(id)?.projection));
	}

	clearDiagnostics(): void {
		this.blocked.clear();
	}

	clearDiagnostic(id: number): void {
		this.blocked.delete(id);
	}

	removeBodies(ids: ReadonlySet<number>): void {
		if (!this.currentBodies.some(body => ids.has(body.id))) return;
		this.currentBodies = this.currentBodies.filter(body => !ids.has(body.id));
		this.display.showBodies(this.currentBodies);
	}

	discardResults(): void {
		this.lastRequest = undefined;
		this.invalidate();
	}

	workerFailed(error: Error): void {
		const startedAt = this.startedAt;
		this.clear(this.project().features.length > 0);
		this.display.show(error.message, true);
		this.showBuildTime(startedAt);
	}

	/** Why the part cannot be exported now. */
	get exportBlocked(): string | undefined {
		if (this.editingFeature !== undefined) return 'Finish the operation being edited first.';
		if (this.exportingSequence !== undefined) return 'Wait until the export is done.';
		if (this.completeRevision === undefined || this.prepared !== this.sequence) {
			return this.project().features.length ? waitFor.model : 'Nothing to export: make a body first.';
		}
		return this.currentBodies.length ? undefined : 'Nothing to export: make a body first.';
	}

	private get canExport(): boolean {
		return this.exportBlocked === undefined;
	}

	/** `only` writes that body alone, to a STEP file called `fileName`. */
	exportModel(format: ExportFormat, names?: Record<number, string>, only?: { body: number; fileName: string }): void {
		if (!this.canExport || this.completeRevision === undefined || this.isOpening()) return;
		this.exportingSequence = this.sequence;
		this.exportingName = only?.fileName;
		this.display.setExportEnabled(false);
		this.worker.send({ type: 'export', revision: this.completeRevision, format, names, ...(only ? { only: only.body } : {}) });
	}

	private featureIndexById(id: number | undefined): number {
		return id === undefined ? -1 : this.project().features.findIndex(feature => feature.id === id);
	}

	private showRebuilding(): void {
		this.display.show(this.percent ? `Rebuilding part… ${this.percent}%` : 'Rebuilding part…');
	}

	/** The percent only rises. Editing an operation shows none. */
	private readonly progressed: BuildProgress = (stage, done, total) => {
		const percent = buildPercent(stage, done, total);
		if (percent <= this.percent || this.editingFeature !== undefined) return;
		this.percent = percent;
		this.showRebuilding();
	};

	receive(data: Extract<ModelResult, { type: 'mesh' | 'error' | 'exported' | 'build-progress' }>): void {
		if (data.revision !== this.currentRevision) return;
		if (data.type === 'build-progress') {
			// A newer rebuild that prepares its steps shows its own progress.
			if (this.prepared === this.sequence) this.progressed(data.stage, data.done, data.total);
			return;
		}
		if (data.type === 'exported' || (data.type === 'error' && data.operation === 'export')) {
			const current = this.exportingSequence === this.sequence && !this.isOpening();
			this.exportingSequence = undefined;
			this.display.setExportEnabled(this.canExport);
			if (!current) return;
			if (data.type === 'error') this.display.show(data.message, true);
			else {
				this.display.downloadModel(data.format, data.contents, this.exportingName);
				this.display.show(exportStatus(data.format, data.surfaces));
			}
			return;
		}
		this.pendingRevision = undefined;
		this.settle();
		if (data.type === 'error') {
			this.meshes.clear();
			this.display.releasePreview();
			this.lastRequest = undefined;
			this.currentBodies = [];
			if (this.editingFeature === undefined) this.buildFailed = true;
			this.display.clearSelection();
			this.display.clearScene();
			this.display.refresh();
			this.showBuildTime();
			this.display.show(data.message, true);
		} else if (data.type === 'mesh') {
			this.keepMeshes(data.bodies);
			const rolledBack = this.editingFeature !== undefined;
			if (!rolledBack) {
				this.blockedFillets = data.blockedFillets;
				this.lostEdges = new Map(data.lostEdges.map(lost => [lost.id, lost]));
				this.tabSlots = new Map(data.tabSlots);
				this.crossSlots = new Map(data.crossSlots);
			}
			const failure = data.failure ?? (data.blockedFillets.length ? this.timeline.blockedStatus(data.blockedFillets[0]) : undefined);
			if (!rolledBack) this.buildFailed = failure !== undefined;
			this.completeRevision = failure || rolledBack ? undefined : data.revision;
			this.baseRevision = failure ? undefined : data.revision;
			this.currentBodies = data.bodies.map(({ id, kind, flat, openEdges, sourceBody, faces, faceKeys, faceAxes, faceEdges, edges, straightEdges, arcCenters, roundCenters, roundSurfaces, arcNormals }) => ({
				id, kind, ...(flat ? { flat } : {}), openEdges, ...(sourceBody === undefined ? {} : { sourceBody }), faces, faceKeys, faceAxes, faceEdges, edges, straightEdges, arcCenters, roundCenters, roundSurfaces, arcNormals,
			}));
			if (!rolledBack) this.display.pruneEdgeSelection();
			this.display.clearSelection();
			for (const placed of data.placements) {
				const sketch = this.project().sketches.find(candidate => candidate.id === placed.id);
				if (!sketch || sketchFeatureIndex(this.project(), placed.id) >= 0 || !isPlacedBy(sketch, placed.support)) continue;
				if (placed.projection) this.sketchPlacements.set(placed.id, { support: placed.support, projection: placed.projection });
				else this.sketchPlacements.delete(placed.id);
			}
			this.display.setExportEnabled(this.canExport);
			if (!failure && !this.isOpening() && this.prepared === this.sequence) {
				if (rolledBack) this.display.revealUnusedSurfaces(this.steps);
				else this.display.syncSketchVisibility(this.steps);
			}
			this.display.releasePreview();
			this.display.showBodies(data.bodies);
			this.display.refresh();
			this.display.refreshConstruction();
			if (!rolledBack) {
				this.showBuildTime();
				const lost = data.lostEdges[0];
				const done = this.currentBodies.length ? 'Part built.' : 'No bodies in the model.';
				this.display.show(failure ?? this.timeline.status() ?? (lost ? this.timeline.lostEdgesStatus(lost) : done), Boolean(failure));
			} else if (failure) {
				this.display.show(failure, true);
			}
			void this.sketches.updateDrafts();
		}
	}

	/** A body without a mesh is as it was. */
	private keepMeshes(bodies: readonly DisplayBody[]): void {
		const kept = new Map(this.meshes);
		this.meshes.clear();
		for (const { id, mesh = kept.get(id) } of bodies) if (mesh) this.meshes.set(id, mesh);
	}

	private showBuildTime(startedAt = this.startedAt): void {
		if (startedAt === undefined) return;
		this.startedAt = undefined;
		const milliseconds = Math.round(performance.now() - startedAt);
		const duration = milliseconds < 1 ? '<1 ms'
			: milliseconds < 1000 ? `${number.format(milliseconds)} ms`
			: `${number.format(Math.round(milliseconds / 10) / 100)} s`;
		this.display.buildTime(`Build time ${duration}`);
	}

	private invalidate(): void {
		this.currentRevision++;
		this.completeRevision = undefined;
		this.pendingRevision = undefined;
		this.settle();
		this.exportingSequence = undefined;
		this.baseRevision = undefined;
		this.display.setExportEnabled(false);
		this.startedAt = undefined;
		this.display.buildTime();
		this.display.clearSelection();
		this.display.refresh();
	}

	/** `awaited` when a build of the part follows. */
	clear(failed = false, awaited = false): void {
		this.buildFailed = failed;
		this.awaited = awaited;
		this.display.releasePreview();
		this.sequence++;
		this.steps = [];
		this.splitBodies.clear();
		this.display.clearEdgeSelection();
		this.blockedFillets = [];
		this.lostEdges.clear();
		this.tabSlots = new Map();
		this.crossSlots = new Map();
		this.lostFaces.clear();
		this.sketchPlacements.clear();
		this.currentBodies = [];
		this.meshes.clear();
		this.editingFeature = undefined;
		this.invalidate();
		this.display.clearScene();
		this.worker.send({ type: 'clear' });
		this.lastRequest = undefined;
	}

	async rebuild(appended?: Feature): Promise<void> {
		this.preparing++;
		this.awaited = false;
		try {
			await this.prepareBuild(appended);
		} finally {
			this.preparing--;
			this.settle();
			// Nothing was sent to the worker, whose answer would refresh what waits for the bodies.
			if (!this.building) this.display.refresh();
		}
	}

	private async prepareBuild(appended?: Feature): Promise<void> {
		const startedAt = performance.now();
		const editId = this.timeline.editingFeatureId();
		const editIndex = this.featureIndexById(editId);
		const rollingBack = editIndex >= 0;
		this.editingFeature = rollingBack ? editId : undefined;
		this.percent = 0;
		this.timeline.normalizeMarker();
		const markerCount = this.timeline.activeCount();
		const markerRolledBack = markerCount < this.project().features.length;
		const targetCount = rollingBack ? Math.min(editIndex, markerCount) : markerCount;
		// An in-flight edit can still be preparing steps while the last mesh is visible.
		const append = !rollingBack && this.completeRevision === this.currentRevision && this.prepared === this.sequence && !this.blocked.size ? appended : undefined;
		const sequence = ++this.sequence;
		this.display.setExportEnabled(false);
		if (!this.project().features.length) {
			this.display.syncSketchVisibility([]);
			this.clear();
			void this.sketches.updateDrafts();
			return;
		}
		const steps = append ? [...this.steps] : [];
		const splitBodies = append ? new Map(this.splitBodies) : new Map<number, number[]>();
		const applied = append || rollingBack ? new Map(this.sketchPlacements) : new Map<number, Placement>();
		const { message: priorStatus, error: priorError } = this.display.status();
		const targetFeatures = append ? [append] : this.project().features.slice(0, targetCount);
		const reusableSteps = this.completeRevision === this.currentRevision ? this.steps : [];
		// The kernel builds the operations while it answers for the ones that depend on them.
		const size = steps.length + timelineSize(targetFeatures);
		const building = (built: number) => {
			if (sequence === this.sequence) this.progressed('operations', built, size);
		};
		const plan = await prepareModelSteps({
			project: this.project(), targetFeatures, steps, splitBodies, applied, reusableSteps,
		}, {
			parameters: this.parameters,
			sketchStates: this.sketches.states,
			setSketchState: (id, state) => this.sketches.setState(id, state),
			solveProjection: (snapshot, links, edges, constructionEdges) => this.sketches.solveProjection(snapshot, links, edges, constructionEdges),
			pointSource: (source, steps) => this.worker.pointSource(source, steps, building),
			projectFace: (support, steps) => this.worker.projectFace(support, steps, building),
			bodyIds: (steps, validate) => this.worker.bodyIds(steps, validate, building),
			isCurrent: () => sequence === this.sequence,
			reanchorRegions: true,
			preparing: kind => {
				this.display.setExportEnabled(false);
				if (kind === 'projection') this.display.show('Updating projected edges…');
				else if (!rollingBack) this.showRebuilding();
			},
		});
		if (!plan || sequence !== this.sequence) return;
		const { blocked, resolvingProjection, resolvingSplitBodies } = plan;
		let incomplete = plan.incomplete;
		if (!rollingBack) {
			this.blocked = blocked;
			this.lostFaces = plan.lostFaces;
			if (!incomplete && blocked.size) {
				const [id, message] = blocked.entries().next().value!;
				incomplete = this.timeline.blockedStatus(id, message);
			}
		}
		this.splitBodies = splitBodies;
		if (!steps.length) {
			if (rollingBack) {
				this.steps = [];
				this.baseRevision = undefined;
				this.prepared = sequence;
				this.currentBodies = [];
				this.completeRevision = undefined;
				this.display.setExportEnabled(false);
				this.lastRequest = undefined;
				this.display.clearScene();
				this.worker.send({ type: 'clear' });
				this.display.refresh();
				return;
			}
			if (markerRolledBack) {
				this.buildFailed = incomplete !== undefined;
				this.steps = [];
				this.baseRevision = undefined;
				this.prepared = sequence;
				this.currentBodies = [];
				this.completeRevision = undefined;
				this.display.setExportEnabled(false);
				this.lastRequest = undefined;
				this.display.syncSketchVisibility([]);
				this.display.clearScene();
				this.worker.send({ type: 'clear' });
				this.display.refresh();
				this.display.refreshConstruction();
				this.display.show(markerCount === 0
					? (this.timeline.status() ?? 'Timeline rolled back to start.')
					: 'All active operations before the timeline marker are suppressed.');
				void this.sketches.updateDrafts();
				return;
			}
			this.display.syncSketchVisibility([]);
			const suppressed = this.project().features.every(feature => feature.suppressed);
			this.clear(!suppressed);
			this.prepared = this.sequence;
			if (suppressed) this.display.show('All operations are suppressed.');
			else {
				this.display.show(incomplete ?? 'Choose a closed profile first.', true);
				this.showBuildTime(startedAt);
			}
			void this.sketches.updateDrafts();
			return;
		}
		const draftSketches = this.project().sketches.filter(sketch => needsProjection(sketch) && sketchFeatureIndex(this.project(), sketch.id) < 0);
		for (const sketch of draftSketches) {
			const placement = this.sketchPlacements.get(sketch.id);
			if (placement && !applied.has(sketch.id) && isPlacedBy(sketch, placement.support)) applied.set(sketch.id, placement);
		}
		const drafts = draftSketches.flatMap((sketch): SketchSupport[] => {
			const support = this.projectionSupport(sketch, applied);
			return support ? [{ id: sketch.id, support }] : [];
		});
		this.sketchPlacements = applied;
		this.steps = steps;
		this.prepared = sequence;
		const next = { steps: steps.map(encodeModelStep), options: JSON.stringify([incomplete, drafts]) };
		if (this.lastRequest?.options === next.options && this.lastRequest.steps.length === next.steps.length
			&& matchesStepPrefix(this.lastRequest.steps, next.steps)) {
			if (!rollingBack && this.baseRevision === this.currentRevision) this.buildFailed = false;
			this.display.clearPreview(true);
			this.display.setExportEnabled(this.canExport);
			if (resolvingProjection || resolvingSplitBodies || this.percent) {
				this.display.show(priorStatus, priorError);
			} else if (!rollingBack) {
				const markerStatus = this.timeline.status();
				if (markerStatus) this.display.show(markerStatus);
				else if (priorStatus.startsWith('Timeline rolled back')) this.display.show(this.currentBodies.length ? 'Part built.' : 'No bodies in the model.');
			}
			this.display.refresh();
			if (this.completeRevision === this.currentRevision && !rollingBack) void this.sketches.updateDrafts();
			return;
		}
		const baseRevision = this.completeRevision;
		this.invalidate();
		this.startedAt = startedAt;
		this.pendingRevision = this.currentRevision;
		this.lastRequest = next;
		if (!rollingBack) this.showRebuilding();
		this.worker.send({ type: 'rebuild', revision: this.currentRevision, baseRevision, steps, drafts, incomplete });
	}
}
