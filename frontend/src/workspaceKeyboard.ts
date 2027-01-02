import type { WorkspaceMode } from './assembly';
import type { HistoryDirection } from './projectHistory';
import { toolButtonReason } from './toolAvailability';
import type { WorkspaceBindings } from './workspaceBindings';

type Tool = WorkspaceBindings['tool'];
type ToolActions<T> = Partial<Record<Tool, T>>;

function toolButton(mode: WorkspaceMode, key: 'Enter' | 'Escape'): HTMLButtonElement | null {
	const scope = mode === 'model' ? ':not(.assembly-only, .manufacture-only)' : `.${mode}-only`;
	const action = key === 'Escape' ? 'button[data-tool-cancel]' : '.mircad-inspector-actions > button.primary';
	return document.querySelector<HTMLButtonElement>(`.inspector-card${scope}:not([hidden]) ${action}`);
}

export function cancelModelTool(): boolean {
	const cancel = toolButton('model', 'Escape');
	if (!cancel) return false;
	cancel.click();
	return true;
}

/** The field of an inspector that has the focus, and what it had when it got it. */
let entry: { field: HTMLInputElement; value: string } | undefined;

function typedField(target: EventTarget | null): HTMLInputElement | undefined {
	return target instanceof HTMLInputElement && (target.type === 'text' || target.type === 'number') && target.closest('.inspector-card')
		? target : undefined;
}

/** Remembers what fields have before they are typed in, for Escape. */
export function trackFieldEntries(root: EventTarget): void {
	// In the capture phase, as these events do not leave the body.
	root.addEventListener('focusin', event => {
		const field = typedField(event.target);
		entry = field && { field, value: field.value };
	}, true);
}

function endFieldEntry(field: HTMLInputElement, restore: boolean): void {
	if (restore && entry?.field === field && (field.value !== entry.value || field.validity.badInput)) {
		field.value = entry.value;
		for (const type of ['input', 'change']) field.dispatchEvent(new Event(type, { bubbles: true }));
	}
	field.blur();
}

// Use the same buttons as the inspector. In a field these keys first end the typing, as feature value controls
// and popups do for theirs, and only the next one is for a button.
export function handleToolKey(event: KeyboardEvent, mode: WorkspaceMode): boolean {
	if (event.key !== 'Enter' && event.key !== 'Escape') return false;
	if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
	const field = typedField(event.target);
	if (field) {
		event.preventDefault();
		endFieldEntry(field, event.key === 'Escape');
		return true;
	}
	const button = toolButton(mode, event.key);
	if (!button) return false;
	const target = event.target;
	if (target instanceof Element && target.closest('input, select, textarea, [contenteditable]')
		&& !button.closest('.inspector-card')?.contains(target)) return false;

	event.preventDefault();
	if (!event.repeat && !button.disabled) button.click();
	return true;
}

type DocumentCommand = 'new' | 'open' | 'import' | 'save' | 'saveAs' | 'export' | 'parameters';

export function documentShortcut(event: KeyboardEvent): DocumentCommand | undefined {
	if (event.altKey || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
	if (event.shiftKey) return event.code === 'KeyS' ? 'saveAs' : undefined;
	switch (event.code) {
		case 'KeyN': return 'new';
		case 'KeyO': return 'open';
		case 'KeyI': return 'import';
		case 'KeyS': return 'save';
		case 'KeyE': return 'export';
		case 'KeyP': return 'parameters';
	}
}

export type ViewToggle = 'grid' | 'navigationCube' | 'projection';

/** The View setting that a key with Shift switches. Shift+G is the same in the sketcher. */
export function viewShortcut(event: KeyboardEvent): ViewToggle | undefined {
	if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
	switch (event.code) {
		case 'KeyG': return 'grid';
		case 'KeyN': return 'navigationCube';
		case 'KeyP': return 'projection';
	}
}

const inField = (event: KeyboardEvent) => event.target instanceof Element
	&& Boolean(event.target.closest('input, select, textarea, [contenteditable]'));

interface KeyboardActions {
	documentCommands: Record<DocumentCommand, () => void>;
	documentBlocked(): boolean;
	viewToggles: Record<ViewToggle, () => void>;
	/** Whether a dialog, a menu or the sketcher has the keyboard, in Model and Assembly alike. */
	viewBlocked(): boolean;
	tool(): Tool;
	/** Shows why a shortcut did nothing. */
	showHint(message: string): void;
	blocked(): boolean;
	opening(): boolean;
	modeShortcuts: ToolActions<(index: number) => boolean>;
	restoreHistory(direction: HistoryDirection): void;
	rename(): void;
	treeKeydown(event: KeyboardEvent): boolean;
	fit(): void;
	/** H: hides or shows the selection; false when nothing selected can be hidden. */
	toggleHidden(): boolean;
	resetSelection(): void;
	/** The tool buttons that keys press now. */
	shortcuts(): ReadonlyMap<string, HTMLButtonElement>;
}

export function bindWorkspaceKeyboard(actions: KeyboardActions): void {
	window.addEventListener('keydown', event => {
		if (event.defaultPrevented) return;
		const command = documentShortcut(event);
		if (command) {
			event.preventDefault();
			if (!event.repeat && !actions.documentBlocked()) actions.documentCommands[command]();
			return;
		}
		const toggle = viewShortcut(event);
		if (toggle && !inField(event)) {
			if (actions.viewBlocked()) return;
			event.preventDefault();
			if (!event.repeat) actions.viewToggles[toggle]();
			return;
		}
		if (actions.blocked() || handleToolKey(event, 'model')) return;
		if (event.altKey) {
			if (!actions.opening() && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
				const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
				if (digit && actions.modeShortcuts[actions.tool()]?.(Number(digit[1]) - 1)) event.preventDefault();
			}
			return;
		}
		if (inField(event)) return;
		if (event.ctrlKey || event.metaKey) {
			if (event.code === 'KeyZ' || (event.ctrlKey && event.code === 'KeyY')) {
				event.preventDefault();
				actions.restoreHistory(event.shiftKey || event.code === 'KeyY' ? 'redo' : 'undo');
			}
			return;
		}
		if (event.key === 'F2' && !event.shiftKey) {
			event.preventDefault();
			actions.rename();
			return;
		}
		// Shift with the arrow keys, Home and End extends the browser selection.
		const extendsTree = /^(ArrowUp|ArrowDown|Home|End)$/.test(event.key);
		if ((!event.shiftKey || event.key === 'F10' || extendsTree) && actions.treeKeydown(event)) return;
		if (!event.shiftKey && !event.isComposing && !event.repeat) {
			if (event.code === 'KeyH' && actions.toggleHidden()) {
				event.preventDefault();
				return;
			}
			const shortcut = actions.shortcuts().get(event.code);
			if (shortcut && !shortcut.disabled) {
				event.preventDefault();
				shortcut.click();
				return;
			}
			const reason = shortcut && toolButtonReason(shortcut);
			if (reason) {
				event.preventDefault();
				actions.showHint(reason);
				return;
			}
		}
		if (event.code === 'KeyZ') actions.fit();
		if (event.key === 'Escape' && !event.repeat && !event.isComposing && !actions.opening()) actions.resetSelection();
	});
}
