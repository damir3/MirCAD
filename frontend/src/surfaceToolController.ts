import { needsPartialExtent, setBlocked, waitFor } from './blocked';
import { button, element, iconOptions, input, segmented } from './dom';
import { patchContinuityIcons } from './icons';
import { modelPreviewKey } from './modelStepEncoding';
import { bodyOwner, sameEdgePick, sketchCurves, sketchCurveWorldEndpoints, sketchPoint, validExtrudeDistances, validPatchWeight, validRuled, validSweepScale, validSweepTwist } from './modelProtocol';
import type { ExtrudeDirection, ModelResult, ModelStep, PatchContinuity, Point3, RuledMode, SurfaceStep, SweepOrientation } from './modelProtocol';
import { renderOrderedList } from './orderedList';
import { patchSideSettings } from './project';
import { revolveAxisSourceControl } from './revolveController';
import type { AxisRef, ExtentType, Feature, PatchFeature, PatchSide, RevolveDirection, RuledFeature, SketchFeature, SurfaceExtrusionFeature, SurfaceFeature, SurfaceLoftFeature, SurfaceRevolutionFeature, SurfaceSweepFeature, SweepPathRef } from './project';
import type { ExtrudeSide } from './extrudeGizmo';
import type { Coordinates, Segment } from './sketchProtocol';
import { curvesAnchor, isOneChain, joinedChain, joins, surfaceStep, surfaceSweepPath, type PlacedSketch } from './surfaceCurves';
import type { AxisPick, SweepPathPick } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'canReferenceProfileFeature' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber'
	| 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'previewHold'
	| 'profileSelection' | 'profileSteps' | 'restoreFeatureExpressions' | 'revolution' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedEdges' | 'selectedFeatureId' | 'selectedSketch' | 'selectedSketchLine' | 'show' | 'sketchPlaneFrame'
	| 'sketchProjection' | 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

const toolOf = {
	surface_extrusion: 'surfaceExtrude', surface_revolution: 'surfaceRevolve', surface_loft: 'surfaceLoft', surface_sweep: 'surfaceSweep',
	ruled: 'ruled', patch: 'patch',
} as const satisfies Record<SurfaceFeature['kind'], string>;

export type SurfaceTool = typeof toolOf[SurfaceFeature['kind']];

const surfaceTools: ReadonlySet<string> = new Set<SurfaceTool>(Object.values(toolOf));

export function isSurfaceTool(tool: string): tool is SurfaceTool {
	return surfaceTools.has(tool);
}

/** Tools that take curves of one sketch only. */
const oneSketchTools: ReadonlySet<SurfaceTool> = new Set<SurfaceTool>(['surfaceExtrude', 'surfaceRevolve', 'surfaceSweep']);

const continuityNames: Record<PatchContinuity, string> = { g0: 'Touch (G0)', g1: 'Tangent (G1)', g2: 'Curvature (G2)' };

/** A curve that can be picked: where it is and how it is stored. */
interface PickableCurve {
	ref: SweepPathRef;
	ends: readonly [Point3, Point3];
}

