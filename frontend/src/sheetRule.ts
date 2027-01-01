import { copySources } from './bodySources';
import { isMaterialId, materialPresetById, presetMaterial } from './materials';
import { bodyOwner, maxFlangeAngle, maxHemAngle, minFlangeAngle, minHemAngle } from './modelProtocol';
import { errorMessage, numericValue, readExpressions, type Expressions } from './parameters';
import type { Feature, Project } from './project';

export type SheetCorner = 'miter' | 'overlap' | 'open';
export type ReliefShape = 'none' | 'round' | 'square';
export const sheetCornerNames: Record<SheetCorner, string> = { miter: 'Mitered', overlap: 'Overlap', open: 'Open' };
export const reliefNames: Record<ReliefShape, string> = { none: 'None', round: 'Round', square: 'Square' };

export interface Relief {
	shape: ReliefShape;
	size: number;
}

/** What the sheet metal operations of a part share. Each takes its values from here until it is given its own. */
export interface SheetRule {
	thickness: number;
	/** The inner radius of the bends. */
	radius: number;
	/** Where in the thickness a bend keeps its length: 0 on the inner side, 1 on the outer. */
	kFactor: number;
	/** The gap between walls that meet at a corner. */
	gap: number;
	/** Between a tab and its slot, on each side. */
	clearance: number;
	/** How wide a laser cuts. Files for it have outlines moved by half of that. */
	kerf: number;
	corner: SheetCorner;
	cornerRelief: Relief;
	bendRelief: Relief;
	/** The id of the document's material that new sheets are made of. Without one they get the default look. */
	material?: number;
	expressions?: Expressions;
}

/** A value of an operation: its own number, or `null` for that of the rule. */
export type FromRule = number | null;

export const defaultSheetRule = (): SheetRule => ({
	thickness: 2, radius: 2, kFactor: 0.44, gap: 1, clearance: 0.1, kerf: 0, corner: 'miter',
	cornerRelief: { shape: 'none', size: 2 }, bendRelief: { shape: 'none', size: 2 },
});

/** The thinnest sheet and the sharpest bend, in mm. */
export const minSheetSize = 0.001;
export const maxSheetSize = 1e6;

const size = (value: unknown, min = minSheetSize): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value >= min && value <= maxSheetSize;

export const validSheetSize = (value: unknown): value is number => size(value);
export const validHemAngle = (value: unknown): value is number => typeof value === 'number' && value >= minHemAngle && value <= maxHemAngle;
export const validFlangeAngle = (value: unknown): value is number => typeof value === 'number' && value >= minFlangeAngle && value <= maxFlangeAngle;
/** Also of the gap between walls, which can be closed. */
export const validFlangeOffset = (value: unknown): value is number => size(value, 0);
/** How far tabs come out of a wall, or stay back in it. */
export const validProtrusion = (value: unknown): value is number => typeof value === 'number' && Math.abs(value) <= maxSheetSize;

/** Between a tab or a sheet and its slot. Less than zero makes the slot tighter, for cuts that take some of the material with them. */
export const validClearance = (value: unknown): value is number => typeof value === 'number' && Math.abs(value) <= maxSheetSize;

/** From the inner side of the sheet to the outer. */
export const validKFactor = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;

/** The numbers of a rule, by the ids of their fields. */
export const sheetRuleFields: readonly { id: string; label: string; min: number; max: number; get(rule: SheetRule): number; set(rule: SheetRule, value: number): void }[] = [
	{ id: 'sheet-rule-thickness', label: 'Thickness', min: minSheetSize, max: maxSheetSize, get: rule => rule.thickness, set: (rule, value) => { rule.thickness = value; } },
	{ id: 'sheet-rule-radius', label: 'Bend Radius', min: minSheetSize, max: maxSheetSize, get: rule => rule.radius, set: (rule, value) => { rule.radius = value; } },
	{ id: 'sheet-rule-k-factor', label: 'K Factor', min: 0, max: 1, get: rule => rule.kFactor, set: (rule, value) => { rule.kFactor = value; } },
	{ id: 'sheet-rule-gap', label: 'Miter Gap', min: 0, max: maxSheetSize, get: rule => rule.gap, set: (rule, value) => { rule.gap = value; } },
	{ id: 'sheet-rule-clearance', label: 'Slot Clearance', min: -maxSheetSize, max: maxSheetSize, get: rule => rule.clearance, set: (rule, value) => { rule.clearance = value; } },
	{ id: 'sheet-rule-kerf', label: 'Cut Width', min: 0, max: maxSheetSize, get: rule => rule.kerf, set: (rule, value) => { rule.kerf = value; } },
	{ id: 'sheet-rule-corner-relief-size', label: 'Corner Relief Size', min: minSheetSize, max: maxSheetSize, get: rule => rule.cornerRelief.size, set: (rule, value) => { rule.cornerRelief.size = value; } },
	{ id: 'sheet-rule-bend-relief-size', label: 'Bend Relief Size', min: minSheetSize, max: maxSheetSize, get: rule => rule.bendRelief.size, set: (rule, value) => { rule.bendRelief.size = value; } },
];

