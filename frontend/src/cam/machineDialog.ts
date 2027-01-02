import { setBlocked } from '../blocked';
import { draggableDialog } from '../dialogDrag';
import { mircadIcons } from '../icons';
import { controlKinds, controlLabels, coolants, loadMachines, machineProblem, sameMachine, storeMachines, toolChangeLabels, toolChangesOf, usualProfile, type CamMachine, type ControlKind, type Coolant, type ToolChange } from './camMachine';

type NumberField = 'x' | 'y' | 'z' | 'minSpeed' | 'maxSpeed' | 'maxFeed' | 'rapid' | 'acceleration' | 'changeTime' | 'spinUp';

const fields: readonly { name: NumberField; label: string; unit: string; heading?: string; title?: string }[] = [
	{ name: 'x', label: 'Travel X', unit: 'mm', heading: 'Limits', title: 'A program that goes farther gets a warning' },
	{ name: 'y', label: 'Travel Y', unit: 'mm' },
	{ name: 'z', label: 'Travel Z', unit: 'mm' },
	{ name: 'minSpeed', label: 'Lowest Speed', unit: 'rpm' },
	{ name: 'maxSpeed', label: 'Highest Speed', unit: 'rpm' },
	{ name: 'maxFeed', label: 'Highest Feed', unit: 'mm/min' },
	{ name: 'rapid', label: 'Rapid Moves', unit: 'mm/min', heading: 'Timing', title: 'The times of toolpaths and programs go by these' },
	{ name: 'acceleration', label: 'Acceleration', unit: 'mm/s²' },
	{ name: 'changeTime', label: 'Tool Change', unit: 's' },
	{ name: 'spinUp', label: 'Spindle Start', unit: 's', title: 'How long the program waits for the spindle to reach its speed' },
];
const isTravel = (name: NumberField): name is 'x' | 'y' | 'z' => name.length === 1;
const coolantLabels: Record<Coolant, string> = { off: 'Off', mist: 'Mist (M7)', flood: 'Flood (M8)' };

interface Entry {
	machine: CamMachine;
	/** What setups of the document may have as it was. */
	saved?: CamMachine;
	/** Kept in this browser, and not only in the document. */
	library: boolean;
}

export interface MachineDialogHandlers {
	/** Setups that have a machine as it was get it as it is now. Returns whether the document could change. */
	apply(changes: readonly { from: CamMachine; to: CamMachine }[]): boolean;
	show(message: string, error?: boolean): void;
	closed(): void;
}

/** The machines of this browser, with those that only the document has. They are edited as drafts until Apply. */
export class MachineDialog {
	private readonly dialog = document.createElement('dialog');
	private readonly list: HTMLElement;
	private readonly editor: HTMLElement;
	private readonly name: HTMLInputElement;
	private readonly control: HTMLSelectElement;
	private readonly change: HTMLSelectElement;
	private readonly retract: HTMLSelectElement;
	private readonly coolant: HTMLSelectElement;
	private readonly inputs = new Map<NumberField, HTMLInputElement>();
	private readonly status: HTMLElement;
	private readonly keep: HTMLButtonElement;
	private readonly duplicate: HTMLButtonElement;
	private readonly remove: HTMLButtonElement;
	private readonly applyButton: HTMLButtonElement;
	private entries: Entry[] = [];
	private chosen = 0;
	private message = '';

