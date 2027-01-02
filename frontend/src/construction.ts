import { Vector3 } from 'three';
import { bodyOwner, edgeFeatures, globalAxisDirection, isTopologySignature, readBodyId, readEdgeMiddle, readFacePlace } from './modelProtocol';
import type { DatumAxis, EdgePick, FaceKey, GlobalAxis, Point3, RoundSurface, SketchPlane } from './modelProtocol';
import { joinPath, type Path, type PathCurve } from './pathCurve';
import type { RegionRef } from './project';
import { planeFromNormal } from './planes';
import { isMeshInput, placedAxis, placedMeshPoint, placedRound, type MeshAxisInput, type MeshPlaneInput, type MeshPointInput } from './meshInputs';
import { placedDirection, placedPoint, type MeshPlacement } from './meshReference';
import { errorMessage } from './parameters';
import { computedValues, joinEntries, readValueExpressions, renamedExpressions, someExpressions, splitEntries, sumOf, type ValueExpressions } from './valueExpressions';
import { heldReach, naturalHandles, splineCurve, splinePointGap, type HandleReach, type NaturalHandle } from './splineCurve';

export { planeFromNormal };
export type ConstructionKind = 'plane' | 'axis' | 'point' | 'curve';
export type ConstructionMode = keyof typeof constructionModes;
export type ConstructionPickMode = 'plane' | 'axis' | 'edge' | 'surfaceAxis' | 'constructPoint' | 'snapPoint' | 'point' | 'face' | 'scenePoint'
	| 'tangentFace' | 'perpendicularBase' | 'perpendicularReference' | 'path' | 'pathNext' | 'splinePoint';
export type Segment = readonly [Point3, Point3];

/** A number, or with `options` the index of the chosen one. */
export interface ModeField {
	label: string;
	value: number;
	unit: '' | 'mm' | '°';
	options?: readonly string[];
	/** Whether the other values make this one apply. */
	shown?: (values: readonly number[]) => boolean;
	/** Shows the options as a row of buttons, not a list. */
	buttons?: boolean;
}

interface Mode {
	kind: ConstructionKind;
	label: string;
	hint: string;
	pick: ConstructionPickMode;
	count: number;
	minCount?: number;
	fields: readonly ModeField[];
}

/** How far along its path a plane stands: the index of Plane Along Path's first value. */
export const pathExtent = { proportional: 0, absolute: 1, toObject: 2 } as const;
/** Where Plane Along Path keeps the position for each extent, in the order of `pathExtent`. */
const pathFields = (['Proportion', 'Distance', 'Offset'] as const).map((label, index) => ({
	label, value: 0, unit: index ? 'mm' as const : '' as const, shown: (values: readonly number[]) => values[0] === index,
}));
const maxPathCurves = 256;
const maxSplinePoints = 256;

const offset = { label: 'Offset', value: 0, unit: 'mm' } as const;
const pointHint = 'Snap to a point, click a surface or sketch, or click empty space to place a point on the XY plane.';
export const constructionModes = {
	offsetPlane: { kind: 'plane', label: 'Offset Plane', hint: 'Select an origin plane, construction plane, planar face or sketch.', pick: 'plane', count: 1, fields: [offset] },
	angledPlane: { kind: 'plane', label: 'Plane at Angle', hint: 'Select an X, Y or Z axis, a construction axis, a straight edge or a sketch line.', pick: 'axis', count: 1, fields: [{ label: 'Angle', value: 0, unit: '°' }, offset] },
	midplane: { kind: 'plane', label: 'Midplane', hint: 'Select two planes to create a plane midway between them.', pick: 'plane', count: 2, fields: [] },
	planeThroughEdges: { kind: 'plane', label: 'Through Two Edges', hint: 'Select two straight edges in the same plane.', pick: 'edge', count: 2, fields: [] },
	planeThroughPoints: { kind: 'plane', label: 'Through Three Points', hint: 'Snap to three vertices, edge midpoints or face or sketch centers.', pick: 'snapPoint', count: 3, fields: [] },
	tangentPlane: { kind: 'plane', label: 'Tangent Plane', hint: 'Select a cylindrical or conical face, then optionally a plane to measure the angle from.', pick: 'tangentFace', count: 2, minCount: 1,
		fields: [{ label: 'Angle', value: 0, unit: '°' }, offset] },
	perpendicularPlane: { kind: 'plane', label: 'Perpendicular Plane', hint: 'Select a plane, sketch or planar, cylindrical, conical or toroidal face where the plane should stand.', pick: 'perpendicularBase', count: 2, minCount: 1,
		fields: [{ label: 'Direction', value: 0, unit: '', options: ['U', 'V'], buttons: true }, { label: 'Distance', value: 0, unit: 'mm' }] },
	planeAlongPath: { kind: 'plane', label: 'Plane Along Path', hint: 'Select connected edges, sketch curves or splines, or an axis.', pick: 'path', count: maxPathCurves + 1, minCount: 1,
		fields: [{ label: 'Extent', value: pathExtent.proportional, unit: '', options: ['Proportional', 'Absolute', 'To Object'] }, ...pathFields] },
	surfaceAxis: { kind: 'axis', label: 'Through Cylinder/Cone/Torus', hint: 'Select a cylindrical, conical or toroidal face.', pick: 'surfaceAxis', count: 1, fields: [] },
	perpendicularFace: { kind: 'axis', label: 'Perpendicular to Face', hint: 'Select a planar face to set the axis direction.', pick: 'face', count: 2, minCount: 1, fields: [] },
	twoPlanes: { kind: 'axis', label: 'Through Two Planes', hint: 'Select two intersecting planes.', pick: 'plane', count: 2, fields: [] },
	twoPoints: { kind: 'axis', label: 'Through Two Points', hint: 'Select two distinct points on the model or in Construction.', pick: 'point', count: 2, fields: [] },
	edgeAxis: { kind: 'axis', label: 'Through Edge', hint: 'Select a straight body edge.', pick: 'edge', count: 1, fields: [] },
	spacePoint: { kind: 'point', label: 'Point in Space', hint: pointHint, pick: 'constructPoint', count: 1, fields: ['X', 'Y', 'Z'].map(axis => ({ label: `${axis} offset`, value: 0, unit: 'mm' as const })) },
	vertexPoint: { kind: 'point', label: 'Point at Vertex', hint: pointHint, pick: 'constructPoint', count: 1, fields: [offset] },
	fitSpline: { kind: 'curve', label: 'Fit Point Spline', hint: 'Click to place the points of the spline, or select construction points and points of the model.', pick: 'splinePoint', count: maxSplinePoints, minCount: 2,
		fields: [{ label: 'Ends', value: 0, unit: '', options: ['Open', 'Closed'], buttons: true }] },
} satisfies Record<string, Mode>;

function constructionModeSpec(mode: ConstructionMode): Mode {
	return constructionModes[mode];
}

function validInputCount(mode: ConstructionMode, count: number): boolean {
	const spec = constructionModeSpec(mode);
	return count >= (spec.minCount ?? spec.count) && count <= spec.count;
}

export function constructionPickMode(mode: ConstructionMode, inputIndex: number): ConstructionPickMode {
	if (inputIndex > 0) switch (mode) {
		case 'perpendicularFace': return 'scenePoint';
		case 'tangentPlane': return 'plane';
		case 'perpendicularPlane': return 'perpendicularReference';
		case 'planeAlongPath': return 'pathNext';
	}
	return constructionModes[mode].pick;
}

