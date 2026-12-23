import { button, element, input, segmented, select } from './dom';
import { modelPreviewKey } from './modelStepEncoding';
import { bodyOwner, sameEdgePick, sketchCurves, sketchCurveWorldEndpoints, sketchPoint, validExtrudeDistances } from './modelProtocol';
import type { ExtrudeDirection, ModelResult, ModelStep, Point3, SurfaceStep } from './modelProtocol';
import type { AxisRef, ExtentType, Feature, PatchFeature, RevolveDirection, SketchFeature, SurfaceExtrusionFeature, SurfaceFeature, SurfaceRevolutionFeature, SweepPathRef } from './project';
import type { ExtrudeSide } from './extrudeGizmo';
import type { Coordinates, Segment } from './sketchProtocol';
import { curvesAnchor, isOneChain, joinedChain, surfaceStep, type PlacedSketch } from './surfaceCurves';
import type { AxisPick, AxisPickSource, SweepPathPick } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'canReferenceProfileFeature' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber'
	| 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'previewHold'
	| 'profileSelection' | 'profileSteps' | 'restoreFeatureExpressions' | 'revolution' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedEdges' | 'selectedFeatureId' | 'selectedSketch' | 'selectedSketchLine' | 'show' | 'sketchPlaneFrame'
	| 'sketchProjection' | 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

export type SurfaceTool = 'surfaceExtrude' | 'surfaceRevolve' | 'patch';

const toolOf: Record<SurfaceFeature['kind'], SurfaceTool> = {
	surface_extrusion: 'surfaceExtrude', surface_revolution: 'surfaceRevolve', patch: 'patch',
};

/** A curve that can be picked: where it is and how it is stored. */
interface PickableCurve {
	ref: SweepPathRef;
	ends: readonly [Point3, Point3];
}

interface SurfaceEdit {
	tool: SurfaceTool;
	/** The saved operation, unless a new one is made. */
	feature?: SurfaceFeature;
	curves: SweepPathRef[];
	axis?: AxisRef;
	pickingAxis: boolean;
}

/** The controls every surface tool has. */
class SurfacePanel {
	readonly toolButton: HTMLButtonElement;
	readonly form: HTMLFormElement;
	readonly ok: HTMLButtonElement;
	readonly curves: HTMLButtonElement;
	readonly clearCurves: HTMLButtonElement;
	readonly chain: HTMLInputElement;

	constructor(readonly tool: SurfaceTool, prefix: string) {
		this.toolButton = button(`${prefix}-tool`);
		this.form = element<HTMLFormElement>(`${prefix}-settings`);
		this.ok = button(`${prefix}-ok`);
		this.curves = button(`${prefix}-pick-curves`);
		this.clearCurves = button(`${prefix}-clear-curves`);
		this.chain = input(`${prefix}-chain`);
	}
}

const sameCurve = (a: SweepPathRef, b: SweepPathRef): boolean => a.kind === 'sketch'
	? b.kind === 'sketch' && a.sketch === b.sketch && a.curve === b.curve
	: b.kind === 'edge' && sameEdgePick(a, b);

function showPick(control: HTMLButtonElement, clear: HTMLButtonElement, count: number, picking: boolean): void {
	control.textContent = count ? `${count} selected` : 'Select';
	control.classList.toggle('empty', count === 0);
	control.setAttribute('aria-pressed', String(picking));
	clear.hidden = !count;
}

/** Extrude, Revolve and Patch of the Surface toolset: each makes a new surface from curves. */
export class SurfaceToolController {
	readonly panels: Record<SurfaceTool, SurfacePanel> = {
		surfaceExtrude: new SurfacePanel('surfaceExtrude', 'surface-extrude'),
		surfaceRevolve: new SurfacePanel('surfaceRevolve', 'surface-revolve'),
		patch: new SurfacePanel('patch', 'patch'),
	};
	private readonly direction = segmented<ExtrudeDirection>('surface-extrude-direction');
	private readonly distance = input('surface-extrude-distance');
	private readonly distance2 = input('surface-extrude-distance-2');
	private readonly offset = input('surface-extrude-offset');
	private readonly axisPicker = button('surface-revolve-pick-axis');
	private readonly clearAxis = button('surface-revolve-clear-axis');
	private readonly axisSource = select('surface-revolve-axis-source');
	private readonly extent = segmented<ExtentType>('surface-revolve-extent');
	private readonly turnDirection = segmented<RevolveDirection>('surface-revolve-direction');
	private readonly angle = input('surface-revolve-angle');
	private readonly angle2 = input('surface-revolve-angle-2');
	private edit: SurfaceEdit | undefined;
	private shown = false;
	private previewKey = '';
	private previewRequest = 0;
	private previewTimer: number | undefined;
	private previewInFlight = false;
	private pendingPreview: { request: number; steps: ModelStep[]; step: SurfaceStep } | undefined;
	private previewReady = false;

