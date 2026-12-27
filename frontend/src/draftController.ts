import { setBlocked, waitFor } from './blocked';
import { datumFrame, draftStep, sameFace } from './modelInputs';
import type { BodyPick, DraftFrame, DraftNeutralPlane, DraftStep, FaceKey, ModelResult } from './modelProtocol';
import { validDraftAngle } from './modelProtocol';
import type { DraftFeature, Feature } from './project';
import { type SketchPickTarget } from './viewport';
import { button, input, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion' | 'documents'
	| 'fieldNumber' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker'
	| 'newId' | 'previewHold' | 'primaryScenePick' | 'profileRequestSeq' | 'profileSelection' | 'nextRequest'
	| 'resolveFacePicks' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedFaceRefs'
	| 'selectedFeatureId' | 'show' | 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

export class DraftController {
	readonly draftTool = button('draft-tool');
	readonly draftSettings = element<HTMLFormElement>('draft-settings');
	private readonly draftPickFaces = button('draft-pick-faces');
	private readonly draftPickPlane = button('draft-pick-plane');
	private readonly draftClearFaces = button('draft-clear-faces');
	private readonly draftClearPlane = button('draft-clear-plane');
	private readonly draftTangentChain = input('draft-tangent-chain');
	private readonly draftAngle = input('draft-angle');
	readonly draftButton = button('draft');
	readonly missingDraftFace = 'A draft face or neutral plane is missing or ambiguous. Select it again.';
	draftEdit: {
		feature?: DraftFeature;
		target?: number;
		faces: FaceKey[];
		neutral?: DraftNeutralPlane;
		pickingPlane: boolean;
	} | undefined;
	private draftSelectionKey = '';
	private draftFrame: DraftFrame | undefined;
	private draftTangentFaces: number[] | undefined;
	private draftWanted: { request: number; key: string; failure?: string; step: DraftStep } | undefined;
	private draftReady: DraftStep | undefined;
	private draftPreviewInFlight = false;
	private draftPreviewTimer: number | undefined;

	constructor(private readonly workspace: Workspace) {
		this.draftTool.onclick = () => this.beginDraft();
		button('cancel-draft').onclick = () => {
			this.workspace.tool = 'select';
			this.workspace.updateInspector();
		};
		this.draftPickFaces.onclick = () => {
			if (this.draftEdit) this.draftEdit.pickingPlane = false;
			this.workspace.updateInspector();
		};
		this.draftPickPlane.onclick = () => {
			if (this.draftEdit) this.draftEdit.pickingPlane = true;
			this.workspace.updateInspector();
		};
		this.draftClearFaces.onclick = () => {
			if (this.draftEdit) {
				this.draftEdit.target = undefined;
				this.draftEdit.faces = [];
				this.draftEdit.pickingPlane = false;
			}
			this.workspace.updateInspector();
		};
		this.draftClearPlane.onclick = () => {
			if (this.draftEdit) {
				this.draftEdit.neutral = undefined;
				this.draftEdit.pickingPlane = true;
			}
			this.workspace.updateInspector();
		};
		this.draftSettings.oninput = () => this.syncDraft();
		this.draftSettings.onsubmit = event => {
			event.preventDefault();
			this.applyDraft();
		};
	}

	beginDraft(feature?: DraftFeature): void {
		if (!this.workspace.modelTools.canOpen('draft', Boolean(feature)) || (this.workspace.tool === 'draft' && this.draftEdit?.feature === feature)) return;
		const preselected = feature ? [] : this.workspace.selectedFaceRefs(this.workspace.primaryScenePick()?.body);
		this.draftEdit = {
			feature,
			target: feature?.target ?? preselected[0]?.body,
			faces: feature ? [...feature.faces] : preselected.map(pick => pick.face),
			neutral: feature?.neutralPlane,
			pickingPlane: !feature && preselected.length > 0,
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'draft';
		this.draftSettings.reset();
		this.draftAngle.value = String(feature?.angle ?? 0);
		this.workspace.restoreFeatureExpressions(feature);
		this.draftTangentChain.checked = feature?.tangentChain ?? true;
		this.workspace.updateInspector();
	}

	private draftBaseReady(): boolean {
		return this.workspace.tool === 'draft' && !this.workspace.documents.isOpening && this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			&& this.workspace.modelBuild.rolledBackFeatureId === this.draftEdit?.feature?.id;
	}

	pickDraftFace(target: BodyPick): void {
		const edit = this.draftEdit;
		if (!edit || !this.draftBaseReady() || target.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === target.body)?.faceKeys[target.face];
		if (!face) return;
		if (edit.neutral?.kind === 'face' && edit.neutral.body === target.body && sameFace(edit.neutral.face, face)) {
			this.workspace.show('Choose a different face from the neutral plane.', true);
			return;
		}
		if (edit.target !== target.body) edit.faces = [];
		edit.target = target.body;
		edit.faces = edit.faces.some(other => sameFace(other, face))
			? edit.faces.filter(other => !sameFace(other, face)) : [...edit.faces, face];
		if (!edit.faces.length) edit.target = undefined;
		this.workspace.updateInspector();
	}

	pickDraftNeutral(target: SketchPickTarget): void {
		const edit = this.draftEdit;
		if (!edit || !this.draftBaseReady() || !edit.pickingPlane) return;
		let neutral: DraftNeutralPlane;
		if (target.kind === 'plane') {
			neutral = { kind: 'datum', axis: target.axis };
		} else if (target.kind === 'construction') {
			const item = this.workspace.constructionEntry(target.id);
			const geometry = item && this.workspace.constructionResolver().item(item.id)?.geometry;
			if (geometry?.kind !== 'plane') return;
			neutral = { kind: 'frame', plane: geometry.plane, name: item?.name };
		} else {
			const { body, face: index } = target.pick;
			const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
			const face = index === undefined ? undefined : summary?.faceKeys[index];
			if (!face) return;
			if (body === edit.target && edit.faces.some(ref => sameFace(ref, face))) {
				this.workspace.show('Choose a different face for the neutral plane.', true);
				return;
			}
			neutral = { kind: 'face', body, face };
		}
		edit.neutral = neutral;
		edit.pickingPlane = false;
		this.workspace.updateInspector();
	}

	private dispatchDraftPreview(): void {
		if (!this.draftWanted || this.draftPreviewInFlight || this.draftPreviewTimer !== undefined) return;
		const { request, step } = this.draftWanted;
		this.draftPreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'draft-preview', request, steps: this.workspace.modelBuild.builtSteps, step });
	}

	syncDraft(immediate = false): void {
		const edit = this.workspace.tool === 'draft' && !this.workspace.documents.isOpening ? this.draftEdit : undefined;
		if (!edit && !this.draftEdit) return;
		const target = edit?.target;
		const neutral = edit?.neutral;
		const refs = edit && target !== undefined ? edit.faces.map(face => ({ body: target, face })) : [];
		const ready = Boolean(edit && this.draftBaseReady());
		const missing = ready && (refs.some(ref => !this.workspace.hasFace(ref)) || (neutral?.kind === 'face' && !this.workspace.hasFace(neutral)));
		const tangentChain = this.draftTangentChain.checked;
		const angle = this.workspace.fieldNumber(this.draftAngle);
		const valid = validDraftAngle(angle);
		const available = ready && !missing && refs.length > 0 && neutral !== undefined;
		const selectionKey = available ? JSON.stringify([this.workspace.modelBuild.revision, target, edit?.faces, neutral, tangentChain]) : '';
		if (selectionKey !== this.draftSelectionKey) {
			this.draftSelectionKey = selectionKey;
			this.draftFrame = this.draftTangentFaces = undefined;
			if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('draft');
		}
		// Resolve the hinge at zero even when the angle field is empty or invalid.
		const previewAngle = valid ? angle : 0;
		const key = available ? JSON.stringify([selectionKey, previewAngle]) : undefined;
		if (key !== this.draftWanted?.key) {
			window.clearTimeout(this.draftPreviewTimer);
			this.draftPreviewTimer = undefined;
			this.draftWanted = this.draftReady = undefined;
			if (key && edit && target !== undefined && neutral) {
				const step: DraftStep = { kind: 'draft', id: edit.feature?.id ?? this.workspace.newId(), target,
					faces: edit.faces, neutralPlane: neutral, angle: previewAngle, tangentChain };
				this.draftWanted = { request: this.workspace.nextRequest(), key, step };
				if (immediate || angle === 0) this.dispatchDraftPreview();
				else this.draftPreviewTimer = window.setTimeout(() => {
					this.draftPreviewTimer = undefined;
					this.dispatchDraftPreview();
				}, 70);
				if (valid) this.workspace.show(angle === 0 ? 'Locating the draft hinge…' : 'Updating draft preview…');
			}
		} else if (immediate && this.draftPreviewTimer !== undefined) {
			window.clearTimeout(this.draftPreviewTimer);
			this.draftPreviewTimer = undefined;
			this.dispatchDraftPreview();
		}
		const highlighted = target !== undefined && this.draftTangentFaces
			? this.draftTangentFaces.map(face => ({ body: target, face })) : this.workspace.resolveFacePicks(refs);
		const neutralFace = neutral?.kind === 'face' ? this.workspace.resolveFacePicks([neutral])[0] : undefined;
		const neutralPlane = neutral?.kind === 'datum' ? datumFrame({ axis: neutral.axis, offset: 0 })
			: neutral?.kind === 'frame' ? neutral.plane : undefined;
		const gizmo = this.draftFrame && target !== undefined && this.workspace.visibility.bodies.group && !this.workspace.visibility.bodies.hidden.has(target)
			? { frame: this.draftFrame, angle: previewAngle } : undefined;
		this.workspace.view?.setDraftState(gizmo, highlighted, neutralFace, neutralPlane);

		if (!edit) {
			this.draftEdit = undefined;
			return;
		}
		if (missing) this.workspace.show(this.missingDraftFace, true);
		else if (ready && edit.pickingPlane) this.workspace.show('Select a planar face, origin plane, or construction plane.');
		else if (ready && !refs.length) this.workspace.show('Select faces to draft.');
		else if (ready && !neutral) this.workspace.show('Pick the neutral plane.');
		else if (ready && !valid) this.workspace.show('Enter an angle between −89.9° and 89.9°.', true);

		const tangentCount = (this.draftTangentFaces?.length ?? refs.length) - refs.length;
		this.draftPickFaces.textContent = refs.length ? `${refs.length} selected${tangentCount > 0 ? ` · ${tangentCount} tangent` : ''}` : 'Select in 3D';
		this.draftPickFaces.classList.toggle('empty', !refs.length);
		this.draftPickFaces.setAttribute('aria-pressed', String(!edit.pickingPlane));
		this.draftPickPlane.textContent = neutral?.kind === 'face' ? 'Planar face'
			: neutral?.kind === 'datum' ? neutral.axis : neutral?.name ?? (neutral ? 'Construction plane' : 'Select in 3D');
		this.draftPickPlane.classList.toggle('empty', !neutral);
		this.draftPickPlane.setAttribute('aria-pressed', String(edit.pickingPlane));
		this.draftClearFaces.hidden = !refs.length;
		this.draftClearPlane.hidden = !neutral;
		setBlocked(this.draftButton, this.draftReady ? undefined
			: !ready ? waitFor.model
			: missing ? this.missingDraftFace
			: !refs.length ? 'Select faces to draft.'
			: !neutral ? 'Select the neutral plane.'
			: !valid ? 'Enter an angle between −89.9° and 89.9°.'
			: !this.draftWanted ? waitFor.preview
			: this.draftWanted.failure ?? waitFor.preview);
	}

	handleDraftAngle(angle: number, commit: boolean): void {
		if (this.workspace.tool !== 'draft') return;
		this.draftAngle.value = String(angle);
		this.syncDraft(commit);
	}

	receiveDraftPreview(data: Extract<ModelResult, { type: 'draft-preview' }>): void {
		this.draftPreviewInFlight = false;
		if (this.draftWanted?.request !== data.request || this.workspace.tool !== 'draft' || this.workspace.documents.isOpening) {
			this.dispatchDraftPreview();
			return;
		}
		const { step } = this.draftWanted;
		const preview = data.preview;
		this.draftFrame = preview?.frame;
		this.draftTangentFaces = preview?.faces;
		this.draftReady = preview?.mesh ? step : undefined;
		this.workspace.view?.setFaceToolPreview('draft', preview?.mesh
			? [{ id: step.target, mesh: preview.mesh, faceMap: preview.faceMap }] : []);
		const failure = data.failure ?? preview?.failure ?? undefined;
		this.draftWanted.failure = failure;
		this.syncDraft();
		if (failure) this.workspace.show(failure, true);
		else if (validDraftAngle(this.workspace.fieldNumber(this.draftAngle)) && !this.draftEdit?.pickingPlane) {
			this.workspace.show(this.draftReady ? 'Select OK to keep the preview.' : 'Drag the angle gizmo or enter an angle.');
		}
	}

	applyDraft(): void {
		if (this.workspace.tool !== 'draft' || this.workspace.documents.isOpening || !this.draftReady) return;
		const step = this.draftReady;
		const previous = this.draftEdit?.feature;
		const updated: Feature = { ...step, name: previous?.name, suppressed: previous?.suppressed };
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous || JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
			|| JSON.stringify(draftStep(previous)) !== JSON.stringify(step);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('faceTool');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}

	workerFailed(): void {
		this.draftPreviewInFlight = false;
	}
}
