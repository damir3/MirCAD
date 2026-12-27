import { comparisonGradient, distanceDigits, signedDistance, type ComparisonView } from './comparisonLayer';
import { button, element, input, segmented } from './dom';
import { summarize, type DeviationSummary, type Deviations } from './meshCompare';
import type { MeshOperations, PlacedMesh } from './meshProtocol';
import type { MeshReference } from './meshReference';
import type { CurvedMesh } from './modelProtocol';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'currentUnion' | 'documents' | 'featureValueControls' | 'finishInlineRename' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'sceneSelection' | 'selectedBodyIds'
	| 'selectedEdges' | 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

type Paint = ComparisonView['paint'];

const hints: Record<Paint, string> = {
	body: 'The body is colored by its distance to the mesh. What only the mesh has does not show: color the mesh for that.',
	mesh: 'The mesh is colored by its distance to the body. What only the body has does not show: color the body for that.',
};
const bodies = (count: number) => `${count} ${count === 1 ? 'body' : 'bodies'}`;

/** Compare with Reference: how far bodies are from the meshes that they were built after. */
export class CompareController {
	readonly toolButton = button('compare-tool');
	readonly panel = element<HTMLFormElement>('compare-panel');
	private readonly paint = segmented<Paint>('compare-paint');
	private readonly toleranceField = input('compare-tolerance');
	private readonly rangeField = input('compare-range');
	private tolerance = 0.05;
	private range = 0;
	/** What was found in the model at `revision`, by what was compared with what. */
	private results: { revision?: number; meshes: Map<number, CurvedMesh | Error>; found: Map<string, Deviations | Error> } = { meshes: new Map(), found: new Map() };
	private summary: { key: string; value: DeviationSummary } | undefined;
	private loading = false;
	private progress: number | undefined;
	private shown = false;

	constructor(private readonly workspace: Workspace, private readonly mesh: Pick<MeshOperations, 'compareBody' | 'compareMesh'>) {
		this.toolButton.onclick = () => this.workspace.tool === 'compare' ? this.close() : this.open();
		button('compare-close').onclick = () => this.close();
		this.panel.onsubmit = event => event.preventDefault();
		this.paint.onchange = () => this.refresh();
		for (const field of [this.toleranceField, this.rangeField]) field.oninput = () => this.refresh();
	}

	private open(): void {
		if (!this.workspace.modelTools.canOpen('compare') || this.workspace.sketchSession.phase !== 'model' || !this.workspace.view) return;
		this.workspace.finishInlineRename(true, false);
		this.workspace.sceneSelection = this.workspace.selectedBodyIds().map(body => ({ body }));
		this.workspace.selectedEdges = [];
		this.workspace.currentUnion = undefined;
		this.workspace.tool = 'compare';
		this.workspace.updateInspector(false);
	}

	private close(): void {
		if (this.workspace.tool !== 'compare') return;
		this.workspace.tool = 'select';
		this.workspace.updateInspector(false);
		this.toolButton.focus();
	}

	/** The bodies do not show then, so that there is none to click. */
	get colorsMesh(): boolean {
		return this.paint.value === 'mesh';
	}

	/** Compare a body, or leave it out. Without any all visible bodies are compared. */
	pickBody(body: number): void {
		const { sceneSelection } = this.workspace;
		this.workspace.sceneSelection = sceneSelection.some(pick => pick.body === body)
			? sceneSelection.filter(pick => pick.body !== body) : [...sceneSelection, { body }];
		this.workspace.updateInspector(false);
	}

	/** The revision of the model on display, unless a newer one is being built. */
	private get revision(): number | undefined {
		const { solidRevision, revision } = this.workspace.modelBuild;
		return solidRevision === revision ? solidRevision : undefined;
	}

	private targets(): { ids: number[]; chosen: boolean; meshes: MeshReference[] } {
		const { documents, modelBuild, visibility } = this.workspace;
		const visible = modelBuild.bodies.map(body => body.id).filter(id => visibility.bodies.group && !visibility.bodies.hidden.has(id));
		const selected = new Set(this.workspace.selectedBodyIds());
		const chosen = visible.filter(id => selected.has(id));
		const meshes = (documents.project.references ?? []).filter(({ id }) => visibility.references.group && !visibility.references.hidden.has(id));
		return { ids: chosen.length ? chosen : visible, chosen: chosen.length > 0, meshes };
	}

	/** What is colored now, with the key of its result. */
	private wanted(): { id: number; key: string; bodies: number[]; meshes: MeshReference[] }[] {
		const { ids, meshes } = this.targets();
		if (!ids.length || !meshes.length) return [];
		const place = ({ id, mesh, pose, scale }: MeshReference) => [id, mesh, pose, scale];
		return this.paint.value === 'body'
			? ids.map(id => ({ id, key: JSON.stringify(['body', id, meshes.map(place)]), bodies: [id], meshes }))
			: meshes.map(item => ({ id: item.id, key: JSON.stringify(['mesh', place(item), ids]), bodies: ids, meshes: [item] }));
	}

