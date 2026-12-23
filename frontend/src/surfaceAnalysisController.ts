import type { AnalysisView } from './analysisLayer';
import { button, element, input, segmented, select } from './dom';
import type { CurvedMesh, SeamReport } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';
import { curvatureRange, gradeSeams, seamClasses, seamFlaw, type CurvatureMeasure, type GradedSeam, type SeamClass, type SeamTolerances } from './surfaceAnalysis';
import { treeRow } from './treeRow';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'currentUnion' | 'documents' | 'featureValueControls' | 'finishInlineRename' | 'fit' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'sceneSelection' | 'selectedBodyIds'
	| 'selectedEdges' | 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

type AnalysisType = 'zebra' | 'curvature' | 'continuity';

const hints: Record<AnalysisType, string> = {
	zebra: 'The stripes break where faces meet at an angle, bend where the curvature jumps and run on where it does not.',
	curvature: 'Red bulges out, blue is hollow. A saddle has both, so its Gaussian curvature is blue.',
	continuity: 'How smoothly faces meet, inside a body and between surfaces that lie edge to edge.',
};
const classLabels: Record<SeamClass, string> = { gap: 'Gap', g0: 'G0', g1: 'G1', g2: 'G2' };
const classTexts: Record<SeamClass, string> = {
	gap: 'Apart', g0: 'Meet at an angle', g1: 'Tangent, the curvature jumps', g2: 'Tangent with one curvature',
};
/** A longer list says how many it leaves out. */
const mostRows = 200;

const digits = new Intl.NumberFormat('en', { maximumSignificantDigits: 3 });
/** Three digits, and zero for what is only the noise of the calculation. */
const format = (value: number) => digits.format(Math.abs(value) < 1e-7 ? 0 : value);
const bodies = (count: number) => `${count} ${count === 1 ? 'body' : 'bodies'}`;

