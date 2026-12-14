import type { ProfileSelectionItem } from './profileSelection';
import { sameFace } from './modelInputs';
import type { BodyPick, FaceKey, ModelStep } from './modelProtocol';
import { coplanarPlanes, profileCentroid2D } from './extrudeGizmo';
import { profileSources, resolvedRegion, type RegionRef } from './project';
import type { CellGridFeature, ProfileSourceRef, ExtrusionFeature, LoftFeature, RevolutionFeature, SweepFeature } from './project';
import { type ModelPickTarget, type SketchRegionSelection } from './viewport';
import { cellGridPicksCell } from './cellGridController';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'cellGridToolController' | 'documents' | 'extrudeDragHint' | 'extrudeFeatureId' | 'featureIndexById' | 'loftFeatureId' | 'loftOperationManual'
	| 'modelBuild' | 'modelWorker' | 'pickingAxis' | 'pickingSweepPath' | 'planarFaceKey' | 'primitiveDraft'
	| 'revolveAxis' | 'revolveAxisSource' | 'revolveExtent' | 'revolveFeatureId' | 'revolveOperationManual'
	| 'sceneSelection' | 'setDefaultsForFirstExtrudePick' | 'setLoftProfileDefaults' | 'setLoftTargets'
	| 'setRevolveProfileDefaults' | 'setRevolveTargets' | 'setSweepProfileDefaults' | 'setSweepTargets'
	| 'show' | 'sketchPlaneFrame' | 'sketchSession' | 'sweepFeatureId' | 'sweepOperationManual' | 'sweepPath'
	| 'timelineActiveCount' | 'tool' | 'updateInspector'
>;

export class ProfileSelectionController {
	profileSelection: ProfileSelectionItem[] = [];
	profileRequestSeq = 0;

	constructor(private readonly workspace: Workspace) {}

	private profileFeatureId(): number | undefined {
		if (this.workspace.tool === 'primitive') return this.workspace.primitiveDraft?.feature?.id;
		if (this.workspace.tool === 'revolve') return this.workspace.revolveFeatureId;
		if (this.workspace.tool === 'loft') return this.workspace.loftFeatureId;
		if (this.workspace.tool === 'sweep') return this.workspace.sweepFeatureId;
		if (this.workspace.tool === 'cellGrid') return this.workspace.cellGridToolController.feature?.id;
		return this.workspace.extrudeFeatureId;
	}

	profileSteps(): ModelStep[] {
		const index = this.workspace.featureIndexById(this.profileFeatureId());
		if (index < 0) return this.workspace.modelBuild.builtSteps;
		const earlier = new Set(this.workspace.documents.project.features.slice(0, index).map(feature => feature.id));
		return this.workspace.modelBuild.builtSteps.filter(step => earlier.has(step.id));
	}

	canReferenceProfileFeature(featureId: number): boolean {
		const idx = this.workspace.featureIndexById(this.profileFeatureId());
		const limit = idx < 0 ? this.workspace.timelineActiveCount() : idx;
		return this.workspace.documents.project.features.slice(0, limit).some(f => f.id === featureId);
	}

	private setDefaultsForFirstSketchProfilePick(preferredBodyId: number | undefined): void {
		if (this.workspace.tool === 'cellGrid') return;
		if (this.workspace.tool === 'extrude') {
			this.workspace.setDefaultsForFirstExtrudePick(preferredBodyId);
		} else if (this.workspace.tool === 'loft') {
			if (this.workspace.loftFeatureId === undefined && !this.workspace.loftOperationManual) this.workspace.setLoftTargets(preferredBodyId);
		} else if (this.workspace.tool === 'sweep') {
			if (this.workspace.sweepFeatureId === undefined && !this.workspace.sweepOperationManual) this.workspace.setSweepTargets(preferredBodyId);
		} else if (this.workspace.revolveFeatureId === undefined && !this.workspace.revolveOperationManual) {
			this.workspace.setRevolveTargets(preferredBodyId);
		}
	}

