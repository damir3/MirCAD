import { setBlocked, waitFor } from './blocked';
import { button, element, input, segmented } from './dom';
import { defaultFeatureName } from './featureName';
import { mircadIcons } from './icons';
import { bindIconMenu } from './inspectorIconFields';
import { faceIndex, refoldStep, unfoldStep } from './modelInputs';
import { sameFace } from './modelProtocol';
import type { BodyPick, EdgeToolPreviewBody, FacePick, ModelResult, RefoldStep, UnfoldStep } from './modelProtocol';
import { openUnfolds, type Feature, type RefoldFeature, type UnfoldFeature } from './project';
import { RuleField } from './ruleField';
import { ensureSheetRule, resolveSheetRule, validKFactor, withSheetRule } from './sheetRule';
import { missingSheetFace } from './sheetToolController';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedBodyIds' | 'selectedEdges' | 'selectedFaceRefs' | 'selectedFeatureId' | 'show' | 'timeline' | 'tool' | 'updateInspector' | 'view'
>;
type Preview = { key: string; request: number; body?: EdgeToolPreviewBody; failure?: string };

/** What Unfold and Refold share: opening, the preview of the sheet and saving. */
abstract class SheetFolding<Saved extends UnfoldFeature | RefoldFeature> {
	abstract readonly toolButton: HTMLButtonElement;
	abstract readonly form: HTMLFormElement;
	protected editing = false;
	/** The saved operation being edited. */
	feature: Saved | undefined;
	protected preview: Preview | undefined;
	private inFlight = false;
	/** Whether the faces that stand in the way are marked. */
	private marking = false;

	constructor(protected readonly workspace: Workspace, protected readonly tool: 'unfold' | 'refold') {}

	/** Leave whatever is open for this tool. */
	protected open(feature: Saved | undefined): void {
		const { workspace } = this;
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedFeatureId = feature?.id;
		workspace.profileSelection = [];
		workspace.sceneSelection = [];
		workspace.selectedEdges = [];
		workspace.tool = this.tool;
		this.editing = true;
		this.feature = feature;
	}

	protected close(): void {
		this.editing = false;
		this.mark();
		this.feature = undefined;
		this.preview = undefined;
		if (!this.workspace.previewHold) this.show();
	}

	protected ready(): boolean {
		const { documents, modelBuild } = this.workspace;
		return !documents.isOpening && modelBuild.filletBaseRevision === modelBuild.revision && modelBuild.rolledBackFeatureId === this.feature?.id;
	}

	/** Show the sheet as it will be, or as it is. */
	protected abstract show(body?: EdgeToolPreviewBody): void;
	protected abstract sheet(): number | undefined;
	abstract sync(): void;

	protected syncPreview(step: UnfoldStep | RefoldStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest, previewHold } = this.workspace;
		if (!step) {
			this.preview = undefined;
			this.mark();
			if (!previewHold) this.show();
			return;
		}
		const key = JSON.stringify([modelBuild.revision, step]);
		if (this.preview?.key !== key) this.preview = { key, request: nextRequest() };
		// The last preview stays until the next one is ready. Values passed over in between are not built.
		if (this.inFlight || this.preview.body || this.preview.failure !== undefined) return;
		this.inFlight = true;
		modelWorker.send({ type: 'unfold-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	receivePreview(data: Extract<ModelResult, { type: 'unfold-preview' }>): void {
		this.inFlight = false;
		if (this.editing && this.preview?.request === data.request) {
			this.preview.body = data.body;
			this.preview.failure = data.body ? undefined : data.failure ?? 'Nothing was made.';
			this.show(data.body);
			// Shows what stands in the way.
			this.mark(data.body ? undefined : data.faces);
		}
		if (this.editing) this.sync();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	private mark(faces: readonly number[] = []): void {
		const { view } = this.workspace;
		if (!faces.length && !this.marking) return;
		this.marking = faces.length > 0;
		const body = this.sheet();
		view?.setExternalHover(faces.length && body !== undefined ? { kind: 'feature', faces: faces.map(face => ({ body, face })), bodies: [] } : undefined);
	}

	/** Say what the tool waits for. `picking` when the problem is with what is chosen. */
	protected report(ok: HTMLButtonElement, problem: string | undefined, picking: boolean, done: string): void {
		const { preview, workspace } = this;
		const ready = this.ready();
		setBlocked(ok, !ready ? waitFor.model : problem ?? (preview?.body ? undefined : preview?.failure ?? waitFor.preview));
		if (!ready) return;
		if (problem) workspace.show(problem, picking);
		else if (preview?.failure) workspace.show(preview.failure, true);
		else if (preview?.body) workspace.show(done);
	}

	/** Save the operation. `change` makes the other changes that it calls for. */
	protected save(updated: Feature & Saved, hold: 'flatPattern' | 'fillet', change?: () => void): void {
		const { workspace, feature } = this;
		workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = workspace.checkpoint();
			const { features } = workspace.documents.project;
			if (feature) features[features.indexOf(feature as Feature)] = updated;
			else workspace.insertFeature(updated);
			change?.();
			workspace.history.record(before);
		}
		const wasRolledBack = workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) workspace.holdToolPreview(hold);
		workspace.tool = 'select';
		workspace.selectedFeatureId = updated.id;
		workspace.updateInspector();
		if (changed && !wasRolledBack) void workspace.modelBuild.rebuild(feature ? undefined : updated);
	}
}

