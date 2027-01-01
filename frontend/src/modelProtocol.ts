import type { BuildStage } from './buildProgress';
import type { Frame } from './assembly';
import type { BodyPointReference, SurfacePoint } from './construction';
import { Vector3 } from 'three';
import type { MeasurePick, MeasurePlacement, MeasureReport, PlacedMeasurePick } from './measureProtocol';
import type { Relief, SheetCorner } from './sheetRule';
import type { Coordinates, FaceKey, NamedCircle, NamedCurve, NamedSide, Profile, ProjectedEdge, Segment, SketchDrawing } from './sketchProtocol';

export type { FaceKey } from './sketchProtocol';

export type Operation = 'new' | 'join' | 'cut' | 'intersect';
export type RevolveOperation = Operation;
export type CombineOperation = Exclude<Operation, 'new'>;
export type MirrorOperation = Operation;

// Matches the kernel's reserved ID range for extra bodies created by one feature.
const splitBodyBase = 2 ** 32;
const splitBodyStride = 2 ** 20;

export function splitBodyOwner(id: number): number | undefined {
	const owner = Math.floor((id - splitBodyBase) / splitBodyStride);
	return owner > 0 && owner < splitBodyBase ? owner : undefined;
}

/** The id of extra body `index` of operation `owner`; index 0 is the operation's own body. */
export function splitBodyId(owner: number, index: number): number {
	return index ? splitBodyBase + owner * splitBodyStride + index - 1 : owner;
}

export function splitBodyIndex(id: number): number {
	const owner = splitBodyOwner(id);
	return owner === undefined ? 0 : (id - splitBodyBase) % splitBodyStride + 1;
}

export function bodyOwner(id: number): number {
	return splitBodyOwner(id) ?? id;
}

export function readBodyId(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1
		|| (value >= splitBodyBase && splitBodyOwner(value) === undefined)) {
		throw new Error('Invalid body identifier.');
	}
	return value;
}

export function defaultBodyName(id: number): string {
	const owner = splitBodyOwner(id);
	return owner === undefined ? `Body ${id}` : `Body ${owner}.${(id - splitBodyBase) % splitBodyStride + 2}`;
}

export interface CombineStep {
	kind: 'combine';
	id: number;
	target: number;
	tools: number[];
	operation: CombineOperation;
	offset: number;
	keepTools: boolean;
}

/**
 * An edge by the faces it runs between, an open edge by its face and its place on it, or by the
 * topology of the operation that made it. `middle` is where the middle of the last kind was: it is
 * no part of the name, and finds the edge when another version of the kernel lists the topology in
 * another order.
 */
export type EdgeKey =
	| { faces: [FaceKey, FaceKey] }
	| { face: FaceKey; border: string }
	| { feature: number; signature: string; index: number; middle?: Point3 };

export interface EdgePick {
	body: number;
	edge: EdgeKey;
}

export interface FacePick {
	body: number;
	face: FaceKey;
}

export function sameFacePick(a: FacePick, b: FacePick): boolean {
	return a.body === b.body && sameFace(a.face, b.face);
}

/** Surfaces joined along the edges that meet within the tolerance. What closes becomes a solid. */
export interface StitchStep {
	kind: 'stitch';
	id: number;
	bodies: number[];
	tolerance: number;
}

/** Faces taken off their bodies, and bodies taken apart into faces, each a surface of its own. */
export interface UnstitchStep {
	kind: 'unstitch';
	id: number;
	bodies: number[];
	faces: FacePick[];
}

/** Surfaces turned over. */
export interface ReverseNormalStep {
	kind: 'reverse_normal';
	id: number;
	bodies: number[];
}

/** Whole surfaces and faces of bodies given a thickness, along their normals or against them when it is below zero. */
export interface ThickenStep {
	kind: 'thicken';
	id: number;
	bodies: number[];
	faces: FacePick[];
	thickness: number;
	/** Half of the thickness to each side. */
	symmetric: boolean;
	operation: Operation;
	target: number | null;
}

/** A piece a tool cuts off a surface: the faces it is made of, the open edges it reaches and a point on it. */
export interface RegionPick {
	faces: FaceKey[];
	borders: { face: FaceKey; border: string }[];
	point: Point3;
}

/** A surface cut by a tool, and pieces of it taken away. */
export interface TrimStep {
	kind: 'trim';
	id: number;
	target: number;
	tool: SplitBodyStepTool;
	/** Runs a face or a sketch curve on past its ends. */
	extendTool: boolean;
	remove: RegionPick[];
}

/** How a surface goes on past its open edges: as it is, straight on, or square to itself. */
export type ExtendMode = 'natural' | 'tangent' | 'perpendicular';

/** Surfaces continued past open edges. */
export interface ExtendStep {
	kind: 'extend';
	id: number;
	edges: EdgePick[];
	mode: ExtendMode;
	/** Below zero for the other side, only square to the surface. */
	distance: number;
}

/** Which edges Untrim takes away: all, the holes, the outline, or the holes of the chosen edges. */
export type UntrimMode = 'all' | 'internal' | 'external' | 'manual';

/** Faces of surfaces with their holes filled and their outlines taken back to where the surface ends. */
export interface UntrimStep {
	kind: 'untrim';
	id: number;
	/** Empty when edges are chosen. */
	faces: FacePick[];
	mode: UntrimMode;
	/** Edges of holes, for `manual` alone. */
	edges: EdgePick[];
}

/** New surfaces at a distance from whole surfaces and faces of bodies. */
export interface OffsetSurfaceStep {
	kind: 'offset_surface';
	id: number;
	bodies: number[];
	faces: FacePick[];
	/** Along the normals, or against them when it is below zero. Zero copies the faces. */
	distance: number;
	/** Takes the faces that run on smoothly from the chosen ones too. */
	tangentChain: boolean;
}

/** What encloses the cells of a Boundary Fill: a surface or a solid, or a plane without an end. */
export type FillStepTool =
	| { kind: 'body'; body: number }
	| { kind: 'datum'; axis: DatumAxis }
	| { kind: 'frame'; plane: SketchPlane; name?: string };

/** A space that tools enclose: the names of the faces round it, and a point inside. */
export interface CellPick {
	faces: string[];
	point: Point3;
}

/** Solids out of the spaces that surfaces, solids and planes enclose together. */
export interface BoundaryFillStep {
	kind: 'boundary_fill';
	id: number;
	tools: FillStepTool[];
	/** The cells to fill, each a body of its own when they are new bodies. */
	cells: CellPick[];
	operation: Operation;
	target: number | null;
	/** Whether the bodies among the tools go. */
	removeTools: boolean;
}

export type SheetStep = StitchStep | UnstitchStep | ReverseNormalStep | ThickenStep | TrimStep | ExtendStep | UntrimStep | OffsetSurfaceStep | BoundaryFillStep;

const sheetKinds: ReadonlySet<string> = new Set<SheetStep['kind']>([
	'stitch', 'unstitch', 'reverse_normal', 'thicken', 'trim', 'extend', 'untrim', 'offset_surface', 'boundary_fill',
]);

/** Whether an operation works on surfaces that are already there, by its kind. */
export function isSheetKind(kind: string): kind is SheetStep['kind'] {
	return sheetKinds.has(kind);
}

/** The widest gap the kernel stitches, in mm. */
export const maxStitchTolerance = 10;
export const defaultStitchTolerance = 0.01;

export function validStitchTolerance(tolerance: number): boolean {
	return Number.isFinite(tolerance) && tolerance > 0 && tolerance <= maxStitchTolerance;
}

export function validThickness(thickness: number): boolean {
	return Number.isFinite(thickness) && Math.abs(thickness) >= 1e-6 && Math.abs(thickness) <= 1e6;
}

export function validExtendDistance(distance: number, mode: ExtendMode): boolean {
	return validThickness(distance) && (distance > 0 || mode === 'perpendicular');
}

export function validOffsetDistance(distance: number): boolean {
	return Number.isFinite(distance) && Math.abs(distance) <= 1e6;
}

export type RemovePick = { kind: 'body'; body: number } | ({ kind: 'face' } & FacePick);

export interface RemoveStep {
	kind: 'remove';
	id: number;
	selection: RemovePick[];
}

export function sameRemovePick(a: RemovePick, b: RemovePick): boolean {
	if (a.kind === 'body') return b.kind === 'body' && a.body === b.body;
	return b.kind === 'face' && sameFacePick(a, b);
}

export function validPullDistance(distance: number): boolean {
	return Number.isFinite(distance) && Math.abs(distance) >= 1e-6 && Math.abs(distance) <= 1e6;
}

export type PullStep = {
	kind: 'pull';
	id: number;
	faces: FacePick[];
	distance: number;
};

export interface PullFrame {
	origin: Point3;
	normal: Point3;
}

export interface PullPreviewBody {
	id: number;
	mesh: ModelMesh;
	movedFaces: number[];
	faceMap: (number | null)[];
}

export type ShellDirection = 'inside' | 'outside' | 'both';
export type ShellSide = Exclude<ShellDirection, 'both'>;

export const defaultShellThickness = 2;
export const maxShellThickness = 1e6;

export function validShellThickness(thickness: number): boolean {
	return Number.isFinite(thickness) && thickness >= 1e-6 && thickness <= maxShellThickness;
}

export interface ShellStep {
	kind: 'shell';
	id: number;
	target: number;
	faces: FaceKey[];
	direction: ShellDirection;
	insideThickness: number;
	outsideThickness: number;
	tangentChain: boolean;
}

export interface ShellPreviewBody {
	id: number;
	mesh: ModelMesh;
	faceMap: (number | null)[];
	frame: Record<ShellSide, PullFrame | null>;
	openedFaces: number[];
}

export type DraftNeutralPlane =
	| ({ kind: 'face' } & FacePick)
	| { kind: 'datum'; axis: DatumAxis }
	| { kind: 'frame'; plane: SketchPlane; name?: string };

export interface DraftStep {
	kind: 'draft';
	id: number;
	target: number;
	faces: FaceKey[];
	neutralPlane: DraftNeutralPlane;
	angle: number;
	tangentChain: boolean;
}

export const maxDraftAngle = 89.9;

export function validDraftAngle(angle: number): boolean {
	return Number.isFinite(angle) && Math.abs(angle) <= maxDraftAngle;
}

export interface DraftFrame {
	origin: Point3;
	axis: Point3;
	radial: Point3;
}

export interface DraftPreview {
	frame: DraftFrame;
	faces: number[];
	faceMap: (number | null)[];
	failure: string | null;
	mesh?: ModelMesh;
}

export type MoveObject = 'bodies' | 'faces';
export type MoveType = 'free' | 'translate' | 'rotate' | 'point_to_point' | 'point_to_position';

export type MirrorPlane = DraftNeutralPlane;

/** An operation that may make copies of bodies. */
export interface CopyNames {
	/**
	 * The copies name their faces after the faces they are copies of, so that the names outlast a change
	 * of sizes. Copies of older files have none of this: they number their faces, and later operations of
	 * those files hold such names.
	 */
	sourceNames?: true;
}

export interface MirrorStep extends CopyNames {
	kind: 'mirror';
	id: number;
	object: PatternObject;
	bodies: number[];
	faces: FacePick[];
	features: number[];
	plane: MirrorPlane;
	operation: MirrorOperation;
	target?: number | null;
}

export interface MirrorPreviewBody {
	id: number;
	mesh: ModelMesh;
	/** Set for a mirrored surface. */
	openEdges?: number[];
}

/** What Split and Trim cut with: all the faces of a body, one of them, a plane or a sketch curve. */
export type SplitBodyStepTool =
	| { kind: 'body'; body: number }
	| { kind: 'datum'; axis: DatumAxis }
	| { kind: 'frame'; plane: SketchPlane; name?: string }
	| ({ kind: 'face' } & FacePick)
	| { kind: 'sketch'; support: FaceKey | null; plane: ProfilePlane | null; segments: Segment[] };

export interface SplitBodyStep {
	kind: 'split_body';
	id: number;
	bodies: number[];
	tool: SplitBodyStepTool;
	extendTool: boolean;
}

