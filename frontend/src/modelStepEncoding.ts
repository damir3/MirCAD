import type { ModelStep } from './modelProtocol';

export type EncodedModelStep = string | { id: number; record: Uint8Array };

const recordKeys = new WeakMap<Uint8Array, number>();
let nextRecordKey = 1;

export function encodeModelStep(step: ModelStep): EncodedModelStep {
	if (step.kind === 'step_import' && step.record instanceof Uint8Array) {
		return { id: step.id, record: step.record };
	}
	return JSON.stringify(step);
}

function sameEncodedStep(step: EncodedModelStep, candidate: EncodedModelStep): boolean {
	if (step === candidate) return true;
	if (typeof step === 'string' || typeof candidate === 'string' || step.id !== candidate.id) return false;
	return step.record === candidate.record || (step.record.length === candidate.record.length
		&& step.record.every((byte, offset) => byte === candidate.record[offset]));
}

export function sameModelStep(a: ModelStep, b: ModelStep | undefined): boolean {
	return a === b || (b !== undefined && sameEncodedStep(encodeModelStep(a), encodeModelStep(b)));
}

export function matchesStepPrefix(prefix: readonly EncodedModelStep[], steps: readonly EncodedModelStep[]): boolean {
	return prefix.length <= steps.length && prefix.every((step, index) => sameEncodedStep(step, steps[index]));
}

export function modelPreviewKey(steps: readonly ModelStep[], options: unknown): string {
	const keyedSteps = steps.map(step => {
		if (step.kind !== 'step_import' || typeof step.record === 'string') return step;
		let key = recordKeys.get(step.record);
		if (key === undefined) {
			key = nextRecordKey++;
			recordKeys.set(step.record, key);
		}
		return { kind: step.kind, id: step.id, record: key };
	});
	return JSON.stringify([keyedSteps, options]);
}
