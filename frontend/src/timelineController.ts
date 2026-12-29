import type { ConstructionItem } from './construction';
import type { Feature, SketchFeature } from './project';
import {
	countActiveFeatures,
	insertTimelineItem,
	resolveTimelineEntries,
	normalizedMarker, timelineSlot,
	type NewTimelineItem,
	type TimelineEntry,
} from './timelineModel';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'construction' | 'currentUnion' | 'documents' | 'extrusion' | 'featureIndexById' | 'featureName'
	| 'finishInlineRename' | 'history' | 'lofting' | 'modelBuild' | 'profiles' | 'revolution' | 'sceneSelection'
	| 'selectedEdges' | 'show' | 'sketchSession' | 'sweeping' | 'tool' | 'treeContextMenu' | 'updateInspector' | 'updateUnion'
>;

const PLAYBACK_DWELL_MS = 500;

export class TimelineController {
	// Undefined is the end of the timeline, null is before the first timeline item.
	timelineMarkerAfterId: number | null | undefined;
	private playing = false;
	private playbackToken = 0;
	private playbackTimer: ReturnType<typeof setTimeout> | undefined;
	private playbackResolve: (() => void) | undefined;
	private playbackListener: (() => void) | undefined;

	constructor(private readonly workspace: Workspace) {}

	get isPlaying(): boolean {
		return this.playing;
	}

	setPlaybackListener(listener: (() => void) | undefined): void {
		this.playbackListener = listener;
	}

	entries(): TimelineEntry[] {
		return resolveTimelineEntries(this.workspace.documents.project);
	}

	entryIndexById(id: number | undefined): number {
		if (id === undefined) return -1;
		return this.entries().findIndex(entry => entry.id === id);
	}

	normalizeTimelineMarker(): void {
		this.timelineMarkerAfterId = normalizedMarker(this.entries(), this.timelineMarkerAfterId);
	}

	/** Number of active timeline entries (sketches + construction + features) before the rollback marker. */
	timelineSlotCount(): number {
		return timelineSlot(this.entries(), this.timelineMarkerAfterId);
	}

	/** Number of active 3D modeling features before the rollback marker (used by model build & body queries). */
	timelineActiveCount(): number {
		return countActiveFeatures(this.entries(), this.timelineSlotCount());
	}

	isTimelineRolledBack(): boolean {
		return this.timelineSlotCount() < this.entries().length;
	}

	isItemRolledBackByMarker(itemId: number): boolean {
		const list = this.entries();
		const activeSlot = this.timelineSlotCount();
		if (activeSlot >= list.length) return false;
		const index = list.findIndex(entry => entry.id === itemId);
		return index >= activeSlot;
	}

	isFeatureRolledBackByMarker(featureId: number): boolean {
		return this.isItemRolledBackByMarker(featureId);
	}

	insertFeature(feature: Feature): void {
		this.insert({ kind: 'feature', item: feature });
	}

	insertSketch(sketch: SketchFeature): void {
		this.insert({ kind: 'sketch', item: sketch });
	}

	insertConstruction(item: ConstructionItem): void {
		this.insert({ kind: 'construction', item });
	}

	/** Puts a construction item right before another one, which is made from it. */
	insertConstructionBefore(item: ConstructionItem, id: number): void {
		this.stopPlayback();
		insertTimelineItem(this.workspace.documents.project, { kind: 'construction', item }, this.entries().findIndex(entry => entry.id === id));
	}

	private insert(entry: NewTimelineItem): void {
		this.stopPlayback();
		this.normalizeTimelineMarker();
		if (insertTimelineItem(this.workspace.documents.project, entry, this.timelineSlotCount())) this.timelineMarkerAfterId = entry.item.id;
	}

	entryLabel(entry: TimelineEntry): string {
		const project = this.workspace.documents.project;
		if (entry.kind === 'sketch') {
			return project.sketches.find(sketch => sketch.id === entry.id)?.name ?? `Sketch ${entry.id}`;
		}
		if (entry.kind === 'construction') {
			return project.construction.find(item => item.id === entry.id)?.name ?? `Construction ${entry.id}`;
		}
		const index = this.workspace.featureIndexById(entry.id);
		const feature = index >= 0 ? project.features[index] : undefined;
		return feature ? this.workspace.featureName(feature, index) : `Feature ${entry.id}`;
	}

	timelineStatusMessage(): string | undefined {
		if (!this.isTimelineRolledBack()) return undefined;
		const list = this.entries();
		const active = this.timelineSlotCount();
		const total = list.length;
		if (active <= 0) return `Timeline rolled back to start (0/${total}).`;
		const anchor = list[active - 1];
		return `Timeline rolled back to “${this.entryLabel(anchor)}” (${active}/${total}).`;
	}