export interface HoleStep {
	kind: 'hole';
	id: number;
	target: number;
	face: FaceKey;
	position: Omit<Extract<import('./holeParameters').HolePlacement, { kind: 'face' }>, 'point'> & { anchor?: Point3 }
		| { kind: 'points'; sites: { key: string; point: Point3 }[] };
	diameter: number;
	depth: number | null;
	tipAngle: number | null;
	threadDepth: number | null;
	seat: { kind: 'simple' } | { kind: 'counterbore'; diameter: number; depth: number }
		| { kind: 'countersink'; diameter: number; angle: number };
}

export interface ThreadReference extends FacePick {
	startEdge?: EdgeKey;
	reverse: boolean;
	internal: boolean;
}

export interface ThreadStep {
	kind: 'thread';
	id: number;
	targets: (Omit<ThreadReference, 'body'> & {
		target: number;
		profile: import('./threadCatalog').ThreadProfile;
	})[];
	offset: number;
	length: number | null;
	modeled: boolean;
	left: boolean;
}

export interface ThreadFaceInfo {
	ends: [Point3, Point3];
	radii: [number, number];
	edgeKeys: [EdgeKey[], EdgeKey[]];
	internal: boolean;
	radial: Point3;
}

export interface ThreadGuide {
	start: Point3;
	axis: Point3;
	radial: Point3;
	length: number;
	crestRadius: number;
	slope: number;
	internal: boolean;
	left: boolean;
	pitch: number;
	starts: number;
	gauge: number | null;
}

export interface LocatedThreadGuide {
	body: number;
	guide: ThreadGuide;
}

/** What a body of a Trim preview is: a piece of the surface, and which of the picks to remove takes it, if one does. */
export interface TrimPiece {
	pick: RegionPick;
	removed: number | null;
}

/** What a body of a Boundary Fill preview is: a cell, and which of the picks to fill takes it, if one does. */
export interface FillCell {
	pick: CellPick;
	chosen: number | null;
}

export type SheetPieceStep = TrimStep | BoundaryFillStep;

/** A piece that a Trim could take away, or a cell that a Boundary Fill could fill. */
export interface SheetPiece {
	pick: RegionPick | CellPick;
	mesh: ModelMesh;
}

export interface SplitBodyPreviewBody {
	id: number;
	sourceBody: number;
	mesh: ModelMesh;
	seamEdges: number[];
	kind?: BodySummary['kind'];
	/** The open edges of a surface, by edge index. */
	openEdges?: number[];
}

export type PatternObject = 'bodies' | 'faces' | 'features';
export type PatternObjectType = PatternObject | 'construction';
export type PatternDirection = 'one_direction' | 'symmetric';
export type GlobalAxis = 'X' | 'Y' | 'Z';

export type PatternAxis =
	| { kind: 'global'; axis: GlobalAxis }
	| ({ kind: 'edge' } & EdgePick)
	| { kind: 'direction'; direction: Point3; name?: string };

export interface RectangularPatternStep extends CopyNames {
	kind: 'rectangular_pattern';
	id: number;
	object: PatternObject;
	bodies: number[];
	faces: FacePick[];
	features: number[];
	axis1?: PatternAxis;
	axis2?: PatternAxis;
	direction1: PatternDirection;
	quantity1: number;
	spacing1: number;
	direction2: PatternDirection;
	quantity2: number;
	spacing2: number;
	suppression: boolean;
	suppressedIndices: number[];
	operation: Operation;
	target?: number | null;
}

export const maxPatternQuantity = 100;
export const maxPatternSpacing = 1e6;

export function validPatternQuantity(value: number): boolean {
	return Number.isInteger(value) && value >= 1 && value <= maxPatternQuantity;
}

export function validPatternSpacing(value: number): boolean {
	return Number.isFinite(value) && Math.abs(value) <= maxPatternSpacing;
}

export function computePatternAxisOffset(index: number, spacing: number, direction: PatternDirection): number {
	if (index === 0) return 0;
	if (direction === 'one_direction') return index * spacing;
	return index % 2 === 1 ? Math.ceil(index / 2) * spacing : -(index / 2) * spacing;
}

export function globalAxisDirection(axis: GlobalAxis): Point3 {
	return axis === 'X' ? [1, 0, 0] : axis === 'Y' ? [0, 1, 0] : [0, 0, 1];
}

export function perpendicularPatternAxis(u1: Point3): Point3 {
	const [x, y, z] = u1;
	if (Math.abs(x) > 1 - 1e-6) return [0, 1, 0];
	if (Math.abs(y) > 1 - 1e-6) return [0, 0, 1];
	if (Math.abs(z) > 1 - 1e-6) return [1, 0, 0];
	const [rx, ry, rz] = Math.abs(z) < 0.9 ? [0, 0, 1] : [1, 0, 0];
	const cx = ry * z - rz * y;
	const cy = rz * x - rx * z;
	const cz = rx * y - ry * x;
	const len = Math.hypot(cx, cy, cz);
	return len > 1e-12 ? [cx / len, cy / len, cz / len] : [0, 1, 0];
}

export interface PatternInstance {
	copyIndex: number;
	i: number;
	j: number;
	offset: Point3;
	suppressed: boolean;
}

export function computePatternInstances(
	u1: Point3,
	u2: Point3,
	params: {
		direction1: PatternDirection;
		quantity1: number;
		spacing1: number;
		direction2: PatternDirection;
		quantity2: number;
		spacing2: number;
		suppression: boolean;
		suppressedIndices: readonly number[];
	},
): PatternInstance[] {
	const q1 = Math.abs(params.spacing1) < 1e-9 ? 1 : Math.max(1, Math.min(maxPatternQuantity, Math.floor(params.quantity1)));
	const q2 = Math.abs(params.spacing2) < 1e-9 ? 1 : Math.max(1, Math.min(maxPatternQuantity, Math.floor(params.quantity2)));
	const suppressed = params.suppression ? new Set(params.suppressedIndices) : undefined;
	const instances: PatternInstance[] = [];
	for (let i = 0; i < q1; i++) {
		for (let j = 0; j < q2; j++) {
			if (i === 0 && j === 0) continue;
			const copyIndex = i * 1000 + j;
			const o1 = computePatternAxisOffset(i, params.spacing1, params.direction1);
			const o2 = computePatternAxisOffset(j, params.spacing2, params.direction2);
			instances.push({
				copyIndex,
				i,
				j,
				offset: [
					u1[0] * o1 + u2[0] * o2,
					u1[1] * o1 + u2[1] * o2,
					u1[2] * o1 + u2[2] * o2,
				],
				suppressed: Boolean(suppressed?.has(copyIndex)),
			});
		}
	}
	return instances;
}

export type CircularPatternObject = PatternObject;
export type CircularPatternObjectType = PatternObjectType;
export type CircularDistribution = 'full' | 'partial' | 'symmetric';

export type CircularAxis =
	| { kind: 'global'; axis: GlobalAxis }
	| { kind: 'edge'; body: number; edge: EdgeKey }
	| { kind: 'face'; body: number; face: FaceKey }
	| { kind: 'line'; origin: Point3; direction: Point3; name?: string };

export interface CircularPatternStep extends CopyNames {
	kind: 'circular_pattern';
	id: number;
	object: CircularPatternObject;
	bodies: number[];
	faces: FacePick[];
	features: number[];
	axis: CircularAxis;
	distribution: CircularDistribution;
	totalAngle: number;
	quantity: number;
	suppression: boolean;
	suppressedIndices: number[];
	operation: Operation;
	target?: number | null;
}

export function validCircularQuantity(value: number): boolean {
	return Number.isInteger(value) && value >= 2 && value <= maxPatternQuantity;
}

export function validCircularTotalAngle(value: number): boolean {
	return Number.isFinite(value) && Math.abs(value) >= 1e-3 && Math.abs(value) <= 360;
}

export function computeCircularAngleDeg(
	k: number,
	quantity: number,
	distribution: CircularDistribution,
	totalAngle: number,
): number {
	const n = Math.max(2, Math.round(quantity));
	if (distribution === 'full') return (k * 360) / n;
	if (distribution === 'partial') return k * (totalAngle / (n - 1));
	const step = totalAngle / (n - 1);
	return k % 2 === 1 ? ((k + 1) / 2) * step : -(k / 2) * step;
}

export interface CircularPatternInstance {
	copyIndex: number;
	angleDeg: number;
	angleRad: number;
	suppressed: boolean;
}

export function computeCircularPatternInstances(params: {
	distribution: CircularDistribution;
	totalAngle: number;
	quantity: number;
	suppression: boolean;
	suppressedIndices: readonly number[];
}): CircularPatternInstance[] {
	const quantity = Math.max(2, Math.min(maxPatternQuantity, Math.floor(params.quantity)));
	const suppressed = params.suppression ? new Set(params.suppressedIndices) : undefined;
	const instances: CircularPatternInstance[] = [];
	for (let k = 1; k < quantity; k++) {
		const angleDeg = computeCircularAngleDeg(k, quantity, params.distribution, params.totalAngle);
		instances.push({
			copyIndex: k,
			angleDeg,
			angleRad: (angleDeg * Math.PI) / 180,
			suppressed: Boolean(suppressed?.has(k)),
		});
	}
	return instances;
}

export type PathPatternObject = CircularPatternObject;
export type PathPatternObjectType = CircularPatternObjectType;
export type PathStartType = 'distance' | 'fraction';
export type PathOrientation = 'identical' | 'path_direction';

export interface PathPatternStep extends CopyNames {
	kind: 'path_pattern';
	id: number;
	object: PathPatternObject;
	bodies: number[];
	faces: FacePick[];
	features: number[];
	path: SweepPathStep[];
	tangentChain: boolean;
	quantity: number;
	spacing: number;
	startType: PathStartType;
	startDistance: number;
	startFraction: number;
	flipDirection?: boolean;
	distribution: PatternDirection;
	orientation: PathOrientation;
	suppression: boolean;
	suppressedIndices: number[];
	operation: Operation;
	target?: number | null;
}

export interface SampledPath {
	points: Point3[];
	tangents: Point3[];
	normals: Point3[];
	distances: number[];
	length: number;
	closed: boolean;
}

export interface SampledPathFrame {
	point: Point3;
	tangent: Point3;
	normal: Point3;
}

export function validPathPatternQuantity(value: number): boolean {
	return Number.isInteger(value) && value >= 2 && value <= maxPatternQuantity;
}

export function validPathPatternSpacing(value: number): boolean {
	return Number.isFinite(value) && Math.abs(value) >= 1e-9 && Math.abs(value) <= maxPatternSpacing;
}

export function validPathStartDistance(value: number): boolean {
	return Number.isFinite(value) && Math.abs(value) <= maxPatternSpacing;
}

export function validPathStartFraction(value: number): boolean {
	return Number.isFinite(value) && value >= 0 && value <= 1;
}

export function reverseSampledPath(sampled: SampledPath): SampledPath {
	const n = sampled.points.length;
	const points: Point3[] = new Array(n);
	const tangents: Point3[] = new Array(n);
	const normals: Point3[] = new Array(n);
	const distances: number[] = new Array(n);
	for (let i = 0; i < n; i++) {
		const src = n - 1 - i;
		points[i] = sampled.points[src];
		const t = sampled.tangents[src];
		tangents[i] = [-t[0] || 0, -t[1] || 0, -t[2] || 0];
		normals[i] = sampled.normals[src];
		distances[i] = Math.max(0, sampled.length - sampled.distances[src]);
	}
	return {
		points,
		tangents,
		normals,
		distances,
		length: sampled.length,
		closed: sampled.closed,
	};
}

