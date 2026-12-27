import { setBlocked } from './blocked';

export type ContextMenuTone = 'default' | 'danger';

export interface ContextMenuAction {
	kind: 'action';
	id: string;
	label: string;
	icon?: string;
	shortcut?: string;
	/** Keep a toggle open and read its live state after each selection. */
	checked?: () => boolean;
	tone?: ContextMenuTone;
	/** Why it cannot be chosen now: it shows disabled, with this as its tooltip. */
	blocked?: string | false;
	title?: string;
	onSelect: () => void;
}

export interface ContextMenuSeparator {
	kind: 'separator';
}

export type ContextMenuEntry = ContextMenuAction | ContextMenuSeparator;

export interface ContextMenuOpenOptions {
	x: number;
	y: number;
	items: readonly ContextMenuEntry[];
	label?: string;
	anchorEl?: HTMLElement | null;
	/** Open as a single-choice field menu with this action selected. */
	selectedId?: string;
	highlightEl?: HTMLElement | null;
	focusFirst?: boolean;
}

const VIEWPORT_MARGIN = 8;

export class ContextMenu {
	private readonly menu: HTMLDivElement;
	private readonly supportsPopover: boolean;
	private openState = false;
	private anchorEl: HTMLElement | null = null;
	private highlightEl: HTMLElement | null = null;
	private itemButtons: HTMLButtonElement[] = [];

	constructor(host: HTMLElement = document.body) {
		this.menu = document.createElement('div');
		this.menu.className = 'mircad-context-menu';
		this.menu.setAttribute('role', 'menu');
		this.menu.tabIndex = -1;
		this.supportsPopover = typeof (this.menu as HTMLElement & { showPopover?: unknown }).showPopover === 'function';
		if (this.supportsPopover) {
			this.menu.setAttribute('popover', 'manual');
		}
		this.menu.hidden = true;
		this.menu.addEventListener('keydown', this.handleMenuKeydown);
		this.menu.addEventListener('contextmenu', event => event.preventDefault());
		host.append(this.menu);
	}

	get isOpen(): boolean {
		return this.openState;
	}

	setActionBlocked(anchor: HTMLElement, id: string, reason: string | undefined): void {
		if (this.anchorEl !== anchor) return;
		const item = this.itemButtons.find(button => button.dataset.action === id);
		if (item) setBlocked(item, reason);
	}

	open(options: ContextMenuOpenOptions): void {
		const normalized = this.normalizeEntries(options.items);
		if (!normalized.length) {
			this.close(false);
			return;
		}
		if (this.openState) this.close(false);

		this.anchorEl = options.anchorEl ?? null;
		if (this.anchorEl?.hasAttribute('aria-expanded')) this.anchorEl.setAttribute('aria-expanded', 'true');
		this.highlightEl = options.highlightEl ?? null;
		this.highlightEl?.classList.add('is-context-open');

		if (options.label) this.menu.setAttribute('aria-label', options.label);
		else this.menu.removeAttribute('aria-label');

		const field = options.selectedId !== undefined ? this.anchorEl : null;
		this.menu.classList.toggle('mircad-option-menu', Boolean(field));
		this.menu.style.minWidth = field ? `${field.offsetWidth}px` : '';
		const buttons: HTMLButtonElement[] = [];
		const nodes: HTMLElement[] = [];

		for (const entry of normalized) {
			if (entry.kind === 'separator') {
				const sep = document.createElement('div');
				sep.className = 'mircad-context-menu-separator';
				sep.setAttribute('role', 'separator');
				nodes.push(sep);
				continue;
			}
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.className = 'mircad-context-menu-item';
			if (entry.tone === 'danger') btn.classList.add('danger');
			if (field) {
				btn.setAttribute('role', 'menuitemradio');
				btn.setAttribute('aria-label', entry.label);
				btn.setAttribute('aria-checked', String(entry.id === options.selectedId));
			} else {
				btn.setAttribute('role', entry.checked ? 'menuitemcheckbox' : 'menuitem');
				if (entry.checked) btn.setAttribute('aria-checked', String(entry.checked()));
			}
			btn.dataset.action = entry.id;
			setBlocked(btn, entry.blocked || undefined);
			if (entry.title && !entry.blocked) btn.title = entry.title;

			const iconWrap = document.createElement('span');
			iconWrap.className = 'mircad-context-menu-icon';
			iconWrap.setAttribute('aria-hidden', 'true');
			if (entry.icon) iconWrap.innerHTML = entry.icon;

			const labelEl = document.createElement('span');
			labelEl.className = 'mircad-context-menu-label';
			labelEl.textContent = entry.label;

			btn.append(iconWrap, labelEl);
			if (entry.shortcut) {
				const shortcutEl = document.createElement('span');
				shortcutEl.className = 'mircad-context-menu-shortcut';
				shortcutEl.textContent = entry.shortcut;
				shortcutEl.setAttribute('aria-hidden', 'true');
				btn.append(shortcutEl);
			}

			btn.addEventListener('click', event => {
				event.stopPropagation();
				if (btn.disabled) return;
				if (!entry.checked) this.close(false);
				entry.onSelect();
				if (entry.checked) btn.setAttribute('aria-checked', String(entry.checked()));
			});
			btn.addEventListener('pointerenter', () => {
				if (!btn.disabled && document.activeElement !== btn) {
					btn.focus({ preventScroll: true });
				}
			});
			buttons.push(btn);
			nodes.push(btn);
		}

		this.itemButtons = buttons;
		this.menu.replaceChildren(...nodes);
		this.menu.hidden = false;
		this.menu.style.left = '0px';
		this.menu.style.top = '0px';

		if (this.supportsPopover) {
			try {
				(this.menu as HTMLElement & { showPopover: () => void }).showPopover();
			} catch {
				// Popover may already be shown in edge cases.
			}
		}

		this.positionAt(options.x, options.y, field);
		this.openState = true;
		this.attachGlobalListeners();

		if (options.focusFirst) {
			const enabled = this.enabledButtons();
			const selected = enabled.find(btn => btn.dataset.action === options.selectedId);
			(selected ?? enabled[0] ?? this.menu).focus({ preventScroll: true });
		} else {
			this.menu.focus({ preventScroll: true });
		}
	}

