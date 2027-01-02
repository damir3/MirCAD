import type { CamMachine } from '../cam/camMachine';
import { machineSpeeds, usualProfile } from '../cam/camMachine';
import type { CamProgram, CamSetup } from '../cam/camData';
import type { PlannedJob } from '../cam/camJob';
import type { CamOperation } from '../cam/camOperation';
import { CamPaths, type OperationPath } from '../cam/camPaths';
import { CamPlans, type PlannedSetup } from '../cam/camPlans';
import type { CamTool } from '../cam/camTool';
import { GcodeFiles } from '../cam/gcodeFile';
import { playedFile, programProblem } from '../cam/gcodePlay';
import { fromZero } from '../cam/setupGeometry';
import { unpackEvents, type SimulationEvent } from '../cam/simEvents';
import { simulationProgram, type SimulationProgram } from '../cam/simProgram';
import { SimulationRun } from '../cam/simulation';
import type { PartBuild } from '../partBuildService';
import { AgentError } from './protocol';

/** The threads that Manufacture works on. */
export interface CamWorkers {
	/** One that makes toolpaths. */
	startPaths(): Worker;
	/** One that plays toolpaths on a stock. */
	startSimulation(): Worker;
}

export interface MadeOperation {
	operation: CamOperation;
	tool?: CamTool;
	planned: PlannedJob;
	/** Absent when something is wrong. */
	path?: OperationPath;
	problems: string[];
}

export interface MadeSetup extends PlannedSetup {
	setup: CamSetup;
	build: PartBuild;
	/** All of them, suppressed ones too, which are not worked out. */
	made: MadeOperation[];
}

export interface PlayedProgram {
	events: SimulationEvent[];
	/** On how many mm² of how many there is material left, and how thick it is at most, in mm. */
	left: { area: number; whole: number; thickness: number };
	/** The distance between the rays of the stock, in mm. */
	step: number;
	/** What there is of the stock at the moment that was asked for, in mm³. */
	volume: number;
}

/** What is given out of a setup, without those operations that are suppressed or have no toolpath. */
export const readyOperations = ({ made }: MadeSetup) => made.flatMap(({ operation, tool, path }) => tool && path && !operation.suppressed
	? [{ id: operation.id, name: operation.name, tool, path, operation }] : []);

export const setupMachine = (setup: CamSetup): CamMachine => setup.machine ?? usualProfile;

/** Works out toolpaths and plays programs for an agent, apart from what Manufacture shows. */
export class CamWork {
	/** Programs from files as they are read. */
	readonly files = new GcodeFiles();
	private readonly plans: CamPlans;
	private readonly waiting = new Set<() => void>();

	constructor(private readonly workers: CamWorkers) {
		this.plans = new CamPlans(new CamPaths(() => workers.startPaths(), () => {
			const waiting = [...this.waiting];
			this.waiting.clear();
			for (const wake of waiting) wake();
		}));
	}

	/** A setup on a built part, without its toolpaths. */
	setup(setup: CamSetup, build: PartBuild): PlannedSetup {
		return this.plans.setup(setup, build);
	}

	/** A setup with the toolpaths of all its operations. They are made at once, each in its turn. */
	async made(setup: CamSetup, tools: readonly CamTool[], build: PartBuild): Promise<MadeSetup> {
		for (;;) {
			const plans = setup.operations.map(operation => ({ operation, plan: operation.suppressed ? undefined : this.plans.operation(setup, operation, tools, build) }));
			if (!plans.some(({ plan }) => plan?.path?.state === 'making')) {
				return {
					...this.plans.setup(setup, build), setup, build,
					made: plans.map(({ operation, plan }) => ({
						operation, tool: tools.find(({ id }) => id === operation.tool), planned: plan?.planned ?? { jobs: [], walls: [], holes: [], heights: {}, problems: [], notes: [] },
						...(plan?.path?.state === 'ready' ? { path: plan.path.path } : {}), problems: [...plan?.planned.problems ?? [], ...(plan?.path?.state === 'failed' ? [plan.path.problem] : [])],
					})),
				};
			}
			await new Promise<void>(resolve => this.waiting.add(resolve));
		}
	}

	/** The program of a setup, with its times. It can be played once. */
	program(made: MadeSetup, tolerance: number): SimulationProgram {
		const program = simulationProgram(made.geometry, made.build, readyOperations(made), tolerance, machineSpeeds(setupMachine(made.setup)));
		if (!program) throw new AgentError('unavailable', made.geometry.problems[0] ?? `${made.setup.name} has no operation with a toolpath.`);
		return program;
	}

	/** A program from a file on the stock of a setup. It can be played once. */
	file({ geometry, build, setup }: MadeSetup, chosen: CamProgram, tools: readonly CamTool[], tolerance: number): SimulationProgram {
		const file = this.files.get(chosen), problem = programProblem(file, chosen, tools);
		if (problem) throw new AgentError('unavailable', `${chosen.name} cannot be played. ${problem}${file.moves.length ? ' Set tools with edit_program of edit_cam.' : ''}`);
		const played = geometry.stock && playedFile(file, chosen, tools, fromZero(geometry.stock, geometry).max[2]);
		const program = played && simulationProgram(geometry, build, played.paths, tolerance, machineSpeeds(setupMachine(setup)), played.source);
		if (!program) throw new AgentError('unavailable', geometry.problems[0] ?? `${setup.name} has no stock.`);
		return program;
	}

	/** Plays a whole program and checks it, then goes back to a place among its moves. */
	play(program: SimulationProgram, place = program.moves.length, signal?: AbortSignal): Promise<PlayedProgram> {
		return new Promise((resolve, reject) => {
			let found: Omit<PlayedProgram, 'volume'> | undefined;
			const finish = (done: () => void) => {
				signal?.removeEventListener('abort', cancel);
				run.close();
				done();
			};
			const cancel = () => finish(() => reject(new AgentError('failed', 'Cancelled.')));
			const run = new SimulationRun(() => this.workers.startSimulation(), {
				view: (position, _chunks, _first, volume) => {
					if (!found || volume === undefined) return;
					const result = { ...found, volume };
					if (Math.abs(position - place) < 1e-9) finish(() => resolve(result));
					else run.seek(place);
				},
				progress: () => {},
				ready: (events, left, step) => {
					const [area, whole, thickness] = left;
					found = { events: unpackEvents(events, left, program.moves.length, program.operations.length), left: { area, whole, thickness }, step };
				},
				failed: problem => finish(() => reject(new AgentError('unavailable', `The simulation stopped: ${problem}`))),
			});
			if (signal?.aborted) return cancel();
			signal?.addEventListener('abort', cancel, { once: true });
			run.start(program.job);
		});
	}
}