export function evaluateSampledPath(sampled: SampledPath, s: number): SampledPathFrame {
	const last = sampled.points.length - 1;
	const p0 = sampled.points[0];
	const t0 = sampled.tangents[0];
	const u0 = sampled.normals[0];
	if (sampled.length <= 1e-12 || last <= 0) {
		return { point: p0, tangent: t0, normal: u0 };
	}
	let target: number;
	if (sampled.closed) {
		target = ((s % sampled.length) + sampled.length) % sampled.length;
	} else if (s < 0) {
		return {
			point: [p0[0] + t0[0] * s, p0[1] + t0[1] * s, p0[2] + t0[2] * s],
			tangent: t0,
			normal: u0,
		};
	} else if (s > sampled.length) {
		const pe = sampled.points[last];
		const te = sampled.tangents[last];
		const ue = sampled.normals[last];
		const extra = s - sampled.length;
		return {
			point: [pe[0] + te[0] * extra, pe[1] + te[1] * extra, pe[2] + te[2] * extra],
			tangent: te,
			normal: ue,
		};
	} else {
		target = s;
	}
	let lo = 0;
	let hi = last - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (sampled.distances[mid] <= target) lo = mid;
		else hi = mid - 1;
	}
	const d0 = sampled.distances[lo];
	const d1 = sampled.distances[lo + 1];
	const alpha = d1 - d0 > 1e-12 ? Math.max(0, Math.min(1, (target - d0) / (d1 - d0))) : 0;
	const pa = sampled.points[lo], pb = sampled.points[lo + 1];
	const ta = sampled.tangents[lo], tb = sampled.tangents[lo + 1];
	const ua = sampled.normals[lo], ub = sampled.normals[lo + 1];
	const point: Point3 = [
		pa[0] + (pb[0] - pa[0]) * alpha,
		pa[1] + (pb[1] - pa[1]) * alpha,
		pa[2] + (pb[2] - pa[2]) * alpha,
	];
	const tx = ta[0] * (1 - alpha) + tb[0] * alpha;
	const ty = ta[1] * (1 - alpha) + tb[1] * alpha;
	const tz = ta[2] * (1 - alpha) + tb[2] * alpha;
	const tLen = Math.hypot(tx, ty, tz);
	const tangent: Point3 = tLen > 1e-12 ? [tx / tLen, ty / tLen, tz / tLen] : ta;
	const rx = ua[0] * (1 - alpha) + ub[0] * alpha;
	const ry = ua[1] * (1 - alpha) + ub[1] * alpha;
	const rz = ua[2] * (1 - alpha) + ub[2] * alpha;
	const proj = rx * tangent[0] + ry * tangent[1] + rz * tangent[2];
	const ox = rx - tangent[0] * proj;
	const oy = ry - tangent[1] * proj;
	const oz = rz - tangent[2] * proj;
	const oLen = Math.hypot(ox, oy, oz);
	const normal: Point3 = oLen > 1e-12 ? [ox / oLen, oy / oLen, oz / oLen] : ua;
	return { point, tangent, normal };
}

export interface PathPatternInstance {
	copyIndex: number;
	distance: number;
	suppressed: boolean;
}

export function computePathPatternInstances(params: {
	quantity: number;
	spacing: number;
	startDistance: number;
	distribution: PatternDirection;
	suppression: boolean;
	suppressedIndices: readonly number[];
}): PathPatternInstance[] {
	const quantity = Math.max(2, Math.min(maxPatternQuantity, Math.floor(params.quantity)));
	const suppressed = params.suppression ? new Set(params.suppressedIndices) : undefined;
	const instances: PathPatternInstance[] = [];
	for (let k = 1; k < quantity; k++) {
		const offset = computePatternAxisOffset(k, params.spacing, params.distribution);
		instances.push({
			copyIndex: k,
			distance: params.startDistance + offset,
			suppressed: Boolean(suppressed?.has(k)),
		});
	}
	return instances;
}

export interface MoveStep extends CopyNames {
	kind: 'move';
	id: number;
	object: MoveObject;
	bodies: number[];
	faces: FacePick[];
	pivot: Point3;
	translation: Point3;
	rotation: Point3;
	createCopy: boolean;
	/**
	 * A rigid motion given whole: the 16 numbers of `Matrix4.elements`. When set, the kernel ignores
	 * `pivot`, `translation` and `rotation`, and allows a motion that leaves the bodies in place.
	 */
	matrix?: number[];
}

export function validMoveVector(values: Point3, maxAbs: number): boolean {
	return values.length === 3 && values.every(v => Number.isFinite(v) && Math.abs(v) <= maxAbs);
}

export function hasMoveMotion(translation: Point3, rotation: Point3): boolean {
	return translation.some(v => Math.abs(v) >= 1e-9) || rotation.some(v => Math.abs(v) >= 1e-9);
}

export type ScaleType = 'uniform' | 'per_axis';

export const minScaleFactor = 1e-6;
export const maxScaleFactor = 1e6;

export interface ScaleStep {
	kind: 'scale';
	id: number;
	bodies: number[];
	point?: Point3;
	scaleType: ScaleType;
	scaleFactor: number;
	xScale: number;
	yScale: number;
	zScale: number;
}

export function resolvedScaleFactors(
	step: Pick<ScaleStep, 'scaleType' | 'scaleFactor' | 'xScale' | 'yScale' | 'zScale'>,
): Point3 {
	return step.scaleType === 'per_axis'
		? [step.xScale, step.yScale, step.zScale]
		: [step.scaleFactor, step.scaleFactor, step.scaleFactor];
}

export function validScaleFactor(value: number): boolean {
	return Number.isFinite(value) && value >= minScaleFactor && value <= maxScaleFactor;
}

export function validScaleFactors(factors: Point3): boolean {
	if (factors.length !== 3 || !factors.every(validScaleFactor)) return false;
	const min = Math.min(factors[0], factors[1], factors[2]);
	const max = Math.max(factors[0], factors[1], factors[2]);
	return min / max > 1e-9;
}

export function isIdentityScale(factors: Point3): boolean {
	return factors.every(v => Math.abs(v - 1) < 1e-9);
}

/** How near, in mm, the middle of an edge or a face lies to where it was when it was named, as in the kernel's naming.rs. */
const sameMiddle = 1e-3;

const near = (a: Point3, b: Point3) => Math.hypot(...a.map((value, axis) => value - b[axis])) < sameMiddle;

/** The kind of face a name that counts faces is of, as `axis:plane` of `axis:plane:7`. That of a copy is of the kind its source is. */
function numberedKind({ role }: FaceKey): string | undefined {
	const [, copies, source] = /^((?:(?:copy|mirror):\d+:of:\d+:)*)(.*)$/.exec(role) ?? [];
	const kind = /^((?:face|axis|copy|mirror):.*):\d+$/.exec(source ?? '')?.[1];
	return kind?.startsWith('face:') ? 'face' : kind && copies + kind;
}

/** Whether two names, of different topologies, are of faces of one kind in one place. */
export function samePlace(a: FaceKey, b: FaceKey): boolean {
	const kind = numberedKind(a);
	return Boolean(kind && a.place && b.place) && a.feature === b.feature && a.place!.topology !== b.place!.topology
		&& kind === numberedKind(b) && near(a.place!.middle, b.place!.middle);
}

/** Whether two names are of one face. To find the face a name is of on a body, use `faceIndices`. */
export function sameFace(a: FaceKey | null | undefined, b: FaceKey): boolean {
	return Boolean(a) && ((a!.feature === b.feature && a!.role === b.role) || samePlace(a!, b));
}

/** The `place` of a face's name in a file, when it has one. */
export function readFacePlace(value: unknown): Pick<FaceKey, 'place'> {
	if (typeof value !== 'object' || value === null) return {};
	const { topology, middle: at } = value as Record<string, unknown>;
	const { middle } = readEdgeMiddle(at);
	return isTopologySignature(topology) && middle ? { place: { topology, middle } } : {};
}

/** Whether two names are of one edge of a body. Of different topologies, those are whose edges have their middle in one place. */
export function sameEdge(a: EdgeKey, b: EdgeKey): boolean {
	if ('faces' in a) {
		return 'faces' in b && a.faces.every((face, i) => face.feature === b.faces[i].feature && face.role === b.faces[i].role);
	}
	if ('face' in a) {
		return 'face' in b && a.border === b.border && a.face.feature === b.face.feature && a.face.role === b.face.role;
	}
	if (!('feature' in b) || a.feature !== b.feature) return false;
	if (a.signature === b.signature) return a.index === b.index;
	return Boolean(a.middle && b.middle) && near(a.middle!, b.middle!);
}

/** The `middle` of an edge's name in a file, when it has one. */
export function readEdgeMiddle(value: unknown): { middle?: Point3 } {
	return Array.isArray(value) && value.length === 3 && value.every(entry => typeof entry === 'number' && Number.isFinite(entry))
		? { middle: [value[0], value[1], value[2]] } : {};
}

/** The features whose names an edge's name uses. */
export function edgeFeatures(edge: EdgeKey): number[] {
	if ('faces' in edge) return edge.faces.map(face => face.feature);
	return ['face' in edge ? edge.face.feature : edge.feature];
}

export function sameEdgePick(a: EdgePick, b: EdgePick): boolean {
	return a.body === b.body && sameEdge(a.edge, b.edge);
}

/** Whether a value is a topology signature of the kernel. Later copies of a body add their number to it: `9ff866aa9e047576:1`. */
export function isTopologySignature(value: unknown): value is string {
	return typeof value === 'string' && /^[0-9a-f]{16}(?::[1-9][0-9]*)?$/.test(value);
}

export type FilletParameters =
	| { type: 'constant'; radius: number }
	| { type: 'chord'; length: number }
	| { type: 'variable'; startRadius: number; endRadius: number }
	| { type: 'asymmetric'; offset1: number; offset2: number; flip: boolean };

export function validFilletParameters(parameters: FilletParameters, picks: number): boolean {
	const positive = (value: number) => Number.isFinite(value) && value > 0;
	switch (parameters.type) {
		case 'constant': return positive(parameters.radius);
		case 'chord': return positive(parameters.length);
		case 'variable':
			return picks === 1 && Number.isFinite(parameters.startRadius) && parameters.startRadius >= 0
				&& Number.isFinite(parameters.endRadius) && parameters.endRadius >= 0
				&& (parameters.startRadius > 0 || parameters.endRadius > 0);
		case 'asymmetric': return positive(parameters.offset1) && positive(parameters.offset2);
	}
}

export type FilletCornerType = 'rolling_ball' | 'setback';

export type FilletStep = {
	kind: 'fillet';
	id: number;
	edges: EdgePick[];
	parameters: FilletParameters;
	tangentChain: boolean;
	cornerType?: FilletCornerType;
};

export type ChamferParameters =
	| { type: 'equal_distance'; distance: number }
	| { type: 'two_distances'; distance1: number; distance2: number }
	| { type: 'distance_angle'; distance: number; angle: number; flip: boolean };

export function validChamferParameters(parameters: ChamferParameters): boolean {
	const positive = (value: number) => Number.isFinite(value) && value > 0;
	switch (parameters.type) {
		case 'equal_distance': return positive(parameters.distance);
		case 'two_distances': return positive(parameters.distance1) && positive(parameters.distance2);
		case 'distance_angle':
			return positive(parameters.distance) && Number.isFinite(parameters.angle)
				&& parameters.angle > 0 && parameters.angle < 180;
	}
}

export type ChamferCornerType = 'miter' | 'chamfer' | 'blend' | 'smooth_blend';

export type ChamferStep = {
	kind: 'chamfer';
	id: number;
	edges: EdgePick[];
	parameters: ChamferParameters;
	tangentChain: boolean;
	cornerType?: ChamferCornerType;
};

export interface ChamferFrame {
	origin: Point3;
	startPoint: Point3;
	endPoint: Point3;
	tangent: Point3;
	dir1: Point3;
	dir2: Point3;
	wedge: number;
}
export type Point3 = readonly [number, number, number];
export type RevolveAxis =
	| { kind: 'line'; a: Point3; b: Point3 }
	| ({ kind: 'edge' } & EdgePick)
	| { kind: 'face'; face: FaceKey; intersection?: boolean; boundary?: string };

export interface FaceAxis {
	key: FaceKey;
	origin: Point3;
	direction: Point3;
	planar: boolean;
	boundary: { key: string; a: Point3; b: Point3 }[];
}

/**
 * A cylindrical, conical or toroidal face: its axis, and its radius at `origin`, which grows by
 * `slope` per unit along the axis. A torus' radius is that of the circle its `tube` follows.
 */
export interface RoundSurface {
	origin: Point3;
	direction: Point3;
	radius: number;
	slope: number;
	tube?: number;
}

