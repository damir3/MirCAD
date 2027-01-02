import { setBlocked } from '../blocked';
import { mircadIcons } from '../icons';
import { clockText } from './camTime';
import { isCollision, type SimulationEvent } from './simEvents';
import { timeAt, type SimulationProgram } from './simProgram';
import { operationColor } from './simView';

export type SimulationStep = 'start' | 'previousOperation' | 'previousMove' | 'nextMove' | 'nextOperation' | 'end';

export interface SimulationBarCallbacks {
	step(step: SimulationStep): void;
	play(): void;
	/** Show another time, in seconds. */
	seek(time: number): void;
	speed(speed: number): void;
	close(): void;
}

export const playSpeeds = [1, 2, 5, 10, 20, 50, 100, 200, 500] as const;

const steps: Record<SimulationStep, [icon: string, label: string, key: string]> = {
	start: [mircadIcons.timelineStart, 'To the start', 'Home'],
	previousOperation: [mircadIcons.camPreviousOperation, 'Previous operation', 'Shift+←'],
	previousMove: [mircadIcons.timelinePrev, 'Previous move', '←'],
	nextMove: [mircadIcons.timelineNext, 'Next move', '→'],
	nextOperation: [mircadIcons.camNextOperation, 'Next operation', 'Shift+→'],
	end: [mircadIcons.timelineEnd, 'To the end', 'End'],
};

/** The player under the view: what is done when, and where it goes wrong. */
export class SimulationBar {
	readonly root = document.createElement('section');
	private readonly buttons = new Map<SimulationStep, HTMLButtonElement>();
	private readonly playButton: HTMLButtonElement;
	private readonly track: HTMLInputElement;
	private readonly parts: HTMLElement;
	private readonly marks: HTMLElement;
	private readonly clock: HTMLOutputElement;
	private readonly speed: HTMLSelectElement;

	constructor(private readonly callbacks: SimulationBarCallbacks) {
		this.root.className = 'cad-timeline cam-sim-bar manufacture-only';
		this.root.setAttribute('aria-label', 'Simulation');
		this.root.hidden = true;
		const stepButton = (step: SimulationStep) => `<button class="timeline-transport-btn" type="button" data-step="${step}">${steps[step][0]}</button>`;
		this.root.innerHTML = `
			<div class="timeline-transport" role="group" aria-label="Playback">
				${stepButton('start')}${stepButton('previousOperation')}${stepButton('previousMove')}
				<button class="timeline-transport-btn" type="button" data-play aria-pressed="false"></button>
				${stepButton('nextMove')}${stepButton('nextOperation')}${stepButton('end')}
			</div>
			<div class="timeline-divider" aria-hidden="true"></div>
			<div class="cam-sim-track">
				<div class="cam-sim-parts" aria-hidden="true"></div>
				<input class="cam-sim-range" type="range" min="0" max="1" step="any" value="0" aria-label="Time">
				<div class="cam-sim-marks" aria-hidden="true"></div>
			</div>
			<output class="cam-sim-clock"></output>
			<select class="mircad-field" aria-label="Speed" title="How much faster than the machine">
				${playSpeeds.map(speed => `<option value="${speed}">${speed}×</option>`).join('')}
			</select>
			<button class="timeline-transport-btn" type="button" data-close title="Close the simulation (Esc)" aria-label="Close the simulation">×</button>`;
		const find = <T extends HTMLElement>(selector: string) => this.root.querySelector<T>(selector)!;
		for (const button of Array.from(this.root.querySelectorAll<HTMLButtonElement>('[data-step]'))) {
			const step = button.dataset.step as SimulationStep;
			button.setAttribute('aria-label', steps[step][1]);
			button.onclick = () => this.callbacks.step(step);
			this.buttons.set(step, button);
		}
		this.playButton = find('[data-play]');
		this.track = find('.cam-sim-range');
		this.parts = find('.cam-sim-parts');
		this.marks = find('.cam-sim-marks');
		this.clock = find('output');
		this.speed = find('select');
		this.playButton.onclick = () => this.callbacks.play();
		this.track.oninput = () => this.callbacks.seek(this.track.valueAsNumber);
		this.speed.onchange = () => this.callbacks.speed(Number(this.speed.value));
		find<HTMLButtonElement>('[data-close]').onclick = () => this.callbacks.close();
	}

	/** Show a program, or that there is none to play yet. */
	setProgram(program: SimulationProgram | undefined): void {
		const all = program?.totals.all || 1;
		this.track.max = String(all);
		this.parts.replaceChildren(...(program?.operations ?? []).filter(({ count }) => count > 0).map(({ name, first, count }, index) => {
			const part = document.createElement('div');
			const from = program!.starts[first], to = program!.ends[first + count - 1];
			part.style.left = `${from / all * 100}%`;
			part.style.width = `${(to - from) / all * 100}%`;
			part.style.background = operationColor(index);
			part.textContent = name;
			return part;
		}));
		this.setEvents(program, []);
	}

	setEvents(program: SimulationProgram | undefined, events: readonly SimulationEvent[]): void {
		this.marks.replaceChildren(...(program ? events : []).map(event => {
			const mark = document.createElement('span');
			mark.style.left = `${timeAt(program!, event.at) / (program!.totals.all || 1) * 100}%`;
			if (!isCollision(event)) mark.className = 'cam-sim-minor';
			return mark;
		}));
	}

	setSpeed(speed: number): void {
		this.speed.value = String(speed);
	}

	/** `blocked` tells why nothing can be played yet. */
	sync(time: number, total: number, playing: boolean, blocked: string | undefined): void {
		this.track.value = String(time);
		this.track.disabled = blocked !== undefined;
		this.clock.textContent = `${clockText(time)} / ${clockText(total)}`;
		this.track.setAttribute('aria-valuetext', this.clock.textContent);
		const label = playing ? 'Pause' : 'Play';
		if (this.playButton.getAttribute('aria-label') !== label) {
			this.playButton.innerHTML = playing ? mircadIcons.pause : mircadIcons.resume;
			this.playButton.setAttribute('aria-label', label);
			this.playButton.setAttribute('aria-pressed', String(playing));
		}
		setBlocked(this.playButton, blocked, `${label} (Space)`);
		for (const [step, button] of this.buttons) {
			const back = step === 'start' || step === 'previousMove' || step === 'previousOperation';
			const edge = back ? time <= 0 ? 'This is the start.' : undefined : time >= total ? 'This is the end.' : undefined;
			setBlocked(button, blocked ?? edge, `${steps[step][1]} (${steps[step][2]})`);
		}
	}
}
