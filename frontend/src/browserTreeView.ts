import { mircadIcons } from './icons';
import { collapsedFolders, toggleFolder, type FolderState } from './browserTree';

/**
 * The DOM side of a browser tree, shared by Model and Assembly. A folder is a button with
 * `data-folder-key` (a section's header or a group's row) and a list with the same key in
 * `data-folder-list`; a row is a `.tree-item-button`. Folders collapse, arrow keys move through
 * what is shown, and the tree is one tab stop.
 */
export class BrowserTreeView {
	/** Folders the user opened or closed against how they start: sections start open, groups closed. */
	toggled = new Set<string>();

	/** Which folders are closed now. */
	get collapsed(): FolderState {
		return collapsedFolders(this.toggled);
	}

	constructor(readonly root: HTMLElement, private readonly changed: (toggled: ReadonlySet<string>) => void = () => {}) {
		for (const toggle of Array.from(root.querySelectorAll<HTMLButtonElement>('.tree-folder[data-folder-key]'))) {
			const chevron = toggle.querySelector('.tree-chevron');
			if (chevron && !chevron.firstElementChild) chevron.innerHTML = mircadIcons.chevronDown;
			toggle.onclick = () => this.toggle(toggle.dataset.folderKey!);
		}
		root.addEventListener('focusin', () => this.syncTabStops());
	}