export type DatumAxis = 'XY' | 'XZ' | 'YZ';

export interface DatumPlane {
	axis: DatumAxis;
	offset: number;
	z_up?: true;
}

export type ProfilePlane = DatumPlane | SketchPlane;

interface ProfileInputs {
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	faces?: FaceKey[];
	profiles?: Profile[];
	target: number | null;
}

export type RevolutionStep = ProfileInputs & {
	kind: 'revolution';
	faces: FaceKey[];
	profiles: Profile[];
	axis: RevolveAxis;
	startAngle: number;
	sweepAngle: number;
	profileSides?: NamedSide[][];
	operation: RevolveOperation;
};

export type LoftProfileStep =
	| { kind: 'sketch'; support: FaceKey | null; plane?: ProfilePlane; profile: Profile }
	| { kind: 'face'; face: FaceKey };

export type LoftStep = {
	kind: 'loft';
	id: number;
	profiles: LoftProfileStep[];
	rails?: SweepPathStep[];
	operation: RevolveOperation;
	target: number | null;
};

export type SweepOrientation = 'parallel' | 'perpendicular';

export type SweepPathStep =
	| { kind: 'sketch'; support: FaceKey | null; plane?: ProfilePlane; segments: Segment[] }
	| { kind: 'edge'; body: number; edge: EdgeKey }
	/** A spline in space: cubic Bezier segments end to end, each by its four control points. */
	| { kind: 'space'; segments: [Point3, Point3, Point3, Point3][] };

export type SweepStep = ProfileInputs & {
	kind: 'sweep';
	faces: FaceKey[];
	profiles: Profile[];
	path: SweepPathStep[];
	chainSelection: boolean;
	orientation: SweepOrientation;
	twist: number;
	endScale: number;
	operation: Operation;
};

export interface PrimitiveStep {
	kind: 'primitive';
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	point: Point3;
	planePoint?: Point3;
	pointOffset?: number;
	shape: ReturnType<typeof import('./primitives').primitiveStepShape>;
	operation: Operation;
	target: number | null;
}

export interface PipeStep {
	kind: 'pipe';
	id: number;
	path: SweepPathStep[];
	chainSelection: boolean;
	diameter: number;
	wall: number | null;
	operation: Operation;
	target: number | null;
}

export type ExtrudeDirection = 'one' | 'two' | 'symmetric';

export interface ExtrusionExtents {
	depth: number;
	taperAngle?: number;
	direction?: ExtrudeDirection;
	depth2?: number;
	taperAngle2?: number;
	offset?: number;
}

export function validExtrudeDistances(distance: number, distance2: number): boolean {
	const primary = Math.abs(distance);
	return Number.isFinite(primary) && Number.isFinite(distance2)
		&& (primary === 0 || primary >= 0.001)
		&& (distance2 === 0 || distance2 >= 0.001)
		&& (primary > 0 || distance2 > 0);
}

export type ExtrusionStep = ProfileInputs & ExtrusionExtents & {
	kind: 'extrusion';
	profile: Profile | null;
	operation: Operation;
	reverse: boolean;
	sides: NamedSide[];
	circularSides?: NamedCircle[];
	/** The profiles' splines and ellipses, so the walls made from them are named by them. */
	curveSides?: NamedCurve[];
};

/** Curves of one sketch raised into an open surface, with no profile between them. */
export interface SurfaceExtrusionStep extends Omit<ExtrusionExtents, 'taperAngle' | 'taperAngle2'> {
	kind: 'surface_extrusion';
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	/** They join end to end in one chain, open or closed, in any order. */
	curves: NamedCurve[];
	reverse: boolean;
}

/** A sheet bent along the lines and arcs of one sketch, which join end to end in an open chain. */
export interface ContourFlangeStep {
	kind: 'contour_flange';
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	/** As those of `SurfaceExtrusionStep`. */
	curves: NamedCurve[];
	thickness: number;
	/** The inner radius of the bend each corner gets. Arcs keep their own. */
	radius: number;
	/** How far the sheet goes along the normal of the sketch: the whole of it when `symmetric`. */
	length: number;
	symmetric: boolean;
	/** The sheet lies on the right of the chain, as its first curve runs, and not on the left. */
	flipSide: boolean;
	reverse: boolean;
}

/** What the length of a Flange is measured from, up to the end of its wall. */
export type FlangeMeasure = 'outer' | 'inner' | 'wall';

/**
 * Where the wall of a Flange stands: within the size the sheet had, with its inner side at the edge,
 * or with the whole bend past the edge.
 */
export type FlangePosition = 'inside' | 'outside' | 'adjacent';
export const isFlangePosition = (value: unknown): value is FlangePosition => value === 'inside' || value === 'outside' || value === 'adjacent';

/**
 * How an edge is folded over the sheet: down onto it, open by twice the radius, round alone, round until the end of
 * the straight piece meets the sheet, or round a loop and down onto the sheet.
 */
export type HemType = 'flat' | 'open' | 'rolled' | 'teardrop' | 'rope';
export const hemTypes: readonly HemType[] = ['flat', 'open', 'rolled', 'teardrop', 'rope'];
export const isHemType = (value: unknown): value is HemType => hemTypes.includes(value as HemType);

/** Walls bent up from straight edges of the large faces of a sheet, whose bodies keep their ids. */
export interface FlangeStep {
	kind: 'flange';
	id: number;
	edges: EdgePick[];
	length: number;
	measure: FlangeMeasure;
	/** Between the sheet and the wall, in degrees: 90 stands up, more leans over the sheet. */
	angle: number;
	/** The inner radius of the bend. */
	radius: number;
	position: FlangePosition;
	/** The walls go to the other side of the sheet, away from the faces of the edges. */
	flip: boolean;
	/** How far each wall stays from the ends of its edge. */
	offsets: [number, number];
	/** Between walls that meet at a corner. */
	gap: number;
	corner: SheetCorner;
	cornerRelief: Relief;
	bendRelief: Relief;
	/** Makes the walls hems. `angle` then counts for a rolled one alone, and `length` is that of the straight piece. */
	hem?: HemType;
}

/** Which of the two sheets a Tab & Slot changes. */
export type TabSlotMake = 'both' | 'tabs' | 'slots';
export const isTabSlotMake = (value: unknown): value is TabSlotMake => value === 'both' || value === 'tabs' || value === 'slots';

/** How tabs are spread over an edge: with room between them, or as fingers, with gaps as wide as they are. */
export type TabLayout = 'tabs' | 'fingers';
export const isTabLayout = (value: unknown): value is TabLayout => value === 'tabs' || value === 'fingers';
/** What is at both ends of an edge with fingers. */
export type FingerEnds = 'gaps' | 'fingers';
export const isFingerEnds = (value: unknown): value is FingerEnds => value === 'gaps' || value === 'fingers';
/** Into how many fingers and gaps of one width so many fingers divide an edge. */
export const fingerParts = (count: number, ends: FingerEnds): number => 2 * count + (ends === 'gaps' ? 1 : -1);

/** The two corners at the tip of a tab: as they are, cut off or round. */
export type TabCornerShape = 'none' | 'chamfer' | 'fillet';
export interface TabCorners {
	shape: TabCornerShape;
	/** The distance of a chamfer, or the radius of a fillet. */
	size: number;
}
export const isTabCornerShape = (value: unknown): value is TabCornerShape => value === 'none' || value === 'chamfer' || value === 'fillet';
export const defaultTabCorners = (): TabCorners => ({ shape: 'none', size: 1 });

/**
 * What a milling cutter, which is round, takes from the corners of a slot so that a tab goes in: nothing, a
 * circle in each corner, or round ends that make the slot longer.
 */
export type SlotReliefShape = 'none' | 'dogbone' | 'rounded';
export interface SlotRelief {
	shape: SlotReliefShape;
	/** The diameter of the cutter. */
	cutter: number;
}
export const isSlotReliefShape = (value: unknown): value is SlotReliefShape => value === 'none' || value === 'dogbone' || value === 'rounded';
/** How far the cutter goes past the ends of a slot. */
export const cutterReach = ({ shape, cutter }: SlotRelief): number => shape === 'none' ? 0 : shape === 'rounded' ? cutter / 2 : cutter / 2 * (1 - Math.SQRT1_2);
export const defaultSlotRelief = (): SlotRelief => ({ shape: 'none', cutter: 2 });

/** A straight edge of a sheet, and the face of the wall its tabs go through. */
export interface TabJoint {
	edge: EdgePick;
	wall: FacePick;
}

/** Tabs on edges of sheets, and slots for them in the walls that the edges face. The bodies keep their ids. */
export interface TabSlotStep {
	kind: 'tab_slot';
	id: number;
	/** Without a wall, the nearest one that the edge faces is taken. */
	joints: { edge: EdgePick; wall: FacePick | null }[];
	make: TabSlotMake;
	layout: TabLayout;
	ends: FingerEnds;
	/** On each edge, or `null` for as many as suit its length. */
	count: number | null;
	/** Of a tab, or `null` for what suits the thickness and the length of the edge. Fingers are as wide as their number makes them. */
	width: number | null;
	/** How far the tabs stay from the ends of each edge. */
	offsets: [number, number];
	/** How far the tabs come out of the wall. Less than zero leaves them within it. */
	protrusion: number;
	/** Between a tab and its slot, on each side. */
	clearance: number;
	tabCorners: TabCorners;
	slotRelief: SlotRelief;
}

export const maxTabs = 200;
export const validTabCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= maxTabs;

/** What a Tab & Slot made, as its panel tells. */
export interface TabSlotMade {
	joints: {
		/** Which of the joints of the step it is. */
		joint: number;
		wall: FacePick;
		/** The end of the edge that the first offset is from. */
		start: Point3;
		/** How long the edge is, and the ways along it from there and out of the sheet. */
		edge: number;
		along: Point3;
		out: Point3;
		count: number;
		width: number;
		/** How far the tabs come out of the edge. */
		length: number;
		/** Along the edge and across it, on the wall. */
		slot: [number, number];
		/** From the narrow side of the sheet to the wall, where it is closest. */
		gap: number;
		/** Between the sheet and the wall, in degrees: 90 when they meet square. */
		angle: number;
	}[];
	warnings: string[];
}

/** Sheets that cross, each slotted half way so that one goes into the other. The bodies keep their ids. */
export interface CrossSlotStep {
	kind: 'cross_slot';
	id: number;
	bodies: number[];
	/** Cuts each sheet from its other side. The first is cut from above when this is off. */
	flip: boolean;
	/** Between a sheet and its slot, on each side. */
	clearance: number;
	slotRelief: SlotRelief;
}

/** What Cross Slots made, as its panel tells. */
export interface CrossSlotMade {
	crossings: {
		/** The first is cut from above, as `line` goes, and the other one from below. */
		bodies: [number, number];
		/** Where the slots meet. */
		middle: Point3;
		line: Point3;
		/** Between the sheets, in degrees, 90 at most. */
		angle: number;
		/** Of the slot in each of them: how wide it is, and how deep from the edge. */
		slots: [[number, number], [number, number]];
	}[];
	warnings: string[];
}

export const minFlangeAngle = 5;
export const maxFlangeAngle = 180;
/** How far round a rolled hem goes, in degrees. */
export const minHemAngle = 180;
export const maxHemAngle = 345;
export const defaultHemAngle = 270;

/** Where the wall of a Flange is, or the part of a sheet that a Bend turns: `out` leads from the sheet and `up` to the side the wall goes to. */
export interface FlangeFrame {
	/** On the axis of the bend, half way along the wall. */
	center: Point3;
	along: Point3;
	out: Point3;
	up: Point3;
	thickness: number;
	/** The length of the flat part of the wall. */
	straight: number;
	/** Where the straight piece of a hem begins, in the middle of the sheet, and the way it goes. */
	fold?: [Point3, Point3];
}

/** Which part of a bend is at its line, seen from the part of the sheet that stays. */
export type BendLinePosition = 'start' | 'center' | 'end';

