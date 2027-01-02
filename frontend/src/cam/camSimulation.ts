import type { PartBuild } from '../partBuildService';
import type { CamOperation } from './camOperation';
import type { OperationPath } from './camPaths';
import type { MachineSpeeds } from './camTime';
import type { CamTool } from './camTool';
import type { CamView } from './camView';
import type { PlayedFile } from './gcodePlay';
import type { WrongLines } from './programText';
import type { SetupGeometry } from './setupGeometry';
import { playSpeeds, SimulationBar, type SimulationStep } from './simBar';
import { isCollision, unpackEvents, eventText, type SimulationEvent } from './simEvents';
import { SimulationPanel, toolText, type SimulationShows } from './simPanel';
import { lineEnd, moveIndex, positionAt, programKey, simulationProgram, timeAt, tipAt, type PlayedPath, type SimulationProgram } from './simProgram';
import type { SimulationColors } from './simView';
import { SimulationRun } from './simulation';

/** An operation of the setup that is played. */
export interface SimulatedOperation {
	operation: CamOperation;
	tool?: CamTool;
	/** Its toolpath, when it is ready. */
	path?: OperationPath;
	/** Why it will not get one. */
	problem?: string;
}

export interface SimulatedSetup {
	id: number;
	name: string;
	/** Absent until the part is built. */
	geometry?: SetupGeometry;
	build?: PartBuild;
	/** How fast its machine is. */
	speeds: MachineSpeeds;
	/** Without those that are suppressed. */
	operations: readonly SimulatedOperation[];
	/** A program from a file, which is played in the place of the operations. */
	program?: SimulatedFile;
}

export interface SimulatedFile {
	id: number;
	name: string;
	/** Absent while it cannot be played: `problem` says why. */
	played?: PlayedFile;
	problem?: string;
	/** The lines that something is wrong with. */
	wrongLines: WrongLines;
}

export interface CamSimulationOptions {
	view(): Pick<CamView, 'simulation'> | undefined;
	startWorker(): Worker;
	/** Something that others show changed: the events, what shows in the view, or whether it is open. */
	changed(): void;
}

const making = 'Making the toolpaths…';
/** How long a whole program should take to play at first, in seconds. */
const usualLength = 40;

/** Plays the program of a setup: the bar, the panel and the stock in the view. */
export class CamSimulation {
	private readonly bar: SimulationBar;
	readonly panel: SimulationPanel;
	private readonly run: SimulationRun;
	private opened = false;
	private setup: SimulatedSetup | undefined;
	private program: SimulationProgram | undefined;
	/** What the program that is played was made of. */
	private key = '';
	private waiting: string | undefined;
	private failed: string | undefined;
	private checked = 0;
	private step: number | undefined;
	private events: readonly SimulationEvent[] = [];
	private event: SimulationEvent | undefined;
	private tolerance = 0.1;
	private shows: SimulationShows = { stock: true, part: false, path: false, tool: true, holder: true };
	/** Where the stock should be, among the moves, and when that is. */
	private position = 0;
	private time = 0;
	private playing = false;
	private speed: number = 10;
	private frame = 0;
	private lastFrame = 0;
	private waitingFor: (() => void)[] = [];

	constructor(private readonly options: CamSimulationOptions) {
		this.bar = new SimulationBar({
			step: step => this.take(step),
			play: () => this.setPlaying(!this.playing),
			seek: time => this.program && this.goTo(positionAt(this.program, time), time),
			speed: speed => { this.speed = speed; },
			close: () => this.close(),
		});
		document.getElementById('timeline-bar')!.after(this.bar.root);
		this.panel = new SimulationPanel({
			colors: colors => this.options.view()?.simulation.setColors(colors),
			shows: shows => {
				this.shows = shows;
				this.options.view()?.simulation.setShown(shows);
				this.options.changed();
			},
			tolerance: tolerance => {
				if (tolerance === this.tolerance) return;
				this.tolerance = tolerance;
				this.options.changed();
			},
			jump: event => this.jump(event),
			line: line => this.showLine(line),
			close: () => this.close(),
		}, this.shows);
		this.run = new SimulationRun(() => options.startWorker(), {
			view: (position, chunks, first) => {
				const { program } = this;
				if (!program) return;
				this.options.view()?.simulation.show(this.toolAt(position), tipAt(program, position), chunks, first);
				this.syncPanelNow(position);
				this.wake();
			},
			progress: (position, events) => {
				if (!this.program) return;
				this.checked = Math.min(0.99, position / this.program.moves.length);
				this.found(events, new Float64Array());
			},
			ready: (events, left, step) => {
				this.checked = 1;
				this.step = step;
				this.found(events, left);
			},
			failed: problem => {
				this.failed = problem;
				this.setPlaying(false);
				this.syncAll();
				this.options.changed();
				this.wake();
			},
		});
	}

	get isOpen(): boolean {
		return this.opened;
	}

	/** What else shows in the view while it is open. */
	get showing(): Pick<SimulationShows, 'part' | 'path'> | undefined {
		return this.opened ? this.shows : undefined;
	}

