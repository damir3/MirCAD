import type { SceneVisibility } from './visibility';
import { splitBodyOwner, type BodyPick, type ModelStep } from './modelProtocol';
import { coveredBodies, featureSketchIds, isSurfaceBody } from './project';
import type { Project, ProjectScene } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'documents' | 'modelBuild' | 'projectTree' | 'sameScenePick' | 'sceneSelection' | 'updateInspector' | 'view'
>;

export class SceneVisibilityController {
	readonly sketchVisibilityOverrides = new Set<number>();
	readonly visibility: SceneVisibility = {
		bodies: { group: true, hidden: new Set<number>() },
		sketches: { group: true, hidden: new Set<number>() },
		construction: { group: true, hidden: new Set<number>() },
		sections: { group: true, hidden: new Set<number>() },
		references: { group: true, hidden: new Set<number>() },
	};
	/** The surfaces under solids made from them that this has hidden, and the operations they were hidden for. */
	private readonly covered = new Set<number>();
	/** Those of them that show while the model is rolled back to before those operations. */
	private readonly revealed = new Set<number>();
	private appliedCovers: Set<number> | undefined = new Set();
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

	/** Hides what the built operations have used: sketches that are extruded and surfaces that solids are made from. */
	syncUsedItems(steps: readonly ModelStep[]): void {
		this.syncCoveredSurfaces(steps);
		this.syncExtrudedSketches(steps);
		this.syncViewportVisibility();
	}

	/** Shows the surfaces that are not covered yet while an earlier operation, or the one that covers them, is edited. */
	revealUnusedSurfaces(steps: readonly ModelStep[]): void {
		const { hidden } = this.visibility.bodies;
		const used = new Set(steps.flatMap(step => this.coveredBy(step)));
		for (const id of this.covered) {
			if (!used.has(id) && hidden.delete(id)) this.revealed.add(id);
		}
		this.syncViewportVisibility();
	}

	/** The hidden bodies to save: a surface that shows only while the model is rolled back is one of them. */
	get savedHiddenBodies(): number[] {
		return [...new Set([...this.visibility.bodies.hidden, ...this.revealed])];
	}

	/** The surfaces that lie in the faces of what Thicken or Boundary Fill makes. */
	private coveredBy(step: ModelStep): number[] {
		if (step.kind === 'thicken') return step.bodies;
		const { documents, modelBuild } = this.workspace;
		return coveredBodies(step).filter(id => isSurfaceBody(documents.project, id, undefined, modelBuild.bodies));
	}

	/** A surface in the face of a solid shows again once no solid is made from it. */
	private syncCoveredSurfaces(steps: readonly ModelStep[]): void {
		const { hidden } = this.visibility.bodies;
		const covers = steps.filter(step => step.kind === 'thicken' || step.kind === 'boundary_fill');
		const used = new Set(covers.flatMap(step => this.coveredBy(step)));
		for (const id of this.revealed) if (used.has(id)) hidden.add(id);
		this.revealed.clear();
		for (const step of covers) {
			if (this.appliedCovers?.has(step.id)) continue;
			for (const id of this.coveredBy(step)) {
				// A saved scene has its own choice of what is hidden.
				if (this.appliedCovers) hidden.add(id);
				if (hidden.has(id)) this.covered.add(id);
			}
		}
		for (const id of this.covered) {
			if (used.has(id)) continue;
			this.covered.delete(id);
			hidden.delete(id);
		}
		this.appliedCovers = new Set(covers.map(step => step.id));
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

	/** Items the project no longer has are not hidden any more: a new one may get the same id. */
	forgetMissing({ features, sketches, construction, sections = [], references = [] }: Project): void {
		const items: Record<keyof SceneVisibility, readonly { id: number }[]> = { bodies: features, sketches, construction, sections, references };
		for (const kind of ['bodies', 'sketches', 'construction', 'sections', 'references'] as const) {
			const present = new Set(items[kind].map(({ id }) => id));
			const { hidden } = this.visibility[kind];
			for (const id of hidden) if (!present.has(kind === 'bodies' ? splitBodyOwner(id) ?? id : id)) hidden.delete(id);
		}
		this.syncViewportVisibility();
	}

	resetVisibility(scene?: ProjectScene): void {
		for (const kind of ['bodies', 'sketches', 'construction', 'sections', 'references'] as const) {
			const saved = kind === 'construction' ? undefined : scene?.[kind];
			this.visibility[kind].group = saved?.group ?? true;
			this.visibility[kind].hidden = new Set(saved?.hidden);
		}
		this.sketchVisibilityOverrides.clear();
		for (const id of scene?.sketchVisibilityOverrides ?? []) this.sketchVisibilityOverrides.add(id);
		// The first rebuild of a saved scene must keep its manual sketch visibility overrides.
		this.appliedExtrusionSketches = scene ? undefined : new Map();
		this.appliedCovers = scene ? undefined : new Set();
		this.covered.clear();
		this.revealed.clear();
		this.syncViewportVisibility();
	}
}
