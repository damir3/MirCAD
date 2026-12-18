import assert from 'node:assert/strict';
import test from 'node:test';
import {
	ancestorKeys, findNode, folder, folderItems, folderKey, groupedNodes, itemFromKey, itemKey, leaf, mergeDeletionPlans, rangeKeys,
	collapsedFolders, selectGroupInBrowser, selectInBrowser, toggleFolder, visibleNodes, type BrowserNode, type BrowserSelection,
} from '../frontend/src/browserTree';
import { groupItems, groupKey, importGroup, readItemGroups, withoutItems, type ItemGroup } from '../frontend/src/itemGroups';
import { splitBodyId } from '../frontend/src/modelProtocol';
import { stepDocument } from '../frontend/src/stepDocument';
import { selectionMenu, selectionNoun, type SelectionMenuHost } from '../frontend/src/browserSelectionMenu';
import type { ContextMenuAction, ContextMenuEntry } from '../frontend/src/contextMenu';
import { readProject, type DeletionPlan, type ProjectItem } from '../frontend/src/project';

const body = (id: number): ProjectItem => ({ kind: 'body', id });
const sketch = (id: number): ProjectItem => ({ kind: 'sketch', id });
const construction = (id: number): ProjectItem => ({ kind: 'construction', id });

const bodies = folderKey('bodies');
const sketches = folderKey('sketches');
const group = folderKey('group-7');

/** Bodies 1–4, with 3 and 4 in a group, then sketches 10–12 and a construction plane. */
const tree: BrowserNode[] = [
	folder(bodies, [leaf(body(1)), leaf(body(2)), folder(group, [leaf(body(3)), leaf(body(4))]), leaf(body(5))]),
	folder(sketches, [leaf(sketch(10)), leaf(sketch(11)), leaf(sketch(12))]),
	folder(folderKey('construction'), [leaf(construction(20))]),
];
const none = new Set<string>();
const click = (selection: BrowserSelection, item: ProjectItem, modifiers = {}, collapsed: ReadonlySet<string> = none) =>
	selectInBrowser(selection, itemKey(item), modifiers, tree, collapsed);

test('browser keys name items and folders apart', () => {
	assert.equal(itemKey(body(3)), 'body:3');
	assert.deepEqual(itemFromKey('construction:20'), construction(20));
	assert.equal(itemFromKey(bodies), undefined);
	assert.equal(itemFromKey('body:x'), undefined);
});

test('the tree walks nested folders and leaves out what collapsed ones hold', () => {
	assert.deepEqual(visibleNodes(tree, none).map(({ node, level }) => `${node.key}@${level}`).slice(0, 7),
		['folder:bodies@1', 'body:1@2', 'body:2@2', 'folder:group-7@2', 'body:3@3', 'body:4@3', 'body:5@2']);
	const shown = visibleNodes(tree, new Set([group, sketches])).map(({ node }) => node.key);
	assert.ok(shown.includes(group) && shown.includes(sketches));
	assert.ok(!shown.includes('body:3') && !shown.includes('sketch:10'));
	assert.equal(findNode(tree, 'body:4')?.parent?.key, group);
	assert.equal(findNode(tree, 'body:4')?.root.key, bodies);
	assert.deepEqual(ancestorKeys(tree, 'body:4'), [bodies, group]);
	assert.deepEqual(ancestorKeys(tree, 'sketch:11'), [sketches]);
	assert.deepEqual(folderItems(tree, bodies).map(itemKey), ['body:1', 'body:2', 'body:3', 'body:4', 'body:5']);
});

test('Ctrl or Cmd toggles one item and moves the anchor', () => {
	let selection = click({ keys: [] }, body(1));
	assert.deepEqual(selection, { keys: ['body:1'], anchor: 'body:1' });
	selection = click(selection, sketch(11), { toggle: true });
	assert.deepEqual(selection, { keys: ['body:1', 'sketch:11'], anchor: 'sketch:11' });
	selection = click(selection, body(1), { toggle: true });
	assert.deepEqual(selection, { keys: ['sketch:11'], anchor: 'body:1' });
	selection = click(selection, sketch(11), { toggle: true });
	assert.deepEqual(selection.keys, []);
	// A plain click selects the item alone again.
	assert.deepEqual(click({ keys: ['body:1', 'body:2'], anchor: 'body:1' }, body(5)), { keys: ['body:5'], anchor: 'body:5' });
});

