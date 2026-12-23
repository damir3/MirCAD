import { candidatePairs, interferenceRequest, interferences, touchVolume, type Interference, type PlacedBody } from './assemblyInterference';
import { button, element, input, select } from './dom';
import { mircadIcons } from './icons';
import type { InterferencePair, InterferenceResult } from './modelProtocol';
import type { Overlap } from './overlapLayer';
import { treeRow } from './treeRow';

/** What a check covers. */
export interface InterferenceBodies {
	bodies: PlacedBody[];
	/** The components covered, also those without a body to check. */
	components: number[];
	/** What the results depend on; once it differs they are out of date. */
	key: string;
	/** How many bodies could not be checked. */
	skipped: number;
}

export interface InterferenceHost {
	/** What the results belong to, as the panel names it. */
	subject: 'assembly' | 'model';
	/** The bodies to check, all or only the selected; a message when there is nothing to check. */
	collect(selected: boolean): InterferenceBodies | string | Promise<InterferenceBodies | string>;
	/** The key of what was checked as it is now; undefined when some components are gone. */
	currentKey(checked: InterferenceBodies): string | undefined;
	check(records: Uint8Array[], pairs: InterferencePair[], options: { signal?: AbortSignal; progress?(done: number): void }): Promise<InterferenceResult[]>;
	label(end: Interference['a']): string;
	showOverlaps(overlaps: Overlap[]): void;
	/** Select the pair's two sides. */
	select(entry: Interference): void;
	fit(): void;
	close(): void;
}

interface InterferenceState {
	running?: AbortController;
	progress?: { done: number; total: number };
	/** What the check saw, for filtering again when Include touching changes. */
	checked?: InterferenceBodies & { pairs: [number, number][]; results: InterferenceResult[] };
	found?: Interference[];
	focused?: number;
	error?: string;
}

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });

/**
 * The Interference panel: finds the bodies that share material, lists the pairs and shows where
 * they overlap. Its elements' ids start with `prefix`.
 */
export class InterferenceTool {
	readonly panel: HTMLElement;
	private readonly scope: HTMLSelectElement;
	private readonly touching: HTMLInputElement;
	private readonly status: HTMLElement;
	private readonly results: HTMLElement;
	private readonly run: HTMLButtonElement;
	/** The last check, and one that runs, while the panel is open. */
	private state: InterferenceState | undefined;

	constructor(prefix: string, private readonly host: InterferenceHost) {
		const form = element<HTMLFormElement>(`${prefix}-panel`);
		this.panel = form;
		this.scope = select(`${prefix}-scope`);
		this.touching = input(`${prefix}-touching`);
		this.status = element(`${prefix}-status`);
		this.results = element(`${prefix}-results`);
		this.run = button(`${prefix}-run`);
		form.onsubmit = event => {
			event.preventDefault();
			if (this.state?.running) this.state.running.abort();
			else void this.check();
		};
		button(`${prefix}-close`).onclick = () => host.close();
		this.touching.onchange = () => this.filter();
		this.scope.onchange = () => this.refresh();
	}

	get active(): boolean {
		return this.state !== undefined;
	}

	/** Start afresh; `selected` checks only the selection. */
	open(selected: boolean): void {
		this.scope.value = selected ? 'selected' : 'all';
		this.state = {};
	}

	close(): void {
		if (!this.state) return;
		this.state.running?.abort();
		this.state = undefined;
		this.host.showOverlaps([]);
	}

	private async check(): Promise<void> {
		const state = this.state;
		if (!state || state.running) return;
		const controller = new AbortController();
		Object.assign(state, { running: controller, progress: undefined, error: undefined });
		try {
			const collecting = this.host.collect(this.scope.value === 'selected');
			if (collecting instanceof Promise) this.refresh();
			const collected = await collecting;
			if (this.state !== state) return;
			controller.signal.throwIfAborted();
			if (typeof collected === 'string') {
				state.error = collected;
				return;
			}
			const pairs = candidatePairs(collected.bodies);
			state.focused = undefined;
			state.progress = { done: 0, total: pairs.length };
			this.refresh();
			const request = interferenceRequest(collected.bodies, pairs);
			const results = pairs.length ? await this.host.check(request.records, request.pairs, {
				signal: controller.signal,
				progress: done => {
					if (this.state !== state) return;
					state.progress = { done, total: pairs.length };
					this.refresh();
				},
			}) : [];
			if (this.state !== state) return;
			state.checked = { ...collected, pairs, results };
			this.filter();
		} catch (error) {
			if (this.state !== state) return;
			if (!(error instanceof DOMException && error.name === 'AbortError')) state.error = error instanceof Error ? error.message : String(error);
		} finally {
			if (this.state === state) {
				state.running = undefined;
				state.progress = undefined;
				this.refresh();
			}
		}
	}

