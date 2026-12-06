import { Vector3 } from 'three';
import { planeNormal, type ConstructionGeometry, type ConstructionItem } from './construction';
import type { ConstructionDisplay } from './constructionGizmo';
import { button, element, input, segmented, select } from './dom';
import { rectangularPatternStep, sameFace } from './modelInputs';
import {
	computePatternInstances, globalAxisDirection, perpendicularPatternAxis, sameEdgePick,
	validPatternQuantity, validPatternSpacing,
	type BodyPick, type EdgePick, type FacePick, type ModelResult, type Operation,
	type PatternAxis, type PatternDirection, type PatternObject, type PatternObjectType,
	type Point3, type RectangularPatternStep,
} from './modelProtocol';
import type { Feature, RectangularPatternFeature } from './project';
import { VIEWPORT_STYLES } from './styles';
import type { TransformGizmoState } from './transformGizmo';
import type { PatternAxisPick, PatternCheckboxItem } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'bodyOptions' | 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion'
	| 'documents' | 'fieldNumber' | 'hasEdge' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature'
	| 'modelBuild' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq'
	| 'profileSelection' | 'refreshConstruction' | 'resolveFacePicks' | 'restoreFeatureExpressions'
	| 'saveFeatureExpressions' | 'sceneSelection' | 'selectedBodyIds' | 'selectedConstructionId'
	| 'selectedEdges' | 'selectedFaceRefs' | 'selectedFeatureId' | 'show' | 'sketchSession' | 'straightBodyEdge' | 'tool'
	| 'updateInspector' | 'view'
>;

export type PatternPickSlot = 'objects' | 'axes';

function samePatternAxis(a: PatternAxis, b: PatternAxis): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === 'global' && b.kind === 'global') return a.axis === b.axis;
	if (a.kind === 'edge' && b.kind === 'edge') return sameEdgePick(a, b);
	if (a.kind === 'direction' && b.kind === 'direction') {
		return a.name === b.name && a.direction.every((v, i) => Math.abs(v - b.direction[i]) < 1e-6);
	}
	return false;
}

function unitVec(v: Point3): Point3 | undefined {
	const len = Math.hypot(v[0], v[1], v[2]);
	return len > 1e-9 ? [v[0] / len, v[1] / len, v[2] / len] : undefined;
}

