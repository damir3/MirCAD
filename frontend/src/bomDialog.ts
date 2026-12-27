import { setBlocked, waitFor } from './blocked';
import { button, element } from './dom';
import { measureValue } from './measureProtocol';

export interface BomColumn {
	title: string;
	/** A number, set to the right. */
	numeric?: boolean;
}

/** What a row is made of: its material's name, and its color, or `default` or `mixed`. */
export interface BomAppearance {
	name: string;
	color: string;
}

export interface BomView {
	status: string;
	columns: readonly BomColumn[];
	/** A text for each column, the second a name; Appearance comes after them. */
	rows: readonly { cells: readonly string[]; appearance: BomAppearance }[];
	/** Whether the table can be downloaded. */
	ready: boolean;
}

export interface BomOwner {
	download(): void;
	closed(): void;
}

const massFormat = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });

/** A volume in mm³, shown in cm³ as Measure shows it; the CSV keeps mm³. */
export const bomVolume = (value: number | undefined) => value === undefined ? '—' : measureValue(value / 1000, 'cm³');

/** An area in mm², shown in cm² as Measure shows it; the CSV keeps mm². */
export const bomArea = (value: number | undefined) => value === undefined ? '—' : measureValue(value / 100, 'cm²');

/** A mass in grams, shown in g, or in kg from a kilogram up; the CSV keeps grams. */
export const bomMass = (value: number | undefined) => value === undefined ? '—'
	: value >= 1000 ? `${massFormat.format(value / 1000)} kg` : `${massFormat.format(value)} g`;

/** The Bill of Materials window, which the Model and Assembly workspaces share. */
export class BomDialog {
	private readonly dialog = element<HTMLDialogElement>('bom-dialog');
	private readonly status = element('bom-status');
	private readonly table = element<HTMLTableElement>('bom-table');
	private readonly csv = button('bom-csv');
	private readonly closeButton = button('bom-close');
	private owner: BomOwner | undefined;

	constructor() {
		this.closeButton.onclick = () => this.close();
		element<HTMLFormElement>('bom-panel').onsubmit = event => {
			event.preventDefault();
			this.owner?.download();
		};
		// Escape, or a click on the backdrop, closes it.
		this.dialog.addEventListener('close', () => this.close());
		this.dialog.addEventListener('click', event => {
			if (event.target === this.dialog) this.close();
		});
	}

	get isOpen(): boolean {
		return this.owner !== undefined;
	}

	open(owner: BomOwner): void {
		if (this.owner) return;
		this.owner = owner;
		this.dialog.showModal();
		this.closeButton.focus();
	}

	close(): void {
		const { owner } = this;
		if (!owner) return;
		this.owner = undefined;
		if (this.dialog.open) this.dialog.close();
		owner.closed();
	}

	render({ status, columns, rows, ready }: BomView): void {
		this.status.textContent = status;
		const cell = (tag: 'th' | 'td', text: string, numeric?: boolean) => {
			const result = document.createElement(tag);
			result.textContent = text;
			result.classList.toggle('numeric', Boolean(numeric));
			return result;
		};
		this.table.tHead!.rows[0].replaceChildren(...[...columns, { title: 'Appearance' }].map(({ title, numeric }: BomColumn) => {
			const head = cell('th', title, numeric);
			head.setAttribute('scope', 'col');
			return head;
		}));
		this.table.tBodies[0].replaceChildren(...rows.map(({ cells, appearance }) => {
			const row = document.createElement('tr');
			row.append(...cells.map((text, index) => cell('td', text, columns[index]?.numeric)));
			row.children[1].setAttribute('title', cells[1]);
			const swatch = document.createElement('span');
			swatch.className = 'bom-swatch';
			if (appearance.color === 'default' || appearance.color === 'mixed') swatch.dataset.appearance = appearance.color;
			else swatch.style.background = appearance.color;
			swatch.setAttribute('aria-hidden', 'true');
			const name = document.createElement('span');
			name.textContent = appearance.name;
			const content = document.createElement('span');
			content.className = 'bom-appearance';
			content.append(swatch, name);
			const last = document.createElement('td');
			last.append(content);
			row.append(last);
			return row;
		}));
		setBlocked(this.csv, ready ? undefined : waitFor.model);
	}
}
