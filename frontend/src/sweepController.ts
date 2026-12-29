import { needsSolid, needsTarget, setBlocked, waitFor } from './blocked';
import { modelPreviewKey } from './modelStepEncoding';
import { button, input, segmented, select, element } from './dom';
import { resolveSweepPath } from './modelInputs';
import type { ModelMesh, ModelResult, ModelStep, Operation, SweepOrientation, SweepStep } from './modelProtocol';
import { bodyOwner } from './modelProtocol';
import { reprojectProfile } from './extrudeGizmo';
import { constructionModes, type SplineGeometry } from './construction';
import { constructionSupports, samePathItem, solidIdsBefore } from './project';
import type { SweepFeature, SweepPathRef } from './project';
import { type SweepPathPick } from './viewport';
import { countProfiles } from './profileSelection';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'addSelectedProfileFaces' | 'addSketchProfiles' | 'bodyOptions' | 'canReferenceProfileFeature' | 'checkpoint'
	| 'chooseSketch' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion' | 'documents' | 'featureIndexById' | 'fieldNumber'
	| 'findBodyPickForFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'loadProfileSelection'
	| 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'previewHold' | 'primitiveDraft' | 'profileRequestSeq' | 'profileSelection'
	| 'profileSteps' | 'refreshConstruction' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedConstructionId' | 'selectedEdges'
	| 'selectedFeatureId' | 'selectedProfileFaces' | 'selectedProfileSources' | 'selectedRegions' | 'selectedSketch'
	| 'selectedSketchLine' | 'show' | 'showProfileHint' | 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession'
	| 'syncPrimitive' | 'timelineActiveCount' | 'tool' | 'updateInspector' | 'view'
>;

export class SweepController {
	readonly sweepTool = button('sweep-tool');
	readonly sweepSettings = element<HTMLFormElement>('sweep-settings');
	readonly sweepButton = button('sweep');
	private readonly sweepProfilesBtn = button('sweep-pick-profiles');
	private readonly sweepClearProfiles = button('sweep-clear-profiles');
	private readonly sweepPathBtn = button('sweep-pick-path');
	private readonly sweepClearPath = button('sweep-clear-path');
	private readonly sweepChain = input('sweep-chain');
	private readonly sweepOrientation = segmented<SweepOrientation>('sweep-orientation');
	private readonly sweepTwist = input('sweep-twist');
	private readonly sweepEndScale = input('sweep-end-scale');
	private readonly sweepOperation = segmented<Operation>('sweep-operation');
	readonly sweepTarget = select('sweep-target');
	private readonly sweepTargetRow = element('sweep-target-row');
	sweepFeatureId: number | undefined;
	pickingSweepPath = false;
	sweepPath: SweepPathRef[] = [];
	sweepOperationManual = false;
	private sweepPreviewRequest = 0;
	private sweepPreviewKey = '';
	private sweepPreviewTimer: number | undefined;
	private sweepPreviewInFlight = false;
	private pendingSweepPreview: { request: number; steps: ModelStep[]; step: SweepStep } | undefined;
	private sweepPreviewReady = false;
	private sweepPreviewFailure: string | undefined;
	private sweepPreviewMesh: ModelMesh | undefined;
	private sweepSelectionActive = false;
	private sweepEdgeChainRequest = 0;
	private sweepEdgeChainKey = '';
	private sweepEdgeChain: { body: number; indices: number[] }[] = [];

