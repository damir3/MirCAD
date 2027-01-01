import { beltProfiles } from './beltCatalog';
import { coilSections, coilTypes, flangeEnds, gearError, gearHands, gearTypes, primitiveNames, validPipe, validShape, type PrimitiveShape } from './primitives';
import type { CellGridCellKey, CellGridSettings, CellGridShape, CopyNames, EmbossSettings, CircularAxis, CircularDistribution, CircularPatternStep, DatumAxis, MirrorPlane, MirrorStep, PathOrientation, PathPatternStep, PathStartType, PatternAxis, PatternDirection, PatternObject, PipeStep, PrimitiveStep, RectangularPatternStep, ScaleStep, ScaleType, SketchPlane } from './modelProtocol';
import { cellGridSettingsError, cellGridShapes, defaultCellGridSettings, defaultEmbossSettings, embossSettingsError, validCircularQuantity, validCircularTotalAngle, validPathPatternQuantity, validPathPatternSpacing, validPathStartDistance, validPathStartFraction, validPatternQuantity, validPatternSpacing } from './modelProtocol';
import { constructionDependents, constructionModes, constructionReferences, pointReferenceInputs, readConstruction, readPointReference, type ConstructionItem, type PointAnchor, type PointReference } from './construction';
import { alignSnapReferences, readAlignment, readAlignSide, type AlignSide, type Alignment } from './align';
import { holeCenterReferences, isHoleCenter, readHoleSettings, type HolePlacement, type HoleSettings } from './holeParameters';
import { readThreadSettings, threadError, type ThreadSettings } from './threadParameters';
import type { BodySummary, BoundaryFillStep, CellPick, ExtendStep, FillStepTool, OffsetSurfaceStep, RegionPick, ReverseNormalStep, SheetStep, StepImportStep, StitchStep, ThickenStep, ThreadReference, TrimStep, UnstitchStep, UntrimStep } from './modelProtocol';
import { defaultStitchTolerance, isSheetKind, validExtendDistance, validOffsetDistance, validStitchTolerance, validThickness } from './modelProtocol';
import { readSections, type SectionItem } from './section';
import { profileCentroid2D } from './extrudeGizmo';
import { isMaterialId, type DocumentMaterial } from './materials';
import { isMeshInput } from './meshInputs';
import { readMeshReferences, type MeshReference } from './meshReference';
import { readItemGroups, type ItemGroup } from './itemGroups';
import { maxNestParts, nestTurns, type NestSheet, type NestTurns } from './nesting';
import type { Toolset } from './mircadDocument';
import { copySources } from './bodySources';
import { defaultSheetRule, followsSheetRule, isSheetMetalFeature, maxSheetSize, readFromRule, readReliefFromRule, readSheetRule, validFlangeAngle, validFlangeOffset, validHemAngle, validKFactor, validProtrusion, validSheetSize, type FromRule, type Relief, type SheetCorner, type SheetRule } from './sheetRule';
import { bodyOwner, globalAxisDirection, splitBodyId, defaultShellThickness, hasMoveMotion, maxShellThickness, resolvedScaleFactors, validScaleFactor, validScaleFactors, validShellThickness, validDraftAngle, validMoveVector, type DraftNeutralPlane, type DraftStep, type MoveObject, type MoveStep, type MoveType, type ShellStep, defaultBodyName, readBodyId, sameEdgePick, sameFacePick, sketchAxisLines, splitBodyOwner, validChamferParameters, validFilletParameters, validPullDistance, type ChamferCornerType, type ChamferParameters, type ChamferStep, type CombineStep, type ProfilePlane, type Point3, type EdgeKey, type EdgePick, type FaceKey, type FacePick, type FilletCornerType, type FilletParameters, type FilletStep, type FaceProjection, type GlobalAxis, type ModelStep, type Operation, type PullStep, type RevolveAxis, type RevolveOperation, type SweepOrientation } from './modelProtocol';
import type { Coordinates, PointLink, Region, SketchState } from './sketchProtocol';
import { featureInputIds } from './featureParameters';
import { mergeParameters, readExpressions, readParameters, type Expressions, type ProjectParameter } from './parameters';
import { defaultHemAngle, defaultSlotRelief, defaultTabCorners, isFingerEnds, isFlangePosition, isHemType, isSlotReliefShape, isTabCornerShape, isTabLayout, isTabSlotMake, isTopologySignature, readEdgeMiddle, readFacePlace, sameRemovePick, validExtrudeDistances, validTabCount, type ExtrusionExtents, type BendStep, type ContourFlangeStep, type CurveStep, type FlangeStep, type TabJoint, type CrossSlotStep, type TabSlotStep, type FlatPatternStep, type HemType, type PatchContinuity, type PatchSideSettings, type RemovePick, type RemoveStep, type RuledStep, type SurfaceExtrusionStep, type SurfaceStep, type SurfaceSweepStep, validPatchWeight, validRuled, validSweepScale, validSweepTwist, type RefoldStep, type UnfoldStep } from './modelProtocol';
import type { ModelCameraState } from './camera';

export interface RegionRef {
	signature: string;
	area: number;
	boundary?: string;
	/** The curves around the region and the way each runs (see {@link Region.orientedBoundary}). */
	orientedBoundary?: string;
	center?: Coordinates;
	index?: number;
	/** Every region of this sketch text (see {@link Region.text}), however many there are now. */
	text?: string;
}

/** How a feature refers to `region`, the `index`-th region of its sketch. */
export function regionReference(region: Region, index: number): RegionRef {
	if (region.text) return { signature: region.signature, area: 0, text: region.text };
	return {
		signature: region.signature,
		area: region.area,
		...(region.boundary ? { boundary: region.boundary } : {}),
		...(region.orientedBoundary ? { orientedBoundary: region.orientedBoundary } : {}),
		center: profileCentroid2D(region.profile),
		index,
	};
}

/**
 * Points `ref` at `region`, as the sketch now has it, so the next edit of the sketch is matched
 * against what the profile is now rather than what it was when it was chosen.
 */
export function reanchorRegion(ref: RegionRef, state: SketchState, region: Region): void {
	const index = state.regions.indexOf(region);
	if (index < 0 || region.text) return;
	const fresh = regionReference(region, index);
	delete ref.boundary;
	delete ref.orientedBoundary;
	Object.assign(ref, fresh);
}

export interface SketchFeature {
	id: number;
	name: string;
	support: (FaceKey & { z_up?: true }) | null;
	plane?: ProfilePlane;
	snapshot: unknown;
	links: PointLink[];
	constructionEdges: string[];
	/** Set on a sketch that Nest made: what it shows, to be laid out again when the part changes. */
	nest?: Nest;
}

/** Flat patterns laid out on a sheet. */
export interface Nest extends NestSheet {
	/** The Flat Pattern operations, and how many of each to lay out. */
	parts: { pattern: number; quantity: number }[];
	/** The patterns as they were when they were laid out (see `nestStamp`). */
	made: string;
}

/** Forgets the flat patterns that the part no longer has. A nest without any is a plain sketch. */
export function pruneNests({ sketches, features }: Pick<Project, 'sketches' | 'features'>): void {
	for (const sketch of sketches) {
		if (!sketch.nest) continue;
		sketch.nest.parts = sketch.nest.parts.filter(({ pattern }) => features.some(({ id, kind }) => id === pattern && kind === 'flat_pattern'));
		if (!sketch.nest.parts.length) delete sketch.nest;
	}
}

export type ProfileSourceRef =
	| { kind: 'sketch'; sketch: number; region: RegionRef | null }
	| { kind: 'face'; face: FaceKey };

export interface ExtrusionFeature extends ExtrusionExtents {
	kind: 'extrusion';
	id: number;
	name?: string;
	suppressed?: boolean;
	sketch: number | null;
	face?: FaceKey | null;
	sources?: ProfileSourceRef[];
	operation: Operation;
	target: number | null;
	reverse: boolean;
	region: RegionRef | null;
	/** Set on a Base Flange, which makes a plate of a sheet: whether its depth is the thickness of the part's rule or its own. */
	sheet?: 'rule' | 'own';
}

/** Curves of a sketch extruded into a surface: a body of its own, with no volume. */
export interface SurfaceExtrusionFeature extends Omit<SurfaceExtrusionStep, 'support' | 'plane' | 'curves'> {
	name?: string;
	suppressed?: boolean;
	sketch: number;
	/** The curves by their names in the sketch (see `sketchCurves`), joined end to end in one chain. */
	curves: string[];
}

/** A curve of a surface that lies in no sketch: a body edge, or a spline of the construction. */
export type SpatialCurveRef = Exclude<SweepPathRef, { kind: 'sketch' }>;

/** The profile of a Revolve or a Sweep surface: curves of a sketch, or body edges and splines in space. */
export interface SurfaceProfile {
	/** null when the profile is in space. */
	sketch: number | null;
	/** As those of `SurfaceExtrusionFeature`; none with `profile`. */
	curves: string[];
	/** Edges and splines that join end to end in one chain, in place of the curves of a sketch. */
	profile?: SpatialCurveRef[];
}

/** Curves turned about an axis into a surface. The parameters are those of Revolve. */
export interface SurfaceRevolutionFeature extends SurfaceProfile {
	kind: 'surface_revolution';
	id: number;
	name?: string;
	suppressed?: boolean;
	axis: AxisRef;
	extent: ExtentType;
	direction: RevolveDirection;
	angle: number;
	angle2: number;
}

/** A surface that closes a loop of sketch curves, edges and spatial splines. */
export interface PatchFeature {
	kind: 'patch';
	id: number;
	name?: string;
	suppressed?: boolean;
	boundary: PatchSide[];
}

export type PatchSide = SweepPathRef & PatchSideSettings;

/** Strips of straight lines from edges, sketch curves and spatial splines. */
export interface RuledFeature extends Omit<RuledStep, 'edges' | 'axis'> {
	name?: string;
	suppressed?: boolean;
	edges: SweepPathRef[];
	/** What `direction` goes along: a sketch line, the normal of a flat face or the axis of a round one. */
	axis?: AxisRef;
}

/** A surface through profiles, one after another. Each chains sketch curves, edges and spatial splines. */
export interface SurfaceLoftFeature {
	kind: 'surface_loft';
	id: number;
	name?: string;
	suppressed?: boolean;
	profiles: SweepPathRef[][];
	rails?: SweepPathRef[];
}

/** Curves swept along a path into a surface. The parameters are those of Sweep. */
export interface SurfaceSweepFeature extends Omit<SurfaceSweepStep, 'support' | 'plane' | 'curves' | 'profile' | 'path'>, SurfaceProfile {
	name?: string;
	suppressed?: boolean;
	path: SweepPathRef[];
}

/** A sheet bent along curves of a sketch. */
export interface ContourFlangeFeature extends Omit<ContourFlangeStep, 'support' | 'plane' | 'curves' | 'thickness' | 'radius'> {
	name?: string;
	suppressed?: boolean;
	sketch: number;
	/** As those of `SurfaceExtrusionFeature`. */
	curves: string[];
	thickness: FromRule;
	radius: FromRule;
}

/** Walls bent up from edges of a sheet. */
export interface FlangeFeature extends Omit<FlangeStep, 'radius' | 'gap' | 'corner' | 'cornerRelief' | 'bendRelief'> {
	name?: string;
	suppressed?: boolean;
	radius: FromRule;
	gap: FromRule;
	corner: SheetCorner | null;
	cornerRelief: Relief | null;
	bendRelief: Relief | null;
}

/** Edges of a sheet folded over it. */
export interface HemFeature extends Pick<FlangeStep, 'id' | 'edges' | 'length' | 'position' | 'flip' | 'offsets'> {
	kind: 'hem';
	type: HemType;
	/** How far round a rolled one goes. The others keep it for when they are made one. */
	angle: number;
	name?: string;
	suppressed?: boolean;
	radius: FromRule;
	gap: FromRule;
}

/** Tabs on edges of sheets and slots for them in the walls they go through, which are found once and then kept. */
export interface TabSlotFeature extends Omit<TabSlotStep, 'joints' | 'clearance'> {
	name?: string;
	suppressed?: boolean;
	joints: TabJoint[];
	clearance: FromRule;
}

/** A Tab & Slot before its walls are known. */
export interface TabSlotDraft extends Omit<TabSlotFeature, 'joints'> {
	joints: TabSlotStep['joints'];
}

/** Whether the corners of its tabs, or the cutter for its slots, count in a Tab & Slot. */
export const cutsTabCorners = ({ make, tabCorners }: Pick<TabSlotFeature, 'make' | 'tabCorners'>): boolean => make !== 'slots' && tabCorners.shape !== 'none';
export const relievesSlots = ({ make, slotRelief }: Pick<TabSlotFeature, 'make' | 'slotRelief'>): boolean => make !== 'tabs' && slotRelief.shape !== 'none';

/** The bodies that a Tab & Slot changes. It needs those of both its edges and its walls. */
export function tabSlotBodies({ joints, make }: Pick<TabSlotFeature, 'joints' | 'make'>): number[] {
	return [...new Set(joints.flatMap(({ edge, wall }) => [...make === 'slots' ? [] : [edge.body], ...make === 'tabs' ? [] : [wall.body]]))];
}

/** Sheets that cross and go into slots of each other. */
export interface CrossSlotFeature extends Omit<CrossSlotStep, 'clearance'> {
	name?: string;
	suppressed?: boolean;
	clearance: FromRule;
}

/** A sheet bent along a sketch line on it. */
export interface BendFeature extends Omit<BendStep, 'body' | 'support' | 'plane' | 'curves' | 'radius' | 'kFactor'> {
	name?: string;
	suppressed?: boolean;
	body: number;
	sketch: number;
	/** As those of `SurfaceExtrusionFeature`. */
	curve: string;
	radius: FromRule;
	kFactor: FromRule;
}

/** A sheet laid flat beside the model. Its body is not material of the part. */
export interface FlatPatternFeature extends Omit<FlatPatternStep, 'kFactor'> {
	name?: string;
	suppressed?: boolean;
	kFactor: FromRule;
}

/** Bends of a sheet laid flat where it is, to be cut across. */
export interface UnfoldFeature extends Omit<UnfoldStep, 'kFactor'> {
	name?: string;
	suppressed?: boolean;
	kFactor: FromRule;
}

/** A sheet bent back as it was before an Unfold. */
export interface RefoldFeature extends RefoldStep {
	name?: string;
	suppressed?: boolean;
	/** The body that the Unfold is of. */
	body: number;
}

/** An operation that makes a body from curves alone. */
export type CurveFeature = SurfaceFeature | ContourFlangeFeature;

export type SurfaceFeature = SurfaceExtrusionFeature | SurfaceRevolutionFeature | PatchFeature | RuledFeature | SurfaceLoftFeature | SurfaceSweepFeature;

const surfaceKinds: ReadonlySet<string> = new Set<SurfaceFeature['kind']>(['surface_extrusion', 'surface_revolution', 'patch', 'ruled', 'surface_loft', 'surface_sweep']);

/** The settings of a side as they are stored: only those that differ from a side that is just touched. */
export function patchSideSettings(continuity: PatchContinuity, weight: number): PatchSideSettings {
	return continuity === 'g0' ? {} : { continuity, ...(weight === 1 ? {} : { weight }) };
}

/** Whether an operation makes a surface of its own from curves. */
export function isSurfaceFeature(feature: Feature): feature is SurfaceFeature;
export function isSurfaceFeature(feature: Feature | ModelStep): feature is SurfaceFeature | SurfaceStep;
export function isSurfaceFeature(feature: Feature | ModelStep): boolean {
	return surfaceKinds.has(feature.kind);
}

/** Whether an operation makes a body from curves alone: a surface, or a sheet bent along them. */
export function isCurveFeature(feature: Feature): feature is CurveFeature;
export function isCurveFeature(feature: Feature | ModelStep): feature is CurveFeature | CurveStep;
export function isCurveFeature(feature: Feature | ModelStep): boolean {
	return feature.kind === 'contour_flange' || isSurfaceFeature(feature);
}

export type StitchFeature = StitchStep & { name?: string; suppressed?: boolean };
export type UnstitchFeature = UnstitchStep & { name?: string; suppressed?: boolean };
export type ReverseNormalFeature = ReverseNormalStep & { name?: string; suppressed?: boolean };
export type ThickenFeature = ThickenStep & { name?: string; suppressed?: boolean };
export type TrimFeature = Omit<TrimStep, 'tool'> & { tool: SplitBodyFeatureTool; name?: string; suppressed?: boolean };
export type ExtendFeature = ExtendStep & { name?: string; suppressed?: boolean };
export type UntrimFeature = UntrimStep & { name?: string; suppressed?: boolean };
export type OffsetSurfaceFeature = OffsetSurfaceStep & { name?: string; suppressed?: boolean };
export type FillFeatureTool = FillStepTool | { kind: 'construction'; id: number; plane?: SketchPlane; name?: string };
export type BoundaryFillFeature = Omit<BoundaryFillStep, 'tools'> & { tools: FillFeatureTool[]; name?: string; suppressed?: boolean };
/** Operations on surfaces that are already there. */
export type SheetFeature = StitchFeature | UnstitchFeature | ReverseNormalFeature | ThickenFeature
	| TrimFeature | ExtendFeature | UntrimFeature | OffsetSurfaceFeature | BoundaryFillFeature;

export function isSheetFeature(feature: Feature): feature is SheetFeature;
export function isSheetFeature(feature: Feature | ModelStep): feature is SheetFeature | SheetStep;
export function isSheetFeature(feature: Feature | ModelStep): boolean {
	return isSheetKind(feature.kind);
}

/** The faces chosen of bodies, next to the bodies chosen whole. */
export function sheetFaces(feature: SheetFeature | SheetStep): readonly FacePick[] {
	return 'faces' in feature ? feature.faces : [];
}

/** The edges chosen of bodies. */
export function sheetEdges(feature: SheetFeature | SheetStep): readonly EdgePick[] {
	return 'edges' in feature ? feature.edges : [];
}

/** The bodies chosen whole. */
export function sheetBodies(feature: SheetFeature | SheetStep): readonly number[] {
	if (feature.kind === 'boundary_fill') return fillBodies(feature.tools);
	return feature.kind === 'trim' ? [feature.target] : 'bodies' in feature ? feature.bodies : [];
}

/** The bodies chosen, whole or by some of their faces or edges. A tool that trims them is not one. */
export function sheetSources(feature: SheetFeature | SheetStep): number[] {
	return [...new Set([...sheetBodies(feature), ...[...sheetFaces(feature), ...sheetEdges(feature)].map(pick => pick.body)])];
}

/** The bodies among the tools of a Boundary Fill. */
export function fillBodies(tools: readonly FillFeatureTool[]): number[] {
	return tools.flatMap(tool => tool.kind === 'body' ? [tool.body] : []);
}

/** The bodies that lie in the faces of what Thicken or Boundary Fill made of them. */
export function coveredBodies(step: ModelStep): number[] {
	if (step.kind === 'thicken') return step.bodies;
	return step.kind === 'boundary_fill' && !step.removeTools ? fillBodies(step.tools) : [];
}

/** The built bodies without flat patterns, which only show how to cut the part out of a sheet. */
export function withoutFlatPatterns<T extends Pick<BodySummary, 'flat'>>(bodies: readonly T[]): T[] {
	return bodies.filter(({ flat }) => !flat);
}

/** Whether a body is a flat pattern: these take the id of their operation. */
export function isFlatPatternBody(project: Pick<Project, 'features'>, id: number): boolean {
	return project.features.some(feature => feature.kind === 'flat_pattern' && feature.id === id);
}

/** The sheets that the operations before `end` leave unfolded, each as its last Unfold did. */
export function openUnfolds(project: Pick<Project, 'features'>, end = project.features.length): UnfoldFeature[] {
	const open: UnfoldFeature[] = [];
	for (const feature of project.features.slice(0, end)) {
		if (feature.suppressed) continue;
		if (feature.kind === 'unfold') open.push(feature);
		else if (feature.kind === 'refold') {
			const index = open.findIndex(({ id }) => id === feature.unfold);
			if (index >= 0) open.splice(index, 1);
		}
	}
	return open.filter((unfold, index) => !open.slice(index + 1).some(later => later.face.body === unfold.face.body));
}

/** The bodies a part is made of: those built, without flat patterns and the surfaces that solids were made from. */
export function materialBodies<T extends Pick<BodySummary, 'id' | 'kind' | 'flat'>>(bodies: readonly T[], steps: readonly ModelStep[]): T[] {
	return withoutCoveredSurfaces(withoutFlatPatterns(bodies), steps);
}

/** The built bodies without the surfaces that solids were made from. */
export function withoutCoveredSurfaces<T extends Pick<BodySummary, 'id' | 'kind'>>(bodies: readonly T[], steps: readonly ModelStep[]): T[] {
	const covered = new Set(steps.flatMap(coveredBodies));
	return bodies.filter(({ id, kind }) => kind !== 'surface' || !covered.has(id));
}

/** The body whose faces are a cutting tool, if one's are. */
function toolBodies(tool: SplitBodyFeatureTool): number[] {
	return tool.kind === 'body' || tool.kind === 'face' ? [tool.body] : [];
}

/** The bodies an operation on surfaces cannot do without. */
function sheetInputs(feature: SheetFeature): number[] {
	return [...sheetSources(feature), ...('operation' in feature && feature.target !== null ? [feature.target] : []),
		...(feature.kind === 'trim' ? toolBodies(feature.tool) : [])];
}

