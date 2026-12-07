import { Vector3 } from 'three';
import { button, element, input } from './dom';
import { controlExpression } from './featureParameters';
import { datumFrame, roundCoord, sameFace } from './modelInputs';
import { planeFromNormal, type PlaneInput } from './construction';
import type { Expressions } from './parameters';
import type { Point3, SketchPlane } from './modelProtocol';
import {
	adjustAnchorOffsetForAngles,
	resolveSectionPlane,
	resolveSectionValues,
	type ResolvedSection,
	type SectionDefinition,
	type SectionItem,
} from './section';
import type { SketchPickTarget } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'documents' | 'featureValueControls'
	| 'fieldNumber' | 'finishInlineRename' | 'history' | 'modelBuild' | 'newId' | 'planarFaceKey'
	| 'sceneSelection' | 'selectedConstructionId' | 'show' | 'sketchPlaneFrame'
	| 'sketchSession' | 'tool' | 'updateHistoryButtons' | 'updateInspector'
	| 'view' | 'visibility'
>;

export interface SectionDraft {
	id?: number;
	name?: string;
	plane?: PlaneInput;
	pickingPlane: boolean;
	distance: number;
	angle1: number;
	angle2: number;
	flip: boolean;
	showHatch: boolean;
	showPlane: boolean;
	anchorOffset?: Point3;
	expressions?: Expressions;
}

function roundAngle(value: number): number {
	const rounded = Math.round(value * 100) / 100;
	return Object.is(rounded, -0) ? 0 : rounded;
}

function formatInputValue(value: number): string {
	return String(Object.is(value, -0) ? 0 : Number(value.toPrecision(8)));
}