	constructor(private readonly workspace: Workspace) {
		for (const panel of Object.values(this.panels)) {
			panel.toolButton.onclick = () => this.begin(panel.tool);
			panel.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
			panel.curves.onclick = () => this.pick(false);
			panel.clearCurves.onclick = () => {
				if (!this.edit) return;
				this.edit.curves = [];
				this.pick(false);
			};
			panel.form.onsubmit = event => {
				event.preventDefault();
				this.apply();
			};
		}
		for (const field of [this.distance, this.distance2, this.offset, this.angle, this.angle2]) {
			field.oninput = () => this.sync();
			field.onchange = () => this.sync();
		}
		this.direction.onchange = () => this.sync();
		this.extent.onchange = () => this.sync();
		this.turnDirection.onchange = () => this.sync();
		this.axisPicker.onclick = () => this.pick(true);
		this.clearAxis.onclick = () => {
			if (this.edit) this.edit.axis = undefined;
			this.pick(true);
		};
		this.axisSource.onchange = () => {
			this.workspace.view?.setAxisPickSource(this.axisSource.value as AxisPickSource);
			this.showHint();
		};
	}

	/** The saved operation being edited. */
	get feature(): SurfaceFeature | undefined {
		return this.edit?.feature;
	}

	get pickingAxis(): boolean {
		return this.edit?.pickingAxis === true;
	}

	private pick(axis: boolean): void {
		if (!this.edit) return;
		this.edit.pickingAxis = axis;
		this.workspace.updateInspector();
		this.showHint();
	}

	private placed(sketch: SketchFeature): PlacedSketch | undefined {
		const state = this.workspace.sketchSession.states.get(sketch.id);
		const frame = this.workspace.sketchPlaneFrame(sketch);
		return state && !state.projectionError && frame ? { state, frame, projection: this.workspace.sketchProjection(sketch) } : undefined;
	}

	private sketch(id: number): SketchFeature | undefined {
		return this.workspace.documents.project.sketches.find(sketch => sketch.id === id);
	}

	private sketchCurveList(id: number): PickableCurve[] {
		const sketch = this.sketch(id);
		const placed = sketch && this.placed(sketch);
		if (!placed) return [];
		return [...sketchCurves(placed.state.drawing, placed.projection).values()].flatMap((curve): PickableCurve[] => {
			const ends = sketchCurveWorldEndpoints(placed.frame, curve.segments);
			return ends ? [{ ref: { kind: 'sketch', sketch: id, curve: curve.id }, ends: [ends.start.toArray(), ends.end.toArray()] }] : [];
		});
	}

	/** The curves a click on `ref` takes: it alone, or with those that join it end to end. */
	private chainOf(ref: SweepPathRef): SweepPathRef[] {
		const around: PickableCurve[] = ref.kind === 'sketch' ? this.sketchCurveList(ref.sketch)
			: (this.workspace.view?.openEdges(ref.body) ?? []).map(({ edge, ends }) => ({ ref: { kind: 'edge', body: ref.body, edge }, ends }));
		const seed = around.find(curve => sameCurve(curve.ref, ref));
		return seed ? joinedChain(around, seed).map(curve => curve.ref) : [ref];
	}

