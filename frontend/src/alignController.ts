import { Matrix4, Quaternion, Vector3 } from 'three';
import { alignMatrix, alignSnapFrame, alignSnapLabel, maxAlignAngle, maxAlignOffset, type AlignFrameSources, type AlignSide, type AlignSnap, type Alignment } from './align';
import { snapOnBodies, type AlignCandidate } from './alignSnapPicker';
import type { Frame, Vec3 } from './assembly';
import { setBlocked, waitFor } from './blocked';
import { button, element, input } from './dom';
import { controlExpression } from './featureParameters';
import type { FrameMarker } from './frameMarkers';
import type { Expressions } from './parameters';
import { withCopyNames, type AlignFeature, type Feature } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'constructionResolver' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'newId' | 'previewHold' | 'profileRequestSeq' | 'profileSelection'
	| 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedBodyIds' | 'selectedEdges' | 'selectedFeatureId'
	| 'show' | 'sketchSession' | 'tool' | 'updateInspector' | 'view'
>;

export type AlignPickSlot = 'bodies' | 'from' | 'to';

/** How long the bodies take to glide onto their place once both snaps are picked. */
const settleMilliseconds = 200;

/** The motion part way from standing still to `matrix`: the From frame's origin goes straight, turning as it goes. */
export function partialAlign(matrix: Matrix4, from: Frame, t: number): Matrix4 {
	if (t >= 1) return matrix.clone();
	const origin = new Vector3(...from.origin);
	const rotation = new Quaternion().setFromRotationMatrix(matrix);
	const turned = new Quaternion().slerp(rotation, t);
	const target = origin.clone().applyMatrix4(matrix);
	const at = origin.clone().lerp(target, t);
	return new Matrix4().makeTranslation(at.x, at.y, at.z)
		.multiply(new Matrix4().makeRotationFromQuaternion(turned))
		.multiply(new Matrix4().makeTranslation(-origin.x, -origin.y, -origin.z));
}

/** An angle stepped by a quarter turn, kept within a half turn either way. */
export function quarterTurn(angle: number, direction: 1 | -1): number {
	let next = (Number.isFinite(angle) ? angle : 0) + direction * 90;
	next = ((next % 360) + 360) % 360;
	return next > 180 ? next - 360 : next;
}

export class AlignController {
	readonly alignTool = button('align-tool');
	readonly alignSettings = element<HTMLFormElement>('align-settings');
	private readonly pickObjects = button('align-pick-objects');
	private readonly clearObjects = button('align-clear-objects');
	private readonly pickFrom = button('align-pick-from');
	private readonly clearFrom = button('align-clear-from');
	private readonly pickTo = button('align-pick-to');
	private readonly clearTo = button('align-clear-to');
	private readonly flipInput = input('align-flip');
	private readonly angleInput = input('align-angle');
	private readonly offsetInputs = [input('align-ox'), input('align-oy'), input('align-oz')] as const;
	private readonly copyInput = input('align-copy');
	readonly alignButton = button('align');

	alignEdit: {
		feature?: AlignFeature;
		bodies: number[];
		from?: AlignSide;
		to?: AlignSide;
		pickSlot?: AlignPickSlot;
	} | undefined;

	private settle: { started: number; frame: number } | undefined;

	constructor(private readonly workspace: Workspace) {
		this.alignTool.onclick = () => this.beginAlign();
		button('cancel-align').onclick = () => this.cancelAlign();
		const slot = (next: AlignPickSlot) => () => {
			const edit = this.alignEdit;
			if (!edit) return;
			edit.pickSlot = edit.pickSlot === next ? this.restingSlot(edit) : next;
			this.workspace.updateInspector(false);
		};
		this.pickObjects.onclick = slot('bodies');
		this.pickFrom.onclick = slot('from');
		this.pickTo.onclick = slot('to');
		this.clearObjects.onclick = () => this.clear(edit => { edit.bodies = []; return 'bodies'; });
		this.clearFrom.onclick = () => this.clear(edit => { edit.from = undefined; return 'from'; });
		this.clearTo.onclick = () => this.clear(edit => { edit.to = undefined; return 'to'; });
		button('align-turn-left').onclick = () => this.turn(-1);
		button('align-turn-right').onclick = () => this.turn(1);
		this.alignSettings.oninput = () => this.syncAlign();
		this.alignSettings.onsubmit = event => {
			event.preventDefault();
			this.applyAlign();
		};
	}

