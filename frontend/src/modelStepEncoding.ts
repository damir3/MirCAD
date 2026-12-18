import type { ModelStep } from './modelProtocol';

export type EncodedModelStep = string | { id: number; records: Uint8Array[] };

const recordKeys = new WeakMap<Uint8Array, number>();
let nextRecordKey = 1;

export function encodeModelStep(step: ModelStep): EncodedModelStep {
	if (step.kind === 'step_import') {
		const { id, records } = step;
		if (records.every(record => record instanceof Uint8Array)) return { id, records: records as Uint8Array[] };
		return JSON.stringify({ kind: step.kind, id, record: records[0] });
	}
	return JSON.stringify(step);
}

function sameEncodedStep(step: EncodedModelStep, candidate: EncodedModelStep): boolean {
	if (step === candidate) return true;
	if (typeof step === 'string' || typeof candidate === 'string' || step.id !== candidate.id
		|| step.records.length !== candidate.records.length) return false;
	return step.records.every((record, index) => {
		const other = candidate.records[index];
		return record === other || (record.length === other.length && record.every((byte, offset) => byte === other[offset]));
	});
}

export function sameModelStep(a: ModelStep, b: ModelStep | undefined): boolean {
	return a === b || (b !== undefined && sameEncodedStep(encodeModelStep(a), encodeModelStep(b)));
}

export function matchesStepPrefix(prefix: readonly EncodedModelStep[], steps: readonly EncodedModelStep[]): boolean {
	return prefix.length <= steps.length && prefix.every((step, index) => sameEncodedStep(step, steps[index]));
}

export function modelPreviewKey(steps: readonly ModelStep[], options: unknown): string {
	const keyedSteps = steps.map(step => {
		if (step.kind !== 'step_import') return step;
		const records = step.records.map(record => {
			if (typeof record === 'string') return record;
			let key = recordKeys.get(record);
			if (key === undefined) {
				key = nextRecordKey++;
				recordKeys.set(record, key);
			}
			return key;
		});
		return { kind: step.kind, id: step.id, records };
	});
	return JSON.stringify([keyedSteps, options]);
}
