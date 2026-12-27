import { button } from './dom';
import { placedPoint } from './meshReference';
import type { MeasurePick, MeasureReport, MeasureTarget } from './measureProtocol';
import { MeasurePanel, measureSlots as slots, type MeasureSlot as Slot, type MeasureSlotView } from './measurePanel';
import { sameEdge, type BodyPick } from './modelProtocol';
import { faceIndices, sameFace } from './modelInputs';
import { resolveBodyMaterials } from './materials';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	'bodyName' | 'construction' | 'currentUnion' | 'documents' | 'finishInlineRename' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'references' | 'sceneSelection' | 'selectedEdges'
	| 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;


function sameTarget(a: MeasureTarget | undefined, b: MeasureTarget | undefined): boolean {
	if (!a || !b || a.kind !== b.kind) return a === b;
	if (a.kind === 'construction' && b.kind === 'construction') return a.id === b.id;
	if (a.kind === 'meshPoint' && b.kind === 'meshPoint') return a.reference === b.reference && a.point.every((value, axis) => value === b.point[axis]);
	if (!('body' in a) || !('body' in b) || a.body !== b.body) return false;
	if (a.kind === 'center' && b.kind === 'center') return a.key && b.key ? sameEdge(a.key, b.key) : a.index === b.index;
	if (a.kind === 'face' && b.kind === 'face') return sameFace(a.face, b.face);
	if (a.kind === 'edge' && b.kind === 'edge') return sameEdge(a.edge, b.edge);
	if (a.kind === 'vertex' && b.kind === 'vertex') return a.end === b.end && sameEdge(a.edge, b.edge);
	return a.kind === 'body' && b.kind === 'body';
}

export class MeasureController {
	readonly toolButton = button('measure-tool');
	private readonly view: MeasurePanel;
	private targets: [MeasureTarget?, MeasureTarget?] = [];
	private activeSlot: Slot = 0;
	private requestKey: string | undefined;
	private request = 0;
	private report: MeasureReport | undefined;
	private message = '';

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.active ? this.close() : this.open();
		this.view = new MeasurePanel('measure', {
			close: () => this.close(),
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
		if (!this.workspace.modelTools.canOpen('measure') || this.workspace.sketchSession.phase !== 'model' || !this.workspace.view) return;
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
		if (target.kind === 'meshPoint') {
			const { references } = this.workspace.visibility;
			const item = references.group && !references.hidden.has(target.reference) ? this.workspace.references.entry(target.reference) : undefined;
			return item && { kind: 'point', point: placedPoint(target.point, item) };
		}
		const visibility = this.workspace.visibility.bodies;
		const body = this.workspace.modelBuild.bodies.find(candidate => candidate.id === target.body);
		if (!body || !visibility.group || visibility.hidden.has(target.body)) return;
		if (target.kind === 'center') {
			const key = target.key;
			const index = key ? body.edges.findIndex(edge => edge && sameEdge(edge, key)) : target.index;
			const point = body.arcCenters?.[index];
			return point ? { kind: 'point', point } : undefined;
		}
		if (target.kind === 'face' && !faceIndices(body, target.face).length) return;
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
				this.view.reset();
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
			} else if (ready || !model.bodies.length || target.kind === 'construction' || target.kind === 'meshPoint'
				|| !this.workspace.visibility.bodies.group || this.workspace.visibility.bodies.hidden.has(target.body)) {
				this.targets[slot] = undefined;
				this.activeSlot = slot;
			} else {
				awaitingModel = true;
			}
		}
		const key = JSON.stringify([model.revision, awaitingModel, this.targets, picks]);
		if (key === this.requestKey) {
			// A material, and so the mass, may have changed.
			this.render();
			return;
		}
		this.requestKey = key;
		const request = ++this.request;
		const revision = model.revision;
		this.report = undefined;
		this.view.reset();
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
		if (target.kind === 'meshPoint') return `Point · ${this.workspace.references.entry(target.reference)?.name ?? 'Reference'}`;
		const name = this.workspace.bodyName(target.body);
		if (target.kind === 'body') return name;
		return target.kind[0].toUpperCase() + target.kind.slice(1) + ' · ' + name;
	}

	private render(): void {
		if (!this.active) return;
		const { project } = this.workspace.documents;
		const materials = resolveBodyMaterials(project.bodyMaterials, project.materials);
		const view = (target: MeasureTarget | undefined): MeasureSlotView | undefined => target && {
			name: this.name(target),
			body: target.kind === 'body',
			anchor: target.kind === 'body' ? this.workspace.view?.bodyCenter(target.body) : undefined,
			density: target.kind === 'body' ? materials?.[target.body]?.density : undefined,
		};
		const shown = this.view.render({
			slots: [view(this.targets[0]), view(this.targets[1])],
			activeSlot: this.activeSlot,
			report: this.report,
			message: this.message,
			emptyHint: 'Select geometry in the model or a body in the tree.',
		});
		this.workspace.view?.setMeasure({
			filter: this.view.filterValue,
			targets: this.targets.filter((target): target is MeasureTarget => Boolean(target)),
			annotation: shown.annotation,
			markers: shown.markers,
			massCenters: shown.massCenters,
		});
	}
}