/** What the next click picks for this definition. */
export function constructionDraftPick({ mode, inputs, values }: ConstructionDefinition): ConstructionPickMode {
	if (mode === 'planeAlongPath') return inputs.length && values[0] === pathExtent.toObject ? 'scenePoint' : 'path';
	// Only a point can place a plane on a round face.
	if (mode === 'perpendicularPlane' && (inputs[0]?.kind === 'faceAxis' || inputs[0]?.kind === 'meshAxis')) return 'scenePoint';
	return constructionPickMode(mode, inputs.length);
}

/** Whether a construction item of `kind` can be picked in this mode. */
export function picksConstruction(pick: ConstructionPickMode, kind: ConstructionKind): boolean {
	switch (pick) {
		case 'scenePoint':
		case 'constructPoint':
		case 'splinePoint': return kind === 'point';
		case 'pathNext': return kind === 'point' || kind === 'curve';
		case 'perpendicularBase': return kind === 'plane';
		case 'perpendicularReference': return kind === 'plane' || kind === 'point';
		case 'path': return kind === 'axis' || kind === 'curve';
		default: return pick === kind;
	}
}

/** Plane Along Path's curves, and the point after them that it passes through. */
export function pathInputs(inputs: readonly ConstructionInput[]): { curves: ConstructionInput[]; reference?: ConstructionInput } {
	const count = inputs.findIndex((input, index) => index > 0 && !isPathCurve(input));
	return count < 0 ? { curves: [...inputs] } : { curves: inputs.slice(0, count), reference: inputs[count] };
}

export const isAxisPath = (input: ConstructionInput | undefined) => input?.kind === 'global' || (input?.kind === 'construction' && !input.curve) || input?.kind === 'meshAxis';

/** `curve` marks a spline that a path goes along, as an axis or a point can stand in the same place. */
type ConstructionRef = { kind: 'construction'; id: number; curve?: true };

const isPathCurve = (input: ConstructionInput) => input.kind === 'edge' || input.kind === 'sketchLine' || isSpline(input);
const isSpline = (input: ConstructionInput): input is ConstructionRef => input.kind === 'construction' && Boolean(input.curve);
export type PlaneInput = ConstructionRef | { kind: 'datum'; axis: DatumAxis }
	| { kind: 'sketch'; id: number; region?: RegionRef } | { kind: 'face'; face: FaceKey } | MeshPlaneInput;
export type AxisInput = ConstructionRef | MeshAxisInput | { kind: 'edge' } & EdgePick
	| { kind: 'global'; axis: GlobalAxis }
	| { kind: 'faceAxis'; face: FaceKey; boundary?: string }
	| { kind: 'sketchLine'; id: number; line: string };
export type SurfacePoint = { kind: 'position'; point: Point3; normal: Point3; plane?: PlaneInput };
export type BodyPointReference = { body: number; face: FaceKey } & (
	{ kind: 'faceCenter' }
	| { kind: 'faceAxisCenter' }
	| { kind: 'edgePoint'; edge: EdgePick['edge']; at: 'start' | 'end' | 'midpoint' | 'center' }
	| { kind: 'facePoint'; triangle: number; triangleCount: number; weights: Point3 }
);
export type SnapPointReference = BodyPointReference | { kind: 'sketchPoint'; id: number; sample: string };
export type PointReference = ConstructionRef | SurfacePoint | SnapPointReference | MeshPointInput;
/**
 * A point that a spline has of its own: where it stands, and how far it is moved from there along the axes of the part.
 * The expressions are of that offset, or of the coordinates of a point that stands on nothing.
 */
export type OwnPoint = Exclude<PointReference, ConstructionRef> & { offset?: Point3; expressions?: ValueExpressions };
/** A point of a spline: a construction point, which others can use too, or one of its own. */
export type SplinePoint = ConstructionRef | OwnPoint;
export interface PointAnchor {
	reference: PointReference;
	position: Point3;
}
export type ConstructionInput = PlaneInput | AxisInput | OwnPoint;

/**
 * The tangent of a spline at one of its points. `flip` turns it round, and `length` is that of half
 * its handle: without one it is as long as the spline would have it.
 */
export type SplineTangent =
	/** Along an edge of a body or a curve of a sketch, where it is nearest to the point. */
	| { kind: 'edge'; edge: Extract<AxisInput, { kind: 'edge' | 'sketchLine' }>; flip: boolean; length: number | null }
	/** Square to a planar or round face, or in it, nearest to the way the spline would run. */
	| { kind: 'face'; face: Extract<ConstructionInput, { kind: 'face' | 'faceAxis' }>; align: 'normal' | 'tangent'; flip: boolean; length: number | null }
	/** Half the handle, from the point the way the spline runs. */
	| { kind: 'free'; vector: Point3 };

export interface ConstructionDefinition {
	mode: ConstructionMode;
	inputs: ConstructionInput[];
	values: number[];
	/** Of the values that follow parameters. */
	expressions?: ValueExpressions;
	/** Of a spline that does not run by itself: one for each of its points, or null. */
	tangents?: (SplineTangent | null)[];
}

export interface ConstructionItem extends ConstructionDefinition {
	id: number;
	name: string;
}

/** A spline: its cubic segments, and the same as a path to measure and draw. */
export interface SplineGeometry {
	kind: 'curve';
	curve: PathCurve;
	path: Path;
}

export type ConstructionGeometry =
	| { kind: 'plane'; plane: SketchPlane }
	| { kind: 'axis'; points: Segment }
	| { kind: 'point'; point: Point3 }
	| SplineGeometry;

/** An angle of the item that is dragged round an axis in the view. */
export interface ConstructionHandle {
	/** Which of the item's values it is. */
	index: number;
	origin: Point3;
	direction: Point3;
	/** Where the angle is measured from, a unit vector square to the direction. */
	from: Point3;
	/** In degrees. */
	angle: number;
}

export interface ConstructionPreview {
	geometry: ConstructionGeometry;
	handle?: ConstructionHandle;
	/** The path a plane stands on, unless it is an endless axis, how long it is, and where on it the plane is. */
	path?: { curve?: Path; length: number; distance: number };
	/** Half the handle of a spline at each of its points, from the point the way the spline runs. */
	handles?: Point3[];
	/** How much of each half of these handles the spline follows. */
	reaches?: HandleReach[];
}

/** Why a tangent gives a spline no direction: what it follows is gone, or the spline runs square to the face it should lie in. */
export interface TangentProblem {
	index: number;
	reason: 'missing' | 'square';
}

export interface ConstructionSources {
	/** What the expressions of the items use. */
	parameters?: ReadonlyMap<string, number>;
	datum: (axis: DatumAxis) => SketchPlane;
	sketch: (id: number) => SketchPlane | undefined;
	face: (face: FaceKey) => SketchPlane | undefined;
	axis: (input: Exclude<AxisInput, { kind: 'construction' | 'global' | 'meshAxis' }>) => Segment | undefined;
	/** The exact shape of a cylindrical, conical or toroidal face. */
	round?: (face: FaceKey) => RoundSurface | undefined;
	/** A picked edge or sketch curve, straight or not. */
	curve?: (input: Extract<AxisInput, { kind: 'edge' | 'sketchLine' }>) => PathCurve | undefined;
	center: (input: Extract<PlaneInput, { kind: 'sketch' | 'face' }>) => Point3 | undefined;
	point?: (input: SnapPointReference) => Pick<SurfacePoint, 'point' | 'normal'> | undefined;
	/** Where a mesh stands that an input is on. */
	mesh?: (reference: number) => MeshPlacement | undefined;
}

