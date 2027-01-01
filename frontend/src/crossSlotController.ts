import { setBlocked, waitFor } from './blocked';
import { button, element, iconOptions, input } from './dom';
import { mircadIcons, slotReliefIcons } from './icons';
import { crossSlotStep } from './modelInputs';
import { defaultSlotRelief } from './modelProtocol';
import type { CrossSlotMade, CrossSlotStep, ModelResult, SlotReliefShape } from './modelProtocol';
import { toggleId } from './patternObjects';
import type { CrossSlotFeature, Feature } from './project';
import { RuleField } from './ruleField';
import { ensureSheetRule, minSheetSize, resolveSheetRule, validClearance, validSheetSize, withSheetRule } from './sheetRule';
import { isSlanted, reliefNames } from './tabSlotController';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedBodyIds'
	| 'selectedEdges' | 'selectedFeatureId' | 'show' | 'tool' | 'updateInspector' | 'view'
>;
type Side = 'above' | 'below';

const prompt = 'Select two or more sheets that cross each other.';
const sideNames: Record<Side, string> = { above: 'Cut from Above', below: 'Cut from Below' };
const sideIcons: Record<Side, string> = { above: mircadIcons.crossSlotAbove, below: mircadIcons.crossSlotBelow };
const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, useGrouping: false });

/** What was made, in a line: how many crossings, and how wide the slots are. */
export function crossSlotSummary({ crossings }: CrossSlotMade): string {
	const range = (sizes: readonly number[]) => {
		const [low, high] = [Math.min(...sizes), Math.max(...sizes)].map(size => format.format(size));
		return low === high ? low : `${low}–${high}`;
	};
	const angles = crossings.map(({ angle }) => angle);
	return [
		`${crossings.length} ${crossings.length === 1 ? 'crossing' : 'crossings'}`,
		`slots ${range(crossings.flatMap(({ slots }) => slots.map(([width]) => width)))} mm wide`,
		...angles.some(isSlanted) ? [`at\u00a0${range(angles)}°`] : [],
	].join(' · ');
}

/** Cross Slots: sheets that cross, each slotted half way so that one goes into the other. */
export class CrossSlotController {
	readonly toolButton = button('cross-slot-tool');
	readonly form = element<HTMLFormElement>('cross-slot-settings');
	private readonly ok = button('cross-slot-ok');
	private readonly status = element('cross-slot-status');
	private readonly clear = button('cross-slot-clear');
	private readonly side = iconOptions<Side>('cross-slot-side', sideNames, sideIcons);
	private readonly clearanceField = input('cross-slot-clearance');
	private readonly relief = iconOptions<SlotReliefShape>('cross-slot-relief', reliefNames, slotReliefIcons);
	private readonly cutter = input('cross-slot-cutter');
	private readonly summary = element('cross-slot-summary');
	private readonly warnings = element('cross-slot-warnings');
	private readonly clearance = new RuleField(this.clearanceField, () => this.ruleClearance(), () => {
		this.sync();
		this.workspace.featureValueControls.refresh();
	});
	private editing = false;
	/** The saved operation being edited. */
	feature: CrossSlotFeature | undefined;
	/** The sheets, in the order in which they were chosen. */
	bodies: readonly number[] = [];
	private preview: { key: string; request: number; done?: boolean; failure?: string } | undefined;
	private inFlight = false;
	/** What the last preview made, kept until the next one is ready. */
	private made: CrossSlotMade | undefined;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => workspace.chooseSketch(workspace.currentId);
		this.clear.onclick = () => this.choose([]);
		for (const field of [this.clearanceField, this.cutter]) field.oninput = () => this.sync();
		for (const control of [this.side, this.relief]) control.onchange = () => this.sync();
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	private ruleClearance(): number {
		const { project, parameterValues } = this.workspace.documents;
		return resolveSheetRule(project.sheetRule, parameterValues).rule.clearance;
	}

	private choose(bodies: readonly number[]): void {
		this.bodies = bodies;
		this.workspace.updateInspector(false);
	}

	/** Whether a body can be slotted: a solid of the part, and not a flat pattern. */
	private takes(id: number): boolean {
		const body = this.workspace.modelBuild.bodies.find(body => body.id === id);
		return Boolean(body && !body.flat && body.kind !== 'surface');
	}

