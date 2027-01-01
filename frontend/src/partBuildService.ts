import { buildPercent, timelineSize, type BuildProgress } from './buildProgress';
import { contentKey } from './contentKey';
import type { ConstructionItem } from './construction';
import type { DisplayBody, FaceProjection, FlatPattern, LostEdges, ModelStep, ProjectionSupport, SeamReport, SheetPiece, SheetPieceStep, SketchPlane, CrossSlotMade, TabSlotMade } from './modelProtocol';
import { resolvePartFeature } from './featureParameters';
import { datumFrame, sketchProjectionSteps, tabSlotStep } from './modelInputs';
import { prepareModelSteps, type Placement } from './modelStepPlanner';
import type { ModelWorkerClient } from './modelWorkerClient';
import { parameterGraph, usedParameters } from './parameters';
import type { MeshPlacement } from './meshReference';
import { materialBodies, usesMeshes, withoutFlatPatterns, type Project, type TabSlotDraft, type TabSlotFeature } from './project';
import type { ResolvedSketch } from './sketchResolver';
import type { PointLink, ProjectedEdge, SketchState } from './sketchProtocol';
import { needsProjection, projectionSupport, sketchResolver, staticPlane } from './sketchReferences';
import { countActiveFeatures, resolveTimelineEntries, timelineSlot } from './timelineModel';

export interface PartBuild {
	bodies: DisplayBody[];
	/** What there is to know of the flat patterns, which are not among the bodies. */
	flats?: ReadonlyMap<number, FlatPattern>;
	/** What each Tab & Slot made, by id. */
	tabSlots?: ReadonlyMap<number, TabSlotMade>;
	crossSlots?: ReadonlyMap<number, CrossSlotMade>;
	/** The flat patterns as they lie beside the part. */
	flatBodies?: DisplayBody[];
	/** Each body's native record by body id, for interference checks. */
	records?: ReadonlyMap<number, Uint8Array>;
	failure?: string;
	/** What is wrong with operations and sketches, by id. */
	problems?: ReadonlyMap<number, string>;
	/** The bodies that Split Body operations made, by operation. */
	splitBodies?: ReadonlyMap<number, number[]>;
	/** Construction items before the timeline marker, for joints to attach to. */
	construction?: ConstructionItem[];
	/** What the expressions of those items use. */
	parameters?: ReadonlyMap<string, number>;
	/** Planes of sketches drawn on origin planes, which construction items may use. */
	sketchPlanes?: Record<number, SketchPlane>;
	/** Where the meshes stand that construction items may use. */
	meshes?: ReadonlyMap<number, MeshPlacement>;
}

/** A sketch as it stands in the model. */
export interface PlacedSketch {
	state: SketchState;
	plane: SketchPlane;
	/** What the model projects into it. */
	projection?: FaceProjection;
}

/** What the kernel is to build, once the sketches are solved. */
interface PreparedPart {
	steps: ModelStep[];
	states: Map<number, SketchState>;
	placements: Map<number, Placement>;
	splitBodies: Map<number, number[]>;
	failure?: string;
	problems: Map<number, string>;
}

export interface PartBuildContext {
	resolveSketches(sketches: Project['sketches'], parameters: Map<string, number>): Promise<ResolvedSketch[]>;
	/** With the parameters of the project being built, which need not be those of the open document. */
	solveProjection(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[], parameters: Map<string, number>): Promise<SketchState>;
	worker: Pick<ModelWorkerClient, 'buildPart' | 'pointSource' | 'projectFace' | 'bodyIds' | 'sheetPieces' | 'tabSlotMade' | 'stepSeams'>;
	/** Hears the percent of the part being built each time it rises, by the key of the build. */
	progress?(key: string, percent: number): void;
}

/** A timeline marker as the scene stores it: undefined is the end, null is before the first item. */
export type TimelineMarker = number | null | undefined;

/** What the kernel says of operations it left out, or built only in part. */
export function kernelProblems(blocked: readonly number[], lost: Iterable<LostEdges>): [number, string][] {
	return [
		...[...lost].map(({ id, missing, total }): [number, string] => [id, `${missing} of ${total} edges were not found and left out.`]),
		...blocked.map((id): [number, string] => [id, 'The kernel could not build it.']),
	];
}

export function sketchProblems(states: Iterable<readonly [number, SketchState]>): [number, string][] {
	return [...states].flatMap(([id, { parameterSolveError, projectionError }]): [number, string][] => {
		const problem = parameterSolveError ?? projectionError;
		return problem ? [[id, problem]] : [];
	});
}

