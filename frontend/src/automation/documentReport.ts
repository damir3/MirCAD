import { currentConstruction } from '../construction';
import { explodeStepName, jointDofs, jointName, linkedValues, linkName, occurrenceName, poseAngles, rigidGroupName, type Assembly, type Explode } from '../assembly';
import { projectBodyName } from '../featureParameters';
import { partBodyMaterials } from '../bodySources';
import type { PartRecord } from '../mircadDocument';
import type { SettledAssembly } from '../jointEvaluation';
import type { DisplayBody, CrossSlotMade, FlatPattern, TabSlotMade } from '../modelProtocol';
import { parameterGraph } from '../parameters';
import type { TimelineMarker } from '../partBuildService';
import type { Feature, Project } from '../project';
import { findTimelineEntry, resolveTimelineEntries } from '../timelineModel';
import { readableFeature } from './featureEdit';
import { inputKind } from './featureInputs';
import { bodyBounds, boundsReport, seams } from './geometryQuery';
import { AgentError, type DocumentSection } from './protocol';
import { crossSlotReport, flatPatternReport, isOutdated, nestSettings, sheetRuleReport, tabSlotReport } from './sheetReport';
import { sketchView } from './sketchView';

export interface PartSource {
	id: number;
	name: string;
	/** With the document's parameters and materials. */
	project: Project;
	marker: TimelineMarker;
	/** Hidden in the Model workspace; known for the active part. */
	hiddenBodies?: ReadonlySet<number>;
	/** The same of the meshes that the part is drawn after. */
	hiddenReferences?: ReadonlySet<number>;
	/** What is wrong with an operation, by its id; known for the active part. */
	problems?: ReadonlyMap<number, string>;
	/** The bodies that operations such as Split leave besides their own; known for the active part. */
	splitBodies?: ReadonlyMap<number, number[]>;
}

export interface PartGeometry {
	bodies: readonly DisplayBody[];
	/** The bodies' native records, for measuring. */
	records(ids: readonly number[]): Promise<(Uint8Array | undefined)[]>;
	/** The flat patterns, which are not among the bodies. */
	flats?: ReadonlyMap<number, FlatPattern>;
	/** What each Tab & Slot made, by id. */
	tabSlots?: ReadonlyMap<number, TabSlotMade>;
	/** What each Cross Slots made, by id. */
	crossSlots?: ReadonlyMap<number, CrossSlotMade>;
	/** Where the build stopped. */
	failure?: string;
	/** What is wrong with operations and sketches, by id. */
	problems?: ReadonlyMap<number, string>;
}

export interface DocumentSource {
	name: string;
	version: string;
	activePart: number;
	parts: readonly Pick<PartRecord, 'id' | 'name' | 'project'>[];
	assembly?: Readonly<Assembly>;
	featureName(feature: Feature, index: number): string;
}

const longestText = 300;
const longestList = 200;
const round = (value: number) => Math.round(value * 1e6) / 1e6 || 0;

/** Stored data in short: rounded, without empty lists, and with imported files and the like left out. */
export function brief(value: unknown): unknown {
	if (typeof value === 'number') return round(value);
	if (typeof value === 'string') return value.length > longestText ? `(${value.length} characters left out)` : value;
	if (ArrayBuffer.isView(value)) return `(${value.byteLength} bytes left out)`;
	if (Array.isArray(value)) {
		const list = value.slice(0, longestList).map(brief);
		return value.length > longestList ? [...list, `(${value.length - longestList} more left out)`] : list;
	}
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && !(Array.isArray(entry) && !entry.length))
		.map(([key, entry]) => [key, brief(entry)]));
}

export function bodyNames(part: PartSource, bodies: readonly DisplayBody[]): (id: number) => string {
	const { values } = parameterGraph(part.project.parameters);
	return id => projectBodyName(part.project, id, values, { activeFeatureIds: new Set(part.project.features.map(feature => feature.id)), bodies });
}