	open(): void {
		if (this.opened) return;
		this.opened = true;
		this.bar.root.hidden = this.panel.form.hidden = false;
		this.options.view()?.simulation.setShown(this.shows);
		this.options.view()?.simulation.start();
		this.options.changed();
	}

	close(): void {
		if (!this.opened) return;
		this.opened = false;
		this.setPlaying(false);
		this.forget();
		this.setup = undefined;
		this.bar.root.hidden = this.panel.form.hidden = true;
		this.options.view()?.simulation.stop();
		this.options.changed();
		this.wake();
	}

	/**
	 * Go to a place of the program once it is checked, and wait until the stock shows there. Tells
	 * why it could not.
	 */
	async showAt(position: number, { tolerance, colors, tool }: { tolerance: number; colors: SimulationColors; tool: boolean }): Promise<string | undefined> {
		this.open();
		this.setPlaying(false);
		if (tolerance !== this.tolerance) {
			this.tolerance = tolerance;
			if (this.setup) this.sync(this.setup);
		}
		this.panel.choose(colors, { stock: true, part: false, path: false, tool, holder: tool });
		const settled = async () => {
			while (this.opened && !this.failed && (this.run.busy || this.blocked)) {
				if (this.waiting && this.waiting !== making) return;
				await new Promise<void>(resolve => this.waitingFor.push(resolve));
			}
		};
		await settled();
		this.goTo(position);
		await settled();
		return !this.opened ? 'The simulation was closed.' : this.failed ?? this.waiting;
	}

	private wake(): void {
		// A view is told of before the run hears that it is done.
		queueMicrotask(() => { for (const resolve of this.waitingFor.splice(0)) resolve(); });
	}

	/** The line for the status of the workspace. */
	get status(): [message: string, error: boolean] {
		if (this.failed) return [`Simulation: ${this.failed}`, true];
		if (this.waiting) return [this.waiting, false];
		if (this.checked < 1) return ['Checking the program…', false];
		const collisions = this.events.filter(isCollision).length, others = this.events.length - collisions;
		if (collisions) return [`Simulation: ${collisions} ${collisions === 1 ? 'collision or gouge' : 'collisions or gouges'} found.`, true];
		return [others ? `Simulation: no collisions, ${others} ${others === 1 ? 'note' : 'notes'}.` : 'Simulation: no problems found.', false];
	}

	/** What goes wrong in an operation, if something does. */
	problem(operation: number): string | undefined {
		const index = this.program?.operations.findIndex(({ id }) => id === operation) ?? -1;
		const event = index < 0 ? undefined : this.events.find(event => event.operation === index && isCollision(event));
		return event && eventText(event);
	}

	/** Play the setup as it is now. Nothing starts again while nothing in it changed. */
	sync(setup: SimulatedSetup): void {
		if (!this.opened) return;
		if (setup.id !== this.setup?.id || setup.program?.id !== this.setup.program?.id) this.forget();
		this.setup = setup;
		const { geometry, build, speeds, program: file } = setup, operations = file ? [] : setup.operations;
		const ready: readonly PlayedPath[] = file ? file.played?.paths ?? [] : operations.flatMap(({ operation, tool, path }) => tool && path ? [{ id: operation.id, name: operation.name, tool, path }] : []);
		const unfinished = !geometry || !build || operations.some(({ path, problem }) => !path && !problem);
		this.waiting = unfinished ? making : !geometry.stock ? geometry.problems[0] ?? 'There is no stock.'
			: file?.problem ?? (file ? undefined : !operations.length ? 'The setup has no operations to play.' : !ready.length ? 'No operation has a toolpath.' : undefined);
		if (this.waiting || !geometry || !build) {
			// What was played before shows until the next is ready, unless there is none to come.
			if (!unfinished) this.forget();
			this.setPlaying(false);
		} else {
			const key = programKey(geometry, ready, this.tolerance, speeds);
			if (key !== this.key) {
				this.forget(false);
				this.key = key;
				const program = this.program = simulationProgram(geometry, build, ready, this.tolerance, speeds, file?.played?.source);
				if (program) {
					this.speed = playSpeeds.findLast(speed => program.totals.all / speed > usualLength * 0.7) ?? 1;
					this.bar.setProgram(program);
					this.bar.setSpeed(this.speed);
					this.position = program.moves.length;
					this.time = program.totals.all;
					this.run.start(program.job);
				}
			}
		}
		this.syncAll();
		this.wake();
	}

	/** Go to where a line of the program is done, or the next one that moves the tool. */
	private showLine(line: number): void {
		const source = this.program?.source;
		if (!source || this.blocked) return;
		this.setPlaying(false);
		this.goTo(lineEnd(source, line));
	}

	/** Go to the end of an operation. */
	showOperation(id: number): void {
		const { program } = this, operation = program?.operations.find(entry => entry.id === id);
		if (!operation) return;
		this.setPlaying(false);
		this.goTo(operation.first + operation.count);
	}

