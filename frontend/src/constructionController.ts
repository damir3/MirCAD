import { setBlocked } from './blocked';
import { roundCoord } from './modelInputs';
import { button, input, element, segmented } from './dom';
import { datumFrame, faceIndices } from './modelInputs';
import { constructionDependents, constructionDraftPick, constructionExpressionError, constructionModes, currentConstruction, currentDefinition, fromOrigin, isAxisPath, isFreePoint, isOrigin, pathExtent, pathInputs, planeFromNormal, planeNormal, renamedConstruction, resolveConstruction, surfacePoint,
	type ConstructionDefinition, type ConstructionGeometry, type ConstructionInput, type ConstructionItem, type ConstructionKind, type ConstructionMode, type ConstructionPreview, type ModeField, type OwnPoint, type SplineTangent } from './construction';
import { constructionModeIcons, mircadIcons } from './icons';
import type { FaceKey, Point3 } from './modelProtocol';
import { sketchCurves, sketchPoint } from './modelProtocol';
import { sketchPathCurve } from './pathCurve';
import { Vector3 } from 'three';
import { VIEWPORT_STYLES } from './styles';
import { featurePointInputs, pathSplines, resolvedRegion, sketchAxis } from './project';
import type { ConstructionDisplay, SplineDrawing } from './constructionGizmo';
import { renderOrderedList } from './orderedList';
import type { HistoryDirection } from './projectHistory';
import { leastBendRadius } from './splineCurve';
import { nextConstructionName, SplineEdit, type BoundTangent } from './splineDraft';
import { deriveTimelineOrder, isCircular } from './timelineModel';
import { entryOf, someExpressions } from './valueExpressions';
import type { ConstructionSelection, ConstructionViewportInput, SweepPathPick } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'currentId' | 'currentUnion' | 'documents' | 'extrudeFeatureId' | 'featureValueControls' | 'fieldNumber' | 'finishInlineRename'
	| 'boundaryFill' | 'mirrorToolController' | 'circularPatternToolController' | 'history' | 'modelBuild' | 'modelTools' | 'newId' | 'pathPatternToolController' | 'patternToolController' | 'pickPrimitiveConstructionPoint' | 'primitiveDraft' | 'primitivePlacementPoint'
	| 'primitives' | 'primitivePointCoordinates' | 'primitivePointOffset' | 'primitiveProfileFrame' | 'profileRequestSeq'
	| 'liveSweepPath' | 'number' | 'profileSelection' | 'sceneSelection' | 'selectedEdges' | 'selectedFeatureId'
	| 'show' | 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession' | 'straightBodyEdge'
	| 'lofting' | 'surfaceTools' | 'sweeping' | 'timeline' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

/** `spline` is there while the item is a spline: it holds the construction points that change with it. */
type ConstructionDraft = ConstructionDefinition & { id?: number; spline?: SplineEdit };

type FaceTangent = Extract<SplineTangent, { kind: 'face' }>;

export class ConstructionController {
	private readonly constructionKinds: Record<ConstructionKind, string> = { plane: 'Plane', axis: 'Axis', point: 'Point', curve: 'Spline' };
	readonly constructionTools: readonly ConstructionKind[] = ['plane', 'axis', 'point', 'curve'];
	readonly constructionToolButtons = this.constructionTools.map(kind => button(`${kind}-tool`));
	readonly constructionModeIds = Object.keys(constructionModes) as ConstructionMode[];
	readonly constructionModeButtons = element('construction-modes');
	private readonly constructionValues = element('construction-values');
	private readonly tangentChainRow = element('construction-tangent-chain-row');
	private readonly tangentChain = input('construction-tangent-chain');
	readonly constructionSettings = element<HTMLFormElement>('construction-settings');
	readonly constructionApply = button('construction-apply');
	private readonly constructionClear = button('construction-clear');
	// With no explicit choice the picked reference determines the point mode.
	private pointModeExplicit = false;
	private readonly splinePoints = element('spline-points');
	private readonly splinePointList = element<HTMLOListElement>('spline-point-list');
	private readonly splinePointMode = segmented<'edit' | 'add'>('spline-add-points');
	/** The coordinates of the selected point, or how far it is from what it stands on. */
	private readonly pointPlace = element('spline-point-place');
	private readonly pointFields = (['x', 'y', 'z'] as const).map(axis => input(`spline-point-${axis}`));
	private readonly tangentKind = segmented<'auto' | 'bound' | 'free'>('spline-tangent-kind');
	private readonly tangentTarget = button('spline-tangent-target');
	private readonly tangentAlign = segmented<FaceTangent['align']>('spline-tangent-align');
	private readonly tangentLength = input('spline-tangent-length');
	private readonly tangentOrientation = segmented<'forward' | 'reverse'>('spline-tangent-flip');
	/** What the list of points shows, to leave it alone while a point is dragged. */
	private splineRows = '';
	constructionDraft: ConstructionDraft | undefined;
	selectedConstructionId: number | undefined;

	constructor(private readonly workspace: Workspace) {
		for (const [index, control] of this.constructionToolButtons.entries()) control.onclick = () => this.beginConstruction(this.constructionTools[index]);
		this.constructionSettings.onsubmit = event => {
			event.preventDefault();
			this.applyConstruction();
		};
		this.constructionClear.onclick = () => {
			const draft = this.constructionDraft;
			if (!draft) return;
			draft.inputs = [];
			delete draft.tangents;
			if (constructionModes[draft.mode].kind === 'point' && !this.pointModeExplicit) this.resetConstructionControls();
			this.refreshConstruction();
		};
		this.splinePointMode.onchange = () => {
			const edit = this.constructionDraft?.spline;
			if (!edit) return;
			edit.adding = this.splinePointMode.value === 'add';
			this.refreshConstruction();
		};
		this.bindPointFields();
		this.bindTangentControls();
		button('construction-cancel').onclick = this.cancelConstruction.bind(this);
	}

	constructionEntry(id: number | undefined): ConstructionItem | undefined {
		return this.workspace.documents.project.construction.find(item => item.id === id);
	}

	/** The construction of the part, with the numbers that the parameters give now. */
	private currentItems(): ConstructionItem[] {
		return currentConstruction(this.workspace.documents.project.construction, this.workspace.documents.parameterValues);
	}

	/** Has the open item follow parameters that were changed or renamed. */
	changeParameters(renames: ReadonlyMap<string, string>, values: ReadonlyMap<string, number>): void {
		const draft = this.constructionDraft;
		if (!draft) return;
		draft.spline?.changeParameters(renames, values);
		const { inputs, values: numbers, expressions } = currentDefinition(renamedConstruction(draft, renames), values);
		Object.assign(draft, { inputs, values: numbers, ...someExpressions(expressions) });
	}

	/** What is typed for a number that can follow parameters. Text without a result stays as an expression, so that the item is not drawn. */
	private typed(field: HTMLInputElement, now: number): { value: number; expression: string | null } {
		const entry = entryOf(field.value);
		if (typeof entry === 'number' && Number.isFinite(entry)) return { value: entry, expression: null };
		const value = this.workspace.fieldNumber(field);
		return { value: Number.isFinite(value) ? value : now, expression: field.value.trim() };
	}

	private constructionFace(key: FaceKey) {
		for (const body of this.workspace.modelBuild.bodies) {
			const axis = faceIndices(body, key).map(index => body.faceAxes[index]).find(Boolean);
			if (axis) return axis;
		}
	}

