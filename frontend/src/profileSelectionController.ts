import type { ProfileSelectionItem } from './profileSelection';
import { faceIndices } from './modelInputs';
import { sameFace } from './modelProtocol';
import type { BodyPick, FaceKey, ModelStep } from './modelProtocol';
import { coplanarPlanes } from './extrudeGizmo';
import { profileSources, regionReference, resolvedRegions, type RegionRef } from './project';
import type { CellGridFeature, EmbossFeature, ProfileSourceRef, ExtrusionFeature, LoftFeature, RevolutionFeature, SweepFeature } from './project';
import type { ModelPickTarget, SketchRegionSelection } from './viewport';
import { cellGridPicksCell } from './cellGridController';
import { embossPrompt } from './embossController';
import type { Region } from './sketchProtocol';
import { isSurfaceTool } from './surfaceToolController';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'cellGridToolController' | 'embossToolController' | 'documents' | 'extrudeDragHint' | 'extrudeFeatureId' | 'featureIndexById' | 'loftFeatureId' | 'loftOperationManual' | 'lofting'
	| 'modelBuild' | 'modelWorker' | 'pickingAxis' | 'pickingSweepPath' | 'planarFaceKey' | 'primitiveDraft'
	| 'revolveAxis' | 'revolveAxisSource' | 'revolveExtent' | 'revolveFeatureId' | 'revolveOperationManual'
	| 'sceneSelection' | 'setDefaultsForFirstExtrudePick' | 'setLoftProfileDefaults' | 'setLoftTargets'
	| 'setRevolveProfileDefaults' | 'setRevolveTargets' | 'setSweepProfileDefaults' | 'setSweepTargets'
	| 'show' | 'sketchPlaneFrame' | 'sketchSession' | 'sweepFeatureId' | 'surfaceTools' | 'sweepOperationManual' | 'sweepPath'
	| 'timelineActiveCount' | 'tool' | 'updateInspector'
>;

/**
 * The regions picked together: every part of a text for any one of them. All of a sketch is what
 * its curves bound, or its texts if they bound nothing.
 */