	begin(feature?: CrossSlotFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('crossSlot', Boolean(feature)) || (workspace.tool === 'crossSlot' && this.feature === feature)) return;
		const picked = workspace.tool === 'select' ? workspace.selectedBodyIds().filter(id => this.takes(id)) : [];
		this.close();
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedFeatureId = feature?.id;
		workspace.profileSelection = [];
		workspace.sceneSelection = [];
		workspace.selectedEdges = [];
		workspace.tool = 'crossSlot';
		this.editing = true;
		this.feature = feature;
		this.bodies = feature?.bodies ?? [...new Set(picked)];
		this.form.reset();
		this.side.value = feature?.flip ? 'below' : 'above';
		this.clearance.load(feature?.clearance ?? null);
		const relief = feature?.slotRelief ?? defaultSlotRelief();
		this.relief.value = relief.shape;
		this.cutter.value = String(relief.cutter);
		workspace.restoreFeatureExpressions(feature);
		workspace.updateInspector();
	}

	private ready(): boolean {
		const { documents, modelBuild } = this.workspace;
		return !documents.isOpening && modelBuild.filletBaseRevision === modelBuild.revision && modelBuild.rolledBackFeatureId === this.feature?.id;
	}

	/** Takes a sheet, or leaves it out again. */
	pickBody(id: number): void {
		if (!this.editing || !this.ready()) return;
		if (!this.takes(id)) return this.workspace.show('Select solid sheets, not surfaces or flat patterns.', true);
		this.choose(toggleId([...this.bodies], id));
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(): CrossSlotFeature | string {
		const { workspace, feature, bodies } = this;
		if (bodies.length < 2) return bodies.length ? 'Select a sheet that crosses this one.' : prompt;
		const clearance = this.clearance.following ? null : workspace.fieldNumber(this.clearanceField);
		if (clearance !== null && !validClearance(clearance)) return 'Enter a clearance. It may be less than zero.';
		const shape = this.relief.value, size = workspace.fieldNumber(this.cutter);
		// A cutter that does not count now keeps its value, but must not stop the operation.
		const cutter = shape === 'none' && !validSheetSize(size) ? defaultSlotRelief().cutter : size;
		if (!validSheetSize(cutter)) return `Enter a cutter diameter of at least ${minSheetSize} mm.`;
		return {
			kind: 'cross_slot', id: feature?.id ?? workspace.newId(), ...(feature?.name ? { name: feature.name } : {}), bodies: [...bodies],
			flip: this.side.value === 'below', clearance, slotRelief: { shape, cutter }, suppressed: feature?.suppressed,
		};
	}

	private close(): void {
		if (!this.editing) return;
		this.editing = false;
		this.feature = undefined;
		this.bodies = [];
		this.preview = this.made = undefined;
		if (!this.workspace.previewHold) this.workspace.view?.setFilletPreview();
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace } = this;
		if (workspace.tool !== 'crossSlot' || workspace.documents.isOpening) return this.close();
		const ready = this.ready();
		if (ready && this.bodies.some(id => !this.takes(id))) this.bodies = this.bodies.filter(id => this.takes(id));
		if (this.bodies.length < 2) this.made = undefined;

		const draft = this.draft();
		const { project, parameterValues } = workspace.documents;
		const ruled = typeof draft === 'string' ? undefined : withSheetRule(draft, project.sheetRule, parameterValues);
		const problem = typeof draft === 'string' ? draft : ruled?.error;
		this.syncPreview(ready && ruled && !problem ? crossSlotStep(ruled.feature as CrossSlotFeature) : undefined);
		this.render();

		const { preview } = this;
		setBlocked(this.ok, !ready ? waitFor.model : problem ?? (preview?.done ? undefined : preview?.failure ?? waitFor.preview));
		if (!ready) return;
		if (problem) workspace.show(problem, this.bodies.length > 1);
		else if (preview?.failure) workspace.show(preview.failure, true);
		else if (preview?.done) workspace.show('Select more sheets, change the sizes, or select OK.');
	}

	private render(): void {
		const { bodies, made } = this;
		this.clearance.refresh();
		element('cross-slot-cutter-row').hidden = this.relief.value === 'none';
		this.status.textContent = !bodies.length ? 'Select in 3D' : bodies.length === 1 ? this.workspace.bodyName(bodies[0]) : `${bodies.length} selected`;
		this.status.classList.toggle('empty', !bodies.length);
		this.clear.hidden = !bodies.length;
		// What is said of the last preview stays while the next one is made.
		this.summary.textContent = made ? crossSlotSummary(made) : '';
		this.summary.hidden = !made;
		this.warnings.textContent = made?.warnings.join(' ') ?? '';
		this.warnings.hidden = !made?.warnings.length;
	}

	private syncPreview(step: CrossSlotStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest, previewHold, view } = this.workspace;
		if (!step) {
			this.preview = undefined;
			if (!previewHold) view?.setFilletPreview();
			return;
		}
		const key = JSON.stringify([modelBuild.revision, step]);
		if (this.preview?.key !== key) this.preview = { key, request: nextRequest() };
		// The last preview stays until the next one is ready. Values passed over in between are not built.
		if (this.inFlight || this.preview.done || this.preview.failure !== undefined) return;
		this.inFlight = true;
		modelWorker.send({ type: 'cross-slot-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	receivePreview(data: Extract<ModelResult, { type: 'cross-slot-preview' }>): void {
		this.inFlight = false;
		const { preview } = this;
		if (this.editing && preview?.request === data.request) {
			preview.done = Boolean(data.bodies);
			preview.failure = data.bodies ? undefined : data.failure ?? 'Nothing was made.';
			this.made = data.made;
			this.workspace.view?.setFilletPreview(data.bodies);
		}
		this.sync();
		if (this.editing) this.workspace.featureValueControls.refresh();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	private apply(): void {
		const { workspace, feature } = this;
		if (!this.editing || workspace.tool !== 'crossSlot' || this.ok.disabled || !this.preview?.done) return;
		const updated = this.draft();
		if (typeof updated === 'string') return;
		workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = workspace.checkpoint();
			const { features } = workspace.documents.project;
			if (feature) features[features.indexOf(feature as Feature)] = updated;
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
