import { setBlocked, waitFor } from './blocked';
import { CuttingTools, isEndlessTool } from './cuttingTool';
import { button, element, input } from './dom';
import { trimStep } from './modelInputs';
import { splitBodyId } from './modelProtocol';
import type { BodyPick, ModelResult, RegionPick, TrimStep } from './modelProtocol';
import type { SplitBodyFeatureTool, TrimFeature } from './project';
import type { SplitToolPickTarget, ViewportPickMode } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyMaterials' | 'bodyName' | 'checkpoint' | 'chooseSketch' | 'constructionEntry' | 'constructionResolver' | 'currentId'
	| 'currentUnion' | 'documents' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'isSurface' | 'modelBuild'
	| 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection'
	| 'resolveFacePicks' | 'sceneSelection' | 'selectedEdges' | 'selectedFeatureId' | 'show' | 'sketchPlaneFrame'
	| 'sketchProjection' | 'sketchSession' | 'tool' | 'updateInspector' | 'view'
>;

/** What an earlier change took away from under a saved Trim. */
export const missingTrimInput = 'The trim tool or a piece to remove is missing. Edit the operation and select it again.';

type Picking = 'tool' | 'target' | 'pieces';

interface TrimEdit {
	/** The saved operation, unless a new one is made. */
	feature?: TrimFeature;
	tool?: SplitBodyFeatureTool;
	target?: number;
	extendTool: boolean;
	picking: Picking;
	/** The pieces to remove. */
	remove: RegionPick[];
	/** Pieces chosen before that are not among those there are now. */
	lost: boolean;
}

interface TrimPreview {
	key: string;
	request: number;
	/** The pieces to remove when it was asked for. */
	asked: readonly RegionPick[];
	/** The pieces the tool cuts, once they are known. Those that are removed are the ones in the choice themselves. */
	pieces?: { id: number; pick: RegionPick }[];
	failure?: string;
}

const pickModes: Record<Picking, ViewportPickMode> = { tool: 'splitTool', target: 'splitBody', pieces: 'trimPiece' };

/** Trim: a tool cuts a surface into pieces, and a click on a piece takes it away. */
export class TrimToolController {
	readonly toolButton = button('trim-tool');
	readonly form = element<HTMLFormElement>('trim-settings');
	private readonly ok = button('trim-ok');
	private readonly status = element('trim-status');
	private readonly slots: Record<Picking, { pick: HTMLButtonElement; clear: HTMLButtonElement }> = {
		tool: { pick: button('trim-pick-tool'), clear: button('trim-clear-tool') },
		target: { pick: button('trim-pick-target'), clear: button('trim-clear-target') },
		pieces: { pick: button('trim-pick-pieces'), clear: button('trim-clear-pieces') },
	};
	private readonly extendRow = element('trim-extend-row');
	private readonly extend = input('trim-extend');
	private readonly tools: CuttingTools;
	private edit: TrimEdit | undefined;
	private preview: TrimPreview | undefined;
	/** The request the kernel is at work on. */
	private inFlight: number | undefined;

	constructor(private readonly workspace: Workspace) {
		this.tools = new CuttingTools(workspace);
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => workspace.chooseSketch(workspace.currentId);
		for (const picking of ['tool', 'target', 'pieces'] as const) {
			this.slots[picking].pick.onclick = () => this.change(edit => { edit.picking = picking; });
			this.slots[picking].clear.onclick = () => this.change(edit => {
				if (picking !== 'pieces') edit[picking] = undefined;
				edit.remove = [];
				edit.lost = false;
				edit.picking = picking;
			});
		}
		this.extend.onchange = () => this.change(edit => { edit.extendTool = this.extend.checked; });
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	/** The saved operation being edited. */
	get feature(): TrimFeature | undefined {
		return this.edit?.feature;
	}

	get pickMode(): ViewportPickMode {
		return pickModes[this.edit?.picking ?? 'tool'];
	}

	private change(update: (edit: TrimEdit) => void): void {
		if (!this.edit) return;
		update(this.edit);
		this.workspace.updateInspector(false);
	}

	begin(feature?: TrimFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('trim', Boolean(feature)) || (workspace.tool === 'trim' && this.edit?.feature === feature)) return;
		const chosen = !feature && workspace.tool === 'select' ? workspace.sceneSelection : [];
		this.edit = {
			feature, tool: feature?.tool, target: feature?.target, extendTool: feature?.extendTool ?? true,
			picking: feature ? 'pieces' : 'tool', remove: feature ? [...feature.remove] : [], lost: false,
		};
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedEdges = [];
		workspace.sceneSelection = [];
		workspace.profileSelection = [];
		workspace.selectedFeatureId = feature?.id;
		workspace.tool = 'trim';
		// What is selected first is the tool, and a surface selected with it is what it trims.
		if (chosen.length) {
			this.setTool(this.edit, this.toolOf(chosen[0]));
			const other = chosen.find(pick => pick.body !== chosen[0].body);
			if (other && this.edit.tool) this.setTarget(this.edit, other.body);
		}
		workspace.updateInspector();
	}