	setTimelineMarkerCount(nextSlot: number, options?: { fromPlayback?: boolean }): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		if (!options?.fromPlayback) this.stopPlayback();
		this.workspace.treeContextMenu.close(false);
		this.workspace.finishInlineRename(true, false);
		const list = this.entries();
		const total = list.length;
		const clamped = Math.max(0, Math.min(total, nextSlot));
		const nextAfterId: number | null | undefined = clamped >= total
			? undefined
			: clamped <= 0
				? null
				: list[clamped - 1].id;
		const inspecting = this.workspace.tool === 'select' || this.workspace.tool === 'measure' || this.workspace.tool === 'interference' || this.workspace.tool === 'analysis' || this.workspace.tool === 'compare';
		if (nextAfterId === this.timelineMarkerAfterId && inspecting && !this.workspace.currentUnion) return;
		const previousFeatureCount = this.timelineActiveCount();
		const wasRolledBackForEdit = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		this.timelineMarkerAfterId = nextAfterId;
		if (!inspecting || this.workspace.currentUnion) {
			this.workspace.profiles.profileRequestSeq++;
			this.workspace.tool = 'select';
			this.workspace.currentUnion = undefined;
			this.workspace.extrusion.extrudeFeatureId = undefined;
			this.workspace.profiles.profileSelection = [];
			this.workspace.selectedEdges = [];
			this.workspace.sceneSelection = [];
		}
		const nextFeatureCount = this.timelineActiveCount();
		const previousBuild = this.workspace.modelBuild.buildSequence;
		this.workspace.updateInspector();
		if (this.workspace.modelBuild.buildSequence === previousBuild && (nextFeatureCount !== previousFeatureCount || wasRolledBackForEdit)) {
			void this.workspace.modelBuild.rebuild();
		} else {
			const markerStatus = this.timelineStatusMessage();
			if (markerStatus) this.workspace.show(markerStatus);
			else this.workspace.show(this.workspace.modelBuild.bodies.length ? 'Part built.' : 'Ready.');
		}
	}

	rollTimelineMarkerAfter(itemId: number): void {
		const index = this.entryIndexById(itemId);
		if (index < 0) return;
		this.setTimelineMarkerCount(index + 1);
	}

	rollTimelineMarkerBefore(itemId: number): void {
		const index = this.entryIndexById(itemId);
		if (index < 0) return;
		this.setTimelineMarkerCount(index);
	}

	rollToStart(): void {
		this.setTimelineMarkerCount(0);
	}

	stepBack(): void {
		this.setTimelineMarkerCount(this.timelineSlotCount() - 1);
	}

	stepForward(): void {
		this.setTimelineMarkerCount(this.timelineSlotCount() + 1);
	}

	rollToEnd(): void {
		this.setTimelineMarkerCount(this.entries().length);
	}

	stopPlayback(notify = true): void {
		const wasPlaying = this.playing;
		this.playbackToken++;
		this.playing = false;
		if (this.playbackTimer !== undefined) {
			clearTimeout(this.playbackTimer);
			this.playbackTimer = undefined;
		}
		if (this.playbackResolve) {
			const resolve = this.playbackResolve;
			this.playbackResolve = undefined;
			resolve();
		}
		if (wasPlaying && notify) this.playbackListener?.();
	}

	togglePlayback(dwellMs = PLAYBACK_DWELL_MS): void {
		if (this.playing) this.stopPlayback();
		else void this.startPlayback(dwellMs);
	}

	private waitPlayback(ms: number): Promise<void> {
		return new Promise(resolve => {
			this.playbackResolve = resolve;
			this.playbackTimer = setTimeout(() => {
				this.playbackTimer = undefined;
				this.playbackResolve = undefined;
				resolve();
			}, ms);
		});
	}

	async startPlayback(dwellMs = PLAYBACK_DWELL_MS): Promise<void> {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model') return;
		const total = this.entries().length;
		if (!total) return;
		this.stopPlayback(false);
		this.playing = true;
		const token = ++this.playbackToken;
		this.playbackListener?.();

		if (this.timelineSlotCount() >= total) {
			this.setTimelineMarkerCount(0, { fromPlayback: true });
			await this.workspace.modelBuild.whenPrepared;
			if (token !== this.playbackToken) return;
			await this.waitPlayback(dwellMs);
			if (token !== this.playbackToken) return;
		}

		while (token === this.playbackToken) {
			if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model') {
				break;
			}
			const list = this.entries();
			const current = this.timelineSlotCount();
			if (current >= list.length) break;
			this.setTimelineMarkerCount(current + 1, { fromPlayback: true });
			await this.workspace.modelBuild.whenPrepared;
			if (token !== this.playbackToken) return;
			if (this.timelineSlotCount() >= this.entries().length) break;
			await this.waitPlayback(dwellMs);
		}

		if (token === this.playbackToken) this.stopPlayback();
	}

	toggleFeatureSuppression(feature: Feature): void {
		if (this.workspace.documents.isOpening) return;
		this.stopPlayback();
		const before = this.workspace.checkpoint();
		feature.suppressed = feature.suppressed ? undefined : true;
		this.workspace.modelBuild.clearDiagnostic(feature.id);
		this.workspace.history.record(before);
		if (this.workspace.tool === 'extrude') {
			const target = this.workspace.extrusion.extrusionTarget.value ? Number(this.workspace.extrusion.extrusionTarget.value) : this.workspace.extrusion.currentExtrusion()?.target;
			this.workspace.extrusion.setExtrusionTargets(this.workspace.extrusion.extrusionTargets(), target);
		}
		if (this.workspace.tool === 'revolve') this.workspace.revolution.setRevolveTargets(this.workspace.revolution.revolveTarget.value ? Number(this.workspace.revolution.revolveTarget.value) : undefined);
		if (this.workspace.tool === 'loft') this.workspace.lofting.setLoftTargets(this.workspace.lofting.loftTarget.value ? Number(this.workspace.lofting.loftTarget.value) : undefined);
		if (this.workspace.tool === 'sweep') this.workspace.sweeping.setSweepTargets(this.workspace.sweeping.sweepTarget.value ? Number(this.workspace.sweeping.sweepTarget.value) : undefined);
		this.workspace.updateUnion();
		this.workspace.updateInspector();
		if (!this.isFeatureRolledBackByMarker(feature.id)) void this.workspace.modelBuild.rebuild();
	}
}