	constructor(private readonly handlers: MachineDialogHandlers) {
		const select = (name: string, label: string, options: string, title = '') => `
			<label class="inspector-param-row"${title ? ` title="${title}"` : ''}><span class="inspector-param-label">${label}</span><select class="mircad-field" data-${name}>${options}</select></label>`;
		this.dialog.className = 'param-modal-dialog mircad-materials-dialog cam-tool-dialog cam-machine-dialog';
		this.dialog.setAttribute('aria-labelledby', 'cam-machine-dialog-title');
		this.dialog.innerHTML = `
			<form novalidate>
				<header class="param-modal-header">
					<div class="param-modal-title-wrap">
						<span class="param-modal-icon">${mircadIcons.camMachine}</span>
						<h2 class="param-modal-title" id="cam-machine-dialog-title">Machines</h2>
					</div>
					<button class="btn-modal-close" type="button" data-cancel aria-label="Close">×</button>
				</header>
				<div class="param-modal-body mircad-materials-body">
					<div class="cam-tool-shelf">
						<div class="mircad-materials-list" role="listbox" aria-label="Machines" tabindex="0"></div>
						<button class="btn-param-action" type="button" data-keep title="This machine came with the document. Keep it in this browser for others.">Add to Library</button>
					</div>
					<div class="mircad-materials-editor"><div data-fields>
						<label class="inspector-param-row"><span class="inspector-param-label">Name</span><input class="mircad-field" data-name type="text" maxlength="80" autocomplete="off" spellcheck="false"></label>
						${select('control', 'Control', controlKinds.map(kind => `<option value="${kind}">${controlLabels[kind]}</option>`).join(''), 'How the machine reads its programs')}
						${select('change', 'Next Tool', '', 'What a program does when the next operation has another tool')}
						${select('retract', 'Safe Height', '<option value="clearance">Clearance Height</option><option value="home">Top of Machine (G53 or G28)</option>', 'Where the tool goes to be changed and at the end. The top of the machine is known only after homing.')}
						${select('coolant', 'Coolant', coolants.map(kind => `<option value="${kind}">${coolantLabels[kind]}</option>`).join(''))}
						${fields.map(({ name, label, unit, heading, title }) => `${heading ? `<h3 class="assembly-subtitle">${heading}</h3>` : ''}
						<label class="inspector-param-row"${title ? ` title="${title}"` : ''}><span class="inspector-param-label">${label}</span>
							<span class="inspector-value-group mircad-unit-input"><input class="mircad-field" data-number="${name}" type="number" step="any" min="0" required><span>${unit}</span></span></label>`).join('')}
						<p class="mircad-hint">These are usual values, not those of your machine. Set them by its manual.</p>
					</div></div>
				</div>
				<p class="mircad-hint cam-problem cam-tool-status" role="status"></p>
				<footer class="param-modal-footer">
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-new>New</button>
						<button class="btn-param-action" type="button" data-duplicate>Duplicate</button>
						<button class="btn-param-action" type="button" data-delete>Delete</button>
					</div>
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-cancel>Cancel</button>
						<button class="btn-param-action primary" type="submit">Apply</button>
					</div>
				</footer>
			</form>`;
		document.body.append(this.dialog);
		draggableDialog(this.dialog);
		const find = <T extends HTMLElement>(selector: string) => this.dialog.querySelector<T>(selector)!;
		this.list = find('.mircad-materials-list');
		this.editor = find('[data-fields]');
		this.name = find('[data-name]');
		this.control = find('[data-control]');
		this.change = find('[data-change]');
		this.retract = find('[data-retract]');
		this.coolant = find('[data-coolant]');
		this.status = find('.cam-tool-status');
		this.keep = find('[data-keep]');
		this.duplicate = find('[data-duplicate]');
		this.remove = find('[data-delete]');
		this.applyButton = find('[type="submit"]');
		this.name.oninput = () => this.edit(machine => { machine.name = this.name.value; });
		this.control.onchange = () => this.edit(machine => {
			machine.control = this.control.value as ControlKind;
			if (!toolChangesOf(machine.control).includes(machine.toolChange)) machine.toolChange = 'files';
		}, true);
		this.change.onchange = () => this.edit(machine => { machine.toolChange = this.change.value as ToolChange; });
		this.retract.onchange = () => this.edit(machine => { machine.retract = this.retract.value as CamMachine['retract']; });
		this.coolant.onchange = () => this.edit(machine => { machine.coolant = this.coolant.value as Coolant; });
		for (const { name } of fields) {
			const field = find<HTMLInputElement>(`[data-number="${name}"]`);
			this.inputs.set(name, field);
			field.addEventListener('input', () => this.edit(machine => {
				if (isTravel(name)) machine.travel[name] = field.valueAsNumber;
				else machine[name] = field.valueAsNumber;
			}));
		}
		this.list.addEventListener('keydown', event => {
			if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
			event.preventDefault();
			this.select(Math.max(0, Math.min(this.entries.length - 1, this.chosen + (event.key === 'ArrowDown' ? 1 : -1))));
		});
		this.keep.onclick = () => {
			this.entries[this.chosen].library = true;
			this.message = 'Added to the library. Apply keeps it.';
			this.render();
		};
		find<HTMLButtonElement>('[data-new]').onclick = () => this.add({ ...structuredClone(usualProfile), name: 'New Machine' });
		this.duplicate.onclick = () => {
			const { machine } = this.entries[this.chosen];
			this.add({ ...structuredClone(machine), name: `${machine.name} Copy`.slice(0, 80) });
		};
		this.remove.onclick = () => {
			this.entries.splice(this.chosen, 1);
			this.select(Math.min(this.chosen, this.entries.length - 1));
		};
		for (const button of Array.from(this.dialog.querySelectorAll<HTMLButtonElement>('[data-cancel]'))) button.onclick = () => this.dialog.close();
		find<HTMLFormElement>('form').onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
		this.dialog.addEventListener('close', () => this.handlers.closed());
	}

	get isOpen(): boolean {
		return this.dialog.open;
	}

	/** `used` are the machines of the document's setups, and `first` the one to start with. */
	open(used: readonly CamMachine[], first?: CamMachine): void {
		if (this.dialog.open) return;
		this.entries = loadMachines().map(machine => ({ machine, saved: structuredClone(machine), library: true }));
		for (const machine of used) {
			if (!this.entries.some(({ saved }) => sameMachine(saved, machine))) this.entries.push({ machine: structuredClone(machine) as CamMachine, saved: machine, library: false });
		}
		this.chosen = Math.max(0, this.entries.findIndex(({ saved }) => sameMachine(saved, first)));
		this.message = '';
		this.dialog.showModal();
		this.render();
		this.list.focus();
	}