/** A flat part of a sheet bent along a sketch line on it. Its body keeps its id. */
export interface BendStep {
	kind: 'bend';
	id: number;
	/** The sheet, or `null` in a preview to take the one the line is on. */
	body: number | null;
	support: FaceKey | null;
	plane?: ProfilePlane;
	/** The line alone. */
	curves: NamedCurve[];
	/** In degrees, as that of a Flange. */
	angle: number;
	/** The inner radius of the bend. */
	radius: number;
	kFactor: number;
	line: BendLinePosition;
	/** The larger part of the sheet turns, and not the smaller one. */
	otherSide: boolean;
	/** The sheet bends away from the side the line is on. */
	flip: boolean;
}

/** A sheet laid flat beside the model: a body of its own, which no other operation changes. */
export interface FlatPatternStep {
	kind: 'flat_pattern';
	id: number;
	/** The flat face that stays as it is. */
	face: FacePick;
	kFactor: number;
	/** Moves it along its axes from where it goes by itself. */
	offset: [number, number];
}

/** Bends of a sheet laid flat where it is. Its body keeps its id. */
export interface UnfoldStep {
	kind: 'unfold';
	id: number;
	/** The flat face that stays as it is. */
	face: FacePick;
	/** A face of each bend to lay flat, or `null` for all of them. */
	bends: FacePick[] | null;
	kFactor: number;
}

/** A sheet bent back as it was before an Unfold, with all that was done to it since. */
export interface RefoldStep {
	kind: 'refold';
	id: number;
	/** The Unfold. */
	unfold: number;
}

/** A line, an arc or a cubic of an outline, each from the end of the one before. */
export type OutlineSegment =
	| { type: 'line'; a: Coordinates; b: Coordinates }
	| { type: 'arc'; center: Coordinates; radius: number; start: number; sweep: number }
	| { type: 'cubic'; p0: Coordinates; p1: Coordinates; p2: Coordinates; p3: Coordinates };

/** A bend on a flat sheet. */
export interface FlatBend {
	/** Along the middle of the bend. */
	ends: [Coordinates, Coordinates];
	/** How far the flat sheet is bent, in degrees. */
	angle: number;
	/** The inner radius. */
	radius: number;
	/** How much of the flat sheet it takes. */
	width: number;
	/** Towards the side of the face chosen. */
	up: boolean;
	/** The faces that go round it on the body the pattern is of, as it was before the pattern. */
	faces: number[];
}

/** What there is to know of a body that is a flat pattern. */
export interface FlatPattern {
	/** The body laid flat. */
	source: number;
	/** The axes of the outline and the bends, on the side of the face chosen. */
	plane: SketchPlane;
	outline: { outer: { segs: OutlineSegment[] }; holes: { segs: OutlineSegment[] }[] };
	/** The least and the greatest coordinates of the outline. */
	bounds: [Coordinates, Coordinates];
	thickness: number;
	kFactor: number;
	bends: FlatBend[];
	warnings: string[];
}

/** Curves of one sketch turned about an axis in their plane into an open surface. */
export interface SurfaceRevolutionStep {
	kind: 'surface_revolution';
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	/** As those of `SurfaceExtrusionStep`; none with `profile`. */
	curves: NamedCurve[];
	/** Body edges and splines in space in place of the curves, joined end to end. */
	profile?: SpatialCurveStep[];
	axis: RevolveAxis;
	startAngle: number;
	sweepAngle: number;
}

/** A curve a surface is made from. A sketch curve or spatial spline gives its name to the result. */
export type SurfaceCurveStep =
	| Extract<SweepPathStep, { kind: 'edge' }>
	| (Extract<SweepPathStep, { kind: 'sketch' | 'space' }> & { name: string });

/** A curve of a surface that lies in no sketch: a body edge, or a spline. */
export type SpatialCurveStep = Exclude<SurfaceCurveStep, { kind: 'sketch' }>;

/** How a patch meets the face at a side: it touches it, is tangent to it, or has its curvature too. */
export type PatchContinuity = 'g0' | 'g1' | 'g2';

/** What a side of a patch asks of it. Without `continuity` the patch only touches the side. */
export interface PatchSideSettings {
	continuity?: PatchContinuity;
	/** How far a patch that leaves a face smoothly runs on before it turns; 1 unless given. */
	weight?: number;
}

export type PatchCurveStep = SurfaceCurveStep & PatchSideSettings;

export const validPatchWeight = (weight: number): boolean => Number.isFinite(weight) && weight >= 0.01 && weight <= 100;

/** A surface that closes a loop of curves, given in any order. */
export interface PatchStep {
	kind: 'patch';
	id: number;
	boundary: PatchCurveStep[];
}

/** Where the lines of a ruled surface go from an edge: square to its face, on from it, or along an axis. */
export type RuledMode = 'normal' | 'tangent' | 'direction';

/** Strips of straight lines from edges and curves. */
export interface RuledStep {
	kind: 'ruled';
	id: number;
	edges: SurfaceCurveStep[];
	mode: RuledMode;
	distance: number;
	/** Turns the lines about the edge, in degrees. */
	angle: number;
	/** Goes by the other face of an edge that has two. */
	alternate?: boolean;
	axis?: RevolveAxis;
}

export const validRuled = (distance: number, angle: number): boolean =>
	Number.isFinite(distance) && Math.abs(distance) >= 0.001 && Number.isFinite(angle) && Math.abs(angle) <= 180;

/** A surface through profiles, each a chain of curves, one after another. */
export interface SurfaceLoftStep {
	kind: 'surface_loft';
	id: number;
	profiles: { curves: SurfaceCurveStep[] }[];
	rails?: SweepPathStep[];
}

/** Curves of one sketch, or edges and splines, swept along a path into a surface without ends. */
export interface SurfaceSweepStep extends Pick<SweepStep, 'path' | 'chainSelection' | 'orientation' | 'twist' | 'endScale'> {
	kind: 'surface_sweep';
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	/** As those of `SurfaceRevolutionStep`. */
	curves: NamedCurve[];
	profile?: SpatialCurveStep[];
}

export const validSweepTwist = (twist: number): boolean => Number.isFinite(twist) && Math.abs(twist) <= 1440;
export const validSweepScale = (scale: number): boolean => Number.isFinite(scale) && scale >= 0.01 && scale <= 100;

export type SurfaceStep = SurfaceExtrusionStep | SurfaceRevolutionStep | PatchStep | RuledStep | SurfaceLoftStep | SurfaceSweepStep;

/** An operation that makes a body from curves alone, with no profile between them. */
export type CurveStep = SurfaceStep | ContourFlangeStep;

export type CellGridShape = 'hexagon' | 'square' | 'circle' | 'triangle' | 'polygon' | 'voronoi' | 'sketch';
export type CellGridDirection = 'along' | 'reverse' | 'symmetric';
export type CellGridMode = 'cut' | 'raised';
export type CellGridClip = 'whole' | 'free' | 'snap';
/** A cell of the grid: its lattice node `[i, j]` and its part of the node's motif. */
export type CellGridCellKey = [number, number, number];
export const cellGridMaxSnapInset = 1000;
export type CellGridKeepOutClip = 'same' | CellGridClip;
export const cellGridShapes: readonly CellGridShape[] = ['hexagon', 'square', 'circle', 'triangle', 'polygon', 'voronoi', 'sketch'];
export const cellGridClips: readonly CellGridClip[] = ['whole', 'free', 'snap'];
export const cellGridKeepOutClips: readonly CellGridKeepOutClip[] = ['same', ...cellGridClips];
/** The largest Voronoi seed: seeds are unsigned 32-bit integers. */
export const cellGridMaxSeed = 0xffffffff;

/** A new random Voronoi seed. */
export function randomCellGridSeed(): number {
	return Math.floor(Math.random() * (cellGridMaxSeed + 1));
}
export const cellGridMinSides = 3;
export const cellGridMaxSides = 24;

/** Whether the cells of a shape have corners to round. */
export function cellGridHasCorners(shape: CellGridShape): boolean {
	return shape !== 'circle' && shape !== 'sketch';
}

/** The largest circle inside one cell, before its corners are rounded: the most Corner radius.
 * For Voronoi cells, that of the regular grid's hexagons (cell size − web across flats). */
export function cellGridInradius(settings: Pick<CellGridSettings, 'shape' | 'cellSize' | 'sides' | 'web'>): number {
	const { shape, cellSize: s, sides } = settings;
	switch (shape) {
		case 'voronoi': return (s - settings.web) / 2;
		case 'hexagon':
		case 'square':
		case 'circle': return s / 2;
		case 'triangle': return s / (2 * Math.sqrt(3));
		case 'polygon': return s / 2 * Math.cos(Math.PI / sides);
		case 'sketch': return 0;
	}
}

/** Cell Grid settings shared by the saved feature and the timeline step. */
export interface CellGridSettings {
	/** Cut cells out of bodies, or raise them as material standing on the sketch plane. */
	mode: CellGridMode;
	shape: CellGridShape;
	/** The polygon's sides. */
	sides: number;
	/** Fillet radius at the corners of polygonal cells. */
	cornerRadius: number;
	/** Voronoi cells: which random layout, an unsigned 32-bit integer. */
	seed: number;
	/** Voronoi cells: how far sites stray from the regular grid, 0…1. */
	irregularity: number;
	cellSize: number;
	web: number;
	margin: number;
	/** Lattice rotation, degrees. */
	angle: number;
	/** How cells meet the field's outline. */
	clip: CellGridClip;
	/** How cells meet the keep-outs (the profile's holes). */
	keepOutClip: CellGridKeepOutClip;
	/** Snap: rows of solid rim beyond the outermost row of whole cells. */
	snapInset: number;
	/** Cells left out of the grid. */
	suppressedCells: CellGridCellKey[];
	throughAll: boolean;
	depth: number;
	direction: CellGridDirection;
	/** Sketch cells: distance between cells along a row, mm. */
	pitchX: number;
	/** Sketch cells: distance between rows, mm. */
	pitchY: number;
	/** Sketch cells: each row's shift along the row, in Pitch X. */
	stagger: number;
	/** Sketch cells: the cell's own turn about its centroid, degrees. */
	cellAngle: number;
	/** Sketch cells: every other cell turned half a turn. */
	flip: boolean;
}

export const defaultCellGridSettings: CellGridSettings = {
	mode: 'cut', shape: 'hexagon', sides: 8, cornerRadius: 0, seed: 0, irregularity: 0.7, cellSize: 6, web: 1.5, margin: 2, angle: 0,
	clip: 'whole', keepOutClip: 'same', snapInset: 0, suppressedCells: [], throughAll: true, depth: 3, direction: 'along',
	pitchX: 8, pitchY: 8, stagger: 0, cellAngle: 0, flip: false,
};

export type CellGridStep = CellGridSettings & {
	kind: 'cell_grid';
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	profiles: Profile[];
	/** Sketch cells: the cell's profile, in its own sketch's coordinates. */
	cellProfile?: Profile;
	/** Planar body faces taken as fields: outline the field, inner loops keep-outs. Their bodies
	 * are the ones cut or raised on when none is chosen. */
	faces?: FaceKey[];
	/** Bodies to cut or raise cells on; when empty, every body under the grid (cut), or the
	 * body the raised cells touch, else a new body of their own. */
	targets: number[];
	/** Where the lattice's node (0, 0) lies, in the plane's coordinates; the profiles' centroid
	 * when absent. */
	anchor?: [number, number];
};

export interface CellGridPreview {
	count: number;
	openArea: number;
	fieldArea: number;
	/** Closed outlines in world coordinates: the cells', then the suppressed cells'. */
	outlines: Point3[][];
	/** Each outline's cell. */
	outlineCells: CellGridCellKey[];
	/** Whether each outline's cell is suppressed. */
	outlineSuppressed: boolean[];
	/** The lattice's node (0, 0), world coordinates. */
	anchor: Point3;
	large: boolean;
	/** The cells weighted by how hard each is to cut: rounded ones count four. */
	cost: number;
	/** The bodies the grid cuts: those chosen, or every body under it. */
	targets: number[];
}

