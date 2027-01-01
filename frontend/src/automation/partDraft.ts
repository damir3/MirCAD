import { Box3, Vector3 } from 'three';
import { constructionExpressions, constructionModes, currentConstruction, type ConstructionItem } from '../construction';
import type { Assembly } from '../assembly';
import { renamedProject } from '../documentInsert';
import { holeLocalPoint } from '../holeParameters';
import { materialPresetById, nextMaterialId, presetMaterial, readMaterials, uniqueMaterialName, MATERIAL_PRESETS, type DocumentMaterial } from '../materials';
import type { PartRecord } from '../mircadDocument';
import { datumFrame, uprightPlane } from '../modelInputs';
import { splitBodyOwner, type FaceProjection, type FlatPattern, type ImportedStepBody, type ProfilePlane, type ProjectionSupport, type SheetPiece, type SketchPlane, type TabSlotMade } from '../modelProtocol';
import { mapSketchExpressions, parameterGraph, readParameters, renameExpression, usedParameters, type ProjectParameter } from '../parameters';
import { laidPatterns, nestDefaults, nestInput, nestPlane, nestProblem, nestSnapshot, nestStamp } from '../nestSketch';
import type { NestInput, NestLayout } from '../nesting';
import { isFlatPatternBody, nextItemId, openUnfolds, planDeletion, readProjectData, withCopyNames, type DeletionPlan, type Feature, type Nest, type Project, type SketchFeature, type TabSlotDraft } from '../project';
import { defaultSheetRule, ensureSheetRule, firstSheetRule, giveSheetMaterial, resolveSheetRule, setSheetMaterial } from '../sheetRule';
import { markerAfterDeletion, removeFromProject } from '../projectDeletion';
import { activeFeatureCount, type PlacedSketch, type TimelineMarker } from '../partBuildService';
import { meshSketchPlane } from '../meshInputs';
import type { MeshPlacement } from '../meshReference';
import { addFileReferences, fileReferences } from '../referenceFile';
import { matchSection, sectionFrame, type MeshCurveSource } from '../sectionCurves';
import type { BuiltSketch } from '../sketchEditorClient';
import type { ProjectedEdge, SketchBuildInput, SketchCommands } from '../sketchProtocol';
import { projectionSupport, sectionedSketches, sketchReferences, type SketchReference } from '../sketchReferences';
import { importIntoProject } from '../stepDocument';
import { deriveTimelineOrder, insertTimelineItem, isCircular, resolveTimelineEntries, timelineSlot } from '../timelineModel';
import { constructionResolver, geometryReport, tangentReport } from './constructionGeometry';
import { readConstructionInput } from './constructionInputs';
import type { PartGeometry } from './documentReport';
import { bodyBounds, triple } from './geometryQuery';
import { meshPlaneForms, MeshPlaces } from './meshPlaces';
import type { MeshReader } from './meshReader';
import { editFeature, fieldNames, unknownFields } from './featureEdit';
import { checkNeeded, featureInputs, inputKind, operationKinds, translateInput } from './featureInputs';
import { AgentError, sectionPlanes, type ItemKind, type MaterialChoice, type PartOperation, type SketchMeshCurves } from './protocol';
import { editedReference } from './referenceEdit';
import { curveName, loopName, referenceReport } from './referenceQuery';
import { isFields, onlyFields, readDirection, References, type Fields, type ModelBefore } from './references';
import { planeReport } from './planeReport';
import { editedNest, editedSheetRule, layoutReport, nestSettings, sheetRuleReport } from './sheetReport';
import { regionsReport } from './sketchView';

/** Adds the bodies of a STEP file. The application makes it, when an agent opens a file; an agent cannot send it. */
export interface ImportBodies {
	op: 'import_bodies';
	fileName: string;
	bodies: readonly ImportedStepBody[];
}

/** Adds the meshes of a file, which the document has already, for the part to be drawn after. Also the application's own. */
export interface ImportMeshes {
	op: 'import_meshes';
	fileName: string;
	meshes: readonly { name?: string; hash: string }[];
	placement: MeshPlacement;
}

export type DraftOperation = PartOperation | ImportBodies | ImportMeshes;

/** What builds the copy on the way, for the operations that refer to its geometry. */
export interface DraftBuilds {
	build(project: Project, marker: TimelineMarker): Promise<PartGeometry>;
	placeSketch(project: Project, marker: TimelineMarker, id: number): Promise<PlacedSketch>;
	projectFace(project: Project, marker: TimelineMarker, support: ProjectionSupport): Promise<FaceProjection>;
	buildSketch(input: SketchBuildInput): Promise<BuiltSketch>;
	pieces(project: Project, marker: TimelineMarker, id: number): Promise<SheetPiece[]>;
	tabSlotMade(project: Project, marker: TimelineMarker, feature: TabSlotDraft): Promise<TabSlotMade>;
	nest(input: NestInput): Promise<NestLayout | undefined>;
	mesh: MeshReader;
}

export interface DraftContext extends DraftBuilds {
	project: Project;
	marker: TimelineMarker;
	/** The bodies that operations such as Split leave besides their own. */
	splitBodies: ReadonlyMap<number, number[]>;
	/** The document's other parts and its assembly, which use the same parameters. */
	otherParts: readonly Pick<PartRecord, 'name' | 'project'>[];
	assembly?: Readonly<Assembly>;
	featureName(project: Project, id: number): string;
	bodyName(project: Project, id: number): string;
	/** Throws once nobody waits for the edit. */
	checkWanted(): void;
}

export interface DeletedItem {
	kind: ItemKind;
	id: number;
	name: string;
}

const nameLimit = 120;
/** More curves of a mesh than this are of a free form, and slow a sketch down. */
const maxMeshCurves = 200;
/** Texts of an operation that are not names of items. */
const plainText = new Set(['as', 'name', 'comment', 'expression']);

