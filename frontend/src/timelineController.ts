import type { Feature } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'currentUnion' | 'documents' | 'extrusion' | 'featureIndexById' | 'featureName' | 'finishInlineRename'
	| 'history' | 'lofting' | 'modelBuild' | 'profiles' | 'revolution' | 'sceneSelection' | 'selectedEdges'
	| 'sketchSession' | 'sweeping' | 'tool' | 'treeContextMenu' | 'updateInspector' | 'updateUnion'
>;

export class TimelineController {
	// Undefined is the end of the timeline, null is before the first feature.
	timelineMarkerAfterId: number | null | undefined;

	constructor(private readonly workspace: Workspace) {}

	normalizeTimelineMarker(): void {
		if (this.timelineMarkerAfterId === undefined) return;
		if (!this.workspace.documents.project.features.length) {
			this.timelineMarkerAfterId = undefined;
			return;
		}
		if (this.timelineMarkerAfterId === null) return;
		const index = this.workspace.featureIndexById(this.timelineMarkerAfterId);
		if (index < 0 || index >= this.workspace.documents.project.features.length - 1) {
			this.timelineMarkerAfterId = undefined;
		}
	}

	timelineActiveCount(): number {
		if (this.timelineMarkerAfterId === undefined) return this.workspace.documents.project.features.length;
		if (this.timelineMarkerAfterId === null) return 0;
		const index = this.workspace.featureIndexById(this.timelineMarkerAfterId);
		return index >= 0 ? index + 1 : this.workspace.documents.project.features.length;
	}

	isTimelineRolledBack(): boolean {
		return this.timelineActiveCount() < this.workspace.documents.project.features.length;
	}

	isFeatureRolledBackByMarker(featureId: number): boolean {
		const activeCount = this.timelineActiveCount();
		if (activeCount >= this.workspace.documents.project.features.length) return false;
		const index = this.workspace.featureIndexById(featureId);
		return index >= activeCount;
	}

	insertFeature(feature: Feature): void {
		this.normalizeTimelineMarker();
		const activeCount = this.timelineActiveCount();
		if (activeCount < this.workspace.documents.project.features.length) {
			this.workspace.documents.project.features.splice(activeCount, 0, feature);
			this.timelineMarkerAfterId = feature.id;
		} else {
			this.workspace.documents.project.features.push(feature);
		}
	}

	timelineStatusMessage(): string | undefined {
		if (!this.isTimelineRolledBack()) return undefined;
		const active = this.timelineActiveCount();
		const total = this.workspace.documents.project.features.length;
		if (active <= 0) return `Timeline rolled back to start (0/${total}).`;
		const anchor = this.workspace.documents.project.features[active - 1];
		return `Timeline rolled back to “${this.workspace.featureName(anchor, active - 1)}” (${active}/${total}).`;
	}

	setTimelineMarkerCount(nextCount: number): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		this.workspace.treeContextMenu.close(false);
		this.workspace.finishInlineRename(true, false);
		const total = this.workspace.documents.project.features.length;
		const clamped = Math.max(0, Math.min(total, nextCount));
		const nextAfterId: number | null | undefined = clamped >= total ? undefined : clamped <= 0 ? null : this.workspace.documents.project.features[clamped - 1].id;
		if (nextAfterId === this.timelineMarkerAfterId && this.workspace.tool === 'select' && !this.workspace.currentUnion) return;
		this.timelineMarkerAfterId = nextAfterId;
		if (this.workspace.tool !== 'select' || this.workspace.currentUnion) {
			this.workspace.profiles.profileRequestSeq++;
			this.workspace.tool = 'select';
			this.workspace.currentUnion = undefined;
			this.workspace.extrusion.extrudeFeatureId = undefined;
			this.workspace.profiles.profileSelection = [];
			this.workspace.selectedEdges = [];
			this.workspace.sceneSelection = [];
		}
		const previousBuild = this.workspace.modelBuild.buildSequence;
		this.workspace.updateInspector();
		if (this.workspace.modelBuild.buildSequence === previousBuild) void this.workspace.modelBuild.rebuild();
	}

	rollTimelineMarkerAfter(featureId: number): void {
		const index = this.workspace.featureIndexById(featureId);
		if (index < 0) return;
		this.setTimelineMarkerCount(index + 1);
	}

	toggleFeatureSuppression(feature: Feature): void {
		if (this.workspace.documents.isOpening) return;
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
