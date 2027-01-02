import { setBlocked, waitFor } from './blocked';
import type { ConfirmDialog } from './confirmDialog';
import type { ContextMenu, ContextMenuEntry } from './contextMenu';
import type { DocumentController } from './documentController';
import { mircadIcons } from './icons';
import { confirmPartDeletion, partDeletionBlocked } from './partDeletion';

/** An entry of the workspace selector. Model, Surface and Sheet Metal show the same part with other tools. */
export type WorkspaceChoice = 'model' | 'surface' | 'sheet' | 'assembly' | 'manufacture';

const workspaces = {
	model: { label: 'Model', icon: 'box' },
	surface: { label: 'Surface', icon: 'surface' },
	sheet: { label: 'Sheet Metal', icon: 'flange' },
	assembly: { label: 'Assembly', icon: 'assembly' },
	manufacture: { label: 'Manufacture', icon: 'camMachine' },
} as const satisfies Record<WorkspaceChoice, { label: string; icon: keyof typeof mircadIcons }>;

export interface PartsHeaderElements {
	mode: HTMLButtonElement;
	picker: HTMLButtonElement;
	name: HTMLElement;
	rename: HTMLInputElement;
}

export interface PartsHeaderWorkspace {
	documents: Pick<DocumentController, 'parts' | 'activePartId' | 'activePartName' | 'activatePart' | 'createPart' | 'renamePart' | 'duplicatePart' | 'deletePart' | 'usage' | 'setupUsage'>;
	menu: Pick<ContextMenu, 'open' | 'close'>;
	confirmDialog: Pick<ConfirmDialog, 'ask'>;
	/** Whether parts can change now: the editor is ready, no document is opening and the model shows. */
	available(): boolean;
	mode(): WorkspaceChoice;
	setMode(mode: WorkspaceChoice): void;
	show(message: string, error?: boolean): void;
}

/** The workspace and part selectors in the header. */
export class PartsHeaderController {
	private renaming = false;

	constructor(private readonly elements: PartsHeaderElements, private readonly workspace: PartsHeaderWorkspace) {
		elements.mode.onclick = () => this.openModeMenu();
		elements.picker.onclick = () => this.openPartMenu();
		elements.picker.ondblclick = event => {
			event.preventDefault();
			this.startRename();
		};
		elements.rename.addEventListener('keydown', event => {
			if (event.key === 'Enter' || event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.finishRename(event.key === 'Enter', true);
			}
		});
		elements.rename.addEventListener('blur', () => this.finishRename(true, false));
	}

	refresh(): void {
		const available = this.workspace.available();
		const blocked = available ? undefined : waitFor.document;
		const name = this.workspace.documents.activePartName;
		setBlocked(this.elements.mode, blocked, 'Workspace');
		setBlocked(this.elements.picker, blocked, `Part: ${name}`);
		const { label, icon } = workspaces[this.workspace.mode()];
		const symbol = this.elements.mode.querySelector<HTMLElement>('.mircad-header-select-icon')!;
		if (symbol.dataset.icon !== icon) {
			symbol.dataset.icon = icon;
			symbol.innerHTML = mircadIcons[icon];
		}
		this.elements.mode.querySelector('.mircad-header-select-label')!.textContent = label;
		this.elements.mode.setAttribute('aria-label', `Workspace: ${label}`);
		this.elements.name.textContent = name;
		this.elements.picker.setAttribute('aria-label', `Part: ${name}`);
		if (!available && this.renaming) this.finishRename(false, false);
	}

	private menuPosition(anchor: HTMLElement): { x: number; y: number } {
		const bounds = anchor.getBoundingClientRect();
		return { x: bounds.left, y: bounds.bottom + 4 };
	}

	private openModeMenu(): void {
		if (!this.workspace.available()) return;
		this.workspace.menu.open({
			...this.menuPosition(this.elements.mode),
			anchorEl: this.elements.mode,
			label: 'Workspace',
			focusFirst: true,
			selectedId: this.workspace.mode(),
			items: (Object.keys(workspaces) as WorkspaceChoice[]).map(mode => ({
				kind: 'action' as const,
				id: mode,
				label: workspaces[mode].label,
				icon: mircadIcons[workspaces[mode].icon],
				onSelect: () => { if (this.workspace.mode() !== mode) this.workspace.setMode(mode); },
			})),
		});
	}

	private openPartMenu(): void {
		if (!this.workspace.available()) return;
		const { documents } = this.workspace;
		const active = documents.activePartId;
		const blocked = partDeletionBlocked(documents);
		const items: ContextMenuEntry[] = documents.parts.map(part => ({
			kind: 'action',
			id: `part-${part.id}`,
			label: part.name,
			icon: part.id === active ? mircadIcons.check : '',
			onSelect: () => { if (part.id !== active) documents.activatePart(part.id); },
		}));
		items.push(
			{ kind: 'separator' },
			{ kind: 'action', id: 'new-part', label: 'New Part', icon: mircadIcons.newPart, onSelect: () => this.newPart() },
			{ kind: 'action', id: 'rename-part', label: 'Rename Part', icon: mircadIcons.rename, onSelect: () => this.startRename() },
			{ kind: 'action', id: 'duplicate-part', label: 'Duplicate Part', icon: mircadIcons.duplicate, onSelect: () => this.duplicatePart() },
			{ kind: 'separator' },
			{
				kind: 'action', id: 'delete-part', label: 'Delete Part', icon: mircadIcons.remove, tone: 'danger',
				blocked,
				onSelect: () => void this.deletePart(),
			},
		);
		this.workspace.menu.open({
			...this.menuPosition(this.elements.picker),
			anchorEl: this.elements.picker,
			label: 'Parts',
			focusFirst: true,
			items,
		});
	}

	private newPart(): void {
		const id = this.workspace.documents.createPart();
		if (id !== undefined) this.workspace.documents.activatePart(id);
	}

	private duplicatePart(): void {
		const { documents } = this.workspace;
		const id = documents.duplicatePart(documents.activePartId);
		const copy = documents.parts.find(part => part.id === id);
		if (copy) this.workspace.show(`Created ${copy.name}.`);
	}

	private async deletePart(): Promise<void> {
		const { documents } = this.workspace;
		const id = documents.activePartId;
		if (!await confirmPartDeletion(this.workspace.confirmDialog, documents, id)) return;
		if (documents.activePartId !== id || !this.workspace.available()) return;
		documents.deletePart(id);
	}

	startRename(): void {
		if (this.renaming || !this.workspace.available()) return;
		this.workspace.menu.close(false);
		const { picker, rename } = this.elements;
		this.renaming = true;
		rename.value = this.workspace.documents.activePartName;
		picker.hidden = true;
		rename.hidden = false;
		rename.focus();
		rename.select();
	}

	finishRename(commit: boolean, restoreFocus: boolean): void {
		if (!this.renaming) return;
		this.renaming = false;
		const { picker, rename } = this.elements;
		const value = rename.value.trim();
		rename.hidden = true;
		picker.hidden = false;
		if (commit && value) this.workspace.documents.renamePart(this.workspace.documents.activePartId, value);
		this.refresh();
		if (restoreFocus) picker.focus();
	}
}
