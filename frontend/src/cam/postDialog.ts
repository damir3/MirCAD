import { strToU8, zipSync } from 'three/addons/libs/fflate.module.js';
import { setBlocked } from '../blocked';
import { draggableDialog } from '../dialogDrag';
import { mircadIcons } from '../icons';
import { lastProgram } from './camData';
import { toolChangeLabels, type CamMachine } from './camMachine';
import { clockText } from './camTime';
import { fillMachines, machineChoices } from './machineDialog';
import { dialects } from './post/dialect';
import type { PostedProgram } from './post/program';
import type { CheckState } from './programCheck';

/** What the dialog shows of a setup. */
export interface PostView {
	setup: string;
	machine?: CamMachine;
	program: number;
	/** Absent while something is not there yet, or cannot be: `waiting` says what. */
	posted?: PostedProgram;
	waiting?: string;
	/** Why the setup has no program at all. */
	problems: readonly string[];
	check: CheckState;
	/** In seconds. */
	time?: number;
	blocked?: string;
}

export interface PostDialogHandlers {
	setMachine(machine: CamMachine): void;
	editMachines(machine: CamMachine | undefined): void;
	setProgram(program: number): void;
	setupSheet(): void;
	/** Warns of what a program can do. Nothing is saved unless the user agrees. */
	acceptRisk(): Promise<boolean>;
	download(contents: BlobPart, name: string, type: string): void;
	closed(): void;
}

/** A long program would make the page slow, and nobody reads it here. */
const shownLines = 3000;

/** Gives out the programs of a setup, with what was found out about them. */
export class PostDialog {
	private readonly dialog = document.createElement('dialog');
	private readonly title: HTMLElement;
	private readonly machine: HTMLSelectElement;
	private readonly program: HTMLInputElement;
	private readonly facts: HTMLElement;
	private readonly checks: HTMLElement;
	private readonly file: HTMLSelectElement;
	private readonly text: HTMLElement;
	private readonly sheet: HTMLButtonElement;
	private readonly one: HTMLButtonElement;
	private readonly all: HTMLButtonElement;
	private machines: CamMachine[] = [];
	private view: PostView | undefined;
	private shown: string | undefined;

	constructor(private readonly handlers: PostDialogHandlers) {
		this.dialog.className = 'param-modal-dialog mircad-materials-dialog cam-post-dialog';
		this.dialog.setAttribute('aria-labelledby', 'cam-post-dialog-title');
		this.dialog.innerHTML = `
			<form novalidate>
				<header class="param-modal-header">
					<div class="param-modal-title-wrap">
						<span class="param-modal-icon">${mircadIcons.camPost}</span>
						<h2 class="param-modal-title" id="cam-post-dialog-title"></h2>
					</div>
					<button class="btn-modal-close" type="button" data-cancel aria-label="Close">×</button>
				</header>
				<div class="param-modal-body">
					<div class="cam-post-settings">
						<div class="inspector-param-row"><span class="inspector-param-label">Machine</span>
							<span class="cam-machine-choice"><select class="mircad-field" data-machine aria-label="Machine"></select>
								<button class="btn-param-action" type="button" data-edit title="Edit the machines of this browser">Edit…</button></span></div>
						<label class="inspector-param-row" data-row="program" title="The number that the control keeps the program under, O in G-code"><span class="inspector-param-label">Program Number</span>
							<input class="mircad-field" data-program type="number" min="1" max="${lastProgram}" step="1" required></label>
						<p class="mircad-hint" data-facts></p>
						<h3 class="assembly-subtitle">Checks</h3>
						<ul class="cam-post-checks" role="status"></ul>
					</div>
					<div class="cam-post-file">
						<select class="mircad-field" data-file aria-label="File"></select>
						<pre class="cam-post-text" tabindex="0" aria-label="G-code"></pre>
					</div>
				</div>
				<footer class="param-modal-footer">
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-sheet title="Save a page to print: the stock, the program zero, the tools and the operations">Setup Sheet</button>
					</div>
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-cancel>Close</button>
						<button class="btn-param-action" type="button" data-one>Save This File</button>
						<button class="btn-param-action primary" type="submit">Save</button>
					</div>
				</footer>
			</form>`;
		document.body.append(this.dialog);
		draggableDialog(this.dialog);
		const find = <T extends HTMLElement>(selector: string) => this.dialog.querySelector<T>(selector)!;
		this.title = find('.param-modal-title');
		this.machine = find('[data-machine]');
		this.program = find('[data-program]');
		this.facts = find('[data-facts]');
		this.checks = find('.cam-post-checks');
		this.file = find('[data-file]');
		this.text = find('.cam-post-text');
		this.sheet = find('[data-sheet]');
		this.one = find('[data-one]');
		this.all = find('[type="submit"]');
		this.machine.onchange = () => {
			const chosen = this.machines[Number(this.machine.value)];
			if (chosen && this.machine.value) this.handlers.setMachine(structuredClone(chosen));
		};
		find<HTMLButtonElement>('[data-edit]').onclick = () => this.handlers.editMachines(this.view?.machine);
		this.program.onchange = () => {
			const { valueAsNumber: value } = this.program;
			if (Number.isInteger(value) && value >= 1 && value <= lastProgram) this.handlers.setProgram(value);
			else if (this.view) this.program.value = String(this.view.program);
		};
		this.file.onchange = () => this.showText();
		this.sheet.onclick = () => this.handlers.setupSheet();
		this.one.onclick = () => void this.save(false);
		for (const button of Array.from(this.dialog.querySelectorAll<HTMLButtonElement>('[data-cancel]'))) button.onclick = () => this.dialog.close();
		find<HTMLFormElement>('form').onsubmit = event => {
			event.preventDefault();
			if (!this.all.disabled) void this.save(true);
		};
		this.dialog.addEventListener('close', () => {
			this.view = this.shown = undefined;
			this.text.textContent = '';
			this.handlers.closed();
		});
	}

