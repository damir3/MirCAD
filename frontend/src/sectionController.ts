import { type Box3, Vector3 } from 'three';
import { setBlocked } from './blocked';
import { button, element, input } from './dom';
import { controlExpression } from './featureParameters';
import { datumFrame, faceIndices, roundCoord } from './modelInputs';
import { planeFromNormal, type PlaneInput } from './construction';
import type { Expressions } from './parameters';
import type { Point3, SketchPlane } from './modelProtocol';
import {
	adjustAnchorOffsetForAngles,
	gizmoToSectionValues,
	normalizeSectionAngle,
	resolveSectionPlane,
	resolveSectionValues,
	sectionGizmoFrame,
	type ResolvedSection,
	type SectionDefinition,
	type SectionItem,
} from './section';
import type { TransformGizmoState } from './transformGizmo';
import { placedDirection, placedPoint } from './meshReference';
import type { SketchPickTarget } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'documents' | 'featureValueControls'
	| 'fieldNumber' | 'finishInlineRename' | 'history' | 'modelBuild' | 'modelTools' | 'newId' | 'planarFaceKey'
	| 'sceneSelection' | 'selectedConstructionId' | 'show' | 'sketchPlaneFrame'
	| 'sketchSession' | 'tool' | 'updateHistoryButtons' | 'updateInspector'
	| 'view' | 'visibility'
>;

export interface PlacedSectionPlane {
	plane: PlaneInput;
	base: SketchPlane;
	label: string;
}

/** Assembly supplies world-space references and displays a temporary cut. */
interface AssemblySectionContext {
	bounds(): Box3 | undefined;
	changed(): void;
	close(): void;
}

export interface SectionDraft extends Omit<SectionDefinition, 'plane'> {
	id?: number;
	name?: string;
	plane?: PlaneInput;
	placed?: { basePlane: SketchPlane; pivot?: Point3; label?: string };
	pickingPlane: boolean;
}

function formatInputValue(value: number): string {
	return String(Object.is(value, -0) ? 0 : Number(value.toPrecision(8)));
}

export class SectionController {
	readonly sectionTool = button('section-tool');
	readonly sectionSettings = element<HTMLFormElement>('section-settings');
	private readonly sectionCancel = button('section-cancel');
	private readonly sectionReset = button('section-reset');
	private assembly?: AssemblySectionContext;
	readonly sectionApply = button('section-apply');
	private readonly sectionTitle = element('section-title');
	private readonly sectionHint = element('section-hint');
	private readonly sectionPlaneStatus = button('section-plane-status');
	private readonly sectionPlaneClear = button('section-plane-clear');
	readonly sectionDistance = input('section-distance');
	readonly sectionAngle1 = input('section-angle-1');
	readonly sectionAngle2 = input('section-angle-2');
	private readonly sectionFlip = input('section-flip');
	private readonly sectionShowHatch = input('section-show-hatch');
	private readonly sectionShowPlane = input('section-show-plane');
	private readonly sectionError = element('section-error');

	sectionDraft: SectionDraft | undefined;
	selectedSectionId: number | undefined;

