import { errorMessage, isNumericLiteral, numericValue, renameExpression } from './parameters';

/** What gives the numbers of a list that stands next to it: an expression, or null for a plain number. */
export type ValueExpressions = (string | null)[];

/** The numbers, with the results of their expressions. Throws when an expression has none. */
export function computedValues<T extends readonly number[]>(numbers: T, expressions: ValueExpressions | undefined, parameters: ReadonlyMap<string, number>, label: (index: number) => string): T {
	if (!expressions) return numbers;
	return numbers.map((number, index) => {
		const expression = expressions[index] ?? null;
		if (expression === null) return number;
		try {
			return numericValue(expression, parameters) + 0; // Not -0.
		} catch (error) {
			throw new Error(`${label(index)}: ${errorMessage(error)}`);
		}
	}) as unknown as T;
}

/** A list without any expression is left out. */
export function someExpressions(expressions: ValueExpressions | undefined): { expressions?: ValueExpressions } {
	return expressions?.some(expression => expression !== null) ? { expressions } : {};
}

/** The expressions of `count` numbers as a file holds them. */
export function readValueExpressions(value: unknown, count: number): { expressions?: ValueExpressions } {
	if (value === undefined) return {};
	if (!Array.isArray(value) || value.length !== count
		|| !value.every(entry => entry === null || (typeof entry === 'string' && entry.trim()))) throw new Error('Invalid numeric expressions.');
	return someExpressions(value.map((entry: string | null) => entry === null ? null : entry.trim()));
}

export function renamedExpressions(expressions: ValueExpressions | undefined, renames: ReadonlyMap<string, string>): { expressions?: ValueExpressions } {
	return expressions ? { expressions: expressions.map(expression => expression === null ? null : renameExpression(expression, renames)) } : {};
}

/** A number, or the expression that gives it. */
export type Entry = number | string;

/** What a field or an agent gives: a plain number as a number, also when it is written as text. */
export function entryOf(value: Entry): Entry {
	if (typeof value === 'number') return value;
	const text = value.trim();
	return isNumericLiteral(text) ? Number(text) : text;
}

/** Entries as the numbers and the expressions that a list keeps. A number that is still to be computed is `now`, or 0. */
export function splitEntries(entries: readonly Entry[], now: readonly number[] = []): { numbers: number[]; expressions: ValueExpressions } {
	return {
		numbers: entries.map((entry, index) => typeof entry === 'number' ? entry : now[index] ?? 0),
		expressions: entries.map(entry => typeof entry === 'number' ? null : entry),
	};
}

export function joinEntries(numbers: readonly number[], expressions: ValueExpressions | undefined): Entry[] {
	return numbers.map((number, index) => expressions?.[index] ?? number);
}

export function sumOf(a: Entry, b: Entry): Entry {
	if (typeof a === 'number' && typeof b === 'number') return a + b;
	if (a === 0) return b;
	if (b === 0) return a;
	const term = (entry: Entry) => typeof entry === 'number' && entry >= 0 ? String(entry) : `(${entry})`;
	return `${term(a)} + ${term(b)}`;
}