	addSketchProfiles(sketchId: number, selection: SketchRegionSelection): boolean {
		const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === sketchId);
		const state = this.workspace.sketchSession.states.get(sketchId);
		const plane = sketch ? this.workspace.sketchPlaneFrame(sketch) : undefined;
		if (!sketch || !state?.regions.length || state.projectionError || !plane) return false;
		if (selection !== 'all' && !state.regions[selection]) return false;
		if (sketch.support && !this.canReferenceProfileFeature(sketch.support.feature)) {
			this.workspace.show('Choose a sketch supported by an earlier operation.', true);
			return false;
		}
		const activePlane = this.profileSelection[0]?.plane;
		if (this.workspace.tool !== 'loft' && activePlane && !coplanarPlanes(plane, activePlane)) {
			this.workspace.show('All selected profiles must lie on the same plane. Clear selection to switch planes.', true);
			return false;
		}
		const wasEmpty = this.profileSelection.length === 0;
		const indices = selection === 'all'
			? (this.workspace.tool === 'loft' ? [0] : Array.from(state.regions.keys()))
			: [selection];
		for (const regionIndex of indices) {
			if (this.profileSelection.some(item => item.kind === 'profile' && item.sketchId === sketchId && item.regionIndex === regionIndex)) continue;
			this.profileSelection.push({ kind: 'profile', sketchId, regionIndex, plane, region: state.regions[regionIndex] });
		}
		if (wasEmpty) {
			const support = sketch.support;
			const owner = support ? this.findBodyPickForFace(support) : undefined;
			this.setDefaultsForFirstSketchProfilePick(owner?.body);
		}
		return true;
	}

	async pickProfileTarget(target: ModelPickTarget): Promise<void> {
		if ((this.workspace.tool !== 'extrude' && this.workspace.tool !== 'revolve' && this.workspace.tool !== 'loft' && this.workspace.tool !== 'sweep' && this.workspace.tool !== 'cellGrid') || !this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		const activeTool = this.workspace.tool;
		if (activeTool === 'cellGrid' && this.isCellProfile(target)) {
			this.pickCellProfile(target);
			return;
		}
		const seq = ++this.profileRequestSeq;
		if (target.kind === 'profile') {
			const index = this.profileSelection.findIndex(item =>
				item.kind === 'profile' && item.sketchId === target.sketchId && item.regionIndex === target.regionIndex);
			if (index >= 0) this.profileSelection.splice(index, 1);
			else if (this.addSketchProfiles(target.sketchId, target.regionIndex)) this.showProfileHint();
			else return;
			this.workspace.updateInspector();
			return;
		}

		const body = this.workspace.modelBuild.bodies.find(entry => entry.id === target.pick.body);
		const key = this.workspace.planarFaceKey(body, target.pick.face);
		if (!body || !key) {
			this.workspace.show(activeTool === 'cellGrid' ? 'The Cell Grid needs a sketch profile or a planar face: this face is curved.'
				: 'Select a sketch profile or a planar face.', true);
			return;
		}
		const existingIndex = this.profileSelection.findIndex(item =>
			item.kind === 'face' && sameFace(item.face, key));
		if (existingIndex >= 0) {
			const wasFirstFace = existingIndex === this.profileSelection.findIndex(item => item.kind === 'face');
			this.profileSelection.splice(existingIndex, 1);
			if (activeTool === 'revolve' && wasFirstFace) this.workspace.setRevolveProfileDefaults();
			else if (activeTool === 'loft' && wasFirstFace) this.workspace.setLoftProfileDefaults();
			else if (activeTool === 'sweep' && wasFirstFace) this.workspace.setSweepProfileDefaults();
			this.workspace.updateInspector();
			return;
		}
		if (!this.canReferenceProfileFeature(key.feature)) {
			this.workspace.show('Choose a face created by an earlier operation.', true);
			return;
		}
		try {
			const projected = await this.workspace.modelWorker.projectFace(key, this.profileSteps());
			if (seq !== this.profileRequestSeq || this.workspace.tool !== activeTool || this.workspace.documents.isOpening) return;
			if (!projected.region) {
				this.workspace.show('Could not read the boundary of this face.', true);
				return;
			}
			const activePlane = this.profileSelection[0]?.plane;
			if (activeTool !== 'loft' && activePlane && !coplanarPlanes(projected.frame, activePlane)) {
				this.workspace.show('All selected profiles must lie on the same plane. Clear selection to switch planes.', true);
				return;
			}
			const wasEmpty = this.profileSelection.length === 0;
			const wasWithoutFaces = !this.profileSelection.some(item => item.kind === 'face');
			this.profileSelection.push({
				kind: 'face',
				face: key,
				bodyId: body.id,
				pick: target.pick,
				plane: projected.frame,
				profile: projected.region,
			});
			if (activeTool === 'revolve' && wasWithoutFaces) this.workspace.setRevolveProfileDefaults();
			else if (activeTool === 'loft' && wasWithoutFaces) this.workspace.setLoftProfileDefaults();
			else if (activeTool === 'sweep' && wasWithoutFaces) this.workspace.setSweepProfileDefaults();
			else if (activeTool === 'extrude' && wasEmpty) this.workspace.setDefaultsForFirstExtrudePick(body.id);
			else if (activeTool === 'cellGrid' && wasEmpty) this.workspace.cellGridToolController.facePicked();
			this.workspace.updateInspector();
			this.showProfileHint();
		} catch (error) {
			if (seq !== this.profileRequestSeq) return;
			this.workspace.show(error instanceof Error ? error.message : String(error), true);
		}
	}

	/**
	 * Sketch cells: a profile off the field's plane cannot add to the field, so with Sketch
	 * cells it can only mean the cell. The cell's sketch may lie on any plane.
	 */
	private isCellProfile(target: ModelPickTarget): boolean {
		const cells = this.workspace.cellGridToolController;
		if (target.kind !== 'profile') return cells.pickingCell;
		const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.sketchId);
		const plane = sketch ? this.workspace.sketchPlaneFrame(sketch) : undefined;
		return cellGridPicksCell(cells.pickingCell, cells.readSettings().shape, this.profileSelection[0]?.plane, plane);
	}

	/** Sketch cells: the clicked profile becomes the cell every grid node repeats. */
	private pickCellProfile(target: ModelPickTarget): void {
		if (target.kind !== 'profile') {
			this.workspace.show('Select a closed sketch profile for the cell.', true);
			return;
		}
		const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.sketchId);
		const state = this.workspace.sketchSession.states.get(target.sketchId);
		const region = state?.regions[target.regionIndex];
		const plane = sketch ? this.workspace.sketchPlaneFrame(sketch) : undefined;
		if (!sketch || !state || !region || !plane) return;
		if (sketch.support && !this.canReferenceProfileFeature(sketch.support.feature)) {
			this.workspace.show('Choose a sketch supported by an earlier operation.', true);
			return;
		}
		if (region.profile.holes.length) {
			this.workspace.show(`The cell profile in ${sketch.name} has holes: choose a profile without holes.`, true);
			return;
		}
		if (region.profile.outer.segs.some(seg => seg.type !== 'line' && seg.type !== 'arc')) {
			this.workspace.show(`The cell profile in ${sketch.name} has splines or ellipses: draw it with lines and arcs.`, true);
			return;
		}
		const item = { kind: 'profile' as const, sketchId: sketch.id, regionIndex: target.regionIndex, plane, region };
		this.workspace.cellGridToolController.pickCell({ kind: 'sketch', sketch: sketch.id, region: this.regionReference(item) }, region.profile);
	}

	regionReference({ region, regionIndex }: Extract<ProfileSelectionItem, { kind: 'profile' }>): RegionRef {
		return {
			signature: region.signature,
			area: region.area,
			...(region.boundary ? { boundary: region.boundary } : {}),
			center: profileCentroid2D(region.profile),
			index: regionIndex,
		};
	}

	selectedProfileSources(): ProfileSourceRef[] {
		return this.profileSelection.map(item => item.kind === 'profile'
			? { kind: 'sketch', sketch: item.sketchId, region: this.regionReference(item) }
			: { kind: 'face', face: item.face });
	}

	selectedProfileFaces(): BodyPick[] {
		return this.workspace.sceneSelection.filter(({ body, face }) => {
			if (face === undefined) return false;
			const model = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
			return Boolean(model?.faces[face] || model?.faceAxes[face]?.planar);
		});
	}

	async addSelectedProfileFaces(picks: readonly BodyPick[]): Promise<void> {
		const activeTool = this.workspace.tool;
		for (const pick of picks) {
			const sequence = this.profileRequestSeq + 1;
			await this.pickProfileTarget({ kind: 'face', pick });
			if (sequence !== this.profileRequestSeq || this.workspace.tool !== activeTool || this.workspace.documents.isOpening) return;
		}
	}

	showProfileHint(): void {
		if (this.workspace.tool === 'cellGrid') this.workspace.show(this.profileSelection.length
			? 'Select more profiles or faces on the same plane, or adjust the cells and select OK.'
			: 'Select a closed sketch profile or a planar face: its outline is the field, its holes are keep-out zones.');
		else if (this.workspace.tool === 'extrude') this.workspace.show(this.workspace.extrudeDragHint);
		else if (this.workspace.tool === 'loft') {
			if (!this.profileSelection.length) this.workspace.show('Select two or more sketch profiles or planar faces in order. Alt-click to pick a face through a sketch.');
			else if (this.profileSelection.length === 1) this.workspace.show('Select at least one more profile or planar face on a different plane.');
			else this.workspace.show('Select more profiles, reorder them in the list, or apply Loft.');
		}
		else if (this.workspace.tool === 'sweep') {
			if (this.workspace.pickingSweepPath) this.workspace.show(this.workspace.sweepPath.length
				? 'Click sketch curves or body edges to add/remove path segments, or apply Sweep.'
				: 'Select a sketch curve or body edge for the sweep path. Alt-click to pick a body edge behind a sketch.');
			else if (!this.profileSelection.length) this.workspace.show('Select one or more sketch profiles or planar faces, then click Path.');
			else if (!this.workspace.sweepPath.length) this.workspace.show('Click Path to select the sweep trajectory.');
			else this.workspace.show('Adjust Orientation, Twist or End Scale, then apply Sweep.');
		}
		else if (this.workspace.pickingAxis && !this.workspace.revolveAxis) {
			if (this.workspace.revolveAxisSource.value === 'face') this.workspace.show('Click a body face. For a parallel planar face, click near the straight edge to use.');
			else if (this.workspace.revolveAxisSource.value === 'line') this.workspace.show('Click a straight sketch line.');
			else this.workspace.show('Select a straight sketch line or a body face.');
		}
		else if (!this.profileSelection.length) this.workspace.show(this.workspace.pickingAxis ? 'Click Profiles to select sketch regions or planar faces.'
			: 'Select profiles or planar faces. Alt-click to pick a face through a sketch.');
		else if (!this.workspace.revolveAxis) this.workspace.show('Click Axis to select the axis of rotation.');
		else if (this.workspace.revolveExtent.value === 'partial') this.workspace.show('Drag the 3D angle handle or adjust the angles, then apply Revolve.');
		else this.workspace.show('Select OK to create a full turn.');
	}

	findBodyPickForFace(key: FaceKey): BodyPick | undefined {
		for (const body of this.workspace.modelBuild.bodies) {
			const faceIndex = body.faces.findIndex((_, index) => sameFace(this.workspace.planarFaceKey(body, index) ?? null, key));
			if (faceIndex >= 0) return { body: body.id, face: faceIndex };
		}
		return undefined;
	}

	async loadProfileSelection(feature: ExtrusionFeature | RevolutionFeature | LoftFeature | SweepFeature | CellGridFeature, seq: number): Promise<void> {
		const sources = profileSources(feature);
		const earlierSteps = this.profileSteps();
		const activeTool = this.workspace.tool;

		const resolved: ProfileSelectionItem[] = [];
		for (const src of sources) {
			if (src.kind === 'sketch') {
				const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === src.sketch);
				const state = this.workspace.sketchSession.states.get(src.sketch);
				const region = resolvedRegion(state, src.region);
				const plane = sketch ? this.workspace.sketchPlaneFrame(sketch) : undefined;
				if (sketch && state && region && plane) {
					const regionIndex = state.regions.indexOf(region);
					if (!resolved.some(item => item.kind === 'profile' && item.sketchId === sketch.id && item.regionIndex === regionIndex)) {
						resolved.push({
							kind: 'profile',
							sketchId: sketch.id,
							regionIndex,
							plane,
							region,
						});
					}
				}
			} else {
				try {
					const projected = await this.workspace.modelWorker.projectFace(src.face, earlierSteps);
					if (seq !== this.profileRequestSeq || this.workspace.tool !== activeTool || this.profileFeatureId() !== feature.id || this.workspace.documents.isOpening) return;
					if (projected.region) {
						const match = this.findBodyPickForFace(src.face);
						resolved.push({
							kind: 'face',
							face: src.face,
							bodyId: match?.body ?? ('target' in feature ? feature.target : null) ?? src.face.feature,
							pick: match,
							plane: projected.frame,
							profile: projected.region,
						});
					}
				} catch (error) {
					if (seq !== this.profileRequestSeq) return;
					this.workspace.show(error instanceof Error ? error.message : String(error), true);
				}
			}
		}
		if (seq !== this.profileRequestSeq || this.workspace.tool !== activeTool || this.profileFeatureId() !== feature.id || this.workspace.documents.isOpening) return;
		this.profileSelection = resolved;
		this.workspace.updateInspector();
	}
}