/** The bodies an operation on surfaces leaves or makes, as far as is known before it runs. */
export function sheetResults(feature: SheetFeature | SheetStep): number[] {
	if (feature.kind === 'offset_surface') return [feature.id];
	return 'operation' in feature ? [feature.target ?? feature.id] : sheetSources(feature);
}

/** The toolsets an operation can be edited in, the one it belongs to first. */
export function featureToolsets(feature: Feature): readonly Toolset[] {
	if (isSurfaceFeature(feature)) return ['surface'];
	if (isSheetMetalFeature(feature)) return ['sheet'];
	switch (feature.kind) {
		case 'stitch':
		case 'unstitch':
		case 'reverse_normal':
		case 'trim':
		case 'extend':
		case 'untrim':
		case 'offset_surface': return ['surface'];
		case 'thicken':
		case 'boundary_fill':
		case 'scale': return ['solid', 'surface'];
		case 'extrusion':
		case 'hole':
		case 'combine': return ['solid', 'sheet'];
		case 'fillet':
		case 'chamfer':
		case 'split_body':
		case 'mirror':
		case 'rectangular_pattern':
		case 'circular_pattern':
		case 'path_pattern':
		case 'move':
		case 'align':
		case 'remove':
		case 'step_import': return ['solid', 'surface', 'sheet'];
		default: return ['solid'];
	}
}

export type AxisRef = Extract<RevolveAxis, { kind: 'face' | 'edge' }> | { kind: 'line'; sketch: number; line: string }
	| { kind: 'global'; axis: GlobalAxis };

/** An origin axis as the kernel takes it. */
export function originAxisLine(axis: GlobalAxis): Extract<RevolveAxis, { kind: 'line' }> {
	return { kind: 'line', a: [0, 0, 0], b: globalAxisDirection(axis) };
}
export type ExtentType = 'partial' | 'full';
export type RevolveDirection = 'one' | 'two' | 'symmetric';

export interface RevolutionFeature {
	kind: 'revolution';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	axis: AxisRef;
	extent: ExtentType;
	direction: RevolveDirection;
	angle: number;
	angle2: number;
	operation: RevolveOperation;
	target: number | null;
}

export interface LoftFeature {
	kind: 'loft';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	/** Independent guide curves, each intersecting every profile. */
	rails?: SweepPathRef[];
	operation: RevolveOperation;
	target: number | null;
}

/** A curve of a sketch or an edge of a body. */
export type CurveRef =
	| { kind: 'sketch'; sketch: number; curve: string }
	| ({ kind: 'edge' } & EdgePick);

/** A part of a path: a curve, or a whole spline of the construction. */
export type SweepPathRef = CurveRef | { kind: 'construction'; id: number };

export interface SweepFeature {
	kind: 'sweep';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	path: SweepPathRef[];
	chainSelection: boolean;
	orientation: SweepOrientation;
	twist: number;
	endScale: number;
	operation: Operation;
	target: number | null;
}

export type PrimitiveFeature = PrimitiveStep & { name?: string; suppressed?: boolean; pointReference?: PointReference };
export type PipeFeature = Omit<PipeStep, 'path'> & { path: SweepPathRef[]; name?: string; suppressed?: boolean };

export function revolutionAngles(extent: ExtentType, direction: RevolveDirection, angle: number, angle2: number) {
	if (extent === 'full') return { startAngle: 0, sweepAngle: 360 };
	if (!Number.isFinite(angle)) return;
	if (direction === 'one') {
		const sweepAngle = Math.abs(angle);
		if (sweepAngle < 1e-6 || sweepAngle > 360) return;
		return { startAngle: angle < 0 ? angle : 0, sweepAngle };
	}
	if (direction === 'two') {
		if (!Number.isFinite(angle2) || Math.abs(angle) > 360 || Math.abs(angle2) > 360) return;
		const p1 = angle;
		const p2 = -angle2;
		const sweepAngle = Math.abs(p1 - p2);
		if (sweepAngle < 1e-6) return;
		if (sweepAngle > 360) return { startAngle: 0, sweepAngle: 360 };
		return { startAngle: Math.min(p1, p2), sweepAngle };
	}
	if (angle <= 0) return;
	const sweepAngle = angle * 2;
	if (sweepAngle > 360) return { startAngle: 0, sweepAngle: 360 };
	if (sweepAngle < 1e-6) return;
	return { startAngle: -angle, sweepAngle };
}

export function sketchAxis(state: SketchState | undefined, line: string, projection?: FaceProjection): [Coordinates, Coordinates] | undefined {
	if (state && !state.projectionError) return sketchAxisLines(state.drawing, projection).get(line);
}

export function profileSources(feature: ProfileFeature | CellGridFeature | EmbossFeature): ProfileSourceRef[] {
	if (feature.kind === 'revolution' || feature.kind === 'loft' || feature.kind === 'sweep' || feature.kind === 'cell_grid' || feature.kind === 'emboss') return feature.sources;
	if (feature.sources?.length) return feature.sources;
	if (feature.sketch !== null) return [{ kind: 'sketch', sketch: feature.sketch, region: feature.region }];
	if (feature.face) return [{ kind: 'face', face: feature.face }];
	return [];
}

export interface UnionFeature {
	kind: 'union';
	id: number;
	name?: string;
	suppressed?: boolean;
	target: number;
	source: number;
}

export type FilletFeature = FilletStep & { name?: string; suppressed?: boolean };
export type ChamferFeature = ChamferStep & { name?: string; suppressed?: boolean };
export type DraftFeature = DraftStep & { name?: string; suppressed?: boolean };
export type ShellFeature = ShellStep & { name?: string; suppressed?: boolean };
export interface HoleFeature {
	kind: 'hole';
	id: number;
	name?: string;
	suppressed?: boolean;
	target: number;
	face: FaceKey;
	position: HolePlacement;
	settings: HoleSettings;
}
export interface ThreadFeature {
	kind: 'thread';
	id: number;
	name?: string;
	suppressed?: boolean;
	faces: ThreadReference[];
	settings: ThreadSettings;
}
export type PullFeature = PullStep & { name?: string; suppressed?: boolean };
export type MoveFeature = MoveStep & {
	moveType?: MoveType;
	originPoint?: Point3;
	targetPoint?: Point3;
	pivotAnchor?: PointAnchor;
	originAnchor?: PointAnchor;
	targetAnchor?: PointAnchor;
	name?: string;
	suppressed?: boolean;
};
/** Bodies moved so the From frame sits on the To frame; both resolve again on every rebuild. */
export type AlignFeature = Alignment & CopyNames & {
	kind: 'align';
	id: number;
	name?: string;
	suppressed?: boolean;
	bodies: number[];
	from: AlignSide;
	to: AlignSide;
	createCopy: boolean;
};
export type ScaleFeature = ScaleStep & { name?: string; suppressed?: boolean; pointReference?: PointReference };
export type MirrorFeature = Omit<MirrorStep, 'plane'> & {
	plane: MirrorPlane | { kind: 'construction'; id: number };
	name?: string;
	suppressed?: boolean;
};
export type RectangularPatternFeature = RectangularPatternStep & { name?: string; suppressed?: boolean };
export type CircularPatternFeature = CircularPatternStep & { name?: string; suppressed?: boolean };
export type PathPatternFeature = Omit<PathPatternStep, 'path'> & { path: SweepPathRef[]; name?: string; suppressed?: boolean };

export type ProfileFeature = ExtrusionFeature | RevolutionFeature | LoftFeature | SweepFeature;
/** Cells laid over sketch profiles and cut out of bodies. */
export type CellGridFeature = CellGridSettings & {
	kind: 'cell_grid';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	/** Bodies to cut; every body under the grid when empty. */
	targets: number[];
	/** Where the lattice is anchored: a picked point (and the reference that keeps it in step
	 * with the model); the profiles' centroid when absent. */
	anchorPoint?: Point3;
	anchorReference?: PointReference;
	/** Sketch cells: the closed profile of a sketch that every cell repeats. */
	cellSource?: CellGridCellSource;
};
/** The sketch profile a Cell Grid repeats as its cell. */
export type CellGridCellSource = { kind: 'sketch'; sketch: number; region: RegionRef | null };
/** Sketch profiles raised from a face of a body or sunk into it. */
export type EmbossFeature = EmbossSettings & {
	kind: 'emboss';
	id: number;
	name?: string;
	suppressed?: boolean;
	/** Sketch profiles, all on one plane. */
	sources: Extract<ProfileSourceRef, { kind: 'sketch' }>[];
	target: number;
	/** The faces of the target the profiles go on, which run smoothly into one another. */
	faces: FaceKey[];
};
export type CombineFeature = CombineStep & { name?: string; suppressed?: boolean };
export type SplitBodyFeatureTool =
	| { kind: 'body'; body: number }
	| { kind: 'datum'; axis: DatumAxis }
	| { kind: 'construction'; id: number; plane?: SketchPlane; name?: string }
	| { kind: 'frame'; plane: SketchPlane; name?: string }
	| ({ kind: 'face' } & FacePick)
	| { kind: 'sketch'; sketch: number; curve: string };
export interface SplitBodyFeature {
	kind: 'split_body';
	id: number;
	name?: string;
	bodies: number[];
	tool: SplitBodyFeatureTool;
	extendTool: boolean;
	suppressed?: boolean;
}
export type RemoveFeature = RemoveStep & { name?: string; suppressed?: boolean };
export type StepImportFeature = StepImportStep & { name?: string; suppressed?: boolean };
/** Most solids one import holds: the kernel's extra bodies of one operation. */
export const maxImportSolids = 2 ** 20;
type PatternFeature = MirrorFeature | RectangularPatternFeature | CircularPatternFeature | PathPatternFeature;

type Copying = CopyNames & { kind: Feature['kind']; createCopy?: boolean };

const patternKinds: readonly Feature['kind'][] = ['mirror', 'rectangular_pattern', 'circular_pattern', 'path_pattern'];

/** Whether an operation may make copies of bodies, whose faces need names. */
const makesCopies = ({ kind, createCopy }: Copying) => patternKinds.includes(kind) || ((kind === 'move' || kind === 'align') && Boolean(createCopy));

/**
 * An operation being made or changed, with its copies named after their sources (see `CopyNames`).
 * Copies that `previous`, the operation as it was, numbers stay so: later operations hold their names.
 */
export function withCopyNames<F extends Copying>(feature: F, previous?: Copying): F {
	const named = { ...feature };
	delete named.sourceNames;
	if (makesCopies(feature) && (!previous || !makesCopies(previous) || previous.sourceNames)) named.sourceNames = true;
	return named;
}

const readCopyNames = (feature: { sourceNames?: unknown }): CopyNames => feature.sourceNames === true ? { sourceNames: true } : {};

export type Feature = (ProfileFeature | CurveFeature | SheetFeature | PrimitiveFeature | PipeFeature | UnionFeature | CombineFeature | SplitBodyFeature | FlangeFeature | HemFeature | TabSlotFeature | CrossSlotFeature | BendFeature | FlatPatternFeature | UnfoldFeature | RefoldFeature | FilletFeature | ChamferFeature | PullFeature | ShellFeature | HoleFeature | ThreadFeature | DraftFeature | MoveFeature | AlignFeature | ScaleFeature | PatternFeature | RemoveFeature | StepImportFeature | CellGridFeature | EmbossFeature) & { expressions?: Expressions };

export function hasSketchInputs(feature: Feature): feature is ProfileFeature | CurveFeature | PipeFeature | PathPatternFeature | SplitBodyFeature | TrimFeature | HoleFeature | CellGridFeature | EmbossFeature | BendFeature {
	return feature.kind === 'extrusion' || feature.kind === 'revolution' || feature.kind === 'loft' || feature.kind === 'cell_grid' || feature.kind === 'emboss'
		|| feature.kind === 'sweep' || feature.kind === 'pipe' || feature.kind === 'path_pattern' || feature.kind === 'bend' || isCurveFeature(feature)
		|| ((feature.kind === 'split_body' || feature.kind === 'trim') && feature.tool.kind === 'sketch')
		|| (feature.kind === 'hole' && holeCenterReferences(feature.position).some(point => point.kind === 'sketchPoint'));
}

export function featureSketchIds(feature: ProfileFeature | CurveFeature | PipeFeature | PathPatternFeature | SplitBodyFeature | TrimFeature | HoleFeature | CellGridFeature | EmbossFeature | BendFeature): Set<number> {
	if (feature.kind === 'bend') return new Set([feature.sketch]);
	if (feature.kind === 'hole') return new Set(holeCenterReferences(feature.position).flatMap(point => point.kind === 'sketchPoint' ? [point.id] : []));
	if (feature.kind === 'split_body' || feature.kind === 'trim') {
		return new Set(feature.tool.kind === 'sketch' ? [feature.tool.sketch] : []);
	}
	if (isCurveFeature(feature)) {
		const axis = surfaceAxis(feature);
		return new Set([
			...('sketch' in feature && feature.sketch !== null ? [feature.sketch] : []),
			...surfaceCurveRefs(feature).flatMap(item => item.kind === 'sketch' ? [item.sketch] : []),
			...(axis?.kind === 'line' ? [axis.sketch] : []),
		]);
	}
	const sources = feature.kind === 'pipe' || feature.kind === 'path_pattern' ? [] : profileSources(feature);
	const ids = new Set(sources.flatMap(source => source.kind === 'sketch' ? [source.sketch] : []));
	if (feature.kind === 'revolution' && feature.axis.kind === 'line') ids.add(feature.axis.sketch);
	if (feature.kind === 'cell_grid' && feature.cellSource) ids.add(feature.cellSource.sketch);
	if (feature.kind === 'loft' || feature.kind === 'sweep' || feature.kind === 'pipe' || feature.kind === 'path_pattern') {
		for (const item of feature.kind === 'loft' ? feature.rails ?? [] : feature.path) {
			if (item.kind === 'sketch') ids.add(item.sketch);
		}
	}
	return ids;
}

export interface Project {
	format: 'mircad';
	version: 5;
	parameters: ProjectParameter[];
	sketches: SketchFeature[];
	features: Feature[];
	construction: ConstructionItem[];
	sections?: SectionItem[];
	/** What the part's sheet metal operations share. A part has none until it has such an operation or is given one. */
	sheetRule?: SheetRule;
	/** The meshes the part is drawn after. The document's store holds their triangles. */
	references?: MeshReference[];
	timelineOrder?: number[];
	bodyNames?: Record<number, string>;
	/**
	 * The document's materials. The document owns them as it owns the parameters: a working project
	 * carries a copy, a stored part none.
	 */
	materials?: DocumentMaterial[];
	/** Each body's material, by its id in the document's materials. Bodies without one use the theme's. */
	bodyMaterials?: Record<number, number>;
	/** The model browser's groups of items. */
	groups?: ItemGroup[];
}

interface SavedVisibility {
	group: boolean;
	hidden: number[];
}

export interface ProjectScene {
	camera?: ModelCameraState;
	bodies: SavedVisibility;
	sketches: SavedVisibility;
	construction?: SavedVisibility;
	sections?: SavedVisibility;
	references?: SavedVisibility;
	sketchVisibilityOverrides: number[];
	timelineMarkerAfterId?: number | null;
}

export interface ProjectFile extends Project {
	scene?: ProjectScene;
}

export const emptyProject = (): Project => ({ format: 'mircad', version: 5, parameters: [], sketches: [], features: [], construction: [], sections: [] });

/** An ID that no item of the part has. */
export function nextItemId({ sketches, features, construction, sections = [], references = [] }: Pick<Project, 'sketches' | 'features' | 'construction' | 'sections' | 'references'>): number {
	return Math.max(0, ...[...sketches, ...features, ...construction, ...sections, ...references].map(({ id }) => id)) + 1;
}

export type ProjectItem = { kind: 'body' | 'sketch' | 'feature' | 'construction' | 'section' | 'reference'; id: number };

export interface DeletionPlan {
	sketches: Set<number>;
	features: Set<number>;
	bodies: Set<number>;
	construction: Set<number>;
	sections: Set<number>;
	references: Set<number>;
}

