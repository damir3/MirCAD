import { setBlocked } from '../blocked';
import { contentKey } from '../contentKey';
import { segmented, type SegmentedControl } from '../dom';
import { draggableDialog } from '../dialogDrag';
import { mircadIcons } from '../icons';
import { freeToolNumber } from './camData';
import { changeToolKind, toolFields, toolKindLabels, toolKinds, toolName, toolProblem, toolProfile, type CamTool, type ToolKind } from './camTool';
import { loadLibrary, newTool, readLibrary, storeLibrary, writeLibrary } from './toolLibrary';

type Shelf = 'library' | 'document';
type NumberField = 'number' | 'diameter' | 'corner' | 'angle' | 'tip' | 'pitch' | 'flutes' | 'cutLength' | 'stickout' | 'shank'
	| 'holderDiameter' | 'holderLength' | 'speed' | 'feed' | 'plunge';

const fields: readonly { name: NumberField; label: string; unit: string; heading?: string; title?: string }[] = [
	{ name: 'number', label: 'Number', unit: '', title: 'Its place in the tool changer, T in G-code' },
	{ name: 'diameter', label: 'Diameter', unit: 'mm' },
	{ name: 'corner', label: 'Corner Radius', unit: 'mm' },
	{ name: 'angle', label: 'Point Angle', unit: '°' },
	{ name: 'tip', label: 'Tip Diameter', unit: 'mm' },
	{ name: 'pitch', label: 'Pitch', unit: 'mm' },
	{ name: 'flutes', label: 'Flutes', unit: '' },
	{ name: 'cutLength', label: 'Cutting Length', unit: 'mm' },
	{ name: 'stickout', label: 'Stickout', unit: 'mm', title: 'From the tip to the holder' },
	{ name: 'shank', label: 'Shank Diameter', unit: 'mm' },
	{ name: 'holderDiameter', label: 'Holder Diameter', unit: 'mm' },
	{ name: 'holderLength', label: 'Holder Length', unit: 'mm' },
	{ name: 'speed', label: 'Spindle Speed', unit: 'rpm', heading: 'Starting Values' },
	{ name: 'feed', label: 'Cutting Feed', unit: 'mm/min' },
	{ name: 'plunge', label: 'Plunge Feed', unit: 'mm/min' },
];
const byKind = new Set<NumberField>(['corner', 'angle', 'tip', 'pitch']);

const valueOf = (tool: CamTool, field: NumberField) => field === 'holderDiameter' ? tool.holder.diameter : field === 'holderLength' ? tool.holder.length : tool[field];

function setValue(tool: CamTool, field: NumberField, value: number): void {
	if (field === 'holderDiameter') tool.holder.diameter = value;
	else if (field === 'holderLength') tool.holder.length = value;
	else tool[field] = value;
}

export interface ToolDialogHandlers {
	/** Take in the document's tools. Those with a negative id are new. Returns whether the document could change. */
	apply(tools: CamTool[]): boolean;
	download(contents: string, name: string, type: string): void;
	show(message: string, error?: boolean): void;
	closed(): void;
}

/** The tools of this browser and of the document: both are edited as drafts until Apply. */
export class ToolDialog {
	private readonly dialog = document.createElement('dialog');
	private readonly shelf: SegmentedControl<Shelf>;
	private readonly list: HTMLElement;
	private readonly editor: HTMLElement;
	private readonly empty: HTMLElement;
	private readonly kind: HTMLSelectElement;
	private readonly name: HTMLInputElement;
	private readonly inputs = new Map<NumberField, { field: HTMLInputElement; row: HTMLElement }>();
	private readonly picture: HTMLElement;
	private readonly status: HTMLElement;
	private readonly copy: HTMLButtonElement;
	private readonly duplicate: HTMLButtonElement;
	private readonly remove: HTMLButtonElement;
	private readonly applyButton: HTMLButtonElement;
	private readonly file: HTMLInputElement;
	private drafts: Record<Shelf, CamTool[]> = { library: [], document: [] };
	private opened: Record<Shelf, string> = { library: '', document: '' };
	private chosen: Record<Shelf, number | undefined> = { library: undefined, document: undefined };
	/** New tools have ids below 0 until they are applied. */
	private fresh = -1;
	private useOf: (tool: number) => string | undefined = () => undefined;
	private message: { text: string; error: boolean } | undefined;

