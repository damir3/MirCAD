import { setBlocked, waitFor } from './blocked';
import { button, element, input, segmented } from './dom';
import type { ModelBuildCoordinator } from './modelBuildCoordinator';
import type { BodyPick, CombineOperation, CombineStep, ModelResult } from './modelProtocol';
import type { ModelWorkerClient } from './modelWorkerClient';
import type { CombineFeature, Feature } from './project';
import type { createViewport } from './viewport';

interface CombineWorkspace {
	/** Whether Combine can open: on the part's bodies, or to edit a saved one. */
	canOpen(editing: boolean): boolean;
	isOpening(): boolean;
	isActive(): boolean;
	selectedBodies(): readonly BodyPick[];
	activate(id: number | undefined): void;
	select(id: number | undefined): void;
	commit(feature: CombineFeature, existing: CombineFeature | undefined): void;
	restoreExpressions(feature: Feature | undefined): void;
	saveExpressions(feature: Feature): void;
	fieldNumber(field: HTMLInputElement): number;
	bodyName(id: number): string;
	newId(): number;
	previewHeld(): boolean;
	holdPreview(hiddenTools: number[]): void;
	show(message: string): void;
	refresh(rebuildFeatures?: boolean): void;
}

type CombineViewport = Pick<ReturnType<typeof createViewport>, 'setCombinePreview' | 'setCombineTools'>;

export class CombineController {
	private readonly button = button('combine-tool');

	private readonly form = element<HTMLFormElement>('combine-settings');

	private readonly targetControl = button('combine-target');

	private readonly clearTargetControl = button('combine-clear-target');

	private readonly toolsControl = button('combine-tools');

	private readonly clearToolsControl = button('combine-clear-tools');

	private readonly operationControl = segmented<CombineOperation>('combine-operation');

	private readonly offset = input('combine-offset');

	private readonly offsetRow = element('combine-offset-row');

	private readonly keepTools = input('combine-keep-tools');

	private readonly applyControl = button('combine');

	private readonly cancelControl = button('cancel-combine');

	private readonly status = element('combine-preview-status');

	private draft: {
		feature?: CombineFeature;
		target?: number;
		tools: number[];
		picking: 'target' | 'tools';
	} | undefined;

	private preview: { key: string; request: number; step: CombineStep; ready?: boolean; failure?: string } | undefined;

	private inFlight = false;

	constructor(
		private readonly model: Pick<ModelBuildCoordinator, 'bodies' | 'solidRevision' | 'revision' | 'preparedSequence' | 'buildSequence' | 'rolledBackFeatureId' | 'filletBaseRevision' | 'builtSteps' | 'rebuild'>,
		private readonly worker: Pick<ModelWorkerClient, 'send'>,
		private readonly viewport: () => CombineViewport | undefined,
		private readonly nextRequest: () => number,
		private readonly workspace: CombineWorkspace,
	) {
		this.button.onclick = () => this.begin();
		for (const [control, role] of [[this.targetControl, 'target'], [this.toolsControl, 'tools']] as const) {
			control.onclick = () => {
				if (!this.draft) return;
				this.draft.picking = role;
				this.sync();
			};
		}
		this.clearTargetControl.onclick = () => {
			if (!this.draft) return;
			this.draft.target = undefined;
			this.draft.picking = 'target';
			this.workspace.refresh(false);
		};
		this.clearToolsControl.onclick = () => {
			if (!this.draft) return;
			this.draft.tools = [];
			this.draft.picking = 'tools';
			this.workspace.refresh(false);
		};
		this.operationControl.onchange = () => this.workspace.refresh(false);
		this.offset.oninput = () => this.sync();
		this.form.onsubmit = event => { event.preventDefault(); this.apply(); };
		this.cancelControl.onclick = () => this.cancel();
	}

	get control(): HTMLButtonElement { return this.button; }
	get settings(): HTMLFormElement { return this.form; }
	get operation(): CombineOperation { return this.operationControl.value as CombineOperation; }
	get canApply(): boolean { return !this.applyControl.disabled; }
	get selection() { return this.draft; }

	setActive(active: boolean): void {
		if (!active) this.draft = undefined;
	}

	workerFailed(): void {
		this.inFlight = false;
	}

	cancel(): void {
		this.workspace.select(undefined);
		if (this.model.solidRevision === this.model.revision) this.workspace.show('Part built.');
		this.workspace.refresh();
	}

	begin(feature?: CombineFeature): void {
		if (!this.workspace.canOpen(Boolean(feature)) || (this.workspace.isActive() && this.draft?.feature === feature)) return;
		const preselected = [...new Set(this.workspace.selectedBodies().map(pick => pick.body))];
		const target = feature?.target ?? preselected[0];
		this.workspace.activate(feature?.id);
		this.draft = { feature, target, tools: [...(feature?.tools ?? preselected.slice(1))], picking: target === undefined ? 'target' : 'tools' };
		this.form.reset();
		this.operationControl.value = feature?.operation ?? 'join';
		this.offset.value = String(feature?.offset ?? 0);
		this.workspace.restoreExpressions(feature);
		this.keepTools.checked = feature?.keepTools ?? false;
		this.workspace.show('Select bodies in the viewport or in the model tree.');
		this.workspace.refresh();
	}

	private baseReady(): boolean {
		if (this.model.preparedSequence !== this.model.buildSequence) return false;
		return this.draft?.feature
			? this.model.rolledBackFeatureId === this.draft.feature.id && this.model.filletBaseRevision === this.model.revision
			: this.model.solidRevision === this.model.revision;
	}

