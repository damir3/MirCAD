import { contentKey } from '../contentKey';
import type { Point3 } from '../modelProtocol';
import type { CamJob, PlannedJob } from './camJob';
import { moveTimes, usualMachine, type MachineSpeeds } from './camTime';
import { moveLength } from './pathMath';
import { unpackCycles, unpackMoves, type DrillCycleMoves, type ToolMove } from './toolpath';

/** What the milling module gives for a job, packed as it is there. */
export interface PackedPath {
	moves: Float64Array;
	cycles: Float64Array;
	tabs: Float64Array;
	notes: string[];
}

export interface CamTab {
	/** Which of the operation's contours it is on, and where: from 0 to 1 along it. */
	wall: number;
	at: number;
	/** The middle of its top, in the program. */
	place: Point3;
}

/** The toolpath of an operation, in the coordinates of its program. */
export interface OperationPath {
	moves: ToolMove[];
	cycles: DrillCycleMoves[];
	tabs: CamTab[];
	notes: string[];
	/** How far the tool goes cutting. */
	length: number;
}

const minutes = new WeakMap<OperationPath, { machine: string; minutes: number }>();

/** About how long everything in a toolpath takes on a machine, in minutes. */
export function pathMinutes(path: OperationPath, speeds: MachineSpeeds = usualMachine): number {
	const machine = contentKey(speeds), known = minutes.get(path);
	if (known?.machine === machine) return known.minutes;
	const made = moveTimes(path.moves, speeds).reduce((sum, time) => sum + time, 0) / 60;
	minutes.set(path, { machine, minutes: made });
	return made;
}

export type PathState =
	| { state: 'ready'; path: OperationPath }
	| { state: 'making' }
	/** It takes long, so it waits to be asked for. */
	| { state: 'waiting' }
	| { state: 'failed'; problem: string };

/** The paths of an operation's jobs one after the other. */
export function joinPaths(planned: Pick<PlannedJob, 'jobs'>, packed: readonly PackedPath[]): OperationPath {
	const path: OperationPath = { moves: [], cycles: [], tabs: [], notes: [], length: 0 };
	packed.forEach((part, index) => {
		const first = path.moves.length;
		for (const move of unpackMoves(part.moves)) path.moves.push(move);
		for (const cycle of unpackCycles(part.cycles)) path.cycles.push({ ...cycle, first: cycle.first + first });
		for (let at = 0; at < part.tabs.length; at += 5) {
			const [wall, along, x, y, z] = part.tabs.subarray(at, at + 5);
			path.tabs.push({ wall: planned.jobs[index].walls[wall], at: along, place: [x, y, z] });
		}
		for (const note of part.notes) if (!path.notes.includes(note)) path.notes.push(note);
	});
	let from: Point3 | undefined;
	for (const move of path.moves) {
		if (from && move.kind !== 'rapid') path.length += moveLength(from, move);
		from = [move.x, move.y, move.z];
	}
	return path;
}

export type PathAnswer = { id: number; paths: PackedPath[] } | { id: number; problem: string };
export interface PathQuestion {
	id: number;
	jobs: CamJob[];
	/** The triangles of the part, for the jobs that go by them. */
	part?: Float64Array;
}

/** Toolpaths that take long have a worker of their own, so that no other waits for them. */
type Lane = 'quick' | 'long';

/** How many toolpaths are kept: enough for a program and some steps back. */
const kept = 200;

/** Works out toolpaths in workers and keeps them by what they are made of. */
export class CamPaths {
	private readonly workers = new Map<Lane, Worker>();
	private readonly states = new Map<string, PathState>();
	private readonly asked = new Map<number, { key: string; planned: PlannedJob; lane: Lane }>();
	private question = 1;

	/** A worker starts with the first operation for it: most documents have none. */
	constructor(private readonly start: () => Worker, private readonly changed: () => void) {}

	/** The toolpath, which may have to be made first: `changed` tells when it is there. Without `ask` it is not made. */
	get(planned: PlannedJob, ask = true): PathState {
		const jobs = planned.jobs.map(({ job }) => job), { surface } = planned;
		const key = contentKey([jobs, planned.jobs.map(({ walls }) => walls), surface?.key ?? null]);
		const known = this.states.get(key);
		if (known) {
			// What was used last is kept longest.
			this.states.delete(key);
			this.states.set(key, known);
			return known;
		}
		if (!ask) return { state: 'waiting' };
		const state: PathState = { state: 'making' };
		this.states.set(key, state);
		for (const [old, { state: done }] of this.states) {
			if (this.states.size <= kept) break;
			if (done !== 'making') this.states.delete(old);
		}
		const id = this.question++, lane = surface ? 'long' : 'quick';
		this.asked.set(id, { key, planned, lane });
		const question: PathQuestion = { id, jobs, ...(surface ? { part: surface.triangles } : {}) };
		try {
			this.running(lane).postMessage(question);
		} catch (error) {
			this.stop(lane, error instanceof Error ? error.message : String(error));
		}
		return this.states.get(key) ?? state;
	}

	/** Give up the toolpaths that take long and are not ready. They wait to be asked for again. */
	cancel(): void {
		this.stop('long');
	}

	private running(lane: Lane): Worker {
		const running = this.workers.get(lane);
		if (running) return running;
		const worker = this.start();
		worker.onmessage = ({ data }: MessageEvent<PathAnswer>) => {
			const asked = this.asked.get(data.id);
			if (!asked) return;
			this.asked.delete(data.id);
			this.states.set(asked.key, 'problem' in data ? { state: 'failed', problem: data.problem } : { state: 'ready', path: joinPaths(asked.planned, data.paths) });
			this.changed();
		};
		worker.onerror = event => {
			event.preventDefault();
			this.stop(lane, 'The toolpath could not be made.');
			this.changed();
		};
		this.workers.set(lane, worker);
		return worker;
	}

	/** Nothing that was asked of a worker gets an answer any more. */
	private stop(lane: Lane, problem?: string): void {
		this.workers.get(lane)?.terminate();
		this.workers.delete(lane);
		for (const [id, { key, lane: own }] of this.asked) {
			if (own !== lane) continue;
			this.asked.delete(id);
			if (problem === undefined) this.states.delete(key);
			else this.states.set(key, { state: 'failed', problem });
		}
	}
}
