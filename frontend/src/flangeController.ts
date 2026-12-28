import { setBlocked, waitFor } from './blocked';
import { button, element, iconOptions, input, segmented, type SegmentedControl } from './dom';
import type { FlangeGizmoChange, FlangeGizmoState } from './flangeGizmo';
import { bendReliefIcons, cornerReliefIcons, mircadIcons, sheetCornerIcons } from './icons';
import { flangeStep, hemStep } from './modelInputs';
import { defaultHemAngle, maxFlangeAngle, maxHemAngle, minFlangeAngle, minHemAngle, sameEdgePick } from './modelProtocol';
import type { EdgePick, FlangeFrame, FlangeMeasure, FlangePosition, FlangeStep, HemType, ModelResult } from './modelProtocol';
import type { Feature, FlangeFeature, HemFeature } from './project';
import { RuleField } from './ruleField';
import { ensureSheetRule, minSheetSize, resolveSheetRule, validFlangeAngle, validFlangeOffset, validHemAngle, validSheetSize, withSheetRule } from './sheetRule';
import { reliefNames, sheetCornerNames, type Relief, type ReliefShape, type SheetCorner } from './sheetRule';
import type { SelectionMode } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'hasEdge' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedEdges' | 'selectedFeatureId' | 'show' | 'tool' | 'updateInspector' | 'view'
>;

const prompt = 'Select straight edges of the flat faces of a sheet.';
const titles = { flange: 'Flange', hem: 'Hem' } as const;

/** A choice an operation leaves to the rule with its first option, which tells what the rule has now. */
class RuleSelect<T extends SheetCorner | ReliefShape> {
	private readonly control: SegmentedControl<T | 'rule'>;
	private readonly followed: HTMLButtonElement;

	constructor(id: string, private readonly names: Record<T, string>, icons: Record<T, string>, changed: () => void) {
		this.control = iconOptions<T | 'rule'>(id, { rule: 'Rule', ...names }, { rule: mircadIcons.sheetRule, ...icons });
		this.followed = this.control.element.querySelector<HTMLButtonElement>('[data-value="rule"]')!;
		this.control.onchange = changed;
	}

	/** What is chosen, or `null` for what the rule has. */
	get value(): T | null {
		return this.control.value === 'rule' ? null : this.control.value;
	}

	set value(value: T | null) {
		this.control.value = value ?? 'rule';
	}

	refresh(ruleValue: T): void {
		const label = `Rule: ${this.names[ruleValue]}`;
		if (this.followed.title === label) return;
		this.followed.title = label;
		this.followed.setAttribute('aria-label', label);
	}
}

