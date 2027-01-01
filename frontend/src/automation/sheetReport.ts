import { bendRows, flatSize } from '../bendTable';
import type { CrossSlotMade, FlatPattern, TabSlotMade } from '../modelProtocol';
import { nestOutdated } from '../nestSketch';
import type { DocumentMaterial } from '../materials';
import { nestTurns, type NestLayout } from '../nesting';
import { isNumericLiteral } from '../parameters';
import type { Nest, SketchFeature } from '../project';
import { defaultSheetRule, resolveSheetRule, sheetRuleError, sheetRuleFields, type SheetRule } from '../sheetRule';
import { isFields, onlyFields, type Fields } from './references';

export type Flats = ReadonlyMap<number, FlatPattern>;

const round = (value: number) => Math.round(value * 1e4) / 1e4 || 0;

/** The numbers of a rule by the names an agent has for them. */
const ruleNumbers: Readonly<Record<string, string>> = {
	thickness: 'sheet-rule-thickness', radius: 'sheet-rule-radius', kFactor: 'sheet-rule-k-factor', gap: 'sheet-rule-gap', clearance: 'sheet-rule-clearance', kerf: 'sheet-rule-kerf',
	'cornerRelief.size': 'sheet-rule-corner-relief-size', 'bendRelief.size': 'sheet-rule-bend-relief-size',
};
const reliefs = ['cornerRelief', 'bendRelief'] as const;
export const sheetRuleKeys = ['thickness', 'radius', 'kFactor', 'gap', 'clearance', 'kerf', 'corner', ...reliefs, 'material'] as const;
const corners = ['miter', 'overlap', 'open'] as const;
const shapes = ['none', 'round', 'square'] as const;

/** A rule with some of its values changed, but for the material. Text in the place of a number is an expression. */
export function editedSheetRule(before: SheetRule | undefined, input: Fields, values: ReadonlyMap<string, number>): SheetRule {
	onlyFields(input, sheetRuleKeys, 'set_sheet_rule');
	if (!Object.values(input).some(value => value !== undefined)) throw new Error(`Nothing to change: give ${sheetRuleKeys.join(', ')}.`);
	const { expressions: known, ...rule } = structuredClone(before ?? defaultSheetRule());
	const expressions = { ...known };
	const numbers: Fields = { ...input };
	if (input.corner !== undefined) {
		rule.corner = corners.find(name => name === input.corner)!;
		if (!rule.corner) throw new Error(`corner is ${corners.join(', ')}.`);
	}
	for (const key of reliefs) {
		const relief = input[key];
		if (relief === undefined) continue;
		if (!isFields(relief)) throw new Error(`${key} is { "shape", "size" }.`);
		onlyFields(relief, ['shape', 'size'], key);
		if (relief.shape !== undefined) {
			rule[key].shape = shapes.find(name => name === relief.shape)!;
			if (!rule[key].shape) throw new Error(`The shape of ${key} is ${shapes.join(', ')}.`);
		}
		numbers[`${key}.size`] = relief.size;
	}
	for (const [name, id] of Object.entries(ruleNumbers)) {
		const value = numbers[name];
		if (value === undefined) continue;
		if (typeof value === 'string' && !isNumericLiteral(value.trim())) {
			expressions[id] = value.trim();
			continue;
		}
		if (typeof value !== 'number' && typeof value !== 'string') throw new Error(`${name} is a number or an expression.`);
		delete expressions[id];
		sheetRuleFields.find(field => field.id === id)!.set(rule, Number(value));
	}
	const next = resolveSheetRule({ ...rule, ...(Object.keys(expressions).length ? { expressions } : {}) }, values);
	const error = next.error ?? sheetRuleError(next.rule);
	if (error) throw new Error(error);
	return next.rule;
}

/** The rule as an agent reads and sets it. */
export function sheetRuleReport(saved: SheetRule, values: ReadonlyMap<string, number>, materials: readonly DocumentMaterial[] | undefined): Fields {
	const { rule: { expressions = {}, material, ...rule }, error } = resolveSheetRule(saved, values);
	const named = Object.entries(ruleNumbers).flatMap(([name, id]) => expressions[id] === undefined ? [] : [[name, expressions[id]]]);
	return { ...rule, material: materials?.find(({ id }) => id === material)?.name ?? null, ...(named.length ? { expressions: Object.fromEntries(named) } : {}), ...(error ? { error } : {}) };
}

