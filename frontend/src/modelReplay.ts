import { rebuild_part, type Model } from '../../web/pkg/mircad_kernel.js';
import { matchesStepPrefix, type EncodedModelStep } from './modelStepEncoding';

/** A model of the kernel, with the operations that made it. */
export interface BuiltTimeline {
	part: Model;
	steps: EncodedModelStep[];
}

/** Hears how much of the steps is built, out of `buildSize`. */
export type BuildListener = (built: number) => void;

/** How many operations the steps count as: each body of an import is one, as an import may hold a whole file. */
export function buildSize(steps: readonly EncodedModelStep[]): number {
	return steps.reduce((size, step) => size + (typeof step === 'string' ? 1 : step.records.length), 0);
}

export function appendStep(part: Model, step: EncodedModelStep, progress?: BuildListener): string | undefined {
	if (typeof step !== 'string') return part.append_native_step(step.id, step.records, progress);
	const failure = part.append_step(step);
	if (failure === undefined) progress?.(1);
	return failure;
}

export function rebuildPart(steps: readonly EncodedModelStep[], progress?: BuildListener): Model {
	const records: Uint8Array[] = [];
	const operations = steps.map(step => {
		if (typeof step === 'string') return step;
		records.push(...step.records);
		return JSON.stringify({ kind: 'native_import', id: step.id, count: step.records.length });
	});
	return rebuild_part(`[${operations.join(',')}]`, records.length ? records : undefined, progress);
}

/** Builds a model, going on from `base` if that begins it. The base is used up: it becomes the result, or is freed. */
export function replaySteps(base: BuiltTimeline | undefined, steps: readonly EncodedModelStep[], progress?: BuildListener): { part: Model; failure?: string } {
	if (!base || !matchesStepPrefix(base.steps, steps)) {
		base?.part.free();
		const part = rebuildPart(steps, progress);
		return { part, failure: part.failure() };
	}
	const { part } = base;
	try {
		let before = buildSize(base.steps);
		for (const step of steps.slice(base.steps.length)) {
			const failure = appendStep(part, step, progress && (built => progress(before + built)));
			if (failure !== undefined) return { part, failure };
			before += buildSize([step]);
		}
		return { part };
	} catch (error) {
		part.free();
		throw error;
	}
}

/** Keeps the last model it was asked for, to go on from when the next one only has more operations. */
export class ModelReplay {
	private base?: BuiltTimeline;

	/** How many of the operations are built already; nothing when it would have to start again. */
	reach(steps: readonly EncodedModelStep[]): number | undefined {
		return this.base && matchesStepPrefix(this.base.steps, steps) ? this.base.steps.length : undefined;
	}

	/** Takes a model that begins the steps, to go on from it, if it goes further than its own. Returns whether it did. */
	adopt(base: BuiltTimeline, steps: readonly EncodedModelStep[]): boolean {
		if (!matchesStepPrefix(base.steps, steps) || base.steps.length <= (this.reach(steps) ?? 0)) return false;
		this.clear();
		this.base = base;
		return true;
	}

	/** Runs `use` on the model that the steps make. The model is not its own to keep. */
	run<T>(steps: EncodedModelStep[], use: (part: Model, failure?: string) => T, progress?: BuildListener): T {
		const { base } = this;
		this.base = undefined;
		const { part, failure } = replaySteps(base, steps, progress);
		if (failure === undefined && part.has_part()) this.base = { part, steps };
		try {
			return use(part, failure);
		} finally {
			if (this.base?.part !== part) part.free();
		}
	}

	clear(): void {
		this.base?.part.free();
		this.base = undefined;
	}
}