	begin(tool: SurfaceTool, feature?: SurfaceFeature): void {
		if (!this.workspace.modelTools.canOpen(tool, Boolean(feature)) || (!feature && this.workspace.tool === tool && !this.feature)) return;
		const edit: SurfaceEdit = { tool, feature, curves: [], pickingAxis: false };
		if (feature) {
			edit.curves = structuredClone(feature.kind === 'patch' ? feature.boundary
				: feature.curves.map((curve): SweepPathRef => ({ kind: 'sketch', sketch: feature.sketch, curve })));
			if (feature.kind === 'surface_revolution') edit.axis = feature.axis;
		} else if (this.workspace.tool === 'select') this.takeSelection(edit);
		this.workspace.tool = tool;
		this.workspace.sceneSelection = [];
		this.workspace.currentUnion = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.edit = edit;
		edit.pickingAxis = tool === 'surfaceRevolve' && !edit.axis && edit.curves.length > 0;
		this.panels[tool].chain.checked = true;
		if (tool === 'surfaceExtrude') {
			const saved = feature?.kind === 'surface_extrusion' ? feature : undefined;
			this.direction.value = saved?.direction ?? 'one';
			this.distance.value = String(saved ? (saved.reverse ? -saved.depth : saved.depth) : 10);
			this.distance2.value = String(saved?.depth2 ?? 0);
			this.offset.value = String(saved?.offset ?? 0);
		} else if (tool === 'surfaceRevolve') {
			const saved = feature?.kind === 'surface_revolution' ? feature : undefined;
			this.axisSource.value = 'auto';
			this.workspace.view?.setAxisPickSource('auto');
			this.extent.value = saved?.extent ?? 'partial';
			this.turnDirection.value = saved?.direction ?? 'one';
			this.angle.value = String(saved?.angle ?? 360);
			this.angle2.value = String(saved?.angle2 ?? 0);
		}
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
		if (feature) {
			// Sketches on faces take their places again once the earlier operations are built.
			void this.workspace.modelBuild.whenPrepared.then(() => { if (this.edit === edit) this.workspace.updateInspector(); });
		}
		this.showHint();
	}

	/** Start on what is selected: a sketch line, a sketch whose curves make one chain, or edges. */
	private takeSelection(edit: SurfaceEdit): void {
		const sketch = this.workspace.selectedSketch();
		const line = this.workspace.selectedSketchLine;
		// A sketch hidden after use stays selected, but its curves are not meant for the next surface.
		const { group, hidden } = this.workspace.visibility.sketches;
		const usable = (id: number) => {
			const support = this.sketch(id)?.support;
			return group && !hidden.has(id) && (!support || this.workspace.canReferenceProfileFeature(support.feature));
		};
		if (sketch !== undefined && usable(sketch)) {
			if (line !== undefined && edit.tool === 'surfaceRevolve') edit.axis = { kind: 'line', sketch, line };
			else if (line !== undefined) edit.curves = this.chainOf({ kind: 'sketch', sketch, curve: line });
			else {
				const curves = this.sketchCurveList(sketch);
				if (isOneChain(curves)) edit.curves = curves.map(curve => curve.ref);
			}
		} else if (edit.tool === 'patch') {
			for (const edge of this.workspace.selectedEdges) {
				const ref: SweepPathRef = { kind: 'edge', ...edge };
				if (edit.curves.some(item => sameCurve(item, ref))) continue;
				edit.curves.push(...this.chainOf(ref));
			}
		}
	}

