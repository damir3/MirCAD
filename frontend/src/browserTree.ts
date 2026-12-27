import type { DeletionPlan, ProjectItem } from './project';
import { groupKey, type ItemGroup } from './itemGroups';

/**
 * The model browser as a tree: folders hold items and other folders. The sections (Bodies,
 * Sketches, Construction, Analysis) are the top folders today; a user group would be one more
 * folder inside a section, so selection, ranges and collapsing already walk nested folders.
 */
export type BrowserNode = BrowserFolder | BrowserLeaf;

export interface BrowserFolder {
	readonly type: 'folder';
	readonly key: string;
	readonly children: readonly BrowserNode[];
}

export interface BrowserLeaf {
	readonly type: 'item';
	readonly key: string;
	readonly item: ProjectItem;
}

const itemKinds: readonly ProjectItem['kind'][] = ['body', 'sketch', 'feature', 'construction', 'section', 'reference'];

export const folderKey = (name: string): string => `folder:${name}`;
export const itemKey = (item: ProjectItem): string => `${item.kind}:${item.id}`;

export function itemFromKey(key: string): ProjectItem | undefined {
	const split = key.indexOf(':');
	const kind = key.slice(0, split) as ProjectItem['kind'];
	const id = Number(key.slice(split + 1));
	return split > 0 && itemKinds.includes(kind) && Number.isSafeInteger(id) ? { kind, id } : undefined;
}

export const leaf = (item: ProjectItem): BrowserLeaf => ({ type: 'item', key: itemKey(item), item });
export const folder = (key: string, children: readonly BrowserNode[]): BrowserFolder => ({ type: 'folder', key, children });

export interface PlacedNode {
	readonly node: BrowserNode;
	/** 1 for a section; a section's items are at 2, and an item inside a group one deeper. */
	readonly level: number;
	readonly parent?: BrowserFolder;
	/** The top folder (section) the node sits in, or the node itself at the top. */
	readonly root: BrowserNode;
}

function walk(roots: readonly BrowserNode[], collapsed: FolderState | undefined, visit: (placed: PlacedNode) => boolean | void): void {
	const go = (node: BrowserNode, level: number, parent: BrowserFolder | undefined, root: BrowserNode): boolean => {
		if (visit({ node, level, parent, root }) === true) return true;
		if (node.type !== 'folder' || collapsed?.has(node.key)) return false;
		return node.children.some(child => go(child, level + 1, node, root));
	};
	roots.some(root => go(root, 1, undefined, root));
}

/** The nodes the browser shows, depth first, leaving out what collapsed folders hold. */
export function visibleNodes(roots: readonly BrowserNode[], collapsed: FolderState): PlacedNode[] {
	const nodes: PlacedNode[] = [];
	walk(roots, collapsed, placed => { nodes.push(placed); });
	return nodes;
}

/** Where a node sits, collapsed folders included. */
export function findNode(roots: readonly BrowserNode[], key: string): PlacedNode | undefined {
	let found: PlacedNode | undefined;
	walk(roots, undefined, placed => {
		if (placed.node.key !== key) return false;
		found = placed;
		return true;
	});
	return found;
}

/** The folders that hold a node, outermost first. */
export function ancestorKeys(roots: readonly BrowserNode[], key: string): string[] {
	const path: string[] = [];
	const go = (node: BrowserNode): boolean => {
		if (node.key === key) return true;
		if (node.type !== 'folder') return false;
		path.push(node.key);
		if (node.children.some(go)) return true;
		path.pop();
		return false;
	};
	return roots.some(go) ? path : [];
}

/** Every item a folder holds, nested folders included, in browser order. */
export function folderItems(roots: readonly BrowserNode[], key: string): ProjectItem[] {
	const placed = findNode(roots, key);
	if (placed?.node.type !== 'folder') return [];
	const items: ProjectItem[] = [];
	walk([placed.node], undefined, ({ node }) => { if (node.type === 'item') items.push(node.item); });
	return items;
}

/**
 * The shown items from `anchor` to `key`, both included, when both sit in the same section.
 * A range never crosses into another section, and skips what collapsed folders hold.
 */
export function rangeKeys(roots: readonly BrowserNode[], collapsed: FolderState, anchor: string, key: string): string[] | undefined {
	const shown = visibleNodes(roots, collapsed);
	const from = shown.findIndex(({ node }) => node.key === anchor);
	const to = shown.findIndex(({ node }) => node.key === key);
	if (from < 0 || to < 0 || shown[from].root !== shown[to].root || shown[from].node.type !== 'item' || shown[to].node.type !== 'item') return undefined;
	const [start, end] = from <= to ? [from, to] : [to, from];
	const keys = shown.slice(start, end + 1).flatMap(({ node }) => node.type === 'item' ? [node.key] : []);
	return from <= to ? keys : keys.reverse();
}