export class SectionController {
	readonly sectionTool = button('section-tool');
	readonly sectionSettings = element<HTMLFormElement>('section-settings');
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
			this.workspace.updateInspector(false);
		};
		this.sectionPlaneClear.onclick = () => {
			if (!this.sectionDraft) return;
			this.sectionDraft.plane = undefined;
			this.sectionDraft.anchorOffset = undefined;
			this.sectionDraft.pickingPlane = true;
			this.syncForm();
			this.refreshSections();
			this.workspace.updateInspector(false);
		};
		button('section-cancel').onclick = () => this.cancelSection();

		const onNumericInput = () => this.handleNumericInput();
		this.sectionDistance.addEventListener('input', onNumericInput);
		this.sectionAngle1.addEventListener('input', onNumericInput);
		this.sectionAngle2.addEventListener('input', onNumericInput);

		this.sectionFlip.addEventListener('change', () => {
			if (!this.sectionDraft) return;
			this.sectionDraft.flip = this.sectionFlip.checked;
			this.refreshSections();
		});
		this.sectionShowHatch.addEventListener('change', () => {
			if (!this.sectionDraft) return;
			this.sectionDraft.showHatch = this.sectionShowHatch.checked;
			this.refreshSections();
		});
		this.sectionShowPlane.addEventListener('change', () => {
			if (!this.sectionDraft) return;
			this.sectionDraft.showPlane = this.sectionShowPlane.checked;
			this.refreshSections();
		});
	}

	sectionEntry(id: number | undefined): SectionItem | undefined {
		if (id === undefined) return undefined;
		return (this.workspace.documents.project.sections ?? []).find(item => item.id === id);
	}

	private visibleBodiesCenter(): Point3 | undefined {
		const bounds = this.workspace.view?.visibleBodyBounds();
		if (!bounds || bounds.isEmpty()) return undefined;
		return bounds.getCenter(new Vector3()).toArray();
	}

	private resolveBasePlane(plane: PlaneInput): { basePlane: SketchPlane; pivot?: Point3 } | undefined {
		switch (plane.kind) {
			case 'datum':
				return { basePlane: datumFrame({ axis: plane.axis, offset: 0 }), pivot: this.visibleBodiesCenter() };
			case 'construction': {
				const geometry = this.workspace.constructionResolver().item(plane.id)?.geometry;
				if (geometry?.kind === 'plane') return { basePlane: geometry.plane, pivot: this.visibleBodiesCenter() };
				return undefined;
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
					const faceIndex = body.faceAxes.findIndex(axis => axis && sameFace(axis.key, plane.face));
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
	): ResolvedSection | undefined {
		const resolved = this.resolveBasePlane(entry.plane);
		if (!resolved) return undefined;
		return resolveSectionPlane(entry, resolved.basePlane, resolved.pivot, this.workspace.documents.parameterValues);
	}

	private planeInputLabel(plane: PlaneInput | undefined): string {
		if (!plane) return 'Select';
		switch (plane.kind) {
			case 'datum': return `${plane.axis} plane`;
			case 'construction': return this.workspace.constructionEntry(plane.id)?.name ?? 'Construction plane';
			case 'sketch': return this.workspace.documents.project.sketches.find(s => s.id === plane.id)?.name ?? 'Sketch plane';
			case 'face': return 'Planar face';
		}
	}

	private initialPlaneFromSelection(): PlaneInput | undefined {
		if (this.workspace.selectedConstructionId !== undefined) {
			const geom = this.workspace.constructionResolver().item(this.workspace.selectedConstructionId)?.geometry;
			if (geom?.kind === 'plane') {
				return { kind: 'construction', id: this.workspace.selectedConstructionId };
			}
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

	beginSection(): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		if (this.workspace.tool === 'section' && this.sectionDraft?.id === undefined) {
			this.cancelSection();
			return;
		}
		this.workspace.finishInlineRename(true, false);
		const plane = this.initialPlaneFromSelection();
		this.sectionDraft = {
			plane,
			pickingPlane: !plane,
			distance: 0,
			angle1: 0,
			angle2: 0,
			flip: false,
			showHatch: true,
			showPlane: true,
		};
		this.workspace.tool = 'section';
		this.populateFormFromDraft();
		this.workspace.updateInspector(false);
		this.refreshSections();
	}

	editSection(entry: SectionItem): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		this.workspace.finishInlineRename(true, false);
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
		this.workspace.tool = 'section';
		this.populateFormFromDraft();
		this.workspace.updateInspector(false);
		this.refreshSections();
	}

	cancelSection(): void {
		const editingId = this.sectionDraft?.id;
		this.sectionDraft = undefined;
		if (this.workspace.tool === 'section') {
			this.workspace.tool = 'select';
		}
		if (editingId !== undefined && this.sectionEntry(editingId)) {
			this.selectedSectionId = editingId;
		}
		this.workspace.view?.setTransformGizmo(undefined);
		this.refreshSections();
		this.workspace.updateInspector(false);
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
		}
		if (!nextPlane) return;
		draft.plane = nextPlane;
		draft.anchorOffset = undefined;
		draft.pickingPlane = false;
		this.workspace.updateInspector(false);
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

	private updateDraftAngles(draft: SectionDraft, nextAngle1: number, nextAngle2: number): void {
		if (Math.abs(nextAngle1 - draft.angle1) <= 1e-6 && Math.abs(nextAngle2 - draft.angle2) <= 1e-6) return;
		if (draft.plane) {
			const resolved = this.resolveBasePlane(draft.plane);
			if (resolved) {
				draft.anchorOffset = adjustAnchorOffsetForAngles(
					draft.plane.kind,
					resolved.basePlane,
					draft.anchorOffset,
					draft.distance,
					draft.angle1,
					draft.angle2,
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
		const dist = this.workspace.fieldNumber(this.sectionDistance);
		const angle1 = this.workspace.fieldNumber(this.sectionAngle1);
		const angle2 = this.workspace.fieldNumber(this.sectionAngle2);
		draft.expressions = this.collectExpressions();
		if (Number.isFinite(dist)) draft.distance = dist;
		const nextAngle1 = Number.isFinite(angle1) ? angle1 : draft.angle1;
		const nextAngle2 = Number.isFinite(angle2) ? angle2 : draft.angle2;
		this.updateDraftAngles(draft, nextAngle1, nextAngle2);
		this.syncForm();
		this.refreshSections();
	}

	dragGizmo(
		next: { translation: Point3; rotation: Point3 },
		_commit: boolean,
	): void {
		const draft = this.sectionDraft;
		if (!draft || this.workspace.tool !== 'section') return;
		const sign = draft.flip ? -1 : 1;
		const nextDist = roundCoord(next.translation[2] * sign);
		const nextAngle1 = roundAngle(next.rotation[0] * sign);
		const nextAngle2 = roundAngle(next.rotation[1]);

		if (Math.abs(nextDist - draft.distance) > 1e-6) {
			draft.distance = nextDist;
			this.sectionDistance.value = formatInputValue(nextDist);
		}
		const a1Changed = Math.abs(nextAngle1 - draft.angle1) > 1e-6;
		const a2Changed = Math.abs(nextAngle2 - draft.angle2) > 1e-6;
		if (a1Changed || a2Changed) {
			this.updateDraftAngles(draft, a1Changed ? nextAngle1 : draft.angle1, a2Changed ? nextAngle2 : draft.angle2);
			if (a1Changed) this.sectionAngle1.value = formatInputValue(draft.angle1);
			if (a2Changed) this.sectionAngle2.value = formatInputValue(draft.angle2);
		}
		draft.expressions = this.collectExpressions();
		this.workspace.featureValueControls.refresh();
		this.syncForm();
		this.refreshSections();
	}

	syncForm(): void {
		const draft = this.sectionDraft;
		const active = this.workspace.tool === 'section' && Boolean(draft);
		if (!active || !draft) return;

		this.sectionTitle.textContent = draft.id === undefined ? 'Section Analysis' : (draft.name ?? 'Section Analysis');
		this.sectionApply.textContent = draft.id === undefined ? 'Create' : 'Apply';
		this.sectionHint.textContent = draft.pickingPlane || !draft.plane
			? 'Select an origin plane, construction plane or planar face.'
			: 'Drag the arrow or angle handles in 3D, or enter values below.';

		const hasPlane = Boolean(draft.plane);
		this.sectionPlaneStatus.textContent = this.planeInputLabel(draft.plane);
		this.sectionPlaneStatus.classList.toggle('empty', !hasPlane);
		this.sectionPlaneStatus.setAttribute('aria-pressed', String(draft.pickingPlane));
		this.sectionPlaneClear.hidden = !hasPlane;

		const dist = this.workspace.fieldNumber(this.sectionDistance);
		const angle1 = this.workspace.fieldNumber(this.sectionAngle1);
		const angle2 = this.workspace.fieldNumber(this.sectionAngle2);
		const validNumbers = Number.isFinite(dist) && Number.isFinite(angle1) && Number.isFinite(angle2);
		const resolved = draft.plane ? this.resolveBasePlane(draft.plane) : undefined;

		let error = '';
		if (draft.plane && !resolved) error = 'Selected plane reference is no longer available.';
		else if (!validNumbers) error = 'Enter valid numeric values or parameter expressions.';
		this.sectionError.textContent = error;
		this.sectionError.hidden = !error;
		this.sectionApply.disabled = !draft.plane || !resolved || !validNumbers;
	}

	applySection(): void {
		const draft = this.sectionDraft;
		if (!draft || !draft.plane) return;
		const dist = this.workspace.fieldNumber(this.sectionDistance);
		const angle1 = this.workspace.fieldNumber(this.sectionAngle1);
		const angle2 = this.workspace.fieldNumber(this.sectionAngle2);
		if (!Number.isFinite(dist) || !Number.isFinite(angle1) || !Number.isFinite(angle2)) return;
		if (!this.resolveBasePlane(draft.plane)) return;

		const before = this.workspace.checkpoint();
		const list = (this.workspace.documents.project.sections ??= []);
		const previous = draft.id === undefined ? undefined : list.find(item => item.id === draft.id);
		let suffix = 1;
		while (list.some(item => item.name === `Section ${suffix}`)) suffix++;
		const id = previous?.id ?? this.workspace.newId();
		const expressions = this.collectExpressions();
		const entry: SectionItem = {
			id,
			name: previous?.name ?? `Section ${suffix}`,
			plane: structuredClone(draft.plane),
			distance: dist,
			angle1,
			angle2,
			flip: draft.flip,
			showHatch: draft.showHatch,
			showPlane: draft.showPlane,
			...(draft.anchorOffset ? { anchorOffset: [...draft.anchorOffset] } : {}),
			...(expressions ? { expressions } : {}),
		};
		if (previous) {
			list[list.indexOf(previous)] = entry;
		} else {
			list.push(entry);
		}
		this.workspace.visibility.sections.group = true;
		this.workspace.visibility.sections.hidden.delete(id);
		this.workspace.history.record(before);
		this.workspace.updateHistoryButtons();

		this.sectionDraft = undefined;
		this.selectedSectionId = id;
		this.workspace.tool = 'select';
		this.workspace.view?.setTransformGizmo(undefined);
		this.workspace.show(previous ? `Updated ${entry.name}.` : `Created ${entry.name}.`);
		this.refreshSections();
		this.workspace.updateInspector(true);
	}

	refreshSections(): void {
		const view = this.workspace.view;
		if (!view) return;
		const draft = this.workspace.tool === 'section' && !this.workspace.documents.isOpening ? this.sectionDraft : undefined;
		const editingId = draft?.id;
		const active: ResolvedSection[] = [];

		if (this.workspace.visibility.sections.group) {
			for (const entry of this.workspace.documents.project.sections ?? []) {
				if (entry.id === editingId) continue;
				if (this.workspace.visibility.sections.hidden.has(entry.id)) continue;
				const resolved = this.resolveSectionItem(entry);
				if (!resolved) continue;
				resolved.selected = this.selectedSectionId === entry.id;
				active.push(resolved);
			}
		}

		let draftResolved: ResolvedSection | undefined;
		if (draft?.plane) {
			const base = this.resolveBasePlane(draft.plane);
			if (base) {
				draftResolved = resolveSectionPlane(
					{
						id: draft.id ?? -1,
						name: draft.name ?? 'Section Preview',
						plane: draft.plane,
						distance: draft.distance,
						angle1: draft.angle1,
						angle2: draft.angle2,
						flip: draft.flip,
						showHatch: draft.showHatch,
						showPlane: draft.showPlane,
						anchorOffset: draft.anchorOffset,
					},
					base.basePlane,
					base.pivot,
					new Map(),
				);
				draftResolved.isPreview = true;
				draftResolved.selected = true;
				active.push(draftResolved);
			}
		}

		view.setSections(active);

		if (this.workspace.tool === 'section') {
			if (draftResolved && !draft?.pickingPlane) {
				const flipped = draftResolved.flip;
				const xAxis: Point3 = flipped
					? [-draftResolved.xDir[0], -draftResolved.xDir[1], -draftResolved.xDir[2]]
					: draftResolved.xDir;
				const yAxis: Point3 = draftResolved.yDir;
				const zAxis: Point3 = draftResolved.cutNormal;
				const sign = flipped ? -1 : 1;
				view.setTransformGizmo({
					origin: draftResolved.origin,
					axes: {
						x: xAxis,
						y: yAxis,
						z: zAxis,
					},
					translation: [0, 0, draftResolved.distance * sign],
					rotation: [draftResolved.angle1 * sign, draftResolved.angle2, 0],
					translateAxes: ['z'],
					translatePlanes: [],
					rotateAxes: ['x', 'y'],
					axisLabels: ['', '', ''],
					rotateLabels: ['', '', ''],
					arrowAnchor: 'tail3d',
				});
			} else {
				view.setTransformGizmo(undefined);
			}
		}
	}
}