const cacheLimit = 24;
const answerLimit = 200;

/** How many features are active before the timeline marker, as the Model workspace counts them. */
export function activeFeatureCount(project: Project, marker: TimelineMarker): number {
	const entries = resolveTimelineEntries(project);
	return countActiveFeatures(entries, timelineSlot(entries, marker));
}

/** The part as a build reads it: without names and appearance, and with only the parameters it uses. */
function buildInputs(project: Project): Omit<Project, 'bodyNames' | 'bodyMaterials' | 'materials'> {
	const { bodyNames: _names, bodyMaterials: _refs, materials: _materials, sheetRule, parameters, references, ...rest } = project;
	const data = { ...rest, ...(sheetRule ? { sheetRule: { ...sheetRule, material: undefined } } : {}) };
	// Of a mesh, only where it stands can matter, and only to what is made on it.
	const meshes = usesMeshes(project) ? references?.map(({ id, mesh, pose, scale }) => ({ id, name: '', mesh, pose, scale })) : undefined;
	return { ...data, ...(meshes ? { references: meshes } : {}), parameters: usedParameters(data, parameters) };
}

/** What joints can attach to besides the bodies: construction items before the marker and the planes they may stand on. */
function partReferences(project: Project, marker: TimelineMarker): Pick<PartBuild, 'construction' | 'parameters' | 'sketchPlanes' | 'meshes'> {
	const entries = resolveTimelineEntries(project);
	const active = new Set(entries.slice(0, timelineSlot(entries, marker)).flatMap(entry => entry.kind === 'construction' ? [entry.id] : []));
	const construction = project.construction.filter(item => active.has(item.id));
	if (!construction.length) return {};
	const sketchPlanes: Record<number, SketchPlane> = {};
	for (const sketch of project.sketches) {
		if (sketch.support) continue;
		const plane = sketch.plane ?? { axis: 'XY', offset: 0 };
		sketchPlanes[sketch.id] = 'axis' in plane ? datumFrame(plane) : plane;
	}
	return { construction, parameters: parameterGraph(project.parameters).values, sketchPlanes, meshes: new Map((project.references ?? []).map(entry => [entry.id, entry])) };
}

/**
 * Builds parts for the assembly, one at a time, apart from the active part's model. Results are
 * kept by content, so an unchanged part is not built again.
 */
export class PartBuildService {
	private readonly cache = new Map<string, Promise<PartBuild>>();
	/** What the kernel answered about models on the way, by the operations before and the question. */
	private readonly answers = new Map<string, Promise<unknown>>();
	private queue: Promise<unknown> = Promise.resolve();

	constructor(private readonly context: PartBuildContext) {}

	/** Sketches on faces ask the same of the same operations in every build of a part. */
	private ask<T>(question: unknown, steps: readonly ModelStep[], run: () => Promise<T>): Promise<T> {
		const key = contentKey([question, steps]);
		const known = this.answers.get(key) as Promise<T> | undefined;
		if (known) return known.then(answer => structuredClone(answer));
		const answer = run();
		this.answers.set(key, answer);
		answer.catch(() => this.answers.delete(key));
		while (this.answers.size > answerLimit) this.answers.delete(this.answers.keys().next().value!);
		return answer.then(value => structuredClone(value));
	}

	private projection(support: ProjectionSupport, steps: ModelStep[], building?: (built: number) => void): Promise<FaceProjection> {
		return this.ask(support, steps, () => this.context.worker.projectFace(support, steps, building));
	}

	/**
	 * What a build depends on: names and appearance do not change the solids, and of the document's
	 * parameters only those the part uses count, so changing another part's parameter keeps this build.
	 */
	key(project: Project, marker: TimelineMarker): string {
		return contentKey([buildInputs(project), marker ?? (marker === null ? null : 'end')]);
	}

	cached(key: string): Promise<PartBuild> | undefined {
		return this.cache.get(key);
	}

