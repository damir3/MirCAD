import type { Box3 } from 'three';
import { Vector3 } from 'three';
import { button, element, input, select } from './dom';
import { datumFrame } from './modelInputs';
import type { DatumAxis, Point3 } from './modelProtocol';
import {
	adjustAnchorOffsetForAngles, gizmoToSectionValues, normalizeSectionAngle, resolveSectionPlane, sectionGizmoFrame,
	type ResolvedSection, type SectionDefinition,
} from './section';
import type { TransformGizmoState } from './transformGizmo';

export interface AssemblySectionContext {
	/** Bounds of the shown components, for where the plane's handles sit. */
	bounds(): Box3;
	/** The cut changed: show it. */
	changed(): void;
	/** A number field's value, which may be an expression of the document's parameters. */
	number(field: HTMLInputElement): number;
	/** Show number fields' new values. */
	refreshFields(): void;
	close(): void;
}

type Draft = Omit<SectionDefinition, 'plane' | 'expressions'> & { axis: DatumAxis; pivot?: Point3 };

const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Section Analysis in Assembly: a plane through the shown components cuts them away on one side and
 * caps what it cuts. It lasts while the tool is open and is not saved.
 */
export class AssemblySection {
	private readonly panel = element('assembly-section-settings') as HTMLFormElement;
	private readonly plane = select('assembly-section-plane');
	private readonly distance = input('assembly-section-distance');
	private readonly angle1 = input('assembly-section-angle-1');
	private readonly angle2 = input('assembly-section-angle-2');
	private readonly flip = input('assembly-section-flip');
	private readonly hatch = input('assembly-section-show-hatch');
	private readonly showPlane = input('assembly-section-show-plane');
	private draft: Draft | undefined;

	constructor(private readonly context: AssemblySectionContext) {
		this.panel.onsubmit = event => {
			event.preventDefault();
			this.context.close();
		};
		button('assembly-section-reset').onclick = () => this.reset();
		this.plane.onchange = () => {
			if (!this.draft) return;
			this.draft = this.fresh(this.plane.value as DatumAxis);
			this.sync();
		};
		for (const field of [this.distance, this.angle1, this.angle2]) {
			field.oninput = () => this.read();
			field.onchange = () => this.sync();
		}
		for (const field of [this.flip, this.hatch, this.showPlane]) field.onchange = () => this.read();
	}

	get active(): boolean {
		return Boolean(this.draft);
	}

	get form(): HTMLElement {
		return this.panel;
	}

	start(): void {
		this.draft = this.fresh(this.plane.value as DatumAxis);
		this.sync();
	}

	stop(): void {
		this.draft = undefined;
	}

	/** The cut as the viewport draws it. */
	resolved(): ResolvedSection | undefined {
		const draft = this.draft;
		if (!draft) return;
		const resolved = resolveSectionPlane({ ...draft, id: -1, name: 'Section', plane: { kind: 'datum', axis: draft.axis } },
			datumFrame({ axis: draft.axis, offset: 0, z_up: true }), draft.pivot);
		return { ...resolved, isPreview: true };
	}

	/** The handles: an arrow along the plane's normal and two rings for its angles. */
	gizmo(): TransformGizmoState | undefined {
		const resolved = this.resolved();
		if (!resolved) return;
		const frame = sectionGizmoFrame(resolved);
		return {
			origin: resolved.origin,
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

	/** A handle moved. */
	drag(next: { translation: Point3; rotation: Point3 }): void {
		const draft = this.draft;
		if (!draft) return;
		const mapped = gizmoToSectionValues(next, draft.flip);
		draft.distance = round(mapped.distance);
		this.turn(draft, mapped.angle1, mapped.angle2);
		this.sync();
	}

	/** A plane through the middle of the shown components. */
	private fresh(axis: DatumAxis): Draft {
		const bounds = this.context.bounds();
		const pivot = bounds.isEmpty() ? undefined : bounds.getCenter(new Vector3()).toArray() as Point3;
		const draft: Draft = {
			axis, pivot, distance: 0, angle1: 0, angle2: 0,
			flip: this.flip.checked, showHatch: this.hatch.checked, showPlane: this.showPlane.checked,
		};
		// Start through the middle: the distance is along the plane's normal from the pivot projected onto it.
		const resolved = resolveSectionPlane({ ...draft, id: -1, name: 'Section', plane: { kind: 'datum', axis } }, datumFrame({ axis, offset: 0, z_up: true }), pivot);
		if (pivot) {
			const offset = new Vector3(...pivot).sub(new Vector3(...resolved.origin)).dot(new Vector3(...resolved.cutNormal));
			draft.distance = round(-offset);
		}
		return draft;
	}

	private reset(): void {
		if (!this.draft) return;
		this.flip.checked = false;
		this.draft = this.fresh(this.draft.axis);
		this.sync();
	}

	/** New angles, the plane's origin staying where it is. */
	private turn(draft: Draft, angle1: number, angle2: number): void {
		if (Math.abs(angle1 - draft.angle1) <= 1e-6 && Math.abs(angle2 - draft.angle2) <= 1e-6) return;
		draft.anchorOffset = adjustAnchorOffsetForAngles({ ...draft, plane: { kind: 'datum', axis: draft.axis } },
			datumFrame({ axis: draft.axis, offset: 0, z_up: true }), angle1, angle2);
		draft.angle1 = angle1;
		draft.angle2 = angle2;
	}

	/** Take the fields' values. */
	private read(): void {
		const draft = this.draft;
		if (!draft) return;
		const value = (field: HTMLInputElement) => field.value.trim() === '' ? NaN : this.context.number(field);
		const distance = value(this.distance);
		if (Number.isFinite(distance)) draft.distance = distance;
		const angle1 = value(this.angle1);
		const angle2 = value(this.angle2);
		this.turn(draft, Number.isFinite(angle1) ? normalizeSectionAngle(angle1) : draft.angle1, Number.isFinite(angle2) ? normalizeSectionAngle(angle2) : draft.angle2);
		if (draft.flip !== this.flip.checked) {
			// Keep the plane where it is: only the side it cuts away changes.
			draft.flip = this.flip.checked;
			draft.distance = -draft.distance;
			this.distance.value = String(draft.distance);
			this.context.refreshFields();
		}
		draft.showHatch = this.hatch.checked;
		draft.showPlane = this.showPlane.checked;
		this.context.changed();
	}

	/** Show the draft in the fields, and the cut. */
	private sync(): void {
		const draft = this.draft;
		if (!draft) return;
		this.plane.value = draft.axis;
		const show = (field: HTMLInputElement, value: number) => {
			if (document.activeElement !== field || this.context.number(field) !== value) field.value = String(value);
		};
		show(this.distance, draft.distance);
		show(this.angle1, draft.angle1);
		show(this.angle2, draft.angle2);
		this.context.refreshFields();
		this.flip.checked = draft.flip;
		this.hatch.checked = draft.showHatch;
		this.showPlane.checked = draft.showPlane;
		this.context.changed();
	}
}
