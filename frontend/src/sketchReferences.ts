import { resolveSketchPoint } from './constructionSnap';
import { datumFrame, defaultPlane } from './modelInputs';
import { sameFace, bodyOwner, edgeFeatures, isTopologySignature, readEdgeMiddle, sameEdgePick, sketchCurves } from './modelProtocol';
import type { DisplaySketch, EdgeKey, EdgePick, FaceKey, FaceProjection, ProjectionSupport, SketchPlane, SketchReferenceStep } from './modelProtocol';
import type { Project, SketchFeature } from './project';
import { isMeshCurveSource, type MeshCurveSource } from './sectionCurves';
import type { Coordinates, ProjectedEdge, SketchState } from './sketchProtocol';

/** Geometry outside a sketch that the Project tool keeps projected into it. */
export type SketchReferenceSource =
	| ({ kind: 'edge' } & EdgePick)
	| ({ kind: 'vertex'; end: boolean } & EdgePick)
	| { kind: 'sketchCurve'; sketch: number; curve: string }
	| { kind: 'sketchPoint'; sketch: number; sample: string }
	| MeshCurveSource;

export interface SketchReference {
	id: string;
	source: SketchReferenceSource;
	construction?: true;
}

export type ReferencedSketch = Pick<DisplaySketch, 'id' | 'plane' | 'drawing' | 'projection' | 'projectionError'>;
type SketchSource = Pick<SketchFeature, 'support' | 'plane' | 'snapshot'>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isFace = (value: unknown): value is FaceKey => isRecord(value) && isId(value.feature) && typeof value.role === 'string';

function isEdge(value: unknown): value is EdgeKey {
	if (!isRecord(value)) return false;
	if (Array.isArray(value.faces)) return value.faces.length === 2 && value.faces.every(isFace);
	if (value.face !== undefined) return isFace(value.face) && typeof value.border === 'string' && value.border !== '';
	return isId(value.feature) && isTopologySignature(value.signature) && Number.isSafeInteger(value.index)
		&& (value.middle === undefined || readEdgeMiddle(value.middle).middle !== undefined);
}

function isSource(value: unknown): value is SketchReferenceSource {
	if (!isRecord(value)) return false;
	switch (value.kind) {
		case 'edge': return isId(value.body) && isEdge(value.edge);
		case 'vertex': return isId(value.body) && isEdge(value.edge) && typeof value.end === 'boolean';
		case 'sketchCurve': return isId(value.sketch) && typeof value.curve === 'string';
		case 'sketchPoint': return isId(value.sketch) && typeof value.sample === 'string';
		case 'meshCurve': return isMeshCurveSource(value);
		default: return false;
	}
}

/** The readable references of a sketch. The editor reports the others as missing. */
export function sketchReferences({ snapshot }: Pick<SketchFeature, 'snapshot'>): SketchReference[] {
	const saved = isRecord(snapshot) ? snapshot.externalReferences : undefined;
	if (!Array.isArray(saved)) return [];
	return saved.flatMap((entry: unknown): SketchReference[] => isRecord(entry) && typeof entry.id === 'string' && isSource(entry.source)
		? [{ id: entry.id, source: entry.source, ...(entry.construction === true ? { construction: true as const } : {}) }] : []);
}

/** Whether the sketch takes fixed geometry from the model, so that it is solved during a build. */
export function needsProjection(sketch: Pick<SketchFeature, 'support' | 'snapshot'>): boolean {
	return Boolean(sketch.support) || sketchReferences(sketch).length > 0;
}

export function referencedSketchIds(sketch: Pick<SketchFeature, 'snapshot'>): number[] {
	return [...new Set(sketchReferences(sketch).flatMap(({ source }) => 'sketch' in source ? [source.sketch] : []))];
}

/** The timeline items that must come before the sketch because of its projected geometry. */
export function referenceDependencies(sketch: Pick<SketchFeature, 'snapshot'>): number[] {
	return [...new Set(sketchReferences(sketch).flatMap(({ source }) => {
		// A section of a mesh is held by the sketch itself.
		if (source.kind === 'meshCurve') return [];
		return 'sketch' in source ? [source.sketch] : [bodyOwner(source.body), ...edgeFeatures(source.edge)];
	}))];
}

