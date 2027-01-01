import { featureInputs, resolveFeature } from '../featureParameters';
import { isNumericLiteral } from '../parameters';
import { dimensionKeys } from '../primitives';
import type { Feature } from '../project';

type Path = readonly string[];
type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);

function at(value: unknown, path: Path): unknown {
	return path.reduce<unknown>((current, key) => isFields(current) ? current[key] : undefined, value);
}

function assign(value: unknown, path: Path, next: unknown): void {
	const owner = at(value, path.slice(0, -1));
	if (isFields(owner)) owner[path.at(-1)!] = next;
}

/** The paths of the plain values in `value`, and of its empty lists. */
function leaves(value: unknown, path: Path = []): Path[] {
	if (!isFields(value)) return [path];
	const entries = Object.entries(value);
	return entries.length || !path.length ? entries.flatMap(([key, entry]) => leaves(entry, [...path, key])) : [path];
}

/** Names of a face, an edge or a profile, which mean something only as a whole. */
const references = new Set(['face', 'edge', 'support', 'region']);

const isObject = (value: unknown): value is Fields => isFields(value) && !Array.isArray(value);

/** Whether an object given for a field has only the fields to change, and is not another object in its place. */
function isPartial(key: string, target: Fields, change: Fields): boolean {
	if (references.has(key)) return false;
	if (key === 'plane') return Object.keys(change).every(name => name in target);
	// A box and a cylinder have fields of their own.
	return ['type', 'kind'].every(name => !(name in change) || change[name] === target[name]);
}

/** Objects are merged; lists, plain values and objects of another kind replace what was there. */
function merge(target: Fields, change: Fields): Fields {
	const result = { ...target };
	for (const [key, value] of Object.entries(change)) {
		const before = target[key];
		result[key] = isObject(value) && isObject(before) && isPartial(key, before, value) ? merge(before, value) : structuredClone(value);
	}
	return result;
}

/** A reference as `find_geometry` gives it, without what an operation does not keep: it is always in its own part. */
function withoutReferenceExtras(value: unknown): unknown {
	if (!isFields(value)) return value;
	if (Array.isArray(value)) return value.map(withoutReferenceExtras);
	const picked = 'body' in value && ('face' in value || 'edge' in value);
	return Object.fromEntries(Object.entries(value).filter(([key]) => !(picked && (key === 'part' || key === 'index')))
		.map(([key, entry]) => [key, withoutReferenceExtras(entry)]));
}

interface NumericField {
	id: string;
	path: Path;
	/** What the input's value has over the field's: a move to a position counts from where the point is. */
	offset: number;
}

const shapeOptions = ['type', 'coilType', 'section', 'clockwise', 'reverseDirection', 'gearType', 'hand', 'boreType', 'pitchType', 'mate', 'belt', 'flanges'];
const probe = 7001;

/** Where in an operation each of its numeric inputs, which can hold an expression, puts its value. */
function numericFields(feature: Feature): NumericField[] {
	const base = leaves(feature);
	return featureInputs(feature).flatMap(({ id }, index) => {
		const copy = structuredClone(feature);
		featureInputs(copy)[index].assign(probe);
		const path = [...base, ...leaves(copy)].find(candidate => {
			const value = at(copy, candidate);
			return typeof value === 'number' && value !== at(feature, candidate);
		});
		return path ? [{ id, path, offset: probe - (at(copy, path) as number) }] : [];
	});
}

const joined = (path: Path) => path.join('.');

/** The fields of an operation: those it has, and the numbers it can have. */
export function fieldNames(feature: Feature): string[] {
	const present = Object.entries(feature).flatMap(([key, value]) => value === undefined || ['id', 'kind', 'expressions', 'sourceNames'].includes(key) ? [] : [key]);
	return [...new Set([...present, ...numericFields(feature).map(({ path }) => joined(path))])];
}

/** The operation as an agent reads and changes it: its expressions go by the fields they set. */
export function readableFeature(feature: Feature): Fields {
	const { expressions, ...fields } = feature;
	// Says only how the kernel names the faces of copies, and is not for agents to set.
	if ('sourceNames' in fields) delete fields.sourceNames;
	if (!expressions) return fields;
	const byField = numericFields(feature).flatMap(({ id, path, offset }) => {
		const expression = expressions[id];
		return expression === undefined ? [] : [[joined(path), offset ? `(${expression}) - ${offset}` : expression]];
	});
	return { ...fields, expressions: Object.fromEntries(byField) };
}

/**
 * Change fields of an operation. Text in the place of a number is an expression, and a number takes
 * an expression off its field. The result still has to be read as a file's data is.
 */
export function editFeature(feature: Feature, set: Fields, unset: readonly string[], values: ReadonlyMap<string, number>): Feature {
	for (const key of ['id', 'kind', 'expressions']) {
		if (key in set || unset.includes(key)) {
			throw new Error(key === 'expressions' ? 'Give an expression as text in the field it sets.' : `The ${key} of an operation does not change.`);
		}
	}
	const change = withoutReferenceExtras(set) as Fields;
	const next = merge(structuredClone(feature) as Feature & Fields, change) as Feature & Fields;
	for (const key of unset) delete next[key];
	const fields = numericFields(next);
	const expressions = Object.fromEntries(Object.entries(feature.expressions ?? {}).filter(([id]) => fields.some(field => field.id === id)));
	const given = new Set(leaves(change).map(joined));
	for (const { id, path, offset } of fields) {
		if (!given.has(joined(path))) continue;
		const value = at(next, path);
		if (typeof value === 'string' && !isNumericLiteral(value.trim())) {
			expressions[id] = offset ? `(${value.trim()}) + ${offset}` : value.trim();
			assign(next, path, 0);
		} else {
			delete expressions[id];
			assign(next, path, typeof value === 'string' ? Number(value) : value);
		}
	}
	if (Object.keys(expressions).length) next.expressions = expressions;
	else delete next.expressions;
	return resolved(keepDirection(next, feature, 'reverse' in change, values), values);
}

function resolved(feature: Feature, values: ReadonlyMap<string, number>): Feature {
	const result = resolveFeature(feature, values);
	if (result.error) throw new Error(result.error);
	return result.feature;
}

/** The sign of an extrusion's depth expression sets its direction. The agent gives the two apart. */
function keepDirection(next: Feature, before: Feature, directed: boolean, values: ReadonlyMap<string, number>): Feature {
	if ((next.kind !== 'extrusion' && next.kind !== 'surface_extrusion') || !next.expressions) return next;
	const field = next.kind === 'extrusion' ? 'depth' : 'surface-extrude-distance';
	const expression = next.expressions[field];
	if (expression === undefined) return next;
	const earlier = resolveFeature(before, values).feature as typeof next;
	const reverse = Boolean(directed ? next.reverse : earlier.reverse);
	if (Boolean((resolved(next, values) as typeof next).reverse) === reverse) return next;
	return { ...next, expressions: { ...next.expressions, [field]: `-(${expression})` } };
}

/** The fields given that the operation, once read, does not have: misspelled, or of no use with its other settings. */
export function unknownFields(feature: Feature, set: Fields): string[] {
	// A primitive's shape is kept as it was given, with any fields.
	const shape = feature.kind === 'primitive' ? new Set<string>([...dimensionKeys(feature.shape.type), ...shapeOptions]) : undefined;
	return leaves(withoutReferenceExtras(set)).filter(path => shape && path[0] === 'shape' ? path.length > 1 && !shape.has(path[1])
		: at(feature, path) === undefined && ![undefined, null, false].includes(at(set, path) as null)).map(joined);
}