test('Shift selects a range within one section, through expanded groups, from a fixed anchor', () => {
	let selection = click({ keys: [] }, body(2));
	selection = click(selection, body(5), { range: true });
	assert.deepEqual(selection, { keys: ['body:2', 'body:3', 'body:4', 'body:5'], anchor: 'body:2' });
	// The anchor stays, so a second Shift+click moves the far end.
	selection = click(selection, body(1), { range: true });
	assert.deepEqual(selection, { keys: ['body:2', 'body:1'], anchor: 'body:2' });
	// A collapsed group's items stay out of the range.
	assert.deepEqual(click({ keys: ['body:1'], anchor: 'body:1' }, body(5), { range: true }, new Set([group])).keys,
		['body:1', 'body:2', 'body:5']);
	// Another section has no range: Shift selects the item alone and anchors there.
	assert.deepEqual(click({ keys: ['body:1'], anchor: 'body:1' }, sketch(12), { range: true }), { keys: ['sketch:12'], anchor: 'sketch:12' });
	assert.equal(rangeKeys(tree, none, 'body:1', 'sketch:12'), undefined);
	// Ctrl or Cmd with Shift adds the range to what is selected.
	assert.deepEqual(click({ keys: ['body:1', 'sketch:12'], anchor: 'sketch:12' }, sketch(10), { range: true, toggle: true }).keys,
		['body:1', 'sketch:12', 'sketch:11', 'sketch:10']);
});

test('sections start open and groups closed until the user changes them', () => {
	const subgroup = groupKey(7);
	assert.equal(collapsedFolders(new Set()).has(bodies), false);
	assert.equal(collapsedFolders(new Set()).has(subgroup), true);
	let toggled = toggleFolder(new Set(), bodies, false);
	assert.deepEqual([...toggled], [bodies]);
	toggled = toggleFolder(toggled, subgroup, true);
	assert.deepEqual([...toggled].sort(), [bodies, subgroup]);
	assert.equal(collapsedFolders(toggled).has(bodies), true);
	assert.equal(collapsedFolders(toggled).has(subgroup), false);
	toggled = toggleFolder(toggleFolder(toggled, bodies, true), subgroup, false);
	assert.deepEqual([...toggled], []);
});

test('deleting several items merges their deletion plans', () => {
	const plan = (bodies: number[], features: number[] = []): DeletionPlan => ({
		sketches: new Set(), features: new Set(features), bodies: new Set(bodies), construction: new Set(), sections: new Set(),
	});
	const merged = mergeDeletionPlans([plan([1], [1]), undefined, plan([2, 3], [2])]);
	assert.deepEqual([...merged!.bodies], [1, 2, 3]);
	assert.deepEqual([...merged!.features], [1, 2]);
	assert.equal(mergeDeletionPlans([undefined]), undefined);
});

function menuHost(hidden: ReadonlySet<string> = new Set(), canCopy = true) {
	const calls: string[] = [];
	const host: SelectionMenuHost = {
		hidden: item => item.kind === 'feature' ? undefined : hidden.has(itemKey(item)),
		setHidden: (items, state) => calls.push(`${state ? 'hide' : 'show'} ${items.map(itemKey).join(' ')}`),
		canCopyBodies: () => canCopy,
		copyBodiesToNewParts: (ids, move) => calls.push(`${move ? 'move' : 'copy'} ${ids.join(' ')}`),
		deleteItems: items => calls.push(`delete ${items.map(itemKey).join(' ')}`),
	};
	return { host, calls };
}

const action = (entries: ContextMenuEntry[], id: string) => entries.find((entry): entry is ContextMenuAction => entry.kind === 'action' && entry.id === id)!;