/** Flange and Hem: walls bent up from edges of a sheet, or folded over it. */
export class FlangeController {
	readonly toolButton = button('flange-tool');
	readonly hemTool = button('hem-tool');
	readonly form = element<HTMLFormElement>('flange-settings');
	private readonly ok = button('flange-ok');
	private readonly status = element('flange-edge-status');
	private readonly clear = button('flange-clear-edges');
	private readonly hemType = segmented<HemType>('flange-hem-type');
	private readonly length = input('flange-length');
	private readonly measure = segmented<FlangeMeasure>('flange-measure');
	private readonly angle = input('flange-angle');
	private readonly position = segmented<FlangePosition>('flange-position');
	private readonly hemPosition = segmented<FlangePosition>('hem-position');
	private readonly direction = segmented<'default' | 'flipped'>('flange-flip');
	private readonly offsets = [input('flange-offset-start'), input('flange-offset-end')] as const;
	private readonly radiusField = input('flange-radius');
	private readonly gapField = input('flange-gap');
	private readonly radius = new RuleField(this.radiusField, () => this.rule().radius, () => this.ruleSwitched());
	private readonly gap = new RuleField(this.gapField, () => this.rule().gap, () => this.ruleSwitched());
	private readonly corner = new RuleSelect('flange-corner', sheetCornerNames, sheetCornerIcons, () => this.sync());
	private readonly cornerRelief = new RuleSelect('flange-corner-relief', reliefNames, cornerReliefIcons, () => this.ruleSwitched());
	private readonly cornerReliefSize = input('flange-corner-relief-size');
	private readonly bendRelief = new RuleSelect('flange-bend-relief', reliefNames, bendReliefIcons, () => this.ruleSwitched());
	private readonly bendReliefSize = input('flange-bend-relief-size');
	/** What only matters where two walls meet. */
	private readonly cornerRows = ['flange-corner-row', 'flange-gap-row', 'flange-corner-relief-row'].map(id => element(id));
	/** What a Hem has no say in. */
	private readonly wallRows = ['flange-measure-row', 'flange-position-row', 'flange-bend-relief-row'].map(id => element(id));
	private editing: keyof typeof titles | undefined;
	/** The saved operation being edited. */
	feature: FlangeFeature | HemFeature | undefined;
	edges: EdgePick[] = [];
	/** Edges of the edited operation that the model no longer has, taken out of its selection. */
	private dropped = 0;
	private preview: { key: string; request: number; step: FlangeStep; done?: boolean; failure?: string } | undefined;
	private inFlight = false;
	/** Where the wall of the edge selected last is, and how much of its length its bend took. */
	private placed: { frame: FlangeFrame; bend: number } | undefined;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.begin('flange');
		this.hemTool.onclick = () => this.begin('hem');
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
		this.clear.onclick = () => {
			this.edges = [];
			this.workspace.updateInspector(false);
		};
		for (const field of [this.length, this.angle, this.radiusField, this.gapField, ...this.offsets, this.cornerReliefSize, this.bendReliefSize]) {
			field.oninput = () => this.sync();
		}
		for (const control of [this.hemType, this.measure, this.position, this.hemPosition, this.direction]) control.onchange = () => this.sync();
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	private rule() {
		const { project, parameterValues } = this.workspace.documents;
		return resolveSheetRule(project.sheetRule, parameterValues).rule;
	}

	/** Values that the panel shows in a different way have changed along with their source. */
	private ruleSwitched(): void {
		this.sync();
		this.workspace.featureValueControls.refresh();
	}

	editFeature(feature: FlangeFeature | HemFeature): void {
		this.begin(feature.kind, feature);
	}