interface SurfaceEdit {
	tool: SurfaceTool;
	/** The saved operation, unless a new one is made. */
	feature?: SurfaceFeature;
	/** The curves, but those of a Loft. Only the sides of a Patch have settings. */
	curves: PatchSide[];
	/** The profiles of a Loft. */
	profiles: SweepPathRef[][];
	path: SweepPathRef[];
	axis?: AxisRef;
	picking: 'curves' | 'path' | 'axis';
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

const isSelected = (curves: readonly SweepPathRef[], ref: SweepPathRef): boolean => curves.some(item => sameCurve(item, ref));

/** The tools of the Surface toolset that make a new surface from curves. */
export class SurfaceToolController {
	readonly panels: Record<SurfaceTool, SurfacePanel> = {
		surfaceExtrude: new SurfacePanel('surfaceExtrude', 'surface-extrude'),
		surfaceRevolve: new SurfacePanel('surfaceRevolve', 'surface-revolve'),
		surfaceLoft: new SurfacePanel('surfaceLoft', 'surface-loft'),
		surfaceSweep: new SurfacePanel('surfaceSweep', 'surface-sweep'),
		ruled: new SurfacePanel('ruled', 'ruled'),
		patch: new SurfacePanel('patch', 'patch'),
	};
	private readonly direction = segmented<ExtrudeDirection>('surface-extrude-direction');
	private readonly distance = input('surface-extrude-distance');
	private readonly distance2 = input('surface-extrude-distance-2');
	private readonly offset = input('surface-extrude-offset');
	private readonly axisPicker = button('surface-revolve-pick-axis');
	private readonly clearAxis = button('surface-revolve-clear-axis');
	private readonly axisSource = revolveAxisSourceControl('surface-revolve-axis-source');
	private readonly extent = segmented<ExtentType>('surface-revolve-extent');
	private readonly turnDirection = segmented<RevolveDirection>('surface-revolve-direction');
	private readonly angle = input('surface-revolve-angle');
	private readonly angle2 = input('surface-revolve-angle-2');
	private readonly loftProfiles = element<HTMLOListElement>('surface-loft-profile-list');
	private readonly pathPicker = button('surface-sweep-pick-path');
	private readonly clearPath = button('surface-sweep-clear-path');
	private readonly orientation = segmented<SweepOrientation>('surface-sweep-orientation');
	private readonly twist = input('surface-sweep-twist');
	private readonly endScale = input('surface-sweep-end-scale');
	private readonly ruledMode = segmented<RuledMode>('ruled-mode');
	private readonly ruledAxisPicker = button('ruled-pick-axis');
	private readonly clearRuledAxis = button('ruled-clear-axis');
	private readonly ruledDistance = input('ruled-distance');
	private readonly ruledAngle = input('ruled-angle');
	private readonly alternate = input('ruled-alternate');
	private readonly patchSides = element<HTMLOListElement>('patch-side-list');
	private edit: SurfaceEdit | undefined;
	private shown = false;
	private previewKey = '';
	private previewRequest = 0;
	private previewTimer: number | undefined;
	private previewInFlight = false;
	private pendingPreview: { request: number; steps: ModelStep[]; step: SurfaceStep } | undefined;
	private previewReady = false;
	private previewFailure: string | undefined;
	/** What the open tool still needs before it can have a preview. */
	private lacks: string | undefined;

	constructor(private readonly workspace: Workspace) {
		for (const panel of Object.values(this.panels)) {
			panel.toolButton.onclick = () => this.begin(panel.tool);
			panel.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
			panel.curves.onclick = () => this.pick('curves');
			panel.clearCurves.onclick = () => {
				if (!this.edit) return;
				this.edit.curves = [];
				this.edit.profiles = [];
				this.pick('curves');
			};
			panel.form.onsubmit = event => {
				event.preventDefault();
				this.apply();
			};
		}
		for (const field of [this.distance, this.distance2, this.offset, this.angle, this.angle2, this.twist, this.endScale, this.ruledDistance, this.ruledAngle]) {
			field.oninput = () => this.sync();
			field.onchange = () => this.sync();
		}
		for (const control of [this.direction, this.extent, this.turnDirection, this.orientation]) control.onchange = () => this.sync();
		this.alternate.onchange = () => this.sync();
		// The path keeps its chain, while the other curves are chosen by it only when picked.
		this.panels.surfaceSweep.chain.onchange = () => this.sync();
		this.ruledMode.onchange = () => {
			if (this.edit) this.pick(this.ruledMode.value === 'direction' && !this.edit.axis ? 'axis' : 'curves');
		};
		for (const control of [this.axisPicker, this.ruledAxisPicker]) control.onclick = () => this.pick('axis');
		for (const control of [this.clearAxis, this.clearRuledAxis]) control.onclick = () => {
			if (this.edit) this.edit.axis = undefined;
			this.pick('axis');
		};
		this.pathPicker.onclick = () => this.pick('path');
		this.clearPath.onclick = () => {
			if (this.edit) this.edit.path = [];
			this.pick('path');
		};
		this.axisSource.onchange = () => {
			this.workspace.view?.setAxisPickSource(this.axisSource.value);
			this.showHint();
		};
	}

	/** The saved operation being edited. */
	get feature(): SurfaceFeature | undefined {
		return this.edit?.feature;
	}

	get pickingAxis(): boolean {
		return this.edit?.picking === 'axis';
	}

	private pick(slot: SurfaceEdit['picking']): void {
		if (!this.edit) return;
		this.edit.picking = slot;
		this.refresh();
	}