	constructor(private readonly workspace: Workspace) {
		this.sweepTool.onclick = () => this.beginSweep();
		button('cancel-sweep').onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
		this.sweepProfilesBtn.onclick = () => {
			this.pickingSweepPath = false;
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		this.sweepPathBtn.onclick = () => {
			this.pickingSweepPath = true;
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		this.sweepClearProfiles.onclick = () => {
			if (this.workspace.tool !== 'sweep') return;
			this.workspace.profileRequestSeq++;
			this.workspace.profileSelection = [];
			this.setSweepProfileDefaults();
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		this.sweepClearPath.onclick = () => {
			if (this.workspace.tool !== 'sweep') return;
			this.sweepPath = [];
			this.pickingSweepPath = true;
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		for (const field of [this.sweepTwist, this.sweepEndScale, this.sweepTarget]) field.oninput = () => this.syncSweep();
		this.sweepOrientation.onchange = () => this.syncSweep();
		this.sweepChain.onchange = () => this.syncSweep();
		this.sweepOperation.onchange = () => {
			this.sweepOperationManual = true;
			this.syncSweep();
		};
		this.sweepSettings.onsubmit = event => {
			event.preventDefault();
			this.applySweep();
		};
	}

	/** Whether a click picks a part of the path of Sweep or Pipe. */
	get pickingPath(): boolean {
		return this.workspace.tool === 'sweep' ? this.pickingSweepPath : this.workspace.tool === 'primitive' && this.workspace.primitiveDraft?.kind === 'pipe';
	}

	/** A spline of the construction as a part of a path. It must not stand on what later operations make. */
	pathSpline(id: number | undefined): SweepPathRef | undefined {
		const entry = this.workspace.constructionEntry(id);
		if (!entry || constructionModes[entry.mode].kind !== 'curve') return;
		if (constructionSupports(this.workspace.documents.project, entry.id).some(({ feature }) => !this.workspace.canReferenceProfileFeature(feature))) {
			this.workspace.show('Choose a spline supported by earlier operations.', true);
			return;
		}
		return { kind: 'construction', id: entry.id };
	}

	setSweepTargets(preferred?: number | null): void {
		const index = this.workspace.featureIndexById(this.sweepFeatureId);
		const candidates = solidIdsBefore(this.workspace.documents.project, index < 0 ? this.workspace.timelineActiveCount() : index, this.workspace.modelBuild);
		this.sweepOperation.blockOptions(op => op !== 'new' && !candidates.length ? needsSolid : undefined);
		if (!candidates.length) this.sweepOperation.value = 'new';
		this.workspace.bodyOptions(this.sweepTarget, candidates, preferred ?? (candidates.length === 1 ? candidates[0] : undefined), 'Choose a target');
	}

	setSweepProfileDefaults(): void {
		if (this.sweepOperationManual) return;
		const face = this.workspace.profileSelection.find(item => item.kind === 'face');
		this.sweepOperation.value = face ? 'join' : 'new';
		this.setSweepTargets(face?.bodyId);
	}

	beginSweep(feature?: SweepFeature): void {
		if (!this.workspace.modelTools.canOpen('sweep', Boolean(feature)) || (!feature && this.workspace.tool === 'sweep' && this.sweepFeatureId === undefined)) return;
		const useSelection = !feature && this.workspace.tool === 'select';
		const sketchId = useSelection ? this.workspace.selectedSketch() : undefined;
		const regions = useSelection ? this.workspace.selectedRegions : undefined;
		const preselected = useSelection ? this.workspace.selectedProfileFaces() : [];
		const initialPath: SweepPathRef[] = [];
		if (useSelection && sketchId !== undefined && this.workspace.selectedSketchLine !== undefined) {
			initialPath.push({ kind: 'sketch', sketch: sketchId, curve: this.workspace.selectedSketchLine });
		} else if (useSelection && this.workspace.selectedEdges.length) {
			for (const edge of this.workspace.selectedEdges) initialPath.push({ kind: 'edge', ...edge });
		} else if (useSelection) {
			const spline = this.pathSpline(this.workspace.selectedConstructionId);
			if (spline) initialPath.push(spline);
		}
		const sequence = ++this.workspace.profileRequestSeq;
		this.workspace.tool = 'sweep';
		this.workspace.sceneSelection = [];
		this.workspace.currentUnion = undefined;
		this.workspace.selectedFeatureId = this.sweepFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.sweepPath = feature ? structuredClone(feature.path) : initialPath;
		this.sweepChain.checked = feature?.chainSelection ?? true;
		this.sweepOrientation.value = feature?.orientation ?? 'parallel';
		this.sweepTwist.value = String(feature?.twist ?? 0);
		this.sweepEndScale.value = String(feature?.endScale ?? 1);
		this.workspace.restoreFeatureExpressions(feature);
		this.sweepOperationManual = Boolean(feature);
		this.sweepOperation.value = feature?.operation ?? 'new';
		this.setSweepTargets(feature?.target ?? preselected[0]?.body);
		const addedProfiles = sketchId !== undefined && regions !== undefined && this.workspace.addSketchProfiles(sketchId, regions);
		this.pickingSweepPath = !this.sweepPath.length && Boolean(addedProfiles || preselected.length);
		this.workspace.updateInspector();
		if (feature) {
			void this.workspace.modelBuild.whenPrepared.then(() => {
				if (sequence !== this.workspace.profileRequestSeq || this.workspace.tool !== 'sweep' || this.sweepFeatureId !== feature.id || this.workspace.documents.isOpening) return;
				return this.workspace.loadProfileSelection(feature, sequence);
			});
		} else if (preselected.length) {
			void this.workspace.addSelectedProfileFaces(preselected);
		}
		this.workspace.showProfileHint();
	}

	pickSweepPath(target: SweepPathPick): void {
		const pipe = this.workspace.tool === 'primitive' && this.workspace.primitiveDraft?.kind === 'pipe' ? this.workspace.primitiveDraft : undefined;
		if (this.workspace.documents.isOpening || (pipe ? pipe.pending : this.workspace.tool !== 'sweep' || !this.pickingSweepPath)) return;
		let item: SweepPathRef;
		if (target.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.sketchId);
			if (!sketch) return;
			if (sketch.support && !this.workspace.canReferenceProfileFeature(sketch.support.feature)) {
				this.workspace.show('Choose a curve supported by an earlier operation.', true);
				return;
			}
			item = { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
		} else if (target.kind === 'construction') {
			const spline = this.pathSpline(target.id);
			if (!spline) return;
			item = spline;
		} else {
			if (!this.workspace.canReferenceProfileFeature(bodyOwner(target.body))) {
				this.workspace.show('Choose an edge from an earlier body.', true);
				return;
			}
			item = target;
		}
		const path = pipe?.path ?? this.sweepPath;
		const existing = path.findIndex(entry => samePathItem(entry, item));
		if (existing >= 0) path.splice(existing, 1);
		else path.push(item);
		if (pipe) {
			pipe.error = undefined;
			this.workspace.syncPrimitive();
			this.workspace.refreshConstruction();
		} else {
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		}
	}

	/** A spline of the construction as it is on the model shown. */
	readonly liveSpline = (id: number): SplineGeometry | undefined => {
		const geometry = this.workspace.constructionResolver().item(id)?.geometry;
		return geometry?.kind === 'curve' ? geometry : undefined;
	};

	liveSweepPath(path: readonly SweepPathRef[], chainSelection: boolean) {
		return resolveSweepPath(this.workspace.documents.project.sketches, path, chainSelection,
			sketch => !sketch.support || this.workspace.canReferenceProfileFeature(sketch.support.feature),
			sketch => {
				const state = this.workspace.sketchSession.states.get(sketch.id);
				const plane = this.workspace.sketchPlaneFrame(sketch);
				return state && plane ? { state, plane, projection: this.workspace.sketchProjection(sketch) } : undefined;
			}, this.liveSpline);
	}

	private updateSweepButton(): void {
		const targetRequired = this.sweepOperation.value !== 'new';
		this.sweepTargetRow.hidden = !targetRequired;
		const twist = this.workspace.fieldNumber(this.sweepTwist);
		const endScale = this.workspace.fieldNumber(this.sweepEndScale);
		const twistValid = Number.isFinite(twist) && Math.abs(twist) <= 1440;
		const scaleValid = Number.isFinite(endScale) && endScale >= 0.01 && endScale <= 100;
		setBlocked(this.sweepButton, this.workspace.documents.isOpening ? waitFor.document
			: !this.workspace.profileSelection.length ? 'Select one or more sketch profiles or planar faces.'
			: !this.sweepPath.length ? 'Select sketch curves, edges or splines as the path.'
			: !twistValid ? 'Twist must be between -1440° and +1440°.'
			: !scaleValid ? 'End Scale must be between 0.01 and 100.'
			: !this.sweepPreviewReady ? this.sweepPreviewFailure ?? waitFor.preview
			: targetRequired && !this.sweepTarget.value ? needsTarget : undefined);
	}

	private dispatchSweepPreview(payload: { request: number; steps: ModelStep[]; step: SweepStep }): void {
		this.sweepPreviewTimer = undefined;
		this.pendingSweepPreview = undefined;
		this.sweepPreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'sweep-preview', ...payload });
	}

	syncSweep(immediatePreview = false): void {
		const active = this.workspace.tool === 'sweep' && !this.workspace.documents.isOpening;
		if (!active) {
			if ((this.sweepPreviewKey || this.sweepPreviewMesh) && !this.workspace.previewHold) this.workspace.view?.setSweepPreview(undefined);
			if (this.sweepSelectionActive) {
				if (this.workspace.tool !== 'pathPattern') this.workspace.view?.setSweepSelection([], [], [], [], []);
				this.sweepSelectionActive = false;
			}
			if (this.sweepPreviewKey) this.sweepPreviewRequest++;
			if (this.sweepEdgeChainKey) this.sweepEdgeChainRequest++;
			window.clearTimeout(this.sweepPreviewTimer);
			this.sweepPreviewTimer = undefined;
			this.pendingSweepPreview = undefined;
			this.sweepPreviewKey = '';
			this.sweepEdgeChainKey = '';
			this.sweepEdgeChain = [];
			this.sweepPreviewReady = false;
			this.sweepPreviewFailure = undefined;
			this.sweepPreviewMesh = undefined;
			this.sweepPath = [];
			this.pickingSweepPath = false;
			this.sweepFeatureId = undefined;
			return;
		}
		const chainEnabled = this.sweepChain.checked;
		const orientation = this.sweepOrientation.value as SweepOrientation;
		const twist = this.workspace.fieldNumber(this.sweepTwist);
		const endScale = this.workspace.fieldNumber(this.sweepEndScale);
		const twistValid = Number.isFinite(twist) && Math.abs(twist) <= 1440;
		const scaleValid = Number.isFinite(endScale) && endScale >= 0.01 && endScale <= 100;

		const { polylines, edgePicks, pathSteps } = this.liveSweepPath(this.sweepPath, chainEnabled);

		const pathCount = polylines.length + edgePicks.length
			+ (chainEnabled ? this.sweepEdgeChain.reduce((sum, entry) => sum + entry.indices.length, 0) : 0);
		const counts = [countProfiles(this.workspace.profileSelection), pathCount];
		for (const [index, control] of [this.sweepProfilesBtn, this.sweepPathBtn].entries()) {
			const count = counts[index];
			control.textContent = count ? `${count} selected` : 'Select';
			control.classList.toggle('empty', count === 0);
			control.setAttribute('aria-pressed', String(index === Number(this.pickingSweepPath)));
		}
		this.sweepClearProfiles.hidden = !this.workspace.profileSelection.length;
		this.sweepClearPath.hidden = !this.sweepPath.length;

		// Query body edge tangent chain when chainSelection is enabled so 3D highlight shows the full chain.
		const steps = this.workspace.profileSteps();
		const chainKey = chainEnabled && edgePicks.length ? modelPreviewKey(steps, edgePicks) : '';
		if (chainKey !== this.sweepEdgeChainKey) {
			this.sweepEdgeChainKey = chainKey;
			this.sweepEdgeChain = [];
			const request = ++this.sweepEdgeChainRequest;
			if (chainKey) this.workspace.modelWorker.send({ type: 'edge-chain', request, steps, edges: edgePicks });
		}

		const profiles = this.workspace.profileSelection.flatMap(item => item.kind === 'profile'
			? [{ kind: 'profile' as const, sketchId: item.sketchId, regionIndex: item.regionIndex }] : []);
		const faces = this.workspace.profileSelection.flatMap(item => {
			if (item.kind !== 'face') return [];
			const match = this.workspace.findBodyPickForFace(item.face);
			return match ? [match] : [];
		});
		const activeEdgeChain = chainEnabled ? this.sweepEdgeChain : [];
		this.sweepSelectionActive = profiles.length > 0 || faces.length > 0 || polylines.length > 0 || edgePicks.length > 0;
		this.workspace.view?.setSweepSelection(profiles, faces, polylines, edgePicks, activeEdgeChain);

		const first = this.workspace.profileSelection[0];
		let step: SweepStep | undefined;
		if (first && twistValid && scaleValid) {
			if (pathSteps.length) {
				step = {
					kind: 'sweep',
					id: this.sweepFeatureId ?? this.workspace.newId(),
					support: first.kind === 'face' ? first.face : null,
					plane: first.kind === 'profile' ? first.plane : undefined,
					profiles: this.workspace.profileSelection.flatMap(item => item.kind === 'profile'
						? [reprojectProfile(item.region.profile, item.plane, first.plane)] : []),
					faces: this.workspace.profileSelection.flatMap(item => item.kind === 'face' ? [item.face] : []),
					path: pathSteps,
					chainSelection: chainEnabled,
					orientation,
					twist,
					endScale,
					operation: 'new',
					target: null,
				};
			}
		}
		const key = step ? modelPreviewKey(steps, step) : '';
		if (key !== this.sweepPreviewKey) {
			const request = ++this.sweepPreviewRequest;
			this.sweepPreviewKey = key;
			this.sweepPreviewReady = false;
			this.sweepPreviewFailure = undefined;
			this.sweepPreviewMesh = undefined;
			window.clearTimeout(this.sweepPreviewTimer);
			this.sweepPreviewTimer = undefined;
			this.pendingSweepPreview = undefined;
			this.workspace.view?.setSweepPreview(undefined, this.sweepOperation.value as Operation);
			if (step) {
				const payload = { request, steps, step };
				if (this.sweepPreviewInFlight) {
					this.pendingSweepPreview = payload;
				} else if (immediatePreview) {
					this.dispatchSweepPreview(payload);
				} else {
					this.pendingSweepPreview = payload;
					this.sweepPreviewTimer = window.setTimeout(() => {
						if (this.pendingSweepPreview && !this.sweepPreviewInFlight) this.dispatchSweepPreview(this.pendingSweepPreview);
					}, 80);
				}
			}
		} else {
			if (this.sweepPreviewMesh) this.workspace.view?.setSweepPreview(this.sweepPreviewMesh, this.sweepOperation.value as Operation);
			if (immediatePreview && this.pendingSweepPreview && !this.sweepPreviewInFlight) {
				window.clearTimeout(this.sweepPreviewTimer);
				this.dispatchSweepPreview(this.pendingSweepPreview);
			}
		}
		if (first && this.sweepPath.length && (!twistValid || !scaleValid)) {
			this.workspace.show(!twistValid ? 'Twist must be between -1440° and +1440°.' : 'End Scale must be between 0.01 and 100.', true);
		}
		this.updateSweepButton();
	}

	applySweep(): void {
		if (this.workspace.tool !== 'sweep' || this.sweepButton.disabled || !this.workspace.profileSelection.length || !this.sweepPath.length) return;
		const feature = this.workspace.documents.project.features.find((entry): entry is SweepFeature =>
			entry.kind === 'sweep' && entry.id === this.sweepFeatureId);
		const op = this.sweepOperation.value as Operation;
		const updated: SweepFeature = {
			kind: 'sweep',
			id: feature?.id ?? this.workspace.newId(),
			...(feature?.name ? { name: feature.name } : {}),
			suppressed: feature?.suppressed,
			sources: this.workspace.selectedProfileSources(),
			path: structuredClone(this.sweepPath),
			chainSelection: this.sweepChain.checked,
			orientation: this.sweepOrientation.value as SweepOrientation,
			twist: this.workspace.fieldNumber(this.sweepTwist),
			endScale: this.workspace.fieldNumber(this.sweepEndScale),
			operation: op,
			target: op === 'new' ? null : Number(this.sweepTarget.value),
		};
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (feature) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(feature)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('sweep');
		this.workspace.tool = 'select';
		this.sweepFeatureId = undefined;
		this.workspace.profileSelection = [];
		this.sweepPath = [];
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(feature ? undefined : updated);
	}

	receiveSweepPreview(data: Extract<ModelResult, { type: 'sweep-preview' }>): void {
		this.sweepPreviewInFlight = false;
		if (this.pendingSweepPreview && this.workspace.tool === 'sweep' && !this.workspace.documents.isOpening) {
			window.clearTimeout(this.sweepPreviewTimer);
			this.dispatchSweepPreview(this.pendingSweepPreview);
		}
		if (this.workspace.tool !== 'sweep' || data.request !== this.sweepPreviewRequest || this.workspace.documents.isOpening) return;
		this.sweepPreviewReady = Boolean(data.mesh);
		this.sweepPreviewFailure = data.failure;
		this.sweepPreviewMesh = data.mesh;
		this.workspace.view?.setSweepPreview(data.mesh, this.sweepOperation.value as Operation);
		this.updateSweepButton();
		if (data.failure) this.workspace.show(data.failure, true);
		else this.workspace.showProfileHint();
	}

	receiveSweepChain(data: Extract<ModelResult, { type: 'edge-chain' }>): void {
		if (this.workspace.tool !== 'sweep' || data.request !== this.sweepEdgeChainRequest || this.workspace.documents.isOpening) return;
		this.sweepEdgeChain = data.chain ?? [];
		this.syncSweep();
	}

	workerFailed(): void {
		this.sweepPreviewInFlight = false;
		this.pendingSweepPreview = undefined;
	}
}
