import { evaluateExpression, evaluateParameterGraph, isValidParameterName, Lexer } from '../../vendor/svg-sketcher/src/math/expression';
import { SKETCH_EXPRESSION_FIELDS } from './sketchProtocol';

export interface ProjectParameter {
	name: string;
	expression: string;
	comment?: string;
}

export type Expressions = Record<string, string>;

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? value as Record<string, unknown> : undefined;
}

export function readParameters(value: unknown): ProjectParameter[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error('Invalid project parameters.');
	return value.map(entry => {
		const parameter = record(entry);
		const name = parameter?.name;
		const expression = parameter?.expression;
		const comment = parameter?.comment;
		if (typeof name !== 'string' || name !== name.trim() || !isValidParameterName(name).isValid
			|| typeof expression !== 'string' || (comment !== undefined && typeof comment !== 'string')) {
			throw new Error('Invalid project parameter.');
		}
		return { name, expression, ...(comment ? { comment } : {}) };
	});
}

export function mergeParameters(...lists: readonly ProjectParameter[][]): ProjectParameter[] {
	const merged = new Map<string, ProjectParameter>();
	for (const list of lists) {
		for (const parameter of list) {
			if (!merged.has(parameter.name)) merged.set(parameter.name, parameter);
		}
	}
	return [...merged.values()];
}

export function readExpressions(value: unknown, fields: readonly string[]): Expressions | undefined {
	if (value === undefined) return;
	const entries = record(value);
	if (!entries) throw new Error('Invalid numeric expressions.');
	const expressions: Expressions = {};
	for (const [field, expression] of Object.entries(entries)) {
		if (!fields.includes(field) || typeof expression !== 'string' || !expression.trim()) {
			throw new Error('Invalid numeric expression.');
		}
		expressions[field] = expression.trim();
	}
	return Object.keys(expressions).length ? expressions : undefined;
}

export function parameterGraph(parameters: readonly ProjectParameter[]) {
	const syntaxErrors = new Map<string, string>();
	const input = parameters.flatMap(parameter => {
		try {
			new Lexer(parameter.expression).tokenize();
			return [{ ...parameter, id: parameter.name, value: 0 }];
		} catch (error) {
			syntaxErrors.set(parameter.name, errorMessage(error));
			return [];
		}
	});
	const graph = evaluateParameterGraph(input);
	for (const [name, error] of syntaxErrors) graph.errors.set(name, error);
	return graph;
}

/** Longer strings are data, such as an imported file, not expressions. */
const longestExpression = 4096;

/**
 * The parameters `value` may use, directly or through the expressions of other parameters, in their
 * order. Every word of every string in it counts, so this may name more than it uses but never fewer.
 */
export function usedParameters(value: unknown, parameters: readonly ProjectParameter[]): ProjectParameter[] {
	if (!parameters.length) return [];
	const byName = new Map(parameters.map(parameter => [parameter.name, parameter]));
	const used = new Set<string>();
	const pending: string[] = [];
	const mention = (text: string) => {
		for (const name of text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
			if (byName.has(name) && !used.has(name)) {
				used.add(name);
				pending.push(name);
			}
		}
	};
	const visit = (entry: unknown): void => {
		if (typeof entry === 'string') {
			if (entry.length <= longestExpression) mention(entry);
		} else if (Array.isArray(entry)) {
			for (const item of entry) visit(item);
		} else if (entry !== null && typeof entry === 'object' && !ArrayBuffer.isView(entry) && !(entry instanceof ArrayBuffer)) {
			for (const item of Object.values(entry)) visit(item);
		}
	};
	visit(value);
	while (pending.length) mention(byName.get(pending.pop()!)!.expression);
	return parameters.filter(parameter => used.has(parameter.name));
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function numericValue(text: string, values: ReadonlyMap<string, number>): number {
	const expression = text.trim();
	if (!expression) throw new Error('Enter a number or an expression.');
	const value = isNumericLiteral(expression) ? Number(expression) : evaluateExpression(expression, name => values.get(name));
	if (!Number.isFinite(value)) throw new Error('The result must be finite.');
	return value;
}

export function isNumericLiteral(text: string): boolean {
	return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text);
}

export function renameExpression(expression: string, renames: ReadonlyMap<string, string>): string {
	return expression.replace(/\b[A-Za-z_][A-Za-z_0-9]*\b/g, name => renames.get(name) ?? name);
}

export function mapSketchExpressions(snapshot: unknown, transform: (expression: string, field: string, constraint: Record<string, unknown>) => string): unknown {
	const source = record(snapshot);
	if (!source || !Array.isArray(source.constraints)) return snapshot;
	let changed = false;
	const constraints = source.constraints.map((value: unknown) => {
		const constraint = record(value);
		if (!constraint) return value;
		let next = constraint;
		for (const key of SKETCH_EXPRESSION_FIELDS) {
			const expression = constraint[key];
			if (typeof expression !== 'string' || !expression.trim()) continue;
			const result = transform(expression, key, constraint);
			if (result !== expression) {
				if (next === constraint) next = { ...constraint };
				next[key] = result;
				changed = true;
			}
		}
		return next;
	});
	return changed ? { ...source, constraints } : snapshot;
}

/** Whether a dimension is a coordinate of a point, which can be zero or on the other side of its axis. */
function isCoordinate({ type, side, orientation, circleIds }: Record<string, unknown>): boolean {
	return type === 'distance' && side !== undefined && orientation !== undefined && orientation !== 'aligned' && !circleIds;
}

export function sketchParameterResults(snapshot: unknown, values: ReadonlyMap<string, number>): (number | string)[] {
	const results: (number | string)[] = [];
	mapSketchExpressions(snapshot, (expression, field, constraint) => {
		try {
			const value = numericValue(expression, values);
			if (field === 'expression' && !(value > 0) && !isCoordinate(constraint)) throw new Error('A driving dimension must be positive.');
			if (field === 'totalAngleExpression' && Math.abs(value) <= 1e-3) throw new Error('The pattern angle is too small.');
			results.push(value);
		} catch (error) {
			results.push(`${expression}: ${errorMessage(error)}`);
		}
		return expression;
	});
	return results;
}
