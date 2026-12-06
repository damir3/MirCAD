import { datumFrame, mirrorStep } from './modelInputs';
import type { MirrorOperation, MirrorPlane, MirrorStep, ModelResult } from './modelProtocol';
import type { MirrorFeature } from './project';
import { type SketchPickTarget } from './viewport';
import { button, element, segmented, select } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'bodyOptions' | 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion'
	| 'documents' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelWorker'
	| 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks'
	| 'sceneSelection' | 'selectedBodyIds' | 'selectedEdges' | 'selectedFeatureId' | 'show' | 'sketchSession'
	| 'tool' | 'updateInspector' | 'view'
>;

export class MirrorController {
	readonly mirrorTool = button('mirror-tool');
	readonly mirrorSettings = element<HTMLFormElement>('mirror-settings');
	private readonly mirrorPickObjects = button('mirror-pick-objects');
	private readonly mirrorClearObjects = button('mirror-clear-objects');
	private readonly mirrorPickPlane = button('mirror-pick-plane');
	private readonly mirrorClearPlane = button('mirror-clear-plane');
	private readonly mirrorOperation = segmented<MirrorOperation>('mirror-operation');
	private readonly mirrorTargetRow = element('mirror-target-row');
	private readonly mirrorTarget = select('mirror-target');
	private readonly mirrorStatus = element('mirror-preview-status');
	readonly mirrorButton = button('mirror');
	readonly missingMirrorPlane = 'The mirror plane face is missing or ambiguous. Select it again.';

	mirrorEdit: {
		feature?: MirrorFeature;
		bodies: number[];
		plane?: MirrorPlane;
		pickingPlane: boolean;
		target?: number | null;
	} | undefined;

	private mirrorPreview: {
		key: string;
		request: number;
		step: MirrorStep;
		ready?: boolean;
		failure?: string;
	} | undefined;

	private inFlight = false;

	constructor(private readonly workspace: Workspace) {
		this.mirrorTool.onclick = () => this.beginMirror();
		button('cancel-mirror').onclick = () => this.cancelMirror();
		this.mirrorPickObjects.onclick = () => {
			if (this.mirrorEdit) this.mirrorEdit.pickingPlane = false;
			this.workspace.updateInspector(false);
		};
		this.mirrorPickPlane.onclick = () => {
			if (this.mirrorEdit) this.mirrorEdit.pickingPlane = true;
			this.workspace.updateInspector(false);
		};
		this.mirrorClearObjects.onclick = () => {
			if (this.mirrorEdit) {
				this.mirrorEdit.bodies = [];
				this.mirrorEdit.pickingPlane = false;
			}
			this.workspace.updateInspector(false);
		};
		this.mirrorClearPlane.onclick = () => {
			if (this.mirrorEdit) {
				this.mirrorEdit.plane = undefined;
				this.mirrorEdit.pickingPlane = true;
			}
			this.workspace.updateInspector(false);
		};
		this.mirrorOperation.onchange = () => this.syncMirror();
		this.mirrorTarget.onchange = () => {
			if (this.mirrorEdit) this.mirrorEdit.target = this.mirrorTarget.value ? Number(this.mirrorTarget.value) : null;
			this.syncMirror();
		};
		this.mirrorSettings.onsubmit = event => {
			event.preventDefault();
			this.applyMirror();
		};
	}