	private get baseReady(): boolean {
		const { documents, modelBuild } = this.workspace;
		if (!this.edit || documents.isOpening || modelBuild.preparedSequence !== modelBuild.buildSequence) return false;
		return this.edit.feature
			? modelBuild.rolledBackFeatureId === this.edit.feature.id && modelBuild.filletBaseRevision === modelBuild.revision
			: modelBuild.solidRevision === modelBuild.revision;
	}

	/** A surface cuts with all its faces, a solid with the one that is picked. */
	private toolOf(pick: BodyPick): SplitBodyFeatureTool | undefined {
		return pick.face === undefined || this.workspace.isSurface(pick.body) ? { kind: 'body', body: pick.body } : this.tools.picked({ kind: 'face', pick });
	}

	private setTool(edit: TrimEdit, tool: SplitBodyFeatureTool | undefined): void {
		if (!tool) return;
		const body = 'body' in tool ? tool.body : undefined;
		if (body !== undefined && edit.target === body) edit.target = undefined;
		edit.tool = tool;
		edit.remove = [];
		edit.lost = false;
		const others = this.workspace.modelBuild.bodies.filter(entry => entry.kind === 'surface' && entry.id !== body);
		if (edit.target === undefined && others.length === 1) edit.target = others[0].id;
		edit.picking = edit.target === undefined ? 'target' : 'pieces';
	}

	private setTarget(edit: TrimEdit, body: number): void {
		if (!this.workspace.isSurface(body)) return this.workspace.show('Trim works on surfaces. Select a surface to trim.', true);
		if (edit.tool && 'body' in edit.tool && edit.tool.body === body) return this.workspace.show('This surface is the tool. Select another one to trim.', true);
		if (edit.target !== body) {
			edit.remove = [];
			edit.lost = false;
		}
		edit.target = body;
		edit.picking = edit.tool ? 'pieces' : 'tool';
	}

	pickTool(target: SplitToolPickTarget): void {
		const { edit } = this;
		if (!edit || !this.baseReady) return;
		this.setTool(edit, target.kind === 'face' ? this.toolOf(target.pick) : this.tools.picked(target));
		this.workspace.updateInspector(false);
	}

	/** A body clicked in the viewport as the surface to trim, or in the tree as what the panel asks for. */
	pickBody(body: number): void {
		const { edit } = this;
		if (!edit || !this.baseReady || !this.workspace.modelBuild.bodies.some(entry => entry.id === body)) return;
		if (edit.picking === 'tool') this.setTool(edit, { kind: 'body', body });
		else this.setTarget(edit, body);
		this.workspace.updateInspector(false);
	}

	/** Removes a piece, or keeps it after all. */
	pickPiece(id: number): void {
		const pick = this.preview?.pieces?.find(piece => piece.id === id)?.pick;
		if (!pick || !this.baseReady) return;
		this.change(edit => {
			edit.remove = edit.remove.includes(pick) ? edit.remove.filter(other => other !== pick) : [...edit.remove, pick];
			edit.lost = false;
			edit.picking = 'pieces';
		});
	}

	/** Whether the open tool has the body chosen. */
	hasBody(id: number): boolean {
		const { edit } = this;
		return Boolean(edit && (edit.target === id || (edit.tool?.kind === 'body' && edit.tool.body === id)));
	}

