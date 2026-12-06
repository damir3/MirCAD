import { scaleStep } from './modelInputs';
import type { PointReference } from './construction';
import { controlExpression } from './featureParameters';
import { type Expressions } from './parameters';
import type { Point3, ScaleStep, ScaleType } from './modelProtocol';
import { isIdentityScale, resolvedScaleFactors, validScaleFactor, validScaleFactors } from './modelProtocol';
import type { Feature, ScaleFeature } from './project';
import { button, element, input } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'constructionResolver' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'newId' | 'number' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'restoreFeatureExpressions' | 'roundCoord'
	| 'saveFeatureExpressions' | 'sceneSelection' | 'selectedBodyIds' | 'selectedEdges' | 'selectedFeatureId'
	| 'show' | 'sketchSession' | 'tool' | 'updateInspector' | 'view'
>;

type ScalePickSlot = 'bodies' | 'point';

export class ScaleController {
	readonly scaleTool = button('scale-tool');
	readonly scaleSettings = element<HTMLFormElement>('scale-settings');
	private readonly scalePickObjects = button('scale-pick-objects');
	private readonly scaleClearObjects = button('scale-clear-objects');
	private readonly scalePickPoint = button('scale-pick-point');
	private readonly scaleClearPoint = button('scale-clear-point');
	private readonly scaleTypeButtons: HTMLButtonElement[];
	private readonly scaleFactorRow = element('scale-factor-row');
	private readonly scaleXRow = element('scale-x-row');
	private readonly scaleYRow = element('scale-y-row');
	private readonly scaleZRow = element('scale-z-row');
	private readonly scaleFactorInput = input('scale-factor');
	private readonly scaleXInput = input('scale-x');
	private readonly scaleYInput = input('scale-y');
	private readonly scaleZInput = input('scale-z');
	readonly scaleButton = button('scale');

	scaleEdit: {
		feature?: ScaleFeature;
		bodies: number[];
		point?: Point3;
		pointReference?: PointReference;
		scaleType: ScaleType;
		pickSlot: ScalePickSlot;
	} | undefined;

	constructor(private readonly workspace: Workspace) {
		this.scaleTypeButtons = Array.from(this.scaleSettings.querySelectorAll<HTMLButtonElement>('[data-scale-type]'));
		this.scaleTool.onclick = () => this.beginScale();
		button('cancel-scale').onclick = () => this.cancelScale();
		this.scalePickObjects.onclick = () => {
			if (!this.scaleEdit) return;
			this.scaleEdit.pickSlot = 'bodies';
			this.workspace.updateInspector(false);
		};
		this.scaleClearObjects.onclick = () => {
			if (!this.scaleEdit) return;
			this.scaleEdit.bodies = [];
			this.scaleEdit.pickSlot = 'bodies';
			this.workspace.updateInspector(false);
		};
		this.scalePickPoint.onclick = () => {
			if (!this.scaleEdit) return;
			this.scaleEdit.pickSlot = this.scaleEdit.pickSlot === 'point' ? 'bodies' : 'point';
			this.workspace.updateInspector(false);
		};
		this.scaleClearPoint.onclick = () => {
			if (!this.scaleEdit) return;
			this.scaleEdit.point = undefined;
			this.scaleEdit.pointReference = undefined;
			this.scaleEdit.pickSlot = 'bodies';
			this.workspace.updateInspector(false);
		};
		for (const control of this.scaleTypeButtons) {
			control.onclick = () => {
				const type = control.dataset.scaleType as ScaleType | undefined;
				if (type) this.setScaleType(type);
			};
		}
		this.scaleSettings.oninput = () => this.syncScale();
		this.scaleSettings.onsubmit = event => {
			event.preventDefault();
			this.applyScale();
		};
	}

	private formatPoint3(p: Point3): string {
		return `${this.workspace.number.format(p[0])}, ${this.workspace.number.format(p[1])}, ${this.workspace.number.format(p[2])}`;
	}

