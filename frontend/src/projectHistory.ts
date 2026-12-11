import type { Project } from './project';

export type HistoryDirection = 'undo' | 'redo';

export interface HistoryEntry {
	project: Project;
	version: number;
	sketch: number | undefined;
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

	checkpoint(project: Project, sketch: number | undefined): HistoryEntry {
		return { project: structuredClone(project), version: this.version, sketch };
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