	/** What is chosen, to mark in the viewport. The surface itself gives way to its pieces. */
	selection(): BodyPick[] {
		const { edit } = this;
		if (!edit || this.workspace.tool !== 'trim' || !this.baseReady) return [];
		return [
			...(edit.tool?.kind === 'body' ? [{ body: edit.tool.body }] : []),
			...(edit.target !== undefined && !this.preview?.pieces ? [{ body: edit.target }] : []),
		];
	}

	/** The operation as the kernel takes it, once there is a tool and a surface. */
	private step(edit: TrimEdit): TrimStep | undefined {
		if (!edit.tool || edit.target === undefined) return;
		const tool = this.tools.resolved(edit.tool);
		return tool && trimStep({
			id: edit.feature?.id ?? this.workspace.newId(), target: edit.target, extendTool: edit.extendTool, remove: edit.remove,
		}, tool);
	}

	private close(): void {
		this.edit = undefined;
		this.preview = undefined;
		this.workspace.view?.setSplitBodyState(undefined, undefined);
		if (!this.workspace.previewHold) this.workspace.view?.setSplitBodyPreview();
	}

	sync(): void {
		const { edit, workspace } = this;
		if (!edit) return;
		if (workspace.tool !== 'trim' || workspace.documents.isOpening) return this.close();
		const { tool, target } = edit;
		const ready = this.baseReady;
		const { bodies } = workspace.modelBuild;
		const shown = this.tools.shown(tool, edit.extendTool);
		workspace.view?.setSplitBodyState(shown.face, shown.plane, shown.curve, target === undefined ? [] : [target]);
		const missingTool = ready && this.tools.missing(tool);
		const missingTarget = ready && target !== undefined && !bodies.some(body => body.id === target);
		this.syncPreview(ready && !missingTool && !missingTarget ? this.step(edit) : undefined);

		const pieces = this.preview?.pieces;
		const removed = edit.remove.length;
		this.syncSlot('tool', tool && this.tools.label(tool), 'Select tool');
		this.syncSlot('target', target === undefined ? undefined : workspace.bodyName(target), 'Select surface');
		this.syncSlot('pieces', removed ? `${removed} to remove` : undefined, 'Select pieces');
		setBlocked(this.slots.pieces.pick, !tool ? 'Select the tool to trim with first.' : target === undefined ? 'Select the surface to trim first.' : undefined);
		this.extendRow.hidden = isEndlessTool(tool);
		this.extend.checked = edit.extendTool;

		const error = missingTool ? 'The trim tool is unavailable. Select it again.'
			: missingTarget ? 'The surface to trim is unavailable. Select it again.'
			: this.preview?.failure ?? (edit.lost ? 'A piece to remove is missing. Select the pieces again.' : undefined);
		const none = pieces && removed === pieces.length;
		const message = error ?? (!this.preview ? '' : !pieces ? 'Calculating preview…'
			: none ? 'Leave at least one piece.' : removed ? `Removes ${removed} of ${pieces.length} pieces.` : `Cut into ${pieces.length} pieces.`);
		this.status.textContent = message;
		this.status.hidden = !message;
		this.status.toggleAttribute('data-error', Boolean(error ?? none));
		setBlocked(this.ok, !ready ? waitFor.model
			: error ? error
			: !tool ? 'Select the tool to trim with.'
			: target === undefined ? 'Select the surface to trim.'
			: !pieces ? waitFor.preview
			: !removed ? 'Select the pieces to remove.'
			: none ? 'Leave at least one piece.' : undefined);

		if (error) workspace.show(error, true);
		else if (!ready) return;
		else if (edit.picking === 'tool') workspace.show('Select a surface, face, plane or sketch curve to trim with.');
		else if (edit.picking === 'target') workspace.show('Select the surface to trim.');
		else if (pieces) workspace.show(removed ? 'Select OK, or click a piece to remove or keep it.' : 'Click the pieces to remove.');
	}

