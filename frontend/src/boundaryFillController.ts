import { needsSolid, needsTarget, setBlocked, waitFor } from './blocked';
import { CuttingTools } from './cuttingTool';
import { button, element, input, segmented, select } from './dom';
import { boundaryFillStep } from './modelInputs';
import type { BodyPick, BoundaryFillStep, CellPick, ModelResult, Operation, SplitBodyPreviewBody } from './modelProtocol';
import { fillBodies } from './project';
import type { BoundaryFillFeature, FillFeatureTool } from './project';
import type { SplitToolPickTarget, ViewportPickMode } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'bodyOptions' | 'checkpoint' | 'chooseSketch' | 'constructionEntry' | 'constructionResolver' | 'currentId'
	| 'currentUnion' | 'documents' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools'
	| 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks'
	| 'sceneSelection' | 'selectedConstructionId' | 'selectedEdges' | 'selectedFeatureId' | 'show' | 'sketchPlaneFrame'
	| 'sketchProjection' | 'sketchSession' | 'tool' | 'updateInspector' | 'view'
>;

/** What an earlier change took away from under a saved Boundary Fill. */
export const missingFillInput = 'A tool or a cell to fill is missing. Edit the operation and select it again.';

type Picking = 'tools' | 'cells';

interface FillEdit {
	/** The saved operation, unless a new one is made. */
	feature?: BoundaryFillFeature;
	/** A changed choice is a new list. */
	tools: readonly FillFeatureTool[];
	picking: Picking;
	/** The cells to fill. */
	cells: readonly CellPick[];
	/** The only cell there was, filled without a click. */
	filledAlone: boolean;
	/** Cells of the saved operation that are not among those there are now. */
	lost: boolean;
}

interface FillPreview {
	key: string;
	request: number;
	/** The cells to fill when it was asked for. */
	asked: readonly CellPick[];
	/** The cells the tools enclose, once they are known. Those that are filled are the ones in the choice themselves. */
	cells?: { id: number; pick: CellPick }[];
	bodies: SplitBodyPreviewBody[];
	failure?: string;
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

function sameTool(a: FillFeatureTool, b: FillFeatureTool): boolean {
	return a.kind === 'body' ? b.kind === 'body' && a.body === b.body
		: a.kind === 'datum' ? b.kind === 'datum' && a.axis === b.axis
		: a.kind === 'construction' && b.kind === 'construction' && a.id === b.id;
}

/** Boundary Fill: surfaces, solids and planes enclose cells, and a click on a cell fills it. */
export class BoundaryFillController {
	readonly toolButton = button('boundary-fill-tool');
	readonly form = element<HTMLFormElement>('boundary-fill-settings');
	private readonly ok = button('boundary-fill-ok');
	private readonly status = element('boundary-fill-status');
	private readonly slots: Record<Picking, { pick: HTMLButtonElement; clear: HTMLButtonElement }> = {
		tools: { pick: button('boundary-fill-pick-tools'), clear: button('boundary-fill-clear-tools') },
		cells: { pick: button('boundary-fill-pick-cells'), clear: button('boundary-fill-clear-cells') },
	};
	private readonly operation = segmented<Operation>('boundary-fill-operation');
	private readonly target = select('boundary-fill-target');
	private readonly targetRow = element('boundary-fill-target-row');
	private readonly remove = input('boundary-fill-remove');
	private readonly removeRow = element('boundary-fill-remove-row');
	private readonly planes: CuttingTools;
	private edit: FillEdit | undefined;
	private preview: FillPreview | undefined;
	/** The preview whose cells the viewport shows. */
	private shown: FillPreview | undefined;
	/** The request the kernel is at work on. */
	private inFlight: number | undefined;

