import type { Simulation } from '../../../web/pkg/mircad_cam.js';
import type { SimulationJob } from './simProgram';
import type { SimulationAnswer, SimulationQuestion, StockChunk } from './simulation';

/** About a fiftieth of a second of work, so that a new question is heard soon. */
const portion = 2_000_000;
/** How often the stock shows on a long way, in ms. */
const showEvery = 200;

/** Answers questions about one program after another. It is what the worker runs, without the worker around it. */
export class SimulationPlayer {
	private simulation: Simulation | undefined;
	private run = 0;
	private count = 0;
	private checked = false;
	private target = 0;
	private going = false;

	constructor(
		private readonly make: (job: SimulationJob) => Simulation,
		private readonly tell: (answer: SimulationAnswer, transfer: ArrayBuffer[]) => void,
		/** Lets new questions in. */
		private readonly pause: () => Promise<void>,
	) {}

	ask(question: SimulationQuestion): void {
		if (question.kind === 'start') {
			this.run = question.run;
			this.simulation?.free();
			this.simulation = undefined;
			try {
				this.simulation = this.make(question.job);
			} catch (error) {
				return this.fail(error);
			}
			this.count = question.job.moves.length / 8;
			this.checked = false;
			this.target = this.count;
		} else if (question.run === this.run) {
			this.target = question.position;
		}
		if (this.simulation && !this.going) void this.go();
	}

	private fail(error: unknown): void {
		this.simulation = undefined;
		this.tell({ kind: 'failed', run: this.run, problem: error instanceof Error ? error.message : String(error) }, []);
	}

	private async go(): Promise<void> {
		this.going = true;
		let shown = performance.now();
		while (this.simulation) {
			const { simulation, run } = this;
			try {
				// The first time everything is played to its end, and checked on the way.
				const done = simulation.seek(this.checked ? this.target : this.count, portion);
				if (done || performance.now() - shown > showEvery) {
					if (!this.checked) this.tell({ kind: 'events', run, position: simulation.position(), events: simulation.events() }, []);
					if (done && !this.checked) {
						this.checked = true;
						this.tell({ kind: 'ready', run, events: simulation.events(), left: simulation.left(), step: simulation.step() }, []);
					}
					this.show(simulation, done);
					shown = performance.now();
				}
				if (done) break;
			} catch (error) {
				this.fail(error);
				break;
			}
			await this.pause();
		}
		this.going = false;
	}

	private show(simulation: Simulation, done: boolean): void {
		const chunks = Array.from(simulation.changed(), (index): StockChunk => {
			const surface = simulation.surface(index);
			const chunk = { index, positions: surface.positions(), indices: surface.indices(), operations: surface.operations(), bands: surface.bands() };
			surface.free();
			return chunk;
		});
		this.tell(
			{ kind: 'view', run: this.run, position: simulation.position(), chunks, done, ...(done ? { volume: simulation.volume() } : {}) },
			chunks.flatMap(({ positions, indices, operations, bands }) => [positions, indices, operations, bands].map(({ buffer }) => buffer as ArrayBuffer)),
		);
	}
}

export function startSimulation(Made: typeof Simulation, { stock, solid, tools, moves, bodies, part, tolerance, fixtures }: SimulationJob): Simulation {
	const simulation = new Made(stock, solid, 0, tools, moves);
	simulation.check(bodies, part, tolerance, fixtures);
	return simulation;
}