	private clear(change: (edit: NonNullable<typeof this.alignEdit>) => AlignPickSlot): void {
		const edit = this.alignEdit;
		if (!edit) return;
		edit.pickSlot = change(edit);
		this.workspace.updateInspector(false);
	}

	/** The slot to pick in when none is chosen: the first snap still missing. */
	private restingSlot(edit: NonNullable<typeof this.alignEdit>): AlignPickSlot | undefined {
		return !edit.from ? 'from' : !edit.to ? 'to' : undefined;
	}

	private turn(direction: 1 | -1): void {
		if (!this.alignEdit) return;
		this.angleInput.value = String(quarterTurn(this.workspace.fieldNumber(this.angleInput), direction));
		this.workspace.featureValueControls.refresh();
		this.syncAlign();
	}

	beginAlign(feature?: AlignFeature): void {
		if (!this.workspace.modelTools.canOpen('align', Boolean(feature))
			|| (this.workspace.tool === 'align' && this.alignEdit?.feature === feature)) return;
		const bodies = feature ? [...feature.bodies] : this.workspace.selectedBodyIds(true);
		this.alignEdit = { feature, bodies, from: feature?.from, to: feature?.to, pickSlot: feature ? undefined : 'from' };
		this.stopSettle();
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'align';
		this.alignSettings.reset();
		this.flipInput.checked = Boolean(feature?.flip);
		this.angleInput.value = String(feature?.angle ?? 0);
		this.offsetInputs.forEach((field, index) => { field.value = String(feature?.offset[index] ?? 0); });
		this.copyInput.checked = feature?.createCopy ?? false;
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
	}

