import { setBlocked, waitFor } from './blocked';
import { button, element, input, segmented } from './dom';
import type { FlangeGizmoChange } from './flangeGizmo';
import { maxFlangeAngle, minFlangeAngle, sketchCurves, sketchPoint } from './modelProtocol';
import type { BendLinePosition, BendStep, FlangeFrame, ModelResult } from './modelProtocol';
import type { BendFeature, Feature } from './project';
import { RuleField } from './ruleField';
import { bendAllowance, ensureSheetRule, minSheetSize, resolveSheetRule, validFlangeAngle, validKFactor, validSheetSize, withSheetRule } from './sheetRule';
import { bendStep, type PlacedSketch } from './surfaceCurves';
import type { SweepPathPick } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'canReferenceProfileFeature' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedEdges' | 'selectedFeatureId' | 'selectedSketch' | 'selectedSketchLine' | 'show' | 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession'
	| 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

/** A Bend whose sheet may not be known yet: the kernel finds the one the line is on. */
type Draft = Omit<BendFeature, 'body'> & { body: number | null };

const prompt = 'Select a sketch line on a flat side of a sheet, across it.';
const allowanceFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });
const notALine = 'A sheet bends along a straight line only. Select a line.';

/** Bend: a sheet bent along a sketch line on it. */
export class BendController {
	readonly toolButton = button('bend-tool');
	readonly form = element<HTMLFormElement>('bend-settings');
	private readonly ok = button('bend-ok');
	private readonly status = element('bend-line-status');
	private readonly clear = button('bend-clear-line');
	private readonly angle = input('bend-angle');
	private readonly radiusField = input('bend-radius');
	private readonly kFactorField = input('bend-k-factor');
	private readonly radius = new RuleField(this.radiusField, () => this.rule().radius, () => this.ruleSwitched());
	private readonly kFactor = new RuleField(this.kFactorField, () => this.rule().kFactor, () => this.ruleSwitched());
	private readonly allowance = element<HTMLOutputElement>('bend-allowance');
	private readonly position = segmented<BendLinePosition>('bend-line-position');
	private readonly stationary = segmented<'large' | 'small'>('bend-other-side');
	private readonly direction = segmented<'default' | 'flipped'>('bend-flip');
	private editing = false;
	/** The saved operation being edited. */
	feature: BendFeature | undefined;
	private line: { sketch: number; curve: string } | undefined;
	/** The sheet of the saved operation, until another line is chosen. */
	private body: number | null = null;
	private preview: { key: string; request: number; body?: number; failure?: string } | undefined;
	private inFlight = false;
	private frame: FlangeFrame | undefined;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
		this.clear.onclick = () => this.choose(undefined);
		for (const field of [this.angle, this.radiusField, this.kFactorField]) field.oninput = () => this.sync();
		for (const control of [this.position, this.stationary, this.direction]) control.onchange = () => this.sync();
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