export function regionParts(regions: readonly Region[], selection: SketchRegionSelection): number[] {
	const drawn = regions.some(region => !region.text);
	const text = selection === 'all' ? undefined : regions[selection]?.text;
	return regions.flatMap((region, index) =>
		(selection === 'all' ? !drawn || !region.text : text ? region.text === text : index === selection) ? [index] : []);
}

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
		if (this.workspace.tool === 'emboss') return this.workspace.embossToolController.feature?.id;
		if (isSurfaceTool(this.workspace.tool)) return this.workspace.surfaceTools.feature?.id;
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
		if (this.workspace.tool === 'cellGrid' || this.workspace.tool === 'emboss') return;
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
		const parts = regionParts(state.regions, selection === 'all' && this.workspace.tool === 'loft' ? 0 : selection);
		if (this.workspace.tool === 'loft' && parts.some(index => state.regions[index].text)) {
			this.workspace.show('Loft goes between single closed profiles: a text cannot be one of them.', true);
			return false;
		}
		const wasEmpty = this.profileSelection.length === 0;
		for (const regionIndex of parts) {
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
		if ((this.workspace.tool !== 'extrude' && this.workspace.tool !== 'revolve' && this.workspace.tool !== 'loft' && this.workspace.tool !== 'sweep' && this.workspace.tool !== 'cellGrid' && this.workspace.tool !== 'emboss') || !this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		const activeTool = this.workspace.tool;
		if (activeTool === 'cellGrid' && this.isCellProfile(target)) {
			this.pickCellProfile(target);
			return;
		}
		if (activeTool === 'emboss' && target.kind === 'face') {
			this.workspace.embossToolController.pickFace(target.pick);
			return;
		}
		const seq = ++this.profileRequestSeq;
		if (target.kind === 'profile') {
			const index = this.profileSelection.findIndex(item =>
				item.kind === 'profile' && item.sketchId === target.sketchId && item.regionIndex === target.regionIndex);
			const picked = this.profileSelection[index];
			const text = picked?.kind === 'profile' ? picked.region.text : undefined;
			if (text) this.profileSelection = this.profileSelection.filter(item =>
				item.kind !== 'profile' || item.sketchId !== target.sketchId || item.region.text !== text);
			else if (index >= 0) this.profileSelection.splice(index, 1);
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
		if (region.text) {
			this.workspace.show('A text cannot be the cell: choose a closed profile of lines and arcs.', true);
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
		return regionReference(region, regionIndex);
	}

	selectedProfileSources(): ProfileSourceRef[] {
		const texts = new Set<string>();
		return this.profileSelection.flatMap((item): ProfileSourceRef[] => {
			if (item.kind === 'face') return [{ kind: 'face', face: item.face }];
			if (item.region.text) {
				// A text is one source, whichever letters it has now.
				const text = `${item.sketchId}:${item.region.text}`;
				if (texts.has(text)) return [];
				texts.add(text);
			}
			return [{ kind: 'sketch', sketch: item.sketchId, region: this.regionReference(item) }];
		});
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
		else if (this.workspace.tool === 'emboss') this.workspace.show(embossPrompt);
		else if (this.workspace.tool === 'extrude') this.workspace.show(this.workspace.extrudeDragHint);
		else if (this.workspace.tool === 'loft') {
			if (this.workspace.lofting.pickingRail) this.workspace.show('Select sketch curves, construction splines or body edges as rails. Each rail must intersect every profile. Alt-click to pick an edge behind a sketch.');
			else if (!this.profileSelection.length) this.workspace.show('Select two or more sketch profiles or planar faces in order. Alt-click to pick a face through a sketch.');
			else if (this.profileSelection.length === 1) this.workspace.show('Select at least one more profile or planar face on a different plane.');
			else this.workspace.show('Select more profiles, reorder them, click Rails to add guides, or apply Loft.');
		}
		else if (this.workspace.tool === 'sweep') {
			if (this.workspace.pickingSweepPath) this.workspace.show(this.workspace.sweepPath.length
				? 'Click sketch curves, body edges or splines to add/remove path segments, or apply Sweep.'
				: 'Select a sketch curve, body edge or spline for the sweep path. Alt-click to pick a body edge behind a sketch.');
			else if (!this.profileSelection.length) this.workspace.show('Select one or more sketch profiles or planar faces, then click Path.');
			else if (!this.workspace.sweepPath.length) this.workspace.show('Click Path to select the sweep trajectory.');
			else this.workspace.show('Adjust Orientation, Twist or End Scale, then apply Sweep.');
		}
		else if (this.workspace.pickingAxis && !this.workspace.revolveAxis) {
			if (this.workspace.revolveAxisSource.value === 'face') this.workspace.show('Click a body face. For a parallel planar face, click near the straight edge to use.');
			else if (this.workspace.revolveAxisSource.value === 'line') this.workspace.show('Click a straight sketch line.');
			else if (this.workspace.revolveAxisSource.value === 'edge') this.workspace.show('Click a straight body edge in the plane of the profiles.');
			else if (this.workspace.revolveAxisSource.value === 'origin') this.workspace.show('Click the X, Y or Z axis in the plane of the profiles.');
			else this.workspace.show('Select a sketch line, a straight edge, a body face or an origin axis.');
		}
		else if (!this.profileSelection.length) this.workspace.show(this.workspace.pickingAxis ? 'Click Profiles to select sketch regions or planar faces.'
			: 'Select profiles or planar faces. Alt-click to pick a face through a sketch.');
		else if (!this.workspace.revolveAxis) this.workspace.show('Click Axis to select the axis of rotation.');
		else if (this.workspace.revolveExtent.value === 'partial') this.workspace.show('Drag the 3D angle handle or adjust the angles, then apply Revolve.');
		else this.workspace.show('Select OK to create a full turn.');
	}

	findBodyPickForFace(key: FaceKey): BodyPick | undefined {
		for (const body of this.workspace.modelBuild.bodies) {
			const faceIndex = faceIndices(body, key).find(index => this.workspace.planarFaceKey(body, index));
			if (faceIndex !== undefined) return { body: body.id, face: faceIndex };
		}
		return undefined;
	}

	async loadProfileSelection(feature: ExtrusionFeature | RevolutionFeature | LoftFeature | SweepFeature | CellGridFeature | EmbossFeature, seq: number): Promise<void> {
		const sources = profileSources(feature);
		const earlierSteps = this.profileSteps();
		const activeTool = this.workspace.tool;

		const resolved: ProfileSelectionItem[] = [];
		for (const src of sources) {
			if (src.kind === 'sketch') {
				const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === src.sketch);
				const state = this.workspace.sketchSession.states.get(src.sketch);
				const plane = sketch ? this.workspace.sketchPlaneFrame(sketch) : undefined;
				if (!sketch || !state || !plane) continue;
				for (const region of resolvedRegions(state, src.region)) {
					const regionIndex = state.regions.indexOf(region);
					if (resolved.some(item => item.kind === 'profile' && item.sketchId === sketch.id && item.regionIndex === regionIndex)) continue;
					resolved.push({ kind: 'profile', sketchId: sketch.id, regionIndex, plane, region });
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
