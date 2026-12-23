import { button, element, input, segmented, select } from './dom';
import { sheetStep } from './modelInputs';
import { defaultStitchTolerance, maxStitchTolerance, sameFacePick, validStitchTolerance, validThickness } from './modelProtocol';
import type { BodyPick, FacePick, ModelResult, Operation, SheetStep, SplitBodyPreviewBody } from './modelProtocol';
import { sheetSources } from './project';
import type { Feature, SheetFeature } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyMaterials' | 'bodyName' | 'bodyOptions' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents'
	| 'fieldNumber' | 'history' | 'holdToolPreview' | 'insertFeature' | 'isSurface' | 'modelBuild' | 'modelTools' | 'modelWorker'
	| 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks'
	| 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedEdges' | 'selectedFeatureId' | 'show'
	| 'tool' | 'updateInspector' | 'view'
>;

export type SheetTool = 'stitch' | 'unstitch' | 'reverseNormal' | 'thicken';

const toolOf: Record<SheetFeature['kind'], SheetTool> = {
	stitch: 'stitch', unstitch: 'unstitch', reverse_normal: 'reverseNormal', thicken: 'thicken',
};

const sheetTools: ReadonlySet<string> = new Set(Object.values(toolOf));

export function isSheetTool(tool: string): tool is SheetTool {
	return sheetTools.has(tool);
}

const prompts: Record<SheetTool, string> = {
	stitch: 'Select surfaces whose edges meet.',
	unstitch: 'Select faces to take off, or whole bodies with Alt or in the tree.',
	reverseNormal: 'Select surfaces to turn over.',
	thicken: 'Select surfaces, or faces of a solid.',
};

/** A chosen face or body that an earlier change took away. */
export const missingSheetFace = 'A selected face is missing. Edit the operation and select it again.';

interface SheetEdit {
	tool: SheetTool;
	/** The saved operation, unless a new one is made. */
	feature?: SheetFeature;
	/** Bodies chosen whole, and faces of others. */
	bodies: number[];
	faces: FacePick[];
}

/** The controls every one of these tools has. */
class SheetPanel {
	readonly toolButton: HTMLButtonElement;
	readonly form: HTMLFormElement;
	readonly ok: HTMLButtonElement;
	readonly selection: HTMLButtonElement;
	readonly clear: HTMLButtonElement;
	readonly status: HTMLElement;

	constructor(readonly tool: SheetTool, prefix: string) {
		this.toolButton = button(`${prefix}-tool`);
		this.form = element<HTMLFormElement>(`${prefix}-settings`);
		this.ok = button(`${prefix}-ok`);
		this.selection = button(`${prefix}-selection`);
		this.clear = button(`${prefix}-clear`);
		this.status = element(`${prefix}-status`);
	}
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** What Stitch makes, and how many edges it joins and leaves open. `before` is the count of open edges it starts with. */
export function stitchSummary(before: number, bodies: readonly Pick<SplitBodyPreviewBody, 'kind' | 'openEdges'>[]): string {
	const solids = bodies.filter(body => body.kind === 'solid').length, surfaces = bodies.length - solids;
	const result = bodies.length === 1 ? (solids ? 'Solid' : 'Surface')
		: [solids && plural(solids, 'solid'), surfaces && plural(surfaces, 'surface')].filter(Boolean).join(', ');
	const open = bodies.reduce((sum, body) => sum + (body.openEdges?.length ?? 0), 0);
	// Two open edges make one that is stitched.
	const stitched = Math.max(0, Math.ceil((before - open) / 2));
	return `${result}: ${plural(stitched, 'edge')} stitched, ${open} open.`;
}

/** Stitch, Unstitch, Reverse Normal and Thicken: operations on surfaces that are already there. */
export class SheetToolController {
	readonly panels: Record<SheetTool, SheetPanel> = {
		stitch: new SheetPanel('stitch', 'stitch'),
		unstitch: new SheetPanel('unstitch', 'unstitch'),
		reverseNormal: new SheetPanel('reverseNormal', 'reverse-normal'),
		thicken: new SheetPanel('thicken', 'thicken'),
	};
	private readonly tolerance = input('stitch-tolerance');
	private readonly thickness = input('thicken-thickness');
	private readonly direction = segmented<'one' | 'symmetric'>('thicken-direction');
	private readonly operation = segmented<Operation>('thicken-operation');
	private readonly target = select('thicken-target');
	private readonly targetRow = element('thicken-target-row');
	private edit: SheetEdit | undefined;
	private preview: { key: string; request: number; step: SheetStep; hidden: number[]; bodies?: SplitBodyPreviewBody[]; failure?: string } | undefined;
	private inFlight = false;

