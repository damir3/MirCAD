import { setBlocked, waitFor } from './blocked';
import type { BodyPick, FacePick, ModelResult, PullFrame } from './modelProtocol';
import { sameFacePick, validPullDistance } from './modelProtocol';
import type { PullFeature } from './project';
import { button, input, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'clearPreviewHold' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber' | 'hasFace'
	| 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'nextRequest' | 'resolveFacePicks' | 'restoreFeatureExpressions'
	| 'saveFeatureExpressions' | 'sceneSelection' | 'selectedFaceRefs' | 'selectedFeatureId' | 'show' | 'sketchSession'
	| 'tool' | 'updateInspector' | 'view'
>;

export class PullController {
	readonly pullTool = button('pull-tool');
	readonly pullSettings = element<HTMLFormElement>('pull-settings');
	private readonly pullDistance = input('pull-distance');
	readonly pullButton = button('pull');
	private readonly pullFaceStatus = element('pull-face-status');
	private readonly clearPullFaces = button('pull-clear-faces');
	readonly missingPullFace = 'The pull face is missing or ambiguous. Select a face again.';
	pullFeature: PullFeature | undefined;
	private pullFaces: FacePick[] = [];
	private pullPreviewWanted: { request: number; key: string; failure?: string; feature: PullFeature } | undefined;
	private pullPreviewTimer: number | undefined;
	private pullPreviewInFlight = false;
	private pullPreviewReady: PullFeature | undefined;
	private pullFrame: PullFrame | undefined;
	private pullFrameKey = '';
	private pullFrameRequest = 0;

	constructor(private readonly workspace: Workspace) {
		this.pullTool.onclick = () => this.beginPull();
		button('cancel-pull').onclick = () => {
			this.workspace.tool = 'select';
			this.pullFeature = undefined;
			this.pullFaces = [];
			this.workspace.updateInspector();
		};
		this.clearPullFaces.onclick = () => {
			this.pullFaces = [];
			this.workspace.updateInspector(false);
		};
		this.pullSettings.oninput = () => this.syncPull();
		this.pullSettings.onsubmit = event => {
			event.preventDefault();
			this.applyPull();
		};
	}

	handlePullChange(distance: number, commit: boolean): void {
		if (this.workspace.tool !== 'pull' || !this.pullFaces.length) return;
		this.pullDistance.value = String(distance);
		this.syncPull(commit);
	}

	beginPull(feature?: PullFeature): void {
		if (!this.workspace.modelTools.canOpen('pull', Boolean(feature)) || (this.workspace.tool === 'pull' && this.pullFeature === feature)) return;
		const preselected = feature ? [] : this.workspace.selectedFaceRefs();
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'pull';
		this.workspace.clearPreviewHold(false);
		this.pullFeature = feature;
		this.pullFaces = [...(feature?.faces ?? preselected)];
		this.pullSettings.reset();
		this.pullDistance.value = String(feature?.distance ?? 0);
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.show(this.pullFaces.length ? 'Set the pull distance, drag the 3D arrow, or select more faces.' : 'Select faces to pull.');
		this.workspace.updateInspector();
	}

	pickPullFace(target: BodyPick): void {
		if (this.workspace.documents.isOpening || this.workspace.tool !== 'pull' || this.workspace.modelBuild.filletBaseRevision !== this.workspace.modelBuild.revision || target.face === undefined) return;
		const body = this.workspace.modelBuild.bodies.find(entry => entry.id === target.body);
		const key = body?.faceKeys[target.face];
		if (!key) return;
		const facePick: FacePick = { body: target.body, face: key };
		const existing = this.pullFaces.findIndex(item => sameFacePick(item, facePick));
		this.pullFaces = existing >= 0
			? this.pullFaces.filter((_, index) => index !== existing)
			: [...this.pullFaces, facePick];
		this.workspace.updateInspector(false);
	}

	private dispatchPullPreview(): void {
		if (!this.pullPreviewWanted || this.pullPreviewInFlight || this.pullPreviewTimer !== undefined) return;
		const { request, feature } = this.pullPreviewWanted;
		this.pullPreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'pull-preview', request, steps: this.workspace.modelBuild.builtSteps, step: feature });
	}

	syncPull(immediatePreview = false): void {
		const active = this.workspace.tool === 'pull' && !this.workspace.documents.isOpening;
		const count = this.pullFaces.length;
		const distance = this.workspace.fieldNumber(this.pullDistance);
		const ready = active && this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision && this.workspace.modelBuild.rolledBackFeatureId === this.pullFeature?.id;
		const usable = ready && count > 0 && this.pullFaces.every(this.workspace.hasFace);

		this.workspace.view?.setFaceToolSelection('pull', active ? this.workspace.resolveFacePicks(this.pullFaces) : []);

		const nextFrameKey = usable ? JSON.stringify([this.workspace.modelBuild.revision, this.pullFeature?.id, this.pullFaces]) : '';
		if (nextFrameKey !== this.pullFrameKey) {
			this.pullFrameKey = nextFrameKey;
			this.pullFrame = undefined;
			if (nextFrameKey) {
				const request = this.workspace.nextRequest();
				this.pullFrameRequest = request;
				this.workspace.modelWorker.send({ type: 'pull-frame', request, steps: this.workspace.modelBuild.builtSteps, faces: this.pullFaces });
			}
		}
		this.workspace.view?.setPullGizmo(usable && this.pullFrame ? { frame: this.pullFrame, distance: Number.isFinite(distance) ? distance : 0 } : undefined);

		const key = usable && validPullDistance(distance)
			? JSON.stringify([this.workspace.modelBuild.revision, this.pullFeature?.id, distance, this.pullFaces]) : undefined;

		if (key !== this.pullPreviewWanted?.key) {
			window.clearTimeout(this.pullPreviewTimer);
			this.pullPreviewTimer = undefined;
			this.pullPreviewWanted = this.pullPreviewReady = undefined;
			if (key === undefined) {
				if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('pull');
				if (usable) this.workspace.show(distance === 0 ? 'Drag the 3D arrow or enter a pull distance.' : 'Enter a valid pull distance.', distance !== 0);
				else if (ready) this.workspace.show(this.pullFaces.length ? this.missingPullFace : 'Select faces to pull.', Boolean(this.pullFaces.length));
			} else {
				const feature: PullFeature = {
					kind: 'pull', id: this.pullFeature?.id ?? this.workspace.newId(),
					name: this.pullFeature?.name, suppressed: this.pullFeature?.suppressed,
					faces: this.pullFaces, distance,
				};
				this.pullPreviewWanted = { request: this.workspace.nextRequest(), key, feature };
				if (immediatePreview && !this.pullPreviewInFlight) {
					this.dispatchPullPreview();
				} else {
					this.pullPreviewTimer = window.setTimeout(() => {
						this.pullPreviewTimer = undefined;
						this.dispatchPullPreview();
					}, 50);
				}
				this.workspace.show('Updating pull preview…');
			}
		} else if (immediatePreview && this.pullPreviewWanted && !this.pullPreviewInFlight && this.pullPreviewTimer !== undefined) {
			window.clearTimeout(this.pullPreviewTimer);
			this.pullPreviewTimer = undefined;
			this.dispatchPullPreview();
		}
		if (!active) {
			this.pullFeature = undefined;
			if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('pull');
			return;
		}
		setBlocked(this.pullButton, this.pullPreviewReady ? undefined
			: !ready ? waitFor.model
			: !count ? 'Select faces to pull.'
			: !usable ? this.missingPullFace
			: !this.pullPreviewWanted ? (distance === 0 ? 'Drag the 3D arrow or enter a pull distance.' : 'Enter a valid pull distance.')
			: this.pullPreviewWanted.failure ?? waitFor.preview);
		this.pullFaceStatus.textContent = !count ? 'Select in 3D'
			: ready && !usable ? 'Face unavailable'
				: `${count} selected`;
		this.pullFaceStatus.classList.toggle('empty', !count);
		this.clearPullFaces.hidden = !count;
	}

	receivePullFrame(data: Extract<ModelResult, { type: 'pull-frame' }>): void {
		if (data.request !== this.pullFrameRequest || this.workspace.tool !== 'pull' || this.workspace.documents.isOpening) return;
		this.pullFrame = data.frame ?? undefined;
		this.syncPull();
	}

	receivePullPreview(data: Extract<ModelResult, { type: 'pull-preview' }>): void {
		this.pullPreviewInFlight = false;
		if (this.pullPreviewWanted?.request !== data.request || this.workspace.tool !== 'pull' || this.workspace.documents.isOpening) {
			this.dispatchPullPreview();
			return;
		}
		this.pullPreviewWanted.failure = data.failure;
		this.pullPreviewReady = data.bodies ? this.pullPreviewWanted.feature : undefined;
		this.workspace.view?.setFaceToolPreview('pull', data.bodies);
		this.syncPull();
		this.workspace.show(data.failure ?? 'Select OK to keep the preview.', Boolean(data.failure));
	}

	applyPull(): void {
		const preview = this.pullPreviewReady;
		if (this.workspace.tool !== 'pull' || this.workspace.documents.isOpening || this.pullButton.disabled || !preview) return;
		const updated = { ...preview };
		const previous = this.pullFeature;
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(previous) !== JSON.stringify(updated);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('faceTool');
		this.workspace.tool = 'select';
		this.pullFaces = [];
		this.pullFeature = undefined;
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}
}
