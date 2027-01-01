import { flatSize, sheetFileName } from './bendTable';
import { setBlocked, waitFor } from './blocked';
import { download } from './browserFiles';
import { cutPattern, dxfStarted } from './cutPath';
import { button, element, input, segmented } from './dom';
import { sheetDxf } from './flatDxf';
import type { FlatPattern, SketchPlane } from './modelProtocol';
import type { NestRunner } from './nestRunner';
import { laidPatterns, nestDefaults, nestInput, nestOutdated, nestPlane, nestProblem, nestSnapshot, nestStamp } from './nestSketch';
import { maxNestParts, type NestLayout, type NestTurns } from './nesting';
import { errorMessage } from './parameters';
import type { Nest, SketchFeature } from './project';
import { resolveSheetRule } from './sheetRule';
import type { SketchResolver } from './sketchResolver';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber' | 'history' | 'modelBuild' | 'modelTools'
	| 'newId' | 'profileRequestSeq' | 'profileSelection' | 'sceneSelection' | 'selectedBodyIds' | 'selectedEdges' | 'selectedFeatureId' | 'show'
	| 'sketchFeatureIndex' | 'sketchPlaneFrame' | 'sketchSession' | 'timeline' | 'tool' | 'updateDraftProjection' | 'updateInspector' | 'updateSketchViewport' | 'view'
>;

const shown = (value: number, digits = 2) => String(Number(value.toFixed(digits)));

/** Tells what a layout has: the parts that lie on the sheet, and how much of it they take. */
export function nestSummary({ places, left, used }: NestLayout): string {
	const total = places.length + left.reduce((sum, count) => sum + count, 0);
	return `${places.length} of ${total} ${total === 1 ? 'part' : 'parts'}, ${shown(used * 100, 1)}% used`;
}

/** Tells which parts are not on the sheet and why. */
export function nestLeftover({ left, oversize }: NestLayout, name: (part: number) => string): string {
	return left.flatMap((count, part) => !count ? [] : oversize.includes(part) ? [`${name(part)} is larger than the sheet.`] : [`${count} of ${name(part)} left over.`]).join(' ');
}

/** Nest: flat patterns of the part laid out on a sheet, as a sketch and a DXF. */
export class NestController {
	readonly toolButton = button('nest-tool');
	readonly form = element<HTMLFormElement>('nest-settings');
	private readonly ok = button('nest-ok');
	private readonly dxf = button('nest-dxf');
	private readonly list = element('nest-parts');
	private readonly fields = { width: input('nest-width'), height: input('nest-height'), gap: input('nest-gap'), margin: input('nest-margin') };
	private readonly turns = segmented<NestTurns>('nest-turns');
	private readonly result = element('nest-result');
	private readonly leftover = element('nest-leftover');
	private editing = false;
	/** The saved sketch being laid out again. */
	sketch: SketchFeature | undefined;
	private plane: SketchPlane | undefined;
	private framing = false;
	private rows: { pattern: number; name: HTMLElement; size: HTMLElement; quantity: HTMLInputElement }[] = [];
	private preview: { key: string; nest: Nest; flats: FlatPattern[]; layout?: NestLayout; failure?: string } | undefined;
	/** The sketch is being made. */
	private applying = false;

	constructor(private readonly workspace: Workspace, private readonly runner: NestRunner, private readonly resolver: Pick<SketchResolver, 'resolve'>) {
		this.toolButton.onclick = () => this.begin();
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
		for (const field of Object.values(this.fields)) field.oninput = () => this.sync();
		this.turns.onchange = () => this.sync();
		this.list.oninput = () => this.sync();
		this.dxf.onclick = () => this.save();
		this.form.onsubmit = event => {
			event.preventDefault();
			void this.apply();
		};
	}

	private readonly pattern = (id: number): FlatPattern | undefined => this.workspace.modelBuild.bodies.find(body => body.id === id)?.flat;

	/** Whether the part changed since a nest was made. */
	outdated({ nest }: SketchFeature): boolean {
		return Boolean(nest && nestOutdated(nest, this.pattern));
	}

	/** How many of the part there are to make. */
	private needed(): number {
		const { activePartId, assembly } = this.workspace.documents;
		return Math.min(maxNestParts, assembly?.occurrences.filter(({ part, suppressed }) => part === activePartId && !suppressed).length || 1);
	}

