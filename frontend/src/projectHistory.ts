import type { Assembly } from './assembly';
import type { CamData } from './cam/camData';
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
	/** What the change between this state and the next does; only an agent's changes have it. */
	label?: string;
	/**
	 * The stored parts, shared with the document: records are never changed in place. The
	 * active part's record is out of date; `project` holds its state.
	 */
	parts?: DocumentParts;
	/** A copy of the assembly; absent while the document has none. */
	assembly?: Assembly;
	/** What Manufacture held, shared with the document: it is never changed in place. */
	cam?: CamData;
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

	/** The labelled changes that led to the document as it is, the latest first. */
	get labels(): string[] {
		return this.entries.undo.flatMap(({ label }) => label === undefined ? [] : [label]).reverse();
	}

	checkpoint(project: Project, sketch: number | undefined, parts?: DocumentParts, assembly?: Assembly, cam?: CamData): HistoryEntry {
		return {
			project: structuredClone(project), version: this.version, sketch,
			...(parts ? { parts: { ...parts } } : {}),
			...(assembly ? { assembly: structuredClone(assembly) } : {}),
			...(cam ? { cam } : {}),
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
		const { label } = entry;
		this.entries[direction === 'undo' ? 'redo' : 'undo'].push({ ...current, ...(label === undefined ? {} : { label }) });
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
