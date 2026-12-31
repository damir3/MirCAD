import { needsSolid, needsTarget, setBlocked, waitFor } from './blocked';
import { modelPreviewKey } from './modelStepEncoding';
import { button, segmented, select, element } from './dom';
import { renderOrderedList } from './orderedList';
import type { ProfileSelectionItem } from './profileSelection';
import { faceIndices } from './modelInputs';
import type { LoftProfileStep, LoftStep, ModelMesh, ModelResult, ModelStep, RevolveOperation } from './modelProtocol';
import { samePathItem, solidIdsBefore, type LoftFeature, type SweepPathRef } from './project';
import { bodyOwner } from './modelProtocol';
import type { SweepPathPick } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'addSelectedProfileFaces' | 'addSketchProfiles' | 'bodyName' | 'bodyOptions' | 'checkpoint' | 'chooseSketch'
	| 'currentId' | 'currentUnion' | 'documents' | 'featureIndexById' | 'findBodyPickForFace' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'loadProfileSelection' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId'
	| 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'profileSteps' | 'sceneSelection' | 'selectedFeatureId'
	| 'selectedProfileFaces' | 'selectedProfileSources' | 'selectedRegions' | 'selectedSketch' | 'show'
	| 'showProfileHint' | 'canReferenceProfileFeature' | 'sweeping' | 'sketchSession' | 'timelineActiveCount' | 'tool' | 'updateInspector' | 'view'
>;

export class LoftController {
	readonly loftTool = button('loft-tool');
	readonly loftSettings = element<HTMLFormElement>('loft-settings');
	readonly loftButton = button('loft');
	private readonly loftProfilesStatus = button('loft-profiles-status');
	private readonly loftRailsButton = button('loft-pick-rails');
	private readonly loftClearRails = button('loft-clear-rails');
	private readonly loftRailList = element<HTMLOListElement>('loft-rail-list');
	loftRails: SweepPathRef[] = [];
	private pickingRails = false;
	get pickingRail(): boolean { return this.workspace.tool === 'loft' && this.pickingRails; }
	private readonly loftClearProfiles = button('loft-clear-profiles');
	private readonly loftProfileList = element<HTMLOListElement>('loft-profile-list');
	private readonly loftOperation = segmented<RevolveOperation>('loft-operation');
	readonly loftTarget = select('loft-target');
	private readonly loftTargetRow = element('loft-target-row');
	loftFeatureId: number | undefined;
	loftOperationManual = false;
	private loftPreviewRequest = 0;
	private loftPreviewKey = '';
	private loftPreviewTimer: number | undefined;
	private loftPreviewInFlight = false;
	private pendingLoftPreview: { request: number; steps: ModelStep[]; step: LoftStep } | undefined;
	private loftPreviewReady = false;
	private loftPreviewFailure: string | undefined;
	private loftSelectionActive = false;
	private loftPreviewMesh: ModelMesh | undefined;