/** Surface Analysis: stripes, curvature and the seams of the visible or the selected bodies. */
export class SurfaceAnalysisController {
	readonly toolButton = button('analysis-tool');
	readonly panel = element<HTMLFormElement>('analysis-panel');
	private readonly type = segmented<AnalysisType>('analysis-type');
	private readonly stripes = input('analysis-stripes');
	private readonly direction = select('analysis-direction');
	private readonly measure = select('analysis-measure');
	private readonly range = input('analysis-range');
	private readonly tolerances = { gap: input('analysis-gap'), angle: input('analysis-angle'), curvature: input('analysis-jump') };
	private readonly limits: SeamTolerances = { gap: 0.01, angle: 0.1, curvature: 0.001 };
	/** What the kernel found in the model at `revision`. */
	private results: { revision?: number; meshes: Map<number, CurvedMesh | Error>; seams: Map<string, SeamReport | Error> } = { meshes: new Map(), seams: new Map() };
	private loading = false;
	private focused: string | undefined;
	private shown = false;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.workspace.tool === 'analysis' ? this.close() : this.open();
		button('analysis-close').onclick = () => this.close();
		this.panel.onsubmit = event => event.preventDefault();
		this.type.onchange = () => this.refresh();
		this.measure.onchange = () => {
			// The measures differ in unit and size, so a range set for one says nothing of another.
			this.range.value = '';
			this.refresh();
		};
		this.direction.onchange = () => this.refresh();
		for (const field of [this.stripes, this.range, ...Object.values(this.tolerances)]) field.oninput = () => this.refresh();
		element('analysis-legend-colors').style.background = `linear-gradient(to right, ${VIEWPORT_STYLES.analysis.curvatureColors.join(', ')})`;
	}

	private open(): void {
		if (!this.workspace.modelTools.canOpen('analysis') || this.workspace.sketchSession.phase !== 'model' || !this.workspace.view) return;
		this.workspace.finishInlineRename(true, false);
		this.workspace.sceneSelection = this.workspace.selectedBodyIds().map(body => ({ body }));
		this.workspace.selectedEdges = [];
		this.workspace.currentUnion = undefined;
		this.workspace.tool = 'analysis';
		this.focused = undefined;
		this.workspace.updateInspector(false);
	}

	private close(): void {
		if (this.workspace.tool !== 'analysis') return;
		this.workspace.tool = 'select';
		this.workspace.updateInspector(false);
		this.toolButton.focus();
	}

	/** Analyze a body, or stop. Without any all visible bodies are analyzed. */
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

	private targets(): { ids: number[]; chosen: boolean } {
		const { modelBuild, visibility } = this.workspace;
		const visible = modelBuild.bodies.map(body => body.id).filter(id => visibility.bodies.group && !visibility.bodies.hidden.has(id));
		const chosen = new Set(this.workspace.selectedBodyIds());
		const ids = visible.filter(id => chosen.has(id));
		return ids.length ? { ids, chosen: true } : { ids: visible, chosen: false };
	}

	/** The next thing to ask the kernel for, as the panel is now. */
	private request(): (() => Promise<void>) | undefined {
		const { revision, results } = this;
		if (this.workspace.tool !== 'analysis' || revision === undefined || results.revision !== revision) return;
		const { ids } = this.targets();
		const failure = (error: unknown) => error instanceof Error ? error : new Error(String(error));
		if (this.type.value === 'continuity') {
			const key = ids.join();
			if (!ids.length || results.seams.has(key)) return;
			return async () => {
				results.seams.set(key, await this.workspace.modelWorker.seams(revision, ids).catch(failure));
			};
		}
		const body = ids.find(id => !results.meshes.has(id));
		if (body === undefined) return;
		return async () => {
			results.meshes.set(body, await this.workspace.modelWorker.curvedMesh(revision, body).catch(failure));
		};
	}

	/** Ask for what is missing, one thing at a time, so that a change of the model or the panel counts at once. */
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
			this.render();
		}
	}

	refresh(): void {
		if (this.workspace.tool !== 'analysis') {
			if (this.shown) this.workspace.view?.setAnalysis(undefined);
			this.shown = false;
			this.results = { meshes: new Map(), seams: new Map() };
			return;
		}
		const { revision } = this;
		if (this.results.revision !== revision) this.results = { revision, meshes: new Map(), seams: new Map() };
		this.render();
		void this.load();
	}

	private render(): void {
		if (this.workspace.tool !== 'analysis') return;
		const type = this.type.value;
		element('analysis-hint').textContent = hints[type];
		for (const name of Object.keys(hints)) element(`analysis-${name}`).hidden = name !== type;
		const { ids, chosen } = this.targets();
		const view = this.revision === undefined || !ids.length ? undefined : type === 'continuity' ? this.showSeams(ids) : this.showPaint(ids);
		if (!view && type === 'continuity') this.listSeams([]);
		this.workspace.view?.setAnalysis(view?.shown);
		this.shown = true;
		element('analysis-status').textContent = this.revision === undefined ? 'Wait for the model to build.'
			: !ids.length ? 'Show a body to analyze it.'
				: [view?.message, chosen ? `Only ${bodies(ids.length)}: click ${ids.length === 1 ? 'it' : 'them'} again for all.` : 'All visible bodies. Click a body to analyze only it.']
					.filter(Boolean).join(' ');
	}

	private showPaint(ids: number[]): { shown: AnalysisView; message?: string } {
		const found = ids.map(id => ({ id, mesh: this.results.meshes.get(id) }));
		const ready = found.filter((body): body is { id: number; mesh: CurvedMesh } => body.mesh !== undefined && !(body.mesh instanceof Error));
		const failed = found.filter(body => body.mesh instanceof Error).length;
		const waiting = found.length - ready.length - failed;
		const messages = [
			...waiting ? [`Analyzing ${bodies(waiting)}…`] : [],
			...failed ? [`${bodies(failed)} could not be analyzed.`] : [],
		];
		if (this.type.value === 'zebra') {
			return {
				shown: { paint: { kind: 'zebra', stripes: Number(this.stripes.value), direction: this.direction.value as 'vertical' | 'horizontal' }, bodies: ready, seams: [] },
				message: messages.join(' '),
			};
		}
		const measure = this.measure.value as CurvatureMeasure;
		const automatic = curvatureRange(ready.map(body => body.mesh), measure);
		const typed = Number(this.range.value.replace(',', '.'));
		const range = typed > 0 ? typed : automatic;
		const unit = measure === 'gaussian' ? '1/mm²' : '1/mm';
		this.range.placeholder = automatic ? format(automatic) : '';
		element('analysis-range-unit').textContent = unit;
		element('analysis-legend-low').textContent = range ? `−${format(range)}` : '';
		element('analysis-legend-high').textContent = range ? format(range) : '';
		if (!automatic && ready.length && !waiting) messages.push(measure === 'gaussian' ? 'No face curves both ways.' : 'No curvature here.');
		return { shown: { paint: { kind: 'curvature', measure, range }, bodies: ready, seams: [] }, message: messages.join(' ') };
	}

	private showSeams(ids: number[]): { shown: AnalysisView; message?: string } {
		const report = this.results.seams.get(ids.join());
		if (!report || report instanceof Error) {
			this.listSeams([]);
			return { shown: { bodies: [], seams: [] }, message: report ? report.message : 'Comparing the faces…' };
		}
		for (const name of ['gap', 'angle', 'curvature'] as const) {
			const value = this.workspace.featureValueControls.number(this.tolerances[name]);
			// While a value is being typed the last good one stays.
			if (value >= 0) this.limits[name] = value;
		}
		const graded = gradeSeams(report.seams, this.limits);
		this.listSeams(graded);
		const seams = graded.map(({ seam, key, grade }) => {
			const positions = seam.points
				? seam.points.slice(1).flatMap((point, index) => [...seam.points![index], ...point])
				: this.workspace.view?.edgeSegments(seam.bodies[0], seam.edges[0]) ?? [];
			return { positions, grade, ...key === this.focused ? { focus: seamFlaw(seam, grade).at } : {} };
		});
		const { unmeasured } = report;
		return {
			shown: { bodies: [], seams },
			message: [
				...graded.length ? [] : ['No faces meet here.'],
				...unmeasured ? [`${unmeasured} ${unmeasured === 1 ? 'seam' : 'seams'} could not be compared.`] : [],
			].join(' '),
		};
	}

	private listSeams(graded: readonly GradedSeam[]): void {
		const dot = (grade: SeamClass) => {
			const mark = document.createElement('span');
			mark.className = 'analysis-dot';
			mark.style.background = VIEWPORT_STYLES.analysis.seamColors[grade];
			return mark;
		};
		const counts = element('analysis-counts');
		counts.hidden = !graded.length;
		counts.replaceChildren(...seamClasses.map(grade => {
			const row = document.createElement('div');
			const label = document.createElement('span');
			label.textContent = `${classLabels[grade]} · ${classTexts[grade]}`;
			const count = document.createElement('span');
			count.textContent = String(graded.filter(seam => seam.grade === grade).length);
			row.append(dot(grade), label, count);
			return row;
		}));
		const list = element('analysis-seams');
		list.hidden = !graded.length;
		list.replaceChildren(...graded.slice(0, mostRows).map(({ seam, key, grade }) => {
			const flaw = format(seamFlaw(seam, grade).value);
			const { row, main } = treeRow(seam.bodies.map(id => this.workspace.bodyName(id)).join(' ↔ '), dot(grade).outerHTML, key === this.focused,
				`${classLabels[grade]} · ${grade === 'gap' ? `${flaw} mm` : grade === 'g0' ? `${flaw}°` : `${flaw} 1/mm`}`);
			row.setAttribute('role', 'listitem');
			main.title = 'Show this seam';
			main.onclick = () => {
				this.focused = key === this.focused ? undefined : key;
				this.render();
				if (this.focused) this.workspace.fit();
			};
			return row;
		}));
		const focused = graded.find(seam => seam.key === this.focused)?.seam;
		const detail = element('analysis-seam');
		const left = graded.length - mostRows;
		detail.hidden = !focused && left <= 0;
		detail.textContent = [
			...left > 0 ? [`${left} smoother seams are not listed.`] : [],
			...focused ? [`At worst: gap ${format(focused.gap.value)} mm, angle ${format(focused.angle.value)}°, curvature jump ${format(focused.curvature.value)} 1/mm.`] : [],
		].join(' ');
	}
}