/** A world point's coordinates in a plane's frame, as a Cell Grid anchor. */
export function cellGridAnchor(plane: SketchPlane, point: Point3): [number, number] {
	const coordinate = (direction: SketchPlane['x_dir']) => direction.reduce((sum, component, i) => sum + component * (point[i] - plane.origin[i]), 0);
	return [coordinate(plane.x_dir), coordinate(plane.y_dir)];
}

export function cellGridSettingsError(settings: CellGridSettings): string | undefined {
	const { cellSize, web, margin, angle, depth, sides, cornerRadius, shape, seed, irregularity } = settings;
	if (![cellSize, web, margin, angle, depth, sides, cornerRadius, seed, irregularity].every(Number.isFinite)) return 'Enter numbers for every Cell Grid value.';
	if (shape === 'sketch') {
		const { pitchX, pitchY, stagger, cellAngle } = settings;
		if (![pitchX, pitchY, stagger, cellAngle].every(Number.isFinite)) return 'Enter numbers for every Cell Grid value.';
		if (pitchX <= 0 || pitchY <= 0) return 'Pitch X and Pitch Y must be greater than zero.';
		if (settings.clip === 'snap' || settings.keepOutClip === 'snap') return 'Snap clipping is not available for sketch cells: choose Whole or Free.';
	}
	if (cellSize <= 0) return 'Cell size must be greater than zero.';
	if (web <= 0) return 'Web must be greater than zero.';
	if (margin < 0) return 'Margin must not be negative.';
	if (shape === 'polygon' && (!Number.isInteger(sides) || sides < cellGridMinSides || sides > cellGridMaxSides)) {
		return `A polygon cell has ${cellGridMinSides} to ${cellGridMaxSides} sides.`;
	}
	if (shape === 'voronoi') {
		if (!Number.isInteger(seed) || seed < 0 || seed > cellGridMaxSeed) return `Seed must be a whole number from 0 to ${cellGridMaxSeed}.`;
		if (irregularity < 0 || irregularity > 1) return 'Irregularity must be between 0 and 1.';
		if (cellSize <= web) return 'Cell size must be larger than the web for Voronoi cells.';
		if (settings.clip === 'snap' || settings.keepOutClip === 'snap') return 'Snap clipping is not available for Voronoi cells: choose Whole or Free.';
	}
	if (!Number.isInteger(settings.snapInset) || settings.snapInset < 0 || settings.snapInset > cellGridMaxSnapInset) {
		return `Snap inset must be a whole number from 0 to ${cellGridMaxSnapInset}.`;
	}
	if (cornerRadius < 0) return 'Corner radius must not be negative.';
	if (cellGridHasCorners(shape) && cornerRadius > 0) {
		const most = cellGridInradius(settings);
		if (cornerRadius >= most) return `Corner radius is too large for the cell: keep it under ${Number(most.toFixed(3))} mm.`;
	}
	if (settings.mode === 'raised' && settings.throughAll) return 'Raised cells need a height: turn off Through all and set Depth.';
	if (!settings.throughAll && depth <= 0) return 'Depth must be greater than zero.';
	return undefined;
}

export type EmbossEffect = 'emboss' | 'deboss';

/** Emboss settings shared by the saved feature and the timeline step. */
export interface EmbossSettings {
	/** Raise the profiles from the face, or sink them into it. */
	effect: EmbossEffect;
	/** Square to the face, mm; below zero it turns the effect round. */
	depth: number;
	/** The profiles' shift on the face along the sketch's X, mm. */
	horizontal: number;
	/** The profiles' shift on the face along the sketch's Y, mm. */
	vertical: number;
	/** The profiles' turn about their middle, degrees. */
	angle: number;
	/** Lay the profiles on the other side of a round face. */
	flip: boolean;
	/** Go on over every face that runs smoothly into the chosen ones. */
	tangentChain: boolean;
}

export const defaultEmbossSettings: EmbossSettings = { effect: 'emboss', depth: 1, horizontal: 0, vertical: 0, angle: 0, flip: false, tangentChain: true };

export function embossSettingsError({ depth, horizontal, vertical, angle }: EmbossSettings): string | undefined {
	if (![depth, horizontal, vertical, angle].every(Number.isFinite)) return 'Enter numbers for every Emboss value.';
	if (depth === 0) return 'Depth must not be zero.';
}

/** Whether the settings add material: a depth below zero turns the effect round. */
export function embossRaises({ effect, depth }: Pick<EmbossSettings, 'effect' | 'depth'>): boolean {
	return (effect === 'emboss') === (depth > 0);
}

export type EmbossStep = EmbossSettings & {
	kind: 'emboss';
	id: number;
	support: FaceKey | null;
	plane?: ProfilePlane;
	profiles: Profile[];
	target: number;
	/** The flat, cylindrical and conical faces of the target the profiles go on. */
	faces: FaceKey[];
	sides?: NamedSide[];
	circularSides?: NamedCircle[];
	curveSides?: NamedCurve[];
};

/** Where an emboss starts and ends, as closed outlines in world coordinates. */
export interface EmbossPreview {
	raised: boolean;
	/** A part of the profiles hangs past the edge of the face. */
	pastEdge: boolean;
	/** On the face. */
	foot: Point3[][];
	/** At the depth, one for each of `foot`, point for point. */
	top: Point3[][];
	/** The faces of the target the profiles lie on. */
	faces: number[];
	/** The middle of the profiles on the face, the ways their shifts lead there, and the way off the face. */
	frame: { origin: Point3; horizontal: Point3; vertical: Point3; normal: Point3 };
}

export interface ExtrusionTargets {
	operation: 'new' | 'join' | 'cut';
	targets: number[];
}

/** Imported solids as native records, one body each: the first is body `id`, the rest its extra bodies. */
export interface StepImportStep {
	kind: 'step_import';
	id: number;
	records: Uint8Array[];
}

export interface StepMaterial {
	name?: string;
	density?: number;
	color?: [number, number, number];
	opacity?: number;
}

export interface ImportedStepBody {
	material?: StepMaterial;
	name: string;
	record: Uint8Array;
}

/**
 * A STEP file's bodies and, for an assembly, its parts (their bodies by index) and the
 * components placing them, each by a column-major 4×4 matrix. `warnings` tell the user what of
 * the file could not be read, if anything.
 */
export interface ImportedStep {
	bodies: ImportedStepBody[];
	warnings?: string[];
	assembly?: { parts: { name: string; bodies: number[] }[]; components: { part: number; matrix: number[] }[] };
}

export type ModelStep =
	| StepImportStep
	| ExtrusionStep
	| SurfaceStep
	| ContourFlangeStep
	| FlangeStep
	| TabSlotStep
	| CrossSlotStep
	| BendStep
	| FlatPatternStep
	| UnfoldStep
	| RefoldStep
	| SheetStep
	| RevolutionStep
	| LoftStep
	| SweepStep
	| PrimitiveStep
	| PipeStep
	| FilletStep
	| ChamferStep
	| PullStep
	| ShellStep
	| HoleStep
	| ThreadStep
	| DraftStep
	| MoveStep
	| ScaleStep
	| MirrorStep
	| RectangularPatternStep
	| CircularPatternStep
	| PathPatternStep
	| RemoveStep
	| CombineStep
	| SplitBodyStep
	| CellGridStep
	| EmbossStep
	| { kind: 'union'; id: number; target: number; source: number };

export interface ModelMesh {
	positions: Float32Array;
	normals: Float32Array;
	indices: Uint32Array;
	faces: Uint32Array;
	edgeOffsets: Uint32Array;
	edgePoints: Float32Array;
}

/**
 * A finer mesh of a body than the one on display, with two principal curvatures at each vertex
 * (1/mm), the larger first. They are positive where the face bulges the way its normal looks.
 */
export interface CurvedMesh extends ModelMesh {
	curvatures: Float32Array;
}

/** The largest value of a measure along a seam, and where it is. */
export interface SeamWorst {
	value: number;
	at: [number, number, number];
}

/** An edge where two faces meet: two bodies and their edges where separate surfaces lie edge to edge. */
export interface Seam {
	bodies: number[];
	edges: number[];
	/** The distance between the faces, mm. */
	gap: SeamWorst;
	/** The angle between their normals, degrees. */
	angle: SeamWorst;
	/** The jump of the curvature across the seam, 1/mm. */
	curvature: SeamWorst;
	/** The part two separate surfaces share. */
	points?: [number, number, number][];
}

export interface SeamReport {
	seams: Seam[];
	/** Edges that could not be compared. */
	unmeasured: number;
}

/** What a body is, by its topology: a closed solid, or a connected sheet of faces. */
export type BodyKind = 'solid' | 'surface';

/** Overrides in the native record's face order. STEP RGB values are in sRGB. */
export interface StepPaint {
	base: Point3;
	paint: { faces: { face: number; color: Point3; opacity: number }[] };
}

export interface BodySummary {
	stepPaint?: StepPaint;
	threads?: ThreadGuide[];
	id: number;
	kind: BodyKind;
	/** Of a body that is a flat pattern: it is not material of the part. */
	flat?: FlatPattern;
	/** Indices of the edges only one face uses: the borders of a surface. A solid has none. */
	openEdges: number[];
	sourceBody?: number;
	seamEdges?: number[];
	faces: ({ key: FaceKey } | null)[];
	faceKeys: (FaceKey | null)[];
	faceAxes: (FaceAxis | null)[];
	roundCenters?: (Point3 | null)[];
	roundSurfaces?: (RoundSurface | null)[];
	faceEdges?: number[][];
	edges: (EdgeKey | null)[];
	straightEdges: ([Point3, Point3] | null)[];
	arcCenters?: (Point3 | null)[];
	/** Normals of the planes of circular edges. */
	arcNormals?: (Point3 | null)[];
}

/** Why an operation checked before it is built could not be: a reference it uses is gone. */
export const UNRESOLVED_REFERENCE = 'The operation could not resolve a unique edge or face.';

/** Why a sketch on a face could not be placed: the model no longer has that one face. */
export const LOST_SKETCH_FACE = 'The face it is on is missing or ambiguous. Double-click it in the timeline to choose a face again.';

/** A fillet or chamfer built without some of its edges, which were not found. */
export interface LostEdges {
	id: number;
	missing: number;
	total: number;
}

export interface DisplayBody extends BodySummary {
	/** Omitted when this body can reuse its existing viewport mesh. */
	mesh?: ModelMesh;
}

export interface BodyPick {
	body: number;
	face?: number;
}

export interface SketchPlane {
	origin: readonly [number, number, number];
	x_dir: readonly [number, number, number];
	y_dir: readonly [number, number, number];
}

export function sketchPoint(plane: SketchPlane, [u, v]: Coordinates): Point3 {
	const { origin: o, x_dir: x, y_dir: y } = plane;
	return [o[0] + u * x[0] + v * y[0], o[1] + u * x[1] + v * y[1], o[2] + u * x[2] + v * y[2]];
}

export interface FaceProjection {
	frame: SketchPlane;
	edges: ProjectedEdge[];
	region?: Profile | null;
}

export interface SketchCurveEntry {
	id: string;
	segments: Segment[];
	points: Coordinates[];
}

export function sketchCurves(drawing: SketchDrawing, projection?: FaceProjection): Map<string, SketchCurveEntry> {
	const curves = new Map<string, SketchCurveEntry>();
	for (const [index, path] of drawing.paths.entries()) {
		if (path.points.length < 2) continue;
		const id = path.id ?? path.lineId ?? `path:${index}`;
		const segments: Segment[] = path.segments?.length
			? path.segments
			: path.points.slice(1).flatMap((point, i): Segment[] => {
				const prev = path.points[i];
				return prev.every(Number.isFinite) && point.every(Number.isFinite)
					&& Math.hypot(point[0] - prev[0], point[1] - prev[1]) > 1e-8
					? [{ type: 'line', a: prev, b: point }]
					: [];
			});
		if (segments.length) curves.set(id, { id, segments, points: path.points });
	}
	for (const edge of projection?.edges ?? []) {
		if (!edge.segments.length || edge.points.length < 2) continue;
		curves.set(`projection:${edge.key}`, { id: `projection:${edge.key}`, segments: edge.segments, points: edge.points });
	}
	return curves;
}