	constructor(private readonly workspace: Workspace) {
		this.sectionTool.onclick = () => this.beginSection();
		this.sectionSettings.onsubmit = event => {
			event.preventDefault();
			this.applySection();
		};
		this.sectionPlaneStatus.onclick = () => {
			if (!this.sectionDraft) return;
			this.sectionDraft.pickingPlane = this.sectionDraft.plane ? !this.sectionDraft.pickingPlane : true;
			this.planeChanged();
		};
		this.sectionPlaneClear.onclick = () => this.setPlane(undefined);
		this.sectionCancel.onclick = () => this.cancelSection();
		this.sectionReset.onclick = () => {
			const draft = this.sectionDraft;
			if (!draft) return;
			Object.assign(draft, { distance: 0, angle1: 0, angle2: 0, flip: false, anchorOffset: undefined, expressions: undefined });
			this.populateFormFromDraft();
			this.refreshSections();
		};

		const onNumericInput = () => this.handleNumericInput();
		for (const field of [this.sectionDistance, this.sectionAngle1, this.sectionAngle2]) {
			field.addEventListener('input', onNumericInput);
		}
		for (const [field, key] of [[this.sectionAngle1, 'angle1'], [this.sectionAngle2, 'angle2']] as const) {
			field.addEventListener('change', () => {
				if (this.sectionDraft && !controlExpression(field)) {
					field.value = formatInputValue(this.sectionDraft[key]);
				}
			});
		}

		this.sectionFlip.addEventListener('change', () => {
			const draft = this.sectionDraft;
			if (!draft) return;
			if (this.sectionFlip.checked !== draft.flip) {
				draft.flip = this.sectionFlip.checked;
				if (!controlExpression(this.sectionDistance)) {
					draft.distance = Object.is(-draft.distance, -0) ? 0 : -draft.distance;
					this.sectionDistance.value = formatInputValue(draft.distance);
					this.workspace.featureValueControls.refresh();
				}
			}
			this.syncForm();
			this.refreshSections();
		});
		for (const [checkbox, key] of [[this.sectionShowHatch, 'showHatch'], [this.sectionShowPlane, 'showPlane']] as const) {
			checkbox.addEventListener('change', () => {
				if (!this.sectionDraft) return;
				this.sectionDraft[key] = checkbox.checked;
				this.refreshSections();
			});
		}
	}

	get assemblyActive(): boolean {
		return Boolean(this.assembly);
	}

	get pickingPlane(): boolean {
		return Boolean(this.sectionDraft?.pickingPlane);
	}

	beginAssembly(context: AssemblySectionContext): void {
		this.assembly = context;
		this.sectionSettings.classList.add('assembly-only');
		this.sectionCancel.hidden = true;
		this.sectionReset.hidden = false;
		this.sectionApply.textContent = 'Close';
		this.sectionDraft = this.newDraft();
		this.populateFormFromDraft();
		this.refreshSections();
	}

	endAssembly(): void {
		this.sectionDraft = undefined;
		this.assembly = undefined;
		this.sectionSettings.hidden = true;
		this.sectionSettings.classList.remove('assembly-only');
		this.sectionCancel.hidden = false;
		this.sectionReset.hidden = true;
		this.sectionApply.textContent = 'OK';
	}

	private newDraft(plane?: PlaneInput): SectionDraft {
		return { plane, pickingPlane: !plane, distance: 0, angle1: 0, angle2: 0, flip: false, showHatch: true, showPlane: true };
	}

	sectionEntry(id: number | undefined): SectionItem | undefined {
		if (id === undefined) return undefined;
		return (this.workspace.documents.project.sections ?? []).find(item => item.id === id);
	}

	private visibleBodiesCenter(): Point3 | undefined {
		const bounds = this.assembly ? this.assembly.bounds() : this.workspace.view?.visibleBodyBounds();
		if (!bounds || bounds.isEmpty()) return undefined;
		return bounds.getCenter(new Vector3()).toArray();
	}

