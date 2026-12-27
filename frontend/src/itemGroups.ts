import { readBodyId, splitBodyId } from './modelProtocol';

/** The kinds of browser items a group can hold. A group holds items of one kind, in one section. */
export type GroupKind = 'body' | 'sketch' | 'construction' | 'section' | 'reference';

/**
 * A user's folder in the model browser: it holds items of one section, and selecting or hiding it
 * selects or hides them all. An item sits in one group at most.
 */
export interface ItemGroup {
	id: number;
	name: string;
	kind: GroupKind;
	items: number[];
}

const groupKinds: readonly GroupKind[] = ['body', 'sketch', 'construction', 'section', 'reference'];
export const groupNameLimit = 120;

export const groupKey = (id: number): string => `group:${id}`;

export function nextGroupId(groups: readonly ItemGroup[] = []): number {
	return groups.reduce((max, group) => Math.max(max, group.id), 0) + 1;
}

/** The project's groups as a file holds them; anything malformed is refused. */
export function readItemGroups(value: unknown): ItemGroup[] {
	if (!Array.isArray(value)) throw new Error('Invalid browser groups.');
	const ids = new Set<number>();
	const grouped = new Set<string>();
	return value.map(entry => {
		const { id, name, kind, items } = (entry ?? {}) as Record<string, unknown>;
		if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || ids.has(id)
			|| typeof name !== 'string' || !name.trim() || name.length > groupNameLimit
			|| !groupKinds.includes(kind as GroupKind) || !Array.isArray(items)) {
			throw new Error('Invalid browser group.');
		}
		ids.add(id);
		const members = items.map(item => {
			const member = kind === 'body' ? readBodyId(item) : Number(item);
			if (!Number.isSafeInteger(member) || member < 1 || grouped.has(`${kind}:${member}`)) throw new Error('Invalid browser group.');
			grouped.add(`${kind}:${member}`);
			return member;
		});
		return { id, name: name.trim(), kind: kind as GroupKind, items: members };
	});
}

/**
 * The group a STEP Import of `count` bodies starts with, named after the file, or none for a
 * single body.
 */
export function importGroup(featureId: number, count: number, groups: readonly ItemGroup[] | undefined, name: string): ItemGroup | undefined {
	if (count < 2) return undefined;
	return {
		id: nextGroupId(groups),
		name: name.trim().slice(0, groupNameLimit).trim() || 'Imported Bodies',
		kind: 'body',
		items: Array.from({ length: count }, (_, index) => splitBodyId(featureId, index)),
	};
}

/** The groups after a new one of `items`, which leave the groups they were in; empty groups go. */
export function groupItems(groups: readonly ItemGroup[] = [], kind: GroupKind, items: readonly number[], name: string): ItemGroup[] {
	const taken = new Set(items);
	return [
		...withoutItems(groups, kind, taken),
		{ id: nextGroupId(groups), name: name.trim().slice(0, groupNameLimit).trim() || 'Group', kind, items: [...taken] },
	];
}

/** The groups without the given items, dropping groups left empty. */
export function withoutItems(groups: readonly ItemGroup[] = [], kind: GroupKind, removed: ReadonlySet<number>): ItemGroup[] {
	return groups.flatMap(group => {
		if (group.kind !== kind) return [group];
		const items = group.items.filter(item => !removed.has(item));
		return items.length ? [{ ...group, items }] : [];
	});
}
