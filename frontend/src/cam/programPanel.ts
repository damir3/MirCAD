import { setBlocked } from '../blocked';
import { mircadIcons } from '../icons';
import type { CamProgram } from './camData';
import { setupNameLimit } from './camData';
import { toolName, type CamTool } from './camTool';
import type { GcodeFile } from './gcodeFile';
import { programProblem } from './gcodePlay';

export interface ProgramPanelContext {
	file: GcodeFile;
	/** The tools of the document, and those with ids below 0 that it gets when they are chosen. */
	tools: readonly CamTool[];
	/** What the machine of the setup may not do. */
	notes: readonly string[];
	blocked?: string;
}

export interface ProgramPanelCallbacks {
	changed(program: CamProgram): void;
	commit(): void;
	cancel(): void;
}

const size = new Intl.NumberFormat('en', { maximumFractionDigits: 2, useGrouping: false }), count = new Intl.NumberFormat('en');
const shownLines = 6;

/** Where in a program something is, such as "lines 4, 8 and 12 more". */
export function linesText(lines: readonly number[], all: number): string {
	const more = all - Math.min(lines.length, shownLines);
	return `${lines.length === 1 && !more ? 'line' : 'lines'} ${lines.slice(0, shownLines).join(', ')}${more > 0 ? ` and ${count.format(more)} more` : ''}`;
}

/** What is known about a program before it is played. */
export function factsText({ lines, moves, sections, box, unit, saysUnit }: GcodeFile): string {
	if (!moves.length) return `${count.format(lines.length)} lines.`;
	const range = (axis: 0 | 1 | 2) => `${'XYZ'[axis]} ${size.format(box!.min[axis])} to ${size.format(box!.max[axis])}`;
	return [`${count.format(lines.length)} lines, ${count.format(moves.length)} moves${sections.length > 1 ? `, ${sections.length} parts` : ''}${saysUnit ? `, in ${unit === 'inch' ? 'inches' : 'millimeters'}` : ''}.`, box ? `Cuts from ${range(0)}, ${range(1)}, ${range(2)} mm.` : 'It cuts nothing.'].join(' ');
}

/** The form of a program from a file: which tools it means, and what MirCAD did not follow. */
export class ProgramPanel {
	readonly form = document.createElement('form');
	private readonly title: HTMLElement;
	private readonly name: HTMLInputElement;
	private readonly unit: HTMLSelectElement;
	private readonly tools: HTMLElement;
	private readonly facts: HTMLElement;
	private readonly checks: HTMLElement;
	private readonly status: HTMLElement;
	private readonly ok: HTMLButtonElement;
	private program: CamProgram | undefined;
	private listed = '';

	constructor(private readonly callbacks: ProgramPanelCallbacks) {
		this.form.className = 'inspector-card manufacture-only cam-program';
		this.form.hidden = true;
		this.form.noValidate = true;
		this.form.innerHTML = `
			<h2 class="inspector-card-title"><span class="mircad-icon">${mircadIcons.camProgram}</span><span data-title></span></h2>
			<label class="inspector-param-row"><span class="inspector-param-label">Name</span>
				<input class="mircad-field" data-name type="text" maxlength="${setupNameLimit}" autocomplete="off" spellcheck="false"></label>
			<label class="inspector-param-row" data-row="unit" title="The program does not say it itself"><span class="inspector-param-label">Units</span>
				<select class="mircad-field" data-unit><option value="mm">Millimeters</option><option value="inch">Inches</option></select></label>
			<p class="mircad-hint" data-facts></p>
			<h3 class="assembly-subtitle" title="The tool that the program means by each number">Tools</h3>
			<div data-tools></div>
			<h3 class="assembly-subtitle">Checks</h3>
			<ul class="cam-post-checks" data-checks></ul>
			<p class="mircad-hint cam-problem" data-status role="status"></p>
			<div class="mircad-inspector-actions">
				<button class="btn-header primary" type="submit">OK</button>
				<button class="btn-header" type="button" data-tool-cancel>Cancel</button>
			</div>`;
		const find = <T extends HTMLElement>(selector: string) => this.form.querySelector<T>(selector)!;
		this.title = find('[data-title]');
		this.name = find('[data-name]');
		this.unit = find('[data-unit]');
		this.tools = find('[data-tools]');
		this.facts = find('[data-facts]');
		this.checks = find('[data-checks]');
		this.status = find('[data-status]');
		this.ok = find('[type="submit"]');
		this.name.oninput = () => this.change(program => { program.name = this.name.value; });
		this.unit.onchange = () => this.change(program => { program.unit = this.unit.value as CamProgram['unit']; });
		this.tools.addEventListener('change', event => {
			if (!(event.target instanceof HTMLSelectElement)) return;
			const number = Number(event.target.dataset.number), tool = Number(event.target.value);
			this.change(program => { program.tools = [...program.tools.filter(entry => entry.number !== number), ...(tool ? [{ number, tool }] : [])]; });
		});
		this.form.onsubmit = event => {
			event.preventDefault();
			if (!this.ok.disabled) this.callbacks.commit();
		};
		find<HTMLButtonElement>('[data-tool-cancel]').onclick = () => this.callbacks.cancel();
	}