const prompt = 'Select the flat face that stays as it is.';

/** Unfold: bends of a sheet laid flat where it is, to be cut across and bent back by Refold. */
export class UnfoldController extends SheetFolding<UnfoldFeature> {
	readonly toolButton = button('unfold-tool');
	readonly form = element<HTMLFormElement>('unfold-settings');
	private readonly ok = button('unfold-ok');
	private readonly status = element('unfold-face-status');
	private readonly clear = button('unfold-clear-face');
	private readonly bendMode = segmented<'all' | 'selected'>('unfold-bend-mode');
	private readonly bendStatus = element('unfold-bends-status');
	private readonly clearBends = button('unfold-clear-bends');
	private readonly kFactorField = input('unfold-k-factor');
	private readonly kFactor = new RuleField(this.kFactorField, () => this.ruleKFactor(), () => {
		this.sync();
		this.workspace.featureValueControls.refresh();
	});
	private face: FacePick | undefined;
	/** A face of each chosen bend; none for all of them. */
	private bends: FacePick[] = [];

	constructor(workspace: Workspace) {
		super(workspace, 'unfold');
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => workspace.chooseSketch(workspace.currentId);
		this.clear.onclick = () => {
			this.face = undefined;
			workspace.updateInspector(false);
		};
		this.bendMode.onchange = () => {
			if (this.bendMode.value === 'all') this.bends = [];
			workspace.updateInspector(false);
		};
		this.clearBends.onclick = () => {
			this.bends = [];
			this.bendMode.value = 'all';
			workspace.updateInspector(false);
		};
		this.kFactorField.oninput = () => this.sync();
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	private ruleKFactor(): number {
		const { project, parameterValues } = this.workspace.documents;
		return resolveSheetRule(project.sheetRule, parameterValues).rule.kFactor;
	}

	begin(feature?: UnfoldFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('unfold', Boolean(feature)) || (workspace.tool === 'unfold' && this.feature === feature)) return;
		const picked = feature ? [feature.face, ...feature.bends ?? []] : workspace.selectedFaceRefs();
		if (this.editing) this.close();
		this.open(feature);
		this.face = undefined;
		this.bends = [];
		if (feature) [this.face, ...this.bends] = picked;
		else for (const pick of picked) this.choose(pick);
		this.bendMode.value = this.bends.length ? 'selected' : 'all';
		this.form.reset();
		this.kFactor.load(feature?.kFactor ?? null);
		workspace.restoreFeatureExpressions(feature);
		workspace.updateInspector();
	}

