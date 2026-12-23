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
	/** The thickened surfaces this has hidden, and the Thicken operations they were hidden for. */
	private readonly thickened = new Set<number>();
	/** Those of them that show while the model is rolled back to before they are thickened. */
	private readonly revealed = new Set<number>();
	private appliedThickens: Set<number> | undefined = new Set();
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

	/** Hides what the built operations have used: sketches that are extruded and surfaces that are thickened. */
	syncUsedItems(steps: readonly ModelStep[]): void {
		this.syncThickenedSurfaces(steps);
		this.syncExtrudedSketches(steps);
		this.syncViewportVisibility();
	}

	/** Shows the surfaces that are not thickened yet while an earlier operation, or Thicken itself, is edited. */
	revealUnusedSurfaces(steps: readonly ModelStep[]): void {
		const { hidden } = this.visibility.bodies;
		const used = new Set(steps.flatMap(step => step.kind === 'thicken' ? step.bodies : []));
		for (const id of this.thickened) {
			if (!used.has(id) && hidden.delete(id)) this.revealed.add(id);
		}
		this.syncViewportVisibility();
	}

	/** The hidden bodies to save: a surface that shows only while the model is rolled back is one of them. */
	get savedHiddenBodies(): number[] {
		return [...new Set([...this.visibility.bodies.hidden, ...this.revealed])];
	}

	/** A thickened surface lies in a face of the solid. It shows again once nothing has thickened it. */
	private syncThickenedSurfaces(steps: readonly ModelStep[]): void {
		const { hidden } = this.visibility.bodies;
		const thickens = steps.filter(step => step.kind === 'thicken');
		const used = new Set(thickens.flatMap(step => step.bodies));
		for (const id of this.revealed) if (used.has(id)) hidden.add(id);
		this.revealed.clear();
		for (const step of thickens) {
			if (this.appliedThickens?.has(step.id)) continue;
			for (const id of step.bodies) {
				// A saved scene has its own choice of what is hidden.
				if (this.appliedThickens) hidden.add(id);
				if (hidden.has(id)) this.thickened.add(id);
			}
		}
		for (const id of this.thickened) {
			if (used.has(id)) continue;
			this.thickened.delete(id);
			hidden.delete(id);
		}
		this.appliedThickens = new Set(thickens.map(step => step.id));
	}

	private syncExtrudedSketches(steps: readonly ModelStep[]): void {
		const extrusions = new Set(steps.filter(step => step.kind === 'extrusion' || step.kind === 'surface_extrusion').map(step => step.id));
		const applied = new Map<number, Set<number>>();
		const usedSketches = new Set<number>();
		const hidden = this.visibility.sketches.hidden;
		for (const feature of this.workspace.documents.project.features) {
			if ((feature.kind !== 'extrusion' && feature.kind !== 'surface_extrusion') || !extrusions.has(feature.id)) continue;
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
		this.appliedThickens = scene ? undefined : new Set();
		this.thickened.clear();
		this.revealed.clear();
		this.syncViewportVisibility();
	}
}