export function planeNormal(plane: SketchPlane): Vector3 {
	return new Vector3(...plane.x_dir).cross(new Vector3(...plane.y_dir)).normalize();
}

export function surfacePoint(point: Point3, normal: Point3, input?: PlaneInput, plane?: SketchPlane): SurfacePoint {
	if (!input || !plane) return { kind: 'position', point, normal };
	const relative = new Vector3(...point).sub(new Vector3(...plane.origin));
	const z = planeNormal(plane);
	const axes = [new Vector3(...plane.x_dir), new Vector3(...plane.y_dir), z];
	const local = (v: Vector3) => axes.map(axis => axis.dot(v)) as [number, number, number];
	return { kind: 'position', point: local(relative), normal: local(new Vector3(...normal)), plane: input };
}

function lineThrough(a: Vector3, b: Vector3): ConstructionGeometry | undefined {
	if (a.distanceToSquared(b) > 1e-14) return { kind: 'axis', points: [a.toArray(), b.toArray()] };
}

export function pointReferenceInputs(items: readonly ConstructionItem[], references: readonly PointReference[]): ConstructionInput[] {
	const result: ConstructionInput[] = [];
	const seen = new Set<number>();
	function add(input: ConstructionInput): void {
		result.push(input);
		if (input.kind === 'position' && input.plane) add(input.plane);
		if (input.kind !== 'construction' || seen.has(input.id)) return;
		seen.add(input.id);
		const item = items.find(item => item.id === input.id);
		if (!item) return;
		item.inputs.forEach(add);
		tangentInputs(item).forEach(add);
	}
	references.forEach(add);
	return result;
}

/** What the tangents of a spline are bound to. */
function tangentInputs({ tangents = [] }: ConstructionDefinition): ConstructionInput[] {
	return tangents.flatMap((tangent): ConstructionInput[] => tangent?.kind === 'edge' ? [tangent.edge] : tangent?.kind === 'face' ? [tangent.face] : []);
}

export function constructionReferences(definition: ConstructionDefinition): ConstructionInput[] {
	return [...definition.inputs.flatMap(input => input.kind === 'position' && input.plane ? [input, input.plane] : [input]), ...tangentInputs(definition)];
}

/** Whether a point of a spline is given by its coordinates, and stands on nothing. */
export function isFreePoint(input: ConstructionInput): input is Extract<OwnPoint, { kind: 'position' }> {
	return input.kind === 'position' && !input.plane && !input.offset;
}

const origin: OwnPoint = { kind: 'position', point: [0, 0, 0], normal: [0, 0, 1] };

/** Whether offsets from this place are the coordinates themselves. */
export function isOrigin(input: ConstructionInput | undefined): boolean {
	return Boolean(input && isFreePoint(input) && !input.point.some(Boolean));
}

/** A point in space that stands on nothing, given by its coordinates in place of an offset, so that they can follow parameters. */
export function fromOrigin<T extends ConstructionDefinition>(definition: T): T {
	const [anchor] = definition.inputs;
	if (definition.mode !== 'spacePoint' || anchor?.kind !== 'position' || isOrigin(anchor)
		|| (anchor.plane && !(anchor.plane.kind === 'datum' && anchor.plane.axis === 'XY'))) return definition;
	const { expressions: _before, ...rest } = definition;
	const { numbers, expressions } = splitEntries(joinEntries(definition.values, definition.expressions).map((entry, axis) => sumOf(anchor.point[axis], entry)),
		definition.values.map((value, axis) => value + anchor.point[axis]));
	return { ...rest as T, inputs: [origin], values: numbers, ...someExpressions(expressions) };
}

const noParameters: ReadonlyMap<string, number> = new Map();
const axisLabel = (axis: number) => 'XYZ'[axis];

/** A point of a spline with the numbers that its expressions give. */
function computedPoint(input: ConstructionInput, parameters: ReadonlyMap<string, number>, label = axisLabel): ConstructionInput {
	if (!('expressions' in input) || !input.expressions) return input;
	const { expressions, offset = [0, 0, 0] } = input;
	return isFreePoint(input) ? { ...input, point: computedValues<Point3>(input.point, expressions, parameters, label) }
		: { ...input, offset: computedValues<Point3>(offset, expressions, parameters, label) };
}

/** The definition with the numbers that its expressions give. Throws when an expression has no result. */
export function computedConstruction<T extends ConstructionDefinition>(definition: T, parameters: ReadonlyMap<string, number>): T {
	const { mode, inputs, values, expressions } = definition;
	if (!expressions && !inputs.some(input => 'expressions' in input)) return definition;
	const fields: readonly ModeField[] = constructionModes[mode].fields;
	return { ...definition, values: computedValues(values, expressions, parameters, index => fields[index].label),
		inputs: inputs.map((input, index) => computedPoint(input, parameters, axis => `Point ${index + 1}, ${axisLabel(axis)}`)) };
}

/** Why an expression of the item has no result. */
export function constructionExpressionError(definition: ConstructionDefinition, parameters: ReadonlyMap<string, number>): string | undefined {
	try {
		computedConstruction(definition, parameters);
	} catch (error) {
		return errorMessage(error);
	}
}

/** The definition with the numbers that the parameters give now. When an expression has no result, it keeps those it had. */
export function currentDefinition<T extends ConstructionDefinition>(definition: T, parameters: ReadonlyMap<string, number>): T {
	return constructionExpressionError(definition, parameters) ? definition : computedConstruction(definition, parameters);
}

export function currentConstruction(items: readonly ConstructionItem[], parameters: ReadonlyMap<string, number>): ConstructionItem[] {
	return items.map(item => currentDefinition(item, parameters));
}

export function constructionExpressions({ inputs, expressions }: Pick<ConstructionDefinition, 'inputs' | 'expressions'>): string[] {
	return [expressions, ...inputs.map(input => 'expressions' in input ? input.expressions : undefined)]
		.flatMap(list => list?.filter(expression => expression !== null) ?? []);
}

/** The definition with the new names of parameters in its expressions. */
export function renamedConstruction<T extends Pick<ConstructionDefinition, 'inputs' | 'expressions'>>(definition: T, renames: ReadonlyMap<string, string>): T {
	if (!constructionExpressions(definition).length) return definition;
	return { ...definition, ...renamedExpressions(definition.expressions, renames),
		inputs: definition.inputs.map(input => 'expressions' in input ? { ...input, ...renamedExpressions(input.expressions, renames) } : input) };
}