	constructor(private readonly workspace: Workspace) {
		for (const panel of Object.values(this.panels)) {
			panel.toolButton.onclick = () => this.begin(panel.tool);
			panel.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
			panel.clear.onclick = () => {
				if (!this.edit) return;
				this.edit.bodies = [];
				this.edit.faces = [];
				this.workspace.updateInspector(false);
			};
			panel.form.onsubmit = event => {
				event.preventDefault();
				this.apply();
			};
		}
		this.tolerance.oninput = this.thickness.oninput = this.target.onchange = () => this.sync();
		this.direction.onchange = this.operation.onchange = () => this.sync();
	}

	/** The saved operation being edited. */
	get feature(): SheetFeature | undefined {
		return this.edit?.feature;
	}

	/** Whether the open tool has the body chosen, whole or by a face. */
	hasBody(id: number): boolean {
		return Boolean(this.edit?.bodies.includes(id) || this.edit?.faces.some(pick => pick.body === id));
	}

	begin(tool: SheetTool, feature?: SheetFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen(tool, Boolean(feature)) || (workspace.tool === tool && this.edit?.feature === feature)) return;
		const edit: SheetEdit = { tool, feature, bodies: [], faces: [] };
		if (feature) {
			edit.bodies = [...feature.bodies];
			if (feature.kind === 'unstitch' || feature.kind === 'thicken') edit.faces = [...feature.faces];
		} else if (workspace.tool === 'select') {
			for (const pick of workspace.sceneSelection) this.toggle(edit, pick, true);
		}
		this.edit = edit;
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedEdges = [];
		workspace.sceneSelection = [];
		workspace.profileSelection = [];
		workspace.selectedFeatureId = feature?.id;
		workspace.tool = tool;
		if (tool === 'stitch') {
			this.tolerance.value = String(feature?.kind === 'stitch' ? feature.tolerance : defaultStitchTolerance);
		} else if (tool === 'thicken') {
			const saved = feature?.kind === 'thicken' ? feature : undefined;
			this.thickness.value = String(saved?.thickness ?? 1);
			this.direction.value = saved?.symmetric ? 'symmetric' : 'one';
			this.operation.value = saved?.operation ?? 'new';
			workspace.bodyOptions(this.target, saved?.target ? [saved.target] : [], saved?.target, 'Choose a target');
		}
		workspace.restoreFeatureExpressions(feature);
		workspace.updateInspector();
	}

	/** Edit a saved operation. */
	editFeature(feature: SheetFeature): void {
		this.begin(toolOf[feature.kind], feature);
	}

	private baseReady(edit: SheetEdit): boolean {
		const { documents, modelBuild } = this.workspace;
		if (documents.isOpening || modelBuild.preparedSequence !== modelBuild.buildSequence) return false;
		return edit.feature
			? modelBuild.rolledBackFeatureId === edit.feature.id && modelBuild.filletBaseRevision === modelBuild.revision
			: modelBuild.solidRevision === modelBuild.revision;
	}

	/** Adds a pick to the choice, or takes it out. `quiet` skips what the tool cannot take without a word. */
	private toggle(edit: SheetEdit, pick: BodyPick, quiet = false): void {
		const body = this.workspace.modelBuild.bodies.find(entry => entry.id === pick.body);
		if (!body) return;
		const surface = body.kind === 'surface';
		const byFace = edit.tool === 'unstitch' || (edit.tool === 'thicken' && !surface);
		const face = byFace && pick.face !== undefined ? body.faceKeys[pick.face] : undefined;
		if (!surface && (edit.tool !== 'unstitch' && !face)) {
			if (!quiet) this.workspace.show(edit.tool === 'thicken' ? 'Select faces of the solid in the viewport.' : 'This tool works on surfaces. Select a surface.', true);
			return;
		}
		if (face) {
			const target: FacePick = { body: body.id, face };
			const chosen = edit.faces.some(other => sameFacePick(other, target));
			edit.faces = chosen ? edit.faces.filter(other => !sameFacePick(other, target)) : [...edit.faces, target];
			edit.bodies = edit.bodies.filter(id => id !== body.id);
		} else {
			edit.bodies = edit.bodies.includes(body.id) ? edit.bodies.filter(id => id !== body.id) : [...edit.bodies, body.id];
			edit.faces = edit.faces.filter(other => other.body !== body.id);
		}
	}