	constructor(private readonly workspace: Workspace) {
		this.planes = new CuttingTools(workspace);
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => workspace.chooseSketch(workspace.currentId);
		this.slots.tools.pick.onclick = () => this.change(edit => { edit.picking = 'tools'; });
		this.slots.cells.pick.onclick = () => this.change(edit => { edit.picking = 'cells'; });
		this.slots.tools.clear.onclick = () => this.change(edit => {
			edit.tools = [];
			edit.cells = [];
			edit.lost = false;
			edit.picking = 'tools';
		});
		this.slots.cells.clear.onclick = () => this.change(edit => {
			edit.cells = [];
			edit.lost = false;
			edit.picking = 'cells';
		});
		this.operation.onchange = this.target.onchange = this.remove.onchange = () => this.sync();
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	/** The saved operation being edited. */
	get feature(): BoundaryFillFeature | undefined {
		return this.edit?.feature;
	}

	get pickMode(): ViewportPickMode {
		return this.edit?.picking === 'cells' ? 'fillCell' : 'splitTool';
	}

	private change(update: (edit: FillEdit) => void): void {
		if (!this.edit) return;
		update(this.edit);
		this.workspace.updateInspector(false);
	}

	begin(feature?: BoundaryFillFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('boundaryFill', Boolean(feature)) || (workspace.tool === 'boundaryFill' && this.edit?.feature === feature)) return;
		const chosen = !feature && workspace.tool === 'select' ? [...new Set(workspace.sceneSelection.map(pick => pick.body))] : [];
		const plane = !feature && workspace.tool === 'select' && workspace.selectedConstructionId !== undefined
			? this.planeTool({ kind: 'construction', id: workspace.selectedConstructionId }) : undefined;
		this.edit = {
			feature, tools: feature?.tools ?? [...chosen.map(body => ({ kind: 'body' as const, body })), ...(plane ? [plane] : [])],
			picking: feature ? 'cells' : 'tools', cells: feature?.cells ?? [], filledAlone: false, lost: false,
		};
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedEdges = [];
		workspace.sceneSelection = [];
		workspace.profileSelection = [];
		workspace.selectedFeatureId = feature?.id;
		workspace.tool = 'boundaryFill';
		this.operation.value = feature?.operation ?? 'new';
		this.remove.checked = feature?.removeTools ?? false;
		workspace.bodyOptions(this.target, feature?.target ? [feature.target] : [], feature?.target, 'Choose a target');
		workspace.updateInspector();
	}

	private get baseReady(): boolean {
		const { documents, modelBuild } = this.workspace;
		if (!this.edit || documents.isOpening || modelBuild.preparedSequence !== modelBuild.buildSequence) return false;
		return this.edit.feature
			? modelBuild.rolledBackFeatureId === this.edit.feature.id && modelBuild.filletBaseRevision === modelBuild.revision
			: modelBuild.solidRevision === modelBuild.revision;
	}

	/** A plane picked in the viewport or the tree. */
	private planeTool(target: SplitToolPickTarget): FillFeatureTool | undefined {
		const tool = this.planes.picked(target);
		return tool?.kind === 'datum' || tool?.kind === 'construction' ? tool : undefined;
	}

	/** Adds a tool to the choice, or takes it out. */
	private toggle(tool: FillFeatureTool): void {
		this.change(edit => {
			const others = edit.tools.filter(other => !sameTool(other, tool));
			edit.tools = others.length < edit.tools.length ? others : [...edit.tools, tool];
			edit.lost = false;
			edit.picking = 'tools';
		});
	}

	pickTool(target: SplitToolPickTarget): void {
		if (!this.baseReady) return;
		const tool = target.kind === 'face' ? { kind: 'body' as const, body: target.pick.body } : this.planeTool(target);
		if (tool) this.toggle(tool);
		else this.workspace.show('Select surfaces, solids and planes.', true);
	}

	/** A body clicked in the tree. */
	pickBody(body: number): void {
		if (this.baseReady && this.workspace.modelBuild.bodies.some(entry => entry.id === body)) this.toggle({ kind: 'body', body });
	}

	/** Fills a cell, or leaves it empty after all. */
	pickCell(id: number): void {
		const pick = this.preview?.cells?.find(cell => cell.id === id)?.pick;
		if (!pick || !this.baseReady) return;
		this.change(edit => {
			edit.cells = edit.cells.includes(pick) ? edit.cells.filter(other => other !== pick) : [...edit.cells, pick];
			edit.lost = edit.filledAlone = false;
		});
	}

	/** Whether the open tool has the body chosen. */
	hasBody(id: number): boolean {
		return Boolean(this.edit && fillBodies(this.edit.tools).includes(id));
	}

	/** The bodies chosen, to mark in the viewport. They give way to the cells. */
	selection(): BodyPick[] {
		if (!this.edit || this.workspace.tool !== 'boundaryFill' || !this.baseReady || this.edit.picking === 'cells') return [];
		return fillBodies(this.edit.tools).map(body => ({ body }));
	}

	/** The construction planes chosen, to mark in the viewport. */
	selectedConstructionIds(): number[] {
		return this.edit?.tools.flatMap(tool => tool.kind === 'construction' ? [tool.id] : []) ?? [];
	}

	private close(): void {
		this.edit = this.preview = this.shown = undefined;
		this.workspace.view?.setFillPlanes();
		if (!this.workspace.previewHold && this.workspace.tool !== 'splitBody') this.workspace.view?.setSplitBodyPreview();
	}

