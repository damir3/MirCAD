import { setBlocked } from './blocked';

export type ConfirmDialogButtonTone = 'default' | 'primary' | 'danger';

export interface ConfirmDialogButton<T extends string = string> {
	id: T;
	label: string;
	tone?: ConfirmDialogButtonTone;
	align?: 'start' | 'end';
	autofocus?: boolean;
	/** The user must check this statement before choosing this action. */
	acknowledgement?: string;
	/** Why it cannot be chosen now: it shows disabled, with this as its tooltip. */
	blocked?: string;
}

export interface ConfirmDialogDetails {
	heading?: string;
	items: readonly string[];
}

export interface ConfirmDialogOptions<T extends string = string> {
	title: string;
	message: string;
	details?: ConfirmDialogDetails;
	buttons: readonly ConfirmDialogButton<T>[];
	cancelValue?: T;
}

let nextDialogId = 1;

export class ConfirmDialog {
	private readonly dialog: HTMLDialogElement;
	private readonly form: HTMLFormElement;
	private readonly titleEl: HTMLHeadingElement;
	private readonly messageEl: HTMLParagraphElement;
	private readonly detailsEl: HTMLDivElement;
	private readonly detailsHeadingEl: HTMLParagraphElement;
	private readonly detailsListEl: HTMLUListElement;
	private readonly actionsEl: HTMLDivElement;
	private pending: {
		validIds: ReadonlySet<string>;
		cancelValue: string | undefined;
		resolve: (value: string | undefined) => void;
	} | undefined;

	constructor(host: HTMLElement = document.body) {
		const id = nextDialogId++;
		const titleId = `mircad-dialog-title-${id}`;
		const messageId = `mircad-dialog-message-${id}`;

		this.dialog = document.createElement('dialog');
		this.dialog.className = 'mircad-dialog';
		this.dialog.setAttribute('aria-labelledby', titleId);
		this.dialog.setAttribute('aria-describedby', messageId);

		this.form = document.createElement('form');
		this.form.className = 'mircad-dialog-content';
		this.form.method = 'dialog';

		this.titleEl = document.createElement('h2');
		this.titleEl.id = titleId;
		this.titleEl.className = 'mircad-dialog-title';

		this.messageEl = document.createElement('p');
		this.messageEl.id = messageId;
		this.messageEl.className = 'mircad-dialog-message';

		this.detailsEl = document.createElement('div');
		this.detailsEl.className = 'mircad-dialog-details';
		this.detailsEl.hidden = true;

		this.detailsHeadingEl = document.createElement('p');
		this.detailsHeadingEl.className = 'mircad-dialog-details-heading';

		this.detailsListEl = document.createElement('ul');
		this.detailsListEl.className = 'mircad-dialog-list';

		this.detailsEl.append(this.detailsHeadingEl, this.detailsListEl);

		this.actionsEl = document.createElement('div');
		this.actionsEl.className = 'mircad-dialog-actions';

		this.form.append(this.titleEl, this.messageEl, this.detailsEl, this.actionsEl);
		this.dialog.append(this.form);
		host.append(this.dialog);

		this.dialog.addEventListener('close', () => {
			const pending = this.pending;
			if (!pending) return;
			this.pending = undefined;
			const value = this.dialog.returnValue;
			pending.resolve(pending.validIds.has(value) ? value : pending.cancelValue);
		});
	}

	get open(): boolean {
		return this.dialog.open;
	}

	ask<T extends string>(options: ConfirmDialogOptions<T>): Promise<T | undefined> {
		if (this.dialog.open || this.pending) return Promise.resolve(options.cancelValue);

		this.titleEl.textContent = options.title;
		this.messageEl.textContent = options.message;

		const details = options.details;
		if (details && details.items.length > 0) {
			this.detailsEl.hidden = false;
			if (details.heading) {
				this.detailsHeadingEl.hidden = false;
				this.detailsHeadingEl.textContent = details.heading;
			} else {
				this.detailsHeadingEl.hidden = true;
				this.detailsHeadingEl.textContent = '';
			}
			this.detailsListEl.replaceChildren(...details.items.map(item => {
				const entry = document.createElement('li');
				entry.textContent = item;
				return entry;
			}));
		} else {
			this.detailsEl.hidden = true;
			this.detailsHeadingEl.textContent = '';
			this.detailsListEl.replaceChildren();
		}

		let focusTarget: HTMLButtonElement | undefined;
		const acknowledgements: HTMLLabelElement[] = [];
		const buttons = options.buttons.map(spec => {
			const button = document.createElement('button');
			button.type = 'submit';
			button.value = spec.id;
			button.textContent = spec.label;
			if (spec.acknowledgement) {
				const label = document.createElement('label');
				label.className = 'mircad-dialog-acknowledgement';
				const check = document.createElement('input');
				check.type = 'checkbox';
				const sync = () => setBlocked(button, spec.blocked ?? (check.checked ? undefined : 'Check the box to continue.'));
				check.onchange = sync;
				sync();
				label.append(check, spec.acknowledgement);
				acknowledgements.push(label);
			} else setBlocked(button, spec.blocked);
			button.className = 'btn-header';
			if (spec.tone === 'primary') button.classList.add('primary');
			else if (spec.tone === 'danger') button.classList.add('danger');
			if (spec.align === 'start') button.classList.add('mircad-dialog-action-start');
			if (spec.autofocus && !button.disabled) {
				button.autofocus = true;
				focusTarget = button;
			}
			return button;
		});
		this.actionsEl.replaceChildren(...acknowledgements, ...buttons);

		this.dialog.returnValue = '';
		return new Promise<T | undefined>(resolve => {
			this.pending = {
				validIds: new Set(options.buttons.map(button => button.id)),
				cancelValue: options.cancelValue,
				resolve: value => resolve(value as T | undefined),
			};
			this.dialog.showModal();
			focusTarget?.focus();
		});
	}

	close(): void {
		if (this.dialog.open) this.dialog.close();
	}

	dispose(): void {
		this.close();
		this.dialog.remove();
	}
}