	begin(sketch?: SketchFeature): void {
		const { workspace } = this;
		if (!workspace.modelTools.canOpen('nest', Boolean(sketch)) || (workspace.tool === 'nest' && this.sketch === sketch)) return;
		const picked = workspace.selectedBodyIds().filter(id => this.pattern(id));
		this.close();
		workspace.timeline.stopPlayback();
		workspace.profileRequestSeq++;
		workspace.currentUnion = undefined;
		workspace.currentId = sketch?.id;
		workspace.selectedFeatureId = undefined;
		workspace.profileSelection = [];
		workspace.sceneSelection = [];
		workspace.selectedEdges = [];
		workspace.tool = 'nest';
		this.editing = true;
		this.sketch = sketch;
		this.framing = !sketch;
		const flats = workspace.modelBuild.bodies.flatMap(({ id, flat }) => flat ? [{ id, flat }] : []);
		const { size, gap, margin, turns } = sketch?.nest ?? nestDefaults;
		this.plane = sketch ? workspace.sketchPlaneFrame(sketch) : this.freePlane();
		this.fields.width.value = String(size[0]);
		this.fields.height.value = String(size[1]);
		this.fields.gap.value = String(gap);
		this.fields.margin.value = String(margin);
		this.turns.value = turns;
		// A sheet has one thickness.
		const thickness = (flats.find(({ id }) => picked.includes(id)) ?? flats[0])?.flat.thickness;
		const quantity = ({ id, flat }: typeof flats[number]) => sketch?.nest ? sketch.nest.parts.find(({ pattern }) => pattern === id)?.quantity ?? 0
			: picked.length && !picked.includes(id) || Math.abs(flat.thickness - thickness) > 1e-6 ? 0 : this.needed();
		const missing = sketch?.nest?.parts.filter(({ pattern }) => !flats.some(({ id }) => id === pattern)) ?? [];
		this.rows = [...flats.map(entry => this.row(entry.id, quantity(entry))), ...missing.map(entry => this.row(entry.pattern, entry.quantity))];
		this.list.replaceChildren(...this.rows.map(({ name }) => name.parentElement!));
		workspace.updateInspector();
	}

	/** Beside the model and the other sheets, on the ground. */
	private freePlane(): SketchPlane {
		const { documents, view } = this.workspace;
		const bounds = view?.visibleBodyBounds();
		return nestPlane(bounds && !bounds.isEmpty() ? { right: bounds.max.x, front: bounds.min.y } : undefined, documents.project.sketches);
	}

	private row(pattern: number, quantity: number): NestController['rows'][number] {
		const line = document.createElement('label');
		line.className = 'nest-part';
		const name = document.createElement('span'), size = document.createElement('span'), field = document.createElement('input');
		name.className = 'nest-part-name';
		size.className = 'nest-part-size';
		field.className = 'mircad-field';
		field.type = 'number';
		field.min = '0';
		field.max = String(maxNestParts);
		field.step = '1';
		field.required = true;
		field.value = String(quantity);
		line.append(name, size, field);
		return { pattern, name, size, quantity: field };
	}

	/** How wide the sheet is cut. */
	private kerf(): number {
		const { project, parameterValues } = this.workspace.documents;
		return resolveSheetRule(project.sheetRule, parameterValues).rule.kerf;
	}

	/** What the panel asks for, or what is wrong with it. */
	private draft(): { nest: Omit<Nest, 'made'>; flats: FlatPattern[] } | string {
		const { workspace, fields } = this;
		const [width, height, gap, margin] = [fields.width, fields.height, fields.gap, fields.margin].map(field => workspace.fieldNumber(field));
		const parts = this.rows.map(({ pattern, quantity }) => ({ pattern, quantity: quantity.valueAsNumber }));
		const nest = { parts, size: [width, height] as [number, number], gap, margin, turns: this.turns.value };
		const wanted = parts.filter(({ quantity }) => quantity > 0);
		return nestProblem(nest, this.pattern, id => workspace.bodyName(id), this.kerf()) ?? { nest: { ...nest, parts: wanted }, flats: wanted.map(({ pattern }) => this.pattern(pattern)!) };
	}

	private close(): void {
		if (!this.editing) return;
		this.editing = false;
		this.applying = false;
		this.sketch = undefined;
		this.preview = undefined;
		this.runner.cancel();
		this.workspace.view?.setNestPreview();
		this.workspace.updateSketchViewport();
	}

	private ready(): boolean {
		const { documents, modelBuild } = this.workspace;
		return !documents.isOpening && modelBuild.solidRevision !== undefined && modelBuild.solidRevision === modelBuild.revision;
	}

