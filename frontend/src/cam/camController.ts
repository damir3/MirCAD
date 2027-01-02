import { setBlocked, waitFor } from '../blocked';
import { BrowserTreeView, markTreeItem } from '../browserTreeView';
import type { ConfirmDialog } from '../confirmDialog';
import { contentKey } from '../contentKey';
import type { ContextMenu } from '../contextMenu';
import type { DocumentController } from '../documentController';
import { mircadIcons } from '../icons';
import type { PartBuild, PartBuildService, TimelineMarker } from '../partBuildService';
import { PartInputs } from '../partInputs';
import type { HistoryDirection } from '../projectHistory';
import { treeRow } from '../treeRow';
import type { EdgePick } from '../modelProtocol';
import { handleToolKey } from '../workspaceKeyboard';
import {
	defaultSetup, findOperation, findProgram, freeToolNumber, nextSetupName, programLimit, programsOf, programUses, removeSetup, setPrograms, setupNameLimit, toolUses, type CamData, type CamProgram, type CamSetup,
} from './camData';
import { withoutLost } from './camJob';
import { isFinish, isShape, newOperation, nextOperationName, operationLabels, toolFits, type CamOperation, type OperationKind } from './camOperation';
import { machineSpeeds, sameMachine, usualProfile, loadMachines, type CamMachine } from './camMachine';
import { CamPaths, pathMinutes, type OperationPath } from './camPaths';
import { CamPlans, type PlannedOperation, type PlannedSetup } from './camPlans';
import type { MachineSpeeds } from './camTime';
import { toolName, type CamTool } from './camTool';
import { CamSimulation, type SimulatedFile, type SimulatedSetup } from './camSimulation';
import type { CamPickMode, CamView } from './camView';
import { gcodeExtensions } from './gcodeExtensions';
import { GcodeFiles, machineNotes, type GcodeFile } from './gcodeFile';
import { addProgram, guessTools, playedFile, programProblem, shownPath } from './gcodePlay';
import { newOperationTitle, operationIcon, OperationPanel, pathText, type OperationPanelContext } from './operationPanel';
import type { CamHole } from './partContours';
import type { WrongLines } from './programText';
import { factsText, ProgramPanel } from './programPanel';
import { fromZero, stockText, type SetupGeometry } from './setupGeometry';
import { SetupPanel, type SetupPanelContext } from './setupPanel';
import { MachineDialog } from './machineDialog';
import { PostDialog, type PostView } from './postDialog';
import { postProgram, type PostedProgram } from './post/program';
import { postTolerance, ProgramCheck } from './programCheck';
import { programPrecautions, programRisk } from './programRisk';
import { setupSheet, setupSheetPage } from './setupSheet';
import { programKey } from './simProgram';
import { ToolDialog } from './toolDialog';
import { loadLibrary } from './toolLibrary';

export interface CamWorkspace {
	documents: Pick<DocumentController, 'cam' | 'editCam' | 'parts' | 'project' | 'activePartId' | 'canEdit' | 'isSaving'>;
	builds: Pick<PartBuildService, 'build' | 'key'>;
	activeMarker(): TimelineMarker;
	view(): CamView | undefined;
	menu: Pick<ContextMenu, 'open' | 'isOpen'>;
	confirmDialog: Pick<ConfirmDialog, 'ask' | 'open'>;
	/** Another dialog of the page is open. */
	modalOpen(): boolean;
	restoreHistory(direction: HistoryDirection): void;
	editPart(id: number): void;
	download(contents: BlobPart, name: string, type: string): void;
	documentName(): string;
	/** What shows in the view, as a PNG in a data address. */
	picture(): string | undefined;
	show(message: string, error?: boolean): void;
	/** Import and Export of the File menu may be blocked now for another reason. */
	fileCommandsChanged(): void;
	/** A worker that makes toolpaths. */
	startPaths(): Worker;
	/** A worker that plays toolpaths on a stock. */
	startSimulation(): Worker;
}

interface ShownPart {
	id: number;
	key: string;
	/** The newest finished build. An older one shows until the next is ready. */
	build?: PartBuild;
	done?: boolean;
}

interface Draft {
	setup: CamSetup;
	/** Absent while the setup is new. */
	editing?: number;
}

/** An operation that is being made or changed. */
interface Step {
	operation: CamOperation;
	setup: number;
	/** Absent while the operation is new. */
	editing?: number;
	/** The tools it can take: those of the document, and those of the library with ids below 0. */
	tools: CamTool[];
}

/** A program from a file that is being opened or changed. */
interface FileStep {
	program: CamProgram;
	/** Absent while it is new. */
	editing?: number;
	tools: CamTool[];
}

type RowKind = 'setup' | 'operation' | 'program' | 'tool';
type NamedKind = Exclude<RowKind, 'tool'>;

const prompts: Record<'body' | 'face' | 'point', string> = {
	body: 'Click the bodies to make.',
	face: 'Pick the flat face that looks at the spindle.',
	point: 'Pick the point of the program zero: a corner, a middle or a center.',
};

const treeSection = (name: string, title: string) => `
	<section class="tree-group" role="none">
		<div class="tree-header" role="none">
			<button id="cam-${name}-toggle" class="tree-folder" type="button" role="treeitem" aria-level="1" data-folder-key="folder:cam-${name}"
				aria-expanded="true" aria-owns="cam-${name}" tabindex="-1"><span class="tree-chevron" aria-hidden="true"></span><span class="tree-title">${title}</span></button>
		</div>
		<div id="cam-${name}" class="tree-list" role="group" aria-labelledby="cam-${name}-toggle" data-folder-list="folder:cam-${name}"></div>
		<p class="mircad-hint assembly-tree-hint" data-empty="${name}" role="none"></p>
	</section>`;

/** The Manufacture workspace: the document's setups and tools, and the forms that change them. */
export class CamController {
	private readonly operationButtons = new Map<OperationKind, HTMLButtonElement>();
	private readonly newSetupButton: HTMLButtonElement;
	private readonly toolsButton: HTMLButtonElement;
	private readonly simulateButton: HTMLButtonElement;
	private readonly machinesButton: HTMLButtonElement;
	private readonly postButton: HTMLButtonElement;
	private readonly fileInput = document.createElement('input');
	private readonly simulation: CamSimulation;
	private readonly tree: BrowserTreeView;
	private readonly setupList: HTMLElement;
	private readonly toolList: HTMLElement;
	private readonly hint = document.createElement('p');
	private readonly panel: SetupPanel;
	private readonly operationPanel: OperationPanel;
	private readonly programPanel: ProgramPanel;
	private readonly files = new GcodeFiles();
	private readonly wrongLines = new WeakMap<GcodeFile, WrongLines>();
	private readonly toolDialog: ToolDialog;
	private readonly machineDialog: MachineDialog;
	private readonly postDialog: PostDialog;
	/** The setup whose program is given out. */
	private posting: number | undefined;
	private readonly check: ProgramCheck;
	private posted: { key: string; program: PostedProgram } | undefined;
	private readonly paths: CamPaths;
	private readonly plans: CamPlans;
	private readonly inputs: PartInputs;
	private active = false;
	private fitPending = false;
	/** Another part came into the view, which may stand elsewhere. */
	private fitNext = false;
	private refreshQueued = false;
	private part: ShownPart | undefined;
	private selected: number | undefined;
	/** Of the operations in the selected setup. */
	private selectedOperation: number | undefined;
	/** A program from a file that is selected in place of an operation. */
	private selectedProgram: number | undefined;
	private draft: Draft | undefined;
	private step: Step | undefined;
	private fileStep: FileStep | undefined;
	/** What a file that is being chosen is for: another text for a program, or a new one. */
	private replacing: number | undefined;
	/** What each operation showed last, to show until its next toolpath is ready. */
	private readonly lastPaths = new Map<number, OperationPath>();
	private pick: CamPickMode | undefined;
	private renaming: { kind: NamedKind; id: number; field: HTMLInputElement } | undefined;
	private treeFocus: string | undefined;
	private lastStatus = '';
	private readonly settled: (() => void)[] = [];

