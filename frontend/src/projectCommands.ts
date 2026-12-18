import type { DeletionPlan, ProjectItem } from './project';
import { removeTimelineOrderIds } from './timelineModel';
import { withoutItems } from './itemGroups';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'sketchVisibilityOverrides' | 'bodyMaterials' | 'bodyName' | 'checkpoint' | 'chooseSketch' | 'construction' | 'currentSketch' | 'defaultBodyName' | 'defaultFeatureName'
	| 'documents' | 'featureIndexById' | 'featureName' | 'history' | 'modelBuild' | 'projectTree' | 'sections' | 'show'
	| 'sidebarTreePane' | 'sketchSession' | 'timeline' | 'timelineBar' | 'updateHistoryButtons' | 'visibility'
>;

export class ProjectCommands {

	constructor(private readonly workspace: Workspace) {}

	applyRename(target: ProjectItem, rawName: string): void {
		if (this.workspace.documents.isOpening) return;
		const next = rawName.trim().slice(0, 120).trimEnd();
		if (!next) return;
		if (target.kind === 'section') {
			const item = this.workspace.sections.sectionEntry(target.id);
			if (!item || next === item.name) return;
			const before = this.workspace.checkpoint();
			item.name = next;
			this.workspace.history.record(before);
			this.workspace.sections.refreshSections();
			this.workspace.updateHistoryButtons();
			return;
		}
		if (target.kind === 'construction') {
			const item = this.workspace.construction.constructionEntry(target.id);
			if (!item || next === item.name) return;
			const before = this.workspace.checkpoint();
			item.name = next;
			this.workspace.history.record(before);
			this.workspace.construction.refreshConstruction();
			this.workspace.projectTree.updateTree(true);
			this.workspace.timelineBar.update(true);
			this.workspace.updateHistoryButtons();
			return;
		}
		if (target.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.id);
			if (!sketch || next === sketch.name) return;
			const before = this.workspace.checkpoint();
			sketch.name = next;
			this.workspace.history.record(before);
			this.workspace.projectTree.updateTree(true);
			this.workspace.timelineBar.update(true);
			this.workspace.updateHistoryButtons();
			this.workspace.sketchSession.renameLoaded(sketch.id, next);
			return;
		}
		if (target.kind === 'feature') {
			const index = this.workspace.documents.project.features.findIndex(entry => entry.id === target.id);
			if (index < 0) return;
			const feature = this.workspace.documents.project.features[index];
			if (next === this.workspace.featureName(feature, index)) return;
			const before = this.workspace.checkpoint();
			if (next === this.workspace.defaultFeatureName(feature, index)) delete feature.name;
			else feature.name = next;
			this.workspace.history.record(before);
			this.workspace.timelineBar.update(true);
			this.workspace.updateHistoryButtons();
			return;
		}
		if (!this.workspace.modelBuild.bodies.some(body => body.id === target.id) || next === this.workspace.bodyName(target.id)) return;
		const before = this.workspace.checkpoint();
		if (next === this.workspace.defaultBodyName(target.id)) {
			if (this.workspace.documents.project.bodyNames) {
				delete this.workspace.documents.project.bodyNames[target.id];
				if (!Object.keys(this.workspace.documents.project.bodyNames).length) delete this.workspace.documents.project.bodyNames;
			}
		} else {
			(this.workspace.documents.project.bodyNames ??= {})[target.id] = next;
		}
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		this.workspace.projectTree.refreshBodyLabels(target.id);
		this.workspace.timelineBar.refreshBodyLabels(target.id);
	}

	deleteProjectItems(deletion: DeletionPlan, name: string): void {
		this.workspace.timeline.stopPlayback();
		const before = this.workspace.checkpoint();
		const removedTimelineIds = new Set<number>([
			...deletion.features,
			...deletion.sketches,
			...deletion.construction,
		]);
		if (typeof this.workspace.timeline.timelineMarkerAfterId === 'number' && removedTimelineIds.has(this.workspace.timeline.timelineMarkerAfterId)) {
			const entries = this.workspace.timeline.entries();
			const markerIndex = entries.findIndex(entry => entry.id === this.workspace.timeline.timelineMarkerAfterId);
			let previousId: number | null = null;
			for (let i = markerIndex - 1; i >= 0; i--) {
				if (!removedTimelineIds.has(entries[i].id)) {
					previousId = entries[i].id;
					break;
				}
			}
			this.workspace.timeline.timelineMarkerAfterId = previousId;
		}
		this.workspace.documents.project.sketches = this.workspace.documents.project.sketches.filter(sketch => !deletion.sketches.has(sketch.id));
		this.workspace.documents.project.features = this.workspace.documents.project.features.filter(feature => !deletion.features.has(feature.id));
		this.workspace.documents.project.construction = this.workspace.documents.project.construction.filter(entry => !deletion.construction.has(entry.id));
		removeTimelineOrderIds(this.workspace.documents.project, removedTimelineIds);
		this.workspace.timeline.normalizeTimelineMarker();
		for (const id of deletion.construction) this.workspace.visibility.construction.hidden.delete(id);
		if (this.workspace.documents.project.sections) {
			this.workspace.documents.project.sections = this.workspace.documents.project.sections.filter(entry => !deletion.sections.has(entry.id));
		}
		for (const id of deletion.sections) {
			this.workspace.visibility.sections.hidden.delete(id);
			if (this.workspace.sections.selectedSectionId === id) this.workspace.sections.selectedSectionId = undefined;
		}
		for (const id of deletion.sketches) {
			this.workspace.sketchSession.states.delete(id);
			this.workspace.modelBuild.removePlacement(id);
			this.workspace.visibility.sketches.hidden.delete(id);
			this.workspace.sketchVisibilityOverrides.delete(id);
		}
		this.workspace.sketchSession.forgetDeleted(deletion.sketches);
		for (const id of deletion.features) {
			this.workspace.modelBuild.clearDiagnostic(id);
		}
		for (const id of deletion.bodies) {
			this.workspace.visibility.bodies.hidden.delete(id);
			if (this.workspace.documents.project.bodyNames) delete this.workspace.documents.project.bodyNames[id];
			if (this.workspace.documents.project.bodyMaterials) delete this.workspace.documents.project.bodyMaterials[id];
		}
		if (this.workspace.documents.project.groups) {
			const groups = withoutItems(withoutItems(withoutItems(withoutItems(this.workspace.documents.project.groups,
				'body', deletion.bodies), 'sketch', deletion.sketches), 'construction', deletion.construction), 'section', deletion.sections);
			if (groups.length) this.workspace.documents.project.groups = groups;
			else delete this.workspace.documents.project.groups;
		}
		if (this.workspace.documents.project.bodyNames && !Object.keys(this.workspace.documents.project.bodyNames).length) delete this.workspace.documents.project.bodyNames;
		if (this.workspace.documents.project.bodyMaterials && !Object.keys(this.workspace.documents.project.bodyMaterials).length) delete this.workspace.documents.project.bodyMaterials;
		this.workspace.bodyMaterials.syncViewportBodyMaterials();
		this.workspace.modelBuild.removeBodies(deletion.bodies);
		this.workspace.history.record(before);
		this.workspace.chooseSketch(this.workspace.currentSketch()?.id);
		if (deletion.features.size && this.workspace.documents.project.features.length) {
			// Discard results from the previous timeline while the new one is prepared.
			this.workspace.modelBuild.discardResults();
		}
		const deletedFromTimeline = this.workspace.timelineBar.contains(document.activeElement)
			|| (deletion.features.size > 0 && !deletion.bodies.size && !deletion.sections.size);
		if (deletedFromTimeline) this.workspace.timelineBar.focusTrack();
		else this.workspace.sidebarTreePane.focus({ preventScroll: true });
		this.workspace.show(`Deleted “${name}”.`);
		void this.workspace.modelBuild.rebuild();
	}
}
