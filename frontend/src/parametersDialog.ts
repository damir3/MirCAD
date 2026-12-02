import { ICONS } from '../../vendor/svg-sketcher/src/ui/icons';
import { isValidParameterName } from '../../vendor/svg-sketcher/src/math/expression';
import { errorMessage, parameterGraph, renameExpression, type ProjectParameter } from './parameters';

interface ParameterRow {
	original?: string;
	name: HTMLInputElement;
	expression: HTMLInputElement;
	comment: HTMLInputElement;
	value: HTMLTableCellElement;
}

export class ParametersDialog {
	private readonly dialog = document.createElement('dialog');
	private readonly table: HTMLTableSectionElement;
	private readonly rows = new Map<HTMLTableRowElement, ParameterRow>();

	constructor(apply: (parameters: ProjectParameter[], renames: Map<string, string>) => Promise<void>) {
		this.dialog.className = 'param-modal-dialog mircad-parameters';
		this.dialog.setAttribute('aria-labelledby', 'project-parameters-title');
		this.dialog.innerHTML = `
			<form>
				<header class="param-modal-header">
					<div class="param-modal-title-wrap">
						<span class="param-modal-icon">${ICONS.parameters}</span>
						<h2 class="param-modal-title" id="project-parameters-title">Parameters</h2>
					</div>
					<button class="btn-modal-close" type="button" data-cancel aria-label="Close">×</button>
				</header>
				<div class="param-modal-body">
					<div class="param-table-container">
						<table class="param-table">
							<thead><tr><th>Name</th><th>Expression</th><th>Value</th><th>Comment</th><th></th></tr></thead>
							<tbody></tbody>
						</table>
					</div>
					<p data-error hidden role="alert"></p>
				</div>
				<footer class="param-modal-footer">
					<button class="btn-param-action" type="button" data-add>Add Parameter</button>
					<div class="param-modal-actions">
						<button class="btn-param-action" type="button" data-cancel>Cancel</button>
						<button class="btn-param-action primary" type="submit">Apply</button>
					</div>
				</footer>
			</form>
		`;
		this.table = this.dialog.querySelector('tbody')!;
		this.dialog.querySelector<HTMLButtonElement>('[data-add]')!.onclick = () => this.addRow().name.focus();
		for (const button of Array.from(this.dialog.querySelectorAll<HTMLButtonElement>('[data-cancel]'))) {
			button.onclick = () => this.dialog.close();
		}
		const form = this.dialog.querySelector('form')!;
		const error = this.dialog.querySelector<HTMLElement>('[data-error]')!;
		this.dialog.addEventListener('cancel', event => {
			if (form.inert) event.preventDefault();
		});
		form.addEventListener('submit', async event => {
			event.preventDefault();
			const draft = this.read();
			if (!draft) {
				form.reportValidity();
				return;
			}
			form.inert = true;
			error.hidden = true;
			try {
				await apply(draft.parameters, draft.renames);
				this.dialog.close();
			} catch (reason) {
				error.textContent = errorMessage(reason);
				error.hidden = false;
			} finally {
				form.inert = false;
			}
		});
		this.table.addEventListener('input', () => this.preview());
		document.body.append(this.dialog);
		this.setupDragging();
	}

	get open(): boolean {
		return this.dialog.open;
	}

	show(parameters: readonly ProjectParameter[]): void {
		if (this.open) return;
		this.rows.clear();
		this.table.replaceChildren();
		this.dialog.querySelector<HTMLElement>('[data-error]')!.hidden = true;
		for (const parameter of parameters) this.addRow(parameter);
		this.preview();
		this.dialog.showModal();
	}