	/** The part's bodies at its timeline marker. `project` carries the document's parameters. */
	build(project: Project, marker: TimelineMarker, key = this.key(project, marker)): Promise<PartBuild> {
		const cached = this.cache.get(key);
		if (cached) {
			this.cache.delete(key);
			this.cache.set(key, cached);
			return cached;
		}
		const copy = structuredClone({ ...project, ...buildInputs(project) });
		const result = this.queue.then(() => this.run(copy, marker, key)).catch((error: unknown) => {
			this.cache.delete(key);
			return { bodies: [], failure: error instanceof Error ? error.message : String(error) };
		});
		this.queue = result;
		this.cache.set(key, result);
		while (this.cache.size > cacheLimit) this.cache.delete(this.cache.keys().next().value!);
		return result;
	}

	clear(): void {
		this.cache.clear();
		this.answers.clear();
	}

	private async run(project: Project, marker: TimelineMarker, key: string): Promise<PartBuild> {
		const references = partReferences(project, marker);
		let shown = 0;
		const built = await this.runBodies(project, marker, (...done) => {
			const percent = buildPercent(...done);
			if (percent > shown) this.context.progress?.(key, shown = percent);
		});
		return { ...built, ...references };
	}

	/** A sketch at the timeline marker, placed on its face and solved against what is projected into it. */
	sketch(project: Project, marker: TimelineMarker, id: number): Promise<PlacedSketch> {
		return this.enqueue(project, async copy => {
			const own = copy.sketches.find(entry => entry.id === id);
			if (!own) throw new Error(`There is no sketch ${id}.`);
			if (!needsProjection(own)) {
				const [{ state }] = await this.context.resolveSketches([own], parameterGraph(copy.parameters).values);
				return { state, plane: staticPlane(own) };
			}
			const { steps, states, placements } = await this.prepare(copy, marker);
			// Building an operation that uses the sketch has placed it already.
			const placed = placements.get(id)?.projection;
			if (placed) return { state: states.get(id)!, plane: placed.frame, projection: placed };
			// The build leaves each sketch as it solved it.
			const sketch = copy.sketches.find(entry => entry.id === id)!;
			const support = projectionSupport(sketch, sketchResolver(copy.sketches, states, other => placements.get(other.id)?.projection));
			const projection = await this.projection(support!, sketchProjectionSteps(copy, id, steps));
			return {
				state: await this.context.solveProjection(sketch.snapshot, sketch.links, projection.edges, sketch.constructionEdges, parameterGraph(copy.parameters).values),
				plane: projection.frame, projection,
			};
		});
	}

	/** What a new sketch at the timeline marker would take from a face. */
	projectFace(project: Project, marker: TimelineMarker, support: ProjectionSupport): Promise<FaceProjection> {
		return this.enqueue(project, async copy => this.projection(support, (await this.prepare(copy, marker)).steps));
	}

	/** What the Trim or Boundary Fill `id` can take away or fill. It has nothing chosen yet, so it is not built. */
	pieces(project: Project, marker: TimelineMarker, id: number): Promise<SheetPiece[]> {
		return this.enqueue(project, async copy => {
			let found: { step: SheetPieceStep; before: ModelStep[] } | undefined;
			const find = (steps: readonly ModelStep[]) => {
				const step = steps.at(-1);
				if (step?.id === id && (step.kind === 'trim' || step.kind === 'boundary_fill')) found = { step, before: steps.slice(0, -1) };
				return Boolean(found);
			};
			const { steps, failure, problems } = await this.prepare(copy, marker, find);
			if (!found && !find(steps)) throw new Error(problems.get(id) ?? failure ?? 'It cannot be built.');
			const { step, before } = found!;
			return this.ask(step, before, () => this.context.worker.sheetPieces(step, before));
		});
	}

	/** What a Tab & Slot would make at the marker. Its joints without a wall get the nearest one. */
	async tabSlotMade(project: Project, marker: TimelineMarker, feature: TabSlotDraft): Promise<TabSlotMade> {
		// The copy to build lacks the parameters that only this operation uses.
		const { feature: resolved, error } = resolvePartFeature(project, { ...feature, joints: [] }, parameterGraph(project.parameters).values);
		if (error) throw new Error(error);
		const step = { ...tabSlotStep(resolved as TabSlotFeature), joints: structuredClone(feature.joints) };
		return this.enqueue(project, async copy => {
			const { steps, failure, problems } = await this.prepare(copy, marker);
			if (!steps.length) throw new Error(failure ?? [...problems.values()][0] ?? 'There is no sheet yet.');
			return this.ask(step, steps, () => this.context.worker.tabSlotMade(step, steps));
		});
	}