	/** The next thing to work out, as the panel is now. */
	private request(): (() => Promise<void>) | undefined {
		const { revision, results } = this;
		if (this.workspace.tool !== 'compare' || revision === undefined || results.revision !== revision) return;
		const failure = (error: unknown) => error instanceof Error ? error : new Error(String(error));
		const next = this.wanted().find(({ key }) => !results.found.has(key));
		if (!next) return;
		const missing = next.bodies.find(id => !results.meshes.has(id));
		if (missing !== undefined) {
			return async () => {
				results.meshes.set(missing, await this.workspace.modelWorker.curvedMesh(revision, missing).catch(failure));
			};
		}
		const surfaces = next.bodies.map(id => ({ id, mesh: results.meshes.get(id)! }));
		const failed = surfaces.find(({ mesh }) => mesh instanceof Error);
		if (failed) return async () => { results.found.set(next.key, failed.mesh as Error); };
		const sent = surfaces.map(({ id, mesh }) => {
			const { positions, normals, indices } = mesh as CurvedMesh;
			return { positions, normals, indices, closed: this.workspace.modelBuild.bodies.find(body => body.id === id)?.kind !== 'surface' };
		});
		const placed = next.meshes.map(({ mesh: hash, pose, scale }): PlacedMesh => ({ hash, pose: structuredClone(pose), scale }));
		const progress = (share: number) => {
			this.progress = share;
			this.showStatus();
		};
		return async () => {
			this.progress = 0;
			this.showStatus();
			const work = this.paint.value === 'body' ? this.mesh.compareBody(sent[0], placed, progress) : this.mesh.compareMesh(placed[0], sent, progress);
			results.found.set(next.key, await work.catch(failure));
			this.progress = undefined;
		};
	}

	/** Work out what is missing, one thing at a time, so that a change of the model or the panel counts at once. */
	private async load(): Promise<void> {
		if (this.loading) return;
		this.loading = true;
		try {
			for (let next = this.request(); next; next = this.request()) {
				await next();
				this.render();
			}
		} finally {
			this.loading = false;
			this.progress = undefined;
			this.render();
		}
	}

	refresh(): void {
		if (this.workspace.tool !== 'compare') {
			if (this.shown) this.workspace.view?.setComparison(undefined);
			this.shown = false;
			this.results = { meshes: new Map(), found: new Map() };
			this.summary = undefined;
			return;
		}
		const { revision } = this;
		if (this.results.revision !== revision) this.results = { revision, meshes: new Map(), found: new Map() };
		this.render();
		void this.load();
	}

	private render(): void {
		if (this.workspace.tool !== 'compare') return;
		const { featureValueControls } = this.workspace;
		const paint = this.paint.value;
		// While a value is being typed the last good one stays.
		const tolerance = featureValueControls.number(this.toleranceField);
		if (tolerance > 0) this.tolerance = tolerance;
		const typed = featureValueControls.number(this.rangeField);
		this.range = typed > this.tolerance ? typed : this.tolerance * 10;
		this.rangeField.placeholder = `${Number((this.tolerance * 10).toPrecision(6))} mm`;
		const wanted = this.revision === undefined ? [] : this.wanted();
		const ready = wanted.flatMap(({ id, key }) => {
			const surface = this.results.found.get(key);
			return surface && !(surface instanceof Error) ? [{ id, key, surface }] : [];
		});
		const complete = wanted.length > 0 && ready.length === wanted.length;
		const key = complete ? JSON.stringify([this.tolerance, ready.map(entry => entry.key)]) : '';
		if (!complete) this.summary = undefined;
		else if (this.summary?.key !== key) this.summary = { key, value: summarize(ready.map(({ surface }) => surface), this.tolerance) };
		const summary = this.summary?.value;
		const spots = [summary?.above, summary?.below].flatMap(worst => worst && Math.abs(worst.value) > this.tolerance ? [worst.at] : []);
		this.workspace.view?.setComparison({ paint, surfaces: ready.map(({ id, surface }) => ({ id, surface })), tolerance: this.tolerance, range: this.range, spots });
		this.shown = true;
		element('compare-hint').textContent = hints[paint];
		element('compare-legend-colors').style.background = comparisonGradient(this.tolerance, this.range);
		element('compare-legend-low').textContent = signedDistance(-this.range);
		element('compare-legend-high').textContent = signedDistance(this.range);
		element('compare-results').hidden = !summary;
		if (summary) {
			element('compare-above').textContent = signedDistance(summary.above?.value ?? 0);
			element('compare-below').textContent = signedDistance(summary.below?.value ?? 0);
			element('compare-mean').textContent = `${distanceDigits.format(summary.mean)} mm`;
			// Rounding must not make a whole of almost everything.
			element('compare-within').textContent = `${summary.within >= 1 - 1e-9 ? 100 : Math.min(99.9, Math.floor(summary.within * 1000) / 10)} %`;
		}
		this.showStatus();
	}

	private showStatus(): void {
		if (this.workspace.tool !== 'compare') return;
		const { ids, chosen, meshes } = this.targets();
		const wanted = this.revision === undefined ? [] : this.wanted();
		const failed = wanted.map(({ key }) => this.results.found.get(key)).find(result => result instanceof Error);
		const waiting = wanted.some(({ key }) => !this.results.found.has(key));
		element('compare-status').textContent = this.revision === undefined ? 'Wait for the model to build.'
			: !ids.length ? 'Show a body to compare it.'
				: !meshes.length ? 'Show a mesh to compare with it.'
					: [
						waiting ? `Comparing… ${Math.floor((this.progress ?? 0) * 100)} %` : failed ? `It could not be compared: ${failed.message}` : '',
						chosen ? `Only ${bodies(ids.length)}: click ${ids.length === 1 ? 'it' : 'them'} again for all.`
							: ids.length > 1 && this.paint.value === 'body' ? 'All visible bodies. Click a body to compare only it.' : '',
					].filter(Boolean).join(' ');
	}
}