function axisFrame(dir: Point3): { x: Point3; y: Point3; z: Point3 } {
	const z = new Vector3(...dir).normalize();
	const ref = Math.abs(z.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
	const x = new Vector3().crossVectors(ref, z).normalize();
	const y = new Vector3().crossVectors(z, x).normalize();
	return { x: x.toArray(), y: y.toArray(), z: z.toArray() };
}

function translateConstructionGeometry(geometry: ConstructionGeometry, offset: Point3): ConstructionGeometry {
	const shift = (p: readonly [number, number, number]): Point3 => [p[0] + offset[0], p[1] + offset[1], p[2] + offset[2]];
	if (geometry.kind === 'point') return { kind: 'point', point: shift(geometry.point) };
	if (geometry.kind === 'axis') return { kind: 'axis', points: [shift(geometry.points[0]), shift(geometry.points[1])] };
	return { kind: 'plane', plane: { ...geometry.plane, origin: shift(geometry.plane.origin) } };
}

function constructionGeometryCenter(geometry: ConstructionGeometry): Point3 {
	if (geometry.kind === 'point') return geometry.point;
	if (geometry.kind === 'axis') {
		const [a, b] = geometry.points;
		return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
	}
	return [...geometry.plane.origin];
}

function createTranslatedConstructionItem(
	id: number,
	name: string,
	geometry: ConstructionGeometry,
	offset: Point3,
): ConstructionItem {
	const translated = translateConstructionGeometry(geometry, offset);
	if (translated.kind === 'point') {
		return {
			id,
			name,
			mode: 'spacePoint',
			inputs: [{ kind: 'position', point: translated.point, normal: [0, 0, 1] }],
			values: [0, 0, 0],
		};
	}
	if (translated.kind === 'axis') {
		return {
			id,
			name,
			mode: 'twoPoints',
			inputs: [
				{ kind: 'position', point: translated.points[0], normal: [0, 0, 1] },
				{ kind: 'position', point: translated.points[1], normal: [0, 0, 1] },
			],
			values: [],
		};
	}
	const { origin, x_dir: x, y_dir: y } = translated.plane;
	const normal = planeNormal(translated.plane).toArray();
	// Choose three points whose centroid is `origin`, with `q - p = x_dir` and `(q - p) x (r - p) = normal`.
	const p: Point3 = [
		origin[0] - (x[0] + y[0]) / 3,
		origin[1] - (x[1] + y[1]) / 3,
		origin[2] - (x[2] + y[2]) / 3,
	];
	const q: Point3 = [p[0] + x[0], p[1] + x[1], p[2] + x[2]];
	const r: Point3 = [p[0] + y[0], p[1] + y[1], p[2] + y[2]];
	return {
		id,
		name,
		mode: 'planeThroughPoints',
		inputs: [
			{ kind: 'position', point: p, normal },
			{ kind: 'position', point: q, normal },
			{ kind: 'position', point: r, normal },
		],
		values: [],
	};
}

export class RectangularPatternController {
	readonly patternTool = button('pattern-tool');
	readonly patternSettings = element<HTMLFormElement>('pattern-settings');
	private readonly patternObject = select('pattern-object');
	private readonly patternPickObjects = button('pattern-pick-objects');
	private readonly patternClearObjects = button('pattern-clear-objects');
	private readonly patternPickAxes = button('pattern-pick-axes');
	private readonly patternClearAxes = button('pattern-clear-axes');
	private readonly patternDirection1 = segmented<PatternDirection>('pattern-direction-1');
	private readonly patternQuantity1 = input('pattern-quantity-1');
	private readonly patternSpacing1 = input('pattern-spacing-1');
	private readonly patternDirection2 = segmented<PatternDirection>('pattern-direction-2');
	private readonly patternQuantity2 = input('pattern-quantity-2');
	private readonly patternSpacing2 = input('pattern-spacing-2');
	private readonly patternSuppression = input('pattern-suppression');
	private readonly patternSuppressionBadge = element('pattern-suppression-badge');
	private readonly patternOperationRow = element('pattern-operation-row');
	private readonly patternOperation = segmented<Operation>('pattern-operation');
	private readonly patternTargetRow = element('pattern-target-row');
	private readonly patternTarget = select('pattern-target');
	private readonly patternStatus = element('pattern-preview-status');
	readonly patternButton = button('pattern');
	readonly missingPatternReference = 'A pattern face or axis edge is missing or ambiguous. Select it again.';

	patternEdit: {
		feature?: RectangularPatternFeature;
		object: PatternObjectType;
		bodies: number[];
		faces: FacePick[];
		constructionIds: number[];
		axes: PatternAxis[];
		suppressedIndices: Set<number>;
		pickSlot: PatternPickSlot;
		target?: number | null;
	} | undefined;

	private preview: {
		key: string;
		request: number;
		step: RectangularPatternStep;
		ready?: boolean;
		failure?: string;
	} | undefined;

	private inFlight = false;
	private previewTimer: number | undefined;
	private previewConstruction: ConstructionDisplay[] = [];

	constructor(private readonly workspace: Workspace) {
		this.patternTool.onclick = () => this.beginPattern();
		button('cancel-pattern').onclick = () => this.cancelPattern();
		this.patternObject.onchange = () => {
			if (!this.patternEdit || this.patternEdit.feature) return;
			this.patternEdit.object = this.patternObject.value as PatternObjectType;
			this.patternEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.patternPickObjects.onclick = () => {
			if (!this.patternEdit) return;
			this.patternEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.patternClearObjects.onclick = () => {
			if (!this.patternEdit) return;
			if (this.patternEdit.object === 'bodies') this.patternEdit.bodies = [];
			else if (this.patternEdit.object === 'faces') this.patternEdit.faces = [];
			else this.patternEdit.constructionIds = [];
			this.patternEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.patternPickAxes.onclick = () => {
			if (!this.patternEdit) return;
			this.patternEdit.pickSlot = 'axes';
			this.workspace.updateInspector(false);
		};
		this.patternClearAxes.onclick = () => {
			if (!this.patternEdit) return;
			this.patternEdit.axes = [];
			this.patternEdit.pickSlot = 'axes';
			this.workspace.updateInspector(false);
		};
		this.patternSuppression.onchange = () => {
			if (!this.patternEdit) return;
			if (!this.patternSuppression.checked) this.patternEdit.suppressedIndices.clear();
			this.syncPattern(true);
		};
		for (const control of [this.patternDirection1, this.patternDirection2, this.patternOperation]) {
			control.onchange = () => this.syncPattern(true);
		}
		this.patternTarget.onchange = () => {
			if (this.patternEdit) this.patternEdit.target = this.patternTarget.value ? Number(this.patternTarget.value) : null;
			this.syncPattern(true);
		};
		for (const control of [this.patternQuantity1, this.patternSpacing1, this.patternQuantity2, this.patternSpacing2]) {
			control.oninput = () => this.syncPattern(false);
			control.onchange = () => this.syncPattern(true);
		}
		this.patternSettings.onsubmit = event => {
			event.preventDefault();
			this.applyPattern();
		};
	}

	selectedConstructionIds(): readonly number[] {
		return this.patternEdit?.object === 'construction' ? this.patternEdit.constructionIds : [];
	}

	selectedAxisEdges(): readonly EdgePick[] {
		if (this.workspace.tool !== 'pattern' || !this.patternEdit) return [];
		return this.patternEdit.axes
			.filter((axis): axis is Extract<PatternAxis, { kind: 'edge' }> => axis.kind === 'edge')
			.map(({ body, edge }) => ({ body, edge }));
	}

	previewConstructionItems(): readonly ConstructionDisplay[] {
		return this.workspace.tool === 'pattern' && this.patternEdit?.object === 'construction'
			? this.previewConstruction : [];
	}

	beginPattern(feature?: RectangularPatternFeature): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening
			|| (this.workspace.tool === 'pattern' && this.patternEdit?.feature === feature)) return;
		const hasBodies = this.workspace.modelBuild.bodies.length > 0
			&& this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
		const hasConstruction = this.workspace.documents.project.construction.length > 0;
		if (!feature && !hasBodies && !hasConstruction) return;

		const preselectedConstruction = !feature && this.workspace.selectedConstructionId !== undefined
			? [this.workspace.selectedConstructionId] : [];
		const hasWholeBodyPick = !feature && this.workspace.sceneSelection.some(pick => pick.face === undefined);
		const preselectedFaces = !feature && !preselectedConstruction.length && !hasWholeBodyPick
			? this.workspace.selectedFaceRefs() : [];
		const preselectedBodies = !feature && !preselectedConstruction.length && !preselectedFaces.length
			? this.workspace.selectedBodyIds() : [];
		const hasPreselected = preselectedConstruction.length > 0 || preselectedFaces.length > 0 || preselectedBodies.length > 0;
		const initialObject: PatternObjectType = feature?.object
			?? (preselectedConstruction.length ? 'construction'
				: preselectedFaces.length ? 'faces'
				: preselectedBodies.length ? 'bodies'
				: hasBodies ? 'bodies' : 'construction');
		const initialAxes: PatternAxis[] = feature
			? [...(feature.axis1 ? [feature.axis1] : []), ...(feature.axis2 ? [feature.axis2] : [])]
			: [];

		this.syncKernelPreview(undefined, false);
		this.patternEdit = {
			feature,
			object: initialObject,
			bodies: feature?.object === 'bodies' ? [...feature.bodies] : preselectedBodies,
			faces: feature?.object === 'faces' ? [...feature.faces] : preselectedFaces,
			constructionIds: preselectedConstruction,
			axes: initialAxes,
			suppressedIndices: new Set(feature?.suppressedIndices ?? []),
			pickSlot: !feature && hasPreselected ? 'axes' : 'objects',
			target: feature?.target,
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'pattern';
		this.patternSettings.reset();
		this.patternObject.value = initialObject;
		this.patternObject.disabled = Boolean(feature);
		this.patternDirection1.value = feature?.direction1 ?? 'one_direction';
		this.patternQuantity1.value = String(feature?.quantity1 ?? 3);
		this.patternSpacing1.value = String(feature?.spacing1 ?? 0);
		this.patternDirection2.value = feature?.direction2 ?? 'one_direction';
		this.patternQuantity2.value = String(feature?.quantity2 ?? 3);
		this.patternSpacing2.value = String(feature?.spacing2 ?? 0);
		this.patternSuppression.checked = feature?.suppression ?? false;
		this.patternOperation.value = feature?.operation ?? 'new';
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
		if (hasPreselected) this.patternPickAxes.focus({ preventScroll: true });
	}

	cancelPattern(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'pattern' || this.workspace.documents.isOpening) return false;
		if (this.patternEdit?.object === 'construction') return true;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.patternEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.patternEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	pickPatternBody(id: number): void {
		const edit = this.patternEdit;
		if (edit?.pickSlot !== 'objects' || edit.object !== 'bodies' || !this.baseReady()
			|| !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = edit.bodies.includes(id)
			? edit.bodies.filter(body => body !== id)
			: [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickPatternFace(target: BodyPick): void {
		const edit = this.patternEdit;
		if (edit?.pickSlot !== 'objects' || edit.object !== 'faces' || !this.baseReady() || target.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === target.body)?.faceKeys[target.face];
		if (!face) return;
		const exists = edit.faces.some(entry => entry.body === target.body && sameFace(entry.face, face));
		edit.faces = exists
			? edit.faces.filter(entry => !(entry.body === target.body && sameFace(entry.face, face)))
			: [...edit.faces, { body: target.body, face }];
		this.workspace.updateInspector(false);
	}

	private toggleAxis(axis: PatternAxis): void {
		const edit = this.patternEdit;
		if (!edit) return;
		const existing = edit.axes.findIndex(entry => samePatternAxis(entry, axis));
		if (existing >= 0) {
			edit.axes = edit.axes.filter((_, index) => index !== existing);
		} else if (edit.axes.length < 2) {
			edit.axes = [...edit.axes, axis];
		} else {
			edit.axes = [edit.axes[0], axis];
		}
		this.workspace.updateInspector(false);
	}

	pickPatternConstruction(id: number): void {
		const edit = this.patternEdit;
		if (!edit || !this.workspace.constructionEntry(id)) return;
		if (edit.pickSlot === 'axes') {
			this.pickPatternAxis({ kind: 'construction', id });
			return;
		}
		if (edit.object !== 'construction') return;
		edit.constructionIds = edit.constructionIds.includes(id)
			? edit.constructionIds.filter(entry => entry !== id)
			: [...edit.constructionIds, id];
		this.workspace.updateInspector(false);
	}

	pickPatternAxis(target: PatternAxisPick): void {
		const edit = this.patternEdit;
		if (!edit || edit.pickSlot !== 'axes') return;
		let axis: PatternAxis | undefined;
		if (target.kind === 'global') {
			axis = { kind: 'global', axis: target.axis };
		} else if (target.kind === 'edge') {
			axis = { kind: 'edge', body: target.pick.body, edge: target.pick.edge };
		} else if (target.kind === 'construction') {
			const item = this.workspace.constructionEntry(target.id);
			const geom = item && this.workspace.constructionResolver().item(item.id)?.geometry;
			if (geom?.kind !== 'axis') return;
			const [a, b] = geom.points;
			const dir = unitVec([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
			if (!dir) return;
			axis = { kind: 'direction', direction: dir, name: item?.name };
		} else {
			const dir = unitVec(target.direction);
			if (!dir) return;
			axis = { kind: 'direction', direction: dir, name: 'Sketch line' };
		}
		this.toggleAxis(axis);
	}

	handleSpacingDrag(axis: 1 | 2, spacing: number, commit: boolean): void {
		if (this.workspace.tool !== 'pattern' || !this.patternEdit) return;
		const field = axis === 1 ? this.patternSpacing1 : this.patternSpacing2;
		field.value = String(Math.round(spacing * 1000) / 1000);
		this.syncPattern(commit);
	}

	toggleSuppression(copyIndex: number): void {
		const edit = this.patternEdit;
		if (!edit || !this.patternSuppression.checked) return;
		if (edit.suppressedIndices.has(copyIndex)) edit.suppressedIndices.delete(copyIndex);
		else edit.suppressedIndices.add(copyIndex);
		this.syncPattern(true);
	}

	private resolveAxisDirection(axis: PatternAxis | undefined): Point3 | undefined {
		if (!axis) return undefined;
		if (axis.kind === 'global') return globalAxisDirection(axis.axis);
		if (axis.kind === 'direction') return unitVec(axis.direction);
		const pts = this.workspace.straightBodyEdge(axis);
		if (!pts) return undefined;
		return unitVec([pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]]);
	}

	private selectionAnchor(edit: NonNullable<RectangularPatternController['patternEdit']>): Point3 | undefined {
		const view = this.workspace.view;
		const centers: Point3[] = [];
		if (edit.object === 'bodies') {
			for (const id of edit.bodies) {
				const center = view?.bodyCenter(id);
				if (center) centers.push(center);
			}
		} else if (edit.object === 'faces') {
			for (const pick of this.workspace.resolveFacePicks(edit.faces)) {
				const center = view?.faceCenter(pick);
				if (center) centers.push(center);
			}
		} else {
			const resolver = this.workspace.constructionResolver();
			for (const id of edit.constructionIds) {
				const geom = resolver.item(id)?.geometry;
				if (geom) centers.push(constructionGeometryCenter(geom));
			}
		}
		if (!centers.length) return undefined;
		const sum: [number, number, number] = [0, 0, 0];
		for (const c of centers) {
			sum[0] += c[0];
			sum[1] += c[1];
			sum[2] += c[2];
		}
		return [sum[0] / centers.length, sum[1] / centers.length, sum[2] / centers.length];
	}

	private axisLabel(axis: PatternAxis | undefined, fallback: string): string {
		if (!axis) return fallback;
		if (axis.kind === 'global') return axis.axis;
		if (axis.kind === 'edge') return 'Body edge';
		return axis.name ?? 'Axis';
	}

	private dispatchPreview(): void {
		if (!this.preview || this.inFlight || this.preview.ready !== undefined || this.previewTimer !== undefined) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({
			type: 'pattern-preview',
			request: this.preview.request,
			steps: this.workspace.modelBuild.builtSteps,
			step: this.preview.step,
		});
	}

	private syncKernelPreview(step: RectangularPatternStep | undefined, immediate: boolean): boolean {
		if (!step) {
			window.clearTimeout(this.previewTimer);
			this.previewTimer = undefined;
			this.preview = undefined;
			return false;
		}
		const key = JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (this.preview?.key !== key) {
			window.clearTimeout(this.previewTimer);
			this.previewTimer = undefined;
			this.preview = { key, step, request: this.workspace.nextRequest() };
			if (immediate) this.dispatchPreview();
			else this.previewTimer = window.setTimeout(() => {
				this.previewTimer = undefined;
				this.dispatchPreview();
			}, 90);
			return true;
		} else if (immediate && this.previewTimer !== undefined) {
			window.clearTimeout(this.previewTimer);
			this.previewTimer = undefined;
			this.dispatchPreview();
		} else if (!this.inFlight && this.preview.ready === undefined && this.previewTimer === undefined) {
			this.dispatchPreview();
		}
		return false;
	}

	receivePatternPreview(data: Extract<ModelResult, { type: 'pattern-preview' }>): void {
		this.inFlight = false;
		if (this.preview?.request === data.request && this.workspace.tool === 'pattern' && !this.workspace.documents.isOpening) {
			this.preview.ready = Boolean(data.bodies?.length);
			this.preview.failure = data.failure;
			const existing = new Set(this.workspace.modelBuild.bodies.map(body => body.id));
			const hiddenBodies = this.preview.step.object === 'bodies' && this.preview.step.operation === 'new'
				? []
				: (data.bodies ?? []).map(body => body.id).filter(id => existing.has(id));
			this.workspace.view?.setPatternPreview(
				data.bodies?.length ? { kind: 'meshes', meshes: data.bodies.map(b => b.mesh), hiddenBodies } : undefined,
			);
		}
		this.syncPattern(true);
	}

	syncPattern(immediate = true): void {
		const edit = this.workspace.tool === 'pattern' && !this.workspace.documents.isOpening ? this.patternEdit : undefined;
		if (!edit && !this.patternEdit) return;
		if (!edit) {
			this.patternEdit = undefined;
			this.previewConstruction = [];
			this.syncKernelPreview(undefined, false);
			if (this.workspace.tool !== 'pathPattern') {
				this.workspace.view?.setPatternGizmos(undefined, undefined);
			}
			if (this.workspace.tool !== 'circularPattern' && this.workspace.tool !== 'pathPattern') {
				this.workspace.view?.setPatternCheckboxes([]);
				this.workspace.view?.setPatternFaces([]);
				this.workspace.view?.setPatternAxes([], false);
				if (!this.workspace.previewHold) this.workspace.view?.setPatternPreview();
			} else if (this.workspace.tool === 'pathPattern') {
				this.workspace.view?.setPatternAxes([], false);
			}
			return;
		}

		const ready = this.baseReady();
		const isBodies = edit.object === 'bodies';
		const isFaces = edit.object === 'faces';
		const isConstruction = edit.object === 'construction';

		this.patternOperationRow.hidden = !isBodies;
		const candidates = this.workspace.modelBuild.bodies.map(body => body.id);
		const availableBodies = new Set(candidates);
		const resolvedFaces = isFaces ? this.workspace.resolveFacePicks(edit.faces) : [];
		this.workspace.view?.setPatternFaces(resolvedFaces);
		this.workspace.view?.setPatternAxes(
			edit.axes
				.filter((axis): axis is Extract<PatternAxis, { kind: 'global' }> => axis.kind === 'global')
				.map(axis => axis.axis),
			edit.axes.length < 2,
		);

		const missingObject = ready && (
			(isBodies && edit.bodies.some(id => !availableBodies.has(id)))
			|| (isFaces && edit.faces.some(ref => !this.workspace.hasFace(ref)))
			|| (isConstruction && edit.constructionIds.some(id => !this.workspace.constructionEntry(id)))
		);
		const axis1 = edit.axes[0];
		const axis2 = edit.axes[1];
		const missingAxis = ready && (
			(axis1?.kind === 'edge' && !this.workspace.hasEdge(axis1))
			|| (axis2?.kind === 'edge' && !this.workspace.hasEdge(axis2))
		);

		const u1 = this.resolveAxisDirection(axis1) ?? globalAxisDirection('X');
		const u2 = this.resolveAxisDirection(axis2) ?? perpendicularPatternAxis(u1);

		const direction1 = this.patternDirection1.value as PatternDirection;
		const direction2 = this.patternDirection2.value as PatternDirection;
		const quantity1 = this.workspace.fieldNumber(this.patternQuantity1);
		const spacing1 = this.workspace.fieldNumber(this.patternSpacing1);
		const quantity2 = this.workspace.fieldNumber(this.patternQuantity2);
		const spacing2 = this.workspace.fieldNumber(this.patternSpacing2);
		const suppression = this.patternSuppression.checked;
		const operation = (isBodies ? this.patternOperation.value : 'new') as Operation;
		const targetRequired = isBodies && operation !== 'new';
		const targetCandidates = candidates.filter(id => !edit.bodies.includes(id));
		const showTarget = targetRequired && targetCandidates.length > 0;
		this.patternTargetRow.hidden = !showTarget;
		const preferredTarget = edit.target != null && targetCandidates.includes(edit.target)
			? edit.target : targetCandidates[0];
		if (showTarget) {
			this.workspace.bodyOptions(this.patternTarget, targetCandidates, preferredTarget, 'Choose a target');
		}
		const target = showTarget && this.patternTarget.value ? Number(this.patternTarget.value) : null;

		const validParams = validPatternQuantity(quantity1) && validPatternQuantity(quantity2)
			&& validPatternSpacing(spacing1) && validPatternSpacing(spacing2);
		const hasObjects = isBodies ? edit.bodies.length > 0 : isFaces ? edit.faces.length > 0 : edit.constructionIds.length > 0;

		const instances = validParams ? computePatternInstances(u1, u2, {
			direction1, quantity1, spacing1,
			direction2, quantity2, spacing2,
			suppression,
			suppressedIndices: [...edit.suppressedIndices],
		}) : [];
		const activeInstances = instances.filter(item => !item.suppressed);

		const anchor = hasObjects && !missingObject ? this.selectionAnchor(edit) : undefined;
		if (anchor && ready && !missingAxis) {
			const colors = VIEWPORT_STYLES.gizmos.transform.axes;
			const makeArrow = (axis: 1 | 2, dir: Point3, spacing: number): TransformGizmoState => ({
				origin: [
					anchor[0] + dir[0] * spacing,
					anchor[1] + dir[1] * spacing,
					anchor[2] + dir[2] * spacing,
				],
				axes: axisFrame(dir),
				translation: [0, 0, spacing],
				rotation: [0, 0, 0],
				translateAxes: ['z'],
				translatePlanes: [],
				rotateAxes: [],
				axisLabels: ['', '', `${axis} ·`],
				axisColors: { z: axis === 1 ? colors.z : colors.y },
				flipNegativeAxes: true,
				arrowAnchor: 'tail',
			});
			this.workspace.view?.setPatternGizmos(
				makeArrow(1, u1, validPatternSpacing(spacing1) ? spacing1 : 0),
				makeArrow(2, u2, validPatternSpacing(spacing2) ? spacing2 : 0),
			);
		} else {
			if (this.workspace.tool !== 'pathPattern') {
				this.workspace.view?.setPatternGizmos(undefined, undefined);
			}
		}

		// Suppression checkboxes above each copy.
		if (anchor && suppression && instances.length > 0) {
			const checkboxes: PatternCheckboxItem[] = instances.map(item => ({
				copyIndex: item.copyIndex,
				position: [
					anchor[0] + item.offset[0],
					anchor[1] + item.offset[1],
					anchor[2] + item.offset[2],
				],
				suppressed: item.suppressed,
			}));
			this.workspace.view?.setPatternCheckboxes(checkboxes);
		} else {
			this.workspace.view?.setPatternCheckboxes([]);
		}

		this.patternSuppressionBadge.textContent = suppression && instances.length > 0
			? `${activeInstances.length} of ${instances.length} enabled` : '';
		this.patternSuppressionBadge.hidden = !this.patternSuppressionBadge.textContent;

		// Update previews by object type & operation.
		const canBuild = ready && !missingObject && !missingAxis && hasObjects && validParams && activeInstances.length > 0 && (!showTarget || target !== null);
		const needsKernelPreview = canBuild && ((isBodies && operation !== 'new') || isFaces);
		let constructionChanged = false;

		if (isConstruction) {
			this.syncKernelPreview(undefined, false);
			if (!this.workspace.previewHold) this.workspace.view?.setPatternPreview();
			const nextPreview: ConstructionDisplay[] = [];
			if (canBuild) {
				const resolver = this.workspace.constructionResolver();
				let tempId = -1;
				for (const instance of activeInstances) {
					for (const id of edit.constructionIds) {
						const item = this.workspace.constructionEntry(id);
						const resolved = item && resolver.item(item.id);
						if (!item || !resolved) continue;
						nextPreview.push({
							id: tempId--,
							name: item.name,
							geometry: translateConstructionGeometry(resolved.geometry, instance.offset),
							selected: false,
							reference: false,
						});
					}
				}
			}
			const prevSig = JSON.stringify(this.previewConstruction);
			const nextSig = JSON.stringify(nextPreview);
			if (prevSig !== nextSig) {
				this.previewConstruction = nextPreview;
				constructionChanged = true;
			}
		} else {
			if (this.previewConstruction.length) {
				this.previewConstruction = [];
				constructionChanged = true;
			}
			if (isBodies && operation === 'new') {
				this.syncKernelPreview(undefined, false);
				if (canBuild) {
					this.workspace.view?.setPatternPreview({
						kind: 'clones',
						bodies: edit.bodies,
						offsets: activeInstances.map(item => item.offset),
					});
				} else if (!this.workspace.previewHold) {
					this.workspace.view?.setPatternPreview();
				}
			} else if (needsKernelPreview) {
				const step: RectangularPatternStep = {
					kind: 'rectangular_pattern',
					id: edit.feature?.id ?? this.workspace.newId(),
					object: edit.object as PatternObject,
					bodies: isBodies ? edit.bodies : [],
					faces: isFaces ? edit.faces : [],
					...(axis1 ? { axis1 } : {}),
					...(axis2 ? { axis2 } : {}),
					direction1,
					quantity1: Math.round(quantity1),
					spacing1,
					direction2,
					quantity2: Math.round(quantity2),
					spacing2,
					suppression,
					suppressedIndices: suppression ? [...edit.suppressedIndices].sort((a, b) => a - b) : [],
					operation,
					...(target !== null ? { target } : {}),
				};
				if (this.syncKernelPreview(step, immediate) && !this.workspace.previewHold) {
					const includeOrigin = isBodies && operation !== 'new' && target !== null && !edit.bodies.includes(target);
					const copyOffsets = activeInstances.map(item => item.offset);
					this.workspace.view?.setPatternPreview({
						kind: 'pending',
						operation: isBodies ? operation : undefined,
						...(isBodies ? { bodies: edit.bodies } : { faces: resolvedFaces }),
						offsets: includeOrigin ? [[0, 0, 0], ...copyOffsets] : copyOffsets,
					});
				}
			} else {
				this.syncKernelPreview(undefined, false);
				if (!this.workspace.previewHold) this.workspace.view?.setPatternPreview();
			}
		}

		if (constructionChanged) this.workspace.refreshConstruction();

		// Update UI labels & buttons.
		const objectCount = isBodies ? edit.bodies.length : isFaces ? edit.faces.length : edit.constructionIds.length;
		const emptyLabel = isBodies ? 'Select bodies' : isFaces ? 'Select faces' : 'Select construction';
		this.patternPickObjects.textContent = objectCount === 0 ? emptyLabel
			: isBodies && objectCount === 1 ? this.workspace.bodyName(edit.bodies[0])
			: `${objectCount} selected`;
		this.patternPickObjects.classList.toggle('empty', objectCount === 0);
		this.patternPickObjects.setAttribute('aria-pressed', String(edit.pickSlot === 'objects'));
		this.patternClearObjects.hidden = objectCount === 0;

		this.patternPickAxes.textContent = edit.axes.length === 0 ? 'Select axes'
			: edit.axes.length === 1 ? '1 axis selected' : '2 axes selected';
		this.patternPickAxes.title = edit.axes.map(axis => this.axisLabel(axis, '')).join(', ');
		this.patternPickAxes.classList.toggle('empty', edit.axes.length === 0);
		this.patternPickAxes.setAttribute('aria-pressed', String(edit.pickSlot === 'axes'));
		this.patternClearAxes.hidden = edit.axes.length === 0;

		const error = missingObject ? 'A selected object is unavailable. Select objects again.'
			: missingAxis ? this.missingPatternReference
			: !validParams ? 'Enter valid quantities (1–100) and finite spacings.'
			: instances.length > 0 && activeInstances.length === 0 ? 'All pattern copies are suppressed.'
			: needsKernelPreview ? this.preview?.failure : undefined;
		const statusMessage = error
			?? (needsKernelPreview && this.preview && this.preview.ready === undefined ? 'Calculating preview…' : '');
		this.patternStatus.textContent = statusMessage;
		this.patternStatus.hidden = !statusMessage;
		this.patternStatus.toggleAttribute('data-error', Boolean(error));

		if (error) this.workspace.show(error, true);
		else if (ready && edit.pickSlot === 'axes') {
			this.workspace.show('Select up to 2 axes in the 3D viewport (X/Y/Z, straight edges, construction axes, or sketch lines).');
		} else if (ready && !hasObjects) {
			this.workspace.show(isBodies ? 'Select bodies to pattern in the viewport or tree.'
				: isFaces ? 'Select faces to pattern in the 3D viewport.'
				: 'Select construction planes, axes, or points.');
		} else if (ready && instances.length === 0) {
			this.workspace.show('Drag a spacing arrow or enter a non-zero spacing.');
		} else if (ready && (!needsKernelPreview || this.preview?.ready)) {
			this.workspace.show('Apply Rectangular Pattern to keep the preview.');
		}

		this.patternButton.disabled = !canBuild || Boolean(error) || (needsKernelPreview && this.preview?.ready !== true);
		this.patternButton.textContent = edit.feature ? 'Update' : 'Pattern';
	}

	applyPattern(): void {
		const edit = this.patternEdit;
		if (this.workspace.tool !== 'pattern' || this.workspace.documents.isOpening || !edit || this.patternButton.disabled) return;

		const axis1 = edit.axes[0];
		const axis2 = edit.axes[1];
		const u1 = this.resolveAxisDirection(axis1) ?? globalAxisDirection('X');
		const u2 = this.resolveAxisDirection(axis2) ?? perpendicularPatternAxis(u1);
		const direction1 = this.patternDirection1.value as PatternDirection;
		const direction2 = this.patternDirection2.value as PatternDirection;
		const quantity1 = Math.round(this.workspace.fieldNumber(this.patternQuantity1));
		const spacing1 = this.workspace.fieldNumber(this.patternSpacing1);
		const quantity2 = Math.round(this.workspace.fieldNumber(this.patternQuantity2));
		const spacing2 = this.workspace.fieldNumber(this.patternSpacing2);
		const suppression = this.patternSuppression.checked;
		const suppressedIndices = suppression ? [...edit.suppressedIndices].sort((a, b) => a - b) : [];

		if (edit.object === 'construction') {
			const activeInstances = computePatternInstances(u1, u2, {
				direction1, quantity1, spacing1, direction2, quantity2, spacing2, suppression, suppressedIndices,
			}).filter(item => !item.suppressed);
			if (!activeInstances.length) return;
			const resolver = this.workspace.constructionResolver();
			const sources = edit.constructionIds.flatMap(id => {
				const item = this.workspace.constructionEntry(id);
				const resolved = item && resolver.item(item.id);
				return item && resolved ? [{ item, geometry: resolved.geometry }] : [];
			});
			if (!sources.length) return;
			const before = this.workspace.checkpoint();
			const existingNames = new Set(this.workspace.documents.project.construction.map(entry => entry.name));
			const uniqueName = (base: string) => {
				let n = 1;
				while (existingNames.has(`${base} (${n})`)) n++;
				const next = `${base} (${n})`;
				existingNames.add(next);
				return next;
			};
			let createdCount = 0;
			for (const instance of activeInstances) {
				for (const { item, geometry } of sources) {
					const created = createTranslatedConstructionItem(
						this.workspace.newId(),
						uniqueName(item.name),
						geometry,
						instance.offset,
					);
					this.workspace.documents.project.construction.push(created);
					createdCount++;
				}
			}
			this.workspace.history.record(before);
			this.previewConstruction = [];
			this.workspace.tool = 'select';
			this.workspace.show(`Created ${createdCount} construction ${createdCount === 1 ? 'copy' : 'copies'}.`);
			this.workspace.updateInspector();
			return;
		}

		const previous = edit.feature;
		const operation = (edit.object === 'bodies' ? this.patternOperation.value : 'new') as Operation;
		const target = edit.object === 'bodies' && operation !== 'new' && !this.patternTargetRow.hidden && this.patternTarget.value
			? Number(this.patternTarget.value) : null;
		const step: RectangularPatternStep = {
			kind: 'rectangular_pattern',
			id: previous?.id ?? this.workspace.newId(),
			object: edit.object,
			bodies: edit.object === 'bodies' ? [...edit.bodies] : [],
			faces: edit.object === 'faces' ? [...edit.faces] : [],
			...(axis1 ? { axis1 } : {}),
			...(axis2 ? { axis2 } : {}),
			direction1,
			quantity1,
			spacing1,
			direction2,
			quantity2,
			spacing2,
			suppression,
			suppressedIndices,
			operation,
			...(target !== null ? { target } : {}),
		};
		const updated: Feature = { ...step, name: previous?.name, suppressed: previous?.suppressed };
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous
			|| JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
			|| JSON.stringify(rectangularPatternStep(previous)) !== JSON.stringify(step);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('pattern');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}

	workerFailed(): void {
		this.inFlight = false;
	}
}