	private setupDragging(): void {
		const header = this.dialog.querySelector('header')!;
		const viewport = document.documentElement;
		let x = 0;
		let y = 0;
		let drag: { pointerId: number; offsetX: number; offsetY: number } | undefined;
		const moveTo = (nextX: number, nextY: number) => {
			const maxX = Math.max(0, (viewport.clientWidth - this.dialog.offsetWidth) / 2);
			const maxY = Math.max(0, (viewport.clientHeight - this.dialog.offsetHeight) / 2);
			x = Math.max(-maxX, Math.min(maxX, nextX));
			y = Math.max(-maxY, Math.min(maxY, nextY));
			this.dialog.style.translate = `${x}px ${y}px`;
		};

		header.addEventListener('pointerdown', event => {
			if (drag || event.button !== 0 || (event.target instanceof Element && event.target.closest('button'))) return;
			event.preventDefault();
			this.dialog.setPointerCapture(event.pointerId);
			drag = { pointerId: event.pointerId, offsetX: event.clientX - x, offsetY: event.clientY - y };
			header.classList.add('dragging');
		});
		window.addEventListener('pointermove', event => {
			if (drag?.pointerId === event.pointerId) moveTo(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
		}, true);
		const stopDragging = () => {
			if (!drag) return;
			const { pointerId } = drag;
			drag = undefined;
			if (this.dialog.hasPointerCapture(pointerId)) this.dialog.releasePointerCapture(pointerId);
			header.classList.remove('dragging');
		};
		const onPointerEnd = (event: PointerEvent) => {
			if (drag?.pointerId === event.pointerId) stopDragging();
		};
		window.addEventListener('pointerup', event => {
			if (drag?.pointerId !== event.pointerId) return;
			moveTo(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
			stopDragging();
		}, true);
		window.addEventListener('pointercancel', onPointerEnd, true);
		window.addEventListener('lostpointercapture', onPointerEnd, true);
		window.addEventListener('blur', stopDragging);
		this.dialog.addEventListener('close', stopDragging);

		const observer = new ResizeObserver(() => {
			if (this.open) moveTo(x, y);
		});
		observer.observe(viewport);
		observer.observe(this.dialog);
	}

	private addRow(parameter?: ProjectParameter): ParameterRow {
		const row = this.table.insertRow();
		const field = (label: string, value = '') => {
			const input = document.createElement('input');
			input.className = 'param-cell-input';
			input.setAttribute('aria-label', label);
			input.autocomplete = 'off';
			input.spellcheck = false;
			input.value = value;
			row.insertCell().append(input);
			return input;
		};
		const name = field('Name', parameter?.name);
		const expression = field('Expression', parameter?.expression);
		const value = row.insertCell();
		value.className = 'param-cell-value';
		const comment = field('Comment', parameter?.comment);
		const remove = document.createElement('button');
		remove.className = 'btn-param-row-delete';
		remove.type = 'button';
		remove.setAttribute('aria-label', 'Delete parameter');
		remove.textContent = '×';
		remove.onclick = () => {
			this.rows.delete(row);
			row.remove();
			this.preview();
		};
		row.insertCell().append(remove);
		const entry = { original: parameter?.name, name, expression, value, comment };
		this.rows.set(row, entry);
		return entry;
	}

	private read(): { parameters: ProjectParameter[]; renames: Map<string, string> } | undefined {
		const parameters: ProjectParameter[] = [];
		const renames = new Map<string, string>();
		const names = new Set<string>();
		let valid = true;
		for (const row of this.rows.values()) {
			const name = row.name.value.trim();
			const expression = row.expression.value.trim();
			const comment = row.comment.value.trim();
			const check = isValidParameterName(name);
			const nameError = check.error ?? (names.has(name) ? `Parameter '${name}' already exists.` : '');
			row.name.setCustomValidity(nameError);
			row.expression.setCustomValidity(expression ? '' : 'Enter an expression.');
			names.add(name);
			if (nameError || !expression) valid = false;
			if (row.original && row.original !== name) renames.set(row.original, name);
			parameters.push({ name, expression, ...(comment ? { comment } : {}) });
		}
		if (!valid) return;
		return { parameters: parameters.map(parameter => ({
			...parameter, expression: renameExpression(parameter.expression, renames),
		})), renames };
	}

	private preview(): void {
		const draft = this.read();
		const graph = draft && parameterGraph(draft.parameters);
		for (const row of this.rows.values()) {
			const name = row.name.value.trim();
			const value = graph?.values.get(name);
			const error = graph?.errors.get(name);
			row.value.textContent = error ? 'Error' : value === undefined ? '—' : String(value);
			row.value.classList.toggle('param-val-error', Boolean(error));
			row.value.title = error ?? '';
		}
	}
}