/** A flat pattern as an agent reads it. `materials` are those of the part's bodies. */
export function flatPatternReport(id: number, name: string, flat: FlatPattern, materials: Readonly<Record<number, DocumentMaterial>> | undefined): Fields {
	return {
		id, name, body: flat.source, size: flatSize(flat).map(round), thickness: round(flat.thickness), kFactor: round(flat.kFactor),
		bends: bendRows(flat).map(({ number, direction, angle, radius, length, allowance }) => (
			{ number, direction: direction.toLowerCase(), angle: round(angle), radius: round(radius), length: round(length), allowance: round(allowance) })),
		...(materials?.[id] ? { material: materials[id].name } : {}),
		...(flat.warnings.length ? { warnings: flat.warnings } : {}),
	};
}

/** What a Tab & Slot made, as an agent reads it: a row for each of its edges. */
export function tabSlotReport(id: number, name: string, { joints, warnings }: TabSlotMade): Fields {
	return {
		id, name,
		edges: joints.map(({ wall, start, count, width, length, slot, gap, angle }) => (
			{ start: start.map(round), wall: wall.body, count, width: round(width), length: round(length), slot: slot.map(round), gap: round(gap), angle: round(angle) })),
		...(warnings.length ? { warnings } : {}),
	};
}

/** What Cross Slots made, as an agent reads it: a row for each crossing. */
export function crossSlotReport(id: number, name: string, { crossings, warnings }: CrossSlotMade): Fields {
	return {
		id, name,
		crossings: crossings.map(({ bodies, middle, line, angle, slots }) => ({
			middle: middle.map(round), direction: line.map(round), angle: round(angle),
			slots: slots.map(([width, depth], index) => ({ body: bodies[index], from: index ? 'below' : 'above', width: round(width), depth: round(depth) })),
		})),
		...(warnings.length ? { warnings } : {}),
	};
}

/** Whether a nest shows other patterns than the part has now. */
export const isOutdated = ({ nest }: Pick<SketchFeature, 'nest'>, flats: Flats | undefined) => Boolean(nest && flats && nestOutdated(nest, id => flats.get(id)));

/** What a nest is made of, as an agent sets it. */
export const nestSettings = ({ made: _made, ...settings }: Nest): Omit<Nest, 'made'> => settings;

/** What lies on the sheet and what does not. */
export function layoutReport({ parts }: Pick<Nest, 'parts'>, { places, left, used, oversize }: NestLayout): Fields {
	const over = parts.flatMap(({ pattern }, index) => left[index] ? [{ pattern, quantity: left[index], why: oversize.includes(index) ? 'larger than the sheet' : 'no room left' }] : []);
	return { placed: places.length, usedPercent: Math.round(used * 1000) / 10, ...(over.length ? { leftOver: over } : {}) };
}

/** The settings of a nest with some of them changed. */
export function editedNest(before: Omit<Nest, 'made'>, input: Fields): Omit<Nest, 'made'> {
	const { parts = before.parts, size = before.size, gap = before.gap, margin = before.margin, turns = before.turns } = input;
	if (!Array.isArray(parts) || !parts.length) throw new Error('parts is a list: [{ "pattern": id of a flat_pattern, "quantity": 4 }].');
	const wanted = parts.map((part: unknown) => {
		if (!isFields(part)) throw new Error('parts lists { "pattern", "quantity" }.');
		onlyFields(part, ['pattern', 'quantity'], 'parts');
		const { pattern, quantity = 1 } = part;
		if (!Number.isInteger(pattern)) throw new Error('parts: pattern is the id of a flat_pattern, or $name of one.');
		if (!Number.isInteger(quantity)) throw new Error('parts: quantity is a whole number.');
		return { pattern: pattern as number, quantity: quantity as number };
	});
	if (new Set(wanted.map(({ pattern }) => pattern)).size !== wanted.length) throw new Error('parts has a pattern twice. Add its quantities up.');
	if (!Array.isArray(size) || size.length !== 2 || !size.every(Number.isFinite)) throw new Error('size is [width, height] of the sheet, in numbers.');
	if (!Number.isFinite(gap) || !Number.isFinite(margin)) throw new Error('gap and margin are numbers.');
	if (typeof turns !== 'string' || !Object.hasOwn(nestTurns, turns)) throw new Error(`turns is ${Object.keys(nestTurns).join(', ')}.`);
	return { parts: wanted, size: [size[0], size[1]], gap: gap as number, margin: margin as number, turns: turns as Nest['turns'] };
}
