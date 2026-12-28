import { setBlocked, waitFor } from './blocked';
import { CuttingTools, isEndlessTool } from './cuttingTool';
import type { BodyPick, ModelResult, SplitBodyPreviewBody, SplitBodyStep } from './modelProtocol';
import type { SplitBodyFeature, SplitBodyFeatureTool } from './project';
import type { SplitToolPickTarget } from './viewport';
import { button, element, input } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyMaterials' | 'bodyName' | 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion'
	| 'documents' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker'
	| 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks'
	| 'sceneSelection' | 'selectedBodyIds' | 'selectedEdges' | 'selectedFeatureId' | 'show'
	| 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession' | 'tool' | 'updateInspector' | 'view'
>;

export class SplitBodyController {
	readonly splitBodyTool = button('split-body-tool');
	readonly splitBodySettings = element<HTMLFormElement>('split-body-settings');
	private readonly pickBodiesButton = button('split-body-pick-bodies');
	private readonly clearBodiesButton = button('split-body-clear-bodies');
	private readonly pickToolButton = button('split-body-pick-tool');
	private readonly clearToolButton = button('split-body-clear-tool');
	private readonly extendRow = element('split-body-extend-row');
	private readonly extendCheckbox = input('split-body-extend');
	private readonly status = element('split-body-preview-status');
	readonly applyButton = button('split-body');
	readonly missingTool = 'The splitting tool is missing or ambiguous. Select it again.';

	splitEdit: {
		feature?: SplitBodyFeature;
		bodies: number[];
		tool?: SplitBodyFeatureTool;
		extendTool: boolean;
		picking: 'bodies' | 'tool';
	} | undefined;

	private preview: {
		key: string;
		request: number;
		step: SplitBodyStep;
		bodies?: SplitBodyPreviewBody[];
		ready?: boolean;
		failure?: string;
	} | undefined;

	private inFlight = false;
	private readonly tools: CuttingTools;

	constructor(private readonly workspace: Workspace) {
		this.tools = new CuttingTools(workspace);
		this.splitBodyTool.onclick = () => this.beginSplitBody();
		button('cancel-split-body').onclick = () => this.cancelSplitBody();
		this.pickBodiesButton.onclick = () => {
			if (this.splitEdit) this.splitEdit.picking = 'bodies';
			this.workspace.updateInspector(false);
		};
		this.pickToolButton.onclick = () => {
			if (this.splitEdit) this.splitEdit.picking = 'tool';
			this.workspace.updateInspector(false);
		};
		this.clearBodiesButton.onclick = () => {
			if (this.splitEdit) {
				this.splitEdit.bodies = [];
				this.splitEdit.picking = 'bodies';
			}
			this.workspace.updateInspector(false);
		};
		this.clearToolButton.onclick = () => {
			if (this.splitEdit) {
				this.splitEdit.tool = undefined;
				this.splitEdit.picking = 'tool';
			}
			this.workspace.updateInspector(false);
		};
		this.extendCheckbox.onchange = () => {
			if (this.splitEdit) this.splitEdit.extendTool = this.extendCheckbox.checked;
			this.syncSplitBody();
		};
		this.splitBodySettings.onsubmit = event => {
			event.preventDefault();
			this.applySplitBody();
		};
	}