export interface BrowserSelection {
	/** Selected item keys, oldest first: the last one is the item clicked last. */
	readonly keys: readonly string[];
	/** Where a Shift range starts: the item last clicked without Shift. */
	readonly anchor?: string;
}

export interface SelectModifiers {
	/** Ctrl or Cmd: add or remove one item, or add a range to the selection. */
	readonly toggle?: boolean;
	/** Shift: select the run of items from the anchor. */
	readonly range?: boolean;
}

/**
 * The selection after clicking `key`: a plain click selects it alone, Ctrl/Cmd toggles it,
 * Shift selects the run from the anchor within its section, and Ctrl/Cmd+Shift adds that run.
 * Shift with no anchor in the same section selects the item as a plain click would.
 */
export function selectInBrowser(
	selection: BrowserSelection,
	key: string,
	modifiers: SelectModifiers,
	roots: readonly BrowserNode[],
	collapsed: FolderState,
): BrowserSelection {
	if (modifiers.range && selection.anchor !== undefined) {
		const range = rangeKeys(roots, collapsed, selection.anchor, key);
		if (range) {
			const keys = modifiers.toggle ? [...selection.keys.filter(other => !range.includes(other)), ...range] : range;
			return { keys, anchor: selection.anchor };
		}
	}
	if (modifiers.toggle) {
		const present = selection.keys.includes(key);
		return { keys: present ? selection.keys.filter(other => other !== key) : [...selection.keys, key], anchor: key };
	}
	return { keys: [key], anchor: key };
}

/**
 * A section's children: its items in order, with each group of that kind as a folder where its
 * first present item is. Items that are absent (deleted, rolled back) are left out, and so are
 * groups with none present.
 */
export function groupedNodes(items: readonly ProjectItem[], groups: readonly ItemGroup[] = []): BrowserNode[] {
	const nodes: BrowserNode[] = [];
	const emitted = new Set<number>();
	for (const item of items) {
		const group = groups.find(entry => entry.kind === item.kind && entry.items.includes(item.id));
		if (!group) {
			nodes.push(leaf(item));
		} else if (!emitted.has(group.id)) {
			emitted.add(group.id);
			const present = items.filter(other => other.kind === group.kind && group.items.includes(other.id));
			nodes.push(folder(groupKey(group.id), present.map(leaf)));
		}
	}
	return nodes;
}

/**
 * The selection after clicking a group: a plain click selects its items alone, Ctrl or Cmd adds
 * them, or removes them when all are selected already.
 */
export function selectGroupInBrowser(selection: BrowserSelection, members: readonly string[], toggle: boolean): BrowserSelection {
	if (!toggle) return { keys: [...members], anchor: members[0] };
	const rest = selection.keys.filter(key => !members.includes(key));
	const all = members.every(key => selection.keys.includes(key));
	return { keys: all ? rest : [...rest, ...members], anchor: selection.anchor };
}

/** Which folders are collapsed: `has(key)` is true for a closed folder. A Set of keys is one. */
export interface FolderState {
	has(key: string): boolean;
}

/** A section starts open; a folder inside one, such as a group, starts closed. */
export const startsCollapsed = (key: string): boolean => !key.startsWith('folder:');

/**
 * The folders that are collapsed, given the ones the user opened or closed against how they
 * start: `toggled` holds the sections the user closed and the groups the user opened.
 */
export function collapsedFolders(toggled: ReadonlySet<string>): FolderState {
	return { has: key => toggled.has(key) !== startsCollapsed(key) };
}

/** The toggled folders after opening (`expand`) or closing one. */
export function toggleFolder(toggled: ReadonlySet<string>, key: string, expand: boolean): Set<string> {
	const next = new Set(toggled);
	if (expand === startsCollapsed(key)) next.add(key);
	else next.delete(key);
	return next;
}

/** One plan that deletes what every given plan deletes. */
export function mergeDeletionPlans(plans: readonly (DeletionPlan | undefined)[]): DeletionPlan | undefined {
	const present = plans.filter((plan): plan is DeletionPlan => plan !== undefined);
	if (!present.length) return undefined;
	const union = (pick: (plan: DeletionPlan) => Set<number>) => new Set(present.flatMap(plan => [...pick(plan)]));
	return {
		sketches: union(plan => plan.sketches),
		features: union(plan => plan.features),
		bodies: union(plan => plan.bodies),
		construction: union(plan => plan.construction),
		sections: union(plan => plan.sections),
		references: union(plan => plan.references),
	};
}