test('the context menu of several items acts on all of them', () => {
	const items = [body(1), body(2), body(3)];
	const { host, calls } = menuHost(new Set(['body:2']));
	const menu = selectionMenu(items, host);
	assert.equal(selectionNoun(items), '3 Bodies');
	assert.equal(action(menu, 'show').label, 'Show 3 Bodies');
	assert.equal(action(menu, 'show').disabled, false);
	assert.equal(action(menu, 'hide').disabled, false);
	assert.equal(action(menu, 'copy-to-new-part').label, 'Copy 3 Bodies to New Parts');
	assert.equal(action(menu, 'copy-to-new-part').disabled, false);
	assert.equal(action(menu, 'edit').disabled, true);
	assert.equal(action(menu, 'rename').disabled, true);
	for (const id of ['hide', 'show', 'copy-to-new-part', 'move-to-new-part', 'delete']) action(menu, id).onSelect();
	assert.deepEqual(calls, [
		'hide body:1 body:2 body:3',
		'show body:1 body:2 body:3',
		'copy 1 2 3',
		'move 1 2 3',
		'delete body:1 body:2 body:3',
	]);
});

test('the context menu disables what cannot apply to a mixed or unready selection', () => {
	const mixed = [body(1), sketch(10), construction(20)];
	const { host, calls } = menuHost();
	const menu = selectionMenu(mixed, host);
	assert.equal(selectionNoun(mixed), '3 Items');
	// Nothing is hidden, so only Hide applies.
	assert.equal(action(menu, 'show').disabled, true);
	assert.equal(action(menu, 'hide').disabled, false);
	assert.equal(action(menu, 'copy-to-new-part').disabled, true);
	assert.match(action(menu, 'copy-to-new-part').title ?? '', /bodies alone/);
	assert.equal(action(menu, 'move-to-new-part').disabled, true);
	assert.equal(action(menu, 'delete').label, 'Delete 3 Items');
	action(menu, 'delete').onSelect();
	assert.deepEqual(calls, ['delete body:1 sketch:10 construction:20']);

	const hiddenSketches = selectionMenu([sketch(10), sketch(11)], menuHost(new Set(['sketch:10', 'sketch:11'])).host);
	assert.equal(action(hiddenSketches, 'show').disabled, false);
	assert.equal(action(hiddenSketches, 'hide').disabled, true);
	const unready = selectionMenu([body(1), body(2)], menuHost(new Set(), false).host);
	assert.equal(action(unready, 'copy-to-new-part').disabled, true);
	assert.match(action(unready, 'copy-to-new-part').title ?? '', /built/);
});

test('groups sit in their section where their first item is, and leave out absent items', () => {
	const groups: ItemGroup[] = [
		{ id: 1, name: 'Bracket', kind: 'body', items: [4, 2] },
		{ id: 2, name: 'Gone', kind: 'body', items: [9] },
		{ id: 3, name: 'Sketches', kind: 'sketch', items: [1] },
	];
	const nodes = groupedNodes([1, 2, 3, 4].map(body), groups);
	assert.deepEqual(nodes.map(node => node.type === 'folder' ? `${node.key}[${node.children.map(child => child.key)}]` : node.key),
		['body:1', 'group:1[body:2,body:4]', 'body:3']);
	assert.equal(groupKey(1), 'group:1');
	// A group's items stay its own when their section's range runs through it.
	const tree = [folder(bodies, nodes)];
	assert.deepEqual(rangeKeys(tree, none, 'body:1', 'body:3'), ['body:1', 'body:2', 'body:4', 'body:3']);
	assert.deepEqual(rangeKeys(tree, new Set(['group:1']), 'body:1', 'body:3'), ['body:1', 'body:3']);
});

