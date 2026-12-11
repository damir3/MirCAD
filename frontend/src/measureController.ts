import { button, element, input, select } from './dom';
import type { MeasureAnnotation, MeasureDistance, MeasureFilter, MeasurePick, MeasureReport, MeasureTarget, MeasureUnit } from './measureProtocol';
import { measureValue } from './measureProtocol';
import { sameEdge, type BodyPick, type Point3 } from './modelProtocol';
import { sameFace } from './modelInputs';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	'bodyName' | 'construction' | 'currentUnion' | 'documents' | 'finishInlineRename' | 'modelBuild' | 'modelWorker' | 'sceneSelection' | 'selectedEdges'
	| 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

type Slot = 0 | 1;
type Metric = {
	id: string;
	label: string;
	value: string;
	annotation?: MeasureAnnotation;
	distance?: MeasureDistance;
};

const slots = [0, 1] as const;
const axes = ['X', 'Y', 'Z'] as const;

function sameTarget(a: MeasureTarget | undefined, b: MeasureTarget | undefined): boolean {
	if (!a || !b || a.kind !== b.kind) return a === b;
	if (a.kind === 'construction' && b.kind === 'construction') return a.id === b.id;
	if (!('body' in a) || !('body' in b) || a.body !== b.body) return false;
	if (a.kind === 'face' && b.kind === 'face') return sameFace(a.face, b.face);
	if (a.kind === 'edge' && b.kind === 'edge') return sameEdge(a.edge, b.edge);
	if (a.kind === 'vertex' && b.kind === 'vertex') return a.end === b.end && sameEdge(a.edge, b.edge);
	return a.kind === 'body' && b.kind === 'body';
}