	get isOpen(): boolean {
		return this.dialog.open;
	}

	open(view: PostView): void {
		if (this.dialog.open) return;
		this.dialog.showModal();
		this.sync(view);
		this.file.value = '0';
	}

	close(): void {
		if (this.dialog.open) this.dialog.close();
	}

	sync(view: PostView): void {
		if (!this.dialog.open) return;
		this.view = view;
		const { machine, posted, waiting, problems, blocked } = view, files = posted?.files ?? [];
		this.title.textContent = `Post Process: ${view.setup}`;
		this.machines = machineChoices(machine);
		fillMachines(this.machine, machine, this.machines);
		this.machine.disabled = this.program.disabled = Boolean(blocked);
		this.dialog.querySelector<HTMLElement>('[data-row="program"]')!.hidden = !machine || !dialects[machine.control].numbered;
		if (document.activeElement !== this.program) this.program.value = String(view.program);
		this.facts.textContent = [machine && `Next tool: ${toolChangeLabels[machine.toolChange]}.`, view.time !== undefined && `About ${clockText(view.time)} on this machine.`].filter(Boolean).join(' ');
		this.syncChecks(view);
		const before = this.file.value;
		this.file.replaceChildren(...files.map(({ name }, index) => new Option(name, String(index))));
		this.file.disabled = files.length < 2;
		this.file.hidden = !files.length;
		this.file.value = files[Number(before)] ? before : '0';
		this.showText();
		const reason = blocked ?? waiting ?? (files.length ? undefined : problems[0] ?? posted?.problems[0] ?? 'There is no program.');
		for (const button of [this.sheet, this.one, this.all]) setBlocked(button, reason);
		if (!reason) {
			this.sheet.title = 'Save a page to print: the stock, the program zero, the tools and the operations';
			this.all.title = files.length > 1 ? 'Save all files in one archive' : '';
		}
		this.one.hidden = files.length < 2;
		this.all.textContent = files.length > 1 ? `Save All ${files.length} Files` : 'Save File';
	}

	private syncChecks({ machine, posted, waiting, problems, check }: PostView): void {
		const rows: [state: 'good' | 'warning' | 'wrong' | 'wait', text: string][] = [];
		if (waiting) rows.push(['wait', waiting]);
		for (const problem of [...problems, ...posted?.problems ?? []]) rows.push(['wrong', problem]);
		if (posted?.files.length) rows.push(['good', `Read back, the G-code follows the toolpaths within ${Math.max(0.001, Math.ceil(posted.off * 1000) / 1000)} mm.`]);
		if (!problems.length && machine && !waiting) {
			if (check.state === 'checking') rows.push(['wait', `Simulating… ${Math.round(check.done * 100)}%`]);
			else if (check.state === 'failed') rows.push(['warning', `Not simulated: ${check.problem}`]);
			else if (check.state === 'ready') {
				if (!check.collisions.length) rows.push(['good', 'The simulation found no collisions.']);
				for (const text of check.collisions.slice(0, 8)) rows.push(['wrong', text]);
				if (check.collisions.length > 8) rows.push(['wrong', `And ${check.collisions.length - 8} more. Open Simulate to see them.`]);
				for (const text of check.notes.slice(0, 4)) rows.push(['warning', text]);
			}
		}
		for (const warning of posted?.warnings ?? []) rows.push(['warning', warning]);
		if (posted?.files.length) rows.push(['wait', 'Run a new program above the stock first, without cutting.']);
		this.checks.replaceChildren(...rows.map(([state, text]) => {
			const row = document.createElement('li');
			row.dataset.state = state;
			row.textContent = text;
			return row;
		}));
	}

	private showText(): void {
		const text = this.view?.posted?.files[Number(this.file.value)]?.text ?? '';
		if (text === this.shown) return;
		this.shown = text;
		const lines = text.split('\n'), more = lines.length - shownLines;
		this.text.textContent = more > 0 ? `${lines.slice(0, shownLines).join('\n')}\n\n… and ${more} more lines in the file.` : text;
		this.text.scrollTop = 0;
	}

	private async save(all: boolean): Promise<void> {
		const posted = this.view?.posted, files = posted?.files ?? [], file = files[Number(this.file.value)];
		if (!file || !await this.handlers.acceptRisk()) return;
		// An agent may have changed the program in the meantime: what the user has not seen is not saved.
		if (this.view?.posted !== posted) return;
		if (all && files.length > 1) {
			const name = files[0].name.replace(/ 1 T.*$/, '');
			this.handlers.download(zipSync(Object.fromEntries(files.map(({ name, text }) => [name, strToU8(text)]))) as BlobPart, `${name}.zip`, 'application/zip');
		} else this.handlers.download(file.text, file.name, 'text/plain');
	}
}
