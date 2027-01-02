import { segmented, type SegmentedControl } from '../dom';
import { mircadIcons } from '../icons';
import type { Point3 } from '../modelProtocol';
import { clockText, timeText } from './camTime';
import { toolName, type CamTool } from './camTool';
import { eventText, isCollision, leastTolerance, type SimulationEvent } from './simEvents';
import { moveIndex, timeAt, type SimulationProgram } from './simProgram';
import { ProgramText, type WrongLines } from './programText';
import { deviationColor, operationColor, type SimulationColors, type SimulationShown } from './simView';
import type { ToolMove } from './toolpath';

export interface SimulationShows extends SimulationShown {
	part: boolean;
	path: boolean;
}

/** What the panel tells besides where the tool is. */
export interface SimulationReport {
	setup: string;
	program?: SimulationProgram;
	/** What is being waited for, or why there is nothing to play. */
	waiting?: string;
	failed?: string;
	/** How much is checked, from 0 to 1. */
	checked: number;
	events: readonly SimulationEvent[];
	/** The event that was jumped to. */
	event?: SimulationEvent;
	/** What the program leaves out, and why. */
	skipped: readonly string[];
	tolerance: number;
	/** The distance between the rays of the stock, in mm. */
	step?: number;
	/** The lines of a program from a file that something is wrong with. */
	wrongLines?: WrongLines;
}

export interface SimulationPanelCallbacks {
	colors(colors: SimulationColors): void;
	shows(shows: SimulationShows): void;
	tolerance(tolerance: number): void;
	jump(event: SimulationEvent): void;
	/** Go to where a line of the program is done. */
	line(line: number): void;
	close(): void;
}

const none: WrongLines = new Map();
const showLabels: Record<keyof SimulationShows, string> = { stock: 'Stock', part: 'Part', path: 'Toolpath', tool: 'Tool', holder: 'Holder' };
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false });
const place = new Intl.NumberFormat('en', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false });

/** The side of the simulation: its colors, what the tool does now, the time and what goes wrong. */
export class SimulationPanel {
	readonly form = document.createElement('form');
	private readonly colors: SegmentedControl<SimulationColors>;
	private readonly tolerance: HTMLInputElement;
	private readonly legend: HTMLElement;
	private readonly now: HTMLElement;
	private readonly time: HTMLElement;
	private readonly status: HTMLElement;
	private readonly list: HTMLElement;
	private readonly note: HTMLElement;
	private readonly checks = new Map<keyof SimulationShows, HTMLInputElement>();
	private readonly title: HTMLElement;
	private readonly text: ProgramText;
	private readonly textPart: HTMLElement;
	private report: SimulationReport | undefined;
	private listed: readonly SimulationEvent[] = [];

	constructor(private readonly callbacks: SimulationPanelCallbacks, shows: SimulationShows) {
		this.form.className = 'inspector-card manufacture-only cam-simulation';
		this.form.hidden = true;
		this.form.noValidate = true;
		this.form.innerHTML = `
			<h2 class="inspector-card-title"><span class="mircad-icon">${mircadIcons.camSimulate}</span><span data-title></span></h2>
			<h3 class="assembly-subtitle">Problems</h3>
			<p class="mircad-hint" data-status role="status"></p>
			<div class="cam-sim-events" data-events></div>
			<div data-program hidden><h3 class="assembly-subtitle">Program</h3></div>
			<h3 class="assembly-subtitle">Stock</h3>
			<div class="inspector-param-row"><span class="inspector-param-label">Color by</span>
				<div class="mircad-segmented" data-colors role="group" aria-label="Color by">
					<button class="mircad-seg-btn active" type="button" data-value="operation" title="The operation that made each surface">Operation</button>
					<button class="mircad-seg-btn" type="button" data-value="deviation" title="How far each surface is from the part">Deviation</button>
				</div></div>
			<label class="inspector-param-row" title="What the surface may differ from the part. A deeper cut is a gouge."><span class="inspector-param-label">Tolerance</span>
				<span class="inspector-value-group mircad-unit-input"><input class="mircad-field" data-tolerance type="number" min="${leastTolerance}" max="5" step="any" required><span>mm</span></span></label>
			<ul class="cam-sim-legend" data-legend></ul>
			<div class="cam-sim-shows" role="group" aria-label="Show">${(Object.keys(showLabels) as (keyof SimulationShows)[]).map(name => `
				<label><input type="checkbox" data-show="${name}"${shows[name] ? ' checked' : ''}><span>${showLabels[name]}</span></label>`).join('')}
			</div>
			<h3 class="assembly-subtitle">Now</h3>
			<dl class="cam-sim-values" data-now></dl>
			<h3 class="assembly-subtitle">Time</h3>
			<dl class="cam-sim-values" data-time></dl>
			<p class="mircad-hint" data-note></p>
			<div class="mircad-inspector-actions"><button class="btn-header" type="button" data-tool-cancel>Close</button></div>`;
		const find = <T extends HTMLElement>(selector: string) => this.form.querySelector<T>(selector)!;
		this.title = find('[data-title]');
		this.text = new ProgramText(line => this.callbacks.line(line));
		this.textPart = find('[data-program]');
		this.textPart.append(this.text.root);
		this.colors = segmented<SimulationColors>(find('[data-colors]'));
		this.tolerance = find('[data-tolerance]');
		this.legend = find('[data-legend]');
		this.now = find('[data-now]');
		this.time = find('[data-time]');
		this.status = find('[data-status]');
		this.list = find('[data-events]');
		this.note = find('[data-note]');
		this.colors.onchange = () => {
			this.callbacks.colors(this.colors.value);
			this.syncLegend();
		};
		// Everything is checked again, so not while it is typed.
		this.tolerance.onchange = () => {
			const value = this.tolerance.valueAsNumber;
			if (this.tolerance.validity.valid) this.callbacks.tolerance(value);
			else if (this.report) this.tolerance.value = number.format(this.report.tolerance);
		};
		for (const box of Array.from(this.form.querySelectorAll<HTMLInputElement>('[data-show]'))) {
			this.checks.set(box.dataset.show as keyof SimulationShows, box);
			box.onchange = () => this.callbacks.shows(Object.fromEntries([...this.checks].map(([name, { checked }]) => [name, checked])) as unknown as SimulationShows);
		}
		this.form.onsubmit = event => event.preventDefault();
		find<HTMLButtonElement>('[data-tool-cancel]').onclick = () => this.callbacks.close();
	}