export function planDeletion(project: Project, item: ProjectItem, splitBodiesByFeature: ReadonlyMap<number, number[]>): DeletionPlan | undefined {
	const removedSketches = new Set<number>();
	const removedFeatures = new Set<number>();
	const removedBodies = new Set<number>();
	const removedConstruction = new Set<number>();
	const removedSections = new Set<number>();
	const removedReferences = new Set<number>();
	const plan: DeletionPlan = {
		sketches: removedSketches, features: removedFeatures, bodies: removedBodies, construction: removedConstruction,
		sections: removedSections, references: removedReferences,
	};
	if (item.kind === 'section') {
		if (!(project.sections ?? []).some(entry => entry.id === item.id)) return;
		removedSections.add(item.id);
		return plan;
	}
	if (item.kind === 'reference') {
		if (!(project.references ?? []).some(entry => entry.id === item.id)) return;
		removedReferences.add(item.id);
	}
	if (item.kind === 'construction') {
		if (!project.construction.some(entry => entry.id === item.id)) return;
		removedConstruction.add(item.id);
	}
	if (item.kind === 'sketch') {
		if (!project.sketches.some(sketch => sketch.id === item.id)) return;
		removedSketches.add(item.id);
	}

	constructionDependents(project.construction, removedConstruction, removedSketches, removedFeatures, removedReferences);
	// Construction references can change after their consuming features are created.
	let previousSize: number;
	do {
		previousSize = removedFeatures.size;
		for (const feature of project.features) {
			if (removedFeatures.has(feature.id)) continue;
			const usesSketches = hasSketchInputs(feature);
			const createsBody = feature.kind === 'step_import' || isCurveFeature(feature) || cellGridCreatesBody(feature)
				|| (((usesSketches && feature.kind !== 'path_pattern' && feature.kind !== 'split_body' && feature.kind !== 'trim' && feature.kind !== 'hole' && feature.kind !== 'cell_grid' && feature.kind !== 'emboss' && feature.kind !== 'bend' && !isCurveFeature(feature)) || feature.kind === 'primitive') && feature.operation === 'new')
				|| (feature.kind === 'move' && feature.object === 'bodies' && feature.createCopy)
				|| (feature.kind === 'align' && feature.createCopy)
				|| ((feature.kind === 'thicken' || feature.kind === 'boundary_fill') && feature.operation === 'new') || feature.kind === 'offset_surface' || feature.kind === 'flat_pattern'
				|| (feature.kind === 'mirror' && feature.object === 'bodies' && feature.operation === 'new')
				|| (feature.kind === 'rectangular_pattern' && feature.object === 'bodies' && feature.operation === 'new')
				|| (feature.kind === 'circular_pattern' && feature.object === 'bodies' && feature.operation === 'new')
				|| (feature.kind === 'path_pattern' && feature.object === 'bodies' && feature.operation === 'new');
			// Stitch lists what it leaves of the bodies it takes too: those are not its own.
			const splitBodies = (splitBodiesByFeature.get(feature.id) ?? [])
				.filter(body => feature.kind !== 'stitch' || splitBodyOwner(body) === feature.id);
			const selected = (item.kind === 'feature' && feature.id === item.id)
				|| (item.kind === 'body' && (createsBody && feature.id === item.id || splitBodies.includes(item.id)));
			const missing = (body: number) => removedFeatures.has(bodyOwner(body));
			const missingSelection = (selection: PatternFeature) => selection.object === 'bodies'
				? selection.bodies.some(missing)
				: selection.object === 'faces' ? selection.faces.some(face => missing(face.body))
					: selection.features.some(id => removedFeatures.has(id));
			const missingBody = feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'flange' || feature.kind === 'hem'
				? feature.edges.some(edge => missing(edge.body))
				: feature.kind === 'tab_slot' ? feature.joints.some(({ edge, wall }) => missing(edge.body) || missing(wall.body))
				: feature.kind === 'cross_slot' ? feature.bodies.some(missing)
				: feature.kind === 'flat_pattern' ? missing(feature.face.body)
				: feature.kind === 'unfold' ? [feature.face, ...feature.bends ?? []].some(pick => missing(pick.body))
				: feature.kind === 'refold' ? removedFeatures.has(feature.unfold) || missing(feature.body)
				: feature.kind === 'bend' ? missing(feature.body)
				: feature.kind === 'pull' || feature.kind === 'remove' || feature.kind === 'thread'
					? (feature.kind === 'remove' ? feature.selection : feature.faces).some(pick => missing(pick.body))
					: feature.kind === 'move'
						? (feature.object === 'bodies' ? feature.bodies.some(missing) : feature.faces.some(face => missing(face.body)))
							: feature.kind === 'scale' || feature.kind === 'align'
								? feature.bodies.some(missing)
							: feature.kind === 'split_body'
								? [...feature.bodies, ...toolBodies(feature.tool)].some(missing)
									|| (feature.tool.kind === 'construction' && removedConstruction.has(feature.tool.id))
							: feature.kind === 'mirror'
							? missingSelection(feature)
								|| (feature.plane.kind === 'face' && missing(feature.plane.body))
								|| (feature.target != null && missing(feature.target))
							: feature.kind === 'rectangular_pattern'
								? missingSelection(feature)
									|| (feature.axis1?.kind === 'edge' && missing(feature.axis1.body))
									|| (feature.axis2?.kind === 'edge' && missing(feature.axis2.body))
									|| (feature.target != null && missing(feature.target))
								: feature.kind === 'circular_pattern'
									? missingSelection(feature)
										|| ((feature.axis.kind === 'edge' || feature.axis.kind === 'face') && missing(feature.axis.body))
										|| (feature.target != null && missing(feature.target))
									: feature.kind === 'path_pattern'
										? missingSelection(feature)
											|| feature.path.some(entry => entry.kind === 'edge' && missing(entry.body))
											|| (feature.target != null && missing(feature.target))
										: feature.kind === 'cell_grid'
											? feature.targets.some(missing)
											: isCurveFeature(feature)
											? surfaceInputBodies(feature).some(missing)
											: isSheetFeature(feature)
											? sheetInputs(feature).some(missing)
												|| (feature.kind === 'trim' && feature.tool.kind === 'construction' && removedConstruction.has(feature.tool.id))
												|| (feature.kind === 'boundary_fill' && feature.tools.some(tool => tool.kind === 'construction' && removedConstruction.has(tool.id)))
											: (feature.kind !== 'step_import' && feature.target !== null && missing(feature.target))
							|| (feature.kind === 'draft' && feature.neutralPlane.kind === 'face' && missing(feature.neutralPlane.body))
							|| (feature.kind === 'union' && missing(feature.source))
							|| (feature.kind === 'combine' && feature.tools.some(missing))
							|| ((feature.kind === 'sweep' || feature.kind === 'pipe') && feature.path.some(entry => entry.kind === 'edge' && missing(entry.body)))
							|| (feature.kind === 'loft' && (feature.rails ?? []).some(entry => entry.kind === 'edge' && missing(entry.body)));
			const missingSketch = item.kind === 'sketch' && usesSketches && featureSketchIds(feature).has(item.id);
			const missingSupport = removedFeatures.size > 0
				&& featureSupports(project, feature).some(support => removedFeatures.has(support.feature));
			const missingPoint = featurePointInputs(project, feature).some(input =>
				(input.kind === 'construction' && removedConstruction.has(input.id))
				|| (isMeshInput(input) && removedReferences.has(input.reference))
				|| ((input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine') && removedSketches.has(input.id)));
			if (!selected && !missingBody && !missingSketch && !missingSupport && !missingPoint) continue;
			removedFeatures.add(feature.id);
			if (createsBody) removedBodies.add(feature.id);
			for (const id of splitBodies) removedBodies.add(id);
			for (const sketch of project.sketches) {
				if (sketch.support?.feature === feature.id) removedSketches.add(sketch.id);
			}
		}
		constructionDependents(project.construction, removedConstruction, removedSketches, removedFeatures, removedReferences);
	} while (removedFeatures.size > previousSize);
	if (item.kind === 'body' && !removedBodies.has(item.id)) return;
	if (item.kind === 'feature' && !removedFeatures.has(item.id)) return;
	for (const section of project.sections ?? []) {
		const ref = section.plane;
		if ((ref.kind === 'construction' && removedConstruction.has(ref.id))
			|| (ref.kind === 'sketch' && removedSketches.has(ref.id))
			|| (ref.kind === 'meshPlane' && removedReferences.has(ref.reference))
			|| (ref.kind === 'face' && removedFeatures.has(ref.face.feature))) {
			removedSections.add(section.id);
		}
	}
	return plan;
}

/** The curves a surface refers to one by one: all of them, or those that are not of its one sketch. */
function surfaceCurveRefs(feature: CurveFeature): readonly SweepPathRef[] {
	switch (feature.kind) {
		case 'patch': return feature.boundary;
		case 'ruled': return feature.edges;
		case 'surface_loft': return [...feature.profiles.flat(), ...feature.rails ?? []];
		case 'surface_revolution': return feature.profile ?? [];
		case 'surface_sweep': return [...feature.profile ?? [], ...feature.path];
		default: return [];
	}
}

function surfaceAxis(feature: CurveFeature): AxisRef | undefined {
	return feature.kind === 'surface_revolution' || feature.kind === 'ruled' ? feature.axis : undefined;
}

/** What the curves of `surfaceCurveRefs` are to the surface. */
const surfaceCurveRole: Record<CurveFeature['kind'], string> = {
	contour_flange: 'Curve', surface_extrusion: 'Curve', surface_revolution: 'Curve', patch: 'Boundary', ruled: 'Edge', surface_loft: 'Profile', surface_sweep: 'Path',
};

/** The bodies whose edges a surface is made on. */
function surfaceInputBodies(feature: CurveFeature): number[] {
	const axis = surfaceAxis(feature);
	return [...surfaceCurveRefs(feature).flatMap(item => item.kind === 'edge' ? [item.body] : []), ...(axis?.kind === 'edge' ? [axis.body] : [])];
}

/** Track the inputs available after each successfully scheduled operation. */
export class FeatureChain {
	readonly bodies = new Set<number>();
	readonly solids = new Set<number>();
	private readonly blockedBodies = new Map<number, number>();

	private inputBodies(feature: Feature): number[] {
		switch (feature.kind) {
			case 'step_import': return [];
			case 'contour_flange':
			case 'surface_extrusion':
			case 'surface_revolution':
			case 'patch':
			case 'ruled':
			case 'surface_loft':
			case 'surface_sweep': return surfaceInputBodies(feature);
			case 'stitch':
			case 'unstitch':
			case 'reverse_normal':
			case 'thicken':
			case 'boundary_fill':
			case 'trim':
			case 'extend':
			case 'untrim':
			case 'offset_surface': return sheetInputs(feature);
			case 'fillet':
			case 'flange':
			case 'hem':
			case 'chamfer': return feature.edges.map(pick => pick.body);
			case 'tab_slot': return feature.joints.flatMap(({ edge, wall }) => [edge.body, wall.body]);
			case 'cross_slot': return feature.bodies;
			case 'flat_pattern': return [feature.face.body];
			case 'unfold': return [feature.face.body];
			case 'refold':
			case 'bend': return [feature.body];
			case 'pull':
			case 'thread': return feature.faces.map(pick => pick.body);
			case 'remove': return feature.selection.map(pick => pick.body);
			case 'move': return feature.object === 'bodies' ? feature.bodies : feature.faces.map(pick => pick.body);
			case 'scale':
			case 'align': return feature.bodies;
			case 'split_body': return [
				...feature.bodies,
				...toolBodies(feature.tool),
			];
			case 'mirror': return [
				...(feature.object === 'bodies' ? feature.bodies : feature.faces.map(pick => pick.body)),
				...(feature.plane.kind === 'face' ? [feature.plane.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'rectangular_pattern': return [
				...(feature.object === 'bodies' ? feature.bodies : feature.faces.map(pick => pick.body)),
				...(feature.axis1?.kind === 'edge' ? [feature.axis1.body] : []),
				...(feature.axis2?.kind === 'edge' ? [feature.axis2.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'circular_pattern': return [
				...(feature.object === 'bodies' ? feature.bodies : feature.object === 'faces' ? feature.faces.map(pick => pick.body) : []),
				...(feature.axis.kind === 'edge' || feature.axis.kind === 'face' ? [feature.axis.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'path_pattern': return [
				...(feature.object === 'bodies' ? feature.bodies : feature.object === 'faces' ? feature.faces.map(pick => pick.body) : []),
				...feature.path.flatMap(entry => entry.kind === 'edge' ? [entry.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'union': return [feature.target, feature.source];
			case 'combine': return [feature.target, ...feature.tools];
			case 'draft': return feature.neutralPlane.kind === 'face' ? [feature.target, feature.neutralPlane.body] : [feature.target];
			case 'revolution': return [...(feature.target === null ? [] : [feature.target]),
				...(feature.axis.kind === 'edge' ? [feature.axis.body] : [])];
			case 'loft': return [...(feature.target === null ? [] : [feature.target]),
				...(feature.rails ?? []).flatMap(rail => rail.kind === 'edge' ? [rail.body] : [])];
			case 'pipe':
			case 'sweep': return [...(feature.target === null ? [] : [feature.target]),
				...feature.path.flatMap(path => path.kind === 'edge' ? [path.body] : [])];
			case 'cell_grid': return feature.targets;
			default: return feature.target === null ? [] : [feature.target];
		}
	}

	block(feature: Feature): void {
		let outputs: number[];
		switch (feature.kind) {
			case 'step_import':
			case 'contour_flange':
			case 'flat_pattern':
			case 'surface_extrusion':
			case 'surface_revolution':
			case 'patch':
			case 'ruled':
			case 'surface_loft':
			case 'surface_sweep':
			case 'offset_surface': outputs = []; break;
			case 'stitch':
			case 'unstitch':
			case 'reverse_normal':
			case 'trim':
			case 'extend':
			case 'untrim': outputs = sheetSources(feature); break;
			case 'move':
			case 'align': outputs = feature.createCopy ? [] : this.inputBodies(feature); break;
			case 'scale': outputs = this.inputBodies(feature); break;
			case 'split_body': outputs = feature.bodies; break;
			case 'tab_slot': outputs = tabSlotBodies(feature); break;
			case 'cross_slot': outputs = feature.bodies; break;
			case 'mirror':
			case 'rectangular_pattern':
			case 'circular_pattern':
			case 'path_pattern': outputs = feature.object === 'bodies' && feature.operation === 'new' ? [] : (feature.object === 'bodies' ? (feature.target != null ? [feature.target] : feature.bodies) : feature.object === 'faces' ? feature.faces.map(pick => pick.body) : []); break;
			case 'fillet':
			case 'chamfer':
			case 'flange':
			case 'hem':
			case 'bend':
			case 'unfold':
			case 'refold':
			case 'pull':
			case 'thread':
			case 'remove': outputs = this.inputBodies(feature); break;
			case 'combine': outputs = feature.keepTools ? [feature.target] : this.inputBodies(feature); break;
			case 'union':
			case 'cell_grid': outputs = this.inputBodies(feature); break;
			default: outputs = feature.target === null ? [] : [feature.target];
		}
		for (const body of outputs) {
			if (!this.blockedBodies.has(body)) this.blockedBodies.set(body, feature.id);
		}
	}

	missingInput(feature: Feature, supports?: (FaceKey | null | undefined)[] | FaceKey | null): string | undefined {
		if (feature.kind === 'step_import') return;
		for (const body of this.inputBodies(feature)) {
			const blocked = this.blockedBodies.get(body);
			if (blocked !== undefined) return `Operation #${blocked} on ${defaultBodyName(body)} is blocked.`;
		}
		const list = Array.isArray(supports) ? supports : supports ? [supports] : [];
		for (const support of list) {
			if (support && !this.solids.has(support.feature)) {
				return `Supporting operation #${support.feature} is unavailable.`;
			}
		}
		if (feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'flange' || feature.kind === 'hem') {
			const missing = feature.edges.find(({ body }) => !this.bodies.has(body));
			return missing && `Target ${defaultBodyName(missing.body)} is unavailable.`;
		}
		if (feature.kind === 'tab_slot') {
			const missing = this.inputBodies(feature).find(body => !this.bodies.has(body));
			return missing === undefined ? undefined : `Target ${defaultBodyName(missing)} is unavailable.`;
		}
		if (feature.kind === 'bend' || feature.kind === 'refold') return this.bodies.has(feature.body) ? undefined : `Target ${defaultBodyName(feature.body)} is unavailable.`;
		if (feature.kind === 'flat_pattern' || feature.kind === 'unfold') {
			return this.bodies.has(feature.face.body) ? undefined : `${defaultBodyName(feature.face.body)} is unavailable.`;
		}
		if (feature.kind === 'pull' || feature.kind === 'remove' || feature.kind === 'thread') {
			const missing = (feature.kind === 'remove' ? feature.selection : feature.faces).find(({ body }) => !this.bodies.has(body));
			return missing && `Target ${defaultBodyName(missing.body)} is unavailable.`;
		}
		if (feature.kind === 'move') {
			if (feature.object === 'bodies') {
				const missing = feature.bodies.find(id => !this.bodies.has(id));
				return missing !== undefined ? `Target ${defaultBodyName(missing)} is unavailable.` : undefined;
			}
			const missing = feature.faces.find(({ body }) => !this.bodies.has(body));
			return missing && `Target ${defaultBodyName(missing.body)} is unavailable.`;
		}
		if (feature.kind === 'scale' || feature.kind === 'align' || feature.kind === 'cross_slot') {
			const missing = feature.bodies.find(id => !this.bodies.has(id));
			return missing !== undefined ? `Target ${defaultBodyName(missing)} is unavailable.` : undefined;
		}
		if (feature.kind === 'split_body') {
			const missing = feature.bodies.find(id => !this.bodies.has(id));
			if (missing !== undefined) return `Target ${defaultBodyName(missing)} is unavailable.`;
			const lost = toolBodies(feature.tool).find(id => !this.bodies.has(id));
			return lost === undefined ? undefined : `The splitting tool's ${defaultBodyName(lost)} is unavailable.`;
		}
		if (feature.kind === 'mirror' || feature.kind === 'rectangular_pattern'
			|| feature.kind === 'circular_pattern' || feature.kind === 'path_pattern') {
			if (feature.object === 'bodies') {
				const missing = feature.bodies.find(id => !this.bodies.has(id));
				if (missing !== undefined) return `Target ${defaultBodyName(missing)} is unavailable.`;
			} else if (feature.object === 'faces') {
				const missing = feature.faces.find(({ body }) => !this.bodies.has(body));
				if (missing) return `Target ${defaultBodyName(missing.body)} is unavailable.`;
			} else {
				const missing = feature.features.find(id => !this.solids.has(id));
				if (missing !== undefined) return `Feature #${missing} is unavailable.`;
			}
		}
		if (feature.kind === 'mirror') {
			if (feature.plane.kind === 'face' && !this.bodies.has(feature.plane.body)) {
				return `The mirror plane's ${defaultBodyName(feature.plane.body)} is unavailable.`;
			}
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'rectangular_pattern') {
			if (feature.axis1?.kind === 'edge' && !this.bodies.has(feature.axis1.body)) {
				return `Axis 1 ${defaultBodyName(feature.axis1.body)} is unavailable.`;
			}
			if (feature.axis2?.kind === 'edge' && !this.bodies.has(feature.axis2.body)) {
				return `Axis 2 ${defaultBodyName(feature.axis2.body)} is unavailable.`;
			}
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'circular_pattern') {
			if ((feature.axis.kind === 'edge' || feature.axis.kind === 'face') && !this.bodies.has(feature.axis.body)) {
				return `Axis ${defaultBodyName(feature.axis.body)} is unavailable.`;
			}
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'path_pattern') {
			const missingEdge = feature.path.find((entry): entry is Extract<SweepPathRef, { kind: 'edge' }> =>
				entry.kind === 'edge' && !this.bodies.has(entry.body));
			if (missingEdge) return `Path ${defaultBodyName(missingEdge.body)} is unavailable.`;
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'cell_grid') {
			const missing = feature.targets.find(body => !this.bodies.has(body));
			return missing === undefined ? undefined : `Target ${defaultBodyName(missing)} is unavailable.`;
		}
		if (isCurveFeature(feature)) {
			const missing = surfaceInputBodies(feature).find(body => !this.bodies.has(body));
			if (missing === undefined) return undefined;
			const onMissing = (item: SweepPathRef) => item.kind === 'edge' && item.body === missing;
			// The edges of a Sweep's profile are not those of its path.
			const role = feature.kind === 'surface_sweep' && feature.profile?.some(onMissing) ? 'Curve'
				: surfaceCurveRefs(feature).some(onMissing) ? surfaceCurveRole[feature.kind] : 'Axis';
			return `${role} ${defaultBodyName(missing)} is unavailable.`;
		}
		if (isSheetFeature(feature)) {
			const missing = sheetInputs(feature).find(body => !this.bodies.has(body));
			return missing === undefined ? undefined : `${defaultBodyName(missing)} is unavailable.`;
		}
		const target = feature.target;
		if (target !== null && !this.bodies.has(target)) return `Target ${defaultBodyName(target)} is unavailable.`;
		if (feature.kind === 'draft' && feature.neutralPlane.kind === 'face' && !this.bodies.has(feature.neutralPlane.body)) {
			return `The neutral plane's ${defaultBodyName(feature.neutralPlane.body)} is unavailable.`;
		}
		if (feature.kind === 'union' && !this.bodies.has(feature.source)) return `${defaultBodyName(feature.source)} is unavailable.`;
		if (feature.kind === 'combine') {
			const missing = feature.tools.find(id => !this.bodies.has(id));
			if (missing !== undefined) return `Tool ${defaultBodyName(missing)} is unavailable.`;
		}
		if (feature.kind === 'revolution' && feature.axis.kind === 'edge' && !this.bodies.has(feature.axis.body)) {
			return `Axis ${defaultBodyName(feature.axis.body)} is unavailable.`;
		}
		if (feature.kind === 'loft' || feature.kind === 'sweep' || feature.kind === 'pipe') {
			const missingEdge = (feature.kind === 'loft' ? feature.rails ?? [] : feature.path).find((entry): entry is Extract<SweepPathRef, { kind: 'edge' }> =>
				entry.kind === 'edge' && !this.bodies.has(entry.body));
			if (missingEdge) return `Path ${defaultBodyName(missingEdge.body)} is unavailable.`;
		}
	}

	/** `splitBodies` are the bodies only the kernel can tell: those a split makes, and those a stitch leaves. */
	add(feature: Feature | ModelStep, splitBodies: readonly number[] = []): void {
		this.solids.add(feature.id);
		// Until the kernel tells, every stitched surface may be the one that stays.
		if (feature.kind === 'stitch' && splitBodies.length) for (const id of feature.bodies) this.bodies.delete(id);
		if (feature.kind === 'union') {
			this.bodies.delete(feature.source);
		} else if (feature.kind === 'combine') {
			if (!feature.keepTools) for (const id of feature.tools) this.bodies.delete(id);
		} else if (feature.kind === 'move') {
			if (feature.object === 'bodies' && feature.createCopy) this.bodies.add(feature.id);
		} else if (feature.kind === 'align') {
			if (feature.createCopy) this.bodies.add(feature.id);
		} else if (feature.kind === 'mirror' || feature.kind === 'rectangular_pattern'
			|| feature.kind === 'circular_pattern' || feature.kind === 'path_pattern') {
			if (feature.object === 'bodies' && feature.operation === 'new') this.bodies.add(feature.id);
		} else if (feature.kind === 'remove') {
			for (const pick of feature.selection) if (pick.kind === 'body') this.bodies.delete(pick.body);
		} else if (feature.kind === 'cell_grid') {
			if (cellGridCreatesBody(feature)) this.bodies.add(feature.id);
		} else if (feature.kind === 'step_import') {
			feature.records.forEach((_, index) => this.bodies.add(splitBodyId(feature.id, index)));
		} else if (isCurveFeature(feature) || feature.kind === 'offset_surface' || feature.kind === 'flat_pattern' || ('operation' in feature && feature.operation === 'new')) {
			this.bodies.add(feature.id);
		}
		if (feature.kind === 'boundary_fill' && feature.removeTools) {
			for (const id of fillBodies(feature.tools)) if (id !== feature.target) this.bodies.delete(id);
		}
		for (const id of splitBodies) this.bodies.add(id);
	}
}

/** The faces that name an edge, or the operation that made it. */
export function edgeSupports(edge: EdgeKey): FaceKey[] {
	if ('faces' in edge) return edge.faces;
	return ['face' in edge ? edge.face : { feature: edge.feature, role: '' }];
}

export function featureSupports(project: Project, feature: Feature): FaceKey[] {
	return [...inputSupports(project, featurePointInputs(project, feature)), ...geometrySupports(project, feature)];
}

/** The faces that an item of the construction stands on, also through the items and sketches it is made from. */
export function constructionSupports(project: Project, id: number): FaceKey[] {
	return inputSupports(project, pointReferenceInputs(project.construction, [{ kind: 'construction', id }]));
}

function inputSupports(project: Project, inputs: ReturnType<typeof featurePointInputs>): FaceKey[] {
	return inputs.flatMap(input => {
		switch (input.kind) {
			case 'face':
			case 'faceAxis': return [input.face];
			case 'edgePoint': return [input.face, { feature: bodyOwner(input.body), role: '' }, ...edgeSupports(input.edge)];
			case 'facePoint':
			case 'faceAxisCenter':
			case 'faceCenter': return [input.face, { feature: bodyOwner(input.body), role: '' }];
			case 'edge': return [{ feature: bodyOwner(input.body), role: '' }, ...edgeSupports(input.edge)];
			case 'sketchPoint':
			case 'sketchLine':
			case 'sketch': {
				const support = project.sketches.find(sketch => sketch.id === input.id)?.support;
				return support ? [support] : [];
			}
			default: return [];
		}
	});
}

function patternSupports(feature: PatternFeature): FaceKey[] {
	if (feature.object === 'faces') return feature.faces.map(pick => pick.face);
	if (feature.object === 'features') return feature.features.map(feature => ({ feature, role: '' }));
	return [];
}

/** The faces a cutting tool lies on. */
function toolSupports(project: Project, tool: SplitBodyFeatureTool): FaceKey[] {
	if (tool.kind === 'face') return [tool.face];
	const support = tool.kind === 'sketch' && project.sketches.find(sketch => sketch.id === tool.sketch)?.support;
	return support ? [support] : [];
}

function geometrySupports(project: Project, feature: Feature): FaceKey[] {
	if (feature.kind === 'union' || feature.kind === 'combine') return [];
	if (isSheetFeature(feature)) {
		return [
			...sheetFaces(feature).map(pick => pick.face), ...sheetEdges(feature).flatMap(pick => edgeSupports(pick.edge)),
			...(feature.kind === 'trim' ? [...toolSupports(project, feature.tool),
				...feature.remove.flatMap(piece => [...piece.faces, ...piece.borders.map(border => border.face)])] : []),
		];
	}
	if (feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'flange' || feature.kind === 'hem') {
		return feature.edges.flatMap(({ edge }) => edgeSupports(edge));
	}
	if (feature.kind === 'tab_slot') return feature.joints.flatMap(({ edge, wall }) => [...edgeSupports(edge.edge), wall.face]);
	if (feature.kind === 'flat_pattern') return [feature.face.face];
	if (feature.kind === 'unfold') return [feature.face, ...feature.bends ?? []].map(pick => pick.face);
	if (feature.kind === 'refold') return [{ feature: feature.unfold, role: '' }];
	if (feature.kind === 'bend') {
		const support = project.sketches.find(sketch => sketch.id === feature.sketch)?.support;
		return support ? [support] : [];
	}
	if (feature.kind === 'shell') return feature.faces;
	if (feature.kind === 'thread') return feature.faces.flatMap(({ face, startEdge }) => [face, ...(startEdge ? edgeSupports(startEdge) : [])]);
	if (feature.kind === 'hole') return [feature.face,
		...(feature.position.kind === 'face' ? feature.position.references.flatMap(ref => edgeSupports(ref.edge)) : [])];
	if (feature.kind === 'draft') {
		return feature.neutralPlane.kind === 'face' ? [...feature.faces, feature.neutralPlane.face] : feature.faces;
	}
	if (feature.kind === 'pull') {
		return feature.faces.map(({ face }) => face);
	}
	if (feature.kind === 'remove') {
		return feature.selection.flatMap(pick => pick.kind === 'face' ? [pick.face] : []);
	}
	if (feature.kind === 'move') {
		return feature.object === 'faces' ? feature.faces.map(({ face }) => face) : [];
	}
	if (feature.kind === 'scale' || feature.kind === 'align' || feature.kind === 'cross_slot') return [];
	if (feature.kind === 'split_body') return toolSupports(project, feature.tool);
	if (feature.kind === 'mirror') {
		const keys = patternSupports(feature);
		if (feature.plane.kind === 'face') keys.push(feature.plane.face);
		return keys;
	}
	if (feature.kind === 'rectangular_pattern') {
		const keys = patternSupports(feature);
		for (const axis of [feature.axis1, feature.axis2]) {
			if (axis?.kind === 'edge') keys.push({ feature: bodyOwner(axis.body), role: '' }, ...edgeSupports(axis.edge));
		}
		return keys;
	}
	if (feature.kind === 'circular_pattern') {
		const keys = patternSupports(feature);
		if (feature.axis.kind === 'edge') keys.push({ feature: bodyOwner(feature.axis.body), role: '' }, ...edgeSupports(feature.axis.edge));
		else if (feature.axis.kind === 'face') keys.push({ feature: bodyOwner(feature.axis.body), role: '' }, feature.axis.face);
		return keys;
	}
	if (feature.kind === 'path_pattern') {
		const keys = patternSupports(feature);
		for (const item of feature.path) {
			if (item.kind === 'edge') {
				keys.push({ feature: bodyOwner(item.body), role: '' }, ...edgeSupports(item.edge));
			} else if (item.kind === 'sketch') {
				const support = project.sketches.find(sketch => sketch.id === item.sketch)?.support;
				if (support) keys.push(support);
			}
		}
		return keys;
	}
	if (feature.kind === 'primitive') return feature.support ? [feature.support] : [];
	if (feature.kind === 'step_import') return [];
	if (isCurveFeature(feature)) {
		const keys = [...featureSketchIds(feature)].flatMap(id => project.sketches.find(sketch => sketch.id === id)?.support ?? []);
		const axis = surfaceAxis(feature);
		for (const item of [...surfaceCurveRefs(feature), ...(axis ? [axis] : [])]) {
			if (item.kind === 'edge') keys.push({ feature: bodyOwner(item.body), role: '' }, ...edgeSupports(item.edge));
			else if (item.kind === 'face') keys.push(item.face);
		}
		return keys;
	}
	const keys: FaceKey[] = [];
	for (const source of feature.kind === 'pipe' ? [] : profileSources(feature)) {
		if (source.kind === 'face') {
			keys.push(source.face);
		} else {
			const support = project.sketches.find(sketch => sketch.id === source.sketch)?.support;
			if (support) keys.push(support);
		}
	}
	if (feature.kind === 'emboss') keys.push(...feature.faces);
	if (feature.kind === 'revolution') {
		const axis = feature.axis;
		if (axis.kind === 'edge') {
			keys.push({ feature: bodyOwner(axis.body), role: '' }, ...edgeSupports(axis.edge));
		} else if (axis.kind !== 'global') {
			const support = axis.kind === 'face' ? axis.face : project.sketches.find(sketch => sketch.id === axis.sketch)?.support;
			if (support) keys.push(support);
		}
	}
	if (feature.kind === 'loft' || feature.kind === 'sweep' || feature.kind === 'pipe') {
		for (const item of feature.kind === 'loft' ? feature.rails ?? [] : feature.path) {
			if (item.kind === 'edge') {
				keys.push({ feature: bodyOwner(item.body), role: '' }, ...edgeSupports(item.edge));
			} else if (item.kind === 'sketch') {
				const support = project.sketches.find(sketch => sketch.id === item.sketch)?.support;
				if (support) keys.push(support);
			}
		}
	}
	return keys;
}

export function samePathItem(a: SweepPathRef, b: SweepPathRef): boolean {
	switch (a.kind) {
		case 'sketch': return b.kind === 'sketch' && a.sketch === b.sketch && a.curve === b.curve;
		case 'edge': return b.kind === 'edge' && sameEdgePick(a, b);
		case 'construction': return b.kind === 'construction' && a.id === b.id;
	}
}

/** Whether an operation goes along a path. */
export function followsPath(feature: Feature): feature is SweepFeature | PipeFeature | SurfaceSweepFeature | PathPatternFeature {
	return feature.kind === 'sweep' || feature.kind === 'pipe' || feature.kind === 'surface_sweep' || feature.kind === 'path_pattern';
}

/** The splines of the construction that a path goes along. */
export function pathSplines(path: readonly SweepPathRef[]): Extract<SweepPathRef, { kind: 'construction' }>[] {
	return path.filter(item => item.kind === 'construction');
}

/** Whether a surface goes through splines of the construction or curves in space, not only along them. */
export function takesSplines(feature: Feature): boolean {
	return feature.kind === 'patch' || feature.kind === 'ruled' || feature.kind === 'surface_loft'
		|| ((feature.kind === 'surface_revolution' || feature.kind === 'surface_sweep') && feature.profile !== undefined);
}

/** The points, planes and splines an operation refers to. */
export function featurePointReferences(feature: Feature): PointReference[] {
	if (feature.kind === 'hole') return [...holeCenterReferences(feature.position)];
	if (feature.kind === 'move') {
		const anchors = feature.moveType === 'point_to_point' ? [feature.originAnchor, feature.targetAnchor]
			: feature.moveType === 'point_to_position' ? [feature.originAnchor] : [feature.pivotAnchor];
		return anchors.flatMap(anchor => anchor ? [anchor.reference] : []);
	}
	if (feature.kind === 'align') return [feature.from, feature.to].flatMap(side => alignSnapReferences(side.snap));
	if (feature.kind === 'mirror' && feature.plane.kind === 'construction') return [feature.plane];
	if ((feature.kind === 'split_body' || feature.kind === 'trim') && feature.tool.kind === 'construction') {
		return [{ kind: 'construction', id: feature.tool.id }];
	}
	if (feature.kind === 'boundary_fill') {
		return feature.tools.flatMap(tool => tool.kind === 'construction' ? [{ kind: 'construction' as const, id: tool.id }] : []);
	}
	if (feature.kind === 'cell_grid') return feature.anchorReference ? [feature.anchorReference] : [];
	if (feature.kind === 'loft') return pathSplines(feature.rails ?? []);
	if (isCurveFeature(feature)) return pathSplines(surfaceCurveRefs(feature));
	if (followsPath(feature)) return pathSplines(feature.path);
	return (feature.kind === 'primitive' || feature.kind === 'scale') && feature.pointReference ? [feature.pointReference] : [];
}

/** Whether anything in the part stands on a mesh, and so moves with it. */
export function usesMeshes(project: Pick<Project, 'construction' | 'features'>, reference?: number): boolean {
	const onMesh = (input: { kind: string }) => isMeshInput(input) && (reference === undefined || input.reference === reference);
	return project.construction.some(item => constructionReferences(item).some(onMesh))
		|| project.features.some(feature => featurePointInputs(project, feature).some(onMesh));
}

export function featurePointInputs(project: Pick<Project, 'construction'>, feature: Feature) {
	return pointReferenceInputs(project.construction, featurePointReferences(feature));
}

/** Raised cells that stand on no body make a body of their own, under the feature's id. */
export function cellGridCreatesBody(feature: Feature | ModelStep): boolean {
	return feature.kind === 'cell_grid' && feature.mode === 'raised' && !feature.targets.length;
}

export function bodyIdsBefore(project: Project, end: number, splitBodiesByFeature: ReadonlyMap<number, number[]>): number[] {
	const chain = new FeatureChain();
	for (const feature of project.features.slice(0, end)) {
		if (feature.suppressed) continue;
		const supports = featureSupports(project, feature);
		if (!chain.missingInput(feature, supports)) chain.add(feature, splitBodiesByFeature.get(feature.id));
	}
	return [...chain.bodies];
}

/** Whether a body is a surface before operation `end`, or undefined when only the kernel can tell. */
function surfaceKind(project: Pick<Project, 'features'>, id: number, end = project.features.length): boolean | undefined {
	const index = project.features.findIndex(feature => feature.id === bodyOwner(id));
	const owner = project.features[index];
	if (!owner) return false;
	let kind: boolean | undefined = false;
	if (isSurfaceFeature(owner) || owner.kind === 'unstitch' || owner.kind === 'offset_surface' || owner.kind === 'trim') kind = true;
	else if (owner.kind === 'stitch' || owner.kind === 'step_import') kind = undefined;
	else {
		const kinds = copySources(owner).filter(source => bodyOwner(source) !== owner.id).map(source => surfaceKind(project, source, index));
		if (kinds.length) kind = kinds.every(entry => entry === kinds[0]) ? kinds[0] : undefined;
	}
	for (const feature of project.features.slice(index + 1, end)) {
		if (feature.suppressed) continue;
		if (feature.kind === 'stitch' && feature.bodies.includes(id)) kind = undefined;
		else if (feature.kind === 'unstitch' && sheetSources(feature).includes(id)) kind = true;
	}
	return kind;
}

/** Whether a body is a surface before operation `end`, all of them by default. `built` settles what the document leaves open. */
export function isSurfaceBody(
	project: Pick<Project, 'features'>, id: number, end?: number, built: readonly Pick<BodySummary, 'id' | 'kind'>[] = [],
): boolean {
	return surfaceKind(project, id, end) ?? built.find(body => body.id === id)?.kind === 'surface';
}

/** The bodies an operation on material can take as its target. */
export function solidIdsBefore(
	project: Project, end: number,
	{ splitBodiesByFeature, bodies }: { splitBodiesByFeature: ReadonlyMap<number, number[]>; bodies: readonly Pick<BodySummary, 'id' | 'kind'>[] },
): number[] {
	return bodyIdsBefore(project, end, splitBodiesByFeature).filter(id => !isSurfaceBody(project, id, end, bodies) && !isFlatPatternBody(project, id));
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MirCAD document.');
	return value as Record<string, unknown>;
}

function id(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) {
		throw new Error('Invalid feature identifier.');
	}
	return value;
}

function readTaperAngle(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= 89.9) {
		throw new Error('Invalid extrusion taper angle.');
	}
	return value;
}

/** How far an extrusion of a profile or of curves goes. */
function readExtrusionDistances({ direction, depth, depth2, offset }: Record<string, unknown>): Omit<ExtrusionExtents, 'taperAngle' | 'taperAngle2'> {
	if (direction !== undefined && direction !== 'one' && direction !== 'two' && direction !== 'symmetric') {
		throw new Error('Invalid extrusion direction.');
	}
	const distance2 = depth2 === undefined ? 0 : depth2;
	if (typeof depth !== 'number' || depth < 0 || typeof distance2 !== 'number' || !Number.isFinite(distance2)
		|| !validExtrudeDistances(depth, direction === 'two' ? distance2 : 0)) {
		throw new Error('Invalid extrusion depth.');
	}
	const shift = offset === undefined ? 0 : offset;
	if (typeof shift !== 'number' || !Number.isFinite(shift)) throw new Error('Invalid extrusion offset.');
	return {
		depth,
		...(direction && direction !== 'one' ? { direction } : {}),
		...(depth2 !== undefined ? { depth2: distance2 } : {}),
		...(offset !== undefined ? { offset: shift } : {}),
	};
}

function snapshot(value: unknown): unknown {
	const data = object(value);
	if (!Array.isArray(data.points) || !Array.isArray(data.constraints)) throw new Error('Invalid sketch snapshot.');
	return value;
}

function name(value: unknown): string {
	if (value === undefined) return 'Sketch 1';
	if (typeof value !== 'string') throw new Error('Invalid sketch name.');
	return value.trim().slice(0, 120) || 'Sketch 1';
}

function optionalName(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string') throw new Error('Invalid item name.');
	return value.trim().slice(0, 120) || undefined;
}

function point3(value: unknown, message: string): Point3 {
	if (!Array.isArray(value) || value.length !== 3 || !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
		throw new Error(message);
	}
	return [value[0], value[1], value[2]];
}

function readEmbossSettings(feature: Record<string, unknown>): EmbossSettings {
	const { effect, depth, horizontal, vertical, angle, flip, tangentChain }: Partial<Record<keyof EmbossSettings, unknown>> = { ...defaultEmbossSettings, ...feature };
	if ((effect !== 'emboss' && effect !== 'deboss') || typeof depth !== 'number' || typeof horizontal !== 'number'
		|| typeof vertical !== 'number' || typeof angle !== 'number' || typeof flip !== 'boolean'
		|| typeof tangentChain !== 'boolean') throw new Error('Invalid Emboss settings.');
	const settings: EmbossSettings = { effect, depth, horizontal, vertical, angle, flip, tangentChain };
	const error = embossSettingsError(settings);
	if (error) throw new Error(error);
	return settings;
}

function readCellGridSettings(feature: Record<string, unknown>): CellGridSettings {
	// Projects saved before triangles, polygons, rounded corners, Free and Snap clipping,
	// suppressed cells and raised cells lack those fields: they read as the defaults.
	const { mode = 'cut', shape, clip, keepOutClip = 'same', direction, throughAll, snapInset = 0, suppressedCells = [], flip = false } = feature;
	const { pitchX = defaultCellGridSettings.pitchX, pitchY = defaultCellGridSettings.pitchY, stagger = 0, cellAngle = 0 } = feature;
	const numbers = ['cellSize', 'web', 'margin', 'angle', 'depth', 'sides', 'cornerRadius', 'seed', 'irregularity'] as const;
	const [cellSize, web, margin, angle, depth, sides = defaultCellGridSettings.sides, cornerRadius = 0,
		seed = defaultCellGridSettings.seed, irregularity = defaultCellGridSettings.irregularity] = numbers.map(key => feature[key]);
	if ((mode !== 'cut' && mode !== 'raised')
		|| (clip !== 'whole' && clip !== 'free' && clip !== 'snap')
		|| (keepOutClip !== 'same' && keepOutClip !== 'whole' && keepOutClip !== 'free' && keepOutClip !== 'snap')
		|| typeof snapInset !== 'number'
		|| !Array.isArray(suppressedCells)
		|| !suppressedCells.every(key => Array.isArray(key) && key.length === 3 && key.every(Number.isSafeInteger))
		|| !cellGridShapes.includes(shape as CellGridShape)
		|| (direction !== 'along' && direction !== 'reverse' && direction !== 'symmetric')
		|| typeof throughAll !== 'boolean'
		|| typeof flip !== 'boolean'
		|| ![pitchX, pitchY, stagger, cellAngle].every(value => typeof value === 'number' && Number.isFinite(value))
		|| ![cellSize, web, margin, angle, depth, sides, cornerRadius, seed, irregularity].every(value => typeof value === 'number' && Number.isFinite(value))) {
		throw new Error('Invalid Cell Grid settings.');
	}
	const settings: CellGridSettings = { mode, shape: shape as CellGridShape, clip, keepOutClip, direction, throughAll,
		snapInset, suppressedCells: suppressedCells.map(key => [...key] as CellGridCellKey),
		sides: sides as number, cornerRadius: cornerRadius as number, seed: seed as number, irregularity: irregularity as number,
		cellSize: cellSize as number, web: web as number, margin: margin as number, angle: angle as number, depth: depth as number,
		pitchX: pitchX as number, pitchY: pitchY as number, stagger: stagger as number, cellAngle: cellAngle as number, flip };
	const error = cellGridSettingsError(settings);
	if (error) throw new Error(error);
	return settings;
}

function region(value: unknown): RegionRef | null {
	if (value === null) return null;
	const data = object(value);
	if (typeof data.signature !== 'string' || typeof data.area !== 'number' || !Number.isFinite(data.area)) {
		throw new Error('Invalid sketch profile reference.');
	}
	const { boundary, orientedBoundary, center, index, text } = data;
	if (boundary !== undefined && (typeof boundary !== 'string' || !boundary)) {
		throw new Error('Invalid sketch profile boundary.');
	}
	if (orientedBoundary !== undefined && (typeof orientedBoundary !== 'string' || !orientedBoundary)) {
		throw new Error('Invalid sketch profile boundary.');
	}
	if (center !== undefined && (!Array.isArray(center) || center.length !== 2
		|| !center.every(value => typeof value === 'number' && Number.isFinite(value)))) {
		throw new Error('Invalid sketch profile center.');
	}
	if (index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)) {
		throw new Error('Invalid sketch profile index.');
	}
	if (text !== undefined && (typeof text !== 'string' || !text)) {
		throw new Error('Invalid sketch text profile.');
	}
	return {
		signature: data.signature, area: data.area,
		...(text === undefined ? {} : { text }),
		...(boundary === undefined ? {} : { boundary }),
		...(orientedBoundary === undefined ? {} : { orientedBoundary }),
		...(center === undefined ? {} : { center: [center[0], center[1]] }),
		...(index === undefined ? {} : { index }),
	};
}

function readDistinctFaces(values: unknown[], readFace: (value: unknown) => FaceKey): FaceKey[] {
	const faces: FaceKey[] = [];
	for (const value of values) {
		const face = readFace(value);
		if (faces.some(other => other.feature === face.feature && other.role === face.role)) {
			throw new Error('A face can only be selected once.');
		}
		faces.push(face);
	}
	return faces;
}

function readPlane(value: unknown): ProfilePlane {
	const data = object(value);
	const { axis, offset } = data;
	if (axis !== undefined) {
		if ((axis !== 'XY' && axis !== 'XZ' && axis !== 'YZ') || typeof offset !== 'number' || !Number.isFinite(offset)) {
			throw new Error('Invalid sketch plane.');
		}
		if (axis === 'XZ' && data.z_up === true) return { axis, offset, z_up: true };
		return { axis, offset };
	}
	const vector = (coordinates: unknown): Point3 => {
		if (!Array.isArray(coordinates) || coordinates.length !== 3
			|| !coordinates.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
			throw new Error('Invalid sketch plane.');
		}
		return [coordinates[0], coordinates[1], coordinates[2]];
	};
	const origin = vector(data.origin), x_dir = vector(data.x_dir), y_dir = vector(data.y_dir);
	const dot = x_dir.reduce((sum, value, index) => sum + value * y_dir[index], 0);
	if (Math.abs(Math.hypot(...x_dir) - 1) > 1e-8 || Math.abs(Math.hypot(...y_dir) - 1) > 1e-8 || Math.abs(dot) > 1e-8) {
		throw new Error('Invalid sketch plane axes.');
	}
	return { origin, x_dir, y_dir };
}

function readLinks(value: unknown): PointLink[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error('Invalid projected edge links.');
	const used = new Set<string>();
	return value.map(entry => {
		const link = object(entry);
		const edge = object(link.edge);
		if (typeof link.point !== 'string' || used.has(link.point) || typeof edge.role !== 'string'
			|| typeof link.along !== 'number' || !Number.isFinite(link.along) || link.along < 0
			|| typeof link.offset !== 'number' || !Number.isFinite(link.offset) || typeof link.wasFixed !== 'boolean') {
			throw new Error('Invalid projected edge link.');
		}
		used.add(link.point);
		return { point: link.point, edge: { feature: id(edge.feature), role: edge.role, ...readFacePlace(edge.place) },
			along: link.along, offset: link.offset, wasFixed: link.wasFixed };
	});
}

export function readSceneCamera(value: unknown): ModelCameraState {
	const data = object(value);
	const number = (entry: unknown): number => {
		if (typeof entry !== 'number' || !Number.isFinite(entry)) throw new Error('Invalid saved camera.');
		return entry;
	};
	const vector = (entry: unknown, length: number): number[] => {
		if (!Array.isArray(entry) || entry.length !== length) throw new Error('Invalid saved camera.');
		return entry.map(number);
	};
	const [px, py, pz] = vector(data.position, 3);
	const [tx, ty, tz] = vector(data.target, 3);
	const [cx, cy] = vector(data.center, 2);
	const zoom = number(data.zoom), near = number(data.near), far = number(data.far);
	if (zoom <= 0 || near < 0 || far <= near || Math.hypot(px - tx, py - ty, pz - tz) === 0) {
		throw new Error('Invalid saved camera.');
	}
	const state = {
		position: [px, py, pz] as Point3,
		target: [tx, ty, tz] as Point3,
		center: [cx, cy] as Coordinates,
		zoom, near, far, framingPlaneZ: number(data.framingPlaneZ),
	};
	if (data.projection === 'perspective' && near > 0) return { ...state, projection: 'perspective' };
	if (data.projection === 'orthographic') {
		const halfHeight = number(data.halfHeight);
		if (halfHeight > 0) return { ...state, projection: 'orthographic', halfHeight };
	}
	throw new Error('Invalid saved camera.');
}

function readProjectScene(value: unknown): ProjectScene | undefined {
	if (value === undefined) return undefined;
	const data = object(value);
	const ids = (entry: unknown, readId: (value: unknown) => number): number[] => {
		if (!Array.isArray(entry)) throw new Error('Invalid saved visibility.');
		return [...new Set(entry.map(readId))];
	};
	const layer = (entry: unknown, readId: (value: unknown) => number): SavedVisibility => {
		const { group, hidden } = object(entry);
		if (typeof group !== 'boolean') throw new Error('Invalid saved visibility.');
		return { group, hidden: ids(hidden, readId) };
	};
	const marker = data.timelineMarkerAfterId;
	return {
		camera: data.camera === undefined ? undefined : readSceneCamera(data.camera),
		bodies: layer(data.bodies, readBodyId),
		sketches: layer(data.sketches, id),
		...(data.construction === undefined ? {} : { construction: layer(data.construction, id) }),
		...(data.sections === undefined ? {} : { sections: layer(data.sections, id) }),
		...(data.references === undefined ? {} : { references: layer(data.references, id) }),
		sketchVisibilityOverrides: ids(data.sketchVisibilityOverrides, id),
		timelineMarkerAfterId: marker === null || marker === undefined ? marker : id(marker),
	};
}

function readNest(value: unknown): Nest {
	const { parts, size, gap, margin, turns, made } = object(value);
	const from = (value: unknown, least: number) => typeof value === 'number' && Number.isFinite(value) && value >= least;
	if (!Array.isArray(parts) || !Array.isArray(size) || size.length !== 2 || !size.every(side => from(side, 0) && side > 0) || !from(gap, 0) || !from(margin, 0)
		|| typeof turns !== 'string' || !Object.hasOwn(nestTurns, turns) || typeof made !== 'string') throw new Error('Invalid nest.');
	return {
		parts: parts.map(entry => {
			const { pattern, quantity } = object(entry);
			if (!Number.isInteger(quantity) || !from(quantity, 0) || quantity as number > maxNestParts) throw new Error('Invalid nest.');
			return { pattern: id(pattern), quantity: quantity as number };
		}),
		size: size as [number, number], gap: gap as number, margin: margin as number, turns: turns as NestTurns, made,
	};
}

/** Parameters a sketch snapshot carries move to the project's. */
function migrateParameters(project: ProjectFile): ProjectFile {
	const local = project.sketches.map(sketch => {
		const { parameters, ...snapshotWithoutParameters } = object(sketch.snapshot);
		sketch.snapshot = snapshotWithoutParameters;
		return readParameters(parameters);
	});
	project.parameters = mergeParameters(project.parameters, ...local);
	return project;
}

export function readProject(text: string): ProjectFile {
	return readProjectData(JSON.parse(text));
}

export function readProjectData(value: unknown): ProjectFile {
	const data = object(value);
	if (data.format !== 'mircad') throw new Error('This is not a MirCAD file.');
	const entries = data.features;
	if (data.version !== 5 || !Array.isArray(data.sketches) || !Array.isArray(entries)) {
		throw new Error('Unsupported MirCAD file version.');
	}
	const allIds = new Set<number>();
	function unique(value: unknown): number {
		const candidate = id(value);
		if (allIds.has(candidate)) throw new Error('Duplicate feature identifier.');
		allIds.add(candidate);
		return candidate;
	}
	const sketches: SketchFeature[] = data.sketches.map(value => {
		const sketch = object(value);
		const reference = sketch.support === null ? null : object(sketch.support);
		if (reference && typeof reference.role !== 'string') throw new Error('Invalid supporting face.');
		const plane = sketch.plane === undefined ? undefined : readPlane(sketch.plane);
		if (reference && plane) throw new Error('A face sketch cannot also use a separate plane.');
		const construction = sketch.constructionEdges ?? [];
		if (!Array.isArray(construction) || construction.some(key => typeof key !== 'string')) {
			throw new Error('Invalid projected edge type.');
		}
		return {
			constructionEdges: [...new Set(construction)] as string[],
			id: unique(sketch.id), name: name(sketch.name), snapshot: snapshot(sketch.snapshot), links: readLinks(sketch.links),
			support: reference ? {
				feature: id(reference.feature), role: reference.role as string, ...readFacePlace(reference.place),
				...(reference.z_up === true ? { z_up: true as const } : {}),
			} : null, plane, ...(sketch.nest === undefined ? {} : { nest: readNest(sketch.nest) }),
		};
	});
	const references = readMeshReferences(data.references, unique);
	const construction = readConstruction(data.construction, unique, new Set(references.map(entry => entry.id)));
	const sections = readSections(data.sections, unique, construction);
	const priorFeatures = new Set<number>();
	/** The body of each Unfold so far. */
	const unfolded = new Map<number, number>();
	const priorBodies = new Set<number>();
	const priorSplitFeatures = new Set<number>();
	function body(value: unknown): number {
		const candidate = readBodyId(value);
		const split = splitBodyOwner(candidate);
		if (split === undefined ? !priorBodies.has(candidate) : !priorSplitFeatures.has(split)) {
			throw new Error('An operation refers to an unknown body.');
		}
		return candidate;
	}

	function readSolidOperation(value: unknown): Operation {
		if (value !== 'new' && value !== 'join' && value !== 'cut' && value !== 'intersect') {
			throw new Error('Invalid solid operation.');
		}
		return value;
	}

	function readSolidTarget(operation: Operation, value: unknown): number | null {
		if (operation !== 'new') return body(value);
		if (value !== null) throw new Error('A new solid cannot target an existing body.');
		return null;
	}

	const features = entries.map((value): Feature => {
		const feature = object(value);
		const featureId = unique(feature.id);
		const kind = feature.kind;
		const customName = optionalName(feature.name);
		if (feature.suppressed !== undefined && typeof feature.suppressed !== 'boolean') {
			throw new Error('Invalid operation suppression state.');
		}
		const suppressed = feature.suppressed === true ? true : undefined;
		if (kind === 'step_import') {
			const records = feature.records;
			if (!Array.isArray(records) || !records.length || records.length > maxImportSolids
				|| !records.every(record => record instanceof Uint8Array)) {
				throw new Error('Missing or invalid imported STEP solid.');
			}
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			if (records.length > 1) priorSplitFeatures.add(featureId);
			return { kind, id: featureId, records: records as StepImportFeature['records'], name: customName, suppressed };
		}
		if (kind === 'union') {
			const target = body(feature.target), source = body(feature.source);
			if (target === source) throw new Error('Union requires two different bodies.');
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), target, source, suppressed };
		}
		if (kind === 'combine') {
			const target = body(feature.target);
			if (!Array.isArray(feature.tools) || !feature.tools.length) throw new Error('Combine requires at least one tool body.');
			const tools = feature.tools.map(body);
			if (tools.includes(target) || new Set(tools).size !== tools.length) throw new Error('Combine requires distinct target and tool bodies.');
			const operation = feature.operation === 'intersection' ? 'intersect' : feature.operation;
			if (operation !== 'join' && operation !== 'cut' && operation !== 'intersect') throw new Error('Invalid Combine operation.');
			const offset = feature.offset ?? 0;
			if (typeof offset !== 'number' || !Number.isFinite(offset)) throw new Error('Invalid Combine offset.');
			const keepTools = feature.keepTools ?? false;
			if (typeof keepTools !== 'boolean') throw new Error('Invalid Keep Tools setting.');
			priorFeatures.add(featureId);
			priorSplitFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}), target, tools, operation,
				offset, keepTools, suppressed,
			};
		}
		function readCuttingTool(value: unknown, operation: string): SplitBodyFeatureTool {
			const reference = object(value);
			if (reference.kind === 'body') return { kind: 'body', body: body(reference.body) };
			if (reference.kind === 'datum' && (reference.axis === 'XY' || reference.axis === 'XZ' || reference.axis === 'YZ')) {
				return { kind: 'datum', axis: reference.axis };
			} else if (reference.kind === 'construction') {
				const constructionId = id(reference.id);
				if (!construction.some(item => item.id === constructionId)) throw new Error(`${operation} refers to an unknown construction plane.`);
				let plane: SketchPlane | undefined;
				if (reference.plane !== undefined) {
					const parsed = readPlane(reference.plane);
					if ('axis' in parsed) throw new Error(`Invalid ${operation} plane.`);
					plane = parsed;
				}
				return { kind: 'construction', id: constructionId, ...(plane ? { plane } : {}), ...(optionalName(reference.name) ? { name: optionalName(reference.name) } : {}) };
			} else if (reference.kind === 'frame') {
				const frame = readPlane(reference.plane);
				if ('axis' in frame) throw new Error(`Invalid ${operation} plane.`);
				return { kind: 'frame', plane: frame, ...(optionalName(reference.name) ? { name: optionalName(reference.name) } : {}) };
			} else if (reference.kind === 'face') {
				const faceObj = object(reference.face);
				if (typeof faceObj.role !== 'string') throw new Error(`Invalid ${operation} face.`);
				return { kind: 'face', body: body(reference.body), face: { feature: id(faceObj.feature), role: faceObj.role, ...readFacePlace(faceObj.place) } };
			} else if (reference.kind === 'sketch') {
				const sketchId = id(reference.sketch);
				if (!sketches.some(entry => entry.id === sketchId)) throw new Error(`${operation} refers to an unknown sketch.`);
				if (typeof reference.curve !== 'string' || !reference.curve) throw new Error(`Invalid ${operation} sketch curve.`);
				return { kind: 'sketch', sketch: sketchId, curve: reference.curve };
			} else {
				throw new Error(`Invalid ${operation} tool.`);
			}
		}
		if (kind === 'split_body') {
			if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to split.');
			const splitBodies = feature.bodies.map(body);
			if (new Set(splitBodies).size !== splitBodies.length) throw new Error('Duplicate split body.');
			const tool = readCuttingTool(feature.tool, 'Split Body');
			if (tool.kind === 'body' && splitBodies.includes(tool.body)) throw new Error('A body cannot split itself.');
			const extendTool = feature.extendTool ?? true;
			if (typeof extendTool !== 'boolean') throw new Error('Invalid Extend Splitting Tool setting.');
			priorFeatures.add(featureId);
			priorSplitFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				bodies: splitBodies, tool, extendTool, suppressed,
			};
		}
		function readFace(value: unknown): FaceKey {
			const face = object(value);
			const feature = id(face.feature);
			if (typeof face.role !== 'string' || !priorFeatures.has(feature)) throw new Error('Invalid face dependency.');
			return { feature, role: face.role, ...readFacePlace(face.place) };
		}
		function readEdge(value: unknown): EdgeKey {
			const ref = object(value);
			if (Array.isArray(ref.faces) && ref.faces.length === 2) {
				const a = readFace(ref.faces[0]), b = readFace(ref.faces[1]);
				if (a.feature < b.feature || (a.feature === b.feature && a.role < b.role)) return { faces: [a, b] };
			}
			if (ref.face !== undefined && typeof ref.border === 'string' && ref.border) return { face: readFace(ref.face), border: ref.border };
			const { index, signature } = ref;
			if (isTopologySignature(signature)
				&& typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index <= 0xffffffff) {
				const feature = id(ref.feature);
				if (priorFeatures.has(feature)) return { feature, signature, index, ...readEdgeMiddle(ref.middle) };
			}
			throw new Error(`Invalid ${kind} edge.`);
		}
		function readFeaturePoint(value: unknown): PointReference | undefined {
			if (value === undefined) return;
			const reference = readPointReference(value);
			for (const input of pointReferenceInputs([], [reference])) {
				if (input.kind === 'construction' && !construction.some(entry => entry.id === input.id)) {
					throw new Error('Invalid construction point dependency.');
				}
				if (isMeshInput(input) && !references.some(entry => entry.id === input.reference)) throw new Error('Invalid mesh point dependency.');
				if (input.kind === 'face' || input.kind === 'faceAxis' || input.kind === 'edgePoint'
					|| input.kind === 'facePoint' || input.kind === 'faceCenter' || input.kind === 'faceAxisCenter') readFace(input.face);
				if (input.kind === 'edge' || input.kind === 'edgePoint') readEdge(input.edge);
				if ('body' in input) body(input.body);
				if (input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine') {
					const sketch = sketches.find(entry => entry.id === input.id);
					if (!sketch || (sketch.support && !priorFeatures.has(sketch.support.feature))) throw new Error('Invalid point sketch dependency.');
				}
			}
			if (reference.kind === 'construction' && !construction.some(entry => entry.id === reference.id && constructionModes[entry.mode].kind === 'point')) {
				throw new Error('Invalid construction point dependency.');
			}
			return reference;
		}
		function readSketch(value: unknown): number {
			const sketch = id(value);
			const entry = sketches.find(candidate => candidate.id === sketch);
			if (!entry || (entry.support && !priorFeatures.has(entry.support.feature))) {
				throw new Error('Invalid sketch dependency.');
			}
			return sketch;
		}
		function readCurveRef(entry: unknown, label: string): CurveRef {
			const item = object(entry);
			if (item.kind === 'sketch' && typeof item.curve === 'string') {
				return { kind: 'sketch', sketch: readSketch(item.sketch), curve: item.curve };
			}
			if (item.kind === 'edge') {
				return { kind: 'edge', body: body(item.body), edge: readEdge(item.edge) };
			}
			throw new Error(`Invalid ${label} path.`);
		}
		/** A part of a path may also be a spline of the construction. */
		function readPathItem(entry: unknown, label: string): SweepPathRef {
			const item = object(entry);
			if (item.kind !== 'construction') return readCurveRef(entry, label);
			const spline = id(item.id);
			if (!construction.some(candidate => candidate.id === spline && constructionModes[candidate.mode].kind === 'curve')) {
				throw new Error('Invalid construction spline dependency.');
			}
			return { kind: 'construction', id: spline };
		}
		function readLoftRails(entries: unknown): SweepPathRef[] {
			if (entries === undefined) return [];
			if (!Array.isArray(entries) || entries.length > 16) throw new Error('Choose at most 16 loft rails.');
			const rails = entries.map(entry => readPathItem(entry, 'Loft rail'));
			if (rails.some((rail, i) => rails.slice(0, i).some(other => samePathItem(rail, other)))) throw new Error('A loft rail is selected more than once.');
			return rails;
		}
		function readPath(entries: unknown, label: string): SweepPathRef[] {
			if (!Array.isArray(entries) || !entries.length) throw new Error(`Choose a path for ${label}.`);
			return entries.map(entry => readPathItem(entry, label));
		}
		if (kind === 'thread') {
			const rawSettings = object(feature.settings);
			const settings = readThreadSettings(rawSettings);
			const rawFaces = feature.faces === undefined ? [{
				body: feature.target, face: feature.face, startEdge: feature.startEdge,
				internal: rawSettings.internal, reverse: rawSettings.reverse,
			}] : feature.faces;
			if (!Array.isArray(rawFaces)) throw new Error('Invalid Thread face selection.');
			const faces: ThreadReference[] = rawFaces.map(value => {
				const pick = object(value);
				const { internal, reverse } = pick;
				if (typeof internal !== 'boolean' || typeof reverse !== 'boolean') throw new Error('Invalid Thread face settings.');
				return { body: body(pick.body), face: readFace(pick.face), internal, reverse,
					startEdge: pick.startEdge === undefined ? undefined : readEdge(pick.startEdge) };
			});
			const keys = new Set(faces.map(pick => JSON.stringify([pick.body, pick.face.feature, pick.face.role])));
			if (keys.size !== faces.length) throw new Error('A thread face can only be selected once.');
			const error = threadError(settings, faces);
			if (error) throw new Error(error);
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), faces, settings, suppressed };
		}
		if (kind === 'hole') {
			const target = body(feature.target);
			const face = readFace(feature.face);
			const placement = object(feature.position);
			const pair = (value: unknown): [number, number] => {
				if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite)) throw new Error('Invalid Hole placement.');
				return [value[0], value[1]];
			};
			let position: HolePlacement;
			const readCenter = (value: unknown) => {
				const ref = readFeaturePoint(value);
				if (!ref || ref.kind === 'construction' || ref.kind === 'position' || ref.kind === 'meshPoint' || !isHoleCenter(ref)) throw new Error('Invalid Hole center.');
				return ref;
			};
			if (placement.kind === 'face' && Array.isArray(placement.references) && placement.references.length <= 2) {
				position = { kind: 'face', center: pair(placement.center), references: placement.references.map(value => {
					const ref = object(value);
					const { distance } = ref;
					const normal = pair(ref.normal);
					if (typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0 || Math.abs(Math.hypot(...normal) - 1) > 1e-5) {
						throw new Error('Invalid Hole reference distance or direction.');
					}
					return { edge: readEdge(ref.edge), normal, distance };
				}), ...(placement.point === undefined ? {} : { point: readCenter(placement.point) }) };
			} else if ((placement.kind === 'points' || placement.kind === 'sketch') && Array.isArray(placement.points) && placement.points.length) {
				position = { kind: 'points', points: placement.points.map(readCenter) };
			} else throw new Error('Invalid Hole placement.');
			const settings = readHoleSettings(object(feature.settings));
			priorFeatures.add(featureId);
			return { kind, id: featureId, target, face, position, settings, suppressed, ...(customName ? { name: customName } : {}) };
		}
		if (kind === 'primitive') {
			const shape = object(feature.shape);
			const type = shape.type;
			if (typeof type !== 'string' || type === 'pipe' || !Object.hasOwn(primitiveNames, type)
				|| (type === 'coil' && (typeof shape.coilType !== 'string' || !Object.hasOwn(coilTypes, shape.coilType)
					|| typeof shape.section !== 'string' || !Object.hasOwn(coilSections, shape.section)
					|| typeof shape.clockwise !== 'boolean' || typeof shape.reverseDirection !== 'boolean'))
				|| (type === 'gear' && (typeof shape.gearType !== 'string' || !Object.hasOwn(gearTypes, shape.gearType)))) {
				throw new Error('Invalid primitive shape.');
			}
			// Coils saved before they had an angle went straight up.
			if (type === 'coil') shape.coilAngle ??= 0;
			if (type === 'gear') {
				// Gears saved before helical gears were straight and right-handed.
				shape.helix ??= 0;
				shape.hand ??= 'right';
				shape.mateTeeth ??= 30;
				shape.shaftAngle ??= 90;
				shape.starts ??= 1;
				shape.wormDiameter ??= 10;
				shape.boreType ??= 'round';
				shape.keyWidth ??= 2;
				shape.keyDepth ??= 1;
				shape.flatDepth ??= 0.5;
				shape.chamfer ??= 0;
				shape.pitchType ??= 'module';
				shape.diametralPitch ??= 24;
				shape.belt ??= 'gt2_2m';
				shape.groovePlay ??= 0;
				shape.flanges ??= 'none';
				shape.flangeHeight ??= 1.5;
				shape.flangeThickness ??= 1;
				if (typeof shape.hand !== 'string' || !Object.hasOwn(gearHands, shape.hand)) throw new Error('Invalid gear hand.');
				if (typeof shape.belt !== 'string' || !Object.hasOwn(beltProfiles, shape.belt)) throw new Error(`Unknown belt. The belts of pulleys: ${Object.keys(beltProfiles).join(', ')}.`);
				if (typeof shape.flanges !== 'string' || !Object.hasOwn(flangeEnds, shape.flanges)) throw new Error(`The flanges of a pulley are ${Object.keys(flangeEnds).join(', ')}.`);
				if (shape.mate !== undefined) {
					const mate = object(shape.mate);
					if (typeof mate.gear !== 'number' || !priorFeatures.has(mate.gear)
						|| typeof mate.position !== 'number' || !Number.isFinite(mate.position)) {
						throw new Error('A gear meshes with a gear that is missing or comes later.');
					}
					shape.mate = { gear: mate.gear, position: mate.position };
				}
			}
			const spec = shape as PrimitiveShape;
			if (!validShape(spec)) throw new Error(spec.type === 'gear' && (spec.gearType === 'pulley' || spec.gearType === 'belt') && gearError(spec) || 'Invalid primitive dimensions.');
			const operation = readSolidOperation(feature.operation);
			const target = readSolidTarget(operation, feature.target);
			const support = feature.support === null ? null : readFace(feature.support);
			const plane = feature.plane === undefined ? undefined : readPlane(feature.plane);
			const point = feature.point;
			if (Boolean(support) === Boolean(plane) || !Array.isArray(point) || point.length !== 3
				|| !point.every(coord => typeof coord === 'number' && Number.isFinite(coord))) {
				throw new Error('Invalid primitive placement.');
			}
			const coordinates = feature.planePoint;
			let planePoint: Point3 | undefined;
			if (coordinates !== undefined) {
				if (!Array.isArray(coordinates) || (coordinates.length !== 2 && coordinates.length !== 3)
					|| !coordinates.every(coord => typeof coord === 'number' && Number.isFinite(coord))) {
					throw new Error('Invalid point coordinates on the primitive plane.');
				}
				planePoint = [coordinates[0], coordinates[1], coordinates[2] ?? 0];
			}
			const pointOffset = feature.pointOffset;
			if (pointOffset !== undefined && (planePoint || typeof pointOffset !== 'number' || !Number.isFinite(pointOffset))) {
				throw new Error('Invalid primitive point offset.');
			}
			const pointReference = readFeaturePoint(feature.pointReference);
			if (pointReference && planePoint) throw new Error('Invalid primitive point reference.');
			priorFeatures.add(featureId);
			if (operation === 'new') priorBodies.add(featureId);
			return { kind, id: featureId, name: customName, suppressed, shape: spec, operation, target,
				support, plane, point: [point[0], point[1], point[2]], planePoint, pointOffset,
				...(pointReference ? { pointReference } : {}) };
		}
		if (kind === 'flat_pattern') {
			const ref = object(feature.face), { offset } = feature;
			if (!Array.isArray(offset) || offset.length !== 2 || !offset.every(value => Number.isFinite(value))
				|| (feature.kFactor !== null && !validKFactor(feature.kFactor))) throw new Error('Invalid Flat Pattern parameters.');
			const face = { body: body(ref.body), face: readFace(ref.face) };
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), face, kFactor: feature.kFactor as FromRule, offset: [offset[0], offset[1]], suppressed };
		}
		if (kind === 'unfold') {
			const { bends } = feature;
			if ((bends !== null && (!Array.isArray(bends) || !bends.length)) || (feature.kFactor !== null && !validKFactor(feature.kFactor))) throw new Error('Invalid Unfold parameters.');
			const pick = (value: unknown): FacePick => {
				const ref = object(value);
				return { body: body(ref.body), face: readFace(ref.face) };
			};
			const face = pick(feature.face), chosen = bends && (bends as unknown[]).map(pick);
			if (chosen?.some(bend => bend.body !== face.body)) throw new Error('An Unfold takes bends of one sheet.');
			priorFeatures.add(featureId);
			unfolded.set(featureId, face.body);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), face, bends: chosen, kFactor: feature.kFactor as FromRule, suppressed };
		}
		if (kind === 'refold') {
			const unfold = id(feature.unfold), sheet = unfolded.get(unfold);
			if (sheet === undefined || feature.body !== sheet) throw new Error('A Refold needs an earlier Unfold.');
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), unfold, body: sheet, suppressed };
		}
		if (kind === 'cross_slot') {
			if (!Array.isArray(feature.bodies) || feature.bodies.length < 2) throw new Error('Select two or more sheets that cross each other.');
			const bodies = feature.bodies.map(body);
			if (new Set(bodies).size !== bodies.length) throw new Error('Duplicate sheets for slots.');
			const { shape: relief, cutter } = object(feature.slotRelief);
			if (typeof feature.flip !== 'boolean' || !isSlotReliefShape(relief) || !validSheetSize(cutter)) throw new Error('Invalid Cross Slots parameters.');
			priorFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}), bodies, flip: feature.flip,
				clearance: readFromRule(feature.clearance, -maxSheetSize), slotRelief: { shape: relief, cutter }, suppressed,
			};
		}
		if (kind === 'tab_slot') {
			const { joints: refs, make, count, width, offsets, protrusion } = feature;
			if (!Array.isArray(refs) || !refs.length) throw new Error('Select at least one edge for tabs.');
			const joints = refs.map((value): TabJoint => {
				const ref = object(value), edge = object(ref.edge), wall = object(ref.wall);
				return { edge: { body: body(edge.body), edge: readEdge(edge.edge) }, wall: { body: body(wall.body), face: readFace(wall.face) } };
			});
			if (joints.some((joint, i) => joints.slice(0, i).some(other => sameEdgePick(other.edge, joint.edge)))) throw new Error('Duplicate edge for tabs.');
			if (!isTabSlotMake(make) || (count !== null && !validTabCount(count)) || (width !== null && !validSheetSize(width))
				|| !Array.isArray(offsets) || offsets.length !== 2 || !offsets.every(validFlangeOffset) || !validProtrusion(protrusion)) throw new Error('Invalid Tab & Slot parameters.');
			// Files from before these do not have them.
			const layout = feature.layout ?? 'tabs', ends = feature.ends ?? 'gaps';
			if (!isTabLayout(layout) || !isFingerEnds(ends)) throw new Error('Invalid layout of tabs.');
			const { shape: corner, size } = object(feature.tabCorners ?? defaultTabCorners()), { shape: relief, cutter } = object(feature.slotRelief ?? defaultSlotRelief());
			if (!isTabCornerShape(corner) || !validSheetSize(size)) throw new Error('Invalid corners of tabs.');
			if (!isSlotReliefShape(relief) || !validSheetSize(cutter)) throw new Error('Invalid corners of slots.');
			priorFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}), joints, make, layout, ends, count, width, offsets: [offsets[0], offsets[1]],
				protrusion, clearance: readFromRule(feature.clearance, -maxSheetSize), tabCorners: { shape: corner, size }, slotRelief: { shape: relief, cutter }, suppressed,
			};
		}
		if (kind === 'fillet' || kind === 'chamfer' || kind === 'flange' || kind === 'hem') {
			const refs = feature.edges ?? [{ body: feature.target, edge: feature.edge }];
			if (!Array.isArray(refs) || !refs.length) throw new Error(`Select at least one ${kind} edge.`);
			const edges: EdgePick[] = [];
			for (const value of refs) {
				const ref = object(value);
				const pick = { body: body(ref.body), edge: readEdge(ref.edge) };
				if (edges.some(other => sameEdgePick(other, pick))) throw new Error(`Duplicate ${kind} edge.`);
				edges.push(pick);
			}
			if (kind === 'hem') {
				// Hems had their whole bend past the edge before there was a choice.
				// They were all open before there were others.
				const { type = 'open', length, angle = defaultHemAngle, position = 'adjacent', flip, offsets } = feature;
				if (!isHemType(type) || !validSheetSize(length) || !validHemAngle(angle) || typeof flip !== 'boolean' || !isFlangePosition(position)
					|| !Array.isArray(offsets) || offsets.length !== 2 || !offsets.every(validFlangeOffset)) throw new Error('Invalid Hem parameters.');
				priorFeatures.add(featureId);
				return {
					kind, id: featureId, ...(customName ? { name: customName } : {}), edges, type, length, angle, radius: readFromRule(feature.radius),
					position, flip, offsets: [offsets[0], offsets[1]], gap: readFromRule(feature.gap, 0), suppressed,
				};
			}
			if (kind === 'flange') {
				const { length, measure, angle, position, flip, offsets, corner } = feature;
				if (!validSheetSize(length) || !validFlangeAngle(angle) || typeof flip !== 'boolean'
					|| (measure !== 'outer' && measure !== 'inner' && measure !== 'wall')
					|| !isFlangePosition(position)
					|| (corner !== null && corner !== 'miter' && corner !== 'overlap' && corner !== 'open')
					|| !Array.isArray(offsets) || offsets.length !== 2 || !offsets.every(validFlangeOffset)) throw new Error('Invalid Flange parameters.');
				priorFeatures.add(featureId);
				return {
					kind, id: featureId, ...(customName ? { name: customName } : {}), edges, length, measure, angle,
					radius: readFromRule(feature.radius), position, flip, offsets: [offsets[0], offsets[1]], gap: readFromRule(feature.gap, 0),
					corner, cornerRelief: readReliefFromRule(feature.cornerRelief), bendRelief: readReliefFromRule(feature.bendRelief), suppressed,
				};
			}
			if (kind === 'fillet') {
				const spec = feature.parameters === undefined ? { type: 'constant', radius: feature.radius } : object(feature.parameters);
				const { type } = spec;
				let parameters: FilletParameters;
				if (type === 'constant' && typeof spec.radius === 'number') parameters = { type, radius: spec.radius };
				else if (type === 'chord' && typeof spec.length === 'number') parameters = { type, length: spec.length };
				else if (type === 'variable' && typeof spec.startRadius === 'number' && typeof spec.endRadius === 'number') {
					parameters = { type, startRadius: spec.startRadius, endRadius: spec.endRadius };
				} else if (type === 'asymmetric' && typeof spec.offset1 === 'number' && typeof spec.offset2 === 'number'
					&& (spec.flip === undefined || typeof spec.flip === 'boolean')) {
					parameters = { type, offset1: spec.offset1, offset2: spec.offset2, flip: spec.flip ?? false };
				} else throw new Error('Invalid fillet radius type.');
				if (!validFilletParameters(parameters, edges.length)) throw new Error('Invalid fillet dimensions.');
				const tangentChain = feature.tangentChain ?? false;
				if (typeof tangentChain !== 'boolean') throw new Error('Invalid fillet tangent chain setting.');
				const rawCorner = feature.cornerType ?? 'rolling_ball';
				if (rawCorner !== 'rolling_ball' && rawCorner !== 'setback') {
					throw new Error('Invalid fillet corner type.');
				}
				const cornerType: FilletCornerType = rawCorner;
				priorFeatures.add(featureId);
				return { kind, id: featureId, ...(customName ? { name: customName } : {}), edges, parameters, tangentChain, cornerType, suppressed };
			}
			const spec = object(feature.parameters);
			const { type } = spec;
			let parameters: ChamferParameters;
			if (type === 'equal_distance' && typeof spec.distance === 'number') {
				parameters = { type, distance: spec.distance };
			} else if (type === 'two_distances' && typeof spec.distance1 === 'number' && typeof spec.distance2 === 'number') {
				parameters = { type, distance1: spec.distance1, distance2: spec.distance2 };
			} else if (type === 'distance_angle' && typeof spec.distance === 'number' && typeof spec.angle === 'number'
				&& (spec.flip === undefined || typeof spec.flip === 'boolean')) {
				parameters = { type, distance: spec.distance, angle: spec.angle, flip: spec.flip ?? false };
			} else throw new Error('Invalid chamfer type.');
			if (!validChamferParameters(parameters)) throw new Error('Invalid chamfer dimensions.');
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid chamfer tangent chain setting.');
			const rawCorner = feature.cornerType ?? 'miter';
			if (rawCorner !== 'miter' && rawCorner !== 'chamfer' && rawCorner !== 'blend' && rawCorner !== 'smooth_blend') {
				throw new Error('Invalid chamfer corner type.');
			}
			const cornerType: ChamferCornerType = rawCorner;
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), edges, parameters, tangentChain, cornerType, suppressed };
		}
		if (kind === 'draft') {
			const target = body(feature.target);
			if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one draft face.');
			const faces = readDistinctFaces(feature.faces, readFace);
			const reference = object(feature.neutralPlane);
			let neutralPlane: DraftNeutralPlane;
			if (reference.kind === 'face') {
				neutralPlane = { kind: 'face', body: body(reference.body), face: readFace(reference.face) };
			} else if (reference.kind === 'datum' && (reference.axis === 'XY' || reference.axis === 'XZ' || reference.axis === 'YZ')) {
				neutralPlane = { kind: 'datum', axis: reference.axis };
			} else if (reference.kind === 'frame') {
				const plane = readPlane(reference.plane);
				if ('axis' in plane) throw new Error('Invalid neutral plane.');
				neutralPlane = { kind: 'frame', plane, name: optionalName(reference.name) };
			} else throw new Error('Invalid neutral plane.');
			const angle = feature.angle;
			if (typeof angle !== 'number' || !validDraftAngle(angle) || angle === 0) throw new Error('Invalid draft angle.');
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid draft tangent chain setting.');
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), target, faces, neutralPlane,
				angle, tangentChain, suppressed };
		}
		if (kind === 'shell') {
			const target = body(feature.target);
			const rawFaces = feature.faces ?? [];
			if (!Array.isArray(rawFaces)) throw new Error('Invalid shell faces.');
			const faces = readDistinctFaces(rawFaces, readFace);
			const direction = feature.direction ?? 'inside';
			if (direction !== 'inside' && direction !== 'outside' && direction !== 'both') {
				throw new Error('Invalid shell direction.');
			}
			const insideThickness = feature.insideThickness ?? defaultShellThickness;
			const outsideThickness = feature.outsideThickness ?? defaultShellThickness;
			if (typeof insideThickness !== 'number' || !validShellThickness(insideThickness)
				|| typeof outsideThickness !== 'number' || !validShellThickness(outsideThickness)
				|| (direction === 'both' && insideThickness + outsideThickness > maxShellThickness)) {
				throw new Error('Invalid shell thickness.');
			}
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid shell tangent chain setting.');
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), target, faces,
				direction, insideThickness, outsideThickness, tangentChain, suppressed };
		}
		if (kind === 'trim') {
			const target = body(feature.target);
			const tool = readCuttingTool(feature.tool, 'Trim');
			if (toolBodies(tool).includes(target)) throw new Error('A surface cannot trim itself.');
			const { extendTool = true, remove } = feature;
			if (typeof extendTool !== 'boolean') throw new Error('Invalid Extend Tool setting.');
			if (!Array.isArray(remove) || !remove.length) throw new Error('Choose the pieces to remove.');
			const pieces = remove.map((value): RegionPick => {
				const { faces, borders, point } = object(value);
				if (!Array.isArray(faces) || !faces.length || !Array.isArray(borders)) throw new Error('Invalid piece to remove.');
				return {
					faces: faces.map(readFace),
					borders: borders.map(value => {
						const edge = readEdge(value);
						if (!('border' in edge)) throw new Error('Invalid piece to remove.');
						return edge;
					}),
					point: point3(point, 'Invalid piece to remove.'),
				};
			});
			priorFeatures.add(featureId);
			priorSplitFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), target, tool, extendTool, remove: pieces, suppressed };
		}
		if (kind === 'boundary_fill') {
			const { tools: rawTools, cells: rawCells, removeTools = false } = feature;
			if (!Array.isArray(rawTools) || !rawTools.length || !Array.isArray(rawCells) || !rawCells.length || typeof removeTools !== 'boolean') {
				throw new Error('Invalid Boundary Fill settings.');
			}
			const tools = rawTools.map((value): FillFeatureTool => {
				const tool = readCuttingTool(value, 'Boundary Fill');
				if (tool.kind === 'face' || tool.kind === 'sketch') throw new Error('Invalid Boundary Fill tool.');
				return tool;
			});
			const bodies = fillBodies(tools);
			if (new Set(bodies).size !== bodies.length) throw new Error('A body is selected twice.');
			const cells = rawCells.map((value): CellPick => {
				const { faces, point } = object(value);
				if (!Array.isArray(faces) || !faces.every(face => typeof face === 'string')) throw new Error('Invalid cell to fill.');
				return { faces, point: point3(point, 'Invalid cell to fill.') };
			});
			const operation = readSolidOperation(feature.operation);
			const target = readSolidTarget(operation, feature.target ?? null);
			priorFeatures.add(featureId);
			priorSplitFeatures.add(featureId);
			if (operation === 'new') priorBodies.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), tools, cells, operation, target, removeTools, suppressed };
		}
		if (kind === 'extend' || kind === 'untrim') {
			const common = { id: featureId, ...(customName ? { name: customName } : {}), suppressed };
			const rawEdges = feature.edges ?? [], rawFaces = feature.faces ?? [];
			if (!Array.isArray(rawEdges) || !Array.isArray(rawFaces)) throw new Error('Invalid selection of surfaces.');
			const edges: EdgePick[] = [];
			for (const value of rawEdges) {
				const ref = object(value);
				const pick: EdgePick = { body: body(ref.body), edge: readEdge(ref.edge) };
				if (edges.some(other => sameEdgePick(other, pick))) throw new Error('An edge is selected twice.');
				edges.push(pick);
			}
			const { mode } = feature;
			if (kind === 'extend') {
				const { distance } = feature;
				if (mode !== 'natural' && mode !== 'tangent' && mode !== 'perpendicular') throw new Error('Invalid Extend type.');
				if (typeof distance !== 'number' || !validExtendDistance(distance, mode)) throw new Error('Invalid Extend distance.');
				if (!edges.length) throw new Error('Select edges to extend.');
				priorFeatures.add(featureId);
				return { kind, ...common, edges, mode, distance };
			}
			if (mode !== 'all' && mode !== 'internal' && mode !== 'external' && mode !== 'manual') throw new Error('Invalid Untrim type.');
			const faces: FacePick[] = [];
			for (const value of rawFaces) {
				const ref = object(value);
				const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
				if (faces.some(other => sameFacePick(other, pick))) throw new Error('A face is selected twice.');
				faces.push(pick);
			}
			if (mode === 'manual' ? !edges.length || faces.length : !faces.length || edges.length) throw new Error('Invalid selection to untrim.');
			priorFeatures.add(featureId);
			return { kind, ...common, faces, mode, edges };
		}
		if (kind === 'stitch' || kind === 'unstitch' || kind === 'reverse_normal' || kind === 'thicken' || kind === 'offset_surface') {
			const common = { id: featureId, ...(customName ? { name: customName } : {}), suppressed };
			const rawBodies = feature.bodies ?? [], rawFaces = feature.faces ?? [];
			if (!Array.isArray(rawBodies) || !Array.isArray(rawFaces)) throw new Error('Invalid selection of surfaces.');
			const bodies = rawBodies.map(body);
			if (new Set(bodies).size !== bodies.length) throw new Error('A surface is selected twice.');
			const faces: FacePick[] = [];
			if (kind === 'unstitch' || kind === 'thicken' || kind === 'offset_surface') {
				for (const value of rawFaces) {
					const ref = object(value);
					const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
					if (bodies.includes(pick.body) || faces.some(other => sameFacePick(other, pick))) throw new Error('A face is selected twice.');
					faces.push(pick);
				}
			}
			if (!bodies.length && !faces.length) throw new Error('Select surfaces.');
			if (kind === 'stitch') {
				const tolerance = feature.tolerance ?? defaultStitchTolerance;
				if (typeof tolerance !== 'number' || !validStitchTolerance(tolerance)) throw new Error('Invalid Stitch tolerance.');
				priorFeatures.add(featureId);
				priorSplitFeatures.add(featureId);
				return { kind, ...common, bodies, tolerance };
			}
			if (kind === 'reverse_normal') {
				priorFeatures.add(featureId);
				return { kind, ...common, bodies };
			}
			if (kind === 'unstitch') {
				priorFeatures.add(featureId);
				priorSplitFeatures.add(featureId);
				return { kind, ...common, bodies, faces };
			}
			if (kind === 'offset_surface') {
				const { distance, tangentChain = false } = feature;
				if (typeof distance !== 'number' || !validOffsetDistance(distance) || typeof tangentChain !== 'boolean') throw new Error('Invalid Offset settings.');
				priorFeatures.add(featureId);
				priorSplitFeatures.add(featureId);
				priorBodies.add(featureId);
				return { kind, ...common, bodies, faces, distance, tangentChain };
			}
			const { thickness, symmetric = false } = feature;
			if (typeof thickness !== 'number' || !validThickness(thickness) || typeof symmetric !== 'boolean') throw new Error('Invalid Thicken settings.');
			const operation = readSolidOperation(feature.operation);
			const target = readSolidTarget(operation, feature.target ?? null);
			priorFeatures.add(featureId);
			priorSplitFeatures.add(featureId);
			if (operation === 'new') priorBodies.add(featureId);
			return { kind, ...common, bodies, faces, thickness, symmetric, operation, target };
		}
		if (kind === 'pull') {
			if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one pull face.');
			const faces: FacePick[] = [];
			for (const value of feature.faces) {
				const ref = object(value);
				const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
				if (faces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate pull face.');
				faces.push(pick);
			}
			if (typeof feature.distance !== 'number' || !validPullDistance(feature.distance)) {
				throw new Error('Invalid pull distance.');
			}
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), faces, distance: feature.distance, suppressed };
		}
		if (kind === 'remove') {
			if (!Array.isArray(feature.selection) || !feature.selection.length) throw new Error('Select faces or bodies to remove.');
			const selection: RemovePick[] = [];
			for (const value of feature.selection) {
				const ref = object(value);
				let pick: RemovePick;
				if (ref.kind === 'body') pick = { kind: 'body', body: body(ref.body) };
				else if (ref.kind === 'face') pick = { kind: 'face', body: body(ref.body), face: readFace(ref.face) };
				else throw new Error('Invalid Remove selection.');
				if (selection.some(other => sameRemovePick(other, pick)
					|| (other.body === pick.body && other.kind !== pick.kind))) {
					throw new Error('Overlapping Remove selection.');
				}
				selection.push(pick);
			}
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), selection, suppressed };
		}
		if (kind === 'align') {
			if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to align.');
			const alignBodies = feature.bodies.map(body);
			if (new Set(alignBodies).size !== alignBodies.length) throw new Error('Duplicate Align body.');
			const createCopy = feature.createCopy ?? false;
			if (typeof createCopy !== 'boolean') throw new Error('Invalid create copy setting.');
			const readSide = (value: unknown): AlignSide => {
				const side = readAlignSide(value);
				const { snap } = side;
				if (snap.kind === 'construction' && !construction.some(entry => entry.id === snap.id)) {
					throw new Error('Invalid Align construction dependency.');
				}
				if (snap.kind === 'point') {
					readFace(snap.reference.face);
					if (snap.reference.kind === 'edgePoint') readEdge(snap.reference.edge);
					body(snap.reference.body);
				}
				if (snap.kind === 'sketchPoint') {
					const sketch = sketches.find(entry => entry.id === snap.id);
					if (!sketch || (sketch.support && !priorFeatures.has(sketch.support.feature))) throw new Error('Invalid Align sketch dependency.');
				}
				return side;
			};
			const from = readSide(feature.from);
			const to = readSide(feature.to);
			const alignment = readAlignment(feature);
			priorFeatures.add(featureId);
			if (createCopy) {
				priorBodies.add(featureId);
				priorSplitFeatures.add(featureId);
			}
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				bodies: alignBodies, from, to, createCopy, ...alignment, suppressed, ...readCopyNames(feature),
			};
		}
		if (kind === 'move') {
			const moveObject = feature.object;
			if (moveObject !== 'bodies' && moveObject !== 'faces') throw new Error('Invalid move object.');
			const readPoint3 = (value: unknown, label: string): Point3 => {
				if (!Array.isArray(value) || value.length !== 3
					|| !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
					throw new Error(`Invalid move ${label}.`);
				}
				return [value[0], value[1], value[2]];
			};
			const pivot = readPoint3(feature.pivot, 'pivot');
			const translation = readPoint3(feature.translation, 'translation');
			const rotation = feature.rotation === undefined ? [0, 0, 0] as Point3 : readPoint3(feature.rotation, 'rotation');
			if (!validMoveVector(translation, 1e6) || !validMoveVector(rotation, 36_000)) {
				throw new Error('Invalid move transform.');
			}
			const createCopy = feature.createCopy ?? false;
			const hasLinkedMotion = feature.originAnchor !== undefined || feature.targetAnchor !== undefined;
			if (typeof createCopy !== 'boolean') throw new Error('Invalid create copy setting.');
			let moveBodies: number[] = [];
			let moveFaces: FacePick[] = [];
			if (moveObject === 'bodies') {
				if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to move.');
				moveBodies = feature.bodies.map(body);
				if (new Set(moveBodies).size !== moveBodies.length) throw new Error('Duplicate move body.');
				if (!createCopy && !hasLinkedMotion && !hasMoveMotion(translation, rotation)) throw new Error('Enter a non-zero move transform.');
			} else {
				if (createCopy) throw new Error('Copy is only supported when moving bodies.');
				if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one face to move.');
				for (const value of feature.faces) {
					const ref = object(value);
					const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
					if (moveFaces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate move face.');
					moveFaces.push(pick);
				}
				if (!hasLinkedMotion && !hasMoveMotion(translation, rotation)) throw new Error('Enter a non-zero move transform.');
			}
			let moveType: MoveType | undefined;
			if (feature.moveType !== undefined) {
				if (feature.moveType !== 'free' && feature.moveType !== 'translate' && feature.moveType !== 'rotate'
					&& feature.moveType !== 'point_to_point' && feature.moveType !== 'point_to_position') {
					throw new Error('Invalid move type.');
				}
				moveType = feature.moveType;
			}
			const originPoint = feature.originPoint === undefined ? undefined : readPoint3(feature.originPoint, 'origin point');
			const targetPoint = feature.targetPoint === undefined ? undefined : readPoint3(feature.targetPoint, 'target point');
			const readAnchor = (value: unknown): PointAnchor | undefined => {
				if (value === undefined) return;
				const anchor = object(value);
				const reference = readFeaturePoint(anchor.reference);
				if (!reference) throw new Error('Invalid move point reference.');
				return { reference, position: readPoint3(anchor.position, 'point reference') };
			};
			const pivotAnchor = readAnchor(feature.pivotAnchor);
			const originAnchor = readAnchor(feature.originAnchor);
			const targetAnchor = readAnchor(feature.targetAnchor);
			priorFeatures.add(featureId);
			if (moveObject === 'bodies' && createCopy) {
				priorBodies.add(featureId);
				priorSplitFeatures.add(featureId);
			}
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				object: moveObject as MoveObject, bodies: moveBodies, faces: moveFaces,
				pivot, translation, rotation, createCopy, ...readCopyNames(feature),
				...(moveType ? { moveType } : {}),
				...(originPoint ? { originPoint } : {}),
				...(targetPoint ? { targetPoint } : {}),
				...(pivotAnchor ? { pivotAnchor } : {}),
				...(originAnchor ? { originAnchor } : {}),
				...(targetAnchor ? { targetAnchor } : {}),
				suppressed,
			};
		}
		if (kind === 'scale') {
			if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to scale.');
			const scaleBodies = feature.bodies.map(body);
			if (new Set(scaleBodies).size !== scaleBodies.length) throw new Error('Duplicate scale body.');
			let point: Point3 | undefined;
			if (feature.point !== undefined) {
				if (!Array.isArray(feature.point) || feature.point.length !== 3
					|| !feature.point.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
					throw new Error('Invalid scale point.');
				}
				point = [feature.point[0], feature.point[1], feature.point[2]];
			}
			const scaleType = feature.scaleType ?? 'uniform';
			if (scaleType !== 'uniform' && scaleType !== 'per_axis') throw new Error('Invalid scale type.');
			const scaleFactor = feature.scaleFactor ?? 1;
			const xScale = feature.xScale ?? 1;
			const yScale = feature.yScale ?? 1;
			const zScale = feature.zScale ?? 1;
			if (typeof scaleFactor !== 'number' || typeof xScale !== 'number' || typeof yScale !== 'number' || typeof zScale !== 'number'
				|| !validScaleFactor(scaleFactor) || !validScaleFactor(xScale) || !validScaleFactor(yScale) || !validScaleFactor(zScale)
				|| !validScaleFactors(resolvedScaleFactors({ scaleType: scaleType as ScaleType, scaleFactor, xScale, yScale, zScale }))) {
				throw new Error('Invalid scale factors.');
			}
			const pointReference = readFeaturePoint(feature.pointReference);
			priorFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				bodies: scaleBodies, ...(point ? { point } : {}), ...(pointReference ? { pointReference } : {}),
				scaleType: scaleType as ScaleType,
				scaleFactor, xScale, yScale, zScale, suppressed,
			};
		}
		function readPatternSelection() {
			const patternObject = kind === 'mirror' && feature.object === undefined ? 'bodies' : feature.object;
			if (patternObject !== 'bodies' && patternObject !== 'faces' && patternObject !== 'features') {
				throw new Error('Invalid pattern object.');
			}
			let patternBodies: number[] = [];
			const patternFaces: FacePick[] = [];
			const patternFeatures: number[] = [];
			if (patternObject === 'bodies') {
				if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to pattern.');
				patternBodies = feature.bodies.map(body);
				if (new Set(patternBodies).size !== patternBodies.length) throw new Error('Duplicate pattern body.');
			} else if (patternObject === 'faces') {
				if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one face to pattern.');
				for (const value of feature.faces) {
					const ref = object(value);
					const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
					if (patternFaces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate pattern face.');
					patternFaces.push(pick);
				}
			} else {
				if (!Array.isArray(feature.features) || !feature.features.length) throw new Error('Select at least one feature to pattern.');
				for (const value of feature.features) {
					const fid = id(value);
					if (!priorFeatures.has(fid)) throw new Error('Invalid pattern feature dependency.');
					if (patternFeatures.includes(fid)) throw new Error('Duplicate pattern feature.');
					patternFeatures.push(fid);
				}
			}
			return { object: patternObject as PatternObject, bodies: patternBodies, faces: patternFaces, features: patternFeatures };
		}
		function readPatternOperation(source: PatternObject): { operation: Operation; target?: number } & CopyNames {
			const operation = feature.operation ?? 'new';
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid pattern operation.');
			}
			const target = source === 'bodies' && operation !== 'new' && feature.target != null ? body(feature.target) : null;
			priorFeatures.add(featureId);
			// A feature selection may cover entire bodies. The planner verifies the actual outputs.
			if (source === 'features' || (source === 'bodies' && operation === 'new')) {
				priorBodies.add(featureId);
				priorSplitFeatures.add(featureId);
			} else if (source === 'bodies' && operation === 'intersect') {
				priorSplitFeatures.add(featureId);
			}
			return { operation: source === 'bodies' ? operation : 'new', ...(target !== null ? { target } : {}), ...readCopyNames(feature) };
		}
		if (kind === 'mirror') {
			const selection = readPatternSelection();
			const reference = object(feature.plane);
			let plane: MirrorFeature['plane'];
			if (reference.kind === 'face') {
				plane = { kind: 'face', body: body(reference.body), face: readFace(reference.face) };
			} else if (reference.kind === 'datum' && (reference.axis === 'XY' || reference.axis === 'XZ' || reference.axis === 'YZ')) {
				plane = { kind: 'datum', axis: reference.axis };
			} else if (reference.kind === 'frame') {
				const frame = readPlane(reference.plane);
				if ('axis' in frame) throw new Error('Invalid mirror plane.');
				plane = { kind: 'frame', plane: frame, name: optionalName(reference.name) };
			} else if (reference.kind === 'construction') {
				const planeId = id(reference.id);
				if (!construction.some(entry => entry.id === planeId && constructionModes[entry.mode].kind === 'plane')) {
					throw new Error('Invalid mirror construction plane.');
				}
				plane = { kind: 'construction', id: planeId };
			} else throw new Error('Invalid mirror plane.');
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				...selection, ...readPatternOperation(selection.object),
				plane,
				suppressed,
			};
		}
		if (kind === 'rectangular_pattern') {
			const selection = readPatternSelection();
			const readPatternAxis = (raw: unknown): PatternAxis | undefined => {
				if (raw === undefined || raw === null) return undefined;
				const ref = object(raw);
				if (ref.kind === 'global' && (ref.axis === 'X' || ref.axis === 'Y' || ref.axis === 'Z')) {
					return { kind: 'global', axis: ref.axis };
				}
				if (ref.kind === 'edge') {
					return { kind: 'edge', body: body(ref.body), edge: readEdge(ref.edge) };
				}
				if (ref.kind === 'direction' && Array.isArray(ref.direction) && ref.direction.length === 3
					&& ref.direction.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
					const dir: Point3 = [ref.direction[0], ref.direction[1], ref.direction[2]];
					if (Math.hypot(...dir) < 1e-9) throw new Error('Invalid pattern axis direction.');
					return { kind: 'direction', direction: dir, ...(optionalName(ref.name) ? { name: optionalName(ref.name) } : {}) };
				}
				throw new Error('Invalid pattern axis.');
			};
			const axis1 = readPatternAxis(feature.axis1);
			const axis2 = readPatternAxis(feature.axis2);
			const direction1 = feature.direction1 ?? 'one_direction';
			const direction2 = feature.direction2 ?? 'one_direction';
			if ((direction1 !== 'one_direction' && direction1 !== 'symmetric')
				|| (direction2 !== 'one_direction' && direction2 !== 'symmetric')) {
				throw new Error('Invalid pattern direction.');
			}
			const quantity1 = feature.quantity1 ?? 3;
			const quantity2 = feature.quantity2 ?? 3;
			const spacing1 = feature.spacing1 ?? 0;
			const spacing2 = feature.spacing2 ?? 0;
			if (typeof quantity1 !== 'number' || !validPatternQuantity(quantity1)
				|| typeof quantity2 !== 'number' || !validPatternQuantity(quantity2)
				|| typeof spacing1 !== 'number' || !validPatternSpacing(spacing1)
				|| typeof spacing2 !== 'number' || !validPatternSpacing(spacing2)) {
				throw new Error('Invalid pattern quantity or spacing.');
			}
			const suppression = feature.suppression ?? false;
			if (typeof suppression !== 'boolean') throw new Error('Invalid pattern suppression setting.');
			const rawSuppressed = feature.suppressedIndices ?? [];
			if (!Array.isArray(rawSuppressed) || !rawSuppressed.every(v => typeof v === 'number' && Number.isInteger(v) && v >= 0)) {
				throw new Error('Invalid suppressed pattern instances.');
			}
			const suppressedIndices = [...new Set(rawSuppressed)];
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				...selection, ...readPatternOperation(selection.object),
				...(axis1 ? { axis1 } : {}),
				...(axis2 ? { axis2 } : {}),
				direction1: direction1 as PatternDirection, quantity1, spacing1,
				direction2: direction2 as PatternDirection, quantity2, spacing2,
				suppression, suppressedIndices,
				suppressed,
			};
		}
		if (kind === 'circular_pattern') {
			const selection = readPatternSelection();
			const axisRef = object(feature.axis);
			let axis: CircularAxis;
			if (axisRef.kind === 'global' && (axisRef.axis === 'X' || axisRef.axis === 'Y' || axisRef.axis === 'Z')) {
				axis = { kind: 'global', axis: axisRef.axis };
			} else if (axisRef.kind === 'edge') {
				axis = { kind: 'edge', body: body(axisRef.body), edge: readEdge(axisRef.edge) };
			} else if (axisRef.kind === 'face') {
				axis = { kind: 'face', body: body(axisRef.body), face: readFace(axisRef.face) };
			} else if (axisRef.kind === 'line'
				&& Array.isArray(axisRef.origin) && axisRef.origin.length === 3 && axisRef.origin.every(v => typeof v === 'number' && Number.isFinite(v))
				&& Array.isArray(axisRef.direction) && axisRef.direction.length === 3 && axisRef.direction.every(v => typeof v === 'number' && Number.isFinite(v))) {
				const origin: Point3 = [axisRef.origin[0], axisRef.origin[1], axisRef.origin[2]];
				const direction: Point3 = [axisRef.direction[0], axisRef.direction[1], axisRef.direction[2]];
				if (Math.hypot(...direction) < 1e-9) throw new Error('Invalid circular pattern axis direction.');
				axis = { kind: 'line', origin, direction, ...(optionalName(axisRef.name) ? { name: optionalName(axisRef.name) } : {}) };
			} else {
				throw new Error('Invalid circular pattern axis.');
			}
			const distribution = feature.distribution ?? 'full';
			if (distribution !== 'full' && distribution !== 'partial' && distribution !== 'symmetric') {
				throw new Error('Invalid circular pattern distribution.');
			}
			const totalAngle = feature.totalAngle ?? 180;
			const quantity = feature.quantity ?? 3;
			if (typeof quantity !== 'number' || !validCircularQuantity(quantity)
				|| typeof totalAngle !== 'number'
				|| (distribution !== 'full' && !validCircularTotalAngle(totalAngle))) {
				throw new Error('Invalid circular pattern quantity or angle.');
			}
			const suppression = feature.suppression ?? false;
			if (typeof suppression !== 'boolean') throw new Error('Invalid pattern suppression setting.');
			const rawSuppressed = feature.suppressedIndices ?? [];
			if (!Array.isArray(rawSuppressed) || !rawSuppressed.every(v => typeof v === 'number' && Number.isInteger(v) && v >= 1)) {
				throw new Error('Invalid suppressed pattern instances.');
			}
			const suppressedIndices = [...new Set(rawSuppressed)];
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				...selection, ...readPatternOperation(selection.object),
				axis, distribution: distribution as CircularDistribution, totalAngle, quantity,
				suppression, suppressedIndices,
				suppressed,
			};
		}
		if (kind === 'path_pattern') {
			const selection = readPatternSelection();
			const path = readPath(feature.path, 'Pattern on Path');
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid tangent chain setting.');
			const quantity = feature.quantity ?? 4;
			const spacing = feature.spacing ?? 10;
			const startType = feature.startType ?? 'distance';
			const startDistance = feature.startDistance ?? 0;
			const startFraction = feature.startFraction ?? 0;
			const flipDirection = feature.flipDirection ?? false;
			if (typeof flipDirection !== 'boolean') throw new Error('Invalid flip direction setting.');
			const distribution = feature.distribution ?? 'one_direction';
			const orientation = feature.orientation ?? 'identical';
			if (typeof quantity !== 'number' || !validPathPatternQuantity(quantity)
				|| typeof spacing !== 'number' || !validPathPatternSpacing(spacing)
				|| (startType !== 'distance' && startType !== 'fraction')
				|| typeof startDistance !== 'number' || !validPathStartDistance(startDistance)
				|| typeof startFraction !== 'number' || !validPathStartFraction(startFraction)
				|| (distribution !== 'one_direction' && distribution !== 'symmetric')
				|| (orientation !== 'identical' && orientation !== 'path_direction')) {
				throw new Error('Invalid pattern on path settings.');
			}
			const suppression = feature.suppression ?? false;
			if (typeof suppression !== 'boolean') throw new Error('Invalid pattern suppression setting.');
			const rawSuppressed = feature.suppressedIndices ?? [];
			if (!Array.isArray(rawSuppressed) || !rawSuppressed.every(v => typeof v === 'number' && Number.isInteger(v) && v >= 0)) {
				throw new Error('Invalid suppressed pattern instances.');
			}
			const suppressedIndices = [...new Set(rawSuppressed)];
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				...selection, ...readPatternOperation(selection.object),
				path, tangentChain, quantity, spacing,
				startType: startType as PathStartType, startDistance, startFraction,
				...(flipDirection ? { flipDirection } : {}),
				distribution: distribution as PatternDirection,
				orientation: orientation as PathOrientation,
				suppression, suppressedIndices,
				suppressed,
			};
		}
		if (kind === 'cell_grid') {
			if (!Array.isArray(feature.sources) || !feature.sources.length) throw new Error('Choose a profile for Cell Grid.');
			const sources = feature.sources.map((entry): ProfileSourceRef => {
				const src = object(entry);
				if (src.kind === 'face') return { kind: 'face', face: readFace(src.face) };
				if (src.kind !== 'sketch') throw new Error('Invalid Cell Grid profile.');
				const sketch = id(src.sketch);
				const owner = sketches.find(candidate => candidate.id === sketch);
				if (!owner || (owner.support && !priorFeatures.has(owner.support.feature))) throw new Error('Invalid sketch dependency.');
				return { kind: 'sketch', sketch, region: region(src.region) };
			});
			const rawTargets = feature.targets ?? [];
			if (!Array.isArray(rawTargets)) throw new Error('Invalid Cell Grid bodies.');
			const targets = rawTargets.map(body);
			if (new Set(targets).size !== targets.length) throw new Error('A body can only be selected once.');
			const settings = readCellGridSettings(feature);
			if (settings.mode === 'raised' && targets.length > 1) throw new Error('Raised cells stand on one body.');
			const anchorReference = readFeaturePoint(feature.anchorReference);
			const anchorPoint = feature.anchorPoint === undefined ? undefined : point3(feature.anchorPoint, 'Invalid Cell Grid anchor.');
			let cellSource: CellGridCellSource | undefined;
			if (feature.cellSource !== undefined) {
				const src = object(feature.cellSource);
				const sketch = id(src.sketch);
				const owner = sketches.find(candidate => candidate.id === sketch);
				if (src.kind !== 'sketch' || !owner || (owner.support && !priorFeatures.has(owner.support.feature))) throw new Error('Invalid Cell Grid cell profile.');
				cellSource = { kind: 'sketch', sketch, region: region(src.region) };
			}
			priorFeatures.add(featureId);
			if (settings.mode === 'raised' && !targets.length) priorBodies.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), sources, targets, ...settings,
				...(anchorPoint ? { anchorPoint } : {}), ...(anchorReference ? { anchorReference } : {}),
				...(cellSource ? { cellSource } : {}), suppressed };
		}
		if (kind === 'emboss') {
			if (!Array.isArray(feature.sources) || !feature.sources.length) throw new Error('Choose a sketch profile to emboss.');
			const sources = feature.sources.map((entry): EmbossFeature['sources'][number] => {
				const src = object(entry);
				if (src.kind !== 'sketch') throw new Error('Invalid Emboss profile.');
				const sketch = id(src.sketch);
				const owner = sketches.find(candidate => candidate.id === sketch);
				if (!owner || (owner.support && !priorFeatures.has(owner.support.feature))) throw new Error('Invalid sketch dependency.');
				return { kind: 'sketch', sketch, region: region(src.region) };
			});
			const target = body(feature.target);
			// Projects saved before an emboss took several faces have one.
			const chosen = feature.faces ?? [feature.face];
			if (!Array.isArray(chosen) || !chosen.length) throw new Error('Choose a face to emboss.');
			const faces = chosen.map(readFace);
			const settings = readEmbossSettings(feature);
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), sources, target, faces, ...settings, suppressed };
		}
		if (kind !== 'extrusion' && kind !== 'bend' && kind !== 'contour_flange' && kind !== 'surface_extrusion' && kind !== 'surface_revolution' && kind !== 'patch' && kind !== 'ruled'
			&& kind !== 'surface_loft' && kind !== 'surface_sweep' && kind !== 'revolution' && kind !== 'loft' && kind !== 'sweep' && kind !== 'pipe') throw new Error('Invalid operation.');
		function readAxis(value: unknown): AxisRef {
			const ref = object(value);
			if (ref.kind === 'face' && (ref.intersection === undefined || typeof ref.intersection === 'boolean')
				&& (ref.boundary === undefined || typeof ref.boundary === 'string')) {
				return { kind: 'face', face: readFace(ref.face), ...(ref.intersection ? { intersection: true } : {}),
					...(ref.boundary ? { boundary: ref.boundary } : {}) };
			}
			if (ref.kind === 'line' && typeof ref.line === 'string') {
				return { kind: 'line', sketch: readSketch(ref.sketch), line: ref.line };
			}
			if (ref.kind === 'edge') {
				return { kind: 'edge', body: body(ref.body), edge: readEdge(ref.edge) };
			}
			if (ref.kind === 'global' && (ref.axis === 'X' || ref.axis === 'Y' || ref.axis === 'Z')) return { kind: 'global', axis: ref.axis };
			throw new Error('Invalid axis.');
		}
		function readRevolution(value: Record<string, unknown>): Pick<RevolutionFeature, 'axis' | 'extent' | 'direction' | 'angle' | 'angle2'> {
			const { extent, direction, angle, angle2 } = value;
			if ((extent !== 'partial' && extent !== 'full')
				|| (direction !== 'one' && direction !== 'two' && direction !== 'symmetric')
				|| typeof angle !== 'number' || !Number.isFinite(angle)
				|| typeof angle2 !== 'number' || !Number.isFinite(angle2)) {
				throw new Error('Invalid Revolve parameters.');
			}
			if (!revolutionAngles(extent, direction, angle, angle2)) throw new Error('Invalid Revolve angles.');
			return { axis: readAxis(value.axis), extent, direction, angle, angle2 };
		}
		function readSweepShape({ orientation = 'parallel', twist = 0, endScale = 1 }: Record<string, unknown>): Pick<SweepFeature, 'orientation' | 'twist' | 'endScale'> {
			if ((orientation !== 'parallel' && orientation !== 'perpendicular') || typeof twist !== 'number' || !validSweepTwist(twist)
				|| typeof endScale !== 'number' || !validSweepScale(endScale)) throw new Error('Invalid Sweep parameters.');
			return { orientation, twist, endScale };
		}
		if (kind === 'patch' || kind === 'ruled' || kind === 'surface_loft') {
			const common = { id: featureId, ...(customName ? { name: customName } : {}), suppressed };
			let made: PatchFeature | RuledFeature | SurfaceLoftFeature;
			if (kind === 'patch') {
				if (!Array.isArray(feature.boundary) || !feature.boundary.length) throw new Error('Choose a boundary for Patch.');
				made = { kind, ...common, boundary: feature.boundary.map((entry): PatchSide => {
					const { continuity = 'g0', weight = 1 } = object(entry);
					if ((continuity !== 'g0' && continuity !== 'g1' && continuity !== 'g2')
						|| typeof weight !== 'number' || !validPatchWeight(weight)) throw new Error('Invalid Patch continuity.');
					return { ...readPathItem(entry, 'Patch'), ...patchSideSettings(continuity, weight) };
				}) };
			} else if (kind === 'surface_loft') {
				if (!Array.isArray(feature.profiles) || feature.profiles.length < 2) throw new Error('Choose at least two profiles for Loft.');
				const rails = readLoftRails(feature.rails);
				made = { kind, ...common, profiles: feature.profiles.map(profile => readPath(profile, 'Loft')), ...(feature.rails === undefined ? {} : { rails }) };
			} else {
				const { mode, distance, angle = 0, alternate = false } = feature;
				if ((mode !== 'normal' && mode !== 'tangent' && mode !== 'direction') || typeof distance !== 'number' || typeof angle !== 'number'
					|| !validRuled(distance, angle) || typeof alternate !== 'boolean') throw new Error('Invalid Ruled parameters.');
				made = {
					kind, ...common, edges: readPath(feature.edges, 'Ruled'), mode, distance, angle,
					...(alternate ? { alternate } : {}), ...(mode === 'direction' ? { axis: readAxis(feature.axis) } : {}),
				};
			}
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return made;
		}
		if (kind === 'bend') {
			const { curve, angle, line, otherSide, flip } = feature;
			if (typeof curve !== 'string' || !curve) throw new Error('Choose the line of the bend.');
			if (!validFlangeAngle(angle) || (line !== 'start' && line !== 'center' && line !== 'end')
				|| typeof otherSide !== 'boolean' || typeof flip !== 'boolean'
				|| (feature.kFactor !== null && !validKFactor(feature.kFactor))) throw new Error('Invalid Bend parameters.');
			const target = body(feature.body), sketch = readSketch(feature.sketch), radius = readFromRule(feature.radius);
			priorFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}), body: target, sketch, curve, angle, radius,
				kFactor: feature.kFactor as FromRule, line, otherSide, flip, suppressed,
			};
		}
		if (kind === 'contour_flange' || kind === 'surface_extrusion' || kind === 'surface_revolution' || kind === 'surface_sweep') {
			const readProfile = (): { sketch: number; curves: string[] } => {
				const sketch = readSketch(feature.sketch);
				const { curves } = feature;
				if (!Array.isArray(curves) || !curves.length || !curves.every((curve): curve is string => typeof curve === 'string' && curve !== '')
					|| new Set(curves).size !== curves.length) throw new Error(kind === 'contour_flange' ? 'Choose the sketch curves of the sheet.' : 'Choose the sketch curves of the surface.');
				return { sketch, curves };
			};
			/** Revolve and Sweep also take body edges and splines of the construction as the profile. */
			const readSurfaceProfile = (): SurfaceProfile => {
				const { profile } = feature;
				if (profile === undefined) return readProfile();
				const wrong = () => new Error('Choose the edges and splines of the surface.');
				if (!Array.isArray(profile) || !profile.length || feature.sketch !== null || !Array.isArray(feature.curves) || feature.curves.length) throw wrong();
				const items = profile.map((entry): SpatialCurveRef => {
					const item = readPathItem(entry, 'surface');
					if (item.kind === 'sketch') throw wrong();
					return item;
				});
				if (items.some((item, i) => items.findIndex(other => samePathItem(item, other)) !== i)) throw wrong();
				return { sketch: null, curves: [], profile: items };
			};
			if (kind === 'contour_flange') {
				const profile = readProfile();
				const { length, symmetric, flipSide, reverse } = feature;
				if (!validSheetSize(length) || typeof symmetric !== 'boolean' || typeof flipSide !== 'boolean' || typeof reverse !== 'boolean') {
					throw new Error('Invalid Contour Flange parameters.');
				}
				const thickness = readFromRule(feature.thickness), radius = readFromRule(feature.radius);
				priorFeatures.add(featureId);
				priorBodies.add(featureId);
				return { kind, id: featureId, ...(customName ? { name: customName } : {}), ...profile, thickness, radius, length, symmetric, flipSide, reverse, suppressed };
			}
			if (kind === 'surface_revolution') {
				const profile = readSurfaceProfile();
				const turn = readRevolution(feature);
				priorFeatures.add(featureId);
				priorBodies.add(featureId);
				return { kind, id: featureId, ...(customName ? { name: customName } : {}), ...profile, ...turn, suppressed };
			}
			if (kind === 'surface_sweep') {
				const profile = readSurfaceProfile();
				const path = readPath(feature.path, 'Sweep');
				const { chainSelection = true } = feature;
				if (typeof chainSelection !== 'boolean') throw new Error('Invalid Chain Selection setting.');
				const shape = readSweepShape(feature);
				priorFeatures.add(featureId);
				priorBodies.add(featureId);
				return { kind, id: featureId, ...(customName ? { name: customName } : {}), ...profile, path, chainSelection, ...shape, suppressed };
			}
			const profile = readProfile();
			const { reverse } = feature;
			if (typeof reverse !== 'boolean') throw new Error('Invalid extrusion direction.');
			const distances = readExtrusionDistances(feature);
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), ...profile, ...distances, reverse, suppressed };
		}
		let sketchId: number | null = null;
		let face: FaceKey | null | undefined;
		let sources: ProfileSourceRef[] | undefined;
		if (Array.isArray(feature.sources) && feature.sources.length) {
			sources = feature.sources.map((entry): ProfileSourceRef => {
				const src = object(entry);
				if (src.kind === 'face') return { kind: 'face', face: readFace(src.face) };
				if (src.kind === 'sketch') return { kind: 'sketch', sketch: readSketch(src.sketch), region: region(src.region) };
				throw new Error('Invalid profile source.');
			});
		}
		if (kind === 'sweep' || kind === 'pipe') {
			const label = kind === 'sweep' ? 'Sweep' : 'Pipe';
			const path = readPath(feature.path, label);
			const chainSelection = feature.chainSelection ?? true;
			if (typeof chainSelection !== 'boolean') throw new Error('Invalid Chain Selection setting.');
			if (kind === 'pipe') {
				const operation = readSolidOperation(feature.operation);
				const target = readSolidTarget(operation, feature.target);
				const { diameter, wall } = feature;
				if (typeof diameter !== 'number' || (wall !== null && typeof wall !== 'number') || !validPipe(diameter, wall)) {
					throw new Error('Invalid Pipe dimensions.');
				}
				priorFeatures.add(featureId);
				if (operation === 'new') priorBodies.add(featureId);
				return { kind, id: featureId, name: customName, suppressed, path, chainSelection, diameter, wall, operation, target };
			}
			if (!sources?.length) throw new Error('Choose a profile for Sweep.');
			const shape = readSweepShape(feature);
			const operation = feature.operation;
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid Sweep parameters.');
			}
			if (operation === 'new' && feature.target !== null) throw new Error('A new solid cannot target an existing body.');
			const target = operation === 'new' ? null : body(feature.target);
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				suppressed, sources, path, chainSelection, ...shape, operation, target,
			};
		}
		if (kind === 'loft') {
			const rails = readLoftRails(feature.rails);
			if (!sources || sources.length < 2) throw new Error('Choose at least two profiles for Loft.');
			const operation = feature.operation;
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid Loft operation.');
			}
			if (operation === 'new' && feature.target !== null) throw new Error('A new solid cannot target an existing body.');
			const target = operation === 'new' ? null : body(feature.target);
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				suppressed, sources, ...(feature.rails === undefined ? {} : { rails }), operation, target,
			};
		}
		if (kind === 'revolution') {
			if (!sources?.length) throw new Error('Choose a profile for Revolve.');
			const operation = feature.operation;
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid Revolve parameters.');
			}
			const turn = readRevolution(feature);
			if (operation === 'new' && feature.target !== null) throw new Error('A new solid cannot target an existing body.');
			const target = operation === 'new' ? null : body(feature.target);
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				suppressed, sources, ...turn, operation, target,
			};
		}
		if (sources) {
			const first = sources[0];
			if (first.kind === 'sketch') {
				sketchId = first.sketch;
			} else {
				face = first.face;
			}
		} else if (feature.sketch === null) {
			const faceObj = object(feature.face);
			if (typeof faceObj.role !== 'string') throw new Error('Invalid extruded face.');
			face = { feature: id(faceObj.feature), role: faceObj.role, ...readFacePlace(faceObj.place) };
			if (!priorFeatures.has(face.feature)) throw new Error('Invalid extrusion face dependency.');
		} else {
			sketchId = id(feature.sketch);
			const sketch = sketches.find(candidate => candidate.id === sketchId);
			if (!sketch || (sketch.support && !priorFeatures.has(sketch.support.feature))) {
				throw new Error('Invalid sketch dependency.');
			}
		}
		const operation = feature.operation;
		if ((operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect')
			|| typeof feature.reverse !== 'boolean') throw new Error('Invalid extrusion operation.');
		let target: number | null = null;
		if (operation !== 'new') target = body(feature.target);
		else if (feature.target !== null) throw new Error('A new solid cannot target an existing body.');
		const { sheet } = feature;
		if (sheet !== undefined && ((sheet !== 'rule' && sheet !== 'own') || operation !== 'new')) throw new Error('Invalid Base Flange.');
		priorFeatures.add(featureId);
		priorBodies.add(featureId);
		priorSplitFeatures.add(featureId);
		const taperAngle = readTaperAngle(feature.taperAngle);
		const distances = readExtrusionDistances(feature);
		const taperAngle2 = readTaperAngle(feature.taperAngle2);
		const firstRegion = sources?.[0]?.kind === 'sketch'
			? sources[0].region
			: sketchId === null ? null : region(feature.region);
		return {
			kind, id: featureId,
			...(customName ? { name: customName } : {}),
			...(sheet ? { sheet } : {}),
			sketch: sketchId,
			...(face ? { face } : {}),
			...(sources ? { sources } : {}),
			operation, target, suppressed,
			...distances,
			...(taperAngle !== undefined ? { taperAngle } : {}),
			...(taperAngle2 !== undefined ? { taperAngle2 } : {}),
			reverse: feature.reverse,
			region: firstRegion,
		};
	});
	if (sketches.some(sketch => sketch.support && !priorFeatures.has(sketch.support.feature))) {
		throw new Error('A sketch refers to an unknown operation.');
	}
	let bodyNames: Record<number, string> | undefined;
	if (data.bodyNames !== undefined) {
		for (const [key, value] of Object.entries(object(data.bodyNames))) {
			const bodyId = readBodyId(Number(key));
			const custom = optionalName(value);
			if (custom && custom !== defaultBodyName(bodyId)) {
				(bodyNames ??= {})[bodyId] = custom;
			}
		}
	}
	let bodyMaterials: Record<number, number> | undefined;
	if (data.bodyMaterials !== undefined) {
		for (const [key, value] of Object.entries(object(data.bodyMaterials))) {
			const bodyId = readBodyId(Number(key));
			if (!isMaterialId(value)) throw new Error('Invalid body material.');
			(bodyMaterials ??= {})[bodyId] = value;
		}
	}
	for (const [index, feature] of features.entries()) {
		const expressions = readExpressions(object(entries[index]).expressions, featureInputIds(feature));
		if (expressions) feature.expressions = expressions;
	}
	let timelineOrder: number[] | undefined;
	if (data.timelineOrder !== undefined) {
		if (!Array.isArray(data.timelineOrder)) throw new Error('Invalid timeline order.');
		const timelineIds = new Set<number>([
			...sketches.map(sketch => sketch.id),
			...construction.map(item => item.id),
			...features.map(feature => feature.id),
		]);
		const seen = new Set<number>();
		timelineOrder = [];
		for (const entry of data.timelineOrder) {
			const entryId = id(entry);
			if (!timelineIds.has(entryId) || seen.has(entryId)) throw new Error('Invalid timeline order.');
			seen.add(entryId);
			timelineOrder.push(entryId);
		}
	}
	// Operations that follow the rule always have one to follow.
	const sheetRule = readSheetRule(data.sheetRule) ?? (features.some(followsSheetRule) ? defaultSheetRule() : undefined);
	const groups = data.groups !== undefined ? readItemGroups(data.groups) : undefined;
	pruneNests({ sketches, features });
	return migrateParameters({
		...emptyProject(),
		sketches,
		features,
		construction,
		sections,
		...(sheetRule ? { sheetRule } : {}),
		...(references.length ? { references } : {}),
		parameters: readParameters(data.parameters),
		...(timelineOrder?.length ? { timelineOrder } : {}),
		...(bodyNames ? { bodyNames } : {}),
		...(bodyMaterials ? { bodyMaterials } : {}),
		...(groups?.length ? { groups } : {}),
		scene: readProjectScene(data.scene),
	});
}

