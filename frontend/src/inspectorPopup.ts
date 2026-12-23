import type { Point3 } from './modelProtocol';
import { createToolPopup } from './toolPopup';
import type { WorkspaceBindings } from './workspaceBindings';

type Tool = WorkspaceBindings['tool'];
export type PopupTool = 'extrude' | 'revolve' | 'surfaceExtrude' | 'surfaceRevolve' | 'fillet' | 'chamfer' | 'pull' | 'draft' | 'shell' | 'move' | 'scale' | 'align'
	| 'pattern' | 'circularPattern' | 'pathPattern';
export type InspectorPopup = ReturnType<typeof createInspectorPopup>;

export function createInspectorPopup(tool: () => Tool, parameters: () => ReadonlyMap<string, number>) {
	let panel: HTMLFormElement | undefined;
	let scheduled = false;
	let pending: AbortController | undefined;

	function confirm(): void {
		const ok = panel?.querySelector<HTMLButtonElement>('button[type="submit"]');
		if (!ok || !panel) return;
		if (!ok.disabled) return ok.click();

		// A preview can still be rebuilding when Enter follows the last digit.
		// Only accept that preview while the user stays in this field.
		pending?.abort();
		const controller = new AbortController();
		pending = controller;
		const observer = new MutationObserver(() => {
			if (!ok.disabled && panel && !panel.hidden && panel.contains(ok)) {
				controller.abort();
				ok.click();
			}
		});
		observer.observe(ok, { attributes: true, attributeFilter: ['disabled'] });
		controller.signal.addEventListener('abort', () => {
			observer.disconnect();
			pending = undefined;
		});
		for (const event of ['input', 'pointerdown', 'focusout', 'keydown']) {
			document.addEventListener(event, () => controller.abort(), { capture: true, signal: controller.signal });
		}
	}

	const popup = createToolPopup(parameters, confirm, () => panel?.querySelector<HTMLButtonElement>('[data-tool-cancel]')?.click());

	// Controllers update visibility, inputs and gizmos in several passes per interaction.
	// Read the final state once, without reopening the editor between passes.
	function schedule(host: HTMLElement, origins: Partial<Record<Tool, Point3>>, project: (point: Point3) => { x: number; y: number } | undefined): void {
		if (scheduled || (!panel && !origins[tool()])) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			const origin = origins[tool()];
			const form = origin ? host.ownerDocument.querySelector<HTMLFormElement>('form.inspector-card:not(.assembly-only):not([hidden])') : null;
			const position = origin && project(origin);
			if (!origin || !form) {
				pending?.abort();
				panel = undefined;
				host.classList.remove('has-gizmo-popup');
				popup.hide();
				return;
			}
			panel = form;
			const fields = Array.from(form.querySelectorAll<HTMLInputElement>('input.inspector-dim-input'))
				.filter(field => !field.disabled && !field.closest('[hidden]:not(.inspector-inline-editor)'))
				.map(field => ({
					id: field.id,
					label: field.labels?.[0]?.textContent?.trim() || field.id,
					unit: field.nextElementSibling?.textContent?.trim() ?? '',
				}));
			host.classList.toggle('has-gizmo-popup', Boolean(position && fields.length));
			if (!fields.length) {
				pending?.abort();
				popup.hide();
				return;
			}
			popup.sync(fields);
			popup.place(host, position);
		});
	}

	return { schedule };
}