function unit2(x: number, y: number): [number, number] | undefined {
	const len = Math.hypot(x, y);
	return len > 1e-12 ? [x / len, y / len] : undefined;
}

function segmentEnds2D(seg: Segment): { start: Coordinates; startTan: [number, number]; end: Coordinates; endTan: [number, number] } | undefined {
	switch (seg.type) {
		case 'line': {
			const tan = unit2(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]);
			return tan ? { start: seg.a, startTan: tan, end: seg.b, endTan: tan } : undefined;
		}
		case 'arc': {
			const sgn = seg.sweep >= 0 ? 1 : -1;
			const a0 = seg.start, a1 = seg.start + seg.sweep;
			return {
				start: [seg.center[0] + seg.radius * Math.cos(a0), seg.center[1] + seg.radius * Math.sin(a0)],
				startTan: [-Math.sin(a0) * sgn, Math.cos(a0) * sgn],
				end: [seg.center[0] + seg.radius * Math.cos(a1), seg.center[1] + seg.radius * Math.sin(a1)],
				endTan: [-Math.sin(a1) * sgn, Math.cos(a1) * sgn],
			};
		}
		case 'conic': {
			const st = unit2(seg.apex[0] - seg.a[0], seg.apex[1] - seg.a[1]) ?? unit2(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]);
			const et = unit2(seg.b[0] - seg.apex[0], seg.b[1] - seg.apex[1]) ?? unit2(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]);
			return st && et ? { start: seg.a, startTan: st, end: seg.b, endTan: et } : undefined;
		}
		case 'cubic': {
			const st = unit2(seg.p1[0] - seg.p0[0], seg.p1[1] - seg.p0[1])
				?? unit2(seg.p2[0] - seg.p0[0], seg.p2[1] - seg.p0[1])
				?? unit2(seg.p3[0] - seg.p0[0], seg.p3[1] - seg.p0[1]);
			const et = unit2(seg.p3[0] - seg.p2[0], seg.p3[1] - seg.p2[1])
				?? unit2(seg.p3[0] - seg.p1[0], seg.p3[1] - seg.p1[1])
				?? unit2(seg.p3[0] - seg.p0[0], seg.p3[1] - seg.p0[1]);
			return st && et ? { start: seg.p0, startTan: st, end: seg.p3, endTan: et } : undefined;
		}
	}
}

export interface WorldCurveCandidate {
	sketchId: number;
	curveId: string;
	plane: SketchPlane;
	segments: Segment[];
	points3D: Point3[];
	start: Vector3;
	startTan: Vector3;
	end: Vector3;
	endTan: Vector3;
}

export function sketchCurveWorldEndpoints(
	plane: SketchPlane,
	segments: readonly Segment[],
): { start: Vector3; startTan: Vector3; end: Vector3; endTan: Vector3 } | undefined {
	if (!segments.length) return;
	const first = segmentEnds2D(segments[0]);
	const last = segmentEnds2D(segments[segments.length - 1]);
	if (!first || !last) return;
	const x = new Vector3(...plane.x_dir);
	const y = new Vector3(...plane.y_dir);
	const toVec = ([u, v]: [number, number]) => x.clone().multiplyScalar(u).addScaledVector(y, v).normalize();
	return {
		start: new Vector3(...sketchPoint(plane, first.start)),
		startTan: toVec(first.startTan),
		end: new Vector3(...sketchPoint(plane, last.end)),
		endTan: toVec(last.endTan),
	};
}

/** Expand seed sketch curves along smooth G1 tangent-continuous neighbours in 3D space. */
export function expandSketchTangentChain(
	candidates: readonly WorldCurveCandidate[],
	seeds: readonly { sketchId: number; curveId: string }[],
): WorldCurveCandidate[] {
	const POS_TOL_SQ = 1e-3 * 1e-3;
	const TAN_COS = Math.cos(0.02); // ~1.15 degrees
	const keyOf = (s: number, c: string) => `${s}:${c}`;
	const byKey = new Map(candidates.map(item => [keyOf(item.sketchId, item.curveId), item]));
	const visited = new Set<string>();
	const queue: WorldCurveCandidate[] = [];
	const result: WorldCurveCandidate[] = [];
	for (const seed of seeds) {
		const k = keyOf(seed.sketchId, seed.curveId);
		const item = byKey.get(k);
		if (item && !visited.has(k)) {
			visited.add(k);
			queue.push(item);
			result.push(item);
		}
	}
	const matchesEnd = (pt: Vector3, outTan: Vector3, other: WorldCurveCandidate): boolean => {
		if (pt.distanceToSquared(other.start) <= POS_TOL_SQ && outTan.dot(other.startTan) >= TAN_COS) return true;
		if (pt.distanceToSquared(other.end) <= POS_TOL_SQ && outTan.dot(other.endTan) <= -TAN_COS) return true;
		return false;
	};
	while (queue.length) {
		const current = queue.shift()!;
		// Check smooth continuations from both ends of current curve.
		const ends: [Vector3, Vector3][] = [
			[current.end, current.endTan],
			[current.start, current.startTan.clone().negate()],
		];
		for (const [pt, outTan] of ends) {
			for (const other of candidates) {
				const k = keyOf(other.sketchId, other.curveId);
				if (visited.has(k)) continue;
				if (matchesEnd(pt, outTan, other)) {
					visited.add(k);
					queue.push(other);
					result.push(other);
				}
			}
		}
	}
	return result;
}

export function sketchAxisLines(drawing: SketchDrawing, projection?: FaceProjection): Map<string, [Coordinates, Coordinates]> {
	const lines = new Map<string, [Coordinates, Coordinates]>();
	function add(id: string, a: Coordinates, b: Coordinates): void {
		if (a.every(Number.isFinite) && b.every(Number.isFinite) && Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-8) {
			lines.set(id, [a, b]);
		}
	}
	for (const path of drawing.paths) {
		if (path.lineId && path.points.length === 2) add(path.lineId, path.points[0], path.points[1]);
	}
	for (const edge of projection?.edges ?? []) {
		const segment = !edge.approximate && edge.segments.length === 1 ? edge.segments[0] : undefined;
		const line = edge.line ?? (segment?.type === 'line' ? segment : undefined);
		if (line) add(`projection:${edge.key}`, line.a, line.b);
	}
	return lines;
}

export function faceAxisSegment(axis: FaceAxis, length: number, profilePlane?: SketchPlane, boundary?: string): [Point3, Point3] {
	const origin = new Vector3(...axis.origin);
	const direction = new Vector3(...axis.direction);
	if (axis.planar && profilePlane) {
		const profileOrigin = new Vector3(...profilePlane.origin);
		const normal = new Vector3(...profilePlane.x_dir).cross(new Vector3(...profilePlane.y_dir));
		const intersection = normal.clone().cross(direction);
		const across = intersection.clone().cross(normal);
		const scale = across.dot(direction);
		if (scale >= 1e-12) {
			const offset = origin.sub(profileOrigin).dot(direction) / scale;
			origin.copy(profileOrigin).addScaledVector(across, offset);
			direction.copy(intersection).normalize();
		} else {
			const edge = axis.boundary.find(edge => edge.key === boundary);
			if (edge) {
				const project = (point: Point3) => {
					const delta = new Vector3(...point).sub(profileOrigin);
					return delta.addScaledVector(normal, -delta.dot(normal)).add(profileOrigin).toArray();
				};
				return [project(edge.a), project(edge.b)];
			}
		}
	}
	return [origin.clone().addScaledVector(direction, -length).toArray(), origin.addScaledVector(direction, length).toArray()];
}

/** Geometry the kernel projects into a sketch besides the boundary of its face. */
export type SketchReferenceStep = { id: string; construction?: true } & (
	| ({ kind: 'edge' } & EdgePick)
	| ({ kind: 'vertex'; end: boolean } & EdgePick)
	| { kind: 'curve'; plane: SketchPlane; segments: Segment[] }
	| { kind: 'point'; point: Point3 }
	/** A curve that is on the sketch plane already. */
	| { kind: 'local'; segments: Segment[] }
);

/** Where a sketch lies and what it takes from the model: a face, or a fixed plane with references. */
export type ProjectionSupport =
	| (FaceKey & { z_up?: true; references?: SketchReferenceStep[] })
	| { plane: SketchPlane; references: SketchReferenceStep[] };

export interface SketchSupport {
	id: number;
	support: ProjectionSupport;
}

export interface SketchPlacement extends SketchSupport {
	projection: FaceProjection | null;
}

export interface DisplayRegion {
	index: number;
	profile: Profile;
	area: number;
	signature: string;
	boundary?: string;
	/** See {@link Region.text}. */
	text?: string;
}

export interface DisplaySketch {
	id: number;
	plane: SketchPlane;
	drawing: SketchDrawing;
	projectionError?: string;
	regions?: readonly DisplayRegion[];
	projection?: FaceProjection;
	constructionEdges: readonly string[];
}

export type PointSource = (BodyPointReference & {
	/** Also give the snap's frame, as joints and Align see it. */
	snapFrame?: true;
})
	| ({ kind: 'edge' } & EdgePick)
	| { kind: 'faceAxis'; face: FaceKey; boundary?: string }
	| { kind: 'face'; face: FaceKey; includeCenter?: boolean };
export type PointSourceResult = {
	axis?: [Point3, Point3];
	/** An edge as a curve, when it is not straight. */
	curve?: import('./pathCurve').PathCurve;
	round?: RoundSurface;
	sample?: Pick<SurfacePoint, 'point' | 'normal'>;
	frame?: SketchPlane;
	/** The snap's frame, when a body point source asked for it. */
	snap?: Frame;
};
export type ExportFormat = 'step' | 'stl' | '3mf';

/** Two bodies to check, by their index in the request's records, each placed by a column-major 4×4 matrix. */
export interface InterferencePair {
	a: number;
	b: number;
	poseA: number[];
	poseB: number[];
}

/** No shared material (null), the shared volume in mm³ and its mesh in assembly coordinates, or why the check failed. */
export type InterferenceResult = { volume: number; mesh?: ModelMesh } | { failure: string } | null;

export type AssemblyExportFormat = 'step' | 'stl' | '3mf' | '3mf-print';

/**
 * An assembly to export: each body record once, the parts that use them, and the components
 * that place the parts, each by a column-major 4×4 matrix. One part without components is exported as itself.
 */
export interface AssemblyExportSpec {
	name: string;
	records: Uint8Array[];
	parts: { name: string; bodies: { record: number; name: string; color?: [number, number, number, number] }[] }[];
	components: { part: number; name: string; pose: number[] }[];
}

/** How much there is of a body: a solid's volume in mm³, or a surface's area in mm². */
export type BodySize = { volume: number; area?: undefined } | { area: number; volume?: undefined };

export interface ExportedModel {
	contents: string | ArrayBuffer;
	/** How many surfaces an STL or 3MF file leaves out: it holds solids only. */
	surfaces?: number;
}

/** Why there is no STL or 3MF file of these bodies. */
export const NO_SOLIDS_TO_EXPORT = 'There are no solids to export. STL and 3MF hold solids only; export STEP to keep surfaces.';

/** What to tell of a file that has started downloading. */
export function exportStatus(format: string, surfaces = 0): string {
	const started = `${format.toUpperCase()} download started.`;
	if (!surfaces) return started;
	return `${started} ${surfaces === 1 ? '1 surface was' : `${surfaces} surfaces were`} left out: ${format.toUpperCase()} holds solids only.`;
}