	cancelAlign(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) this.workspace.show('Part built.');
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'align' || this.workspace.documents.isOpening) return false;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.alignEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.alignEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	/** Where Align finds the geometry its snaps stand on, as the model is shown now. */
	private sources(): AlignFrameSources {
		const shown = this.workspace.view?.alignSources();
		return {
			...shown,
			construction: id => this.workspace.constructionResolver().item(id)?.geometry,
			mesh: id => this.workspace.documents.project.references?.find(entry => entry.id === id),
		};
	}

	/** A side's frame on the model as shown: before the feature while it is edited. */
	private frameOf(side: AlignSide | undefined): Frame | undefined {
		return side && alignSnapFrame(side.snap, this.sources());
	}

	pickBody(id: number): void {
		const edit = this.alignEdit;
		if (!edit || !this.baseReady() || !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = edit.bodies.includes(id) ? edit.bodies.filter(body => body !== id) : [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickSnap(candidate: AlignCandidate): void {
		const edit = this.alignEdit;
		if (!edit || !this.baseReady() || (edit.pickSlot !== 'from' && edit.pickSlot !== 'to')) return;
		const side: AlignSide = { snap: candidate.snap, frame: candidate.frame };
		if (edit.pickSlot === 'from') {
			edit.from = side;
			if (!edit.bodies.length && candidate.snap.kind === 'point') edit.bodies = [candidate.snap.reference.body];
		} else {
			if (snapOnBodies(candidate.snap, edit.bodies)) {
				this.workspace.show('Pick a target that does not move with the bodies.', true);
				return;
			}
			edit.to = side;
		}
		edit.pickSlot = this.restingSlot(edit);
		if (edit.from && edit.to) this.startSettle();
		this.workspace.updateInspector(false);
	}

	private startSettle(): void {
		this.stopSettle();
		const tick = () => {
			if (!this.settle) return;
			this.settle.frame = requestAnimationFrame(tick);
			this.syncAlign();
		};
		this.settle = { started: performance.now(), frame: requestAnimationFrame(tick) };
	}

	private stopSettle(): void {
		if (this.settle) cancelAnimationFrame(this.settle.frame);
		this.settle = undefined;
	}

	private readAlignment(): { alignment: Alignment; valid: boolean; hasExpression: boolean } {
		const angle = this.workspace.fieldNumber(this.angleInput);
		const offset = this.offsetInputs.map(field => this.workspace.fieldNumber(field)) as Vec3;
		const valid = Number.isFinite(angle) && Math.abs(angle) <= maxAlignAngle
			&& offset.every(value => Number.isFinite(value) && Math.abs(value) <= maxAlignOffset);
		const hasExpression = [this.angleInput, ...this.offsetInputs].some(field => Boolean(controlExpression(field)));
		return { alignment: { offset, angle, ...this.flipInput.checked ? { flip: true } : {} }, valid, hasExpression };
	}

	private snapLabel(snap: AlignSnap): string {
		const label = alignSnapLabel(snap, {
			construction: id => this.workspace.documents.project.construction.find(item => item.id === id)?.name,
			sketch: id => this.workspace.documents.project.sketches.find(sketch => sketch.id === id)?.name,
		});
		return snap.kind === 'point' ? `${label} · ${this.workspace.bodyName(snap.reference.body)}` : label;
	}

	private syncPicker(control: HTMLButtonElement, clear: HTMLButtonElement, text: string, empty: boolean, active: boolean): void {
		control.textContent = text;
		control.title = text;
		control.classList.toggle('empty', empty);
		control.setAttribute('aria-pressed', String(active));
		clear.hidden = empty;
	}

	syncAlign(): void {
		const edit = this.workspace.tool === 'align' && !this.workspace.documents.isOpening ? this.alignEdit : undefined;
		if (!edit && !this.alignEdit) return;
		const view = this.workspace.view;
		if (!edit) {
			this.alignEdit = undefined;
			this.stopSettle();
			if (this.workspace.tool !== 'move' && this.workspace.tool !== 'scale') {
				if (!this.workspace.previewHold) view?.setMoveBodyPreview(undefined);
				view?.setMovePointOverlay();
			}
			view?.setAlignState(undefined);
			return;
		}

		const ready = this.baseReady();
		const available = new Set(this.workspace.modelBuild.bodies.map(body => body.id));
		const missingBody = ready && edit.bodies.some(id => !available.has(id));
		const from = ready ? this.frameOf(edit.from) : undefined;
		const to = ready ? this.frameOf(edit.to) : undefined;
		const lostFrom = ready && Boolean(edit.from) && !from;
		const lostTo = ready && Boolean(edit.to) && !to;
		const toMoves = Boolean(edit.to && snapOnBodies(edit.to.snap, edit.bodies));
		const { alignment, valid, hasExpression } = this.readAlignment();

		this.syncPicker(this.pickObjects, this.clearObjects, edit.bodies.length === 1
			? this.workspace.bodyName(edit.bodies[0])
			: edit.bodies.length > 1 ? `${edit.bodies.length} selected` : 'Select bodies', !edit.bodies.length, edit.pickSlot === 'bodies');
		this.pickObjects.title = edit.bodies.map(id => this.workspace.bodyName(id)).join(', ');
		this.syncPicker(this.pickFrom, this.clearFrom, edit.from ? (lostFrom ? 'Unavailable' : this.snapLabel(edit.from.snap)) : 'Select snap',
			!edit.from, edit.pickSlot === 'from');
		this.syncPicker(this.pickTo, this.clearTo, edit.to ? (lostTo ? 'Unavailable' : this.snapLabel(edit.to.snap)) : 'Select snap',
			!edit.to, edit.pickSlot === 'to');

		const picking = edit.pickSlot === 'from' || edit.pickSlot === 'to';
		const markers: FrameMarker[] = [
			...(from ? [{ frame: from, tone: 'picked' as const }] : []),
			...(to ? [{ frame: to, tone: 'picked' as const }] : []),
		];
		view?.setAlignState(ready && picking ? {
			exclude: new Set(edit.pickSlot === 'to' ? edit.bodies : []), sources: this.sources(),
		} : undefined, markers);
		view?.setMovePointOverlay(from?.origin, to?.origin);

		const target = from && to && valid && edit.bodies.length && !missingBody && !toMoves ? alignMatrix(from, to, alignment) : undefined;
		const elapsed = this.settle ? (performance.now() - this.settle.started) / settleMilliseconds : 1;
		if (elapsed >= 1) this.stopSettle();
		if (target && edit.pickSlot !== 'from') {
			const t = Math.min(1, elapsed);
			const eased = t * t * (3 - 2 * t);
			view?.setMoveBodyPreview({ bodies: edit.bodies, matrix: partialAlign(target, from!, eased), createCopy: this.copyInput.checked });
		} else if (!this.workspace.previewHold) {
			view?.setMoveBodyPreview(undefined);
		}

		const canSubmit = ready && Boolean(target) && !lostFrom && !lostTo;
		setBlocked(this.alignButton, canSubmit ? undefined
			: !ready ? waitFor.model
			: missingBody ? 'A selected body is unavailable. Select bodies again.'
			: lostFrom ? 'The Align From geometry is unavailable. Select it again.'
			: lostTo ? 'The Align To geometry is unavailable. Select it again.'
			: !edit.bodies.length ? 'Select bodies to align.'
			: !edit.from ? 'Select the snap to align from.'
			: !edit.to ? 'Select the snap to align to.'
			: toMoves ? 'The To snap is on a body being aligned. Pick a target that does not move.'
			: 'Enter a valid angle and offsets.');
		if (this.settle) return;
		if (!ready) return;
		if (missingBody) this.workspace.show('A selected body is unavailable. Select bodies again.', true);
		else if (lostFrom && edit.pickSlot !== 'from') this.workspace.show('The Align From geometry is unavailable. Select it again.', true);
		else if (lostTo && edit.pickSlot !== 'to') this.workspace.show('The Align To geometry is unavailable. Select it again.', true);
		else if (toMoves) this.workspace.show('The To snap is on a body being aligned. Pick a target that does not move.', true);
		else if (!valid) this.workspace.show(`Enter an angle within ±${maxAlignAngle}° and offsets within ±${maxAlignOffset} mm.`, true);
		else if (edit.pickSlot === 'bodies') this.workspace.show('Select bodies to align in the viewport or tree.');
		else if (edit.pickSlot === 'from') this.workspace.show('Click the snap to move from (hold Alt to show all of a body\'s): a face center, an axis, an edge point, a sketch or construction point, the origin or its planes.');
		else if (edit.pickSlot === 'to') this.workspace.show('Click the snap to align to. Hold Alt to show all of a body\'s snaps.');
		else if (!edit.bodies.length) this.workspace.show('Select bodies to align in the viewport or tree.');
		else if (canSubmit) this.workspace.show(hasExpression ? 'Select OK to keep the preview.' : 'Flip, turn or offset the bodies, then select OK.');
	}

	applyAlign(): void {
		const edit = this.alignEdit;
		if (this.workspace.tool !== 'align' || this.workspace.documents.isOpening || !edit || this.alignButton.disabled) return;
		const from = this.frameOf(edit.from), to = this.frameOf(edit.to);
		const { alignment, valid } = this.readAlignment();
		if (!edit.from || !edit.to || !from || !to || !valid) return;
		this.stopSettle();
		const previous = edit.feature;
		const updated = withCopyNames<AlignFeature & { expressions?: Expressions }>({
			kind: 'align',
			id: previous?.id ?? this.workspace.newId(),
			...(previous?.name ? { name: previous.name } : {}),
			bodies: [...edit.bodies],
			from: { snap: edit.from.snap, frame: from },
			to: { snap: edit.to.snap, frame: to },
			createCopy: this.copyInput.checked,
			...alignment,
			...(previous?.suppressed ? { suppressed: true } : {}),
		}, previous);
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(previous) !== JSON.stringify(updated);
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
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated as Feature);
	}
}
