/** How far the pointer goes before a press on the popup is a drag, and no click on a label. */
const threshold = 4;

export interface PopupPlace { left: number; top: number }

/** Lets a popup be dragged by whatever in it is not a field or a button. `moveTo` gets the place of its corner in the window. */
export function makePopupDraggable(popup: HTMLElement, moveTo: (place: PopupPlace) => void): void {
	let press: { pointer: number; x: number; y: number; left: number; top: number; dragging: boolean; listening: AbortController } | undefined;
	let dragged = false;

	const isHandle = (event: MouseEvent) => {
		if ((event.target as Element).closest('input, button, select')) return false;
		// The scroll bar of a popup that is higher than the viewport is a part of it too.
		return event.clientX < popup.getBoundingClientRect().left + popup.clientLeft + popup.clientWidth;
	};

	function end(): void {
		press?.listening.abort();
		popup.classList.remove('mircad-popup-dragging');
		popup.classList.remove('mircad-popup-pressed');
		press = undefined;
	}

	function move(event: PointerEvent): void {
		if (!press || event.pointerId !== press.pointer) return;
		// The button was let go out of the window, or other fields have come in a new popup.
		if (!(event.buttons & 1) || !popup.isConnected) return end();
		const x = event.clientX - press.x, y = event.clientY - press.y;
		if (!press.dragging) {
			if (Math.hypot(x, y) < threshold) return;
			press.dragging = dragged = true;
			popup.setPointerCapture(event.pointerId);
			popup.classList.add('mircad-popup-dragging');
		}
		moveTo({ left: press.left + x, top: press.top + y });
	}

	popup.addEventListener('pointerdown', event => {
		end();
		dragged = false;
		if (event.button !== 0 || !event.isPrimary || !isHandle(event)) return;
		const { left, top } = popup.getBoundingClientRect();
		press = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left, top, dragging: false, listening: new AbortController() };
		popup.classList.add('mircad-popup-pressed');
		// A quick pointer is off the popup by its first move.
		const { signal } = press.listening;
		popup.ownerDocument.addEventListener('pointermove', move, { signal });
		for (const type of ['pointerup', 'pointercancel'] as const) {
			popup.ownerDocument.addEventListener(type, event => { if (event.pointerId === press?.pointer) end(); }, { signal });
		}
	});
	// The field being edited keeps the focus.
	popup.addEventListener('mousedown', event => { if (isHandle(event)) event.preventDefault(); });
	// A drag by a label must not go on to its field.
	popup.addEventListener('click', event => {
		if (!dragged) return;
		dragged = false;
		event.preventDefault();
		event.stopPropagation();
	}, { capture: true });
}