	private syncSlot(picking: Picking, text: string | undefined, prompt: string): void {
		const { pick, clear } = this.slots[picking];
		pick.textContent = text ?? prompt;
		pick.classList.toggle('empty', !text);
		pick.setAttribute('aria-pressed', String(this.edit?.picking === picking));
		clear.hidden = !text;
	}

	private syncPreview(step: TrimStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest, previewHold, view } = this.workspace;
		if (!step) {
			this.preview = undefined;
			if (!previewHold) view?.setSplitBodyPreview();
			return;
		}
		// The pieces stay the same whichever of them go.
		const key = JSON.stringify([modelBuild.revision, { ...step, remove: [] }]);
		if (this.preview?.key !== key) {
			this.preview = { key, request: nextRequest(), asked: step.remove };
			if (!previewHold) view?.setSplitBodyPreview();
		}
		if (this.preview.pieces) view?.setTrimmedPieces(this.preview.pieces.filter(({ pick }) => step.remove.includes(pick)).map(piece => piece.id));
		if (this.inFlight !== undefined || this.preview.pieces || this.preview.failure !== undefined) return;
		this.inFlight = this.preview.request;
		modelWorker.send({ type: 'sheet-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	/** Whether the preview was one of Trim. */
	receivePreview(data: Extract<ModelResult, { type: 'sheet-preview' }>): boolean {
		if (data.request !== this.inFlight) return false;
		this.inFlight = undefined;
		const { edit, preview } = this;
		if (edit && preview?.request === data.request) {
			if (data.bodies?.length && data.pieces) {
				// A piece found again keeps the name it was saved by. Nothing is looked for once the choice is cleared.
				const { asked } = preview;
				const pieces = data.pieces.map(({ pick, removed }, index) => ({ id: data.bodies![index].id, pick: removed === null ? pick : asked[removed] }));
				preview.pieces = pieces;
				if (edit.remove === asked) {
					const found = asked.filter(pick => pieces.some(piece => piece.pick === pick));
					edit.lost = found.length < asked.length;
					if (edit.lost) edit.remove = found;
				}
				const { target } = edit;
				if (target !== undefined) this.workspace.view?.setSplitBodyPreview(data.bodies.map(body => ({ ...body, sourceBody: target })), [target]);
			} else {
				preview.failure = data.failure ?? 'The tool does not cut the surface.';
			}
		}
		this.workspace.updateInspector(false);
		return true;
	}

	workerFailed(): void {
		this.inFlight = undefined;
		this.preview = undefined;
	}

	private apply(): void {
		const { edit, workspace } = this;
		const pieces = this.preview?.pieces;
		if (!edit?.tool || edit.target === undefined || !pieces || workspace.tool !== 'trim' || this.ok.disabled) return;
		const { feature, target } = edit;
		const updated: TrimFeature = {
			kind: 'trim', id: feature?.id ?? workspace.newId(), target,
			tool: this.tools.saved(edit.tool),
			extendTool: edit.extendTool, remove: edit.remove,
			...(feature?.name ? { name: feature.name } : {}), suppressed: feature?.suppressed,
		};
		const settings = ({ target, tool, extendTool, remove }: TrimFeature) => JSON.stringify([target, tool, extendTool, remove]);
		const changed = !feature || settings(feature) !== settings(updated);
		if (changed) {
			const before = workspace.checkpoint();
			const { features, bodyMaterials } = workspace.documents.project;
			if (feature) features[features.indexOf(feature)] = updated;
			else workspace.insertFeature(updated);
			// What falls apart looks like the surface it comes from. There are never more parts than pieces.
			if (bodyMaterials?.[target] !== undefined) {
				for (let part = 1; part < pieces.length - edit.remove.length; part++) bodyMaterials[splitBodyId(updated.id, part)] ??= bodyMaterials[target];
			}
			workspace.history.record(before);
			workspace.bodyMaterials.syncViewportBodyMaterials();
		}
		const wasRolledBack = workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) workspace.holdToolPreview('splitBody');
		workspace.tool = 'select';
		workspace.selectedFeatureId = updated.id;
		workspace.updateInspector();
		if (changed && !wasRolledBack) void workspace.modelBuild.rebuild(feature ? undefined : updated);
	}
}