	private syncTarget(edit: FillEdit, ready: boolean): void {
		const solids = ready ? this.workspace.modelBuild.bodies.filter(body => body.kind !== 'surface').map(body => body.id)
			: Array.from(this.target.options, option => Number(option.value)).filter(Boolean);
		this.operation.blockOptions(operation => operation !== 'new' && !solids.length ? needsSolid : undefined);
		const chosen = Number(this.target.value) || undefined;
		this.workspace.bodyOptions(this.target, solids, chosen ?? (solids.length === 1 ? solids[0] : undefined), 'Choose a target');
		this.targetRow.hidden = this.target.disabled = this.operation.value === 'new';
		this.removeRow.hidden = !fillBodies(edit.tools).length;
	}

	private missingTool(edit: FillEdit): boolean {
		const { bodies } = this.workspace.modelBuild;
		return edit.tools.some(tool => tool.kind === 'body' ? !bodies.some(body => body.id === tool.body)
			: tool.kind === 'construction' && !this.planes.constructionPlane(tool.id));
	}

	/** The target as the panel has it, null for new bodies and undefined when it is still to choose. */
	private get chosenTarget(): number | null | undefined {
		return this.operation.value === 'new' ? null : Number(this.target.value) || undefined;
	}

	sync(): void {
		const { edit, workspace } = this;
		if (!edit) return;
		if (workspace.tool !== 'boundaryFill' || workspace.documents.isOpening) return this.close();
		const ready = this.baseReady;
		const missing = ready && this.missingTool(edit);
		this.syncTarget(edit, ready);
		workspace.view?.setFillPlanes(edit.tools.flatMap(tool => tool.kind === 'datum' ? [tool.axis] : []));
		workspace.view?.setSplitBodyState(undefined, undefined);
		// The cells stay the same whichever of them are filled, and whatever is done with them.
		this.syncPreview(ready && !missing && edit.tools.length ? boundaryFillStep({
			kind: 'boundary_fill', id: edit.feature?.id ?? workspace.newId(), tools: [...edit.tools], cells: [...edit.cells],
			operation: 'new', target: null, removeTools: false,
		}, id => this.planes.constructionPlane(id)) : undefined);

		const { preview } = this;
		const cells = preview?.cells;
		this.showCells(edit);
		const filled = edit.cells.length;
		this.syncSlot('tools', edit.tools.length ? `${edit.tools.length} selected` : undefined, 'Select tools');
		this.slots.tools.pick.title = edit.tools.map(tool => this.planes.label(tool)).join(', ');
		this.syncSlot('cells', filled ? `${filled} to fill` : undefined, 'Select cells');

		const lost = edit.lost ? 'A cell to fill is missing. Select the cells again.' : undefined;
		// While the tools are being chosen, those so far need not enclose anything.
		const open = edit.picking === 'tools' && !edit.feature ? preview?.failure : undefined;
		const error = missing ? 'A tool is unavailable. Clear the tools and select them again.' : open ? undefined : preview?.failure ?? lost;
		const target = this.chosenTarget;
		const noCells = !ready ? waitFor.model : error ?? (!edit.tools.length ? 'Select tools that enclose a space first.' : open ?? waitFor.preview);
		setBlocked(this.slots.cells.pick, cells || edit.picking === 'cells' ? undefined : noCells);
		const message = error ?? open ?? (!preview ? '' : !cells ? 'Calculating preview…'
			: filled ? `Fills ${filled} of ${plural(cells.length, 'cell')}.` : `The tools enclose ${plural(cells.length, 'cell')}.`);
		this.status.textContent = message;
		this.status.hidden = !message;
		this.status.toggleAttribute('data-error', Boolean(error));
		setBlocked(this.ok, !ready || !cells ? noCells : edit.lost ? lost
			: !filled ? 'Select the cells to fill.' : target === undefined ? needsTarget : undefined);

		if (error) workspace.show(error, true);
		else if (!ready) return;
		else if (!edit.tools.length) workspace.show('Select surfaces, solids and planes that enclose a space.');
		else if (!cells) workspace.show(open ?? 'Calculating preview…');
		else if (!filled) workspace.show(edit.picking === 'cells' ? 'Click the cells to fill.' : 'Select Cells to choose what to fill, or select more tools.');
		else if (target === undefined) workspace.show('Choose the target body.');
		else workspace.show(edit.picking === 'cells' && cells.length > 1
			? 'Select OK, or click a cell to fill or empty it. Alt+click takes the one behind.' : 'Select OK, or select more tools.');
	}

	private syncSlot(picking: Picking, text: string | undefined, prompt: string): void {
		const { pick, clear } = this.slots[picking];
		pick.textContent = text ?? prompt;
		pick.classList.toggle('empty', !text);
		pick.setAttribute('aria-pressed', String(this.edit?.picking === picking));
		clear.hidden = !text;
	}