	private add(machine: CamMachine): void {
		this.entries.push({ machine, library: true });
		this.select(this.entries.length - 1);
		this.name.select();
	}

	private select(index: number): void {
		this.chosen = index;
		this.message = '';
		this.render();
		this.list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}

	private edit(change: (machine: CamMachine) => void, all = false): void {
		const entry = this.entries[this.chosen];
		if (!entry) return;
		change(entry.machine);
		this.message = '';
		if (all) this.render();
		else {
			this.renderList();
			this.syncStatus();
		}
	}

	/** The first machine with something wrong, and what it is. */
	private get problem(): { index: number; text: string } | undefined {
		for (const [index, { machine }] of this.entries.entries()) {
			const text = machineProblem(machine);
			if (text) return { index, text: `${machine.name.trim() || 'Machine'}: ${text}` };
			// A list cannot tell two of one name apart.
			if (this.entries.some((other, before) => before < index && other.library && this.entries[index].library && other.machine.name.trim() === machine.name.trim())) return { index, text: `Another machine has the name ${machine.name.trim()}.` };
		}
		return undefined;
	}

	private apply(): void {
		const { problem } = this;
		if (problem) return this.select(problem.index);
		for (const { machine } of this.entries) machine.name = machine.name.trim();
		const changes = this.entries.flatMap(({ machine, saved }) => saved && !sameMachine(saved, machine) ? [{ from: saved, to: machine }] : []);
		if (changes.length && !this.handlers.apply(changes)) {
			this.message = 'The document cannot be changed now. Try again.';
			return this.syncStatus();
		}
		const kept = storeMachines(this.entries.filter(({ library }) => library).map(({ machine }) => machine));
		this.dialog.close();
		if (!kept) this.handlers.show('The browser did not keep the machines.', true);
	}

	private render(): void {
		const entry = this.entries[this.chosen], machine = entry?.machine;
		this.renderList();
		this.editor.hidden = !machine;
		this.keep.hidden = !entry || entry.library;
		setBlocked(this.duplicate, machine ? undefined : 'Select a machine.');
		setBlocked(this.remove, !machine ? 'Select a machine.' : entry.library ? undefined : 'A setup of the document has this machine.');
		if (machine) {
			this.name.value = machine.name;
			this.control.value = machine.control;
			this.change.replaceChildren(...toolChangesOf(machine.control).map(kind => new Option(toolChangeLabels[kind], kind)));
			this.change.value = machine.toolChange;
			this.retract.value = machine.retract;
			this.coolant.value = machine.coolant;
			for (const [name, field] of this.inputs) {
				const value = isTravel(name) ? machine.travel[name] : machine[name];
				field.value = Number.isFinite(value) ? String(value) : '';
			}
		}
		this.syncStatus();
	}

	private renderList(): void {
		this.list.replaceChildren(...this.entries.map(({ machine, library }, index) => {
			const row = document.createElement('button');
			row.type = 'button';
			row.className = 'mircad-materials-item';
			row.setAttribute('role', 'option');
			row.tabIndex = -1;
			row.setAttribute('aria-selected', String(index === this.chosen));
			const name = document.createElement('span');
			name.className = 'mircad-materials-item-name';
			name.textContent = name.title = machine.name || 'Machine';
			const kind = document.createElement('span');
			kind.className = 'mircad-materials-item-usage';
			kind.textContent = library ? controlLabels[machine.control] : 'Document';
			row.append(name, kind);
			row.onclick = () => {
				this.select(index);
				this.list.focus({ preventScroll: true });
			};
			return row;
		}));
	}

	private syncStatus(): void {
		const { problem } = this;
		this.status.textContent = problem?.text ?? this.message;
		this.status.toggleAttribute('data-error', Boolean(problem));
		setBlocked(this.applyButton, problem?.text);
	}
}

/** The machines that a setup can have: its own first, when this browser does not know it. */
export function machineChoices(own: CamMachine | undefined, library: readonly CamMachine[] = loadMachines()): CamMachine[] {
	return own && !library.some(machine => sameMachine(machine, own)) ? [own, ...library] : [...library];
}

/** Fill a list of machines. Without one of its own, a setup shows that it has none. */
export function fillMachines(list: HTMLSelectElement, own: CamMachine | undefined, machines: readonly CamMachine[]): void {
	const known = own && machines.findIndex(machine => sameMachine(machine, own));
	list.replaceChildren(...own ? [] : [new Option('Choose…', '')], ...machines.map(({ name }, index) => new Option(name, String(index))));
	list.value = known === undefined ? '' : String(known);
}