	/** Set what the user can set here. */
	choose(colors: SimulationColors, shows: SimulationShows): void {
		this.colors.value = colors;
		for (const [name, box] of this.checks) box.checked = shows[name];
		this.callbacks.colors(colors);
		this.callbacks.shows(shows);
		this.syncLegend();
	}

	sync(report: SimulationReport): void {
		this.report = report;
		const { program, waiting, failed, checked, events, skipped, step } = report;
		this.title.textContent = `Simulation: ${report.setup}`;
		if (document.activeElement !== this.tolerance) this.tolerance.value = number.format(report.tolerance);
		const collisions = events.filter(isCollision).length, done = program !== undefined && checked >= 1;
		this.status.textContent = failed ?? waiting ?? (!done ? `Checking… ${Math.floor(checked * 100)}%` : events.length ? '' : 'None found.');
		this.status.classList.toggle('cam-problem', failed !== undefined || collisions > 0);
		this.status.hidden = !this.status.textContent;
		this.syncEvents();
		this.textPart.hidden = !program?.source;
		this.text.setProgram(program?.source?.lines ?? [], report.wrongLines ?? none);
		const { totals } = program ?? {};
		this.time.replaceChildren(...totals ? values([
			['Cutting', timeText(totals.cutting)], ['Rapid moves', timeText(totals.rapid)],
			...totals.changes ? [['Tool changes', `${totals.changes} × ${timeText(totals.toolChange / totals.changes)}`] as const] : [], ['Total', timeText(totals.all)],
		]) : []);
		this.note.textContent = [...skipped, program && program.tolerance > report.tolerance && `The part is drawn with flat facets, so it is compared within ${number.format(program.tolerance)} mm.`, step !== undefined && `Shown with ${number.format(step)} mm between the rays.`].filter(Boolean).join(' ');
		this.syncLegend();
	}

	/** What the tool does at a place. */
	syncNow(speed: number | undefined, name: string, move: ToolMove | undefined, tip: Point3 | undefined, tool: string, line = 0): void {
		this.text.show(line);
		this.now.replaceChildren(...values(!move || !tip ? [['Operation', 'Before the first move']] : [
			['Operation', name], ['Tool', tool],
			['Move', move.kind === 'rapid' ? 'Rapid' : `${move.kind === 'arc' ? 'Arc' : 'Line'}, ${number.format(move.feed)} mm/min`],
			...speed === undefined ? [] : [['Spindle', speed ? `${number.format(speed)} rpm` : 'Stands still'] as const],
			['Tip', tip.map((value, axis) => `${'XYZ'[axis]}${place.format(value)}`).join('  ')],
		]));
	}

	private syncLegend(): void {
		const { report } = this;
		if (!report) return;
		const t = report.program?.tolerance ?? report.tolerance, mm = (value: number) => number.format(value);
		const rows = this.colors.value === 'operation'
			? [[operationColor(-1), 'Stock'], ...(report.program?.operations ?? []).map(({ name }, index) => [operationColor(index), name])]
			: [
				[deviationColor(2), `More than ${mm(t * 5)} mm left`], [deviationColor(1), `${mm(t)} to ${mm(t * 5)} mm left`], [deviationColor(0), `Within ${mm(t)} mm`],
				[deviationColor(-1), `${mm(t)} to ${mm(t * 5)} mm too deep`], [deviationColor(-2), `More than ${mm(t * 5)} mm too deep`],
			];
		this.legend.replaceChildren(...rows.map(([color, text]) => {
			const row = document.createElement('li'), swatch = document.createElement('span');
			swatch.style.background = color;
			row.append(swatch, text);
			return row;
		}));
	}

	private syncEvents(): void {
		const { program, events, event } = this.report!;
		if (events === this.listed && program) {
			for (const [index, row] of Array.from(this.list.children).entries()) row.setAttribute('aria-pressed', String(events[index] === event));
			return;
		}
		this.listed = events;
		this.list.replaceChildren(...(program ? events : []).map(entry => {
			const row = document.createElement('button');
			row.type = 'button';
			row.className = `cam-sim-event${isCollision(entry) ? '' : ' cam-sim-minor'}`;
			row.setAttribute('aria-pressed', String(entry === event));
			const text = document.createElement('span'), where = document.createElement('small');
			text.textContent = eventText(entry);
			where.textContent = entry.kind === 'left' ? 'At the end' : [program!.operations[entry.operation].name, program!.source && `line ${program!.source.moves[moveIndex(entry.at)].line}`, `at ${clockText(timeAt(program!, entry.at))}`].filter(Boolean).join(', ');
			row.append(text, where);
			row.onclick = () => this.callbacks.jump(entry);
			return row;
		}));
	}
}

function values(rows: readonly (readonly [string, string])[]): HTMLElement[] {
	return rows.flatMap(([name, value]) => {
		const term = document.createElement('dt'), text = document.createElement('dd');
		term.textContent = name;
		text.textContent = value;
		return [term, text];
	});
}

export const toolText = (tool: CamTool): string => `T${tool.number} ${toolName(tool)}`;
