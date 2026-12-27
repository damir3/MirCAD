import { setBlocked, waitFor } from './blocked';
import { removeStep } from './modelInputs';
import type { BodyPick, RemovePick } from './modelProtocol';
import { sameRemovePick } from './modelProtocol';
import type { RemoveFeature } from './project';
import { button, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'isSurface' | 'checkpoint' | 'currentId' | 'currentUnion' | 'documents' | 'history' | 'insertFeature' | 'modelBuild' | 'modelTools'
	| 'modelWorker' | 'newId' | 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks' | 'sceneSelection'
	| 'selectedEdges' | 'selectedFaceRefs' | 'selectedFeatureId' | 'show' | 'sketchSession' | 'tool' | 'updateInspector'
>;

export class RemoveController {
	readonly removeTool = button('remove-tool');
	readonly removeSettings = element<HTMLFormElement>('remove-settings');
	private readonly removeSelection = element('remove-selection');
	private readonly removeClearSelection = button('remove-clear-selection');
	private readonly removeStatus = element('remove-status');
	readonly removeApply = button('remove-apply');
	readonly removeCancel = button('remove-cancel');
	removeEdit: { feature?: RemoveFeature; selection: RemovePick[]; applying: boolean } | undefined;

	constructor(private readonly workspace: Workspace) {
		this.removeTool.onclick = () => this.beginRemove();
		this.removeCancel.onclick = () => {
			this.workspace.tool = 'select';
			this.workspace.updateInspector();
		};
		this.removeClearSelection.onclick = () => {
			if (!this.removeEdit) return;
			this.removeEdit.selection = [];
			this.workspace.updateInspector();
		};
		this.removeSettings.onsubmit = event => {
			event.preventDefault();
			void this.applyRemove();
		};
	}

	beginRemove(feature?: RemoveFeature): void {
		if (!this.workspace.modelTools.canOpen('remove', Boolean(feature)) || (this.removeEdit && this.removeEdit.feature === feature)) return;
		const wholeBodies = new Set(this.workspace.sceneSelection.filter(pick => pick.face === undefined || this.workspace.isSurface(pick.body)).map(pick => pick.body));
		const selection: RemovePick[] = feature ? [...feature.selection] : [
			...[...wholeBodies].map((body): RemovePick => ({ kind: 'body', body })),
			...this.workspace.selectedFaceRefs().filter(pick => !wholeBodies.has(pick.body)).map((pick): RemovePick => ({ kind: 'face', ...pick })),
		];
		this.removeEdit = { feature, selection, applying: false };
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.selectedEdges = [];
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'remove';
		this.workspace.updateInspector();
	}

	private removeBaseReady(edit: NonNullable<typeof this.removeEdit>): boolean {
		return !this.workspace.documents.isOpening && this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision && this.workspace.modelBuild.preparedSequence === this.workspace.modelBuild.buildSequence
			&& this.workspace.modelBuild.rolledBackFeatureId === edit.feature?.id;
	}

	pickRemove(pick: BodyPick): void {
		const edit = this.removeEdit;
		if (!edit || edit.applying || !this.removeBaseReady(edit)) return;
		const body = this.workspace.modelBuild.bodies.find(body => body.id === pick.body);
		if (!body) return;
		// A click on a surface takes all of it: Remove heals over the faces of solids only.
		const wanted = body.kind === 'surface' ? undefined : pick.face;
		const face = wanted === undefined ? undefined : body.faceKeys[wanted];
		if (wanted !== undefined && !face) return;
		const target: RemovePick = face ? { kind: 'face', body: body.id, face } : { kind: 'body', body: body.id };
		const alreadySelected = edit.selection.some(other => sameRemovePick(other, target));
		edit.selection = alreadySelected ? edit.selection.filter(other => !sameRemovePick(other, target))
			: [...edit.selection.filter(other => other.body !== target.body || other.kind === target.kind), target];
		this.workspace.updateInspector();
	}

	removeSelectionLabel(selection: readonly RemovePick[]): string {
		const bodyCount = selection.filter(pick => pick.kind === 'body').length;
		const faceCount = selection.length - bodyCount;
		return [bodyCount ? `${bodyCount} ${bodyCount === 1 ? 'body' : 'bodies'}` : '',
			faceCount ? `${faceCount} ${faceCount === 1 ? 'face' : 'faces'}` : ''].filter(Boolean).join(', ');
	}

	syncRemove(edit: NonNullable<typeof this.removeEdit>): BodyPick[] {
		const ready = this.removeBaseReady(edit);
		const picks: BodyPick[] = ready ? edit.selection.flatMap((pick): BodyPick[] => pick.kind === 'face'
			? this.workspace.resolveFacePicks([pick]) : this.workspace.modelBuild.bodies.some(body => body.id === pick.body) ? [{ body: pick.body }] : []) : [];
		const missing = ready && picks.length !== edit.selection.length;
		this.removeSelection.textContent = missing ? 'Selection unavailable' : this.removeSelectionLabel(edit.selection) || 'Select faces or bodies';
		this.removeSelection.classList.toggle('empty', !edit.selection.length);
		this.removeClearSelection.hidden = !edit.selection.length;
		const checking = edit.applying ? 'Wait until the selection is checked.' : undefined;
		setBlocked(this.removeClearSelection, checking, 'Clear selection');
		setBlocked(this.removeApply, checking ?? (!ready ? waitFor.model
			: missing ? 'The selection is unavailable. Select the faces or bodies again.'
			: !picks.length ? 'Select faces or bodies to remove.' : undefined));
		this.removeStatus.hidden = !edit.applying;
		return picks;
	}

	async applyRemove(): Promise<void> {
		const edit = this.removeEdit;
		if (this.workspace.tool !== 'remove' || !edit || this.removeApply.disabled || !this.removeBaseReady(edit)) return;
		const previous = edit.feature;
		const updated: RemoveFeature = {
			kind: 'remove', id: previous?.id ?? this.workspace.newId(), selection: edit.selection,
			name: previous?.name, suppressed: previous?.suppressed,
		};
		const step = removeStep(updated);
		const changed = !previous || JSON.stringify(previous.selection) !== JSON.stringify(updated.selection);
		if (changed) {
			const sequence = this.workspace.modelBuild.buildSequence;
			edit.applying = true;
			this.workspace.updateInspector();
			try {
				await this.workspace.modelWorker.bodyIds([...this.workspace.modelBuild.builtSteps, step]);
			} catch (error) {
				if (edit === this.removeEdit && sequence === this.workspace.modelBuild.buildSequence) this.workspace.show(error instanceof Error ? error.message : String(error), true);
				return;
			} finally {
				edit.applying = false;
				if (edit === this.removeEdit) this.workspace.updateInspector();
			}
			if (edit !== this.removeEdit || sequence !== this.workspace.modelBuild.buildSequence || !this.removeBaseReady(edit)) return;
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(updated);
	}
}