/** Every expression a part holds. */
function partExpressions({ construction, features, sections, sketches, sheetRule }: Pick<Project, 'construction' | 'features' | 'sections' | 'sketches' | 'sheetRule'>): string[] {
	const result = [...features, ...sections ?? [], ...(sheetRule ? [sheetRule] : [])].flatMap(({ expressions }) => Object.values(expressions ?? {}));
	result.push(...construction.flatMap(constructionExpressions));
	for (const { snapshot } of sketches) {
		mapSketchExpressions(snapshot, expression => {
			result.push(expression);
			return expression;
		});
	}
	return result;
}

/** A copy of a part that operations change one after another. The document takes it over once all of them have worked. */
export class PartDraft {
	project: Project;
	marker: TimelineMarker;
	readonly renames = new Map<string, string>();
	readonly deleted: DeletedItem[] = [];
	/** The parameters whose values may differ. */
	readonly changedParameters = new Set<string>();
	/** What the operations made or drew, with what the agent needs to go on. */
	private readonly made: ({ id: number; as?: string; edited?: true } & Fields)[] = [];
	private ruled = false;
	private readonly painted: { bodies: number[]; material: string | null }[] = [];
	/** Items by the names this edit gave them. */
	private readonly items = new Map<string, number>();
	private readonly sketchNames = new Map<number, Record<string, string>>();

	constructor(private readonly context: DraftContext) {
		this.project = structuredClone(context.project);
		this.marker = context.marker;
	}

	/** Makes the operations in order. An error names the one that failed. */
	async apply(operations: readonly DraftOperation[]): Promise<void> {
		for (const [index, operation] of operations.entries()) {
			this.context.checkWanted();
			try {
				if (operation.op === 'import_bodies') this.importBodies(operation);
				else if (operation.op === 'import_meshes') await this.importMeshes(operation);
				else await this.run(this.withIds(operation) as PartOperation);
				this.check();
			} catch (error) {
				if (error instanceof AgentError && (error.code === 'busy' || error.code === 'failed')) throw error;
				const { message, details } = error as AgentError;
				throw new AgentError('invalid_operation', `Operation ${index + 1} (${operation.op}${operation.op === 'add_feature' ? ` ${operation.kind}` : ''}): ${message}`, { ...details, operation: index + 1 });
			}
		}
	}

	/** What was made, with what the agent needs to go on, and what was changed. */
	report(): { created?: Fields[]; edited?: Fields[]; materials?: Fields[]; sheetRule?: Fields } {
		const list = (edited: boolean) => this.made.filter(entry => Boolean(entry.edited) === edited).flatMap(({ edited: _edited, ...entry }) => {
			const kind = this.project.sketches.some(({ id }) => id === entry.id) ? 'sketch' : this.project.construction.some(({ id }) => id === entry.id) ? 'construction'
				: this.project.references?.some(({ id }) => id === entry.id) ? 'reference' : 'feature';
			const name = this.itemName(kind, entry.id);
			return name === undefined ? [] : [{ ...entry, name }];
		});
		const [created, edited] = [list(false), list(true)];
		return { ...(created.length ? { created } : {}), ...(edited.length ? { edited } : {}), ...(this.painted.length ? { materials: this.painted } : {}),
			...(this.ruled && this.project.sheetRule ? { sheetRule: sheetRuleReport(this.project.sheetRule, this.values, this.project.materials) } : {}) };
	}

	/** Other parts and joints whose values the changed parameters set. */
	usersOfChangedParameters(): string[] {
		const uses = (value: unknown) => usedParameters(value, this.project.parameters).some(({ name }) => this.changedParameters.has(name));
		const { otherParts, assembly } = this.context;
		// Their expressions still have the names from before this edit.
		const renamed = (expressions: readonly string[]) => expressions.map(expression => renameExpression(expression, this.renames));
		return [
			...otherParts.flatMap(({ name, project }) => uses(renamed(partExpressions(project))) ? [name] : []),
			...(uses(renamed(this.jointExpressions(assembly))) ? ['the joints of the assembly'] : []),
		];
	}

	private jointExpressions(assembly = this.context.assembly): string[] {
		return assembly?.joints.flatMap(({ expressions }) => Object.values(expressions ?? {})) ?? [];
	}

	/** Reads the copy as a file is read: that checks every field and reference. */
	private check(): void {
		const { materials, ...data } = this.project;
		const { scene: _scene, ...project } = readProjectData(data);
		this.project = { ...project, ...(materials ? { materials } : {}) };
	}

