import { roundCoord } from './modelInputs';
import { button, input, element } from './dom';
import { datumFrame, sameFace } from './modelInputs';
import { constructionDependents, constructionModes, constructionPickMode, planeFromNormal, planeNormal, resolveConstruction,
	type ConstructionDefinition, type ConstructionInput, type ConstructionItem, type ConstructionKind, type ConstructionMode } from './construction';
import { mircadIcons } from './icons';
import type { FaceKey, Point3 } from './modelProtocol';
import { sketchPoint } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';
import { featurePointInputs, resolvedRegion, sketchAxis } from './project';
import type { ConstructionDisplay } from './constructionGizmo';
import type { ConstructionSelection, ConstructionViewportInput } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'currentId' | 'currentUnion' | 'documents' | 'extrudeFeatureId' | 'fieldNumber' | 'finishInlineRename'
	| 'mirrorToolController' | 'circularPatternToolController' | 'history' | 'modelBuild' | 'newId' | 'pathPatternToolController' | 'patternToolController' | 'pickPrimitiveConstructionPoint' | 'primitiveDraft' | 'primitivePlacementPoint'
	| 'primitives' | 'primitivePointCoordinates' | 'primitivePointOffset' | 'primitiveProfileFrame' | 'profileRequestSeq'
	| 'profileSelection' | 'requestDeletion' | 'sceneSelection' | 'selectedEdges' | 'selectedFeatureId'
	| 'show' | 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession' | 'startInlineRename' | 'straightBodyEdge'
	| 'timeline' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

export class ConstructionController {
	private readonly constructionKinds = { plane: 'Plane', axis: 'Axis', point: 'Point' } as const;
	readonly constructionTools = Object.keys(this.constructionKinds) as ConstructionKind[];
	readonly constructionToolButtons = this.constructionTools.map(kind => button(`${kind}-tool`));
	readonly constructionModeIds = Object.keys(constructionModes) as ConstructionMode[];
	readonly constructionModeButtons = element('construction-modes');
	private readonly constructionValues = element('construction-values');
	readonly constructionSettings = element<HTMLFormElement>('construction-settings');
	readonly constructionApply = button('construction-apply');
	private readonly constructionClear = button('construction-clear');
	constructionDraft: (ConstructionDefinition & { id?: number }) | undefined;
	selectedConstructionId: number | undefined;
	private constructionDragStart = 0;

	constructor(private readonly workspace: Workspace) {
		for (const [index, control] of this.constructionToolButtons.entries()) control.onclick = () => this.beginConstruction(this.constructionTools[index]);
		this.constructionSettings.onsubmit = event => {
			event.preventDefault();
			this.applyConstruction();
		};
		this.constructionClear.onclick = () => {
			if (this.constructionDraft) this.constructionDraft.inputs = [];
			this.refreshConstruction();
		};
		button('construction-cancel').onclick = this.cancelConstruction.bind(this);
		button('construction-rename').onclick = () => this.workspace.startInlineRename();
		button('construction-delete').onclick = () => {
			if (this.selectedConstructionId !== undefined) this.workspace.requestDeletion({ kind: 'construction', id: this.selectedConstructionId });
		};
	}

	constructionEntry(id: number | undefined): ConstructionItem | undefined {
		return this.workspace.documents.project.construction.find(item => item.id === id);
	}

	private constructionFace(key: FaceKey) {
		for (const body of this.workspace.modelBuild.bodies) {
			const axis = body.faceAxes.find(candidate => candidate && sameFace(candidate.key, key));
			if (axis) return axis;
		}
	}