function timeline({ project, marker, problems }: PartSource, featureName: DocumentSource['featureName'], found?: PartGeometry) {
	const entries = resolveTimelineEntries(project);
	const at = marker === null ? -1 : marker === undefined ? entries.length : entries.findIndex(({ id }) => id === marker);
	const last = marker !== null && at < 0 ? entries.length : at;
	return entries.map((entry, index) => {
		const item = findTimelineEntry(project, entry)!;
		const problem = problems?.get(entry.id) ?? found?.problems?.get(entry.id);
		return {
			id: entry.id,
			kind: item.kind,
			name: item.kind === 'feature' ? featureName(item.item, project.features.indexOf(item.item)) : item.item.name,
			...(item.kind === 'feature' ? { operation: inputKind(item.item) } : {}),
			...(item.kind === 'feature' && item.item.suppressed ? { suppressed: true } : {}),
			...(index > last ? { rolledBack: true } : {}),
			...(item.kind === 'sketch' && item.item.nest ? { nest: true, ...(isOutdated(item.item, found?.flats) ? { outdated: true } : {}) } : {}),
			...(problem ? { problem } : {}),
		};
	});
}

/** The timeline items asked for, in full. */
function details({ project }: PartSource, ids: readonly number[]) {
	const entries = resolveTimelineEntries(project);
	return ids.map(id => {
		const entry = entries.find(candidate => candidate.id === id);
		const found = entry && findTimelineEntry(project, entry);
		if (!found) throw new AgentError('not_found', `This part has no timeline item ${id}.`);
		if (found.kind === 'sketch') {
			const { name, plane, support, snapshot, nest } = found.item;
			return { kind: found.kind, data: brief({ id, name, ...(support ? { face: support } : { plane }), ...(nest ? { nest: nestSettings(nest) } : {}), ...sketchView(snapshot) }) };
		}
		return { kind: found.kind, data: brief(found.kind === 'feature' ? readableFeature(found.item) : found.item) };
	});
}

function bodies(part: PartSource, { bodies: shown, flats, tabSlots, crossSlots, failure }: PartGeometry, featureName: DocumentSource['featureName']) {
	const name = bodyNames(part, shown);
	const materials = partBodyMaterials(part.project);
	const operation = (id: number) => {
		const index = part.project.features.findIndex(feature => feature.id === id);
		return featureName(part.project.features[index], index);
	};
	return {
		bodies: shown.map(body => ({
			id: body.id, name: name(body.id), kind: body.kind,
			bounds: boundsReport(bodyBounds(body)),
			faces: body.faceKeys.length, edges: body.edges.length - seams(body).size,
			...(materials?.[body.id] ? { material: materials[body.id].name } : {}),
			...(part.hiddenBodies?.has(body.id) ? { hidden: true } : {}),
		})),
		...(flats?.size ? { flatPatterns: [...flats].map(([id, flat]) => flatPatternReport(id, name(id), flat, materials)) } : {}),
		...(tabSlots?.size ? { tabSlots: [...tabSlots].map(([id, made]) => tabSlotReport(id, operation(id), made)) } : {}),
		...(crossSlots?.size ? { crossSlots: [...crossSlots].map(([id, made]) => crossSlotReport(id, operation(id), made)) } : {}),
		...(failure ? { buildFailure: failure } : {}),
	};
}

/** The exploded view, with the components that a step moves alike told together. */
function explodeReport({ active, factor, steps }: Explode) {
	return {
		shown: active, factor: round(factor),
		steps: steps.map(step => {
			const moves = new Map<string, { components: number[]; translation: number[] }>();
			for (const { occurrence, translation } of step.moves) {
				const to = translation.map(round);
				const alike = moves.get(to.join());
				if (alike) alike.components.push(occurrence);
				else moves.set(to.join(), { components: [occurrence], translation: to });
			}
			return { id: step.id, name: explodeStepName(step), moves: [...moves.values()], ...(step.rotation ? { turn: brief(step.rotation) } : {}) };
		}),
	};
}