	open(program: CamProgram, title: string): void {
		this.program = program;
		this.title.textContent = title;
		this.name.value = program.name;
		this.listed = '';
		this.form.hidden = false;
	}

	close(): void {
		this.program = undefined;
		this.form.hidden = true;
	}

	sync(program: CamProgram, { file, tools, notes, blocked }: ProgramPanelContext): void {
		this.program = program;
		if (document.activeElement !== this.name) this.name.value = program.name;
		this.unit.value = program.unit;
		this.form.querySelector<HTMLElement>('[data-row="unit"]')!.hidden = file.saysUnit || !file.moves.length;
		this.facts.textContent = factsText(file);
		this.syncTools(program, file, tools);
		const rows: [state: string, text: string][] = [
			...file.problems.map(({ text, lines, count, harmless }): [string, string] => [harmless ? 'warning' : 'wrong', `${text.replace(/\.$/, '')} (${linesText(lines, count)}).`]),
			...[...file.notes, ...notes].map((note): [string, string] => ['warning', note]),
		];
		if (!file.problems.length && file.moves.length) rows.unshift(['good', 'MirCAD follows every line of the program.']);
		this.checks.replaceChildren(...rows.map(([state, text]) => {
			const row = document.createElement('li');
			row.dataset.state = state;
			row.textContent = text;
			return row;
		}));
		// It may be kept without its tools, and played when they are there.
		const empty = !file.moves.length ? programProblem(file, program, tools) : undefined, unnamed = program.name.trim() ? undefined : 'Give the program a name.';
		this.status.textContent = empty ?? unnamed ?? programProblem(file, program, tools) ?? '';
		this.status.hidden = !this.status.textContent;
		setBlocked(this.ok, blocked ?? empty ?? unnamed);
	}

	private syncTools(program: CamProgram, file: GcodeFile, tools: readonly CamTool[]): void {
		const key = JSON.stringify([file.tools, tools.map(tool => [tool.id, tool.number, toolName(tool)])]);
		if (key !== this.listed) {
			this.listed = key;
			const own = tools.filter(({ id }) => id > 0), others = tools.filter(({ id }) => id < 0);
			this.tools.replaceChildren(...file.tools.map(({ number, line, hint }) => {
				const row = document.createElement('label'), label = document.createElement('span'), select = document.createElement('select');
				row.className = 'inspector-param-row';
				label.className = 'inspector-param-label';
				label.textContent = number ? `T${number}` : 'Tool';
				row.title = `From line ${line}${hint ? '. The program tells its size' : ''}`;
				select.className = 'mircad-field';
				select.dataset.number = String(number);
				const group = (title: string, list: readonly CamTool[], text: (tool: CamTool) => string) => {
					const entries = document.createElement('optgroup');
					entries.label = title;
					entries.append(...list.map(tool => new Option(text(tool), String(tool.id))));
					return list.length ? [entries] : [];
				};
				select.append(new Option('Choose…', '0'), ...group('Document', own, tool => `T${tool.number} ${toolName(tool)}`), ...group('Add to Document', others, toolName));
				row.append(label, select);
				return row;
			}));
		}
		for (const select of Array.from(this.tools.querySelectorAll('select'))) select.value = String(program.tools.find(({ number }) => number === Number(select.dataset.number))?.tool ?? 0);
	}

	private change(change: (program: CamProgram) => void): void {
		if (!this.program) return;
		const next = { ...this.program };
		change(next);
		this.program = next;
		this.callbacks.changed(next);
	}
}