	sync(): void {
		if (!this.editing) return;
		const { workspace } = this;
		if (workspace.tool !== 'nest' || workspace.documents.isOpening) return this.close();
		for (const { pattern, name, size } of this.rows) {
			const flat = this.pattern(pattern);
			name.textContent = name.title = workspace.bodyName(pattern);
			size.textContent = flat ? `${flatSize(flat).map(side => shown(side, 1)).join(' × ')} T${shown(flat.thickness, 3)}` : 'Not built';
		}
		const ready = this.ready();
		const draft = this.draft();
		const problem = typeof draft === 'string' ? draft : undefined;
		if (ready) this.lay(typeof draft === 'string' ? undefined : draft);

		const layout = this.preview?.layout, failure = this.preview?.failure;
		const none = layout && !layout.places.length ? 'The parts could not be arranged on this sheet.' : undefined;
		const waiting = !ready ? waitFor.model : problem ?? failure ?? none ?? (layout ? undefined : 'Laying the parts out…');
		setBlocked(this.ok, this.applying ? 'Making the sketch…' : waiting);
		setBlocked(this.dxf, waiting);
		this.result.textContent = layout ? nestSummary(layout) : problem || failure ? '—' : 'Laying out…';
		const left = layout ? nestLeftover(layout, part => workspace.bodyName(this.preview!.nest.parts[part].pattern)) : '';
		this.leftover.textContent = left;
		this.leftover.hidden = !left;
		if (!ready || this.applying) return;
		if (waiting) workspace.show(waiting, Boolean(problem ?? failure ?? none));
		else workspace.show('Save the DXF, or select OK to keep the sheet as a sketch.');
	}

	/** Lay the parts out, unless that is what is shown already. */
	private lay(draft: Exclude<ReturnType<NestController['draft']>, string> | undefined): void {
		const { view } = this.workspace;
		if (!draft) {
			this.preview = undefined;
			this.runner.cancel();
			view?.setNestPreview();
			return;
		}
		const nest: Nest = { ...draft.nest, made: nestStamp(draft.nest.parts, this.pattern)! };
		const key = JSON.stringify(nest);
		if (this.preview?.key === key) return;
		const preview: NonNullable<NestController['preview']> = this.preview = { key, nest, flats: draft.flats };
		// The last layout stays in view until the next one is ready.
		void this.runner.run(nestInput(nest, draft.flats)).then(layout => { preview.layout = layout; }, (error: Error) => { preview.failure = error.message; }).then(() => {
			if (!this.editing || this.preview !== preview) return;
			if (this.plane && preview.layout) view?.setNestPreview(this.plane, nest.size, laidPatterns(preview.layout.places, preview.flats));
			// A new sheet may be outside the view.
			if (this.framing && preview.layout) view?.fit();
			this.framing = false;
			this.sync();
		});
	}

	private save(): void {
		const { preview } = this;
		if (!preview?.layout || this.dxf.disabled) return;
		const { nest, flats, layout } = preview;
		const { workspace } = this, kerf = this.kerf();
		try {
			const cuts = flats.map((flat, index) => cutPattern(flat, kerf, workspace.bodyName(nest.parts[index].pattern)));
			download(sheetDxf(laidPatterns(layout.places, cuts), nest.size), `${sheetFileName(workspace.documents.activePartName, flats[0], nest.size)}.dxf`, 'image/vnd.dxf');
			workspace.show(dxfStarted(kerf));
		} catch (error) {
			workspace.show(errorMessage(error), true);
		}
	}

	private async apply(): Promise<void> {
		const { workspace, preview, plane, sketch } = this;
		if (!this.editing || this.ok.disabled || !preview?.layout || !plane) return;
		// What was drawn on the sketch by hand stays when there is nothing new to lay out.
		if (sketch && JSON.stringify(sketch.nest) === preview.key) return workspace.chooseSketch(sketch.id);
		const { project, parameterValues } = workspace.documents;
		const id = sketch?.id ?? workspace.newId();
		this.applying = true;
		this.sync();
		try {
			const [{ state }] = await this.resolver.resolve([{ id, snapshot: nestSnapshot(laidPatterns(preview.layout.places, preview.flats), preview.nest.size) }], parameterValues);
			if (!this.editing || !this.applying || this.preview !== preview || workspace.documents.project !== project) return;
			this.applying = false;
			const before = workspace.checkpoint();
			if (sketch) Object.assign(sketch, { snapshot: state.snapshot, nest: preview.nest, links: [], constructionEdges: [] });
			else {
				const number = project.sketches.filter(({ nest }) => nest).length + 1;
				workspace.timeline.insertSketch({ id, name: `Nest ${number}`, support: null, plane, snapshot: state.snapshot, links: [], constructionEdges: [], nest: preview.nest });
			}
			workspace.sketchSession.states.set(id, state);
			workspace.history.record(before);
			workspace.chooseSketch(id);
			workspace.show(`${nestSummary(preview.layout)}.`);
			if (workspace.sketchFeatureIndex(id) >= 0) workspace.modelBuild.track();
			else if (sketch) void workspace.updateDraftProjection();
		} catch (error) {
			if (!this.editing || this.preview !== preview) return;
			this.applying = false;
			this.sync();
			workspace.show(error instanceof Error ? error.message : String(error), true);
		}
	}
}