function canonicalRegionSignature(signature: string): string {
	const [outer, ...holes] = signature.split('|').map(loop => loop === 'arc,arc' ? 'arc' : loop);
	return [outer, ...holes.sort()].join('|');
}

function disambiguateRegions(state: SketchState, candidates: Region[], ref: RegionRef): Region | undefined {
	let matching = candidates;
	if (ref.center && matching.length > 1) {
		// Regions with the same boundary types and area can still be far apart.
		const [x, y] = ref.center;
		const scored = matching.map(region => {
			const [cx, cy] = profileCentroid2D(region.profile);
			return { region, distance: Math.hypot(x - cx, y - cy) };
		});
		const closest = Math.min(...scored.map(candidate => candidate.distance));
		matching = scored.filter(candidate => candidate.distance - closest < 1e-6).map(candidate => candidate.region);
		if (matching.length === 1) return matching[0];
	}
	// Prefer an exact saved area before considering approximate matches.
	const exact = matching.filter(region => region.area === ref.area);
	const best = exact.length ? exact : matching.filter(region => Math.abs(region.area - ref.area) < 1e-6);
	if (best.length === 1) return best[0];
	const indexed = ref.index === undefined ? undefined : state.regions[ref.index];
	return indexed && best.includes(indexed) ? indexed : undefined;
}

