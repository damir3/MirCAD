import { occurrenceName, removeOccurrences } from '../assembly';
import type { DocumentState } from '../documentController';
import { copyPartName, nextPartId, nextPartName, partName, partRecord } from '../mircadDocument';
import { emptyProject } from '../project';
import type { EditHost } from './partEdit';
import { AgentError, type DocumentEdit, type DocumentOperation, type ItemRef } from './protocol';

export interface DocumentHost extends EditHost {
	/**
	 * Changes the parts, the active one and the assembly as one undoable step, and waits until the active part is
	 * built. False if it could not. What `change` throws leaves the document as it was.
	 */
	changeDocument(change: (state: DocumentState) => DocumentState, label: string): Promise<boolean>;
}

/** Refuses an edit when the document cannot be changed, or is not the one that the agent has read. */
export function checkVersion(host: Pick<EditHost, 'blocked' | 'document'>, expected: string, signal?: AbortSignal): void {
	if (signal?.aborted) throw new AgentError('failed', 'Cancelled. Nothing was changed.');
	const reason = host.blocked();
	if (reason) throw new AgentError('busy', `${reason} Nothing was changed.`);
	const { version } = host.document();
	if (version !== expected) {
		throw new AgentError('version_conflict', 'The document changed since you read it. Nothing was changed. Read what you need again and retry with the new version.', { version });
	}
}

/** Runs one operation of an edit, and says which one could not be done. */
export async function inOperation<T>(index: number, op: string, run: () => T | Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof AgentError && error.code !== 'invalid_operation') throw error;
		throw new AgentError('invalid_operation', `Operation ${index + 1} (${op}): ${error instanceof Error ? error.message : String(error)} Nothing was changed.`);
	}
}

/** Ids by the names an edit gave to what it made. */
export class GivenNames {
	private readonly ids = new Map<string, number>();

	give(name: string | undefined, id: number): void {
		if (name === undefined) return;
		if (this.ids.has(name)) throw new Error(`There is $${name} already.`);
		this.ids.set(name, id);
	}

	id(ref: ItemRef): number {
		if (typeof ref === 'number') return ref;
		const id = this.ids.get(ref.slice(1));
		if (id === undefined) throw new Error(`There is no ${ref}. Names: ${[...this.ids.keys()].map(name => `$${name}`).join(', ') || 'none yet'}.`);
		return id;
	}
}

class PartsDraft {
	readonly created: Record<string, unknown>[] = [];
	readonly deleted: Record<string, unknown>[] = [];
	private readonly names = new GivenNames();

	constructor(public state: DocumentState) {}

	apply(operation: DocumentOperation): void {
		const { parts } = this.state;
		switch (operation.op) {
			case 'add_part': {
				const id = nextPartId(parts);
				this.add(operation.as, id, partRecord(id, operation.name === undefined ? nextPartName(parts) : partName(operation.name), emptyProject()), parts.length);
				break;
			}
			case 'duplicate_part': {
				const source = this.part(operation.id);
				const id = nextPartId(parts);
				const name = operation.name === undefined ? copyPartName(parts, source.name) : partName(operation.name);
				this.add(operation.as, id, partRecord(id, name, source.project, source.scene), parts.indexOf(source) + 1);
				break;
			}
			case 'rename_part': {
				const part = this.part(operation.id);
				const name = partName(operation.name);
				this.state = { ...this.state, parts: parts.map(entry => entry === part ? { ...entry, name } : entry) };
				break;
			}
			case 'activate_part':
				this.state = { ...this.state, activePart: this.part(operation.id).id };
				break;
			case 'delete_part': this.delete(this.part(operation.id), operation.cascade); break;
		}
	}

	private part(ref: ItemRef) {
		const id = this.names.id(ref);
		const found = this.state.parts.find(part => part.id === id);
		if (!found) throw new Error(`There is no part ${id}. Parts: ${this.state.parts.map(({ id, name }) => `${id} (${name})`).join(', ')}.`);
		return found;
	}

	private add(as: string | undefined, id: number, record: DocumentState['parts'][number], index: number): void {
		this.names.give(as, id);
		this.state = { ...this.state, parts: this.state.parts.toSpliced(index, 0, record) };
		this.created.push({ ...(as ? { as } : {}), id, name: record.name });
	}

	private delete(part: DocumentState['parts'][number], cascade = false): void {
		const { parts, activePart, assembly } = this.state;
		if (parts.length < 2) throw new Error('A document keeps at least one part.');
		const placed = assembly?.occurrences.filter(occurrence => occurrence.part === part.id) ?? [];
		if (placed.length && !cascade) {
			throw new Error(`The assembly places ${part.name}: ${placed.map(entry => occurrenceName(entry, parts)).join(', ')}. With cascade: true, these components and their joints go too.`);
		}
		const next = assembly && structuredClone(assembly);
		if (next && placed.length) removeOccurrences(next, placed.map(({ id }) => id));
		const rest = parts.filter(entry => entry !== part);
		this.deleted.push({ id: part.id, name: part.name, ...(placed.length ? { components: placed.map(({ id }) => id) } : {}) });
		this.state = { parts: rest, assembly: next, activePart: activePart === part.id ? rest[Math.min(parts.indexOf(part), rest.length - 1)].id : activePart };
	}
}

/** Adds, copies, names, deletes and opens parts: all of it as one undoable step, or nothing. */
export async function editDocument(host: DocumentHost, { expectedVersion, label, operations }: DocumentEdit, signal?: AbortSignal): Promise<Record<string, unknown>> {
	checkVersion(host, expectedVersion, signal);
	const before = host.document();
	const start: DocumentState = { parts: before.parts, activePart: before.activePart, assembly: before.assembly && structuredClone(before.assembly) };
	// A trial first, to know which operation cannot be done.
	const trial = new PartsDraft(start);
	for (const [index, operation] of operations.entries()) await inOperation(index, operation.op, () => trial.apply(operation));
	checkVersion(host, expectedVersion, signal);
	const applied = await host.changeDocument(state => {
		const draft = new PartsDraft(state);
		operations.forEach(operation => draft.apply(operation));
		return draft.state;
	}, label);
	const { version, parts, activePart } = host.document();
	if (!applied) throw new AgentError('busy', 'MirCAD could not take the change now. Nothing was changed. Try again.');
	return {
		applied: true, version,
		...(trial.created.length ? { created: trial.created } : {}), ...(trial.deleted.length ? { deleted: trial.deleted } : {}),
		parts: parts.map(({ id, name }) => ({ id, name, ...(id === activePart ? { active: true } : {}) })),
	};
}