export function resolveConstruction(items: readonly ConstructionItem[], sources: ConstructionSources) {
	const { parameters = noParameters } = sources;
	const resolved = new Map<number, ConstructionPreview | undefined>();
	const byId = new Map(items.map(item => [item.id, item]));

	function item(id: number): ConstructionPreview | undefined {
		if (resolved.has(id)) return resolved.get(id);
		const entry = byId.get(id);
		if (!entry) return;
		resolved.set(id, undefined);
		const result = evaluate(entry);
		resolved.set(id, result);
		return result;
	}

	function resolvePlane(input: ConstructionInput): SketchPlane | undefined {
		switch (input.kind) {
			case 'datum': return sources.datum(input.axis);
			case 'sketch': return sources.sketch(input.id);
			case 'face': return sources.face(input.face);
			case 'meshPlane': {
				const placement = sources.mesh?.(input.reference);
				return placement && planeFromNormal(placedPoint(input.origin, placement), placedDirection(input.normal, placement));
			}
			case 'construction': {
				const geometry = item(input.id)?.geometry;
				if (geometry?.kind === 'plane') return geometry.plane;
			}
		}
	}

	function planeCenter(input: ConstructionInput, plane: SketchPlane): Vector3 {
		const center = input.kind === 'face' || input.kind === 'sketch' ? sources.center(input) : undefined;
		const origin = new Vector3(...plane.origin);
		if (!center) return origin;
		const normal = planeNormal(plane);
		const delta = new Vector3(...center).sub(origin);
		return origin.add(delta.addScaledVector(normal, -delta.dot(normal)));
	}

	function resolveAxis(input: ConstructionInput): Segment | undefined {
		switch (input.kind) {
			case 'global': return [[0, 0, 0], globalAxisDirection(input.axis)];
			case 'edge':
			case 'faceAxis':
			case 'sketchLine': return sources.axis(input);
			case 'meshAxis': {
				const placement = sources.mesh?.(input.reference);
				return placement && placedAxis(input, placement);
			}
			case 'construction': {
				const geometry = item(input.id)?.geometry;
				if (geometry?.kind === 'axis') return geometry.points;
			}
		}
	}

	function resolvePoint(given: ConstructionInput): { point: Vector3; normal: Vector3 } | undefined {
		let input: ConstructionInput;
		try {
			input = computedPoint(given, parameters);
		} catch {
			return;
		}
		const place = anchorPoint(input);
		if (place && 'offset' in input && input.offset) place.point.add(new Vector3(...input.offset));
		return place;
	}

	function anchorPoint(input: ConstructionInput): { point: Vector3; normal: Vector3 } | undefined {
		if (input.kind === 'construction') {
			const geometry = item(input.id)?.geometry;
			if (geometry?.kind === 'point') return { point: new Vector3(...geometry.point), normal: new Vector3(0, 0, 1) };
		}
		if (input.kind === 'edgePoint' || input.kind === 'faceCenter' || input.kind === 'faceAxisCenter' || input.kind === 'facePoint' || input.kind === 'sketchPoint') {
			const sample = sources.point?.(input);
			return sample && { point: new Vector3(...sample.point), normal: new Vector3(...sample.normal) };
		}
		if (input.kind === 'meshPoint') {
			const placement = sources.mesh?.(input.reference);
			const placed = placement && placedMeshPoint(input, placement);
			return placed && { point: new Vector3(...placed.point), normal: new Vector3(...placed.normal) };
		}
		if (input.kind !== 'position') return;
		const point = new Vector3(...input.point);
		const normal = new Vector3(...input.normal).normalize();
		if (!input.plane) return { point, normal };
		const plane = resolvePlane(input.plane);
		if (!plane) return;
		const x = new Vector3(...plane.x_dir);
		const y = new Vector3(...plane.y_dir);
		const z = planeNormal(plane);
		const world = (v: Vector3) => new Vector3().addScaledVector(x, v.x).addScaledVector(y, v.y).addScaledVector(z, v.z);
		return { point: world(point).add(new Vector3(...plane.origin)), normal: world(normal).normalize() };
	}

	/** The round surface that a face or a mesh gives. */
	function resolveRound(input: ConstructionInput): RoundSurface | undefined {
		if (input.kind === 'faceAxis') return sources.round?.(input.face);
		const placement = input.kind === 'meshAxis' ? sources.mesh?.(input.reference) : undefined;
		return placement && placedRound(input as MeshAxisInput, placement);
	}

	/** The plane through `point` that holds both `along` and `up`, moved along its normal. */
	function standingPlane(point: Vector3, along: Vector3, up: Vector3, distance: number): ConstructionPreview {
		const x = along.clone().normalize(), y = up.clone().normalize();
		const origin = point.clone().addScaledVector(x.clone().cross(y), distance);
		return { geometry: { kind: 'plane', plane: { origin: origin.toArray(), x_dir: x.toArray(), y_dir: y.toArray() } } };
	}

	/** Axes for a plane square to `normal`: along or across `line` in it, whichever has Y point up
	 *  the most, or towards +Y where the plane lies flat. */
	function uprightAxes(normal: Vector3, line: Vector3): { x: Vector3; y: Vector3 } {
		const across = normal.clone().cross(line);
		const height = Math.abs(line.z) > 1e-9 || Math.abs(across.z) > 1e-9 ? 'z' : 'y';
		const y = (Math.abs(across[height]) > Math.abs(line[height]) + 1e-9 ? across : line.clone()).normalize();
		if (y[height] < 0) y.negate();
		return { x: y.clone().cross(normal), y };
	}

	function tangentPlane(face: ConstructionInput, reference: ConstructionInput | undefined, angle: number, distance: number): ConstructionPreview | undefined {
		const round = resolveRound(face);
		if (!round || round.tube !== undefined) return;
		const direction = new Vector3(...round.direction).normalize();
		let start = new Vector3(...planeFromNormal(round.origin, round.direction).x_dir);
		if (reference) {
			const plane = resolvePlane(reference);
			if (!plane) return;
			// The angle is 0 where the tangent plane faces the way the reference does.
			start = planeNormal(plane);
			start.addScaledVector(direction, -start.dot(direction));
			if (start.lengthSq() < 1e-12) return;
			start.normalize();
		}
		const radial = start.clone().applyAxisAngle(direction, angle % 360 * Math.PI / 180);
		const normal = radial.clone().addScaledVector(direction, -round.slope).normalize();
		const { x, y } = uprightAxes(normal, direction.clone().addScaledVector(radial, round.slope).normalize());
		const origin = new Vector3(...round.origin).addScaledVector(radial, round.radius).addScaledVector(normal, distance);
		return {
			geometry: { kind: 'plane', plane: { origin: origin.toArray(), x_dir: x.toArray(), y_dir: y.toArray() } },
			handle: { index: 0, origin: round.origin, direction: direction.toArray(), from: start.toArray(), angle },
		};
	}

	/** U stands along the face's X direction or a round face's axis; V stands across it. */
	function perpendicularPlane(base: ConstructionInput, reference: ConstructionInput | undefined, across: boolean, distance: number): ConstructionPreview | undefined {
		if (base.kind === 'faceAxis' || base.kind === 'meshAxis') {
			const round = resolveRound(base);
			if (!round) return;
			const center = new Vector3(...round.origin);
			const direction = new Vector3(...round.direction).normalize();
			const point = reference ? resolvePoint(reference)?.point
				: center.clone().add(new Vector3(...planeFromNormal(round.origin, round.direction).x_dir));
			if (!point) return;
			const height = point.clone().sub(center).dot(direction);
			const radial = point.clone().sub(center).addScaledVector(direction, -height);
			if (radial.lengthSq() < 1e-12) return;
			radial.normalize();
			const normal = new Vector3();
			const foot = center.clone();
			if (round.tube === undefined) {
				normal.copy(radial).addScaledVector(direction, -round.slope).normalize();
				foot.addScaledVector(direction, height).addScaledVector(radial, round.radius + round.slope * height);
			} else {
				foot.addScaledVector(radial, round.radius);
				normal.copy(reference ? point : foot.clone().add(radial)).sub(foot);
				if (normal.lengthSq() < 1e-12) return;
				foot.addScaledVector(normal.normalize(), round.tube);
			}
			const around = direction.clone().cross(radial).normalize();
			return standingPlane(foot, across ? around : normal.clone().cross(around), normal, distance);
		}
		const plane = resolvePlane(base);
		if (!plane) return;
		const up = planeNormal(plane);
		const origin = new Vector3(...plane.origin);
		const other = reference && resolvePlane(reference);
		if (other) {
			// It stands on the line where the two planes meet.
			const normal = planeNormal(other);
			const line = up.clone().cross(normal);
			const lengthSquared = line.lengthSq();
			if (lengthSquared < 1e-12) return;
			const gap = new Vector3(...other.origin).sub(origin).dot(normal);
			origin.addScaledVector(line.clone().cross(up), gap / lengthSquared);
			return standingPlane(origin, across ? up.clone().cross(line) : line, up, distance);
		}
		if (reference) {
			const point = resolvePoint(reference)?.point;
			if (!point) return;
			const height = point.clone().sub(origin).dot(up);
			origin.copy(point).addScaledVector(up, -height);
		}
		return standingPlane(origin, new Vector3(...(across ? plane.y_dir : plane.x_dir)), up, distance);
	}

	function spline(id: number): SplineGeometry | undefined {
		const geometry = item(id)?.geometry;
		return geometry?.kind === 'curve' ? geometry : undefined;
	}

	function planeAlongPath(inputs: readonly ConstructionInput[], values: readonly number[]): ConstructionPreview | undefined {
		const { curves, reference } = pathInputs(inputs);
		if (curves.length + Number(Boolean(reference)) !== inputs.length) return;
		const [extent] = values;
		const axis = isAxisPath(curves[0]);
		const lines: PathCurve[] = [];
		if (axis) {
			const segment = curves.length === 1 ? resolveAxis(curves[0]) : undefined;
			if (!segment) return;
			// Distances along an axis start from its middle, which for X, Y and Z is the origin.
			const start = new Vector3(...segment[0]), end = new Vector3(...segment[1]);
			const direction = end.clone().sub(start).normalize();
			if (curves[0].kind !== 'global') start.lerp(end, 0.5);
			lines.push([{ type: 'line', a: start.toArray(), b: start.clone().add(direction).toArray() }]);
		} else for (const input of curves) {
			const curve = input.kind === 'edge' || input.kind === 'sketchLine' ? sources.curve?.(input) : isSpline(input) ? spline(input.id)?.curve : undefined;
			if (!curve) return;
			lines.push(curve);
		}
		const path = joinPath(lines);
		if (!path) return;
		let distance: number;
		if (extent === pathExtent.toObject) {
			const point = reference && resolvePoint(reference)?.point;
			if (!point) return;
			distance = path.closest(point) + values[3];
		} else if (extent === pathExtent.absolute) distance = values[2];
		else if (extent === pathExtent.proportional && !axis) distance = values[1] * path.length;
		else return;
		const { point, tangent } = path.at(distance);
		return { geometry: { kind: 'plane', plane: planeFromNormal(point.toArray(), tangent.toArray()) },
			path: { curve: axis ? undefined : path, length: path.length, distance } };
	}

	/** The normal of a plane, or of a round face where it is nearest to a point: away from its axis, also in a hole. */
	function faceNormal(face: ConstructionInput, point: Vector3): Vector3 | undefined {
		if (face.kind !== 'faceAxis') {
			const plane = resolvePlane(face);
			return plane && planeNormal(plane);
		}
		const round = resolveRound(face);
		if (!round) return;
		const direction = new Vector3(...round.direction).normalize();
		const normal = point.clone().sub(new Vector3(...round.origin));
		const height = normal.dot(direction);
		normal.addScaledVector(direction, -height);
		if (normal.lengthSq() < 1e-12) return;
		if (round.tube === undefined) return normal.normalize().addScaledVector(direction, -round.slope).normalize();
		normal.setLength(normal.length() - round.radius).addScaledVector(direction, height);
		return normal.lengthSq() < 1e-12 ? undefined : normal.normalize();
	}

	/** Half the handle of a spline at a point, from it the way the spline runs. */
	function splineHandle(tangent: SplineTangent | null | undefined, point: Vector3, natural: NaturalHandle): Vector3 | undefined {
		if (!tangent) return natural.direction.clone().multiplyScalar(natural.length);
		if (tangent.kind === 'free') return new Vector3(...tangent.vector);
		let direction: Vector3 | undefined;
		if (tangent.kind === 'edge') {
			const curve = sources.curve?.(tangent.edge);
			const path = curve && joinPath([curve]);
			direction = path && path.at(path.closest(point)).tangent;
		} else {
			const normal = faceNormal(tangent.face, point);
			direction = normal && tangent.align === 'tangent'
				? natural.direction.clone().addScaledVector(normal, -natural.direction.dot(normal)) : normal;
		}
		if (!direction || direction.lengthSq() < 1e-12) return;
		return direction.setLength((tangent.length ?? natural.length) * (tangent.flip ? -1 : 1));
	}

	/** The places that a spline runs through, unless it cannot: one is missing, or two neighbours are in the same place. */
	function fitPoints(inputs: readonly ConstructionInput[], ends: number): { points: Vector3[]; closed: boolean } | undefined {
		const points: Vector3[] = [];
		for (const input of inputs) {
			const point = resolvePoint(input)?.point;
			if (!point) return;
			points.push(point);
		}
		let closed = ends === 1;
		// As in a sketch, an end that comes to the start closes the spline.
		if (!closed && points.length > 3 && points[0].distanceTo(points[points.length - 1]) < splinePointGap) {
			closed = true;
			points.pop();
		}
		if (closed && points.length < 3) return;
		if (points.some((point, i) => (i || closed) && point.distanceTo(points[(i || points.length) - 1]) < splinePointGap)) return;
		return { points, closed };
	}

	/** What keeps a spline with good points from being drawn. */
	function tangentProblem({ inputs, values, tangents = [] }: ConstructionDefinition): TangentProblem | undefined {
		const fit = inputs.length > 1 ? fitPoints(inputs, values[0]) : undefined;
		if (!fit) return;
		for (const [index, natural] of naturalHandles(fit.points, fit.closed).entries()) {
			const tangent = tangents[index];
			if (splineHandle(tangent, fit.points[index], natural)) continue;
			return { index, reason: tangent?.kind === 'face' && tangent.align === 'tangent' && faceNormal(tangent.face, fit.points[index]) ? 'square' : 'missing' };
		}
	}

	function fitSpline(inputs: readonly ConstructionInput[], ends: number, tangents: ConstructionDefinition['tangents'] = []): ConstructionPreview | undefined {
		const fit = fitPoints(inputs, ends);
		if (!fit) return;
		const { points, closed } = fit;
		const handles: Vector3[] = [], reaches: HandleReach[] = [];
		for (const [index, natural] of naturalHandles(points, closed).entries()) {
			const tangent = tangents[index];
			const handle = splineHandle(tangent, points[index], natural);
			if (!handle) return;
			handles.push(handle);
			// Without a tangent the spline is the sketcher's, and a length that is asked for holds both ways.
			const held = tangent && tangent.kind !== 'free' && tangent.length === null;
			reaches.push(held ? heldReach(natural.length, natural.chords) : [1, 1]);
		}
		const curve = splineCurve(points, handles, reaches, closed);
		const path = joinPath([curve]);
		return path && { geometry: { kind: 'curve', curve, path }, handles: handles.map(handle => handle.toArray()), reaches };
	}

	function evaluate(definition: ConstructionDefinition): ConstructionPreview | undefined {
		let computed: ConstructionDefinition;
		try {
			computed = computedConstruction(definition, parameters);
		} catch {
			return;
		}
		const { mode, inputs, values, tangents } = computed;
		const spec = constructionModes[mode];
		if (!validInputCount(mode, inputs.length) || values.length !== spec.fields.length || !values.every(Number.isFinite)) return;
		const [a, b, c] = inputs;
		const [first, second] = values;
		switch (mode) {
			case 'offsetPlane':
			case 'angledPlane': {
				let base: SketchPlane | undefined;
				let angleHandle: ConstructionHandle | undefined;
				const offsetIndex = mode === 'angledPlane' ? 1 : 0;
				if (mode === 'offsetPlane') {
					base = resolvePlane(a);
					if (base) base = { ...base, origin: planeCenter(a, base).toArray() };
				} else {
					const axis = resolveAxis(a);
					if (!axis) return;
					const p = new Vector3(...axis[0]);
					const q = new Vector3(...axis[1]);
					const direction = q.sub(p).normalize();
					if (!direction.lengthSq()) return;
					const start = planeFromNormal(axis[0], direction.toArray()).x_dir;
					const radial = new Vector3(...start).applyAxisAngle(direction, first % 360 * Math.PI / 180);
					base = { origin: axis[0], x_dir: direction.toArray(), y_dir: radial.toArray() };
					angleHandle = { index: 0, origin: base.origin, direction: direction.toArray(), from: start, angle: first };
				}
				if (!base) return;
				const normal = planeNormal(base);
				const origin = new Vector3(...base.origin).addScaledVector(normal, values[offsetIndex]).toArray();
				const plane = { ...base, origin };
				return { geometry: { kind: 'plane', plane }, handle: angleHandle };
			}
			case 'midplane': {
				const planeA = resolvePlane(a), planeB = resolvePlane(b);
				if (!planeA || !planeB) return;
				const firstNormal = planeNormal(planeA);
				const secondNormal = planeNormal(planeB);
				if (firstNormal.dot(secondNormal) < 0) secondNormal.negate();
				const firstCenter = planeCenter(a, planeA), secondCenter = planeCenter(b, planeB);
				const between = secondCenter.clone().sub(firstCenter);
				const bisector = firstNormal.clone().sub(secondNormal);
				const center = firstCenter.clone().lerp(secondCenter, 0.5);
				if (bisector.lengthSq() < 1e-14) {
					if (Math.abs(firstNormal.dot(between)) < 1e-7) return;
					bisector.copy(firstNormal);
				} else {
					const secondSide = firstNormal.dot(between);
					let firstSide = -secondNormal.dot(between);
					// The centers of faces and sketches identify the wedge independently of frame normals.
					const centered = (input: ConstructionInput) => input.kind === 'face' || input.kind === 'sketch' || input.kind === 'meshPlane';
					if (centered(a) && centered(b)
						&& Math.abs(firstSide) > 1e-7 && Math.abs(secondSide) > 1e-7
						&& Math.sign(firstSide) !== Math.sign(secondSide)) {
						secondNormal.negate();
						firstSide = -firstSide;
						bisector.subVectors(firstNormal, secondNormal);
					}
					const residual = (secondSide - firstSide) / 2;
					center.addScaledVector(bisector, -residual / bisector.lengthSq());
				}
				const plane = planeFromNormal(center.toArray(), bisector.toArray());
				return { geometry: { kind: 'plane', plane } };
			}
			case 'planeThroughEdges': {
				const edgeA = resolveAxis(a), edgeB = resolveAxis(b);
				if (!edgeA || !edgeB) return;
				const a0 = new Vector3(...edgeA[0]), a1 = new Vector3(...edgeA[1]);
				const b0 = new Vector3(...edgeB[0]), b1 = new Vector3(...edgeB[1]);
				const x = a1.clone().sub(a0).normalize();
				const other = b1.clone().sub(b0).normalize();
				if (!x.lengthSq() || !other.lengthSq()) return;
				const firstCenter = a0.clone().lerp(a1, 0.5), secondCenter = b0.clone().lerp(b1, 0.5);
				const between = secondCenter.clone().sub(firstCenter);
				const normal = new Vector3().crossVectors(x, other);
				if (normal.lengthSq() < 1e-14) normal.crossVectors(x, between);
				if (normal.lengthSq() < 1e-14) return;
				normal.normalize();
				const distance = between.dot(normal);
				if (Math.abs(distance) > 1e-7 || Math.abs(b1.sub(b0).dot(normal)) > 1e-7) return;
				const origin = firstCenter.lerp(secondCenter, 0.5).addScaledVector(normal, -distance / 2);
				const plane = { origin: origin.toArray(), x_dir: x.toArray(), y_dir: normal.cross(x).toArray() };
				return { geometry: { kind: 'plane', plane } };
			}
			case 'planeThroughPoints': {
				const p = resolvePoint(a), q = resolvePoint(b), r = resolvePoint(c);
				if (!p || !q || !r) return;
				const x = q.point.clone().sub(p.point);
				const across = r.point.clone().sub(p.point);
				if (x.lengthSq() < 1e-14 || across.lengthSq() < 1e-14) return;
				x.normalize();
				const normal = new Vector3().crossVectors(x, across);
				if (normal.lengthSq() < 1e-14) return;
				const plane = {
					origin: p.point.clone().add(q.point).add(r.point).divideScalar(3).toArray(),
					x_dir: x.toArray(), y_dir: normal.normalize().cross(x).toArray(),
				};
				return { geometry: { kind: 'plane', plane } };
			}
			case 'tangentPlane': return tangentPlane(a, b, first, second);
			case 'perpendicularPlane': return perpendicularPlane(a, b, first === 1, second);
			case 'planeAlongPath': return planeAlongPath(inputs, values);
			case 'twoPlanes': {
				const planeA = resolvePlane(a), planeB = resolvePlane(b);
				if (!planeA || !planeB) return;
				const n1 = planeNormal(planeA), n2 = planeNormal(planeB);
				const dir = new Vector3().crossVectors(n1, n2);
				if (dir.lengthSq() < 1e-14) return;
				const origin = new Vector3(...planeA.origin);
				const distance = n2.dot(new Vector3(...planeB.origin).sub(origin));
				origin.addScaledVector(new Vector3().crossVectors(dir, n1), distance / dir.lengthSq());
				const midpoint = planeCenter(a, planeA).lerp(planeCenter(b, planeB), 0.5);
				dir.normalize();
				origin.addScaledVector(dir, midpoint.sub(origin).dot(dir));
				return { geometry: { kind: 'axis', points: [
					origin.clone().addScaledVector(dir, -0.5).toArray(), origin.addScaledVector(dir, 0.5).toArray(),
				] } };
			}
			case 'perpendicularFace': {
				if (a.kind !== 'face' && a.kind !== 'meshPlane') return;
				const plane = resolvePlane(a);
				if (!plane) return;
				const center = b ? resolvePoint(b)?.point : planeCenter(a, plane);
				if (!center) return;
				const normal = planeNormal(plane);
				return { geometry: { kind: 'axis', points: [
					center.clone().addScaledVector(normal, -0.5).toArray(), center.addScaledVector(normal, 0.5).toArray(),
				] } };
			}
			case 'twoPoints': {
				const p = resolvePoint(a), q = resolvePoint(b);
				const geometry = p && q && lineThrough(p.point, q.point);
				if (geometry) return { geometry };
				return;
			}
			case 'edgeAxis':
			case 'surfaceAxis': {
				const points = resolveAxis(a);
				if (points) return { geometry: { kind: 'axis', points } };
				return;
			}
			case 'spacePoint':
			case 'vertexPoint': {
				const anchor = resolvePoint(a);
				if (!anchor) return;
				const point = mode === 'spacePoint'
					? anchor.point.add(new Vector3(first, second, values[2])).toArray()
					: anchor.point.addScaledVector(anchor.normal, first).toArray();
				return { geometry: { kind: 'point', point } };
			}
			case 'fitSpline': return fitSpline(inputs, first, tangents);
		}
	}
	return { item, evaluate, resolvePoint, resolvePlane, tangentProblem };
}