	/** Apply Include touching to the last check. */
	private filter(): void {
		const state = this.state;
		if (state?.checked) {
			const { bodies, pairs, results } = state.checked;
			state.found = interferences(bodies, pairs, results, this.touching.checked);
			state.focused = state.found.length && state.found[0].mesh ? 0 : undefined;
			this.showOverlaps();
		}
		this.refresh();
	}

	private get stale(): boolean {
		const checked = this.state?.checked;
		return checked !== undefined && this.host.currentKey(checked) !== checked.key;
	}

	/** Draw the shared volumes while they are up to date. */
	showOverlaps(): void {
		const state = this.state;
		this.host.showOverlaps(!state?.found || this.stale ? []
			: state.found.flatMap((entry, index) => entry.mesh ? [{ mesh: entry.mesh, focused: index === state.focused }] : []));
	}

	private focus(index: number): void {
		const state = this.state;
		const entry = state?.found?.[index];
		if (!state || !entry) return;
		state.focused = index;
		this.host.select(entry);
		this.refresh();
		this.showOverlaps();
		if (entry.mesh && !this.stale) this.host.fit();
	}

	private message(state: InterferenceState, stale: boolean): string {
		if (state.running) {
			const { done, total } = state.progress ?? { done: 0, total: 0 };
			return total ? `Checking ${done} of ${total} pairs that come close…` : 'Checking…';
		}
		if (state.error) return state.error;
		if (!state.checked) return 'Press Compute to check.';
		const found = state.found ?? [];
		const failed = found.filter(entry => entry.failure).length;
		const overlapping = found.filter(entry => !entry.failure && entry.volume >= touchVolume).length;
		const touching = found.length - failed - overlapping;
		const { skipped } = state.checked;
		return [
			...stale ? [`Out of date: the ${this.host.subject} changed.`] : [],
			...overlapping ? [`${overlapping} ${overlapping === 1 ? 'pair shares' : 'pairs share'} material.`] : [],
			...touching ? [`${touching} ${touching === 1 ? 'pair touches' : 'pairs touch'}.`] : [],
			...overlapping || touching ? [] : ['No interference.'],
			...failed ? [`${failed} ${failed === 1 ? 'pair' : 'pairs'} could not be checked.`] : [],
			...skipped ? [`${skipped} ${skipped === 1 ? 'body was' : 'bodies were'} left out.`] : [],
		].join(' ');
	}

	/** Show the state in the panel. */
	refresh(): void {
		const state = this.state;
		if (!state || this.panel.hidden) return;
		const { stale } = this;
		this.status.textContent = this.message(state, stale);
		this.status.toggleAttribute('data-stale', stale && !state.running);
		this.run.textContent = state.running ? 'Cancel' : state.checked ? 'Compute Again' : 'Compute';
		this.scope.disabled = Boolean(state.running);
		this.results.replaceChildren(...(state.running ? [] : state.found ?? []).map((entry, index) => {
			const meta = entry.failure ? 'Not checked' : entry.volume < touchVolume ? 'Touching' : `${number.format(entry.volume)} mm³`;
			const { row, main } = treeRow(`${this.host.label(entry.a)} ↔ ${this.host.label(entry.b)}`, mircadIcons.interference, index === state.focused, meta);
			row.setAttribute('role', 'listitem');
			main.title = entry.failure ?? (entry.mesh ? 'Show where they overlap' : 'Select the two');
			main.onclick = () => this.focus(index);
			return row;
		}));
	}
}