	beginSplitBody(feature?: SplitBodyFeature): void {
		if (!this.workspace.modelTools.canOpen('splitBody', Boolean(feature))
			|| (this.workspace.tool === 'splitBody' && this.splitEdit?.feature === feature)) return;
		const preselected = feature ? [] : this.workspace.selectedBodyIds(true);
		this.splitEdit = {
			feature,
			bodies: feature ? [...feature.bodies] : preselected,
			tool: feature?.tool,
			extendTool: feature?.extendTool ?? true,
			picking: !feature && preselected.length > 0 ? 'tool' : 'bodies',
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'splitBody';
		this.splitBodySettings.reset();
		this.extendCheckbox.checked = this.splitEdit.extendTool;
		this.workspace.updateInspector();
	}

	cancelSplitBody(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'splitBody' || this.workspace.documents.isOpening) return false;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.splitEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.splitEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	/** A body clicked in the viewport as one to split, or in the tree as what the panel asks for. */
	pickBody(id: number): void {
		const edit = this.splitEdit;
		if (!edit || !this.baseReady() || !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		if (edit.picking === 'tool') return this.setTool({ kind: 'body', body: id });
		if (edit.tool?.kind === 'body' && edit.tool.body === id) {
			this.workspace.show('This body is the splitting tool. Select another one to split.', true);
			return;
		}
		edit.bodies = edit.bodies.includes(id)
			? edit.bodies.filter(body => body !== id)
			: [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickTool(target: SplitToolPickTarget): void {
		if (!this.splitEdit || !this.baseReady()) return;
		// A surface of several faces cuts with all of them. A single face can run on past its ends.
		const body = target.kind === 'face' ? this.workspace.modelBuild.bodies.find(entry => entry.id === target.pick.body) : undefined;
		const tool = body?.kind === 'surface' && body.faceKeys.length > 1 ? { kind: 'body' as const, body: body.id } : this.tools.picked(target);
		if (tool) this.setTool(tool);
	}

	private setTool(tool: SplitBodyFeatureTool): void {
		const edit = this.splitEdit!;
		if (tool.kind === 'body') edit.bodies = edit.bodies.filter(body => body !== tool.body);
		edit.tool = tool;
		edit.picking = 'bodies';
		this.workspace.updateInspector(false);
	}

	/** What is chosen, to mark in the viewport and the tree. */
	selection(): BodyPick[] {
		const edit = this.splitEdit;
		if (!edit || this.workspace.tool !== 'splitBody') return [];
		return [...edit.bodies.map(body => ({ body })), ...(edit.tool?.kind === 'body' ? [{ body: edit.tool.body }] : [])];
	}

	selectedConstructionId(): number | undefined {
		return this.workspace.tool === 'splitBody' && this.splitEdit?.tool?.kind === 'construction'
			? this.splitEdit.tool.id
			: undefined;
	}

	private syncPreview(step?: SplitBodyStep): void {
		if (!step) {
			this.preview = undefined;
			if (!this.workspace.previewHold) this.workspace.view?.setSplitBodyPreview();
			return;
		}
		const key = JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (this.preview?.key !== key) {
			this.preview = { key, step, request: this.workspace.nextRequest() };
			if (!this.workspace.previewHold) this.workspace.view?.setSplitBodyPreview();
		}
		if (this.inFlight || this.preview.ready !== undefined) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({
			type: 'split-body-preview',
			request: this.preview.request,
			steps: this.workspace.modelBuild.builtSteps,
			step,
		});
	}

	receiveSplitBodyPreview(data: Extract<ModelResult, { type: 'split-body-preview' }>): void {
		this.inFlight = false;
		if (this.preview?.request === data.request && this.workspace.tool === 'splitBody' && !this.workspace.documents.isOpening) {
			this.preview.ready = Boolean(data.bodies?.length);
			this.preview.bodies = data.bodies;
			this.preview.failure = data.failure;
			const hiddenBodies = this.preview.step.bodies;
			this.workspace.view?.setSplitBodyPreview(data.bodies ?? [], hiddenBodies);
		}
		this.syncSplitBody();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	syncSplitBody(): void {
		const edit = this.workspace.tool === 'splitBody' && !this.workspace.documents.isOpening ? this.splitEdit : undefined;
		if (!edit && !this.splitEdit) return;
		const tool = edit?.tool;
		const shown = this.tools.shown(tool, Boolean(edit?.extendTool));
		this.workspace.view?.setSplitBodyState(shown.face, shown.plane, shown.curve, edit?.bodies ?? []);

		if (!edit) {
			this.splitEdit = undefined;
			this.syncPreview();
			return;
		}

		const ready = this.baseReady();
		const available = new Set(this.workspace.modelBuild.bodies.map(body => body.id));
		const missingBody = ready && edit.bodies.some(id => !available.has(id));
		const missingTool = ready && this.tools.missing(tool);

		const isInfinitePlane = isEndlessTool(tool);
		this.extendRow.hidden = isInfinitePlane;
		this.extendCheckbox.checked = edit.extendTool;

		const canResolve = ready && !missingBody && !missingTool && edit.bodies.length > 0 && tool !== undefined;
		const stepTool = canResolve ? this.tools.resolved(tool) : undefined;
		const step: SplitBodyStep | undefined = stepTool && {
			kind: 'split_body', id: edit.feature?.id ?? this.workspace.newId(), bodies: [...edit.bodies],
			tool: stepTool, extendTool: isInfinitePlane || edit.extendTool,
		};

		this.syncPreview(step);

		this.pickBodiesButton.textContent = edit.bodies.length === 1
			? this.workspace.bodyName(edit.bodies[0])
			: edit.bodies.length > 1 ? `${edit.bodies.length} selected` : 'Select bodies';
		this.pickBodiesButton.title = edit.bodies.map(id => this.workspace.bodyName(id)).join(', ');
		this.pickBodiesButton.classList.toggle('empty', !edit.bodies.length);
		this.pickBodiesButton.setAttribute('aria-pressed', String(edit.picking === 'bodies'));
		this.clearBodiesButton.hidden = !edit.bodies.length;

		this.pickToolButton.textContent = this.tools.label(tool);
		this.pickToolButton.classList.toggle('empty', !tool);
		this.pickToolButton.setAttribute('aria-pressed', String(edit.picking === 'tool'));
		this.clearToolButton.hidden = !tool;

		const error = missingBody ? 'A selected body is unavailable. Select bodies again.'
			: missingTool ? this.missingTool
			: this.preview?.failure;
		const previewCount = this.preview?.bodies?.length;
		const message = error
			?? (this.preview && this.preview.ready === undefined
				? 'Calculating preview…'
				: previewCount ? `Splits into ${previewCount} bodies.` : '');
		this.status.textContent = message;
		this.status.hidden = !message;
		this.status.toggleAttribute('data-error', Boolean(error));

		if (error) this.workspace.show(error, true);
		else if (ready && edit.picking === 'tool') this.workspace.show('Select a surface, face, plane, or sketch curve as the splitting tool.');
		else if (ready && !edit.bodies.length) this.workspace.show('Select bodies to split in the viewport or tree.');
		else if (ready && !tool) this.workspace.show('Select a splitting tool.');
		else if (ready && this.preview?.ready) this.workspace.show(`Select OK to create ${previewCount} bodies.`);

		setBlocked(this.applyButton, step && this.preview?.ready ? undefined
			: !ready ? waitFor.model
			: error ? error
			: !edit.bodies.length ? 'Select bodies to split.'
			: !tool ? 'Select a splitting tool.' : waitFor.preview);
	}

	applySplitBody(): void {
		const edit = this.splitEdit;
		const preview = this.preview;
		if (this.workspace.tool !== 'splitBody' || this.workspace.documents.isOpening || !edit || !edit.tool || !preview?.ready || this.applyButton.disabled) return;
		const previous = edit.feature;
		const updated: SplitBodyFeature = {
			kind: 'split_body',
			id: preview.step.id,
			bodies: [...edit.bodies],
			tool: this.tools.saved(edit.tool),
			extendTool: isEndlessTool(edit.tool) || edit.extendTool,
			...(previous?.name ? { name: previous.name } : {}),
			...(previous?.suppressed ? { suppressed: previous.suppressed } : {}),
		};
		const changed = !previous
			|| JSON.stringify(previous.bodies) !== JSON.stringify(updated.bodies)
			|| JSON.stringify(previous.tool) !== JSON.stringify(updated.tool)
			|| previous.extendTool !== updated.extendTool;

		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) {
				const index = this.workspace.documents.project.features.indexOf(previous);
				if (index >= 0) this.workspace.documents.project.features[index] = updated;
			} else {
				this.workspace.insertFeature(updated);
			}
			// Copy source body's material onto every newly created fragment.
			const existingMaterials = this.workspace.documents.project.bodyMaterials;
			if (existingMaterials && preview.bodies) {
				for (const fragment of preview.bodies) {
					if (fragment.id === fragment.sourceBody) continue;
					const sourceMat = existingMaterials[fragment.sourceBody];
					if (sourceMat !== undefined && existingMaterials[fragment.id] === undefined) {
						existingMaterials[fragment.id] = sourceMat;
					}
				}
			}
			// If a source body had a custom name before a new split, name its pieces <name>-1, <name>-2, ...
			const existingNames = this.workspace.documents.project.bodyNames;
			if (!previous && existingNames && preview.bodies) {
				const bySource = new Map<number, number[]>();
				for (const fragment of preview.bodies) {
					if (fragment.id === fragment.sourceBody) continue;
					const list = bySource.get(fragment.sourceBody) ?? [];
					list.push(fragment.id);
					bySource.set(fragment.sourceBody, list);
				}
				for (const [sourceId, createdIds] of bySource) {
					const custom = existingNames[sourceId];
					if (!custom) continue;
					createdIds.sort((a, b) => a - b);
					existingNames[sourceId] = `${custom}-1`;
					createdIds.forEach((createdId, index) => {
						if (!existingNames[createdId]) existingNames[createdId] = `${custom}-${index + 2}`;
					});
				}
			}
			this.workspace.history.record(before);
			this.workspace.bodyMaterials.syncViewportBodyMaterials();
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('splitBody');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}
}