	/** Take a face for the one that stays when it is flat, or for a bend when it is round. */
	private choose(pick: FacePick): void {
		const body = this.workspace.modelBuild.bodies.find(({ id }) => id === pick.body);
		const index = this.index(pick);
		if (!body || index < 0 || body.flat || body.kind === 'surface') return;
		const same = (other: FacePick) => other.body === pick.body && sameFace(other.face, pick.face);
		if (body.roundSurfaces?.[index]) {
			if (this.face && this.face.body !== pick.body) return this.workspace.show('Select bends of the same sheet as the fixed face.', true);
			this.bends = this.bends.some(same) ? this.bends.filter(bend => !same(bend)) : [...this.bends, pick];
		} else {
			this.face = this.face && same(this.face) ? undefined : pick;
			this.bends = this.bends.filter(bend => bend.body === pick.body);
		}
	}

	pickFace(pick: BodyPick): void {
		if (!this.editing || !this.ready() || pick.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === pick.body)?.faceKeys[pick.face];
		if (!face) return;
		const hadBends = this.bends.length > 0;
		this.choose({ body: pick.body, face });
		if (hadBends || this.bends.length) this.bendMode.value = this.bends.length ? 'selected' : 'all';
		this.workspace.updateInspector(false);
	}

	/** A chosen face in the model now. */
	private index(pick: FacePick): number {
		const body = this.workspace.modelBuild.bodies.find(body => body.id === pick.body);
		return body ? faceIndex(body, pick.face) : -1;
	}

	protected sheet(): number | undefined {
		return this.face?.body;
	}

	protected show(body?: EdgeToolPreviewBody): void {
		// The bent sheet stays in view, so that other bends can be picked on it.
		this.workspace.view?.setFlatPreview(body?.mesh);
	}

	protected close(): void {
		super.close();
		this.face = undefined;
		this.bends = [];
		this.workspace.view?.setFaceToolSelection('unfold', []);
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(): UnfoldFeature | string {
		const { workspace, feature, face, bends } = this;
		if (!face) return prompt;
		if (this.bendMode.value === 'selected' && !bends.length) return 'Select bends in 3D or choose All Bends.';
		const kFactor = this.kFactor.following ? null : workspace.fieldNumber(this.kFactorField);
		if (kFactor !== null && !validKFactor(kFactor)) return 'Enter a K factor from 0 to 1.';
		return { kind: 'unfold', id: feature?.id ?? workspace.newId(), ...(feature?.name ? { name: feature.name } : {}), face, bends: bends.length ? bends : null, kFactor, suppressed: feature?.suppressed };
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace, face, bends } = this;
		if (workspace.tool !== 'unfold' || workspace.documents.isOpening) return this.close();
		const ready = this.ready();
		this.kFactor.refresh();
		const found = ready ? [...face ? [face] : [], ...bends].map(pick => ({ body: pick.body, face: this.index(pick) })) : [];
		const missing = found.some(pick => pick.face < 0);
		const faceMissing = ready && face !== undefined && this.index(face) < 0;
		workspace.view?.setFaceToolSelection('unfold', found.filter(pick => pick.face >= 0));
		this.status.textContent = !face ? 'Select in 3D' : faceMissing ? 'Missing' : workspace.bodyName(face.body);
		this.status.classList.toggle('empty', !face || faceMissing);
		this.clear.hidden = !face;
		element('unfold-selection-row').hidden = this.bendMode.value === 'all';
		this.bendStatus.textContent = !bends.length ? 'Select in 3D' : missing && !faceMissing ? 'Missing' : `${bends.length} selected`;
		this.bendStatus.classList.toggle('empty', !bends.length);
		this.clearBends.hidden = !bends.length;

		const draft = this.draft();
		const { project, parameterValues } = workspace.documents;
		const ruled = typeof draft === 'string' ? undefined : withSheetRule(draft, project.sheetRule, parameterValues);
		const problem = missing ? missingSheetFace : typeof draft === 'string' ? draft : ruled?.error;
		this.syncPreview(ready && ruled && !problem ? unfoldStep(ruled.feature as UnfoldFeature) : undefined);
		this.report(this.ok, problem, face !== undefined, bends.length ? 'Select more bends, or select OK.' : 'Select bends to unfold only these, or select OK to unfold all of them.');
	}

	private apply(): void {
		const { workspace, feature } = this;
		if (!this.editing || workspace.tool !== 'unfold' || this.ok.disabled || !this.preview?.body) return;
		const updated = this.draft();
		if (typeof updated === 'string') return;
		this.save(updated, 'flatPattern', () => {
			const { project } = workspace.documents;
			for (const other of project.features) if (feature && other.kind === 'refold' && other.unfold === feature.id) other.body = updated.face.body;
			ensureSheetRule(project);
		});
	}
}