	/** The operation with IDs in place of `$name`. */
	private withIds(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(entry => this.withIds(entry));
		if (typeof value === 'string' && value.startsWith('$')) {
			const id = this.items.get(value.slice(1));
			if (id !== undefined) return id;
			throw new Error(`Nothing before this was given the name ${value} with as.${this.items.size ? ` Names: ${[...this.items.keys()].map(name => `$${name}`).join(', ')}.` : ''}`);
		}
		return isFields(value) ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plainText.has(key) ? entry : this.withIds(entry)])) : value;
	}

	private async run(operation: PartOperation): Promise<void> {
		switch (operation.op) {
			case 'add_feature': return this.addFeature(operation);
			case 'add_sketch': return this.addSketch(operation);
			case 'edit_sketch': return this.editSketch(operation);
			case 'set_parameter': return this.setParameter(operation);
			case 'rename_parameter': return this.renameParameter(operation.name, operation.to);
			case 'delete_parameter': return this.deleteParameter(operation.name);
			case 'edit_feature': return this.editFeature(operation);
			case 'set_sheet_rule': return this.setSheetRule(operation);
			case 'add_nest': return this.addNest(operation);
			case 'edit_nest': return this.editNest(operation);
			case 'add_construction': return this.addConstruction(operation);
			case 'edit_construction': return this.editConstruction(operation);
			case 'edit_reference': return this.editReference(operation);
			case 'set_material': return this.setMaterial(operation);
			case 'set_marker': return this.setMarker(operation.after);
			case 'suppress': return this.suppress(operation.ids as number[], operation.suppressed ?? true);
			case 'rename': return this.rename(operation.kind, operation.id as number, operation.name);
			case 'delete': return this.remove(operation.kind, operation.id as number, operation.cascade ?? false);
		}
	}

	private importBodies({ fileName, bodies }: ImportBodies): void {
		const id = nextItemId(this.project);
		const feature = importIntoProject(this.project, id, bodies, fileName);
		this.insert({ kind: 'feature', item: feature });
		this.made.push({ id, kind: feature.kind });
	}

	private async importMeshes({ fileName, meshes, placement }: ImportMeshes): Promise<void> {
		let next = nextItemId(this.project);
		const added = fileReferences(fileName, meshes, placement, (this.project.references ?? []).map(({ name }) => name), () => next++);
		addFileReferences(this.project, fileName, added);
		for (const item of added) this.made.push({ kind: 'reference', ...await referenceReport(item, this.context.mesh) });
	}

	private async editReference({ id: ref, ...operation }: Extract<PartOperation, { op: 'edit_reference' }>): Promise<void> {
		const { references = [] } = this.project;
		const { mesh } = this.context;
		const index = references.findIndex(({ id }) => id === ref);
		const before = references[index];
		if (!before) throw new Error(`There is no reference ${String(ref)} in this part.${references.length ? ` There are: ${references.map(({ id, name }) => `${id} (${name})`).join(', ')}.` : ''}`);
		const item = await editedReference(before, { ...operation, id: before.id }, moved => new MeshPlaces(() => [moved], mesh), mesh);
		references[index] = item;
		const moved = JSON.stringify([before.pose, before.scale]) !== JSON.stringify([item.pose, item.scale]);
		const cut = moved ? sectionedSketches(this.project.sketches, item.id) : [];
		this.made.push({
			edited: true, ...await referenceReport(item, mesh),
			...(cut.length ? { sketchesCutBefore: cut.map(({ id, name }) => ({ id, name })), note: 'These sketches keep the curves that they took from the mesh where it was. edit_sketch with update_mesh: true takes them from where it is now.' } : {}),
		});
	}

	private get values(): Map<string, number> {
		return parameterGraph(this.project.parameters).values;
	}

	private parameter(name: string): ProjectParameter {
		const parameter = this.project.parameters.find(entry => entry.name === name);
		if (!parameter) throw new Error(`There is no parameter ${name}.`);
		return parameter;
	}

	private setParameter({ name, expression, comment }: Extract<PartOperation, { op: 'set_parameter' }>): void {
		const { parameters } = this.project;
		const before = parameterGraph(parameters);
		const existing = parameters.find(entry => entry.name === name);
		if (!existing && expression === undefined) throw new Error(`There is no parameter ${name}. Give an expression to create it.`);
		const text = expression === undefined ? existing!.expression : String(expression).trim();
		const said = comment ?? existing?.comment;
		const [next] = readParameters([{ name, expression: text, ...(said ? { comment: said } : {}) }]);
		this.project.parameters = existing ? parameters.map(entry => entry === existing ? next : entry) : [...parameters, next];
		const after = parameterGraph(this.project.parameters);
		for (const [failed, message] of after.errors) {
			if (failed === name || !before.errors.has(failed)) throw new Error(`${failed}: ${message}`);
		}
		for (const [changed, value] of after.values) if (before.values.get(changed) !== value) this.changedParameters.add(changed);
		this.project.construction = currentConstruction(this.project.construction, after.values);
	}

	private renameParameter(name: string, to: string): void {
		this.parameter(name);
		if (this.project.parameters.some(entry => entry.name === to)) throw new Error(`There is a parameter ${to} already.`);
		const renames = new Map([[name, to]]);
		const parameters = readParameters(this.project.parameters.map(entry => ({
			...entry, name: entry.name === name ? to : entry.name, expression: renameExpression(entry.expression, renames),
		})));
		this.project = { ...renamedProject(this.project, renames), parameters };
		// The rest of the document is renamed once, from the names it has.
		const original = [...this.renames].find(([, current]) => current === name)?.[0] ?? name;
		if (original === to) this.renames.delete(original);
		else this.renames.set(original, to);
		if (this.changedParameters.delete(name)) this.changedParameters.add(to);
	}

	private deleteParameter(name: string): void {
		this.parameter(name);
		const mentions = (expressions: readonly string[]) => usedParameters(expressions, [{ name, expression: '' }]).length > 0;
		const renamed = (expressions: readonly string[]) => expressions.map(expression => renameExpression(expression, this.renames));
		const { otherParts } = this.context;
		const users = [
			...this.project.parameters.filter(entry => mentions([entry.expression])).map(entry => `parameter ${entry.name}`),
			...this.project.features.filter(feature => mentions(Object.values(feature.expressions ?? {}))).map(({ id }) => `“${this.context.featureName(this.project, id)}”`),
			...this.project.construction.filter(item => mentions(constructionExpressions(item))).map(item => `“${item.name}”`),
			...(this.project.sections ?? []).filter(section => mentions(Object.values(section.expressions ?? {}))).map(section => `“${section.name}”`),
			...(mentions(Object.values(this.project.sheetRule?.expressions ?? {})) ? ['the sheet metal rule'] : []),
			...this.project.sketches.filter(sketch => mentions(partExpressions({ construction: [], features: [], sketches: [sketch] }))).map(sketch => `“${sketch.name}”`),
			...otherParts.filter(({ project }) => mentions(renamed(partExpressions(project)))).map(part => `part “${part.name}”`),
			...(mentions(renamed(this.jointExpressions())) ? ['the joints of the assembly'] : []),
		];
		if (users.length) throw new Error(`${name} is used by ${users.join(', ')}.`);
		this.project.parameters = this.project.parameters.filter(entry => entry.name !== name);
		this.changedParameters.delete(name);
	}

	private featureIndex(id: number): number {
		const index = this.project.features.findIndex(feature => feature.id === id);
		if (index < 0) throw new Error(`There is no operation ${id} in this part. get_document lists them.`);
		return index;
	}

	/** The part up to the marker, for an operation that comes next. */
	private before(marker: TimelineMarker, features = this.project.features): ModelBefore {
		const { project, context } = this;
		return {
			unfolds: () => openUnfolds({ features }, activeFeatureCount({ ...project, features }, marker)),
			project: { ...project, features },
			geometry: () => context.build(project, marker),
			sketch: id => context.placeSketch(project, marker, id),
			projectFace: face => context.projectFace(project, marker, face),
			sketchNames: id => this.sketchNames.get(id),
			mesh: context.mesh,
			pieces: feature => {
				const copy = structuredClone({ ...project, features: features.filter(({ id }) => id !== feature.id) });
				if (copy.timelineOrder) copy.timelineOrder = copy.timelineOrder.filter(id => id !== feature.id);
				insertTimelineItem(copy, { kind: 'feature', item: feature }, timelineSlot(resolveTimelineEntries(copy), marker));
				return context.pieces(copy, feature.id, feature.id);
			},
		};
	}

	/** A Tab & Slot with the walls that its edges face, where it was given none. */
	private async withWalls(feature: Feature | TabSlotDraft, marker: TimelineMarker, features = this.project.features): Promise<Feature> {
		if (feature.kind !== 'tab_slot' || !feature.joints.some(({ wall }) => !wall)) return feature as Feature;
		const { joints } = await this.context.tabSlotMade({ ...this.project, features }, marker, feature);
		return { ...feature, joints: joints.map(({ joint, wall }) => ({ edge: feature.joints[joint].edge, wall })) };
	}

	private giveName(as: string | undefined, id: number): void {
		if (as === undefined) return;
		if (this.items.has(as)) throw new Error(`There is a $${as} already.`);
		this.items.set(as, id);
	}

	private insert(entry: { kind: 'feature'; item: Feature } | { kind: 'sketch'; item: SketchFeature } | { kind: 'construction'; item: ConstructionItem }): void {
		if (insertTimelineItem(this.project, entry, timelineSlot(resolveTimelineEntries(this.project), this.marker))) this.marker = entry.item.id;
	}

	private async addFeature({ op: _op, as, kind, name, ...input }: Extract<PartOperation, { op: 'add_feature' }>): Promise<void> {
		if (!Object.hasOwn(featureInputs, kind)) throw new Error(`There is no ${kind} to add. These are: ${operationKinds.join(', ')}. describe_operations tells what they take.`);
		checkNeeded(kind, input);
		const id = nextItemId(this.project);
		const base = { kind, id, ...featureInputs[kind].base(input), ...(name ? { name: name.trim().slice(0, nameLimit) } : {}) };
		const references = new References(this.before(this.marker));
		const set = await translateInput(kind, input, references, base);
		const feature = withCopyNames(await this.withWalls(editFeature(base as unknown as Feature, set, [], this.values), this.marker));
		this.insert({ kind: 'feature', item: feature });
		ensureSheetRule(this.project);
		giveSheetMaterial(this.project, feature);
		this.check();
		const unknown = unknownFields(this.project.features[this.featureIndex(id)], set);
		if (unknown.length) throw new Error(`${kind} has no use for ${unknown.join(', ')} here. It takes: ${Object.keys(featureInputs[kind].fields).join(', ')}. describe_operations explains them.`);
		this.giveName(as, id);
		this.made.push({ ...(as ? { as } : {}), id, kind, ...(Object.keys(references.chosen).length ? { chosen: references.chosen } : {}) });
	}

	private async addConstruction({ op: _op, as, name, ...input }: Extract<PartOperation, { op: 'add_construction' }>): Promise<void> {
		const before = this.before(this.marker);
		const refs = new References(before);
		const definition = await readConstructionInput(input, refs, this.values);
		const id = nextItemId(this.project);
		const item: ConstructionItem = { id, name: name?.trim().slice(0, nameLimit) || constructionModes[definition.mode].label, ...definition };
		const geometry = await this.placed(item, before);
		this.insert({ kind: 'construction', item });
		this.giveName(as, id);
		this.made.push({ ...(as ? { as } : {}), id, kind: 'construction', ...geometry, ...(Object.keys(refs.chosen).length ? { chosen: refs.chosen } : {}) });
	}

	private async editConstruction({ op: _op, id: ref, ...input }: Extract<PartOperation, { op: 'edit_construction' }>): Promise<void> {
		const { construction } = this.project;
		const index = construction.findIndex(({ id }) => id === ref);
		if (index < 0) throw new Error(`There is no construction item ${String(ref)} in this part.`);
		const { id, name } = construction[index];
		const entries = resolveTimelineEntries(this.project);
		const place = entries.findIndex(entry => entry.id === id);
		const before = this.before(place > 0 ? entries[place - 1].id : null);
		const refs = new References(before);
		const item: ConstructionItem = { id, name, ...await readConstructionInput(input, refs, this.values, construction[index]) };
		const changed = { ...this.project, construction: construction.map(entry => entry === construction[index] ? item : entry) };
		if (isCircular(changed) && !isCircular(this.project)) throw new Error(`This would make “${name}” from something that is made from it.`);
		const geometry = await this.placed(item, before);
		construction[index] = item;
		// A spline may now go through points that were made after it.
		if (constructionModes[item.mode].kind === 'curve' && this.project.timelineOrder) this.project.timelineOrder = deriveTimelineOrder(this.project);
		this.made.push({ id, edited: true, ...geometry, ...(Object.keys(refs.chosen).length ? { chosen: refs.chosen } : {}) });
	}

	/** Where an item lies on the model before it. One that lies nowhere is refused. */
	private async placed(item: ConstructionItem, before: ModelBefore): Promise<Fields> {
		const items = [...this.project.construction.filter(({ id }) => id !== item.id), item];
		const resolver = await constructionResolver(before, items, [{ kind: 'construction', id: item.id }]);
		const { geometry, handles } = resolver.item(item.id) ?? {};
		if (geometry?.kind === 'curve') {
			const tangents = tangentReport(item, handles);
			return { points: item.inputs.map(input => triple(resolver.resolvePoint(input)!.point)), ...geometryReport(geometry), ...(tangents.length ? { tangents } : {}) };
		}
		if (!geometry && constructionModes[item.mode].kind === 'curve') {
			const problem = resolver.tangentProblem(item);
			if (!problem) throw new Error('These do not give a spline: a point has no place here, or two that follow one another are in the same place.');
			throw new Error(`The tangent of point ${problem.index + 1} gives no direction: ${problem.reason === 'square'
				? 'the spline runs square to this face there, so it cannot lie in it. Use align "normal", or a direction.' : 'what it follows is not there now, or has no direction at this point.'}`);
		}
		if (!geometry) throw new Error(`These do not give ${constructionModes[item.mode].kind === 'axis' ? 'an axis' : `a ${constructionModes[item.mode].kind}`}: the planes or lines may be parallel, or the points one.`);
		return geometryReport(geometry);
	}

	private async setMaterial({ bodies, material: choice }: Extract<PartOperation, { op: 'set_material' }>): Promise<void> {
		// Bodies of the whole timeline: a material does not depend on the marker.
		const isFlat = (body: unknown): body is number => typeof body === 'number' && isFlatPatternBody(this.project, body);
		const solid = bodies.filter(body => !isFlat(body));
		const ids = [...solid.length ? await new References(this.before(undefined)).bodies(solid) : [], ...new Set(bodies.filter(isFlat))];
		const materials = structuredClone(this.project.materials ?? []);
		const assigned = { ...this.project.bodyMaterials };
		const material = choice === null ? undefined : chooseMaterial(materials, choice);
		for (const id of ids) {
			if (material) assigned[id] = material.id;
			else delete assigned[id];
		}
		this.project.materials = readMaterials(materials);
		this.project.bodyMaterials = assigned;
		this.painted.push({ bodies: ids, material: material?.name ?? null });
	}

	private setSheetRule({ op: _op, ...input }: Extract<PartOperation, { op: 'set_sheet_rule' }>): void {
		const { material: choice } = input;
		const before = this.project.sheetRule ?? (choice === undefined ? firstSheetRule(this.project) : defaultSheetRule());
		this.project.sheetRule = editedSheetRule(before, input, this.values);
		if (choice !== undefined) {
			const materials = structuredClone(this.project.materials ?? []);
			const material = choice === null ? undefined : chooseMaterial(materials, choice);
			this.project.materials = readMaterials(materials);
			setSheetMaterial(this.project, material?.id);
		}
		this.ruled = true;
	}

	private async addNest({ op: _op, as, name, ...input }: Extract<PartOperation, { op: 'add_nest' }>): Promise<void> {
		const { bodies, flats } = await this.before(this.marker).geometry();
		if (!flats?.size) throw new Error('There is no flat pattern to lay out here. Add a flat_pattern first.');
		const nest = editedNest({ ...nestDefaults, parts: [...flats.keys()].map(pattern => ({ pattern, quantity: 1 })) }, input);
		const model = bodies.reduce((box, body) => box.union(bodyBounds(body)), new Box3());
		for (const { plane: { origin, x_dir, y_dir }, bounds } of flats.values()) {
			for (const u of [bounds[0][0], bounds[1][0]]) for (const v of [bounds[0][1], bounds[1][1]]) {
				model.expandByPoint(new Vector3(...origin).addScaledVector(new Vector3(...x_dir), u).addScaledVector(new Vector3(...y_dir), v));
			}
		}
		const { sketches } = this.project;
		const id = nextItemId(this.project);
		const sketch: SketchFeature = {
			id, name: name?.trim().slice(0, nameLimit) || `Nest ${sketches.filter(entry => entry.nest).length + 1}`, support: null,
			plane: nestPlane({ right: model.max.x, front: model.min.y }, sketches), snapshot: undefined, links: [], constructionEdges: [],
		};
		const report = await this.layOut(sketch, nest, flats);
		this.insert({ kind: 'sketch', item: sketch });
		this.giveName(as, id);
		this.made.push({ ...(as ? { as } : {}), id, kind: 'nest', plane: planeReport(sketch.plane as SketchPlane), ...report });
	}

	private async editNest({ op: _op, id: ref, ...input }: Extract<PartOperation, { op: 'edit_nest' }>): Promise<void> {
		const sketch = this.project.sketches.find(({ id }) => id === ref);
		if (!sketch?.nest) throw new Error(`There is no nest ${String(ref)} in this part.`);
		const { flats = new Map() } = await this.before(undefined).geometry();
		const report = await this.layOut(sketch, editedNest(nestSettings(sketch.nest), input), flats);
		this.made.push({ id: sketch.id, edited: true, kind: 'nest', ...report });
	}

	/** Draws a sketch of flat patterns on a sheet. */
	private async layOut(sketch: SketchFeature, wanted: Omit<Nest, 'made'>, flats: ReadonlyMap<number, FlatPattern>): Promise<Fields> {
		const pattern = (id: number) => flats.get(id);
		const known = [...flats.keys()].map(id => `${id} (${this.context.bodyName(this.project, id)})`).join(', ') || 'none';
		const lost = wanted.parts.find(part => part.quantity > 0 && !flats.has(part.pattern));
		if (lost) throw new Error(`There is no flat pattern ${lost.pattern} here. Flat patterns: ${known}.`);
		const problem = nestProblem(wanted, pattern, String, resolveSheetRule(this.project.sheetRule, this.values).rule.kerf);
		if (problem) throw new Error(problem);
		const settings = { ...wanted, parts: wanted.parts.filter(({ quantity }) => quantity > 0) };
		const laid = settings.parts.map(part => flats.get(part.pattern)!);
		const layout = await this.context.nest(nestInput(settings, laid));
		if (!layout) throw new Error('The layout was given up. Try again.');
		const report = layoutReport(settings, layout);
		if (!layout.places.length) throw new Error(`No part fits on this sheet. ${JSON.stringify(report.leftOver)}`);
		const copy = { ...sketch, snapshot: nestSnapshot(laidPatterns(layout.places, laid), settings.size), links: [], constructionEdges: [] };
		const { state } = await this.context.placeSketch({ ...this.project, sketches: [...this.project.sketches.filter(({ id }) => id !== sketch.id), copy] }, undefined, sketch.id);
		Object.assign(sketch, copy, { snapshot: state.snapshot, nest: { ...settings, made: nestStamp(settings.parts, pattern)! } });
		return report;
	}

	private setMarker(after: Extract<PartOperation, { op: 'set_marker' }>['after']): void {
		const entries = resolveTimelineEntries(this.project);
		if (after !== null && after !== 'end' && !entries.some(({ id }) => id === after)) throw new Error(`The timeline has no item ${after}.`);
		this.marker = after === 'end' || after === entries.at(-1)?.id ? undefined : after as number | null;
	}

	private async editFeature({ id: ref, set = {}, unset = [] }: Extract<PartOperation, { op: 'edit_feature' }>): Promise<void> {
		const id = ref as number;
		const index = this.featureIndex(id);
		if (!Object.keys(set).length && !unset.length) throw new Error('Nothing to change: give set or unset.');
		const { features } = this.project;
		const entries = resolveTimelineEntries(this.project);
		const place = entries.findIndex(entry => entry.id === id);
		const marker = place > 0 ? entries[place - 1].id : null;
		const references = new References(this.before(marker, features.slice(0, index)));
		const change = await translateInput(inputKind(features[index]), set, references, features[index] as unknown as Fields);
		features[index] = withCopyNames(await this.withWalls(editFeature(features[index], change, unset, this.values), marker, features.slice(0, index)), features[index]);
		this.check();
		const feature = this.project.features[index];
		const unknown = unknownFields(feature, change);
		if (unknown.length) {
			throw new Error(`This ${feature.kind} has no use for ${unknown.join(', ')}. Its fields: ${fieldNames(feature).join(', ')}. get_document gives them in full with items: [${id}].`);
		}
		if (Object.keys(references.chosen).length) this.made.push({ id, edited: true, chosen: references.chosen });
	}

	/** Where a new sketch lies, and what the model projects into it. */
	async sketchPlane(value: unknown = 'XY'): Promise<{ support: SketchFeature['support']; plane?: ProfilePlane; frame: SketchPlane; edges: ProjectedEdge[] }> {
		const flat = (plane: ProfilePlane) => ({ support: null, plane, frame: 'axis' in plane ? datumFrame(plane) : plane, edges: [] });
		const datum = (name: unknown, offset: unknown = 0) => {
			const axis = sectionPlanes.find(entry => entry === String(name).toUpperCase());
			if (!axis || typeof offset !== 'number') throw new Error('plane is XY, XZ or YZ, one of these with an offset, or a planar face.');
			// Up in the sketch is up in the part.
			return flat({ axis, offset, ...(axis === 'XZ' ? { z_up: true } : {}) });
		};
		if (typeof value === 'string') return datum(value);
		if (!isFields(value)) throw new Error('plane is XY, XZ or YZ, { "axis": "XY", "offset": 10 }, { "face": … }, { "construction": id }, { "origin", "normal" } or ' + `${meshPlaneForms}.`);
		if (value.axis !== undefined) {
			onlyFields(value, ['axis', 'offset'], 'plane');
			return datum(value.axis, value.offset);
		}
		if (value.construction !== undefined) {
			onlyFields(value, ['construction'], 'plane');
			const { places } = new References(this.before(this.marker));
			const geometry = await places.located(places.constructionPlane(value.construction, 'plane'));
			if (geometry.kind === 'plane') return flat(uprightPlane(geometry.plane));
		}
		if (value.reference !== undefined) {
			const { places: { mesh } } = new References(this.before(this.marker));
			const input = await mesh.plane(value, 'plane');
			return flat(uprightPlane(meshSketchPlane(input, mesh.item(input.reference, 'plane'))));
		}
		if (value.origin !== undefined) {
			onlyFields(value, ['origin', 'normal'], 'plane');
			const { origin } = value;
			if (!Array.isArray(origin) || origin.length !== 3 || !origin.every(Number.isFinite)) throw new Error('plane: origin is three numbers.');
			const normal = new Vector3(...readDirection(value.normal, 'plane: normal')).normalize();
			const x = new Vector3(Math.abs(normal.x) < 0.9 ? 1 : 0, Math.abs(normal.x) < 0.9 ? 0 : 1, 0).cross(normal).normalize();
			return flat(uprightPlane({ origin: origin as unknown as SketchPlane['origin'], x_dir: x.toArray(), y_dir: normal.clone().cross(x).toArray() }));
		}
		const before = this.before(this.marker);
		const inner = isFields(value.face) && !('role' in value.face) ? value.face : value;
		const { face } = await new References(before).face(inner, 'plane');
		const support = { ...face, z_up: true as const };
		const { frame, edges } = await before.projectFace(support).catch((error: unknown) => {
			throw error instanceof AgentError ? error : new Error(`A sketch needs a planar face, and this one cannot take it: ${error instanceof Error ? error.message : String(error)}`);
		});
		return { support, frame, edges };
	}

	/** Curves that the plane of a sketch cuts out of meshes, as references of the sketch, with their names in it. */
	private async meshCurves(mesh: SketchMeshCurves | SketchMeshCurves[], frame: SketchPlane, known: readonly SketchReference[] = []) {
		const { places } = new References(this.before(this.marker));
		const references: SketchReference[] = [];
		const names: Record<string, string> = {}, cut: Record<string, string> = {};
		const taken = new Set([...known.map(({ id }) => id)]);
		let next = 1;
		const list = Array.isArray(mesh) ? mesh : [mesh];
		for (const [index, value] of list.entries()) {
			const what = list.length > 1 ? `mesh[${index}]` : 'mesh';
			if (!isFields(value)) throw new Error(`${what} is { "reference": id, "curves": ["1", "2.3"], "as": name, "construction": true }.`);
			onlyFields(value, ['reference', 'curves', 'as', 'construction'], what);
			const { curves, as, construction } = value as unknown as SketchMeshCurves;
			if (as !== undefined && !(typeof as === 'string' && /^[A-Za-z_]\w*$/.test(as))) throw new Error(`${what}: as is a name of letters, digits and _.`);
			if (construction !== undefined && typeof construction !== 'boolean') throw new Error(`${what}: construction is true or false.`);
			if (curves !== undefined && !(Array.isArray(curves) && curves.length && curves.every(curve => typeof curve === 'string'))) throw new Error(`${what}: curves lists outlines and curves by the names that read_reference gives, such as ["1", "2.3"].`);
			const item = places.mesh.item(value.reference, what);
			const meshFrame = sectionFrame(frame, item);
			const loops = await this.context.mesh.section(item, meshFrame);
			if (!loops.length) throw new Error(`${what}: the plane of the sketch does not cut “${item.name}”.`);
			const wanted = new Set(curves);
			const found = loops.flatMap((loop, outline) => loop.curves.flatMap((segments, curve) => {
				const name = curveName(outline, curve);
				if (curves && !wanted.has(name) && !wanted.has(loopName(outline))) return [];
				return [{ name, segments }];
			}));
			const missing = [...wanted].find(name => !found.some(curve => curve.name === name || curve.name.startsWith(`${name}.`)));
			if (missing !== undefined) throw new Error(`${what}: the section has no curve "${missing}". It has: ${loops.slice(0, 20).map(({ curves: { length } }, outline) => `${loopName(outline)} (${length} ${length === 1 ? 'curve' : 'curves'})`).join(', ')}. read_reference tells what they are.`);
			for (const { name, segments } of found) {
				while (taken.has(`Ref-${next}`)) next++;
				const id = `Ref-${next}`;
				taken.add(id);
				references.push({ id, source: { kind: 'meshCurve', reference: item.id, segments, stamp: { mesh: item.mesh, ...meshFrame } }, ...(construction ? { construction } : {}) });
				if (as) names[`${as}.${name}`] = `projection:${id}:0`;
				else cut[name] = `projection:${id}:0`;
			}
		}
		if (references.length > maxMeshCurves) throw new Error(`mesh gives ${references.length} curves, and a sketch takes ${maxMeshCurves} at a time. Choose some with curves.`);
		return { references, names, cut };
	}

	private async addSketch({ as, name, plane: place, mesh, geometry, constraints }: Extract<PartOperation, { op: 'add_sketch' }>): Promise<void> {
		const { support, plane, frame, edges: own } = await this.sketchPlane(place);
		const cut = mesh && await this.meshCurves(mesh, frame);
		const start = cut && { externalReferences: cut.references };
		const projected = start && projectionSupport({ support, plane, snapshot: start }, () => undefined);
		const edges = projected ? (await this.before(this.marker).projectFace(projected)).edges : own;
		const id = nextItemId(this.project);
		const { sketches } = this.project;
		const { state, report } = await this.context.buildSketch({
			...(start ? { snapshot: start, names: cut.names } : {}),
			links: [], edges, constructionEdges: [], commands: onPlane({ geometry, constraints } as SketchCommands, frame), parameters: this.values,
		});
		this.insert({ kind: 'sketch', item: {
			id, name: name?.trim().slice(0, nameLimit) || `Sketch ${sketches.length + 1}`, support, plane, snapshot: state.snapshot, links: [], constructionEdges: [],
		} });
		this.giveName(as, id);
		this.made.push({ ...(as ? { as } : {}), id, kind: 'sketch', ...this.drawn(id, { state, report }, frame), ...(cut && Object.keys(cut.cut).length ? { meshCurves: cut.cut } : {}) });
	}

	private async editSketch({ id: ref, mesh, update_mesh: update, remove, dimensions, geometry, constraints }: Extract<PartOperation, { op: 'edit_sketch' }>): Promise<void> {
		const id = ref as number;
		const sketch = this.project.sketches.find(entry => entry.id === id);
		if (!sketch) throw new Error(`There is no sketch ${String(ref)} in this part.`);
		if (!mesh && !update && ![remove, dimensions, geometry, constraints].some(list => list?.length)) throw new Error('Nothing to change: give mesh, update_mesh, remove, dimensions, geometry or constraints.');
		let placed = await this.context.placeSketch(this.project, undefined, id);
		let cut: Awaited<ReturnType<PartDraft['meshCurves']>> | undefined;
		let lost: string[] = [];
		if (mesh || update) {
			let references = (sketch.snapshot as { externalReferences?: SketchReference[] }).externalReferences ?? [];
			if (update) {
				const fresh = await this.recut(sketch, placed.plane);
				references = references.map(entry => fresh.found.has(entry.id) ? { ...entry, source: fresh.found.get(entry.id)! } : entry);
				lost = fresh.lost;
			}
			if (mesh) {
				cut = await this.meshCurves(mesh, placed.plane, references);
				references = [...references, ...cut.references];
			}
			sketch.snapshot = { ...sketch.snapshot as object, externalReferences: references };
			placed = await this.context.placeSketch(this.project, undefined, id);
		}
		const { plane, projection } = placed;
		const built = await this.context.buildSketch({
			snapshot: sketch.snapshot, links: sketch.links, edges: projection?.edges ?? [], constructionEdges: sketch.constructionEdges,
			commands: onPlane({ remove, set: dimensions, geometry, constraints } as SketchCommands, plane), names: { ...this.sketchNames.get(id), ...cut?.names }, parameters: this.values,
		});
		sketch.snapshot = built.state.snapshot;
		this.made.push({
			id, edited: true, ...this.drawn(id, built, plane), ...(cut && Object.keys(cut.cut).length ? { meshCurves: cut.cut } : {}),
			...(lost.length ? { keptAsCut: lost, note: 'The mesh has nothing like these curves there now, so they are where they were. Remove them, or take others with mesh.' } : {}),
		});
	}

	/** The curves that a sketch took from meshes, cut anew where the meshes are now. */
	private async recut(sketch: SketchFeature, plane: SketchPlane): Promise<{ found: Map<string, MeshCurveSource>; lost: string[] }> {
		const own = sketchReferences(sketch).flatMap(({ id, source }) => source.kind === 'meshCurve' ? [{ id, source }] : []);
		if (!own.length) throw new Error('update_mesh: this sketch has no curves of a mesh.');
		const found = new Map<string, MeshCurveSource>();
		for (const item of this.project.references ?? []) {
			const curves = own.filter(({ source }) => source.reference === item.id);
			if (!curves.length) continue;
			const frame = sectionFrame(plane, item);
			for (const [id, segments] of matchSection(curves, await this.context.mesh.section(item, frame), frame)) found.set(id, { kind: 'meshCurve', reference: item.id, segments, stamp: { mesh: item.mesh, ...frame } });
		}
		return { found, lost: own.flatMap(({ id }) => found.has(id) ? [] : [`projection:${id}:0`]) };
	}

	/** What an agent needs to know of a sketch to build on it. */
	private drawn(id: number, { state, report }: BuiltSketch, plane: SketchPlane): Fields {
		this.sketchNames.set(id, report.names);
		const { names, degreesOfFreedom, free, notes } = report;
		return {
			plane: planeReport(plane), ...(Object.keys(names).length ? { names } : {}), regions: regionsReport(state),
			degreesOfFreedom, ...(free.length ? { free } : {}), ...(notes.length ? { notes } : {}),
		};
	}

	private suppress(ids: readonly number[], suppressed: boolean): void {
		for (const id of ids) {
			const feature = this.project.features[this.featureIndex(id)];
			if (suppressed) feature.suppressed = true;
			else delete feature.suppressed;
		}
	}

	private itemName(kind: ItemKind, id: number): string | undefined {
		const { features, sketches, construction, sections, references } = this.project;
		if (kind === 'feature') return features.some(feature => feature.id === id) ? this.context.featureName(this.project, id) : undefined;
		if (kind === 'body') return this.context.bodyName(this.project, id);
		return (kind === 'sketch' ? sketches : kind === 'construction' ? construction : kind === 'reference' ? references ?? [] : sections ?? []).find(entry => entry.id === id)?.name;
	}

	private rename(kind: ItemKind, id: number, rawName: string): void {
		const name = rawName.trim().slice(0, nameLimit).trimEnd();
		if (!name) throw new Error('The name is empty.');
		if (this.itemName(kind, id) === undefined) throw new Error(`There is no ${kind} ${id} in this part.`);
		if (kind === 'body') {
			(this.project.bodyNames ??= {})[id] = name;
			return;
		}
		const { features, sketches, construction, sections = [], references = [] } = this.project;
		const items: { id: number; name?: string }[] = { feature: features, sketch: sketches, construction, section: sections, reference: references }[kind];
		items.find(entry => entry.id === id)!.name = name;
	}

	private remove(kind: ItemKind, id: number, cascade: boolean): void {
		const plan = planDeletion(this.project, { kind, id }, this.context.splitBodies);
		if (!plan) throw new Error(`There is no ${kind} ${id} in this part.`);
		const items = this.planned(plan);
		// An operation and the bodies it makes are one thing.
		const own = kind === 'body' ? splitBodyOwner(id) ?? id : kind === 'feature' ? id : undefined;
		const dependents = items.filter(item => !(item.kind === kind && item.id === id)
			&& !(own !== undefined && (kind === 'body' ? item.kind === 'feature' && item.id === own : item.kind === 'body' && (splitBodyOwner(item.id) ?? item.id) === own)));
		if (dependents.length && !cascade) {
			throw new AgentError('invalid_operation', `${dependents.length} other ${dependents.length === 1 ? 'item depends' : 'items depend'} on it: `
				+ `${dependents.slice(0, 10).map(item => `${item.kind} “${item.name}”`).join(', ')}${dependents.length > 10 ? '…' : ''}. Delete them too with cascade: true.`, { dependents });
		}
		this.marker = markerAfterDeletion(resolveTimelineEntries(this.project), this.marker, plan);
		removeFromProject(this.project, plan);
		this.deleted.push(...items);
	}

	private planned(plan: DeletionPlan): DeletedItem[] {
		const list = (kind: ItemKind, ids: ReadonlySet<number>) => [...ids].map(id => ({ kind, id, name: this.itemName(kind, id) ?? '' }));
		return [
			...list('feature', plan.features), ...list('sketch', plan.sketches), ...list('construction', plan.construction),
			...list('section', plan.sections), ...list('reference', plan.references), ...list('body', plan.bodies),
		];
	}
}