	beginMirror(feature?: MirrorFeature): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening
			|| (this.workspace.tool === 'mirror' && this.mirrorEdit?.feature === feature)) return;
		if (!feature && (!this.workspace.modelBuild.bodies.length
			|| this.workspace.modelBuild.solidRevision !== this.workspace.modelBuild.revision)) return;
		const preselected = feature ? [] : this.workspace.selectedBodyIds();
		this.mirrorEdit = {
			feature,
			bodies: feature ? [...feature.bodies] : preselected,
			plane: feature?.plane,
			pickingPlane: !feature && preselected.length > 0,
			target: feature?.target,
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'mirror';
		this.mirrorSettings.reset();
		this.mirrorOperation.value = feature?.operation ?? 'new';
		this.workspace.updateInspector();
	}

	cancelMirror(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'mirror' || this.workspace.documents.isOpening) return false;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.mirrorEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.mirrorEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	pickMirrorBody(id: number): void {
		const edit = this.mirrorEdit;
		if (!edit || !this.baseReady() || !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = edit.bodies.includes(id)
			? edit.bodies.filter(body => body !== id)
			: [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickMirrorPlane(target: SketchPickTarget): void {
		const edit = this.mirrorEdit;
		if (!edit || !this.baseReady()) return;
		let plane: MirrorPlane;
		if (target.kind === 'plane') {
			plane = { kind: 'datum', axis: target.axis };
		} else if (target.kind === 'construction') {
			const item = this.workspace.constructionEntry(target.id);
			const geometry = item && this.workspace.constructionResolver().item(item.id)?.geometry;
			if (geometry?.kind !== 'plane') return;
			plane = { kind: 'frame', plane: geometry.plane, name: item?.name };
		} else {
			const { body, face: index } = target.pick;
			const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
			const face = index === undefined ? undefined : summary?.faceKeys[index];
			if (!face) return;
			plane = { kind: 'face', body, face };
		}
		edit.plane = plane;
		edit.pickingPlane = false;
		this.workspace.updateInspector(false);
	}

	private syncPreview(step?: MirrorStep): void {
		if (!step) {
			this.mirrorPreview = undefined;
			if (!this.workspace.previewHold) this.workspace.view?.setMirrorPreview();
			return;
		}
		const key = JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (this.mirrorPreview?.key !== key) {
			this.mirrorPreview = { key, step, request: this.workspace.nextRequest() };
			if (!this.workspace.previewHold) this.workspace.view?.setMirrorPreview();
		}
		if (this.inFlight || this.mirrorPreview.ready !== undefined) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({
			type: 'mirror-preview',
			request: this.mirrorPreview.request,
			steps: this.workspace.modelBuild.builtSteps,
			step,
		});
	}

	receiveMirrorPreview(data: Extract<ModelResult, { type: 'mirror-preview' }>): void {
		this.inFlight = false;
		if (this.mirrorPreview?.request === data.request && this.workspace.tool === 'mirror' && !this.workspace.documents.isOpening) {
			this.mirrorPreview.ready = Boolean(data.bodies?.length);
			this.mirrorPreview.failure = data.failure;
			const existing = new Set(this.workspace.modelBuild.bodies.map(body => body.id));
			const hiddenBodies = this.mirrorPreview.step.operation === 'new'
				? []
				: (data.bodies ?? []).map(body => body.id).filter(id => existing.has(id));
			this.workspace.view?.setMirrorPreview(data.bodies?.map(body => body.mesh), hiddenBodies);
		}
		this.syncMirror();
	}

	syncMirror(): void {
		const edit = this.workspace.tool === 'mirror' && !this.workspace.documents.isOpening ? this.mirrorEdit : undefined;
		if (!edit && !this.mirrorEdit) return;
		const plane = edit?.plane;
		const planeFace = plane?.kind === 'face' ? this.workspace.resolveFacePicks([plane])[0] : undefined;
		const planeFrame = plane?.kind === 'datum' ? datumFrame({ axis: plane.axis, offset: 0 })
			: plane?.kind === 'frame' ? plane.plane : undefined;
		this.workspace.view?.setMirrorState(planeFace, planeFrame);

		if (!edit) {
			this.mirrorEdit = undefined;
			this.syncPreview();
			return;
		}

		const ready = this.baseReady();
		const candidates = this.workspace.modelBuild.bodies.map(body => body.id);
		const available = new Set(candidates);
		const missingBody = ready && edit.bodies.some(id => !available.has(id));
		const missingPlane = ready && plane?.kind === 'face' && !this.workspace.hasFace(plane);
		const operation = this.mirrorOperation.value as MirrorOperation;
		const targetRequired = operation !== 'new';
		const targetCandidates = candidates.filter(id => !edit.bodies.includes(id));
		const showTarget = targetRequired && targetCandidates.length > 0;
		this.mirrorTargetRow.hidden = !showTarget;
		const preferredTarget = edit.target != null && targetCandidates.includes(edit.target)
			? edit.target : targetCandidates[0];
		if (showTarget) {
			this.workspace.bodyOptions(this.mirrorTarget, targetCandidates, preferredTarget, 'Choose a target');
		}
		const target = showTarget && this.mirrorTarget.value ? Number(this.mirrorTarget.value) : null;
		const canPreview = ready && !missingBody && !missingPlane && edit.bodies.length > 0 && plane !== undefined && (!showTarget || target !== null);

		this.syncPreview(canPreview ? {
			kind: 'mirror',
			id: edit.feature?.id ?? this.workspace.newId(),
			bodies: edit.bodies,
			plane,
			operation,
			...(target !== null ? { target } : {}),
		} : undefined);

		this.mirrorPickObjects.textContent = edit.bodies.length === 1
			? this.workspace.bodyName(edit.bodies[0])
			: edit.bodies.length > 1 ? `${edit.bodies.length} selected` : 'Select bodies';
		this.mirrorPickObjects.title = edit.bodies.map(id => this.workspace.bodyName(id)).join(', ');
		this.mirrorPickObjects.classList.toggle('empty', !edit.bodies.length);
		this.mirrorPickObjects.setAttribute('aria-pressed', String(!edit.pickingPlane));
		this.mirrorClearObjects.hidden = !edit.bodies.length;

		this.mirrorPickPlane.textContent = plane?.kind === 'face' ? 'Planar face'
			: plane?.kind === 'datum' ? plane.axis : plane?.name ?? (plane ? 'Construction plane' : 'Select plane');
		this.mirrorPickPlane.classList.toggle('empty', !plane);
		this.mirrorPickPlane.setAttribute('aria-pressed', String(edit.pickingPlane));
		this.mirrorClearPlane.hidden = !plane;

		const error = missingBody ? 'A selected body is unavailable. Select bodies again.'
			: missingPlane ? this.missingMirrorPlane
			: this.mirrorPreview?.failure;
		const message = error
			?? (this.mirrorPreview && this.mirrorPreview.ready === undefined ? 'Calculating preview…' : '');
		this.mirrorStatus.textContent = message;
		this.mirrorStatus.hidden = !message;
		this.mirrorStatus.toggleAttribute('data-error', Boolean(error));

		if (error) this.workspace.show(error, true);
		else if (ready && edit.pickingPlane) this.workspace.show('Select a planar face, origin plane, or construction plane.');
		else if (ready && !edit.bodies.length) this.workspace.show('Select bodies to mirror in the viewport or tree.');
		else if (ready && !plane) this.workspace.show('Select a mirror plane.');
		else if (ready && this.mirrorPreview?.ready) this.workspace.show('Apply Mirror to keep the preview.');

		this.mirrorButton.disabled = !canPreview || this.mirrorPreview?.ready !== true;
		this.mirrorButton.textContent = edit.feature ? 'Update' : 'Mirror';
	}

	applyMirror(): void {
		const edit = this.mirrorEdit;
		const preview = this.mirrorPreview;
		if (this.workspace.tool !== 'mirror' || this.workspace.documents.isOpening || !edit || !preview?.ready || this.mirrorButton.disabled) return;
		const previous = edit.feature;
		const updated: MirrorFeature = { ...preview.step, name: previous?.name, suppressed: previous?.suppressed };
		const changed = !previous || JSON.stringify(mirrorStep(previous)) !== JSON.stringify(preview.step);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('mirror');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}

	workerFailed(): void {
		this.inFlight = false;
	}
}