	constructor(private readonly handlers: ToolDialogHandlers) {
		this.dialog.className = 'param-modal-dialog mircad-materials-dialog cam-tool-dialog';
		this.dialog.setAttribute('aria-labelledby', 'cam-tool-dialog-title');
		this.dialog.innerHTML = `
			<form novalidate>
				<header class="param-modal-header">
					<div class="param-modal-title-wrap">
						<span class="param-modal-icon">${mircadIcons.camToolLibrary}</span>
						<h2 class="param-modal-title" id="cam-tool-dialog-title">Tool Library</h2>
					</div>
					<button class="btn-modal-close" type="button" data-cancel aria-label="Close">×</button>
				</header>
				<div class="param-modal-body mircad-materials-body">
					<div class="cam-tool-shelf">
						<div class="mircad-segmented" data-shelf role="group" aria-label="Tools of">
							<button class="mircad-seg-btn active" type="button" data-value="library" title="Tools kept in this browser, for every document">Library</button>
							<button class="mircad-seg-btn" type="button" data-value="document" title="Tools kept in this document">Document</button>
						</div>
						<div class="mircad-materials-list" role="listbox" aria-label="Tools" tabindex="0"></div>
						<button class="btn-param-action" type="button" data-copy></button>
					</div>
					<div class="mircad-materials-editor">
						<p class="mircad-hint" data-empty></p>
						<div class="cam-tool-fields" data-fields>
							<div class="cam-tool-picture" aria-hidden="true"></div>
							<div class="cam-tool-values">
								<label class="inspector-param-row"><span class="inspector-param-label">Type</span>
									<select class="mircad-field" data-kind>${toolKinds.map(kind => `<option value="${kind}">${toolKindLabels[kind]}</option>`).join('')}</select></label>
								<label class="inspector-param-row"><span class="inspector-param-label">Name</span>
									<input class="mircad-field" data-name type="text" maxlength="80" autocomplete="off" spellcheck="false"></label>
								${fields.map(({ name, label, unit, heading, title }) => `${heading ? `<h3 class="assembly-subtitle">${heading}</h3>` : ''}
								<label class="inspector-param-row"${title ? ` title="${title}"` : ''}><span class="inspector-param-label">${label}</span>
									<span class="inspector-value-group mircad-unit-input"><input class="mircad-field" data-number="${name}" type="number" step="any" min="0" required>${unit ? `<span>${unit}</span>` : ''}</span></label>`).join('')}
								<p class="mircad-hint">Speeds and feeds are only to start from. Set them for your machine and material.</p>
							</div>
						</div>
					</div>
				</div>
				<p class="mircad-hint cam-problem cam-tool-status" role="status"></p>
				<footer class="param-modal-footer">
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-new>New</button>
						<button class="btn-param-action" type="button" data-duplicate>Duplicate</button>
						<button class="btn-param-action" type="button" data-delete>Delete</button>
						<button class="btn-param-action" type="button" data-import title="Add the tools of a library file to these">Import…</button>
						<button class="btn-param-action" type="button" data-export title="Save these tools as a file">Export</button>
						<input type="file" accept=".json,application/json" hidden>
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
		this.shelf = segmented<Shelf>(find('[data-shelf]'));
		this.list = find('.mircad-materials-list');
		this.editor = find('[data-fields]');
		this.empty = find('[data-empty]');
		this.kind = find('[data-kind]');
		this.name = find('[data-name]');
		this.picture = find('.cam-tool-picture');
		this.status = find('.cam-tool-status');
		this.copy = find('[data-copy]');
		this.duplicate = find('[data-duplicate]');
		this.remove = find('[data-delete]');
		this.applyButton = find('[type="submit"]');
		this.file = find('input[type="file"]');
		for (const { name } of fields) {
			const field = find<HTMLInputElement>(`[data-number="${name}"]`);
			this.inputs.set(name, { field, row: field.closest<HTMLElement>('.inspector-param-row')! });
			field.addEventListener('input', () => this.edit(tool => setValue(tool, name, field.valueAsNumber)));
		}
		this.shelf.onchange = () => {
			this.message = undefined;
			this.render();
		};
		this.kind.onchange = () => this.edit(tool => Object.assign(tool, changeToolKind(tool, this.kind.value as ToolKind)), true);
		this.name.oninput = () => this.edit(tool => {
			if (this.name.value.trim()) tool.name = this.name.value;
			else delete tool.name;
		});
		this.list.addEventListener('keydown', event => {
			if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
			event.preventDefault();
			const index = this.tools.findIndex(tool => tool.id === this.selected?.id);
			const next = this.tools[Math.max(0, Math.min(this.tools.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
			if (next) this.select(next.id);
		});
		this.copy.onclick = () => this.copyAcross();
		find<HTMLButtonElement>('[data-new]').onclick = () => {
			const like = this.selected;
			this.add(newTool(0, freeToolNumber(this.tools, 1), like?.kind ?? 'flat', like && like.diameter > 0 ? like.diameter : 6));
			this.inputs.get('diameter')!.field.select();
		};
		this.duplicate.onclick = () => {
			if (this.selected) this.add({ ...structuredClone(this.selected), number: freeToolNumber(this.tools, 1) });
		};
		this.remove.onclick = () => {
			const index = this.tools.findIndex(tool => tool.id === this.selected?.id);
			if (index < 0) return;
			this.tools.splice(index, 1);
			this.chosen[this.shelf.value] = this.tools[Math.min(index, this.tools.length - 1)]?.id;
			this.message = undefined;
			this.render();
		};
		find<HTMLButtonElement>('[data-import]').onclick = () => this.file.click();
		this.file.onchange = () => {
			const file = this.file.files?.[0];
			this.file.value = '';
			if (file) void this.importFile(file);
		};
		find<HTMLButtonElement>('[data-export]').onclick = () => {
			const problem = this.problemOf(this.shelf.value);
			if (problem) return this.say(problem.text, true);
			this.handlers.download(writeLibrary(this.tools), 'tools.json', 'application/json');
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

	/** `tool` is one of the document's tools to start with. `useOf` says why a tool of the document has to stay. */
	open(tools: readonly CamTool[], tool?: number, useOf: (tool: number) => string | undefined = () => undefined): void {
		if (this.dialog.open) return;
		this.useOf = useOf;
		this.drafts = { library: loadLibrary().tools, document: structuredClone([...tools]) };
		this.opened = { library: contentKey(this.drafts.library), document: contentKey(this.drafts.document) };
		this.chosen = { library: this.drafts.library[0]?.id, document: tool ?? this.drafts.document[0]?.id };
		this.message = undefined;
		this.shelf.value = tool === undefined ? 'library' : 'document';
		this.dialog.showModal();
		this.render();
		this.list.focus();
	}

	private get tools(): CamTool[] {
		return this.drafts[this.shelf.value];
	}

	private get selected(): CamTool | undefined {
		return this.tools.find(tool => tool.id === this.chosen[this.shelf.value]);
	}

	private say(text: string, error = false): void {
		this.message = { text, error };
		this.syncStatus();
	}

	private select(id: number): void {
		this.chosen[this.shelf.value] = id;
		this.message = undefined;
		this.render();
		this.list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}

	private add(tool: CamTool): void {
		const added = { ...tool, id: this.fresh-- };
		this.tools.push(added);
		this.select(added.id);
	}

	private edit(change: (tool: CamTool) => void, all = false): void {
		const tool = this.selected;
		if (!tool) return;
		change(tool);
		this.message = undefined;
		if (all) this.render();
		else {
			this.name.placeholder = toolName({ ...tool, name: undefined });
			this.renderList();
			this.syncPicture(tool);
			this.syncStatus();
		}
	}

	/** Copy the selected tool to the other shelf. In a document, tools have numbers of their own. */
	private copyAcross(): void {
		const tool = this.selected;
		if (!tool) return;
		const problem = toolProblem(tool);
		if (problem) return this.say(problem, true);
		const to: Shelf = this.shelf.value === 'library' ? 'document' : 'library';
		const same = (other: CamTool) => contentKey({ ...other, id: 0, number: 0 }) === contentKey({ ...tool, id: 0, number: 0 });
		const known = this.drafts[to].find(same);
		if (known) return this.say(`${to === 'document' ? 'The document' : 'The library'} has this tool as T${known.number}.`);
		const copy = { ...structuredClone(tool), id: this.fresh--, number: to === 'document' ? freeToolNumber(this.drafts.document, tool.number) : tool.number };
		this.drafts[to].push(copy);
		this.chosen[to] = copy.id;
		this.say(`Added to the ${to} as T${copy.number}. Apply keeps it.`);
		this.syncShelfNames();
	}

	private async importFile(file: File): Promise<void> {
		const shelf = this.shelf.value;
		try {
			const tools = readLibrary(await file.text());
			if (!this.dialog.open) return;
			for (const tool of tools) {
				this.drafts[shelf].push({ ...tool, id: this.fresh--, number: shelf === 'document' ? freeToolNumber(this.drafts.document, tool.number) : tool.number });
			}
			if (tools.length) this.chosen[shelf] = this.drafts[shelf].at(-1)!.id;
			this.render();
			this.say(`Added ${tools.length === 1 ? 'a tool' : `${tools.length} tools`} from ${file.name}.`);
		} catch (error) {
			this.say(error instanceof Error ? error.message : String(error), true);
		}
	}

	/** The first thing that is wrong on a shelf. */
	private problemOf(shelf: Shelf): { tool: CamTool; text: string } | undefined {
		const numbers = new Set<number>();
		for (const tool of this.drafts[shelf]) {
			const problem = toolProblem(tool);
			if (problem) return { tool, text: `${toolName(tool)}: ${problem}` };
			// The machine changes tools by number, so two tools of a program cannot share one.
			if (shelf === 'document' && numbers.has(tool.number)) return { tool, text: `${toolName(tool)}: another tool of the document has the number ${tool.number}.` };
			numbers.add(tool.number);
		}
		return undefined;
	}

	private apply(): void {
		for (const shelf of ['document', 'library'] as const) {
			const problem = this.problemOf(shelf);
			if (!problem) continue;
			this.shelf.value = shelf;
			this.chosen[shelf] = problem.tool.id;
			this.render();
			return;
		}
		const changed = (shelf: Shelf) => contentKey(this.drafts[shelf]) !== this.opened[shelf];
		if (changed('document') && !this.handlers.apply(this.drafts.document)) return this.say('The document cannot be changed now. Try again.', true);
		const kept = !changed('library') || storeLibrary({ nextId: 1, tools: this.drafts.library });
		this.dialog.close();
		if (!kept) this.handlers.show('The browser did not keep the tool library. Export it to a file instead.', true);
	}

	private render(): void {
		const tool = this.selected;
		const inLibrary = this.shelf.value === 'library';
		this.syncShelfNames();
		this.renderList();
		this.editor.hidden = !tool;
		this.empty.hidden = Boolean(tool);
		this.empty.textContent = inLibrary ? 'The library is empty. Add a tool with New, or import a library file.'
			: 'The document has no tools. Choose one in Library and press Add to Document, or add one with New.';
		this.copy.textContent = inLibrary ? 'Add to Document' : 'Add to Library';
		const none = tool ? undefined : 'Select a tool.';
		for (const button of [this.copy, this.duplicate]) setBlocked(button, none);
		setBlocked(this.remove, none ?? (inLibrary ? undefined : this.useOf(tool!.id)));
		if (tool) {
			this.kind.value = tool.kind;
			this.name.value = tool.name ?? '';
			this.name.placeholder = toolName({ ...tool, name: undefined });
			for (const [name, { field, row }] of this.inputs) {
				row.hidden = byKind.has(name) && !(toolFields[tool.kind] as readonly string[]).includes(name);
				const value = valueOf(tool, name);
				field.value = Number.isFinite(value) ? String(Math.round(value * 1e4) / 1e4) : '';
			}
			this.syncPicture(tool);
		}
		this.syncStatus();
	}

	private syncShelfNames(): void {
		for (const button of Array.from(this.shelf.element.querySelectorAll<HTMLButtonElement>('button'))) {
			const shelf = button.dataset.value as Shelf;
			button.textContent = `${shelf === 'library' ? 'Library' : 'Document'} (${this.drafts[shelf].length})`;
		}
	}

	private renderList(): void {
		this.list.replaceChildren(...this.tools.map(tool => {
			const row = document.createElement('button');
			row.type = 'button';
			row.className = 'mircad-materials-item';
			row.setAttribute('role', 'option');
			row.tabIndex = -1;
			row.setAttribute('aria-selected', String(tool.id === this.selected?.id));
			const number = document.createElement('span');
			number.className = 'mircad-materials-item-usage cam-tool-number';
			number.textContent = Number.isFinite(tool.number) ? `T${tool.number}` : 'T?';
			const name = document.createElement('span');
			name.className = 'mircad-materials-item-name';
			name.textContent = name.title = toolName(tool);
			row.append(number, name);
			row.onclick = () => {
				this.select(tool.id);
				this.list.focus({ preventScroll: true });
			};
			return row;
		}));
	}

	private syncPicture(tool: CamTool): void {
		// What is being typed may not be a tool yet: the last one that was stays in the picture.
		if (toolProblem(tool)) return;
		const { cutter, shank, holder } = toolProfile(tool);
		const height = holder.at(-1)![1], radius = Math.max(tool.diameter, tool.shank, tool.holder.diameter) / 2;
		const [width, tall] = [110, 290];
		const scale = Math.min(width / 2 / radius, tall / height);
		const path = (half: readonly (readonly [number, number])[]) => {
			const at = (x: number, y: number) => `${(width / 2 + x * scale).toFixed(2)} ${(tall - y * scale).toFixed(2)}`;
			return `M${[...half.map(([x, y]) => at(x, y)), ...[...half].reverse().map(([x, y]) => at(-x, y))].join('L')}Z`;
		};
		this.picture.innerHTML = `<svg viewBox="-2 -2 ${width + 4} ${tall + 4}" width="${width + 4}" height="${tall + 4}">
			<path class="cam-tool-holder" d="${path(holder)}"/><path class="cam-tool-shank" d="${path(shank)}"/><path class="cam-tool-cutter" d="${path(cutter)}"/></svg>`;
	}

	private syncStatus(): void {
		const problem = this.problemOf(this.shelf.value);
		const message = problem ? { text: problem.text, error: true } : this.message;
		this.status.textContent = message?.text ?? '';
		this.status.toggleAttribute('data-error', Boolean(message?.error));
		setBlocked(this.applyButton, problem?.text);
	}
}
