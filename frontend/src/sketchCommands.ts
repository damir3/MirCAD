import { defaultPlane, sketchPlaneFacingCamera } from './modelInputs';
import { sameFace } from './modelProtocol';
import { inReferenceOrder, isPlacedBy, needsProjection, projectionSupport, sketchReferences, sketchResolver } from './sketchReferences';
import { meshSketchPlane } from './meshInputs';
import type { FaceKey, FaceProjection, ProfilePlane, ProjectionSupport } from './modelProtocol';
import type { SketchFeature } from './project';
import type { SketchState } from './sketchProtocol';
import { type SketchPickTarget } from './viewport';
import { button } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'chooseSketch' | 'confirmDialog' | 'construction' | 'currentId' | 'currentSketch'
	| 'currentUnion' | 'documents' | 'extrusion' | 'history' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'newSketch'
	| 'pickedFace' | 'planarFaceKey' | 'primitives' | 'profiles' | 'reattach' | 'references' | 'sceneSelection' | 'selectedEdges'
	| 'selectedFeatureId' | 'show' | 'sketchFeatureIndex' | 'sketchProjectionSteps' | 'sketchSession' | 'timeline' | 'tool'
	| 'updateInspector' | 'updateSketchViewport' | 'view'
>;

export class SketchCommands {
	sketchPlaneEdit: SketchFeature | undefined;

	constructor(private readonly workspace: Workspace) {
		this.workspace.newSketch.onclick = () => {
			if (!this.workspace.modelTools.canOpen('sketch')) return;
			this.workspace.timeline.stopPlayback();
			const key = this.workspace.pickedFace();
			if (key) {
				this.addSketch(key);
				return;
			}
			const selection = this.workspace.construction.selectedConstructionId;
			this.beginNewSketch();
			if (selection !== undefined && this.workspace.construction.constructionResolver().item(selection)?.geometry.kind === 'plane') {
				this.pickSketchTarget({ kind: 'construction', id: selection });
			}
		};
		button('cancel-sketch').onclick = () => {
			this.workspace.chooseSketch(this.workspace.currentId);
			if (!this.workspace.documents.project.sketches.length) this.workspace.show('New part.');
		};
		this.workspace.reattach.onclick = () => {
			const sketch = this.workspace.currentSketch(), key = this.workspace.pickedFace();
			if (sketch && key) void this.changeSketchPlane(sketch, key);
		};
	}