	folderParts(key: string): { button: HTMLButtonElement; list: HTMLElement } | undefined {
		const button = Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-folder-key]')).find(entry => entry.dataset.folderKey === key);
		const list = Array.from(this.root.querySelectorAll<HTMLElement>('[data-folder-list]')).find(entry => entry.dataset.folderList === key);
		return button && list ? { button, list } : undefined;
	}

	toggle(key: string): void {
		this.setExpanded(key, this.collapsed.has(key));
	}

	setExpanded(key: string, expanded: boolean): void {
		if (expanded !== this.collapsed.has(key)) return;
		this.toggled = toggleFolder(this.toggled, key, expanded);
		const parts = this.folderParts(key);
		// Focus must not stay on a row the folder now hides.
		if (!expanded && parts && document.activeElement instanceof Element && parts.list.contains(document.activeElement)) {
			parts.button.focus({ preventScroll: true });
		}
		this.sync();
		this.changed(this.toggled);
	}

	/** Flip these folders from how they start, and leave the rest as they start. */
	restore(keys: readonly string[] = []): void {
		this.toggled = new Set(keys);
		this.sync();
	}

	/** Show each folder open or closed as `collapsed` says. */
	sync(): void {
		for (const button of Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-folder-key]'))) {
			button.setAttribute('aria-expanded', String(!this.collapsed.has(button.dataset.folderKey!)));
		}
		for (const list of Array.from(this.root.querySelectorAll<HTMLElement>('[data-folder-list]'))) {
			const collapsed = this.collapsed.has(list.dataset.folderList!);
			list.hidden = collapsed;
			list.parentElement?.classList.toggle('is-collapsed', collapsed);
		}
		this.syncCounts();
		this.syncTabStops();
	}

	/** A section's header shows how many items it holds, groups' items counted and groups not. */
	private syncCounts(): void {
		for (const toggle of Array.from(this.root.querySelectorAll<HTMLButtonElement>('.tree-folder[data-folder-key]'))) {
			const list = this.folderParts(toggle.dataset.folderKey!)?.list;
			const count = list?.querySelectorAll('.tree-item-button:not([data-folder-key])').length ?? 0;
			let meta = toggle.querySelector<HTMLElement>('.tree-meta');
			if (!meta) {
				meta = document.createElement('span');
				meta.className = 'tree-meta';
				toggle.append(meta);
			}
			meta.textContent = count ? String(count) : '';
		}
	}

	/** The rows, and with `includeFolders` the folders, top to bottom, leaving out hidden ones. */
	navigation(includeFolders: boolean): HTMLButtonElement[] {
		return Array.from(this.root.querySelectorAll<HTMLButtonElement>(includeFolders ? '.tree-item-button, .tree-folder' : '.tree-item-button'))
			.filter(control => !control.disabled && !control.hidden && !control.closest('[hidden]'));
	}

	/** The tree is one tab stop: the focused row, else the first selected one, else the first. */
	syncTabStops(): void {
		const stops = this.navigation(true);
		const current = stops.find(control => control === document.activeElement)
			?? stops.find(control => control.getAttribute('aria-selected') === 'true')
			?? stops[0];
		for (const control of Array.from(this.root.querySelectorAll<HTMLButtonElement>('.tree-item-button, .tree-folder'))) {
			control.tabIndex = control === current ? 0 : -1;
		}
	}

	/** The row or folder button that `el` is in. */
	controlOf(el: Element | null): HTMLButtonElement | null {
		return el?.closest('.mircad-tree-row')?.querySelector<HTMLButtonElement>('.tree-item-button')
			?? el?.closest<HTMLButtonElement>('.tree-folder') ?? null;
	}

	/**
	 * The control Up, Down, Home or End reaches from `from` among `controls`; with nothing focused,
	 * Down starts at the top and Up at the bottom.
	 */
	step(controls: readonly HTMLButtonElement[], from: HTMLButtonElement | null, direction: 'up' | 'down' | 'first' | 'last'): HTMLButtonElement | undefined {
		if (!controls.length) return undefined;
		const index = from ? controls.indexOf(from) : -1;
		if (direction === 'first') return controls[0];
		if (direction === 'last') return controls.at(-1);
		if (index < 0) return direction === 'down' ? controls[0] : controls.at(-1);
		return controls[Math.max(0, Math.min(controls.length - 1, index + (direction === 'down' ? 1 : -1)))];
	}

	/** Right opens a folder, then enters it; Left closes it, or goes up to the folder that holds the focus. */
	moveAcrossLevels(direction: 'in' | 'out', active: Element): boolean {
		const folderButton = active.closest<HTMLButtonElement>('[data-folder-key]');
		const parentOf = (el: Element) => {
			const list = el.parentElement?.closest<HTMLElement>('[data-folder-list]');
			return list ? this.folderParts(list.dataset.folderList!)?.button : undefined;
		};
		const goTo = (button: HTMLButtonElement | undefined) => {
			button?.focus({ preventScroll: true });
			button?.scrollIntoView({ block: 'nearest' });
		};
		if (folderButton) {
			const key = folderButton.dataset.folderKey!;
			const expanded = !this.collapsed.has(key);
			if (direction === 'in' && !expanded) this.setExpanded(key, true);
			else if (direction === 'out' && expanded) this.setExpanded(key, false);
			else if (direction === 'in') {
				const list = this.folderParts(key)?.list;
				goTo(this.navigation(false).find(control => list?.contains(control)));
			} else goTo(parentOf(folderButton));
			return true;
		}
		if (!active.closest('[data-folder-list]')) return false;
		if (direction === 'out') goTo(parentOf(active));
		return true;
	}
}

/** Give a browser row's button its tree roles: a selectable item at `level`, the row around it presentation only. */
export function markTreeItem(main: HTMLButtonElement, level: number): void {
	const item = main.closest<HTMLElement>('.tree-item');
	const row = main.closest<HTMLElement>('.mircad-tree-row');
	item?.setAttribute('role', 'none');
	row?.setAttribute('role', 'none');
	main.tabIndex = -1;
	main.setAttribute('role', 'treeitem');
	main.setAttribute('aria-level', String(level));
	main.setAttribute('aria-selected', String(Boolean(item?.classList.contains('selected'))));
	// Space shows and hides the focused rows: the tree keeps one tab stop.
	for (const eye of Array.from(row?.querySelectorAll<HTMLButtonElement>('.tree-eye') ?? [])) eye.tabIndex = -1;
}