function readObject(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid construction definition.');
	return value as Record<string, unknown>;
}

function readId(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 0xffffffff) {
		throw new Error('Invalid construction reference.');
	}
	return value;
}

function readVector(value: unknown): Point3 {
	if (!Array.isArray(value) || value.length !== 3 || !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
		throw new Error('Invalid construction coordinates.');
	}
	return [value[0], value[1], value[2]];
}

function readFace(value: unknown): FaceKey {
	const face = readObject(value);
	if (typeof face.role !== 'string') throw new Error('Invalid construction face.');
	return { feature: readId(face.feature), role: face.role, ...readFacePlace(face.place) }
}

function readDirection(value: unknown): Point3 {
	const direction = readVector(value);
	if (Math.abs(Math.hypot(...direction) - 1) > 1e-6) throw new Error('Invalid construction direction.');
	return direction;
}

function readMeshAxis(input: Record<string, unknown>): MeshAxisInput {
	if (!Array.isArray(input.points) || input.points.length !== 2) throw new Error('Invalid construction axis.');
	const [a, b] = input.points.map(readVector);
	if (Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) < 1e-12) throw new Error('Invalid construction axis.');
	const axis: MeshAxisInput = { kind: 'meshAxis', reference: readId(input.reference), points: [a, b] };
	if (input.round === undefined) return axis;
	const { radius, slope } = readObject(input.round);
	if (typeof radius !== 'number' || !Number.isFinite(radius) || typeof slope !== 'number' || !Number.isFinite(slope)) throw new Error('Invalid construction axis.');
	return { ...axis, round: { radius, slope } };
}

