import { setBlocked } from './blocked';

export interface OrderedItem {
	label: string;
	/** Its number, unless it is its place in the list. */
	number?: number;
	/** Controls between the name of the item and its buttons. */
	controls?: readonly HTMLElement[];
	/** The pointer is over the item, or has left it. */
	onHover?: (over: boolean) => void;
	/** A click on the item's name. */
	onSelect?: () => void;
	selected?: boolean;
}

export interface OrderedListActions {
	/** What an item is, as in "Move profile up". */
	noun: string;
	/** Without it the items keep their places. */
	move?: (from: number, to: number) => void;
	remove: (index: number) => void;
}

function action(text: string, title: string, label: string, run: () => void, blocked?: string): HTMLButtonElement {
	const control = document.createElement('button');
	control.type = 'button';
	control.className = 'mircad-ordered-btn';
	control.textContent = text;
	setBlocked(control, blocked, title);
	control.setAttribute('aria-label', label);
	control.onclick = run;
	return control;
}

/** Shows numbered items that are dragged or moved by buttons into another order, and removed. */
export function renderOrderedList(list: HTMLOListElement, items: readonly OrderedItem[], { noun, move, remove }: OrderedListActions): void {
	list.hidden = items.length === 0;
	let dragged: number | undefined;
	list.replaceChildren(...items.map(({ label: text, number, controls = [], onHover, onSelect, selected = false }, index) => {
		const row = document.createElement('li');
		row.className = 'mircad-ordered-item';
		row.classList.toggle('is-selected', selected);
		if (move) {
			row.draggable = items.length > 1;
			row.addEventListener('dragstart', event => {
				dragged = index;
				row.classList.add('is-dragging');
				event.dataTransfer?.setData('text/plain', String(index));
				if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
			});
			row.addEventListener('dragend', () => {
				dragged = undefined;
				row.classList.remove('is-dragging');
				for (const child of Array.from(list.children)) child.classList.remove('is-drop-target');
			});
			row.addEventListener('dragover', event => {
				if (dragged === undefined || dragged === index) return;
				event.preventDefault();
				if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
				row.classList.add('is-drop-target');
			});
			row.addEventListener('dragleave', () => row.classList.remove('is-drop-target'));
			row.addEventListener('drop', event => {
				event.preventDefault();
				row.classList.remove('is-drop-target');
				const from = dragged;
				dragged = undefined;
				if (from !== undefined && from !== index) move(from, index);
			});
		} else row.classList.add('is-fixed');
		if (onHover) {
			row.addEventListener('pointerenter', () => onHover(true));
			row.addEventListener('pointerleave', () => onHover(false));
		}

		const badge = document.createElement('span');
		badge.className = 'mircad-ordered-index';
		badge.textContent = String(number ?? index + 1);

		const label = document.createElement(onSelect ? 'button' : 'span');
		if (onSelect) {
			label.setAttribute('type', 'button');
			label.setAttribute('aria-pressed', String(selected));
			label.onclick = onSelect;
		}
		label.className = 'mircad-ordered-label';
		label.textContent = text;
		label.title = text;

		const actions = document.createElement('span');
		actions.className = 'mircad-ordered-actions';
		if (move) {
			const up = action('↑', `Move ${noun} up`, `Move ${text} up`, () => move(index, index - 1),
				index === 0 ? 'It is already the first.' : undefined);
			const down = action('↓', `Move ${noun} down`, `Move ${text} down`, () => move(index, index + 1),
				index === items.length - 1 ? 'It is already the last.' : undefined);
			actions.append(up, down);
		}
		actions.append(action('×', `Remove ${noun}`, `Remove ${text}`, () => remove(index)));
		row.append(badge, label, ...controls, actions);
		return row;
	}));
}