	/** Returns whether the key was for the player. */
	keydown(event: KeyboardEvent): boolean {
		if (!this.opened || event.altKey || event.ctrlKey || event.metaKey) return false;
		const { target } = event;
		if (event.key === ' ') {
			// A button that has the focus is pressed with it.
			if (target instanceof Element && target.closest('button, input[type="checkbox"]')) return false;
			this.setPlaying(!this.playing);
			return true;
		}
		const step = ({ ArrowLeft: event.shiftKey ? 'previousOperation' : 'previousMove', ArrowRight: event.shiftKey ? 'nextOperation' : 'nextMove', Home: 'start', End: 'end' } as const)[event.key];
		if (!step) return false;
		this.take(step);
		return true;
	}

	/** Without a program nothing of the last one shows. `clear` takes the stock away at once. */
	private forget(clear = true): void {
		this.run.close();
		this.key = '';
		this.program = undefined;
		this.failed = this.event = this.step = undefined;
		this.events = [];
		this.checked = this.position = this.time = 0;
		this.setPlaying(false);
		this.bar.setProgram(undefined);
		const view = this.options.view()?.simulation;
		view?.mark(undefined);
		if (clear) view?.show(undefined, undefined, [], true);
	}

	private found(events: Float64Array, left: Float64Array): void {
		const { program } = this;
		if (!program) return;
		const count = this.events.length;
		this.events = unpackEvents(events, left, program.moves.length, program.operations.length);
		this.bar.setEvents(program, this.events);
		this.syncAll();
		if (this.checked >= 1 || count !== this.events.length) this.options.changed();
	}

	private get blocked(): string | undefined {
		return this.failed ?? this.waiting ?? (this.checked < 1 ? 'The program is still being checked.' : undefined);
	}

	private take(step: SimulationStep): void {
		const { program, position } = this;
		if (!program || this.blocked) return;
		this.setPlaying(false);
		const starts = program.operations.map(({ first }) => first), count = program.moves.length;
		const next = {
			start: 0, end: count, previousMove: Math.ceil(position) - 1, nextMove: Math.floor(position) + 1,
			previousOperation: starts.findLast(first => first < position) ?? 0, nextOperation: starts.find(first => first > position) ?? count,
		}[step];
		this.goTo(Math.min(count, Math.max(0, next)));
	}

	private jump(event: SimulationEvent): void {
		if (this.blocked) return;
		this.setPlaying(false);
		this.goTo(event.at);
		this.event = event;
		this.options.view()?.simulation.mark(event.place);
		this.syncAll();
	}

	private goTo(position: number, time?: number): void {
		const { program } = this;
		if (!program || this.blocked) return;
		this.position = position;
		this.time = time ?? timeAt(program, position);
		if (this.event) {
			this.event = undefined;
			this.options.view()?.simulation.mark(undefined);
			this.syncAll();
		}
		this.run.seek(position);
		this.syncBar();
	}

	private setPlaying(next: boolean): void {
		if (next && (!this.program || this.blocked)) return;
		if (next === this.playing) return;
		this.playing = next;
		cancelAnimationFrame(this.frame);
		if (next) {
			if (this.time >= this.program!.totals.all) this.goTo(0, 0);
			this.lastFrame = performance.now();
			this.frame = requestAnimationFrame(now => this.advance(now));
		}
		this.syncBar();
	}

	private advance(now: number): void {
		const { program } = this;
		if (!this.playing || !program) return;
		this.frame = requestAnimationFrame(next => this.advance(next));
		// The stock has to get there first, so that nothing is passed over on a slow computer.
		if (this.run.busy) return;
		const time = Math.min(program.totals.all, this.time + Math.min(250, Math.max(0, now - this.lastFrame)) / 1000 * this.speed);
		this.lastFrame = now;
		this.goTo(positionAt(program, time), time);
		if (time >= program.totals.all) this.setPlaying(false);
	}

	private toolAt(position: number): CamTool | undefined {
		const { program } = this, move = program?.moves[moveIndex(position)];
		return move && program!.operations[move.operation].tool;
	}

	private syncBar(): void {
		this.bar.sync(this.time, this.program?.totals.all ?? 0, this.playing, this.blocked);
	}

	private syncPanelNow(position: number): void {
		const { program } = this;
		if (!program) return;
		const move = program.moves[moveIndex(position)], made = move && program.operations[move.operation];
		const source = program.source?.moves[moveIndex(position)];
		const speed = source?.speed ?? (made && this.setup?.operations.find(entry => entry.operation.id === made.id)?.operation.speed);
		this.panel.syncNow(speed, made?.name ?? '', move, tipAt(program, position), made ? toolText(made.tool) : '', position > 0 ? source?.line : undefined);
	}

	private syncAll(): void {
		const { setup } = this;
		if (!this.opened || !setup) return;
		this.panel.sync({
			setup: setup.program?.name ?? setup.name, wrongLines: setup.program?.wrongLines, program: this.program, waiting: this.waiting, failed: this.failed, checked: this.checked, events: this.events, event: this.event,
			skipped: this.waiting || setup.program ? [] : setup.operations.flatMap(({ operation, problem }) => problem ? [`${operation.name} is left out: ${problem}`] : []), tolerance: this.tolerance, step: this.step,
		});
		this.syncBar();
	}
}
