import { setBlocked } from './blocked';
import { roundCoord } from './modelInputs';
import { button, input, element } from './dom';
import { datumFrame, faceIndices } from './modelInputs';
import { constructionDependents, constructionDraftPick, constructionModes, isAxisPath, pathExtent, pathInputs, planeFromNormal, planeNormal, resolveConstruction, surfacePoint,
	type ConstructionDefinition, type ConstructionInput, type ConstructionItem, type ConstructionKind, type ConstructionMode, type ModeField } from './construction';
import { constructionModeIcons, mircadIcons } from './icons';
import type { FaceKey, Point3 } from './modelProtocol';
import { sketchCurves, sketchPoint } from './modelProtocol';
import { sketchPathCurve } from './pathCurve';
import { Vector3 } from 'three';
import { VIEWPORT_STYLES } from './styles';
import { featurePointInputs, resolvedRegion, sketchAxis } from './project';
import type { ConstructionDisplay } from './constructionGizmo';
import type { ConstructionSelection, ConstructionViewportInput, SweepPathPick } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'currentId' | 'currentUnion' | 'documents' | 'extrudeFeatureId' | 'fieldNumber' | 'finishInlineRename'
	| 'boundaryFill' | 'mirrorToolController' | 'circularPatternToolController' | 'history' | 'modelBuild' | 'modelTools' | 'newId' | 'pathPatternToolController' | 'patternToolController' | 'pickPrimitiveConstructionPoint' | 'primitiveDraft' | 'primitivePlacementPoint'
	| 'primitives' | 'primitivePointCoordinates' | 'primitivePointOffset' | 'primitiveProfileFrame' | 'profileRequestSeq'
	| 'liveSweepPath' | 'profileSelection' | 'requestDeletion' | 'sceneSelection' | 'selectedEdges' | 'selectedFeatureId'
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
	private readonly tangentChainRow = element('construction-tangent-chain-row');
	private readonly tangentChain = input('construction-tangent-chain');
	readonly constructionSettings = element<HTMLFormElement>('construction-settings');
	readonly constructionApply = button('construction-apply');
	private readonly constructionClear = button('construction-clear');
	// With no explicit choice the picked reference determines the point mode.
	private pointModeExplicit = false;
	constructionDraft: (ConstructionDefinition & { id?: number }) | undefined;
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
			if (constructionModes[draft.mode].kind === 'point' && !this.pointModeExplicit) this.resetConstructionControls();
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
			const axis = faceIndices(body, key).map(index => body.faceAxes[index]).find(Boolean);
			if (axis) return axis;
		}
	}

	constructionResolver() {
		const activeConstruction = this.workspace.documents.project.construction.filter(
			item => !this.workspace.timeline.isItemRolledBackByMarker(item.id),
		);
		return resolveConstruction(activeConstruction, {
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

	private constructionHint(draft: ConstructionDefinition): string {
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
		] : draft && (draft.mode === 'angledPlane' || draft.mode === 'midplane' || draft.mode === 'planeThroughEdges' || draft.mode === 'planeThroughPoints' || draft.mode === 'twoPoints' || draft.mode === 'perpendicularFace'
			|| draft.mode === 'tangentPlane' || draft.mode === 'perpendicularPlane' || draft.mode === 'planeAlongPath')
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
		const pickMode = draft?.mode === 'vertexPoint' && this.pointModeExplicit ? 'point' : draft && constructionDraftPick(draft);
		if (draft && spec) {
			const hint = this.constructionHint(draft);
			element('construction-hint').textContent = hint;
			const caption = this.constructionCaption(draft);
			this.syncConstructionFields(draft);
			const refs = element('construction-inputs');
			refs.textContent = caption || 'Select';
			refs.title = caption;
			refs.classList.toggle('empty', !caption);
			this.constructionValues.hidden = spec.kind === 'point' && !draft.inputs.length;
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
			const problem = errors[draft.mode] ?? 'Check the reference and parameter values.';
			error.textContent = problem;
			setBlocked(this.constructionApply, result ? undefined : error.hidden ? hint : problem);
		}
		this.workspace.view?.setConstruction(items, result,
			primitivePickingPoint ? 'primitivePoint' : draft?.mode === 'midplane' ? 'midplane' : pickMode,
			references, excluded, reference => {
				if (primitive) this.workspace.pickPrimitiveConstructionPoint(reference);
				else this.acceptConstructionInput(reference);
			}, this.turnConstruction.bind(this), primitivePickingPoint ? placementPlane : undefined);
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

	dragPlacement(translation: Point3): void {
		const draft = this.constructionDraft;
		if (!draft) return;
		const setValue = (index: number, amount: number) => this.setConstructionValue(draft, index, roundCoord(amount));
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

	private setConstructionValue(draft: ConstructionDefinition, index: number, value: number): void {
		draft.values[index] = value;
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
		draft.values.forEach((value, index) => { if (!Number.isFinite(value)) this.setConstructionValue(draft, index, 0); });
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
			: { kind: 'sketchLine', id: picked.sketchId, line: picked.curveId };
		const key = JSON.stringify(input);
		const curves = isAxisPath(draft.inputs[0]) ? [] : pathInputs(draft.inputs).curves;
		let next = curves.filter(curve => JSON.stringify(curve) !== key);
		if (next.length === curves.length) {
			const smooth: ConstructionInput[] = !chain ? [input] : picked.kind === 'edge'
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
				: 'Select a curve or edge connected to an end of the path.', true);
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

	acceptConstructionInput(picked: ConstructionViewportInput): void {
		const draft = this.constructionDraft;
		if (this.workspace.tool !== 'construct' || !draft || this.workspace.documents.isOpening) return;
		if (draft.mode === 'spacePoint' || draft.mode === 'vertexPoint') {
			const free = picked.kind === 'planePoint' || picked.kind === 'surfacePoint';
			if (this.pointModeExplicit && draft.mode === 'vertexPoint' && free) return;
			let anchor: ConstructionInput;
			if (picked.kind === 'planePoint') {
				anchor = { kind: 'position', point: [picked.point[0], picked.point[1], 0], normal: [0, 0, 1], plane: { kind: 'datum', axis: 'XY' } };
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
			if (changed) draft.values = constructionModes[mode].fields.map(field => field.value);
			if (changed || firstPick) this.resetConstructionControls();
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
			draft.values[0] = 0;
			element<HTMLInputElement>('construction-value-0').value = '0';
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
			const row = document.createElement('label');
			row.className = 'inspector-param-row';
			const label = document.createElement('span');
			label.className = 'inspector-param-label';
			label.textContent = parameter.label;
			if (parameter.options && parameter.buttons) {
				const group = document.createElement('div');
				group.className = 'inspector-param-row';
				const choice = document.createElement('div');
				choice.id = `construction-value-${index}`;
				choice.className = 'mircad-segmented';
				choice.role = 'group';
				choice.ariaLabel = parameter.label;
				choice.append(...parameter.options.map((option, value) => {
					const control = document.createElement('button');
					control.type = 'button';
					control.className = 'mircad-seg-btn';
					control.textContent = option;
					control.onclick = () => {
						draft.values[index] = value;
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
			field.value = String(draft.values[index]);
			field.oninput = () => {
				draft.values[index] = field.valueAsNumber;
				this.refreshConstruction();
			};
			field.onchange = () => {
				if (draft.mode !== 'planeAlongPath' || index !== 1 || !Number.isFinite(draft.values[1])) return;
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
			draft.values = constructionModes[mode].fields.map(field => field.value);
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
