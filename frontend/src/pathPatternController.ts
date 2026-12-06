import { Matrix4, Vector3 } from 'three';
import { planeNormal, type ConstructionGeometry, type ConstructionItem } from './construction';
import type { ConstructionDisplay } from './constructionGizmo';
import { button, element, input, segmented, select } from './dom';
import { sameFace } from './modelInputs';
import {
	bodyOwner, computePathPatternInstances, evaluateSampledPath, reverseSampledPath,
	sameEdgePick, validPathPatternQuantity, validPathPatternSpacing, validPathStartDistance,
	validPathStartFraction,
	type BodyPick, type FacePick, type ModelResult, type Operation,
	type PathOrientation, type PathPatternObject, type PathPatternObjectType,
	type PathPatternStep, type PathStartType, type PatternDirection, type Point3,
	type SampledPath,
} from './modelProtocol';
import type { Feature, PathPatternFeature, SweepPathRef } from './project';
import { operationColor, VIEWPORT_STYLES } from './styles';
import type { TransformGizmoState } from './transformGizmo';
import type { PatternCheckboxItem, SweepPathPick } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'bodyOptions' | 'canReferenceProfileFeature' | 'checkpoint' | 'constructionEntry'
	| 'constructionResolver' | 'currentId' | 'currentUnion' | 'documents' | 'featureName' | 'fieldNumber'
	| 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelWorker'
	| 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection'
	| 'refreshConstruction' | 'resolveFacePicks' | 'restoreFeatureExpressions' | 'saveFeatureExpressions'
	| 'sceneSelection' | 'selectedBodyIds' | 'selectedConstructionId' | 'selectedEdges'
	| 'selectedFaceRefs' | 'selectedFeatureId' | 'selectedSketch' | 'selectedSketchLine' | 'show'
	| 'sketchSession' | 'sweeping' | 'tool' | 'updateInspector' | 'view'
>;

export type PathPatternPickSlot = 'objects' | 'path';

