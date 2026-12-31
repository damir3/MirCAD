import { createDimensionPopup } from './sketcherPopup.js';
import { input } from './dom';
import { makePopupDraggable, type PopupPlace } from './popupDrag';
import { createPopupValue } from './popupValue';

export interface PopupField { id: string; label: string; unit: string }

export function createToolPopup(parameters: () => ReadonlyMap<string, number>, commit: () => void, cancel: () => void) {
	let popup: ReturnType<typeof createDimensionPopup<string>> | undefined;
	let values: ReturnType<typeof createPopupValue>[] = [];
	let layout = '';
	let placed: { host: HTMLElement; origin: { x: number; y: number } | undefined; hostWidth: number; atRight: boolean } | undefined;
	/** Where the user dragged the popup to, from the corner of the viewport. It no longer follows the gizmo then. */
	let moved: PopupPlace | undefined;
	let resized: ResizeObserver | undefined;
	/** The viewport whose gizmo leaves its values to the popup, unless the pointer is on it. */
	let marked: HTMLElement | undefined;

	function mark(host: HTMLElement | undefined): void {
		if (marked !== host) marked?.classList.remove('has-gizmo-popup');
		marked = host;
		marked?.classList.add('has-gizmo-popup');
	}

	function close(): void {
		resized?.disconnect();
		popup?.hide();
		popup?.container.remove();
		popup = undefined;
	}

	/** `returning` keeps the place that the user gave the popup, for when it is only out of sight for a while. */
	function hide(returning = false): void {
		close();
		placed = undefined;
		if (!returning) moved = undefined;
		mark(undefined);
	}

	function sync(fields: readonly PopupField[]): void {
		const next = JSON.stringify(fields);
		if (!popup || layout !== next) {
			close();
			layout = next;
			const editor = createDimensionPopup(fields, parameters);
			editor.container.classList.add('mircad-tool-popup');
			// The first Enter or Escape after typing ends the typing. The next one is for the tool.
			editor.onCancel = () => { if (!values.some(value => value.revert())) cancel(); };
			editor.onCommit = () => { if (!values.some(value => value.accept())) commit(); };
			editor.onChange = id => {
				const field = input(id);
				field.value = editor.getInputElement(id).value;
				field.dispatchEvent(new Event('input', { bubbles: true }));
			};
			makePopupDraggable(editor.container, ({ left, top }) => {
				if (!placed) return;
				const rect = placed.host.getBoundingClientRect();
				moved = { left: left - rect.left, top: top - rect.top };
				place(placed.host, placed.origin);
			});
			popup = editor;
			resized = new ResizeObserver(() => placed && place(placed.host, placed.origin));
			resized.observe(editor.container);
			values = fields.map(({ id }) => {
				const field = editor.getInputElement(id);
				return createPopupValue(field, field.closest<HTMLElement>('.tool-popup-row')!, input(id), parameters);
			});
		}
		for (const [index, { id }] of fields.entries()) {
			const value = input(id).value;
			if (popup.getInputElement(id).value === value) continue;
			popup.setValue(id, value);
			values[index].replaced();
		}
		if (popup.isOpen()) {
			for (const value of values) value.render();
		} else {
			// The popup takes the focus as it opens, which starts no edit yet.
			popup.show();
			for (const value of values) value.rest();
		}
	}

	// The gizmo projects into the viewport, while ToolPopup uses fixed window coordinates.
	function place(host: HTMLElement, origin: { x: number; y: number } | undefined): void {
		if (!popup) return;
		const element = popup.container;
		element.style.visibility = origin ? '' : 'hidden';
		mark(origin && host);
		if (!origin) {
			placed = undefined;
			return;
		}
		const rect = host.getBoundingClientRect();
		const gap = 150, margin = 12;
		element.style.maxHeight = Math.max(0, rect.height - 2 * margin) + 'px';
		const width = element.offsetWidth, height = element.offsetHeight;
		// What a field works out to hangs out of a popup that need not scroll.
		element.style.overflowY = height < rect.height - 2 * margin ? 'visible' : 'auto';
		const right = origin.x + gap, left = origin.x - gap - width;
		const fitsRight = right + width + margin <= rect.width, fitsLeft = left >= margin;
		// The popup stays on its side as its fields get wider, and as the gizmo moves with a value,
		// until there is room only on the other one.
		const last = placed?.host === host && placed.hostWidth === rect.width ? placed : undefined;
		const same = last?.origin && Math.hypot(last.origin.x - origin.x, last.origin.y - origin.y) < 1;
		const atRight = last && (same || fitsRight === fitsLeft || (last.atRight ? fitsRight : fitsLeft)) ? last.atRight
			// Where neither side has room for it, the wider one keeps more of the gizmo in sight.
			: fitsRight || (!fitsLeft && origin.x <= rect.width / 2 + 1);
		placed = { host, origin: same ? last!.origin : { x: origin.x, y: origin.y }, hostWidth: rect.width, atRight };
		if (moved) {
			// It may be put over the panels too, to clear the whole view, but stays in the window.
			const within = (value: number, size: number, room: number) => Math.round(Math.max(margin, Math.min(value, room - size - margin))) + 'px';
			element.style.left = within(rect.left + moved.left, width, window.innerWidth);
			element.style.top = within(rect.top + moved.top, height, window.innerHeight);
			return;
		}
		element.style.left = Math.round(rect.left + Math.max(margin, Math.min(atRight ? right : left, rect.width - width - margin))) + 'px';
		element.style.top = Math.round(rect.top + Math.max(margin, Math.min(origin.y - height / 2, rect.height - height - margin))) + 'px';
	}

	return { sync, place, hide, isOpen: () => Boolean(popup) };
}