export class MeasureController {
	readonly toolButton = button('measure-tool');
	readonly panel = element('measure-settings');
	private readonly filter = select('measure-filter');
	private readonly xyz = input('measure-xyz');
	private readonly xyzRow = element('measure-xyz-row');
	private readonly clearButton = button('measure-clear');
	private readonly closeButton = button('measure-close');
	private readonly status = element('measure-status');
	private readonly copyStatus = element('measure-copy-status');
	private readonly results = element('measure-results');
	private readonly selections = slots.map(slot => ({
		pick: button(`measure-pick-${slot}`),
		clear: button(`measure-clear-${slot}`),
		metrics: element(`measure-item-${slot}`),
	}));
	private targets: [MeasureTarget?, MeasureTarget?] = [];
	private activeSlot: Slot = 0;
	private requestKey: string | undefined;
	private request = 0;
	private report: MeasureReport | undefined;
	private message = '';
	private metricId: string | undefined;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.active ? this.close() : this.open();
		this.closeButton.onclick = () => this.close();
		this.clearButton.onclick = () => {
			this.targets = [];
			this.activeSlot = 0;
			this.refresh();
			this.selections[0].pick.focus();
		};
		this.filter.onchange = () => this.render();
		this.xyz.onchange = () => this.render();
		for (const slot of slots) {
			this.selections[slot].pick.onclick = () => {
				this.activeSlot = slot;
				this.render();
			};
			this.selections[slot].clear.onclick = () => {
				this.targets[slot] = undefined;
				this.activeSlot = slot;
				this.refresh();
				this.selections[slot].pick.focus();
			};
		}
	}

	private get active(): boolean {
		return this.workspace.tool === 'measure' && !this.workspace.documents.isOpening
			&& this.workspace.sketchSession.phase === 'model';
	}

	private faceTarget({ body, face }: BodyPick): MeasureTarget | undefined {
		if (face === undefined) return { kind: 'body', body };
		const key = this.workspace.modelBuild.bodies.find(candidate => candidate.id === body)?.faceKeys[face];
		return key ? { kind: 'face', body, face: key } : undefined;
	}

	private open(): void {
		if (this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || !this.workspace.view) return;
		this.workspace.finishInlineRename(true, false);
		this.targets = [];
		const initial: (MeasureTarget | undefined)[] = [
			...this.workspace.selectedEdges.map(pick => ({ kind: 'edge' as const, ...pick })),
			...this.workspace.sceneSelection.map(pick => this.faceTarget(pick)),
		];
		const construction = this.workspace.construction.selectedConstructionId;
		if (construction !== undefined && this.workspace.view.measureConstructionPoint(construction)) {
			initial.push({ kind: 'construction', id: construction });
		}
		for (const target of initial) {
			if (!target || this.targets.some(pick => sameTarget(pick, target))) continue;
			this.targets.push(target);
			if (this.targets.length === 2) break;
		}
		this.activeSlot = this.targets.length ? 1 : 0;
		this.workspace.currentUnion = undefined;
		this.workspace.tool = 'measure';
		this.workspace.updateInspector(false);
	}

	close(): void {
		if (this.workspace.tool !== 'measure') return;
		this.workspace.tool = 'select';
		this.workspace.updateInspector(false);
		this.toolButton.focus();
	}

	pick(target: MeasureTarget): void {
		if (!this.active) return;
		const position = this.targets.findIndex(current => sameTarget(current, target));
		if (position >= 0) {
			this.activeSlot = position as Slot;
			this.render();
			return;
		}
		this.targets[this.activeSlot] = target;
		const next = this.activeSlot === 0 ? 1 : 0;
		this.activeSlot = this.targets[next] ? 1 : next;
		this.refresh();
	}

	pickConstruction(id: number): void {
		if (this.workspace.view?.measureConstructionPoint(id)) this.pick({ kind: 'construction', id });
	}

	private resolve(target: MeasureTarget): MeasurePick | undefined {
		if (target.kind === 'construction') {
			const point = this.workspace.view?.measureConstructionPoint(target.id);
			return point ? { kind: 'point', point } : undefined;
		}
		const visibility = this.workspace.visibility.bodies;
		const body = this.workspace.modelBuild.bodies.find(candidate => candidate.id === target.body);
		if (!body || !visibility.group || visibility.hidden.has(target.body)) return;
		if (target.kind === 'face' && !body.faceKeys.some(face => sameFace(face, target.face))) return;
		if ((target.kind === 'edge' || target.kind === 'vertex')
			&& !body.edges.some(edge => edge && sameEdge(edge, target.edge))) return;
		return target;
	}

	refresh(): void {
		if (!this.active) {
			if (this.targets.length || this.requestKey !== undefined) {
				this.request++;
				this.requestKey = undefined;
				this.targets = [];
				this.report = undefined;
				this.metricId = undefined;
			}
			this.workspace.view?.setMeasure(undefined);
			return;
		}
		const model = this.workspace.modelBuild;
		const ready = model.filletBaseRevision === model.revision;
		const picks: MeasurePick[] = [];
		let awaitingModel = false;
		for (const slot of slots) {
			const target = this.targets[slot];
			if (!target) continue;
			const pick = this.resolve(target);
			if (pick) {
				picks.push(pick);
				awaitingModel ||= pick.kind !== 'point' && !ready;
			} else if (ready || !model.bodies.length || target.kind === 'construction'
				|| !this.workspace.visibility.bodies.group || this.workspace.visibility.bodies.hidden.has(target.body)) {
				this.targets[slot] = undefined;
				this.activeSlot = slot;
			} else {
				awaitingModel = true;
			}
		}
		const key = JSON.stringify([model.revision, awaitingModel, this.targets, picks]);
		if (key === this.requestKey) return;
		this.requestKey = key;
		const request = ++this.request;
		const revision = model.revision;
		this.report = undefined;
		this.metricId = undefined;
		this.copyStatus.textContent = '';
		this.message = awaitingModel ? 'The current model is unavailable for measurement.' : picks.length ? 'Measuring…' : '';
		this.render();
		if (awaitingModel || !picks.length) return;
		void this.workspace.modelWorker.measure(revision, picks).then(report => {
			if (request !== this.request || !this.active || this.workspace.modelBuild.revision !== revision) return;
			this.report = report;
			this.message = picks.length === 2 && picks.every(pick => pick.kind !== 'body') && !report.minimum
				? 'Minimum distance is unavailable for this pair.' : '';
			this.render();
		}, error => {
			if (request !== this.request || !this.active || this.workspace.modelBuild.revision !== revision) return;
			this.message = error instanceof Error ? error.message : 'Measurement unavailable.';
			this.render();
		});
	}

	private name(target: MeasureTarget): string {
		if (target.kind === 'construction') return this.workspace.construction.constructionEntry(target.id)?.name ?? 'Construction point';
		const name = this.workspace.bodyName(target.body);
		if (target.kind === 'body') return name;
		return target.kind[0].toUpperCase() + target.kind.slice(1) + ' · ' + name;
	}

	private render(): void {
		if (!this.active) return;
		const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.measureMetric : undefined;
		const items: Metric[][] = [];
		const markers: Point3[] = [];
		let index = 0;
		for (const slot of slots) {
			const target = this.targets[slot];
			const controls = this.selections[slot];
			controls.pick.textContent = target ? this.name(target) : 'Select';
			controls.pick.title = controls.pick.textContent;
			controls.pick.classList.toggle('empty', !target);
			controls.pick.setAttribute('aria-pressed', String(this.activeSlot === slot));
			controls.pick.setAttribute('aria-label', `Selection ${slot + 1}: ${controls.pick.textContent}`);
			controls.clear.hidden = !target;
			const item = target ? this.report?.items[index++] : undefined;
			const values: Metric[] = [];
			items.push(values);
			if (!item) continue;
			const bodyAnchor = target?.kind === 'body' ? this.workspace.view?.bodyCenter(target.body) : undefined;
			const point = item.anchor ?? bodyAnchor;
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
				add('diameter', 'Diameter', item.radius * 2, 'mm', { label: 'Ø' + measureValue(item.radius * 2), line: [other, rim], direct: true });
				add('radius', 'Radius', item.radius, 'mm', { label: 'R' + measureValue(item.radius), line: item.radial, direct: true });
			}
			if (item.arcAngle) add('arc', 'Arc Angle', item.arcAngle.value, '°', { angle: item.arcAngle });
			add('volume', 'Volume', item.volume === null ? null : item.volume / 1000, 'cm³');
		}
		const results: Metric[] = [];
		const addDistance = (id: string, label: string, distance: MeasureDistance | null | undefined) => {
			if (!distance) return;
			const value = measureValue(distance.value);
			results.push({ id, label, value, distance, annotation: { label: value, line: [distance.from, distance.to] } });
		};
		addDistance('minimum', 'Minimum Distance', this.report?.minimum);
		const centerKind = this.report?.centerKind;
		addDistance('center', centerKind === 'axes' ? 'Axis to Axis' : centerKind === 'axisCenter' ? 'Center to Axis' : 'Center to Center', this.report?.centerDistance);
		if (this.report?.angle) {
			const angle = this.report.angle;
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
		for (const slot of slots) this.renderRows(this.selections[slot].metrics, items[slot], active);
		if (focused) this.panel.querySelector<HTMLElement>(`[data-measure-metric="${focused}"]`)?.focus({ preventScroll: true });
		this.clearButton.disabled = !this.targets.some(Boolean);
		this.status.textContent = this.message || (!this.targets.some(Boolean)
			? 'Select geometry in the model or a body in the tree.'
			: this.targets.filter(Boolean).length === 1 && !this.targets.some(target => target?.kind === 'body')
				? 'Select a second object to compare.' : '');
		this.workspace.view?.setMeasure({
			filter: this.filter.value as MeasureFilter,
			targets: this.targets.filter((target): target is MeasureTarget => Boolean(target)),
			annotation: annotation && { ...annotation, axes: this.xyz.checked && distance ? [distance.from, distance.to] : undefined },
			markers,
		});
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
					this.render();
				}
				if (!navigator.clipboard) {
					this.copyStatus.textContent = 'Clipboard unavailable.';
					return;
				}
				void navigator.clipboard.writeText(metric.value).then(
					() => { if (this.active) this.copyStatus.textContent = `Copied ${metric.value}`; },
					() => { if (this.active) this.copyStatus.textContent = 'Clipboard unavailable.'; },
				);
			};
			row.append(label, value);
			return row;
		}));
	}
}