	/** Shows the cells in place of the bodies round them while they are being chosen. */
	private showCells(edit: FillEdit): void {
		const { previewHold, view } = this.workspace;
		const next = edit.picking === 'cells' && this.preview?.cells ? this.preview : undefined;
		if (next !== this.shown) {
			if (next) view?.setSplitBodyPreview(next.bodies, fillBodies(edit.tools));
			else if (!previewHold) view?.setSplitBodyPreview();
			this.shown = next;
		}
		if (next) view?.setFilledCells(next.cells!.filter(({ pick }) => edit.cells.includes(pick)).map(cell => cell.id), this.operation.value);
	}

	private syncPreview(step: BoundaryFillStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest } = this.workspace;
		if (!step) {
			this.preview = undefined;
			return;
		}
		const key = JSON.stringify([modelBuild.revision, step.tools]);
		if (this.preview?.key !== key) this.preview = { key, request: nextRequest(), asked: this.edit!.cells, bodies: [] };
		if (this.inFlight !== undefined || this.preview.cells || this.preview.failure !== undefined) return;
		this.inFlight = this.preview.request;
		modelWorker.send({ type: 'sheet-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	/** Whether the preview was one of Boundary Fill. */
	receivePreview(data: Extract<ModelResult, { type: 'sheet-preview' }>): boolean {
		if (data.request !== this.inFlight) return false;
		this.inFlight = undefined;
		const { edit, preview } = this;
		if (edit && preview?.request === data.request) {
			if (data.bodies?.length && data.cells) {
				this.acceptCells(edit, preview, data.cells.map(({ pick, chosen }, index) => ({ id: data.bodies![index].id, pick, chosen })));
				// A cell is made of no body in particular.
				preview.bodies = data.bodies.map(body => ({ ...body, sourceBody: 0 }));
			} else {
				preview.failure = data.failure ?? 'These tools do not enclose any space.';
			}
		}
		this.workspace.updateInspector(false);
		return true;
	}

	/** Finds the cells to fill among those there are now. Nothing is looked for once the choice is cleared. */
	private acceptCells(edit: FillEdit, preview: FillPreview, found: { id: number; pick: CellPick; chosen: number | null }[]): void {
		const { asked } = preview;
		// A cell between the same faces keeps the name it was saved by.
		const cells = found.map(({ id, pick, chosen }) => {
			const saved = chosen === null ? undefined : asked[chosen];
			return { id, chosen, pick: saved && JSON.stringify(saved.faces) === JSON.stringify(pick.faces) ? saved : pick };
		});
		preview.cells = cells;
		if (edit.cells === asked) {
			const kept = asked.flatMap((_, index) => cells.find(cell => cell.chosen === index)?.pick ?? []);
			// Other tools enclose other cells. Without a change of the tools it is the model that has changed.
			edit.lost = kept.length < asked.length && edit.tools === edit.feature?.tools;
			edit.cells = kept;
			if (edit.filledAlone && cells.length > 1) edit.cells = [];
		}
		const alone = cells.length === 1 && !edit.cells.length && !edit.lost;
		if (alone) edit.cells = [cells[0].pick];
		edit.filledAlone = cells.length === 1 && (alone || edit.filledAlone);
	}

	workerFailed(): void {
		this.inFlight = undefined;
		this.preview = undefined;
	}

	private apply(): void {
		const { edit, workspace } = this;
		const target = this.chosenTarget;
		if (!edit || !this.preview?.cells || target === undefined || workspace.tool !== 'boundaryFill' || this.ok.disabled) return;
		const { feature } = edit;
		const updated: BoundaryFillFeature = {
			kind: 'boundary_fill', id: feature?.id ?? workspace.newId(),
			tools: edit.tools.map(tool => tool.kind === 'construction' ? this.planes.saved(tool) as FillFeatureTool : tool),
			cells: [...edit.cells], operation: this.operation.value, target,
			removeTools: this.remove.checked && fillBodies(edit.tools).length > 0,
			...(feature?.name ? { name: feature.name } : {}), suppressed: feature?.suppressed,
		};
		const settings = ({ tools, cells, operation, target, removeTools }: BoundaryFillFeature) => JSON.stringify([tools, cells, operation, target, removeTools]);
		const changed = !feature || settings(feature) !== settings(updated);
		if (changed) {
			const before = workspace.checkpoint();
			const { features } = workspace.documents.project;
			if (feature) features[features.indexOf(feature)] = updated;
			else workspace.insertFeature(updated);
			workspace.history.record(before);
		}
		const wasRolledBack = workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) workspace.holdToolPreview('splitBody');
		workspace.tool = 'select';
		workspace.selectedFeatureId = updated.id;
		workspace.updateInspector();
		if (changed && !wasRolledBack) void workspace.modelBuild.rebuild(feature ? undefined : updated);
	}
}
