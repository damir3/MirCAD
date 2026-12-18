import type { ContextMenuEntry } from './contextMenu';
import { mircadIcons } from './icons';
import type { ProjectItem } from './project';

/** What the context menu of several browser items needs from the workspace. */
export interface SelectionMenuHost {
	/** Whether the item is hidden by its own eye, or undefined when it has none. */
	hidden(item: ProjectItem): boolean | undefined;
	setHidden(items: readonly ProjectItem[], hidden: boolean): void;
	canCopyBodies(ids: readonly number[]): boolean;
	copyBodiesToNewParts(ids: readonly number[], move: boolean): void;
	deleteItems(items: readonly ProjectItem[]): void;
}

const plurals: Record<ProjectItem['kind'], string> = {
	body: 'Bodies',
	sketch: 'Sketches',
	construction: 'Construction Items',
	section: 'Sections',
	feature: 'Features',
};

/** “3 Bodies” when every item is of one kind, “3 Items” otherwise. */
export function selectionNoun(items: readonly ProjectItem[]): string {
	const kinds = new Set(items.map(item => item.kind));
	return `${items.length} ${kinds.size === 1 ? plurals[items[0].kind] : 'Items'}`;
}

/**
 * The browser's context menu for a selection of several items. Each action works on all of them;
 * an action that cannot (Edit and Rename take one item, and only bodies go to new parts) is shown
 * disabled with the reason.
 */
export function selectionMenu(
	items: readonly ProjectItem[],
	host: SelectionMenuHost,
	/**
	 * `group` offers to group the items; `ungroup` makes this the menu of a group, which it
	 * dissolves, and `rename` renames that group.
	 */
	options: { group?: () => void; ungroup?: () => void; rename?: () => void } = {},
): ContextMenuEntry[] {
	const noun = selectionNoun(items);
	const states = items.map(item => host.hidden(item)).filter((state): state is boolean => state !== undefined);
	const bodies = items.every(item => item.kind === 'body') ? items.map(item => item.id) : undefined;
	const canCopy = bodies !== undefined && host.canCopyBodies(bodies);
	const copyTitle = !bodies ? 'Only bodies can go to new parts: select bodies alone'
		: canCopy ? undefined : 'Available once the part is built and no operation is being edited';
	const one = 'Works on one item: select it alone';
	const grouping: ContextMenuEntry[] = options.ungroup
		? [
			...(options.rename ? [{
				kind: 'action', id: 'rename', label: 'Rename', icon: mircadIcons.rename, shortcut: 'F2', onSelect: options.rename,
			} satisfies ContextMenuEntry] : []),
			{ kind: 'action', id: 'ungroup', label: 'Ungroup', icon: mircadIcons.folder, title: 'Keep the items and remove the group', onSelect: options.ungroup },
		]
		: [
			...(options.group ? [{
				kind: 'action', id: 'group', label: `Group ${noun}`, icon: mircadIcons.folder,
				title: 'A folder in the browser that selects and hides them together', onSelect: options.group,
			} satisfies ContextMenuEntry] : []),
			{ kind: 'action', id: 'edit', label: 'Edit', icon: mircadIcons.edit, disabled: true, title: one, onSelect: () => {} },
			{ kind: 'action', id: 'rename', label: 'Rename', icon: mircadIcons.rename, disabled: true, title: one, onSelect: () => {} },
		];
	return [
		{
			kind: 'action',
			id: 'show',
			label: `Show ${noun}`,
			icon: mircadIcons.eye,
			disabled: !states.includes(true),
			onSelect: () => host.setHidden(items, false),
		},
		{
			kind: 'action',
			id: 'hide',
			label: `Hide ${noun}`,
			icon: mircadIcons.eyeOff,
			shortcut: 'Space',
			disabled: !states.includes(false),
			onSelect: () => host.setHidden(items, true),
		},
		{ kind: 'separator' },
		{
			kind: 'action',
			id: 'copy-to-new-part',
			label: bodies ? `Copy ${noun} to New Parts` : 'Copy to New Parts',
			icon: mircadIcons.duplicate,
			disabled: !canCopy,
			title: copyTitle ?? 'New parts that start from fixed copies of the bodies',
			onSelect: () => { if (bodies) host.copyBodiesToNewParts(bodies, false); },
		},
		{
			kind: 'action',
			id: 'move-to-new-part',
			label: bodies ? `Move ${noun} to New Parts` : 'Move to New Parts',
			icon: mircadIcons.body,
			disabled: !canCopy,
			title: copyTitle ?? 'Copy the bodies into new parts and remove them from this one',
			onSelect: () => { if (bodies) host.copyBodiesToNewParts(bodies, true); },
		},
		{ kind: 'separator' },
		...grouping,
		{ kind: 'separator' },
		{
			kind: 'action',
			id: 'delete',
			label: `Delete ${noun}`,
			icon: mircadIcons.remove,
			shortcut: 'Del',
			tone: 'danger',
			onSelect: () => host.deleteItems(items),
		},
	];
}
