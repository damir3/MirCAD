import { setBlocked, waitFor } from './blocked';
import { addPointDelta, movePointDelta, moveReferenceTransform } from './modelInputs';
import type { PointAnchor, PointReference } from './construction';
import { Euler, Matrix4, Vector3 } from 'three';
import { controlExpression } from './featureParameters';
import { type Expressions } from './parameters';
import type { BodyPick, FacePick, ModelResult, MoveObject, MoveStep, MoveType,
	Point3 } from './modelProtocol';
import { hasMoveMotion, sameFacePick, validMoveVector } from './modelProtocol';
import { withCopyNames, type MoveFeature } from './project';
import { type TransformGizmoState } from './viewport';
import { button, input, segmented, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'constructionResolver' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber' | 'hasFace' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'number' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'nextRequest' | 'resolveFacePicks' | 'restoreFeatureExpressions'
	| 'roundCoord' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedBodyIds' | 'selectedFeatureId' | 'show' | 'sketchSession'
	| 'tool' | 'updateInspector' | 'view'
>;

type MovePickSlot = 'selection' | 'pivot' | 'origin' | 'target';

export class MoveController {
	readonly moveTool = button('move-tool');
	readonly moveSettings = element<HTMLFormElement>('move-settings');
	private readonly moveObjectSelect = segmented<MoveObject>('move-object');
	private readonly movePickSelection = button('move-pick-selection');
	private readonly moveClearSelection = button('move-clear-selection');
	private readonly moveTypeSelect = segmented<MoveType>('move-type');
	private readonly movePivotRow = element('move-pivot-row');
	private readonly movePickPivot = button('move-pick-pivot');
	private readonly moveResetPivot = button('move-reset-pivot');
	private readonly moveOriginRow = element('move-origin-row');
	private readonly movePickOrigin = button('move-pick-origin');
	private readonly moveClearOrigin = button('move-clear-origin');
	private readonly moveTargetRow = element('move-target-row');
	private readonly movePickTarget = button('move-pick-target');
	private readonly moveClearTarget = button('move-clear-target');
	private readonly moveDx = input('move-dx');
	private readonly moveDy = input('move-dy');
	private readonly moveDz = input('move-dz');
	private readonly movePx = input('move-px');
	private readonly movePy = input('move-py');
	private readonly movePz = input('move-pz');
	private readonly moveRx = input('move-rx');
	private readonly moveRy = input('move-ry');
	private readonly moveRz = input('move-rz');
	private readonly moveCopyRow = element('move-copy-row');
	private readonly moveCopy = input('move-copy');
	readonly moveButton = button('move');
	readonly missingMoveFace = 'A move face is missing or ambiguous. Select it again.';
	moveEdit: {
		feature?: MoveFeature;
		object: MoveObject;
		bodies: number[];
		faces: FacePick[];
		moveType: MoveType;
		pivot: Point3;
		customPivot: boolean;
		originPoint?: Point3;
		targetPoint?: Point3;
		pivotAnchor?: PointAnchor;
		originAnchor?: PointAnchor;
		targetAnchor?: PointAnchor;
		pickSlot: MovePickSlot;
	} | undefined;
	private movePreviewWanted: { request: number; key: string; failure?: string; step: MoveStep } | undefined;
	private movePreviewReady: MoveStep | undefined;
	private movePreviewInFlight = false;
	private movePreviewTimer: number | undefined;

	constructor(private readonly workspace: Workspace) {
		this.moveTool.onclick = () => this.beginMove();
		button('cancel-move').onclick = () => {
			this.workspace.tool = 'select';
			this.workspace.updateInspector();
		};
		this.moveObjectSelect.onchange = () => {
			if (!this.moveEdit) return;
			const next = this.moveObjectSelect.value as MoveObject;
			if (next === this.moveEdit.object) return;
			this.moveEdit.object = next;
			this.moveEdit.bodies = [];
			this.moveEdit.faces = [];
			if (!this.moveEdit.customPivot) this.moveEdit.pivot = [0, 0, 0];
			this.moveEdit.pickSlot = 'selection';
			if (next !== 'bodies') this.moveCopy.checked = false;
			this.workspace.updateInspector();
		};
		this.moveTypeSelect.onchange = () => {
			if (!this.moveEdit) return;
			const next = this.moveTypeSelect.value;
			this.moveEdit.moveType = next;
			if (next === 'point_to_point') {
				this.moveEdit.pickSlot = this.moveEdit.originPoint ? (this.moveEdit.targetPoint ? 'selection' : 'target') : 'origin';
			} else if (next === 'point_to_position') {
				if (!this.moveEdit.originPoint && (this.moveEdit.bodies.length || this.moveEdit.faces.length)) {
					this.moveEdit.originPoint = [...this.moveEdit.pivot];
					this.moveEdit.originAnchor = this.moveEdit.pivotAnchor;
					this.setMoveVectorInputs([this.movePx, this.movePy, this.movePz], this.moveEdit.originPoint);
				}
				this.moveEdit.pickSlot = this.moveEdit.originPoint ? 'selection' : 'origin';
			} else {
				this.moveEdit.pickSlot = 'selection';
			}
			this.workspace.updateInspector();
		};
		this.movePickSelection.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.pickSlot = 'selection';
			this.workspace.updateInspector();
		};
		this.moveClearSelection.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.bodies = [];
			this.moveEdit.faces = [];
			if (!this.moveEdit.customPivot) this.moveEdit.pivot = [0, 0, 0];
			this.moveEdit.pickSlot = 'selection';
			this.workspace.updateInspector();
		};
		this.movePickPivot.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.pickSlot = this.moveEdit.pickSlot === 'pivot' ? 'selection' : 'pivot';
			this.workspace.updateInspector();
		};
		this.moveResetPivot.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.customPivot = false;
			this.moveEdit.pivotAnchor = undefined;
			this.moveEdit.pivot = this.defaultMovePivot(this.moveEdit);
			if (this.moveEdit.pickSlot === 'pivot') this.moveEdit.pickSlot = 'selection';
			this.workspace.updateInspector();
		};
		this.movePickOrigin.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.pickSlot = this.moveEdit.pickSlot === 'origin' ? 'selection' : 'origin';
			this.workspace.updateInspector();
		};
		this.moveClearOrigin.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.originPoint = undefined;
			this.moveEdit.originAnchor = undefined;
			this.moveEdit.pickSlot = 'origin';
			this.workspace.updateInspector();
		};
		this.movePickTarget.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.pickSlot = this.moveEdit.pickSlot === 'target' ? 'selection' : 'target';
			this.workspace.updateInspector();
		};
		this.moveClearTarget.onclick = () => {
			if (!this.moveEdit) return;
			this.moveEdit.targetPoint = undefined;
			this.moveEdit.targetAnchor = undefined;
			this.moveEdit.pickSlot = 'target';
			this.workspace.updateInspector();
		};
		this.moveCopy.onchange = () => this.syncMove();
		this.moveSettings.oninput = () => this.syncMove();
		this.moveSettings.onsubmit = event => {
			event.preventDefault();
			this.applyMove();
		};
	}

	private formatPoint3(p: Point3): string {
		return `${this.workspace.number.format(p[0])}, ${this.workspace.number.format(p[1])}, ${this.workspace.number.format(p[2])}`;
	}

	private setMoveVectorInputs(
		inputs: readonly [HTMLInputElement, HTMLInputElement, HTMLInputElement], values: Point3, keepUnchangedExpressions = false,
	): void {
		for (const [index, field] of inputs.entries()) {
			const value = this.workspace.roundCoord(values[index]);
			if (keepUnchangedExpressions && controlExpression(field) && this.workspace.roundCoord(this.workspace.fieldNumber(field)) === value) continue;
			field.value = String(value);
		}
	}

	dragTransform(translation: Point3, rotation: Point3, commit: boolean): void {
		const edit = this.moveEdit;
		if (!edit) return;
		if (edit.moveType === 'point_to_position' && edit.originPoint) {
			const delta = movePointDelta(edit.originAnchor, this.resolvePickedPoint);
			if (delta) this.setMoveVectorInputs([this.movePx, this.movePy, this.movePz],
				addPointDelta(addPointDelta(edit.originPoint, delta), translation), true);
		} else {
			if (edit.moveType !== 'rotate') this.setMoveVectorInputs([this.moveDx, this.moveDy, this.moveDz], translation, true);
			if (edit.moveType === 'free' || edit.moveType === 'rotate') this.setMoveVectorInputs([this.moveRx, this.moveRy, this.moveRz], rotation, true);
		}
		this.syncMove(commit);
	}

	beginMove(feature?: MoveFeature): void {
		if (!this.workspace.modelTools.canOpen('move', Boolean(feature)) || (this.workspace.tool === 'move' && this.moveEdit?.feature === feature)) return;
		let object: MoveObject = feature?.object ?? 'bodies';
		let selectedBodies: number[] = [];
		let selectedFaces: FacePick[] = [];
		let pivot: Point3 = [0, 0, 0];
		let customPivot = Boolean(feature);
		if (feature) {
			selectedBodies = [...feature.bodies];
			selectedFaces = feature.faces.map(pick => ({ body: pick.body, face: { ...pick.face } }));
			pivot = [...feature.pivot];
		} else {
			selectedBodies = this.workspace.selectedBodyIds(true);
			const lastPick = this.workspace.sceneSelection.filter(pick => selectedBodies.includes(pick.body)).at(-1);
			if (lastPick) {
				pivot = (lastPick.face !== undefined ? this.workspace.view?.faceCenter(lastPick) : undefined)
					?? this.workspace.view?.bodyCenter(lastPick.body) ?? [0, 0, 0];
			}
		}
		const moveType: MoveType = feature?.moveType ?? 'free';
		const originPoint: Point3 | undefined = feature?.originPoint ? [...feature.originPoint] : undefined;
		const targetPoint: Point3 | undefined = feature?.targetPoint ? [...feature.targetPoint] : undefined;
		this.moveEdit = {
			feature,
			object,
			bodies: selectedBodies,
			faces: selectedFaces,
			moveType,
			pivot,
			customPivot,
			originPoint,
			targetPoint,
			pivotAnchor: feature?.pivotAnchor,
			originAnchor: feature?.originAnchor,
			targetAnchor: feature?.targetAnchor,
			pickSlot: 'selection',
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'move';
		this.moveSettings.reset();
		this.moveObjectSelect.value = object;
		this.moveTypeSelect.value = moveType;
		this.moveCopy.checked = feature?.createCopy ?? false;
		const tr: Point3 = feature ? feature.translation : [0, 0, 0];
		const rot: Point3 = feature ? feature.rotation : [0, 0, 0];
		this.setMoveVectorInputs([this.moveDx, this.moveDy, this.moveDz], tr);
		this.setMoveVectorInputs([this.moveRx, this.moveRy, this.moveRz], rot);
		const posBase = originPoint ?? pivot;
		this.setMoveVectorInputs([this.movePx, this.movePy, this.movePz], [posBase[0] + tr[0], posBase[1] + tr[1], posBase[2] + tr[2]]);
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
	}

	private moveBaseReady(): boolean {
		return this.workspace.tool === 'move' && !this.workspace.documents.isOpening
			&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			&& this.workspace.modelBuild.preparedSequence === this.workspace.modelBuild.buildSequence
			&& this.workspace.modelBuild.rolledBackFeatureId === this.moveEdit?.feature?.id;
	}

	private defaultMovePivot(edit: NonNullable<typeof this.moveEdit>): Point3 {
		if (edit.object === 'faces') {
			const lastFace = edit.faces.at(-1);
			const resolved = lastFace ? this.workspace.resolveFacePicks([lastFace])[0] : undefined;
			return (resolved ? this.workspace.view?.faceCenter(resolved) : undefined) ?? [0, 0, 0];
		}
		const lastBody = edit.bodies.at(-1);
		return (lastBody !== undefined ? this.workspace.view?.bodyCenter(lastBody) : undefined) ?? [0, 0, 0];
	}

	pickMoveBody(pick: BodyPick): void {
		const edit = this.moveEdit;
		if (!edit || !this.moveBaseReady() || edit.object !== 'bodies' || edit.pickSlot !== 'selection') return;
		const exists = edit.bodies.includes(pick.body);
		edit.bodies = exists ? edit.bodies.filter(id => id !== pick.body) : [...edit.bodies, pick.body];
		if (!edit.customPivot) {
			if (!exists) {
				edit.pivot = (pick.face !== undefined ? this.workspace.view?.faceCenter(pick) : undefined)
					?? this.workspace.view?.bodyCenter(pick.body) ?? [0, 0, 0];
			} else {
				edit.pivot = this.defaultMovePivot(edit);
			}
		}
		this.workspace.updateInspector();
	}

	pickMoveFace(target: BodyPick): void {
		const edit = this.moveEdit;
		if (!edit || !this.moveBaseReady() || edit.object !== 'faces' || edit.pickSlot !== 'selection' || target.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === target.body)?.faceKeys[target.face];
		if (!face) return;
		const pick: FacePick = { body: target.body, face };
		const exists = edit.faces.some(other => sameFacePick(other, pick));
		edit.faces = exists ? edit.faces.filter(other => !sameFacePick(other, pick)) : [...edit.faces, pick];
		if (!edit.customPivot) {
			if (!exists) {
				edit.pivot = this.workspace.view?.faceCenter(target) ?? [0, 0, 0];
			} else {
				edit.pivot = this.defaultMovePivot(edit);
			}
		}
		this.workspace.updateInspector();
	}

	private resolvePickedPoint = (reference: PointReference): Point3 | undefined =>
		this.workspace.constructionResolver().resolvePoint(reference)?.point.toArray();

	pickMovePoint(point: Point3, reference?: PointReference, movedPreview = false): void {
		const edit = this.moveEdit;
		if (!edit || !this.moveBaseReady() || edit.pickSlot === 'selection') return;
		const position = reference && this.resolvePickedPoint(reference);
		const anchor = reference && position ? { reference, position } : undefined;
		const source = position && (!movedPreview || edit.pickSlot === 'origin') ? position : point;
		const clean: Point3 = anchor ? source : [this.workspace.roundCoord(point[0]), this.workspace.roundCoord(point[1]), this.workspace.roundCoord(point[2])];
		if (edit.pickSlot === 'pivot') {
			const { pivot: curPivot, translation, rotation, valid } = this.readMoveTransform(edit);
			if (valid && edit.object === 'bodies' && hasMoveMotion(translation, rotation)) {
				// Map the clicked point back to the body's source frame and update translation so the moved body stays in place
				// while the gizmo lands exactly on the picked point.
				const rad = Math.PI / 180;
				const rotMat = new Matrix4().makeRotationFromEuler(new Euler(rotation[0] * rad, rotation[1] * rad, rotation[2] * rad, 'ZYX'));
				const invRot = rotMat.clone().transpose();
				const rel = new Vector3(
					clean[0] - curPivot[0] - translation[0],
					clean[1] - curPivot[1] - translation[1],
					clean[2] - curPivot[2] - translation[2],
				).applyMatrix4(invRot);
				const nextPivot: Point3 = [
					this.workspace.roundCoord(curPivot[0] + rel.x),
					this.workspace.roundCoord(curPivot[1] + rel.y),
					this.workspace.roundCoord(curPivot[2] + rel.z),
				];
				edit.pivot = nextPivot;
				if (edit.moveType !== 'rotate') {
					this.setMoveVectorInputs([this.moveDx, this.moveDy, this.moveDz], [
						clean[0] - nextPivot[0],
						clean[1] - nextPivot[1],
						clean[2] - nextPivot[2],
					]);
				}
			} else {
				edit.pivot = clean;
			}
			edit.customPivot = true;
			edit.pivotAnchor = anchor;
			edit.pickSlot = 'selection';
		} else if (edit.pickSlot === 'origin') {
			edit.originPoint = clean;
			edit.originAnchor = anchor;
			edit.pivot = clean;
			edit.pivotAnchor = anchor;
			edit.customPivot = true;
			if (edit.moveType === 'point_to_point') {
				if (edit.targetPoint) {
					this.setMoveVectorInputs([this.moveDx, this.moveDy, this.moveDz], [
						edit.targetPoint[0] - clean[0],
						edit.targetPoint[1] - clean[1],
						edit.targetPoint[2] - clean[2],
					]);
					edit.pickSlot = 'selection';
				} else {
					edit.pickSlot = 'target';
				}
			} else if (edit.moveType === 'point_to_position') {
				this.setMoveVectorInputs([this.movePx, this.movePy, this.movePz], clean);
				edit.pickSlot = 'selection';
			} else {
				edit.pickSlot = 'selection';
			}
		} else if (edit.pickSlot === 'target') {
			edit.targetPoint = clean;
			edit.targetAnchor = anchor;
			if (edit.originPoint) {
				this.setMoveVectorInputs([this.moveDx, this.moveDy, this.moveDz], [
					clean[0] - edit.originPoint[0],
					clean[1] - edit.originPoint[1],
					clean[2] - edit.originPoint[2],
				]);
			}
			edit.pickSlot = 'selection';
		}
		this.workspace.updateInspector();
	}

	private dispatchMovePreview(): void {
		if (!this.movePreviewWanted || this.movePreviewInFlight || this.movePreviewTimer !== undefined) return;
		const { request, step } = this.movePreviewWanted;
		this.movePreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'move-preview', request, steps: this.workspace.modelBuild.builtSteps, step });
	}

	private readMoveTransform(edit: NonNullable<typeof this.moveEdit>): {
		pivot: Point3;
		translation: [number, number, number];
		rotation: [number, number, number];
		valid: boolean;
	} {
		const type = edit.moveType;
		const pivot: Point3 = (type === 'point_to_point' || type === 'point_to_position') && edit.originPoint
			? edit.originPoint
			: edit.pivot;
		let translation: [number, number, number] = [0, 0, 0];
		let rotation: [number, number, number] = [0, 0, 0];
		let valid = true;
		if (type === 'point_to_position') {
			const px = this.workspace.fieldNumber(this.movePx), py = this.workspace.fieldNumber(this.movePy), pz = this.workspace.fieldNumber(this.movePz);
			if (!edit.originPoint || !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
				valid = false;
			} else {
				translation = [this.workspace.roundCoord(px - edit.originPoint[0]), this.workspace.roundCoord(py - edit.originPoint[1]), this.workspace.roundCoord(pz - edit.originPoint[2])];
			}
		} else if (type !== 'rotate') {
			const dx = this.workspace.fieldNumber(this.moveDx), dy = this.workspace.fieldNumber(this.moveDy), dz = this.workspace.fieldNumber(this.moveDz);
			if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) valid = false;
			else translation = [dx, dy, dz];
		}
		if (type === 'free' || type === 'rotate') {
			const rx = this.workspace.fieldNumber(this.moveRx), ry = this.workspace.fieldNumber(this.moveRy), rz = this.workspace.fieldNumber(this.moveRz);
			if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) valid = false;
			else rotation = [rx, ry, rz];
		}
		if (valid && (!validMoveVector(translation, 1e6) || !validMoveVector(rotation, 36_000))) valid = false;
		return { pivot, translation, rotation, valid };
	}

	syncMove(immediate = false): void {
		const edit = this.workspace.tool === 'move' && !this.workspace.documents.isOpening ? this.moveEdit : undefined;
		if (!edit && !this.moveEdit) return;
		if (!edit) {
			this.moveEdit = undefined;
			window.clearTimeout(this.movePreviewTimer);
			this.movePreviewTimer = undefined;
			this.movePreviewWanted = this.movePreviewReady = undefined;
			if (this.workspace.tool !== 'extrude' && this.workspace.tool !== 'surfaceExtrude' && this.workspace.tool !== 'contourFlange' && this.workspace.tool !== 'construct' && this.workspace.tool !== 'section' && this.workspace.tool !== 'emboss') this.workspace.view?.setTransformGizmo(undefined);
			if (this.workspace.tool !== 'scale') {
				if (!this.workspace.previewHold) this.workspace.view?.setMoveBodyPreview(undefined);
				this.workspace.view?.setMovePointOverlay();
			}
			this.workspace.view?.setFaceToolSelection('moveFace', []);
			if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('moveFace');
			return;
		}

		const ready = this.moveBaseReady();
		const { object, moveType } = edit;
		const createCopy = object === 'bodies' && this.moveCopy.checked;
		const bodyIds = new Set(this.workspace.modelBuild.bodies.map(b => b.id));
		const missingBodies = ready && object === 'bodies' && edit.bodies.some(id => !bodyIds.has(id));
		const missingFaces = ready && object === 'faces' && edit.faces.some(ref => !this.workspace.hasFace(ref));
		const hasSelection = object === 'bodies' ? edit.bodies.length > 0 : edit.faces.length > 0;
		const raw = this.readMoveTransform(edit);
		const transform = ready && moveReferenceTransform({ ...edit, ...raw }, this.resolvePickedPoint);
		const { pivot, translation } = transform || raw;
		const { rotation } = raw;
		const valid = raw.valid && Boolean(transform) && validMoveVector(translation, 1e6);
		const livePoint = (point: Point3 | undefined, anchor: PointAnchor | undefined) => {
			if (!point || !ready) return point;
			const delta = movePointDelta(anchor, this.resolvePickedPoint);
			return delta && addPointDelta(point, delta);
		};
		const origin = livePoint(edit.originPoint, edit.originAnchor);
		const target = livePoint(edit.targetPoint, edit.targetAnchor);
		const moving = hasMoveMotion(translation, rotation);
		const pointsReady = moveType === 'point_to_point'
			? Boolean(edit.originPoint && edit.targetPoint)
			: moveType === 'point_to_position'
				? Boolean(edit.originPoint)
				: true;

		// Update inspector row visibility
		this.movePivotRow.hidden = moveType === 'point_to_point' || moveType === 'point_to_position';
		this.moveOriginRow.hidden = moveType !== 'point_to_point' && moveType !== 'point_to_position';
		this.moveTargetRow.hidden = moveType !== 'point_to_point';
		this.moveCopyRow.hidden = object !== 'bodies';
		const showDistance = moveType === 'free' || moveType === 'translate' || moveType === 'point_to_point';
		const showPosition = moveType === 'point_to_position';
		const showAngle = moveType === 'free' || moveType === 'rotate';
		for (const row of Array.from(this.moveSettings.querySelectorAll<HTMLElement>('[data-move-field="distance"]'))) row.hidden = !showDistance;
		for (const row of Array.from(this.moveSettings.querySelectorAll<HTMLElement>('[data-move-field="position"]'))) row.hidden = !showPosition;
		for (const row of Array.from(this.moveSettings.querySelectorAll<HTMLElement>('[data-move-field="angle"]'))) row.hidden = !showAngle;

		// Selection & point button labels
		const selCount = object === 'bodies' ? edit.bodies.length : edit.faces.length;
		this.movePickSelection.textContent = selCount
			? `${selCount} ${object === 'bodies' ? (selCount === 1 ? 'body' : 'bodies') : (selCount === 1 ? 'face' : 'faces')}`
			: (object === 'bodies' ? 'Select bodies' : 'Select faces');
		this.movePickSelection.classList.toggle('empty', selCount === 0);
		this.movePickSelection.setAttribute('aria-pressed', String(edit.pickSlot === 'selection'));
		this.moveClearSelection.hidden = selCount === 0;

		this.movePickPivot.textContent = edit.customPivot ? this.formatPoint3(pivot) : (hasSelection ? `Auto (${this.formatPoint3(pivot)})` : 'Auto');
		this.movePickPivot.classList.toggle('empty', !edit.customPivot && !hasSelection);
		this.movePickPivot.setAttribute('aria-pressed', String(edit.pickSlot === 'pivot'));
		this.moveResetPivot.hidden = !edit.customPivot;

		this.movePickOrigin.textContent = origin ? this.formatPoint3(origin) : edit.originAnchor ? 'Point unavailable' : 'Select point';
		this.movePickOrigin.classList.toggle('empty', !edit.originPoint);
		this.movePickOrigin.setAttribute('aria-pressed', String(edit.pickSlot === 'origin'));
		this.moveClearOrigin.hidden = !edit.originPoint;

		this.movePickTarget.textContent = target ? this.formatPoint3(target) : edit.targetAnchor ? 'Point unavailable' : 'Select point';
		this.movePickTarget.classList.toggle('empty', !edit.targetPoint);
		this.movePickTarget.setAttribute('aria-pressed', String(edit.pickSlot === 'target'));
		this.moveClearTarget.hidden = !edit.targetPoint;

		// Viewport face highlights & previews
		if (object === 'faces') {
			this.workspace.view?.setMoveBodyPreview(undefined);
			this.workspace.view?.setFaceToolSelection('moveFace', this.workspace.resolveFacePicks(edit.faces));
			const canPreviewFace = ready && !missingFaces && hasSelection && valid && moving && pointsReady;
			const key = canPreviewFace ? JSON.stringify([this.workspace.modelBuild.revision, edit.faces, pivot, translation, rotation]) : undefined;
			if (key !== this.movePreviewWanted?.key) {
				window.clearTimeout(this.movePreviewTimer);
				this.movePreviewTimer = undefined;
				this.movePreviewWanted = this.movePreviewReady = undefined;
				if (!key) {
					if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('moveFace');
				} else {
					const step: MoveStep = {
						kind: 'move',
						id: edit.feature?.id ?? this.workspace.newId(),
						object: 'faces',
						bodies: [],
						faces: edit.faces.map(pick => ({ body: pick.body, face: { ...pick.face } })),
						pivot: [...pivot],
						translation: [...translation],
						rotation: [...rotation],
						createCopy: false,
					};
					this.movePreviewWanted = { request: this.workspace.nextRequest(), key, step };
					if (immediate) this.dispatchMovePreview();
					else this.movePreviewTimer = window.setTimeout(() => {
						this.movePreviewTimer = undefined;
						this.dispatchMovePreview();
					}, 70);
					this.workspace.show('Updating move preview…');
				}
			} else if (immediate && this.movePreviewTimer !== undefined) {
				window.clearTimeout(this.movePreviewTimer);
				this.movePreviewTimer = undefined;
				this.dispatchMovePreview();
			}
		} else {
			window.clearTimeout(this.movePreviewTimer);
			this.movePreviewTimer = undefined;
			this.movePreviewWanted = this.movePreviewReady = undefined;
			this.workspace.view?.setFaceToolSelection('moveFace', []);
			if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('moveFace');
			if (ready && !missingBodies && hasSelection && valid && (moving || createCopy)) {
				this.workspace.view?.setMoveBodyPreview({
					bodies: edit.bodies,
					pivot,
					translation,
					rotation,
					createCopy,
				});
			} else {
				this.workspace.view?.setMoveBodyPreview(undefined);
			}
		}

		// Point-to-point / point-to-position overlay
		if (moveType === 'point_to_point') {
			this.workspace.view?.setMovePointOverlay(origin, target);
		} else if (moveType === 'point_to_position' && origin) {
			this.workspace.view?.setMovePointOverlay(origin, moving ? addPointDelta(origin, translation) : undefined);
		} else {
			this.workspace.view?.setMovePointOverlay();
		}

		// Universal Translate + Rotate Gizmo
		const showGizmo = ready && hasSelection && !missingBodies && !missingFaces
			&& edit.pickSlot === 'selection'
			&& moveType !== 'point_to_point'
			&& (moveType !== 'point_to_position' || Boolean(edit.originPoint));
		if (showGizmo) {
			const gizmoOrigin: Point3 = [
				pivot[0] + translation[0],
				pivot[1] + translation[1],
				pivot[2] + translation[2],
			];
			const gizmoState: TransformGizmoState = {
				origin: gizmoOrigin,
				translation,
				rotation,
				translateAxes: moveType === 'rotate' ? [] : ['x', 'y', 'z'],
				translatePlanes: moveType === 'rotate' ? [] : ['xy', 'yz', 'xz'],
				rotateAxes: moveType === 'free' || moveType === 'rotate' ? ['x', 'y', 'z'] : [],
			};
			this.workspace.view?.setTransformGizmo(gizmoState);
		} else {
			this.workspace.view?.setTransformGizmo(undefined);
		}

		// Status hint & primary action button
		const canSubmit = object === 'bodies'
			? ready && !missingBodies && hasSelection && valid && pointsReady && (moving || createCopy)
			: Boolean(this.movePreviewReady);
		setBlocked(this.moveButton, canSubmit ? undefined
			: !ready ? waitFor.model
			: missingFaces ? this.missingMoveFace
			: missingBodies ? 'A selected body is unavailable. Select bodies again.'
			: !hasSelection ? `Select ${object} to move.`
			: moveType.startsWith('point') && !edit.originPoint ? 'Select an origin point.'
			: moveType === 'point_to_point' && !edit.targetPoint ? 'Select a target point.'
			: !transform ? 'A selected point is unavailable. Select it again.'
			: !valid ? 'Enter finite move distances and angles.'
			: !moving ? 'Drag an arrow or a ring, or enter a distance or an angle.'
			: this.movePreviewWanted?.failure ?? waitFor.preview);

		if (missingFaces) this.workspace.show(this.missingMoveFace, true);
		else if (missingBodies) this.workspace.show('A selected body is unavailable.', true);
		else if (ready && edit.pickSlot === 'pivot') this.workspace.show('Click any vertex, midpoint, face center, sketch or construction point to set the pivot.');
		else if (ready && edit.pickSlot === 'origin') this.workspace.show('Select the origin point.');
		else if (ready && edit.pickSlot === 'target') this.workspace.show('Select the target point.');
		else if (ready && !hasSelection) this.workspace.show(object === 'bodies' ? 'Select bodies in 3D or the tree to move.' : 'Select faces in 3D to move.');
		else if (ready && moveType === 'point_to_point' && !edit.originPoint) this.workspace.show('Select an origin point.');
		else if (ready && moveType === 'point_to_point' && !edit.targetPoint) this.workspace.show('Select a target point.');
		else if (ready && moveType === 'point_to_position' && !edit.originPoint) this.workspace.show('Select an origin point.');
		else if (ready && !transform) this.workspace.show('A selected point is unavailable. Select it again.', true);
		else if (ready && !valid) this.workspace.show('Enter finite move distances and angles.', true);
		else if (ready && object === 'bodies' && canSubmit) this.workspace.show('Select OK to keep the preview.');
	}

	receiveMovePreview(data: Extract<ModelResult, { type: 'move-preview' }>): void {
		this.movePreviewInFlight = false;
		if (this.movePreviewWanted?.request !== data.request || this.workspace.tool !== 'move' || this.workspace.documents.isOpening) {
			this.dispatchMovePreview();
			return;
		}
		const { step } = this.movePreviewWanted;
		this.movePreviewWanted.failure = data.failure;
		this.movePreviewReady = data.bodies?.length ? step : undefined;
		this.workspace.view?.setFaceToolPreview('moveFace', data.bodies ?? []);
		this.syncMove();
		if (data.failure) this.workspace.show(data.failure, true);
		else if (this.movePreviewReady) this.workspace.show('Select OK to keep the preview.');
	}

	applyMove(): void {
		const edit = this.moveEdit;
		if (this.workspace.tool !== 'move' || this.workspace.documents.isOpening || !edit || this.moveButton.disabled) return;
		const { pivot, translation, rotation, valid } = this.readMoveTransform(edit);
		if (!valid) return;
		const previous = edit.feature;
		const createCopy = edit.object === 'bodies' && this.moveCopy.checked;
		const step = withCopyNames<MoveStep>({
			kind: 'move',
			id: previous?.id ?? this.workspace.newId(),
			object: edit.object,
			bodies: edit.object === 'bodies' ? [...edit.bodies] : [],
			faces: edit.object === 'faces' ? edit.faces.map(pick => ({ body: pick.body, face: { ...pick.face } })) : [],
			pivot: [...pivot],
			translation: [...translation],
			rotation: [...rotation],
			createCopy,
		}, previous);
		const updated: MoveFeature & { expressions?: Expressions } = {
			...step,
			moveType: edit.moveType,
			...(edit.originPoint ? { originPoint: [...edit.originPoint] as Point3 } : {}),
			...(edit.targetPoint ? { targetPoint: [...edit.targetPoint] as Point3 } : {}),
			...(edit.pivotAnchor ? { pivotAnchor: edit.pivotAnchor } : {}),
			...(edit.originAnchor ? { originAnchor: edit.originAnchor } : {}),
			...(edit.targetAnchor ? { targetAnchor: edit.targetAnchor } : {}),
			name: previous?.name,
			suppressed: previous?.suppressed,
		};
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(previous) !== JSON.stringify(updated);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) {
			this.workspace.holdToolPreview(edit.object === 'faces' ? 'faceTool' : 'moveBody');
		}
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}
}