	private begin(tool: keyof typeof titles, feature?: FlangeFeature | HemFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen(tool, Boolean(feature)) || (workspace.tool === tool && this.feature === feature)) return;
		const edges = feature?.edges ?? (workspace.tool === 'select' ? workspace.selectedEdges.filter(({ edge }) => !('border' in edge)) : []);
		this.close();
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedFeatureId = feature?.id;
		workspace.profileSelection = [];
		workspace.sceneSelection = [];
		workspace.selectedEdges = [];
		workspace.tool = tool;
		this.editing = tool;
		this.feature = feature;
		this.edges = [...edges];
		this.form.reset();
		element('flange-title').textContent = titles[tool];
		this.form.querySelector('.inspector-card-title .mircad-icon')!.innerHTML = mircadIcons[tool];
		for (const row of this.wallRows) row.hidden = tool === 'hem';
		const wall = feature?.kind === 'flange' ? feature : undefined;
		element('flange-hem-type-row').hidden = tool !== 'hem';
		element('hem-position-row').hidden = tool !== 'hem';
		const [min, max] = tool === 'hem' ? [minHemAngle, maxHemAngle] : [minFlangeAngle, maxFlangeAngle];
		this.angle.min = String(min);
		this.angle.max = String(max);
		if (tool === 'hem') {
			this.length.value = '10';
			this.angle.value = String(defaultHemAngle);
		}
		this.measure.value = wall?.measure ?? 'outer';
		this.position.value = wall?.position ?? 'inside';
		this.hemType.value = feature?.kind === 'hem' ? feature.type : 'open';
		this.hemPosition.value = feature?.kind === 'hem' ? feature.position : 'inside';
		this.direction.value = feature?.flip ? 'flipped' : 'default';
		if (feature) {
			this.angle.value = String(feature.angle);
			this.length.value = String(feature.length);
			this.offsets.forEach((field, end) => { field.value = String(feature.offsets[end]); });
		}
		this.radius.load(feature?.radius ?? null);
		this.gap.load(feature?.gap ?? null);
		this.corner.value = wall?.corner ?? null;
		this.loadRelief(this.cornerRelief, this.cornerReliefSize, wall?.cornerRelief ?? null, this.rule().cornerRelief);
		this.loadRelief(this.bendRelief, this.bendReliefSize, wall?.bendRelief ?? null, this.rule().bendRelief);
		workspace.restoreFeatureExpressions(feature);
		workspace.updateInspector();
	}

	private loadRelief(shape: RuleSelect<ReliefShape>, size: HTMLInputElement, own: Relief | null, rule: Relief): void {
		shape.value = own?.shape ?? null;
		size.value = String((own ?? rule).size);
	}

	/** A relief of the operation's own. One that is off keeps a size, but that must not stop the operation. */
	private readRelief(shape: RuleSelect<ReliefShape>, size: HTMLInputElement, rule: Relief): Relief | null {
		if (shape.value === null) return null;
		const width = this.workspace.fieldNumber(size);
		return { shape: shape.value, size: shape.value === 'none' && !validSheetSize(width) ? rule.size : width };
	}

	private ready(): boolean {
		const { documents, modelBuild } = this.workspace;
		return !documents.isOpening && modelBuild.filletBaseRevision === modelBuild.revision && modelBuild.rolledBackFeatureId === this.feature?.id;
	}

	pickEdge(pick: EdgePick, mode: SelectionMode): void {
		if (!this.editing || !this.ready()) return;
		if ('border' in pick.edge) {
			this.workspace.show('Select edges between two faces. An open edge has only one.', true);
			return;
		}
		const chosen = this.edges.some(edge => sameEdgePick(edge, pick));
		if (mode === 'replace') this.edges = [pick];
		else if (!chosen) this.edges = [...this.edges, pick];
		else if (mode === 'toggle') this.edges = this.edges.filter(edge => !sameEdgePick(edge, pick));
		this.workspace.updateInspector(false);
	}

	handleGizmo(change: FlangeGizmoChange): void {
		if (!this.editing || this.workspace.tool !== this.editing) return;
		if ('length' in change) this.length.value = String(change.length);
		else this.angle.value = String(change.angle);
		this.sync();
		this.workspace.featureValueControls.refresh();
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(): FlangeFeature | HemFeature | string {
		const { workspace, feature } = this;
		if (!this.edges.length) return prompt;
		const number = (field: HTMLInputElement) => workspace.fieldNumber(field);
		const rule = this.rule();
		let length = number(this.length), angle = number(this.angle);
		let radius = this.radius.following ? null : number(this.radiusField);
		let gap = this.gap.following ? null : number(this.gapField);
		const offsets: [number, number] = [number(this.offsets[0]), number(this.offsets[1])];
		const hem = this.editing === 'hem';
		const cornerRelief = this.readRelief(this.cornerRelief, this.cornerReliefSize, rule.cornerRelief);
		const bendRelief = this.readRelief(this.bendRelief, this.bendReliefSize, rule.bendRelief);
		const type = hem ? this.hemType.value : undefined;
		// What the type has no use for is not shown, so it must not stop the operation.
		if (type === 'rolled' && !validSheetSize(length)) length = 10;
		if (type && type !== 'rolled' && !validHemAngle(angle)) angle = defaultHemAngle;
		if (type === 'flat' && radius !== null && !validSheetSize(radius)) radius = null;
		if (!validSheetSize(length)) return `Enter a length of at least ${minSheetSize} mm.`;
		if (!hem && !validFlangeAngle(angle)) return `Enter an angle from ${minFlangeAngle}° to ${maxFlangeAngle}°.`;
		if (hem && !validHemAngle(angle)) return `Enter an angle from ${minHemAngle}° to ${maxHemAngle}°.`;
		if (radius !== null && !validSheetSize(radius)) return `Enter a bend radius of at least ${minSheetSize} mm.`;
		if (!offsets.every(validFlangeOffset)) return 'Enter offsets of zero or more.';
		if (gap !== null && !validFlangeOffset(gap)) {
			// One wall has no gap, and does not show it.
			if (this.edges.length > 1) return 'Enter a gap of zero or more.';
			gap = null;
		}
		const common = {
			id: feature?.id ?? workspace.newId(), ...(feature?.name ? { name: feature.name } : {}), edges: this.edges, length,
			position: hem ? this.hemPosition.value : this.position.value, flip: this.direction.value === 'flipped',
		};
		if (type) return { kind: 'hem', ...common, type, angle, radius, offsets, gap, suppressed: feature?.suppressed };
		if ([cornerRelief, bendRelief].some(relief => relief && !validSheetSize(relief.size))) return `Enter a relief size of at least ${minSheetSize} mm.`;
		return {
			kind: 'flange', ...common, measure: this.measure.value, angle, radius,
			offsets, gap, corner: this.corner.value, cornerRelief, bendRelief, suppressed: feature?.suppressed,
		};
	}

	private close(): void {
		if (!this.editing) return;
		this.editing = undefined;
		this.feature = undefined;
		this.edges = [];
		this.dropped = 0;
		this.preview = undefined;
		this.placed = undefined;
		this.workspace.view?.setFlangeGizmo(undefined);
		if (!this.workspace.previewHold) this.workspace.view?.setFilletPreview();
	}

	private dropMissingEdges(): void {
		const kept = this.edges.filter(this.workspace.hasEdge);
		this.dropped += this.edges.length - kept.length;
		if (kept.length !== this.edges.length) this.edges = kept;
	}

	private withDropped(message: string): string {
		if (!this.dropped) return message;
		return `${this.dropped} ${this.dropped === 1 ? 'edge was' : 'edges were'} not found and removed from the selection. ${message}`;
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace } = this;
		if (workspace.tool !== this.editing || workspace.documents.isOpening) return this.close();
		const hem = this.editing === 'hem';
		const type = hem ? this.hemType.value : undefined;
		const ready = this.ready();
		if (ready) this.dropMissingEdges();

		const rule = this.rule();
		this.radius.refresh();
		this.gap.refresh();
		this.corner.refresh(rule.corner);
		this.cornerRelief.refresh(rule.cornerRelief.shape);
		this.bendRelief.refresh(rule.bendRelief.shape);
		const count = this.edges.length;
		element('flange-length-row').hidden = type === 'rolled';
		element('flange-angle-row').hidden = hem && type !== 'rolled';
		element('flange-radius-row').hidden = type === 'flat';
		for (const row of this.cornerRows) row.hidden = count < 2 || (hem && row.id !== 'flange-gap-row');
		const sized = (relief: RuleSelect<ReliefShape>) => relief.value !== null && relief.value !== 'none';
		element('flange-corner-relief-size-row').hidden = hem || count < 2 || !sized(this.cornerRelief);
		element('flange-bend-relief-size-row').hidden = hem || !sized(this.bendRelief);
		this.status.textContent = count ? `${count} selected` : 'Select in 3D';
		this.status.classList.toggle('empty', !count);
		this.clear.hidden = !count;

		const draft = this.draft();
		const { project, parameterValues } = workspace.documents;
		const ruled = typeof draft === 'string' ? undefined : withSheetRule(draft, project.sheetRule, parameterValues);
		const problem = typeof draft === 'string' ? draft : ruled?.error;
		this.syncPreview(ready && ruled && !problem ? (ruled.feature.kind === 'hem' ? hemStep(ruled.feature) : flangeStep(ruled.feature as FlangeFeature)) : undefined);
		if (!count) this.placed = undefined;
		this.syncGizmo();

		const { preview } = this;
		setBlocked(this.ok, !ready ? waitFor.model : problem ?? (preview?.done ? undefined : preview?.failure ?? waitFor.preview));
		if (!ready) return;
		if (problem) workspace.show(this.withDropped(problem), count > 0);
		else if (preview?.failure) workspace.show(this.withDropped(preview.failure), true);
		else if (preview?.done) workspace.show(this.withDropped(`Drag the ${!hem ? 'arrow or the dial' : type === 'rolled' ? 'dial' : 'arrow'}, select more edges, or select OK.`));
	}

	private syncGizmo(): void {
		const { placed, workspace } = this;
		const type = this.editing === 'hem' ? this.hemType.value : undefined;
		const rolled = type === 'rolled';
		// A handle stands on the hem that is shown, which may still be one of another type.
		const shown = placed && (!type || rolled === !placed.frame.fold);
		const length = rolled ? 1 : workspace.fieldNumber(this.length), angle = type && !rolled ? maxFlangeAngle : workspace.fieldNumber(this.angle);
		const radius = type === 'flat' ? 0 : workspace.fieldNumber(this.radiusField);
		const only: Partial<FlangeGizmoState> = rolled ? { only: 'angle', angles: [minHemAngle, maxHemAngle] } : type ? { only: 'length' } : {};
		workspace.view?.setFlangeGizmo(shown && [length, angle, radius].every(Number.isFinite) ? { ...placed, length, angle, radius, ...only } : undefined);
	}

	private syncPreview(step: FlangeStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest, previewHold, view } = this.workspace;
		if (!step) {
			this.preview = undefined;
			if (!previewHold) view?.setFilletPreview();
			return;
		}
		const key = JSON.stringify([modelBuild.revision, step]);
		if (this.preview?.key !== key) this.preview = { key, step, request: nextRequest() };
		// The last preview stays until the next one is ready. Values passed over in between are not built.
		if (this.inFlight || this.preview.done || this.preview.failure !== undefined) return;
		this.inFlight = true;
		modelWorker.send({ type: 'flange-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	receivePreview(data: Extract<ModelResult, { type: 'flange-preview' }>): void {
		this.inFlight = false;
		if (this.editing && this.preview?.request === data.request) {
			this.preview.done = Boolean(data.bodies);
			this.preview.failure = data.bodies ? undefined : data.failure ?? 'Nothing was made.';
			if (data.frame) this.placed = { frame: data.frame, bend: this.preview.step.length - data.frame.straight };
			this.workspace.view?.setFilletPreview(data.bodies);
		}
		this.sync();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	private apply(): void {
		const { workspace } = this;
		if (!this.editing || workspace.tool !== this.editing || this.ok.disabled || !this.preview?.done) return;
		const updated = this.draft() as Feature & (FlangeFeature | HemFeature) | string;
		if (typeof updated === 'string') return;
		workspace.saveFeatureExpressions(updated);
		const { feature } = this;
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = workspace.checkpoint();
			const { features } = workspace.documents.project;
			if (feature) features[features.indexOf(feature)] = updated;
			else workspace.insertFeature(updated);
			ensureSheetRule(workspace.documents.project);
			workspace.history.record(before);
		}
		const wasRolledBack = workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) workspace.holdToolPreview('fillet');
		workspace.tool = 'select';
		workspace.selectedFeatureId = updated.id;
		workspace.updateInspector();
		if (changed && !wasRolledBack) void workspace.modelBuild.rebuild(feature ? undefined : updated);
	}
}
