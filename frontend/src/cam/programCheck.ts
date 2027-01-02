import type { PartBuild } from '../partBuildService';
import type { MachineSpeeds } from './camTime';
import type { SetupGeometry } from './setupGeometry';
import { eventText, isCollision, unpackEvents } from './simEvents';
import { simulationProgram, type SimulationProgram } from './simProgram';
import { SimulationRun } from './simulation';

/** What the simulation of a program to be given out takes as the same, in mm. */
export const postTolerance = 0.1;

export type CheckState =
	| { state: 'waiting' }
	/** `done` is from 0 to 1. */
	| { state: 'checking'; done: number }
	/** What breaks something, by operation, and what is only worth a look. */
	| { state: 'ready'; collisions: string[]; notes: string[] }
	| { state: 'failed'; problem: string };

/** Plays a program without showing it, to find what goes wrong before it is given out. */
export class ProgramCheck {
	private readonly run: SimulationRun;
	private made: SimulationProgram | undefined;
	private key = '';
	private current: CheckState = { state: 'waiting' };

	constructor(startWorker: () => Worker, private readonly changed: () => void) {
		this.run = new SimulationRun(startWorker, {
			view: () => {},
			progress: position => this.set({ state: 'checking', done: Math.min(0.99, position / (this.made?.moves.length || 1)) }),
			ready: (events, left) => {
				const program = this.made;
				if (!program) return;
				const found = unpackEvents(events, left, program.moves.length, program.operations.length);
				const text = (collision: boolean) => found.filter(event => isCollision(event) === collision).map(event => event.kind === 'left' ? `${eventText(event)}.` : `${program.operations[event.operation].name}: ${eventText(event)}.`);
				this.set({ state: 'ready', collisions: text(true), notes: text(false) });
			},
			failed: problem => this.set({ state: 'failed', problem }),
		});
	}

	/** What is checked, with its times. */
	get program(): SimulationProgram | undefined {
		return this.made;
	}

	get state(): CheckState {
		return this.current;
	}

	/** Check a program, unless it is the one that was checked last. */
	start(key: string, geometry: SetupGeometry, build: PartBuild, paths: Parameters<typeof simulationProgram>[2], tolerance: number, speeds: MachineSpeeds): void {
		if (key === this.key) return;
		this.stop();
		this.key = key;
		const program = this.made = simulationProgram(geometry, build, paths, tolerance, speeds);
		this.current = program ? { state: 'checking', done: 0 } : { state: 'failed', problem: geometry.problems[0] ?? 'There is no stock.' };
		if (program) this.run.start(program.job);
	}

	/** Give up what is running. What was found is forgotten too. */
	stop(): void {
		this.run.close();
		this.key = '';
		this.made = undefined;
		this.current = { state: 'waiting' };
	}

	private set(state: CheckState): void {
		this.current = state;
		this.changed();
	}
}