/** The curve IDs of a region's `boundary` or `orientedBoundary`, every ring together. */
function boundaryPieces(boundary: string, signed: boolean): Set<string> {
	return new Set(boundary.split(/[|,]/).filter(Boolean).map(id => signed ? id : id.replace(/^[+-]/, '')));
}

/**
 * The region the saved curves still bound, after curves were added around it or taken away:
 * a fillet or a chamfer at a corner, a notch, a hole inside it. A region takes the saved curves
 * only on the side the saved one lay, so the region across a curve never takes its place.
 * Undefined when no region keeps half the saved curves, or two keep as much and lie as near.
 */
function overlappingRegion(regions: readonly Region[], ref: RegionRef): Region | undefined {
	const signed = Boolean(ref.orientedBoundary) && regions.every(region => region.orientedBoundary);
	const savedBoundary = signed ? ref.orientedBoundary : ref.boundary ?? ref.orientedBoundary;
	if (!savedBoundary) return undefined;
	const saved = boundaryPieces(savedBoundary, signed);
	if (!saved.size) return undefined;
	const scored = regions.flatMap(region => {
		const boundary = signed ? region.orientedBoundary : region.boundary ?? region.orientedBoundary;
		if (!boundary) return [];
		const pieces = boundaryPieces(boundary, signed);
		const shared = [...saved].filter(id => pieces.has(id)).length;
		const kept = shared / saved.size;
		return kept < 0.5 ? [] : [{ region, kept, overlap: shared / (saved.size + pieces.size - shared) }];
	}).sort((a, b) => b.kept - a.kept || b.overlap - a.overlap);
	if (!scored.length) return undefined;
	const [best] = scored;
	const tied = scored.filter(entry => entry.kept === best.kept && entry.overlap === best.overlap);
	if (tied.length === 1) return best.region;
	if (!ref.center) return undefined;
	// Pieces of a profile cut in two keep the same share of it: only a clearly nearer one is it.
	const [x, y] = ref.center;
	const distances = tied.map(({ region }) => {
		const [cx, cy] = profileCentroid2D(region.profile);
		return { region, distance: Math.hypot(x - cx, y - cy) };
	}).sort((a, b) => a.distance - b.distance);
	const tolerance = 1e-3 * Math.sqrt(Math.abs(ref.area));
	return distances[0].distance + tolerance < distances[1].distance ? distances[0].region : undefined;
}