export function readPlaneInput(value: unknown): PlaneInput {
	const input = readObject(value);
	if (input.kind === 'construction') return { kind: 'construction', id: readId(input.id) };
	if (input.kind === 'sketch') {
		const id = readId(input.id);
		if (input.region === undefined) return { kind: 'sketch', id };
		const { signature, area, boundary } = readObject(input.region);
		if (typeof signature !== 'string' || typeof area !== 'number' || !Number.isFinite(area) || area <= 0
			|| (boundary !== undefined && (typeof boundary !== 'string' || !boundary))) {
			throw new Error('Invalid construction sketch region.');
		}
		return { kind: 'sketch', id, region: { signature, area, ...(boundary ? { boundary } : {}) } };
	}
	if (input.kind === 'datum' && (input.axis === 'XY' || input.axis === 'XZ' || input.axis === 'YZ')) return { kind: 'datum', axis: input.axis };
	if (input.kind === 'face') return { kind: 'face', face: readFace(input.face) };
	if (input.kind === 'meshPlane') return { kind: 'meshPlane', reference: readId(input.reference), origin: readVector(input.origin), normal: readDirection(input.normal) };
	throw new Error('Invalid construction plane.');
}

export function readAxisInput(value: unknown, mode: ConstructionPickMode): AxisInput {
	const input = readObject(value);
	const path = mode === 'path' || mode === 'pathNext';
	if (mode === 'path') mode = 'axis';
	// An edge has nothing around it; only a round surface has an axis of its own.
	if (input.kind === 'meshAxis' && (mode === 'axis' || (mode === 'edge' ? input.round === undefined : mode === 'surfaceAxis' && input.round))) return readMeshAxis(input);
	if (mode === 'axis' && input.kind === 'construction') return { kind: 'construction', id: readId(input.id) };
	if (mode === 'axis' && input.kind === 'global' && (input.axis === 'X' || input.axis === 'Y' || input.axis === 'Z')) {
		return { kind: 'global', axis: input.axis };
	}
	if ((mode === 'axis' || path) && input.kind === 'sketchLine' && typeof input.line === 'string') {
		return { kind: 'sketchLine', id: readId(input.id), line: input.line };
	}
	if (mode !== 'edge' && !path && input.kind === 'faceAxis' && (input.boundary === undefined || typeof input.boundary === 'string')) {
		return { kind: 'faceAxis', face: readFace(input.face), ...(input.boundary ? { boundary: input.boundary } : {}) };
	}
	if (mode !== 'surfaceAxis' && input.kind === 'edge') {
		const body = readBodyId(input.body);
		const edge = readObject(input.edge);
		if (Array.isArray(edge.faces) && edge.faces.length === 2) {
			return { kind: 'edge', body, edge: { faces: [readFace(edge.faces[0]), readFace(edge.faces[1])] } };
		}
		if (edge.face !== undefined && typeof edge.border === 'string' && edge.border) {
			return { kind: 'edge', body, edge: { face: readFace(edge.face), border: edge.border } };
		}
		if (isTopologySignature(edge.signature)
			&& typeof edge.index === 'number' && Number.isInteger(edge.index) && edge.index >= 0 && edge.index <= 0xffffffff) {
			return { kind: 'edge', body, edge: { feature: readId(edge.feature), signature: edge.signature, index: edge.index, ...readEdgeMiddle(edge.middle) } };
		}
	}
	throw new Error('Invalid construction axis.');
}

