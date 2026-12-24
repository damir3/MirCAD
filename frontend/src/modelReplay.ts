import { rebuild_part, type Model } from '../../web/pkg/mircad_kernel.js';
import { matchesStepPrefix, type EncodedModelStep } from './modelStepEncoding';

/** A model of the kernel, with the operations that made it. */
export interface BuiltTimeline {
	part: Model;
	steps: EncodedModelStep[];
}

export function appendStep(part: Model, step: EncodedModelStep): string | undefined {
	return typeof step === 'string' ? part.append_step(step) : part.append_native_step(step.id, step.records);
}

export function rebuildPart(steps: readonly EncodedModelStep[]): Model {
	const records: Uint8Array[] = [];
	const operations = steps.map(step => {
		if (typeof step === 'string') return step;
		records.push(...step.records);
		return JSON.stringify({ kind: 'native_import', id: step.id, count: step.records.length });
	});
	return rebuild_part(`[${operations.join(',')}]`, records.length ? records : undefined);
}

/** Builds a model, going on from `base` if that begins it. The base is used up: it becomes the result, or is freed. */
export function replaySteps(base: BuiltTimeline | undefined, steps: readonly EncodedModelStep[]): { part: Model; failure?: string } {
	if (!base || !matchesStepPrefix(base.steps, steps)) {
		base?.part.free();
		const part = rebuildPart(steps);
		return { part, failure: part.failure() };
	}
	const { part } = base;
	try {
		for (const step of steps.slice(base.steps.length)) {
			const failure = appendStep(part, step);
			if (failure !== undefined) return { part, failure };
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

	/** Runs `use` on the model that the steps make. The model is not its own to keep. */
	run<T>(steps: EncodedModelStep[], use: (part: Model, failure?: string) => T): T {
		const { base } = this;
		this.base = undefined;
		const { part, failure } = replaySteps(base, steps);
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