	pickSketchTarget(target: SketchPickTarget): void {
		if (this.workspace.tool === 'primitive') {
			this.workspace.primitives.pickPrimitiveProfile(target);
			return;
		}
		if (this.workspace.tool !== 'sketch' || !this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		const place = (support: FaceKey | null, reference?: ProfilePlane) => {
			const plane = reference && sketchPlaneFacingCamera(reference, this.workspace.view?.captureCamera());
			if (this.sketchPlaneEdit) void this.changeSketchPlane(this.sketchPlaneEdit, support, plane);
			else this.addSketch(support, plane);
		};
		if (target.kind === 'plane') {
			const axis = target.axis;
			place(null, axis === 'XZ' ? { axis, offset: 0, z_up: true } : { axis, offset: 0 });
			return;
		}
		if (target.kind === 'construction') {
			const geometry = this.workspace.construction.constructionResolver().item(target.id)?.geometry;
			if (geometry?.kind === 'plane') place(null, geometry.plane);
			else this.workspace.show('The construction plane is unavailable.', true);
			return;
		}
		if (target.kind === 'mesh') {
			const placement = this.workspace.references.entry(target.plane.reference);
			// The sketch keeps its plane: it does not go with the mesh.
			if (placement) place(null, meshSketchPlane(target.plane, placement));
			return;
		}
		const body = this.workspace.modelBuild.bodies.find(entry => entry.id === target.pick.body);
		const key = this.workspace.planarFaceKey(body, target.pick.face);
		if (key) place(key);
		else this.workspace.show('Select an origin plane, construction plane or planar face.', true);
	}

	private showDraft(sketch: SketchFeature, state: SketchState): void {
		const { states } = this.workspace.sketchSession;
		const markChanged = states.get(sketch.id)?.projectionError !== state.projectionError;
		states.set(sketch.id, state);
		// The tree and the timeline mark sketches with an error.
		if (markChanged) this.workspace.updateInspector();
		else this.workspace.updateSketchViewport();
	}

	async updateDraftProjection(): Promise<void> {
		if (this.workspace.sketchSession.phase !== 'model' || this.workspace.documents.isOpening || (this.workspace.documents.project.features.length > 0 && this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence)) return;
		const sequence = this.workspace.modelBuild.buildSequence;
		for (const sketch of inReferenceOrder(this.workspace.documents.project.sketches)) {
			if (!needsProjection(sketch) || sketch.snapshot === undefined || this.workspace.sketchFeatureIndex(sketch.id) >= 0) continue;
			const snapshot = sketch.snapshot;
			const referencing = sketchReferences(sketch).length > 0;
			try {
				let placement = this.workspace.modelBuild.placements.get(sketch.id);
				// A build places drafts before the sketches they refer to are solved.
				const support = referencing ? this.workspace.modelBuild.projectionSupport(sketch) : undefined;
				if (support && JSON.stringify(placement?.support) !== JSON.stringify(support)) {
					const steps = this.workspace.sketchProjectionSteps(sketch.id, this.workspace.modelBuild.builtSteps);
					placement = { support, projection: await this.workspace.modelWorker.projectFace(support, steps) };
					if (sequence !== this.workspace.modelBuild.buildSequence || this.workspace.documents.isOpening) return;
					if (sketch.snapshot !== snapshot) continue;
					this.workspace.modelBuild.setPlacement(sketch.id, placement);
				}
				if (!placement || !isPlacedBy(sketch, placement.support)) continue;
				const state = await this.workspace.sketchSession.solveProjectedState(snapshot, sketch.links, placement.projection.edges, sketch.constructionEdges);
				if (sequence !== this.workspace.modelBuild.buildSequence || this.workspace.documents.isOpening) return;
				if (sketch.snapshot !== snapshot) continue;
				this.showDraft(sketch, state);
			} catch (error) {
				if (sequence !== this.workspace.modelBuild.buildSequence) return;
				const state = this.workspace.sketchSession.states.get(sketch.id);
				if (!referencing || !state || sketch.snapshot !== snapshot) continue;
				this.showDraft(sketch, { ...state, projectionError: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	/** Starts a sketch on a feature's named face, e.g. a gear's start face, whose edges project into it;
	 * with `copy`, the edges are copied into the sketch as its own fixed geometry and their projections made construction. */
	sketchOnFace(key: FaceKey, copy = false): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model') return;
		if (this.workspace.timeline.isItemRolledBackByMarker(key.feature)) {
			this.workspace.show('Roll the timeline marker past this feature to sketch on it.');
			return;
		}
		this.workspace.timeline.stopPlayback();
		this.addSketch(key, copy);
	}

	private addSketch(support: FaceKey | null, plane?: ProfilePlane): void;
	private addSketch(support: FaceKey, copy: boolean): void;
	private addSketch(support: FaceKey | null, placement?: ProfilePlane | boolean): void {
		const plane = typeof placement === 'object' ? placement : undefined;
		const id = this.workspace.newId();
		if (placement === true) this.workspace.sketchSession.pendingCopies.add(id);
		this.workspace.sketchSession.beginNewEdit(id);
		const sketch: SketchFeature = {
			id, name: `Sketch ${this.workspace.documents.project.sketches.length + 1}`,
			support: support && { ...support, z_up: true }, plane,
			snapshot: undefined, links: [], constructionEdges: [],
		};
		this.workspace.timeline.insertSketch(sketch);
		this.workspace.chooseSketch(sketch.id);
		this.workspace.sketchSession.openNewSketch(sketch);
	}

	private async changeSketchPlane(sketch: SketchFeature, support: FaceKey | null, plane?: ProfilePlane): Promise<void> {
		if (this.workspace.documents.isOpening || this.workspace.confirmDialog.open || sketch.snapshot === undefined) return;
		const samePlacement = support ? sameFace(sketch.support, support)
			: !sketch.support && JSON.stringify(sketch.plane ?? defaultPlane) === JSON.stringify(plane);
		if (samePlacement) {
			this.workspace.show(`${sketch.name} is already on that plane.`);
			return;
		}
		const newSupport: SketchFeature['support'] = support && { ...support, z_up: true };
		const sequence = ++this.workspace.profiles.profileRequestSeq;
		const build = this.workspace.modelBuild.buildSequence;
		const activeTool = this.workspace.tool;
		const snapshot = sketch.snapshot;
		const isCurrent = () => sequence === this.workspace.profiles.profileRequestSeq && build === this.workspace.modelBuild.buildSequence && this.workspace.tool === activeTool
			&& !this.workspace.documents.isOpening && this.workspace.currentSketch() === sketch && sketch.snapshot === snapshot;
		try {
			let projection: FaceProjection | undefined;
			const projects = needsProjection({ support: newSupport, snapshot });
			let placedSupport: ProjectionSupport | undefined;
			if (projects) {
				await this.workspace.modelBuild.whenPrepared;
				if (!isCurrent()) return;
				const { modelBuild, documents, sketchSession } = this.workspace;
				const steps = this.workspace.sketchProjectionSteps(sketch.id, modelBuild.builtSteps);
				placedSupport = projectionSupport({ support: newSupport, plane, snapshot },
					sketchResolver(documents.project.sketches, sketchSession.states, ({ id }) => modelBuild.placements.get(id)?.projection));
				if (newSupport && (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence || !steps.some(step => step.id === newSupport.feature))) {
					throw new Error('Select a planar face available before the first operation that uses this sketch.');
				}
				if (placedSupport) projection = await this.workspace.modelWorker.projectFace(placedSupport, steps);
				if (!isCurrent()) return;
			}
			const edges = projection?.edges ?? [];
			const constructionEdges = sketch.constructionEdges.filter(key => edges.some(edge => edge.key === key));
			const { state, reattachment } = await this.workspace.sketchSession.resolveProjection({
				snapshot, links: sketch.links, edges, constructionEdges, reattach: true,
			});
			if (!isCurrent() || !reattachment) return;
			if (reattachment.missingReferences.length) {
				const choice = await this.workspace.confirmDialog.ask({
					title: 'Change sketch plane?',
					message: `Some projected geometry used by ${sketch.name} is unavailable on the new plane.`,
					details: { heading: 'Changing the plane will remove these constraints or links.', items: reattachment.missingReferences },
					buttons: [{ id: 'cancel', label: 'Cancel', autofocus: true }, { id: 'change', label: 'Change Plane' }],
					cancelValue: 'cancel',
				});
				if (choice !== 'change' || !isCurrent()) return;
			}
			const before = this.workspace.checkpoint();
			sketch.support = newSupport;
			sketch.plane = plane;
			sketch.snapshot = state.snapshot;
			sketch.links = reattachment.links;
			sketch.constructionEdges = constructionEdges;
			this.workspace.sketchSession.states.set(sketch.id, state);
			if (placedSupport && projection) this.workspace.modelBuild.setPlacement(sketch.id, { support: placedSupport, projection });
			else this.workspace.modelBuild.removePlacement(sketch.id);
			this.workspace.history.record(before);
			this.workspace.show(`Changed the plane of ${sketch.name}.`);
			this.workspace.chooseSketch(sketch.id, 'all');
			if (build === this.workspace.modelBuild.buildSequence && this.workspace.documents.project.features.length) this.workspace.modelBuild.track();
		} catch (error) {
			if (isCurrent()) this.workspace.show(error instanceof Error ? error.message : String(error), true);
		}
	}

	beginNewSketch(sketch?: SketchFeature): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model') return;
		if (sketch && this.workspace.timeline.isItemRolledBackByMarker(sketch.id)) {
			this.workspace.show('Roll the timeline marker past this sketch to edit it.');
			return;
		}
		this.workspace.timeline.stopPlayback();
		this.workspace.profiles.profileRequestSeq++;
		this.workspace.tool = 'sketch';
		this.sketchPlaneEdit = sketch;
		if (sketch) this.workspace.currentId = sketch.id;
		this.workspace.sceneSelection = [];
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = undefined;
		this.workspace.currentUnion = undefined;
		this.workspace.extrusion.extrudeFeatureId = undefined;
		this.workspace.profiles.profileSelection = [];
		this.workspace.updateInspector();
		this.workspace.show(sketch ? `Select an origin plane, construction plane or planar face for ${sketch.name}.`
			: 'Select an origin plane, construction plane or planar face.');
	}
}