	private refresh(): void {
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

	/** The curves that may join `ref`: those of its sketch, or the open edges of its body. */
	private curvesAround(ref: SweepPathRef): PickableCurve[] {
		return ref.kind === 'sketch' ? this.sketchCurveList(ref.sketch)
			: (this.workspace.view?.openEdges(ref.body) ?? []).map(({ edge, ends }) => ({ ref: { kind: 'edge', body: ref.body, edge }, ends }));
	}

	/**
	 * The curves a click on `ref` takes: it alone, or with those that join it end to end. An edge
	 * between two faces has others at each end, so only those that run on smoothly count.
	 */
	private chainOf(ref: SweepPathRef): SweepPathRef[] {
		const around = this.curvesAround(ref);
		const seed = around.find(curve => sameCurve(curve.ref, ref));
		if (seed) return joinedChain(around, seed).map(curve => curve.ref);
		if (ref.kind === 'sketch') return [ref];
		return (this.workspace.view?.edgeSmoothChain(ref) ?? [ref]).map(({ body, edge }) => ({ kind: 'edge', body, edge }));
	}

	private endsOf(ref: SweepPathRef): readonly [Point3, Point3] | undefined {
		return ref.kind === 'edge' ? this.workspace.view?.edgeEndpoints(ref) : this.curvesAround(ref).find(curve => sameCurve(curve.ref, ref))?.ends;
	}

	begin(tool: SurfaceTool, feature?: SurfaceFeature): void {
		if (!this.workspace.modelTools.canOpen(tool, Boolean(feature)) || (!feature && this.workspace.tool === tool && !this.feature)) return;
		const edit: SurfaceEdit = { tool, feature, curves: [], profiles: [], path: [], picking: 'curves' };
		if (feature) {
			if (feature.kind === 'surface_loft') edit.profiles = structuredClone(feature.profiles);
			else edit.curves = structuredClone(feature.kind === 'patch' ? feature.boundary : feature.kind === 'ruled' ? feature.edges
				: feature.curves.map((curve): SweepPathRef => ({ kind: 'sketch', sketch: feature.sketch, curve })));
			if (feature.kind === 'surface_revolution' || feature.kind === 'ruled') edit.axis = feature.axis;
			if (feature.kind === 'surface_sweep') edit.path = structuredClone(feature.path);
		} else if (this.workspace.tool === 'select') this.takeSelection(edit);
		this.workspace.tool = tool;
		this.workspace.sceneSelection = [];
		this.workspace.currentUnion = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.edit = edit;
		if (edit.curves.length > 0) {
			if (tool === 'surfaceRevolve' && !edit.axis) edit.picking = 'axis';
			else if (tool === 'surfaceSweep' && !edit.path.length) edit.picking = 'path';
		}
		this.panels[tool].chain.checked = feature?.kind === 'surface_sweep' ? feature.chainSelection : true;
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
		} else if (tool === 'surfaceSweep') {
			const saved = feature?.kind === 'surface_sweep' ? feature : undefined;
			this.orientation.value = saved?.orientation ?? 'parallel';
			this.twist.value = String(saved?.twist ?? 0);
			this.endScale.value = String(saved?.endScale ?? 1);
		} else if (tool === 'ruled') {
			const saved = feature?.kind === 'ruled' ? feature : undefined;
			this.workspace.view?.setAxisPickSource('auto');
			// Sketch curves have no face for the lines to go by.
			this.ruledMode.value = saved?.mode ?? (edit.curves.some(item => item.kind === 'sketch') ? 'direction' : 'normal');
			if (this.ruledMode.value === 'direction' && !edit.axis) edit.picking = 'axis';
			this.ruledDistance.value = String(saved?.distance ?? 10);
			this.ruledAngle.value = String(saved?.angle ?? 0);
			this.alternate.checked = saved?.alternate ?? false;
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
		const shown = sketch !== undefined && usable(sketch);
		if (edit.tool === 'surfaceRevolve') edit.axis = this.workspace.revolution.selectedAxis(shown ? sketch : undefined);
		if (shown) {
			if (line !== undefined && edit.tool !== 'surfaceRevolve') this.take(edit, this.chainOf({ kind: 'sketch', sketch, curve: line }));
			else if (line === undefined) {
				const curves = this.sketchCurveList(sketch);
				if (isOneChain(curves)) this.take(edit, curves.map(curve => curve.ref));
			}
		} else if (!oneSketchTools.has(edit.tool)) {
			for (const edge of this.workspace.selectedEdges) {
				const ref: SweepPathRef = { kind: 'edge', ...edge };
				if (!isSelected([...edit.curves, ...edit.profiles.flat()], ref)) this.take(edit, this.chainOf(ref));
			}
		}
	}

	/** Adds a chain of curves that are not selected yet: as a new profile of a Loft. */
	private take(edit: SurfaceEdit, chain: readonly SweepPathRef[]): void {
		const chosen = [...edit.curves, ...edit.profiles.flat()];
		const fresh = chain.filter(item => !isSelected(chosen, item));
		if (edit.tool !== 'surfaceLoft') edit.curves.push(...fresh);
		else if (fresh.length) edit.profiles.push(fresh);
	}

	/** A click on a curve while a Loft takes profiles. */
	private pickProfile(edit: SurfaceEdit, ref: SweepPathRef, chain: readonly SweepPathRef[]): void {
		const holder = edit.profiles.findIndex(profile => isSelected(profile, ref));
		const chained = this.panels.surfaceLoft.chain.checked;
		if (holder >= 0) {
			const left = chained ? [] : edit.profiles[holder].filter(item => !sameCurve(item, ref));
			edit.profiles.splice(holder, 1, ...(left.length ? [left] : []));
			return;
		}
		// Curve by curve, a profile grows while the next one joins it.
		const last = edit.profiles.at(-1);
		const ends = chained ? undefined : this.endsOf(ref);
		if (last && ends && last.some(item => {
			const others = this.endsOf(item);
			return others !== undefined && joins(ends, others);
		})) last.push(ref);
		else this.take(edit, chain);
	}

	/** Whether a pick in the viewport was for a surface tool. */
	pickCurve(target: SweepPathPick): boolean {
		const { edit } = this;
		if (!edit || this.workspace.tool !== edit.tool) return false;
		if (this.workspace.documents.isOpening || edit.picking === 'axis') return true;
		let ref: SweepPathRef;
		if (target.kind === 'sketch') {
			const support = this.sketch(target.sketchId)?.support;
			if (support && !this.workspace.canReferenceProfileFeature(support.feature)) {
				this.workspace.show('Choose a curve supported by an earlier operation.', true);
				return true;
			}
			ref = { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
		} else if (edit.picking === 'curves' && oneSketchTools.has(edit.tool)) {
			this.workspace.show('This tool takes sketch curves. To use an edge, project it into a sketch.', true);
			return true;
		} else {
			if (!this.workspace.canReferenceProfileFeature(bodyOwner(target.body))) {
				this.workspace.show('Choose an edge from an earlier body.', true);
				return true;
			}
			ref = target;
		}
		if (edit.picking === 'path') {
			if (isSelected(edit.path, ref)) edit.path = edit.path.filter(item => !sameCurve(item, ref));
			else edit.path.push(ref);
			this.refresh();
			return true;
		}
		const chain = this.panels[edit.tool].chain.checked ? this.chainOf(ref) : [ref];
		if (edit.tool === 'surfaceLoft') this.pickProfile(edit, ref, chain);
		else if (isSelected(edit.curves, ref)) {
			edit.curves = edit.curves.filter(item => !isSelected(chain, item));
		} else {
			// Another sketch starts over where all the curves are of one.
			if (oneSketchTools.has(edit.tool)) {
				edit.curves = edit.curves.filter(item => item.kind === 'sketch' && ref.kind === 'sketch' && item.sketch === ref.sketch);
			}
			this.take(edit, chain);
		}
		this.refresh();
		return true;
	}

	pickAxis(target: AxisPick): boolean {
		const { edit } = this;
		if (!edit || this.workspace.tool !== edit.tool) return false;
		if (edit.picking !== 'axis' || this.workspace.documents.isOpening) return true;
		const axis = this.workspace.revolution.axisFromPick(target);
		if (!axis) return true;
		// The lines of a ruled surface have no plane in common for a flat face to cross: they go along its normal.
		edit.axis = edit.tool === 'ruled' && axis.kind === 'face' ? { kind: 'face', face: axis.face } : axis;
		if (edit.tool === 'ruled') edit.picking = 'curves';
		this.refresh();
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
		if (edit.tool === 'surfaceLoft') {
			const feature: SurfaceLoftFeature = { kind: 'surface_loft', id, ...common, profiles: edit.profiles };
			return edit.profiles.length > 1 ? feature : edit.profiles.length
				? 'Select the next profile.' : 'Select sketch curves or edges as profiles.';
		}
		if (edit.tool === 'ruled') {
			const mode = this.ruledMode.value;
			if (!edit.curves.length) return mode === 'direction' ? 'Select edges or sketch curves.' : 'Select edges of a surface or a solid.';
			if (mode === 'direction' && !edit.axis) return edit.picking === 'axis'
				? 'Select a sketch line, a straight edge, a body face or an origin axis for the direction.' : 'Click Axis to select the direction.';
			const distance = this.workspace.fieldNumber(this.ruledDistance), angle = this.workspace.fieldNumber(this.ruledAngle);
			if (!validRuled(distance, angle)) return 'Enter a distance other than zero and an angle between -180° and 180°.';
			const feature: RuledFeature = {
				kind: 'ruled', id, ...common, edges: edit.curves, mode, distance, angle,
				...(mode !== 'direction' && this.hasAlternate(edit) && this.alternate.checked ? { alternate: true } : {}),
				...(mode === 'direction' ? { axis: edit.axis } : {}),
			};
			return feature;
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
		if (edit.tool === 'surfaceSweep') {
			if (!edit.path.length) return edit.picking === 'path' ? 'Select sketch curves or edges as the path.' : 'Click Path to select the path.';
			const twist = this.workspace.fieldNumber(this.twist), endScale = this.workspace.fieldNumber(this.endScale);
			if (!validSweepTwist(twist)) return 'Twist must be between -1440° and +1440°.';
			if (!validSweepScale(endScale)) return 'End Scale must be between 0.01 and 100.';
			const feature: SurfaceSweepFeature = {
				kind: 'surface_sweep', id, ...common, sketch, curves, path: edit.path, chainSelection: this.panels.surfaceSweep.chain.checked,
				orientation: this.orientation.value, twist, endScale,
			};
			return feature;
		}
		if (!edit.axis) return edit.picking === 'axis' ? 'Select the axis: a sketch line, a straight edge, a body face or an origin axis.' : 'Click Axis to select the axis of rotation.';
		const angle = this.workspace.fieldNumber(this.angle), angle2 = this.workspace.fieldNumber(this.angle2);
		const feature: SurfaceRevolutionFeature = {
			kind: 'surface_revolution', id, ...common, sketch, curves, axis: edit.axis,
			extent: this.extent.value as ExtentType, direction: this.turnDirection.value as RevolveDirection,
			angle: Number.isFinite(angle) ? angle : 360, angle2: Number.isFinite(angle2) ? angle2 : 0,
		};
		return feature;
	}

	/** Whether an edge has another face for the lines of a ruled surface to go by. */
	private hasAlternate(edit: SurfaceEdit): boolean {
		return edit.curves.some(item => item.kind === 'edge' && !('border' in item.edge));
	}

	private showHint(): void {
		const { edit } = this;
		if (!edit) return;
		const draft = this.draft(edit);
		if (typeof draft === 'string') this.workspace.show(draft);
		else if (edit.tool === 'surfaceExtrude') this.workspace.show('Drag the arrow or enter a distance. Click curves to add or remove them.');
		else if (edit.tool === 'surfaceRevolve') this.workspace.show('Drag the angle handle or enter an angle, then select OK.');
		else if (edit.tool === 'surfaceLoft') this.workspace.show('Select more profiles, or select OK.');
		else if (edit.tool === 'surfaceSweep') this.workspace.show('Click curves to add or remove them, then select OK.');
		else if (edit.tool === 'ruled') this.workspace.show('Enter a distance or click edges, then select OK.');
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
		view?.setPathEdgesFirst(false);
		window.clearTimeout(this.previewTimer);
		this.previewTimer = undefined;
		this.pendingPreview = undefined;
		this.previewRequest++;
		this.previewKey = '';
		this.previewReady = false;
		this.previewFailure = undefined;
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
		const panel = this.panels[edit.tool];
		// A surface often lies on the sketch it was made from, and only its edges have a face to go by.
		workspace.view?.setPathEdgesFirst(edit.picking === 'curves' && !oneSketchTools.has(edit.tool));
		showPick(panel.curves, panel.clearCurves, edit.curves.length + edit.profiles.length, edit.picking === 'curves');

		// What is selected in the plane of the sketch.
		const flat: { segments: Segment[]; points: Coordinates[] }[] = [];
		let plane: PlacedSketch['frame'] | undefined;
		for (const item of edit.curves) {
			const found = this.sketchCurve(item);
			if (!found) continue;
			plane ??= found.frame;
			flat.push(found.curve);
		}
		this.highlight(this.selection(edit));

		if (edit.tool === 'surfaceExtrude') this.syncExtrude(plane, flat);
		else if (edit.tool === 'surfaceRevolve') this.syncRevolve(edit, plane, flat);
		else if (edit.tool === 'surfaceLoft') this.syncLoft(edit);
		else if (edit.tool === 'surfaceSweep') showPick(this.pathPicker, this.clearPath, this.wholePath(edit).length, edit.picking === 'path');
		else if (edit.tool === 'ruled') this.syncRuled(edit);
		else this.syncPatch(edit);

		const draft = this.draft(edit);
		const step = typeof draft === 'string' ? undefined : surfaceStep(draft, this.placedById);
		this.lacks = typeof draft === 'string' ? draft : typeof step === 'string' ? step : undefined;
		if (typeof step === 'string') workspace.show(step, true);
		this.preview(typeof step === 'string' ? undefined : step, immediate);
		this.updateButton();
	}

	private readonly placedById = (id: number): PlacedSketch | undefined => {
		const sketch = this.sketch(id);
		return sketch && this.placed(sketch);
	};

	private sketchCurve(ref: SweepPathRef) {
		const placed = ref.kind === 'sketch' ? this.placedById(ref.sketch) : undefined;
		const curve = ref.kind === 'sketch' && placed ? sketchCurves(placed.state.drawing, placed.projection).get(ref.curve) : undefined;
		return placed && curve && { frame: placed.frame, curve };
	}

	/** The path of a Sweep with the curves and edges that run on smoothly from it. */
	private wholePath(edit: SurfaceEdit): SweepPathRef[] {
		const chained = this.panels.surfaceSweep.chain.checked;
		const { curves, edgePicks } = surfaceSweepPath(edit.path, chained, this.placedById);
		const path = curves.map((curve): SweepPathRef => ({ kind: 'sketch', sketch: curve.sketchId, curve: curve.curveId }));
		for (const pick of edgePicks) {
			for (const { body, edge } of (chained && this.workspace.view?.edgeSmoothChain(pick)) || [pick]) {
				const ref: SweepPathRef = { kind: 'edge', body, edge };
				if (!isSelected(path, ref)) path.push(ref);
			}
		}
		return path;
	}

	private selection(edit: SurfaceEdit): SweepPathRef[] {
		return [...edit.curves, ...edit.profiles.flat(), ...(edit.tool === 'surfaceSweep' ? this.wholePath(edit) : [])];
	}

	/** Marks curves and edges in the viewport as the selected ones. */
	private highlight(refs: readonly SweepPathRef[]): void {
		const lines = refs.flatMap(ref => {
			const found = this.sketchCurve(ref);
			return found ? [found.curve.points.map(point => sketchPoint(found.frame, point))] : [];
		});
		this.workspace.view?.setSweepSelection([], [], lines, refs.flatMap(ref => ref.kind === 'edge' ? [{ body: ref.body, edge: ref.edge }] : []), []);
	}

	/** Marks only `refs` while the pointer is over their row of a list. */
	private hoverRow(edit: SurfaceEdit, refs: readonly SweepPathRef[]): (over: boolean) => void {
		return over => {
			if (this.edit === edit && this.workspace.tool === edit.tool) this.highlight(over ? refs : this.selection(edit));
		};
	}

	private syncLoft(edit: SurfaceEdit): void {
		renderOrderedList(this.loftProfiles, edit.profiles.map(profile => {
			const [first] = profile;
			const source = first.kind === 'edge' ? this.workspace.bodyName(first.body) : this.sketch(first.sketch)?.name ?? `Sketch ${first.sketch}`;
			const noun = first.kind === 'edge' ? 'edge' : 'curve';
			return { label: `${source} · ${profile.length} ${noun}${profile.length === 1 ? '' : 's'}`, onHover: this.hoverRow(edit, profile) };
		}), {
			noun: 'profile',
			move: (from, to) => {
				const [moved] = edit.profiles.splice(from, 1);
				edit.profiles.splice(to, 0, moved);
				this.refresh();
			},
			remove: index => {
				edit.profiles.splice(index, 1);
				this.refresh();
			},
		});
	}

	/**
	 * The open edges round a patch, each with the way the patch leaves its face. Sketch curves have
	 * no face, and edges inside a body have two.
	 */
	private syncPatch(edit: SurfaceEdit): void {
		// A weight being typed must keep its field.
		if (this.patchSides.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement) return;
		const sides = edit.curves.filter((item): item is Extract<PatchSide, { kind: 'edge' }> => item.kind === 'edge' && 'border' in item.edge);
		element('patch-sides').hidden = !sides.length;
		renderOrderedList(this.patchSides, sides.map((side, row) => {
			const label = this.workspace.bodyName(side.body);
			const change = (continuity: PatchContinuity, weight: number) => {
				delete side.continuity;
				delete side.weight;
				Object.assign(side, patchSideSettings(continuity, weight));
				this.refresh();
			};
			const group = document.createElement('div');
			group.className = 'mircad-segmented mircad-segmented-icons';
			group.setAttribute('role', 'group');
			group.setAttribute('aria-label', `Continuity with ${label}`);
			const continuity = iconOptions(group, continuityNames, patchContinuityIcons);
			continuity.value = side.continuity ?? 'g0';
			continuity.onchange = () => {
				change(continuity.value, side.weight ?? 1);
				this.patchSides.children[row]?.querySelector<HTMLButtonElement>('.mircad-seg-btn.active')?.focus();
			};
			const controls: HTMLElement[] = [group];
			if (side.continuity) {
				const weight = document.createElement('input');
				weight.type = 'number';
				weight.className = 'mircad-field';
				weight.min = '0.01';
				weight.max = '100';
				weight.step = 'any';
				weight.value = String(side.weight ?? 1);
				weight.title = 'Weight: how far the patch runs on before it turns';
				weight.setAttribute('aria-label', `Weight at ${label}`);
				weight.oninput = () => { if (validPatchWeight(weight.valueAsNumber)) change(side.continuity ?? 'g0', weight.valueAsNumber); };
				// Keep the button receiving the click mounted as focus leaves the weight.
				weight.onblur = () => { weight.value = String(side.weight ?? 1); };
				controls.push(weight);
			}
			// The kernel names sides by their places among all of them.
			return { label, number: edit.curves.indexOf(side) + 1, controls, onHover: this.hoverRow(edit, [side]) };
		}), {
			noun: 'edge',
			remove: index => {
				edit.curves = edit.curves.filter(item => item !== sides[index]);
				this.refresh();
			},
		});
	}

	private syncRuled(edit: SurfaceEdit): void {
		const direction = this.ruledMode.value === 'direction';
		element('ruled-axis-row').hidden = !direction;
		element('ruled-alternate-row').hidden = direction || !this.hasAlternate(edit);
		showPick(this.ruledAxisPicker, this.clearRuledAxis, Number(Boolean(edit.axis)), edit.picking === 'axis');
		const axis = direction && edit.axis ? this.workspace.revolution.axisGeometry(edit.axis, undefined) : undefined;
		this.workspace.view?.setRevolveSelection([], [], axis?.points);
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
		showPick(this.axisPicker, this.clearAxis, Number(Boolean(edit.axis)), edit.picking === 'axis');
		element('surface-revolve-axis-source-row').hidden = edit.picking !== 'axis';
		element('surface-revolve-angle-label').textContent = twoSides ? 'Angle 1' : 'Angle';
		element('surface-revolve-angle-row').hidden = this.angle.disabled = !partial;
		element('surface-revolve-angle-2-row').hidden = this.angle2.disabled = !partial || !twoSides;
		this.turnDirection.blocked = partial ? undefined : needsPartialExtent;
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
		if (!this.edit) return;
		setBlocked(this.panels[this.edit.tool].ok, this.workspace.documents.isOpening ? waitFor.document
			: this.previewReady ? undefined : this.lacks ?? this.previewFailure ?? waitFor.preview);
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
		this.previewFailure = undefined;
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
		this.previewFailure = data.mesh ? undefined : data.failure ?? 'Click more curves or edges until they close a loop.';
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
