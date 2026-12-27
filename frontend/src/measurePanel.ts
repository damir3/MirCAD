import { setBlocked } from './blocked';
import { button, element, input, select } from './dom';
import type { MeasureAnnotation, MeasureDistance, MeasureFilter, MeasureReport, MeasureUnit } from './measureProtocol';
import { measureMass, measureValue } from './measureProtocol';
import type { Point3 } from './modelProtocol';

export type MeasureSlot = 0 | 1;

/** What a selection slot holds, as the panel shows it. */
export interface MeasureSlotView {
	name: string;
	/** A whole body: alone it is measured, with no second object to compare. */
	body: boolean;
	/** Where a body's values point, for a body the report gives no anchor. */
	anchor?: Point3;
	/** Of a body's material in g/cm³, when it has one. */
	density?: number;
}

export interface MeasurePanelState {
	slots: readonly [MeasureSlotView?, MeasureSlotView?];
	activeSlot: MeasureSlot;
	report?: MeasureReport;
	/** A message in place of the prompts: measuring, or why it failed. */
	message: string;
	/** The prompt while nothing is selected. */
	emptyHint: string;
}

export interface MeasurePanelActions {
	pickSlot(slot: MeasureSlot): void;
	clearSlot(slot: MeasureSlot): void;
	clear(): void;
	close(): void;
	/** The filter, XYZ Delta or the value shown changed: show the panel again. */
	changed(): void;
}

type Metric = {
	id: string;
	label: string;
	value: string;
	annotation?: MeasureAnnotation;
	distance?: MeasureDistance;
};

export const measureSlots = [0, 1] as const;
const axes = ['X', 'Y', 'Z'] as const;

/**
 * The Measure panel: two selections, the values of each and between them, each value a button
 * that shows its dimension in the view and copies it. Its elements' ids start with `prefix`.
 */
export class MeasurePanel {
	readonly panel: HTMLElement;
	private readonly filter: HTMLSelectElement;
	private readonly xyz: HTMLInputElement;
	private readonly xyzRow: HTMLElement;
	private readonly clearButton: HTMLButtonElement;
	private readonly status: HTMLElement;
	private readonly copyStatus: HTMLElement;
	private readonly results: HTMLElement;
	private readonly selections: { pick: HTMLButtonElement; clear: HTMLButtonElement; metrics: HTMLElement }[];
	private metricId: string | undefined;

	constructor(prefix: string, private readonly actions: MeasurePanelActions) {
		this.panel = element(`${prefix}-settings`);
		this.filter = select(`${prefix}-filter`);
		this.xyz = input(`${prefix}-xyz`);
		this.xyzRow = element(`${prefix}-xyz-row`);
		this.clearButton = button(`${prefix}-clear`);
		this.status = element(`${prefix}-status`);
		this.copyStatus = element(`${prefix}-copy-status`);
		this.results = element(`${prefix}-results`);
		this.selections = measureSlots.map(slot => ({
			pick: button(`${prefix}-pick-${slot}`),
			clear: button(`${prefix}-clear-${slot}`),
			metrics: element(`${prefix}-item-${slot}`),
		}));
		button(`${prefix}-close`).onclick = () => actions.close();
		this.clearButton.onclick = () => {
			actions.clear();
			this.selections[0].pick.focus();
		};
		this.filter.onchange = () => actions.changed();
		this.xyz.onchange = () => actions.changed();
		for (const slot of measureSlots) {
			this.selections[slot].pick.onclick = () => actions.pickSlot(slot);
			this.selections[slot].clear.onclick = () => {
				actions.clearSlot(slot);
				this.selections[slot].pick.focus();
			};
		}
	}

	/** The selection filter: what a click in the view picks. */
	get filterValue(): MeasureFilter {
		return this.filter.value as MeasureFilter;
	}

	/** A new measurement starts: forget the value shown and the copy message. */
	reset(): void {
		this.metricId = undefined;
		this.copyStatus.textContent = '';
	}