/** A material of the document by its ID or name, a built-in one, or one made of the fields given. */
function chooseMaterial(materials: DocumentMaterial[], choice: Exclude<MaterialChoice, null>): DocumentMaterial {
	const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
	const preset = (name: string) => materialPresetById(name) ?? MATERIAL_PRESETS.find(({ label }) => same(label, name));
	const known = () => `Of the document: ${materials.map(({ id, name }) => `${id} (${name})`).join(', ') || 'none'}. Built in: ${MATERIAL_PRESETS.map(({ id }) => id).join(', ')}.`;
	if (typeof choice === 'number') {
		const found = materials.find(({ id }) => id === choice);
		if (!found) throw new Error(`There is no material ${choice}. ${known()}`);
		return found;
	}
	if (typeof choice === 'string') {
		const found = materials.find(({ name }) => same(name, choice));
		const builtIn = found ? undefined : preset(choice);
		if (!found && !builtIn) throw new Error(`There is no material “${choice}”. ${known()} Or give { "name", "color", "density" }.`);
		return found ?? presetMaterial(materials, builtIn!);
	}
	const { base = 'matte-plastic', name, ...fields } = choice;
	const builtIn = typeof base === 'string' ? preset(base) : undefined;
	if (!builtIn) throw new Error(`base is a built-in material: ${MATERIAL_PRESETS.map(({ id }) => id).join(', ')}.`);
	onlyFields(fields, ['color', 'density', 'opacity', 'metalness', 'roughness', 'specularIntensity', 'ior', 'texture', 'textureScale', 'textureAngle'], 'A new material, besides name and base,');
	if (typeof name !== 'string' || !name.trim()) throw new Error('A new material needs a name.');
	const [made] = readMaterials([{ ...builtIn.material, density: builtIn.density, ...fields, id: nextMaterialId(materials), name: uniqueMaterialName(materials, name.trim()) }]);
	materials.push(made);
	return made;
}

/** Commands with every point of the part, which has three numbers, in the coordinates of the sketch. */
function onPlane(commands: SketchCommands, plane: SketchPlane): SketchCommands {
	const convert = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.length === 3 && value.every(Number.isFinite) ? holeLocalPoint(plane, value as [number, number, number]) : value.map(convert);
		return isFields(value) ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, convert(entry)])) : value;
	};
	return { ...commands, ...(commands.geometry ? { geometry: convert(commands.geometry) as SketchCommands['geometry'] } : {}) };
}
