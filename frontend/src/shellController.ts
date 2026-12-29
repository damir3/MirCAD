import { setBlocked, waitFor } from './blocked';
import { shellStep } from './modelInputs';
import type { BodyPick, FaceKey, ModelResult, ShellDirection, ShellPreviewBody, ShellSide, ShellStep } from './modelProtocol';
import { sameFace, defaultShellThickness, maxShellThickness, validShellThickness } from './modelProtocol';
import type { Feature, ShellFeature } from './project';
import { type PullGizmoState } from './viewport';
import { button, input, segmented, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'isSurface' | 'bodyName' | 'checkpoint' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber' | 'hasFace'
	| 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'previewHold'
	| 'primaryScenePick' | 'profileRequestSeq' | 'profileSelection' | 'nextRequest' | 'resolveFacePicks'
	| 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedFaceRefs' | 'selectedFeatureId'
	| 'show' | 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

export class ShellController {
	readonly shellTool = button('shell-tool');
	readonly shellSettings = element<HTMLFormElement>('shell-settings');
	private readonly shellDirection = segmented<ShellDirection>('shell-direction');
	private readonly shellInside = input('shell-inside-thickness');
	private readonly shellOutside = input('shell-outside-thickness');
	private readonly shellInsideRow = element('shell-inside-row');
	private readonly shellOutsideRow = element('shell-outside-row');
	private readonly shellTangentChain = input('shell-tangent-chain');
	readonly shellButton = button('shell');
	private readonly shellTargetStatus = element('shell-target-status');
	private readonly clearShellTarget = button('shell-clear-target');
	readonly missingShellFace = 'The shell face is missing or ambiguous. Select a face again.';
	shellFeature: ShellFeature | undefined;
	shellTarget: number | undefined;
	shellFaces: FaceKey[] = [];
	private shellSelectionKey = '';
	private shellWanted: { request: number; key: string; failure?: string; step: ShellStep } | undefined;
	private shellReady: ShellStep | undefined;
	private shellPreview: { step: ShellStep; preview: ShellPreviewBody } | undefined;
	private shellPreviewInFlight = false;
	private shellPreviewTimer: number | undefined;

	constructor(private readonly workspace: Workspace) {
		this.shellTool.onclick = () => this.beginShell();
		button('cancel-shell').onclick = () => {
			this.workspace.tool = 'select';
			this.workspace.updateInspector();
		};
		this.clearShellTarget.onclick = () => {
			this.shellTarget = undefined;
			this.shellFaces = [];
			this.workspace.updateInspector();
		};
		this.shellDirection.onchange = () => this.syncShell();
		this.shellSettings.oninput = () => this.syncShell();
		this.shellSettings.onsubmit = event => {
			event.preventDefault();
			this.applyShell();
		};
	}

	beginShell(feature?: ShellFeature): void {
		if (!this.workspace.modelTools.canOpen('shell', Boolean(feature)) || (this.workspace.tool === 'shell' && this.shellFeature === feature)) return;
		const picked = this.workspace.primaryScenePick()?.body;
		this.shellTarget = feature?.target ?? (picked !== undefined && !this.workspace.isSurface(picked) ? picked : undefined);
		this.shellFaces = feature ? [...feature.faces] : this.workspace.selectedFaceRefs(this.shellTarget).map(pick => pick.face);
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'shell';
		this.shellFeature = feature;
		this.shellSettings.reset();
		this.shellDirection.value = feature?.direction ?? 'inside';
		this.shellInside.value = String(feature?.insideThickness ?? defaultShellThickness);
		this.shellOutside.value = String(feature?.outsideThickness ?? defaultShellThickness);
		this.workspace.restoreFeatureExpressions(feature);
		this.shellTangentChain.checked = feature?.tangentChain ?? true;
		this.workspace.updateInspector();
	}

	pickShellFace(target: BodyPick): void {
		if (this.workspace.documents.isOpening || this.workspace.tool !== 'shell' || this.workspace.modelBuild.filletBaseRevision !== this.workspace.modelBuild.revision || this.workspace.modelBuild.rolledBackFeatureId !== this.shellFeature?.id
			|| target.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === target.body)?.faceKeys[target.face];
		if (!face) return;
		if (this.shellTarget !== target.body) this.shellFaces = [];
		this.shellTarget = target.body;
		this.shellFaces = this.shellFaces.some(other => sameFace(other, face))
			? this.shellFaces.filter(other => !sameFace(other, face)) : [...this.shellFaces, face];
		if (!this.shellFaces.length) this.shellTarget = undefined;
		this.workspace.updateInspector();
	}

	private dispatchShellPreview(): void {
		if (!this.shellWanted || this.shellPreviewInFlight || this.shellPreviewTimer !== undefined) return;
		const { request, step } = this.shellWanted;
		this.shellPreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'shell-preview', request, steps: this.workspace.modelBuild.builtSteps, step });
	}

	syncShell(immediate = false): void {
		const active = this.workspace.tool === 'shell' && !this.workspace.documents.isOpening;
		const ready = active && this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision && this.workspace.modelBuild.rolledBackFeatureId === this.shellFeature?.id;
		const direction = this.shellDirection.value as ShellDirection;
		const useInside = direction !== 'outside';
		const useOutside = direction !== 'inside';
		const thickness = (field: HTMLInputElement, used: boolean) => {
			const value = this.workspace.fieldNumber(field);
			return used || validShellThickness(value) ? value : defaultShellThickness;
		};
		const insideThickness = thickness(this.shellInside, useInside);
		const outsideThickness = thickness(this.shellOutside, useOutside);
		const valid = validShellThickness(insideThickness) && validShellThickness(outsideThickness)
			&& (direction !== 'both' || insideThickness + outsideThickness <= maxShellThickness);
		const target = this.shellTarget;
		const tangentChain = this.shellTangentChain.checked;
		const refs = target === undefined ? [] : this.shellFaces.map(face => ({ body: target, face }));
		const available = target !== undefined && this.workspace.modelBuild.bodies.some(body => body.id === target);
		const usable = ready && available && refs.every(this.workspace.hasFace);
		const selectionKey = usable ? JSON.stringify([this.workspace.modelBuild.revision, target, this.shellFaces, direction, tangentChain]) : '';
		if (selectionKey !== this.shellSelectionKey) {
			this.shellSelectionKey = selectionKey;
			this.shellPreview = undefined;
			if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('shell');
		}
		const key = usable && valid ? JSON.stringify([selectionKey, insideThickness, outsideThickness]) : undefined;
		if (key !== this.shellWanted?.key) {
			window.clearTimeout(this.shellPreviewTimer);
			this.shellPreviewTimer = undefined;
			this.shellWanted = this.shellReady = undefined;
			if (key && target !== undefined) {
				const step: ShellStep = { kind: 'shell', id: this.shellFeature?.id ?? this.workspace.newId(), target, faces: this.shellFaces,
					direction, insideThickness, outsideThickness, tangentChain };
				this.shellWanted = { request: this.workspace.nextRequest(), key, step };
				this.workspace.show('Updating shell preview…');
				if (immediate) this.dispatchShellPreview();
				else this.shellPreviewTimer = window.setTimeout(() => {
					this.shellPreviewTimer = undefined;
					this.dispatchShellPreview();
				}, 70);
			}
		} else if (immediate && this.shellPreviewTimer !== undefined) {
			window.clearTimeout(this.shellPreviewTimer);
			this.shellPreviewTimer = undefined;
			this.dispatchShellPreview();
		}

		const gizmos: Partial<Record<ShellSide, PullGizmoState>> = {};
		if (this.shellPreview && this.workspace.visibility.bodies.group && !this.workspace.visibility.bodies.hidden.has(this.shellPreview.step.target)) {
			const { step, preview } = this.shellPreview;
			if (useInside && preview.frame.inside) gizmos.inside = {
				frame: preview.frame.inside, frameDistance: step.insideThickness,
				distance: validShellThickness(insideThickness) ? insideThickness : step.insideThickness,
			};
			if (useOutside && preview.frame.outside) gizmos.outside = {
				frame: preview.frame.outside, frameDistance: step.outsideThickness,
				distance: validShellThickness(outsideThickness) ? outsideThickness : step.outsideThickness,
			};
		}
		this.workspace.view?.setShellGizmos(gizmos);
		const lastPreview = this.shellPreview;
		const highlights = lastPreview
			? lastPreview.preview.openedFaces.map(face => ({ body: lastPreview.step.target, face }))
			: this.workspace.resolveFacePicks(refs);
		this.workspace.view?.setFaceToolSelection('shell', active ? highlights : []);

		if (!active) {
			this.shellFeature = undefined;
			this.shellTarget = undefined;
			this.shellFaces = [];
			return;
		}
		if (ready && target === undefined) this.workspace.show('Select faces in 3D or a body in the tree.');
		else if (ready && target !== undefined && !available) this.workspace.show(`Target ${this.workspace.bodyName(target)} is unavailable.`, true);
		else if (ready && !usable) this.workspace.show(this.missingShellFace, true);
		else if (usable && !valid) this.workspace.show('Enter valid shell thicknesses.', true);

		this.shellInsideRow.hidden = !useInside;
		this.shellOutsideRow.hidden = !useOutside;
		this.shellInside.disabled = !useInside;
		this.shellOutside.disabled = !useOutside;
		setBlocked(this.shellButton, this.shellReady ? undefined
			: !ready ? waitFor.model
			: target === undefined ? 'Select faces in 3D or a body in the tree.'
			: !available ? `Target ${this.workspace.bodyName(target)} is unavailable.`
			: !usable ? this.missingShellFace
			: !this.shellWanted ? 'Enter valid shell thicknesses.'
			: this.shellWanted.failure ?? waitFor.preview);
		const tangentCount = (this.shellPreview?.preview.openedFaces.length ?? refs.length) - refs.length;
		this.shellTargetStatus.textContent = target === undefined ? 'Select in 3D or tree'
			: !refs.length ? this.workspace.bodyName(target)
				: `${refs.length} selected${tangentCount > 0 ? ` · ${tangentCount} tangent` : ''}`;
		this.shellTargetStatus.classList.toggle('empty', target === undefined);
		this.clearShellTarget.hidden = target === undefined;
	}

	handleShellChange(side: ShellSide, thickness: number, commit: boolean): void {
		if (this.workspace.tool !== 'shell') return;
		const field = side === 'inside' ? this.shellInside : this.shellOutside;
		field.value = String(thickness);
		this.syncShell(commit);
	}

	receiveShellPreview(data: Extract<ModelResult, { type: 'shell-preview' }>): void {
		this.shellPreviewInFlight = false;
		if (this.shellWanted?.request !== data.request || this.workspace.tool !== 'shell' || this.workspace.documents.isOpening) {
			this.dispatchShellPreview();
			return;
		}
		const preview = data.body;
		this.shellWanted.failure = data.failure;
		if (preview) {
			this.shellReady = this.shellWanted.step;
			this.shellPreview = { step: this.shellReady, preview };
			this.workspace.view?.setFaceToolPreview('shell', [preview]);
		}
		this.syncShell();
		this.workspace.show(data.failure ?? 'Select OK to keep the preview.', Boolean(data.failure));
	}

	applyShell(): void {
		if (this.workspace.tool !== 'shell' || this.workspace.documents.isOpening || !this.shellReady) return;
		const step = this.shellReady;
		const previous = this.shellFeature;
		const updated: Feature = { ...step, name: previous?.name, suppressed: previous?.suppressed };
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous || JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
			|| JSON.stringify(shellStep(previous)) !== JSON.stringify(step);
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
		this.shellPreviewInFlight = false;
	}
}