	constructionResolver() {
		const activeConstruction = this.workspace.documents.project.construction.filter(
			item => !this.workspace.timeline.isItemRolledBackByMarker(item.id),
		);
		const edit = this.workspace.tool === 'construct' ? this.constructionDraft?.spline : undefined;
		return resolveConstruction(edit?.applied(activeConstruction) ?? activeConstruction, {
			parameters: this.workspace.documents.parameterValues,
			point: ref => this.workspace.view?.resolveSnapPoint(ref),
			mesh: id => this.workspace.documents.project.references?.find(entry => entry.id === id),
			datum: axis => datumFrame({ axis, offset: 0 }),
			sketch: id => {
				if (this.workspace.timeline.isItemRolledBackByMarker(id)) return;
				const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === id);
				return sketch && this.workspace.sketchPlaneFrame(sketch);
			},
			face: key => {
				const axis = this.constructionFace(key);
				if (axis?.planar) return planeFromNormal(axis.origin, axis.direction);
			},
			round: key => {
				for (const body of this.workspace.modelBuild.bodies) {
					const round = faceIndices(body, key).map(index => body.roundSurfaces?.[index]).find(Boolean);
					if (round) return round;
				}
			},
			curve: input => {
				if (input.kind === 'edge') return this.workspace.view?.edgeCurve(input);
				const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === input.id);
				const plane = sketch && this.workspace.sketchPlaneFrame(sketch);
				const state = sketch && this.workspace.sketchSession.states.get(sketch.id);
				if (!plane || !state || state.projectionError) return;
				const curve = sketchCurves(state.drawing, this.workspace.sketchProjection(sketch)).get(input.line);
				return curve && sketchPathCurve(plane, curve.segments);
			},
			center: input => {
				if (!this.workspace.view) return;
				if (input.kind === 'face') {
					for (const body of this.workspace.modelBuild.bodies) {
						const [face] = faceIndices(body, input.face);
						if (face !== undefined) return this.workspace.view.faceCenter({ body: body.id, face });
					}
					return;
				}
				const state = this.workspace.sketchSession.states.get(input.id);
				const region = input.region && resolvedRegion(state, input.region);
				return this.workspace.view.sketchCenter(input.id, region ? state?.regions.indexOf(region) : undefined);
			},
			axis: input => {
				if (input.kind === 'edge') return this.workspace.straightBodyEdge(input);
				if (input.kind === 'faceAxis') {
					const axis = this.constructionFace(input.face);
					if (!axis) return;
					if (input.boundary) {
						const edge = axis.boundary.find(edge => edge.key === input.boundary);
						return edge && [edge.a, edge.b];
					}
					const end: Point3 = [axis.origin[0] + axis.direction[0], axis.origin[1] + axis.direction[1], axis.origin[2] + axis.direction[2]];
					return [axis.origin, end];
				}
				const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === input.id);
				const plane = sketch && this.workspace.sketchPlaneFrame(sketch);
				const line = sketch && sketchAxis(this.workspace.sketchSession.states.get(sketch.id), input.line, this.workspace.sketchProjection(sketch));
				if (plane && line) return [sketchPoint(plane, line[0]), sketchPoint(plane, line[1])];
			},
		});
	}

	private constructionCaption(draft: ConstructionDefinition): string {
		if (draft.mode !== 'planeAlongPath' || !draft.inputs.length || isAxisPath(draft.inputs[0])) {
			const round = draft.mode === 'tangentPlane' || draft.mode === 'perpendicularPlane';
			return draft.inputs.map((input, index) => round && index === 0 && (input.kind === 'faceAxis' || input.kind === 'meshAxis')
				? 'Round face' : this.constructionInputName(input)).join(' · ');
		}
		const { curves, reference } = pathInputs(draft.inputs);
		const path = curves.length === 1 ? '1 curve' : `${curves.length} curves`;
		return reference ? `${path} · ${this.constructionInputName(reference)}` : path;
	}

	private constructionHint(draft: ConstructionDraft): string {
		if (draft.spline) return this.splineHint(draft, draft.spline);
		if (draft.mode === 'vertexPoint' && this.pointModeExplicit) return 'Select a vertex, edge midpoint, center, sketch point or construction point.';
		if (draft.mode === 'spacePoint' && this.pointModeExplicit) return 'Pick a point, surface or sketch, or click empty space on XY. Adjust the X, Y and Z offsets.';
		if (constructionDraftPick(draft) === 'scenePoint') switch (draft.mode) {
			case 'perpendicularFace': return 'Select a vertex, edge midpoint, face center or construction point, or apply at the face midpoint.';
			case 'planeAlongPath': return 'Select a vertex, edge midpoint, sketch point or construction point that the plane should pass through.';
			case 'perpendicularPlane': return 'Optionally select a vertex, sketch point or construction point to place the plane.';
		}
		if (draft.inputs.length && draft.mode === 'tangentPlane') return 'Optionally select a plane to measure the angle from.';
		if (draft.inputs.length && draft.mode === 'planeAlongPath' && !isAxisPath(draft.inputs[0])) return 'Drag the arrow or click a point on the path to place the plane, or select more connected curves.';
		if (draft.inputs.length && draft.mode === 'perpendicularPlane') return 'Optionally select a point or another plane to place the plane.';
		return constructionModes[draft.mode].hint;
	}

	private constructionInputName(input: ConstructionInput): string {
		switch (input.kind) {
			case 'construction': return this.constructionEntry(input.id)?.name ?? 'Construction';
			case 'datum': return input.axis;
			case 'global': return `${input.axis} axis`;
			case 'sketch': return this.workspace.documents.project.sketches.find(sketch => sketch.id === input.id)?.name ?? 'Sketch';
			case 'face': return 'Planar face';
			case 'faceAxis': return 'Face axis';
			case 'sketchLine': return 'Sketch line';
			case 'edge': return 'Straight edge';
			case 'sketchPoint': return 'Sketch point';
			case 'edgePoint': return 'Edge point';
			case 'facePoint':
			case 'faceCenter': return 'Face point';
			case 'faceAxisCenter': return 'Surface center';
			case 'position': return 'Point';
			case 'meshPlane': return 'Mesh face';
			case 'meshAxis': return input.round ? 'Mesh axis' : 'Mesh edge';
			case 'meshPoint': return 'Mesh point';
		}
	}

	private splineHint({ inputs, values }: ConstructionDefinition, edit: SplineEdit): string {
		if (edit.picking) return 'Select an edge, a sketch curve, or a flat, cylindrical, conical or toroidal face for the tangent.';
		if (!edit.adding) {
			if (edit.selected === undefined) return 'Click a point to move it or to set its tangent, or click the spline to insert a point.';
			if (edit.pointValues(edit.selected, this.currentItems())) return 'Drag the arrows to move the point or type its place, or the ends of its handle to set the tangent.';
			return `“${this.splineNames(edit)[edit.selected]}” stands on other geometry: to move it, edit the point itself. Drag the ends of its handle to set the tangent.`;
		}
		switch (inputs.length) {
			case 0: return 'Click to place the first point, or select a construction point, a vertex or another snap point.';
			case 1: return 'Click to place the next point.';
			default: return `Click to add points. ${inputs.length > 2 && !values[0] ? 'Click the first point to close the spline, or click' : 'Click'} ✓ or press Enter to finish.`;
		}
	}

	/** What the points of the drawn spline are: the names of construction points, or what the others stand on. */
	private splineNames(edit: SplineEdit): string[] {
		const items = new Map(edit.applied(this.workspace.documents.project.construction).map(item => [item.id, item.name]));
		return (this.constructionDraft?.inputs ?? []).map(input => input.kind !== 'construction' ? this.constructionInputName(input) : items.get(input.id) ?? 'Missing point');
	}

	/** Shows the points of the spline, its length and how tightly it bends. */
	private syncSplinePanel(draft: ConstructionDraft, geometry: ConstructionGeometry | undefined, { resolvePoint }: ReturnType<typeof resolveConstruction>): void {
		const edit = draft.spline;
		element('construction-inputs-row').hidden = Boolean(edit);
		this.splinePoints.hidden = !edit;
		const curve = geometry?.kind === 'curve' ? geometry : undefined;
		element('spline-size').hidden = !edit || !curve;
		if (!edit) return;
		this.splinePointMode.value = edit.adding ? 'add' : 'edit';
		if (curve) {
			const bend = leastBendRadius(curve.curve);
			element('spline-length').textContent = `${this.workspace.number.format(curve.path.length)} mm`;
			element('spline-bend').textContent = Number.isFinite(bend) ? `${this.workspace.number.format(bend)} mm` : 'Straight';
		}
		const names = this.splineNames(edit);
		// What makes a point a construction point, or takes it back. One that is nowhere stays what it is.
		const shared = draft.inputs.map(input => input.kind !== 'construction' ? 'no' : !resolvePoint(input) ? 'lost' : input.id < 0 ? 'new' : 'yes');
		const rows = JSON.stringify([names, shared, edit.selected]);
		if (rows === this.splineRows) return;
		const grown = this.splinePointList.childElementCount < names.length;
		this.splineRows = rows;
		const change = (action: () => void) => () => { action(); this.refreshConstruction(); };
		renderOrderedList(this.splinePointList, names.map((label, index) => ({
			label, selected: index === edit.selected, controls: [this.sharedPointToggle(edit, index, label, shared[index])],
			onHover: over => this.workspace.view?.markFitPoint(over ? index : undefined),
			onSelect: change(() => edit.select(index)),
		})), {
			noun: 'point',
			move: (from, to) => change(() => edit.reorderPoint(from, to))(),
			remove: index => change(() => edit.removePoint(index))(),
		});
		if (grown && edit.selected === names.length - 1) this.splinePointList.scrollTop = this.splinePointList.scrollHeight;
	}

	/** The button that shows whether a point of the spline is a construction point, and changes that. */
	private sharedPointToggle(edit: SplineEdit, index: number, name: string, shared: 'no' | 'new' | 'yes' | 'lost'): HTMLButtonElement {
		const toggle = document.createElement('button');
		toggle.type = 'button';
		toggle.className = 'mircad-ordered-btn mircad-shared-point';
		toggle.innerHTML = mircadIcons.point;
		toggle.setAttribute('aria-label', `${name}: construction point`);
		toggle.setAttribute('aria-pressed', String(shared !== 'no'));
		setBlocked(toggle, shared === 'lost' ? 'The construction point is missing: remove it here, or restore it.' : undefined, {
			no: 'Make it a construction point, which other operations can use',
			new: 'A construction point that is made with the spline. Click to keep it inside the spline',
			yes: 'A construction point: the spline follows it. Click to give the spline a point of its own here; the construction point stays',
			lost: 'A construction point',
		}[shared]);
		toggle.onclick = () => {
			const construction = this.currentItems();
			if (shared === 'no') edit.extractPoint(index, construction);
			else edit.embedPoint(index, construction, point => this.constructionResolver().resolvePoint(point)?.point.toArray());
			this.refreshConstruction();
		};
		return toggle;
	}

	/** Moves the selected point from the panel. */
	private bindPointFields(): void {
		for (const [axis, field] of this.pointFields.entries()) {
			field.oninput = () => {
				const edit = this.constructionDraft?.spline;
				const items = this.currentItems();
				const values = edit?.pointValues(edit.selected, items);
				if (!edit || edit.selected === undefined || !values) return;
				const { value, expression } = this.typed(field, values[axis]);
				const before = edit.pointExpressions(edit.selected, items);
				const [x, y, z] = values.map((number, index) => index === axis ? value : number);
				edit.movePoint(edit.selected, [x, y, z], items, false, values.map((_, index) => index === axis ? expression : before?.[index] ?? null));
				this.refreshConstruction();
			};
		}
		// These keys end the typing of one number, not the work on the spline. The next Enter is for OK.
		this.pointPlace.addEventListener('keydown', event => {
			if (event.target instanceof HTMLInputElement && (event.key === 'Enter' || event.key === 'Escape')) event.preventDefault();
		});
		// It comes after the blur, where a field takes back what has no result.
		this.pointPlace.addEventListener('focusout', () => this.constructionDraft?.spline?.finish());
	}

	/** Shows where the selected point is, unless that is not for the spline to say. */
	private syncPointFields(edit: SplineEdit | undefined): void {
		const items = this.currentItems();
		const values = edit && !edit.picking ? edit.pointValues(edit.selected, items) : undefined;
		this.pointPlace.hidden = !values;
		if (!edit || !values) return;
		const point = this.constructionDraft!.inputs[edit.selected!];
		const place = point.kind === 'construction' ? edit.applied(items).find(({ id }) => id === point.id)?.inputs[0] : point;
		const suffix = place && (point.kind === 'construction' ? isOrigin(place) : isFreePoint(place)) ? '' : ' offset';
		const expressions = edit.pointExpressions(edit.selected, items);
		for (const [axis, field] of this.pointFields.entries()) {
			this.pointPlace.querySelector(`label[for="${field.id}"]`)!.textContent = `${'XYZ'[axis]}${suffix}`;
			const entry = expressions?.[axis] ?? values[axis];
			// What is being typed stays as it is written.
			if (entry !== (typeof entry === 'number' ? entryOf(field.value) : field.value.trim())) field.value = String(entry);
		}
	}

	/** Changes the tangent of the selected point from the panel. */
	private bindTangentControls(): void {
		const open = () => {
			const draft = this.constructionDraft, edit = draft?.spline;
			return draft && edit?.selected !== undefined ? { draft, edit, index: edit.selected, tangent: edit.tangent(edit.selected) } : undefined;
		};
		this.tangentKind.onchange = () => {
			const at = open();
			if (!at) return;
			at.edit.picking = this.tangentKind.value === 'bound';
			if (this.tangentKind.value === 'auto') at.edit.setTangent(at.index, null);
			else if (this.tangentKind.value === 'free') {
				const vector = this.splineHandleAt(at.draft, at.index);
				if (vector) at.edit.setTangent(at.index, { kind: 'free', vector });
			}
			this.refreshConstruction();
		};
		this.tangentTarget.onclick = () => {
			const at = open();
			if (!at) return;
			at.edit.picking = !at.edit.picking;
			this.refreshConstruction();
		};
		this.tangentAlign.onchange = () => {
			const at = open();
			if (at?.tangent?.kind !== 'face') return;
			at.edit.bindTangent(at.index, { ...at.tangent, align: this.tangentAlign.value }, this.constructionResolver().evaluate);
			this.refreshConstruction();
		};
		this.tangentOrientation.onchange = () => {
			const at = open();
			if (!at?.tangent || at.tangent.kind === 'free') return;
			at.edit.setTangent(at.index, { ...at.tangent, flip: this.tangentOrientation.value === 'reverse' });
			this.refreshConstruction();
		};
		const setLength = (done: boolean) => {
			const at = open();
			if (!at?.tangent) return;
			const length = this.tangentLength.value === '' ? null : this.tangentLength.valueAsNumber;
			if (at.tangent.kind !== 'free') {
				if (length === null || length > 0) at.edit.setTangent(at.index, { ...at.tangent, length }, done);
			} else if (length !== null && length > 0) {
				at.edit.setTangent(at.index, { kind: 'free', vector: new Vector3(...at.tangent.vector).setLength(length).toArray() }, done);
			}
			this.refreshConstruction();
		};
		this.tangentLength.oninput = () => setLength(false);
		this.tangentLength.onchange = () => {
			setLength(true);
			this.syncTangentLength(true);
		};
	}

	/**
	 * Half the handle that a point of the spline has now, or would have by itself while the spline cannot be drawn.
	 * Where its halves differ it is the shorter one, which folds the spline on neither side.
	 */
	private splineHandleAt(draft: ConstructionDefinition, index: number): Point3 | undefined {
		const resolver = this.constructionResolver();
		const { handles, reaches } = resolver.evaluate(draft) ?? resolver.evaluate({ ...draft, tangents: undefined }) ?? {};
		if (!handles || !reaches || Math.hypot(...handles[index]) <= 1e-6) return;
		return new Vector3(...handles[index]).multiplyScalar(Math.min(...reaches[index])).toArray();
	}

	/** Binds the tangent of the selected point to what was picked for it. */
	private pickTangent(draft: ConstructionDraft, edit: SplineEdit, picked: ConstructionViewportInput): void {
		const index = edit.selected;
		if (index === undefined) return;
		const now = edit.tangent(index);
		const length = now && now.kind !== 'free' ? now.length : null;
		const { evaluate } = this.constructionResolver();
		if (picked.kind === 'edge' || picked.kind === 'sketchLine') edit.bindTangent(index, { kind: 'edge', edge: picked, length }, evaluate);
		else if (picked.kind === 'face' || picked.kind === 'faceAxis') {
			edit.bindTangent(index, { kind: 'face', face: picked, align: now?.kind === 'face' ? now.align : 'normal', length }, evaluate);
		} else return;
		edit.picking = this.refuseOwnGeometry(draft, edit);
		this.refreshConstruction();
	}

	/** Takes back the last step when it has the spline stand on what is made from it. Returns whether it did. */
	private refuseOwnGeometry(draft: ConstructionDraft, edit: SplineEdit): boolean {
		if (draft.id === undefined || !this.madeFromItself(draft, edit)) {
			// Nor does the refusal of an earlier pick stay.
			this.workspace.show(this.constructionHint(draft));
			return false;
		}
		edit.discard();
		this.workspace.show('This geometry depends on the spline. Select other geometry.', true);
		return true;
	}

	/** Sets the tangent of the selected point from its handle in the view. */
	private dragHandle(draft: ConstructionDraft, edit: SplineEdit, vector: Point3, done: boolean): void {
		if (edit.selected === undefined) return;
		const tangent = edit.tangent(edit.selected);
		const [x, y, z] = vector.map(roundCoord);
		edit.setTangent(edit.selected, tangent && tangent.kind !== 'free' ? { ...tangent, length: roundCoord(Math.hypot(...vector)) }
			: { kind: 'free', vector: [x, y, z] }, done);
		if (this.constructionDraft === draft) this.refreshConstruction();
	}

	/** Shows the tangent of the selected point. */
	private syncTangentPanel(edit: SplineEdit | undefined, handles: ConstructionPreview['handles']): void {
		const panel = element('spline-tangent');
		panel.hidden = edit?.selected === undefined;
		const tangent = edit?.tangent(edit.selected) ?? null;
		const bound = tangent && tangent.kind !== 'free' ? tangent : undefined;
		const picking = Boolean(edit?.picking);
		// A hidden field that is out of range must not hold back the form.
		this.tangentLength.disabled = panel.hidden || !tangent;
		if (!edit || edit.selected === undefined) return;
		this.tangentKind.value = picking || bound ? 'bound' : tangent ? 'free' : 'auto';
		this.tangentKind.blockOptions(kind => kind === 'free' && !tangent && !handles?.[edit.selected!] ? 'Add another point first.' : undefined);
		element('spline-tangent-target-row').hidden = !picking && !bound;
		this.tangentTarget.textContent = bound ? this.tangentName(bound) : 'Select';
		this.tangentTarget.classList.toggle('empty', !bound);
		this.tangentTarget.ariaPressed = String(picking);
		element('spline-tangent-align-row').hidden = bound?.kind !== 'face';
		if (bound?.kind === 'face') this.tangentAlign.value = bound.align;
		element('spline-tangent-flip-row').hidden = !bound;
		this.tangentOrientation.value = bound?.flip ? 'reverse' : 'forward';
		element('spline-tangent-length-row').hidden = !tangent;
		const handle = handles?.[edit.selected];
		this.tangentLength.placeholder = bound && handle ? String(roundCoord(Math.hypot(...handle))) : '';
		this.syncTangentLength(false);
	}

	/** Shows the length of the handle, but leaves alone what is being typed. */
	private syncTangentLength(typed: boolean): void {
		const edit = this.constructionDraft?.spline;
		const tangent = edit?.tangent(edit.selected);
		if (!tangent) return;
		const { tangentLength: field } = this;
		const length = tangent.kind === 'free' ? Math.hypot(...tangent.vector) : tangent.length;
		const shown = field.value === '' ? null : field.valueAsNumber;
		if (!typed && field === document.activeElement && (shown === null ? tangent.kind === 'free' || field.validity.badInput : !(shown > 0))) return;
		if (length === null ? shown !== null || field.validity.badInput : shown === null || !(Math.abs(shown - length) < 1e-3)) {
			field.value = length === null ? '' : String(roundCoord(length));
		}
	}

	private tangentName(tangent: BoundTangent): string {
		if (tangent.kind === 'edge') return tangent.edge.kind === 'edge' ? 'Edge' : 'Sketch curve';
		return tangent.face.kind === 'face' ? 'Planar face' : 'Round face';
	}

	/** Why the open spline is not drawn, though it has enough points. */
	private splineProblem(draft: ConstructionDraft, resolver: ReturnType<typeof resolveConstruction>): string {
		if (draft.values[0] && draft.inputs.length < 3) return 'A closed spline needs three points or more.';
		const problem = resolver.tangentProblem(draft);
		if (!problem) return 'Two points next to each other are in the same place, or a point is missing.';
		const at = `At point ${problem.index + 1}`;
		return problem.reason === 'square' ? `${at} the spline comes straight at the face and has no way along it. Select Normal.`
			: `${at} the edge or face for the tangent is missing or gives no direction. Select another one, or Auto.`;
	}

	/** The splines in the path of the open tool. */
	private pickedPath() {
		const { workspace } = this;
		switch (workspace.tool) {
			case 'loft': return pathSplines(workspace.lofting.loftRails);
			case 'sweep': return pathSplines(workspace.sweeping.sweepPath);
			case 'primitive': return pathSplines(workspace.primitiveDraft?.path ?? []);
			case 'surfaceLoft':
			case 'surfaceRevolve':
			case 'surfaceSweep':
			case 'ruled':
			case 'patch': return pathSplines(workspace.surfaceTools.path);
			case 'pathPattern': return pathSplines(workspace.pathPatternToolController.pathEdit?.path ?? []);
			default: return [];
		}
	}

	refreshConstruction(): void {
		const draft = this.workspace.tool === 'construct' && !this.workspace.documents.isOpening ? this.constructionDraft : undefined;
		const resolver = this.constructionResolver();
		const excluded = draft?.id === undefined ? new Set<number>()
			: constructionDependents(this.workspace.documents.project.construction, new Set([draft.id]));
		const primitive = this.workspace.tool === 'primitive' && !this.workspace.documents.isOpening ? this.workspace.primitiveDraft : undefined;
		const primitiveProfile = primitive?.profile;
		const placementPlane = primitive && this.workspace.primitiveProfileFrame(primitive);
		const placementPoint = primitive && placementPlane && this.workspace.primitivePlacementPoint(primitive, placementPlane);
		const primitivePickingPoint = Boolean(primitive && primitive.pickingPoint && !primitive.pickingProfile && placementPlane);
		const tangent = draft?.spline?.tangent(draft.spline.selected);
		const tangentGuide = tangent?.kind === 'edge' ? tangent.edge : tangent?.kind === 'face' ? tangent.face : undefined;
		const selected: ConstructionInput[] = primitiveProfile ? [
			...(primitiveProfile.support ? [{ kind: 'face' as const, face: primitiveProfile.support }]
				: primitiveProfile.plane && 'axis' in primitiveProfile.plane ? [{ kind: 'datum' as const, axis: primitiveProfile.plane.axis }] : []),
			...(placementPoint ? [{ kind: 'position' as const, point: placementPoint, normal: [0, 0, 1] as Point3 }] : []),
		] : draft && (draft.mode === 'angledPlane' || draft.mode === 'midplane' || draft.mode === 'planeThroughEdges' || draft.mode === 'planeThroughPoints' || draft.mode === 'twoPoints' || draft.mode === 'perpendicularFace'
			|| draft.mode === 'tangentPlane' || draft.mode === 'perpendicularPlane' || draft.mode === 'planeAlongPath')
			? draft.inputs : tangentGuide ? [tangentGuide] : [];
		const references: ConstructionSelection | undefined = selected.length
			? { datums: [], axes: [], faces: [], edges: [], sketches: [], points: [] } : undefined;
		if (references) for (const input of selected) {
			switch (input.kind) {
				case 'datum':
					references.datums.push(input.axis);
					break;
				case 'global':
					references.axes.push(input.axis);
					break;
				case 'face':
				case 'faceAxis':
					for (const body of this.workspace.modelBuild.bodies) {
						const [face] = faceIndices(body, input.face);
						if (face === undefined) continue;
						references.faces.push({ body: body.id, face });
						break;
					}
					break;
				case 'sketch': {
					const state = this.workspace.sketchSession.states.get(input.id);
					const region = input.region && resolvedRegion(state, input.region);
					references.sketches.push({ id: input.id, region: region ? state?.regions.indexOf(region) : undefined });
					break;
				}
				case 'edge':
					references.edges.push(input);
					break;
				case 'position':
				case 'sketchPoint':
				case 'edgePoint':
				case 'facePoint':
				case 'faceCenter':
				case 'faceAxisCenter':
				case 'meshPoint': {
					const point = resolver.resolvePoint(input)?.point.toArray();
					if (point) references.points.push(point);
					break;
				}
			}
		}
		const patternSelected = this.workspace.tool === 'boundaryFill'
			? new Set(this.workspace.boundaryFill.selectedConstructionIds())
			: this.workspace.tool === 'mirror'
			? new Set(this.workspace.mirrorToolController.selectedConstructionIds())
			: this.workspace.tool === 'pattern'
			? new Set(this.workspace.patternToolController.selectedConstructionIds())
			: this.workspace.tool === 'circularPattern'
				? new Set(this.workspace.circularPatternToolController.selectedConstructionIds())
				: this.workspace.tool === 'pathPattern'
					? new Set(this.workspace.pathPatternToolController.selectedConstructionIds())
					: undefined;
		const path = new Set(this.pickedPath().map(({ id }) => id));
		const edit = draft?.spline;
		const construction = this.currentItems();
		const items: ConstructionDisplay[] = this.workspace.visibility.construction.group ? (edit?.applied(construction) ?? construction).flatMap(item => {
			if (item.id === draft?.id || this.workspace.visibility.construction.hidden.has(item.id)
				|| this.workspace.timeline.isItemRolledBackByMarker(item.id)) return [];
			const result = resolver.item(item.id);
			return result ? [{ id: item.id, name: item.name, geometry: result.geometry,
				selected: item.id === this.selectedConstructionId || Boolean(patternSelected?.has(item.id)) || path.has(item.id),
				reference: selected.some(input => input.kind === 'construction' && input.id === item.id) }] : [];
		}) : [];
		if (this.workspace.tool === 'mirror') {
			items.push(...this.workspace.mirrorToolController.previewConstructionItems());
		} else if (this.workspace.tool === 'pattern') {
			items.push(...this.workspace.patternToolController.previewConstructionItems());
		} else if (this.workspace.tool === 'circularPattern') {
			items.push(...this.workspace.circularPatternToolController.previewConstructionItems());
		} else if (this.workspace.tool === 'pathPattern') {
			items.push(...this.workspace.pathPatternToolController.previewConstructionItems());
		}
		const result = draft && resolver.evaluate(draft);
		const spec = draft && constructionModes[draft.mode];
		const pickMode = draft?.mode === 'vertexPoint' && this.pointModeExplicit ? 'point' : draft && constructionDraftPick(draft);
		if (draft && spec) {
			const hint = this.constructionHint(draft);
			element('construction-hint').textContent = hint;
			const caption = this.constructionCaption(draft);
			this.syncConstructionFields(draft);
			this.syncSplinePanel(draft, result?.geometry, resolver);
			this.syncPointFields(draft.spline);
			this.syncTangentPanel(draft.spline, result?.handles);
			// Fields that are hidden are not refreshed.
			this.constructionValues.hidden = spec.kind === 'point' && !draft.inputs.length;
			this.workspace.featureValueControls.refresh();
			const refs = element('construction-inputs');
			refs.textContent = caption || 'Select';
			refs.title = caption;
			refs.classList.toggle('empty', !caption);
			this.constructionClear.hidden = !draft.inputs.length;
			const error = element('construction-error');
			const waiting = draft.mode === 'planeAlongPath' && draft.values[0] === pathExtent.toObject && !pathInputs(draft.inputs).reference;
			error.hidden = draft.inputs.length < ('minCount' in spec ? spec.minCount : spec.count) || waiting || Boolean(result);
			const errors: Partial<Record<ConstructionMode, string>> = {
				midplane: 'Select two distinct planes.',
				planeThroughEdges: 'Select two distinct, coplanar straight edges.',
				planeThroughPoints: 'Select three points that do not lie on one line.',
				tangentPlane: 'Select a reference plane that is not square to the axis of the face.',
				perpendicularPlane: 'Select a point off the axis of the face, or a plane that crosses the selected one.',
				planeAlongPath: 'The path is missing or no longer connected.',
				twoPlanes: 'Select intersecting planes.',
				twoPoints: 'Select two distinct points.',
			};
			const problem = constructionExpressionError(draft, this.workspace.documents.parameterValues) ?? (draft.spline ? this.splineProblem(draft, resolver) : errors[draft.mode] ?? 'Check the reference and parameter values.');
			error.textContent = problem;
			setBlocked(this.constructionApply, result ? undefined : error.hidden ? hint : problem);
		}
		this.workspace.view?.setConstruction(items, result,
			primitivePickingPoint ? 'primitivePoint' : edit?.picking ? 'splineTangent' : draft?.mode === 'midplane' ? 'midplane' : pickMode,
			references, excluded, reference => {
				if (primitive) this.workspace.pickPrimitiveConstructionPoint(reference);
				else this.acceptConstructionInput(reference);
			}, this.turnConstruction.bind(this), primitivePickingPoint ? placementPlane : undefined, draft && edit && this.splineDrawing(draft, edit, resolver, result));
		if (primitive?.point && placementPlane && placementPoint && !primitivePickingPoint
			&& !primitive.pickingProfile && !primitive.pending) {
			const reference = primitive.point.kind === 'reference';
			this.workspace.view?.setTransformGizmo({
				origin: placementPoint,
				placePopup: this.workspace.primitives.primitivePopup.place,
				axes: { x: placementPlane.x_dir, y: placementPlane.y_dir, z: planeNormal(placementPlane).toArray() },
				translation: reference ? [0, 0, this.workspace.primitivePointOffset()] : this.workspace.primitivePointCoordinates(),
				rotation: [0, 0, 0],
				translateAxes: reference ? ['z'] : ['x', 'y', 'z'],
				translatePlanes: reference ? [] : ['xy', 'yz', 'xz'],
				rotateAxes: [],
				axisLabels: reference ? ['', '', 'Offset'] : undefined,
				arrowAnchor: reference ? 'tail' : undefined,
			});
		} else if (draft?.mode === 'spacePoint' && result?.geometry.kind === 'point') {
			this.showPointGizmo(result.geometry.point, draft.values);
		} else if (draft && edit) {
			const values = edit.picking ? undefined : edit.pointValues(edit.selected, construction);
			const place = values && resolver.resolvePoint(draft.inputs[edit.selected!]);
			if (place) this.showPointGizmo(place.point.toArray(), values);
			else this.workspace.view?.setTransformGizmo(undefined);
		} else if ((draft?.mode === 'offsetPlane' || draft?.mode === 'angledPlane' || draft?.mode === 'tangentPlane'
			|| draft?.mode === 'perpendicularPlane' || draft?.mode === 'planeAlongPath') && result?.geometry.kind === 'plane') {
			const { plane } = result.geometry;
			const offset = draft.mode === 'offsetPlane' ? draft.values[0]
				: draft.mode !== 'planeAlongPath' ? draft.values[1]
				: draft.values[0] === pathExtent.toObject ? draft.values[3] : result.path?.distance;
			this.workspace.view?.setTransformGizmo({
				origin: plane.origin,
				axes: { x: plane.x_dir, y: plane.y_dir, z: planeNormal(plane).toArray() },
				translation: [0, 0, offset ?? 0],
				rotation: [0, 0, 0],
				translateAxes: ['z'],
				translatePlanes: [],
				rotateAxes: [],
				axisLabels: ['', '', ''],
				axisColors: { z: VIEWPORT_STYLES.gizmos.axisOverlay.stroke },
				arrowAnchor: 'tail',
				stepless: draft.mode === 'planeAlongPath',
				track: result.path?.curve && { path: result.path.curve, distance: result.path.distance },
			});
		} else if (draft?.mode === 'vertexPoint' && result?.geometry.kind === 'point') {
			const anchor = draft.inputs[0] ? resolver.resolvePoint(draft.inputs[0]) : undefined;
			if (anchor) {
				const normal = anchor.normal.toArray();
				const frame = planeFromNormal(result.geometry.point, normal);
				this.workspace.view?.setTransformGizmo({
					origin: result.geometry.point,
					axes: { x: frame.x_dir, y: frame.y_dir, z: normal },
					translation: [0, 0, draft.values[0] ?? 0],
					rotation: [0, 0, 0],
					translateAxes: ['z'],
					translatePlanes: [],
					rotateAxes: [],
					axisLabels: ['', '', ''],
					axisColors: { z: VIEWPORT_STYLES.gizmos.axisOverlay.stroke },
					arrowAnchor: 'tail',
				});
			} else if (this.workspace.tool !== 'move' && this.workspace.tool !== 'extrude' && this.workspace.tool !== 'surfaceExtrude' && this.workspace.tool !== 'contourFlange' && this.workspace.tool !== 'pattern' && this.workspace.tool !== 'section') {
				this.workspace.view?.setTransformGizmo(undefined);
			}
		} else if (this.workspace.tool !== 'move' && this.workspace.tool !== 'extrude' && this.workspace.tool !== 'surfaceExtrude' && this.workspace.tool !== 'contourFlange' && this.workspace.tool !== 'pattern' && this.workspace.tool !== 'section') {
			this.workspace.view?.setTransformGizmo(undefined);
		}
	}

	private showPointGizmo(origin: Point3, [x = 0, y = 0, z = 0]: readonly number[]): void {
		this.workspace.view?.setTransformGizmo({
			origin,
			translation: [x, y, z],
			rotation: [0, 0, 0],
			translateAxes: ['x', 'y', 'z'],
			translatePlanes: ['xy', 'yz', 'xz'],
			rotateAxes: [],
		});
	}

	/** What the viewport draws of the spline that is drawn or edited. */
	private splineDrawing(draft: ConstructionDraft, edit: SplineEdit, resolver: ReturnType<typeof resolveConstruction>, { handles, reaches }: Pick<ConstructionPreview, 'handles' | 'reaches'> = {}): SplineDrawing {
		const points = draft.inputs.flatMap((input): Point3[] => {
			const place = resolver.resolvePoint(input);
			return place ? [place.point.toArray()] : [];
		});
		// Without one of its points the spline has no shape, and the rest have other numbers.
		const whole = points.length === draft.inputs.length;
		const { selected } = edit;
		const vector = selected === undefined ? undefined : handles?.[selected];
		const tangent = edit.tangent(selected);
		// The handle that the last point has by itself turns with the pointer while points are added.
		const handled = selected !== undefined && vector && !edit.picking && (tangent || !edit.adding);
		return {
			handle: handled ? { point: points[selected], vector, reach: reaches![selected], bound: Boolean(tangent && tangent.kind !== 'free'), onDrag: (next, done) => this.dragHandle(draft, edit, next, done) } : undefined,
			points: whole ? points : [], selected,
			closable: draft.inputs.length > 2 && !draft.values[0],
			extended: edit.adding && whole && !edit.picking ? point => resolver.evaluate({
				mode: draft.mode, values: draft.values, inputs: [...draft.inputs, { kind: 'position', point, normal: [0, 0, 1] }], tangents: draft.tangents,
			})?.geometry : undefined,
		};
	}

	dragPlacement(translation: Point3, done: boolean): void {
		const draft = this.constructionDraft;
		if (!draft) return;
		if (draft.spline) {
			const { selected } = draft.spline;
			if (selected === undefined) return;
			const items = this.currentItems();
			const now = draft.spline.pointValues(selected, items);
			const [x, y, z] = translation.map((value, axis) => this.dragged(value, now?.[axis]));
			draft.spline.movePoint(selected, [x, y, z], items, done);
			this.refreshConstruction();
			return;
		}
		const setValue = (index: number, amount: number) => {
			const value = this.dragged(amount, draft.values[index]);
			if (value !== draft.values[index]) this.setConstructionValue(draft, index, value);
		};
		switch (draft.mode) {
			case 'spacePoint':
				translation.forEach((value, index) => setValue(index, value));
				break;
			case 'offsetPlane':
			case 'vertexPoint':
				setValue(0, translation[2]);
				break;
			case 'angledPlane':
			case 'tangentPlane':
			case 'perpendicularPlane':
				setValue(1, translation[2]);
				break;
			case 'planeAlongPath': {
				if (draft.values[0] === pathExtent.toObject) setValue(3, translation[2]);
				else if (draft.values[0] === pathExtent.absolute) setValue(2, translation[2]);
				else {
					const path = this.constructionResolver().evaluate(draft)?.path;
					if (path) this.setPathProportion(draft, translation[2] / path.length, Boolean(path.curve?.closed));
				}
				break;
			}
			default:
				return;
		}
		this.refreshConstruction();
	}

	/** Where a drag takes a value. One that it leaves alone keeps all its digits, and its expression. */
	private dragged(value: number, now: number | undefined): number {
		return now !== undefined && Math.abs(value - now) < 1e-6 ? now : roundCoord(value);
	}

	private setExpression(draft: ConstructionDefinition, index: number, expression: string | null): void {
		const expressions = draft.values.map((_, at) => at === index ? expression : draft.expressions?.[at] ?? null);
		delete draft.expressions;
		Object.assign(draft, someExpressions(expressions));
	}

	/** Gives a value a number, in place of an expression too. */
	private setConstructionValue(draft: ConstructionDefinition, index: number, value: number): void {
		draft.values[index] = value;
		this.setExpression(draft, index, null);
		element<HTMLInputElement | HTMLSelectElement>(`construction-value-${index}`).value = String(value);
	}

	/** A closed path starts again where it ends, so there the proportion drops whole turns and stays from -1 to 1. */
	private setPathProportion(draft: ConstructionDefinition, proportion: number, closed: boolean): void {
		const rounded = Math.round(proportion * 1e6);
		this.setConstructionValue(draft, 1, (closed && Math.abs(rounded) > 1e6 ? rounded % 1e6 || 0 : rounded) / 1e6);
	}

	/** Keeps the plane where it is when Plane Along Path measures its place another way. */
	private setPathExtent(draft: ConstructionDefinition, extent: number): void {
		const path = this.constructionResolver().evaluate(draft)?.path;
		draft.inputs = pathInputs(draft.inputs).curves;
		draft.values.forEach((value, index) => { this.setConstructionValue(draft, index, Number.isFinite(value) ? value : 0); });
		this.setConstructionValue(draft, 0, extent);
		if (extent === pathExtent.toObject) this.setConstructionValue(draft, 3, 0);
		else if (path && extent === pathExtent.absolute) this.setConstructionValue(draft, 2, roundCoord(path.distance));
		else if (path) this.setPathProportion(draft, path.distance / path.length, Boolean(path.curve?.closed));
	}

	private pickPerpendicularBase(draft: ConstructionDefinition, { base, ray, point }: Extract<ConstructionViewportInput, { kind: 'perpendicularBase' }>): void {
		draft.inputs = [base];
		if (base.kind === 'faceAxis' || base.kind === 'meshAxis') {
			if (point) draft.inputs.push({ kind: 'position', point, normal: [0, 0, 1] });
			return;
		}
		const plane = this.constructionResolver().resolvePlane(base);
		if (!plane) return;
		const normal = planeNormal(plane);
		const origin = new Vector3(...ray.origin), direction = new Vector3(...ray.direction);
		const facing = direction.dot(normal);
		if (Math.abs(facing) < 1e-6) return;
		const distance = new Vector3(...plane.origin).sub(origin).dot(normal) / facing;
		draft.inputs.push(surfacePoint(origin.addScaledVector(direction, distance).toArray(), normal.toArray(), base, plane));
	}

	/** Adds a curve, and those smoothly joined to it, to the path, or takes a picked one off it. */
	private pickPathCurve(draft: ConstructionDefinition, picked: SweepPathPick): void {
		const chain = this.tangentChain.checked;
		const input: ConstructionInput = picked.kind === 'edge' ? { kind: 'edge', body: picked.body, edge: picked.edge }
			: picked.kind === 'construction' ? { kind: 'construction', id: picked.id, curve: true }
			: { kind: 'sketchLine', id: picked.sketchId, line: picked.curveId };
		const key = JSON.stringify(input);
		const curves = isAxisPath(draft.inputs[0]) ? [] : pathInputs(draft.inputs).curves;
		let next = curves.filter(curve => JSON.stringify(curve) !== key);
		if (next.length === curves.length) {
			const smooth: ConstructionInput[] = !chain || picked.kind === 'construction' ? [input] : picked.kind === 'edge'
				? (this.workspace.view?.edgeSmoothChain(picked) ?? [picked]).map(({ body, edge }) => ({ kind: 'edge', body, edge }))
				: this.workspace.liveSweepPath([{ kind: 'sketch', sketch: picked.sketchId, curve: picked.curveId }], true).curves
					.map(curve => ({ kind: 'sketchLine', id: curve.sketchId, line: curve.curveId }));
			const known = new Set(curves.map(curve => JSON.stringify(curve)));
			const connects = (added: ConstructionInput[]) => this.constructionResolver().evaluate(
				{ mode: draft.mode, inputs: [...curves, ...added], values: [pathExtent.absolute, 0, 0, 0] });
			const added = smooth.filter(curve => !known.has(JSON.stringify(curve)));
			// A smooth branch cannot be followed, so take only the picked curve there.
			next = [...curves, ...(added.length && connects(added) ? added : [input])];
		}
		if (next.length && !this.constructionResolver().evaluate({ mode: draft.mode, inputs: next, values: [pathExtent.absolute, 0, 0, 0] })) {
			this.workspace.show(next.length < curves.length ? 'Remove path curves from the ends, or clear the path.'
				: 'Select a curve, edge or spline connected to an end of the path.', true);
			return;
		}
		draft.inputs = next;
	}

	private turnConstruction(index: number, angle: number): void {
		const draft = this.constructionDraft;
		if (this.workspace.tool !== 'construct' || !draft) return;
		this.setConstructionValue(draft, index, angle);
		this.refreshConstruction();
	}

	private pickForSpline(draft: ConstructionDraft, edit: SplineEdit, picked: ConstructionViewportInput): void {
		if (edit.picking) {
			this.pickTangent(draft, edit, picked);
			return;
		}
		const own = picked.kind === 'fitPoint' ? picked.index : picked.kind === 'construction' ? edit.indexOf(picked.id) : -1;
		if (own >= 0) {
			if (own === 0 && edit.adding && draft.inputs.length > 2 && !draft.values[0]) {
				edit.setClosed(true);
				this.resetConstructionControls();
				this.refreshConstruction();
				this.applyConstruction();
				return;
			}
			edit.select(own);
			this.refreshConstruction();
			return;
		}
		if (picked.kind === 'splineFinish') {
			this.applyConstruction();
			return;
		}
		const free = (point: Point3): OwnPoint => ({ kind: 'position', point: [roundCoord(point[0]), roundCoord(point[1]), roundCoord(point[2])], normal: [0, 0, 1] });
		if (picked.kind === 'splineCurve') {
			edit.addPoint(free(picked.point), picked.segment + 1);
			this.refreshConstruction();
			return;
		}
		if (!edit.adding) {
			this.workspace.show('Choose Add Points to add a point to the end of the spline.');
			return;
		}
		if (draft.inputs.length >= constructionModes.fitSpline.count) {
			this.workspace.show(`A spline runs through ${constructionModes.fitSpline.count} points at most.`, true);
			return;
		}
		switch (picked.kind) {
			case 'planePoint': edit.addPoint(free(picked.point)); break;
			case 'surfacePoint': edit.addPoint(picked.reference); break;
			case 'construction': edit.addPoint({ kind: 'construction', id: picked.id }); break;
			case 'position':
			case 'edgePoint':
			case 'faceCenter':
			case 'faceAxisCenter':
			case 'facePoint':
			case 'sketchPoint':
			case 'meshPoint': edit.addPoint(picked); break;
			default: return;
		}
		this.refuseOwnGeometry(draft, edit);
		this.refreshConstruction();
	}

	/** Whether a point or a tangent of an existing spline stands on something that the spline itself is needed for. */
	private madeFromItself(draft: ConstructionDraft, edit: SplineEdit): boolean {
		const { project } = this.workspace.documents;
		const construction = edit.applied(project.construction).map(item => item.id === draft.id ? { ...item, inputs: draft.inputs, tangents: draft.tangents } : item);
		return isCircular({ ...project, construction }) && !isCircular(project);
	}

	/** Takes back or does again a step of the spline that is open. Returns whether one is, with steps of its own. */
	restoreSpline(direction: HistoryDirection): boolean {
		const edit = this.workspace.tool === 'construct' ? this.constructionDraft?.spline : undefined;
		if (!edit?.changed) return false;
		edit.restore(direction);
		this.resetConstructionControls();
		this.refreshConstruction();
		return true;
	}

	/** Whether the open spline has such a step, or undefined when Undo and Redo are the document's. */
	canRestoreSpline(direction: HistoryDirection): boolean | undefined {
		const edit = this.workspace.tool === 'construct' ? this.constructionDraft?.spline : undefined;
		return edit?.changed ? edit.canRestore(direction) : undefined;
	}

	acceptConstructionInput(picked: ConstructionViewportInput): void {
		const draft = this.constructionDraft;
		if (this.workspace.tool !== 'construct' || !draft || this.workspace.documents.isOpening) return;
		if (draft.spline) {
			this.pickForSpline(draft, draft.spline, picked);
			return;
		}
		if (picked.kind === 'fitPoint' || picked.kind === 'splineCurve' || picked.kind === 'splineFinish') return;
		if (draft.mode === 'spacePoint' || draft.mode === 'vertexPoint') {
			const free = picked.kind === 'planePoint' || picked.kind === 'surfacePoint';
			if (this.pointModeExplicit && draft.mode === 'vertexPoint' && free) return;
			let anchor: ConstructionInput;
			if (picked.kind === 'planePoint') {
				anchor = { kind: 'position', point: [0, 0, 0], normal: [0, 0, 1] };
			} else if (picked.kind === 'surfacePoint') {
				anchor = picked.reference;
			} else if (picked.kind === 'perpendicularBase' || picked.kind === 'pathCurve' || picked.kind === 'pathPoint') {
				return;
			} else {
				anchor = picked;
			}
			const mode = this.pointModeExplicit ? draft.mode : free ? 'spacePoint' : 'vertexPoint';
			const firstPick = !draft.inputs.length;
			const changed = draft.mode !== mode || (mode === 'vertexPoint' && JSON.stringify(draft.inputs[0]) !== JSON.stringify(anchor));
			draft.mode = mode;
			draft.inputs = [anchor];
			if (changed) this.resetValues(draft);
			if (changed || firstPick) this.resetConstructionControls();
			// A point on nothing has its coordinates as its values.
			if (picked.kind === 'planePoint') for (const axis of [0, 1]) this.setConstructionValue(draft, axis, roundCoord(picked.point[axis]));
			this.refreshConstruction();
			return;
		}
		if (picked.kind === 'planePoint' || picked.kind === 'surfacePoint') return;
		if (picked.kind === 'perpendicularBase') {
			this.pickPerpendicularBase(draft, picked);
			this.refreshConstruction();
			return;
		}
		if (picked.kind === 'pathPoint') {
			const path = this.constructionResolver().evaluate(draft)?.path;
			if (!path) return;
			if (draft.values[0] === pathExtent.absolute) this.setConstructionValue(draft, 2, roundCoord(picked.distance));
			else this.setPathProportion(draft, picked.distance / path.length, Boolean(path.curve?.closed));
			this.refreshConstruction();
			return;
		}
		if (picked.kind === 'pathCurve') {
			this.pickPathCurve(draft, picked.curve);
			this.refreshConstruction();
			return;
		}
		if (draft.mode === 'planeAlongPath') {
			const { curves } = pathInputs(draft.inputs);
			if (constructionDraftPick(draft) === 'scenePoint') draft.inputs = [...curves, picked];
			else {
				// An axis has no length to take a proportion of.
				if (draft.values[0] === pathExtent.proportional) this.setConstructionValue(draft, 0, pathExtent.absolute);
				draft.inputs = [picked];
			}
			this.refreshConstruction();
			return;
		}
		if (draft.mode === 'perpendicularPlane' && draft.inputs.length && JSON.stringify(draft.inputs[0]) === JSON.stringify(picked)) return;
		const { count } = constructionModes[draft.mode];
		if (draft.mode === 'offsetPlane' && JSON.stringify(draft.inputs[0]) !== JSON.stringify(picked)) {
			this.setConstructionValue(draft, 0, 0);
		}
		// The angle was measured from the reference before.
		if (draft.mode === 'tangentPlane' && draft.inputs.length && JSON.stringify(draft.inputs[1]) !== JSON.stringify(picked)) {
			this.setConstructionValue(draft, 0, 0);
		}
		if ((draft.mode === 'perpendicularFace' || draft.mode === 'tangentPlane' || draft.mode === 'perpendicularPlane') && draft.inputs.length) draft.inputs[1] = picked;
		else if (count === 1 || draft.inputs.length === count) draft.inputs = [picked];
		else draft.inputs.push(picked);
		this.refreshConstruction();
	}

	private resetValues(draft: ConstructionDefinition): void {
		draft.values = constructionModes[draft.mode].fields.map(field => field.value);
		delete draft.expressions;
	}

	/** Shows the values that apply, and offers only the extents the path allows. */
	private syncConstructionFields(draft: ConstructionDefinition): void {
		const fields: readonly ModeField[] = constructionModes[draft.mode].fields;
		for (const [index, field] of fields.entries()) {
			const row = this.constructionValues.children[index] as HTMLElement | undefined;
			if (row && field.shown) {
				row.hidden = !field.shown(draft.values);
				// A hidden field that is not a number must not hold back the form.
				input(`construction-value-${index}`).disabled = row.hidden;
			}
		}
		if (draft.mode === 'spacePoint') {
			const own = isOrigin(draft.inputs[0]);
			for (const [axis, row] of Array.from(this.constructionValues.children).entries()) row.querySelector('label')!.textContent = own ? 'XYZ'[axis] : fields[axis].label;
		}
		if (draft.mode === 'planeAlongPath') {
			element<HTMLSelectElement>('construction-value-0').options[pathExtent.proportional].disabled = isAxisPath(draft.inputs[0]);
		}
	}

	private resetConstructionControls(): void {
		const draft = this.constructionDraft;
		if (!draft) return;
		const spec = constructionModes[draft.mode];
		const name = this.constructionKinds[spec.kind];
		element('construction-title').textContent = `Construct ${name}`;
		element('construction-icon').innerHTML = mircadIcons[spec.kind];
		element('construction-hint').textContent = spec.hint;
		const modes = this.constructionModeIds.filter(mode => constructionModes[mode].kind === spec.kind);
		this.constructionModeButtons.hidden = modes.length < 2;
		this.constructionModeButtons.replaceChildren(...modes.map((mode, index) => {
			const control = document.createElement('button');
			control.type = 'button';
			control.className = 'tool-btn';
			const active = mode === draft.mode && (spec.kind !== 'point' || this.pointModeExplicit || draft.inputs.length > 0);
			control.classList.toggle('active', active);
			const label = constructionModes[mode].label;
			const graphic = document.createElement('span');
			graphic.className = 'mircad-icon';
			graphic.innerHTML = constructionModeIcons[mode];
			const caption = document.createElement('span');
			caption.className = 'mircad-tool-mode-label';
			caption.textContent = label;
			control.append(graphic, caption);
			control.dataset.mode = mode;
			control.title = `${label} (Alt+${index + 1})`;
			control.setAttribute('aria-keyshortcuts', `Alt+${index + 1}`);
			control.setAttribute('aria-pressed', String(active));
			control.onclick = () => this.switchConstructionMode(mode, true);
			return control;
		}));
		this.tangentChainRow.hidden = draft.mode !== 'planeAlongPath';
		const fields: readonly ModeField[] = spec.fields;
		this.constructionValues.replaceChildren(...fields.map((parameter, index) => {
			const row = document.createElement('div');
			row.className = 'inspector-param-row';
			const label = document.createElement('label');
			label.htmlFor = `construction-value-${index}`;
			label.className = 'inspector-param-label';
			label.textContent = parameter.label;
			if (parameter.options && parameter.buttons) {
				const group = document.createElement('div');
				group.className = 'inspector-param-row';
				const choice = document.createElement('div');
				choice.id = `construction-value-${index}`;
				choice.className = draft.spline ? 'mircad-segmented mircad-segmented-icons' : 'mircad-segmented';
				choice.role = 'group';
				choice.ariaLabel = parameter.label;
				choice.append(...parameter.options.map((option, value) => {
					const control = document.createElement('button');
					control.type = 'button';
					control.className = 'mircad-seg-btn';
					if (draft.spline) {
						control.title = option;
						control.setAttribute('aria-label', option);
						control.innerHTML = `<span class="mircad-icon">${value === 1 ? mircadIcons.splineClosed : mircadIcons.splineOpen}</span>`;
					} else control.textContent = option;
					control.onclick = () => {
						if (draft.spline) draft.spline.setClosed(value === 1);
						else draft.values[index] = value;
						syncChoice();
						this.refreshConstruction();
					};
					return control;
				}));
				const syncChoice = () => {
					for (const [value, control] of Array.from(choice.children).entries()) {
						control.classList.toggle('active', draft.values[index] === value);
						control.ariaPressed = String(draft.values[index] === value);
					}
				};
				syncChoice();
				group.append(label, choice);
				return group;
			}
			if (parameter.options) {
				const choice = document.createElement('select');
				choice.id = `construction-value-${index}`;
				choice.className = 'mircad-field';
				choice.append(...parameter.options.map((option, value) => new Option(option, String(value))));
				choice.value = String(draft.values[index]);
				choice.onchange = () => {
					if (draft.mode === 'planeAlongPath') this.setPathExtent(draft, Number(choice.value));
					else draft.values[index] = Number(choice.value);
					this.refreshConstruction();
				};
				row.append(label, choice);
				return row;
			}
			const group = document.createElement('span');
			group.className = 'inspector-value-group mircad-unit-input';
			const field = document.createElement('input');
			field.id = `construction-value-${index}`;
			field.className = 'mircad-field';
			field.type = 'number';
			field.step = 'any';
			field.required = true;
			field.value = draft.expressions?.[index] ?? String(draft.values[index]);
			field.oninput = () => {
				const { value, expression } = this.typed(field, draft.values[index]);
				draft.values[index] = value;
				this.setExpression(draft, index, expression);
				this.refreshConstruction();
			};
			field.onchange = () => {
				if (draft.mode !== 'planeAlongPath' || index !== 1 || draft.expressions?.[1]) return;
				if (!this.constructionResolver().evaluate(draft)?.path?.curve?.closed) return;
				this.setPathProportion(draft, draft.values[1], true);
				this.refreshConstruction();
			};
			const unit = document.createElement('span');
			unit.textContent = parameter.unit;
			group.append(field, unit);
			row.append(label, group);
			return row;
		}));
		for (const field of Array.from(this.constructionValues.querySelectorAll<HTMLInputElement>('input'))) this.workspace.featureValueControls.add(field);
	}

	switchConstructionMode(mode: ConstructionMode, focus = false): void {
		const draft = this.constructionDraft;
		if (!draft) return;
		const point = constructionModes[mode].kind === 'point';
		if (draft.mode === mode && (!point || this.pointModeExplicit)) return;
		this.pointModeExplicit = point;
		if (draft.mode !== mode) {
			draft.mode = mode;
			draft.inputs = [];
			this.resetValues(draft);
		}
		this.resetConstructionControls();
		if (focus) this.constructionModeButtons.querySelector<HTMLButtonElement>(`[data-mode="${mode}"]`)?.focus();
		this.refreshConstruction();
	}

	beginConstruction(kind: ConstructionKind, entry?: ConstructionItem): void {
		if (!this.workspace.modelTools.canOpen('construct', Boolean(entry))) return;
		if (entry && this.workspace.timeline.isItemRolledBackByMarker(entry.id)) {
			this.workspace.show('Roll the timeline marker past this construction item to edit it.');
			return;
		}
		if (this.workspace.tool === 'construct' && this.constructionDraft && this.constructionDraft.id === entry?.id
			&& constructionModes[this.constructionDraft.mode].kind === kind) return;
		this.workspace.timeline.stopPlayback();
		this.workspace.finishInlineRename(true, false);
		this.workspace.profileRequestSeq++;
		const mode = entry?.mode ?? this.constructionModeIds.find(id => constructionModes[id].kind === kind)!;
		this.pointModeExplicit = false;
		this.constructionDraft = entry ? fromOrigin(currentDefinition(structuredClone(entry), this.workspace.documents.parameterValues))
			: { mode, inputs: [], values: constructionModes[mode].fields.map(field => field.value) };
		if (kind === 'curve') this.constructionDraft.spline = new SplineEdit(this.constructionDraft, !entry);
		this.splineRows = '';
		this.selectConstruction(entry?.id);
		this.workspace.tool = 'construct';
		this.resetConstructionControls();
		this.workspace.updateInspector();
		this.workspace.show(entry && this.constructionDraft.spline ? this.constructionHint(this.constructionDraft) : constructionModes[mode].hint);
	}

	selectConstruction(id: number | undefined): void {
		this.selectedConstructionId = id;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = this.workspace.currentId = this.workspace.extrudeFeatureId = undefined;
		this.workspace.currentUnion = undefined;
		this.workspace.sceneSelection = [];
		this.workspace.profileSelection = [];
	}

	applyConstruction(): void {
		const draft = this.constructionDraft;
		if (this.workspace.tool !== 'construct' || !draft || this.workspace.documents.isOpening || !this.constructionResolver().evaluate(draft)) return;
		const before = this.workspace.checkpoint();
		const previous = this.constructionEntry(draft.id);
		const { project } = this.workspace.documents;
		const kind = constructionModes[draft.mode].kind;
		const moved = draft.spline ? this.placeSplinePoints(draft, draft.spline, previous?.id) : [];
		const id = previous?.id ?? this.workspace.newId();
		const { inputs, tangents } = draft;
		const entry: ConstructionItem = { mode: draft.mode, inputs, values: draft.values, ...someExpressions(draft.expressions), ...tangents && { tangents: inputs.map((_, i) => tangents[i] ?? null) },
			id, name: previous?.name ?? nextConstructionName(this.constructionKinds[kind], project.construction) };
		if (previous) project.construction[project.construction.indexOf(previous)] = entry;
		else {
			this.workspace.visibility.construction.hidden.delete(id);
			this.workspace.timeline.insertConstruction(entry);
		}
		if (previous && draft.spline && project.timelineOrder) project.timelineOrder = deriveTimelineOrder(project);
		this.workspace.history.record(before);
		this.workspace.tool = 'select';
		this.selectConstruction(entry.id);
		this.workspace.updateInspector();
		this.workspace.show(`${previous ? 'Updated' : 'Created'} “${entry.name}”.`);
		const changed = new Set(previous ? [...moved, id] : moved);
		if (changed.size && project.features.some(feature =>
			featurePointInputs(project, feature).some(input => input.kind === 'construction' && changed.has(input.id)))) {
			this.workspace.modelBuild.track();
		}
	}

	/** Puts the construction points that were made or moved with a spline into the project, and has the spline refer to them. Returns those that were there. */
	private placeSplinePoints(draft: ConstructionDraft, edit: SplineEdit, spline: number | undefined): number[] {
		const { timeline, documents: { project } } = this.workspace;
		const moved: number[] = [];
		const ids = new Map<number, number>();
		for (const point of edit.changedPoints()) {
			if (point.id > 0) {
				project.construction[project.construction.findIndex(item => item.id === point.id)] = point;
				moved.push(point.id);
				continue;
			}
			const id = this.workspace.newId();
			ids.set(point.id, id);
			if (spline === undefined) timeline.insertConstruction({ ...point, id });
			else timeline.insertConstructionBefore({ ...point, id }, spline);
		}
		draft.inputs = draft.inputs.map(input => input.kind === 'construction' ? { ...input, id: ids.get(input.id) ?? input.id } : input);
		return moved;
	}

	cancelConstruction(): void {
		this.workspace.tool = 'select';
		this.workspace.updateInspector();
		this.workspace.show('Construction cancelled.');
	}
}
