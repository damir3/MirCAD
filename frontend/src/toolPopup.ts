import { createDimensionPopup } from './sketcherPopup.js';
import { input } from './dom';

export interface PopupField { id: string; label: string; unit: string }

export function createToolPopup(parameters: () => ReadonlyMap<string, number>, commit: () => void, cancel: () => void) {
	let popup: ReturnType<typeof createDimensionPopup<string>> | undefined;
	let layout = '';

	function hide(): void {
		popup?.hide();
		popup?.container.remove();
		popup = undefined;
	}

	function sync(fields: readonly PopupField[]): void {
		const next = JSON.stringify(fields);
		if (!popup || layout !== next) {
			hide();
			layout = next;
			const editor = createDimensionPopup(fields, parameters);
			editor.onCancel = cancel;
			editor.onCommit = commit;
			editor.onChange = id => {
				const field = input(id);
				field.value = editor.getInputElement(id).value;
				field.dispatchEvent(new Event('input', { bubbles: true }));
			};
			popup = editor;
		}
		for (const { id } of fields) {
			const value = input(id).value;
			if (popup.getInputElement(id).value !== value) popup.setValue(id, value);
		}
		if (!popup.isOpen()) popup.show();
	}

	// The gizmo projects into the viewport, while ToolPopup uses fixed window coordinates.
	function place(host: HTMLElement, origin: { x: number; y: number } | undefined): void {
		if (!popup) return;
		const element = popup.container;
		element.style.visibility = origin ? '' : 'hidden';
		if (!origin) return;
		const rect = host.getBoundingClientRect();
		const gap = 150, margin = 12;
		element.style.maxHeight = Math.max(0, rect.height - 2 * margin) + 'px';
		element.style.overflowY = 'auto';
		const width = element.offsetWidth, height = element.offsetHeight;
		const right = origin.x + gap;
		const left = right + width + margin <= rect.width ? right : origin.x - gap - width;
		element.style.left = Math.round(rect.left + Math.max(margin, Math.min(left, rect.width - width - margin))) + 'px';
		element.style.top = Math.round(rect.top + Math.max(margin, Math.min(origin.y - height / 2, rect.height - height - margin))) + 'px';
	}

	return { sync, place, hide, isOpen: () => Boolean(popup) };
}
