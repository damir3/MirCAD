import type { ContextMenu, ContextMenuAction } from './contextMenu';

function optionName(button: HTMLButtonElement): string {
	return button.getAttribute('aria-label') ?? button.title;
}

function optionId(button: HTMLButtonElement): string {
	return button.dataset.value ?? optionName(button);
}

/** A field can list fixed tool modes or operations available in the current model. */
export function bindIconMenu(field: HTMLButtonElement, menu: ContextMenu, label: string, choices: () => ContextMenuAction[]): void {
	field.setAttribute('aria-haspopup', 'menu');
	field.setAttribute('aria-expanded', 'false');
	field.onkeydown = event => {
		if (event.key === 'Enter') event.stopPropagation();
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			field.click();
		}
	};
	field.onclick = () => {
		if (field.getAttribute('aria-expanded') === 'true') return menu.close(true);
		const bounds = field.getBoundingClientRect();
		menu.open({
			anchorEl: field, x: bounds.left, y: bounds.bottom + 4, label, focusFirst: true,
			selectedId: field.value, matchField: true, items: choices(),
		});
	};
}

/** The original buttons own selection, disabled state and the tool's change handler. */
function createField(group: HTMLElement, menu: ContextMenu) {
	const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('.mircad-seg-btn'));
	const selected = () => buttons.find(btn => btn.getAttribute('aria-pressed') === 'true') ?? buttons[0];
	const label = group.getAttribute('aria-label') ?? '';
	const field = document.createElement('button');
	field.type = 'button';
	field.className = 'mircad-field mircad-icon-field';
	const value = document.createElement('span');
	const sync = () => {
		const active = selected();
		field.value = optionId(active);
		const name = optionName(active);
		if (value.textContent !== name) {
			value.textContent = name;
			field.replaceChildren(active.querySelector('.mircad-icon')!.cloneNode(true), value);
			field.setAttribute('aria-label', `${label}: ${name}`);
		}
		if (field.title !== active.title) field.title = active.title;
		const disabled = buttons.every(btn => btn.disabled);
		if (field.disabled !== disabled) field.disabled = disabled;
	};
	sync();
	const changes = new MutationObserver(sync);
	changes.observe(group, { subtree: true, attributeFilter: ['aria-pressed', 'disabled', 'title'] });
	bindIconMenu(field, menu, label, () => buttons.map(btn => ({
		kind: 'action',
		id: optionId(btn),
		label: optionName(btn),
		title: btn.title,
		icon: btn.querySelector('.mircad-icon')!.innerHTML,
		blocked: btn.disabled && btn.title,
		onSelect: () => {
			field.focus({ preventScroll: true });
			btn.click();
		},
	})));
	group.after(field);
	return () => {
		if (field.getAttribute('aria-expanded') === 'true') menu.close();
		changes.disconnect();
		field.remove();
	};
}

export function installInspectorIconFields(root: HTMLElement, menu: ContextMenu): void {
	const groups = root.querySelectorAll<HTMLElement>('.inspector-param-row > .mircad-segmented-icons');
	for (const group of Array.from(groups)) {
		const row = group.parentElement!;
		let removeField: (() => void) | undefined;
		const resize = new ResizeObserver(() => {
			if (!row.clientWidth) return;
			// Measure the full group beside its label, including the row gap.
			group.hidden = false;
			const overflow = group.getBoundingClientRect().right > row.getBoundingClientRect().right;
			group.hidden = overflow;
			if (overflow) {
				removeField ??= createField(group, menu);
			} else if (removeField) {
				removeField();
				removeField = undefined;
			}
		});
		resize.observe(row);
	}
	const patchSides = root.querySelector<HTMLElement>('#patch-side-list');
	if (patchSides) installContinuityFields(patchSides, menu);
}

/** Patch rebuilds the rows when a side changes. Only G1 and G2 need space for a weight. */
function installContinuityFields(list: HTMLElement, menu: ContextMenu): void {
	const fields = new Map<HTMLElement, () => void>();
	const fit = () => {
		if (!list.clientWidth) return;
		for (const group of Array.from(list.querySelectorAll<HTMLElement>('.mircad-segmented-icons'))) {
			const row = group.parentElement!;
			const field = row.querySelector<HTMLButtonElement>('.mircad-icon-field');
			const focused = group.contains(document.activeElement) || document.activeElement === field;
			if (field) field.hidden = true;
			group.hidden = false;
			const overflow = row.querySelector<HTMLElement>('.mircad-ordered-label')!.clientWidth < 32;
			group.hidden = overflow;
			if (field) field.hidden = false;
			if (overflow && !field) {
				fields.set(group, createField(group, menu));
			} else if (!overflow && field) {
				fields.get(group)?.();
				fields.delete(group);
			}
			if (focused) row.querySelector<HTMLButtonElement>(overflow ? '.mircad-icon-field' : '.mircad-seg-btn.active')?.focus();
		}
	};
	new ResizeObserver(fit).observe(list);
	new MutationObserver(() => {
		for (const remove of fields.values()) remove();
		fields.clear();
		fit();
	}).observe(list, { childList: true });
}