function axisFrame(dir: Point3): { x: Point3; y: Point3; z: Point3 } {
	const z = new Vector3(...dir).normalize();
	const ref = Math.abs(z.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
	const x = new Vector3().crossVectors(ref, z).normalize();
	const y = new Vector3().crossVectors(z, x).normalize();
	return { x: x.toArray(), y: y.toArray(), z: z.toArray() };
}

function pathTransformMatrix(
	sampled: SampledPath,
	s0: number,
	distance: number,
	anchor: Point3 | undefined,
	orientation: PathOrientation,
): Matrix4 {
	const f0 = evaluateSampledPath(sampled, s0);
	const fk = evaluateSampledPath(sampled, distance);
	const dx = fk.point[0] - f0.point[0];
	const dy = fk.point[1] - f0.point[1];
	const dz = fk.point[2] - f0.point[2];
	if (orientation === 'identical') {
		return new Matrix4().makeTranslation(dx, dy, dz);
	}
	const pivot = anchor ?? f0.point;
	const t0 = new Vector3(...f0.tangent).normalize();
	const u0 = new Vector3(...f0.normal).normalize();
	const v0 = new Vector3().crossVectors(t0, u0).normalize();
	const tk = new Vector3(...fk.tangent).normalize();
	const uk = new Vector3(...fk.normal).normalize();
	const vk = new Vector3().crossVectors(tk, uk).normalize();
	const b0Inv = new Matrix4().makeBasis(t0, u0, v0).transpose();
	const bk = new Matrix4().makeBasis(tk, uk, vk);
	const rot = bk.multiply(b0Inv);
	const toPivot = new Matrix4().makeTranslation(-pivot[0], -pivot[1], -pivot[2]);
	const toTarget = new Matrix4().makeTranslation(pivot[0] + dx, pivot[1] + dy, pivot[2] + dz);
	return toTarget.multiply(rot).multiply(toPivot);
}

const CONNECT_TOL = 0.05;

function pointsClose(a: Point3, b: Point3): boolean {
	return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= CONNECT_TOL;
}

function openEndpointsFromSegments(segments: readonly [Point3, Point3][]): { open: Point3[]; closed: boolean } {
	if (!segments.length) return { open: [], closed: false };
	const all: Point3[] = [];
	for (const [a, b] of segments) all.push(a, b);
	const open: Point3[] = [];
	for (const pt of all) {
		const count = all.filter(other => pointsClose(pt, other)).length;
		if (count === 1) open.push(pt);
	}
	return { open, closed: open.length === 0 };
}

function segmentsConnected(segments: readonly [Point3, Point3][]): boolean {
	if (segments.length <= 1) return true;
	const visited = new Set<number>([0]);
	const queue = [0];
	while (queue.length) {
		const cur = queue.shift()!;
		const [a, b] = segments[cur];
		for (let i = 0; i < segments.length; i++) {
			if (visited.has(i)) continue;
			const [c, d] = segments[i];
			if (pointsClose(a, c) || pointsClose(a, d) || pointsClose(b, c) || pointsClose(b, d)) {
				visited.add(i);
				queue.push(i);
			}
		}
	}
	return visited.size === segments.length;
}

function applyPointMatrix(p: readonly [number, number, number], m: Matrix4): Point3 {
	return new Vector3(p[0], p[1], p[2]).applyMatrix4(m).toArray();
}

function applyDirectionMatrix(d: readonly [number, number, number], m: Matrix4): Point3 {
	return new Vector3(d[0], d[1], d[2]).transformDirection(m).toArray();
}

function transformConstructionGeometry(geometry: ConstructionGeometry, m: Matrix4): ConstructionGeometry {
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

function createTransformedConstructionItem(
	id: number,
	name: string,
	geometry: ConstructionGeometry,
	matrix: Matrix4,
): ConstructionItem {
	const transformed = transformConstructionGeometry(geometry, matrix);
	if (transformed.kind === 'point') {
		return {
			id,
			name,
			mode: 'spacePoint',
			inputs: [{ kind: 'position', point: transformed.point, normal: [0, 0, 1] }],
			values: [0, 0, 0],
		};
	}
	if (transformed.kind === 'axis') {
		return {
			id,
			name,
			mode: 'twoPoints',
			inputs: [
				{ kind: 'position', point: transformed.points[0], normal: [0, 0, 1] },
				{ kind: 'position', point: transformed.points[1], normal: [0, 0, 1] },
			],
			values: [],
		};
	}
	const { origin, x_dir: x, y_dir: y } = transformed.plane;
	const normal = planeNormal(transformed.plane).toArray();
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

function samePathRef(a: SweepPathRef, b: SweepPathRef): boolean {
	if (a.kind === 'sketch') return b.kind === 'sketch' && a.sketch === b.sketch && a.curve === b.curve;
	return b.kind === 'edge' && sameEdgePick(a, b);
}

export class PathPatternController {
	readonly pathPatternTool = button('path-pattern-tool');
	readonly pathPatternSettings = element<HTMLFormElement>('path-pattern-settings');
	private readonly objectSelect = select('path-pattern-object');
	private readonly pickObjectsBtn = button('path-pattern-pick-objects');
	private readonly clearObjectsBtn = button('path-pattern-clear-objects');
	private readonly pickPathBtn = button('path-pattern-pick-path');
	private readonly clearPathBtn = button('path-pattern-clear-path');
	private readonly tangentChainInput = input('path-pattern-tangent-chain');
	private readonly quantityInput = input('path-pattern-quantity');
	private readonly spacingInput = input('path-pattern-spacing');
	private readonly startTypeButtons: HTMLButtonElement[];
	private readonly startDistanceRow = element('path-pattern-start-distance-row');
	private readonly startDistanceInput = input('path-pattern-start-distance');
	private readonly startFractionRow = element('path-pattern-start-fraction-row');
	private readonly startFractionInput = input('path-pattern-start-fraction');
	private readonly flipDirectionInput = input('path-pattern-flip');
	private readonly distributionSelect = segmented<PatternDirection>('path-pattern-distribution');
	private readonly orientationSelect = segmented<PathOrientation>('path-pattern-orientation');
	private readonly suppressionInput = input('path-pattern-suppression');
	private readonly suppressionBadge = element('path-pattern-suppression-badge');
	private readonly operationRow = element('path-pattern-operation-row');
	private readonly operationSelect = segmented<Operation>('path-pattern-operation');
	private readonly targetRow = element('path-pattern-target-row');
	private readonly targetSelect = select('path-pattern-target');
	private readonly statusEl = element('path-pattern-preview-status');
	readonly applyButton = button('path-pattern');
	readonly missingReference = 'A pattern on path object, feature, or path curve is missing or ambiguous. Select it again.';

	pathEdit: {
		feature?: PathPatternFeature;
		object: PathPatternObjectType;
		bodies: number[];
		faces: FacePick[];
		features: number[];
		constructionIds: number[];
		path: SweepPathRef[];
		startType: PathStartType;
		suppressedIndices: Set<number>;
		pickSlot: PathPatternPickSlot;
		target?: number | null;
	} | undefined;

	private preview: {
		key: string;
		request: number;
		step: PathPatternStep;
		ready?: boolean;
		failure?: string;
	} | undefined;
	private inFlight = false;
	private previewTimer: number | undefined;
	private previewConstruction: ConstructionDisplay[] = [];

	private sampleRequest = 0;
	private sampleKey = '';
	private sampledPath: SampledPath | undefined;
	private sampleFailure: string | undefined;

	private edgeChainRequest = 0;
	private edgeChainKey = '';
	private edgeChain: { body: number; indices: number[] }[] = [];
	private pathSelectionActive = false;

	constructor(private readonly workspace: Workspace) {
		this.pathPatternTool.onclick = () => this.beginPathPattern();
		button('cancel-path-pattern').onclick = () => this.cancelPathPattern();
		this.objectSelect.onchange = () => {
			if (!this.pathEdit || this.pathEdit.feature) return;
			this.pathEdit.object = this.objectSelect.value as PathPatternObjectType;
			this.pathEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.pickObjectsBtn.onclick = () => {
			if (!this.pathEdit) return;
			this.pathEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.clearObjectsBtn.onclick = () => {
			if (!this.pathEdit) return;
			if (this.pathEdit.object === 'bodies') this.pathEdit.bodies = [];
			else if (this.pathEdit.object === 'faces') this.pathEdit.faces = [];
			else if (this.pathEdit.object === 'features') this.pathEdit.features = [];
			else this.pathEdit.constructionIds = [];
			this.pathEdit.pickSlot = 'objects';
			this.workspace.updateInspector(false);
		};
		this.pickPathBtn.onclick = () => {
			if (!this.pathEdit) return;
			this.pathEdit.pickSlot = 'path';
			this.workspace.updateInspector(false);
		};
		this.clearPathBtn.onclick = () => {
			if (!this.pathEdit) return;
			this.pathEdit.path = [];
			this.pathEdit.pickSlot = 'path';
			this.startDistanceInput.value = '0';
			this.startFractionInput.value = '0';
			this.startDistanceInput.dispatchEvent(new Event('change', { bubbles: true }));
			this.startFractionInput.dispatchEvent(new Event('change', { bubbles: true }));
			this.workspace.updateInspector(false);
		};
		this.tangentChainInput.onchange = () => this.syncPathPattern(true);
		this.startTypeButtons = Array.from(
			this.pathPatternSettings.querySelectorAll<HTMLButtonElement>('[data-path-start-type]'),
		);
		for (const btn of this.startTypeButtons) {
			btn.onclick = () => {
				if (!this.pathEdit) return;
				const nextType = btn.dataset.pathStartType as PathStartType;
				if (this.pathEdit.startType === nextType) return;
				const length = this.sampledPath?.length;
				if (length && length > 1e-9) {
					if (nextType === 'fraction') {
						const dist = this.workspace.fieldNumber(this.startDistanceInput);
						if (Number.isFinite(dist)) {
							const frac = Math.max(0, Math.min(1, Math.round((dist / length) * 1000) / 1000));
							this.startFractionInput.value = String(frac);
						}
					} else {
						const frac = this.workspace.fieldNumber(this.startFractionInput);
						if (Number.isFinite(frac)) {
							const dist = Math.round(frac * length * 100) / 100;
							this.startDistanceInput.value = String(dist);
						}
					}
				}
				this.pathEdit.startType = nextType;
				this.syncPathPattern(true);
			};
		}
		this.flipDirectionInput.onchange = () => {
			const edit = this.pathEdit;
			const sampled = this.sampledPath;
			if (edit && sampled && sampled.length > 1e-9) {
				const length = sampled.length;
				const oldDist = edit.startType === 'fraction'
					? this.workspace.fieldNumber(this.startFractionInput) * length
					: this.workspace.fieldNumber(this.startDistanceInput);
				if (Number.isFinite(oldDist)) {
					const closedAtZero = sampled.closed
						&& (Math.abs(oldDist) < 1e-6 || Math.abs(length - oldDist) < 1e-6);
					const newDist = closedAtZero ? 0 : Math.round((length - oldDist) * 100) / 100;
					const newFrac = closedAtZero
						? 0
						: Math.max(0, Math.min(1, Math.round((newDist / length) * 1000) / 1000));
					this.startDistanceInput.value = String(newDist);
					this.startFractionInput.value = String(newFrac);
					this.startDistanceInput.dispatchEvent(new Event('input', { bubbles: true }));
					this.startFractionInput.dispatchEvent(new Event('input', { bubbles: true }));
				}
			}
			this.syncPathPattern(true);
		};
		this.distributionSelect.onchange = () => this.syncPathPattern(true);
		this.orientationSelect.onchange = () => this.syncPathPattern(true);
		this.suppressionInput.onchange = () => {
			if (!this.pathEdit) return;
			if (!this.suppressionInput.checked) this.pathEdit.suppressedIndices.clear();
			this.syncPathPattern(true);
		};
		this.operationSelect.onchange = () => this.syncPathPattern(true);
		this.targetSelect.onchange = () => {
			if (this.pathEdit) this.pathEdit.target = this.targetSelect.value ? Number(this.targetSelect.value) : null;
			this.syncPathPattern(true);
		};
		for (const control of [this.quantityInput, this.spacingInput, this.startDistanceInput, this.startFractionInput]) {
			control.oninput = () => this.syncPathPattern(false);
			control.onchange = () => this.syncPathPattern(true);
		}
		this.pathPatternSettings.onsubmit = event => {
			event.preventDefault();
			this.applyPathPattern();
		};
	}

	selectedConstructionIds(): readonly number[] {
		return this.workspace.tool === 'pathPattern' && this.pathEdit?.object === 'construction'
			? this.pathEdit.constructionIds : [];
	}

	selectedFeatureIds(): readonly number[] {
		return this.workspace.tool === 'pathPattern' && this.pathEdit?.object === 'features'
			? this.pathEdit.features : [];
	}

	previewConstructionItems(): readonly ConstructionDisplay[] {
		return this.workspace.tool === 'pathPattern' && this.pathEdit?.object === 'construction'
			? this.previewConstruction : [];
	}

	private patternableFeatureIds(): Set<number> {
		const editIndex = this.pathEdit?.feature
			? this.workspace.documents.project.features.indexOf(this.pathEdit.feature)
			: this.workspace.documents.project.features.length;
		const allowed = new Set<number>();
		for (let i = 0; i < editIndex; i++) {
			const feature = this.workspace.documents.project.features[i];
			if (!feature.suppressed) allowed.add(feature.id);
		}
		return allowed;
	}

	beginPathPattern(feature?: PathPatternFeature): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening
			|| (this.workspace.tool === 'pathPattern' && this.pathEdit?.feature === feature)) return;
		const hasBodies = this.workspace.modelBuild.bodies.length > 0
			&& this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
		const hasConstruction = this.workspace.documents.project.construction.length > 0;
		if (!feature && !hasBodies && !hasConstruction) return;

		const useSelection = !feature && this.workspace.tool === 'select';
		const preselectedConstruction = useSelection && this.workspace.selectedConstructionId !== undefined
			? [this.workspace.selectedConstructionId] : [];
		const preselectedFeatures = useSelection && !preselectedConstruction.length
			&& !this.workspace.sceneSelection.length && this.workspace.selectedFeatureId !== undefined
			? [this.workspace.selectedFeatureId] : [];
		const hasWholeBodyPick = useSelection && this.workspace.sceneSelection.some(pick => pick.face === undefined);
		const preselectedFaces = useSelection && !preselectedConstruction.length && !preselectedFeatures.length && !hasWholeBodyPick
			? this.workspace.selectedFaceRefs() : [];
		const preselectedBodies = useSelection && !preselectedConstruction.length && !preselectedFeatures.length && !preselectedFaces.length
			? this.workspace.selectedBodyIds() : [];
		const hasPreselected = preselectedConstruction.length > 0 || preselectedFeatures.length > 0
			|| preselectedFaces.length > 0 || preselectedBodies.length > 0;

		const initialPath: SweepPathRef[] = [];
		if (useSelection && !hasPreselected) {
			const sketchId = this.workspace.selectedSketch();
			if (sketchId !== undefined && this.workspace.selectedSketchLine !== undefined) {
				initialPath.push({ kind: 'sketch', sketch: sketchId, curve: this.workspace.selectedSketchLine });
			} else if (this.workspace.selectedEdges.length) {
				for (const edge of this.workspace.selectedEdges) initialPath.push({ kind: 'edge', ...edge });
			}
		}

		const initialObject: PathPatternObjectType = feature?.object
			?? (preselectedConstruction.length ? 'construction'
				: preselectedFeatures.length ? 'features'
				: preselectedFaces.length ? 'faces'
				: preselectedBodies.length ? 'bodies'
				: hasBodies ? 'bodies' : 'construction');

		this.syncKernelPreview(undefined, false);
		this.pathEdit = {
			feature,
			object: initialObject,
			bodies: feature?.object === 'bodies' ? [...feature.bodies] : preselectedBodies,
			faces: feature?.object === 'faces' ? [...feature.faces] : preselectedFaces,
			features: feature?.object === 'features' ? [...feature.features] : preselectedFeatures,
			constructionIds: preselectedConstruction,
			path: feature ? structuredClone(feature.path) : initialPath,
			startType: feature?.startType ?? 'distance',
			suppressedIndices: new Set(feature?.suppressedIndices ?? []),
			pickSlot: !feature && hasPreselected ? 'path' : 'objects',
			target: feature?.target,
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'pathPattern';
		this.pathPatternSettings.reset();
		this.objectSelect.value = initialObject;
		this.objectSelect.disabled = Boolean(feature);
		this.tangentChainInput.checked = feature?.tangentChain ?? true;
		this.quantityInput.value = String(feature?.quantity ?? 4);
		this.spacingInput.value = String(feature?.spacing ?? 10);
		this.startDistanceInput.value = String(feature?.startDistance ?? 0);
		this.startFractionInput.value = String(feature?.startFraction ?? 0);
		this.flipDirectionInput.checked = feature?.flipDirection ?? false;
		this.distributionSelect.value = feature?.distribution ?? 'one_direction';
		this.orientationSelect.value = feature?.orientation ?? 'identical';
		this.suppressionInput.checked = feature?.suppression ?? false;
		this.operationSelect.value = feature?.operation ?? 'new';
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
		if (hasPreselected) this.pickPathBtn.focus({ preventScroll: true });
	}

	cancelPathPattern(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'pathPattern' || this.workspace.documents.isOpening) return false;
		if (this.pathEdit?.object === 'construction') return true;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.pathEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.pathEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	pickBody(id: number): void {
		const edit = this.pathEdit;
		if (edit?.pickSlot !== 'objects' || edit.object !== 'bodies' || !this.baseReady()
			|| !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = edit.bodies.includes(id)
			? edit.bodies.filter(body => body !== id)
			: [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickFace(target: BodyPick): void {
		const edit = this.pathEdit;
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
		const edit = this.pathEdit;
		if (!edit || edit.pickSlot !== 'objects' || edit.object !== 'features' || !this.baseReady()) return;
		if (!this.patternableFeatureIds().has(featureId)) return;
		edit.features = edit.features.includes(featureId)
			? edit.features.filter(id => id !== featureId)
			: [...edit.features, featureId];
		this.workspace.updateInspector(false);
	}

	pickConstruction(id: number): void {
		const edit = this.pathEdit;
		if (!edit || edit.pickSlot !== 'objects' || edit.object !== 'construction' || !this.workspace.constructionEntry(id)) return;
		edit.constructionIds = edit.constructionIds.includes(id)
			? edit.constructionIds.filter(entry => entry !== id)
			: [...edit.constructionIds, id];
		this.workspace.updateInspector(false);
	}

	private pathItemEndpoints(item: SweepPathRef, tangentChain: boolean): [Point3, Point3][] {
		if (item.kind === 'sketch') {
			const { curves } = this.workspace.sweeping.liveSweepPath([item], tangentChain);
			return curves
				.filter(curve => curve.points3D.length >= 2)
				.map(curve => [curve.points3D[0], curve.points3D[curve.points3D.length - 1]]);
		}
		const endpoints = this.workspace.view?.edgeEndpoints({ body: item.body, edge: item.edge });
		return endpoints ? [endpoints] : [];
	}

	private currentPathSegments(path: readonly SweepPathRef[], tangentChain: boolean): [Point3, Point3][] {
		const segments: [Point3, Point3][] = [];
		const { curves } = this.workspace.sweeping.liveSweepPath(path, tangentChain);
		for (const curve of curves) {
			if (curve.points3D.length >= 2) {
				segments.push([curve.points3D[0], curve.points3D[curve.points3D.length - 1]]);
			}
		}
		for (const entry of path) {
			if (entry.kind !== 'edge') continue;
			const endpoints = this.workspace.view?.edgeEndpoints({ body: entry.body, edge: entry.edge });
			if (endpoints) segments.push(endpoints);
		}
		return segments;
	}

	pickPath(target: SweepPathPick): void {
		const edit = this.pathEdit;
		if (!edit || edit.pickSlot !== 'path' || this.workspace.documents.isOpening) return;
		let item: SweepPathRef;
		if (target.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === target.sketchId);
			if (!sketch) return;
			if (sketch.support && !this.workspace.canReferenceProfileFeature(sketch.support.feature)) {
				this.workspace.show('Choose a curve supported by an earlier operation.', true);
				return;
			}
			item = { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
		} else {
			if (!this.workspace.canReferenceProfileFeature(bodyOwner(target.body))) {
				this.workspace.show('Choose an edge from an earlier body.', true);
				return;
			}
			item = target;
		}
		const tangentChain = this.tangentChainInput.checked;
		const existing = edit.path.findIndex(entry => samePathRef(entry, item));
		if (existing >= 0) {
			const remaining = edit.path.filter((_, idx) => idx !== existing);
			if (remaining.length > 1) {
				const segs = this.currentPathSegments(remaining, tangentChain);
				if (segs.length > 1 && !segmentsConnected(segs)) {
					this.workspace.show('Remove path segments from the ends or clear the path.', true);
					return;
				}
			}
			edit.path.splice(existing, 1);
		} else {
			if (edit.path.length > 0) {
				if (this.sampledPath?.closed) {
					this.workspace.show('The selected path is already closed.', true);
					return;
				}
				const candidateSegs = this.pathItemEndpoints(item, tangentChain);
				const openEnds = this.sampledPath && !this.sampledPath.closed
					? [this.sampledPath.points[0], this.sampledPath.points[this.sampledPath.points.length - 1]]
					: openEndpointsFromSegments(this.currentPathSegments(edit.path, tangentChain)).open;
				const connected = candidateSegs.some(([a, b]) =>
					openEnds.some(ep => pointsClose(a, ep) || pointsClose(b, ep)),
				);
				if (candidateSegs.length > 0 && openEnds.length > 0 && !connected) {
					this.workspace.show('Select a curve or edge connected to the current path.', true);
					return;
				}
			}
			edit.path.push(item);
		}
		this.workspace.updateInspector(false);
	}

	toggleSuppression(copyIndex: number): void {
		const edit = this.pathEdit;
		if (!edit || this.workspace.tool !== 'pathPattern') return;
		if (edit.suppressedIndices.has(copyIndex)) edit.suppressedIndices.delete(copyIndex);
		else edit.suppressedIndices.add(copyIndex);
		this.syncPathPattern(true);
	}

	handleStartDrag(value: number, commit: boolean): void {
		const edit = this.pathEdit;
		if (!edit || this.workspace.tool !== 'pathPattern') return;
		const field = edit.startType === 'fraction' ? this.startFractionInput : this.startDistanceInput;
		const rounded = edit.startType === 'fraction'
			? Math.max(0, Math.min(1, Math.round(value * 1000) / 1000))
			: Math.round(value * 100) / 100;
		field.value = String(rounded);
		field.dispatchEvent(new Event(commit ? 'change' : 'input', { bubbles: true }));
	}

	handleSpacingDrag(spacing: number, commit: boolean): void {
		const edit = this.pathEdit;
		if (!edit || this.workspace.tool !== 'pathPattern') return;
		const rounded = Math.round(spacing * 100) / 100;
		this.spacingInput.value = String(rounded);
		this.spacingInput.dispatchEvent(new Event(commit ? 'change' : 'input', { bubbles: true }));
	}

	private resolveFeatureFaces(featureIds: readonly number[]): { faces: BodyPick[]; wholeBodies: number[] } {
		const set = new Set(featureIds);
		const faces: BodyPick[] = [];
		const wholeBodies: number[] = [];
		for (const body of this.workspace.modelBuild.bodies) {
			const matched: number[] = [];
			for (let i = 0; i < body.faceKeys.length; i++) {
				const key = body.faceKeys[i];
				if (key && set.has(key.feature)) matched.push(i);
			}
			if (!matched.length) continue;
			if (matched.length === body.faceKeys.length) wholeBodies.push(body.id);
			for (const face of matched) faces.push({ body: body.id, face });
		}
		return { faces, wholeBodies };
	}

	private selectionAnchor(edit: NonNullable<PathPatternController['pathEdit']>, featureFaces: readonly BodyPick[]): Point3 | undefined {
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

	private dispatchPreview(): void {
		if (!this.preview || this.inFlight) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({
			type: 'path-pattern-preview',
			request: this.preview.request,
			steps: this.workspace.modelBuild.builtSteps,
			step: this.preview.step,
		});
	}

	private syncKernelPreview(step: PathPatternStep | undefined, immediate: boolean): boolean {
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

	receivePathPatternPreview(data: Extract<ModelResult, { type: 'path-pattern-preview' }>): void {
		this.inFlight = false;
		if (this.preview?.request === data.request && this.workspace.tool === 'pathPattern' && !this.workspace.documents.isOpening) {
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
		this.syncPathPattern(true);
	}

	receiveSamplePath(data: Extract<ModelResult, { type: 'sample-path' }>): void {
		if (this.workspace.tool !== 'pathPattern' || data.request !== this.sampleRequest || this.workspace.documents.isOpening) return;
		this.sampledPath = data.path;
		this.sampleFailure = data.failure;
		this.syncPathPattern(true);
	}

	receiveEdgeChain(data: Extract<ModelResult, { type: 'edge-chain' }>): void {
		if (this.workspace.tool !== 'pathPattern' || data.request !== this.edgeChainRequest || this.workspace.documents.isOpening) return;
		this.edgeChain = data.chain ?? [];
		this.syncPathPattern(false);
	}

	syncPathPattern(immediate = true): void {
		const edit = this.workspace.tool === 'pathPattern' && !this.workspace.documents.isOpening ? this.pathEdit : undefined;
		if (!edit && !this.pathEdit) return;
		if (!edit) {
			this.pathEdit = undefined;
			this.previewConstruction = [];
			this.syncKernelPreview(undefined, false);
			this.workspace.view?.setPathPatternGizmo(undefined);
			this.workspace.view?.setPathPickFilter(undefined);
			if (this.workspace.tool !== 'pattern') {
				this.workspace.view?.setPatternGizmos(undefined, undefined);
			}
			if (this.pathSelectionActive) {
				if (this.workspace.tool !== 'sweep') this.workspace.view?.setSweepSelection([], [], [], [], []);
				this.pathSelectionActive = false;
			}
			this.sampleKey = '';
			this.sampledPath = undefined;
			this.sampleFailure = undefined;
			this.edgeChainKey = '';
			this.edgeChain = [];
			if (this.workspace.tool !== 'pattern' && this.workspace.tool !== 'circularPattern') {
				this.workspace.view?.setPatternCheckboxes([]);
				this.workspace.view?.setPatternFaces([]);
				if (!this.workspace.previewHold) this.workspace.view?.setPatternPreview();
			}
			return;
		}

		const ready = this.baseReady();
		const isBodies = edit.object === 'bodies';
		const isFaces = edit.object === 'faces';
		const isFeatures = edit.object === 'features';
		const isConstruction = edit.object === 'construction';

		this.operationRow.hidden = !isBodies;
		this.startDistanceRow.hidden = edit.startType !== 'distance';
		this.startFractionRow.hidden = edit.startType !== 'fraction';
		for (const btn of this.startTypeButtons) {
			const active = btn.dataset.pathStartType === edit.startType;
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

		const tangentChain = this.tangentChainInput.checked;
		const { curves: resolvedSketchCurves, edgePicks, pathSteps } = this.workspace.sweeping.liveSweepPath(edit.path, tangentChain);

		// Query body edge tangent chain for viewport highlight.
		const steps = this.workspace.modelBuild.builtSteps;
		const chainKey = tangentChain && edgePicks.length ? JSON.stringify([this.workspace.modelBuild.revision, edgePicks]) : '';
		if (chainKey !== this.edgeChainKey) {
			this.edgeChainKey = chainKey;
			this.edgeChain = [];
			const request = ++this.edgeChainRequest;
			if (chainKey) this.workspace.modelWorker.send({ type: 'edge-chain', request, steps, edges: edgePicks });
		}

		const sketchPolylines = resolvedSketchCurves.map(curve => curve.points3D);
		const activeEdgeChain = tangentChain ? this.edgeChain : [];
		this.pathSelectionActive = sketchPolylines.length > 0 || edgePicks.length > 0;
		this.workspace.view?.setSweepSelection([], [], sketchPolylines, edgePicks, activeEdgeChain);

		const missingObject = ready && (
			(isBodies && edit.bodies.some(id => !availableBodies.has(id)))
			|| (isFaces && edit.faces.some(ref => !this.workspace.hasFace(ref)))
			|| (isFeatures && (edit.features.some(id => !allowedFeatures.has(id)) || (edit.features.length > 0 && !resolvedFeatureResult.faces.length)))
			|| (isConstruction && edit.constructionIds.some(id => !this.workspace.constructionEntry(id)))
		);
		const hasObjects = isBodies ? edit.bodies.length > 0
			: isFaces ? edit.faces.length > 0
			: isFeatures ? edit.features.length > 0
			: edit.constructionIds.length > 0;
		const anchor = hasObjects && !missingObject ? this.selectionAnchor(edit, resolvedFeatureResult.faces) : undefined;
		const anchorKey = anchor ? anchor.map(v => Math.round(v * 1000) / 1000) : undefined;

		// Sample exact path geometry & RMF frames in WASM whenever path, tangent chain, or object anchor changes.
		const nextSampleKey = ready && pathSteps.length ? JSON.stringify([this.workspace.modelBuild.revision, pathSteps, tangentChain, anchorKey]) : '';
		if (nextSampleKey !== this.sampleKey) {
			this.sampleKey = nextSampleKey;
			this.sampledPath = undefined;
			this.sampleFailure = undefined;
			const request = ++this.sampleRequest;
			if (nextSampleKey) {
				this.workspace.modelWorker.send({
					type: 'sample-path',
					request,
					steps,
					path: pathSteps,
					chainSelection: tangentChain,
					...(anchor ? { anchor } : {}),
				});
			}
		}

		// Restrict viewport path picking to curves/edges connected to the current path (or already selected for deselection).
		if (edit.path.length > 0) {
			const selectedCurves = resolvedSketchCurves.map(c => ({ sketchId: c.sketchId, curveId: c.curveId }));
			if (this.sampledPath) {
				this.workspace.view?.setPathPickFilter({
					openEndpoints: this.sampledPath.closed
						? []
						: [this.sampledPath.points[0], this.sampledPath.points[this.sampledPath.points.length - 1]],
					selectedEdges: edgePicks,
					selectedCurves,
					closed: this.sampledPath.closed,
				});
			} else {
				const fallback = openEndpointsFromSegments(this.currentPathSegments(edit.path, tangentChain));
				this.workspace.view?.setPathPickFilter({
					openEndpoints: fallback.open,
					selectedEdges: edgePicks,
					selectedCurves,
					closed: fallback.closed,
				});
			}
		} else {
			this.workspace.view?.setPathPickFilter(undefined);
		}

		const missingPath = ready && edit.path.length > 0 && !pathSteps.length;

		const quantity = this.workspace.fieldNumber(this.quantityInput);
		const spacing = this.workspace.fieldNumber(this.spacingInput);
		const startDistanceRaw = this.workspace.fieldNumber(this.startDistanceInput);
		const startFractionRaw = this.workspace.fieldNumber(this.startFractionInput);
		const flipDirection = this.flipDirectionInput.checked;
		const distribution = this.distributionSelect.value as PatternDirection;
		const orientation = this.orientationSelect.value as PathOrientation;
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

		const startValid = edit.startType === 'fraction'
			? validPathStartFraction(startFractionRaw)
			: validPathStartDistance(startDistanceRaw);
		const validParams = validPathPatternQuantity(quantity)
			&& validPathPatternSpacing(spacing)
			&& startValid;

		const sampled = this.sampledPath
			? (flipDirection ? reverseSampledPath(this.sampledPath) : this.sampledPath)
			: undefined;
		const s0 = sampled
			? (edit.startType === 'fraction' ? startFractionRaw * sampled.length : startDistanceRaw)
			: 0;

		const instances = sampled && validParams ? computePathPatternInstances({
			quantity,
			spacing,
			startDistance: s0,
			distribution,
			suppression,
			suppressedIndices: [...edit.suppressedIndices],
		}) : [];
		const activeInstances = instances.filter(item => !item.suppressed);

		if (sampled && ready && startValid) {
			let minCopyS = s0;
			let maxCopyS = s0;
			for (const item of activeInstances) {
				if (item.distance < minCopyS) minCopyS = item.distance;
				if (item.distance > maxCopyS) maxCopyS = item.distance;
			}
			this.workspace.view?.setPathPatternGizmo({
				sampled,
				startType: edit.startType,
				startDistance: s0,
				spacing: Number.isFinite(spacing) ? spacing : 0,
				anchor,
				copyRange: [minCopyS, maxCopyS],
			});
			const arrowSpacing = Number.isFinite(spacing) ? spacing : 0;
			const fStart = evaluateSampledPath(sampled, s0);
			const f1 = evaluateSampledPath(sampled, s0 + arrowSpacing);
			const arrowOrigin: Point3 = anchor
				? [
					anchor[0] + (f1.point[0] - fStart.point[0]),
					anchor[1] + (f1.point[1] - fStart.point[1]),
					anchor[2] + (f1.point[2] - fStart.point[2]),
				]
				: f1.point;
			const spacingArrow: TransformGizmoState = {
				origin: arrowOrigin,
				axes: axisFrame(f1.tangent),
				translation: [0, 0, arrowSpacing],
				rotation: [0, 0, 0],
				translateAxes: ['z'],
				translatePlanes: [],
				rotateAxes: [],
				axisLabels: ['', '', ''],
				axisColors: { z: operationColor(operation, VIEWPORT_STYLES.gizmos.arrow.color) },
				flipNegativeAxes: true,
				arrowAnchor: 'tail',
			};
			this.workspace.view?.setPatternGizmos(spacingArrow, undefined);
		} else {
			this.workspace.view?.setPathPatternGizmo(undefined);
			this.workspace.view?.setPatternGizmos(undefined, undefined);
		}

		if (anchor && sampled && suppression && instances.length > 0) {
			const checkboxes: PatternCheckboxItem[] = instances.map(item => ({
				copyIndex: item.copyIndex,
				position: applyPointMatrix(anchor, pathTransformMatrix(sampled, s0, item.distance, anchor, orientation)),
				suppressed: item.suppressed,
			}));
			this.workspace.view?.setPatternCheckboxes(checkboxes);
		} else {
			this.workspace.view?.setPatternCheckboxes([]);
		}

		this.suppressionBadge.textContent = suppression && instances.length > 0
			? `${activeInstances.length} of ${instances.length} enabled` : '';
		this.suppressionBadge.hidden = !this.suppressionBadge.textContent;

		const canBuild = ready && !missingObject && !missingPath && hasObjects && Boolean(sampled) && !this.sampleFailure
			&& validParams && activeInstances.length > 0 && (!showTarget || target !== null);
		const needsKernelPreview = canBuild && ((isBodies && operation !== 'new') || isFaces || isFeatures);
		const matrices = sampled
			? activeInstances.map(item => pathTransformMatrix(sampled, s0, item.distance, anchor, orientation))
			: [];
		const includeOrigin = isBodies && operation !== 'new' && target !== null && !edit.bodies.includes(target);
		const copyCoversOrigin = sampled
			? instances.some(item => {
				const offset = item.distance - s0;
				if (sampled.closed) {
					const m = ((offset % sampled.length) + sampled.length) % sampled.length;
					return m < 1e-4 || sampled.length - m < 1e-4;
				}
				return Math.abs(offset) < 1e-4;
			})
			: false;
		const pendingMatrices = includeOrigin && !copyCoversOrigin ? [new Matrix4(), ...matrices] : matrices;
		let constructionChanged = false;

		if (isConstruction) {
			this.syncKernelPreview(undefined, false);
			if (!this.workspace.previewHold) this.workspace.view?.setPatternPreview();
			const nextPreview: ConstructionDisplay[] = [];
			if (canBuild && sampled) {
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
							geometry: transformConstructionGeometry(resolved.geometry, matrix),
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
			} else if (needsKernelPreview && pathSteps.length) {
				const step: PathPatternStep = {
					kind: 'path_pattern',
					id: edit.feature?.id ?? this.workspace.newId(),
					object: edit.object as PathPatternObject,
					bodies: isBodies ? edit.bodies : [],
					faces: isFaces ? edit.faces : [],
					features: isFeatures ? edit.features : [],
					path: pathSteps,
					tangentChain,
					quantity: Math.round(quantity),
					spacing,
					startType: edit.startType,
					startDistance: Number.isFinite(startDistanceRaw) ? startDistanceRaw : 0,
					startFraction: Number.isFinite(startFractionRaw) ? startFractionRaw : 0,
					...(flipDirection ? { flipDirection } : {}),
					distribution,
					orientation,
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

		const pathCount = resolvedSketchCurves.length + edgePicks.length
			+ (tangentChain ? this.edgeChain.reduce((sum, entry) => sum + entry.indices.length, 0) : 0);
		this.pickPathBtn.textContent = pathCount ? `${pathCount} selected` : 'Select path';
		this.pickPathBtn.classList.toggle('empty', pathCount === 0);
		this.pickPathBtn.setAttribute('aria-pressed', String(edit.pickSlot === 'path'));
		this.clearPathBtn.hidden = edit.path.length === 0;

		const error = missingObject ? 'A selected object is unavailable. Select objects again.'
			: missingPath ? this.missingReference
			: this.sampleFailure ? this.sampleFailure
			: !validParams ? (
				!validPathPatternQuantity(quantity) ? 'Enter a valid quantity (2–100).'
					: !validPathPatternSpacing(spacing) ? 'Enter a non-zero spacing.'
					: edit.startType === 'fraction' ? 'Enter a start fraction between 0 and 1.'
					: 'Enter a valid start distance.'
			)
			: instances.length > 0 && activeInstances.length === 0 ? 'All pattern on path copies are suppressed.'
			: needsKernelPreview ? this.preview?.failure : undefined;
		const statusMessage = error
			?? (needsKernelPreview && this.preview && this.preview.ready === undefined ? 'Calculating preview…' : '');
		this.statusEl.textContent = statusMessage;
		this.statusEl.hidden = !statusMessage;
		this.statusEl.toggleAttribute('data-error', Boolean(error));

		if (error) this.workspace.show(error, true);
		else if (ready && edit.pickSlot === 'path' && !edit.path.length) {
			this.workspace.show('Select a sketch curve or body edge for the path.');
		} else if (ready && !hasObjects) {
			this.workspace.show(isBodies ? 'Select bodies to pattern in the viewport or tree.'
				: isFaces ? 'Select faces to pattern in the 3D viewport.'
				: isFeatures ? 'Select features in the Operations tree or click their faces in 3D.'
				: 'Select construction planes, axes, or points.');
		} else if (ready && !edit.path.length) {
			this.workspace.show('Select a path curve or edge.');
		} else if (ready && (!needsKernelPreview || this.preview?.ready)) {
			this.workspace.show('Apply Pattern on Path to keep the preview.');
		}

		this.applyButton.disabled = !canBuild || Boolean(error) || (needsKernelPreview && this.preview?.ready !== true);
		this.applyButton.textContent = edit.feature ? 'Update' : 'Pattern';
	}

	applyPathPattern(): void {
		const edit = this.pathEdit;
		if (this.workspace.tool !== 'pathPattern' || this.workspace.documents.isOpening || !edit || this.applyButton.disabled) return;
		const sampled = this.sampledPath;
		if (!sampled || !edit.path.length) return;

		const tangentChain = this.tangentChainInput.checked;
		const quantity = Math.round(this.workspace.fieldNumber(this.quantityInput));
		const spacing = this.workspace.fieldNumber(this.spacingInput);
		const startDistance = this.workspace.fieldNumber(this.startDistanceInput);
		const startFraction = this.workspace.fieldNumber(this.startFractionInput);
		const flipDirection = this.flipDirectionInput.checked;
		const distribution = this.distributionSelect.value as PatternDirection;
		const orientation = this.orientationSelect.value as PathOrientation;
		const suppression = this.suppressionInput.checked;
		const suppressedIndices = suppression ? [...edit.suppressedIndices].sort((a, b) => a - b) : [];
		const effectiveSampled = flipDirection ? reverseSampledPath(sampled) : sampled;

		if (edit.object === 'construction') {
			const s0 = edit.startType === 'fraction' ? startFraction * effectiveSampled.length : startDistance;
			const anchor = this.selectionAnchor(edit, []);
			const activeInstances = computePathPatternInstances({
				quantity, spacing, startDistance: s0,
				distribution, suppression, suppressedIndices,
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
				const matrix = pathTransformMatrix(effectiveSampled, s0, instance.distance, anchor, orientation);
				for (const { item, geometry } of sources) {
					const created = createTransformedConstructionItem(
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
		const updated: Feature = {
			kind: 'path_pattern',
			id: previous?.id ?? this.workspace.newId(),
			...(previous?.name ? { name: previous.name } : {}),
			suppressed: previous?.suppressed,
			object: edit.object,
			bodies: edit.object === 'bodies' ? [...edit.bodies] : [],
			faces: edit.object === 'faces' ? [...edit.faces] : [],
			features: edit.object === 'features' ? [...edit.features] : [],
			path: structuredClone(edit.path),
			tangentChain,
			quantity,
			spacing,
			startType: edit.startType,
			startDistance: Number.isFinite(startDistance) ? startDistance : 0,
			startFraction: Number.isFinite(startFraction) ? startFraction : 0,
			...(flipDirection ? { flipDirection } : {}),
			distribution,
			orientation,
			suppression,
			suppressedIndices,
			operation,
			...(target !== null ? { target } : {}),
		};
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(updated) !== JSON.stringify(previous);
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