function assemblyReport({ assembly, parts }: DocumentSource, { poses, values: solved }: SettledAssembly) {
	if (!assembly) return undefined;
	const { occurrences, joints, motionLinks, rigidGroups } = assembly;
	const values = linkedValues(joints, motionLinks, solved);
	return {
		components: occurrences.map(occurrence => {
			const placed = poses.get(occurrence.id) ?? occurrence.pose;
			return {
				id: occurrence.id, name: occurrenceName(occurrence, parts), part: occurrence.part,
				position: placed.position.map(round), angles: poseAngles(placed).map(round),
				...(occurrence.grounded ? { grounded: true } : {}),
				...(occurrence.hidden ? { hidden: true } : {}),
				...(occurrence.suppressed ? { suppressed: true } : {}),
			};
		}),
		joints: joints.map(joint => ({
			id: joint.id, name: jointName(joint), type: joint.type, child: joint.child.occurrence, parent: joint.parent.occurrence,
			...(joint.axis && joint.axis !== 'z' ? { axis: joint.axis } : {}), ...(joint.flip ? { flip: true } : {}), ...(joint.asBuilt ? { asBuilt: true } : {}),
			...(joint.offset.some(Boolean) ? { offset: joint.offset.map(round) } : {}), ...(joint.angle ? { angle: round(joint.angle) } : {}),
			...(joint.passive ? { followsLinkage: true } : jointDofs(joint.type, joint.axis).length ? { values: Object.fromEntries(jointDofs(joint.type, joint.axis).map(dof => [dof, round(values.get(joint.id)![dof] ?? 0)])) } : {}),
			...(joint.limits && Object.keys(joint.limits).length ? { limits: brief(joint.limits) } : {}),
			...(joint.expressions && Object.keys(joint.expressions).length ? { expressions: joint.expressions } : {}),
			...(joint.suppressed ? { suppressed: true } : {}),
		})),
		...(motionLinks.length ? { motionLinks: motionLinks.map(link => ({ id: link.id, name: linkName(link), driver: link.driver, driven: link.driven, ratio: link.ratio, offset: link.offset })) } : {}),
		...(rigidGroups.length ? { rigidGroups: rigidGroups.map(group => ({ id: group.id, name: rigidGroupName(group), components: group.members.map(({ occurrence }) => occurrence) })) } : {}),
		...(assembly.explode?.steps.length ? { explode: explodeReport(assembly.explode) } : {}),
	};
}

/** The document, or the parts of it asked for. `geometry` is needed for the bodies only. */
export function documentReport(source: DocumentSource, part: PartSource, geometry: PartGeometry | undefined, include: ReadonlySet<DocumentSection>, items: readonly number[],
	/** Where the components stand, for the assembly. */
	settled: SettledAssembly = { poses: new Map(), values: new Map() },
	/** The meshes that the part is drawn after. */
	references: readonly Record<string, unknown>[] = [],
	/** The length and the bends of the splines, by id. */
	splines: ReadonlyMap<number, Record<string, unknown>> = new Map()): Record<string, unknown> {
	const { project } = part;
	const { values, errors } = parameterGraph(project.parameters);
	return {
		name: source.name,
		version: source.version,
		parts: source.parts.map(({ id, name }) => ({ id, name, ...(id === source.activePart ? { active: true } : {}) })),
		...(include.has('parameters') ? { parameters: project.parameters.map(({ name, expression, comment }) => ({
			name, expression,
			...(errors.has(name) ? { error: errors.get(name) } : { value: values.get(name) }),
			...(comment ? { comment } : {}),
		})) } : {}),
		...(include.has('materials') && project.materials?.length
			? { materials: project.materials.map(({ id, name, density, color }) => ({ id, name, color, ...(density ? { density } : {}) })) } : {}),
		part: {
			id: part.id,
			name: part.name,
			...(include.has('parameters') && project.sheetRule ? { sheetRule: sheetRuleReport(project.sheetRule, values, project.materials) } : {}),
			...(include.has('timeline') ? { timeline: timeline(part, source.featureName, geometry) } : {}),
			...(geometry ? bodies(part, geometry, source.featureName) : {}),
			...(include.has('construction') && project.construction.length ? { construction: currentConstruction(project.construction, values).map(item => ({ ...brief(item) as object, ...splines.get(item.id) })) } : {}),
			...(include.has('sections') && project.sections?.length ? { sections: brief(project.sections) } : {}),
			...(references.length ? { references } : {}),
			...(items.length ? { items: details(part, items) } : {}),
		},
		...(include.has('assembly') ? { assembly: assemblyReport(source, settled) } : {}),
	};
}