function readConstructionInput(value: unknown, mode: ConstructionPickMode): ConstructionInput {
	if (mode === 'plane') return readPlaneInput(value);
	if (mode === 'axis' || mode === 'edge' || mode === 'surfaceAxis') return readAxisInput(value, mode);
	const input = readObject(value);
	if (mode === 'tangentFace' || (mode === 'perpendicularBase' && (input.kind === 'faceAxis' || input.kind === 'meshAxis'))) {
		if (input.kind === 'meshAxis' && input.round) return readMeshAxis(input);
		if (input.kind === 'faceAxis') return { kind: 'faceAxis', face: readFace(input.face) };
		throw new Error('Invalid construction face.');
	}
	if (mode === 'perpendicularBase') return readPlaneInput(value);
	if (mode === 'perpendicularReference' && (input.kind === 'datum' || input.kind === 'sketch' || input.kind === 'face' || input.kind === 'meshPlane')) return readPlaneInput(value);
	if ((mode === 'path' || mode === 'pathNext') && input.kind === 'construction' && input.curve === true) return { kind: 'construction', id: readId(input.id), curve: true };
	if (mode === 'path' || (mode === 'pathNext' && (input.kind === 'edge' || input.kind === 'sketchLine'))) return readAxisInput(value, mode);
	if (mode === 'face') {
		if (input.kind === 'face' || input.kind === 'meshPlane') return readPlaneInput(value);
		throw new Error('Invalid construction face.');
	}
	const point = readPointReference(input, mode !== 'snapPoint');
	if (input.offset === undefined && input.expressions === undefined) return point;
	if (mode !== 'splinePoint' || point.kind === 'construction') throw new Error('Invalid construction point.');
	const own: OwnPoint = { ...point, ...(input.offset === undefined ? {} : { offset: readVector(input.offset) }) };
	// Expressions of an offset have its numbers next to them.
	if (input.expressions !== undefined && !own.offset && !isFreePoint(own)) throw new Error('Invalid construction point.');
	return { ...own, ...readValueExpressions(input.expressions, 3) };
}