	private resolveBasePlane(plane: PlaneInput): { basePlane: SketchPlane; pivot?: Point3 } | undefined {
		switch (plane.kind) {
			case 'datum':
				return { basePlane: datumFrame({ axis: plane.axis, offset: 0, z_up: true }), pivot: this.visibleBodiesCenter() };
			case 'construction': {
				const geometry = this.workspace.constructionResolver().item(plane.id)?.geometry;
				if (geometry?.kind === 'plane') return { basePlane: geometry.plane, pivot: this.visibleBodiesCenter() };
				return undefined;
			}
			case 'meshPlane': {
				const placement = this.workspace.documents.project.references?.find(entry => entry.id === plane.reference);
				if (!placement) return undefined;
				const origin = placedPoint(plane.origin, placement);
				return { basePlane: planeFromNormal(origin, placedDirection(plane.normal, placement)), pivot: origin };
			}
			case 'sketch': {
				const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === plane.id);
				const basePlane = sketch && this.workspace.sketchPlaneFrame(sketch);
				if (!basePlane) return undefined;
				const pivot = this.workspace.view?.sketchCenter(plane.id) ?? this.visibleBodiesCenter();
				return { basePlane, pivot };
			}
			case 'face': {
				for (const body of this.workspace.modelBuild.bodies) {
					const [faceIndex = -1] = faceIndices(body, plane.face);
					if (faceIndex < 0) continue;
					const axis = body.faceAxes[faceIndex];
					if (!axis?.planar) continue;
					const basePlane = planeFromNormal(axis.origin, axis.direction);
					const pivot = this.workspace.view?.faceCenter({ body: body.id, face: faceIndex }) ?? axis.origin;
					return { basePlane, pivot };
				}
				return undefined;
			}
		}
	}

	resolveSectionItem(
		entry: SectionDefinition & { id: number; name: string },
		parameterValues: ReadonlyMap<string, number> = this.workspace.documents.parameterValues,
	): ResolvedSection | undefined {
		const resolved = this.resolveBasePlane(entry.plane);
		if (!resolved) return undefined;
		return resolveSectionPlane(entry, resolved.basePlane, resolved.pivot, parameterValues);
	}

	private planeInputLabel(plane: PlaneInput | undefined): string {
		if (!plane) return 'Select';
		switch (plane.kind) {
			case 'datum': return `${plane.axis} plane`;
			case 'construction': return this.workspace.constructionEntry(plane.id)?.name ?? 'Construction plane';
			case 'sketch': return this.workspace.documents.project.sketches.find(s => s.id === plane.id)?.name ?? 'Sketch plane';
			case 'face': return 'Planar face';
			case 'meshPlane': return 'Mesh face';
		}
	}

	private initialPlaneFromSelection(): PlaneInput | undefined {
		if (this.workspace.selectedConstructionId !== undefined) {
			const geom = this.workspace.constructionResolver().item(this.workspace.selectedConstructionId)?.geometry;
			if (geom?.kind === 'plane') return { kind: 'construction', id: this.workspace.selectedConstructionId };
		}
		if (this.workspace.sceneSelection.length === 1) {
			const pick = this.workspace.sceneSelection[0];
			if (pick.face !== undefined) {
				const body = this.workspace.modelBuild.bodies.find(b => b.id === pick.body);
				const key = this.workspace.planarFaceKey(body, pick.face);
				if (key) return { kind: 'face', face: key };
			}
		}
		return undefined;
	}

	private openDraft(entry?: SectionItem): void {
		if (!this.workspace.modelTools.canOpen('section', Boolean(entry))) return;
		this.workspace.finishInlineRename(true, false);
		if (entry) {
			this.selectedSectionId = entry.id;
			const resolved = resolveSectionValues(entry, this.workspace.documents.parameterValues);
			this.sectionDraft = {
				id: entry.id,
				name: entry.name,
				plane: structuredClone(entry.plane),
				pickingPlane: false,
				distance: resolved.distance,
				angle1: resolved.angle1,
				angle2: resolved.angle2,
				flip: entry.flip,
				showHatch: entry.showHatch,
				showPlane: entry.showPlane,
				anchorOffset: entry.anchorOffset ? [...entry.anchorOffset] : undefined,
				expressions: entry.expressions ? { ...entry.expressions } : undefined,
			};
		} else {
			this.sectionDraft = this.newDraft(this.initialPlaneFromSelection());
		}
		this.workspace.tool = 'section';
		this.populateFormFromDraft();
		this.workspace.updateInspector(false);
		this.refreshSections();
	}

	private closeDraft(rebuildTree: boolean, selectedId?: number): void {
		this.sectionDraft = undefined;
		if (this.workspace.tool === 'section') this.workspace.tool = 'select';
		if (selectedId !== undefined && this.sectionEntry(selectedId)) {
			this.selectedSectionId = selectedId;
		}
		this.workspace.view?.setTransformGizmo(undefined);
		this.refreshSections();
		this.workspace.updateInspector(rebuildTree);
	}

	beginSection(): void {
		if (this.workspace.tool === 'section' && this.sectionDraft?.id === undefined) {
			this.cancelSection();
			return;
		}
		this.openDraft();
	}

	editSection(entry: SectionItem): void {
		this.openDraft(entry);
	}

	cancelSection(): void {
		if (this.assembly) return this.assembly.close();
		this.closeDraft(false, this.sectionDraft?.id);
	}

	pickPlane(target: SketchPickTarget): void {
		const draft = this.sectionDraft;
		if (!draft || this.workspace.tool !== 'section') return;
		let nextPlane: PlaneInput | undefined;
		if (target.kind === 'plane') {
			nextPlane = { kind: 'datum', axis: target.axis };
		} else if (target.kind === 'construction') {
			const geom = this.workspace.constructionResolver().item(target.id)?.geometry;
			if (geom?.kind === 'plane') nextPlane = { kind: 'construction', id: target.id };
		} else if (target.kind === 'face') {
			const body = this.workspace.modelBuild.bodies.find(b => b.id === target.pick.body);
			const key = this.workspace.planarFaceKey(body, target.pick.face);
			if (key) nextPlane = { kind: 'face', face: key };
		} else nextPlane = target.plane;
		if (nextPlane) this.setPlane(nextPlane);
	}

	setPlane(target: PlaneInput | PlacedSectionPlane | undefined): void {
		const draft = this.sectionDraft;
		if (!draft) return;
		const plane = target && 'plane' in target ? target.plane : target;
		// Freeze the picked reference in assembly coordinates, including the exploded pose.
		let placed: SectionDraft['placed'];
		if (this.assembly && target) {
			if ('plane' in target) {
				const pivot = target.plane.kind === 'face' ? undefined : this.visibleBodiesCenter();
				placed = { basePlane: target.base, pivot, label: target.label };
			} else if (target.kind === 'datum') {
				placed = this.resolveBasePlane(target);
			} else return;
		}
		draft.plane = plane;
		draft.placed = placed;
		draft.anchorOffset = undefined;
		draft.pickingPlane = !plane;
		this.planeChanged();
	}

	private draftBase(draft: SectionDraft) {
		if (!draft.plane) return;
		return draft.placed ?? this.resolveBasePlane(draft.plane);
	}

	private planeChanged(): void {
		if (!this.assembly) return this.workspace.updateInspector(false);
		this.syncForm();
		this.refreshSections();
	}

	private populateFormFromDraft(): void {
		const draft = this.sectionDraft;
		if (!draft) return;
		this.sectionDistance.value = draft.expressions?.['section-distance'] ?? formatInputValue(draft.distance);
		this.sectionAngle1.value = draft.expressions?.['section-angle-1'] ?? formatInputValue(draft.angle1);
		this.sectionAngle2.value = draft.expressions?.['section-angle-2'] ?? formatInputValue(draft.angle2);
		this.sectionFlip.checked = draft.flip;
		this.sectionShowHatch.checked = draft.showHatch;
		this.sectionShowPlane.checked = draft.showPlane;
		this.workspace.featureValueControls.refresh();
		this.syncForm();
	}

	private collectExpressions(): Expressions | undefined {
		const expressions: Expressions = {};
		for (const field of [this.sectionDistance, this.sectionAngle1, this.sectionAngle2]) {
			const expr = controlExpression(field);
			if (expr) expressions[field.id] = expr;
		}
		return Object.keys(expressions).length ? expressions : undefined;
	}

	private readFormValues(): { distance: number; angle1: number; angle2: number; valid: boolean; expressions?: Expressions } {
		const distance = this.workspace.fieldNumber(this.sectionDistance);
		const angle1 = this.workspace.fieldNumber(this.sectionAngle1);
		const angle2 = this.workspace.fieldNumber(this.sectionAngle2);
		return {
			distance,
			angle1: Number.isFinite(angle1) ? normalizeSectionAngle(angle1) : angle1,
			angle2: Number.isFinite(angle2) ? normalizeSectionAngle(angle2) : angle2,
			valid: Number.isFinite(distance) && Number.isFinite(angle1) && Number.isFinite(angle2),
			expressions: this.collectExpressions(),
		};
	}

	private draftToSectionItem(
		draft: SectionDraft & { plane: PlaneInput },
		id: number,
		name: string,
		values?: { distance: number; angle1: number; angle2: number; expressions?: Expressions },
	): SectionItem {
		const expressions = values ? values.expressions : undefined;
		return {
			id,
			name,
			plane: structuredClone(draft.plane),
			distance: values ? values.distance : draft.distance,
			angle1: values ? values.angle1 : draft.angle1,
			angle2: values ? values.angle2 : draft.angle2,
			flip: draft.flip,
			showHatch: draft.showHatch,
			showPlane: draft.showPlane,
			...(draft.anchorOffset ? { anchorOffset: [...draft.anchorOffset] } : {}),
			...(expressions ? { expressions } : {}),
		};
	}

	private updateDraftAngles(draft: SectionDraft, nextAngle1: number, nextAngle2: number): void {
		if (Math.abs(nextAngle1 - draft.angle1) <= 1e-6 && Math.abs(nextAngle2 - draft.angle2) <= 1e-6) return;
		if (draft.plane) {
			const resolved = this.draftBase(draft);
			if (resolved) {
				draft.anchorOffset = adjustAnchorOffsetForAngles(
					{ ...draft, plane: draft.plane },
					resolved.basePlane,
					nextAngle1,
					nextAngle2,
				);
			}
		}
		draft.angle1 = nextAngle1;
		draft.angle2 = nextAngle2;
	}

	private handleNumericInput(): void {
		const draft = this.sectionDraft;
		if (!draft) return;
		const form = this.readFormValues();
		draft.expressions = form.expressions;
		if (Number.isFinite(form.distance)) draft.distance = form.distance;
		this.updateDraftAngles(
			draft,
			Number.isFinite(form.angle1) ? form.angle1 : draft.angle1,
			Number.isFinite(form.angle2) ? form.angle2 : draft.angle2,
		);
		this.syncForm();
		this.refreshSections();
	}

	dragGizmo(
		next: { translation: Point3; rotation: Point3 },
		_commit: boolean,
	): void {
		const draft = this.sectionDraft;
		if (!draft || draft.pickingPlane) return;
		const mapped = gizmoToSectionValues(next, draft.flip);
		const nextDist = roundCoord(mapped.distance);

		if (Math.abs(nextDist - draft.distance) > 1e-6) {
			draft.distance = nextDist;
			this.sectionDistance.value = formatInputValue(nextDist);
		}
		const a1Changed = Math.abs(mapped.angle1 - draft.angle1) > 1e-6;
		const a2Changed = Math.abs(mapped.angle2 - draft.angle2) > 1e-6;
		if (a1Changed) this.sectionAngle1.value = formatInputValue(mapped.angle1);
		if (a2Changed) this.sectionAngle2.value = formatInputValue(mapped.angle2);
		draft.expressions = this.collectExpressions();
		if (a1Changed || a2Changed) {
			this.updateDraftAngles(draft, a1Changed ? mapped.angle1 : draft.angle1, a2Changed ? mapped.angle2 : draft.angle2);
		}
		this.workspace.featureValueControls.refresh();
		this.syncForm();
		this.refreshSections();
	}

	syncForm(): void {
		const draft = this.sectionDraft;
		if (!draft) return;

		this.sectionTitle.textContent = draft.id === undefined ? 'Section Analysis' : (draft.name ?? 'Section Analysis');
		this.sectionHint.textContent = draft.pickingPlane || !draft.plane
			? 'Select an origin plane, construction plane or planar face. Hold Alt to pick through origin planes.'
			: 'Drag the arrow or angle handles in 3D, or enter values below.';

		const hasPlane = Boolean(draft.plane);
		this.sectionPlaneStatus.textContent = draft.placed?.label ?? this.planeInputLabel(draft.plane);
		this.sectionPlaneStatus.classList.toggle('empty', !hasPlane);
		this.sectionPlaneStatus.setAttribute('aria-pressed', String(draft.pickingPlane));
		this.sectionPlaneClear.hidden = !hasPlane;

		const { valid } = this.readFormValues();
		const resolved = this.draftBase(draft);
		let error = '';
		if (draft.plane && !resolved) error = 'Selected plane reference is no longer available.';
		else if (!valid) error = 'Enter valid numeric values or parameter expressions.';
		this.sectionError.textContent = error;
		this.sectionError.hidden = !error;
		setBlocked(this.sectionApply, this.assembly ? undefined : !draft.plane ? 'Select a plane to cut with.' : error || undefined);
	}

	private nextSectionName(list: readonly SectionItem[]): string {
		let suffix = 1;
		while (list.some(item => item.name === `Section ${suffix}`)) suffix++;
		return `Section ${suffix}`;
	}

	private applySection(): void {
		if (this.assembly) return this.assembly.close();
		const draft = this.sectionDraft;
		if (!draft?.plane) return;
		const form = this.readFormValues();
		if (!form.valid || !this.resolveBasePlane(draft.plane)) return;

		const before = this.workspace.checkpoint();
		const list = (this.workspace.documents.project.sections ??= []);
		const previous = draft.id === undefined ? undefined : list.find(item => item.id === draft.id);
		const id = previous?.id ?? this.workspace.newId();
		const name = previous?.name ?? this.nextSectionName(list);
		const entry = this.draftToSectionItem({ ...draft, plane: draft.plane }, id, name, form);
		if (previous) list[list.indexOf(previous)] = entry;
		else list.push(entry);

		this.workspace.visibility.sections.group = true;
		this.workspace.visibility.sections.hidden.delete(id);
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();
		this.workspace.show(previous ? `Updated ${entry.name}.` : `Created ${entry.name}.`);
		this.closeDraft(true, id);
	}

	preview(): ResolvedSection | undefined {
		const draft = this.sectionDraft;
		if (!draft?.plane) return;
		const base = this.draftBase(draft);
		if (!base) return;
		const item = this.draftToSectionItem({ ...draft, plane: draft.plane }, draft.id ?? -1, draft.name ?? 'Section Preview');
		return { ...resolveSectionPlane(item, base.basePlane, base.pivot), isPreview: true, selected: true };
	}

	gizmo(preview = this.preview()): TransformGizmoState | undefined {
		if (!preview || this.pickingPlane) return;
		const frame = sectionGizmoFrame(preview);
		return {
			origin: preview.origin,
			axes: frame.axes,
			rotateRingBases: frame.rotateRingBases,
			translation: frame.translation,
			rotation: frame.rotation,
			translateAxes: ['z'],
			translatePlanes: [],
			rotateAxes: ['x', 'y'],
			axisLabels: ['', '', ''],
			rotateLabels: ['', '', ''],
			arrowAnchor: 'tail',
		};
	}

	refreshSections(): void {
		if (this.assembly) return this.assembly.changed();
		const view = this.workspace.view;
		if (!view) return;
		const draft = this.workspace.tool === 'section' && !this.workspace.documents.isOpening ? this.sectionDraft : undefined;
		const editingId = draft?.id;
		const active: ResolvedSection[] = [];

		if (this.workspace.visibility.sections.group) {
			for (const entry of this.workspace.documents.project.sections ?? []) {
				if (entry.id === editingId || this.workspace.visibility.sections.hidden.has(entry.id)) continue;
				const resolved = this.resolveSectionItem(entry);
				if (!resolved) continue;
				resolved.selected = this.selectedSectionId === entry.id;
				active.push(resolved);
			}
		}

		const preview = draft && this.preview();
		if (preview) active.push(preview);
		view.setSections(active);
		if (this.workspace.tool === 'section') view.setTransformGizmo(preview && this.gizmo(preview));
	}
}