/** What is wrong with a number of a rule, if anything. */
function fieldError({ label, min, max }: typeof sheetRuleFields[number], value: number): string | undefined {
	if (Number.isFinite(value) && value >= min && value <= max) return undefined;
	if (min === -maxSheetSize) return `${label} must be a length. It may be less than zero.`;
	return max < maxSheetSize ? `${label} must be between ${min} and ${max}.` : `${label} must be at least ${min} mm.`;
}

export function sheetRuleError(rule: SheetRule): string | undefined {
	for (const field of sheetRuleFields) {
		const error = fieldError(field, field.get(rule));
		if (error) return error;
	}
}

/** The rule with its expressions worked out. With an error it is as it was saved. */
export function resolveSheetRule(rule: SheetRule | undefined, values: ReadonlyMap<string, number>): { rule: SheetRule; error?: string } {
	if (!rule) return { rule: defaultSheetRule() };
	if (!rule.expressions) return { rule };
	const resolved = structuredClone(rule);
	for (const field of sheetRuleFields) {
		const expression = rule.expressions[field.id];
		if (expression === undefined) continue;
		try {
			const value = numericValue(expression, values);
			const error = fieldError(field, value);
			if (error) throw new Error(error);
			field.set(resolved, value);
		} catch (error) {
			return { rule, error: `Sheet Metal Rule, ${field.label} (${expression}): ${errorMessage(error)}` };
		}
	}
	return { rule: resolved };
}

export function readSheetRule(value: unknown): SheetRule | undefined {
	if (value === undefined) return;
	const invalid = () => new Error('Invalid sheet metal rule.');
	const record = (entry: unknown): Record<string, unknown> => {
		if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw invalid();
		return entry as Record<string, unknown>;
	};
	const relief = (entry: unknown): Relief => {
		const { shape, size } = record(entry);
		if ((shape !== 'none' && shape !== 'round' && shape !== 'square') || typeof size !== 'number') throw invalid();
		return { shape, size };
	};
	// Rules had no clearance before there were tabs and slots, and no cut width before files took it into account.
	const { thickness, radius, kFactor, gap, clearance = defaultSheetRule().clearance, kerf = 0, corner, cornerRelief, bendRelief, material, expressions } = record(value);
	if (typeof thickness !== 'number' || typeof radius !== 'number' || typeof kFactor !== 'number' || typeof gap !== 'number' || typeof clearance !== 'number' || typeof kerf !== 'number'
		|| (corner !== 'miter' && corner !== 'overlap' && corner !== 'open') || (material !== undefined && !isMaterialId(material))) throw invalid();
	const rule: SheetRule = { thickness, radius, kFactor, gap, clearance, kerf, corner, cornerRelief: relief(cornerRelief), bendRelief: relief(bendRelief) };
	if (sheetRuleError(rule)) throw invalid();
	const read = readExpressions(expressions, sheetRuleFields.map(field => field.id));
	return { ...rule, ...(material === undefined ? {} : { material }), ...(read ? { expressions: read } : {}) };
}

/** A relief an operation can take from the rule. */
export function readReliefFromRule(value: unknown): Relief | null {
	if (value === null) return null;
	const { shape, size: width } = (typeof value === 'object' ? value : {}) as Partial<Relief>;
	if ((shape !== 'none' && shape !== 'round' && shape !== 'square') || !size(width)) throw new Error('Invalid sheet metal relief.');
	return { shape, size: width };
}

/** A value an operation can take from the rule. */
export function readFromRule(value: unknown, min = minSheetSize): FromRule {
	if (value !== null && !size(value, min)) throw new Error('Invalid sheet metal size.');
	return value;
}

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3, useGrouping: false });

/** The rule in short, as the browser shows it. */
export function sheetRuleSummary({ thickness, radius, kFactor }: SheetRule): string {
	return `${number.format(thickness)} mm · R${number.format(radius)} · K${number.format(kFactor)}`;
}

/** Whether an operation belongs to sheet metal: a Base Flange is an extrusion marked as one. */
export function isSheetMetalFeature(feature: Feature): boolean {
	return feature.kind === 'contour_flange' || feature.kind === 'flange' || feature.kind === 'hem' || feature.kind === 'tab_slot' || feature.kind === 'cross_slot' || feature.kind === 'bend' || feature.kind === 'flat_pattern'
		|| feature.kind === 'unfold' || feature.kind === 'refold'
		|| (feature.kind === 'extrusion' && feature.sheet !== undefined);
}

/** Whether a part has anything that builds without sheet metal cannot read. */
export function usesSheetMetal(project: Pick<Project, 'features' | 'sheetRule'>): boolean {
	return project.sheetRule !== undefined || project.features.some(isSheetMetalFeature);
}