test('a click on a group selects what it holds, and Ctrl or Cmd adds or removes it', () => {
	const members = ['body:2', 'body:4'];
	assert.deepEqual(selectGroupInBrowser({ keys: ['body:1'], anchor: 'body:1' }, members, false), { keys: members, anchor: 'body:2' });
	assert.deepEqual(selectGroupInBrowser({ keys: ['body:1', 'body:4'], anchor: 'body:1' }, members, true),
		{ keys: ['body:1', 'body:2', 'body:4'], anchor: 'body:1' });
	assert.deepEqual(selectGroupInBrowser({ keys: ['body:2', 'body:1', 'body:4'], anchor: 'body:1' }, members, true).keys, ['body:1']);
});

test('a STEP import of several bodies starts with a group of them, named after the file', () => {
	assert.equal(importGroup(7, 1, undefined, 'Bolt'), undefined);
	const group = importGroup(7, 3, [{ id: 4, name: 'Old', kind: 'body', items: [1] }], '  Gearbox ');
	assert.deepEqual(group, { id: 5, name: 'Gearbox', kind: 'body', items: [7, splitBodyId(7, 1), splitBodyId(7, 2)] });
	assert.equal(importGroup(7, 2, undefined, ' ')?.name, 'Imported Bodies');

	const opened = stepDocument({ bodies: [{ name: 'A', record: new Uint8Array([1]) }, { name: 'B', record: new Uint8Array([2]) }] }, 'Plate');
	assert.deepEqual(opened.parts[0].project.groups, [{ id: 1, name: 'Plate', kind: 'body', items: [1, splitBodyId(1, 1)] }]);
	const single = stepDocument({ bodies: [{ name: 'A', record: new Uint8Array([1]) }] }, 'Plate');
	assert.equal(single.parts[0].project.groups, undefined);
});

test('grouping moves items out of other groups, deleting items empties groups, and files keep groups', () => {
	const groups: ItemGroup[] = [{ id: 1, name: 'A', kind: 'body', items: [1, 2] }, { id: 2, name: 'B', kind: 'body', items: [3] }];
	assert.deepEqual(groupItems(groups, 'body', [2, 3], 'C'), [
		{ id: 1, name: 'A', kind: 'body', items: [1] },
		{ id: 3, name: 'C', kind: 'body', items: [2, 3] },
	]);
	assert.deepEqual(withoutItems(groups, 'body', new Set([1, 2])), [{ id: 2, name: 'B', kind: 'body', items: [3] }]);
	assert.deepEqual(withoutItems(groups, 'sketch', new Set([1, 2])), groups);

	const saved = { format: 'mircad', version: 5, parameters: [], sketches: [], features: [], construction: [] };
	assert.deepEqual(readProject(JSON.stringify({ ...saved, groups })).groups, groups);
	assert.equal(readProject(JSON.stringify(saved)).groups, undefined);
	for (const bad of [
		[{ id: 1, name: 'A', kind: 'body', items: [1] }, { id: 1, name: 'B', kind: 'body', items: [2] }],
		[{ id: 1, name: 'A', kind: 'body', items: [1] }, { id: 2, name: 'B', kind: 'body', items: [1] }],
		[{ id: 1, name: ' ', kind: 'body', items: [] }],
		[{ id: 1, name: 'A', kind: 'feature', items: [] }],
	]) assert.throws(() => readItemGroups(bad));
});

test('a group\'s menu dissolves it, and several bodies can be grouped from their menu', () => {
	const { host } = menuHost();
	let ungrouped = false;
	let renamed = false;
	const groupMenu = selectionMenu([body(1), body(2)], host, { ungroup: () => { ungrouped = true; }, rename: () => { renamed = true; } });
	assert.equal(groupMenu.some(entry => entry.kind === 'action' && (entry.id === 'edit' || entry.id === 'group')), false);
	assert.equal(action(groupMenu, 'rename').disabled, undefined);
	action(groupMenu, 'rename').onSelect();
	assert.equal(renamed, true);
	action(groupMenu, 'ungroup').onSelect();
	assert.equal(ungrouped, true);
	let grouped = false;
	const menu = selectionMenu([body(1), body(2)], host, { group: () => { grouped = true; } });
	assert.equal(action(menu, 'group').label, 'Group 2 Bodies');
	action(menu, 'group').onSelect();
	assert.equal(grouped, true);
});