	/** Show the selections and values; gives the dimension to draw, and the points and centers of mass to mark. */
	render(state: MeasurePanelState): { annotation?: MeasureAnnotation; markers: Point3[]; massCenters: Point3[] } {
		const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.measureMetric : undefined;
		const items: Metric[][] = [];
		const markers: Point3[] = [];
		const massCenters: Point3[] = [];
		let unknownMass = false;
		let index = 0;
		for (const slot of measureSlots) {
			const target = state.slots[slot];
			const controls = this.selections[slot];
			controls.pick.textContent = target ? target.name : 'Select';
			controls.pick.title = controls.pick.textContent;
			controls.pick.classList.toggle('empty', !target);
			controls.pick.setAttribute('aria-pressed', String(state.activeSlot === slot));
			controls.pick.setAttribute('aria-label', `Selection ${slot + 1}: ${controls.pick.textContent}`);
			controls.clear.hidden = !target;
			const item = target ? state.report?.items[index++] : undefined;
			const values: Metric[] = [];
			items.push(values);
			if (!item) continue;
			const point = item.centerOfMass ?? item.anchor ?? (target?.body ? target.anchor : undefined);
			const add = (id: string, label: string, value: number | null, unit?: MeasureUnit, display: Partial<MeasureAnnotation> = {}) => {
				if (value === null) return;
				const text = measureValue(value, unit);
				values.push({ id: `${slot}-${id}`, label, value: text, annotation: { label: text, point, ...display } });
			};
			if (item.position) {
				const position = item.position;
				markers.push(position);
				axes.forEach((axis, i) => add(axis, axis, position[i]));
			}
			add('length', 'Length', item.length, undefined, { line: item.span ?? undefined });
			add('area', 'Area', item.area === null ? null : item.area / 100, 'cm²');
			if (item.outerPerimeter) {
				add('perimeter', 'Outer Perimeter', item.outerPerimeter.length, 'mm', { point: item.outerPerimeter.anchor ?? point });
			}
			for (const [i, loop] of item.innerPerimeters.entries()) {
				const label = item.innerPerimeters.length === 1 ? 'Inner Perimeter' : `Inner Perimeter ${i + 1}`;
				add(`perimeter-${i}`, label, loop.length, 'mm', { point: loop.anchor ?? point });
			}
			if (item.radius !== null && item.radial) {
				const [center, rim] = item.radial;
				const other: Point3 = [2 * center[0] - rim[0], 2 * center[1] - rim[1], 2 * center[2] - rim[2]];
				add('diameter', 'Diameter', item.radius * 2, 'mm', { label: 'Ø' + measureValue(item.radius * 2), line: [other, rim] });
				add('radius', 'Radius', item.radius, 'mm', { label: 'R' + measureValue(item.radius), line: item.radial });
			}
			if (item.arcAngle) add('arc', 'Arc Angle', item.arcAngle.value, '°', { angle: item.arcAngle });
			add('volume', 'Volume', item.volume === null ? null : item.volume / 1000, 'cm³');
			if (target?.body && item.volume !== null) {
				if (target.density === undefined) unknownMass = true;
				else {
					const mass = measureMass(item.volume, target.density);
					values.push({ id: `${slot}-mass`, label: 'Mass', value: mass, annotation: { label: mass, point } });
				}
			}
			if (item.centerOfMass) massCenters.push(item.centerOfMass);
		}
		const results: Metric[] = [];
		const addDistance = (id: string, label: string, distance: MeasureDistance | null | undefined) => {
			if (!distance) return;
			const value = measureValue(distance.value);
			results.push({ id, label, value, distance, annotation: { label: value, line: [distance.from, distance.to] } });
		};
		addDistance('minimum', 'Minimum Distance', state.report?.minimum);
		const centerKind = state.report?.centerKind;
		addDistance('center', centerKind === 'axes' ? 'Axis to Axis' : centerKind === 'axisCenter' ? 'Center to Axis' : 'Center to Center', state.report?.centerDistance);
		if (state.report?.angle) {
			const angle = state.report.angle;
			const value = measureValue(angle.value, '°');
			results.push({ id: 'angle', label: 'Angle', value, annotation: { label: value, angle } });
		}
		const all = [...results, ...items.flat()];
		const active = all.find(row => row.id === this.metricId) ?? all[0];
		const distance = active?.distance;
		const annotation = active?.annotation;
		this.xyzRow.hidden = !results.some(row => row.distance);
		if (distance) {
			axes.forEach((axis, i) => results.push({
				id: `delta-${axis}`, label: `Δ${axis}`, value: measureValue(distance.to[i] - distance.from[i]),
			}));
		}
		this.renderRows(this.results, results, active);
		this.results.hidden = !results.length;
		for (const slot of measureSlots) this.renderRows(this.selections[slot].metrics, items[slot], active);
		if (focused) this.panel.querySelector<HTMLElement>(`[data-measure-metric="${focused}"]`)?.focus({ preventScroll: true });
		const targets = state.slots.filter(Boolean);
		setBlocked(this.clearButton, targets.length ? undefined : 'Nothing is selected yet.');
		this.status.textContent = state.message || (!targets.length
			? state.emptyHint
			: targets.length === 1 && !targets.some(target => target?.body) ? 'Select a second object to compare.'
				: unknownMass ? 'To see the mass, give the body a material with a density.' : '');
		return {
			annotation: annotation && { ...annotation, axes: this.xyz.checked && distance ? [distance.from, distance.to] : undefined },
			markers,
			massCenters,
		};
	}

	private renderRows(host: HTMLElement, rows: readonly Metric[], active: Metric | undefined): void {
		host.replaceChildren(...rows.map(metric => {
			const row = document.createElement('div');
			row.className = 'inspector-param-row';
			const label = document.createElement('span');
			label.className = 'inspector-param-label';
			label.textContent = metric.label;
			const value = document.createElement('button');
			value.type = 'button';
			value.className = 'mircad-measure-value';
			value.dataset.measureMetric = metric.id;
			value.textContent = metric.value;
			value.title = 'Copy value';
			value.setAttribute('aria-label', `Copy ${metric.label}: ${metric.value}`);
			if (metric.annotation) value.setAttribute('aria-pressed', String(active === metric));
			value.onclick = () => {
				if (metric.annotation && active !== metric) {
					this.metricId = metric.id;
					this.actions.changed();
				}
				if (!navigator.clipboard) {
					this.copyStatus.textContent = 'Clipboard unavailable.';
					return;
				}
				void navigator.clipboard.writeText(metric.value).then(
					() => { if (!this.panel.hidden) this.copyStatus.textContent = `Copied ${metric.value}`; },
					() => { if (!this.panel.hidden) this.copyStatus.textContent = 'Clipboard unavailable.'; },
				);
			};
			row.append(label, value);
			return row;
		}));
	}
}