	/** How the faces of these bodies meet along their edges. */
	seams(project: Project, marker: TimelineMarker, bodies: number[]): Promise<SeamReport> {
		return this.enqueue(project, async copy => this.context.worker.stepSeams(bodies, (await this.prepare(copy, marker)).steps));
	}

	/** Runs after the builds asked for before, on a copy. */
	private enqueue<T>(project: Project, run: (copy: Project) => Promise<T>): Promise<T> {
		const copy = structuredClone({ ...project, ...buildInputs(project) });
		const result = this.queue.then(() => run(copy));
		this.queue = result.catch(() => {});
		return result;
	}

	/** `stop` looks at the steps before their bodies are asked for: when it says so, the last one is not built. */
	private async prepare(project: Project, marker: TimelineMarker, stop?: (steps: readonly ModelStep[]) => boolean, progress?: BuildProgress): Promise<PreparedPart> {
		const count = activeFeatureCount(project, marker);
		const parameters = parameterGraph(project.parameters).values;
		const resolved = await this.context.resolveSketches(project.sketches, parameters);
		const states = new Map(resolved.map(({ id, state }) => [id, state]));
		const steps: ModelStep[] = [];
		const placements = new Map<number, Placement>();
		const splitBodies = new Map<number, number[]>();
		const { worker } = this.context;
		const targetFeatures = project.features.slice(0, count);
		const size = timelineSize(targetFeatures);
		// The kernel builds the operations while it answers for the ones that depend on them.
		const building = progress && ((built: number) => progress('operations', built, size));
		const plan = await prepareModelSteps({
			project, targetFeatures, steps, splitBodies, applied: placements, reusableSteps: [],
		}, {
			parameters: () => parameters,
			sketchStates: states,
			setSketchState: (id, state) => { states.set(id, state); },
			solveProjection: (...args) => this.context.solveProjection(...args, parameters),
			pointSource: (source, built) => this.ask(source, built, () => worker.pointSource(source, built, building)),
			projectFace: (support, built) => this.projection(support, built, building),
			bodyIds: async (built, validate) => stop?.(built) ? [] : this.ask(['bodies', validate], built, () => worker.bodyIds(built, validate, building)),
			isCurrent: () => true,
			preparing: () => {},
		});
		const blocked = plan?.blocked.size ? `Operation ${plan.blocked.keys().next().value} is blocked: ${plan.blocked.values().next().value}` : undefined;
		// A sketch that no operation uses is not projected into, so what it seems to have lost may well be there.
		const unknown = new Set(project.sketches.flatMap(sketch => needsProjection(sketch) && !placements.has(sketch.id) ? [sketch.id] : []));
		const known = [...states].map(([id, state]): [number, SketchState] => [id, unknown.has(id) ? { ...state, projectionError: undefined } : state]);
		return { steps, states, placements, splitBodies, failure: plan?.incomplete ?? blocked, problems: new Map([...sketchProblems(known), ...plan?.blocked ?? []]) };
	}

	private async runBodies(project: Project, marker: TimelineMarker, progress: BuildProgress): Promise<PartBuild> {
		if (!activeFeatureCount(project, marker) && !project.sketches.length) return { bodies: [] };
		const { steps, splitBodies, failure: incomplete, problems } = await this.prepare(project, marker, undefined, progress);
		const { worker } = this.context;
		if (!steps.length) return { bodies: [], failure: incomplete, problems, splitBodies };
		const built = await worker.buildPart(steps, progress);
		const records = new Map<number, Uint8Array>();
		built.bodies.forEach((body, index) => {
			const record = built.records[index];
			if (record) records.set(body.id, record);
		});
		// After a failure the solid that would cover a surface may be missing.
		const bodies = built.failure ? withoutFlatPatterns(built.bodies) : materialBodies(built.bodies, steps);
		const flats = new Map(built.bodies.flatMap(({ id, flat }) => flat ? [[id, flat] as const] : []));
		for (const [id, problem] of kernelProblems(built.blockedFillets ?? [], built.lostEdges ?? [])) problems.set(id, problem);
		// The operation a build stopped at.
		const stopped = /^Operation (\d+): (.*)/s.exec(built.failure ?? '');
		if (stopped) problems.set(Number(stopped[1]), stopped[2]);
		return { bodies, flats, tabSlots: new Map(built.tabSlots), crossSlots: new Map(built.crossSlots), flatBodies: built.bodies.filter(({ flat }) => flat), records, failure: built.failure ?? incomplete, problems, splitBodies };
	}
}
