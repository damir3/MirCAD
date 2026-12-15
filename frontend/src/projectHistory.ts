import type { Assembly } from './assembly';
import type { PartRecord } from './mircadDocument';
import type { Project } from './project';

export type HistoryDirection = 'undo' | 'redo';

/** Which parts the document held and which one was active. */
export interface DocumentParts {
	parts: readonly PartRecord[];
	activePart: number;
}

export interface HistoryEntry {
	/** A copy of the active part's working project, with the document's parameters. */
	project: Project;
	version: number;
	sketch: number | undefined;
	/**
	 * The stored parts, shared with the document: records are never changed in place. The
	 * active part's record is out of date; `project` holds its state.
	 */
	parts?: DocumentParts;
	/** A copy of the assembly; absent while the document has none. */
	assembly?: Assembly;
}

export class ProjectHistory {
	private readonly entries: Record<HistoryDirection, HistoryEntry[]> = { undo: [], redo: [] };
	private version = 0;
	private saved = 0;
	private next = 1;

	get dirty(): boolean {
		return this.version !== this.saved;
	}

	get currentVersion(): number {
		return this.version;
	}

	checkpoint(project: Project, sketch: number | undefined, parts?: DocumentParts, assembly?: Assembly): HistoryEntry {
		return {
			project: structuredClone(project), version: this.version, sketch,
			...(parts ? { parts: { ...parts } } : {}),
			...(assembly ? { assembly: structuredClone(assembly) } : {}),
		};
	}

	record(before: HistoryEntry): void {
		this.entries.undo.push(before);
		this.entries.redo.length = 0;
		this.version = this.next++;
	}

	peek(direction: HistoryDirection): HistoryEntry | undefined {
		return this.entries[direction].at(-1);
	}

	restore(direction: HistoryDirection, current: HistoryEntry): void {
		const entry = this.entries[direction].pop();
		if (!entry) return;
		this.entries[direction === 'undo' ? 'redo' : 'undo'].push(current);
		this.version = entry.version;
	}

	save(version: number): void {
		this.saved = version;
	}

	reset(dirty = false): void {
		this.entries.undo.length = 0;
		this.entries.redo.length = 0;
		this.version = this.next++;
		this.saved = dirty ? 0 : this.version;
	}
}