/** Whether an operation takes anything from the rule. */
export function followsSheetRule(feature: Feature): boolean {
	return (feature.kind === 'extrusion' && feature.sheet === 'rule')
		|| ((feature.kind === 'flat_pattern' || feature.kind === 'unfold') && feature.kFactor === null)
		|| (feature.kind === 'contour_flange' && (feature.thickness === null || feature.radius === null))
		|| (feature.kind === 'hem' && (feature.radius === null || feature.gap === null))
		|| ((feature.kind === 'tab_slot' || feature.kind === 'cross_slot') && feature.clearance === null)
		|| (feature.kind === 'bend' && (feature.radius === null || feature.kFactor === null))
		|| (feature.kind === 'flange' && [feature.radius, feature.gap, feature.corner, feature.cornerRelief, feature.bendRelief].includes(null));
}

/** An operation with the rule's values in the places it leaves to the rule. */
export function withSheetRule(feature: Feature, saved: SheetRule | undefined, values: ReadonlyMap<string, number>): { feature: Feature; error?: string } {
	if (!followsSheetRule(feature)) return { feature };
	const { rule, error } = resolveSheetRule(saved, values);
	if (error) return { feature, error };
	if (feature.kind === 'extrusion') return { feature: { ...feature, depth: rule.thickness } };
	if (feature.kind === 'contour_flange') {
		return { feature: { ...feature, thickness: feature.thickness ?? rule.thickness, radius: feature.radius ?? rule.radius } };
	}
	if (feature.kind === 'flat_pattern' || feature.kind === 'unfold') return { feature: { ...feature, kFactor: feature.kFactor ?? rule.kFactor } };
	if (feature.kind === 'hem') return { feature: { ...feature, radius: feature.radius ?? rule.radius, gap: feature.gap ?? rule.gap } };
	if (feature.kind === 'tab_slot' || feature.kind === 'cross_slot') return { feature: { ...feature, clearance: feature.clearance ?? rule.clearance } };
	if (feature.kind === 'bend') return { feature: { ...feature, radius: feature.radius ?? rule.radius, kFactor: feature.kFactor ?? rule.kFactor } };
	if (feature.kind === 'flange') {
		return { feature: {
			...feature, radius: feature.radius ?? rule.radius, gap: feature.gap ?? rule.gap, corner: feature.corner ?? rule.corner,
			cornerRelief: feature.cornerRelief ?? rule.cornerRelief, bendRelief: feature.bendRelief ?? rule.bendRelief,
		} };
	}
	return { feature };
}

/** How much of the flat sheet a bend takes. The angle is in degrees. */
export function bendAllowance(angle: number, radius: number, kFactor: number, thickness: number): number {
	return angle * Math.PI / 180 * (radius + kFactor * thickness);
}

/** Gives a part its rule along with its first sheet metal operation, in the same change. */
export function ensureSheetRule(project: Pick<Project, 'features' | 'sheetRule' | 'materials'>): void {
	if (!project.sheetRule && project.features.some(isSheetMetalFeature)) project.sheetRule = firstSheetRule(project);
}

/** The built-in material of a part's first rule. */
export const defaultSheetMaterial = 'brushed-aluminum';

/** The rule a part starts with. The document gets its material, unless it has it already. */
export function firstSheetRule(project: Pick<Project, 'materials'>): SheetRule {
	const materials = [...project.materials ?? []];
	const { id } = presetMaterial(materials, materialPresetById(defaultSheetMaterial)!);
	project.materials = materials;
	return { ...defaultSheetRule(), material: id };
}

/** Whether an operation makes a sheet, as a body of its own. */
const makesSheet = (feature: Feature): boolean => feature.kind === 'contour_flange' || (feature.kind === 'extrusion' && feature.sheet !== undefined);

/** Makes a new sheet of the rule's material. */
export function giveSheetMaterial(project: Pick<Project, 'sheetRule' | 'bodyMaterials'>, feature: Feature): void {
	const material = project.sheetRule?.material;
	if (material !== undefined && makesSheet(feature)) (project.bodyMaterials ??= {})[feature.id] = material;
}

/**
 * Gives the rule another material, or none. The sheets that are of its material, their copies and
 * pieces change with it, those given their own do not.
 */
export function setSheetMaterial(project: Pick<Project, 'features' | 'sheetRule' | 'bodyMaterials'>, material: number | undefined): void {
	const { sheetRule } = project;
	const before = sheetRule?.material;
	if (!sheetRule || before === material) return;
	if (material === undefined) delete sheetRule.material;
	else sheetRule.material = material;
	const refs = { ...project.bodyMaterials };
	const made = project.features.filter(makesSheet).map(({ id }) => id);
	const sheets = new Set(made);
	for (const feature of project.features) if (copySources(feature).some(body => sheets.has(bodyOwner(body)))) sheets.add(feature.id);
	for (const body of new Set([...made, ...Object.keys(refs).map(Number).filter(id => sheets.has(bodyOwner(id)))])) {
		if (refs[body] !== before) continue;
		if (material === undefined) delete refs[body];
		else refs[body] = material;
	}
	if (Object.keys(refs).length) project.bodyMaterials = refs;
	else delete project.bodyMaterials;
}