	pickBody(id: number): void {
		const draft = this.draft;
		if (!draft || this.workspace.isOpening() || !this.baseReady() || !this.model.bodies.some(body => body.id === id)) return;
		if (draft.picking === 'target') {
			draft.target = id;
			draft.tools = draft.tools.filter(tool => tool !== id);
			draft.picking = 'tools';
		} else if (id === draft.target) {
			return;
		} else {
			draft.tools = draft.tools.includes(id) ? draft.tools.filter(tool => tool !== id) : [...draft.tools, id];
		}
		this.workspace.refresh(false);
	}

	private syncPreview(step?: CombineStep): void {
		if (!step) {
			this.preview = undefined;
			if (!this.workspace.previewHeld()) this.viewport()?.setCombinePreview();
			return;
		}
		const key = JSON.stringify([this.model.revision, step]);
		if (this.preview?.key !== key) {
			this.preview = { key, step, request: this.nextRequest() };
			this.viewport()?.setCombinePreview();
		}
		if (this.inFlight || this.preview.ready !== undefined) return;
		this.inFlight = true;
		this.worker.send({ type: 'combine-preview', request: this.preview.request, steps: this.model.builtSteps, step });
	}

	receive(data: Extract<ModelResult, { type: 'combine-preview' }>): void {
		this.inFlight = false;
		if (this.preview?.request === data.request) {
			this.preview.ready = Boolean(data.meshes?.length);
			this.preview.failure = data.failure;
			this.viewport()?.setCombinePreview(this.preview.step.target, data.meshes);
		}
		this.sync();
	}

	sync(): void {
		const draft = this.draft;
		const operation = this.operationControl.value as CombineOperation;
		this.viewport()?.setCombineTools(draft?.tools ?? [], operation);
		if (!draft) {
			this.syncPreview();
			return;
		}
		const isCut = operation === 'cut';
		this.offsetRow.hidden = this.offset.disabled = !isCut;
		this.targetControl.textContent = draft.target === undefined ? 'Select body' : this.workspace.bodyName(draft.target);
		this.targetControl.setAttribute('aria-pressed', String(draft.picking === 'target'));
		this.clearTargetControl.hidden = draft.target === undefined;
		this.toolsControl.textContent = draft.tools.length ? `${draft.tools.length} selected` : 'Select bodies';
		this.toolsControl.title = draft.tools.map(this.workspace.bodyName).join(', ');
		this.toolsControl.setAttribute('aria-pressed', String(draft.picking === 'tools'));
		this.clearToolsControl.hidden = !draft.tools.length;
		const available = new Set(this.model.bodies.map(body => body.id));
		const offset = isCut ? this.workspace.fieldNumber(this.offset) : 0;
		const ready = !this.workspace.isOpening() && this.baseReady() && draft.target !== undefined && available.has(draft.target)
			&& draft.picking === 'tools' && draft.tools.length > 0 && draft.tools.every(id => available.has(id)) && Number.isFinite(offset);
		const needsPreview = operation !== 'join';
		this.syncPreview(ready && needsPreview && draft.target !== undefined ? {
			kind: 'combine', id: draft.feature?.id ?? this.workspace.newId(), target: draft.target, tools: draft.tools, operation, offset, keepTools: false,
		} : undefined);
		const canApply = ready && (!needsPreview || this.preview?.ready === true);
		setBlocked(this.applyControl, canApply ? undefined
			: this.workspace.isOpening() || !this.baseReady() ? waitFor.model
			: draft.target === undefined || draft.picking === 'target' ? 'Select the target body.'
			: !available.has(draft.target) ? 'The target body is unavailable. Select it again.'
			: !draft.tools.length ? 'Select the bodies to combine with the target.'
			: !draft.tools.every(id => available.has(id)) ? 'A tool body is unavailable. Select the tools again.'
			: !Number.isFinite(offset) ? 'Enter a valid offset.'
			: this.preview?.failure ?? waitFor.preview);
		const message = draft.picking === 'target' ? 'Select the target in the viewport or tree.'
			: this.preview?.failure ?? (this.preview && this.preview.ready === undefined ? 'Calculating preview…' : '');
		this.status.textContent = message;
		this.status.hidden = !message;
		this.status.toggleAttribute('data-error', Boolean(this.preview?.failure));
	}

	apply(): void {
		const draft = this.draft;
		if (!this.workspace.isActive() || !draft || draft.target === undefined || this.applyControl.disabled) return;
		const existing = draft.feature;
		const operation = this.operationControl.value as CombineOperation;
		const feature: CombineFeature = {
			...existing, kind: 'combine', id: existing?.id ?? this.workspace.newId(), target: draft.target, tools: draft.tools,
			operation, offset: operation === 'cut' ? this.workspace.fieldNumber(this.offset) : 0, keepTools: this.keepTools.checked,
		};
		this.workspace.saveExpressions(feature);
		const changed = !existing || existing.target !== feature.target || existing.operation !== feature.operation
			|| JSON.stringify((existing as Feature).expressions) !== JSON.stringify((feature as Feature).expressions)
			|| existing.offset !== feature.offset || existing.keepTools !== feature.keepTools
			|| existing.tools.length !== feature.tools.length || existing.tools.some((id, index) => id !== feature.tools[index]);
		if (changed) this.workspace.commit(feature, existing);
		const wasRolledBack = this.model.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) {
			this.workspace.holdPreview(feature.keepTools ? [] : feature.tools);
		}
		this.workspace.select(feature.id);
		this.workspace.refresh();
		if (!existing) void this.model.rebuild(feature);
	}
}