function readTangent(value: unknown): SplineTangent | null {
	if (value === null) return null;
	const tangent = readObject(value);
	if (tangent.kind === 'free') {
		const vector = readVector(tangent.vector);
		if (Math.hypot(...vector) < 1e-9) throw new Error('Invalid spline tangent.');
		return { kind: 'free', vector };
	}
	const { flip, length } = tangent;
	if (typeof flip !== 'boolean' || (length !== null && (typeof length !== 'number' || !Number.isFinite(length) || length <= 0))) {
		throw new Error('Invalid spline tangent.');
	}
	if (tangent.kind === 'edge') {
		const edge = readAxisInput(tangent.edge, 'pathNext');
		if (edge.kind === 'edge' || edge.kind === 'sketchLine') return { kind: 'edge', edge, flip, length };
	}
	if (tangent.kind === 'face' && (tangent.align === 'normal' || tangent.align === 'tangent')) {
		const face = readObject(tangent.face);
		if (face.kind === 'face' || face.kind === 'faceAxis') {
			return { kind: 'face', face: { kind: face.kind, face: readFace(face.face) }, align: tangent.align, flip, length };
		}
	}
	throw new Error('Invalid spline tangent.');
}

/** The tangents of a definition as a file holds them, unless none is set. */
function readTangents(value: unknown, mode: ConstructionMode, points: number): Pick<ConstructionDefinition, 'tangents'> {
	if (value === undefined) return {};
	if (mode !== 'fitSpline' || !Array.isArray(value) || value.length !== points) throw new Error('Invalid spline tangents.');
	const tangents = value.map(readTangent);
	return tangents.some(tangent => tangent) ? { tangents } : {};
}

export function readPointReference(value: unknown, allowConstruction = true): PointReference {
	const input = readObject(value);
	if (allowConstruction && input.kind === 'construction') return { kind: 'construction', id: readId(input.id) };
	if (input.kind === 'sketchPoint' && typeof input.sample === 'string' && input.sample) {
		return { kind: 'sketchPoint', id: readId(input.id), sample: input.sample };
	}
	if (input.kind === 'faceCenter' || input.kind === 'faceAxisCenter' || input.kind === 'edgePoint' || input.kind === 'facePoint') {
		const face = readFace(input.face);
		if (input.kind === 'edgePoint') {
			const { at } = input;
			if (at !== 'start' && at !== 'end' && at !== 'midpoint' && at !== 'center') throw new Error('Invalid edge point.');
			const { body, edge } = readAxisInput({ ...input, kind: 'edge' }, 'edge') as Extract<AxisInput, { kind: 'edge' }>;
			return { kind: 'edgePoint', body, face, edge, at };
		}
		const body = readBodyId(input.body);
		if (input.kind === 'facePoint') {
			const { triangle, triangleCount } = input;
			const weights = readVector(input.weights);
			if (typeof triangle !== 'number' || !Number.isSafeInteger(triangle) || triangle < 0
				|| typeof triangleCount !== 'number' || !Number.isSafeInteger(triangleCount) || triangle >= triangleCount
				|| weights.some(weight => weight < -1e-6 || weight > 1 + 1e-6)
				|| Math.abs(weights[0] + weights[1] + weights[2] - 1) > 1e-6) throw new Error('Invalid face point.');
			return { kind: 'facePoint', body, face, triangle, triangleCount, weights };
		}
		return { kind: input.kind, body, face };
	}
	if (allowConstruction && input.kind === 'meshPoint') {
		return { kind: 'meshPoint', reference: readId(input.reference), point: readVector(input.point), normal: readDirection(input.normal) };
	}
	if (input.kind === 'position') {
		const normal = readVector(input.normal);
		if (Math.hypot(...normal) < 1e-8) throw new Error('Invalid construction normal.');
		return { kind: 'position', point: readVector(input.point), normal,
			...(input.plane === undefined ? {} : { plane: readPlaneInput(input.plane) }) };
	}
	throw new Error('Invalid construction point.');
}

function validOptions(fields: readonly ModeField[], values: readonly number[]): boolean {
	return fields.every(({ options }, index) => !options || options[values[index]] !== undefined);
}

export function readConstruction(value: unknown, unique: (id: unknown) => number, meshes: ReadonlySet<number> = new Set()): ConstructionItem[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error('Invalid construction list.');
	const entries = value.map((raw): ConstructionItem => {
		const item = readObject(raw);
		if (typeof item.mode !== 'string' || !Object.hasOwn(constructionModes, item.mode)) throw new Error('Invalid construction mode.');
		const mode = item.mode as ConstructionMode;
		const spec = constructionModes[mode];
		if (typeof item.name !== 'string' || !item.name.trim()
			|| !Array.isArray(item.inputs) || !validInputCount(mode, item.inputs.length)
			|| !Array.isArray(item.values) || item.values.length !== spec.fields.length
			|| !item.values.every(entry => typeof entry === 'number' && Number.isFinite(entry))
			|| !validOptions(spec.fields, item.values)) throw new Error('Invalid construction definition.');
		const { expressions } = readValueExpressions(item.expressions, spec.fields.length);
		if (expressions?.some((expression, index) => expression !== null && 'options' in spec.fields[index])) throw new Error('Invalid construction definition.');
		return { id: unique(item.id), name: item.name.trim().slice(0, 120), mode, ...(expressions ? { expressions } : {}),
			inputs: item.inputs.map((input, index) => readConstructionInput(input, constructionPickMode(mode, index))), values: item.values,
			...readTangents(item.tangents, mode, item.inputs.length) };
	});
	const known = new Map(entries.map(item => [item.id, item]));
	const visiting = new Set<number>();
	const visited = new Set<number>();
	function validate(item: ConstructionItem): void {
		if (visited.has(item.id)) return;
		if (visiting.has(item.id)) throw new Error('Circular construction reference.');
		visiting.add(item.id);
		for (const [index, input] of item.inputs.entries()) {
			const ref = input.kind === 'position' ? input.plane : input;
			if (ref && isMeshInput(ref) && !meshes.has(ref.reference)) throw new Error('Invalid construction reference.');
			if (ref?.kind !== 'construction') continue;
			const target = known.get(ref.id);
			const pick = constructionPickMode(item.mode, index);
			const kind = target && constructionModes[target.mode].kind;
			if (!kind || !(input.kind === 'position' ? kind === 'plane' : picksConstruction(pick, kind)) || (kind === 'curve') !== isSpline(input)) throw new Error('Invalid construction reference.');
			validate(target);
		}
		visiting.delete(item.id);
		visited.add(item.id);
	}
	for (const item of entries) validate(item);
	return entries;
}

export function constructionDependents(items: readonly ConstructionItem[], removed: Set<number>, sketches = new Set<number>(), features = new Set<number>(), meshes = new Set<number>()): Set<number> {
	const dependsOnSource = (input: ConstructionInput): boolean => {
		switch (input.kind) {
			case 'construction': return removed.has(input.id);
			case 'meshPlane':
			case 'meshAxis':
			case 'meshPoint': return meshes.has(input.reference);
			case 'sketch':
			case 'sketchPoint':
			case 'sketchLine': return sketches.has(input.id);
			case 'face':
			case 'faceAxis': return features.has(input.face.feature);
			case 'faceCenter':
			case 'faceAxisCenter':
			case 'facePoint': return features.has(bodyOwner(input.body)) || features.has(input.face.feature);
			case 'edge':
			case 'edgePoint':
				return (input.kind === 'edgePoint' && features.has(input.face.feature)) || features.has(bodyOwner(input.body)) || edgeFeatures(input.edge).some(id => features.has(id));
			default: return false;
		}
	};
	let previous: number;
	do {
		previous = removed.size;
		for (const item of items) {
			if (constructionReferences(item).some(dependsOnSource)) removed.add(item.id);
		}
	} while (removed.size !== previous);
	return removed;
}