	beginScale(feature?: ScaleFeature): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening
			|| (this.workspace.tool === 'scale' && this.scaleEdit?.feature === feature)) return;
		if (!feature && (!this.workspace.modelBuild.bodies.length
			|| this.workspace.modelBuild.solidRevision !== this.workspace.modelBuild.revision)) return;
		const preselected = feature ? [] : this.workspace.selectedBodyIds();
		const scaleType: ScaleType = feature?.scaleType ?? 'uniform';
		this.scaleEdit = {
			feature,
			bodies: feature ? [...feature.bodies] : preselected,
			point: feature?.point ? [...feature.point] : undefined,
			pointReference: feature?.pointReference,
			scaleType,
			pickSlot: !feature && preselected.length > 0 ? 'point' : 'bodies',
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'scale';
		this.scaleSettings.reset();
		this.scaleFactorInput.value = String(feature?.scaleFactor ?? 1);
		this.scaleXInput.value = String(feature?.xScale ?? 1);
		this.scaleYInput.value = String(feature?.yScale ?? 1);
		this.scaleZInput.value = String(feature?.zScale ?? 1);
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
	}

	cancelScale(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	cancelPickOrScale(): void {
		if (this.scaleEdit && this.scaleEdit.pickSlot === 'point') {
			this.scaleEdit.pickSlot = 'bodies';
			this.workspace.updateInspector(false);
		} else {
			this.cancelScale();
		}
	}

	private defaultPoint(bodies: readonly number[]): Point3 | undefined {
		const first = bodies[0];
		return first !== undefined ? this.workspace.view?.bodyBottomCenter(first) : undefined;
	}

	setScaleType(type: ScaleType): void {
		const edit = this.scaleEdit;
		if (!edit || edit.scaleType === type) return;
		if (type === 'per_axis') {
			const factor = this.workspace.fieldNumber(this.scaleFactorInput);
			const x = this.workspace.fieldNumber(this.scaleXInput);
			const y = this.workspace.fieldNumber(this.scaleYInput);
			const z = this.workspace.fieldNumber(this.scaleZInput);
			if (validScaleFactor(factor) && Math.abs(factor - 1) >= 1e-9
				&& !controlExpression(this.scaleXInput) && !controlExpression(this.scaleYInput) && !controlExpression(this.scaleZInput)
				&& Math.abs(x - 1) < 1e-9 && Math.abs(y - 1) < 1e-9 && Math.abs(z - 1) < 1e-9) {
				const raw = this.scaleFactorInput.value;
				this.scaleXInput.value = raw;
				this.scaleYInput.value = raw;
				this.scaleZInput.value = raw;
			}
		}
		edit.scaleType = type;
		this.syncScale();
		this.workspace.featureValueControls.refresh();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'scale' || this.workspace.documents.isOpening) return false;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.scaleEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.scaleEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	pickScaleBody(id: number): void {
		const edit = this.scaleEdit;
		if (!edit || !this.baseReady() || !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = edit.bodies.includes(id)
			? edit.bodies.filter(body => body !== id)
			: [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickScalePoint(point: Point3, reference?: PointReference): void {
		const edit = this.scaleEdit;
		if (!edit || !this.baseReady()) return;
		edit.pointReference = reference;
		edit.point = [
			this.workspace.roundCoord(point[0]),
			this.workspace.roundCoord(point[1]),
			this.workspace.roundCoord(point[2]),
		];
		edit.pickSlot = 'bodies';
		this.workspace.updateInspector(false);
	}

	private scalePoint(edit: NonNullable<typeof this.scaleEdit>): Point3 | undefined {
		return edit.pointReference
			? this.workspace.constructionResolver().resolvePoint(edit.pointReference)?.point.toArray()
			: edit.point ?? this.defaultPoint(edit.bodies);
	}

	private readScaleValues(edit: NonNullable<typeof this.scaleEdit>): {
		scaleFactor: number;
		xScale: number;
		yScale: number;
		zScale: number;
		factors: Point3;
		valid: boolean;
		hasExpression: boolean;
	} {
		const scaleFactor = this.workspace.fieldNumber(this.scaleFactorInput);
		const xScale = this.workspace.fieldNumber(this.scaleXInput);
		const yScale = this.workspace.fieldNumber(this.scaleYInput);
		const zScale = this.workspace.fieldNumber(this.scaleZInput);
		const factors = resolvedScaleFactors({ scaleType: edit.scaleType, scaleFactor, xScale, yScale, zScale });
		const valid = validScaleFactors(factors);
		const hasExpression = edit.scaleType === 'per_axis'
			? Boolean(controlExpression(this.scaleXInput) || controlExpression(this.scaleYInput) || controlExpression(this.scaleZInput))
			: Boolean(controlExpression(this.scaleFactorInput));
		return { scaleFactor, xScale, yScale, zScale, factors, valid, hasExpression };
	}

	syncScale(): void {
		const edit = this.workspace.tool === 'scale' && !this.workspace.documents.isOpening ? this.scaleEdit : undefined;
		if (!edit && !this.scaleEdit) return;
		if (!edit) {
			this.scaleEdit = undefined;
			if (this.workspace.tool !== 'move') {
				if (!this.workspace.previewHold) this.workspace.view?.setMoveBodyPreview(undefined);
				this.workspace.view?.setMovePointOverlay();
			}
			return;
		}

		const ready = this.baseReady();
		const available = new Set(this.workspace.modelBuild.bodies.map(body => body.id));
		const missingBody = ready && edit.bodies.some(id => !available.has(id));
		const { factors, valid, hasExpression } = this.readScaleValues(edit);
		const identity = valid && isIdentityScale(factors);
		const isPerAxis = edit.scaleType === 'per_axis';

		for (const control of this.scaleTypeButtons) {
			const active = control.dataset.scaleType === edit.scaleType;
			control.classList.toggle('active', active);
			control.setAttribute('aria-pressed', String(active));
		}
		this.scaleFactorRow.hidden = isPerAxis;
		this.scaleXRow.hidden = !isPerAxis;
		this.scaleYRow.hidden = !isPerAxis;
		this.scaleZRow.hidden = !isPerAxis;

		this.scalePickObjects.textContent = edit.bodies.length === 1
			? this.workspace.bodyName(edit.bodies[0])
			: edit.bodies.length > 1 ? `${edit.bodies.length} selected` : 'Select bodies';
		this.scalePickObjects.title = edit.bodies.map(id => this.workspace.bodyName(id)).join(', ');
		this.scalePickObjects.classList.toggle('empty', !edit.bodies.length);
		this.scalePickObjects.setAttribute('aria-pressed', String(edit.pickSlot === 'bodies'));
		this.scaleClearObjects.hidden = !edit.bodies.length;

		const hasSelection = edit.bodies.length > 0;
		const resolvedPoint = ready ? this.scalePoint(edit) : undefined;
		const explicitPoint = Boolean(edit.pointReference || edit.point);
		const missingPoint = ready && explicitPoint && !resolvedPoint;

		this.scalePickPoint.textContent = resolvedPoint
			? explicitPoint ? this.formatPoint3(resolvedPoint) : `Auto (${this.formatPoint3(resolvedPoint)})`
			: missingPoint ? 'Point unavailable' : explicitPoint ? 'Loading point…' : 'Auto';
		this.scalePickPoint.classList.toggle('empty', !resolvedPoint);
		this.scalePickPoint.setAttribute('aria-pressed', String(edit.pickSlot === 'point'));
		this.scaleClearPoint.hidden = !explicitPoint;

		if (ready && !missingBody && hasSelection && resolvedPoint && valid && !identity) {
			this.workspace.view?.setMoveBodyPreview({
				bodies: edit.bodies,
				pivot: resolvedPoint,
				scale: factors,
			});
		} else if (!this.workspace.previewHold) {
			this.workspace.view?.setMoveBodyPreview(undefined);
		}
		this.workspace.view?.setMovePointOverlay(resolvedPoint);

		const canSubmit = ready && !missingBody && !missingPoint && hasSelection && valid && (!identity || hasExpression);
		this.scaleButton.disabled = !canSubmit;
		this.scaleButton.textContent = edit.feature ? 'Update' : 'Scale';

		if (missingBody) this.workspace.show('A selected body is unavailable. Select bodies again.', true);
		else if (missingPoint && edit.pickSlot !== 'point') this.workspace.show('The selected point is unavailable. Select a point again.', true);
		else if (ready && !valid) this.workspace.show('Enter positive finite scale factors.', true);
		else if (ready && edit.pickSlot === 'point') this.workspace.show('Click any vertex, midpoint, face center, sketch point, construction point, or origin.');
		else if (ready && !hasSelection) this.workspace.show('Select bodies to scale in the viewport or tree.');
		else if (ready && identity && !hasExpression) this.workspace.show('Enter a scale factor different from 1.');
		else if (ready && canSubmit) this.workspace.show('Apply Scale to keep the preview.');
	}

	applyScale(): void {
		const edit = this.scaleEdit;
		if (this.workspace.tool !== 'scale' || this.workspace.documents.isOpening || !edit || this.scaleButton.disabled) return;
		const { scaleFactor, xScale, yScale, zScale, valid } = this.readScaleValues(edit);
		if (!valid) return;
		const previous = edit.feature;
		const safeFactor = validScaleFactor(scaleFactor) ? scaleFactor : 1;
		const safeX = validScaleFactor(xScale) ? xScale : 1;
		const safeY = validScaleFactor(yScale) ? yScale : 1;
		const safeZ = validScaleFactor(zScale) ? zScale : 1;
		const point = (edit.pointReference || edit.point) ? this.scalePoint(edit) : undefined;
		const step: ScaleStep = {
			kind: 'scale',
			id: previous?.id ?? this.workspace.newId(),
			bodies: [...edit.bodies],
			...(point ? { point } : {}),
			scaleType: edit.scaleType,
			scaleFactor: edit.scaleType === 'uniform' ? scaleFactor : safeFactor,
			xScale: edit.scaleType === 'per_axis' ? xScale : safeX,
			yScale: edit.scaleType === 'per_axis' ? yScale : safeY,
			zScale: edit.scaleType === 'per_axis' ? zScale : safeZ,
		};
		const updated: ScaleFeature & { expressions?: Expressions } = {
			...step,
			...(edit.pointReference ? { pointReference: edit.pointReference } : {}),
			name: previous?.name,
			suppressed: previous?.suppressed,
		};
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous
			|| JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
			|| JSON.stringify(previous.pointReference) !== JSON.stringify(updated.pointReference)
			|| JSON.stringify(scaleStep(previous)) !== JSON.stringify(step);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('moveBody');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}
}