	constructionResolver() {
		const activeConstruction = this.workspace.documents.project.construction.filter(
			item => !this.workspace.timeline.isItemRolledBackByMarker(item.id),
		);
		return resolveConstruction(activeConstruction, {
			point: ref => this.workspace.view?.resolveSnapPoint(ref),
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
			center: input => {
				if (!this.workspace.view) return;
				if (input.kind === 'face') {
					for (const body of this.workspace.modelBuild.bodies) {
						const face = body.faceAxes.findIndex(axis => axis && sameFace(axis.key, input.face));
						if (face >= 0) return this.workspace.view.faceCenter({ body: body.id, face });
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
		const selected: ConstructionInput[] = primitiveProfile ? [
			...(primitiveProfile.support ? [{ kind: 'face' as const, face: primitiveProfile.support }]
				: primitiveProfile.plane && 'axis' in primitiveProfile.plane ? [{ kind: 'datum' as const, axis: primitiveProfile.plane.axis }] : []),
			...(placementPoint ? [{ kind: 'position' as const, point: placementPoint, normal: [0, 0, 1] as Point3 }] : []),
		] : draft && (draft.mode === 'angledPlane' || draft.mode === 'midplane' || draft.mode === 'planeThroughEdges' || draft.mode === 'planeThroughPoints' || draft.mode === 'twoPoints' || draft.mode === 'perpendicularFace')
			? draft.inputs : [];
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
					for (const body of this.workspace.modelBuild.bodies) {
						const face = body.faceAxes.findIndex(axis => axis && sameFace(axis.key, input.face));
						if (face < 0) continue;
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
				case 'faceAxisCenter': {
					const point = resolver.resolvePoint(input)?.point.toArray();
					if (point) references.points.push(point);
					break;
				}
			}
		}
		const patternSelected = this.workspace.tool === 'mirror'
			? new Set(this.workspace.mirrorToolController.selectedConstructionIds())
			: this.workspace.tool === 'pattern'
			? new Set(this.workspace.patternToolController.selectedConstructionIds())
			: this.workspace.tool === 'circularPattern'
				? new Set(this.workspace.circularPatternToolController.selectedConstructionIds())
				: this.workspace.tool === 'pathPattern'
					? new Set(this.workspace.pathPatternToolController.selectedConstructionIds())
					: undefined;
		const items: ConstructionDisplay[] = this.workspace.visibility.construction.group ? this.workspace.documents.project.construction.flatMap(item => {
			if (item.id === draft?.id || this.workspace.visibility.construction.hidden.has(item.id)
				|| this.workspace.timeline.isItemRolledBackByMarker(item.id)) return [];
			const result = resolver.item(item.id);
			return result ? [{ id: item.id, name: item.name, geometry: result.geometry,
				selected: item.id === this.selectedConstructionId || Boolean(patternSelected?.has(item.id)),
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
		const pickMode = draft && constructionPickMode(draft.mode, draft.inputs.length);
		if (draft && spec) {
			element('construction-hint').textContent = pickMode === 'scenePoint'
				? 'Select a vertex, edge midpoint, face center or construction point, or apply at the face midpoint.' : spec.hint;
			const caption = draft.inputs.map(this.constructionInputName.bind(this)).join(' · ');
			const refs = element('construction-inputs');
			refs.textContent = caption && spec.kind === 'point' ? spec.label : caption || 'Select';
			refs.title = caption;
			refs.classList.toggle('empty', !caption);
			this.constructionValues.hidden = spec.kind === 'point' && !draft.inputs.length;
			this.constructionClear.hidden = !draft.inputs.length;
			this.constructionApply.disabled = !result;
			const error = element('construction-error');
			error.hidden = draft.inputs.length < spec.count || Boolean(result);
			const errors: Partial<Record<ConstructionMode, string>> = {
				midplane: 'Select two distinct planes.',
				planeThroughEdges: 'Select two distinct, coplanar straight edges.',
				planeThroughPoints: 'Select three points that do not lie on one line.',
				twoPlanes: 'Select intersecting planes.',
				twoPoints: 'Select two distinct points.',
			};
			error.textContent = errors[draft.mode] ?? 'Check the reference and parameter values.';
		}
		this.workspace.view?.setConstruction(items, result,
			primitivePickingPoint ? 'primitivePoint' : draft?.mode === 'midplane' ? 'midplane' : pickMode,
			references, excluded, reference => {
				if (primitive) this.workspace.pickPrimitiveConstructionPoint(reference);
				else this.acceptConstructionInput(reference);
			}, this.dragConstruction.bind(this), primitivePickingPoint ? placementPlane : undefined);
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
			this.workspace.view?.setTransformGizmo({
				origin: result.geometry.point,
				translation: [draft.values[0] ?? 0, draft.values[1] ?? 0, draft.values[2] ?? 0],
				rotation: [0, 0, 0],
				translateAxes: ['x', 'y', 'z'],
				translatePlanes: ['xy', 'yz', 'xz'],
				rotateAxes: [],
			});
		} else if ((draft?.mode === 'offsetPlane' || draft?.mode === 'angledPlane') && result?.geometry.kind === 'plane') {
			const { plane } = result.geometry;
			const offsetIndex = draft.mode === 'angledPlane' ? 1 : 0;
			this.workspace.view?.setTransformGizmo({
				origin: plane.origin,
				axes: { x: plane.x_dir, y: plane.y_dir, z: planeNormal(plane).toArray() },
				translation: [0, 0, draft.values[offsetIndex] ?? 0],
				rotation: [0, 0, 0],
				translateAxes: ['z'],
				translatePlanes: [],
				rotateAxes: [],
				axisLabels: ['', '', ''],
				axisColors: { z: VIEWPORT_STYLES.gizmos.axisOverlay.stroke },
				arrowAnchor: 'tail',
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
			} else if (this.workspace.tool !== 'move' && this.workspace.tool !== 'extrude' && this.workspace.tool !== 'pattern' && this.workspace.tool !== 'section') {
				this.workspace.view?.setTransformGizmo(undefined);
			}
		} else if (this.workspace.tool !== 'move' && this.workspace.tool !== 'extrude' && this.workspace.tool !== 'pattern' && this.workspace.tool !== 'section') {
			this.workspace.view?.setTransformGizmo(undefined);
		}
	}

	dragPlacement(translation: Point3): void {
		const draft = this.constructionDraft;
		if (!draft) return;
		const setValue = (index: number, amount: number) => {
			const value = roundCoord(amount);
			draft.values[index] = value;
			input(`construction-value-${index}`).value = String(value);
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
				setValue(1, translation[2]);
				break;
			default:
				return;
		}
		this.refreshConstruction();
	}

	private dragConstruction(index: number, amount: number, start: boolean): void {
		const draft = this.constructionDraft;
		if (this.workspace.tool !== 'construct' || !draft) return;
		if (start) {
			this.constructionDragStart = draft.values[index];
			return;
		}
		const value = Math.round((this.constructionDragStart + amount) * 1000) / 1000;
		if (!Number.isFinite(value)) return;
		draft.values[index] = value;
		input(`construction-value-${index}`).value = String(value);
		this.refreshConstruction();
	}

	acceptConstructionInput(picked: ConstructionViewportInput): void {
		const draft = this.constructionDraft;
		if (this.workspace.tool !== 'construct' || !draft || this.workspace.documents.isOpening) return;
		if (constructionModes[draft.mode].kind === 'point') {
			let mode: 'spacePoint' | 'vertexPoint';
			let anchor: ConstructionInput;
			if (picked.kind === 'planePoint') {
				mode = 'spacePoint';
				anchor = { kind: 'position', point: [picked.point[0], picked.point[1], 0], normal: [0, 0, 1], plane: { kind: 'datum', axis: 'XY' } };
			} else if (picked.kind === 'surfacePoint') {
				mode = 'spacePoint';
				anchor = picked.reference;
			} else {
				mode = 'vertexPoint';
				anchor = picked;
			}
			const changed = draft.mode !== mode || (mode === 'vertexPoint' && JSON.stringify(draft.inputs[0]) !== JSON.stringify(anchor));
			draft.mode = mode;
			draft.inputs = [anchor];
			if (changed) {
				draft.values = constructionModes[mode].fields.map(field => field.value);
				this.resetConstructionControls();
			}
			this.refreshConstruction();
			return;
		}
		if (picked.kind === 'planePoint' || picked.kind === 'surfacePoint') return;
		const { count } = constructionModes[draft.mode];
		if (draft.mode === 'offsetPlane' && JSON.stringify(draft.inputs[0]) !== JSON.stringify(picked)) {
			draft.values[0] = 0;
			element<HTMLInputElement>('construction-value-0').value = '0';
		}
		if (draft.mode === 'perpendicularFace' && draft.inputs.length) draft.inputs[1] = picked;
		else if (count === 1 || draft.inputs.length === count) draft.inputs = [picked];
		else draft.inputs.push(picked);
		this.refreshConstruction();
	}

	private resetConstructionControls(): void {
		const draft = this.constructionDraft;
		if (!draft) return;
		const spec = constructionModes[draft.mode];
		const name = this.constructionKinds[spec.kind];
		element('construction-title').textContent = `Construct ${name}`;
		element('construction-icon').innerHTML = mircadIcons[spec.kind];
		element('construction-hint').textContent = spec.hint;
		const modes = spec.kind === 'point' ? [] : this.constructionModeIds.filter(mode => constructionModes[mode].kind === spec.kind);
		this.constructionModeButtons.hidden = !modes.length;
		this.constructionModeButtons.replaceChildren(...modes.map((mode, index) => {
			const control = document.createElement('button');
			control.type = 'button';
			control.className = 'tool-btn';
			const active = mode === draft.mode;
			control.classList.toggle('active', active);
			const label = constructionModes[mode].label;
			const caption = document.createElement('span');
			caption.className = 'mircad-tool-mode-label';
			caption.textContent = label;
			control.append(caption);
			control.dataset.mode = mode;
			control.title = `${label} (Alt+${index + 1})`;
			control.setAttribute('aria-keyshortcuts', `Alt+${index + 1}`);
			control.setAttribute('aria-pressed', String(active));
			control.onclick = () => this.switchConstructionMode(mode, true);
			return control;
		}));
		this.constructionValues.replaceChildren(...spec.fields.map((parameter, index) => {
			const row = document.createElement('label');
			row.className = 'inspector-param-row';
			const label = document.createElement('span');
			label.className = 'inspector-param-label';
			label.textContent = parameter.label;
			const group = document.createElement('span');
			group.className = 'inspector-value-group mircad-unit-input';
			const field = document.createElement('input');
			field.id = `construction-value-${index}`;
			field.className = 'mircad-field';
			field.type = 'number';
			field.step = 'any';
			field.required = true;
			field.value = String(draft.values[index]);
			field.oninput = () => {
				draft.values[index] = field.valueAsNumber;
				this.refreshConstruction();
			};
			const unit = document.createElement('span');
			unit.textContent = parameter.unit;
			group.append(field, unit);
			row.append(label, group);
			return row;
		}));
	}

	switchConstructionMode(mode: ConstructionMode, focus = false): void {
		const draft = this.constructionDraft;
		if (!draft || draft.mode === mode) return;
		draft.mode = mode;
		draft.inputs = [];
		draft.values = constructionModes[mode].fields.map(field => field.value);
		this.resetConstructionControls();
		if (focus) this.constructionModeButtons.querySelector<HTMLButtonElement>(`[data-mode="${mode}"]`)?.focus();
		this.refreshConstruction();
	}

	beginConstruction(kind: ConstructionKind, entry?: ConstructionItem): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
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
		this.constructionDraft = entry ? structuredClone(entry)
			: { mode, inputs: [], values: constructionModes[mode].fields.map(field => field.value) };
		this.selectConstruction(entry?.id);
		this.workspace.tool = 'construct';
		this.resetConstructionControls();
		this.workspace.updateInspector();
		this.workspace.show(constructionModes[mode].hint);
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
		const kind = constructionModes[draft.mode].kind;
		let suffix = 1;
		while (this.workspace.documents.project.construction.some(item => item.name === `${this.constructionKinds[kind]} ${suffix}`)) suffix++;
		const id = previous?.id ?? this.workspace.newId();
		const entry = { mode: draft.mode, inputs: draft.inputs, values: draft.values,
			id, name: previous?.name ?? `${this.constructionKinds[kind]} ${suffix}` };
		if (previous) this.workspace.documents.project.construction[this.workspace.documents.project.construction.indexOf(previous)] = entry;
		else {
			this.workspace.visibility.construction.hidden.delete(id);
			this.workspace.timeline.insertConstruction(entry);
		}
		this.workspace.history.record(before);
		this.workspace.tool = 'select';
		this.selectConstruction(entry.id);
		this.workspace.updateInspector();
		this.workspace.show(`${previous ? 'Updated' : 'Created'} “${entry.name}”.`);
		const project = this.workspace.documents.project;
		if (previous && project.features.some(feature =>
			featurePointInputs(project, feature).some(input => input.kind === 'construction' && input.id === id))) {
			this.workspace.modelBuild.track();
		}
	}

	cancelConstruction(): void {
		this.workspace.tool = 'select';
		this.workspace.updateInspector();
		this.workspace.show('Construction cancelled.');
	}
}
