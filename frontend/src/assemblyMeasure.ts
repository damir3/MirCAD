import { Box3, type Matrix4, Vector3 } from 'three';
import { sameMeasureTarget, type AssemblyMeasureState, type AssemblyMeasureTarget } from './assemblyMeasureLayer';
import { MeasurePanel, measureSlots as slots, type MeasureSlot, type MeasureSlotView } from './measurePanel';
import type { MeasurePlacement, MeasureReport, PlacedMeasurePick } from './measureProtocol';
import type { Point3 } from './modelProtocol';
import type { PartBuild } from './partBuildService';

export interface AssemblyMeasureContext {
	/** The components that show, by id, and their parts. */
	shown(): ReadonlyMap<number, { part: number }>;
	/** A part's newest build, and whether it is up to date. */
	build(part: number): { build: PartBuild; done: boolean } | undefined;
	/** Where a component stands as it shows. */
	matrix(occurrence: number): Matrix4 | undefined;
	/** The density of a body's material in g/cm³, when it has one. */
	density(part: number, body: number): number | undefined;
	componentName(occurrence: number): string;
	/** A body's name in its part, when the part has more than one. */
	bodyName(part: number, body: number): string | undefined;
	measure(records: Uint8Array[], placements: MeasurePlacement[], picks: PlacedMeasurePick[]): Promise<MeasureReport>;
	setView(state: AssemblyMeasureState | undefined): void;
}

const kinds = { face: 'Face', edge: 'Edge', vertex: 'Vertex', center: 'Center', body: 'Body' } as const;

/**
 * Measure in Assembly: two selections on placed components, measured where the components stand,
 * in the panel Model's Measure uses.
 */
export class AssemblyMeasure {
	private readonly view: MeasurePanel;
	private open = false;
	private targets: [AssemblyMeasureTarget?, AssemblyMeasureTarget?] = [];
	private activeSlot: MeasureSlot = 0;
	private requestKey: string | undefined;
	private request = 0;
	/** What the report measured, apart from where the components stand. */
	private selectionKey: string | undefined;
	/** A measurement is under way; `queued` when components moved meanwhile and it must run again. */
	private running = false;
	private queued = false;
	private report: MeasureReport | undefined;
	private message = '';

	constructor(prefix: string, private readonly context: AssemblyMeasureContext, private readonly onClose: () => void) {
		this.view = new MeasurePanel(prefix, {
			close: () => this.onClose(),
			clear: () => {
				this.targets = [];
				this.activeSlot = 0;
				this.refresh();
			},
			changed: () => this.render(),
			pickSlot: slot => {
				this.activeSlot = slot;
				this.render();
			},
			clearSlot: slot => {
				this.targets[slot] = undefined;
				this.activeSlot = slot;
				this.refresh();
			},
		});
	}

	get panel(): HTMLElement {
		return this.view.panel;
	}

	get active(): boolean {
		return this.open;
	}

	/** Start measuring; the selected components' bodies fill the selections, when they have one body. */
	start(selected: readonly number[]): void {
		this.open = true;
		this.targets = [];
		for (const occurrence of selected) {
			const part = this.context.shown().get(occurrence)?.part;
			const bodies = part === undefined ? [] : this.context.build(part)?.build.bodies ?? [];
			if (bodies.length === 1) this.targets.push({ kind: 'body', occurrence, body: bodies[0].id });
			if (this.targets.length === 2) break;
		}
		this.activeSlot = this.targets.length ? 1 : 0;
		this.requestKey = this.selectionKey = undefined;
		this.report = undefined;
		this.running = this.queued = false;
		this.refresh();
	}

	stop(): void {
		if (!this.open) return;
		this.open = false;
		this.targets = [];
		this.report = undefined;
		this.requestKey = this.selectionKey = undefined;
		this.request++;
		this.running = this.queued = false;
		this.view.reset();
		this.context.setView(undefined);
	}

	pick(target: AssemblyMeasureTarget): void {
		if (!this.open) return;
		const position = this.targets.findIndex(current => sameMeasureTarget(current, target));
		if (position >= 0) {
			this.activeSlot = position as MeasureSlot;
			this.render();
			return;
		}
		this.targets[this.activeSlot] = target;
		const next = this.activeSlot === 0 ? 1 : 0;
		this.activeSlot = this.targets[next] ? 1 : next;
		this.refresh();
	}

	/** Whether a target still names something that shows: its component, body, face or edge. */
	private valid(target: AssemblyMeasureTarget): boolean {
		const part = this.context.shown().get(target.occurrence)?.part;
		const body = part === undefined ? undefined : this.context.build(part)?.build.bodies.find(entry => entry.id === target.body);
		if (!body?.mesh || !this.context.matrix(target.occurrence)) return false;
		if (target.kind === 'center') return !!body.arcCenters?.[target.edge];
		if (target.kind === 'face') return target.face < body.faceKeys.length;
		if (target.kind === 'edge' || target.kind === 'vertex') return target.edge < body.edges.length;
		return true;
	}