	begin(feature?: BendFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('bend', Boolean(feature)) || (workspace.tool === 'bend' && this.feature === feature)) return;
		const line = feature ? { sketch: feature.sketch, curve: feature.curve } : workspace.tool === 'select' ? this.selectedLine() : undefined;
		this.close();
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = undefined;
		workspace.selectedFeatureId = feature?.id;
		workspace.profileSelection = [];
		workspace.sceneSelection = [];
		workspace.selectedEdges = [];
		workspace.tool = 'bend';
		this.editing = true;
		this.feature = feature;
		this.line = line;
		this.body = feature?.body ?? null;
		this.form.reset();
		if (feature) this.angle.value = String(feature.angle);
		this.position.value = feature?.line ?? 'center';
		this.stationary.value = feature?.otherSide ? 'small' : 'large';
		this.direction.value = feature?.flip ? 'flipped' : 'default';
		this.radius.load(feature?.radius ?? null);
		this.kFactor.load(feature?.kFactor ?? null);
		workspace.restoreFeatureExpressions(feature);
		workspace.updateInspector();
		if (feature) {
			// A sketch on a face takes its place again once the earlier operations are built.
			void workspace.modelBuild.whenPrepared.then(() => { if (this.editing && this.feature === feature) workspace.updateInspector(); });
		}
	}

	/** The line selected before the tool, or the only one of the sketch selected. */
	private selectedLine(): { sketch: number; curve: string } | undefined {
		const { selectedSketchLine, visibility } = this.workspace;
		const sketch = this.workspace.selectedSketch();
		if (sketch === undefined || !this.usable(sketch) || !visibility.sketches.group || visibility.sketches.hidden.has(sketch)) return undefined;
		const curves = this.curves(sketch);
		const curve = selectedSketchLine ?? (curves?.size === 1 ? [...curves.keys()][0] : undefined);
		return curve !== undefined && curves && this.straight(curves.get(curve)) ? { sketch, curve } : undefined;
	}

	/** Whether a sketch lies on what the part has before this operation. */
	private usable(id: number): boolean {
		const support = this.workspace.documents.project.sketches.find(sketch => sketch.id === id)?.support;
		return !support || this.workspace.canReferenceProfileFeature(support.feature);
	}

	private readonly placed = (id: number): PlacedSketch | undefined => {
		const { workspace } = this;
		const sketch = workspace.documents.project.sketches.find(entry => entry.id === id);
		const state = workspace.sketchSession.states.get(id);
		const frame = sketch && workspace.sketchPlaneFrame(sketch);
		return sketch && state && !state.projectionError && frame ? { state, frame, projection: workspace.sketchProjection(sketch) } : undefined;
	};

	private curves(sketch: number) {
		const placed = this.placed(sketch);
		return placed && sketchCurves(placed.state.drawing, placed.projection);
	}

	private straight(curve: ReturnType<typeof sketchCurves> extends ReadonlyMap<string, infer Curve> ? Curve | undefined : never): boolean {
		return curve?.segments.length === 1 && curve.segments[0].type === 'line';
	}

	/** Whether a pick in the viewport was for this tool. */
	pickLine(target: SweepPathPick): boolean {
		const { workspace } = this;
		if (!this.editing || workspace.tool !== 'bend') return false;
		if (workspace.documents.isOpening) return true;
		if (target.kind !== 'sketch') {
			workspace.show('This tool takes a sketch line. Draw one on a flat side of the sheet.', true);
			return true;
		}
		const { sketchId: sketch, curveId: curve } = target;
		if (!this.usable(sketch)) workspace.show('Choose a line supported by an earlier operation.', true);
		else if (!this.straight(this.curves(sketch)?.get(curve))) workspace.show(notALine, true);
		else this.choose(this.line?.sketch === sketch && this.line.curve === curve ? undefined : { sketch, curve });
		return true;
	}

	private choose(line: { sketch: number; curve: string } | undefined): void {
		this.line = line;
		this.body = null;
		this.workspace.updateInspector(false);
	}

	/** Whether a drag in the viewport was for this tool. */
	handleGizmo(change: FlangeGizmoChange): boolean {
		if (!this.editing || this.workspace.tool !== 'bend') return false;
		if ('angle' in change) this.angle.value = String(change.angle);
		this.sync();
		this.workspace.featureValueControls.refresh();
		return true;
	}

	private ready(): boolean {
		const { documents, modelBuild } = this.workspace;
		return !documents.isOpening && modelBuild.filletBaseRevision === modelBuild.revision && modelBuild.rolledBackFeatureId === this.feature?.id;
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(): Draft | string {
		const { workspace, feature, line } = this;
		if (!line) return prompt;
		const angle = workspace.fieldNumber(this.angle);
		const radius = this.radius.following ? null : workspace.fieldNumber(this.radiusField);
		const kFactor = this.kFactor.following ? null : workspace.fieldNumber(this.kFactorField);
		if (!validFlangeAngle(angle)) return `Enter an angle from ${minFlangeAngle}° to ${maxFlangeAngle}°.`;
		if (radius !== null && !validSheetSize(radius)) return `Enter a bend radius of at least ${minSheetSize} mm.`;
		if (kFactor !== null && !validKFactor(kFactor)) return 'Enter a K factor from 0 to 1.';
		return {
			kind: 'bend', id: feature?.id ?? workspace.newId(), ...(feature?.name ? { name: feature.name } : {}), body: this.body, ...line, angle, radius,
			kFactor, line: this.position.value, otherSide: this.stationary.value === 'small', flip: this.direction.value === 'flipped', suppressed: feature?.suppressed,
		};
	}

	private close(): void {
		if (!this.editing) return;
		const { tool, previewHold, view } = this.workspace;
		this.editing = false;
		this.feature = undefined;
		this.line = undefined;
		this.body = null;
		this.preview = undefined;
		this.frame = undefined;
		// The tool that opens next may already show its own.
		if (tool !== 'flange' && tool !== 'hem') view?.setFlangeGizmo(undefined);
		if (tool !== 'sweep' && tool !== 'pathPattern' && tool !== 'primitive') view?.setSweepSelection([], [], [], [], []);
		if (!previewHold) view?.setFilletPreview();
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace } = this;
		if (workspace.tool !== 'bend' || workspace.documents.isOpening) return this.close();
		const ready = this.ready();
		this.radius.refresh();
		this.kFactor.refresh();
		const placed = this.line && this.placed(this.line.sketch);
		const curve = this.line && this.curves(this.line.sketch)?.get(this.line.curve);
		workspace.view?.setSweepSelection([], [], placed && curve ? [curve.points.map(point => sketchPoint(placed.frame, point))] : [], [], []);
		this.status.textContent = !this.line ? 'Select in 3D' : ready && !curve ? 'Missing'
			: workspace.documents.project.sketches.find(({ id }) => id === this.line!.sketch)?.name ?? '1 selected';
		this.status.classList.toggle('empty', !this.line || (ready && !curve));
		this.clear.hidden = !this.line;

		const draft = this.draft();
		const { project, parameterValues } = workspace.documents;
		const ruled = typeof draft === 'string' ? undefined : withSheetRule(draft as BendFeature, project.sheetRule, parameterValues);
		const step = !ready || !ruled || ruled.error ? undefined : bendStep(ruled.feature as BendFeature, this.placed);
		const problem = typeof draft === 'string' ? draft : ruled?.error ?? (typeof step === 'string' ? step : undefined);
		this.syncPreview(typeof step === 'string' ? undefined : step);
		if (!this.line) this.frame = undefined;
		const angle = workspace.fieldNumber(this.angle), radius = workspace.fieldNumber(this.radiusField);
		workspace.view?.setFlangeGizmo(this.frame && [angle, radius].every(Number.isFinite)
			? { frame: this.frame, bend: 0, length: 0, angle, radius, only: 'angle' } : undefined);

		const taken = this.frame ? bendAllowance(angle, radius, workspace.fieldNumber(this.kFactorField), this.frame.thickness) : NaN;
		element('bend-allowance-row').hidden = !Number.isFinite(taken);
		this.allowance.textContent = Number.isFinite(taken) ? `${allowanceFormat.format(taken)} mm` : '';

		const { preview } = this;
		setBlocked(this.ok, !ready ? waitFor.model : problem ?? (preview?.body === undefined ? preview?.failure ?? waitFor.preview : undefined));
		if (!ready) return;
		if (problem) workspace.show(problem, this.line !== undefined);
		else if (preview?.failure) workspace.show(preview.failure, true);
		else if (preview?.body !== undefined) workspace.show('Drag the dial or enter an angle, then select OK.');
	}

	private syncPreview(step: BendStep | undefined): void {
		const { modelBuild, modelWorker, nextRequest, previewHold, view } = this.workspace;
		if (!step) {
			this.preview = undefined;
			if (!previewHold) view?.setFilletPreview();
			return;
		}
		const key = JSON.stringify([modelBuild.revision, step]);
		if (this.preview?.key !== key) this.preview = { key, request: nextRequest() };
		// The last preview stays until the next one is ready. Values passed over in between are not built.
		if (this.inFlight || this.preview.body !== undefined || this.preview.failure !== undefined) return;
		this.inFlight = true;
		modelWorker.send({ type: 'bend-preview', request: this.preview.request, steps: modelBuild.builtSteps, step });
	}

	receivePreview(data: Extract<ModelResult, { type: 'bend-preview' }>): void {
		this.inFlight = false;
		if (this.editing && this.preview?.request === data.request) {
			this.preview.body = data.body?.id;
			this.preview.failure = data.body ? undefined : data.failure ?? 'Nothing was made.';
			if (data.frame) this.frame = data.frame;
			this.workspace.view?.setFilletPreview(data.body ? [data.body] : []);
		}
		this.sync();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	private apply(): void {
		const { workspace, preview } = this;
		if (!this.editing || workspace.tool !== 'bend' || this.ok.disabled || preview?.body === undefined) return;
		const draft = this.draft();
		if (typeof draft === 'string') return;
		const updated: Feature & BendFeature = { ...draft, body: preview.body };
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
