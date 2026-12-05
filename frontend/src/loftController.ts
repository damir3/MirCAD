import { button, select, element } from './dom';
import type { ProfileSelectionItem } from './profileSelection';
import { sameFace } from './modelInputs';
import type { LoftProfileStep, LoftStep, ModelMesh, ModelResult, ModelStep, RevolveOperation } from './modelProtocol';
import { bodyIdsBefore } from './project';
import type { LoftFeature } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'addSelectedProfileFaces' | 'addSketchProfiles' | 'bodyName' | 'bodyOptions' | 'checkpoint' | 'chooseSketch'
	| 'currentId' | 'currentUnion' | 'documents' | 'featureIndexById' | 'findBodyPickForFace' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'loadProfileSelection' | 'modelBuild' | 'modelWorker' | 'newId'
	| 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'profileSteps' | 'sceneSelection' | 'selectedFeatureId'
	| 'selectedProfileFaces' | 'selectedProfileSources' | 'selectedRegions' | 'selectedSketch' | 'show'
	| 'showProfileHint' | 'sketchSession' | 'timelineActiveCount' | 'tool' | 'updateInspector' | 'view'
>;

export class LoftController {
	readonly loftTool = button('loft-tool');
	readonly loftSettings = element<HTMLFormElement>('loft-settings');
	readonly loftButton = button('loft');
	private readonly loftProfilesStatus = element('loft-profiles-status');
	private readonly loftClearProfiles = button('loft-clear-profiles');
	private readonly loftProfileList = element<HTMLOListElement>('loft-profile-list');
	private readonly loftOperation = select('loft-operation');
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
	private loftSelectionActive = false;
	private loftPreviewMesh: ModelMesh | undefined;
	private loftDragIndex: number | undefined;

	constructor(private readonly workspace: Workspace) {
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

	setLoftTargets(preferred?: number | null): void {
		const index = this.workspace.featureIndexById(this.loftFeatureId);
		const candidates = bodyIdsBefore(this.workspace.documents.project, index < 0 ? this.workspace.timelineActiveCount() : index, this.workspace.modelBuild.splitBodiesByFeature);
		for (const option of Array.from(this.loftOperation.options)) option.disabled = option.value !== 'new' && !candidates.length;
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
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || (!feature && this.workspace.tool === 'loft' && this.loftFeatureId === undefined)) return;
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
			const regionCount = this.workspace.sketchSession.states.get(item.sketchId)?.regions.length ?? 0;
			return regionCount > 1 ? `${name} · Profile ${item.regionIndex + 1}` : name;
		}
		const owner = this.workspace.modelBuild.bodies.find(body => body.faces.some(face => face && sameFace(face.key, item.face))
			|| body.faceAxes.some(axis => axis && sameFace(axis.key, item.face)));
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
		this.loftProfileList.hidden = this.workspace.profileSelection.length === 0;
		if (!this.workspace.profileSelection.length) {
			this.loftProfileList.replaceChildren();
			return;
		}
		this.loftProfileList.replaceChildren(...this.workspace.profileSelection.map((item, index) => {
			const row = document.createElement('li');
			row.className = 'mircad-ordered-item';
			row.draggable = this.workspace.profileSelection.length > 1;
			row.addEventListener('dragstart', event => {
				this.loftDragIndex = index;
				row.classList.add('is-dragging');
				event.dataTransfer?.setData('text/plain', String(index));
				if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
			});
			row.addEventListener('dragend', () => {
				this.loftDragIndex = undefined;
				row.classList.remove('is-dragging');
				for (const child of Array.from(this.loftProfileList.children)) child.classList.remove('is-drop-target');
			});
			row.addEventListener('dragover', event => {
				if (this.loftDragIndex === undefined || this.loftDragIndex === index) return;
				event.preventDefault();
				if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
				row.classList.add('is-drop-target');
			});
			row.addEventListener('dragleave', () => {
				row.classList.remove('is-drop-target');
			});
			row.addEventListener('drop', event => {
				event.preventDefault();
				row.classList.remove('is-drop-target');
				const from = this.loftDragIndex;
				this.loftDragIndex = undefined;
				if (from !== undefined && from !== index) this.moveLoftProfile(from, index);
			});

			const badge = document.createElement('span');
			badge.className = 'mircad-ordered-index';
			badge.textContent = String(index + 1);

			const label = document.createElement('span');
			label.className = 'mircad-ordered-label';
			const text = this.loftProfileLabel(item);
			label.textContent = text;
			label.title = text;

			const actions = document.createElement('span');
			actions.className = 'mircad-ordered-actions';

			const up = document.createElement('button');
			up.type = 'button';
			up.className = 'mircad-ordered-btn';
			up.textContent = '↑';
			up.title = 'Move profile up';
			up.setAttribute('aria-label', `Move ${text} up`);
			up.disabled = index === 0;
			up.onclick = () => this.moveLoftProfile(index, index - 1);

			const down = document.createElement('button');
			down.type = 'button';
			down.className = 'mircad-ordered-btn';
			down.textContent = '↓';
			down.title = 'Move profile down';
			down.setAttribute('aria-label', `Move ${text} down`);
			down.disabled = index === this.workspace.profileSelection.length - 1;
			down.onclick = () => this.moveLoftProfile(index, index + 1);

			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'mircad-ordered-btn';
			remove.innerHTML = '&times;';
			remove.title = 'Remove profile';
			remove.setAttribute('aria-label', `Remove ${text}`);
			remove.onclick = () => this.removeLoftProfile(index);

			actions.append(up, down, remove);
			row.append(badge, label, actions);
			return row;
		}));
	}

	private updateLoftButton(): void {
		const targetRequired = this.loftOperation.value !== 'new';
		this.loftTargetRow.hidden = !targetRequired;
		this.loftButton.disabled = Boolean(this.workspace.documents.isOpening) || !this.loftPreviewReady || (targetRequired && !this.loftTarget.value);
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
			this.loftPreviewMesh = undefined;
			this.loftFeatureId = undefined;
			return;
		}
		const count = this.workspace.profileSelection.length;
		this.loftProfilesStatus.textContent = count ? `${count} selected` : 'Select 2+';
		this.loftProfilesStatus.classList.toggle('empty', count === 0);
		this.loftClearProfiles.hidden = count === 0;
		this.loftButton.textContent = this.loftFeatureId === undefined ? 'Loft' : 'Update';
		this.renderLoftProfileList();

		const profiles = this.workspace.profileSelection.flatMap(item => item.kind === 'profile'
			? [{ kind: 'profile' as const, sketchId: item.sketchId, regionIndex: item.regionIndex }] : []);
		const faces = this.workspace.profileSelection.flatMap(item => {
			if (item.kind !== 'face') return [];
			const match = this.workspace.findBodyPickForFace(item.face);
			return match ? [match] : [];
		});
		this.loftSelectionActive = profiles.length > 0 || faces.length > 0;
		this.workspace.view?.setLoftSelection(profiles, faces);

		let step: LoftStep | undefined;
		if (this.workspace.profileSelection.length >= 2) {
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
					operation: 'new',
					target: null,
				};
			}
		}
		const steps = step ? this.workspace.profileSteps() : [];
		const key = step ? JSON.stringify([steps, step]) : '';
		if (key !== this.loftPreviewKey) {
			const request = ++this.loftPreviewRequest;
			this.loftPreviewKey = key;
			this.loftPreviewReady = false;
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
