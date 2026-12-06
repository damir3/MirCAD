import { Matrix4, Vector3 } from 'three';
import { planeNormal, type ConstructionGeometry, type ConstructionItem } from './construction';
import type { ConstructionDisplay } from './constructionGizmo';
import { button, element, input, segmented, select } from './dom';
import { circularPatternStep, sameFace } from './modelInputs';
import {
	computeCircularPatternInstances, globalAxisDirection,
	validCircularQuantity, validCircularTotalAngle,
	type BodyPick, type CircularAxis, type CircularDistribution, type CircularPatternObject,
	type CircularPatternObjectType, type CircularPatternStep, type EdgePick, type FacePick,
	type ModelResult, type Operation, type Point3,
} from './modelProtocol';
import type { CircularPatternFeature, Feature } from './project';
import type { CircularAxisPick, PatternCheckboxItem } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'bodyOptions' | 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion'
	| 'documents' | 'featureName' | 'fieldNumber' | 'hasEdge' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature'
	| 'modelBuild' | 'modelWorker' | 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq'
	| 'profileSelection' | 'refreshConstruction' | 'resolveFacePicks' | 'restoreFeatureExpressions'
	| 'saveFeatureExpressions' | 'sceneSelection' | 'selectedBodyIds' | 'selectedConstructionId'
	| 'selectedEdges' | 'selectedFaceRefs' | 'selectedFeatureId' | 'show' | 'sketchSession' | 'straightBodyEdge' | 'tool'
	| 'updateInspector' | 'view'
>;

export type CircularPatternPickSlot = 'objects' | 'axis';

function unitVec(v: readonly [number, number, number]): Point3 | undefined {
	const len = Math.hypot(v[0], v[1], v[2]);
	return len > 1e-9 ? [v[0] / len, v[1] / len, v[2] / len] : undefined;
}

function rotationMatrix(origin: Point3, direction: Point3, angleRad: number): Matrix4 {
	const axis = new Vector3(...direction).normalize();
	const t1 = new Matrix4().makeTranslation(-origin[0], -origin[1], -origin[2]);
	const rot = new Matrix4().makeRotationAxis(axis, angleRad);
	const t2 = new Matrix4().makeTranslation(origin[0], origin[1], origin[2]);
	return t2.multiply(rot).multiply(t1);
}

function applyPointMatrix(p: readonly [number, number, number], m: Matrix4): Point3 {
	return new Vector3(p[0], p[1], p[2]).applyMatrix4(m).toArray();
}

function applyDirectionMatrix(d: readonly [number, number, number], m: Matrix4): Point3 {
	return new Vector3(d[0], d[1], d[2]).transformDirection(m).toArray();
}

function rotateConstructionGeometry(geometry: ConstructionGeometry, m: Matrix4): ConstructionGeometry {
	if (geometry.kind === 'point') return { kind: 'point', point: applyPointMatrix(geometry.point, m) };
	if (geometry.kind === 'axis') {
		return {
			kind: 'axis',
			points: [applyPointMatrix(geometry.points[0], m), applyPointMatrix(geometry.points[1], m)],
		};
	}
	return {
		kind: 'plane',
		plane: {
			origin: applyPointMatrix(geometry.plane.origin, m),
			x_dir: applyDirectionMatrix(geometry.plane.x_dir, m),
			y_dir: applyDirectionMatrix(geometry.plane.y_dir, m),
		},
	};
}

function constructionGeometryCenter(geometry: ConstructionGeometry): Point3 {
	if (geometry.kind === 'point') return geometry.point;
	if (geometry.kind === 'axis') {
		const [a, b] = geometry.points;
		return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
	}
	return [...geometry.plane.origin];
}