	/** Measure again when the selections, the parts or where the components stand changed. */
	refresh(): void {
		if (!this.open) return;
		for (const slot of slots) {
			const target = this.targets[slot];
			if (target && !this.valid(target)) {
				this.targets[slot] = undefined;
				this.activeSlot = slot;
			}
		}
		const targets = this.targets.filter((target): target is AssemblyMeasureTarget => Boolean(target));
		const building = targets.some(target => {
			const part = this.context.shown().get(target.occurrence)!.part;
			return !this.context.build(part)?.done;
		});
		const records: Uint8Array[] = [];
		const placements: MeasurePlacement[] = [];
		const picks: PlacedMeasurePick[] = [];
		const missing: string[] = [];
		for (const target of targets) {
			const part = this.context.shown().get(target.occurrence)!.part;
			const build = this.context.build(part)?.build;
			if (target.kind === 'center') {
				const center = build?.bodies.find(body => body.id === target.body)?.arcCenters?.[target.edge];
				if (!center) missing.push(this.name(target));
				else picks.push({ kind: 'point', point: new Vector3(...center).applyMatrix4(this.context.matrix(target.occurrence)!).toArray() });
				continue;
			}
			const record = build?.records?.get(target.body);
			if (!record) {
				missing.push(this.name(target));
				continue;
			}
			let body = records.indexOf(record);
			if (body < 0) body = records.push(record) - 1;
			const pose = this.context.matrix(target.occurrence)!.elements.slice();
			let placement = placements.findIndex(entry => entry.body === body && entry.pose.every((value, index) => value === pose[index]));
			if (placement < 0) placement = placements.push({ body, pose }) - 1;
			const { kind } = target;
			picks.push(kind === 'body' ? { kind, body: placement }
				: kind === 'face' ? { kind, body: placement, face: target.face }
					: kind === 'edge' ? { kind, body: placement, edge: target.edge }
						: { kind, body: placement, edge: target.edge, end: target.end });
		}
		const selection = JSON.stringify([this.targets, building, records.map(record => record.byteLength), missing]);
		const key = JSON.stringify([selection, placements, picks]);
		if (key === this.requestKey) {
			this.render();
			return;
		}
		// Only components moved: keep the values shown until the new ones come, one measurement at a time.
		const moved = selection === this.selectionKey && Boolean(this.report);
		if (moved && this.running) {
			this.queued = true;
			return;
		}
		this.requestKey = key;
		this.selectionKey = selection;
		const request = ++this.request;
		this.queued = false;
		if (!moved) {
			this.report = undefined;
			this.view.reset();
			this.message = building ? 'Wait for the parts to build.' : missing.length ? `${missing.join(', ')} cannot be measured.`
				: picks.length ? 'Measuring…' : '';
		}
		this.render();
		if (building || missing.length || !picks.length) return;
		this.running = true;
		void this.context.measure(records, placements, picks).then(report => {
			if (request !== this.request) return;
			this.report = report;
			this.message = picks.length === 2 && picks.every(pick => pick.kind !== 'body') && !report.minimum
				? 'Minimum distance is unavailable for this pair.' : '';
			this.render();
		}, error => {
			if (request !== this.request) return;
			this.report = undefined;
			this.message = error instanceof Error ? error.message : 'Measurement unavailable.';
			this.render();
		}).finally(() => {
			if (request !== this.request) return;
			this.running = false;
			if (this.queued) {
				this.queued = false;
				this.refresh();
			}
		});
	}

	/** The middle of a body's bounds where its component stands, for its volume's label. */
	private bodyCenter(target: AssemblyMeasureTarget): Point3 | undefined {
		const part = this.context.shown().get(target.occurrence)?.part;
		const positions = part === undefined ? undefined : this.context.build(part)?.build.bodies.find(entry => entry.id === target.body)?.mesh?.positions;
		const matrix = this.context.matrix(target.occurrence);
		if (!positions?.length || !matrix) return;
		const bounds = new Box3();
		const point = new Vector3();
		for (let index = 0; index < positions.length; index += 3) bounds.expandByPoint(point.fromArray(positions, index));
		return bounds.getCenter(point).applyMatrix4(matrix).toArray() as Point3;
	}

	private density(target: AssemblyMeasureTarget): number | undefined {
		const part = this.context.shown().get(target.occurrence)?.part;
		return part === undefined ? undefined : this.context.density(part, target.body);
	}

	private name(target: AssemblyMeasureTarget): string {
		const part = this.context.shown().get(target.occurrence)?.part;
		const body = part === undefined ? undefined : this.context.bodyName(part, target.body);
		const owner = [this.context.componentName(target.occurrence), body].filter(Boolean).join(' · ');
		return target.kind === 'body' ? owner : `${kinds[target.kind]} · ${owner}`;
	}

	private render(): void {
		if (!this.open) return;
		const view = (target: AssemblyMeasureTarget | undefined): MeasureSlotView | undefined => target && {
			name: this.name(target),
			body: target.kind === 'body',
			anchor: target.kind === 'body' ? this.bodyCenter(target) : undefined,
			density: target.kind === 'body' ? this.density(target) : undefined,
		};
		const shown = this.view.render({
			slots: [view(this.targets[0]), view(this.targets[1])],
			activeSlot: this.activeSlot,
			report: this.report,
			message: this.message,
			emptyHint: 'Select geometry on a component.',
		});
		this.context.setView({
			filter: this.view.filterValue,
			targets: this.targets.filter((target): target is AssemblyMeasureTarget => Boolean(target)),
			annotation: shown.annotation,
			markers: shown.markers,
			massCenters: shown.massCenters,
		});
	}
}