export type ModelRequest =
	/** `flat` reads an assembly's bodies placed in its world frame, as one part's. */
	| { type: 'import-step'; request: number; contents: string; flat?: boolean }
	| { type: 'measure'; request: number; revision: number; picks: MeasurePick[] }
	| { type: 'curved-mesh'; request: number; revision: number; body: number }
	| { type: 'seams'; request: number; revision: number; bodies: number[] }
	| { type: 'assembly-measure'; request: number; records: Uint8Array[]; placements: MeasurePlacement[]; picks: PlacedMeasurePick[] }
	| { type: 'body-records'; request: number; revision: number; bodies: number[] }
	| { type: 'build-part'; request: number; steps: ModelStep[] }
	| { type: 'interference'; request: number; records: Uint8Array[]; pairs: InterferencePair[] }
	| { type: 'cancel-interference'; request: number }
	| { type: 'body-sizes'; request: number; records: Uint8Array[] }
	| { type: 'assembly-export'; request: number; format: AssemblyExportFormat; spec: AssemblyExportSpec }
	| { type: 'point-source'; request: number; source: PointSource; steps: ModelStep[] }
	/** The step has nothing chosen yet. */
	| { type: 'sheet-pieces'; request: number; step: SheetPieceStep; steps: ModelStep[] }
	/** What a Tab & Slot after these steps would make, such as to find its walls. */
	| { type: 'tab-slot-made'; request: number; step: TabSlotStep; steps: ModelStep[] }
	/** As `seams`, of the model that the steps make. */
	| { type: 'step-seams'; request: number; bodies: number[]; steps: ModelStep[] }
	| { type: 'projection'; request: number; support: ProjectionSupport; steps: ModelStep[] }
	| { type: 'body-ids'; request: number; steps: ModelStep[]; validate?: number }
	| { type: 'extrusion-targets'; request: number; steps: ModelStep[]; step: ExtrusionStep }
	| { type: 'rebuild'; revision: number; baseRevision?: number; steps: ModelStep[]; drafts: SketchSupport[]; incomplete?: string }
	| { type: 'combine-preview'; request: number; steps: ModelStep[]; step: CombineStep }
	| { type: 'split-body-preview'; request: number; steps: ModelStep[]; step: SplitBodyStep }
	| { type: 'sheet-preview'; request: number; steps: ModelStep[]; step: SheetStep }
	| { type: 'flange-preview'; request: number; steps: ModelStep[]; step: FlangeStep }
	| { type: 'tab-slot-preview'; request: number; steps: ModelStep[]; step: TabSlotStep }
	| { type: 'cross-slot-preview'; request: number; steps: ModelStep[]; step: CrossSlotStep }
	| { type: 'bend-preview'; request: number; steps: ModelStep[]; step: BendStep }
	| { type: 'flat-pattern-preview'; request: number; steps: ModelStep[]; step: FlatPatternStep }
	| { type: 'unfold-preview'; request: number; steps: ModelStep[]; step: UnfoldStep | RefoldStep }
	| { type: 'hole-preview'; request: number; steps: ModelStep[]; step: HoleStep }
	| { type: 'cell-grid-preview'; request: number; steps: ModelStep[]; step: CellGridStep }
	| { type: 'emboss-preview'; request: number; steps: ModelStep[]; step: EmbossStep }
	| { type: 'thread-face'; request: number; steps: ModelStep[]; pick: FacePick }
	| { type: 'thread-preview'; request: number; steps: ModelStep[]; step: ThreadStep }
	| { type: 'mirror-preview'; request: number; steps: ModelStep[]; step: MirrorStep }
	| { type: 'pattern-preview'; request: number; steps: ModelStep[]; step: RectangularPatternStep }
	| { type: 'circular-pattern-preview'; request: number; steps: ModelStep[]; step: CircularPatternStep }
	| { type: 'path-pattern-preview'; request: number; steps: ModelStep[]; step: PathPatternStep }
	| { type: 'sample-path'; request: number; steps: ModelStep[]; path: SweepPathStep[]; chainSelection: boolean; anchor?: Point3 }
	| { type: 'fillet-preview'; request: number; steps: ModelStep[]; step: FilletStep }
	| { type: 'chamfer-preview'; request: number; steps: ModelStep[]; step: ChamferStep }
	| { type: 'chamfer-frame'; request: number; steps: ModelStep[]; edges: EdgePick[]; tangentChain: boolean }
	| { type: 'pull-preview'; request: number; steps: ModelStep[]; step: PullStep }
	| { type: 'move-preview'; request: number; steps: ModelStep[]; step: MoveStep }
	| { type: 'shell-preview'; request: number; steps: ModelStep[]; step: ShellStep }
	| { type: 'draft-preview'; request: number; steps: ModelStep[]; step: DraftStep }
	| { type: 'pull-frame'; request: number; steps: ModelStep[]; faces: FacePick[] }
	| { type: 'revolve-preview'; request: number; steps: ModelStep[]; step: RevolutionStep }
	| { type: 'loft-preview'; request: number; steps: ModelStep[]; step: LoftStep }
	| { type: 'sweep-preview'; request: number; steps: ModelStep[]; step: SweepStep }
	| { type: 'surface-preview'; request: number; steps: ModelStep[]; step: CurveStep }
	| { type: 'primitive-preview'; request: number; steps: ModelStep[]; step: PrimitiveStep | PipeStep }
	| { type: 'edge-chain'; request: number; steps: ModelStep[]; edges: EdgePick[] }
	/** `only` writes one body alone: a flat pattern is in a file only then. */
	| { type: 'export'; revision: number; format: ExportFormat; names?: Record<number, string>; only?: number }
	| { type: 'clear' };

export interface EdgeToolPreviewBody {
	id: number;
	mesh: ModelMesh;
	featureEdges: number[];
	/** The open edges of a surface, absent for a solid. */
	openEdges?: number[];
}

export type ModelResult =
	| { type: 'import-step'; request: number; imported: ImportedStep }
	| { type: 'import-step-error'; request: number; message: string }
	/** How far reading a STEP file has come, in percent; sent each time it rises. */
	| { type: 'import-step-progress'; request: number; percent: number }
	/** How many operations are built for a question about the model on the way, each body of an import as one. */
	| { type: 'query-progress'; request: number; built: number }
	| { type: 'measure'; request: number; report: MeasureReport }
	| { type: 'measure-error'; request: number; message: string }
	| { type: 'curved-mesh'; request: number; mesh: CurvedMesh }
	| { type: 'seams'; request: number; report: SeamReport }
	| { type: 'analysis-error'; request: number; message: string }
	| { type: 'body-records'; request: number; records: Uint8Array[] }
	| { type: 'body-records-error'; request: number; message: string }
	/** As `build-progress`, for a part built apart from the active one. */
	| { type: 'part-progress'; request: number; stage: BuildStage; done: number; total: number }
	| { type: 'part-built'; request: number; bodies: DisplayBody[]; records: (Uint8Array | null)[]; blockedFillets: number[]; lostEdges: LostEdges[]; tabSlots: [number, TabSlotMade][]; crossSlots: [number, CrossSlotMade][]; failure?: string }
	| { type: 'interference-progress'; request: number; done: number }
	| { type: 'interference'; request: number; results: InterferenceResult[] }
	| { type: 'interference-error'; request: number; message: string }
	| { type: 'body-sizes'; request: number; sizes: (BodySize | null)[] }
	| { type: 'assembly-exported'; request: number; exported?: ExportedModel; failure?: string }
	| { type: 'build-part-error'; request: number; message: string }
	| { type: 'point-source'; request: number; result: PointSourceResult }
	| { type: 'point-source-error'; request: number; message: string }
	| { type: 'sheet-pieces'; request: number; pieces: SheetPiece[] }
	| { type: 'sheet-pieces-error'; request: number; message: string }
	| { type: 'tab-slot-made'; request: number; made: TabSlotMade }
	| { type: 'tab-slot-made-error'; request: number; message: string }
	| { type: 'projection'; request: number; projection: FaceProjection }
	| { type: 'projection-error'; request: number; message: string }
	| { type: 'body-ids'; request: number; bodies: number[] }
	| { type: 'body-ids-error'; request: number; message: string }
	| { type: 'extrusion-targets'; request: number; result?: ExtrusionTargets }
	| { type: 'combine-preview'; request: number; meshes?: ModelMesh[]; failure?: string }
	| { type: 'split-body-preview'; request: number; bodies?: SplitBodyPreviewBody[]; failure?: string }
	/** The pieces are those of a Trim and the cells those of a Boundary Fill, one for each body. */
	| { type: 'sheet-preview'; request: number; bodies?: SplitBodyPreviewBody[]; pieces?: TrimPiece[]; cells?: FillCell[]; failure?: string }
	| { type: 'flange-preview'; request: number; bodies?: EdgeToolPreviewBody[]; frame?: FlangeFrame; failure?: string }
	| { type: 'cross-slot-preview'; request: number; bodies?: EdgeToolPreviewBody[]; made?: CrossSlotMade; failure?: string }
	| { type: 'tab-slot-preview'; request: number; bodies?: EdgeToolPreviewBody[]; made?: TabSlotMade; failure?: string }
	| { type: 'bend-preview'; request: number; body?: EdgeToolPreviewBody; frame?: FlangeFrame; failure?: string }
	/** `faces` are those of the sheet that a failure is about. */
	| { type: 'flat-pattern-preview'; request: number; mesh?: ModelMesh; flat?: FlatPattern; failure?: string; faces?: number[] }
	/** `faces` of the sheet stand in the way. */
	| { type: 'unfold-preview'; request: number; body?: EdgeToolPreviewBody; failure?: string; faces?: number[] }
	| { type: 'hole-preview'; request: number; mesh?: ModelMesh; failure?: string }
	| { type: 'cell-grid-preview'; request: number; preview?: CellGridPreview; failure?: string }
	| { type: 'emboss-preview'; request: number; preview?: EmbossPreview; failure?: string }
	| { type: 'thread-face'; request: number; face?: ThreadFaceInfo; failure?: string }
	| { type: 'thread-preview'; request: number; guides?: LocatedThreadGuide[]; bodies?: MirrorPreviewBody[]; failure?: string }
	| { type: 'mirror-preview'; request: number; bodies?: MirrorPreviewBody[]; failure?: string }
	| { type: 'pattern-preview'; request: number; bodies?: MirrorPreviewBody[]; failure?: string }
	| { type: 'circular-pattern-preview'; request: number; bodies?: MirrorPreviewBody[]; failure?: string }
	| { type: 'path-pattern-preview'; request: number; bodies?: MirrorPreviewBody[]; failure?: string }
	| { type: 'sample-path'; request: number; path?: SampledPath; failure?: string }
	| { type: 'fillet-preview'; request: number; bodies?: EdgeToolPreviewBody[]; chain?: { body: number; indices: number[] }[]; failure?: string }
	| { type: 'chamfer-preview'; request: number; bodies?: EdgeToolPreviewBody[]; chain?: { body: number; indices: number[] }[]; failure?: string }
	| { type: 'chamfer-frame'; request: number; frame?: ChamferFrame | null; failure?: string }
	| { type: 'pull-preview'; request: number; bodies?: PullPreviewBody[]; failure?: string }
	| { type: 'move-preview'; request: number; bodies?: PullPreviewBody[]; failure?: string }
	| { type: 'shell-preview'; request: number; body?: ShellPreviewBody; failure?: string }
	| { type: 'draft-preview'; request: number; preview?: DraftPreview; failure?: string }
	| { type: 'pull-frame'; request: number; frame?: PullFrame | null; failure?: string }
	| { type: 'revolve-preview'; request: number; mesh?: ModelMesh; failure?: string }
	| { type: 'loft-preview'; request: number; mesh?: ModelMesh; failure?: string }
	| { type: 'sweep-preview'; request: number; mesh?: ModelMesh; failure?: string }
	| { type: 'surface-preview'; request: number; mesh?: ModelMesh; failure?: string }
	| { type: 'primitive-preview'; request: number; mesh?: ModelMesh; failure?: string }
	| { type: 'edge-chain'; request: number; chain?: { body: number; indices: number[] }[]; failure?: string }
	| { type: 'mesh'; revision: number; bodies: DisplayBody[]; placements: SketchPlacement[]; blockedFillets: number[]; lostEdges: LostEdges[]; /** What each Tab & Slot made, by id. */ tabSlots: [number, TabSlotMade][]; /** And each Cross Slots. */ crossSlots: [number, CrossSlotMade][]; failure?: string }
	/** How far a rebuild has come: with its operations, each body of an import as one, and then with the meshes. */
	| { type: 'build-progress'; revision: number; stage: BuildStage; done: number; total: number }
	| ({ type: 'exported'; revision: number; format: ExportFormat } & ExportedModel)
	| { type: 'error'; revision: number; operation: 'rebuild' | 'export'; message: string };