/** Whether a region of the same kinds of curves lies where the saved one did, as a profile drawn anew. */
function nearSavedRegion(region: Region, ref: RegionRef): boolean {
	if (!ref.center) return true;
	const size = Math.sqrt(Math.abs(ref.area));
	const [x, y] = ref.center;
	const [cx, cy] = profileCentroid2D(region.profile);
	return Math.hypot(x - cx, y - cy) <= 0.05 * size && Math.abs(region.area - ref.area) <= 0.05 * Math.abs(ref.area);
}

/** The regions `ref` stands for: one, or for a text every part of it. */
export function resolvedRegions(state: SketchState | undefined, ref: RegionRef | null): Region[] {
	const text = ref ? ref.text : state?.regions[0]?.text;
	if (state && text) return state.regions.filter(region => region.text === text);
	const region = resolvedRegion(state, ref);
	return region ? [region] : [];
}

/** The one region bounded by sketch curves that `ref` stands for, so never a part of a text. */
export function resolvedRegion(state: SketchState | undefined, ref: RegionRef | null): Region | undefined {
	if (!state || ref?.text) return undefined;
	const regions = state.regions.filter(region => !region.text);
	if (ref === null) return regions[0];
	if (ref.orientedBoundary) {
		const same = regions.filter(region => region.orientedBoundary === ref.orientedBoundary);
		if (same.length === 1) return same[0];
		if (same.length > 1) return disambiguateRegions(state, same, ref);
	}
	if (ref.boundary) {
		const same = regions.filter(region => region.boundary === ref.boundary);
		if (same.length === 1) return same[0];
		if (same.length > 1) return disambiguateRegions(state, same, ref);
	}
	if (ref.boundary || ref.orientedBoundary) {
		const overlapping = overlappingRegion(regions, ref);
		if (overlapping) return overlapping;
	}
	let matching = regions.filter(region => region.signature === ref.signature);
	if (!matching.length) {
		const canonical = canonicalRegionSignature(ref.signature);
		matching = regions.filter(region => region.signature === canonical);
	}
	// The saved curves are gone: a profile of the same kinds of curves is it only where it was.
	if (ref.boundary || ref.orientedBoundary) matching = matching.filter(region => nearSavedRegion(region, ref));
	if (matching.length === 1) return matching[0];
	if (matching.length > 1) return disambiguateRegions(state, matching, ref);
	return undefined;
}