	constructor(private readonly workspace: CamWorkspace) {
		this.inputs = new PartInputs(workspace);
		this.paths = new CamPaths(() => workspace.startPaths(), () => {
			this.scheduleRefresh();
			this.settle();
		});
		this.plans = new CamPlans(this.paths);
		const toolbar = document.createElement('section');
		toolbar.className = 'toolbar-section manufacture-only';
		toolbar.innerHTML = `
			<h2 class="toolbar-title">Setup</h2>
			<div class="toolbar-grid">
				<button class="tool-btn" type="button" title="New Setup" aria-label="New Setup" aria-pressed="false">${mircadIcons.camSetup}</button>
				<button class="tool-btn" type="button" title="Tool Library" aria-label="Tool Library" aria-haspopup="dialog">${mircadIcons.camToolLibrary}</button>
				<button class="tool-btn" type="button" title="Machines" aria-label="Machines" aria-haspopup="dialog">${mircadIcons.camMachine}</button>
			</div>`;
		document.querySelector('.cad-toolbar')!.append(toolbar);
		[this.newSetupButton, this.toolsButton, this.machinesButton] = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'));
		for (const [title, kinds] of [['2D Milling', ['face', 'pocket', 'adaptive', 'contour', 'chamfer']], ['Holes', ['drill', 'bore']], ['3D Milling', ['rough', 'parallel', 'waterline']]] as const) {
			const section = document.createElement('section');
			section.className = 'toolbar-section manufacture-only';
			section.innerHTML = `<h2 class="toolbar-title">${title}</h2><div class="toolbar-grid"></div>`;
			for (const kind of kinds) {
				const button = document.createElement('button');
				button.className = 'tool-btn';
				button.type = 'button';
				button.setAttribute('aria-label', operationLabels[kind]);
				button.setAttribute('aria-pressed', 'false');
				button.innerHTML = operationIcon(kind);
				button.onclick = () => this.step && this.step.editing === undefined && this.step.operation.kind === kind ? this.closePanel() : this.newOperation(kind);
				section.lastElementChild!.append(button);
				this.operationButtons.set(kind, button);
			}
			document.querySelector('.cad-toolbar')!.append(section);
		}
		const actions = document.createElement('section');
		actions.className = 'toolbar-section manufacture-only';
		actions.innerHTML = `
			<h2 class="toolbar-title">Actions</h2>
			<div class="toolbar-grid"><button class="tool-btn" type="button" aria-label="Simulate" aria-pressed="false">${mircadIcons.camSimulate}</button>
				<button class="tool-btn" type="button" aria-label="Post Process" aria-haspopup="dialog">${mircadIcons.camPost}</button></div>`;
		document.querySelector('.cad-toolbar')!.append(actions);
		[this.simulateButton, this.postButton] = Array.from(actions.querySelectorAll<HTMLButtonElement>('button'));
		this.postButton.onclick = () => this.exportProgram();
		this.fileInput.type = 'file';
		this.fileInput.accept = gcodeExtensions.join(',');
		this.fileInput.onchange = () => {
			const file = this.fileInput.files?.[0];
			this.fileInput.value = '';
			if (file) void this.openProgram(file, this.replacing);
		};
		this.simulateButton.onclick = () => this.simulation.isOpen ? this.simulation.close() : this.simulate();
		this.newSetupButton.onclick = () => this.draft && this.draft.editing === undefined ? this.closePanel() : this.newSetup();
		this.toolsButton.onclick = () => this.openTools();
		this.machinesButton.onclick = () => this.openMachines(this.shown?.machine);

		const root = document.createElement('div');
		root.className = 'model-tree manufacture-only';
		root.setAttribute('role', 'tree');
		root.setAttribute('aria-label', 'Manufacture browser');
		root.innerHTML = treeSection('setups', 'Setups') + treeSection('tools', 'Tools');
		root.querySelector('[data-empty="setups"]')!.textContent = 'Add a setup: what to make, its stock and the program zero.';
		root.querySelector('[data-empty="tools"]')!.textContent = 'Add tools from the Tool Library.';
		document.getElementById('sidebar-tree-pane')!.append(root);
		this.setupList = root.querySelector('#cam-setups')!;
		this.toolList = root.querySelector('#cam-tools')!;
		this.tree = new BrowserTreeView(root, () => this.countSetups());
		this.setupList.addEventListener('contextmenu', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-setup], [data-operation], [data-program]') : null;
			if (!row) return;
			event.preventDefault();
			if (row.dataset.program !== undefined) this.openProgramMenu(Number(row.dataset.program), event.clientX, event.clientY, row);
			else if (row.dataset.operation !== undefined) this.openOperationMenu(Number(row.dataset.operation), event.clientX, event.clientY, row);
			else this.openSetupMenu(Number(row.dataset.setup), event.clientX, event.clientY, row);
		});
		this.toolList.addEventListener('contextmenu', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tool]') : null;
			if (!row) return;
			event.preventDefault();
			this.openToolMenu(Number(row.dataset.tool), event.clientX, event.clientY, row);
		});

		this.panel = new SetupPanel({
			changed: setup => {
				if (!this.draft) return;
				this.draft.setup = setup;
				this.refresh();
			},
			pick: mode => {
				this.pick = mode;
				this.workspace.view()?.setPick(mode);
				this.updateStatus();
			},
			commit: () => this.commit(),
			cancel: () => this.closePanel(),
			editMachines: machine => this.openMachines(machine),
		});
		this.operationPanel = new OperationPanel({
			changed: operation => {
				if (!this.step) return;
				this.step.operation = operation;
				this.refresh();
			},
			pick: mode => {
				this.pick = mode;
				this.workspace.view()?.setPick(mode);
				this.updateStatus();
			},
			calculate: start => start ? this.calculate() : this.stopCalculating(),
			commit: () => this.commitOperation(),
			cancel: () => this.closePanel(),
		});
		this.programPanel = new ProgramPanel({
			changed: program => {
				if (!this.fileStep) return;
				this.fileStep.program = program;
				this.refresh();
			},
			commit: () => this.commitProgram(),
			cancel: () => this.closePanel(),
		});
		this.simulation = new CamSimulation({
			view: () => this.workspace.view(), startWorker: () => this.workspace.startSimulation(), changed: () => this.scheduleRefresh(),
		});
		this.hint.className = 'mircad-hint manufacture-only cam-hint';
		document.getElementById('sidebar-settings-pane')!.append(this.panel.form, this.operationPanel.form, this.programPanel.form, this.simulation.panel.form, this.hint);
		this.toolDialog = new ToolDialog({
			apply: tools => this.workspace.documents.editCam(cam => {
				cam.tools = tools.map(tool => ({ ...tool, id: tool.id > 0 ? tool.id : cam.nextId++ }));
			}),
			download: (contents, name, type) => this.workspace.download(contents, name, type),
			show: (message, error) => this.workspace.show(message, error),
			closed: () => this.updateTree(),
		});
		this.machineDialog = new MachineDialog({
			apply: changes => this.changeMachines(changes),
			show: (message, error) => this.workspace.show(message, error),
			closed: () => this.refresh(),
		});
		this.check = new ProgramCheck(() => workspace.startSimulation(), () => this.scheduleRefresh());
		this.postDialog = new PostDialog({
			setMachine: machine => this.changeSetup(this.posting, setup => { setup.machine = machine; }),
			editMachines: machine => this.openMachines(machine),
			setProgram: program => this.changeSetup(this.posting, setup => { setup.program = program; }),
			setupSheet: () => this.setupSheet(),
			acceptRisk: () => this.acceptRisk(),
			download: (contents, name, type) => this.workspace.download(contents, name, type),
			closed: () => {
				this.posting = this.posted = undefined;
				this.check.stop();
				this.refresh();
			},
		});
		window.addEventListener('keydown', event => this.keydown(event));
	}

	/** Whether the user has a setup or an operation open that is not in the document yet. */
	get editing(): boolean {
		return this.draft !== undefined || this.step !== undefined || this.fileStep !== undefined;
	}

	/** What the user has to end before another thing can be changed. */
	private get busy(): string | undefined {
		return this.draft ? 'Finish or cancel the setup first.' : this.step ? 'Finish or cancel the operation first.' : this.fileStep ? 'Finish or cancel the program first.' : undefined;
	}

	get toolsOpen(): boolean {
		return this.toolDialog.isOpen || this.machineDialog.isOpen || this.postDialog.isOpen;
	}

	/** Whether the first frame still waits for the part, so that there is no camera to keep yet. */
	get waitingForInitialFit(): boolean {
		return this.fitPending;
	}

	get buildState(): 'empty' | 'building' | 'ready' | 'failed' {
		if (!this.part) return 'empty';
		return !this.part.done ? 'building' : this.part.build?.failure ? 'failed' : this.part.build?.bodies.length ? 'ready' : 'empty';
	}

	async whenBuilt(): Promise<void> {
		while (this.active && this.part && !this.part.done) await new Promise<void>(resolve => this.settled.push(resolve));
	}

	/** The setup in the view, or the one that will be when Manufacture opens. */
	get shownSetup(): number | undefined {
		return (this.setup(this.selected) ?? this.cam?.setups[0])?.id;
	}

	/** Select a setup, or an operation or a program of one, and wait until its toolpaths show. False when it is not there. */
	async showSetup(setup: number | undefined, operation: number | undefined): Promise<boolean> {
		const found = operation === undefined ? undefined : findOperation(this.cam, operation), program = findProgram(this.cam, operation);
		const id = found?.setup.id ?? program?.setup ?? setup;
		if (!this.active || !this.setup(id) || (operation !== undefined && !found && !program) || (setup !== undefined && setup !== id)) return false;
		this.simulation.close();
		this.selected = id;
		[this.selectedOperation, this.selectedProgram] = [found?.operation.id, program?.id];
		this.refresh();
		await this.whenMade();
		return true;
	}

	/** Play the program of a setup, or one from a file, up to a place among its moves. Tells why it could not. */
	async showProgram(setup: number, position: number, shows: Parameters<CamSimulation['showAt']>[1], program?: number): Promise<string | undefined> {
		if (!this.active || !this.setup(setup)) return 'Manufacture is not open.';
		if (this.selected !== setup) this.simulation.close();
		this.selected = setup;
		[this.selectedOperation, this.selectedProgram] = [undefined, program];
		this.refresh();
		await this.whenMade();
		return this.simulation.showAt(position, shows);
	}

	/** Waits until the toolpaths of the shown setup are made. */
	private async whenMade(): Promise<void> {
		for (;;) {
			await this.whenBuilt();
			const setup = this.shown;
			if (!this.active || !setup || !setup.operations.some(operation => !operation.suppressed && this.operationPlan(setup, operation, true)?.path?.state === 'making')) return;
			await new Promise<void>(resolve => this.settled.push(resolve));
		}
	}

	enter(fit: boolean): void {
		this.active = true;
		this.fitPending = fit;
		this.lastStatus = '';
		this.refresh();
	}

	leave(): void {
		this.finishRename(false);
		this.closePanel(false);
		this.postDialog.close();
		this.simulation.close();
		this.active = false;
		this.settle();
	}

	/** Ids are local to the file, so nothing of the last one may stay. */
	resetDocument(): void {
		this.closePanel(false);
		this.postDialog.close();
		this.simulation.close();
		this.part = undefined;
		this.fitNext = false;
		this.selected = this.selectedOperation = this.selectedProgram = undefined;
		this.files.clear();
		this.lastPaths.clear();
		this.settle();
	}

	/** Another message took the place of the status, which the next refresh shows again. */
	forgetStatus(): void {
		this.lastStatus = '';
	}

	scheduleRefresh(): void {
		if (!this.active || this.refreshQueued) return;
		this.refreshQueued = true;
		queueMicrotask(() => {
			this.refreshQueued = false;
			this.refresh();
		});
	}

	/** Build the part again: something besides the document changed, such as a font. */
	rebuildParts(): void {
		if (this.part) this.part.key = '';
		this.scheduleRefresh();
	}

	pickBody(body: number): void {
		this.panel.picked(setup => {
			const ids = new Set(setup.bodies === 'all' ? [] : setup.bodies);
			if (!ids.delete(body)) ids.add(body);
			setup.bodies = [...ids];
		});
	}

	pickFace(face: Omit<Extract<CamSetup['frame']['up'], { kind: 'face' }>, 'kind'>): void {
		if (this.step) this.operationPanel.pickFace(face);
		else this.panel.picked(({ frame }) => { frame.up = { kind: 'face', body: face.body, face: face.face }; });
	}

	pickEdges(edges: EdgePick[]): void {
		if (this.step) this.operationPanel.pickEdges(edges);
	}

	pickHole(hole: CamHole): void {
		if (this.step) this.operationPanel.pickHole(hole);
	}

	moveTab(wall: number, tab: number, at: number): void {
		if (this.step) this.operationPanel.moveTab(wall, tab, at);
	}

	pickPoint(point: Extract<CamSetup['frame']['origin'], { kind: 'point' }>['point']): void {
		this.panel.picked(({ frame }) => { frame.origin = { kind: 'point', point }; });
	}

	private get cam(): Readonly<CamData> | undefined {
		return this.workspace.documents.cam;
	}

	private get available(): boolean {
		return this.active && this.workspace.documents.canEdit;
	}

	private get editBlocked(): string | undefined {
		return this.available ? undefined : waitFor.document;
	}

	private setup(id: number | undefined): CamSetup | undefined {
		return this.cam?.setups.find(setup => setup.id === id);
	}

	/** The setup in the view: the one being edited, or the selected one. */
	private get shown(): CamSetup | undefined {
		return this.draft?.setup ?? this.setup(this.step?.setup ?? this.fileStep?.program.setup ?? this.selected);
	}

	/** How fast the machine of the shown setup is. */
	private get speeds(): MachineSpeeds {
		return machineSpeeds(this.shown?.machine ?? usualProfile);
	}

	private refresh(): void {
		if (!this.active) return;
		const { documents, builds } = this.workspace;
		if (this.draft && ((this.draft.editing !== undefined && !this.setup(this.draft.editing))
			|| !documents.parts.some(part => part.id === this.draft!.setup.part))) this.closePanel(false);
		if (this.step && (!this.setup(this.step.setup) || (this.step.editing !== undefined && !findOperation(this.cam, this.step.editing)))) this.closePanel(false);
		if (this.fileStep && (!this.setup(this.fileStep.program.setup) || (this.fileStep.editing !== undefined && !findProgram(this.cam, this.fileStep.editing)))) this.closePanel(false);
		if (!this.setup(this.selected)) this.selected = this.cam?.setups[0]?.id;
		if (findOperation(this.cam, this.selectedOperation)?.setup.id !== this.selected) this.selectedOperation = undefined;
		if (findProgram(this.cam, this.selectedProgram)?.setup !== this.selected) this.selectedProgram = undefined;
		const id = this.shown?.part ?? documents.activePartId;
		const source = this.inputs.get(id);
		if (source && (this.part?.id !== id || this.part.key !== source.key)) {
			const next: ShownPart = { id, key: source.key, build: this.part?.id === id ? this.part.build : undefined };
			this.fitNext ||= this.part !== undefined && this.part.id !== id;
			this.part = next;
			void builds.build(source.project, source.marker, source.key).then(build => {
				if (this.part !== next) return;
				Object.assign(next, { build, done: true });
				this.settle();
				if (this.active) this.update();
			});
		}
		this.update();
	}

	private settle(): void {
		for (const resolve of this.settled.splice(0)) resolve();
	}

	/** A setup on the newest build of its part, if that is the part in the view. */
	private planned(setup: CamSetup | undefined): PlannedSetup | undefined {
		const build = this.part?.build;
		return setup && build && this.part?.id === setup.part ? this.plans.setup(setup, build) : undefined;
	}

	/** What the shown setup comes to. */
	private get geometry(): SetupGeometry | undefined {
		return this.planned(this.shown)?.geometry;
	}

	/** What takes long to work out is only made when `ask` says so. */
	private operationPlan(setup: CamSetup, operation: CamOperation, ask = false, tools: readonly CamTool[] = this.cam?.tools ?? []): PlannedOperation | undefined {
		const build = this.part?.build;
		if (!build || this.part?.id !== setup.part) return;
		const plan = this.plans.operation(setup, operation, tools, build, ask);
		if (plan.path?.state === 'ready') this.lastPaths.set(operation.id, plan.path.path);
		else if (plan.path?.state !== 'making') this.lastPaths.delete(operation.id);
		return plan;
	}

	/** Work out the toolpath of the operation that is edited, or those of a setup that wait for it. */
	private calculate(setup = this.shown, operations: readonly CamOperation[] = this.step ? [this.step.operation] : setup?.operations ?? []): void {
		if (!setup) return;
		for (const operation of operations) if (!operation.suppressed || operation === this.step?.operation) this.operationPlan(setup, operation, true, this.step?.tools);
		this.refresh();
	}

	private stopCalculating(): void {
		// A simulation needs all of them, and would only ask again.
		this.simulation.close();
		this.paths.cancel();
		this.settle();
		this.refresh();
	}

	/** Of the operations in a setup, those whose toolpath waits to be asked for. */
	private waitingIn(setup: CamSetup, state: 'waiting' | 'making' = 'waiting'): CamOperation[] {
		return setup.operations.filter(operation => !operation.suppressed && isShape(operation) && this.operationPlan(setup, operation)?.path?.state === state);
	}

	/** The operation that is being edited or is selected. */
	private get shownOperation(): { operation: CamOperation; plan?: PlannedOperation } | undefined {
		const setup = this.shown;
		if (!setup || this.draft || this.fileStep) return;
		const operation = this.step?.operation ?? setup.operations.find(({ id }) => id === this.selectedOperation);
		return operation && { operation, plan: this.operationPlan(setup, operation, false, this.step?.tools) };
	}

	/** The program from a file that is being edited or is selected. */
	private get shownProgram(): CamProgram | undefined {
		return this.fileStep?.program ?? (this.draft || this.step ? undefined : findProgram(this.cam, this.selectedProgram));
	}

	private update(): void {
		const build = this.part?.build;
		// Without a saved view, the first frame waits for the part, to fit it.
		const fit = (this.fitPending || this.fitNext) && Boolean(this.part?.done);
		if (fit) this.fitPending = this.fitNext = false;
		const setup = this.shown, planned = this.planned(setup);
		// The simulation is of a whole setup, whatever is selected in it.
		const showing = setup && !this.editing ? this.simulation.showing : undefined, shown = showing ? undefined : this.shownOperation, program = this.shownProgram;
		if (!setup) this.simulation.close();
		else if (showing) this.simulation.sync(this.simulated(setup, planned?.geometry));
		if (this.fitPending || !setup || !planned) this.workspace.view()?.update(this.fitPending ? {} : { build }, fit);
		else {
			// One operation shows alone, a setup with all that it has.
			const operations = this.draft || program ? [] : shown ? [shown.operation] : setup.operations.filter(({ suppressed }) => !suppressed);
			if (!shown) for (const operation of operations) this.operationPlan(setup, operation);
			this.workspace.view()?.update({
				build, setup: planned.geometry, part: planned.part,
				paths: showing && !showing.path ? [] : program ? [shownPath(this.files.get(program), this.stockTop(planned.geometry))] : operations.flatMap(({ id }) => this.lastPaths.get(id) ?? []), simulation: showing && { part: showing.part },
				walls: shown?.plan?.planned.walls, holes: shown?.plan?.planned.holes, faces: shown && isFinish(shown.operation) ? shown.operation.faces : undefined, tabs: this.step && this.lastPaths.get(this.step.operation.id)?.tabs,
			}, fit);
		}
		if (this.draft) this.panel.sync(this.draft.setup, this.panelContext(this.draft.setup));
		if (this.step) this.operationPanel.sync(this.step.operation, this.operationContext(this.step));
		if (this.fileStep) {
			const { program, tools } = this.fileStep, file = this.files.get(program);
			this.programPanel.sync(program, { file, tools, notes: setup ? machineNotes(file, setup.offset, setup.machine) : [], blocked: this.editBlocked });
		}
		const posting = this.postDialog.isOpen ? this.setup(this.posting) : undefined;
		if (posting) this.postDialog.sync(this.postView(posting));
		else this.postDialog.close();
		this.updateTree();
		this.updateHint();
		setBlocked(this.newSetupButton, this.editBlocked, 'New Setup');
		setBlocked(this.toolsButton, this.editBlocked, 'Tool Library');
		for (const [kind, button] of this.operationButtons) {
			setBlocked(button, this.editBlocked ?? (this.cam?.setups.length ? undefined : 'Add a setup first.'), operationLabels[kind]);
			button.setAttribute('aria-pressed', String(this.step !== undefined && this.step.editing === undefined && this.step.operation.kind === kind));
		}
		setBlocked(this.simulateButton, this.simulation.isOpen || this.playable ? undefined : 'Add an operation first.', 'Simulate');
		setBlocked(this.machinesButton, this.editBlocked, 'Machines');
		setBlocked(this.postButton, this.exportBlocked, 'Post Process');
		this.workspace.fileCommandsChanged();
		this.simulateButton.setAttribute('aria-pressed', String(this.simulation.isOpen));
		this.newSetupButton.setAttribute('aria-pressed', String(this.draft !== undefined && this.draft.editing === undefined));
		this.updateStatus();
	}

	private panelContext(setup: CamSetup): SetupPanelContext {
		const { documents } = this.workspace;
		const project = setup.part === documents.activePartId ? documents.project : documents.parts.find(part => part.id === setup.part)?.project;
		const ready = this.part?.id === setup.part;
		return {
			parts: documents.parts,
			bodies: (ready ? this.part?.build?.bodies ?? [] : []).filter(({ kind }) => kind === 'solid')
				.map(({ id }) => ({ id, name: project?.bodyNames?.[id] ?? `Body ${id}` })),
			geometry: this.geometry,
			blocked: this.editBlocked ?? (this.part?.done ? undefined : waitFor.model),
		};
	}

	private operationContext({ operation, tools }: Step): OperationPanelContext {
		const { part } = this, bodies = part?.build?.bodies ?? [], planned = this.planned(this.shown);
		return {
			tools, holes: planned?.part.holes() ?? [], speeds: this.speeds,
			holePick: ({ body, faces }) => {
				const face = bodies.find(({ id }) => id === body)?.faceKeys[faces[0]];
				return face ? { body, face } : undefined;
			},
			mended: planned && part?.done ? withoutLost(operation, planned.part) : undefined,
			planned: this.shown && this.operationPlan(this.shown, operation, false, tools),
			blocked: this.editBlocked ?? (part?.done ? undefined : waitFor.model),
		};
	}

	private updateStatus(): void {
		if (!this.active) return;
		const setup = this.shown, geometry = this.geometry, { part } = this;
		let message: string, error = false;
		if (part && !part.done) message = 'Building the part…';
		else if (part?.build?.failure) [message, error] = [`${this.partName(part.id)}: ${part.build.failure}`, true];
		else if (this.step) message = this.operationPanel.prompt ?? 'Set the operation, then press OK.';
		else if (this.fileStep) message = programProblem(this.files.get(this.fileStep.program), this.fileStep.program, this.fileStep.tools) ?? 'Check the tools of the program, then press OK.';
		else if (this.pick && this.draft) message = prompts[this.pick as keyof typeof prompts];
		else if (!setup) message = part?.build?.bodies.some(({ kind }) => kind === 'solid') ? 'Add a setup to start.' : 'The part has no solid to make yet.';
		else if (this.simulation.isOpen && !this.editing) [message, error] = this.simulation.status;
		else if (geometry?.problems.length) [message, error] = [`${setup.name}: ${geometry.problems[0]}`, true];
		else if (this.shownProgram) [message, error] = this.programStatus(this.shownProgram);
		else if (!this.draft && setup.operations.length) [message, error] = this.operationsStatus(setup);
		else message = this.draft ? 'Set the stock and the program zero, then press OK.' : `${setup.name} ready.`;
		if (message === this.lastStatus) return;
		this.lastStatus = message;
		this.workspace.show(message, error);
	}

	private operationsStatus(setup: CamSetup): [message: string, error: boolean] {
		const chosen = setup.operations.filter(({ id, suppressed }) => this.selectedOperation === undefined ? !suppressed : id === this.selectedOperation);
		const plans = chosen.map(operation => ({ operation, plan: this.operationPlan(setup, operation) }));
		for (const { operation, plan } of plans) {
			const problem = plan && planProblem(plan);
			if (problem) return [`${operation.name}: ${problem}`, true];
		}
		const waiting = plans.filter(({ plan }) => plan?.path?.state === 'waiting');
		if (waiting.length) return [`${waiting.length === 1 ? `${waiting[0].operation.name} has` : `${waiting.length} operations have`} no toolpath yet. Click Calculate beside ${waiting.length === 1 ? 'it' : 'them'}.`, false];
		if (plans.some(({ plan }) => plan?.path?.state !== 'ready')) return ['Making the toolpaths…', false];
		return [`${chosen.length === 1 ? chosen[0].name : setup.name} ready.`, false];
	}

	private programStatus(program: CamProgram): [message: string, error: boolean] {
		const file = this.files.get(program), problem = programProblem(file, program, this.cam?.tools ?? []), lost = file.problems.filter(({ harmless }) => !harmless).length;
		if (problem) return [`${program.name}: ${problem}`, true];
		return lost ? [`${program.name}: ${lost === 1 ? 'one thing in it is' : `${lost} things in it are`} not followed. Edit the program to see ${lost === 1 ? 'it' : 'them'}.`, true] : [`${program.name} ready.`, false];
	}

	/** The top of the stock in the program. */
	private stockTop(geometry: SetupGeometry): number {
		return geometry.stock ? fromZero(geometry.stock, geometry).max[2] : 0;
	}

	/** Whether there is something to simulate. */
	private get playable(): boolean {
		return this.shownProgram !== undefined || this.hasOperations || Boolean(this.shown && programsOf(this.cam, this.shown.id).length);
	}

	private get hasOperations(): boolean {
		return Boolean(this.shown?.operations.some(({ suppressed }) => !suppressed));
	}

	private partName(id: number): string {
		return this.workspace.documents.parts.find(part => part.id === id)?.name ?? 'Part';
	}

	private updateHint(): void {
		this.hint.hidden = this.editing || this.simulation.isOpen;
		const setup = this.setup(this.selected);
		if (!setup) {
			this.hint.textContent = 'Add a setup to choose the stock and the program zero.';
			return;
		}
		const program = this.shownProgram;
		if (program) {
			const file = this.files.get(program), problem = programProblem(file, program, this.cam?.tools ?? []);
			this.hint.textContent = [`${program.name}: ${factsText(file)}`, problem, file.problems.length > 0 && 'MirCAD does not follow all of it.', 'Double-click the program to see its tools and checks.'].filter(Boolean).join(' ');
			return;
		}
		const shown = this.shownOperation;
		if (shown) {
			const { operation, plan } = shown, tool = this.cam?.tools.find(({ id }) => id === operation.tool);
			this.hint.textContent = [`${operation.name}: ${tool ? `T${tool.number} ${toolName(tool)}` : 'no tool'}.`, operation.suppressed && 'Suppressed: left out of the program.',
				plan && (planProblem(plan) ?? (plan.path?.state === 'ready' ? [pathText(plan.path.path.length, pathMinutes(plan.path.path, this.speeds)), ...plan.planned.notes, ...plan.path.path.notes].join(' ') : plan.path?.state === 'waiting' ? 'No toolpath yet: click Calculate beside the operation.' : 'Making the toolpath…')),
				'Double-click the operation to edit it.'].filter(Boolean).join(' ');
			return;
		}
		const stock = this.geometry?.stock;
		const made = setup.operations.filter(({ suppressed }) => !suppressed).map(operation => this.operationPlan(setup, operation)?.path);
		const paths = made.flatMap(path => path?.state === 'ready' ? [path.path] : []);
		this.hint.textContent = [`${setup.name}: ${this.partName(setup.part)}, G${setup.offset}.`,
			made.length > 0 && paths.length === made.length && pathText(paths.reduce((sum, { length }) => sum + length, 0), paths.reduce((sum, path) => sum + pathMinutes(path, this.speeds), 0)), stock && `Stock ${stockText(stock)}.`,
			...this.geometry?.problems ?? [], !setup.operations.length && 'Add operations from the toolbar.', 'Double-click the setup to edit it.'].filter(Boolean).join(' ');
	}

	// The simulation.

	private simulate(): void {
		if (!this.playable) return;
		// A setup may have nothing but programs from files.
		if (!this.shownProgram && !this.hasOperations) this.selectedProgram = programsOf(this.cam, this.shown!.id)[0]?.id;
		this.finishRename(true);
		this.closePanel(false);
		this.simulation.open();
		this.refresh();
	}

	private simulated(setup: CamSetup, geometry: SetupGeometry | undefined): SimulatedSetup {
		const program = this.shownProgram;
		return {
			...(program ? { program: this.simulatedFile(program, geometry) } : {}),
			id: setup.id, name: setup.name, geometry, build: this.part?.build, speeds: machineSpeeds(setup.machine ?? usualProfile),
			operations: setup.operations.filter(({ suppressed }) => !suppressed).map(operation => {
				const plan = this.operationPlan(setup, operation, true);
				return {
					operation, tool: this.cam?.tools.find(({ id }) => id === operation.tool),
					path: plan?.path?.state === 'ready' ? plan.path.path : undefined, problem: plan && planProblem(plan),
				};
			}),
		};
	}

	private simulatedFile(program: CamProgram, geometry: SetupGeometry | undefined): SimulatedFile {
		const file = this.files.get(program), tools = this.cam?.tools ?? [], problem = programProblem(file, program, tools);
		let wrongLines = this.wrongLines.get(file);
		if (!wrongLines) this.wrongLines.set(file, wrongLines = new Map(file.problems.toReversed().flatMap(({ lines, harmless }) => lines.map(line => [line, harmless] as const))));
		return { id: program.id, name: program.name, wrongLines, ...(problem ? { problem } : geometry ? { played: playedFile(file, program, tools, this.stockTop(geometry)) } : {}) };
	}

	// The program.

	/** Why there is no program to give out now. */
	get exportBlocked(): string | undefined {
		return this.busy ?? (this.shown?.operations.some(({ suppressed }) => !suppressed) ? undefined : 'Add an operation first.');
	}

	/** Show the program of the setup in the view, to save it. */
	exportProgram(): void {
		const setup = this.shown;
		if (!setup || this.exportBlocked) return;
		this.finishRename(true);
		this.posting = setup.id;
		this.postDialog.open(this.postView(setup));
	}

	private async acceptRisk(): Promise<boolean> {
		return await this.workspace.confirmDialog.ask({
			title: 'G-code Disclaimer',
			message: programRisk,
			details: { heading: 'Before running the program', items: programPrecautions },
			buttons: [
				{ id: 'cancel', label: 'Cancel', align: 'start', autofocus: true },
				{
					id: 'save', label: 'Export at My Own Risk', tone: 'danger',
					acknowledgement: 'I have read and understood this warning and accept all risks associated with using the generated G-code.',
				},
			],
			cancelValue: 'cancel',
		}) === 'save';
	}

	/** What there is of a setup's program, and what is wrong with it. An operation without its toolpath holds all of it up. */
	private postView(setup: CamSetup): PostView {
		const { machine } = setup, geometry = this.planned(setup)?.geometry, build = this.part?.build;
		const program = setup.program ?? (this.cam?.setups.indexOf(setup) ?? 0) + 1;
		const { operations } = this.simulated(setup, geometry);
		const problems = [...build?.failure ? [build.failure] : [], ...operations.flatMap(({ operation, problem }) => problem ? [`${operation.name}: ${problem}`] : [])];
		if (!operations.length) problems.push('The setup has no operations.');
		const view: PostView = { setup: setup.name, machine, program, problems, check: { state: 'waiting' }, blocked: this.editBlocked };
		const ready = operations.flatMap(({ operation, tool, path }) => tool && path ? [{ id: operation.id, name: operation.name, tool, path, speed: operation.speed }] : []);
		if (!this.part?.done) return { ...view, waiting: 'Building the part…' };
		if (problems.length || !geometry || !build) return view;
		if (ready.length < operations.length) return { ...view, waiting: 'Making the toolpaths…' };
		if (!machine) return { ...view, waiting: 'Choose the machine first.' };
		const speeds = machineSpeeds(machine), key = programKey(geometry, ready, postTolerance, speeds);
		const job = { document: this.workspace.documentName(), setup: setup.name, machine, offset: setup.offset, program };
		const posted = contentKey([key, job, ready.map(({ speed }) => speed)]);
		if (this.posted?.key !== posted) this.posted = { key: posted, program: postProgram({ ...job, operations: ready.map(({ name, tool, speed, path }) => ({ name, tool, speed, moves: path.moves, cycles: path.cycles })) }) };
		this.check.start(key, geometry, build, ready, postTolerance, speeds);
		return { ...view, posted: this.posted.program, check: this.check.state, time: this.check.program?.totals.all };
	}

	private setupSheet(): void {
		const setup = this.setup(this.posting), view = setup && this.postView(setup), { program } = this.check, geometry = this.planned(setup)?.geometry;
		if (!setup?.machine || !view?.posted?.files.length || !geometry) return;
		const names = new Map(this.panelContext(setup).bodies.map(({ id, name }) => [id, name]));
		const sheet = setupSheet({
			document: this.workspace.documentName(), setup, machine: setup.machine, part: this.partName(setup.part), bodyName: id => names.get(id) ?? `Body ${id}`, geometry,
			operations: this.simulated(setup, geometry).operations.flatMap(({ operation, tool, path }) => tool && path ? [{ operation, tool, path }] : []), posted: view.posted, program,
			warnings: view.check.state === 'ready' ? [...view.check.collisions, ...view.check.notes] : ['The program was not simulated to its end.'], picture: this.workspace.picture(),
		});
		if (sheet) this.workspace.download(setupSheetPage(sheet), `${this.workspace.documentName()} ${setup.name} Setup Sheet.html`, 'text/html');
	}

	private openMachines(machine: CamMachine | undefined): void {
		if (!this.available) return;
		this.machineDialog.open([...this.cam?.setups ?? [], ...this.draft ? [this.draft.setup] : []].flatMap(setup => setup.machine ?? []), machine);
	}

	private changeMachines(changes: readonly { from: CamMachine; to: CamMachine }[]): boolean {
		const changed = ({ machine }: CamSetup) => machine && changes.find(({ from }) => sameMachine(from, machine))?.to;
		if (this.cam?.setups.some(changed) && !this.workspace.documents.editCam(cam => {
			for (const setup of cam.setups) {
				const machine = changed(setup);
				if (machine) setup.machine = structuredClone(machine);
			}
		})) return false;
		const machine = this.draft && changed(this.draft.setup);
		if (this.draft && machine) this.draft.setup = { ...this.draft.setup, machine: structuredClone(machine) };
		return true;
	}

	private changeSetup(id: number | undefined, change: (setup: CamSetup) => void): void {
		if (!this.available) return;
		this.workspace.documents.editCam(cam => {
			const setup = cam.setups.find(entry => entry.id === id);
			if (setup) change(setup);
		});
		this.refresh();
	}

	// The setup form.

	private newSetup(): void {
		if (!this.available) return;
		this.finishRename(true);
		const { documents } = this.workspace;
		const part = this.setup(this.selected)?.part ?? documents.activePartId;
		// Most are made on the machine of the last one.
		const machine = this.cam?.setups.findLast(setup => setup.machine)?.machine ?? loadMachines()[0];
		this.openPanel({ setup: { ...defaultSetup(0, nextSetupName(this.cam?.setups ?? []), part), ...(machine ? { machine: structuredClone(machine) as CamMachine } : {}) } }, 'New Setup');
	}

	private editSetup(id: number): void {
		const setup = this.setup(id);
		if (!setup || !this.available) return;
		this.finishRename(true);
		this.selected = id;
		this.openPanel({ setup: structuredClone(setup) as CamSetup, editing: id }, 'Edit Setup');
	}

	private openPanel(draft: Draft, title: string): void {
		this.closePanel(false);
		this.simulation.close();
		this.draft = draft;
		this.panel.open(draft.setup, title);
		this.refresh();
	}

	private closePanel(refresh = true): void {
		if (!this.editing) return;
		if (this.step) this.lastPaths.delete(this.step.editing ?? 0);
		this.panel.close();
		this.operationPanel.close();
		this.programPanel.close();
		this.draft = this.step = this.fileStep = undefined;
		if (refresh) this.refresh();
	}

	private commit(): void {
		const { draft } = this;
		if (!draft || !this.available) return;
		const setup = { ...draft.setup, name: draft.setup.name.trim().slice(0, setupNameLimit) };
		const saved = this.setup(draft.editing);
		if (!saved || contentKey(saved) !== contentKey(setup)) {
			let id = draft.editing;
			const done = this.workspace.documents.editCam(cam => {
				const index = cam.setups.findIndex(entry => entry.id === id);
				if (index >= 0) cam.setups[index] = setup;
				else cam.setups.push({ ...setup, id: id = cam.nextId++ });
			});
			if (!done) return;
			this.selected = id;
			this.selectedOperation = this.selectedProgram = undefined;
		}
		this.closePanel();
	}

	// The operation form.

	/** The document's tools, and those of the library that it does not have, with ids below 0. */
	private toolbox(): CamTool[] {
		const own = this.cam?.tools ?? [];
		const known = new Set(own.map(tool => contentKey({ ...tool, id: 0, number: 0 })));
		return [...structuredClone([...own]), ...loadLibrary().tools.filter(tool => !known.has(contentKey({ ...tool, id: 0, number: 0 }))).map(tool => ({ ...tool, id: -tool.id }))];
	}

	private newOperation(kind: OperationKind): void {
		const setup = this.setup(this.step?.setup ?? this.selected);
		if (!this.available || !setup) return;
		this.finishRename(true);
		const tools = this.toolbox();
		const last = setup.operations.findLast(operation => operation.kind === kind)?.tool;
		// A face is best made with a large mill, the rest with a usual size.
		const wanted = { face: Infinity, pocket: 6, adaptive: 6, contour: 6, chamfer: 6, drill: 5, bore: 6, rough: 10, parallel: 6, waterline: 6 }[kind], [usual] = toolFits[kind];
		// One of the document is taken first, unless it is much larger or smaller.
		const off = ({ diameter, angle, id }: CamTool) => (wanted === Infinity ? -diameter : Math.abs(diameter - wanted)) + (id > 0 ? 0 : 2)
			// Most chamfers are of 45°.
			+ (kind === 'chamfer' ? Math.abs((angle ?? 90) - 90) : 0);
		const nearest = (list: CamTool[]) => list.filter(tool => tool.kind === usual).sort((a, b) => off(a) - off(b))[0];
		const tool = tools.find(({ id }) => id === last) ?? nearest(tools) ?? tools.find(entry => toolFits[kind].includes(entry.kind));
		if (!tool) return this.workspace.show('No tool fits this operation. Add one in the Tool Library.', true);
		this.openOperation({ operation: newOperation(kind, nextOperationName(setup.operations, kind), tool), setup: setup.id, tools }, newOperationTitle(kind));
	}

	private editOperation(id: number): void {
		const found = findOperation(this.cam, id);
		if (!found || !this.available) return;
		this.finishRename(true);
		this.selected = found.setup.id;
		[this.selectedOperation, this.selectedProgram] = [id, undefined];
		this.openOperation({ operation: structuredClone(found.operation) as CamOperation, setup: found.setup.id, editing: id, tools: this.toolbox() }, `Edit ${operationLabels[found.operation.kind]}`);
	}

	private openOperation(step: Step, title: string): void {
		this.closePanel(false);
		this.simulation.close();
		this.step = step;
		this.operationPanel.open(step.operation, title, operationIcon(step.operation.kind), step.editing !== undefined);
		this.refresh();
	}

	private commitOperation(): void {
		const { step } = this;
		if (!step || !this.available) return;
		const operation = { ...step.operation, name: step.operation.name.trim().slice(0, setupNameLimit) };
		const saved = findOperation(this.cam, step.editing)?.operation;
		if (!saved || contentKey(saved) !== contentKey(operation)) {
			let { id } = operation;
			const done = this.workspace.documents.editCam(cam => {
				const operations = cam.setups.find(setup => setup.id === step.setup)?.operations;
				if (!operations) return;
				if (operation.tool < 0) {
					const tool = step.tools.find(entry => entry.id === operation.tool)!;
					operation.tool = cam.nextId++;
					cam.tools.push({ ...structuredClone(tool), id: operation.tool, number: freeToolNumber(cam.tools, tool.number) });
				}
				const index = operations.findIndex(entry => entry.id === step.editing);
				if (index >= 0) operations[index] = operation;
				else operations.push({ ...operation, id: id = cam.nextId++ });
			});
			if (!done) return;
			this.selected = step.setup;
			[this.selectedOperation, this.selectedProgram] = [id, undefined];
		}
		this.closePanel(false);
		// Whoever makes or changes an operation wants to see it.
		const made = findOperation(this.cam, step.editing ?? this.selectedOperation);
		this.calculate(made?.setup, made ? [made.operation] : []);
	}

	private changeOperation(id: number, change: (operations: CamOperation[], index: number, cam: CamData) => void): void {
		if (!this.available) return;
		this.workspace.documents.editCam(cam => {
			for (const { operations } of cam.setups) {
				const index = operations.findIndex(operation => operation.id === id);
				if (index >= 0) return change(operations, index, cam);
			}
		});
	}

	private duplicateOperation(id: number): void {
		let copy: number | undefined;
		this.changeOperation(id, (operations, index, cam) => {
			copy = cam.nextId++;
			operations.splice(index + 1, 0, { ...structuredClone(operations[index]), id: copy, name: nextOperationName(operations, operations[index].kind) });
		});
		this.selectedOperation = copy ?? this.selectedOperation;
		this.refresh();
	}

	private moveOperation(id: number, by: -1 | 1): void {
		const operations = findOperation(this.cam, id)?.setup.operations;
		const index = operations?.findIndex(operation => operation.id === id) ?? -1;
		if (!operations?.[index + by]) return;
		this.treeFocus = `operation:${id}`;
		this.changeOperation(id, (list, from) => void list.splice(from + by, 0, ...list.splice(from, 1)));
	}

	private deleteOperation(id: number): void {
		const found = findOperation(this.cam, id);
		if (!found || !this.available) return;
		this.treeFocus = this.neighbor(found.setup.operations, id, 'operation') ?? `setup:${found.setup.id}`;
		const [kind, next] = this.treeFocus.split(':');
		this.selectedOperation = kind === 'operation' ? Number(next) : undefined;
		this.changeOperation(id, (operations, index) => void operations.splice(index, 1));
	}

	// Programs from files.

	/** Why no G-code can be taken in now. */
	get importBlocked(): string | undefined {
		return this.editBlocked ?? (this.cam?.setups.length ? this.busy : 'Add a setup first: it has the stock for the program.');
	}

	/** Ask for a file with G-code for the setup in the view. */
	importProgram(): void {
		if (!this.importBlocked) this.chooseFile(undefined);
	}

	private chooseFile(replacing: number | undefined): void {
		if (!this.available || !this.cam?.setups.length) return;
		this.replacing = replacing;
		this.fileInput.click();
	}

	/** Open the G-code of a file for the shown setup, or as the new text of a program. */
	async openProgram(file: Blob & { name: string }, replacing?: number): Promise<void> {
		const { workspace } = this, known = findProgram(this.cam, replacing);
		if (file.size > programLimit) return workspace.show(`A program can have up to ${programLimit / 1024 ** 2} MB.`, true);
		const text = await file.text();
		const setup = known?.setup ?? this.shown?.id ?? this.selected;
		if (!this.available || setup === undefined || !this.setup(setup) || (replacing !== undefined && !findProgram(this.cam, replacing))) return;
		const program: CamProgram = known ? { ...known, text } : { id: 0, setup, name: file.name.replace(/\.[^.]+$/, '').trim().slice(0, setupNameLimit) || 'Program', text, unit: 'mm', tools: [] };
		if (!this.files.get(program).moves.length) return workspace.show(`${file.name} has no G-code that MirCAD can read.`, true);
		this.editProgram(program, known?.id);
	}

	private editProgram(program: CamProgram, editing?: number): void {
		if (!this.available) return;
		this.finishRename(true);
		this.closePanel(false);
		this.simulation.close();
		this.selected = program.setup;
		const { tools, chosen } = guessTools(this.files.get(program), this.toolbox(), program.tools);
		this.fileStep = { program: { ...program, tools: chosen }, editing, tools };
		this.programPanel.open(this.fileStep.program, editing === undefined ? 'Import G-code' : 'Edit Program');
		this.refresh();
	}

	private commitProgram(): void {
		const step = this.fileStep;
		if (!step || !this.available) return;
		let id: number | undefined;
		if (!this.workspace.documents.editCam(cam => { id = addProgram(cam, step.program, step.tools); })) return;
		this.selected = step.program.setup;
		[this.selectedOperation, this.selectedProgram] = [undefined, id];
		this.closePanel();
	}

	private deleteProgram(id: number): void {
		const program = findProgram(this.cam, id);
		if (!program || !this.available) return;
		this.treeFocus = this.neighbor(programsOf(this.cam, program.setup), id, 'program') ?? `setup:${program.setup}`;
		const [kind, next] = this.treeFocus.split(':');
		this.selectedProgram = kind === 'program' ? Number(next) : undefined;
		this.workspace.documents.editCam(cam => setPrograms(cam, (cam.programs ?? []).filter(entry => entry.id !== id)));
	}

	// The tools.

	private openTools(tool?: number): void {
		if (!this.available || this.busy) {
			if (this.busy) this.workspace.show(this.busy, true);
			return;
		}
		this.finishRename(true);
		this.toolDialog.open(this.cam?.tools ?? [], tool, id => this.toolUse(id));
	}

	/** Why a tool has to stay. */
	private toolUse(id: number): string | undefined {
		const names = [...toolUses(this.cam, id), ...programUses(this.cam, id)].map(({ name }) => name);
		return names.length ? `Used by ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}.` : undefined;
	}

	private deleteTool(id: number): void {
		if (!this.available) return;
		const use = this.toolUse(id);
		if (use) return this.workspace.show(`The tool cannot be deleted. ${use}`, true);
		this.treeFocus = this.neighbor(this.cam?.tools ?? [], id, 'tool');
		this.workspace.documents.editCam(cam => { cam.tools = cam.tools.filter(tool => tool.id !== id); });
	}

	// The browser.

	private neighbor(items: readonly { id: number }[], id: number, kind: RowKind): string | undefined {
		const index = items.findIndex(item => item.id === id);
		const next = items[index + 1] ?? items[index - 1];
		return next && `${kind}:${next.id}`;
	}

	private rowKey(element: Element): string | undefined {
		const row = element.closest<HTMLElement>('[data-setup], [data-operation], [data-program], [data-tool]');
		for (const kind of ['setup', 'operation', 'program', 'tool'] as const) if (row?.dataset[kind] !== undefined) return `${kind}:${row.dataset[kind]}`;
		return undefined;
	}

	/** The header counts setups, not what is in them. */
	private countSetups(): void {
		const count = this.setupList.querySelectorAll('[data-setup]').length;
		const meta = this.tree.root.querySelector('#cam-setups-toggle .tree-meta');
		if (meta) meta.textContent = count ? String(count) : '';
	}

	private updateTree(): void {
		if (!this.active || this.renaming) return;
		const focused = document.activeElement;
		const focus = this.treeFocus ?? (focused && this.tree.root.contains(focused) ? this.rowKey(focused) : undefined);
		this.treeFocus = undefined;
		const setups = this.cam?.setups ?? [], tools = this.cam?.tools ?? [];
		const several = this.workspace.documents.parts.length > 1;
		const shownProgram = this.fileStep ? this.fileStep.editing : this.shownProgram?.id;
		const shown = this.draft ? this.draft.editing : this.step || this.fileStep ? undefined : this.selectedOperation === undefined && shownProgram === undefined ? this.selected : undefined;
		const shownOperation = this.draft || this.fileStep ? undefined : this.step ? this.step.editing : this.selectedOperation;
		this.setupList.replaceChildren(...setups.flatMap(setup => {
			const { row, main } = treeRow(setup.name, mircadIcons.camSetup, setup.id === shown, `G${setup.offset}`);
			row.dataset.setup = String(setup.id);
			main.title = several ? `${setup.name}: ${this.partName(setup.part)}` : setup.name;
			main.onclick = () => this.select(setup.id);
			main.ondblclick = () => this.editSetup(setup.id);
			markTreeItem(main, 2);
			return [row, ...setup.operations.map(operation => this.operationRow(setup, operation, operation.id === shownOperation)), ...programsOf(this.cam, setup.id).map(program => this.programRow(program, program.id === shownProgram))];
		}));
		this.toolList.replaceChildren(...tools.map(tool => {
			const name = toolName(tool);
			const { row, main } = treeRow(name, mircadIcons.camTool, false, `T${tool.number}`);
			row.dataset.tool = String(tool.id);
			main.title = name;
			main.ondblclick = () => this.openTools(tool.id);
			markTreeItem(main, 2);
			return row;
		}));
		this.tree.root.querySelector<HTMLElement>('[data-empty="setups"]')!.hidden = setups.length > 0;
		this.tree.root.querySelector<HTMLElement>('[data-empty="tools"]')!.hidden = tools.length > 0;
		this.tree.sync();
		this.countSetups();
		if (focus) {
			const [kind, id] = focus.split(':');
			this.tree.root.querySelector<HTMLButtonElement>(`[data-${kind}="${id}"] .tree-item-button`)?.focus({ preventScroll: true });
			this.tree.syncTabStops();
		}
	}

	private operationRow(setup: CamSetup, operation: CamOperation, selected: boolean): HTMLElement {
		const plan = operation.suppressed ? undefined : this.operationPlan(setup, operation);
		const problem = (plan && planProblem(plan)) ?? (this.simulation.isOpen ? this.simulation.problem(operation.id) : undefined);
		const tool = this.cam?.tools.find(({ id }) => id === operation.tool);
		const { row, main } = treeRow(operation.name, operationIcon(operation.kind), selected, problem ? '!' : plan?.path?.state === 'making' ? isShape(operation) ? 'Calculating…' : '…' : tool ? `T${tool.number}` : undefined);
		row.dataset.operation = String(operation.id);
		row.classList.add('cam-operation-row');
		if (operation.suppressed) row.dataset.suppressed = '';
		if (problem) row.dataset.failed = '';
		main.title = [operation.name, operation.suppressed && 'Suppressed', problem, plan?.path?.state === 'waiting' && 'No toolpath yet.'].filter(Boolean).join('\n');
		if (problem) main.setAttribute('aria-label', `${operation.name}: ${problem}`);
		main.onclick = () => this.select(setup.id, operation.id);
		main.ondblclick = () => this.editOperation(operation.id);
		markTreeItem(main, 3);
		if (!problem && plan?.path?.state === 'waiting') {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'cam-row-calculate';
			button.textContent = 'Calculate';
			button.tabIndex = -1;
			button.setAttribute('aria-label', `Calculate the toolpath of ${operation.name}`);
			setBlocked(button, this.editBlocked ?? this.busy, 'Calculate the toolpath. It takes longer in 3D, so MirCAD waits until you ask for it.');
			button.onclick = () => this.calculate(setup, [operation]);
			main.after(button);
		}
		return row;
	}

	private programRow(program: CamProgram, selected: boolean): HTMLElement {
		const file = this.files.get(program), problem = programProblem(file, program, this.cam?.tools ?? []), lost = file.problems.filter(({ harmless }) => !harmless);
		const { row, main } = treeRow(program.name, mircadIcons.camProgram, selected, problem || lost.length ? '!' : 'NC');
		row.dataset.program = String(program.id);
		row.classList.add('cam-operation-row');
		if (problem) row.dataset.failed = '';
		main.title = [program.name, problem, ...lost.slice(0, 5).map(({ text }) => text)].filter(Boolean).join('\n');
		if (problem) main.setAttribute('aria-label', `${program.name}: ${problem}`);
		main.onclick = () => this.select(program.setup, undefined, program.id);
		main.ondblclick = () => this.editProgram(program, program.id);
		markTreeItem(main, 3);
		return row;
	}

	private select(id: number, operation?: number, program?: number): void {
		if (operation !== undefined && id === this.selected && this.selectedProgram === undefined) this.simulation.showOperation(operation);
		// What is being edited stays in the view until it is done.
		if (this.editing || (id === this.selected && operation === this.selectedOperation && program === this.selectedProgram)) return;
		this.selected = id;
		[this.selectedOperation, this.selectedProgram] = [operation, program];
		this.refresh();
	}

	private openOperationMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const found = findOperation(this.cam, id);
		if (!found) return;
		const { setup, operation } = found, index = setup.operations.indexOf(operation);
		const blocked = this.editBlocked ?? this.busy;
		this.select(setup.id, id);
		const state = isShape(operation) && !operation.suppressed ? this.operationPlan(setup, operation)?.path?.state : undefined;
		this.workspace.menu.open({
			x, y, label: 'Operation', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				...state === 'waiting' ? [{ kind: 'action', id: 'calculate', label: 'Calculate Toolpath', icon: mircadIcons.camSimulate, blocked: this.busy, onSelect: () => this.calculate(setup, [operation]) } as const, { kind: 'separator' } as const]
					: state === 'making' ? [{ kind: 'action', id: 'stop', label: 'Stop Calculating', onSelect: () => this.stopCalculating() } as const, { kind: 'separator' } as const] : [],
				{ kind: 'action', id: 'edit', label: 'Edit', icon: mircadIcons.edit, blocked, onSelect: () => this.editOperation(id) },
				{ kind: 'action', id: 'rename', label: 'Rename', icon: mircadIcons.rename, shortcut: 'F2', blocked, onSelect: () => this.startRename('operation', id) },
				{ kind: 'action', id: 'duplicate', label: 'Duplicate', icon: mircadIcons.duplicate, blocked, onSelect: () => this.duplicateOperation(id) },
				{
					kind: 'action', id: 'suppress', label: operation.suppressed ? 'Unsuppress' : 'Suppress', icon: operation.suppressed ? mircadIcons.eye : mircadIcons.eyeOff, blocked,
					onSelect: () => this.changeOperation(id, (operations, at) => {
						if (operations[at].suppressed) delete operations[at].suppressed;
						else operations[at].suppressed = true;
					}),
				},
				{ kind: 'separator' },
				{ kind: 'action', id: 'up', label: 'Move Up', shortcut: 'Alt+↑', blocked: blocked ?? (index ? undefined : 'This is the first operation.'), onSelect: () => this.moveOperation(id, -1) },
				{ kind: 'action', id: 'down', label: 'Move Down', shortcut: 'Alt+↓', blocked: blocked ?? (index < setup.operations.length - 1 ? undefined : 'This is the last operation.'), onSelect: () => this.moveOperation(id, 1) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, shortcut: 'Del', tone: 'danger', blocked, onSelect: () => this.deleteOperation(id) },
			],
		});
	}

	private openProgramMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const program = findProgram(this.cam, id);
		if (!program) return;
		const blocked = this.editBlocked ?? this.busy;
		this.select(program.setup, undefined, id);
		this.workspace.menu.open({
			x, y, label: 'Program', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'edit', label: 'Edit', icon: mircadIcons.edit, blocked, onSelect: () => this.editProgram(program, id) },
				{ kind: 'action', id: 'rename', label: 'Rename', icon: mircadIcons.rename, shortcut: 'F2', blocked, onSelect: () => this.startRename('program', id) },
				{ kind: 'action', id: 'replace', label: 'Replace File…', icon: mircadIcons.camProgram, blocked, onSelect: () => this.chooseFile(id) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, shortcut: 'Del', tone: 'danger', blocked, onSelect: () => this.deleteProgram(id) },
			],
		});
	}

	private openSetupMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const setup = this.setup(id);
		if (!setup) return;
		const blocked = this.editBlocked ?? this.busy;
		this.select(id);
		this.workspace.menu.open({
			x, y, label: 'Setup', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				...this.waitingIn(setup).length ? [{ kind: 'action', id: 'calculate', label: 'Calculate Toolpaths', icon: mircadIcons.camSimulate, blocked: this.busy, onSelect: () => this.calculate(setup) } as const, { kind: 'separator' } as const]
					: this.waitingIn(setup, 'making').length ? [{ kind: 'action', id: 'stop', label: 'Stop Calculating', onSelect: () => this.stopCalculating() } as const, { kind: 'separator' } as const] : [],
				{ kind: 'action', id: 'edit', label: 'Edit', icon: mircadIcons.edit, blocked, onSelect: () => this.editSetup(id) },
				{ kind: 'action', id: 'rename', label: 'Rename', icon: mircadIcons.rename, shortcut: 'F2', blocked, onSelect: () => this.startRename('setup', id) },
				{ kind: 'action', id: 'duplicate', label: 'Duplicate', icon: mircadIcons.duplicate, blocked, onSelect: () => this.duplicateSetup(id) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'edit-part', label: 'Edit Part', icon: mircadIcons.body, blocked, onSelect: () => this.workspace.editPart(setup.part) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, shortcut: 'Del', tone: 'danger', blocked, onSelect: () => this.deleteSetup(id) },
			],
		});
	}

	private openToolMenu(id: number, x: number, y: number, row: HTMLElement): void {
		const blocked = this.editBlocked ?? this.busy;
		this.workspace.menu.open({
			x, y, label: 'Tool', highlightEl: row, anchorEl: row.querySelector<HTMLElement>('.tree-item-button') ?? undefined,
			items: [
				{ kind: 'action', id: 'edit', label: 'Edit', icon: mircadIcons.edit, blocked, onSelect: () => this.openTools(id) },
				{ kind: 'separator' },
				{ kind: 'action', id: 'delete', label: 'Delete', icon: mircadIcons.remove, shortcut: 'Del', tone: 'danger', blocked: blocked ?? this.toolUse(id), onSelect: () => this.deleteTool(id) },
			],
		});
	}

	private duplicateSetup(id: number): void {
		if (!this.available) return;
		let copy: number | undefined;
		this.workspace.documents.editCam(cam => {
			const index = cam.setups.findIndex(setup => setup.id === id);
			if (index < 0) return;
			copy = cam.nextId++;
			cam.setups.splice(index + 1, 0, {
				...structuredClone(cam.setups[index]), id: copy, name: nextSetupName(cam.setups),
				operations: structuredClone(cam.setups[index].operations).map(operation => ({ ...operation, id: cam.nextId++ })),
			});
			setPrograms(cam, [...cam.programs ?? [], ...programsOf(cam, id).map(program => ({ ...program, tools: structuredClone(program.tools), id: cam.nextId++, setup: copy! }))]);
		});
		if (copy !== undefined) [this.selected, this.selectedOperation, this.selectedProgram] = [copy, undefined, undefined];
		this.refresh();
	}

	private deleteSetup(id: number): void {
		if (!this.available) return;
		const next = this.neighbor(this.cam?.setups ?? [], id, 'setup');
		this.treeFocus = next;
		if (next) [this.selected, this.selectedOperation, this.selectedProgram] = [Number(next.split(':')[1]), undefined, undefined];
		this.workspace.documents.editCam(cam => removeSetup(cam, id));
	}

	private named(cam: Readonly<CamData> | undefined, kind: NamedKind, id: number): { name: string } | undefined {
		return kind === 'program' ? findProgram(cam, id) : kind === 'setup' ? cam?.setups.find(setup => setup.id === id) : findOperation(cam, id)?.operation;
	}

	private startRename(kind: NamedKind, id: number): void {
		const item = this.named(this.cam, kind, id);
		const main = this.setupList.querySelector<HTMLButtonElement>(`[data-${kind}="${id}"] .tree-item-button`);
		if (!item || !main || !this.available || this.renaming || this.editing) return;
		const field = document.createElement('input');
		field.className = 'tree-rename-input';
		field.type = 'text';
		field.maxLength = setupNameLimit;
		field.value = item.name;
		field.setAttribute('aria-label', `${kind[0].toUpperCase()}${kind.slice(1)} name`);
		main.hidden = true;
		main.after(field);
		this.renaming = { kind, id, field };
		field.addEventListener('keydown', event => {
			if (event.key !== 'Enter' && event.key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			this.finishRename(event.key === 'Enter');
		});
		field.addEventListener('blur', () => this.finishRename(true));
		field.focus();
		field.select();
	}

	private finishRename(commit: boolean): void {
		const { renaming } = this;
		if (!renaming) return;
		this.renaming = undefined;
		if (document.activeElement === renaming.field) this.treeFocus = `${renaming.kind}:${renaming.id}`;
		const name = renaming.field.value.trim().slice(0, setupNameLimit);
		if (commit && name && name !== this.named(this.cam, renaming.kind, renaming.id)?.name) {
			this.workspace.documents.editCam(cam => {
				const item = this.named(cam, renaming.kind, renaming.id);
				if (item) item.name = name;
			});
		}
		this.updateTree();
	}

	// The keyboard.

	private treeKeydown(event: KeyboardEvent): boolean {
		const active = document.activeElement;
		if (!(active instanceof HTMLElement) || !this.tree.root.contains(active)) return false;
		if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
			const main = this.tree.controlOf(active);
			if (!main || main.classList.contains('tree-folder')) return false;
			const rect = main.getBoundingClientRect();
			main.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 24, clientY: rect.bottom }));
			return true;
		}
		if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') return this.tree.moveAcrossLevels(event.key === 'ArrowRight' ? 'in' : 'out', active);
		const direction = ({ ArrowUp: 'up', ArrowDown: 'down', Home: 'first', End: 'last' } as const)[event.key];
		if (direction) {
			const next = this.tree.step(this.tree.navigation(true), this.tree.controlOf(active), direction);
			next?.focus({ preventScroll: true });
			next?.scrollIntoView({ block: 'nearest' });
			const key = next && this.rowKey(next);
			const id = Number(key?.split(':')[1]);
			if (key?.startsWith('setup:')) this.select(id);
			const found = key?.startsWith('operation:') ? findOperation(this.cam, id) : undefined;
			if (found) this.select(found.setup.id, id);
			const program = key?.startsWith('program:') ? findProgram(this.cam, id) : undefined;
			if (program) this.select(program.setup, undefined, id);
			this.tree.syncTabStops();
			return true;
		}
		const key = this.rowKey(active);
		if (!key || this.editing) return false;
		const [kind, id] = [key.split(':')[0], Number(key.split(':')[1])];
		if (event.key === 'Enter') {
			if (kind === 'setup') this.editSetup(id);
			else if (kind === 'operation') this.editOperation(id);
			else if (kind === 'program') this.editProgram(findProgram(this.cam, id)!, id);
			else this.openTools(id);
			return true;
		}
		if (event.key === 'F2' && (kind === 'setup' || kind === 'operation' || kind === 'program')) {
			this.startRename(kind, id);
			return true;
		}
		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (kind === 'setup') this.deleteSetup(id);
			else if (kind === 'operation') this.deleteOperation(id);
			else if (kind === 'program') this.deleteProgram(id);
			else this.deleteTool(id);
			return true;
		}
		return false;
	}

	private keydown(event: KeyboardEvent): void {
		const { documents, confirmDialog, menu } = this.workspace;
		if (!this.active || event.defaultPrevented || confirmDialog.open || this.toolDialog.isOpen || this.machineDialog.isOpen || this.postDialog.isOpen || this.workspace.modalOpen() || menu.isOpen || documents.isSaving) return;
		if (event.key === 'Escape' && this.draft && this.pick && this.pick !== 'body' && !(event.target instanceof HTMLInputElement)) {
			event.preventDefault();
			this.panel.stopPicking();
			return;
		}
		if (event.key === 'Escape' && this.step && this.operationPanel.choosingHeight && !(event.target instanceof HTMLInputElement)) {
			event.preventDefault();
			this.operationPanel.stopPicking();
			return;
		}
		if (handleToolKey(event, 'manufacture')) return;
		if (event.target instanceof Element && event.target.closest('input:not([type="range"], [type="checkbox"]), select, textarea, [contenteditable]')) return;
		if (!(document.activeElement && this.tree.root.contains(document.activeElement) && event.key !== ' ') && this.simulation.keydown(event)) {
			event.preventDefault();
			return;
		}
		if (event.target instanceof HTMLInputElement) return;
		if (event.altKey && !event.ctrlKey && !event.metaKey && !this.editing && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
			const key = document.activeElement && this.tree.root.contains(document.activeElement) ? this.rowKey(document.activeElement) : undefined;
			if (!key?.startsWith('operation:')) return;
			event.preventDefault();
			this.moveOperation(Number(key.split(':')[1]), event.key === 'ArrowUp' ? -1 : 1);
			return;
		}
		if (!event.ctrlKey && !event.metaKey && !event.altKey && this.treeKeydown(event)) {
			event.preventDefault();
			return;
		}
		if ((event.ctrlKey || event.metaKey) && (event.code === 'KeyZ' || (event.ctrlKey && event.code === 'KeyY'))) {
			event.preventDefault();
			if (this.editing) this.closePanel();
			this.workspace.restoreHistory(event.shiftKey || event.code === 'KeyY' ? 'redo' : 'undo');
		}
	}
}

/** Why an operation has no toolpath, if it will not get one. */
const planProblem = ({ planned, path }: PlannedOperation): string | undefined => planned.problems[0] ?? (path?.state === 'failed' ? path.problem : undefined);