	close(restoreFocus = false): void {
		if (!this.openState) return;
		this.openState = false;
		this.detachGlobalListeners();
		this.highlightEl?.classList.remove('is-context-open');
		const anchor = this.anchorEl;
		if (anchor?.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'false');
		this.highlightEl = null;
		this.anchorEl = null;
		this.itemButtons = [];

		if (this.supportsPopover) {
			try {
				(this.menu as HTMLElement & { hidePopover: () => void }).hidePopover();
			} catch {
				// Ignore if already hidden.
			}
		}
		this.menu.hidden = true;
		this.menu.replaceChildren();

		if (restoreFocus && anchor && anchor.isConnected) {
			anchor.focus({ preventScroll: true });
		}
	}

	dispose(): void {
		this.close(false);
		this.menu.remove();
	}

	private normalizeEntries(items: readonly ContextMenuEntry[]): ContextMenuEntry[] {
		const result: ContextMenuEntry[] = [];
		for (const item of items) {
			if (item.kind === 'separator') {
				if (!result.length || result[result.length - 1].kind === 'separator') continue;
				result.push(item);
			} else {
				result.push(item);
			}
		}
		while (result.length && result[result.length - 1].kind === 'separator') {
			result.pop();
		}
		return result;
	}

	private positionAt(x: number, y: number, field: HTMLElement | null): void {
		// Measure the final size even during the opening scale animation.
		const width = this.menu.offsetWidth;
		const height = this.menu.offsetHeight;
		const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
		const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);

		const bounds = field?.getBoundingClientRect();
		let left = bounds ? bounds.right - width : x;
		if (!bounds && left + width > window.innerWidth - VIEWPORT_MARGIN) {
			left = x - width;
		}
		left = Math.min(Math.max(left, VIEWPORT_MARGIN), maxLeft);

		let top = y;
		if (top + height > window.innerHeight - VIEWPORT_MARGIN) {
			top = (bounds ? bounds.top - 4 : y) - height;
		}
		top = Math.min(Math.max(top, VIEWPORT_MARGIN), maxTop);

		this.menu.style.left = `${Math.round(left)}px`;
		this.menu.style.top = `${Math.round(top)}px`;
	}

	private enabledButtons(): HTMLButtonElement[] {
		return this.itemButtons.filter(btn => !btn.disabled);
	}

	private handleMenuKeydown = (event: KeyboardEvent): void => {
		if (!this.openState) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			this.close(true);
			return;
		}
		if (event.key === 'Tab') {
			event.preventDefault();
			this.close(true);
			return;
		}
		const enabled = this.enabledButtons();
		if (!enabled.length) return;
		const currentIndex = enabled.indexOf(document.activeElement as HTMLButtonElement);
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			event.stopPropagation();
			const next = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length;
			enabled[next].focus({ preventScroll: true });
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			event.stopPropagation();
			const next = currentIndex < 0 ? enabled.length - 1 : (currentIndex - 1 + enabled.length) % enabled.length;
			enabled[next].focus({ preventScroll: true });
		} else if (event.key === 'Home') {
			event.preventDefault();
			event.stopPropagation();
			enabled[0].focus({ preventScroll: true });
		} else if (event.key === 'End') {
			event.preventDefault();
			event.stopPropagation();
			enabled[enabled.length - 1].focus({ preventScroll: true });
		}
	};

	private handleWindowPointerDown = (event: PointerEvent): void => {
		if (!this.openState) return;
		if (event.target instanceof Node && this.menu.contains(event.target)) return;
		if (this.menu.classList.contains('mircad-option-menu') && event.target instanceof Node && this.anchorEl?.contains(event.target)) return;
		this.close(false);
	};

	private handleWindowKeydown = (event: KeyboardEvent): void => {
		if (!this.openState) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			this.close(true);
		}
	};

	private handleDismiss = (): void => {
		if (this.openState) this.close(false);
	};

	private attachGlobalListeners(): void {
		window.addEventListener('pointerdown', this.handleWindowPointerDown, true);
		window.addEventListener('keydown', this.handleWindowKeydown, true);
		window.addEventListener('resize', this.handleDismiss);
		window.addEventListener('blur', this.handleDismiss);
		window.addEventListener('scroll', this.handleDismiss, true);
	}

	private detachGlobalListeners(): void {
		window.removeEventListener('pointerdown', this.handleWindowPointerDown, true);
		window.removeEventListener('keydown', this.handleWindowKeydown, true);
		window.removeEventListener('resize', this.handleDismiss);
		window.removeEventListener('blur', this.handleDismiss);
		window.removeEventListener('scroll', this.handleDismiss, true);
	}
}
