import type { Point3 } from './modelProtocol';
import { createToolPopup } from './toolPopup';
import type { WorkspaceBindings } from './workspaceBindings';

type Tool = WorkspaceBindings['tool'];
export type PopupTool = 'extrude' | 'revolve' | 'surfaceExtrude' | 'contourFlange' | 'flange' | 'hem' | 'bend' | 'surfaceRevolve' | 'fillet' | 'chamfer' | 'pull' | 'draft' | 'shell' | 'move' | 'scale' | 'align'
	| 'pattern' | 'circularPattern' | 'pathPattern';
export type InspectorPopup = ReturnType<typeof createInspectorPopup>;

export function createInspectorPopup(tool: () => Tool, parameters: () => ReadonlyMap<string, number>) {
	let panel: HTMLFormElement | undefined;
	/** The tool that the popup was last open for. */
	let served: Tool | undefined;
	/** Where its gizmo was last. */
	let anchor: Point3 | undefined;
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
		if (scheduled || (!panel && !origins[tool()] && served === undefined)) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			const form = host.ownerDocument.querySelector<HTMLFormElement>('form.inspector-card:not(.assembly-only, .manufacture-only, [hidden])');
			// A tool has no gizmo for a value that is wrong, but the popup is where it gets corrected.
			const wrong = panel && panel === form && tool() === served && form.querySelector('input.inspector-dim-input[aria-invalid="true"]');
			const origin = origins[tool()] ?? (wrong ? anchor : undefined);
			const position = origin && project(origin);
			if (!origin || !form) {
				pending?.abort();
				panel = undefined;
				// Its gizmo goes away also while nothing is selected.
				const returning = tool() === served;
				popup.hide(returning);
				if (!returning) served = undefined;
				return;
			}
			panel = form;
			if (served !== tool()) popup.hide();
			served = tool();
			anchor = origin;
			const fields = Array.from(form.querySelectorAll<HTMLInputElement>('input.inspector-dim-input'))
				.filter(field => !field.disabled && field.dataset.popup !== 'off' && !field.closest('[hidden]:not(.inspector-inline-editor)'))
				.map(field => ({
					id: field.id,
					label: field.labels?.[0]?.textContent?.trim() || field.id,
					unit: field.nextElementSibling?.textContent?.trim() ?? '',
				}));
			if (!fields.length) {
				pending?.abort();
				popup.hide(true);
				return;
			}
			popup.sync(fields);
			popup.place(host, position);
		});
	}

	return { schedule };
}
