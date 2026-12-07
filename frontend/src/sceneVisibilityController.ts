import type { SceneVisibility } from './visibility';
import type { BodyPick, ModelStep } from './modelProtocol';
import { featureSketchIds } from './project';
import type { ProjectScene } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'documents' | 'projectTree' | 'sameScenePick' | 'sceneSelection' | 'updateInspector' | 'view'
>;

export class SceneVisibilityController {
	readonly sketchVisibilityOverrides = new Set<number>();
	readonly visibility: SceneVisibility = {
		bodies: { group: true, hidden: new Set<number>() },
		sketches: { group: true, hidden: new Set<number>() },
		construction: { group: true, hidden: new Set<number>() },
		sections: { group: true, hidden: new Set<number>() },
	};
	private appliedExtrusionSketches: Map<number, Set<number>> | undefined = new Map();

	constructor(private readonly workspace: Workspace) {}

	private syncViewportVisibility(): void {
		this.workspace.view?.setVisibility(this.visibility.bodies.group, this.visibility.sketches.group, this.visibility.bodies.hidden, this.visibility.sketches.hidden);
	}

	updateVisibility(): void {
		const picks: BodyPick[] = [];
		for (const pick of this.workspace.sceneSelection) {
			const next = this.visibility.bodies.group && !this.visibility.bodies.hidden.has(pick.body) ? pick : { body: pick.body };
			if (!picks.some(other => this.workspace.sameScenePick(other, next))) picks.push(next);
		}
		this.workspace.sceneSelection = picks;
		this.syncViewportVisibility();
		this.workspace.updateInspector();
	}

	syncExtrudedSketchVisibility(steps: readonly ModelStep[]): void {
		const extrusions = new Set(steps.filter(step => step.kind === 'extrusion').map(step => step.id));
		const applied = new Map<number, Set<number>>();
		const usedSketches = new Set<number>();
		const hidden = this.visibility.sketches.hidden;
		for (const feature of this.workspace.documents.project.features) {
			if (feature.kind !== 'extrusion' || !extrusions.has(feature.id)) continue;
			const sketches = featureSketchIds(feature);
			applied.set(feature.id, sketches);
			for (const sketch of sketches) {
				usedSketches.add(sketch);
				// A newly used sketch may have been shown deliberately to select its profile.
				if (this.appliedExtrusionSketches && !this.appliedExtrusionSketches.get(feature.id)?.has(sketch) && !hidden.has(sketch)) {
					this.sketchVisibilityOverrides.delete(sketch);
				}
			}
		}
		this.appliedExtrusionSketches = applied;
		for (const { id } of this.workspace.documents.project.sketches) {
			if (this.sketchVisibilityOverrides.has(id)) continue;
			if (usedSketches.has(id)) hidden.add(id);
			else hidden.delete(id);
		}
		this.syncViewportVisibility();
	}

	resetVisibility(scene?: ProjectScene): void {
		for (const kind of ['bodies', 'sketches', 'construction', 'sections'] as const) {
			const saved = kind === 'construction' ? undefined : scene?.[kind];
			this.visibility[kind].group = saved?.group ?? true;
			this.visibility[kind].hidden = new Set(saved?.hidden);
		}
		this.sketchVisibilityOverrides.clear();
		for (const id of scene?.sketchVisibilityOverrides ?? []) this.sketchVisibilityOverrides.add(id);
		// The first rebuild of a saved scene must keep its manual sketch visibility overrides.
		this.appliedExtrusionSketches = scene ? undefined : new Map();
		this.syncViewportVisibility();
	}
}