	constructor(private readonly workspace: Workspace) {
		this.loftProfilesStatus.onclick = () => this.setPickingRails(false);
		this.loftRailsButton.onclick = () => this.setPickingRails(true);
		this.loftClearRails.onclick = () => {
			if (this.workspace.tool !== 'loft') return;
			this.loftRails = [];
			this.setPickingRails(true);
		};
		this.loftTool.onclick = () => this.beginLoft();
		button('cancel-loft').onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
		this.loftClearProfiles.onclick = () => {
			if (this.workspace.tool !== 'loft') return;
			this.workspace.profileRequestSeq++;
			this.workspace.profileSelection = [];
			this.setLoftProfileDefaults();
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		this.loftOperation.onchange = () => {
			this.loftOperationManual = true;
			this.syncLoft();
		};
		this.loftTarget.oninput = () => this.updateLoftButton();
		this.loftSettings.onsubmit = event => {
			event.preventDefault();
			this.applyLoft();
		};
	}

	private setPickingRails(picking: boolean): void {
		this.pickingRails = picking;
		this.workspace.updateInspector();
		this.workspace.showProfileHint();
	}

	pickRail(target: SweepPathPick): boolean {
		if (!this.pickingRail) return false;
		if (this.workspace.documents.isOpening) return true;
		let rail: SweepPathRef;
		if (target.kind === 'construction') {
			const spline = this.workspace.sweeping.pathSpline(target.id);
			if (!spline) return true;
			rail = spline;
		} else if (target.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.sketchId);
			if (!sketch) return true;
			if (sketch.support && !this.workspace.canReferenceProfileFeature(sketch.support.feature)) {
				this.workspace.show('Choose a curve supported by an earlier operation.', true);
				return true;
			}
			rail = { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
		} else {
			if (!this.workspace.canReferenceProfileFeature(bodyOwner(target.body))) {
				this.workspace.show('Choose an edge from an earlier body.', true);
				return true;
			}
			rail = target;
		}
		const existing = this.loftRails.findIndex(item => samePathItem(item, rail));
		if (existing >= 0) this.loftRails.splice(existing, 1);
		else if (this.loftRails.length < 16) this.loftRails.push(rail);
		else { this.workspace.show('Select at most 16 loft rails.', true); return true; }
		this.workspace.updateInspector();
		this.workspace.showProfileHint();
		return true;
	}

	private railLabel(rail: SweepPathRef): string {
		if (rail.kind === 'edge') return `${this.workspace.bodyName(rail.body)} · Edge`;
		if (rail.kind === 'construction') return this.workspace.documents.project.construction.find(item => item.id === rail.id)?.name ?? `Spline ${rail.id}`;
		return `${this.workspace.documents.project.sketches.find(item => item.id === rail.sketch)?.name ?? `Sketch ${rail.sketch}`} · Curve`;
	}

	setLoftTargets(preferred?: number | null): void {
		const index = this.workspace.featureIndexById(this.loftFeatureId);
		const candidates = solidIdsBefore(this.workspace.documents.project, index < 0 ? this.workspace.timelineActiveCount() : index, this.workspace.modelBuild);
		this.loftOperation.blockOptions(op => op !== 'new' && !candidates.length ? needsSolid : undefined);
		if (!candidates.length) this.loftOperation.value = 'new';
		this.workspace.bodyOptions(this.loftTarget, candidates, preferred ?? (candidates.length === 1 ? candidates[0] : undefined), 'Choose a target');
	}

	setLoftProfileDefaults(): void {
		if (this.loftOperationManual) return;
		const face = this.workspace.profileSelection.find(item => item.kind === 'face');
		this.loftOperation.value = face ? 'join' : 'new';
		this.setLoftTargets(face?.bodyId);
	}

	beginLoft(feature?: LoftFeature): void {
		if (!this.workspace.modelTools.canOpen('loft', Boolean(feature)) || (!feature && this.workspace.tool === 'loft' && this.loftFeatureId === undefined)) return;
		const useSelection = !feature && this.workspace.tool === 'select';
		const sketchId = useSelection ? this.workspace.selectedSketch() : undefined;
		const regions = useSelection ? this.workspace.selectedRegions : undefined;
		const preselected = useSelection ? this.workspace.selectedProfileFaces() : [];
		const sequence = ++this.workspace.profileRequestSeq;
		this.workspace.tool = 'loft';
		this.workspace.sceneSelection = [];
		this.workspace.currentUnion = undefined;
		this.workspace.selectedFeatureId = this.loftFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.loftRails = structuredClone(feature?.rails ?? []);
		this.pickingRails = false;
		this.loftOperationManual = Boolean(feature);
		this.loftOperation.value = feature?.operation ?? 'new';
		this.setLoftTargets(feature?.target ?? preselected[0]?.body);
		if (sketchId !== undefined && regions !== undefined) this.workspace.addSketchProfiles(sketchId, regions);
		this.workspace.updateInspector();
		if (feature) {
			void this.workspace.modelBuild.whenPrepared.then(() => {
				if (sequence !== this.workspace.profileRequestSeq || this.workspace.tool !== 'loft' || this.loftFeatureId !== feature.id || this.workspace.documents.isOpening) return;
				return this.workspace.loadProfileSelection(feature, sequence);
			});
		} else if (preselected.length) {
			void this.workspace.addSelectedProfileFaces(preselected);
		}
		this.workspace.showProfileHint();
	}

	private loftProfileLabel(item: ProfileSelectionItem): string {
		if (item.kind === 'profile') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === item.sketchId);
			const name = sketch?.name ?? `Sketch ${item.sketchId}`;
			const regionCount = this.workspace.sketchSession.states.get(item.sketchId)?.regions.filter(region => !region.text).length ?? 0;
			return regionCount > 1 ? `${name} · Profile ${item.regionIndex + 1}` : name;
		}
		const owner = this.workspace.modelBuild.bodies.find(body => faceIndices(body, item.face).length);
		return `${this.workspace.bodyName(owner?.id ?? item.bodyId)} · Face`;
	}

	private moveLoftProfile(from: number, to: number): void {
		if (this.workspace.tool !== 'loft' || from === to || from < 0 || to < 0 || from >= this.workspace.profileSelection.length || to >= this.workspace.profileSelection.length) return;
		const [moved] = this.workspace.profileSelection.splice(from, 1);
		this.workspace.profileSelection.splice(to, 0, moved);
		this.workspace.updateInspector();
		this.workspace.showProfileHint();
	}

	private removeLoftProfile(index: number): void {
		if (this.workspace.tool !== 'loft' || index < 0 || index >= this.workspace.profileSelection.length) return;
		const removed = this.workspace.profileSelection[index];
		const wasFirstFace = removed.kind === 'face' && index === this.workspace.profileSelection.findIndex(item => item.kind === 'face');
		this.workspace.profileSelection.splice(index, 1);
		if (wasFirstFace) this.setLoftProfileDefaults();
		this.workspace.updateInspector();
		this.workspace.showProfileHint();
	}

	private renderLoftProfileList(): void {
		renderOrderedList(this.loftProfileList, this.workspace.profileSelection.map(item => ({ label: this.loftProfileLabel(item) })), {
			noun: 'profile',
			move: (from, to) => this.moveLoftProfile(from, to),
			remove: index => this.removeLoftProfile(index),
		});
	}

	private updateLoftButton(): void {
		const targetRequired = this.loftOperation.value !== 'new';
		this.loftTargetRow.hidden = !targetRequired;
		setBlocked(this.loftButton, this.workspace.documents.isOpening ? waitFor.document
			: this.workspace.profileSelection.length < 2 ? 'Select two or more profiles.'
			: !this.loftPreviewReady ? this.loftPreviewFailure ?? waitFor.preview
			: targetRequired && !this.loftTarget.value ? needsTarget : undefined);
	}

	private dispatchLoftPreview(payload: { request: number; steps: ModelStep[]; step: LoftStep }): void {
		this.loftPreviewTimer = undefined;
		this.pendingLoftPreview = undefined;
		this.loftPreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'loft-preview', ...payload });
	}

	syncLoft(immediatePreview = false): void {
		const active = this.workspace.tool === 'loft' && !this.workspace.documents.isOpening;
		if (!active) {
			if ((this.loftPreviewKey || this.loftPreviewMesh) && !this.workspace.previewHold) this.workspace.view?.setLoftPreview(undefined);
			if (this.loftSelectionActive) {
				this.workspace.view?.setLoftSelection([], []);
				this.loftSelectionActive = false;
			}
			if (this.loftPreviewKey) this.loftPreviewRequest++;
			window.clearTimeout(this.loftPreviewTimer);
			this.loftPreviewTimer = undefined;
			this.pendingLoftPreview = undefined;
			this.loftPreviewKey = '';
			this.loftPreviewReady = false;
			this.loftPreviewFailure = undefined;
			this.loftPreviewMesh = undefined;
			this.loftFeatureId = undefined;
			this.loftRails = [];
			this.pickingRails = false;
			return;
		}
		const count = this.workspace.profileSelection.length;
		this.loftProfilesStatus.textContent = count ? `${count} selected` : 'Select 2+';
		this.loftProfilesStatus.classList.toggle('empty', count === 0);
		this.loftClearProfiles.hidden = count === 0;
		this.loftProfilesStatus.setAttribute('aria-pressed', String(!this.pickingRails));
		this.loftRailsButton.textContent = this.loftRails.length ? `${this.loftRails.length} selected` : 'Select (optional)';
		this.loftRailsButton.classList.toggle('empty', !this.loftRails.length);
		this.loftRailsButton.setAttribute('aria-pressed', String(this.pickingRails));
		this.loftClearRails.hidden = !this.loftRails.length;
		renderOrderedList(this.loftRailList, this.loftRails.map(rail => ({ label: this.railLabel(rail) })), {
			noun: 'rail',
			move: (from, to) => {
				const [rail] = this.loftRails.splice(from, 1);
				this.loftRails.splice(to, 0, rail);
				this.workspace.updateInspector();
			},
			remove: index => { this.loftRails.splice(index, 1); this.workspace.updateInspector(); this.workspace.showProfileHint(); },
		});
		this.renderLoftProfileList();

		const profiles = this.workspace.profileSelection.flatMap(item => item.kind === 'profile'
			? [{ kind: 'profile' as const, sketchId: item.sketchId, regionIndex: item.regionIndex }] : []);
		const faces = this.workspace.profileSelection.flatMap(item => {
			if (item.kind !== 'face') return [];
			const match = this.workspace.findBodyPickForFace(item.face);
			return match ? [match] : [];
		});
		const resolvedRails = this.loftRails.map(rail => this.workspace.sweeping.liveSweepPath([rail], false));
		const railsValid = resolvedRails.every(rail => rail.pathSteps.length === 1);
		const rails = resolvedRails.flatMap(rail => rail.pathSteps);
		this.loftSelectionActive = profiles.length > 0 || faces.length > 0 || this.loftRails.length > 0;
		this.workspace.view?.setLoftSelection(profiles, faces, resolvedRails.flatMap(rail => rail.polylines), resolvedRails.flatMap(rail => rail.edgePicks));

		let step: LoftStep | undefined;
		if (this.workspace.profileSelection.length >= 2 && railsValid) {
			const loftProfiles: LoftProfileStep[] = [];
			let valid = true;
			for (const item of this.workspace.profileSelection) {
				if (item.kind === 'face') {
					loftProfiles.push({ kind: 'face', face: item.face });
				} else {
					const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === item.sketchId);
					if (!sketch) {
						valid = false;
						break;
					}
					loftProfiles.push({
						kind: 'sketch',
						support: null,
						plane: item.plane,
						profile: item.region.profile,
					});
				}
			}
			if (valid) {
				step = {
					kind: 'loft',
					id: this.loftFeatureId ?? this.workspace.newId(),
					profiles: loftProfiles,
					...(rails.length ? { rails } : {}),
					operation: 'new',
					target: null,
				};
			}
		}
		const steps = step ? this.workspace.profileSteps() : [];
		const key = step ? modelPreviewKey(steps, step) : '';
		if (key !== this.loftPreviewKey) {
			const request = ++this.loftPreviewRequest;
			this.loftPreviewKey = key;
			this.loftPreviewReady = false;
			this.loftPreviewFailure = undefined;
			this.loftPreviewMesh = undefined;
			window.clearTimeout(this.loftPreviewTimer);
			this.loftPreviewTimer = undefined;
			this.pendingLoftPreview = undefined;
			this.workspace.view?.setLoftPreview(undefined, this.loftOperation.value as RevolveOperation);
			if (step) {
				const payload = { request, steps, step };
				if (this.loftPreviewInFlight) {
					this.pendingLoftPreview = payload;
				} else if (immediatePreview) {
					this.dispatchLoftPreview(payload);
				} else {
					this.pendingLoftPreview = payload;
					this.loftPreviewTimer = window.setTimeout(() => {
						if (this.pendingLoftPreview && !this.loftPreviewInFlight) this.dispatchLoftPreview(this.pendingLoftPreview);
					}, 80);
				}
			}
		} else {
			if (this.loftPreviewMesh) this.workspace.view?.setLoftPreview(this.loftPreviewMesh, this.loftOperation.value as RevolveOperation);
			if (immediatePreview && this.pendingLoftPreview && !this.loftPreviewInFlight) {
				window.clearTimeout(this.loftPreviewTimer);
				this.dispatchLoftPreview(this.pendingLoftPreview);
			}
		}
		if (!railsValid) this.loftPreviewFailure = 'A loft rail is unavailable. Choose the rails again.';
		this.updateLoftButton();
	}

	applyLoft(): void {
		if (this.workspace.tool !== 'loft' || this.loftButton.disabled || this.workspace.profileSelection.length < 2) return;
		const feature = this.workspace.documents.project.features.find((entry): entry is LoftFeature =>
			entry.kind === 'loft' && entry.id === this.loftFeatureId);
		const op = this.loftOperation.value as RevolveOperation;
		const updated: LoftFeature = {
			kind: 'loft',
			id: feature?.id ?? this.workspace.newId(),
			...(feature?.name ? { name: feature.name } : {}),
			suppressed: feature?.suppressed,
			sources: this.workspace.selectedProfileSources(),
			...(this.loftRails.length ? { rails: structuredClone(this.loftRails) } : {}),
			operation: op,
			target: op === 'new' ? null : Number(this.loftTarget.value),
		};
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (feature) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(feature)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('loft');
		this.workspace.tool = 'select';
		this.loftFeatureId = undefined;
		this.workspace.profileSelection = [];
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(feature ? undefined : updated);
	}

	receiveLoftPreview(data: Extract<ModelResult, { type: 'loft-preview' }>): void {
		this.loftPreviewInFlight = false;
		if (this.pendingLoftPreview && this.workspace.tool === 'loft' && !this.workspace.documents.isOpening) {
			window.clearTimeout(this.loftPreviewTimer);
			this.dispatchLoftPreview(this.pendingLoftPreview);
		}
		if (this.workspace.tool !== 'loft' || data.request !== this.loftPreviewRequest || this.workspace.documents.isOpening) return;
		this.loftPreviewReady = Boolean(data.mesh);
		this.loftPreviewFailure = data.failure;
		this.loftPreviewMesh = data.mesh;
		this.workspace.view?.setLoftPreview(data.mesh, this.loftOperation.value as RevolveOperation);
		this.updateLoftButton();
		if (data.failure) this.workspace.show(data.failure, true);
		else this.workspace.showProfileHint();
	}

	workerFailed(): void {
		this.loftPreviewInFlight = false;
		this.pendingLoftPreview = undefined;
	}
}