/** Refold: a sheet bent back as it was before an Unfold. */
export class RefoldController extends SheetFolding<RefoldFeature> {
	readonly toolButton = button('refold-tool');
	readonly form = element<HTMLFormElement>('refold-settings');
	private readonly ok = button('refold-ok');
	private readonly unfold = button('refold-unfold');

	constructor(workspace: Workspace & Pick<WorkspaceBindings, 'treeContextMenu'>) {
		super(workspace, 'refold');
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => workspace.chooseSketch(workspace.currentId);
		bindIconMenu(this.unfold, workspace.treeContextMenu, 'Bend Back', () => this.choices().map(choice => ({
			kind: 'action', ...this.option(choice),
			onSelect: () => {
				this.selectUnfold(choice);
				this.unfold.focus({ preventScroll: true });
				this.sync();
			},
		})));
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	/** The unfolded sheets there are to bend back. */
	private choices(): UnfoldFeature[] {
		const { documents: { project }, timeline } = this.workspace;
		return openUnfolds(project, this.feature ? project.features.indexOf(this.feature as Feature) : timeline.timelineActiveCount());
	}

	private option(choice: UnfoldFeature) {
		const { documents: { project }, bodyName } = this.workspace;
		const name = choice.name ?? defaultFeatureName(choice, project.features.indexOf(choice as Feature));
		return {
			id: String(choice.id), label: `${name} (${bodyName(choice.face.body)})`,
			icon: choice.bends?.length ? mircadIcons.unfoldSelected : mircadIcons.unfoldAll,
		};
	}

	private selectUnfold(choice?: UnfoldFeature): void {
		const { id, label, icon } = choice ? this.option(choice) : { id: '', label: 'Select Unfold', icon: mircadIcons.unfold };
		this.unfold.value = id;
		this.unfold.title = label;
		this.unfold.setAttribute('aria-label', `Bend Back: ${label}`);
		this.unfold.firstElementChild!.innerHTML = icon;
		this.unfold.lastElementChild!.textContent = label;
	}

	begin(feature?: RefoldFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('refold', Boolean(feature)) || (workspace.tool === 'refold' && this.feature === feature)) return;
		const picked = new Set(workspace.selectedBodyIds());
		if (this.editing) this.close();
		this.open(feature);
		const choices = this.choices();
		const chosen = feature ? choices.find(({ id }) => id === feature.unfold) : choices.findLast(({ face }) => picked.has(face.body)) ?? choices.at(-1);
		this.selectUnfold(chosen);
		workspace.updateInspector();
	}

	private chosen(): UnfoldFeature | undefined {
		return this.choices().find(({ id }) => String(id) === this.unfold.value);
	}

	protected sheet(): number | undefined {
		return this.chosen()?.face.body;
	}

	protected show(body?: EdgeToolPreviewBody): void {
		this.workspace.view?.setFilletPreview(body ? [body] : []);
	}

	private draft(): RefoldFeature | string {
		const { workspace, feature } = this, unfold = this.chosen();
		if (!unfold) return 'Select the Unfold to bend back.';
		return { kind: 'refold', id: feature?.id ?? workspace.newId(), ...(feature?.name ? { name: feature.name } : {}), unfold: unfold.id, body: unfold.face.body, suppressed: feature?.suppressed };
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace } = this;
		if (workspace.tool !== 'refold' || workspace.documents.isOpening) return this.close();
		const draft = this.draft();
		const problem = typeof draft === 'string' ? draft : undefined;
		this.syncPreview(this.ready() && typeof draft !== 'string' ? refoldStep(draft) : undefined);
		this.report(this.ok, problem, true, 'Select OK to bend the sheet back.');
	}

	private apply(): void {
		if (!this.editing || this.workspace.tool !== 'refold' || this.ok.disabled || !this.preview?.body) return;
		const updated = this.draft();
		if (typeof updated !== 'string') this.save(updated, 'fillet');
	}
}