	pick(pick: BodyPick): void {
		const { edit } = this;
		if (!edit || !this.baseReady(edit)) return;
		this.toggle(edit, pick);
		this.workspace.updateInspector(false);
	}

	/** What is chosen, to mark in the viewport. */
	selection(): BodyPick[] {
		const { edit } = this;
		if (!edit || this.workspace.tool !== edit.tool || !this.baseReady(edit)) return [];
		return [...edit.bodies.map(body => ({ body })), ...this.workspace.resolveFacePicks(edit.faces)];
	}

	private syncTarget(edit: SheetEdit): void {
		const solids = this.baseReady(edit) ? this.workspace.modelBuild.bodies.filter(body => body.kind !== 'surface').map(body => body.id)
			: Array.from(this.target.options, option => Number(option.value)).filter(Boolean);
		this.operation.setDisabledOptions(operation => operation !== 'new' && !solids.length);
		const chosen = Number(this.target.value) || undefined;
		const owner = edit.faces.find(pick => solids.includes(pick.body))?.body;
		this.workspace.bodyOptions(this.target, solids, chosen ?? owner ?? (solids.length === 1 ? solids[0] : undefined), 'Choose a target');
		this.targetRow.hidden = this.target.disabled = this.operation.value === 'new';
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(edit: SheetEdit): SheetFeature | string {
		if (!edit.bodies.length && !edit.faces.length) return prompts[edit.tool];
		const { feature, bodies, faces } = edit;
		const common = {
			id: feature?.id ?? this.workspace.newId(), bodies,
			...(feature?.name ? { name: feature.name } : {}), suppressed: feature?.suppressed,
		};
		switch (edit.tool) {
			case 'stitch': {
				if (bodies.length < 2) return 'Select one more surface to stitch.';
				const tolerance = this.workspace.fieldNumber(this.tolerance);
				if (!validStitchTolerance(tolerance)) return `Enter a tolerance above 0 and at most ${maxStitchTolerance} mm.`;
				return { kind: 'stitch', ...common, tolerance };
			}
			case 'unstitch': return { kind: 'unstitch', ...common, faces };
			case 'reverseNormal': return { kind: 'reverse_normal', ...common };
			case 'thicken': {
				const thickness = this.workspace.fieldNumber(this.thickness);
				if (!validThickness(thickness)) return 'Enter a thickness other than zero.';
				const operation = this.operation.value;
				const target = operation === 'new' ? null : Number(this.target.value) || undefined;
				if (target === undefined) return 'Choose the target body.';
				return { kind: 'thicken', ...common, faces, thickness, symmetric: this.direction.value === 'symmetric', operation, target };
			}
		}
	}

	private summary(edit: SheetEdit, bodies: readonly SplitBodyPreviewBody[]): string {
		switch (edit.tool) {
			case 'stitch': {
				const built = this.workspace.modelBuild.bodies;
				const before = edit.bodies.reduce((sum, id) => sum + (built.find(body => body.id === id)?.openEdges.length ?? 0), 0);
				return stitchSummary(before, bodies);
			}
			case 'unstitch': return `Makes ${plural(bodies.length, 'surface')}.`;
			case 'thicken': return this.operation.value === 'new' ? `Makes ${plural(bodies.length, 'solid')}.` : '';
			default: return '';
		}
	}

	private close(): void {
		this.edit = undefined;
		this.preview = undefined;
		if (!this.workspace.previewHold && this.workspace.tool !== 'splitBody') this.workspace.view?.setSplitBodyPreview();
	}

	sync(): void {
		const { edit, workspace } = this;
		if (!edit) return;
		if (workspace.tool !== edit.tool || workspace.documents.isOpening) {
			this.close();
			return;
		}
		if (edit.tool === 'thicken') this.syncTarget(edit);
		const panel = this.panels[edit.tool];
		const ready = this.baseReady(edit);
		const { modelBuild } = workspace;
		const missing = ready && (edit.bodies.some(id => !modelBuild.bodies.some(body => body.id === id))
			|| workspace.resolveFacePicks(edit.faces).length !== edit.faces.length);
		const choice = [edit.bodies.length ? plural(edit.bodies.length, 'body', 'bodies') : '', edit.faces.length ? plural(edit.faces.length, 'face') : '']
			.filter(Boolean).join(', ');
		panel.selection.textContent = missing ? 'Selection unavailable' : choice || 'Select';
		panel.selection.title = [...new Set([...edit.bodies, ...edit.faces.map(pick => pick.body)])].map(id => workspace.bodyName(id)).join(', ');
		panel.selection.classList.toggle('empty', !choice);
		panel.clear.hidden = !choice;

		const draft = missing ? 'A selected face or body is unavailable. Select it again.' : this.draft(edit);
		this.syncPreview(ready && typeof draft !== 'string' ? sheetStep(draft) : undefined);
		const { preview } = this;
		const failure = missing ? draft as string : preview?.failure;
		const message = failure ?? (typeof draft === 'string' ? '' : preview?.bodies ? this.summary(edit, preview.bodies) : 'Calculating preview…');
		panel.status.textContent = message;
		panel.status.hidden = !message;
		panel.status.toggleAttribute('data-error', Boolean(failure));
		panel.ok.disabled = !ready || !preview?.bodies;
		if (failure) workspace.show(failure, true);
		else if (typeof draft === 'string') workspace.show(draft);
		else if (preview?.bodies) workspace.show(edit.tool === 'thicken' && this.direction.value === 'one'
			? 'Select OK, or enter a negative thickness for the other side.' : 'Select OK, or click to change the selection.');
	}

	private syncPreview(step: SheetStep | undefined): void {
		const { modelBuild, previewHold, view } = this.workspace;
		if (!step) {
			this.preview = undefined;
			if (!previewHold) view?.setSplitBodyPreview();
			return;
		}
		const key = JSON.stringify([modelBuild.revision, step]);
		if (this.preview?.key !== key) {
			// The bodies it takes, and those the new ones would lie on.
			const hidden = step.kind === 'thicken' ? [...step.bodies, ...(step.target === null ? [] : [step.target])] : sheetSources(step);
			this.preview = { key, step, hidden, request: this.workspace.nextRequest() };
		}
		if (this.inFlight || this.preview.bodies || this.preview.failure !== undefined) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({ type: 'sheet-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	receivePreview(data: Extract<ModelResult, { type: 'sheet-preview' }>): void {
		this.inFlight = false;
		if (this.preview?.request === data.request && this.edit) {
			this.preview.bodies = data.bodies?.length ? data.bodies : undefined;
			this.preview.failure = data.bodies?.length ? undefined : data.failure ?? 'Nothing was made.';
			this.workspace.view?.setSplitBodyPreview(data.bodies ?? [], this.preview.hidden);
		}
		this.sync();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	private apply(): void {
		const { edit, workspace } = this;
		const bodies = this.preview?.bodies;
		if (!edit || !bodies || workspace.tool !== edit.tool || this.panels[edit.tool].ok.disabled) return;
		const updated = this.draft(edit) as Feature & SheetFeature | string;
		if (typeof updated === 'string') return;
		workspace.saveFeatureExpressions(updated);
		const { feature } = edit;
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = workspace.checkpoint();
			const { features, bodyMaterials } = workspace.documents.project;
			if (feature) features[features.indexOf(feature)] = updated;
			else workspace.insertFeature(updated);
			// A piece looks like the body it comes from.
			for (const { id, sourceBody } of bodies) {
				if (bodyMaterials?.[sourceBody] !== undefined) bodyMaterials[id] ??= bodyMaterials[sourceBody];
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