/** The sketches with curves from sections of a mesh. */
export function sectionedSketches<Sketch extends Pick<SketchFeature, 'snapshot'>>(sketches: readonly Sketch[], reference: number): Sketch[] {
	return sketches.filter(sketch => sketchReferences(sketch).some(({ source }) => source.kind === 'meshCurve' && source.reference === reference));
}

function resolveSource(source: SketchReferenceSource, sketch: (id: number) => ReferencedSketch | undefined): DistributiveOmit<SketchReferenceStep, 'id' | 'construction'> | undefined {
	if (source.kind === 'meshCurve') return { kind: 'local', segments: source.segments };
	if (!('sketch' in source)) return source;
	const data = sketch(source.sketch);
	if (!data || data.projectionError) return;
	if (source.kind === 'sketchCurve') {
		const curve = sketchCurves(data.drawing, data.projection).get(source.curve);
		return curve && { kind: 'curve', plane: data.plane, segments: curve.segments };
	}
	const sample = resolveSketchPoint(data, { kind: 'sketchPoint', id: source.sketch, sample: source.sample });
	return sample && { kind: 'point', point: sample.point };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What the kernel projects into the sketch: the face it lies on and its references. Undefined when it has neither. */
export function projectionSupport(
	sketch: SketchSource,
	resolve: (id: number) => ReferencedSketch | undefined,
): ProjectionSupport | undefined {
	const saved = sketchReferences(sketch);
	if (!saved.length) return sketch.support ?? undefined;
	const references = saved.flatMap(({ id, source, construction }): SketchReferenceStep[] => {
		const resolved = resolveSource(source, resolve);
		return resolved ? [{ id, ...(construction ? { construction } : {}), ...resolved } as SketchReferenceStep] : [];
	});
	if (sketch.support) return { ...sketch.support, references };
	return { plane: staticPlane(sketch), references };
}

/** The plane of a sketch that does not lie on a face. */
export function staticPlane(sketch: Pick<SketchFeature, 'plane'>): SketchPlane {
	const plane = sketch.plane ?? defaultPlane;
	return 'axis' in plane ? datumFrame(plane) : plane;
}

/** Whether a placement made from `support` still belongs to the sketch: it lies on the same plane and
 * takes nothing that the sketch has since let go. Its geometry can be out of date. */
export function isPlacedBy(sketch: SketchSource, support: ProjectionSupport): boolean {
	if ('plane' in support) {
		if (sketch.support || JSON.stringify(support.plane) !== JSON.stringify(staticPlane(sketch))) return false;
	} else if (!sameFace(sketch.support, support)) return false;
	if (!support.references?.length) return true;
	const saved = new Map(sketchReferences(sketch).map(reference => [reference.id, reference]));
	return support.references.every(step => {
		const reference = saved.get(step.id);
		if (!reference || Boolean(reference.construction) !== Boolean(step.construction)) return false;
		const { source } = reference;
		if (step.kind === 'curve' || step.kind === 'point') return 'sketch' in source && (source.kind === 'sketchCurve') === (step.kind === 'curve');
		if (step.kind === 'local' || source.kind === 'meshCurve') return source.kind === 'meshCurve' && step.kind === 'local';
		return source.kind === step.kind && sameEdgePick(source, step)
			&& (source.kind !== 'vertex' || step.kind !== 'vertex' || source.end === step.end);
	});
}

/** Reads the sketches that references point at, as they stand in the model. */
export function sketchResolver(
	sketches: readonly SketchFeature[],
	states: ReadonlyMap<number, SketchState>,
	projection: (sketch: SketchFeature) => FaceProjection | undefined,
): (id: number) => ReferencedSketch | undefined {
	return id => {
		const sketch = sketches.find(entry => entry.id === id);
		const state = states.get(id);
		if (!sketch || !state || state.parameterSolveError) return;
		const projected = projection(sketch);
		const plane = sketch.support ? projected?.frame : staticPlane(sketch);
		return plane && { id, plane, drawing: state.drawing, projection: projected, projectionError: state.projectionError };
	};
}

/** The sketches that take geometry from `id`, directly or through other sketches. */
export function dependentSketches(sketches: readonly SketchFeature[], id: number): SketchFeature[] {
	const found = new Set([id]);
	for (let size = 0; size !== found.size;) {
		size = found.size;
		for (const sketch of sketches) if (referencedSketchIds(sketch).some(source => found.has(source))) found.add(sketch.id);
	}
	return sketches.filter(sketch => sketch.id !== id && found.has(sketch.id));
}

/** Whether `source` can be projected into `target`: it and all it is drawn from come before `target` is used. */
export function sketchPrecedes(project: Pick<Project, 'sketches'>, source: SketchFeature, target: number, available: ReadonlySet<number>): boolean {
	const visited = new Set<number>();
	const precedes = (sketch: SketchFeature): boolean => {
		if (sketch.id === target) return false;
		if (visited.has(sketch.id)) return true;
		visited.add(sketch.id);
		if (sketch.support && !available.has(sketch.support.feature)) return false;
		const sketches = new Set(referencedSketchIds(sketch));
		return referenceDependencies(sketch).every(id => {
			if (!sketches.has(id)) return available.has(id);
			const next = project.sketches.find(entry => entry.id === id);
			return !next || precedes(next);
		});
	};
	return precedes(source);
}

/** Sketches ordered so that each follows the ones it takes geometry from. */
export function inReferenceOrder(sketches: readonly SketchFeature[]): SketchFeature[] {
	const ordered = new Set<SketchFeature>();
	const visiting = new Set<number>();
	const visit = (sketch: SketchFeature) => {
		if (ordered.has(sketch) || visiting.has(sketch.id)) return;
		visiting.add(sketch.id);
		for (const id of referencedSketchIds(sketch)) {
			const source = sketches.find(entry => entry.id === id);
			if (source) visit(source);
		}
		ordered.add(sketch);
	};
	sketches.forEach(visit);
	return [...ordered];
}

const near = (a: Coordinates, b: Coordinates) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6;

function covers(edge: ProjectedEdge, candidate: ProjectedEdge): boolean {
	if (!candidate.segments.length) {
		const [point] = candidate.vertices;
		const centers = edge.segments.flatMap(segment => segment.type === 'arc' ? [segment.center] : []);
		const closed = near(edge.vertices[0], edge.vertices[1]) && edge.segments.some(segment => segment.type === 'arc');
		return [...(closed ? [] : edge.vertices), ...centers].some(vertex => near(vertex, point));
	}
	if (edge.segments.length !== candidate.segments.length) return false;
	const [a, b] = [edge.segments, candidate.segments];
	if (a.length === 1 && a[0].type === 'arc' && b[0].type === 'arc'
		&& Math.abs(a[0].sweep) >= 2 * Math.PI - 1e-8 && Math.abs(b[0].sweep) >= 2 * Math.PI - 1e-8) {
		return near(a[0].center, b[0].center) && Math.abs(a[0].radius - b[0].radius) < 1e-6;
	}
	const points = candidate.points;
	if (edge.points.length < 2 || points.length < 2) return false;
	const matches = (from: Coordinates, to: Coordinates) => near(edge.points[0], from) && near(edge.points[edge.points.length - 1], to);
	const [first, last] = [points[0], points[points.length - 1]];
	if (!matches(first, last) && !matches(last, first)) return false;
	if (a[0].type !== b[0].type) return false;
	if (a.length > 1 || a[0].type === 'line') return a[0].type === 'line' && a.length === 1;
	if (a[0].type === 'arc' && b[0].type === 'arc') {
		return near(a[0].center, b[0].center) && Math.abs(Math.abs(a[0].sweep) - Math.abs(b[0].sweep)) < 1e-6;
	}
	return false;
}

/** Whether the sketch already shows the candidate's projection, so a copy would only overlap it. */
export function isAlreadyProjected(edges: readonly ProjectedEdge[], candidate: ProjectedEdge): boolean {
	return edges.some(edge => edge !== candidate && covers(edge, candidate));
}
