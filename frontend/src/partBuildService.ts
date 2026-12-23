import { contentKey } from './contentKey';
import type { ConstructionItem } from './construction';
import type { DisplayBody, ModelStep, SketchPlane } from './modelProtocol';
import { datumFrame } from './modelInputs';
import { prepareModelSteps } from './modelStepPlanner';
import type { ModelWorkerClient } from './modelWorkerClient';
import { parameterGraph, usedParameters } from './parameters';
import { withoutCoveredSurfaces, type Project } from './project';
import type { ResolvedSketch } from './sketchResolver';
import type { PointLink, ProjectedEdge, SketchState } from './sketchProtocol';
import { countActiveFeatures, resolveTimelineEntries } from './timelineModel';

export interface PartBuild {
	bodies: DisplayBody[];
	/** Each body's native record by body id, for interference checks. */
	records?: ReadonlyMap<number, Uint8Array>;
	failure?: string;
	/** Construction items before the timeline marker, for joints to attach to. */
	construction?: ConstructionItem[];
	/** Planes of sketches drawn on origin planes, which construction items may use. */
	sketchPlanes?: Record<number, SketchPlane>;
}

export interface PartBuildContext {
	resolveSketches(sketches: Project['sketches'], parameters: Map<string, number>): Promise<ResolvedSketch[]>;
	solveProjection(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[]): Promise<SketchState>;
	worker: Pick<ModelWorkerClient, 'buildPart' | 'pointSource' | 'projectFace' | 'bodyIds'>;
}

/** A timeline marker as the scene stores it: undefined is the end, null is before the first item. */
export type TimelineMarker = number | null | undefined;

const cacheLimit = 24;

/** How many features are active before the timeline marker, as the Model workspace counts them. */
export function activeFeatureCount(project: Project, marker: TimelineMarker): number {
	const entries = resolveTimelineEntries(project);
	return countActiveFeatures(entries, markerSlot(entries, marker));
}

function markerSlot(entries: readonly { id: number }[], marker: TimelineMarker): number {
	if (marker === null) return 0;
	const index = marker === undefined ? -1 : entries.findIndex(entry => entry.id === marker);
	return index >= 0 && index < entries.length - 1 ? index + 1 : entries.length;
}

/** The part as a build reads it: without names and appearance, and with only the parameters it uses. */
function buildInputs(project: Project): Omit<Project, 'bodyNames' | 'bodyMaterials' | 'materials'> {
	const { bodyNames: _names, bodyMaterials: _refs, materials: _materials, parameters, ...data } = project;
	return { ...data, parameters: usedParameters(data, parameters) };
}

/** What joints can attach to besides the bodies: construction items before the marker and the planes they may stand on. */
function partReferences(project: Project, marker: TimelineMarker): Pick<PartBuild, 'construction' | 'sketchPlanes'> {
	const entries = resolveTimelineEntries(project);
	const active = new Set(entries.slice(0, markerSlot(entries, marker)).flatMap(entry => entry.kind === 'construction' ? [entry.id] : []));
	const construction = project.construction.filter(item => active.has(item.id));
	if (!construction.length) return {};
	const sketchPlanes: Record<number, SketchPlane> = {};
	for (const sketch of project.sketches) {
		if (sketch.support) continue;
		const plane = sketch.plane ?? { axis: 'XY', offset: 0 };
		sketchPlanes[sketch.id] = 'axis' in plane ? datumFrame(plane) : plane;
	}
	return { construction, sketchPlanes };
}

/**
 * Builds parts for the assembly, one at a time, apart from the active part's model. Results are
 * kept by content, so an unchanged part is not built again.
 */
export class PartBuildService {
	private readonly cache = new Map<string, Promise<PartBuild>>();
	private queue: Promise<unknown> = Promise.resolve();

	constructor(private readonly context: PartBuildContext) {}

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
		const result = this.queue.then(() => this.run(copy, marker)).catch((error: unknown) => {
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
	}

	private async run(project: Project, marker: TimelineMarker): Promise<PartBuild> {
		const references = partReferences(project, marker);
		const built = await this.runBodies(project, marker);
		return { ...built, ...references };
	}

	private async runBodies(project: Project, marker: TimelineMarker): Promise<PartBuild> {
		const count = activeFeatureCount(project, marker);
		if (!count) return { bodies: [] };
		const parameters = parameterGraph(project.parameters).values;
		const resolved = await this.context.resolveSketches(project.sketches, parameters);
		const states = new Map(resolved.map(({ id, state }) => [id, state]));
		const steps: ModelStep[] = [];
		const { worker } = this.context;
		const plan = await prepareModelSteps({
			project, targetFeatures: project.features.slice(0, count), steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
		}, {
			parameters: () => parameters,
			sketchStates: states,
			setSketchState: (id, state) => { states.set(id, state); },
			solveProjection: (...args) => this.context.solveProjection(...args),
			pointSource: (source, built) => worker.pointSource(source, built),
			projectFace: (support, built) => worker.projectFace(support, built),
			bodyIds: (built, validate) => worker.bodyIds(built, validate),
			isCurrent: () => true,
			preparing: () => {},
		});
		const blocked = plan?.blocked.size ? `Operation ${plan.blocked.keys().next().value} is blocked: ${plan.blocked.values().next().value}` : undefined;
		const incomplete = plan?.incomplete ?? blocked;
		if (!steps.length) return { bodies: [], failure: incomplete };
		const built = await worker.buildPart(steps);
		const records = new Map<number, Uint8Array>();
		built.bodies.forEach((body, index) => {
			const record = built.records[index];
			if (record) records.set(body.id, record);
		});
		// After a failure the solid that would cover a surface may be missing.
		const bodies = built.failure ? built.bodies : withoutCoveredSurfaces(built.bodies, steps);
		return { bodies, records, failure: built.failure ?? incomplete };
	}
}
