import type { SimulationJob } from './simProgram';

/** A piece of the surface of the stock. */
export interface StockChunk {
	index: number;
	positions: Float32Array;
	indices: Uint32Array;
	/** The operation that left each vertex: 0 is the stock itself, 1 the first operation. */
	operations: Uint16Array;
	/** How each vertex lies to the part: see `cam/src/compare.rs`. */
	bands: Int8Array;
}

export type SimulationQuestion =
	| { kind: 'start'; run: number; job: SimulationJob }
	| { kind: 'seek'; run: number; position: number };

/** What the worker tells: what changed of the stock on the way, and at the end of the first time what was found. */
export type SimulationAnswer =
	/** `done` when this is the place that was asked for. `volume` is what there is of the stock then, in mm³. */
	| { kind: 'view'; run: number; position: number; chunks: StockChunk[]; done: boolean; volume?: number }
	| { kind: 'events'; run: number; position: number; events: Float64Array }
	| { kind: 'ready'; run: number; events: Float64Array; left: Float64Array; step: number }
	| { kind: 'failed'; run: number; problem: string };

export interface SimulationCallbacks {
	/** The stock at a place among the moves. The first of a program comes with all its chunks. */
	view(position: number, chunks: readonly StockChunk[], first: boolean, volume?: number): void;
	/** What was found up to a place, while the program is played for the first time. */
	progress(position: number, events: Float64Array): void;
	ready(events: Float64Array, left: Float64Array, step: number): void;
	failed(problem: string): void;
}

/** Plays a program in a worker of its own. */
export class SimulationRun {
	private worker: Worker | undefined;
	private run = 0;
	private first = true;
	private wanted: number | undefined;
	private asked = false;

	constructor(private readonly startWorker: () => Worker, private readonly callbacks: SimulationCallbacks) {}

	/** Whether the stock is still on its way to the last place. */
	get busy(): boolean {
		return this.asked;
	}

	/** Play a whole program and check it. What was played before is given up. */
	start(job: SimulationJob): void {
		this.run++;
		this.first = true;
		this.asked = true;
		this.wanted = undefined;
		this.send({ kind: 'start', run: this.run, job }, [job.stock, job.solid, job.tools, job.moves, job.bodies, job.part, job.fixtures].map(({ buffer }) => buffer as ArrayBuffer));
	}

	/** Show the stock at another place. Only the last one that was asked for counts. */
	seek(position: number): void {
		this.wanted = position;
		if (!this.asked) this.next();
	}

	close(): void {
		this.worker?.terminate();
		this.worker = undefined;
		this.asked = false;
		this.wanted = undefined;
		this.run++;
	}

	private next(): void {
		const { wanted } = this;
		this.asked = wanted !== undefined;
		if (wanted === undefined) return;
		this.wanted = undefined;
		this.send({ kind: 'seek', run: this.run, position: wanted });
	}

	private send(question: SimulationQuestion, transfer: ArrayBuffer[] = []): void {
		try {
			this.running().postMessage(question, transfer);
		} catch (error) {
			this.fail(error instanceof Error ? error.message : String(error));
		}
	}

	private fail(problem: string): void {
		this.close();
		this.callbacks.failed(problem);
	}

	private running(): Worker {
		if (this.worker) return this.worker;
		const worker = this.startWorker();
		worker.onmessage = ({ data }: MessageEvent<SimulationAnswer>) => {
			if (data.run !== this.run) return;
			switch (data.kind) {
				case 'view': {
					const { first } = this;
					this.first = false;
					this.callbacks.view(data.position, data.chunks, first, data.volume);
					if (data.done) this.next();
					return;
				}
				case 'events': return this.callbacks.progress(data.position, data.events);
				case 'ready': return this.callbacks.ready(data.events, data.left, data.step);
				case 'failed': return this.fail(data.problem);
			}
		};
		worker.onerror = event => {
			event.preventDefault();
			this.fail('The simulation stopped. The stock may be too large for it.');
		};
		return this.worker = worker;
	}
}