	/** Whether a pick in the viewport was for a surface tool. */
	pickCurve(target: SweepPathPick): boolean {
		const { edit } = this;
		if (!edit || this.workspace.tool !== edit.tool) return false;
		if (this.workspace.documents.isOpening || edit.pickingAxis) return true;
		let ref: SweepPathRef;
		if (target.kind === 'sketch') {
			const support = this.sketch(target.sketchId)?.support;
			if (support && !this.workspace.canReferenceProfileFeature(support.feature)) {
				this.workspace.show('Choose a curve supported by an earlier operation.', true);
				return true;
			}
			ref = { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
		} else if (edit.tool !== 'patch') {
			this.workspace.show('This tool takes sketch curves. To use an edge, project it into a sketch.', true);
			return true;
		} else {
			if (!this.workspace.canReferenceProfileFeature(bodyOwner(target.body))) {
				this.workspace.show('Choose an edge from an earlier body.', true);
				return true;
			}
			ref = target;
		}
		const chain = this.panels[edit.tool].chain.checked ? this.chainOf(ref) : [ref];
		if (edit.curves.some(item => sameCurve(item, ref))) {
			edit.curves = edit.curves.filter(item => !chain.some(other => sameCurve(item, other)));
		} else {
			// One sketch gives all the curves of Extrude and Revolve, so another one starts over.
			const kept = edit.tool === 'patch' ? edit.curves
				: edit.curves.filter(item => item.kind === 'sketch' && ref.kind === 'sketch' && item.sketch === ref.sketch);
			edit.curves = [...kept, ...chain.filter(item => !kept.some(other => sameCurve(item, other)))];
		}
		this.workspace.updateInspector();
		this.showHint();
		return true;
	}

	pickAxis(target: AxisPick): boolean {
		const { edit } = this;
		if (!edit || this.workspace.tool !== edit.tool) return false;
		if (!edit.pickingAxis || this.workspace.documents.isOpening) return true;
		const axis = this.workspace.revolution.axisFromPick(target);
		if (!axis) return true;
		edit.axis = axis;
		this.workspace.updateInspector();
		this.showHint();
		return true;
	}

	dragDistance(side: ExtrudeSide, value: number): void {
		if (this.edit?.tool !== 'surfaceExtrude' || (side === 2 && this.direction.value !== 'two')) return;
		const field = side === 1 ? this.distance : this.distance2;
		field.value = String(Math.round((side === 1 ? value : Math.max(0, value)) * 1000) / 1000);
		this.sync();
	}

	dragAngle(angle: number, angle2: number, commit: boolean): boolean {
		if (this.edit?.tool !== 'surfaceRevolve' || this.workspace.tool !== 'surfaceRevolve') return false;
		this.angle.value = String(angle);
		if (this.turnDirection.value === 'two') this.angle2.value = String(angle2);
		this.sync(commit);
		return true;
	}

	/** The operation as the panel describes it, or what it lacks. */
	private draft(edit: SurfaceEdit): SurfaceFeature | string {
		const id = edit.feature?.id ?? this.workspace.newId();
		const common = { ...(edit.feature?.name ? { name: edit.feature.name } : {}), suppressed: edit.feature?.suppressed };
		if (edit.tool === 'patch') {
			const feature: PatchFeature = { kind: 'patch', id, ...common, boundary: edit.curves };
			return edit.curves.length ? feature : 'Select sketch curves or edges that make a closed loop.';
		}
		const curves = edit.curves.flatMap(item => item.kind === 'sketch' ? [item.curve] : []);
		const sketch = edit.curves.find(item => item.kind === 'sketch')?.sketch;
		if (sketch === undefined) return 'Select sketch curves that join end to end. A closed profile is not needed.';
		if (edit.tool === 'surfaceExtrude') {
			const distance = this.workspace.fieldNumber(this.distance);
			const direction = this.direction.value as ExtrudeDirection;
			const depth2 = direction === 'two' ? this.workspace.fieldNumber(this.distance2) : 0;
			const offset = this.workspace.fieldNumber(this.offset);
			if (!validExtrudeDistances(distance, depth2) || !Number.isFinite(offset)) return 'Enter a distance other than zero.';
			const feature: SurfaceExtrusionFeature = {
				kind: 'surface_extrusion', id, ...common, sketch, curves,
				depth: Math.abs(distance), direction: direction === 'one' ? undefined : direction,
				depth2: depth2 || undefined, offset: offset || undefined, reverse: distance < 0,
			};
			return feature;
		}
		if (!edit.axis) return edit.pickingAxis ? 'Select a straight sketch line or a body face as the axis.' : 'Click Axis to select the axis of rotation.';
		const angle = this.workspace.fieldNumber(this.angle), angle2 = this.workspace.fieldNumber(this.angle2);
		const feature: SurfaceRevolutionFeature = {
			kind: 'surface_revolution', id, ...common, sketch, curves, axis: edit.axis,
			extent: this.extent.value as ExtentType, direction: this.turnDirection.value as RevolveDirection,
			angle: Number.isFinite(angle) ? angle : 360, angle2: Number.isFinite(angle2) ? angle2 : 0,
		};
		return feature;
	}

	private showHint(): void {
		const { edit } = this;
		if (!edit) return;
		const draft = this.draft(edit);
		if (typeof draft === 'string') this.workspace.show(draft);
		else if (edit.tool === 'surfaceExtrude') this.workspace.show('Drag the arrow or enter a distance. Click curves to add or remove them.');
		else if (edit.tool === 'surfaceRevolve') this.workspace.show('Drag the angle handle or enter an angle, then select OK.');
		else if (this.previewReady) this.workspace.show('The loop is closed. Select OK to create the patch.');
		else this.workspace.show('Click more curves or edges until they close a loop, then select OK.');
	}

	private close(): void {
		const { view } = this.workspace;
		// The tool that opens next may already show its own selection and handles.
		const { tool } = this.workspace;
		if (!this.workspace.previewHold && tool !== 'sweep') view?.setSweepPreview(undefined);
		if (tool !== 'sweep' && tool !== 'pathPattern' && tool !== 'primitive') view?.setSweepSelection([], [], [], [], []);
		if (tool !== 'extrude') view?.setExtrudeGizmo(undefined);
		if (tool !== 'revolve') {
			view?.setRevolveSelection([], []);
			view?.setRevolveGizmo(undefined);
		}
		window.clearTimeout(this.previewTimer);
		this.previewTimer = undefined;
		this.pendingPreview = undefined;
		this.previewRequest++;
		this.previewKey = '';
		this.previewReady = false;
		this.edit = undefined;
		this.shown = false;
	}

	sync(immediate = false): void {
		const { edit, workspace } = this;
		if (!edit || workspace.tool !== edit.tool || workspace.documents.isOpening) {
			if (this.shown || edit) this.close();
			return;
		}
		this.shown = true;
		const { view } = workspace;
		const panel = this.panels[edit.tool];
		showPick(panel.curves, panel.clearCurves, edit.curves.length, !edit.pickingAxis);

		// What is selected, in space and in the plane of the sketch.
		const flat: { segments: Segment[]; points: Coordinates[] }[] = [];
		const lines: Point3[][] = [];
		let plane: PlacedSketch['frame'] | undefined;
		for (const item of edit.curves) {
			const sketch = item.kind === 'sketch' ? this.sketch(item.sketch) : undefined;
			const placed = sketch && this.placed(sketch);
			const curve = item.kind === 'sketch' && placed ? sketchCurves(placed.state.drawing, placed.projection).get(item.curve) : undefined;
			if (!placed || !curve) continue;
			plane ??= placed.frame;
			flat.push(curve);
			lines.push(curve.points.map(point => sketchPoint(placed.frame, point)));
		}
		view?.setSweepSelection([], [], lines, edit.curves.flatMap(item => item.kind === 'edge' ? [{ body: item.body, edge: item.edge }] : []), []);

		if (edit.tool === 'surfaceExtrude') this.syncExtrude(plane, flat);
		else if (edit.tool === 'surfaceRevolve') this.syncRevolve(edit, plane, flat);

		const draft = this.draft(edit);
		const step = typeof draft === 'string' ? undefined : surfaceStep(draft, id => {
			const sketch = this.sketch(id);
			return sketch && this.placed(sketch);
		});
		if (typeof step === 'string') workspace.show(step, true);
		this.preview(typeof step === 'string' ? undefined : step, immediate);
		this.updateButton();
	}

	private syncExtrude(plane: PlacedSketch['frame'] | undefined, curves: readonly { points: Coordinates[] }[]): void {
		const twoSides = this.direction.value === 'two';
		element('surface-extrude-distance-label').textContent = twoSides ? 'Distance 1' : 'Distance';
		element('surface-extrude-distance-2-row').hidden = this.distance2.disabled = !twoSides;
		const anchor = curvesAnchor(curves.map(curve => curve.points));
		const number = (field: HTMLInputElement) => this.workspace.fieldNumber(field) || 0;
		if (!plane || !anchor) {
			this.workspace.view?.setExtrudeGizmo(undefined);
			this.workspace.view?.setTransformGizmo(undefined);
			return;
		}
		this.workspace.view?.setExtrudeGizmo({
			plane, anchor, profiles: [], direction: this.direction.value as ExtrudeDirection,
			signedDistance: number(this.distance), distance2: Math.max(0, number(this.distance2)), offset: number(this.offset),
			taperAngle: 0, taperAngle2: 0, operation: 'new', selectedProfiles: [], selectedFaces: [],
		});
	}

	private syncRevolve(edit: SurfaceEdit, plane: PlacedSketch['frame'] | undefined, curves: readonly { segments: Segment[] }[]): void {
		const partial = this.extent.value === 'partial';
		const direction = this.turnDirection.value as RevolveDirection;
		const twoSides = direction === 'two', symmetric = direction === 'symmetric';
		showPick(this.axisPicker, this.clearAxis, Number(Boolean(edit.axis)), edit.pickingAxis);
		element('surface-revolve-axis-source-row').hidden = !edit.pickingAxis;
		element('surface-revolve-angle-label').textContent = twoSides ? 'Angle 1' : 'Angle';
		element('surface-revolve-angle-row').hidden = this.angle.disabled = !partial;
		element('surface-revolve-angle-2-row').hidden = this.angle2.disabled = !partial || !twoSides;
		this.turnDirection.disabled = !partial;
		this.angle.min = symmetric ? '0' : '-360';
		const axis = edit.axis && this.workspace.revolution.axisGeometry(edit.axis, plane);
		this.workspace.view?.setRevolveSelection([], [], axis?.points, plane);
		const angle = this.workspace.fieldNumber(this.angle), angle2 = this.workspace.fieldNumber(this.angle2);
		this.workspace.view?.setRevolveGizmo(plane && axis?.points && curves.length && partial ? {
			plane, axisPoints: axis.points, direction, operation: 'new', previewBlocked: true,
			profiles: curves.map(({ segments }) => ({ outer: { segs: segments }, holes: [] })),
			angle: Number.isFinite(angle) ? angle : 0, angle2: Number.isFinite(angle2) ? angle2 : 0,
		} : undefined);
	}

	private updateButton(): void {
		if (this.edit) this.panels[this.edit.tool].ok.disabled = !this.previewReady || Boolean(this.workspace.documents.isOpening);
	}

	private preview(step: SurfaceStep | undefined, immediate: boolean): void {
		const steps = step ? this.workspace.profileSteps() : [];
		const key = step ? modelPreviewKey(steps, step) : '';
		if (key === this.previewKey) {
			if (immediate && this.pendingPreview && !this.previewInFlight) this.dispatch(this.pendingPreview);
			return;
		}
		this.previewKey = key;
		this.previewReady = false;
		window.clearTimeout(this.previewTimer);
		this.previewTimer = undefined;
		this.pendingPreview = undefined;
		const request = ++this.previewRequest;
		if (!step) {
			this.workspace.view?.setSweepPreview(undefined);
			return;
		}
		// The last preview stays until the next one comes, so that a drag does not flicker.
		this.pendingPreview = { request, steps, step };
		if (this.previewInFlight) return;
		if (immediate) this.dispatch(this.pendingPreview);
		else this.previewTimer = window.setTimeout(() => {
			if (this.pendingPreview && !this.previewInFlight) this.dispatch(this.pendingPreview);
		}, 40);
	}

	private dispatch(payload: { request: number; steps: ModelStep[]; step: SurfaceStep }): void {
		window.clearTimeout(this.previewTimer);
		this.previewTimer = undefined;
		this.pendingPreview = undefined;
		this.previewInFlight = true;
		this.workspace.modelWorker.send({ type: 'surface-preview', ...payload });
	}

	receivePreview(data: Extract<ModelResult, { type: 'surface-preview' }>): void {
		this.previewInFlight = false;
		if (this.pendingPreview) this.dispatch(this.pendingPreview);
		if (!this.edit || data.request !== this.previewRequest) {
			// A stale result is still nearer to the drag than what is shown.
			if (this.edit && data.mesh && this.previewKey) this.workspace.view?.setSweepPreview(data.mesh);
			return;
		}
		this.previewReady = Boolean(data.mesh);
		this.workspace.view?.setSweepPreview(data.mesh);
		this.updateButton();
		if (data.failure) this.workspace.show(data.failure, true);
		else this.showHint();
	}

	workerFailed(): void {
		this.previewInFlight = false;
		this.pendingPreview = undefined;
	}

	private apply(): void {
		const { edit, workspace } = this;
		if (!edit || workspace.tool !== edit.tool || this.panels[edit.tool].ok.disabled) return;
		const updated = this.draft(edit) as Feature & SurfaceFeature | string;
		if (typeof updated === 'string') return;
		workspace.saveFeatureExpressions(updated);
		const { feature } = edit;
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = workspace.checkpoint();
			const { features } = workspace.documents.project;
			if (feature) features[features.indexOf(feature)] = updated;
			else workspace.insertFeature(updated);
			workspace.history.record(before);
		}
		const wasRolledBack = workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) workspace.holdToolPreview('sweep');
		workspace.tool = 'select';
		workspace.selectedFeatureId = updated.id;
		workspace.updateInspector();
		if (changed && !wasRolledBack) void workspace.modelBuild.rebuild(feature ? undefined : updated);
	}

	/** Edit a saved surface. */
	editFeature(feature: SurfaceFeature): void {
		if (this.feature === feature && this.workspace.tool === toolOf[feature.kind]) return;
		this.begin(toolOf[feature.kind], feature);
	}
}