function createRotatedConstructionItem(
	id: number,
	name: string,
	geometry: ConstructionGeometry,
	matrix: Matrix4,
): ConstructionItem {
	const rotated = rotateConstructionGeometry(geometry, matrix);
	if (rotated.kind === 'point') {
		return {
			id,
			name,
			mode: 'spacePoint',
			inputs: [{ kind: 'position', point: rotated.point, normal: [0, 0, 1] }],
			values: [0, 0, 0],
		};
	}
	if (rotated.kind === 'axis') {
		return {
			id,
			name,
			mode: 'twoPoints',
			inputs: [
				{ kind: 'position', point: rotated.points[0], normal: [0, 0, 1] },
				{ kind: 'position', point: rotated.points[1], normal: [0, 0, 1] },
			],
			values: [],
		};
	}
	const { origin, x_dir: x, y_dir: y } = rotated.plane;
	const normal = planeNormal(rotated.plane).toArray();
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

export class CircularPatternController {
	readonly circularPatternTool = button('circular-pattern-tool');
	readonly circularPatternSettings = element<HTMLFormElement>('circular-pattern-settings');
	private readonly objectSelect = select('circular-pattern-object');
	private readonly pickObjectsBtn = button('circular-pattern-pick-objects');
	private readonly clearObjectsBtn = button('circular-pattern-clear-objects');
	private readonly pickAxisBtn = button('circular-pattern-pick-axis');
	private readonly clearAxisBtn = button('circular-pattern-clear-axis');
	private readonly distributionButtons: HTMLButtonElement[];
	private readonly angleRow = element('circular-pattern-angle-row');
	private readonly angleInput = input('circular-pattern-angle');
	private readonly quantityInput = input('circular-pattern-quantity');
	private readonly suppressionInput = input('circular-pattern-suppression');
	private readonly suppressionBadge = element('circular-pattern-suppression-badge');
	private readonly operationRow = element('circular-pattern-operation-row');
	private readonly operationSelect = segmented<Operation>('circular-pattern-operation');
	private readonly targetRow = element('circular-pattern-target-row');
	private readonly targetSelect = select('circular-pattern-target');
	private readonly statusEl = element('circular-pattern-preview-status');
	readonly applyButton = button('circular-pattern');
	readonly missingReference = 'A circular pattern face, feature, or axis is missing or ambiguous. Select it again.';

	circularEdit: {
		feature?: CircularPatternFeature;
		object: CircularPatternObjectType;
		bodies: number[];
		faces: FacePick[];
		features: number[];
		constructionIds: number[];
		axis?: CircularAxis;
		distribution: CircularDistribution;
		suppressedIndices: Set<number>;
		pickSlot: CircularPatternPickSlot;
		target?: number | null;
	} | undefined;

	private preview: {
		key: string;
		request: number;
		step: CircularPatternStep;
		ready?: boolean;
		failure?: string;
	} | undefined;

	private inFlight = false;
	private previewTimer: number | undefined;
	private previewConstruction: ConstructionDisplay[] = [];

	constructor(private readonly workspace: Workspace) {
		this.circularPatternTool.onclick = () => this.beginCircularPattern();
		button('cancel-circular-pattern').onclick = () => this.cancelCircularPattern();
		this.objectSelect.onchange = () => {
			if (!this.circularEdit || this.circularEdit.feature) return;
			this.circularEdit.object = this.objectSelect.value as CircularPatternObjectType;
			this.circularEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.pickObjectsBtn.onclick = () => {
			if (!this.circularEdit) return;
			this.circularEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.clearObjectsBtn.onclick = () => {
			if (!this.circularEdit) return;
			if (this.circularEdit.object === 'bodies') this.circularEdit.bodies = [];
			else if (this.circularEdit.object === 'faces') this.circularEdit.faces = [];
			else if (this.circularEdit.object === 'features') this.circularEdit.features = [];
			else this.circularEdit.constructionIds = [];
			this.circularEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.pickAxisBtn.onclick = () => {
			if (!this.circularEdit) return;
			this.circularEdit.pickSlot = 'axis';
			this.workspace.updateInspector(false);
		};
		this.clearAxisBtn.onclick = () => {
			if (!this.circularEdit) return;
			this.circularEdit.axis = undefined;
			this.circularEdit.pickSlot = 'axis';
			this.workspace.updateInspector(false);
		};
		this.distributionButtons = Array.from(
			this.circularPatternSettings.querySelectorAll<HTMLButtonElement>('[data-circular-distribution]'),
		);
		for (const btn of this.distributionButtons) {
			btn.onclick = () => {
				if (!this.circularEdit) return;
				const dist = btn.dataset.circularDistribution as CircularDistribution;
				if (this.circularEdit.distribution === dist) return;
				this.circularEdit.distribution = dist;
				this.syncCircularPattern(true);
			};
		}
		this.suppressionInput.onchange = () => {
			if (!this.circularEdit) return;
			if (!this.suppressionInput.checked) this.circularEdit.suppressedIndices.clear();
			this.syncCircularPattern(true);
		};
		this.operationSelect.onchange = () => this.syncCircularPattern(true);
		this.targetSelect.onchange = () => {
			if (this.circularEdit) this.circularEdit.target = this.targetSelect.value ? Number(this.targetSelect.value) : null;
			this.syncCircularPattern(true);
		};
		for (const control of [this.angleInput, this.quantityInput]) {
			control.oninput = () => this.syncCircularPattern(false);
			control.onchange = () => this.syncCircularPattern(true);
		}
		this.circularPatternSettings.onsubmit = event => {
			event.preventDefault();
			this.applyCircularPattern();
		};
	}

	selectedConstructionIds(): readonly number[] {
		return this.workspace.tool === 'circularPattern' && this.circularEdit?.object === 'construction'
			? this.circularEdit.constructionIds : [];
	}

	selectedAxisEdges(): readonly EdgePick[] {
		if (this.workspace.tool !== 'circularPattern' || !this.circularEdit) return [];
		const axis = this.circularEdit.axis;
		return axis?.kind === 'edge' ? [{ body: axis.body, edge: axis.edge }] : [];
	}

	selectedFeatureIds(): readonly number[] {
		return this.workspace.tool === 'circularPattern' && this.circularEdit?.object === 'features'
			? this.circularEdit.features : [];
	}

	previewConstructionItems(): readonly ConstructionDisplay[] {
		return this.workspace.tool === 'circularPattern' && this.circularEdit?.object === 'construction'
			? this.previewConstruction : [];
	}

	private patternableFeatureIds(): Set<number> {
		const editIndex = this.circularEdit?.feature
			? this.workspace.documents.project.features.indexOf(this.circularEdit.feature)
			: this.workspace.documents.project.features.length;
		const allowed = new Set<number>();
		for (let i = 0; i < editIndex; i++) {
			const feature = this.workspace.documents.project.features[i];
			if (!feature.suppressed) allowed.add(feature.id);
		}
		return allowed;
	}

	beginCircularPattern(feature?: CircularPatternFeature): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening
			|| (this.workspace.tool === 'circularPattern' && this.circularEdit?.feature === feature)) return;
		const hasBodies = this.workspace.modelBuild.bodies.length > 0
			&& this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
		const hasConstruction = this.workspace.documents.project.construction.length > 0;
		if (!feature && !hasBodies && !hasConstruction) return;

		const preselectedConstruction = !feature && this.workspace.selectedConstructionId !== undefined
			? [this.workspace.selectedConstructionId] : [];
		const preselectedFeatures = !feature && !preselectedConstruction.length
			&& !this.workspace.sceneSelection.length && this.workspace.selectedFeatureId !== undefined
			? [this.workspace.selectedFeatureId] : [];
		const hasWholeBodyPick = !feature && this.workspace.sceneSelection.some(pick => pick.face === undefined);
		const preselectedFaces = !feature && !preselectedConstruction.length && !preselectedFeatures.length && !hasWholeBodyPick
			? this.workspace.selectedFaceRefs() : [];
		const preselectedBodies = !feature && !preselectedConstruction.length && !preselectedFeatures.length && !preselectedFaces.length
			? this.workspace.selectedBodyIds() : [];
		const hasPreselected = preselectedConstruction.length > 0 || preselectedFeatures.length > 0
			|| preselectedFaces.length > 0 || preselectedBodies.length > 0;
		const initialObject: CircularPatternObjectType = feature?.object
			?? (preselectedConstruction.length ? 'construction'
				: preselectedFeatures.length ? 'features'
				: preselectedFaces.length ? 'faces'
				: preselectedBodies.length ? 'bodies'
				: hasBodies ? 'bodies' : 'construction');

		this.syncKernelPreview(undefined, false);
		this.circularEdit = {
			feature,
			object: initialObject,
			bodies: feature?.object === 'bodies' ? [...feature.bodies] : preselectedBodies,
			faces: feature?.object === 'faces' ? [...feature.faces] : preselectedFaces,
			features: feature?.object === 'features' ? [...feature.features] : preselectedFeatures,
			constructionIds: preselectedConstruction,
			axis: feature?.axis,
			distribution: feature?.distribution ?? 'full',
			suppressedIndices: new Set(feature?.suppressedIndices ?? []),
			pickSlot: !feature && hasPreselected ? 'axis' : 'objects',
			target: feature?.target,
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'circularPattern';
		this.circularPatternSettings.reset();
		this.objectSelect.value = initialObject;
		this.objectSelect.disabled = Boolean(feature);
		this.angleInput.value = String(feature?.totalAngle ?? 180);
		this.quantityInput.value = String(feature?.quantity ?? 3);
		this.suppressionInput.checked = feature?.suppression ?? false;
		this.operationSelect.value = feature?.operation ?? 'new';
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
		if (hasPreselected) this.pickAxisBtn.focus({ preventScroll: true });
	}

	cancelCircularPattern(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'circularPattern' || this.workspace.documents.isOpening) return false;
		if (this.circularEdit?.object === 'construction') return true;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.circularEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.circularEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	pickBody(id: number): void {
		const edit = this.circularEdit;
		if (edit?.pickSlot !== 'objects' || edit.object !== 'bodies' || !this.baseReady()
			|| !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = edit.bodies.includes(id)
			? edit.bodies.filter(body => body !== id)
			: [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickFace(target: BodyPick): void {
		const edit = this.circularEdit;
		if (!edit || edit.pickSlot !== 'objects' || !this.baseReady() || target.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === target.body)?.faceKeys[target.face];
		if (!face) return;
		if (edit.object === 'faces') {
			const exists = edit.faces.some(entry => entry.body === target.body && sameFace(entry.face, face));
			edit.faces = exists
				? edit.faces.filter(entry => !(entry.body === target.body && sameFace(entry.face, face)))
				: [...edit.faces, { body: target.body, face }];
			this.workspace.updateInspector(false);
		} else if (edit.object === 'features') {
			this.pickFeature(face.feature);
		}
	}

	pickFeature(featureId: number): void {
		const edit = this.circularEdit;
		if (!edit || edit.pickSlot !== 'objects' || edit.object !== 'features' || !this.baseReady()) return;
		if (!this.patternableFeatureIds().has(featureId)) return;
		edit.features = edit.features.includes(featureId)
			? edit.features.filter(id => id !== featureId)
			: [...edit.features, featureId];
		this.workspace.updateInspector(false);
	}

	pickConstruction(id: number): void {
		const edit = this.circularEdit;
		if (!edit || !this.workspace.constructionEntry(id)) return;
		if (edit.pickSlot === 'axis') {
			const geom = this.workspace.constructionResolver().item(id)?.geometry;
			if (geom?.kind === 'axis') {
				this.pickAxis({ kind: 'construction', id });
				return;
			}
		}
		if (edit.pickSlot !== 'objects' || edit.object !== 'construction') return;
		edit.constructionIds = edit.constructionIds.includes(id)
			? edit.constructionIds.filter(entry => entry !== id)
			: [...edit.constructionIds, id];
		this.workspace.updateInspector(false);
	}

	pickAxis(target: CircularAxisPick): void {
		const edit = this.circularEdit;
		if (!edit || edit.pickSlot !== 'axis') return;
		let axis: CircularAxis | undefined;
		if (target.kind === 'global') {
			axis = { kind: 'global', axis: target.axis };
		} else if (target.kind === 'edge') {
			axis = { kind: 'edge', body: target.pick.body, edge: target.pick.edge };
		} else if (target.kind === 'face') {
			const face = target.pick.face !== undefined
				? this.workspace.modelBuild.bodies.find(body => body.id === target.pick.body)?.faceKeys[target.pick.face]
				: undefined;
			if (!face) return;
			axis = { kind: 'face', body: target.pick.body, face };
		} else if (target.kind === 'construction') {
			const item = this.workspace.constructionEntry(target.id);
			const geom = item && this.workspace.constructionResolver().item(item.id)?.geometry;
			if (geom?.kind !== 'axis') return;
			const [a, b] = geom.points;
			const dir = unitVec([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
			if (!dir) return;
			axis = { kind: 'line', origin: a, direction: dir, name: item?.name };
		} else {
			const dir = unitVec(target.direction);
			if (!dir) return;
			axis = { kind: 'line', origin: target.origin, direction: dir, name: 'Sketch line' };
		}
		edit.axis = axis;
		this.workspace.updateInspector(false);
	}

	handleAngleDrag(angle: number, commit: boolean): void {
		if (this.workspace.tool !== 'circularPattern' || !this.circularEdit) return;
		this.angleInput.value = String(Math.round(angle * 10) / 10);
		this.syncCircularPattern(commit);
	}

	toggleSuppression(copyIndex: number): void {
		const edit = this.circularEdit;
		if (!edit || !this.suppressionInput.checked) return;
		if (edit.suppressedIndices.has(copyIndex)) edit.suppressedIndices.delete(copyIndex);
		else edit.suppressedIndices.add(copyIndex);
		this.syncCircularPattern(true);
	}

	private resolveAxis(axis: CircularAxis | undefined): { origin: Point3; direction: Point3; segment: [Point3, Point3] } | undefined {
		if (!axis) return undefined;
		if (axis.kind === 'global') {
			const dir = globalAxisDirection(axis.axis);
			const half = 40;
			return {
				origin: [0, 0, 0],
				direction: dir,
				segment: [
					[-dir[0] * half, -dir[1] * half, -dir[2] * half],
					[dir[0] * half, dir[1] * half, dir[2] * half],
				],
			};
		}
		if (axis.kind === 'edge') {
			const pts = this.workspace.straightBodyEdge(axis);
			if (!pts) return undefined;
			const dir = unitVec([pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]]);
			if (!dir) return undefined;
			return { origin: pts[0], direction: dir, segment: pts };
		}
		if (axis.kind === 'face') {
			const body = this.workspace.modelBuild.bodies.find(entry => entry.id === axis.body);
			if (!body) return undefined;
			const index = body.faceKeys.findIndex(key => key !== null && sameFace(key, axis.face));
			if (index < 0) return undefined;
			const faceAxis = body.faceAxes[index];
			if (!faceAxis || faceAxis.planar) return undefined;
			const dir = unitVec(faceAxis.direction);
			if (!dir) return undefined;
			const half = 40;
			const o = faceAxis.origin;
			return {
				origin: o,
				direction: dir,
				segment: [
					[o[0] - dir[0] * half, o[1] - dir[1] * half, o[2] - dir[2] * half],
					[o[0] + dir[0] * half, o[1] + dir[1] * half, o[2] + dir[2] * half],
				],
			};
		}
		const dir = unitVec(axis.direction);
		if (!dir) return undefined;
		const half = 40;
		const o = axis.origin;
		return {
			origin: o,
			direction: dir,
			segment: [
				[o[0] - dir[0] * half, o[1] - dir[1] * half, o[2] - dir[2] * half],
				[o[0] + dir[0] * half, o[1] + dir[1] * half, o[2] + dir[2] * half],
			],
		};
	}

	private resolveFeatureFaces(featureIds: readonly number[]): { faces: BodyPick[]; wholeBodies: number[] } {
		const featureSet = new Set(featureIds);
		const faces: BodyPick[] = [];
		const wholeBodies: number[] = [];
		for (const body of this.workspace.modelBuild.bodies) {
			const matched: BodyPick[] = [];
			body.faceKeys.forEach((key, index) => {
				if (key && featureSet.has(key.feature)) matched.push({ body: body.id, face: index });
			});
			if (!matched.length) continue;
			faces.push(...matched);
			if (matched.length === body.faces.length) wholeBodies.push(body.id);
		}
		return { faces, wholeBodies };
	}

	private selectionAnchor(
		edit: NonNullable<CircularPatternController['circularEdit']>,
		featureFaces: readonly BodyPick[],
	): Point3 | undefined {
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
		} else if (edit.object === 'features') {
			for (const pick of featureFaces) {
				const center = view?.faceCenter(pick);
				if (center) centers.push(center);
			}
		} else {
			const resolver = this.workspace.constructionResolver();
			for (const id of edit.constructionIds) {
				const resolved = resolver.item(id);
				if (resolved) centers.push(constructionGeometryCenter(resolved.geometry));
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

	private axisLabel(axis: CircularAxis | undefined): string {
		if (!axis) return 'Select axis';
		if (axis.kind === 'global') return `${axis.axis} Axis`;
		if (axis.kind === 'edge') return `${this.workspace.bodyName(axis.body)} · Edge`;
		if (axis.kind === 'face') return `${this.workspace.bodyName(axis.body)} · Axis`;
		return axis.name ?? 'Axis';
	}

	private dispatchPreview(): void {
		if (!this.preview || this.inFlight) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({
			type: 'circular-pattern-preview',
			request: this.preview.request,
			steps: this.workspace.modelBuild.builtSteps,
			step: this.preview.step,
		});
	}

	private syncKernelPreview(step: CircularPatternStep | undefined, immediate: boolean): boolean {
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

	receiveCircularPatternPreview(data: Extract<ModelResult, { type: 'circular-pattern-preview' }>): void {
		this.inFlight = false;
		if (this.preview?.request === data.request && this.workspace.tool === 'circularPattern' && !this.workspace.documents.isOpening) {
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
		this.syncCircularPattern(true);
	}

	syncCircularPattern(immediate = true): void {
		const edit = this.workspace.tool === 'circularPattern' && !this.workspace.documents.isOpening ? this.circularEdit : undefined;
		if (!edit && !this.circularEdit) return;
		if (!edit) {
			this.circularEdit = undefined;
			this.previewConstruction = [];
			this.syncKernelPreview(undefined, false);
			this.workspace.view?.setCircularPatternGizmo(undefined);
			this.workspace.view?.setPatternAxisLine(undefined);
			if (this.workspace.tool !== 'pattern' && this.workspace.tool !== 'pathPattern') {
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
		const isFeatures = edit.object === 'features';
		const isConstruction = edit.object === 'construction';

		this.operationRow.hidden = !isBodies;
		this.angleRow.hidden = edit.distribution === 'full';
		for (const btn of this.distributionButtons) {
			const active = btn.dataset.circularDistribution === edit.distribution;
			btn.classList.toggle('active', active);
			btn.setAttribute('aria-pressed', String(active));
		}

		const candidates = this.workspace.modelBuild.bodies.map(body => body.id);
		const availableBodies = new Set(candidates);
		const allowedFeatures = this.patternableFeatureIds();
		const resolvedFeatureResult = isFeatures ? this.resolveFeatureFaces(edit.features) : { faces: [], wholeBodies: [] };
		const resolvedFaces = isFaces ? this.workspace.resolveFacePicks(edit.faces)
			: isFeatures ? resolvedFeatureResult.faces : [];
		this.workspace.view?.setPatternFaces(resolvedFaces);
		this.workspace.view?.setPatternAxes(
			edit.axis?.kind === 'global' ? [edit.axis.axis] : [],
			!edit.axis,
		);

		const missingObject = ready && (
			(isBodies && edit.bodies.some(id => !availableBodies.has(id)))
			|| (isFaces && edit.faces.some(ref => !this.workspace.hasFace(ref)))
			|| (isFeatures && (edit.features.some(id => !allowedFeatures.has(id)) || (edit.features.length > 0 && !resolvedFeatureResult.faces.length)))
			|| (isConstruction && edit.constructionIds.some(id => !this.workspace.constructionEntry(id)))
		);
		const missingAxis = ready && Boolean(edit.axis) && (
			(edit.axis!.kind === 'edge' && !this.workspace.hasEdge(edit.axis!))
			|| (edit.axis!.kind === 'face' && !this.workspace.hasFace(edit.axis!))
		);

		const resolvedAxis = !missingAxis ? this.resolveAxis(edit.axis) : undefined;
		this.workspace.view?.setPatternAxisLine(resolvedAxis?.segment);

		const quantity = this.workspace.fieldNumber(this.quantityInput);
		const totalAngle = this.workspace.fieldNumber(this.angleInput);
		const suppression = this.suppressionInput.checked;
		const operation = (isBodies ? this.operationSelect.value : 'new') as Operation;
		const targetRequired = isBodies && operation !== 'new';
		const targetCandidates = candidates.filter(id => !edit.bodies.includes(id));
		const showTarget = targetRequired && targetCandidates.length > 0;
		this.targetRow.hidden = !showTarget;
		const preferredTarget = edit.target != null && targetCandidates.includes(edit.target)
			? edit.target : targetCandidates[0];
		if (showTarget) {
			this.workspace.bodyOptions(this.targetSelect, targetCandidates, preferredTarget, 'Choose a target');
		}
		const target = showTarget && this.targetSelect.value ? Number(this.targetSelect.value) : null;

		const validParams = validCircularQuantity(quantity)
			&& (edit.distribution === 'full' || validCircularTotalAngle(totalAngle));
		const hasObjects = isBodies ? edit.bodies.length > 0
			: isFaces ? edit.faces.length > 0
			: isFeatures ? edit.features.length > 0
			: edit.constructionIds.length > 0;

		const instances = validParams ? computeCircularPatternInstances({
			distribution: edit.distribution,
			totalAngle: edit.distribution === 'full' ? 360 : totalAngle,
			quantity,
			suppression,
			suppressedIndices: [...edit.suppressedIndices],
		}) : [];
		const activeInstances = instances.filter(item => !item.suppressed);

		const anchor = hasObjects && !missingObject ? this.selectionAnchor(edit, resolvedFeatureResult.faces) : undefined;
		if (anchor && resolvedAxis && ready && edit.distribution !== 'full') {
			this.workspace.view?.setCircularPatternGizmo({
				axisOrigin: resolvedAxis.origin,
				axisDirection: resolvedAxis.direction,
				anchor,
				distribution: edit.distribution,
				totalAngle: Number.isFinite(totalAngle) ? totalAngle : 180,
				operation,
			});
		} else {
			this.workspace.view?.setCircularPatternGizmo(undefined);
		}

		// Suppression checkboxes positioned above each rotated copy.
		if (anchor && resolvedAxis && suppression && instances.length > 0) {
			const checkboxes: PatternCheckboxItem[] = instances.map(item => ({
				copyIndex: item.copyIndex,
				position: applyPointMatrix(anchor, rotationMatrix(resolvedAxis.origin, resolvedAxis.direction, item.angleRad)),
				suppressed: item.suppressed,
			}));
			this.workspace.view?.setPatternCheckboxes(checkboxes);
		} else {
			this.workspace.view?.setPatternCheckboxes([]);
		}

		this.suppressionBadge.textContent = suppression && instances.length > 0
			? `${activeInstances.length} of ${instances.length} enabled` : '';
		this.suppressionBadge.hidden = !this.suppressionBadge.textContent;

		const canBuild = ready && !missingObject && !missingAxis && hasObjects && Boolean(resolvedAxis) && validParams && activeInstances.length > 0 && (!showTarget || target !== null);
		const needsKernelPreview = canBuild && ((isBodies && operation !== 'new') || isFaces || isFeatures);
		const matrices = resolvedAxis
			? activeInstances.map(item => rotationMatrix(resolvedAxis.origin, resolvedAxis.direction, item.angleRad))
			: [];
		const includeOrigin = isBodies && operation !== 'new' && target !== null && !edit.bodies.includes(target);
		const copyCoversOrigin = instances.some(item => {
			const norm = ((item.angleDeg % 360) + 360) % 360;
			return norm < 1e-4 || 360 - norm < 1e-4;
		});
		const pendingMatrices = includeOrigin && !copyCoversOrigin ? [new Matrix4(), ...matrices] : matrices;
		let constructionChanged = false;

		if (isConstruction) {
			this.syncKernelPreview(undefined, false);
			if (!this.workspace.previewHold) this.workspace.view?.setPatternPreview();
			const nextPreview: ConstructionDisplay[] = [];
			if (canBuild && resolvedAxis) {
				const resolver = this.workspace.constructionResolver();
				let tempId = -1;
				for (const matrix of matrices) {
					for (const id of edit.constructionIds) {
						const item = this.workspace.constructionEntry(id);
						const resolved = item && resolver.item(item.id);
						if (!item || !resolved) continue;
						nextPreview.push({
							id: tempId--,
							name: item.name,
							geometry: rotateConstructionGeometry(resolved.geometry, matrix),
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
						matrices,
					});
				} else if (!this.workspace.previewHold) {
					this.workspace.view?.setPatternPreview();
				}
			} else if (needsKernelPreview && edit.axis) {
				const step: CircularPatternStep = {
					kind: 'circular_pattern',
					id: edit.feature?.id ?? this.workspace.newId(),
					object: edit.object as CircularPatternObject,
					bodies: isBodies ? edit.bodies : [],
					faces: isFaces ? edit.faces : [],
					features: isFeatures ? edit.features : [],
					axis: edit.axis,
					distribution: edit.distribution,
					totalAngle: edit.distribution === 'full' ? 360 : totalAngle,
					quantity: Math.round(quantity),
					suppression,
					suppressedIndices: suppression ? [...edit.suppressedIndices].sort((a, b) => a - b) : [],
					operation,
					...(target !== null ? { target } : {}),
				};
				if (this.syncKernelPreview(step, immediate) && !this.workspace.previewHold) {
					this.workspace.view?.setPatternPreview({
						kind: 'pending',
						operation: isBodies ? operation : undefined,
						...(isBodies ? { bodies: edit.bodies } : { faces: resolvedFaces }),
						matrices: pendingMatrices,
					});
				}
			} else {
				this.syncKernelPreview(undefined, false);
				if (!this.workspace.previewHold) this.workspace.view?.setPatternPreview();
			}
		}

		if (constructionChanged) this.workspace.refreshConstruction();

		// Update UI labels & buttons.
		const objectCount = isBodies ? edit.bodies.length
			: isFaces ? edit.faces.length
			: isFeatures ? edit.features.length
			: edit.constructionIds.length;
		const emptyLabel = isBodies ? 'Select bodies'
			: isFaces ? 'Select faces'
			: isFeatures ? 'Select features'
			: 'Select construction';
		const singleFeatureLabel = isFeatures && objectCount === 1
			? (() => {
				const f = this.workspace.documents.project.features.find(entry => entry.id === edit.features[0]);
				return f ? this.workspace.featureName(f) : `Feature ${edit.features[0]}`;
			})()
			: undefined;
		this.pickObjectsBtn.textContent = objectCount === 0 ? emptyLabel
			: isBodies && objectCount === 1 ? this.workspace.bodyName(edit.bodies[0])
			: singleFeatureLabel ?? `${objectCount} selected`;
		this.pickObjectsBtn.classList.toggle('empty', objectCount === 0);
		this.pickObjectsBtn.setAttribute('aria-pressed', String(edit.pickSlot === 'objects'));
		this.clearObjectsBtn.hidden = objectCount === 0;

		this.pickAxisBtn.textContent = this.axisLabel(edit.axis);
		this.pickAxisBtn.classList.toggle('empty', !edit.axis);
		this.pickAxisBtn.setAttribute('aria-pressed', String(edit.pickSlot === 'axis'));
		this.clearAxisBtn.hidden = !edit.axis;

		const error = missingObject ? 'A selected object is unavailable. Select objects again.'
			: missingAxis ? this.missingReference
			: !validParams ? (edit.distribution === 'full' ? 'Enter a valid quantity (2–100).' : 'Enter a valid quantity (2–100) and non-zero angle (-360° to 360°).')
			: instances.length > 0 && activeInstances.length === 0 ? 'All circular pattern copies are suppressed.'
			: needsKernelPreview ? this.preview?.failure : undefined;
		const statusMessage = error
			?? (needsKernelPreview && this.preview && this.preview.ready === undefined ? 'Calculating preview…' : '');
		this.statusEl.textContent = statusMessage;
		this.statusEl.hidden = !statusMessage;
		this.statusEl.toggleAttribute('data-error', Boolean(error));

		if (error) this.workspace.show(error, true);
		else if (ready && edit.pickSlot === 'axis' && !edit.axis) {
			this.workspace.show('Select a rotation axis in the 3D viewport (X/Y/Z, straight edge, cylindrical face, construction axis, or sketch line).');
		} else if (ready && !hasObjects) {
			this.workspace.show(isBodies ? 'Select bodies to pattern in the viewport or tree.'
				: isFaces ? 'Select faces to pattern in the 3D viewport.'
				: isFeatures ? 'Select features in the Operations tree or click their faces in 3D.'
				: 'Select construction planes, axes, or points.');
		} else if (ready && !edit.axis) {
			this.workspace.show('Select a rotation axis.');
		} else if (ready && (!needsKernelPreview || this.preview?.ready)) {
			this.workspace.show('Apply Circular Pattern to keep the preview.');
		}

		this.applyButton.disabled = !canBuild || Boolean(error) || (needsKernelPreview && this.preview?.ready !== true);
		this.applyButton.textContent = edit.feature ? 'Update' : 'Pattern';
	}

	applyCircularPattern(): void {
		const edit = this.circularEdit;
		if (this.workspace.tool !== 'circularPattern' || this.workspace.documents.isOpening || !edit || this.applyButton.disabled) return;
		const resolvedAxis = this.resolveAxis(edit.axis);
		if (!resolvedAxis || !edit.axis) return;

		const quantity = Math.round(this.workspace.fieldNumber(this.quantityInput));
		const totalAngle = edit.distribution === 'full' ? 360 : this.workspace.fieldNumber(this.angleInput);
		const suppression = this.suppressionInput.checked;
		const suppressedIndices = suppression ? [...edit.suppressedIndices].sort((a, b) => a - b) : [];

		if (edit.object === 'construction') {
			const activeInstances = computeCircularPatternInstances({
				distribution: edit.distribution, totalAngle, quantity, suppression, suppressedIndices,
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
				const matrix = rotationMatrix(resolvedAxis.origin, resolvedAxis.direction, instance.angleRad);
				for (const { item, geometry } of sources) {
					const created = createRotatedConstructionItem(
						this.workspace.newId(),
						uniqueName(item.name),
						geometry,
						matrix,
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
		const operation = (edit.object === 'bodies' ? this.operationSelect.value : 'new') as Operation;
		const target = edit.object === 'bodies' && operation !== 'new' && !this.targetRow.hidden && this.targetSelect.value
			? Number(this.targetSelect.value) : null;
		const step: CircularPatternStep = {
			kind: 'circular_pattern',
			id: previous?.id ?? this.workspace.newId(),
			object: edit.object,
			bodies: edit.object === 'bodies' ? [...edit.bodies] : [],
			faces: edit.object === 'faces' ? [...edit.faces] : [],
			features: edit.object === 'features' ? [...edit.features] : [],
			axis: edit.axis,
			distribution: edit.distribution,
			totalAngle: edit.distribution === 'full' ? 180 : totalAngle,
			quantity,
			suppression,
			suppressedIndices,
			operation,
			...(target !== null ? { target } : {}),
		};
		const updated: Feature = { ...step, name: previous?.name, suppressed: previous?.suppressed };
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous
			|| JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
			|| JSON.stringify(circularPatternStep(previous)) !== JSON.stringify(step);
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
