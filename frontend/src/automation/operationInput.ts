import type { PartOperation } from './protocol';
import type { Fields, References } from './references';

/** An operation as an agent makes it. */
export interface OperationInput {
	summary: string;
	/** What it takes. */
	fields: Record<string, string>;
	/** Fields that have no default; one of each group. */
	needed: string[][];
	notes?: string;
	/** Operations that make it from an empty part. */
	example: PartOperation[];
	/** The operation with everything at its default. */
	base(input: Fields): Fields;
	/** What the fields given mean for the operation as it is kept; those left out of the result stay as they were given. */
	translate(input: Fields, refs: References, current: Fields): Promise<Fields>;
}

export const pick = 'refs of find_geometry, or a filter with its fields: { "body": 1, "parallelTo": "Z" }, { "near": [0, 0, 10] }; or a list of these';
export const operationFields = {
	operation: 'new (default) makes a body, join adds to one, cut takes from it, intersect keeps what is common.',
	target: 'The body to join, cut or intersect; may be left out when there is one.',
};

export const without = (value: Fields, ...keys: string[]) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/** Solids join, cut or intersect a body, or are a new one. */
export async function solidOperation(input: Fields, refs: References, current: Fields): Promise<Fields> {
	if (input.operation === undefined && input.target === undefined) return {};
	const operation = input.operation ?? current.operation;
	if (operation !== 'new') return { operation, target: await refs.target(input.target ?? current.target) };
	if (input.target !== undefined && input.target !== null) throw new Error('A new body has no target. Give operation: join, cut or intersect.');
	return { operation, target: null };
}

export const box = (length: number, width: number, height: number): PartOperation => ({ op: 'add_feature', as: 'block', kind: 'primitive', shape: { type: 'box', length, width, height } });
