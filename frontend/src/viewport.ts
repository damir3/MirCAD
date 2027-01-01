import { bodyGeometry, useStepColors } from './bodyGeometry';
import type { InspectorPopup, PopupTool } from './inspectorPopup';
import { planeFromNormal, planeNormal, surfacePoint, type ConstructionInput, type ConstructionPickMode, type PlaneInput, type ConstructionPreview, type Segment, type PointReference, type SnapPointReference, type SplineGeometry } from './construction';
import { datumFrame, faceIndex, faceIndices, splinePoints } from './modelInputs';
import { createConstructionGizmo, type ConstructionDisplay, type SplineDrawing } from './constructionGizmo';
import type { SplinePlace } from './splineCurve';
import { createSplineHandleGizmo } from './splineHandleGizmo';
import { enclosingMeasureCenter, measureCenterPreview, pickMeasureCenter } from './measureCenter';
import type { SketchReferenceSource } from './sketchReferences';
import type { SectionView } from './sketchSections';
import { bodyPointReference, bodySnapPoints, isCircularLoop, meshEdgePoints, profileMeshCenter, resolveBodyPoint, resolveSketchPoint, sketchSnapPoints, triangleCenter } from './constructionSnap';
import { createMeasureOverlay } from './measureOverlay';
import { alignSnapFrame, alignSnapLabel, type AlignFrameSources } from './align';
import { faceCandidate, nearestCandidate, type AlignCandidate } from './alignSnapPicker';
import { createSnapPoints } from './snapPoints';
import { identityFrame, type Frame } from './assembly';
import { createFrameMarkers, type FrameMarker } from './frameMarkers';
import { planeFrame, referenceFrame, type MeshBody } from './snapFrames';
import type { MeasureAnnotation, MeasureFilter, MeasureTarget } from './measureProtocol';
import {
	AgXToneMapping, Box3, type Object3D, BufferAttribute, Float32BufferAttribute, BufferGeometry, CanvasTexture, DirectionalLight, EdgesGeometry, EquirectangularReflectionMapping, Euler, Group,
	EqualStencilFunc, HemisphereLight, IncrementStencilOp, Line3, LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, Points, PointsMaterial,
	DoubleSide, FrontSide, OrthographicCamera, PerspectiveCamera, Plane, PlaneGeometry, Raycaster, Scene, Sprite, SpriteMaterial, SRGBColorSpace, Triangle, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import studioEnvironmentUrl from './assets/sky.hdr?url';
import { bodyOutlineMaterial, setBodyOutline } from './bodyOutline';
import { addOpenEdges, copyOpenEdges, SheetMaterials } from './sheetDisplay';
import { OutlinedLineSegments, type OutlinedLineStyle } from './outlinedLines';
import { anchorCameraOrbit, applySketchTransitionCamera, cameraDirectionFrom, captureModelCameraFrame, captureSketchCameraFrame, fitCamera, interpolateCameraFit, interpolateCameraOrbit, setOrthographicFrustum, setPerspectiveFrustum, worldPerPixelAt, type CameraProjection, type CameraTransitionFrame, type FitPositions, type ModelCameraState, type SketchTransitionTarget, type ViewportCamera } from './camera';
import { coplanarPlanes, createExtrudeGizmo, profileToWorldGeometry, type ExtrudeGizmoState, type ExtrudeSide } from './extrudeGizmo';
import type { ArrowControl } from './arrowGizmo';
import { BendLines, NestLines } from './flatDisplay';
import type { DrawnPattern } from './flatDxf';
import { createTabSlotGizmo, type TabSlotGizmoKey, type TabSlotGizmoState } from './tabSlotGizmo';
import { createFlangeGizmo, type FlangeGizmoChange, type FlangeGizmoState } from './flangeGizmo';
import { createChamferGizmo, type ChamferGizmoState } from './chamferGizmo';
import { createCircularPatternGizmo, type CircularPatternGizmoState } from './circularPatternGizmo';
import { createPathPatternGizmo, type PathPatternGizmoState } from './pathPatternGizmo';
import { createFilletGizmo, type FilletGizmoState } from './filletGizmo';
import { createCoilGizmo, type CoilGizmoKey, type CoilGizmoState } from './coilGizmo';
import { createDraftGizmo, type DraftGizmoState } from './draftGizmo';
import { PatternGhosts, type PatternGhostRequest } from './patternGhosts';
import { createPatternGizmo, type PatternCheckboxItem } from './patternGizmo';
import { createPullGizmo, type PullGizmoState } from './pullGizmo';
import { createRevolveGizmo, type RevolveGizmoState } from './revolveGizmo';
import { createTransformGizmo, type TransformGizmoState } from './transformGizmo';
import { sectionClipPlane, sectionViewClipPlane, type ResolvedSection } from './section';
import { SectionRenderer, type SectionRenderBody } from './sectionRenderer';
import { GtaoPipeline } from './gtao';
import type { BodyMaterial } from './materials';
import { TriplanarTextureManager, type TriplanarUniforms } from './textures';
import { attachThreadNormals } from './threadNormals';
import { createOverlapLayer, type Overlap } from './overlapLayer';
import { createComparisonLayer, signedDistance, type ComparisonView } from './comparisonLayer';
import { createAnalysisLayer, type AnalysisView } from './analysisLayer';
import { applyViewportCssStyles, operationColor, resolveColor, resolveNumber, VIEWPORT_STYLES } from './styles';
import { isSheetTool, type SheetTool } from './sheetToolController';
import { faceAxisSegment, globalAxisDirection, maxShellThickness, sameEdge, sameEdgePick, sketchAxisLines, sketchCurves, sketchPoint, type BodyPick, type ChamferParameters, type CombineOperation, type DatumAxis, type DisplayBody, type DisplaySketch, type EdgeKey, type EdgePick, type EdgeToolPreviewBody, type FaceAxis, type FilletParameters, type FlatPattern, type GlobalAxis, type MirrorPreviewBody, type ModelMesh, type Operation, type Point3, type PullPreviewBody, type ShellSide, type SketchPlane, type SplitBodyPreviewBody } from './modelProtocol';
import { edgePathCurve, smoothChain, type Path, type PathCurve } from './pathCurve';
import { pathSnapAt } from './pathTrack';
import { createSurfaceProbe } from './surfaceProbe';
import { createNavigationCube } from './navigationCube';
import type { Coordinates, ViewRect } from './sketchProtocol';
import { isHoleCenter, type HoleCenterReference } from './holeParameters';
import { regionAxis, regionPlane, type MeshPlaneInput, type MeshPointInput } from './meshInputs';
import { meshDirection, meshPoint, placedPoint } from './meshReference';
import { createReferenceLayer, type ReferenceHit, type ReferenceItem, type ReferenceRegion } from './referenceLayer';
import { createHoleGizmo, type HoleDistancePreview } from './holeGizmo';
export type { HoleDistancePreview } from './holeGizmo';
import { createViewportGrid } from './viewportGrid';
import type { CellGridCellKey, CellGridPreview, EmbossPreview, LocatedThreadGuide, ThreadGuide } from './modelProtocol';

export type { CameraProjection, SketchTransitionTarget } from './camera';
export type { ChamferGizmoState } from './chamferGizmo';
export type { CircularPatternGizmoState } from './circularPatternGizmo';
export type { PathPatternGizmoState } from './pathPatternGizmo';
export type { ExtrudeGizmoState } from './extrudeGizmo';
export type { PatternCheckboxItem } from './patternGizmo';
export type { FilletGizmoState } from './filletGizmo';
export type { PullGizmoState } from './pullGizmo';
export type { RevolveGizmoState } from './revolveGizmo';
export type { TransformGizmoState } from './transformGizmo';
export type ToolPreviewKind = 'extrude' | 'revolve' | 'loft' | 'sweep' | 'primitive' | 'fillet' | 'combine' | 'splitBody' | 'mirror' | 'pattern' | 'faceTool' | 'moveBody' | 'flatPattern';
type FaceTool = 'pull' | 'shell' | 'draft' | 'moveFace' | 'hole' | 'thread' | 'flatPattern' | 'unfold' | 'tabWall';

/**
 * Content shown instead of the part, such as the assembly. While an overlay is set the part's
 * bodies, sketches and tool previews stay loaded but are not drawn or picked.
 */
export interface ViewportOverlay {
	readonly pickingOriginPlane?: boolean;
	readonly root: Object3D;
	/** World bounds of everything the overlay draws. */
	bounds(): Box3;
	/** What Fit frames when something is selected; empty to frame everything. */
	fitBounds?(): Box3;
	orbitPoint?(x: number, y: number): Vector3 | undefined;
	beforeRender?(): void;
	setTheme?(theme: Theme): void;
	/** Section cuts the overlay shows: the planes, and the bodies to cap where they are cut. */
	sections?(): { sections: readonly ResolvedSection[]; bodies: SectionRenderBody[] } | undefined;
}

export interface CaptureOptions {
	direction?: Point3;
	fit?: boolean;
	/** The longer side, in pixels. */
	maxSize: number;
	only?: readonly number[];
	hide?: readonly number[];
	/** Bodies of the model, or a box. */
	frame?: readonly number[] | Box3;
	/** False leaves the sketches out. */
	sketches?: boolean;
	/** The meshes that the part is drawn after. When left out, they show unless there is `only`. */
	references?: boolean;
	section?: ResolvedSection;
}

/** What a tool that places a mesh takes from it: a point, a surface, or a surface or straight edge that gives a direction. */
export type ReferencePickFilter = 'point' | 'surface' | 'direction';

export interface ReferencePick {
	id: number;
	/** The point under the pointer, or the corner or center near it. */
	point: Point3;
	snapped: boolean;
	region: ReferenceRegion;
	edge?: readonly [Point3, Point3];
}

export type ReferenceTarget =
	/** A click on the whole mesh; a double click opens it. */
	| { kind: 'select'; id: number; mode: SelectionMode; open: boolean }
	| { kind: 'pick'; pick: ReferencePick };

export type ViewportPickMode = 'none' | 'refold' | 'reference' | 'select' | 'sketch' | 'extrude' | 'cellGrid' | 'emboss' | 'revolve' | 'loft' | 'sweep' | 'sweepPath' | 'axis' | 'edge' | 'pull' | 'shell' | 'thread' | 'draft' | 'flatPattern' | 'unfold' | 'tabWall' | 'crossSheets' | 'draftPlane' | 'mirror' | 'mirrorFace' | 'mirrorConstruction' | 'mirrorPlane' | 'splitBody' | 'splitTool' | 'trimPiece' | 'fillCell' | 'openEdge' | SheetTool | 'section' | 'sectionPlane' | 'measure' | 'patternBody' | 'patternFace' | 'patternConstruction' | 'patternAxis' | 'circularAxis' | 'patternPath' | 'moveBody' | 'moveFace' | 'movePoint' | 'scaleBody' | 'scalePoint' | 'align' | 'alignBody' | 'alignSnap' | 'cellGridPoint' | 'remove' | 'combine' | 'construction' | HoleViewportMode;

/** The modes whose arrows and rings are those of the transform gizmo. */
/** The modes in which a body is shown as a tool on its edges would leave it: Bend is one too, and picks its line as a path. */
const showsEdgeTool = (mode: ViewportPickMode): boolean => mode === 'edge' || mode === 'sweepPath';
/** Refold shows how the sheet will be, but there is nothing to pick on it. */
const picksNothing = (mode: ViewportPickMode): boolean => mode === 'none' || mode === 'refold';
const showsEdgeToolPreview = (mode: ViewportPickMode): boolean => showsEdgeTool(mode) || mode === 'refold' || mode === 'crossSheets';
const transformArrowModes: ReadonlySet<ViewportPickMode> = new Set(['moveBody', 'moveFace', 'construction', 'extrude', 'sweepPath', 'section', 'sectionPlane', 'emboss', 'reference']);

function hasTransformArrows(mode: ViewportPickMode): boolean {
	return transformArrowModes.has(mode);
}
export type HoleViewportMode = 'holeFace' | 'holeEdge' | 'holePoints';

export type HoleViewportPick =
	| { kind: 'face'; pick: BodyPick; point: Point3; reference?: HoleCenterReference }
	| { kind: 'edge'; pick: EdgePick }
	| { kind: 'point'; reference?: HoleCenterReference; point: Point3 };

interface HoleViewportPlacement {
	face?: BodyPick;
	edges: readonly EdgePick[];
	points: readonly Point3[];
	direction?: Point3;
	dimensions: readonly HoleDistancePreview[];
	multiple: boolean;
}

export type PatternAxisPick =
	| { kind: 'global'; axis: GlobalAxis }
	| { kind: 'edge'; pick: EdgePick; direction: Point3 }
	| { kind: 'construction'; id: number }
	| { kind: 'sketchLine'; sketchId: number; line: string; direction: Point3 };

export type CircularAxisPick =
	| { kind: 'global'; axis: GlobalAxis }
	| { kind: 'edge'; pick: EdgePick; origin: Point3; direction: Point3 }
	| { kind: 'face'; pick: BodyPick; origin: Point3; direction: Point3 }
	| { kind: 'construction'; id: number }
	| { kind: 'sketchLine'; sketchId: number; line: string; origin: Point3; direction: Point3 };

export interface PathPickFilter {
	openEndpoints: readonly Point3[];
	selectedEdges: readonly EdgePick[];
	selectedCurves: readonly { sketchId: number; curveId: string }[];
	selectedSplines: readonly number[];
	closed: boolean;
}

export interface PatternViewportCallbacks {
	spacing: (axis: 1 | 2, spacing: number, commit: boolean) => void;
	toggleSuppression: (copyIndex: number) => void;
	pickFace: (pick: BodyPick) => void;
	pickConstruction: (id: number) => void;
	pickAxis: (target: PatternAxisPick) => void;
	pickCircularAxis?: (target: CircularAxisPick) => void;
	circularAngle?: (angle: number, commit: boolean) => void;
	pickPath?: (target: SweepPathPick) => void;
	pathStart?: (value: number, commit: boolean) => void;
}
export type PlanePickTarget =
	| { kind: 'plane'; axis: DatumAxis }
	| { kind: 'construction'; id: number }
	| { kind: 'face'; pick: BodyPick };
/** A sketch, a section and a primitive can also stand on a flat face of a mesh. */
export type SketchPickTarget = PlanePickTarget | { kind: 'mesh'; plane: MeshPlaneInput };
export type SplitToolPickTarget =
	| PlanePickTarget
	| { kind: 'sketch'; sketchId: number; curveId: string };
export type ProfilePick = { kind: 'profile'; sketchId: number; regionIndex: number };
export type ModelPickTarget = ProfilePick | { kind: 'face'; pick: BodyPick };
type SketchAxisPick = { kind: 'line'; sketchId: number; line: string };
export type ModelSelectionTarget = ModelPickTarget | SketchAxisPick;
export type AxisPick = SketchAxisPick | { kind: 'face'; pick: BodyPick; boundary?: string } | { kind: 'edge'; pick: EdgePick } | { kind: 'global'; axis: GlobalAxis };
export type SweepPathPick = { kind: 'sketch'; sketchId: number; curveId: string } | ({ kind: 'edge' } & EdgePick) | { kind: 'construction'; id: number };
/** A curve under the pointer, and points along it. */
interface PathCurveHit<Kind extends SweepPathPick['kind'] = 'sketch' | 'construction'> {
	target: Extract<SweepPathPick, { kind: Kind }>;
	points: Point3[];
}
export type SelectionMode = 'replace' | 'add' | 'toggle';
export type AxisPickSource = 'auto' | 'face' | 'edge' | 'line' | 'origin';
export type SketchRegionSelection = number | 'all';

type ConstructionViewportPickMode = ConstructionPickMode | 'midplane' | 'primitivePoint' | 'splineTangent';
export type ConstructionViewportInput = ConstructionInput
	| { kind: 'planePoint'; point: Point3; coordinates?: Coordinates }
	| { kind: 'surfacePoint'; reference: PointReference }
	/** One of the points of the spline that is drawn, a place on it, or the checkmark that finishes it. */
	| { kind: 'fitPoint'; index: number }
	| { kind: 'splineCurve' } & SplinePlace
	| { kind: 'splineFinish' }
	/** The plane or round face for a perpendicular plane, and where the pointer met it. */
	| { kind: 'perpendicularBase'; base: PlaneInput | Extract<ConstructionInput, { kind: 'faceAxis' | 'meshAxis' }>; ray: { origin: Point3; direction: Point3 }; point?: Point3 }
	| { kind: 'pathCurve'; curve: SweepPathPick }
	/** A snap point of the path already picked. */
	| { kind: 'pathPoint'; distance: number };

export interface ConstructionSelection {
	datums: DatumAxis[];
	axes: GlobalAxis[];
	faces: BodyPick[];
	edges: EdgePick[];
	sketches: { id: number; region?: number }[];
	points: Point3[];
}

export type ExternalHoverTarget =
	| { kind: 'feature'; faces: readonly BodyPick[]; bodies: readonly number[] }
	| { kind: 'sketch'; id: number; revealHidden?: boolean }
	| { kind: 'construction'; id: number; ghost?: ConstructionDisplay }
	| undefined;

const ORIGIN_POINT = new Vector3(0, 0, 0);
const XY_PLANE = datumFrame({ axis: 'XY', offset: 0 });
const DEFAULT_VIEW_DIRECTION = new Vector3(1, -1, 1).normalize();
const DEFAULT_ORTHO_DISTANCE = 240;
const DEFAULT_ORTHO_HALF_HEIGHT = 40;
const DEFAULT_CAMERA_NEAR = 0.01;
const DEFAULT_CAMERA_FAR = 10_000;
const PERSPECTIVE_FOV = 35;
const CAMERA_ANIMATION_DURATION = 700;
const NAVIGATION_CUBE_ROTATE_SPEED = 4;
const EDGE_PICK_RADIUS_PX = 6;
const EDGE_TOUCH_PICK_RADIUS_PX = 18;
const PROJECT_PICK_RADIUS_PX = 8;
const easeInOut = (t: number, power: number) =>
	t < 0.5 ? Math.pow(2 * t, power) / 2 : 1 - Math.pow(-2 * t + 2, power) / 2;
const ORIGIN_PLANE_PX = VIEWPORT_STYLES.originPlanes.sizePx;
const ORIGIN_PLANE_RENDER_ORDER = VIEWPORT_STYLES.originPlanes.renderOrder;
const ORIGIN_AXES: readonly DatumAxis[] = ['XY', 'XZ', 'YZ'];
const originLabelPositions: Record<DatumAxis, [number, number, number]> = {
	XY: [0.36, -0.36, 0],
	XZ: [-0.36, 0, 0.36],
	YZ: [0, 0.36, 0.36],
};
const ORIGIN_AXIS_PX = VIEWPORT_STYLES.originAxes.sizePx;
const ORIGIN_AXIS_RENDER_ORDER = VIEWPORT_STYLES.originAxes.renderOrder;
const GLOBAL_AXES: readonly GlobalAxis[] = ['X', 'Y', 'Z'];
const ORIGIN_AXIS_NEG = -0.45;
const ORIGIN_AXIS_POS = 0.52;
const ORIGIN_AXIS_LABEL_POS = 0.60;
const globalAxisVectors: Record<GlobalAxis, Point3> = {
	X: [1, 0, 0],
	Y: [0, 1, 0],
	Z: [0, 0, 1],
};

type SketchRegionView = {
	index: number;
	text?: string;
	mesh: Mesh<BufferGeometry, MeshBasicMaterial>;
	center?: Point3;
	outline?: LineSegments2 | null;
};

function boundaryPositions(geometry: BufferGeometry): Float32Array {
	// Edges shared by triangles of the same face are internal to its contour.
	const edges = new EdgesGeometry(geometry, 180);
	const positions = edges.getAttribute('position').array as Float32Array;
	edges.dispose();
	return positions;
}

function highlightOutlineMaterial(linewidth: number, opacity = 1): LineMaterial {
	return new LineMaterial({
		linewidth, opacity, transparent: true, depthWrite: false, alphaToCoverage: true, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
	});
}

function halfSpaceOrder(coordinate: number, viewer: number): number {
	if (coordinate === 0) return 1;
	return (coordinate > 0) === (viewer >= 0) ? 0 : 2;
}

function samePlane(a: SketchPlane | undefined, b: SketchPlane | undefined): boolean {
	if (a === b) return true;
	return Boolean(a && b && a.x_dir === b.x_dir && a.y_dir === b.y_dir
		&& a.origin.every((value, i) => value === b.origin[i]));
}

export function createViewport(
	host: HTMLElement,
	initialTheme: Theme,
	onSelect: (target: ModelSelectionTarget | undefined, mode?: SelectionMode, initial?: readonly BodyPick[]) => void,
	onSketchPick: (target: SketchPickTarget) => void,
	onProfilePick: (target: ModelPickTarget) => void,
	onAxisPick: (target: AxisPick) => void,
	onExtrudeTaper: (side: ExtrudeSide, taperAngle: number) => void,
	onExtrudeDistance2: (distance: number) => void,
	onRevolveAngle: (angle: number, angle2: number, commit: boolean) => void,
	onEdgePick: (target: EdgePick, mode: SelectionMode) => void,
	onChamferChange: (parameters: ChamferParameters, commit: boolean) => void,
	onFilletChange: (parameters: FilletParameters, commit: boolean) => void,
	onFlangeChange: (change: FlangeGizmoChange, commit: boolean) => void,
	onTabSlotChange: (key: TabSlotGizmoKey, value: number) => void,
	onSweepPathPick: (target: SweepPathPick) => void,
	onPullChange: (distance: number, commit: boolean) => void,
	onFaceToolPick: (pick: BodyPick, mode: FaceTool) => void,
	onShellChange: (side: ShellSide, thickness: number, commit: boolean) => void,
	onCoilChange: (key: CoilGizmoKey, value: number) => void,
	onDraftAngle: (angle: number, commit: boolean) => void,
	onDraftPlane: (target: SketchPickTarget) => void,
	onTransformChange: (next: { translation: [number, number, number]; rotation: [number, number, number] }, commit: boolean) => void,
	onMoveBodyPick: (pick: BodyPick) => void,
	onMovePointPick: (point: Point3, reference?: PointReference, movedPreview?: boolean) => void,
	onFit: (direction?: Vector3) => void,
	onPattern?: PatternViewportCallbacks,
	onSplitToolPick?: (target: SplitToolPickTarget) => void,
	/** A piece of a Trim or a cell of a Boundary Fill. */
	onPiecePick?: (id: number) => void,
	onHolePick?: (target: HoleViewportPick) => void,
	onThreadPick?: (pick: BodyPick, point: Point3, addOnly: boolean) => void,
	onMeasurePick?: (target: MeasureTarget) => void,
	onAlignSnap?: (candidate: AlignCandidate) => void,
	inspectorPopup?: InspectorPopup,
	onReference?: (target: ReferenceTarget) => void,
) {
	const popupOrigins: Partial<Record<PopupTool, Point3>> = {};
	const faceToolFaces: Record<FaceTool, readonly BodyPick[]> = { pull: [], shell: [], draft: [], moveFace: [], hole: [], thread: [], flatPattern: [], unfold: [], tabWall: [] };
	let holeFace: BodyPick | undefined;
	let holeEdges: readonly EdgePick[] = [];
	let holePoints: readonly Point3[] = [];
	let holeDirection: Point3 | undefined;
	let holeDimensions: readonly HoleDistancePreview[] = [];
	let holeMultiple = false;
	let holeHover: Point3 | undefined;
	let holeHoverMarkers: readonly Point3[] = [];
	let holeSnapFace: BodyPick | undefined;
	let revolveProfiles: readonly ProfilePick[] = [];
	let revolveFaces: readonly BodyPick[] = [];
	let revolvePlane: SketchPlane | undefined;
	let revolvePreviewOperation: Operation = 'new';
	let loftProfiles: readonly ProfilePick[] = [];
	let loftRailCurves: readonly (readonly Point3[])[] = [];
	let loftRailEdges: readonly EdgePick[] = [];
	const highlightingLoft = () => pickMode === 'loft' || pickMode === 'sweepPath' && (loftProfiles.length > 0 || loftFaces.length > 0 || loftRailCurves.length > 0 || loftRailEdges.length > 0);
	let cellGridProfiles: readonly ProfilePick[] = [];
	let cellGridFaces: readonly BodyPick[] = [];
	let embossProfiles: readonly ProfilePick[] = [];
	let embossFaces: readonly BodyPick[] = [];
	/** Emboss: clicks pick faces even through a sketch. */
	let embossFacesOnly = false;
	let loftFaces: readonly BodyPick[] = [];
	let loftPreviewOperation: Operation = 'new';
	let sweepProfiles: readonly ProfilePick[] = [];
	let sweepFaces: readonly BodyPick[] = [];
	let sweepSketchCurves: readonly (readonly Point3[])[] = [];
	let sweepEdges: readonly EdgePick[] = [];
	let sweepEdgeChain: readonly { body: number; indices: number[] }[] = [];
	let sweepPreviewOperation: Operation = 'new';
	let hoveredSweepCurve: readonly Point3[] | undefined;
	let axisSource: AxisPickSource = 'auto';
	let pathEdgesFirst = false;
	let pathSplines = false;
	let hoveredLine: readonly [Point3, Point3] | undefined;
	let selectedAxis: readonly [Point3, Point3] | undefined;
	let hoveredEdge: EdgePick | undefined;
	let selectedEdges: readonly EdgePick[] = [];
	type MeasureState = {
		filter: MeasureFilter;
		targets: readonly MeasureTarget[];
		annotation?: MeasureAnnotation;
		markers: readonly Point3[];
		massCenters: readonly Point3[];
	};
	let measureState: MeasureState | undefined;
	let measureHover: Point3 | undefined;
	/** A center the pointer is inside the circle of, but not near enough to pick. */
	let centerGuide: Point3 | undefined;
	let measureFaces: BodyPick[] = [];
	let measureEdges: EdgePick[] = [];
	let theme = initialTheme;
	let overlay: ViewportOverlay | undefined;
	let selection: readonly BodyPick[] = [];
	let combineTools = new Set<number>();
	let combineOperation: CombineOperation = 'join';
	let constructionSelection: ConstructionSelection | undefined;
	let constructionMode: ConstructionViewportPickMode | undefined;
	let splineDrawing: SplineDrawing | undefined;
	let constructionItems: readonly ConstructionDisplay[] = [];
	let hasConstruction = false;
	let externalHover: ExternalHoverTarget;
	let excludedConstruction: ReadonlySet<number> = new Set();
	let onConstructionPick: ((input: ConstructionViewportInput) => void) | undefined;
	let pickMode: ViewportPickMode = 'select';
	const isHoleMode = (mode = pickMode): boolean => mode === 'holeFace' || mode === 'holeEdge' || mode === 'holePoints';
	const activeFaceTool = (): FaceTool | undefined => {
		if (isHoleMode()) return 'hole';
		if (pickMode === 'thread') return 'thread';
		if (pickMode === 'draftPlane') return 'draft';
		if (pickMode === 'pull' || pickMode === 'shell' || pickMode === 'draft' || pickMode === 'moveFace' || pickMode === 'flatPattern' || pickMode === 'unfold' || pickMode === 'tabWall') return pickMode;
	};
	const isMirrorMode = () => pickMode === 'mirror' || pickMode === 'mirrorFace' || pickMode === 'mirrorConstruction' || pickMode === 'mirrorPlane';
	const isPatternMode = (mode: ViewportPickMode = pickMode): boolean =>
		mode === 'patternBody' || mode === 'patternFace' || mode === 'patternConstruction' || mode === 'patternAxis' || mode === 'circularAxis' || mode === 'patternPath';
	let patternFaces: readonly BodyPick[] = [];
	let patternHoveredConstruction: number | undefined;
	let pathPickFilter: PathPickFilter | undefined;
	let draftNeutralFace: BodyPick | undefined;
	let draftNeutralPlane: SketchPlane | undefined;
	let selectedSketch: number | undefined;
	let selectedRegions: SketchRegionSelection | undefined;
	let selectedSketchLine: string | undefined;
	let bodiesVisible = true;
	let sketchesVisible = true;
	let referencesHidden = false;
	let hiddenBodies: ReadonlySet<number> = new Set();
	let hiddenSketches: ReadonlySet<number> = new Set();
	const renderer = new WebGLRenderer({ antialias: true, alpha: true, stencil: true });
	renderer.localClippingEnabled = true;
	renderer.toneMapping = AgXToneMapping;
	renderer.toneMappingExposure = 1;
	renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
	renderer.domElement.setAttribute('aria-label', '3D model viewport');
	const gtao = new GtaoPipeline(renderer, true);
	const sectionRenderer = new SectionRenderer();
	let activeSections: readonly ResolvedSection[] = [];
	let activeClipPlanes: Plane[] = [];
	let viewClipPlanes: Plane[] = [];
	const tempClipPoint = new Vector3();

	function isPointClipped(point: Vector3): boolean {
		for (const plane of activeClipPlanes) {
			if (plane.distanceToPoint(point) < -1e-4) return true;
		}
		return false;
	}

	function clipSegmentToSections(a: Point3, b: Point3): [Point3, Point3] | undefined {
		if (!activeClipPlanes.length) return [a, b];
		let tMin = 0;
		let tMax = 1;
		const dx = b[0] - a[0];
		const dy = b[1] - a[1];
		const dz = b[2] - a[2];
		for (const plane of activeClipPlanes) {
			const n = plane.normal;
			const da = n.x * a[0] + n.y * a[1] + n.z * a[2] + plane.constant;
			const denom = n.x * dx + n.y * dy + n.z * dz;
			if (Math.abs(denom) < 1e-10) {
				if (da < -1e-4) return undefined;
				continue;
			}
			const t = -da / denom;
			if (denom > 0) {
				if (t > tMin) tMin = t;
			} else {
				if (t < tMax) tMax = t;
			}
			if (tMin > tMax + 1e-6) return undefined;
		}
		if (tMin <= 0 && tMax >= 1) return [a, b];
		const clampedMin = Math.max(0, Math.min(1, tMin));
		const clampedMax = Math.max(clampedMin, Math.min(1, tMax));
		return [
			[a[0] + dx * clampedMin, a[1] + dy * clampedMin, a[2] + dz * clampedMin],
			[a[0] + dx * clampedMax, a[1] + dy * clampedMax, a[2] + dz * clampedMax],
		];
	}
	const grid = createViewportGrid(host);
	host.append(renderer.domElement);

	const scene = new Scene();
	const perspectiveCamera = new PerspectiveCamera(PERSPECTIVE_FOV, 1, DEFAULT_CAMERA_NEAR, DEFAULT_CAMERA_FAR);
	perspectiveCamera.up.set(0, 0, 1);
	const orthographicCamera = new OrthographicCamera(-1, 1, 1, -1, DEFAULT_CAMERA_NEAR, DEFAULT_CAMERA_FAR);
	const sketchCamera = new OrthographicCamera();
	const transitionOrthoCamera = new OrthographicCamera();
	const transitionPerspCamera = new PerspectiveCamera(PERSPECTIVE_FOV, 1, DEFAULT_CAMERA_NEAR, DEFAULT_CAMERA_FAR);
	let sketchView: { id: number; plane: SketchPlane; viewBox: ViewRect } | undefined;
	let sketchSection: readonly SectionView[] = [];
	let sketchSliced = false;
	/** The plane that the lines of the section were placed on. */
	let drawnSection: SketchPlane | undefined;
	let sketchTransition: {
		target: SketchTransitionTarget;
		modelFrame: CameraTransitionFrame;
		sketchFrame: CameraTransitionFrame;
		u: number;
		frame: number | undefined;
		resolve?: (completed: boolean) => void;
	} | undefined;
	let transitionCamera: ViewportCamera | undefined;
	const transitionTarget = new Vector3();
	orthographicCamera.up.set(0, 0, 1);
	orthographicCamera.position.copy(DEFAULT_VIEW_DIRECTION).multiplyScalar(DEFAULT_ORTHO_DISTANCE);
	setOrthographicFrustum(orthographicCamera, 1, DEFAULT_ORTHO_HALF_HEIGHT);
	let projection: CameraProjection = 'orthographic';
	let camera: ViewportCamera = orthographicCamera;
	let framingPlaneZ = 0;
	let cameraFrame: number | undefined;
	/** Draws the last frame of the camera animation on its way. */
	let endCameraAnimation: (() => void) | undefined;
	let rotatingFromCube = false;
	let renderWidth = 0;
	let renderHeight = 0;
	const activeCamera = (): ViewportCamera => transitionCamera ?? camera;
	const getCamera = (): ViewportCamera => activeCamera();
	const controls = new OrbitControls<ViewportCamera>(camera, renderer.domElement);
	controls.minZoom = 1e-4;
	controls.maxZoom = 1e4;
	let navigationCubeVisible = true;
	const navigationCube = createNavigationCube(host, orientCamera, rotateFromNavigationCube, onFit);
	const constructionGizmo = createConstructionGizmo(host, getCamera, controls);
	const measureOverlay = createMeasureOverlay(host);
	const dirLight = VIEWPORT_STYLES.fallbackLights.directional;
	const hemiLight = VIEWPORT_STYLES.fallbackLights.hemisphere;
	const light = new DirectionalLight(dirLight.color, dirLight.intensity);
	light.position.set(...dirLight.position);
	const fallbackLights = new Group();
	fallbackLights.add(light, new HemisphereLight(hemiLight.skyColor, hemiLight.groundColor, hemiLight.intensity));
	scene.add(fallbackLights);

	const material = new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial,
		color: resolveColor(VIEWPORT_STYLES.body.surface.color, theme),
	});
	const edgeMaterial = new LineBasicMaterial({
		color: resolveColor(VIEWPORT_STYLES.body.edges.color, theme),
		transparent: true,
		opacity: VIEWPORT_STYLES.body.edges.opacity,
		toneMapped: false,
	});
	const sheetMaterials = new SheetMaterials(theme);
	const bendLines = new BendLines(theme);
	const nestLines = new NestLines(theme);
	scene.add(nestLines.group);
	const threadPreviews = new Map<number, LineSegments>();
	const cosmeticThreadPreviews = new Map<number, ThreadGuide[]>();
	const selectedMaterial = material.clone();
	const selectedBodyEdges = edgeMaterial.clone();
	selectedBodyEdges.opacity = 1;
	const selectedBodyOutline = bodyOutlineMaterial(VIEWPORT_STYLES.body.highlight.outlineWidth);
	const combineMaterial = material.clone();
	combineMaterial.polygonOffset = true;
	combineMaterial.polygonOffsetFactor = -1;
	combineMaterial.polygonOffsetUnits = -1;
	const combineEdges = edgeMaterial.clone();
	combineEdges.opacity = 0.85;
	let bodyMaterialSpecs: Readonly<Record<number, BodyMaterial>> = {};
	const bodyMaterials = new Map<number, {
		material: MeshPhysicalMaterial;
		custom: boolean;
		uniforms?: TriplanarUniforms;
		threadNormals?: ReturnType<typeof attachThreadNormals>;
		highlights: Map<MeshPhysicalMaterial, MeshPhysicalMaterial>;
	}>();
	const triplanarTextures = new TriplanarTextureManager(renderer.capabilities.getMaxAnisotropy(), () => {
		for (const [id, entry] of bodyMaterials) {
			const spec = bodyMaterialSpecs[id];
			if (spec?.texture && entry.uniforms) triplanarTextures.applyUniforms(entry.uniforms, spec);
		}
		render();
	});

	function applyBodyMaterialSpec(target: MeshPhysicalMaterial, spec: BodyMaterial): void {
		const transparent = spec.opacity < 1;
		const transparencyChanged = target.transparent !== transparent;
		target.color.set(spec.color);
		target.opacity = spec.opacity;
		target.transparent = transparent;
		target.depthWrite = !transparent;
		target.metalness = spec.metalness;
		target.roughness = spec.roughness;
		target.specularIntensity = spec.specularIntensity ?? VIEWPORT_STYLES.solidMaterial.specularIntensity;
		target.ior = spec.ior ?? VIEWPORT_STYLES.solidMaterial.ior;
		if (transparencyChanged) target.needsUpdate = true;
	}

	/** The material a body is drawn with: a surface shows its back too. */
	function drawnMaterial(id: number, base: MeshPhysicalMaterial): MeshPhysicalMaterial {
		return models.get(id)?.sheet ? sheetMaterials.of(base) : base;
	}

	function surfaceMaterialFor(id: number, highlight?: MeshPhysicalMaterial, painted = false): MeshPhysicalMaterial {
		const spec = bodyMaterialSpecs[id];
		const guides = cosmeticThreadPreviews.get(id) ?? models.get(id)?.threads;
		const hasThreads = Boolean(guides?.length);
		if (!spec && !hasThreads) {
			const existing = bodyMaterials.get(id);
			if (existing) {
				existing.material.dispose();
				bodyMaterials.delete(id);
			}
			return highlight ?? material;
		}
		const wantsTexture = Boolean(spec?.texture);
		let entry = bodyMaterials.get(id);
		if (entry && (entry.material.vertexColors !== painted || entry.custom !== Boolean(spec) || Boolean(entry.uniforms) !== wantsTexture || Boolean(entry.threadNormals) !== hasThreads)) {
			entry.material.dispose();
			bodyMaterials.delete(id);
			entry = undefined;
		}
		if (!entry) {
			const base = wantsTexture
				? triplanarTextures.createMaterial()
				: { material: material.clone() };
			const highlights = new Map<MeshPhysicalMaterial, MeshPhysicalMaterial>();
			base.material.addEventListener('dispose', () => {
				for (const variant of highlights.values()) variant.dispose();
			});
			entry = { ...base, custom: Boolean(spec), highlights, ...(hasThreads ? { threadNormals: attachThreadNormals(base.material) } : {}) };
			entry.material.vertexColors = painted;
			entry.material.clippingPlanes = viewClipPlanes.length ? viewClipPlanes : null;
			bodyMaterials.set(id, entry);
		}
		if (spec) {
			applyBodyMaterialSpec(entry.material, spec);
			if (painted) entry.material.color.set(0xffffff);
			if (entry.uniforms) triplanarTextures.applyUniforms(entry.uniforms, spec);
		} else {
			entry.material.color.copy(material.color);
		}
		if (entry.threadNormals && guides) {
			const geometry = faceToolPreviews.get(id)?.surface.geometry ?? models.get(id)?.surface.geometry;
			const bounds = geometry?.boundingBox;
			const diagonal = bounds ? bounds.min.distanceTo(bounds.max) : 1;
			entry.threadNormals(guides, Math.max(diagonal * 0.001, 0.001));
		}
		if (spec && highlight === selectedMaterial) {
			let variant = entry.highlights.get(highlight);
			if (!variant) {
				variant = entry.material.clone();
				// Material clones need the shader hooks to share texture and thread uniforms.
				variant.onBeforeCompile = entry.material.onBeforeCompile;
				variant.customProgramCacheKey = entry.material.customProgramCacheKey;
				variant.clippingPlanes = entry.material.clippingPlanes;
				entry.highlights.set(highlight, variant);
			}
			applyBodyMaterialSpec(variant, spec);
			variant.color.copy(highlight.color);
			variant.emissive.copy(highlight.emissive);
			variant.emissiveIntensity = highlight.emissiveIntensity;
			return variant;
		}
		if (entry.threadNormals) {
			const { color, emissive, emissiveIntensity } = highlight ?? material;
			if (highlight) entry.material.color.copy(color);
			entry.material.emissive.copy(emissive);
			entry.material.emissiveIntensity = emissiveIntensity;
			return entry.material;
		}
		return highlight ?? entry.material;
	}

	const models = new Map<number, {
		surface: Mesh<BufferGeometry, MeshPhysicalMaterial>;
		edges: LineSegments<BufferGeometry, LineBasicMaterial>;
		mesh: ModelMesh;
		/** A surface body: it is drawn from both sides. */
		sheet: boolean;
		faceTriangles: Map<number, number[]>;
		faceBoundaries: Map<number, Float32Array>;
		faceCenters: Map<number, Point3 | undefined>;
		edgeFaces: readonly number[][];
		snapPoints: Map<number, ReturnType<typeof bodySnapPoints>>;
		holeSnapPoints: Map<number, ReturnType<typeof bodySnapPoints>>;
		roundCenters: readonly (Point3 | null)[];
		roundSurfaces: NonNullable<DisplayBody['roundSurfaces']>;
		straightEdges: ([Point3, Point3] | null)[];
		arcCenters: (Point3 | null)[];
		arcNormals: NonNullable<DisplayBody['arcNormals']>;
		namedPlanarFaces: ReadonlySet<number>;
		faceKeys: DisplayBody['faceKeys'];
		threads?: readonly ThreadGuide[];
		faceAxes: readonly (FaceAxis | null)[];
		edgeKeys: readonly (EdgeKey | null)[];
	}>();
	const sketches = new Map<number, {
		data: DisplaySketch;
		group: Group;
		lines: LineSegments2;
		construction: LineSegments2;
		points: Points<BufferGeometry, PointsMaterial>;
		profiles: SketchRegionView[];
		snapPoints: ReturnType<typeof sketchSnapPoints>;
		holeSnapPoints: ReturnType<typeof sketchSnapPoints>;
		axisLines: { id: string; points: [Point3, Point3] }[];
		curves: { id: string; points: Point3[] }[];
	}>();
	const svgNamespace = 'http://www.w3.org/2000/svg';
	const axisOverlay = document.createElementNS(svgNamespace, 'svg');
	axisOverlay.setAttribute('class', 'mircad-revolve-axis');
	axisOverlay.setAttribute('aria-hidden', 'true');
	const axisLine = document.createElementNS(svgNamespace, 'line');
	const hoverAxisLine = document.createElementNS(svgNamespace, 'line');
	const moveVectorLine = document.createElementNS(svgNamespace, 'line');
	moveVectorLine.setAttribute('class', 'mircad-move-vector');
	moveVectorLine.style.display = 'none';
	const moveOriginDot = document.createElementNS(svgNamespace, 'circle');
	moveOriginDot.setAttribute('class', 'mircad-move-point');
	moveOriginDot.setAttribute('r', '5');
	moveOriginDot.style.display = 'none';
	const moveTargetDot = document.createElementNS(svgNamespace, 'circle');
	moveTargetDot.setAttribute('class', 'mircad-move-point target');
	moveTargetDot.setAttribute('r', '5');
	moveTargetDot.style.display = 'none';
	axisOverlay.append(axisLine, hoverAxisLine, moveVectorLine, moveOriginDot, moveTargetDot);
	const holeGizmo = createHoleGizmo(axisOverlay, points => projectViewportSegment(points, host.clientWidth, host.clientHeight), paintAxis);
	host.append(axisOverlay);
	const revolvePreview = new Mesh(new BufferGeometry(), new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial,
		side: DoubleSide,
		color: resolveColor(VIEWPORT_STYLES.previews.revolve.color, theme),
	}));
	revolvePreview.visible = false;
	revolvePreview.renderOrder = VIEWPORT_STYLES.renderOrder.revolveFallbackPreview;
	scene.add(revolvePreview);
	const loftPreview = new Mesh(new BufferGeometry(), new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial,
		side: DoubleSide,
		color: resolveColor(VIEWPORT_STYLES.previews.loft.color, theme),
	}));
	loftPreview.visible = false;
	loftPreview.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
	scene.add(loftPreview);
	const loftPreviewEdges = new LineSegments(new BufferGeometry(), new LineBasicMaterial({
		color: resolveColor(VIEWPORT_STYLES.previews.loft.color, theme),
		transparent: true,
		opacity: VIEWPORT_STYLES.previews.loft.edgeOpacity,
		toneMapped: false,
	}));
	loftPreviewEdges.visible = false;
	loftPreviewEdges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
	scene.add(loftPreviewEdges);
	const sweepPreview = new Mesh(new BufferGeometry(), new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial,
		side: DoubleSide,
		color: resolveColor(VIEWPORT_STYLES.previews.sweep.color, theme),
	}));
	sweepPreview.visible = false;
	sweepPreview.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
	scene.add(sweepPreview);
	const sweepPreviewEdges = new LineSegments(new BufferGeometry(), new LineBasicMaterial({
		color: resolveColor(VIEWPORT_STYLES.previews.sweep.color, theme),
		transparent: true,
		opacity: VIEWPORT_STYLES.previews.sweep.edgeOpacity,
		toneMapped: false,
	}));
	sweepPreviewEdges.visible = false;
	sweepPreviewEdges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
	scene.add(sweepPreviewEdges);
	// Planned cell outlines, drawn over the model while the Cell Grid panel is open.
	const cellGridOutlines = new LineSegments(new BufferGeometry(), new LineBasicMaterial({
		color: resolveColor(operationColor('cut', VIEWPORT_STYLES.previews.extrude.color), theme),
		transparent: true,
		opacity: 0.95,
		depthTest: false,
		toneMapped: false,
	}));
	cellGridOutlines.visible = false;
	cellGridOutlines.renderOrder = VIEWPORT_STYLES.renderOrder.selectedEdges;
	scene.add(cellGridOutlines);
	// Suppressed cells, dimmed: selecting one brings it back.
	const cellGridSuppressed = new LineSegments(new BufferGeometry(), new LineBasicMaterial({
		color: resolveColor(operationColor('cut', VIEWPORT_STYLES.previews.extrude.color), theme),
		transparent: true,
		opacity: 0.7,
		depthTest: false,
		toneMapped: false,
	}));
	cellGridSuppressed.visible = false;
	cellGridSuppressed.renderOrder = VIEWPORT_STYLES.renderOrder.selectedEdges;
	scene.add(cellGridSuppressed);
	/** The previewed cells' outlines and keys, for selecting a cell to suppress. */
	let cellGridCells: { outline: readonly Point3[]; key: CellGridCellKey }[] = [];
	let onCellGridCell: ((key: CellGridCellKey) => void) | undefined;
	// The laid profiles while the Emboss panel is open: their outlines on the face and at the
	// depth, and the walls between the two.
	const embossOutlines = new LineSegments(new BufferGeometry(), new LineBasicMaterial({
		transparent: true, opacity: 0.95, depthTest: false, toneMapped: false,
	}));
	embossOutlines.renderOrder = VIEWPORT_STYLES.renderOrder.selectedEdges;
	const embossWalls = new Mesh(new BufferGeometry(), new MeshBasicMaterial({
		transparent: true, opacity: 0.35, depthTest: false, depthWrite: false, side: DoubleSide, toneMapped: false,
	}));
	embossWalls.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
	embossOutlines.visible = embossWalls.visible = false;
	scene.add(embossWalls, embossOutlines);
	const primitivePreviewMaterial = new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial, side: DoubleSide });
	const primitivePreviewEdgeMaterial = new LineBasicMaterial({
		transparent: true, opacity: VIEWPORT_STYLES.previews.sweep.edgeOpacity, toneMapped: false,
	});
	/** A sheet as it will lie flat where it is, over the bent one: the sides they share are those of the bent one. */
	const unfoldPreviewMaterial = new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial, side: DoubleSide, transparent: true, opacity: VIEWPORT_STYLES.previews.unfold.opacity, depthWrite: false,
		polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2,
	});
	const unfoldPreviewEdgeMaterial = new LineBasicMaterial({ transparent: true, opacity: VIEWPORT_STYLES.previews.unfold.edgeOpacity, toneMapped: false });
	let primitivePreview: ReturnType<typeof makeSolidPreview> | undefined;
	let primitivePreviewOperation: Operation = 'new';
	let filletAutomatic: readonly { body: number; indices: number[] }[] = [];
	const filletPreviews = new Map<number, { surface: Mesh; edges: LineSegments; featureEdges?: LineSegments2 }>();
	const faceToolPreviews = new Map<number, {
		surface: Mesh;
		edges: LineSegments;
		mesh: ModelMesh;
		faceTriangles: Map<number, number[]>;
		faceBoundaries: Map<number, Float32Array>;
		faceMap: (number | null)[];
		reverseFaceMap: Map<number, number[]>;
	}>();
	let faceToolPreviewVersion = 0;
	let faceToolPreviewMode: FaceTool | undefined;
	const heldPreviews = new Set<ToolPreviewKind>();
	let heldCombineHiddenTools: readonly number[] = [];
	const edgeToolPreviewEdgeMaterial = highlightOutlineMaterial(
		VIEWPORT_STYLES.previews.edgeTool.edgeLinewidth,
		VIEWPORT_STYLES.previews.edgeTool.edgeOpacity,
	);
	const splitSeamEdgeMaterial = highlightOutlineMaterial(
		VIEWPORT_STYLES.previews.splitSeam.linewidth,
		VIEWPORT_STYLES.previews.splitSeam.opacity,
	);
	let combinePreview: { target: number; meshes: ReturnType<typeof makeSolidPreview>[] } | undefined;
	let flatPreview: { surface: Mesh; edges: LineSegments; flat?: FlatPattern } | undefined;
	let markedBend: LineSegments2 | undefined;
	let splitBodyPreview: { hiddenBodies: number[]; meshes: { id: number; surface: Mesh; edges: LineSegments; featureEdges?: LineSegments2 }[] } | undefined;
	/** The pieces of a surface that Trim removes, and the one under the pointer. */
	let trimmedPieces: ReadonlySet<number> = new Set();
	let hoveredPiece: number | undefined;
	/** The cells that Boundary Fill fills, while its cells show. */
	let filledCells: ReadonlySet<number> | undefined;
	let fillOperation: Operation = 'new';
	/** The origin planes among the tools of Boundary Fill, while it is open. */
	let fillPlanes: readonly DatumAxis[] | undefined;
	const { fillCell } = VIEWPORT_STYLES.previews;
	const [cellMaterial, hoveredCellMaterial, filledCellMaterial, hoveredFilledCellMaterial] = [fillCell.opacity, fillCell.hoverOpacity,
		fillCell.chosenOpacity, fillCell.chosenHoverOpacity].map(opacity =>
		new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial, transparent: true, depthWrite: false, opacity }));
	const trimmedPieceMaterials = [VIEWPORT_STYLES.previews.trimmedPiece.opacity, VIEWPORT_STYLES.previews.trimmedPiece.hoverOpacity].map(opacity =>
		new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial, side: DoubleSide, transparent: true, depthWrite: false, opacity }));
	let splitToolFace: BodyPick | undefined;
	let splitToolPlane: SketchPlane | undefined;
	let splitToolCurve: readonly Point3[] | undefined;
	let splitTargetBodies: number[] = [];
	let splitToolHover: SplitToolPickTarget | undefined;
	let mirrorPreview: { hiddenBodies: number[]; meshes: ReturnType<typeof makeSolidPreview>[] } | undefined;
	let mirrorFaces: readonly BodyPick[] = [];
	let mirrorPlaneFace: BodyPick | undefined;
	let mirrorPlaneFrame: SketchPlane | undefined;
	const patternPendingStyle = VIEWPORT_STYLES.previews.patternPending;
	const patternPendingMaterial = new MeshBasicMaterial({
		color: resolveColor(patternPendingStyle.color, theme), side: DoubleSide, forceSinglePass: true,
		transparent: true, opacity: patternPendingStyle.opacity, depthTest: false, depthWrite: false, toneMapped: false,
	});
	let patternPendingOperation: Operation | undefined;
	let patternPreview:
		| { kind: 'clones'; request: { kind: 'clones'; bodies: readonly number[]; offsets?: readonly Point3[]; matrices?: readonly Matrix4[] }; clones: { id: number; surface: Mesh; edges: LineSegments }[] }
		| { kind: 'pending'; request: PatternGhostRequest; ghosts: PatternGhosts }
		| { kind: 'meshes'; hiddenBodies: number[]; meshes: ReturnType<typeof makeSolidPreview>[] }
		| undefined;
	const isTransformPreviewMode = (mode = pickMode) => mode === 'moveBody' || mode === 'movePoint' || mode === 'scaleBody' || mode === 'scalePoint' || mode === 'align' || mode === 'alignBody' || mode === 'alignSnap';
	const isTransformPointMode = (mode = pickMode) => mode === 'movePoint' || mode === 'scalePoint' || mode === 'cellGridPoint';
	const isTransformBodyMode = (mode = pickMode) => mode === 'moveBody' || mode === 'scaleBody' || mode === 'alignBody';

	let moveBodyPreview: {
		bodies: number[];
		createCopy: boolean;
		matrix: Matrix4;
		clones: { id: number; surface: Mesh; edges: LineSegments }[];
		clonesById: Map<number, { id: number; surface: Mesh; edges: LineSegments }>;
	} | undefined;
	let moveBodyPreviewVersion = 0;
	let hoveredMovePreview = false;
	let movePointOverlay: { origin?: Point3; target?: Point3 } = {};
	let movePointHover: ScenePointPick | undefined;
	let alignState: { exclude: ReadonlySet<number>; sources: AlignFrameSources } | undefined;
	let alignHover: { candidate: AlignCandidate; face?: BodyPick; mesh?: typeof referenceHover } | undefined;
	let alignMarkers: readonly FrameMarker[] = [];
	/** The shown bodies with their meshes, for the snaps on their faces. */
	let snapBodies: DisplayBody[] = [];
	const profileIdleMaterial = new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: VIEWPORT_STYLES.profiles.idle.opacity, depthWrite: false, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
	});
	const profileHoverMaterial = new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: VIEWPORT_STYLES.profiles.hover.opacity, depthWrite: false, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
	});
	const profileSelectedMaterial = new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: VIEWPORT_STYLES.profiles.selected.opacity, depthWrite: false, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
	});
	const profileOutlineMaterial = highlightOutlineMaterial(
		VIEWPORT_STYLES.profiles.outline.linewidth,
		VIEWPORT_STYLES.profiles.outline.opacity,
	);
	const faceOutlineMaterial = highlightOutlineMaterial(
		VIEWPORT_STYLES.faces.outline.linewidth,
		VIEWPORT_STYLES.faces.outline.opacity,
	);
	const hoverEdgeLine = makeEdgeHighlight(VIEWPORT_STYLES.edges.hover, VIEWPORT_STYLES.renderOrder.hoverEdges);
	const selectedEdgeLine = makeEdgeHighlight(VIEWPORT_STYLES.edges.selected, VIEWPORT_STYLES.renderOrder.selectedEdges);

	function makeEdgeHighlight(style: OutlinedLineStyle, renderOrder: number): OutlinedLineSegments {
		const line = new OutlinedLineSegments(style, renderOrder, VIEWPORT_STYLES.renderOrder.edgeOutlines);
		line.visible = false;
		scene.add(line);
		return line;
	}
	const sketchLines = new LineMaterial({
		linewidth: VIEWPORT_STYLES.sketches.lines.linewidth,
		transparent: true,
		opacity: VIEWPORT_STYLES.sketches.lines.opacity,
		depthTest: false,
		depthWrite: false,
		alphaToCoverage: false,
		toneMapped: false,
	});
	const sketchConstruction = new LineMaterial({
		linewidth: VIEWPORT_STYLES.sketches.construction.linewidth,
		transparent: true,
		opacity: VIEWPORT_STYLES.sketches.construction.opacity,
		depthTest: false,
		depthWrite: false,
		alphaToCoverage: false,
		toneMapped: false,
		dashed: true,
		dashSize: VIEWPORT_STYLES.sketches.construction.dashSize,
		gapSize: VIEWPORT_STYLES.sketches.construction.gapSize,
	});
	const sketchPoints = new PointsMaterial({
		size: VIEWPORT_STYLES.sketches.points.size, sizeAttenuation: false,
		transparent: true, opacity: VIEWPORT_STYLES.sketches.points.opacity, depthTest: false, depthWrite: false, toneMapped: false,
	});
	const highlightedLines = new LineMaterial({
		linewidth: VIEWPORT_STYLES.sketches.lines.highlightedLinewidth,
		transparent: true,
		opacity: VIEWPORT_STYLES.sketches.lines.highlightedOpacity,
		depthTest: false,
		depthWrite: false,
		alphaToCoverage: false,
		toneMapped: false,
	});
	const highlightedConstruction = new LineMaterial({
		linewidth: VIEWPORT_STYLES.sketches.construction.highlightedLinewidth,
		transparent: true,
		opacity: VIEWPORT_STYLES.sketches.construction.highlightedOpacity,
		depthTest: false,
		depthWrite: false,
		alphaToCoverage: false,
		toneMapped: false,
		dashed: true,
		dashSize: VIEWPORT_STYLES.sketches.construction.dashSize,
		gapSize: VIEWPORT_STYLES.sketches.construction.gapSize,
	});
	const highlightedPoints = sketchPoints.clone();
	highlightedPoints.size = VIEWPORT_STYLES.sketches.points.highlightedSize;
	// In the model's scene, as the picked path is, so the arrow that moves the plane shows over them.
	const pathSnaps = new Points(new BufferGeometry(), highlightedPoints);
	pathSnaps.renderOrder = VIEWPORT_STYLES.renderOrder.pathSnaps;
	pathSnaps.frustumCulled = pathSnaps.visible = false;
	scene.add(pathSnaps);
	/** The ends of the edges for tabs that the first offset is from. */
	const edgeStarts = new Points(new BufferGeometry(), highlightedPoints);
	edgeStarts.renderOrder = VIEWPORT_STYLES.renderOrder.pathSnaps;
	edgeStarts.frustumCulled = edgeStarts.visible = false;
	scene.add(edgeStarts);
	const originQuadrantGeometry = new PlaneGeometry(0.5, 0.5);
	const originOutlineGeometry = new LineSegmentsGeometry().setPositions([
		-0.5, -0.5, 0,  0.5, -0.5, 0,
		 0.5, -0.5, 0,  0.5,  0.5, 0,
		 0.5,  0.5, 0, -0.5,  0.5, 0,
		-0.5,  0.5, 0, -0.5, -0.5, 0,
	]);
	const originPlanes = new Group();
	originPlanes.visible = false;
	scene.add(originPlanes);
	const originPlaneViews = ORIGIN_AXES.map(axis => {
		const fillMaterial = new MeshBasicMaterial({
			side: DoubleSide, transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
			// Only the nearest fill may tint each sample. Leave the model depth intact.
			stencilWrite: true, stencilFunc: EqualStencilFunc, stencilRef: 0, stencilZPass: IncrementStencilOp,
		});
		const outlineMaterial = new LineMaterial({
			transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
		});
		const quadrants = [-0.25, 0.25].flatMap(u => [-0.25, 0.25].map(v => {
			const fill = new Mesh(originQuadrantGeometry, fillMaterial);
			fill.userData.axis = axis;
			if (axis === 'XZ') {
				fill.rotation.x = Math.PI / 2;
				fill.position.set(u, 0, v);
			} else if (axis === 'YZ') {
				fill.rotation.y = -Math.PI / 2;
				fill.position.set(0, v, u);
			} else {
				fill.position.set(u, v, 0);
			}
			originPlanes.add(fill);
			return fill;
		}));
		// Draw one continuous perimeter above all fills, without seams along the axes.
		const outline = new LineSegments2(originOutlineGeometry, outlineMaterial);
		outline.rotation.copy(quadrants[0].rotation);
		outline.renderOrder = ORIGIN_PLANE_RENDER_ORDER + 27;
		originPlanes.add(outline);
		const labelMaterial = new SpriteMaterial({
			transparent: true, opacity: VIEWPORT_STYLES.originPlanes.label.opacity.idle, depthTest: false, depthWrite: false, toneMapped: false,
		});
		const label = new Sprite(labelMaterial);
		label.userData.axis = axis;
		label.position.set(...originLabelPositions[axis]);
		label.scale.set(36 / ORIGIN_PLANE_PX, 22.5 / ORIGIN_PLANE_PX, 1);
		label.renderOrder = outline.renderOrder + 1;
		originPlanes.add(label);
		return { axis, quadrants, fillMaterial, outlineMaterial, label, labelMaterial };
	});
	const originPlaneMeshes = originPlaneViews.flatMap(view => view.quadrants);
	const originPlaneLabels = originPlaneViews.map(view => view.label);
	const originAxes = new Group();
	originAxes.visible = false;
	scene.add(originAxes);
	const originAxisViews = GLOBAL_AXES.map(axis => {
		const dir = globalAxisVectors[axis];
		const geometry = new LineSegmentsGeometry();
		geometry.setPositions([
			dir[0] * ORIGIN_AXIS_NEG, dir[1] * ORIGIN_AXIS_NEG, dir[2] * ORIGIN_AXIS_NEG,
			dir[0] * ORIGIN_AXIS_POS, dir[1] * ORIGIN_AXIS_POS, dir[2] * ORIGIN_AXIS_POS,
		]);
		const lineMaterial = new LineMaterial({
			linewidth: VIEWPORT_STYLES.originAxes.linewidth.idle,
			transparent: true,
			opacity: VIEWPORT_STYLES.originAxes.opacity.idle,
			depthTest: false,
			depthWrite: false,
			toneMapped: false,
		});
		const line = new LineSegments2(geometry, lineMaterial);
		line.renderOrder = ORIGIN_AXIS_RENDER_ORDER;
		const labelMaterial = new SpriteMaterial({
			transparent: true,
			opacity: VIEWPORT_STYLES.originAxes.label.opacity.idle,
			depthTest: false,
			depthWrite: false,
			toneMapped: false,
		});
		const label = new Sprite(labelMaterial);
		label.userData.globalAxis = axis;
		label.position.set(dir[0] * ORIGIN_AXIS_LABEL_POS, dir[1] * ORIGIN_AXIS_LABEL_POS, dir[2] * ORIGIN_AXIS_LABEL_POS);
		label.scale.set(24 / ORIGIN_AXIS_PX, 18 / ORIGIN_AXIS_PX, 1);
		label.renderOrder = ORIGIN_AXIS_RENDER_ORDER + 1;
		originAxes.add(line, label);
		return { axis, dir, line, lineMaterial, label, labelMaterial };
	});
	const originAxisLabels = originAxisViews.map(view => view.label);
	const hoverOverlay = makeOverlay(VIEWPORT_STYLES.faces.hover.opacity);
	const selectedOverlay = makeOverlay(VIEWPORT_STYLES.faces.selected.opacity);
	const draftNeutralStyle = VIEWPORT_STYLES.faces.neutral;
	const draftNeutralOutline = highlightOutlineMaterial(VIEWPORT_STYLES.faces.outline.linewidth, 1);
	const draftNeutralOverlay = makeOverlay(draftNeutralStyle.faceOpacity, draftNeutralOutline);
	const draftPlaneGeometry = new PlaneGeometry(1, 1);
	const draftPlaneFill = new Mesh(draftPlaneGeometry, new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: draftNeutralStyle.planeOpacity, depthWrite: false, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
	}));
	const draftPlaneOutline = new LineSegments(new EdgesGeometry(draftPlaneGeometry), new LineBasicMaterial({ depthWrite: false, toneMapped: false }));
	draftPlaneFill.renderOrder = VIEWPORT_STYLES.renderOrder.faceOverlay;
	draftPlaneOutline.renderOrder = VIEWPORT_STYLES.renderOrder.faceOutline;
	const draftPlaneGroup = new Group();
	draftPlaneGroup.visible = false;
	draftPlaneGroup.add(draftPlaneFill, draftPlaneOutline);
	scene.add(draftPlaneGroup);
	const draftGizmo = createDraftGizmo(host, getCamera, controls, onDraftAngle);

	let hovered: BodyPick | undefined;
	let hoveredPlane: DatumAxis | undefined;
	let hoveredOriginAxis: GlobalAxis | undefined;
	let selectedOriginAxes: readonly GlobalAxis[] = [];
	let patternOriginAxesVisible = true;
	let hoveredProfile: ProfilePick | undefined;
	const raycaster = new Raycaster();
	let pointerStart: { id: number; x: number; y: number; construction?: ConstructionViewportInput; movePoint?: ScenePointPick; reference?: ReferencePick } | undefined;
	let hoverPosition: { x: number; y: number } | undefined;
	let altHeld = false;
	let hoverFrame = 0;

	const gizmoScene = new Scene();
	const alignFrameMarkers = createFrameMarkers({ getCamera: () => activeCamera(), canvas: renderer.domElement });
	alignFrameMarkers.root.name = 'align-markers';
	gizmoScene.add(alignFrameMarkers.root);
	// In the model's scene, so that bodies hide the dots behind them.
	const alignPoints = createSnapPoints(render);
	scene.add(alignPoints.root);
	const overlaps = createOverlapLayer();
	scene.add(overlaps.root);
	const analysis = createAnalysisLayer(edgeMaterial);
	const comparison = createComparisonLayer();
	scene.add(analysis.root, comparison.root);
	const references = createReferenceLayer(theme);
	scene.add(references.root);
	let hoveredReference: number | undefined;
	let referenceFilter: ReferencePickFilter | undefined;
	let referenceHover: (ReferencePick & { markers: readonly Point3[]; samples: readonly { point: Point3 }[] }) | undefined;
	const hoverHint = document.createElement('div');
	hoverHint.className = 'mircad-hover-hint';
	hoverHint.hidden = true;
	host.append(hoverHint);
	/** Bodies that Surface Analysis draws in this frame: they are visible, though their usual look is not. */
	const paintedBodies = new Set<number>();
	const extrudeGizmo = createExtrudeGizmo(host, scene, getCamera, controls, {
		onTaperChange: onExtrudeTaper,
		requestRender: render,
	});
	const revolveGizmo = createRevolveGizmo(host, scene, getCamera, controls, {
		onAngleChange: onRevolveAngle,
		requestRender: render,
	});
	const chamferGizmo = createChamferGizmo(host, gizmoScene, getCamera, controls, {
		onChange: onChamferChange,
		requestRender: render,
	});
	const filletGizmo = createFilletGizmo(host, gizmoScene, getCamera, controls, {
		onChange: onFilletChange,
		requestRender: render,
	});
	const flangeGizmo = createFlangeGizmo(host, gizmoScene, getCamera, controls, {
		onChange: onFlangeChange,
		requestRender: render,
	});
	const tabSlotGizmo = createTabSlotGizmo(host, gizmoScene, getCamera, controls, { onChange: onTabSlotChange, requestRender: render });
	const pullGizmo = createPullGizmo(host, gizmoScene, getCamera, controls, {
		onChange: onPullChange,
		requestRender: render,
	});
	const transformGizmo = createTransformGizmo(host, gizmoScene, getCamera, controls, {
		onChange: onTransformChange,
		requestRender: render,
	});
	const extrudeDistance2Gizmo = createTransformGizmo(host, gizmoScene, getCamera, controls, {
		onChange: ({ translation }) => onExtrudeDistance2(translation[2]),
		requestRender: render,
	});
	const patternSpacing1Gizmo = createTransformGizmo(host, gizmoScene, getCamera, controls, {
		onChange: ({ translation }, commit) => onPattern?.spacing(1, translation[2], commit),
		requestRender: render,
	});
	const patternSpacing2Gizmo = createTransformGizmo(host, gizmoScene, getCamera, controls, {
		onChange: ({ translation }, commit) => onPattern?.spacing(2, translation[2], commit),
		requestRender: render,
	});
	const patternGizmo = createPatternGizmo(host, getCamera, copyIndex => onPattern?.toggleSuppression(copyIndex));
	const circularPatternGizmo = createCircularPatternGizmo(host, getCamera, controls, (angle, commit) => onPattern?.circularAngle?.(angle, commit));
	const pathPatternGizmo = createPathPatternGizmo(
		host,
		getCamera,
		controls,
		(value, commit) => onPattern?.pathStart?.(value, commit),
		(spacing, commit) => onPattern?.spacing(1, spacing, commit),
	);
	const shellGizmo = (side: ShellSide) => createPullGizmo(host, gizmoScene, getCamera, controls, {
		onChange: (thickness, commit) => onShellChange(side, thickness, commit),
		requestRender: render,
	}, { min: 0.1, max: maxShellThickness, step: 0.5 });
	const shellGizmos: Record<ShellSide, ReturnType<typeof createPullGizmo>> = { inside: shellGizmo('inside'), outside: shellGizmo('outside') };

	const coilGizmo = createCoilGizmo(host, gizmoScene, getCamera, controls, { onChange: onCoilChange, requestRender: render });

	const splineHandleGizmo = createSplineHandleGizmo(host, getCamera, controls, render);

	/** Gizmos with arrows and when they take the pointer. Where they overlap, the first one gets it. */
	const arrowGizmos: readonly { gizmo: ArrowControl<unknown>; takesPointer: (mode: ViewportPickMode) => boolean }[] = [
		{ gizmo: chamferGizmo, takesPointer: mode => mode === 'edge' },
		{ gizmo: filletGizmo, takesPointer: mode => mode === 'edge' },
		{ gizmo: flangeGizmo, takesPointer: showsEdgeTool },
		{ gizmo: tabSlotGizmo, takesPointer: mode => mode === 'edge' },
		{ gizmo: pullGizmo, takesPointer: mode => mode === 'pull' },
		{ gizmo: coilGizmo, takesPointer: mode => mode === 'construction' },
		{ gizmo: splineHandleGizmo, takesPointer: mode => mode === 'construction' },
		{ gizmo: transformGizmo, takesPointer: hasTransformArrows },
		{ gizmo: extrudeDistance2Gizmo, takesPointer: mode => mode === 'extrude' || mode === 'sweepPath' },
		{ gizmo: patternSpacing1Gizmo, takesPointer: mode => isPatternMode(mode) },
		{ gizmo: patternSpacing2Gizmo, takesPointer: mode => isPatternMode(mode) },
		{ gizmo: shellGizmos.inside, takesPointer: mode => mode === 'shell' },
		{ gizmo: shellGizmos.outside, takesPointer: mode => mode === 'shell' },
	];
	const draggedArrow = () => arrowGizmos.find(({ gizmo }) => gizmo.isDragging())?.gizmo;
	const gizmoDragging = () => Boolean(draggedArrow()) || extrudeGizmo.isDragging() || revolveGizmo.isDragging()
		|| circularPatternGizmo.isDragging() || pathPatternGizmo.isDragging();

	/** Highlights the arrow under the pointer, and no other. */
	function hoverArrows(ndc: Vector2 | undefined): { over: boolean; changed: boolean } {
		let over = false, changed = false;
		for (const { gizmo, takesPointer } of arrowGizmos) {
			const target: unknown = !over && ndc && takesPointer(pickMode) ? gizmo.hitTarget(ndc) : undefined;
			over ||= target !== undefined;
			changed = gizmo.setHoveredTarget(target) || changed;
		}
		return { over, changed };
	}

	function beginArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		return arrowGizmos.some(({ gizmo, takesPointer }) => {
			if (!takesPointer(pickMode)) return false;
			// Copies along a path are spaced along it, not along the arrow.
			if (gizmo === patternSpacing1Gizmo && pathPatternGizmo.hasState() && gizmo.hitTarget(ndc) !== undefined
				&& pathPatternGizmo.beginSpacingDrag(event)) return true;
			return gizmo.beginDrag(event, ndc);
		});
	}

	const endArrowDrag = (event: PointerEvent) => pathPatternGizmo.endSpacingDrag(event) || Boolean(draggedArrow()?.endDrag(event));

	function setSketchPointTexture(target: PointsMaterial, fill: string, stroke: string): void {
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 64;
		const ctx = canvas.getContext('2d');
		if (ctx) {
			ctx.beginPath();
			ctx.arc(32, 32, 22, 0, Math.PI * 2);
			ctx.fillStyle = fill;
			ctx.fill();
			ctx.lineWidth = 7;
			ctx.strokeStyle = stroke;
			ctx.stroke();
		}
		target.map?.dispose();
		target.map = Object.assign(new CanvasTexture(canvas), { colorSpace: SRGBColorSpace, needsUpdate: true });
		target.color.set('#ffffff');
		target.needsUpdate = true;
	}

	function makePlaneLabelTexture(text: string, color: string, halo: string): CanvasTexture {
		const canvas = document.createElement('canvas');
		canvas.width = 128;
		canvas.height = 80;
		const ctx = canvas.getContext('2d');
		if (ctx) {
			ctx.font = VIEWPORT_STYLES.originPlanes.label.font;
			ctx.textAlign = 'center';
			ctx.textBaseline = 'middle';
			ctx.lineJoin = 'round';
			ctx.lineWidth = VIEWPORT_STYLES.originPlanes.label.haloWidth;
			ctx.strokeStyle = halo;
			ctx.strokeText(text, canvas.width / 2, canvas.height / 2 + 2);
			ctx.fillStyle = color;
			ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 2);
		}
		const texture = new CanvasTexture(canvas);
		texture.colorSpace = SRGBColorSpace;
		texture.needsUpdate = true;
		return texture;
	}

	const originViewDir = new Vector3();

	function syncOriginPlanes(): void {
		const height = host.clientHeight;
		if (!originPlanes.visible || !height) return;
		const renderCamera = activeCamera();
		const worldUnitsPerPixel = worldPerPixelAt(renderCamera, ORIGIN_POINT, height);
		originPlanes.scale.setScalar(ORIGIN_PLANE_PX * worldUnitsPerPixel);
		originPlanes.updateMatrixWorld(true);
		// Let the hovered plane claim its entire footprint in the stencil.
		// Draw the remaining quadrants front to back in the uncovered area.
		const viewer = cameraDirectionFrom(renderCamera, ORIGIN_POINT, originViewDir);
		for (const fill of originPlaneMeshes) {
			if (fill.userData.axis === hoveredPlane) {
				fill.renderOrder = ORIGIN_PLANE_RENDER_ORDER - 1;
				continue;
			}
			const { x, y, z } = fill.position;
			const order = 9 * halfSpaceOrder(x, viewer.x) + 3 * halfSpaceOrder(y, viewer.y) + halfSpaceOrder(z, viewer.z);
			fill.renderOrder = ORIGIN_PLANE_RENDER_ORDER + order;
		}
	}

	function syncOriginPlaneStyles(): void {
		const { fillOpacity, outlineWidth, outlineOpacity, label, inactiveOpacityScale } = VIEWPORT_STYLES.originPlanes;
		const dimPlanes = hoveredPlane !== undefined || hoverOverlay.surface.visible;
		const idleScale = altHeld ? VIEWPORT_STYLES.originPlanes.altOpacityScale : dimPlanes ? inactiveOpacityScale : 1;
		const idleFillOpacity = resolveNumber(fillOpacity.idle, theme) * idleScale;
		const hoverFillOpacity = resolveNumber(fillOpacity.hover, theme);
		for (const view of originPlaneViews) {
			const selected = !altHeld && (pickMode === 'construction' ? constructionSelection?.datums.includes(view.axis)
				: pickMode === 'splitTool' && fillPlanes?.includes(view.axis));
			const active = selected || (!altHeld && hoveredPlane === view.axis);
			view.fillMaterial.opacity = selected ? resolveNumber(fillOpacity.selected, theme) : active ? hoverFillOpacity : idleFillOpacity;
			view.outlineMaterial.linewidth = active ? outlineWidth.hover : outlineWidth.idle;
			view.outlineMaterial.opacity = active ? outlineOpacity.hover : outlineOpacity.idle * idleScale;
			view.labelMaterial.opacity = active ? label.opacity.hover : label.opacity.idle * idleScale;
		}
	}

	function syncOriginAxesVisibility(): void {
		originAxes.visible = (pickMode === 'construction' && (constructionMode === 'axis' || constructionMode === 'path'))
			|| pickMode === 'axis' || ((pickMode === 'patternAxis' || pickMode === 'circularAxis') && patternOriginAxesVisible);
		if (!originAxes.visible) hoveredOriginAxis = undefined;
	}

	function syncOriginAxes(): void {
		const height = host.clientHeight;
		if (!originAxes.visible || !height) return;
		const renderCamera = activeCamera();
		const worldUnitsPerPixel = worldPerPixelAt(renderCamera, ORIGIN_POINT, height);
		originAxes.scale.setScalar(ORIGIN_AXIS_PX * worldUnitsPerPixel);
		originAxes.updateMatrixWorld(true);
	}

	function syncOriginAxisStyles(): void {
		const { linewidth, opacity, label } = VIEWPORT_STYLES.originAxes;
		const selectedAxes = pickMode === 'construction' ? constructionSelection?.axes : selectedOriginAxes;
		for (const view of originAxisViews) {
			const selected = selectedAxes?.includes(view.axis);
			const hoveredAxis = hoveredOriginAxis === view.axis;
			view.lineMaterial.linewidth = selected ? linewidth.selected : hoveredAxis ? linewidth.hover : linewidth.idle;
			view.lineMaterial.opacity = selected ? opacity.selected : hoveredAxis ? opacity.hover : opacity.idle;
			view.labelMaterial.opacity = selected ? label.opacity.selected : hoveredAxis ? label.opacity.hover : label.opacity.idle;
			const boost = selected || hoveredAxis ? 1.15 : 1;
			view.label.scale.set((24 * boost) / ORIGIN_AXIS_PX, (18 * boost) / ORIGIN_AXIS_PX, 1);
		}
	}

	function syncCursor(): void {
		if (gizmoDragging()) {
			renderer.domElement.style.cursor = 'grabbing';
			return;
		}
		if (arrowGizmos.some(({ gizmo }) => gizmo.isActive())) {
			renderer.domElement.style.cursor = 'grab';
			return;
		}
		const interactive = (pickMode === 'sketch' && (hoveredPlane !== undefined || hovered !== undefined || hoveredSketchPlane !== undefined))
			|| (pickMode === 'measure' && (hovered !== undefined || measureHover !== undefined))
			|| ((pickMode === 'extrude' || pickMode === 'revolve' || pickMode === 'loft' || pickMode === 'sweep' || pickMode === 'cellGrid' || pickMode === 'emboss' || pickMode === 'combine' || pickMode === 'pull' || pickMode === 'shell' || pickMode === 'draft' || pickMode === 'flatPattern' || pickMode === 'unfold' || pickMode === 'tabWall' || pickMode === 'draftPlane' || pickMode === 'mirror' || pickMode === 'mirrorPlane' || pickMode === 'splitBody' || pickMode === 'splitTool' || isSheetTool(pickMode) || pickMode === 'crossSheets' || pickMode === 'sectionPlane' || pickMode === 'patternBody' || pickMode === 'patternFace' || pickMode === 'mirrorFace' || pickMode === 'circularAxis' || pickMode === 'moveBody' || pickMode === 'moveFace' || pickMode === 'scaleBody' || pickMode === 'alignBody') && hovered !== undefined)
			|| (pickMode === 'alignSnap' && alignHover !== undefined)
			|| (pickMode === 'remove' && hovered !== undefined)
			|| hoveredReference !== undefined || referenceHover !== undefined
			|| (isHoleMode() && (holeHover !== undefined || hovered !== undefined))
			|| (pickMode === 'thread' && hovered !== undefined)
			|| (isTransformPointMode() && Boolean(movePointHover?.point))
			|| (pickMode === 'construction' && Boolean(constructionHover?.input))
			|| ((pickMode === 'patternConstruction' || pickMode === 'mirrorConstruction' || pickMode === 'patternAxis' || pickMode === 'circularAxis') && patternHoveredConstruction !== undefined)
			|| ((pickMode === 'axis' || pickMode === 'patternAxis' || pickMode === 'circularAxis') && hoveredOriginAxis !== undefined)
			|| ((pickMode === 'draftPlane' || pickMode === 'mirrorPlane' || pickMode === 'sectionPlane') && (hoveredPlane !== undefined || draftPlaneHover?.kind === 'construction'))
			|| (pickMode === 'splitTool' && (hoveredPlane !== undefined || splitToolHover?.kind === 'construction'))
			|| hoveredPiece !== undefined || hoveredLine !== undefined || hoveredProfile !== undefined || hoveredEdge !== undefined || hoveredSweepCurve !== undefined;
		renderer.domElement.style.cursor = interactive ? 'pointer' : '';
	}

	function sameProfilePick(
		a: { sketchId: number; regionIndex: number } | undefined,
		b: { sketchId: number; regionIndex: number } | undefined,
	): boolean {
		return a?.sketchId === b?.sketchId && a?.regionIndex === b?.regionIndex;
	}

	function syncProfileHighlights(): boolean {
		const pickingProfiles = isProfilePickMode();
		const selecting = pickMode === 'select';
		const profiles = pickMode === 'extrude'
			? extrudeGizmo.getState()?.selectedProfiles ?? []
			: pickMode === 'cellGrid' ? cellGridProfiles
			: pickMode === 'emboss' ? embossProfiles
			: highlightingLoft() ? loftProfiles
				: (pickMode === 'sweep' || pickMode === 'sweepPath') ? sweepProfiles
					: revolveProfiles;
		let changed = false;
		for (const view of sketches.values()) {
			for (const profile of view.profiles) {
				const { mesh } = profile;
				const ref = { sketchId: view.data.id, regionIndex: profile.index };
				// The parts of a text are picked together, so they light up together.
				const together = (index: number) => index === profile.index || Boolean(profile.text)
					&& view.profiles.some(other => other.index === index && other.text === profile.text);
				const isSel = pickMode === 'construction'
					? constructionSelection?.sketches.some(({ id, region }) => id === ref.sketchId && (region === undefined || region === ref.regionIndex))
					: (pickingProfiles || pickMode === 'axis' || pickMode === 'sweepPath') ? profiles.some(entry => sameProfilePick(entry, ref))
						: selecting && ref.sketchId === selectedSketch && (selectedRegions === 'all' || (selectedRegions !== undefined && together(selectedRegions)));
				const isHov = ((pickingProfiles || selecting || pickMode === 'construction') && !isSel
					&& hoveredProfile?.sketchId === ref.sketchId && together(hoveredProfile.regionIndex))
					|| (!isSel && externalHover?.kind === 'sketch' && externalHover.id === ref.sketchId);
				const highlighted = isSel || isHov;
				if (!mesh.visible) {
					mesh.visible = true;
					changed = true;
				}
				const targetMat = isSel ? profileSelectedMaterial : isHov ? profileHoverMaterial : profileIdleMaterial;
				const targetOrder = highlighted
					? VIEWPORT_STYLES.renderOrder.profileHighlighted
					: VIEWPORT_STYLES.renderOrder.profileIdle;
				if (mesh.material !== targetMat || mesh.renderOrder !== targetOrder) {
					mesh.material = targetMat;
					mesh.renderOrder = targetOrder;
					changed = true;
				}
				if (highlighted && profile.outline === undefined) {
					const positions = boundaryPositions(mesh.geometry);
					profile.outline = positions.length
						? new LineSegments2(new LineSegmentsGeometry().setPositions(positions), profileOutlineMaterial)
						: null;
					if (profile.outline) {
						profile.outline.renderOrder = VIEWPORT_STYLES.renderOrder.profileOutline;
						mesh.add(profile.outline);
						changed = true;
					}
				}
				if (profile.outline && profile.outline.visible !== highlighted) {
					profile.outline.visible = highlighted;
					changed = true;
				}
			}
		}
		return changed;
	}

	function faceCoplanarWithPlane(pick: BodyPick, plane: SketchPlane): boolean {
		const model = models.get(pick.body);
		if (!model || pick.face === undefined) return false;
		const triangles = model.faceTriangles.get(pick.face);
		if (!triangles?.length) return false;
		const { indices, positions } = model.mesh;
		const tri = triangles[0];
		const i0 = indices[tri] * 3, i1 = indices[tri + 1] * 3, i2 = indices[tri + 2] * 3;
		const a = new Vector3(positions[i0], positions[i0 + 1], positions[i0 + 2]);
		const b = new Vector3(positions[i1], positions[i1 + 1], positions[i1 + 2]);
		const c = new Vector3(positions[i2], positions[i2 + 1], positions[i2 + 2]);
		const faceNormal = b.sub(a).cross(c.sub(a));
		if (faceNormal.lengthSq() < 1e-12) return false;
		faceNormal.normalize();
		const planeNormal = new Vector3(...plane.x_dir).cross(new Vector3(...plane.y_dir)).normalize();
		if (Math.abs(faceNormal.dot(planeNormal)) < 1 - 1e-4) return false;
		const dist = Math.abs(
			(a.x - plane.origin[0]) * planeNormal.x
			+ (a.y - plane.origin[1]) * planeNormal.y
			+ (a.z - plane.origin[2]) * planeNormal.z,
		);
		return dist <= 1e-2;
	}

	function isTargetCompatibleWithExtrudePlane(target: ModelPickTarget): boolean {
		if (target.kind === 'face' && !isPlanarFace(target.pick)) return false;
		const activePlane = extrudeGizmo.getState()?.plane;
		if (!activePlane) return true;
		if (target.kind === 'profile') {
			const view = sketches.get(target.sketchId);
			return Boolean(view && coplanarPlanes(view.data.plane, activePlane));
		}
		return faceCoplanarWithPlane(target.pick, activePlane);
	}

	function isProfilePickMode(): boolean {
		return pickMode === 'extrude' || pickMode === 'revolve' || pickMode === 'loft' || pickMode === 'sweep' || pickMode === 'cellGrid' || pickMode === 'emboss';
	}

	function pickModelTargetAt(x: number, y: number, preferFace = false): ModelPickTarget | undefined {
		if (preferFace) {
			const pick = pickAt(x, y);
			return pick ? { kind: 'face', pick } : undefined;
		}
		return modelTargetAt(x, y)?.target;
	}

	function modelTargetAt(x: number, y: number): { target: ModelPickTarget; distance: number } | undefined {
		const pointer = pointerNdc(x, y);
		if (!pointer) return;
		camera.updateMatrixWorld();
		raycaster.setFromCamera(pointer, camera);

		const profileMeshes: Mesh[] = [];
		for (const view of sketches.values()) {
			if (!view.group.visible) continue;
			// Idle regions are still pickable in Select even when their fill is hidden.
			for (const { mesh } of view.profiles) profileMeshes.push(mesh);
		}
		const profileHit = profileMeshes.length ? raycaster.intersectObjects(profileMeshes, false)[0] : undefined;

		const surfaces = [...models.values()].map(model => model.surface).filter(surface => surface.visible);
		const bodyHit = surfaces.length ? raycaster.intersectObjects(surfaces, false).find(hit => !isPointClipped(hit.point)) : undefined;

		if (profileHit) {
			const profile: ProfilePick = {
				kind: 'profile',
				sketchId: profileHit.object.userData.sketchId as number,
				regionIndex: profileHit.object.userData.regionIndex as number,
			};
			const preferProfile = isProfilePickMode() && (pickMode !== 'extrude' || isTargetCompatibleWithExtrudePlane(profile));
			if (preferProfile || !bodyHit || profileHit.distance <= bodyHit.distance + 1e-2) return { target: profile, distance: profileHit.distance };
		}
		if (bodyHit) {
			const body = bodyHit.object.userData.body as number;
			return { distance: bodyHit.distance, target: {
				kind: 'face',
				pick: { body, face: bodyHit.faceIndex == null ? undefined : models.get(body)?.mesh.faces[bodyHit.faceIndex] },
			} };
		}
		return undefined;
	}

	/** The mesh under the pointer, unless something is as near: `distance` is how far that is. */
	function referenceAt(x: number, y: number, distance = Infinity): ReferenceHit | undefined {
		const pointer = pointerNdc(x, y);
		if (!pointer || overlay) return;
		camera.updateMatrixWorld();
		raycaster.setFromCamera(pointer, camera);
		const hit = references.pick(raycaster.ray, isPointClipped);
		return hit && hit.distance < distance - Math.max(0.05, sceneExtent() * 1e-4) ? hit : undefined;
	}

	/** What a mesh offers a tool under the pointer. A center stays in reach once the pointer has been on its surface. */
	function pickReferenceAt(x: number, y: number, radius: number, filter = referenceFilter, distance = Infinity): typeof referenceHover {
		if (!filter) return;
		const hit = referenceAt(x, y, distance);
		const region = hit && references.regionAt(hit);
		const samples = region && hit ? [
			...region.corners, ...region.circles.map(circle => circle.center), ...references.triangleCorners(hit),
			...(region.shape.kind === 'sphere' ? [region.shape.origin] : []),
		].map(point => ({ point })) : [];
		if (filter === 'point') {
			const near = nearestViewportSample(x, y, radius, samples);
			const kept = near ?? (referenceHover && nearestViewportSample(x, y, radius, referenceHover.samples));
			if (kept && !near && referenceHover) return { ...referenceHover, point: kept.point, snapped: true };
			if (!hit || !region) return;
			return { id: hit.id, region, point: near?.point ?? hit.point.toArray(), snapped: Boolean(near), markers: samples.map(sample => sample.point), samples };
		}
		if (!hit || !region) return;
		const rect = renderer.domElement.getBoundingClientRect();
		const edge = filter === 'direction' ? nearestSegment(region.edges, x - rect.left, y - rect.top, radius) : undefined;
		return { id: hit.id, region, point: hit.point.toArray(), snapped: false, markers: [], samples: [], edge };
	}

	type MeshSample = { point: Point3; reference: MeshPointInput };

	/** The points of a mesh around a place on it, as inputs that follow the mesh: corners and centers, and the place itself. */
	function meshSamplesAt(hit: ReferenceHit): { region: ReferenceRegion; samples: MeshSample[]; surface: MeshSample } | undefined {
		const region = references.regionAt(hit), item = references.item(hit.id);
		if (!region || !item) return;
		const { shape } = region;
		const corners = references.triangleCorners(hit);
		const [a, b, c] = corners.map(point => new Vector3(...point));
		const facet = b.sub(a).cross(c.sub(a)).normalize().toArray();
		const around = 'direction' in shape ? shape.direction : undefined;
		const out = shape.kind === 'plane' ? shape.direction : facet;
		const sample = (point: Point3, normal: Point3): MeshSample => ({
			point, reference: { kind: 'meshPoint', reference: hit.id, point: meshPoint(point, item), normal: meshDirection(normal, item) },
		});
		return {
			region, surface: sample(hit.point.toArray(), out),
			samples: [
				...region.circles.map(circle => sample(circle.center, around ?? circle.normal)),
				...(shape.kind === 'sphere' ? [sample(shape.origin, [0, 0, 1])] : []),
				...[...region.corners, ...corners].map(point => sample(point, out)),
			],
		};
	}

	/** How far the pointer's ray has gone when it meets a body. A mesh only counts in front of that. */
	const bodyDistance = (hit: { point: Vector3 } | undefined) => hit && hit.point.distanceTo(raycaster.ray.origin);

	function nearestSegment(segments: readonly (readonly [Point3, Point3])[], x: number, y: number, radius: number): readonly [Point3, Point3] | undefined {
		let best: readonly [Point3, Point3] | undefined, nearest = radius;
		for (const segment of segments) {
			const from = constructionGizmo.toScreen(segment[0]), to = constructionGizmo.toScreen(segment[1]);
			if (!from || !to) continue;
			const along = to.clone().sub(from), offset = new Vector2(x, y).sub(from);
			const place = along.lengthSq() ? Math.max(0, Math.min(1, offset.dot(along) / along.lengthSq())) : 0;
			const distance = offset.addScaledVector(along, -place).length();
			if (distance < nearest) [best, nearest] = [segment, distance];
		}
		return best;
	}

	/** A few words next to the pointer. */
	function showHoverHint(text: string | undefined, x = 0, y = 0): void {
		hoverHint.hidden = !text;
		if (!text) return;
		const rect = host.getBoundingClientRect();
		hoverHint.textContent = text;
		hoverHint.style.left = `${x - rect.left + 14}px`;
		hoverHint.style.top = `${y - rect.top + 18}px`;
	}

	const surfaceHint = (region: ReferenceRegion | undefined) => region && 'radius' in region.shape ? `Ø ${(region.shape.radius * 2).toFixed(2)} mm` : undefined;

	function projectViewportSegment(points: readonly [Point3, Point3], width: number, height: number): [Vector2, Vector2, number, number] | undefined {
		const renderCamera = activeCamera();
		const [a, b] = points.map(point => new Vector3(...point).applyMatrix4(renderCamera.matrixWorldInverse));
		const { near, far } = renderCamera;
		const depthA = -a.z, depthB = -b.z;
		if (Math.max(depthA, depthB) < near || Math.min(depthA, depthB) > far) return;
		const clip = (from: Vector3, to: Vector3, depth: number, targetDepth: number) => {
			const visibleDepth = Math.max(near, Math.min(far, depth));
			return visibleDepth === depth ? from : from.clone().lerp(to, (visibleDepth - depth) / (targetDepth - depth));
		};
		const clippedA = clip(a, b, depthA, depthB);
		const clippedB = clip(b, a, depthB, depthA);
		const toScreen = (point: Vector3) => {
			point.applyMatrix4(renderCamera.projectionMatrix);
			return new Vector2((point.x + 1) * width / 2, (1 - point.y) * height / 2);
		};
		const depth = [-clippedA.z, -clippedB.z] as const;
		return [toScreen(clippedA), toScreen(clippedB), ...depth];
	}

	const PATH_CONNECT_TOL = 0.05;
	function pointNearAny(p: Point3, targets: readonly Point3[]): boolean {
		return targets.some(q => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) <= PATH_CONNECT_TOL);
	}
	function pathEdgeAllowed(pick: EdgePick, start: Point3, end: Point3): boolean {
		if (pickMode !== 'patternPath' || !pathPickFilter) return true;
		if (pathPickFilter.selectedEdges.some(entry => sameEdgePick(entry, pick))) return true;
		if (pathPickFilter.closed) return false;
		return pointNearAny(start, pathPickFilter.openEndpoints) || pointNearAny(end, pathPickFilter.openEndpoints);
	}
	function pathCurveAllowed(sketchId: number, curveId: string, points: readonly Point3[]): boolean {
		if (pickMode !== 'patternPath' || !pathPickFilter) return true;
		if (pathPickFilter.selectedCurves.some(entry => entry.sketchId === sketchId && entry.curveId === curveId)) return true;
		if (pathPickFilter.closed || points.length < 2) return false;
		return pointNearAny(points[0], pathPickFilter.openEndpoints) || pointNearAny(points[points.length - 1], pathPickFilter.openEndpoints);
	}

	function edgeEndpoints(pick: EdgePick, forMeasure = false): [Point3, Point3] | undefined {
		const model = models.get(pick.body);
		if (!model) return undefined;
		const idx = model.edgeKeys.findIndex(key => key && sameEdgePick({ body: pick.body, edge: key }, pick));
		if (idx < 0) return undefined;
		const { edgePoints, edgeOffsets } = model.mesh;
		const startIdx = edgeOffsets[idx];
		const endIdx = edgeOffsets[idx + 1] - 1;
		if (endIdx < startIdx) return undefined;
		if (forMeasure && isCircularLoop(meshEdgePoints(model.mesh, idx))) return undefined;
		const s = startIdx * 3;
		const e = endIdx * 3;
		return [
			[edgePoints[s], edgePoints[s + 1], edgePoints[s + 2]],
			[edgePoints[e], edgePoints[e + 1], edgePoints[e + 2]],
		];
	}

	function pickEdgeAt(x: number, y: number, radius: number, straightOnly = false, onFace?: BodyPick, visibleOnly = false): EdgePick | undefined {
		const rect = renderer.domElement.getBoundingClientRect();
		const pointer = new Vector2(x - rect.left, y - rect.top);
		camera.updateMatrixWorld();
		const maxDistSq = radius * radius;
		const candidates: { pick: EdgePick; distance: number; depth: number; x: number; y: number }[] = [];
		for (const [body, { surface, mesh: { edgePoints, edgeOffsets }, edgeKeys, straightEdges }] of models) {
			if (!surface.visible || (onFace && body !== onFace.body)) continue;
			const faceEdges = onFace?.face === undefined ? undefined : models.get(body)?.edgeFaces[onFace.face] ?? [];
			for (const [i, edge] of edgeKeys.entries()) {
				if (!edge || (pickMode === 'openEdge' && !('border' in edge)) || (straightOnly && !straightEdges[i]) || (faceEdges && !faceEdges.includes(i))) continue;
				const startOff = edgeOffsets[i];
				const endOff = edgeOffsets[i + 1] - 1;
				if (endOff <= startOff) continue;
				if (pickMode === 'patternPath' && pathPickFilter) {
					const s = startOff * 3;
					const e = endOff * 3;
					const startPt: Point3 = [edgePoints[s], edgePoints[s + 1], edgePoints[s + 2]];
					const endPt: Point3 = [edgePoints[e], edgePoints[e + 1], edgePoints[e + 2]];
					if (!pathEdgeAllowed({ body, edge }, startPt, endPt)) continue;
				}
				for (let j = edgeOffsets[i] + 1; j < edgeOffsets[i + 1]; j++) {
					const k = j * 3;
					const rawA: Point3 = [edgePoints[k - 3], edgePoints[k - 2], edgePoints[k - 1]];
					const rawB: Point3 = [edgePoints[k], edgePoints[k + 1], edgePoints[k + 2]];
					const clipped = clipSegmentToSections(rawA, rawB);
					if (!clipped) continue;
					const [a, b] = clipped;
					const screen = projectViewportSegment([a, b], rect.width, rect.height);
					if (!screen) continue;
					const [from, to, depthA, depthB] = screen;
					const delta = to.clone().sub(from);
					const lengthSquared = delta.lengthSq();
					const t = lengthSquared ? Math.max(0, Math.min(1, pointer.clone().sub(from).dot(delta) / lengthSquared)) : 0;
					const closest = from.addScaledVector(delta, t);
					const distance = closest.distanceToSquared(pointer);
					if (distance >= maxDistSq) continue;
					const depth = camera instanceof OrthographicCamera
						? depthA + (depthB - depthA) * t
						: 1 / ((1 - t) / depthA + t / depthB);
					candidates.push({ pick: { body, edge }, distance, depth, x: closest.x, y: closest.y });
				}
			}
		}
		if (!candidates.length) return;
		// The nearest first, so few of them need a look at what is in front of them.
		candidates.sort((a, b) => a.distance - b.distance);
		const nearer = (next: typeof candidates[number], best: typeof candidates[number] | undefined) =>
			!best || next.distance + 1 < best.distance || (Math.abs(next.distance - best.distance) <= 1 && next.depth < best.depth);
		let visible: typeof candidates[number] | undefined;
		let occluded: typeof candidates[number] | undefined;
		const probe = surfaceDepthNear(pointer.x, pointer.y, radius, rect);
		for (const next of candidates) {
			if (visible && next.distance > visible.distance + 1) break;
			if (visible && !nearer(next, visible)) continue;
			const hitDepth = probe(next.x, next.y);
			const pixelDepth = camera instanceof OrthographicCamera
				? (camera.top - camera.bottom) / (camera.zoom * rect.height)
				: 2 * next.depth / (camera.projectionMatrix.elements[5] * rect.height);
			if (hitDepth === undefined || hitDepth + pixelDepth * 2 >= next.depth) visible = next;
			else if (nearer(next, occluded)) occluded = next;
		}
		return visible?.pick ?? (visibleOnly ? undefined : occluded?.pick);
	}

	/** How deep the bodies' surface is at places on screen within `radius` of one, in pixels of the canvas. */
	function surfaceDepthNear(x: number, y: number, radius: number, rect: DOMRect): (x: number, y: number) => number | undefined {
		// While bodies are being moved, what shows is not where the bodies' own meshes are.
		if (moveBodyPreview && isTransformPreviewMode()) return (x, y) => {
			const hit = pickSurfaceAt(x + rect.left, y + rect.top);
			return hit && -hit.point.applyMatrix4(camera.matrixWorldInverse).z;
		};
		const meshes = [...models.values()].filter(model => model.surface.visible).map(model => model.mesh);
		return createSurfaceProbe(meshes, camera, { x, y, radius, width: rect.width, height: rect.height }, isPointClipped);
	}

	function measureConstructionPoint(id: number): Point3 | undefined {
		const geometry = constructionItems.find(item => item.id === id)?.geometry;
		return geometry?.kind === 'point' && !isPointClipped(tempClipPoint.set(...geometry.point)) ? geometry.point : undefined;
	}

	function* measureCenterSources() {
		for (const [body, model] of models) {
			if (model.surface.visible) yield { body, mesh: model.mesh, arcCenters: model.arcCenters, keys: model.edgeKeys };
		}
	}

	/** The center to lead the pointer to: of the edge under it, or of the circle it is inside. */
	function measureGuideAt(hit: { target: MeasureTarget; point?: Point3 } | undefined, x: number, y: number): Point3 | undefined {
		if (hit?.point) return hit.target.kind === 'edge' ? hit.point : undefined;
		const filter = measureState?.filter ?? 'auto';
		if (filter === 'edge' || filter === 'face' || filter === 'body') return;
		return enclosingMeasureCenter(measureCenterSources(), camera, renderer.domElement.getBoundingClientRect(), x, y,
			point => !isPointClipped(point), filter === 'center' ? undefined : (sx, sy) => pickSurfaceAt(sx, sy)?.point);
	}

	function pickMeasureAt(x: number, y: number, radius: number, preview = false): { target: MeasureTarget; point?: Point3; face?: BodyPick; mesh?: typeof referenceHover } | undefined {
		const filter = measureState?.filter ?? 'auto';
		if (filter === 'auto' || filter === 'vertex') {
			const id = constructionGizmo.pick(x, y, 'point', new Set(), radius);
			const point = id === undefined ? undefined : measureConstructionPoint(id);
			if (id !== undefined && point) return { target: { kind: 'construction', id }, point };
		}
		if (filter === 'auto' || filter === 'vertex' || filter === 'center') {
			const meshHit = referenceAt(x, y, bodyDistance(pickSurfaceAt(x, y)));
			const mesh = meshHit && meshSamplesAt(meshHit);
			if (mesh && meshHit) {
				const centers = mesh.region.circles.length + Number(mesh.region.shape.kind === 'sphere');
				const found = nearestViewportSample(x, y, radius, filter === 'auto' ? mesh.samples : filter === 'center' ? mesh.samples.slice(0, centers) : mesh.samples.slice(centers))
					?? (filter === 'auto' ? mesh.surface : undefined);
				return found && { target: found.reference, point: found.point, mesh: { id: meshHit.id, region: mesh.region, point: found.point, snapped: false, markers: [], samples: [] } };
			}
			const hit = pickMeasureCenter(measureCenterSources(), camera, renderer.domElement.getBoundingClientRect(),
				x, y, filter === 'auto' ? radius * 0.8 : radius, point => !isPointClipped(point),
				filter === 'center' ? undefined : (sx, sy) => pickSurfaceAt(sx, sy)?.point);
			if (hit) return { target: { kind: 'center', body: hit.source.body, index: hit.edge, key: hit.source.keys[hit.edge] }, point: hit.point };
			if (filter === 'center' && !preview) return;
		}
		const edge = filter === 'auto' || filter === 'edge' || filter === 'vertex' || filter === 'center'
			? pickEdgeAt(x, y, radius, false, undefined, true) : undefined;
		if (edge && (filter === 'auto' || filter === 'vertex')) {
			const rect = renderer.domElement.getBoundingClientRect();
			const pointer = new Vector2(x - rect.left, y - rect.top);
			let best = (radius * (filter === 'vertex' ? 1 : 0.8)) ** 2;
			let hit: { target: MeasureTarget; point: Point3 } | undefined;
			for (const [i, point] of (edgeEndpoints(edge, true) ?? []).entries()) {
				if (isPointClipped(tempClipPoint.set(...point))) continue;
				const screen = projectViewportSegment([point, point], rect.width, rect.height)?.[0];
				if (!screen) continue;
				const distance = screen.distanceToSquared(pointer);
				if (distance >= best) continue;
				const surface = pickSurfaceAt(screen.x + rect.left, screen.y + rect.top);
				const depth = -new Vector3(...point).applyMatrix4(camera.matrixWorldInverse).z;
				const hitDepth = surface && -surface.point.applyMatrix4(camera.matrixWorldInverse).z;
				const pixelDepth = worldPerPixelAt(camera, new Vector3(...point), rect.height);
				if (hitDepth !== undefined && hitDepth + pixelDepth * 2 < depth) continue;
				best = distance;
				hit = { target: { kind: 'vertex', ...edge, end: i === 1 }, point };
			}
			if (hit) return hit;
		}
		if (edge && preview) {
			const model = models.get(edge.body)!;
			const index = model.edgeKeys.findIndex(key => key && sameEdge(key, edge.edge));
			const point = measureCenterPreview(model, index, point => !isPointClipped(point));
			if (point) return { target: { kind: 'edge', ...edge }, point };
		}
		if (filter === 'vertex' || filter === 'center') return;
		if (edge) return { target: { kind: 'edge', ...edge } };
		if (filter === 'edge') return;
		const pick = pickSurfaceAt(x, y)?.pick;
		if (!pick) return;
		if (filter === 'body') return { target: { kind: 'body', body: pick.body }, face: { body: pick.body } };
		const face = pick.face === undefined ? undefined : models.get(pick.body)?.faceKeys[pick.face];
		if (face) return { target: { kind: 'face', body: pick.body, face }, face: pick };
	}

	function appendEdge(positions: number[], mesh: ModelMesh, index: number): void {
		const { edgeOffsets, edgePoints } = mesh;
		for (let j = edgeOffsets[index] + 1; j < edgeOffsets[index + 1]; j++) {
			const k = j * 3;
			positions.push(...edgePoints.subarray(k - 3, k + 3));
		}
	}

	function paintEdges(
		line: OutlinedLineSegments,
		picks: readonly EdgePick[],
		extraChain: readonly { body: number; indices: number[] }[] = [],
		polylines: readonly (readonly Point3[])[] = [],
	): void {
		const positions: number[] = [];
		for (const pick of picks) {
			const model = models.get(pick.body);
			if (!model?.surface.visible) continue;
			const index = model.edgeKeys.findIndex(edge => edge && sameEdge(edge, pick.edge));
			if (index < 0) continue;
			appendEdge(positions, model.mesh, index);
		}
		for (const { body, indices } of extraChain) {
			const model = models.get(body);
			if (model?.surface.visible) for (const index of indices) appendEdge(positions, model.mesh, index);
		}
		for (const poly of polylines) {
			for (let i = 1; i < poly.length; i++) {
				positions.push(...poly[i - 1], ...poly[i]);
			}
		}
		line.setPositions(positions);
	}

	function syncEdgeHighlights(): void {
		const active = pickMode === 'select' || picksEdges();
		const sweeping = pickMode === 'sweep' || pickMode === 'sweepPath' || pickMode === 'axis';
		const patternPathActive = isPatternMode() && (sweepEdges.length > 0 || sweepEdgeChain.length > 0 || sweepSketchCurves.length > 0);
		selectedEdgeLine.setOpacity(picksEdges()
			? VIEWPORT_STYLES.edges.selected.edgeToolOpacity
			: VIEWPORT_STYLES.edges.selected.opacity);
		const selections = pickMode === 'measure' ? measureEdges : pickMode === 'construction'
			? constructionPath ? [] : constructionSelection?.edges ?? []
			: highlightingLoft() ? loftRailEdges
			: (sweeping || patternPathActive) ? sweepEdges
				: isHoleMode() ? holeEdges : (active || isPatternMode()) ? selectedEdges : [];
		const chain = pickMode === 'edge' ? filletAutomatic : (sweeping || patternPathActive) ? sweepEdgeChain : [];
		const polylines = pickMode === 'construction' && constructionPath ? [constructionPath.outline().map(entry => entry.point)]
			: highlightingLoft() ? loftRailCurves
			: (sweeping || patternPathActive) ? sweepSketchCurves
			: (showsSplitTool() && splitToolCurve ? [splitToolCurve] : []);
		paintEdges(selectedEdgeLine, selections, chain, polylines);
		const hover = hoveredEdge;
		const hoverEdges = hover && (active || pickMode === 'measure' || pickMode === 'holeEdge' || pickMode === 'construction' || pickMode === 'sweepPath' || pickMode === 'patternPath' || pickMode === 'axis' || pickMode === 'patternAxis' || pickMode === 'circularAxis')
			&& !selections.some(edge => sameEdgePick(edge, hover)) ? [hover] : [];
		const hoverPolys = (pickMode === 'sweepPath' || pickMode === 'patternPath' || pickMode === 'splitTool' || pickMode === 'construction') && hoveredSweepCurve ? [hoveredSweepCurve] : [];
		paintEdges(hoverEdgeLine, hoverEdges, [], hoverPolys);
	}

	/** The ends of a shown edge that is straight. */
	function straightEdgeEnds({ body, edge }: EdgePick): readonly [Point3, Point3] | undefined {
		const model = models.get(body);
		const index = model?.edgeKeys.findIndex(key => key && sameEdge(key, edge)) ?? -1;
		return model?.straightEdges[index] ?? undefined;
	}

	/** A shown edge as a curve in space. */
	function edgeCurve({ body, edge }: EdgePick): PathCurve | undefined {
		const model = models.get(body);
		const index = model?.edgeKeys.findIndex(key => key && sameEdge(key, edge)) ?? -1;
		return model && index >= 0 ? edgePathCurve(model.mesh, index, model) : undefined;
	}

	/** Points along an edge of a shown body. */
	function edgeLine(pick: EdgePick): Point3[] | undefined {
		const model = models.get(pick.body);
		if (!model) return undefined;
		const index = model.edgeKeys.findIndex(key => key && sameEdge(key, pick.edge));
		return index < 0 ? undefined : meshEdgePoints(model.mesh, index).map(point => point.toArray());
	}

	/** The edge and those that carry on smoothly from it on its body. */
	function edgeSmoothChain(pick: EdgePick): EdgePick[] {
		const model = models.get(pick.body);
		if (!model) return [pick];
		const curves = new Map<EdgeKey, PathCurve>();
		let seed: EdgeKey | undefined;
		for (const [index, key] of model.edgeKeys.entries()) {
			const curve = key && edgePathCurve(model.mesh, index, model);
			if (!curve) continue;
			curves.set(key, curve);
			if (sameEdge(key, pick.edge)) seed = key;
		}
		return seed ? smoothChain(curves, seed).map(edge => ({ body: pick.body, edge })) : [pick];
	}

	/** The open edges of a shown body and where they end. */
	function openEdges(body: number): { edge: EdgeKey; ends: readonly [Point3, Point3] }[] {
		const model = models.get(body);
		if (!model) return [];
		const { edgeOffsets, edgePoints } = model.mesh;
		const point = (index: number): Point3 => [edgePoints[index * 3], edgePoints[index * 3 + 1], edgePoints[index * 3 + 2]];
		return model.edgeKeys.flatMap((edge, index) => edge && 'border' in edge && edgeOffsets[index + 1] > edgeOffsets[index]
			? [{ edge, ends: [point(edgeOffsets[index]), point(edgeOffsets[index + 1] - 1)] as const }] : []);
	}

	const splineOutlines = new WeakMap<SplineGeometry, Point3[]>();

	/** A spline of the construction under the pointer, nearer to it than `radius`. */
	function pickSplineAt(x: number, y: number, radius: number, excluded: ReadonlySet<number>): PathCurveHit | undefined {
		const id = constructionGizmo.pick(x, y, 'curve', excluded, radius);
		const geometry = constructionItems.find(item => item.id === id)?.geometry;
		if (id === undefined || geometry?.kind !== 'curve') return;
		const points = splineOutlines.get(geometry) ?? splinePoints(geometry);
		// The same array while the pointer stays on the spline, so that nothing is drawn anew.
		splineOutlines.set(geometry, points);
		return { target: { kind: 'construction', id }, points };
	}

	/** The splines that would not carry the path of a pattern on. */
	function detachedSplines(): ReadonlySet<number> {
		const filter = pickMode === 'patternPath' ? pathPickFilter : undefined;
		if (!filter) return new Set();
		return new Set(constructionItems.flatMap(({ id, geometry }) => {
			if (geometry.kind !== 'curve' || filter.selectedSplines.includes(id)) return [];
			const ends = [geometry.path.at(0), geometry.path.at(geometry.path.length)];
			return !filter.closed && ends.some(({ point }) => pointNearAny(point.toArray(), filter.openEndpoints)) ? [] : [id];
		}));
	}

	/** The sketch curve or spline, or the edge, that a click picks for a path. */
	function pickPathAt(x: number, y: number, other: boolean, isTouch = false): { curve?: PathCurveHit; edge?: EdgePick } {
		const edge = () => pickEdgeAt(x, y, isTouch ? EDGE_TOUCH_PICK_RADIUS_PX : EDGE_PICK_RADIUS_PX);
		const curve = (): PathCurveHit | undefined => {
			const radius = isTouch ? 18 : 9;
			const sketched = pickSketchCurveAt(x, y, radius);
			const spline = pathSplines || pickMode === 'patternPath' ? pickSplineAt(x, y, sketched?.distance ?? radius, detachedSplines()) : undefined;
			return spline ?? sketched;
		};
		if (!pathEdgesFirst || pickMode !== 'sweepPath') {
			const found = other ? undefined : curve();
			return found ? { curve: found } : { edge: edge() };
		}
		const found = other ? undefined : edge();
		return found ? { edge: found } : { curve: curve() };
	}

	function pickSketchCurveAt(x: number, y: number, radius: number): { target: { kind: 'sketch'; sketchId: number; curveId: string }; points: Point3[]; distance: number } | undefined {
		const rect = renderer.domElement.getBoundingClientRect();
		const pointer = new Vector2(x - rect.left, y - rect.top);
		camera.updateMatrixWorld();
		let nearest = radius * radius;
		let hit: PathCurveHit<'sketch'> | undefined;
		for (const { data, group, curves } of sketches.values()) {
			if (!group.visible || data.id === sketchView?.id) continue;
			for (const { id, points } of curves) {
				if (!pathCurveAllowed(data.id, id, points)) continue;
				for (let i = 1; i < points.length; i++) {
					const screen = projectViewportSegment([points[i - 1], points[i]], rect.width, rect.height);
					if (!screen) continue;
					const [screenA, screenB] = screen;
					const offset = pointer.clone().sub(screenA);
					const delta = screenB.sub(screenA);
					const length = delta.lengthSq();
					const t = length ? Math.max(0, Math.min(1, offset.dot(delta) / length)) : 0;
					const distance = offset.sub(delta.multiplyScalar(t)).lengthSq();
					if (distance < nearest) {
						nearest = distance;
						hit = { target: { kind: 'sketch', sketchId: data.id, curveId: id }, points };
					}
				}
			}
		}
		return hit && { ...hit, distance: Math.sqrt(nearest) };
	}

	/** Geometry under the pointer that can be projected into the open sketch: a vertex or a sketch point
	 * first, then a body's edge or another sketch's curve. `points` outline it in the open sketch. */
	function pickSketchReference(x: number, y: number): { source: SketchReferenceSource; points: Coordinates[]; loop?: string } | undefined {
		if (!sketchView) return;
		const { id, plane } = sketchView;
		const outline = (points: readonly Point3[]): Coordinates[] => {
			const flat = points.map(point => {
				const offset = point.map((value, i) => value - plane.origin[i]);
				const along = (axis: Point3) => axis.reduce((sum, value, i) => sum + value * offset[i], 0);
				return [along(plane.x_dir), along(plane.y_dir)] as Coordinates;
			});
			return flat.every(([u, v]) => Math.hypot(u - flat[0][0], v - flat[0][1]) < 1e-6) ? flat.slice(0, 1) : flat;
		};
		// The sketch camera has drawn what the pointer is over.
		const modelCamera = camera;
		camera = sketchCamera;
		try {
			const rect = renderer.domElement.getBoundingClientRect();
			const pointer = new Vector2(x - rect.left, y - rect.top);
			const distanceTo = (point: Point3) => projectViewportSegment([point, point], rect.width, rect.height)?.[0].distanceTo(pointer) ?? Infinity;
			const edge = pickEdgeAt(x, y, PROJECT_PICK_RADIUS_PX);
			let nearest = PROJECT_PICK_RADIUS_PX;
			let hit: { source: SketchReferenceSource; points: Coordinates[] } | undefined;
			for (const [i, point] of ((edge && edgeEndpoints(edge, true)) ?? []).entries()) {
				const distance = distanceTo(point);
				if (distance >= nearest || isPointClipped(tempClipPoint.set(...point))) continue;
				nearest = distance;
				hit = { source: { kind: 'vertex', body: edge!.body, edge: edge!.edge, end: i === 1 }, points: outline([point]) };
			}
			for (const view of sketches.values()) {
				if (!view.group.visible || view.data.id === id) continue;
				for (const { point, reference } of view.snapPoints) {
					// Profile centers and midpoints are not points of the sketch.
					if (reference?.kind !== 'sketchPoint' || !/^\["(?:point"|curve",.*"(?:start|end|center)")/.test(reference.sample)) continue;
					const distance = distanceTo(point);
					if (distance >= nearest) continue;
					nearest = distance;
					hit = { source: { kind: 'sketchPoint', sketch: reference.id, sample: reference.sample }, points: outline([point]) };
				}
			}
			if (hit) return hit;
			if (edge) {
				const { mesh, edgeKeys } = models.get(edge.body)!;
				const index = edgeKeys.findIndex(key => key && sameEdge(key, edge.edge));
				return { source: { kind: 'edge', ...edge }, points: outline(meshEdgePoints(mesh, index).map(point => point.toArray())) };
			}
			const curve = pickSketchCurveAt(x, y, PROJECT_PICK_RADIUS_PX);
			if (curve) return { source: { kind: 'sketchCurve', sketch: curve.target.sketchId, curve: curve.target.curveId }, points: outline(curve.points) };
			let section: SectionView | undefined;
			for (const view of sketchSection) {
				for (let i = 1; i < view.points.length; i++) {
					const screen = projectViewportSegment([sketchPoint(plane, view.points[i - 1]), sketchPoint(plane, view.points[i])], rect.width, rect.height);
					if (!screen) continue;
					const [from, to] = screen, along = to.clone().sub(from), length = along.lengthSq();
					const share = length ? Math.max(0, Math.min(1, pointer.clone().sub(from).dot(along) / length)) : 0;
					const distance = from.clone().addScaledVector(along, share).distanceTo(pointer);
					if (distance < nearest) [nearest, section] = [distance, view];
				}
			}
			return section && { source: section.source, points: section.points, loop: section.loop };
		} finally {
			camera = modelCamera;
		}
	}

	function setEdgeSelection(next: readonly EdgePick[]): void {
		if (next.length === selectedEdges.length && next.every((edge, i) => sameEdgePick(edge, selectedEdges[i]))) return;
		selectedEdges = next;
		syncEdgeHighlights();
		render();
	}

	function pickSketchAxisAt(x: number, y: number, radius: number) {
		const rect = renderer.domElement.getBoundingClientRect();
		const pointer = new Vector2(x - rect.left, y - rect.top);
		camera.updateMatrixWorld();
		let nearest = radius * radius;
		let line: { target: SketchAxisPick; points: [Point3, Point3]; distanceSquared: number } | undefined;
		for (const { data, group, axisLines } of sketches.values()) {
			if (!group.visible) continue;
			for (const { id, points } of axisLines) {
				const screen = projectViewportSegment(points, rect.width, rect.height);
				if (!screen) continue;
				const [screenA, screenB] = screen;
				const offset = pointer.clone().sub(screenA);
				const delta = screenB.sub(screenA);
				const length = delta.lengthSq();
				const t = length > 0 ? Math.max(0, Math.min(1, offset.dot(delta) / length)) : 0;
				const distance = offset.distanceToSquared(delta.multiplyScalar(t));
				if (distance < nearest) {
					nearest = distance;
					line = { target: { kind: 'line', sketchId: data.id, line: id }, points, distanceSquared: distance };
				}
			}
		}
		return line;
	}

	/** Whether what is revolved can turn about a line: it must lie in the plane of the profiles. */
	function inRevolvePlane(points: readonly [Point3, Point3]): boolean {
		if (!revolvePlane) return true;
		const origin = new Vector3(...revolvePlane.origin);
		const normal = new Vector3(...revolvePlane.x_dir).cross(new Vector3(...revolvePlane.y_dir));
		return points.every(point => Math.abs(new Vector3(...point).sub(origin).dot(normal)) <= 1e-6);
	}

	/** `edge` and `originAxis` are what to highlight for a target that is not shown as a line. */
	function pickAxisAt(x: number, y: number, radius: number, preferFace: boolean): { target: AxisPick; points?: [Point3, Point3]; edge?: EdgePick; originAxis?: GlobalAxis } | undefined {
		const source = preferFace ? 'face' : axisSource;
		const takes = (kind: AxisPickSource) => source === 'auto' || source === kind;
		const originHit = (axis: GlobalAxis | undefined) => axis && { target: { kind: 'global' as const, axis }, originAxis: axis };
		const label = takes('origin') ? originHit(pickOriginAxisAt(x, y, radius, true)) : undefined;
		if (label) return label;
		const line = takes('line') ? pickSketchAxisAt(x, y, radius) : undefined;
		if (line && line.distanceSquared <= 16) return line;

		// An edge or an origin axis out of the profiles' plane gives way to the face behind it.
		const edgePick = takes('edge') ? pickEdgeAt(x, y, EDGE_PICK_RADIUS_PX, true) : undefined;
		const edge = edgePick && { target: { kind: 'edge' as const, pick: edgePick }, edge: edgePick };
		const ends = edgePick && straightEdgeEnds(edgePick);
		if (ends && inRevolvePlane(ends)) return edge;
		const origin = takes('origin') ? originHit(pickOriginAxisAt(x, y, radius)) : undefined;
		if (origin && inRevolvePlane([[0, 0, 0], globalAxisDirection(origin.originAxis)])) return origin;
		const other = line ?? edge ?? origin;
		if (!takes('face')) return other;

		const hit = pickSurfaceAt(x, y);
		if (!hit || hit.pick.face === undefined) return other;
		const model = models.get(hit.pick.body);
		const axis = model?.faceAxes[hit.pick.face];
		if (!axis) return other ?? { target: { kind: 'face', pick: hit.pick } };

		const side = new Line3();
		const closest = new Vector3();
		let boundary: string | undefined;
		let distance = Infinity;
		for (const candidate of axis.boundary) {
			side.start.set(...candidate.a);
			side.end.set(...candidate.b);
			side.closestPointToPoint(hit.point, true, closest);
			const next = closest.distanceToSquared(hit.point);
			if (next < distance) {
				distance = next;
				boundary = candidate.key;
			}
		}
		const size = model?.surface.geometry.boundingBox?.getSize(new Vector3()).length() ?? 0;
		return {
			target: { kind: 'face', pick: hit.pick, boundary },
			points: faceAxisSegment(axis, Math.max(10, size / 2), revolvePlane, boundary),
		};
	}

	function paintAxis(line: SVGLineElement, points: readonly [Point3, Point3] | undefined): void {
		const screen = points && projectViewportSegment(points, host.clientWidth, host.clientHeight);
		line.style.display = screen ? '' : 'none';
		if (!screen) return;
		const [a, b] = screen;
		line.setAttribute('x1', String(a.x));
		line.setAttribute('y1', String(a.y));
		line.setAttribute('x2', String(b.x));
		line.setAttribute('y2', String(b.y));
	}

	function makeOverlay(opacity: number, outlineMaterial = faceOutlineMaterial) {
		const material = new MeshBasicMaterial({
			transparent: true, opacity, depthWrite: false, toneMapped: false,
			polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
		});
		const surface = new Mesh(new BufferGeometry(), material);
		surface.visible = false;
		surface.renderOrder = VIEWPORT_STYLES.renderOrder.faceOverlay;
		const outline = new LineSegments2(new LineSegmentsGeometry(), outlineMaterial);
		outline.visible = false;
		outline.renderOrder = VIEWPORT_STYLES.renderOrder.faceOutline;
		scene.add(surface, outline);
		return { surface, outline, signature: '' };
	}

	function samePick(a: BodyPick | undefined, b: BodyPick | undefined): boolean {
		return a?.body === b?.body && a?.face === b?.face;
	}

	function pointerNdc(x: number, y: number): Vector2 | undefined {
		const rect = renderer.domElement.getBoundingClientRect();
		if (!rect.width || !rect.height || x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return;
		return new Vector2((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
	}

	function pickOriginPlaneAt(x: number, y: number, labelOnly = false): DatumAxis | undefined {
		if (!originPlanes.visible) return;
		const pointer = pointerNdc(x, y);
		if (!pointer) return;
		syncOriginPlanes();
		raycaster.setFromCamera(pointer, camera);
		const hit = raycaster.intersectObjects(originPlaneLabels, false)[0]
			?? (labelOnly ? undefined : raycaster.intersectObjects(originPlaneMeshes, false)[0]);
		return hit?.object.userData.axis as DatumAxis | undefined;
	}

	function pickOriginAxisAt(x: number, y: number, radius: number, labelOnly = false): GlobalAxis | undefined {
		if (!originAxes.visible) return;
		const pointer = pointerNdc(x, y);
		if (!pointer) return;
		syncOriginAxes();
		raycaster.setFromCamera(pointer, camera);
		const labelHit = raycaster.intersectObjects(originAxisLabels, false)[0];
		if (labelHit) return labelHit.object.userData.globalAxis as GlobalAxis | undefined;
		if (labelOnly) return;
		const rect = renderer.domElement.getBoundingClientRect();
		const cursor = new Vector2(x - rect.left, y - rect.top);
		const scale = originAxes.scale.x;
		let nearest = radius * radius;
		let best: GlobalAxis | undefined;
		for (const view of originAxisViews) {
			const a: Point3 = [view.dir[0] * ORIGIN_AXIS_NEG * scale, view.dir[1] * ORIGIN_AXIS_NEG * scale, view.dir[2] * ORIGIN_AXIS_NEG * scale];
			const b: Point3 = [view.dir[0] * ORIGIN_AXIS_POS * scale, view.dir[1] * ORIGIN_AXIS_POS * scale, view.dir[2] * ORIGIN_AXIS_POS * scale];
			const screen = projectViewportSegment([a, b], rect.width, rect.height);
			if (!screen) continue;
			const [screenA, screenB] = screen;
			const offset = cursor.clone().sub(screenA);
			const delta = screenB.sub(screenA);
			const lenSq = delta.lengthSq();
			const t = lenSq > 0 ? Math.max(0, Math.min(1, offset.dot(delta) / lenSq)) : 0;
			const distSq = offset.distanceToSquared(delta.multiplyScalar(t));
			if (distSq < nearest) {
				nearest = distSq;
				best = view.axis;
			}
		}
		return best;
	}

	function pickSurfaceAt(x: number, y: number) {
		const pointer = pointerNdc(x, y);
		if (!pointer) return;
		const useMovePreview = Boolean(moveBodyPreview && isTransformPreviewMode());
		const surfaces: Mesh[] = [];
		for (const [id, model] of models) {
			if (!model.surface.visible) continue;
			const clone = useMovePreview ? moveBodyPreview?.clonesById.get(id) : undefined;
			if (clone) {
				clone.surface.updateMatrixWorld(true);
				surfaces.push(clone.surface);
				if (moveBodyPreview?.createCopy) surfaces.push(model.surface);
			} else {
				surfaces.push(model.surface);
			}
		}
		camera.updateMatrixWorld();
		raycaster.setFromCamera(pointer, camera);
		const hit = raycaster.intersectObjects(surfaces, false).find(entry => !isPointClipped(entry.point));
		if (!hit) return;
		const body = hit.object.userData.body as number;
		const movedPreview = Boolean(hit.object.userData.movePreview);
		const rawNormal = (hit.normal ?? hit.face?.normal ?? new Vector3(0, 0, 1)).clone()
			.multiplyScalar(hit.normal && hit.face && hit.normal.dot(hit.face.normal) < 0 ? -1 : 1);
		if (movedPreview && moveBodyPreview) {
			rawNormal.transformDirection(moveBodyPreview.matrix);
		}
		return {
			pick: { body, face: hit.faceIndex == null ? undefined : models.get(body)?.mesh.faces[hit.faceIndex] },
			point: hit.point,
			triangle: hit.faceIndex,
			normal: rawNormal.normalize(),
			movedPreview,
		};
	}

	type ConstructionHit = {
		input?: ConstructionViewportInput;
		face?: BodyPick;
		datum?: DatumAxis;
		edge?: EdgePick;
		line?: Segment;
		profile?: ProfilePick;
		markers?: readonly Point3[];
		marker?: Point3;
		gridSnap?: boolean;
		/** A construction item to highlight that `input` does not name itself. */
		constructionId?: number;
		curve?: Point3[];
		mesh?: typeof referenceHover;
		repick?: ScenePointPick['repick'];
	};
	let constructionHover: ConstructionHit | undefined;
	/** The path picked so far for a plane along a path. */
	let constructionPath: Path | undefined;
	let primitivePlane: SketchPlane | undefined;
	let hoveredSketchPlane: number | undefined;

	/**
	 * Where a click in empty space puts a point of the spline: on the plane through the point before
	 * that faces the viewer, or on XY for the first one, unless XY is seen from the side.
	 */
	function splinePlane(points: readonly Point3[]): { frame: SketchPlane; gridded: boolean } {
		camera.updateMatrixWorld();
		const last = points.at(-1);
		const facing = Math.abs(camera.getWorldDirection(new Vector3()).z);
		if (!last && facing >= 0.15) return { frame: XY_PLANE, gridded: true };
		// Seen from straight above or below, the plane is level and the grid lies over it.
		if (last && facing > 1 - 1e-9) return { frame: { ...XY_PLANE, origin: [0, 0, last[2]] }, gridded: true };
		const direction = (column: number) => new Vector3().setFromMatrixColumn(camera.matrixWorld, column).normalize().toArray();
		return { frame: { origin: last ?? controls.target.toArray(), x_dir: direction(0), y_dir: direction(1) }, gridded: false };
	}

	function pickPlacementPlanePoint(x: number, y: number, frame: SketchPlane | undefined, snap?: ConstructionHit, gridded = true): ConstructionHit | undefined {
		if (!frame) return snap;
		const ndc = pointerNdc(x, y);
		if (!ndc) return snap;
		camera.updateMatrixWorld();
		raycaster.setFromCamera(ndc, camera);
		const normal = planeNormal(frame);
		if (Math.abs(raycaster.ray.direction.dot(normal)) < 1e-6) return snap;
		const plane = new Plane().setFromNormalAndCoplanarPoint(normal, new Vector3(...frame.origin));
		const hit = raycaster.ray.intersectPlane(plane, new Vector3());
		if (!hit) return snap;
		const intersection = hit.toArray();
		const coordinates = gridded ? grid.snapCoordinates(intersection) : undefined;
		const point = coordinates ? sketchPoint(frame, coordinates) : intersection;
		return {
			input: { kind: 'planePoint', point, coordinates },
			marker: point,
			markers: [...(snap?.markers ?? []), point],
			gridSnap: Boolean(coordinates),
		};
	}

	const picksPlanes = (mode: ConstructionViewportPickMode | undefined) =>
		mode === 'plane' || mode === 'midplane' || mode === 'perpendicularBase' || mode === 'perpendicularReference';

	/** A cylindrical, conical or toroidal face under the pointer. */
	function pickRoundFace(x: number, y: number) {
		const hit = pickSurfaceAt(x, y);
		const model = hit && models.get(hit.pick.body);
		if (!hit || !model || hit.pick.face === undefined) return;
		const axis = model.faceAxes[hit.pick.face], round = model.roundSurfaces[hit.pick.face];
		if (axis && !axis.planar && round) return { input: { kind: 'faceAxis', face: axis.key } as const, face: hit.pick, point: hit.point.toArray(), round };
	}

	/** The round surface of a mesh under the pointer, with its axis. */
	function pickMeshRound(x: number, y: number) {
		const mesh = pickReferenceAt(x, y, 0, 'surface', bodyDistance(pickSurfaceAt(x, y)));
		const input = mesh && regionAxis(mesh.id, mesh.region.region);
		return input && { input, mesh, line: input.points.map(point => placedOn(mesh.id, point)) as [Point3, Point3] };
	}

	const placedOn = (id: number, point: Point3): Point3 => {
		const item = references.item(id);
		return item ? placedPoint(point, item) : point;
	};

	/** A straight edge of a mesh near the pointer, or with `round` the axis of the round surface there. */
	function pickMeshAxis(x: number, y: number, radius: number, round: boolean): ConstructionHit | undefined {
		const mesh = pickReferenceAt(x, y, radius, 'direction', bodyDistance(pickSurfaceAt(x, y)));
		const item = mesh && references.item(mesh.id);
		if (!mesh || !item) return;
		if (mesh.edge) {
			const [a, b] = mesh.edge;
			return { input: { kind: 'meshAxis', reference: mesh.id, points: [meshPoint(a, item), meshPoint(b, item)] }, line: mesh.edge, mesh };
		}
		const axis = round ? pickMeshRound(x, y) : undefined;
		return axis && { input: axis.input, line: axis.line, mesh: axis.mesh };
	}

	function pickPerpendicularBase(x: number, y: number, alt: boolean, radius: number): ConstructionHit | undefined {
		const rect = renderer.domElement.getBoundingClientRect();
		raycaster.setFromCamera(new Vector2((x - rect.left) * 2 / rect.width - 1, 1 - (y - rect.top) * 2 / rect.height), camera);
		const ray = { origin: raycaster.ray.origin.toArray(), direction: raycaster.ray.direction.toArray() };
		const hit = pickConstruction(x, y, alt, radius, 'plane');
		const input = hit?.input;
		if (input && (input.kind === 'datum' || input.kind === 'construction' || input.kind === 'face' || input.kind === 'sketch' || input.kind === 'meshPlane')) {
			return { ...hit, constructionId: input.kind === 'construction' ? input.id : undefined, input: { kind: 'perpendicularBase', base: input, ray } };
		}
		const mesh = pickMeshRound(x, y);
		if (mesh) return { mesh: mesh.mesh, marker: mesh.mesh.point, input: { kind: 'perpendicularBase', base: mesh.input, ray, point: mesh.mesh.point } };
		const face = pickRoundFace(x, y);
		return face && { face: face.face, marker: face.point, input: { kind: 'perpendicularBase', base: face.input, ray, point: face.point } };
	}

	/** An axis or curve for a plane along a path. An axis in front of an edge wins, as for other axes. */
	function pickConstructionPath(x: number, y: number, alt: boolean, radius: number): ConstructionHit | undefined {
		if (!alt) {
			if (constructionPath) {
				const rect = renderer.domElement.getBoundingClientRect();
				const snap = pathSnapAt(constructionPath, new Vector2(x - rect.left, y - rect.top), radius, constructionGizmo.toScreen);
				if (snap) return { input: { kind: 'pathPoint', distance: snap.distance }, marker: snap.point };
			}
			const axis = pickOriginAxisAt(x, y, radius, true);
			if (axis) return { input: { kind: 'global', axis } };
			const id = constructionGizmo.pick(x, y, 'axis', excludedConstruction, radius);
			if (id !== undefined) return { input: { kind: 'construction', id } };
			const sketched = pickSketchCurveAt(x, y, radius);
			const curve = pickSplineAt(x, y, sketched?.distance ?? radius, excludedConstruction) ?? sketched;
			if (curve) {
				return { input: { kind: 'pathCurve', curve: curve.target }, curve: curve.points, constructionId: curve.target.kind === 'construction' ? curve.target.id : undefined };
			}
		}
		const edge = pickEdgeAt(x, y, radius);
		if (edge) return { input: { kind: 'pathCurve', curve: { kind: 'edge', ...edge } }, edge };
		const mesh = pickMeshAxis(x, y, radius, true);
		if (mesh) return mesh;
		const axis = alt ? undefined : pickOriginAxisAt(x, y, radius);
		if (axis) return { input: { kind: 'global', axis } };
	}

	/** What a tangent of a spline can follow: an edge, a curve of a sketch, or a planar or round face. */
	function pickTangentGuide(x: number, y: number, alt: boolean, radius: number): ConstructionHit | undefined {
		if (!alt) {
			const edge = pickEdgeAt(x, y, radius);
			if (edge) return { input: { kind: 'edge', ...edge }, edge };
			const sketched = pickSketchCurveAt(x, y, radius);
			if (sketched) return { input: { kind: 'sketchLine', id: sketched.target.sketchId, line: sketched.target.curveId }, curve: sketched.points };
		}
		const hit = pickSurfaceAt(x, y);
		const axis = hit?.pick.face === undefined ? undefined : models.get(hit.pick.body)?.faceAxes[hit.pick.face];
		if (hit && axis?.planar) return { input: { kind: 'face', face: axis.key }, face: hit.pick };
		const round = pickRoundFace(x, y);
		return round && { input: round.input, face: round.face };
	}

	function pickConstruction(x: number, y: number, alt: boolean, radius: number, mode = constructionMode): ConstructionHit | undefined {
		if (!mode) return;
		if (mode === 'tangentFace' || mode === 'surfaceAxis') {
			const mesh = pickMeshRound(x, y);
			if (mesh) return { input: mesh.input, line: mode === 'surfaceAxis' ? mesh.line : undefined, mesh: mesh.mesh };
		}
		if (mode === 'tangentFace') {
			const face = pickRoundFace(x, y);
			return face && face.round.tube === undefined ? { input: face.input, face: face.face } : undefined;
		}
		if (mode === 'perpendicularBase') return pickPerpendicularBase(x, y, alt, radius);
		if (mode === 'path') return pickConstructionPath(x, y, alt, radius);
		if (mode === 'splineTangent') return pickTangentGuide(x, y, alt, radius);
		if (mode === 'perpendicularReference') {
			const point = alt ? undefined : pickConstruction(x, y, false, radius, 'scenePoint');
			if (point?.input) return point;
			const plane = pickConstruction(x, y, alt, radius, 'plane');
			return plane ? { ...plane, markers: point?.markers, repick: point?.repick } : point;
		}
		const spline = mode === 'splinePoint' ? splineDrawing : undefined;
		if (spline) {
			if (constructionGizmo.overFinish(x, y)) return { input: { kind: 'splineFinish' } };
			const index = constructionGizmo.pickFitPoint(x, y, radius);
			if (index !== undefined) return { input: { kind: 'fitPoint', index }, marker: spline.points[index] };
			if (!spline.extended) {
				const place = constructionGizmo.pickSplineCurve(x, y, radius);
				return place && { input: { kind: 'splineCurve', ...place }, marker: place.point };
			}
		}
		const primitivePoint = mode === 'primitivePoint';
		const constructPoint = mode === 'constructPoint' || mode === 'splinePoint';
		const preferFace = alt && !constructPoint;
		if (primitivePoint && preferFace) return pickPlacementPlanePoint(x, y, primitivePlane);
		const midplane = mode === 'midplane';
		const pickingPlane = mode === 'plane' || midplane;
		if (pickingPlane && !preferFace) {
			const axis = pickOriginPlaneAt(x, y, true);
			if (axis) return { input: { kind: 'datum', axis }, datum: axis };
		}
		if (mode === 'axis' && !preferFace) {
			const axis = pickOriginAxisAt(x, y, radius, true);
			if (axis) return { input: { kind: 'global', axis } };
		}
		const pickingPoint = mode === 'point' || mode === 'scenePoint' || primitivePoint || constructPoint;
		const kind = pickingPlane ? 'plane' : mode === 'axis' ? 'axis' : pickingPoint ? 'point' : undefined;
		if (kind && !preferFace) {
			const id = constructionGizmo.pick(x, y, kind, excludedConstruction, radius);
			if (id !== undefined) return { input: { kind: 'construction', id } };
		}
		if (mode === 'plane' && !preferFace) {
			const axis = pickOriginPlaneAt(x, y);
			if (axis) return { input: { kind: 'datum', axis }, datum: axis };
		}
		if (mode === 'axis' || mode === 'edge') {
			const sketch = mode === 'axis' && !preferFace ? pickSketchAxisAt(x, y, radius) : undefined;
			if (sketch && sketch.distanceSquared <= 16) {
				return { input: { kind: 'sketchLine', id: sketch.target.sketchId, line: sketch.target.line }, line: sketch.points };
			}
			const edge = pickEdgeAt(x, y, radius, true);
			if (edge) return { input: { kind: 'edge', ...edge }, edge };
			if (sketch) return { input: { kind: 'sketchLine', id: sketch.target.sketchId, line: sketch.target.line }, line: sketch.points };
			const mesh = pickMeshAxis(x, y, radius, mode === 'axis');
			if (mesh) return mesh;
			const axis = mode === 'axis' && !preferFace ? pickOriginAxisAt(x, y, radius) : undefined;
			if (axis) return { input: { kind: 'global', axis } };
			return;
		}
		const hit = pickSurfaceAt(x, y);
		const mesh = mode === 'face' || pickingPlane ? pickReferenceAt(x, y, 0, 'surface', bodyDistance(hit)) : undefined;
		const meshPlane = mesh && regionPlane(mesh.id, mesh.region.region);
		const model = hit && models.get(hit.pick.body);
		const faceIndex = hit?.pick.face;
		const axis = faceIndex === undefined ? undefined : model?.faceAxes[faceIndex];
		if (mode === 'face') {
			if (mesh) return meshPlane && { input: meshPlane, mesh };
			if (hit && axis?.planar) return { input: { kind: 'face', face: axis.key }, face: hit.pick };
			return;
		}
		if (mode === 'surfaceAxis') {
			if (hit && axis && !axis.planar) {
				return { input: { kind: 'faceAxis', face: axis.key }, line: faceAxisSegment(axis, sceneExtent() * 0.35), face: hit.pick };
			}
			return;
		}
		const ref = axis?.planar ? { kind: 'face', face: axis.key } as const : undefined;
		if (pickingPlane) {
			const sketch = preferFace ? undefined : pickConstructionSketch(x, y, radius, mesh ? new Vector3(...mesh.point) : hit?.point, midplane && axis?.planar ? -1e-2 : 1e-2);
			if (sketch) {
				const { data } = sketch.view;
				const sketchRef = { kind: 'sketch', id: data.id } as const;
				const region = data.regions?.find(region => region.index === sketch.profile?.regionIndex);
				const reference = region && !region.text
					? { ...sketchRef, region: { signature: region.signature, area: region.area, ...(region.boundary ? { boundary: region.boundary } : {}) } }
					: sketchRef;
				return { input: reference, profile: sketch.profile };
			}
			if (midplane && !preferFace) {
				const datum = pickOriginPlaneAt(x, y);
				if (datum) return { input: { kind: 'datum', axis: datum }, datum };
			}
			if (mesh) return meshPlane && { input: meshPlane, mesh };
			if (ref && hit) return { input: ref, face: hit.pick };
			return;
		}
		const picked = pickScenePoint(x, y, radius, {
			hit, preferFace, plane: primitivePoint ? primitivePlane : undefined,
			associativeOnly: primitivePoint, allowSurface: constructPoint || primitivePoint,
			previous: constructionHover?.repick,
		});
		const hitResult = picked && {
			face: picked.face, profile: picked.profile, marker: picked.marker, markers: picked.markers, repick: picked.repick, mesh: picked.mesh,
		};
		if (picked?.snapped && picked.reference) return { ...hitResult, input: picked.reference };
		if (!primitivePoint && !constructPoint) return hitResult;
		if (primitivePoint) {
			const planeHit = pickPlacementPlanePoint(x, y, primitivePlane, hitResult);
			if (planeHit?.gridSnap) return planeHit;
			return picked?.reference ? { ...hitResult, input: picked.reference } : planeHit;
		}
		if (picked?.reference) return { ...hitResult, input: { kind: 'surfacePoint', reference: picked.reference } };
		const { frame, gridded } = spline ? splinePlane(spline.points) : { frame: XY_PLANE, gridded: true };
		return pickPlacementPlanePoint(x, y, frame, hitResult, gridded);
	}

	/** Where the drawn spline would go on to if the pointer clicked. */
	function splineTip(hit: ConstructionHit | undefined): Point3 | undefined {
		const input = hit?.input;
		if (!input || !splineDrawing || input.kind === 'splineFinish') return;
		if (input.kind === 'fitPoint') return input.index === 0 && splineDrawing.closable ? splineDrawing.points[0] : undefined;
		if (input.kind !== 'construction') return hit.marker;
		const geometry = constructionItems.find(item => item.id === input.id)?.geometry;
		return geometry?.kind === 'point' ? geometry.point : undefined;
	}

	type ScenePointSample = { point: Point3; reference?: PointReference; movedPreview?: boolean };
	type ScenePointPick = Partial<ScenePointSample> & {
		snapped?: boolean;
		markers: readonly Point3[];
		marker?: Point3;
		face?: BodyPick;
		profile?: ProfilePick;
		constructionId?: number;
		mesh?: typeof referenceHover;
		repick?: (x: number, y: number, radius: number) => ScenePointPick | undefined;
	};

	function nearestViewportSample<T extends { point: Point3 }>(x: number, y: number, radius: number, samples: readonly T[]): T | undefined {
		if (!samples.length) return;
		const rect = renderer.domElement.getBoundingClientRect();
		const cursor = new Vector2(x - rect.left, y - rect.top);
		camera.updateMatrixWorld();
		let nearest = radius * radius, bestDepth = -Infinity;
		let sample: T | undefined;
		for (const candidate of samples) {
			const screen = constructionGizmo.toScreen(candidate.point);
			if (!screen) continue;
			const distance = cursor.distanceToSquared(screen);
			if (distance >= radius * radius || (sample && distance > nearest + 1e-3)) continue;
			const depth = tempClipPoint.set(...candidate.point).applyMatrix4(camera.matrixWorldInverse).z;
			if (!sample || distance < nearest - 1e-3 || depth > bestDepth + 1e-4) {
				nearest = distance; bestDepth = depth; sample = candidate;
			}
		}
		return sample;
	}

	function pickScenePoint(x: number, y: number, radius: number, options: {
		hit?: ReturnType<typeof pickSurfaceAt>;
		preferFace?: boolean;
		constructionPoints?: boolean;
		hole?: boolean;
		extraFaces?: readonly (BodyPick | undefined)[];
		plane?: SketchPlane;
		includeFreeSketchPoints?: boolean;
		associativeOnly?: boolean;
		requireBodyRef?: boolean;
		allowSurface?: boolean;
		allowOrigin?: boolean;
		previous?: ScenePointPick['repick'];
	}): ScenePointPick | undefined {
		const { preferFace = false, hole = false } = options;
		if (options.constructionPoints && !preferFace) {
			const id = constructionGizmo.pick(x, y, 'point', excludedConstruction, radius);
			const entry = id !== undefined ? constructionItems.find(item => item.id === id) : undefined;
			if (entry?.geometry.kind === 'point') {
				return { point: entry.geometry.point, reference: { kind: 'construction', id: entry.id }, snapped: true, markers: [], constructionId: entry.id };
			}
		}
		const surfaceHit = 'hit' in options ? options.hit : pickSurfaceAt(x, y);
		// A hole goes into a body, so a mesh is no place for it.
		const meshHit = hole ? undefined : referenceAt(x, y, bodyDistance(surfaceHit));
		const mesh = meshHit && meshSamplesAt(meshHit);
		const hit = meshHit ? undefined : surfaceHit;
		const sketch = preferFace ? undefined : pickConstructionSketch(x, y, radius, meshHit?.point ?? hit?.point, 1e-2);
		const faces = [hit?.pick, ...(options.extraFaces ?? [])].filter((pick, i, all): pick is BodyPick =>
			pick?.face !== undefined && all.findIndex(other => samePick(pick, other)) === i);
		const samples: ScenePointSample[] = [];
		if (!preferFace) {
			for (const view of sketches.values()) {
				if (!view.group.visible) continue;
				const source = hole ? view.holeSnapPoints : view.snapPoints;
				const raw = activeClipPlanes.length ? source.filter(s => !isPointClipped(tempClipPoint.set(...s.point))) : source;
				if (!raw.length) continue;
				const active = view === sketch?.view || (options.plane && coplanarPlanes(view.data.plane, options.plane))
					|| faces.some(face => faceCoplanarWithPlane(face, view.data.plane)) || Boolean(nearestViewportSample(x, y, radius, raw));
				const chosen = active ? raw : options.includeFreeSketchPoints
					? raw.filter(s => s.reference?.kind === 'sketchPoint' && s.reference.sample.startsWith('["point",')) : [];
				const ref = { kind: 'sketch', id: view.data.id } as const;
				for (const s of chosen) samples.push({ point: s.point, reference: s.reference ?? surfacePoint(s.point, s.normal, ref, view.data.plane) });
			}
		}
		const moved = hit?.movedPreview && moveBodyPreview ? moveBodyPreview : undefined;
		for (const pick of faces) {
			const model = models.get(pick.body);
			if (!model?.surface.visible || pick.face === undefined) continue;
			const axis = model.faceAxes[pick.face];
			const faceRef = axis?.planar ? { kind: 'face', face: axis.key } as const : undefined;
			const frame = axis?.planar ? planeFromNormal(axis.origin, axis.direction) : undefined;
			const isMoved = Boolean(moved && hit && samePick(pick, hit.pick));
			for (const s of bodySamples(pick.body, pick.face, model, hole)) {
				const reference = s.reference ?? (options.requireBodyRef || hole ? undefined : surfacePoint(s.point, s.normal, faceRef, frame));
				if (!reference || (options.associativeOnly && reference.kind === 'position' && !reference.plane)) continue;
				samples.push({ point: isMoved ? new Vector3(...s.point).applyMatrix4(moved!.matrix).toArray() : s.point, reference, movedPreview: isMoved });
			}
		}
		if (mesh && !preferFace) samples.push(...mesh.samples);
		const extra = {
			face: sketch?.profile ? undefined : hit?.pick, profile: sketch?.profile,
			mesh: mesh && meshHit && !sketch ? { id: meshHit.id, region: mesh.region, point: mesh.surface.point, snapped: false, markers: [], samples: [] } : undefined,
		};
		const repick: ScenePointPick['repick'] = (nx, ny, nr) => {
			const s = nearestViewportSample(nx, ny, nr, samples);
			return s ? { ...extra, ...s, snapped: true, markers: samples.map(e => e.point), marker: s.point, repick } : undefined;
		};
		const snapped = nearestViewportSample(x, y, radius, samples);
		if (snapped) return { ...extra, ...snapped, snapped: true, markers: samples.map(e => e.point), marker: snapped.point, repick };
		const prev = !preferFace ? options.previous?.(x, y, radius) : undefined;
		if (prev?.point) return prev;
		let fallback: ScenePointSample | undefined;
		if (options.allowSurface && sketch) {
			const { id, plane } = sketch.view.data;
			const point = sketch.point.toArray();
			fallback = { point, reference: surfacePoint(point, planeNormal(plane).toArray(), { kind: 'sketch', id }, plane) };
		} else if (options.allowSurface && mesh) {
			fallback = mesh.surface;
		} else if (options.allowSurface && hit && hit.pick.face !== undefined) {
			const model = models.get(hit.pick.body);
			const key = model?.faceKeys[hit.pick.face], axis = model?.faceAxes[hit.pick.face];
			const faceRef = axis?.planar ? { kind: 'face', face: axis.key } as const : undefined;
			const localHit = moved ? hit.point.clone().applyMatrix4(moved.matrix.clone().invert()) : hit.point;
			const bodyRef = model && key && hit.triangle != null
				? bodyPointReference(hit.pick.body, key, model.mesh, model.faceTriangles.get(hit.pick.face) ?? [], hit.triangle, localHit) : undefined;
			const reference = bodyRef ?? (options.requireBodyRef || (options.associativeOnly && !faceRef) ? undefined
				: surfacePoint(hit.point.toArray(), hit.normal.toArray(), faceRef, axis?.planar ? planeFromNormal(axis.origin, axis.direction) : undefined));
			if (reference) fallback = { point: hit.point.toArray(), reference, movedPreview: hit.movedPreview };
		}
		if (fallback || samples.length) {
			const markers = [...samples.map(e => e.point), ...(fallback ? [fallback.point] : [])];
			return { ...extra, ...fallback, snapped: false, markers, marker: fallback?.point, repick };
		}
		if (options.allowOrigin && nearestViewportSample(x, y, radius, [{ point: [0, 0, 0] as Point3 }])) {
			const pt: Point3 = [0, 0, 0];
			return { point: pt, snapped: true, markers: [pt], marker: pt };
		}
	}

	const pickMovePointAt = (x: number, y: number, preferFace: boolean, radius: number) => pickScenePoint(x, y, radius, {
		preferFace, constructionPoints: true, requireBodyRef: true, allowSurface: true, allowOrigin: true, previous: movePointHover?.repick,
	});

	/**
	 * The Align snap under the pointer. Points near it come first: the origin and sketch points;
	 * then construction items; then the snap on the face under it nearest the pointer. Snaps on
	 * the excluded bodies are never offered. The origin's axes and planes are picked in the tree.
	 */
	function pickAlignAt(x: number, y: number, radius: number): { candidate: AlignCandidate; face?: BodyPick; mesh?: typeof referenceHover } | undefined {
		const state = alignState;
		if (!state) return;
		const rect = renderer.domElement.getBoundingClientRect();
		const cursor = { x: x - rect.left, y: y - rect.top };
		const toScreen = (point: Point3) => constructionGizmo.toScreen(point);
		const points: AlignCandidate[] = [{ snap: { kind: 'origin' }, frame: identityFrame() }];
		for (const view of sketches.values()) {
			if (!view.group.visible) continue;
			const frame = planeFrame(view.data.plane);
			for (const sample of view.snapPoints) {
				const reference = sample.reference;
				if (reference?.kind !== 'sketchPoint' || isPointClipped(tempClipPoint.set(...sample.point))) continue;
				points.push({ snap: { kind: 'sketchPoint', id: view.data.id, sample: reference.sample }, frame: { ...frame, origin: [...sample.point] } });
			}
		}
		const point = nearestCandidate(points, toScreen, cursor, radius);
		if (point) return { candidate: point };
		for (const kind of ['point', 'axis', 'plane'] as const) {
			const id = constructionGizmo.pick(x, y, kind, excludedConstruction, radius);
			if (id === undefined) continue;
			const snap = { kind: 'construction', id } as const;
			const frame = alignSnapFrame(snap, state.sources);
			if (frame) return { candidate: { snap, frame } };
		}
		const hit = pickSurfaceAt(x, y);
		const meshHit = referenceAt(x, y, bodyDistance(hit));
		const mesh = meshHit && meshSamplesAt(meshHit);
		if (mesh && meshHit) {
			const candidates = [...mesh.samples, mesh.surface].flatMap(({ reference }): AlignCandidate[] => {
				const frame = alignSnapFrame(reference, state.sources);
				return frame ? [{ snap: reference, frame }] : [];
			});
			// The snap nearest the pointer, however far it is, as on a face. The place itself is no snap to come back to.
			const candidate = nearestCandidate(candidates.slice(0, -1), toScreen, cursor, Infinity) ?? candidates.at(-1);
			return candidate && { candidate, mesh: { id: meshHit.id, region: mesh.region, point: mesh.surface.point, snapped: false, markers: [], samples: [] } };
		}
		if (hit && hit.pick.face !== undefined && !hit.movedPreview) {
			if (state.exclude.has(hit.pick.body)) return;
			const candidate = faceCandidate({ bodies: snapBodies }, hit.pick.body, hit.pick.face, toScreen, cursor);
			return candidate && { candidate, face: hit.pick };
		}
	}

	function sameFrame(a: Frame | undefined, b: Frame | undefined): boolean {
		if (!a || !b) return a === b;
		return [a.origin, a.x, a.z].every((vector, index) => vector.every((value, axis) => value === [b.origin, b.x, b.z][index][axis]));
	}

	/** While Alt is held, mark every snap of the body under the pointer, also while a sketch point or the origin in front of it is nearer. */
	function showAlignPoints(pick: BodyPick | undefined): boolean {
		if (!altHeld || !pick || pick.face === undefined || !alignState || alignState.exclude.has(pick.body)) return alignPoints.set(undefined);
		alignPoints.setClipping(viewClipPlanes.length ? viewClipPlanes : null);
		return alignPoints.set({ build: { bodies: snapBodies }, bodies: [pick.body], face: { body: pick.body, face: pick.face } });
	}

	function alignSurfaceAt(x: number, y: number): BodyPick | undefined {
		const hit = pickSurfaceAt(x, y);
		return hit && !hit.movedPreview ? hit.pick : undefined;
	}

	function syncAlignMarkers(): void {
		alignFrameMarkers.set([...alignMarkers, ...alignHover ? [{ frame: alignHover.candidate.frame, tone: 'hover' as const }] : []]);
		renderer.domElement.title = alignHover ? alignSnapLabel(alignHover.candidate.snap) : '';
	}

	/** Show a snap the pointer is over elsewhere, such as an origin item in the tree. */
	function showAlignHover(candidate: AlignCandidate | undefined): void {
		alignHover = candidate && alignState ? { candidate } : undefined;
		showAlignPoints(undefined);
		syncAlignMarkers();
		render();
	}

	/** Start or stop offering Align snaps, and show the snaps already picked. */
	function setAlignState(next: { exclude: ReadonlySet<number>; sources: AlignFrameSources } | undefined, markers: readonly FrameMarker[] = []): void {
		alignState = next;
		alignMarkers = markers;
		if (!next) alignHover = undefined;
		if (!next || (alignHover?.face && next.exclude.has(alignHover.face.body))) showAlignPoints(undefined);
		syncAlignMarkers();
		syncCursor();
		render();
	}

	function pickConstructionSketch(x: number, y: number, radius: number, bodyPoint: Vector3 | undefined, bodyDepthTolerance: number) {
		const ndc = pointerNdc(x, y);
		if (!ndc) return;
		camera.updateMatrixWorld();
		raycaster.setFromCamera(ndc, camera);
		const ray = raycaster.ray;
		const far = bodyPoint ? ray.origin.distanceTo(bodyPoint) + bodyDepthTolerance : Infinity;
		const views = [...sketches.values()].filter(view => view.group.visible);
		const profile = raycaster.intersectObjects(views.flatMap(view => view.profiles.map(item => item.mesh)), false)[0];
		let nearest = far;
		let result: { view: typeof views[number]; point: Vector3; profile?: ProfilePick } | undefined;
		if (profile && profile.distance <= far) {
			const { sketchId, regionIndex } = profile.object.userData;
			const view = sketches.get(sketchId);
			if (view) {
				nearest = profile.distance;
				result = { view, point: profile.point, profile: { kind: 'profile', sketchId, regionIndex } };
			}
		}
		const rect = renderer.domElement.getBoundingClientRect();
		const cursor = new Vector2(x - rect.left, y - rect.top);
		const threshold = radius * radius;
		for (const view of views) {
			const plane = view.data.plane;
			const planeHit = ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(planeNormal(plane), new Vector3(...plane.origin)), new Vector3());
			const raw = activeClipPlanes.length
				? view.snapPoints.filter(s => !isPointClipped(tempClipPoint.set(...s.point))) : view.snapPoints;
			const nearPoint = nearestViewportSample(x, y, radius, raw);
			const sketchHit = nearPoint ? new Vector3(...nearPoint.point) : planeHit;
			if (!sketchHit) continue;
			const depth = sketchHit.distanceTo(ray.origin);
			if (depth > nearest || (result && view === result.view)) continue;
			if (!nearPoint) {
				const segment = new Line3();
				const screen = new Vector2();
				const paths = [...view.data.drawing.paths, ...(view.data.projection?.edges ?? [])];
				const nearPath = paths.some(path => path.points.some((point, index) => {
					if (!index) return false;
					segment.start.set(...sketchPoint(plane, path.points[index - 1]));
					segment.end.set(...sketchPoint(plane, point));
					const closest = segment.closestPointToPoint(sketchHit, true, new Vector3());
					const projected = constructionGizmo.toScreen(closest.toArray());
					return projected && screen.copy(projected).distanceToSquared(cursor) <= threshold;
				}));
				if (!nearPath) continue;
			}
			nearest = depth;
			result = { view, point: sketchHit };
		}
		return result;
	}

	function pickReferencePlaneAt(x: number, y: number): Exclude<PlanePickTarget, { kind: 'face' }> | undefined {
		const label = pickOriginPlaneAt(x, y, true);
		if (label) return { kind: 'plane', axis: label };
		const id = constructionGizmo.pick(x, y, 'plane', excludedConstruction, 0);
		if (id !== undefined) return { kind: 'construction', id };
		const axis = pickOriginPlaneAt(x, y);
		return axis ? { kind: 'plane', axis } : undefined;
	}

	/** What a sketch or a section can lie on under the pointer. `mesh` is the surface it shows. */
	function pickSketchSupportAt(x: number, y: number, preferFace: boolean): { target?: SketchPickTarget; mesh?: typeof referenceHover } {
		const plane = preferFace ? undefined : pickReferencePlaneAt(x, y);
		if (plane) return { target: plane };
		const hit = pickSurfaceAt(x, y);
		const mesh = pickReferenceAt(x, y, 0, 'surface', bodyDistance(hit));
		if (mesh) {
			const flat = regionPlane(mesh.id, mesh.region.region);
			return flat ? { target: { kind: 'mesh', plane: flat }, mesh } : {};
		}
		return hit && isPlanarFace(hit.pick) ? { target: { kind: 'face', pick: hit.pick } } : {};
	}

	function pickAt(x: number, y: number): BodyPick | undefined {
		return pickSurfaceAt(x, y)?.pick;
	}

	function pickHoleAt(x: number, y: number, radius: number, preferFace: boolean): { target?: HoleViewportPick; markers: Point3[] } {
		if (pickMode === 'holeEdge') {
			const edge = holeFace && pickEdgeAt(x, y, radius, true, holeFace);
			return { target: edge ? { kind: 'edge', pick: edge } : undefined, markers: [] };
		}
		const hit = pickSurfaceAt(x, y);
		const pickingFace = pickMode === 'holeFace';
		if (pickingFace && (!hit || !isPlanarFace(hit.pick))) return { markers: [] };
		if (!pickingFace && !holeFace) return { markers: [] };
		const fallback: HoleViewportPick | undefined = hit && (pickingFace || (!holeMultiple && samePick(holeFace, hit.pick)))
			? pickingFace ? { kind: 'face', pick: hit.pick, point: hit.point.toArray() } : { kind: 'point', point: hit.point.toArray() }
			: undefined;
		if ((pickingFace && holeMultiple) || (preferFace && !holeMultiple)) {
			return { target: fallback, markers: fallback && !holeMultiple ? [fallback.point] : [] };
		}
		holeSnapFace = hit?.pick ?? holeSnapFace;
		const picked = pickScenePoint(x, y, radius, {
			hit, hole: true, extraFaces: [holeSnapFace, holeFace], includeFreeSketchPoints: !pickingFace,
		});
		const markers = [...(picked?.markers ?? [])];
		const ref = picked?.snapped && picked.reference && picked.reference.kind !== 'construction' && picked.reference.kind !== 'position' && picked.reference.kind !== 'meshPoint'
			? picked.reference : undefined;
		if (!picked?.point || !isHoleCenter(ref)) {
			if (fallback) markers.push(fallback.point);
			return { target: fallback, markers };
		}
		return {
			target: fallback?.kind === 'face' ? { ...fallback, point: picked.point, reference: ref } : { kind: 'point', point: picked.point, reference: ref },
			markers,
		};
	}

	/** Whether a click takes an edge: any of them, or only the open ones of surfaces. */
	function picksEdges(mode = pickMode): boolean {
		return mode === 'edge' || mode === 'openEdge';
	}

	/** Whether a click takes a piece of a Trim or a cell of a Boundary Fill. */
	function picksPieces(mode = pickMode): boolean {
		return mode === 'trimPiece' || mode === 'fillCell';
	}

	/** Whether what Split, Trim or Boundary Fill works with shows. */
	function showsSplitTool(): boolean {
		return pickMode === 'splitBody' || pickMode === 'splitTool' || picksPieces();
	}

	/** Whether the bodies that a split or an operation on surfaces makes show in place of its own. */
	function showsSplitPreview(): boolean {
		return showsSplitTool() || isSheetTool(pickMode) || pickMode === 'openEdge';
	}

	/** The piece or the cell under the pointer, whatever else is in front of it. `behind` passes the filled cells by. */
	function pickPieceAt(x: number, y: number, behind: boolean): number | undefined {
		const pointer = pointerNdc(x, y);
		if (!pointer || !splitBodyPreview) return;
		camera.updateMatrixWorld();
		raycaster.setFromCamera(pointer, camera);
		const meshes = splitBodyPreview.meshes.filter(piece => !behind || !filledCells?.has(piece.id));
		const hit = raycaster.intersectObjects(meshes.map(piece => piece.surface), false).find(entry => !isPointClipped(entry.point));
		return meshes.find(piece => piece.surface === hit?.object)?.id;
	}

	/** Whether the open tool takes whole surfaces. */
	function picksSheets(): boolean {
		return pickMode === 'stitch' || pickMode === 'reverseNormal' || pickMode === 'crossSheets';
	}

	/** Whether the open tool takes faces, or whole bodies with Alt, as Remove does. */
	function picksSheetFaces(): boolean {
		return pickMode === 'unstitch' || pickMode === 'thicken' || pickMode === 'untrim' || pickMode === 'offsetSurface';
	}

	/** A face, or its body. */
	function pickRemovalAt(x: number, y: number, wholeBody: boolean): BodyPick | undefined {
		const pick = pickAt(x, y);
		if (!pick) return;
		// Thicken takes a surface as a whole.
		if (wholeBody || (pickMode === 'thicken' && models.get(pick.body)?.sheet)) return { body: pick.body };
		if (pick.face !== undefined && models.get(pick.body)?.faceKeys[pick.face]) return pick;
	}

	let draftPlaneHover: SketchPickTarget | undefined;

	function pickPatternConstructionAt(x: number, y: number, radius: number): number | undefined {
		const excluded = new Set(constructionItems.filter(item => item.id < 0).map(item => item.id));
		return constructionGizmo.pick(x, y, 'point', excluded, radius)
			?? constructionGizmo.pick(x, y, 'axis', excluded, radius)
			?? constructionGizmo.pick(x, y, 'plane', excluded, radius);
	}

	function pickPatternAxisAt(x: number, y: number, radius: number): { target: PatternAxisPick; edge?: EdgePick; constructionId?: number; points?: [Point3, Point3]; originAxis?: GlobalAxis } | undefined {
		const originLabel = pickOriginAxisAt(x, y, radius, true);
		if (originLabel) return { target: { kind: 'global', axis: originLabel }, originAxis: originLabel };
		const excluded = new Set(constructionItems.filter(item => item.id < 0).map(item => item.id));
		const axisId = constructionGizmo.pick(x, y, 'axis', excluded, radius);
		if (axisId !== undefined) return { target: { kind: 'construction', id: axisId }, constructionId: axisId };
		const edge = pickEdgeAt(x, y, EDGE_PICK_RADIUS_PX, true);
		if (edge) {
			const model = models.get(edge.body);
			const edgeIndex = model?.edgeKeys.findIndex(key => key && sameEdge(key, edge.edge)) ?? -1;
			const straight = edgeIndex >= 0 ? model?.straightEdges[edgeIndex] : undefined;
			if (straight) {
				const dx = straight[1][0] - straight[0][0];
				const dy = straight[1][1] - straight[0][1];
				const dz = straight[1][2] - straight[0][2];
				const len = Math.hypot(dx, dy, dz);
				if (len > 1e-9) {
					return { target: { kind: 'edge', pick: edge, direction: [dx / len, dy / len, dz / len] }, edge };
				}
			}
		}
		const sketchLine = pickSketchAxisAt(x, y, radius);
		if (sketchLine && sketchLine.target.kind === 'line') {
			const [a, b] = sketchLine.points;
			const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
			const len = Math.hypot(dx, dy, dz);
			if (len > 1e-9) {
				return {
					target: { kind: 'sketchLine', sketchId: sketchLine.target.sketchId, line: sketchLine.target.line, direction: [dx / len, dy / len, dz / len] },
					points: sketchLine.points,
				};
			}
		}
		const originAxis = pickOriginAxisAt(x, y, radius, false);
		if (originAxis) return { target: { kind: 'global', axis: originAxis }, originAxis };
		return undefined;
	}

	function pickCircularAxisAt(x: number, y: number, radius: number): { target: CircularAxisPick; edge?: EdgePick; face?: BodyPick; constructionId?: number; points?: [Point3, Point3]; originAxis?: GlobalAxis } | undefined {
		const originLabel = pickOriginAxisAt(x, y, radius, true);
		if (originLabel) return { target: { kind: 'global', axis: originLabel }, originAxis: originLabel };
		const excluded = new Set(constructionItems.filter(item => item.id < 0).map(item => item.id));
		const axisId = constructionGizmo.pick(x, y, 'axis', excluded, radius);
		if (axisId !== undefined) return { target: { kind: 'construction', id: axisId }, constructionId: axisId };
		const edge = pickEdgeAt(x, y, EDGE_PICK_RADIUS_PX, true);
		if (edge) {
			const model = models.get(edge.body);
			const edgeIndex = model?.edgeKeys.findIndex(key => key && sameEdge(key, edge.edge)) ?? -1;
			const straight = edgeIndex >= 0 ? model?.straightEdges[edgeIndex] : undefined;
			if (straight) {
				const dx = straight[1][0] - straight[0][0];
				const dy = straight[1][1] - straight[0][1];
				const dz = straight[1][2] - straight[0][2];
				const len = Math.hypot(dx, dy, dz);
				if (len > 1e-9) {
					return { target: { kind: 'edge', pick: edge, origin: straight[0], direction: [dx / len, dy / len, dz / len] }, edge };
				}
			}
		}
		const sketchLine = pickSketchAxisAt(x, y, radius);
		if (sketchLine && sketchLine.target.kind === 'line') {
			const [a, b] = sketchLine.points;
			const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
			const len = Math.hypot(dx, dy, dz);
			if (len > 1e-9) {
				return {
					target: { kind: 'sketchLine', sketchId: sketchLine.target.sketchId, line: sketchLine.target.line, origin: a, direction: [dx / len, dy / len, dz / len] },
					points: sketchLine.points,
				};
			}
		}
		const originAxis = pickOriginAxisAt(x, y, radius, false);
		if (originAxis) return { target: { kind: 'global', axis: originAxis }, originAxis };
		const hit = pickSurfaceAt(x, y);
		if (hit && hit.pick.face !== undefined) {
			const model = models.get(hit.pick.body);
			const axis = model?.faceAxes[hit.pick.face];
			if (axis && !axis.planar) {
				const size = model?.surface.geometry.boundingBox?.getSize(new Vector3()).length() ?? 0;
				return {
					target: { kind: 'face', pick: hit.pick, origin: axis.origin, direction: axis.direction },
					face: hit.pick,
					points: faceAxisSegment(axis, Math.max(10, size / 2)),
				};
			}
		}
		return undefined;
	}

	function pickDraftPlaneAt(x: number, y: number, preferFace: boolean): PlanePickTarget | undefined {
		const plane = preferFace ? undefined : pickReferencePlaneAt(x, y);
		if (plane) return plane;
		const pick = pickFaceToolFaceAt(x, y);
		if (pick && isPlanarFace(pick)) return { kind: 'face', pick };
	}

	function pickSplitToolAt(x: number, y: number, preferFace: boolean, curveRadius: number): { target: SplitToolPickTarget; points?: readonly Point3[] } | undefined {
		if (!preferFace) {
			// A curve encloses nothing.
			const curve = fillPlanes ? undefined : pickSketchCurveAt(x, y, curveRadius);
			if (curve) return { target: curve.target, points: curve.points };
			const plane = pickReferencePlaneAt(x, y);
			if (plane) return { target: plane };
		}
		const pick = pickFaceToolFaceAt(x, y);
		if (pick) return { target: { kind: 'face', pick } };
	}

	function pickFaceToolFaceAt(x: number, y: number): BodyPick | undefined {
		const ndc = pointerNdc(x, y);
		if (!ndc) return;
		const targets: { surface: Mesh; body: number; preview?: NonNullable<ReturnType<typeof faceToolPreviews.get>> }[] = [];
		for (const [body, model] of models) {
			if (!model.surface.visible) continue;
			const preview = activeFaceTool() === faceToolPreviewMode ? faceToolPreviews.get(body) : undefined;
			if (preview) targets.push({ surface: preview.surface, body, preview });
			else targets.push({ surface: model.surface, body });
		}
		if (!targets.length) return;
		raycaster.setFromCamera(ndc, camera);
		const hit = raycaster.intersectObjects(targets.map(t => t.surface), false).find(entry => !isPointClipped(entry.point));
		if (!hit || hit.faceIndex == null) return;
		const target = targets.find(t => t.surface === hit.object);
		if (!target) return;
		if (target.preview) {
			const previewFace = target.preview.mesh.faces[hit.faceIndex];
			const originalFace = target.preview.faceMap[previewFace];
			return originalFace != null ? { body: target.body, face: originalFace } : undefined;
		}
		const face = models.get(target.body)?.mesh.faces[hit.faceIndex];
		return face === undefined ? undefined : { body: target.body, face };
	}

	function isPlanarFace(pick: BodyPick | undefined): boolean {
		if (pick?.face === undefined) return false;
		const model = models.get(pick.body);
		return Boolean(model?.namedPlanarFaces.has(pick.face) || model?.faceAxes[pick.face]?.planar);
	}

	function paintOverlays(overlay: typeof hoverOverlay, picks: readonly BodyPick[], transform?: Matrix4): boolean {
		const groups: { mesh: ModelMesh; faceBoundaries: Map<number, Float32Array>; face: number; triangles: number[]; key: string; matrix?: Matrix4 }[] = [];
		const useFaceToolPreview = activeFaceTool() === faceToolPreviewMode && faceToolPreviews.size > 0;
		for (const pick of picks) {
			const model = models.get(pick.body);
			if (pick.face === undefined || !model?.surface.visible) continue;
			const preview = useFaceToolPreview ? faceToolPreviews.get(pick.body) : undefined;
			if (preview) {
				const mapped = preview.reverseFaceMap.get(pick.face) ?? [];
				for (const previewFace of mapped) {
					const triangles = preview.faceTriangles.get(previewFace);
					if (triangles?.length) {
						groups.push({
							mesh: preview.mesh,
							faceBoundaries: preview.faceBoundaries,
							face: previewFace,
							triangles,
							key: `p${faceToolPreviewVersion}:${pick.body}:${previewFace}`,
						});
					}
				}
				continue;
			}
			const triangles = model.faceTriangles.get(pick.face);
			if (triangles?.length) {
				const matrix = transform && moveBodyPreview?.clonesById.has(pick.body) ? transform : undefined;
				groups.push({
					mesh: model.mesh,
					faceBoundaries: model.faceBoundaries,
					face: pick.face,
					triangles,
					key: matrix ? `m${moveBodyPreviewVersion}:${pick.body}:${pick.face}` : `${pick.body}:${pick.face}`,
					matrix,
				});
			}
		}
		const signature = groups.map(g => g.key).join(',');
		if (overlay.signature === signature) return false;
		const { surface, outline } = overlay;
		surface.geometry.dispose();
		surface.geometry = new BufferGeometry();
		surface.visible = groups.length > 0;
		// The face of a surface shows from behind too.
		const side = picks.some(pick => models.get(pick.body)?.sheet) ? DoubleSide : FrontSide;
		if (surface.material.side !== side) {
			surface.material.side = side;
			surface.material.needsUpdate = true;
		}
		outline.geometry.dispose();
		outline.geometry = new LineSegmentsGeometry();
		outline.visible = false;
		overlay.signature = signature;
		if (groups.length) {
			const totalTriangles = groups.reduce((sum, g) => sum + g.triangles.length, 0);
			const vertices = new Float32Array(totalTriangles * 9);
			const boundaries: Float32Array[] = [];
			const transformed = new Vector3();
			let offset = 0;
			for (const { mesh, faceBoundaries, face, triangles, matrix } of groups) {
				const start = offset;
				const { indices, positions } = mesh;
				for (const index of triangles) {
					for (let i = 0; i < 3; i++) {
						const point = indices[index + i] * 3;
						if (matrix) {
							transformed.set(positions[point], positions[point + 1], positions[point + 2]).applyMatrix4(matrix);
							vertices[offset++] = transformed.x;
							vertices[offset++] = transformed.y;
							vertices[offset++] = transformed.z;
						} else {
							vertices[offset++] = positions[point];
							vertices[offset++] = positions[point + 1];
							vertices[offset++] = positions[point + 2];
						}
					}
				}
				let boundary = matrix ? undefined : faceBoundaries.get(face);
				if (!boundary) {
					const geometry = new BufferGeometry();
					geometry.setAttribute('position', new BufferAttribute(vertices.subarray(start, offset), 3));
					boundary = boundaryPositions(geometry);
					if (!matrix) faceBoundaries.set(face, boundary);
					geometry.dispose();
				}
				boundaries.push(boundary);
			}
			surface.geometry.setAttribute('position', new BufferAttribute(vertices, 3));
			const outlineVertices = new Float32Array(boundaries.reduce((sum, boundary) => sum + boundary.length, 0));
			offset = 0;
			for (const boundary of boundaries) {
				outlineVertices.set(boundary, offset);
				offset += boundary.length;
			}
			if (outlineVertices.length) {
				outline.geometry.setPositions(outlineVertices);
				outline.visible = true;
			}
		}
		return true;
	}

	function syncFaceHighlights(): boolean {
		const faceTool = activeFaceTool();
		const activeSelections: readonly BodyPick[] = pickMode === 'measure' ? measureFaces
			: isMirrorMode() ? mirrorFaces
			: isTransformPreviewMode() || showsSplitTool() || picksSheets() || pickMode === 'patternBody' || pickMode === 'patternConstruction'
			? []
			: isPatternMode(pickMode)
				? patternFaces
				: pickMode === 'extrude'
					? (extrudeGizmo.getState()?.selectedFaces ?? [])
					: highlightingLoft() ? loftFaces
					: pickMode === 'cellGrid' ? cellGridFaces
					: pickMode === 'emboss' ? embossFaces
						: (pickMode === 'sweep' || pickMode === 'sweepPath') ? sweepFaces
							: faceTool ? faceToolFaces[faceTool]
								: pickMode === 'construction' ? constructionSelection?.faces ?? []
									: (pickMode === 'revolve' || pickMode === 'axis') ? revolveFaces : selection;
		const combineSelected = pickMode === 'combine' && hovered
			&& (hovered.body === selection[0]?.body || combineTools.has(hovered.body));
		const activePlaneFace = faceTool === 'draft' ? draftNeutralFace
			: isMirrorMode() ? mirrorPlaneFace
				: showsSplitTool() ? splitToolFace : undefined;
		const pointerHoverActive = isTransformBodyMode() || pickMode === 'mirror' || pickMode === 'splitBody' || (pickMode === 'splitTool' && fillPlanes) || picksSheets() || pickMode === 'patternBody'
			? []
			: hovered && !combineSelected && !samePick(hovered, activePlaneFace) && !activeSelections.some(entry => samePick(hovered, entry)) ? [hovered] : [];
		const externalFaces = externalHover?.kind === 'feature' ? externalHover.faces : [];
		const hoverActive = externalFaces.length
			? [...pointerHoverActive, ...externalFaces.filter(face => !pointerHoverActive.some(entry => samePick(entry, face)))]
			: pointerHoverActive;
		const hoverTransform = !externalFaces.length && isTransformPointMode() && movePointHover?.movedPreview ? moveBodyPreview?.matrix : undefined;
		const hoverChanged = paintOverlays(hoverOverlay, hoverActive, hoverTransform);
		if (hoverChanged && originPlanes.visible) syncOriginPlaneStyles();
		const selectionChanged = paintOverlays(selectedOverlay, activeSelections);
		const neutralChanged = paintOverlays(draftNeutralOverlay, activePlaneFace ? [activePlaneFace] : []);
		return hoverChanged || selectionChanged || neutralChanged;
	}

	/** Mark the mesh, or the surface of it, that is under the pointer. True when it changed. */
	function setReferenceHover(id: number | undefined, pick?: typeof referenceHover, x = 0, y = 0): boolean {
		const before = referenceHover;
		hoveredReference = id;
		referenceHover = pick;
		const whole = references.setHover(id);
		const surface = references.mark('hover', pick ? [pick.region] : []);
		showHoverHint(surfaceHint(pick?.region), x, y);
		return whole || surface || Boolean(before || pick);
	}

	function clearHover(): void {
		hoverPosition = undefined;
		draftPlaneHover = undefined;
		const constructionChanged = constructionHover !== undefined || hoveredSketchPlane !== undefined || movePointHover !== undefined || patternHoveredConstruction !== undefined || holeHover !== undefined || measureHover !== undefined || centerGuide !== undefined;
		measureHover = undefined;
		centerGuide = undefined;
		hoveredSketchPlane = undefined;
		constructionHover = undefined;
		movePointHover = undefined;
		patternHoveredConstruction = undefined;
		holeHover = undefined;
		holeHoverMarkers = [];
		constructionGizmo.setMarkers([]);
		constructionGizmo.setSplineTip(undefined);
		if (setReferenceHover(undefined)) render();
		if (alignHover) {
			alignHover = undefined;
			syncAlignMarkers();
			render();
		}
		if (showAlignPoints(undefined)) render();
		const lineChanged = hoveredLine !== undefined || hoveredEdge !== undefined || hoveredSweepCurve !== undefined;
		hoveredLine = undefined;
		hoveredEdge = undefined;
		hoveredSweepCurve = undefined;
		syncEdgeHighlights();
		const planeChanged = hoveredPlane !== undefined;
		const originAxisChanged = hoveredOriginAxis !== undefined;
		const profileChanged = hoveredProfile !== undefined;
		const arrowChanged = hoverArrows(undefined).changed;
		const previousHoveredBody = hoveredBody();
		const previousHoveredMovePreview = hoveredMovePreview;
		hoveredPlane = undefined;
		hoveredOriginAxis = undefined;
		hoveredProfile = undefined;
		hovered = undefined;
		hoveredMovePreview = false;
		const bodyHoverChanged = previousHoveredBody !== undefined || previousHoveredMovePreview;
		if (bodyHoverChanged) syncSelection();
		if (planeChanged) syncOriginPlaneStyles();
		if (originAxisChanged) syncOriginAxisStyles();
		const profSync = syncProfileHighlights();
		syncCursor();
		if (syncFaceHighlights() || planeChanged || originAxisChanged || profileChanged || profSync || arrowChanged || lineChanged || constructionChanged || bodyHoverChanged) render();
	}

	function scheduleHover(): void {
		if (overlay || picksNothing(pickMode) || gizmoDragging() || !hoverPosition || hoverFrame) return;
		hoverFrame = requestAnimationFrame(() => {
			hoverFrame = 0;
			if (picksNothing(pickMode) || gizmoDragging() || !hoverPosition) return;
			const { x, y } = hoverPosition;
			const altKey = altHeld;
			let alignHoverChanged = false;
			if (pickMode === 'measure') {
				const oldBody = hoveredBody();
				const hit = pickMeasureAt(x, y, 9, true);
				hovered = hit?.face;
				setReferenceHover(undefined, hit?.mesh, x, y);
				hoveredEdge = hit?.target.kind === 'edge' ? hit.target : undefined;
				measureHover = hit?.target.kind === 'edge' ? undefined : hit?.point;
				centerGuide = measureGuideAt(hit, x, y);
				if (oldBody !== hoveredBody()) syncSelection();
				else syncFaceHighlights();
				syncEdgeHighlights();
				syncCursor();
				render();
				return;
			}
			const previousPlane = hoveredPlane;
			const previousOriginAxis = hoveredOriginAxis;
			const previousSketchPlane = hoveredSketchPlane;
			const previousProfile = hoveredProfile;
			const previousHoveredBody = hoveredBody();
			const previousHoveredMovePreview = hoveredMovePreview;
			const previousPiece = hoveredPiece;
			hoveredPiece = undefined;
			const previousLine = hoveredLine;
			const previousEdge = hoveredEdge;
			const previousSweepCurve = hoveredSweepCurve;
			hoveredLine = undefined;
			hoveredEdge = undefined;
			hoveredSweepCurve = undefined;
			hoveredOriginAxis = undefined;
			hoveredMovePreview = false;
			movePointHover = undefined;
			let overReference: number | undefined;
			let overMesh: typeof referenceHover;
			const overFinish = pickMode === 'construction' && constructionGizmo.overFinish(x, y);
			const { over: overArrow, changed: arrowChanged } = hoverArrows(overFinish ? undefined : pointerNdc(x, y));
			if (!overArrow && ((pickMode === 'select' && !altKey) || picksEdges())) hoveredEdge = pickEdgeAt(x, y, EDGE_PICK_RADIUS_PX);
			if (pickMode === 'select' && !hoveredEdge && !altKey) hoveredLine = pickSketchAxisAt(x, y, 6)?.points;
			if (pickMode === 'sweepPath' || pickMode === 'patternPath') {
				hoveredPlane = hoveredProfile = hovered = undefined;
				const { curve, edge } = pickPathAt(x, y, altKey);
				hoveredSweepCurve = curve?.points;
				hoveredEdge = edge;
				patternHoveredConstruction = curve?.target.kind === 'construction' ? curve.target.id : undefined;
				constructionGizmo.setMarkers([], undefined, patternHoveredConstruction);
			} else if (pickMode === 'construction') {
				constructionHover = overArrow ? undefined : pickConstruction(x, y, altKey, 10);
				const hit = constructionHover;
				overMesh = hit?.mesh;
				hovered = hit?.face;
				hoveredPlane = hit?.datum;
				hoveredOriginAxis = hit?.input?.kind === 'global' ? hit.input.axis : undefined;
				hoveredLine = hit?.line;
				hoveredEdge = hit?.edge;
				hoveredProfile = hit?.profile;
				hoveredSweepCurve = hit?.curve;
				constructionGizmo.setMarkers(hit?.markers ?? [], hit?.marker,
					hit?.input?.kind === 'construction' ? hit.input.id : hit?.constructionId, hit?.gridSnap);
				constructionGizmo.setSplineTip(splineTip(hit));
			} else if (pickMode === 'reference') {
				hoveredPlane = hoveredProfile = hovered = undefined;
				const pick = overArrow ? undefined : pickReferenceAt(x, y, 12);
				if (setReferenceHover(undefined, pick, x, y)) alignHoverChanged = true;
				hoveredLine = pick?.edge;
				constructionGizmo.setMarkers(pick?.markers ?? [], pick && referenceFilter === 'point' ? pick.point : undefined);
			} else if (isHoleMode()) {
				const { target, markers } = pickHoleAt(x, y, 11, altKey);
				hovered = target?.kind === 'face' ? target.pick : undefined;
				hoveredPlane = hoveredProfile = undefined;
				hoveredEdge = target?.kind === 'edge' ? target.pick : undefined;
				holeHover = target && target.kind !== 'edge' && !(pickMode === 'holeFace' && holeMultiple) ? target.point : undefined;
				holeHoverMarkers = markers;
				constructionGizmo.setMarkers(holeHoverMarkers, holeHover);
			} else if (pickMode === 'thread') {
				hovered = pickAt(x, y);
				if (hovered?.face === undefined || isPlanarFace(hovered)) hovered = undefined;
				hoveredPlane = hoveredProfile = hoveredEdge = undefined;
			} else if (pickMode === 'align') {
				hovered = hoveredPlane = hoveredProfile = undefined;
			} else if (pickMode === 'alignSnap') {
				const previous = alignHover?.candidate;
				alignHover = pickAlignAt(x, y, 12);
				// The snap moves within one face, which changes no highlight: draw the new one.
				alignHoverChanged = !sameFrame(previous?.frame, alignHover?.candidate.frame);
				if (showAlignPoints(altKey ? alignHover?.face ?? alignSurfaceAt(x, y) : undefined)) alignHoverChanged = true;
				hovered = alignHover?.face;
				overMesh = alignHover?.mesh;
				hoveredPlane = hoveredProfile = undefined;
				syncAlignMarkers();
			} else if (isTransformPointMode()) {
				movePointHover = pickMovePointAt(x, y, altKey, 12);
				overMesh = movePointHover?.mesh;
				hoveredPlane = undefined;
				hovered = movePointHover?.face;
				hoveredProfile = movePointHover?.profile;
				constructionGizmo.setMarkers(movePointHover?.markers ?? [], movePointHover?.marker, movePointHover?.constructionId);
			} else if (isTransformBodyMode()) {
				hoveredPlane = hoveredProfile = undefined;
				const surfaceHit = overArrow ? undefined : pickSurfaceAt(x, y);
				hovered = surfaceHit?.pick;
				hoveredMovePreview = Boolean(surfaceHit?.movedPreview);
				constructionGizmo.setMarkers([]);
			} else if (pickMode === 'remove' || picksSheetFaces() || (pickMode === 'select' && altKey)) {
				hoveredPlane = hoveredProfile = undefined;
				hovered = pickRemovalAt(x, y, altKey);
			} else if (picksPieces()) {
				hoveredPlane = hoveredProfile = hovered = undefined;
				hoveredPiece = pickPieceAt(x, y, altKey);
				constructionGizmo.setMarkers([]);
			} else if (picksEdges() || hoveredEdge || hoveredLine) {
				hoveredPlane = hoveredProfile = hovered = undefined;
			} else if (pickMode === 'section') {
				hoveredPlane = hoveredProfile = hovered = undefined;
				draftPlaneHover = undefined;
				constructionGizmo.setMarkers([]);
			} else if (pickMode === 'draftPlane' || pickMode === 'mirrorPlane' || pickMode === 'sectionPlane') {
				const support = overArrow ? {} : pickMode === 'sectionPlane' ? pickSketchSupportAt(x, y, altKey) : { target: pickDraftPlaneAt(x, y, altKey) };
				draftPlaneHover = support.target;
				overMesh = 'mesh' in support ? support.mesh : undefined;
				hoveredProfile = undefined;
				hoveredPlane = draftPlaneHover?.kind === 'plane' ? draftPlaneHover.axis : undefined;
				hovered = draftPlaneHover?.kind === 'face' ? draftPlaneHover.pick : undefined;
				constructionGizmo.setMarkers([], undefined, draftPlaneHover?.kind === 'construction' ? draftPlaneHover.id : undefined);
			} else if (pickMode === 'splitTool') {
				const hit = overArrow ? undefined : pickSplitToolAt(x, y, altKey, 9);
				splitToolHover = hit?.target;
				hoveredProfile = undefined;
				hoveredPlane = hit?.target.kind === 'plane' ? hit.target.axis : undefined;
				hovered = hit?.target.kind === 'face' ? hit.target.pick : undefined;
				hoveredSweepCurve = hit?.points;
				constructionGizmo.setMarkers([], undefined, hit?.target.kind === 'construction' ? hit.target.id : undefined);
			} else if (pickMode === 'pull' || pickMode === 'shell' || pickMode === 'draft' || pickMode === 'moveFace' || pickMode === 'flatPattern' || pickMode === 'unfold' || pickMode === 'tabWall') {
				hoveredPlane = hoveredProfile = undefined;
				hovered = overArrow ? undefined : pickFaceToolFaceAt(x, y);
				if (pickMode === 'moveFace') constructionGizmo.setMarkers([]);
			} else if (pickMode === 'axis') {
				hoveredProfile = undefined;
				hoveredPlane = undefined;
				hovered = undefined;
				const hit = pickAxisAt(x, y, 10, altKey);
				hoveredLine = hit?.points;
				hoveredEdge = hit?.edge;
				hoveredOriginAxis = hit?.originAxis;
			} else if (pickMode === 'combine' || pickMode === 'mirror' || pickMode === 'splitBody' || picksSheets() || pickMode === 'patternBody') {
				hoveredPlane = hoveredProfile = undefined;
				patternHoveredConstruction = undefined;
				hovered = overArrow ? undefined : pickAt(x, y);
				if (pickMode !== 'combine') constructionGizmo.setMarkers([]);
			} else if (pickMode === 'patternFace' || pickMode === 'mirrorFace') {
				hoveredPlane = hoveredProfile = undefined;
				patternHoveredConstruction = undefined;
				hovered = overArrow ? undefined : pickFaceToolFaceAt(x, y);
				constructionGizmo.setMarkers([]);
			} else if (pickMode === 'patternConstruction' || pickMode === 'mirrorConstruction') {
				hoveredPlane = hoveredProfile = hovered = undefined;
				patternHoveredConstruction = overArrow ? undefined : pickPatternConstructionAt(x, y, 10);
				constructionGizmo.setMarkers([], undefined, patternHoveredConstruction);
			} else if (pickMode === 'patternAxis') {
				hoveredPlane = hoveredProfile = hovered = undefined;
				const hit = overArrow ? undefined : pickPatternAxisAt(x, y, 10);
				hoveredEdge = hit?.edge;
				hoveredLine = hit?.points;
				hoveredOriginAxis = hit?.originAxis;
				patternHoveredConstruction = hit?.constructionId;
				constructionGizmo.setMarkers([], undefined, patternHoveredConstruction);
			} else if (pickMode === 'circularAxis') {
				hoveredPlane = hoveredProfile = undefined;
				const hit = overArrow ? undefined : pickCircularAxisAt(x, y, 10);
				hovered = hit?.face;
				hoveredEdge = hit?.edge;
				hoveredLine = hit?.points;
				hoveredOriginAxis = hit?.originAxis;
				patternHoveredConstruction = hit?.constructionId;
				constructionGizmo.setMarkers([], undefined, patternHoveredConstruction);
			} else if (pickMode === 'sketch') {
				hoveredProfile = undefined;
				const { target, mesh } = pickSketchSupportAt(x, y, altKey);
				overMesh = mesh;
				hoveredPlane = target?.kind === 'plane' ? target.axis : undefined;
				hovered = target?.kind === 'face' ? target.pick : undefined;
				hoveredSketchPlane = target?.kind === 'construction' ? target.id : undefined;
				constructionGizmo.setMarkers([], undefined, hoveredSketchPlane);
			} else {
				hoveredPlane = undefined;
				const target = overArrow ? undefined : pickModelTargetAt(x, y, (pickMode === 'emboss' && embossFacesOnly) || ((pickMode === 'extrude' || pickMode === 'revolve' || pickMode === 'loft' || pickMode === 'sweep' || pickMode === 'emboss') && altKey));
				const hit = target && (
					pickMode === 'select'
						? true
						: pickMode === 'cellGrid'
						? target.kind === 'profile'
						: pickMode === 'emboss'
						? target.kind === 'profile' || target.pick.face !== undefined
						: (pickMode === 'loft' || pickMode === 'sweep')
							? (target.kind === 'profile' || isPlanarFace(target.pick))
							: isTargetCompatibleWithExtrudePlane(target)
				) ? target : undefined;
				hoveredProfile = hit?.kind === 'profile' ? hit : undefined;
				hovered = hit?.kind === 'face' ? hit.pick : undefined;
				if (pickMode === 'select' && !overArrow) {
					overReference = referenceAt(x, y, modelTargetAt(x, y)?.distance)?.id;
					if (overReference !== undefined) hoveredProfile = hovered = undefined;
				}
			}
			if (pickMode !== 'reference' && setReferenceHover(overReference, overMesh, x, y)) alignHoverChanged = true;
			if (comparison.paint) {
				const pointer = pointerNdc(x, y);
				if (pointer) raycaster.setFromCamera(pointer, camera);
				const distance = pointer ? comparison.valueAt(raycaster, isPointClipped) : undefined;
				showHoverHint(distance === undefined || !Number.isFinite(distance) ? undefined : signedDistance(distance), x, y);
			}
			const edgeChanged = (previousEdge !== hoveredEdge && !(previousEdge && hoveredEdge && sameEdgePick(previousEdge, hoveredEdge)))
				|| previousSweepCurve !== hoveredSweepCurve;
			if (edgeChanged) syncEdgeHighlights();
			const lineChanged = Boolean(previousLine || hoveredLine || edgeChanged);
			const planeChanged = hoveredPlane !== previousPlane || hoveredSketchPlane !== previousSketchPlane;
			const originAxisChanged = hoveredOriginAxis !== previousOriginAxis;
			const profileChanged = !sameProfilePick(hoveredProfile, previousProfile);
			const bodyHoverChanged = hoveredBody() !== previousHoveredBody || hoveredMovePreview !== previousHoveredMovePreview;
			if (bodyHoverChanged) syncSelection();
			const pieceChanged = hoveredPiece !== previousPiece;
			if (pieceChanged) syncPieces();
			if (planeChanged) syncOriginPlaneStyles();
			if (originAxisChanged) syncOriginAxisStyles();
			const profSync = syncProfileHighlights();
			syncCursor();
			if (syncFaceHighlights() || planeChanged || originAxisChanged || profileChanged || profSync || arrowChanged || lineChanged || bodyHoverChanged || pieceChanged || alignHoverChanged || pickMode === 'construction' || isHoleMode() || isTransformPointMode()) render();
		});
	}

	host.addEventListener('pointerdown', event => {
		if (sketchTransition) {
			event.stopPropagation();
			return;
		}
		cancelCameraAnimation();
		if (overlay || !event.isPrimary || event.button !== 0 || event.target !== renderer.domElement) return;
		const ndc = pointerNdc(event.clientX, event.clientY);
		if (!ndc) return;
		// The checkmark lies over the arrows.
		if (pickMode === 'construction' && constructionGizmo.overFinish(event.clientX, event.clientY)) return;
		if (beginArrowDrag(event, ndc)) {
			event.stopPropagation();
			event.preventDefault();
			renderer.domElement.setPointerCapture(event.pointerId);
			pointerStart = undefined;
			hovered = undefined;
			hoveredMovePreview = false;
			hoveredProfile = undefined;
			hoveredEdge = undefined;
			syncSelection();
			syncProfileHighlights();
			syncFaceHighlights();
			syncEdgeHighlights();
			syncCursor();
			render();
		}
	}, { capture: true });

	let completedSceneClick = false;
	let firstClickSelection: readonly BodyPick[] = [];

	renderer.domElement.addEventListener('click', event => {
		if (overlay || !completedSceneClick || pickMode !== 'select') return;
		completedSceneClick = false;
		const mode = selectionMode(event);
		// A double-click uses the selection before its first face click.
		if (event.detail === 1) firstClickSelection = selection;
		const { clientX: x, clientY: y, altKey } = event;
		if (altKey) {
			const pick = pickRemovalAt(x, y, true);
			if (pick || mode === 'replace') onSelect(pick && { kind: 'face', pick }, mode);
			return;
		}
		const front = referenceAt(x, y, modelTargetAt(x, y)?.distance);
		if (event.detail === 2 && !front) {
			const pick = pickAt(x, y);
			if (pick) {
				onSelect({ kind: 'face', pick: { body: pick.body } }, mode, firstClickSelection);
				return;
			}
		}
		const isTouch = event instanceof PointerEvent && event.pointerType === 'touch';
		const edge = pickEdgeAt(x, y, isTouch ? EDGE_TOUCH_PICK_RADIUS_PX : EDGE_PICK_RADIUS_PX);
		if (edge) {
			onEdgePick(edge, mode);
			return;
		}
		const line = pickSketchAxisAt(x, y, isTouch ? 12 : 6);
		if (!line && front) {
			onReference?.({ kind: 'select', id: front.id, mode, open: event.detail === 2 });
			return;
		}
		const target = line?.target ?? pickModelTargetAt(x, y);
		if (target || mode === 'replace') onSelect(target, mode);
	});

	function selectionMode(event: MouseEvent): SelectionMode {
		return event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'add' : 'replace';
	}

	function setAltHeld(held: boolean): void {
		if (altHeld === held) return;
		altHeld = held;
		if (!held && showAlignPoints(undefined)) render();
		if (originPlanes.visible) {
			syncOriginPlaneStyles();
			render();
		}
	}

	function updateAltHover(event: KeyboardEvent): void {
		if (event.key !== 'Alt') return;
		setAltHeld(event.altKey);
		scheduleHover();
	}
	window.addEventListener('keydown', updateAltHover);
	window.addEventListener('keyup', updateAltHover);
	window.addEventListener('blur', () => {
		clearHover();
		setAltHeld(false);
	});

	function orbitPointAt(x: number, y: number): Vector3 | undefined {
		const body = pickSurfaceAt(x, y)?.point;
		return referenceAt(x, y, body?.distanceTo(raycaster.ray.origin))?.point ?? body;
	}

	let anchorOrbit: (() => void) | undefined;
	renderer.domElement.addEventListener('pointerdown', event => {
		anchorOrbit = undefined;
		if (!event.isPrimary || !controls.enabled || !controls.enableRotate) return;
		// OrbitControls swaps left-button rotation and right-button pan with a modifier.
		const modified = event.ctrlKey || event.metaKey || event.shiftKey;
		if (event.pointerType !== 'touch' && event.button !== (modified ? 2 : 0)) return;
		const { clientX: x, clientY: y } = event;
		const point = overlay ? overlay.orbitPoint?.(x, y) : orbitPointAt(x, y);
		if (point) anchorOrbit = anchorCameraOrbit(camera, controls.target, point);
	});
	controls.addEventListener('end', () => { anchorOrbit = undefined; });
	renderer.domElement.addEventListener('pointerdown', event => {
		if (!event.isPrimary) return;
		setAltHeld(event.altKey);
		completedSceneClick = false;
		const { clientX: x, clientY: y } = event;
		if (event.button === 0) {
			const r = event.pointerType === 'touch' ? 18 : 10;
			pointerStart = {
				id: event.pointerId, x, y,
				construction: pickMode === 'construction' ? pickConstruction(x, y, event.altKey, r)?.input : undefined,
				reference: pickMode === 'reference' ? pickReferenceAt(x, y, event.pointerType === 'touch' ? 18 : 12) : undefined,
				movePoint: isTransformPointMode() ? pickMovePointAt(x, y, event.altKey, event.pointerType === 'touch' ? 18 : 12) : undefined,
			};
		}
		clearHover();
	});
	renderer.domElement.addEventListener('pointermove', event => {
		if (!event.isPrimary) return;
		setAltHeld(event.altKey);
		if (pathPatternGizmo.isSpacingDragging()) {
			pathPatternGizmo.moveSpacingDrag(event);
			return;
		}
		const drag = draggedArrow();
		if (drag) {
			const ndc = pointerNdc(event.clientX, event.clientY);
			if (ndc) drag.moveDrag(event, ndc);
			return;
		}
		if (event.pointerType === 'touch') return;
		if (event.buttons) {
			clearHover();
			return;
		}
		hoverPosition = { x: event.clientX, y: event.clientY };
		scheduleHover();
	});
	renderer.domElement.addEventListener('pointerleave', () => {
		if (!gizmoDragging()) clearHover();
	});
	renderer.domElement.addEventListener('pointercancel', event => {
		if (endArrowDrag(event)) {
			if (renderer.domElement.hasPointerCapture(event.pointerId)) {
				renderer.domElement.releasePointerCapture(event.pointerId);
			}
			syncCursor();
			return;
		}
		pointerStart = undefined;
		clearHover();
	});
	renderer.domElement.addEventListener('pointerup', event => {
		setAltHeld(event.altKey);
		if (endArrowDrag(event)) {
			if (renderer.domElement.hasPointerCapture(event.pointerId)) {
				renderer.domElement.releasePointerCapture(event.pointerId);
			}
			if (event.pointerType !== 'touch' && !event.buttons) {
				hoverPosition = { x: event.clientX, y: event.clientY };
				scheduleHover();
			}
			syncCursor();
			return;
		}
		const start = pointerStart;
		pointerStart = undefined;
		if (event.pointerType !== 'touch' && !event.buttons) {
			hoverPosition = { x: event.clientX, y: event.clientY };
			scheduleHover();
		}
		if (overlay || picksNothing(pickMode) || !start || start.id !== event.pointerId) return;
		if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 4) {
			if (pickMode === 'construction') {
				if (start.construction) onConstructionPick?.(start.construction);
			} else if (pickMode === 'reference') {
				if (start.reference) onReference?.({ kind: 'pick', pick: start.reference });
			} else if (isHoleMode()) {
				const { target } = pickHoleAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 11, event.altKey);
				if (target) onHolePick?.(target);
			} else if (pickMode === 'thread') {
				const hit = pickSurfaceAt(event.clientX, event.clientY);
				if (hit?.pick.face !== undefined) onThreadPick?.(hit.pick, hit.point.toArray(), event.shiftKey);
			} else if (isTransformPointMode()) {
				const hit = start.movePoint ?? pickMovePointAt(event.clientX, event.clientY, event.altKey, event.pointerType === 'touch' ? 18 : 12);
				if (hit?.point) onMovePointPick(hit.point, hit.reference, hit.movedPreview);
			} else if (pickMode === 'moveBody') {
				const pick = pickAt(event.clientX, event.clientY);
				if (pick) onMoveBodyPick(pick);
			} else if (pickMode === 'sketch') {
				const { target } = pickSketchSupportAt(event.clientX, event.clientY, event.altKey);
				if (target) onSketchPick(target);
			} else if (pickMode === 'axis') {
				const hit = pickAxisAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 10, event.altKey);
				if (hit) onAxisPick(hit.target);
			} else if (pickMode === 'align') {
				// Both snaps are picked: the inspector picks again.
			} else if (pickMode === 'alignSnap') {
				const hit = pickAlignAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 12);
				if (hit) onAlignSnap?.(hit.candidate);
			} else if (pickMode === 'combine' || pickMode === 'mirror' || pickMode === 'splitBody' || picksSheets() || pickMode === 'patternBody' || pickMode === 'scaleBody' || pickMode === 'alignBody') {
				const pick = pickAt(event.clientX, event.clientY);
				if (pick) onSelect({ kind: 'face', pick });
			} else if (pickMode === 'patternFace' || pickMode === 'mirrorFace') {
				const pick = pickFaceToolFaceAt(event.clientX, event.clientY);
				if (pick) onPattern?.pickFace(pick);
			} else if (pickMode === 'patternConstruction' || pickMode === 'mirrorConstruction') {
				const id = pickPatternConstructionAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 10);
				if (id !== undefined) onPattern?.pickConstruction(id);
			} else if (pickMode === 'patternAxis') {
				const hit = pickPatternAxisAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 10);
				if (hit) onPattern?.pickAxis(hit.target);
			} else if (pickMode === 'circularAxis') {
				const hit = pickCircularAxisAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 10);
				if (hit) onPattern?.pickCircularAxis?.(hit.target);
			} else if (pickMode === 'remove' || picksSheetFaces()) {
				const pick = pickRemovalAt(event.clientX, event.clientY, event.altKey);
				if (pick) onSelect({ kind: 'face', pick }, 'toggle');
			} else if (pickMode === 'section') {
				// Plane is already chosen; clicks outside the section gizmo do not re-pick planes.
			} else if (pickMode === 'measure') {
				const hit = pickMeasureAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 17 : 9);
				if (hit) onMeasurePick?.(hit.target);
			} else if (pickMode === 'sectionPlane') {
				const { target } = pickSketchSupportAt(event.clientX, event.clientY, event.altKey);
				if (target) onDraftPlane(target);
			} else if (pickMode === 'draftPlane' || pickMode === 'mirrorPlane') {
				const plane = pickDraftPlaneAt(event.clientX, event.clientY, event.altKey);
				if (plane) onDraftPlane(plane);
			} else if (pickMode === 'splitTool') {
				const hit = pickSplitToolAt(event.clientX, event.clientY, event.altKey, event.pointerType === 'touch' ? 18 : 9);
				if (hit) onSplitToolPick?.(hit.target);
			} else if (pickMode === 'pull' || pickMode === 'shell' || pickMode === 'draft' || pickMode === 'moveFace' || pickMode === 'flatPattern' || pickMode === 'unfold' || pickMode === 'tabWall') {
				const pick = pickFaceToolFaceAt(event.clientX, event.clientY);
				if (pick) onFaceToolPick(pick, pickMode);
			} else if (pickMode === 'sweepPath' || pickMode === 'patternPath') {
				const { curve, edge } = pickPathAt(event.clientX, event.clientY, event.altKey, event.pointerType === 'touch');
				const dispatch = (picked: SweepPathPick) => {
					if (pickMode === 'patternPath') onPattern?.pickPath?.(picked);
					else onSweepPathPick(picked);
				};
				if (curve) dispatch(curve.target);
				else if (edge) dispatch({ kind: 'edge', ...edge });
			} else if (pickMode === 'select') {
				completedSceneClick = true;
			} else if (pickMode === 'cellGrid' && onCellGridCell && cellGridCells.length) {
				// Over the planned cells a click suppresses a cell or brings it back; the webs
				// between them leave the chosen profiles as they are (× clears them).
				const key = event.altKey ? undefined : pickCellGridCellAt(event.clientX, event.clientY);
				const target = key ? undefined : pickModelTargetAt(event.clientX, event.clientY, event.altKey);
				const chosen = target && (target.kind === 'profile'
					? cellGridProfiles.some(profile => sameProfilePick(profile, target))
					: cellGridFaces.some(face => samePick(face, target.pick)));
				if (key) onCellGridCell(key);
				else if (target && !chosen) onProfilePick(target);
			} else if (picksPieces()) {
				const piece = pickPieceAt(event.clientX, event.clientY, event.altKey);
				if (piece !== undefined) onPiecePick?.(piece);
			} else if (picksEdges()) {
				const edge = pickEdgeAt(event.clientX, event.clientY, event.pointerType === 'touch' ? EDGE_TOUCH_PICK_RADIUS_PX : EDGE_PICK_RADIUS_PX);
				if (edge) {
					const mode = selectionMode(event);
					onEdgePick(edge, mode === 'replace' ? 'toggle' : mode);
				}
			} else {
				const target = pickModelTargetAt(event.clientX, event.clientY, (pickMode === 'emboss' && embossFacesOnly) || (pickMode === 'extrude' || pickMode === 'revolve' || pickMode === 'loft' || pickMode === 'sweep' || pickMode === 'cellGrid' || pickMode === 'emboss') && event.altKey);
				if (target) onProfilePick(target);
			}
		}
	});

	function renderSketchView({ id, plane, viewBox }: NonNullable<typeof sketchView>): void {
		const { x, y, width, height } = viewBox;
		const center = new Vector3(...sketchPoint(plane, [x + width / 2, -y - height / 2]));
		const normal = planeNormal(plane);
		const bounds = contentBounds();
		const depth = bounds.getCenter(new Vector3()).sub(center).dot(normal);
		const radius = bounds.getSize(new Vector3()).length() / 2;
		const distance = Math.max(1, depth + radius + 1);
		sketchCamera.position.copy(center).addScaledVector(normal, distance);
		sketchCamera.up.set(...plane.y_dir);
		sketchCamera.lookAt(center);
		sketchCamera.near = 0.01;
		sketchCamera.far = distance - Math.min(0, depth - radius) + 1;
		sketchCamera.left = -width / 2;
		sketchCamera.right = width / 2;
		sketchCamera.top = height / 2;
		sketchCamera.bottom = -height / 2;
		sketchCamera.updateProjectionMatrix();

		if (drawnSection !== plane) {
			drawnSection = plane;
			references.setSection(sketchSection.flatMap(({ points }) => points.slice(1).flatMap((point, index) => [...sketchPoint(plane, points[index]), ...sketchPoint(plane, point)])));
		}
		references.showSection(true, sketchSliced ? new Plane().setFromNormalAndCoplanarPoint(normal.clone().negate(), new Vector3(...plane.origin).addScaledVector(normal, 0.01)) : undefined);
		const activeSketch = sketches.get(id)?.group;
		const hidden = [activeSketch, originPlanes, originAxes].flatMap(object => object?.visible ? [object] : []);
		for (const object of hidden) object.visible = false;
		try {
			gtao.prepareFrame(renderer, scene, sketchCamera, sceneExtent(), renderWidth);
			renderer.render(scene, sketchCamera);
			renderActiveSections(sketchCamera);
		} finally {
			for (const object of hidden) object.visible = true;
			references.showSection(false);
		}
	}

	/** What the plane of the open sketch cuts out of meshes, and whether they are cut away above it. */
	function setSketchSection(curves: readonly SectionView[], slice: boolean): void {
		sketchSection = curves;
		drawnSection = undefined;
		sketchSliced = slice;
		render();
	}

	function setNavigationCubeVisible(visible: boolean): void {
		navigationCubeVisible = visible;
		navigationCube.setVisible(navigationCubeVisible && !sketchView);
		if (navigationCubeVisible) render();
	}

	function setSketchView(next: typeof sketchView): void {
		if (next === sketchView) return;
		const entering = next && !sketchView;
		cancelSketchTransition(false);
		sketchView = next;
		navigationCube.setVisible(navigationCubeVisible && !next);
		if (entering) clearHover();
		render();
	}

	function render(): void {
		const { clientWidth: width, clientHeight: height } = host;
		if (!width || !height) return;
		if (width !== renderWidth || height !== renderHeight) {
			renderer.setSize(width, height, false);
			renderWidth = width;
			renderHeight = height;
		}
		if (sketchView) {
			renderSketchView(sketchView);
			return;
		}
		if (sketchTransition) updateTransitionCamera();
		// An overlay moves what it draws without telling the viewport (an assembly explodes, a
		// component is dragged), so keep the camera's clip range around it on every frame.
		else if (overlay && cameraFrame === undefined) ensureCameraClipRange();
		const renderCamera = activeCamera();
		const measurement = pickMode === 'measure' ? measureState : undefined;
		measureOverlay.render(renderCamera, measurement?.annotation, measurement?.markers ?? [], measurement?.massCenters ?? [], measureHover, centerGuide);
		const renderTarget = sketchTransition ? transitionTarget : controls.target;
		if (navigationCubeVisible) navigationCube.render(renderCamera);
		grid.render(renderCamera, renderTarget, width, height, primitivePlane);
		if (overlay) originPlanes.visible = Boolean(overlay.pickingOriginPlane);
		syncOriginPlanes();
		syncOriginAxes();
		extrudeGizmo.sync();
		revolveGizmo.sync();
		draftGizmo.sync();
		for (const { gizmo } of arrowGizmos) gizmo.sync();
		patternGizmo.sync();
		circularPatternGizmo.sync();
		pathPatternGizmo.sync();
		inspectorPopup?.schedule(host, popupOrigins, constructionGizmo.toScreen);
		revolvePreview.visible = (pickMode === 'revolve' || pickMode === 'axis' || heldPreviews.has('revolve'))
			&& !revolveGizmo.hasPreview() && revolvePreview.geometry.hasAttribute('position');
		const showDraftPlane = activeFaceTool() === 'draft' && draftNeutralPlane !== undefined;
		const showMirrorPlane = isMirrorMode() && mirrorPlaneFrame !== undefined;
		const showSplitPlane = showsSplitTool() && splitToolPlane !== undefined;
		draftPlaneGroup.visible = showDraftPlane || showMirrorPlane || showSplitPlane;
		if (showSplitPlane && splitToolPlane) {
			const origin = new Vector3(...splitToolPlane.origin);
			const x = new Vector3(...splitToolPlane.x_dir).normalize();
			const y = new Vector3(...splitToolPlane.y_dir).normalize();
			const z = new Vector3().crossVectors(x, y).normalize();
			draftPlaneGroup.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
			const bounds = new Box3();
			for (const id of splitTargetBodies) {
				const geometry = models.get(id)?.surface.geometry;
				if (!geometry) continue;
				if (!geometry.boundingBox) geometry.computeBoundingBox();
				if (geometry.boundingBox && !geometry.boundingBox.isEmpty()) bounds.union(geometry.boundingBox);
			}
			if (splitToolFace?.face !== undefined) {
				const toolModel = models.get(splitToolFace.body);
				const triangles = toolModel?.faceTriangles.get(splitToolFace.face);
				const positions = toolModel?.surface.geometry.getAttribute('position');
				if (toolModel && triangles && positions) {
					const indexAttr = toolModel.surface.geometry.index;
					const vertex = new Vector3();
					for (const tri of triangles) {
						for (let k = 0; k < 3; k++) {
							const idx = indexAttr ? indexAttr.getX(tri + k) : tri + k;
							vertex.fromBufferAttribute(positions, idx);
							bounds.expandByPoint(vertex);
						}
					}
				}
			}
			if (bounds.isEmpty()) bounds.copy(contentBounds());
			if (!bounds.isEmpty()) {
				const corners = [
					new Vector3(bounds.min.x, bounds.min.y, bounds.min.z),
					new Vector3(bounds.max.x, bounds.min.y, bounds.min.z),
					new Vector3(bounds.min.x, bounds.max.y, bounds.min.z),
					new Vector3(bounds.max.x, bounds.max.y, bounds.min.z),
					new Vector3(bounds.min.x, bounds.min.y, bounds.max.z),
					new Vector3(bounds.max.x, bounds.min.y, bounds.max.z),
					new Vector3(bounds.min.x, bounds.max.y, bounds.max.z),
					new Vector3(bounds.max.x, bounds.max.y, bounds.max.z),
				];
				let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
				const delta = new Vector3();
				for (const corner of corners) {
					delta.subVectors(corner, origin);
					const u = delta.dot(x);
					const v = delta.dot(y);
					if (u < minU) minU = u;
					if (u > maxU) maxU = u;
					if (v < minV) minV = v;
					if (v > maxV) maxV = v;
				}
				const diag = bounds.getSize(new Vector3()).length();
				const pad = Math.max(diag * 0.14, 4);
				const width = Math.max(maxU - minU + pad * 2, 8);
				const height = Math.max(maxV - minV + pad * 2, 8);
				const centerU = (minU + maxU) * 0.5;
				const centerV = (minV + maxV) * 0.5;
				draftPlaneGroup.position.copy(origin).addScaledVector(x, centerU).addScaledVector(y, centerV);
				draftPlaneGroup.scale.set(width, height, 1);
			} else {
				draftPlaneGroup.position.copy(origin);
				draftPlaneGroup.scale.setScalar(sceneExtent() * 0.8);
			}
		} else if (draftPlaneGroup.visible) {
			draftPlaneGroup.scale.setScalar(sceneExtent() * 0.8);
		}
		const showLoftPreview = (highlightingLoft() || heldPreviews.has('loft')) && loftPreview.geometry.hasAttribute('position');
		loftPreview.visible = showLoftPreview;
		loftPreviewEdges.visible = showLoftPreview && loftPreviewEdges.geometry.hasAttribute('position');
		cellGridOutlines.visible = (pickMode === 'cellGrid' || pickMode === 'cellGridPoint') && cellGridOutlines.geometry.hasAttribute('position');
		embossOutlines.visible = embossWalls.visible = pickMode === 'emboss' && embossOutlines.geometry.hasAttribute('position');
		cellGridSuppressed.visible = (pickMode === 'cellGrid' || pickMode === 'cellGridPoint') && cellGridSuppressed.geometry.hasAttribute('position');
		const showSweepPreview = (pickMode === 'sweep' || pickMode === 'sweepPath' || pickMode === 'axis' || heldPreviews.has('sweep')) && sweepPreview.geometry.hasAttribute('position');
		sweepPreview.visible = showSweepPreview;
		sweepPreviewEdges.visible = showSweepPreview && sweepPreviewEdges.geometry.hasAttribute('position');
		// Render the tentative result in place, retaining the source body for picking.
		const originals: NonNullable<ReturnType<typeof models.get>>[] = [];
		for (const [body, preview] of threadPreviews) preview.visible = pickMode === 'thread' && Boolean(models.get(body)?.surface.visible);
		const hideOriginal = (model: NonNullable<ReturnType<typeof models.get>> | undefined) => {
			if (!model || !model.surface.visible) return;
			originals.push(model);
			model.surface.visible = model.edges.visible = false;
		};
		for (const [id, preview] of filletPreviews) {
			const model = models.get(id);
			const visible = (showsEdgeToolPreview(pickMode) || heldPreviews.has('fillet')) && Boolean(model?.surface.visible);
			preview.surface.visible = preview.edges.visible = visible;
			if (preview.featureEdges) preview.featureEdges.visible = visible && showsEdgeToolPreview(pickMode);
			if (visible) hideOriginal(model);
		}
		for (const [id, preview] of faceToolPreviews) {
			const model = models.get(id);
			const visible = (activeFaceTool() === faceToolPreviewMode || heldPreviews.has('faceTool')) && Boolean(model?.surface.visible);
			preview.surface.visible = preview.edges.visible = visible;
			if (visible) hideOriginal(model);
		}
		if (combinePreview) {
			const model = models.get(combinePreview.target);
			const visible = (pickMode === 'combine' || heldPreviews.has('combine')) && Boolean(model?.surface.visible);
			for (const { surface, edges } of combinePreview.meshes) surface.visible = edges.visible = visible;
			if (visible) {
				hideOriginal(model);
				if (heldPreviews.has('combine')) {
					for (const toolId of heldCombineHiddenTools) hideOriginal(models.get(toolId));
				}
			}
		}
		if (mirrorPreview) {
			const visible = isMirrorMode() || heldPreviews.has('mirror');
			for (const { surface, edges } of mirrorPreview.meshes) surface.visible = edges.visible = visible;
			if (visible) {
				for (const bodyId of mirrorPreview.hiddenBodies) hideOriginal(models.get(bodyId));
			}
		}
		if (flatPreview) flatPreview.surface.visible = flatPreview.edges.visible = pickMode === 'flatPattern' || pickMode === 'unfold' || heldPreviews.has('flatPattern');
		if (splitBodyPreview) {
			const active = showsSplitPreview();
			const visible = active || heldPreviews.has('splitBody');
			for (const { id, surface, edges, featureEdges } of splitBodyPreview.meshes) {
				// Once the tool is done, what Trim removed and what Boundary Fill left empty is gone.
				surface.visible = edges.visible = visible && (active || (filledCells ? filledCells.has(id) : !trimmedPieces.has(id)));
				if (featureEdges) featureEdges.visible = visible && active;
			}
			if (visible) {
				for (const bodyId of splitBodyPreview.hiddenBodies) hideOriginal(models.get(bodyId));
			}
		}
		if (patternPreview) {
			const visible = isPatternMode() || heldPreviews.has('pattern');
			if (patternPreview.kind === 'clones') {
				for (const clone of patternPreview.clones) {
					const model = models.get(clone.id);
					clone.surface.visible = clone.edges.visible = visible && Boolean(model?.surface.visible);
				}
			} else if (patternPreview.kind === 'pending') {
				patternPreview.ghosts.updateVisibility(isPatternMode(), id => models.get(id)?.surface.visible ?? false);
			} else {
				for (const { surface, edges } of patternPreview.meshes) surface.visible = edges.visible = visible;
				if (visible) {
					for (const bodyId of patternPreview.hiddenBodies) hideOriginal(models.get(bodyId));
				}
			}
		}
		if (moveBodyPreview) {
			const showMove = isTransformPreviewMode() || heldPreviews.has('moveBody');
			for (const clone of moveBodyPreview.clones) {
				const model = models.get(clone.id);
				const visible = showMove && Boolean(model?.surface.visible);
				clone.surface.visible = clone.edges.visible = visible;
				if (visible && !moveBodyPreview.createCopy) hideOriginal(model);
			}
		}
		for (const id of analysis.painted()) {
			const model = models.get(id);
			const visible = Boolean(model?.surface.visible);
			analysis.show(id, visible);
			if (!visible || !model) continue;
			hideOriginal(model);
			// The outline of the body under the pointer still shows.
			model.edges.visible = hovered?.body === id;
			paintedBodies.add(id);
		}
		if (comparison.paint === 'body') {
			for (const [id, model] of models) {
				if (!comparison.has(id)) continue;
				const visible = model.surface.visible;
				comparison.show(id, visible);
				if (!visible) continue;
				hideOriginal(model);
				model.edges.visible = true;
				paintedBodies.add(id);
			}
		} else if (comparison.paint === 'mesh') {
			for (const [id, model] of models) {
				if (model.surface.visible) paintedBodies.add(id);
				hideOriginal(model);
			}
		}
		// A mesh in the same place would show through the colors.
		references.root.visible = comparison.paint === undefined;
		const overlaid: Object3D[] = [];
		const overlayCut = overlay?.sections?.();
		gtao.setClippingPlanes(overlay ? overlayCut?.sections.map(sectionViewClipPlane) ?? [] : viewClipPlanes);
		if (overlay) {
			overlay.beforeRender?.();
			for (const child of scene.children) {
				if (child === overlay.root || child === originPlanes || child === fallbackLights || !child.visible) continue;
				child.visible = false;
				overlaid.push(child);
			}
		}
		const hideOriginPlanes = Boolean(sketchTransition && originPlanes.visible);
		const hideOriginAxes = Boolean(sketchTransition && originAxes.visible);
		if (hideOriginPlanes) originPlanes.visible = false;
		if (hideOriginAxes) originAxes.visible = false;
		try {
			gtao.prepareFrame(renderer, scene, renderCamera, sceneExtent(), width);
			renderer.render(scene, renderCamera);
			if (!overlay) renderActiveSections(renderCamera);
			else if (overlayCut?.sections.length) {
				sectionRenderer.render(renderer, renderCamera, overlayCut.sections, overlayCut.bodies, overlay.bounds(), theme,
					renderWidth || host.clientWidth || 1, renderHeight || host.clientHeight || 1);
			}
			const prevAutoClear = renderer.autoClear;
			renderer.autoClear = false;
			try {
				alignFrameMarkers.scale();
				renderer.render(gizmoScene, renderCamera);
			} finally {
				renderer.autoClear = prevAutoClear;
			}
		} finally {
			if (hideOriginPlanes) originPlanes.visible = true;
			if (hideOriginAxes) originAxes.visible = true;
			for (const model of originals) model.surface.visible = model.edges.visible = true;
			paintedBodies.clear();
			for (const child of overlaid) child.visible = true;
		}
		const sketch = selectedSketch === undefined ? undefined : sketches.get(selectedSketch);
		const sketchAxis = sketch?.group.visible && selectedSketchLine
			? sketch.axisLines.find(line => line.id === selectedSketchLine)?.points : undefined;
		paintAxis(axisLine, pickMode === 'select' ? sketchAxis : selectedAxis);
		paintAxis(hoverAxisLine, hoveredLine);
		if (isHoleMode()) holeGizmo.render(holePoints, holeDirection, sceneExtent() * 0.16, holeDimensions);
		else holeGizmo.render([], undefined, 0, []);
		const originScreen = movePointOverlay.origin ? constructionGizmo.toScreen(movePointOverlay.origin) : undefined;
		const targetScreen = movePointOverlay.target ? constructionGizmo.toScreen(movePointOverlay.target) : undefined;
		if (originScreen) {
			moveOriginDot.setAttribute('cx', originScreen.x.toFixed(1));
			moveOriginDot.setAttribute('cy', originScreen.y.toFixed(1));
			moveOriginDot.style.display = '';
		} else {
			moveOriginDot.style.display = 'none';
		}
		if (targetScreen) {
			moveTargetDot.setAttribute('cx', targetScreen.x.toFixed(1));
			moveTargetDot.setAttribute('cy', targetScreen.y.toFixed(1));
			moveTargetDot.style.display = '';
		} else {
			moveTargetDot.style.display = 'none';
		}
		if (movePointOverlay.origin && movePointOverlay.target) {
			paintAxis(moveVectorLine, [movePointOverlay.origin, movePointOverlay.target]);
		} else {
			moveVectorLine.style.display = 'none';
		}
		constructionGizmo.setVisible(!overlay);
		if (!overlay) constructionGizmo.sync(sceneExtent);
	}

	function visibleBodyBounds(): Box3 {
		const bounds = new Box3();
		for (const [id, { surface }] of models) {
			if ((surface.visible || paintedBodies.has(id)) && surface.geometry.boundingBox) bounds.union(surface.geometry.boundingBox);
		}
		if (moveBodyPreview) {
			for (const { surface } of moveBodyPreview.clones) {
				if (!surface.visible || !surface.geometry.boundingBox) continue;
				surface.updateMatrixWorld(true);
				bounds.union(surface.geometry.boundingBox.clone().applyMatrix4(surface.matrixWorld));
			}
		}
		return bounds;
	}

	function visibleSectionBodies(): SectionRenderBody[] {
		const list: SectionRenderBody[] = [];
		for (const [id, model] of models) {
			if (!model.surface.visible && !paintedBodies.has(id)) continue;
			model.surface.updateMatrixWorld(true);
			list.push({
				id,
				mesh: model.surface,
				material: bodyMaterialSpecs[id],
				surface: model.sheet,
				boundingBox: model.surface.geometry.boundingBox ?? undefined,
			});
		}
		for (const [id, preview] of filletPreviews) {
			if (!preview.surface.visible) continue;
			preview.surface.updateMatrixWorld(true);
			list.push({ id, mesh: preview.surface, material: bodyMaterialSpecs[id], boundingBox: preview.surface.geometry.boundingBox ?? undefined });
		}
		for (const [id, preview] of faceToolPreviews) {
			if (!preview.surface.visible) continue;
			preview.surface.updateMatrixWorld(true);
			list.push({ id, mesh: preview.surface, material: bodyMaterialSpecs[id], boundingBox: preview.surface.geometry.boundingBox ?? undefined });
		}
		if (moveBodyPreview) {
			for (const clone of moveBodyPreview.clones) {
				if (!clone.surface.visible) continue;
				clone.surface.updateMatrixWorld(true);
				list.push({
					id: clone.id,
					mesh: clone.surface,
					material: bodyMaterialSpecs[clone.id],
					surface: models.get(clone.id)?.sheet,
					boundingBox: clone.surface.geometry.boundingBox ?? undefined,
				});
			}
		}
		return list;
	}

	function renderActiveSections(renderCamera: ViewportCamera): void {
		if (!activeSections.length) return;
		sectionRenderer.render(renderer, renderCamera, activeSections, visibleSectionBodies(), visibleBodyBounds(), theme, renderWidth || host.clientWidth || 1, renderHeight || host.clientHeight || 1);
	}

	function syncSectionClipping(): void {
		activeClipPlanes = activeSections.map(section => sectionClipPlane(section));
		viewClipPlanes = activeSections.map(sectionViewClipPlane);
		const planes = viewClipPlanes.length ? viewClipPlanes : null;
		gtao.setClippingPlanes(viewClipPlanes);
		const targets: { clippingPlanes: Plane[] | null }[] = [
			material,
			edgeMaterial,
			selectedMaterial,
			selectedBodyEdges,
			selectedBodyOutline,
			combineMaterial,
			combineEdges,
			hoverOverlay.surface.material,
			selectedOverlay.surface.material,
			draftNeutralOverlay.surface.material,
			faceOutlineMaterial,
			draftNeutralOutline,
			hoverEdgeLine.material,
			hoverEdgeLine.outline.material,
			selectedEdgeLine.material,
			selectedEdgeLine.outline.material,
			edgeToolPreviewEdgeMaterial,
			splitSeamEdgeMaterial,
			revolvePreview.material,
			loftPreview.material,
			loftPreviewEdges.material,
			sweepPreview.material,
			sweepPreviewEdges.material,
			primitivePreviewMaterial,
			primitivePreviewEdgeMaterial,
			unfoldPreviewMaterial,
			unfoldPreviewEdgeMaterial,
			...trimmedPieceMaterials, cellMaterial, hoveredCellMaterial, filledCellMaterial, hoveredFilledCellMaterial,
		];
		for (const entry of bodyMaterials.values()) {
			targets.push(entry.material, ...entry.highlights.values());
		}
		for (const target of targets) target.clippingPlanes = planes;
		sheetMaterials.setClippingPlanes(planes);
		bendLines.setClippingPlanes(planes);
		analysis.setClippingPlanes(planes);
		comparison.setClippingPlanes(planes);
		references.setClippingPlanes(planes);
	}

	function setSections(sections: readonly ResolvedSection[]): void {
		activeSections = sections;
		syncSectionClipping();
		render();
	}

	function sketchBounds({ group, lines, construction, points }: NonNullable<ReturnType<typeof sketches.get>>, bounds = new Box3()): Box3 {
		if (group.visible) {
			for (const primitive of [lines, construction, points]) {
				if (primitive.visible && primitive.geometry.boundingBox) bounds.union(primitive.geometry.boundingBox);
			}
		}
		return bounds;
	}

	function contentBounds(excludedSketch?: number): Box3 {
		if (overlay) return overlay.bounds().clone();
		const bounds = new Box3();
		for (const [id, { surface }] of models) {
			if ((surface.visible || paintedBodies.has(id)) && surface.geometry.boundingBox) bounds.union(surface.geometry.boundingBox);
		}
		for (const [id, sketch] of sketches) {
			if (id !== excludedSketch) sketchBounds(sketch, bounds);
		}
		return bounds.union(references.bounds());
	}

	function setGridVisible(visible: boolean): void {
		grid.setVisible(visible);
		if (visible) render();
	}

	function setAmbientOcclusion(enabled: boolean): void {
		if (gtao.isEnabled() === enabled) return;
		gtao.setEnabled(enabled);
		render();
	}

	function viewportAspect(): number {
		const { clientWidth: width, clientHeight: height } = host;
		return !sketchView && width && height ? width / height : perspectiveCamera.aspect || 1;
	}

	function sceneExtent(): number {
		const bounds = contentBounds();
		return bounds.isEmpty() ? 60 : Math.max(1, bounds.getSize(new Vector3()).length());
	}

	function ensureCameraClipRange(): void {
		const bounds = contentBounds();
		if (bounds.isEmpty()) return;
		const extent = bounds.getSize(new Vector3()).length();
		const padding = Math.max(1e-6, extent / 1000);
		camera.updateMatrixWorld();
		bounds.applyMatrix4(camera.matrixWorldInverse);
		const retreat = camera instanceof OrthographicCamera ? Math.max(0, bounds.max.z + camera.near + padding) : 0;
		if (retreat) {
			// Moving along the orthographic view axis preserves the projected center and scale.
			camera.position.addScaledVector(camera.getWorldDirection(new Vector3()), -retreat);
			camera.updateMatrixWorld();
		}
		const far = Math.max(camera.far, extent * 100, -bounds.min.z + retreat + padding);
		if (far !== camera.far) {
			camera.far = far;
			camera.updateProjectionMatrix();
		}
	}

	function appendFitPositions(positions: FitPositions[], { visible, geometry }: { visible: boolean; geometry: BufferGeometry }): void {
		if (!visible) return;
		if (geometry.hasAttribute('instanceStart')) {
			positions.push(geometry.getAttribute('instanceStart'), geometry.getAttribute('instanceEnd'));
		} else if (geometry.hasAttribute('position')) {
			positions.push(geometry.getAttribute('position'));
		}
	}

	function appendSketchPositions(positions: FitPositions[], { lines, construction, points, profiles }: NonNullable<ReturnType<typeof sketches.get>>): void {
		for (const primitive of [lines, construction, points]) appendFitPositions(positions, primitive);
		for (const { mesh } of profiles) appendFitPositions(positions, mesh);
	}

	function hostRect(): ViewRect {
		const rect = host.getBoundingClientRect();
		return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
	}

	function syncCameraAspect(aspect: number): void {
		const matrix = perspectiveCamera.projectionMatrix.elements;
		setPerspectiveFrustum(perspectiveCamera, aspect, matrix[8] / matrix[0], matrix[9] / matrix[5]);
		const { top, bottom, left, right } = orthographicCamera;
		setOrthographicFrustum(orthographicCamera, aspect, (top - bottom) / 2, (left + right) / 2, (top + bottom) / 2);
	}

	function updateTransitionCamera(): void {
		if (!sketchTransition) {
			transitionCamera = undefined;
			return;
		}
		const applied = applySketchTransitionCamera(
			sketchTransition.u,
			sketchTransition.modelFrame,
			sketchTransition.sketchFrame,
			contentBounds(),
			viewportAspect(),
			transitionOrthoCamera,
			transitionPerspCamera,
		);
		transitionCamera = applied.camera;
		transitionTarget.copy(applied.target);
	}

	function cancelSketchTransition(completed = false): void {
		if (!sketchTransition) return;
		const current = sketchTransition;
		sketchTransition = undefined;
		if (current.frame !== undefined) cancelAnimationFrame(current.frame);
		transitionCamera = undefined;
		controls.enabled = true;
		current.resolve?.(completed);
	}

	function cancelCameraAnimation(): void {
		if (cameraFrame === undefined) return;
		cancelAnimationFrame(cameraFrame);
		cameraFrame = undefined;
		endCameraAnimation = undefined;
	}

	function enterSketchTransition(target: SketchTransitionTarget): Promise<boolean> {
		cancelSketchTransition(false);
		cancelCameraAnimation();
		clearHover();
		const rect = hostRect();
		if (!rect.width || !rect.height) return Promise.resolve(true);
		const modelFrame = captureModelCameraFrame(camera, controls.target, framingPlaneZ);
		const sketchFrame = captureSketchCameraFrame(target.plane, target.viewBox, target.sketchRect, rect);
		controls.enabled = false;
		const startedAt = performance.now();
		return new Promise<boolean>(resolve => {
			const transition = {
				target,
				modelFrame,
				sketchFrame,
				u: 0,
				frame: undefined as number | undefined,
				resolve,
			};
			sketchTransition = transition;
			const step = (now: number) => {
				if (sketchTransition !== transition) return;
				const progress = Math.min(1, Math.max(0, (now - startedAt) / CAMERA_ANIMATION_DURATION));
				transition.u = easeInOut(progress, 3);
				render();
				if (progress < 1) {
					transition.frame = requestAnimationFrame(step);
				} else {
					cancelSketchTransition(true);
				}
			};
			transition.frame = requestAnimationFrame(step);
		});
	}

	function fitLoneSketch(id: number, aspect: number): void {
		const sketch = sketches.get(id);
		if (!sketch || !contentBounds(id).isEmpty() || constructionGizmo.fitPoints(false).length) return;
		const bounds = sketchBounds(sketch);
		if (bounds.isEmpty()) return;

		const { min, max } = bounds.clone().expandByVector(bounds.getSize(new Vector3()).multiplyScalar(0.5));
		const corners = [min.x, max.x].flatMap(x =>
			[min.y, max.y].flatMap(y => [min.z, max.z].flatMap(z => [x, y, z])));
		const fit = fitCamera(camera, controls.target, aspect, [new BufferAttribute(new Float64Array(corners), 3)], bounds);
		if (fit) {
			controls.target.copy(fit.target);
			framingPlaneZ = fit.planeZ;
		}
	}

	function leaveSketchTransition(target: SketchTransitionTarget): void {
		cancelSketchTransition(false);
		cancelCameraAnimation();
		sketchView = undefined;
		navigationCube.setVisible(navigationCubeVisible);
		clearHover();
		const rect = hostRect();
		if (!rect.width || !rect.height) {
			render();
			scheduleHover();
			return;
		}
		const aspect = rect.width / rect.height;
		syncCameraAspect(aspect);
		fitLoneSketch(target.id, aspect);
		const modelFrame = captureModelCameraFrame(camera, controls.target, framingPlaneZ);
		const sketchFrame = captureSketchCameraFrame(target.plane, target.viewBox, target.sketchRect, rect);
		controls.enabled = false;
		const startedAt = performance.now();
		const transition = {
			target,
			modelFrame,
			sketchFrame,
			u: 1,
			frame: undefined as number | undefined,
		};
		sketchTransition = transition;
		render();

		const step = (now: number) => {
			if (sketchTransition !== transition) return;
			const progress = Math.min(1, Math.max(0, (now - startedAt) / CAMERA_ANIMATION_DURATION));
			transition.u = 1 - easeInOut(progress, 3);
			if (progress < 1) {
				transition.frame = requestAnimationFrame(step);
				render();
			} else {
				cancelSketchTransition(true);
				render();
				scheduleHover();
			}
		};
		transition.frame = requestAnimationFrame(step);
	}

	function animateCamera(updateFrame: (t: number) => void): void {
		cancelCameraAnimation();
		const startedAt = performance.now();
		endCameraAnimation = () => {
			cancelCameraAnimation();
			updateFrame(1);
			ensureCameraClipRange();
			render();
		};
		const step = (now: number) => {
			const progress = Math.min(1, Math.max(0, (now - startedAt) / CAMERA_ANIMATION_DURATION));
			updateFrame(easeInOut(progress, 3));
			cameraFrame = progress < 1 ? requestAnimationFrame(step) : undefined;
			if (cameraFrame === undefined) {
				endCameraAnimation = undefined;
				ensureCameraClipRange();
			}
			render();
			if (cameraFrame === undefined) scheduleHover();
		};
		cameraFrame = requestAnimationFrame(step);
	}

	function orientCamera(direction: Vector3): void {
		if (sketchTransition) return;
		animateCamera(interpolateCameraOrbit(camera, controls.target, direction));
	}

	function rotateFromNavigationCube(dx: number, dy: number): void {
		if (!controls.enabled || !controls.enableRotate) return;
		const radiansPerPixel = 2 * Math.PI * NAVIGATION_CUBE_ROTATE_SPEED * controls.rotateSpeed / renderer.domElement.clientHeight;
		cancelCameraAnimation();
		rotatingFromCube = true;
		try {
			if (dx) controls.rotateLeft(dx * radiansPerPixel);
			if (dy) controls.rotateUp(dy * radiansPerPixel);
		} finally {
			rotatingFromCube = false;
		}
		render();
	}

	function framePositions(positions: FitPositions[], direction?: Vector3): boolean {
		if (!positions.length) return false;
		const destination = camera.clone();
		if (direction) interpolateCameraOrbit(destination, controls.target, direction)(1);
		const fit = fitCamera(destination, controls.target, viewportAspect(), positions, contentBounds());
		if (!fit) return false;
		const orbit = direction ? { target: controls.target, planeZ: framingPlaneZ } : undefined;
		const updateFrame = interpolateCameraFit(camera, destination, fit.target, fit.planeZ, orbit);
		const startTarget = controls.target.clone();
		const startDepth = framingPlaneZ;
		animateCamera(t => {
			controls.target.lerpVectors(startTarget, fit.target, t);
			updateFrame(t, viewportAspect());
			framingPlaneZ = (1 - t) * startDepth + t * fit.planeZ;
		});
		return true;
	}

	function boxPositions(bounds: Box3): FitPositions[] {
		if (bounds.isEmpty()) return [];
		const { min, max } = bounds;
		const corners: number[] = [];
		for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) corners.push(x, y, z);
		return [new BufferAttribute(new Float32Array(corners), 3)];
	}

	function fitScene(direction?: Vector3): boolean {
		if (overlay) return framePositions(boxPositions(overlay.bounds()), direction);
		const positions: FitPositions[] = [];
		for (const { surface } of models.values()) appendFitPositions(positions, surface);
		if (flatPreview) appendFitPositions(positions, flatPreview.surface);
		for (const lines of nestLines.group.children) appendFitPositions(positions, lines as LineSegments2);
		for (const sketch of sketches.values()) {
			if (sketch.group.visible) appendSketchPositions(positions, sketch);
		}
		positions.push(...boxPositions(references.bounds()));
		const constructed = constructionGizmo.fitPoints(false);
		if (constructed.length) positions.push(new BufferAttribute(new Float32Array(constructed.flat()), 3));
		return framePositions(positions, direction);
	}

	function fit(featureBodies: readonly number[] = [], direction?: Vector3): void {
		if (sketchTransition) return;
		if (overlay) {
			const selected = overlay.fitBounds?.();
			if (!(selected && framePositions(boxPositions(selected), direction)) && !fitScene(direction) && direction) orientCamera(direction);
			return;
		}
		// The part and its flat pattern side by side.
		if (flatPreview && pickMode === 'flatPattern' && fitScene(direction)) return;
		if (nestLines.group.children.length && fitScene(direction)) return;
		const overlap = overlaps.focusBounds() ?? analysis.focusBounds();
		if (overlap && framePositions(boxPositions(overlap), direction)) return;
		const positions: FitPositions[] = [];
		appendFitPositions(positions, selectedOverlay.surface);
		appendFitPositions(positions, selectedEdgeLine);
		positions.push(...boxPositions(references.bounds(undefined, true)));
		for (const pick of selection) {
			const body = pick.face === undefined && models.get(pick.body);
			if (body) appendFitPositions(positions, body.surface);
		}
		for (const [id, sketch] of sketches) {
			if (!sketch.group.visible) continue;
			if (id === selectedSketch && typeof selectedRegions !== 'number') {
				appendSketchPositions(positions, sketch);
			} else {
				for (const { mesh } of sketch.profiles) {
					if (mesh.material === profileSelectedMaterial) appendFitPositions(positions, mesh);
				}
			}
		}
		if (selectedAxis) positions.push(new BufferAttribute(new Float32Array(selectedAxis.flat()), 3));
		const constructed = constructionGizmo.fitPoints(true);
		if (constructed.length) positions.push(new BufferAttribute(new Float32Array(constructed.flat()), 3));
		if (!positions.length) {
			for (const id of featureBodies) {
				const body = models.get(id);
				if (body) appendFitPositions(positions, body.surface);
			}
		}
		if (!framePositions(positions, direction) && !fitScene(direction) && direction) orientCamera(direction);
	}

	/** Turns to a side and frames bodies, a box or everything at once, without an animation. */
	function aimCamera(direction?: Point3, frame?: readonly number[] | Box3): void {
		const looking = direction && new Vector3(...direction).normalize();
		const positions = frame instanceof Box3 ? boxPositions(frame)
			: frame?.flatMap(id => models.get(id)?.surface.geometry.getAttribute('position') ?? []);
		if (!(positions?.length && framePositions(positions, looking)) && !fitScene(looking) && looking) orientCamera(looking);
		endCameraAnimation?.();
	}

	/** Looks from a side for good. False while a sketch is open or the view has no size. */
	function look(direction?: Point3, frame?: readonly number[] | Box3): boolean {
		if (sketchView || sketchTransition || !host.clientWidth || !host.clientHeight) return false;
		endCameraAnimation?.();
		aimCamera(direction, frame);
		return true;
	}

	/**
	 * What the 3D view shows, over its background: without the grid and labels, which are not part
	 * of its canvas. `direction` looks at it from another side, `fit` frames everything and `frame`
	 * some of it. `only`, `hide` and `section` are for the bodies of the model; the overlay arranges
	 * its own. All goes there and back within one task, so the view on screen does not change.
	 */
	function captureImage({ direction, fit: framed, maxSize, only, hide = [], frame, section, sketches = true, references: showReferences = !only }: CaptureOptions): HTMLCanvasElement | undefined {
		const { clientWidth, clientHeight } = host;
		if (sketchView || sketchTransition || !clientWidth || !clientHeight) return undefined;
		// An animation runs on frames, which a hidden tab does not get: go to where it leads.
		endCameraAnimation?.();
		const before = direction || framed || frame ? captureCamera() : undefined;
		const shown = !overlay && (only || hide.length || section || !sketches || !showReferences)
			? { bodies: bodiesVisible, sketches: sketchesVisible, hidden: hiddenBodies, sections: activeSections } : undefined;
		try {
			if (shown) {
				hiddenBodies = new Set([...only ? [...models.keys()].filter(id => !only.includes(id)) : hiddenBodies, ...hide]);
				if (only) bodiesVisible = true;
				if (only || !sketches) sketchesVisible = false;
				referencesHidden = !showReferences;
				syncVisibility();
				if (section) {
					activeSections = [section];
					syncSectionClipping();
				}
			}
			if (before) {
				aimCamera(direction, frame);
			} else {
				render();
			}
			const { width, height } = renderer.domElement;
			const scale = Math.min(1, maxSize / Math.max(width, height));
			const image = document.createElement('canvas');
			image.width = Math.max(1, Math.round(width * scale));
			image.height = Math.max(1, Math.round(height * scale));
			const context = image.getContext('2d');
			if (!context) return undefined;
			context.fillStyle = theme.canvas.background;
			context.fillRect(0, 0, image.width, image.height);
			context.imageSmoothingQuality = 'high';
			// The canvas keeps its picture only until the end of this task.
			context.drawImage(renderer.domElement, 0, 0, image.width, image.height);
			return image;
		} finally {
			if (shown) {
				bodiesVisible = shown.bodies;
				sketchesVisible = shown.sketches;
				referencesHidden = false;
				hiddenBodies = shown.hidden;
				activeSections = shown.sections;
				syncVisibility();
				syncSectionClipping();
			}
			if (before) restoreCamera(before);
			else if (shown) render();
		}
	}

	function setProjection(next: CameraProjection): void {
		if (sketchTransition || next === projection) return;
		cancelCameraAnimation();
		const aspect = viewportAspect();
		const extent = sceneExtent();
		const target = controls.target;
		const offset = camera.position.clone().sub(target);
		const currentDistance = offset.length();
		const direction = currentDistance > 1e-6 ? offset.divideScalar(currentDistance) : DEFAULT_VIEW_DIRECTION;
		const halfTanFov = Math.tan(Math.PI * perspectiveCamera.fov / 360);

		if (next === 'orthographic') {
			const depth = Math.max(perspectiveCamera.near, currentDistance - framingPlaneZ);
			const halfHeight = depth * halfTanFov / perspectiveCamera.zoom;
			const matrix = perspectiveCamera.projectionMatrix.elements;
			const orthoDistance = Math.max(currentDistance, extent * 4);
			orthographicCamera.position.copy(target).addScaledVector(direction, orthoDistance);
			orthographicCamera.zoom = 1;
			orthographicCamera.near = perspectiveCamera.near;
			orthographicCamera.far = perspectiveCamera.far + orthoDistance - currentDistance;
			setOrthographicFrustum(orthographicCamera, aspect, halfHeight, depth * matrix[8] / matrix[0], depth * matrix[9] / matrix[5]);
			camera = orthographicCamera;
		} else {
			const { top, bottom, left, right, zoom } = orthographicCamera;
			const visibleHalfHeight = (top - bottom) / (2 * zoom);
			const perspectiveDistance = Math.max(1e-5, framingPlaneZ + visibleHalfHeight / halfTanFov);
			const depth = perspectiveDistance - framingPlaneZ;
			perspectiveCamera.position.copy(target).addScaledVector(direction, perspectiveDistance);
			perspectiveCamera.zoom = depth * halfTanFov / visibleHalfHeight;
			perspectiveCamera.near = Math.min(orthographicCamera.near, depth / 100);
			perspectiveCamera.far = Math.max(extent * 100, perspectiveDistance * 10, orthographicCamera.far + perspectiveDistance - currentDistance);
			setPerspectiveFrustum(perspectiveCamera, aspect, (left + right) / (2 * depth), (top + bottom) / (2 * depth));
			camera = perspectiveCamera;
		}

		projection = next;
		controls.object = camera;
		controls.update();
		render();
		scheduleHover();
	}

	function captureCamera(): ModelCameraState {
		const { position, zoom, near, far } = camera;
		const state = { position: position.toArray(), target: controls.target.toArray(), zoom, near, far, framingPlaneZ };
		if (camera instanceof OrthographicCamera) {
			const { left, right, top, bottom } = camera;
			return { ...state, projection: 'orthographic', halfHeight: (top - bottom) / 2,
				center: [(left + right) / 2, (top + bottom) / 2] };
		}
		const matrix = camera.projectionMatrix.elements;
		return { ...state, projection: 'perspective', center: [matrix[8] / matrix[0], matrix[9] / matrix[5]] };
	}

	function restoreCamera(state: ModelCameraState): void {
		cancelSketchTransition(false);
		cancelCameraAnimation();
		const aspect = viewportAspect();
		projection = state.projection;
		camera = projection === 'orthographic' ? orthographicCamera : perspectiveCamera;
		camera.position.set(...state.position);
		camera.zoom = state.zoom;
		camera.near = state.near;
		camera.far = state.far;
		if (state.projection === 'orthographic') {
			setOrthographicFrustum(orthographicCamera, aspect, state.halfHeight, ...state.center);
		} else {
			setPerspectiveFrustum(perspectiveCamera, aspect, ...state.center);
		}
		framingPlaneZ = state.framingPlaneZ;
		controls.target.set(...state.target);
		controls.object = camera;
		controls.update();
		render();
		scheduleHover();
	}

	function resetCamera(): void {
		cancelSketchTransition(false);
		cancelCameraAnimation();
		const aspect = viewportAspect();
		const halfTanFov = Math.tan(Math.PI * PERSPECTIVE_FOV / 360);
		const perspectiveDistance = DEFAULT_ORTHO_HALF_HEIGHT / halfTanFov;

		orthographicCamera.up.set(0, 0, 1);
		orthographicCamera.position.copy(DEFAULT_VIEW_DIRECTION).multiplyScalar(DEFAULT_ORTHO_DISTANCE);
		orthographicCamera.zoom = 1;
		orthographicCamera.near = DEFAULT_CAMERA_NEAR;
		orthographicCamera.far = DEFAULT_CAMERA_FAR;
		orthographicCamera.lookAt(ORIGIN_POINT);
		setOrthographicFrustum(orthographicCamera, aspect, DEFAULT_ORTHO_HALF_HEIGHT);

		perspectiveCamera.up.set(0, 0, 1);
		perspectiveCamera.position.copy(DEFAULT_VIEW_DIRECTION).multiplyScalar(perspectiveDistance);
		perspectiveCamera.zoom = 1;
		perspectiveCamera.near = DEFAULT_CAMERA_NEAR;
		perspectiveCamera.far = DEFAULT_CAMERA_FAR;
		perspectiveCamera.aspect = aspect;
		perspectiveCamera.clearViewOffset();
		perspectiveCamera.lookAt(ORIGIN_POINT);
		perspectiveCamera.updateProjectionMatrix();

		controls.target.copy(ORIGIN_POINT);
		framingPlaneZ = 0;
		controls.object = camera;
		controls.update();
		render();
		scheduleHover();
	}

	controls.addEventListener('start', () => cancelCameraAnimation());
	controls.addEventListener('change', () => {
		if (rotatingFromCube) return;
		cancelCameraAnimation();
		if (anchorOrbit) {
			anchorOrbit();
			if (!overlay) ensureCameraClipRange();
		}
		render();
		scheduleHover();
	});
	const observer = new ResizeObserver(() => {
		const { clientWidth: width, clientHeight: height } = host;
		if (!width || !height || sketchView) return;
		syncCameraAspect(width / height);
		if (sketchTransition) {
			sketchTransition.modelFrame = captureModelCameraFrame(camera, controls.target, framingPlaneZ);
			sketchTransition.sketchFrame = captureSketchCameraFrame(
				sketchTransition.target.plane,
				sketchTransition.target.viewBox,
				sketchTransition.target.sketchRect,
				hostRect(),
			);
		}
		render();
		scheduleHover();
	});
	observer.observe(host);
	setTheme(theme);
	new HDRLoader().load(studioEnvironmentUrl, texture => {
		texture.mapping = EquirectangularReflectionMapping;
		// Align the HDR image's Y-up orientation with the CAD scene's Z-up axes.
		scene.environmentRotation.x = Math.PI / 2;
		scene.environment = texture;
		scene.remove(fallbackLights);
		render();
	}, undefined, error => console.warn('Could not load the studio environment', error));

	function releaseModels(keep?: ReadonlySet<number>): void {
		if (moveBodyPreview) {
			for (const clone of moveBodyPreview.clones) scene.remove(clone.surface, clone.edges);
			moveBodyPreview = undefined;
		}
		if (patternPreview?.kind !== 'meshes') releasePatternPreview();
		for (const [id, { surface, edges }] of models) {
			if (keep?.has(id)) continue;
			scene.remove(surface, edges);
			surface.geometry.dispose();
			edges.geometry.dispose();
			bodyMaterials.get(id)?.material.dispose();
			bodyMaterials.delete(id);
			models.delete(id);
		}
		hovered = undefined;
		hoveredEdge = undefined;
		syncFaceHighlights();
		syncEdgeHighlights();
	}

	function releaseFaceToolPreviews(): void {
		heldPreviews.delete('faceTool');
		faceToolPreviewMode = undefined;
		const hadCosmeticThreads = cosmeticThreadPreviews.size > 0;
		if (!faceToolPreviews.size && !hadCosmeticThreads) return;
		for (const preview of faceToolPreviews.values()) releaseSolidPreview(preview);
		faceToolPreviews.clear();
		cosmeticThreadPreviews.clear();
		faceToolPreviewVersion++;
		if (hadCosmeticThreads) syncSelection();
	}

	function releaseHeldPreviews(rerender = false): void {
		const hadHeld = heldPreviews.size > 0;
		if (heldPreviews.has('primitive') && primitivePreview) {
			releaseSolidPreview(primitivePreview);
			primitivePreview = undefined;
		}
		heldPreviews.clear();
		heldCombineHiddenTools = [];
		extrudeGizmo.releaseHeldPreview();
		revolveGizmo.releaseHeldPreview();
		if (pickMode !== 'revolve' && pickMode !== 'axis' && revolvePreview.geometry.hasAttribute('position')) {
			revolvePreview.geometry.dispose();
			revolvePreview.geometry = new BufferGeometry();
		}
		if (pickMode !== 'loft' && loftPreview.geometry.hasAttribute('position')) {
			loftPreview.geometry.dispose();
			loftPreview.geometry = new BufferGeometry();
			loftPreviewEdges.geometry.dispose();
			loftPreviewEdges.geometry = new BufferGeometry();
		}
		if (pickMode !== 'sweep' && pickMode !== 'sweepPath' && pickMode !== 'axis' && sweepPreview.geometry.hasAttribute('position')) {
			sweepPreview.geometry.dispose();
			sweepPreview.geometry = new BufferGeometry();
			sweepPreviewEdges.geometry.dispose();
			sweepPreviewEdges.geometry = new BufferGeometry();
		}
		if (!showsEdgeToolPreview(pickMode) && (filletPreviews.size || filletAutomatic.length)) {
			filletAutomatic = [];
			for (const preview of filletPreviews.values()) releaseFilletPreview(preview);
			filletPreviews.clear();
		}
		if (pickMode !== 'combine' && combinePreview) {
			combinePreview.meshes.forEach(releaseSolidPreview);
			combinePreview = undefined;
		}
		if (!isMirrorMode() && mirrorPreview) {
			mirrorPreview.meshes.forEach(releaseSolidPreview);
			mirrorPreview = undefined;
		}
		if (!showsSplitPreview() && splitBodyPreview) {
			splitBodyPreview.meshes.forEach(releaseFilletPreview);
			splitBodyPreview = undefined;
		}
		if (pickMode !== 'flatPattern' && pickMode !== 'unfold' && flatPreview) {
			releaseSolidPreview(flatPreview);
			flatPreview = markedBend = undefined;
		}
		if (!isPatternMode()) releasePatternPreview();
		if (!activeFaceTool() && (faceToolPreviews.size || cosmeticThreadPreviews.size)) {
			releaseFaceToolPreviews();
		}
		if (!isTransformPreviewMode() && moveBodyPreview) {
			for (const clone of moveBodyPreview.clones) scene.remove(clone.surface, clone.edges);
			moveBodyPreview = undefined;
		}
		syncRevolvePreviewColor();
		syncLoftPreviewColor();
		syncSweepPreviewColor();
		if (rerender && hadHeld) render();
	}

	function clear(): void {
		externalHover = undefined;
		constructionGizmo.setExternalHover(undefined, undefined);
		releaseHeldPreviews();
		releaseFaceToolPreviews();
		releaseModels();
		render();
	}

	function update(bodies: DisplayBody[]): void {
		centerGuide = undefined;
		const preservedPattern = isPatternMode() && (patternPreview?.kind === 'pending' || patternPreview?.kind === 'clones')
			? patternPreview.request : undefined;
		releaseHeldPreviews();
		releaseFaceToolPreviews();
		releaseModels(new Set(bodies.filter(body => !body.mesh).map(body => body.id)));
		showAlignPoints(undefined);
		const kept = new Map(snapBodies.map(body => [body.id, body.mesh]));
		snapBodies = bodies.map(body => body.mesh ? body : { ...body, mesh: kept.get(body.id) });
		for (const { id, kind, flat, openEdges, mesh, stepPaint, faces, faceKeys, faceAxes, faceEdges, straightEdges, arcCenters, arcNormals, roundCenters, roundSurfaces, edges: edgeKeys, threads } of bodies) {
			if (!mesh) continue;
			const geometry = bodyGeometry(mesh, stepPaint);
			geometry.computeBoundingBox();
			const surface = new Mesh(geometry, material);
			surface.visible = bodiesVisible && !hiddenBodies.has(id);
			surface.userData.body = id;
			const edges = new LineSegments(new EdgesGeometry(geometry, VIEWPORT_STYLES.body.edges.thresholdAngle), edgeMaterial);
			edges.visible = surface.visible;
			edges.renderOrder = VIEWPORT_STYLES.renderOrder.bodyEdges;
			const faceTriangles = new Map<number, number[]>();
			mesh.faces.forEach((face, triangle) => {
				const group = faceTriangles.get(face);
				if (group) group.push(triangle * 3);
				else faceTriangles.set(face, [triangle * 3]);
			});
			const namedPlanarFaces = new Set<number>();
			faces.forEach((face, index) => {
				if (face) namedPlanarFaces.add(index);
			});
			if (kind === 'surface') addOpenEdges(edges, { mesh, openEdges }, sheetMaterials);
			if (flat) bendLines.add(edges, flat);
			models.set(id, { surface, edges, mesh, sheet: kind === 'surface', faceTriangles, faceBoundaries: new Map(), faceCenters: new Map(), edgeFaces: faceEdges ?? [], snapPoints: new Map(), holeSnapPoints: new Map(), straightEdges, arcCenters: arcCenters ?? [], arcNormals: arcNormals ?? [], roundCenters: roundCenters ?? [], roundSurfaces: roundSurfaces ?? [], namedPlanarFaces, faceKeys, faceAxes, edgeKeys, threads });
			scene.add(surface, edges);
		}
		if (preservedPattern?.kind === 'pending') showPendingPattern(preservedPattern);
		else if (preservedPattern?.kind === 'clones') showClonePattern(preservedPattern);
		syncSelection();
		syncFaceHighlights();
		syncEdgeHighlights();
		ensureCameraClipRange();
		render();
		scheduleHover();
	}

	function disposeSketch(view: NonNullable<ReturnType<typeof sketches.get>>): void {
		scene.remove(view.group);
		view.lines.geometry.dispose();
		view.construction.geometry.dispose();
		view.points.geometry.dispose();
		for (const { mesh, outline } of view.profiles) {
			mesh.geometry.dispose();
			outline?.geometry.dispose();
		}
	}

	function makeSketch(data: DisplaySketch) {
		const { origin, x_dir: x, y_dir: y } = data.plane;
		function append(buffer: number[], [u, v]: Coordinates): void {
			buffer.push(origin[0] + u * x[0] + v * y[0], origin[1] + u * x[1] + v * y[1], origin[2] + u * x[2] + v * y[2]);
		}
		function makeGeometry(positions: number[]): BufferGeometry {
			const geometry = new BufferGeometry();
			geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
			geometry.computeBoundingBox();
			return geometry;
		}
		const linePositions: number[] = [], dashedPositions: number[] = [], pointPositions: number[] = [];
		function addPath(points: Coordinates[], construction: boolean): void {
			const buffer = construction ? dashedPositions : linePositions;
			for (let i = 1; i < points.length; i++) {
				const a = points[i - 1], b = points[i];
				if (!a.every(Number.isFinite) || !b.every(Number.isFinite)) continue;
				append(buffer, a);
				append(buffer, b);
			}
		}
		for (const path of data.drawing.paths) addPath(path.points, path.construction);
		const constructionEdges = new Set(data.constructionEdges);
		for (const edge of data.projection?.edges ?? []) addPath(edge.points, edge.construction ?? constructionEdges.has(edge.key));
		for (const point of data.drawing.points) append(pointPositions, point);
		const profiles: SketchRegionView[] = [];
		for (const region of data.regions ?? []) {
			const geom = profileToWorldGeometry(data.plane, region.profile);
			if (!geom) continue;
			// No curve of the sketch outlines a text.
			if (region.text) for (const value of boundaryPositions(geom)) linePositions.push(value);
			const mesh = new Mesh(geom, profileIdleMaterial);
			mesh.userData = { sketchId: data.id, regionIndex: region.index };
			mesh.visible = true;
			mesh.renderOrder = VIEWPORT_STYLES.renderOrder.profileIdle;
			profiles.push({ index: region.index, mesh, text: region.text });
		}
		function makeLineSegments(positions: number[], material: LineMaterial, dashed = false): LineSegments2 {
			const geometry = new LineSegmentsGeometry();
			const segment = new LineSegments2(geometry, material);
			segment.visible = positions.length > 0;
			if (positions.length > 0) {
				geometry.setPositions(positions);
				geometry.computeBoundingBox();
				if (dashed) segment.computeLineDistances();
			}
			return segment;
		}
		const lines = makeLineSegments(linePositions, sketchLines);
		const construction = makeLineSegments(dashedPositions, sketchConstruction, true);
		const points = new Points(makeGeometry(pointPositions), sketchPoints);
		points.visible = pointPositions.length > 0;
		lines.renderOrder = construction.renderOrder = points.renderOrder = VIEWPORT_STYLES.renderOrder.sketchPrimitives;
		const group = new Group();
		group.add(lines, construction, points, ...profiles.map(profile => profile.mesh));
		scene.add(group);
		const axisLines = data.projectionError ? [] : [...sketchAxisLines(data.drawing, data.projection)].map(([id, [a, b]]) => ({
			id, points: [sketchPoint(data.plane, a), sketchPoint(data.plane, b)] as [Point3, Point3],
		}));
		const curves = data.projectionError ? [] : [...sketchCurves(data.drawing, data.projection).values()].map(({ id, points }) => ({
			id, points: points.map(point => sketchPoint(data.plane, point)),
		}));
		const centers = new Map<number, Point3>();
		for (const profile of profiles) {
			profile.center = profileMeshCenter(profile.mesh.geometry);
			if (profile.center) centers.set(profile.index, profile.center);
		}
		return { data, group, lines, construction, points, profiles, axisLines, curves,
			snapPoints: sketchSnapPoints(data, centers), holeSnapPoints: sketchSnapPoints(data, centers, isHoleCenter) };
	}

	function updateSketches(drawings: DisplaySketch[]): void {
		const live = new Set(drawings.map(drawing => drawing.id));
		let changed = false;
		for (const [id, view] of sketches) {
			if (live.has(id)) continue;
			disposeSketch(view);
			sketches.delete(id);
			changed = true;
		}
		for (const drawing of drawings) {
			const view = sketches.get(drawing.id);
			if (view?.data.drawing === drawing.drawing && samePlane(view.data.plane, drawing.plane)
				&& view.data.projection === drawing.projection && view.data.constructionEdges === drawing.constructionEdges
				&& view.data.regions === drawing.regions && view.data.projectionError === drawing.projectionError) continue;
			if (view) disposeSketch(view);
			sketches.set(drawing.id, makeSketch(drawing));
			changed = true;
		}
		if (!changed) return;
		syncVisibility();
		syncSelection();
		ensureCameraClipRange();
		render();
	}

	function syncVisibility(): void {
		for (const [id, { surface, edges }] of models) {
			surface.visible = bodiesVisible && !hiddenBodies.has(id);
			edges.visible = surface.visible;
		}
		references.root.visible = !referencesHidden;
		for (const [id, { group }] of sketches) {
			const ghostSketch = externalHover?.kind === 'sketch' && externalHover.id === id && Boolean(externalHover.revealHidden);
			group.visible = (sketchesVisible && !hiddenSketches.has(id)) || ghostSketch;
		}
	}

	function setVisibility(bodies: boolean, sketches: boolean, bodiesHidden: ReadonlySet<number>, sketchesHidden: ReadonlySet<number>): void {
		bodiesVisible = bodies;
		sketchesVisible = sketches;
		hiddenBodies = bodiesHidden;
		hiddenSketches = sketchesHidden;
		syncVisibility();
		syncFaceHighlights();
		syncEdgeHighlights();
		ensureCameraClipRange();
		render();
		scheduleHover();
	}

	function hoveredBody(): number | undefined {
		if (isTransformBodyMode() || pickMode === 'mirror' || pickMode === 'splitBody' || (pickMode === 'splitTool' && fillPlanes) || picksSheets() || pickMode === 'patternBody' || ((pickMode === 'select' || pickMode === 'remove' || picksSheetFaces() || pickMode === 'measure') && hovered?.face === undefined)) {
			return hovered?.body;
		}
	}

	function syncSelection(): void {
		for (const [id, { surface, edges }] of models) {
			const bodySelected = pickMode !== 'extrude'
				&& (pickMode === 'measure' ? measureFaces : selection).some(pick => pick.body === id && pick.face === undefined);
			const externalBodyHovered = externalHover?.kind === 'feature' && externalHover.bodies.includes(id);
			const bodyHovered = (hoveredBody() === id && !hoveredMovePreview) || externalBodyHovered;
			const toolSelected = pickMode === 'combine' && combineTools.has(id);
			const highlight = bodyHovered || bodySelected ? selectedMaterial : toolSelected ? combineMaterial : undefined;
			const painted = !highlight && useStepColors(surface.geometry, bodyMaterialSpecs[id]);
			surface.material = drawnMaterial(id, surfaceMaterialFor(id, highlight, painted));
			const preview = cosmeticThreadPreviews.has(id) ? faceToolPreviews.get(id) : undefined;
			if (preview) preview.surface.material = surface.material;
			edges.material = bodyHovered || bodySelected ? selectedBodyEdges : toolSelected ? combineEdges : edgeMaterial;
			setBodyOutline(edges, bodyHovered || bodySelected ? selectedBodyOutline : undefined);
		}
		if (moveBodyPreview) {
			const held = heldPreviews.has('moveBody') && !isTransformPreviewMode();
			for (const clone of moveBodyPreview.clones) {
				clone.surface.material = drawnMaterial(clone.id, held || bodyMaterialSpecs[clone.id]
					? surfaceMaterialFor(clone.id, held ? undefined : selectedMaterial)
					: selectedMaterial);
				clone.edges.material = held ? edgeMaterial : selectedBodyEdges;
				setBodyOutline(clone.edges, held ? undefined : selectedBodyOutline);
			}
		}
		syncFaceHighlights();
		syncProfileHighlights();
		for (const [id, { lines, construction, points }] of sketches) {
			const externalSketchHovered = externalHover?.kind === 'sketch' && externalHover.id === id;
			const selected = id === selectedSketch || externalSketchHovered || (pickMode === 'construction'
				&& constructionSelection?.sketches.some(sketch => sketch.id === id && sketch.region === undefined));
			lines.material = selected ? highlightedLines : sketchLines;
			construction.material = selected ? highlightedConstruction : sketchConstruction;
			points.material = selected ? highlightedPoints : sketchPoints;
			lines.renderOrder = construction.renderOrder = points.renderOrder = selected
				? VIEWPORT_STYLES.renderOrder.sketchPrimitivesSelected
				: VIEWPORT_STYLES.renderOrder.sketchPrimitives;
		}
	}

	function syncCombineColors(): void {
		const spec = combineOperation === 'cut'
			? VIEWPORT_STYLES.operations.cut
			: combineOperation === 'intersect'
				? VIEWPORT_STYLES.operations.intersect
				: VIEWPORT_STYLES.operations.join;
		const color = resolveColor(spec, theme);
		combineMaterial.color.set(color);
		combineEdges.color.set(color);
	}

	function setCombineTools(ids: readonly number[], operation: CombineOperation): void {
		if (combineOperation === operation && ids.length === combineTools.size && ids.every(id => combineTools.has(id))) return;
		combineTools = new Set(ids);
		combineOperation = operation;
		combineMaterial.transparent = operation !== 'join';
		combineMaterial.opacity = combineMaterial.transparent ? 0.48 : 1;
		combineMaterial.depthWrite = !combineMaterial.transparent;
		combineMaterial.needsUpdate = true;
		syncCombineColors();
		syncSelection();
		render();
	}

	function setSelection(picks: readonly BodyPick[], sketch: number | undefined, mode: ViewportPickMode, regions: SketchRegionSelection | undefined, line?: string): void {
		if (picks.length === selection.length && picks.every((pick, i) => samePick(pick, selection[i]))
			&& sketch === selectedSketch && mode === pickMode && selectedRegions === regions && selectedSketchLine === line) return;
		selection = picks;
		selectedSketch = sketch;
		selectedRegions = regions;
		selectedSketchLine = line;
		if (mode !== pickMode && (mode === 'measure' || pickMode === 'measure')) {
			hoveredEdge = undefined;
			measureHover = undefined;
			centerGuide = undefined;
			hovered = undefined;
		}
		if (mode === 'axis' || pickMode === 'axis' || (mode !== pickMode && (hoveredBody() !== undefined || mode === 'remove' || pickMode === 'remove' || picksSheetFaces()))) hovered = undefined;
		pickMode = mode;
		originPlanes.visible = mode === 'sketch' || mode === 'draftPlane' || mode === 'mirrorPlane' || mode === 'splitTool' || mode === 'sectionPlane' || (mode === 'construction' && picksPlanes(constructionMode));
		if (mode !== 'sketch' && mode !== 'construction' && mode !== 'draftPlane' && mode !== 'mirrorPlane' && mode !== 'splitTool' && mode !== 'sectionPlane') hoveredPlane = undefined;
		if (mode !== 'alignSnap') showAlignPoints(undefined);
		if (mode !== 'alignSnap' && alignHover) {
			alignHover = undefined;
			syncAlignMarkers();
		}
		syncOriginAxesVisibility();
		if (hoveredSketchPlane !== undefined && mode !== 'sketch') {
			hoveredSketchPlane = undefined;
			constructionGizmo.setMarkers([]);
		}
		if (draftPlaneHover !== undefined && mode !== 'draftPlane' && mode !== 'mirrorPlane' && mode !== 'sectionPlane') {
			draftPlaneHover = undefined;
			constructionGizmo.setMarkers([]);
		}
		if (splitToolHover !== undefined && mode !== 'splitTool') {
			splitToolHover = undefined;
			constructionGizmo.setMarkers([]);
		}
		for (const { gizmo, takesPointer } of arrowGizmos) if (!takesPointer(mode)) gizmo.setHoveredTarget(undefined);
		if (!isTransformPointMode(mode) && movePointHover !== undefined) {
			movePointHover = undefined;
			constructionGizmo.setMarkers([]);
		}
		if (!isHoleMode(mode) && (holeHover !== undefined || holeHoverMarkers.length > 0 || holeSnapFace !== undefined)) {
			holeHover = holeSnapFace = undefined;
			holeHoverMarkers = [];
			constructionGizmo.setMarkers([]);
		}
		syncGizmoSelectedPoints();
		if (mode !== 'extrude' && mode !== 'revolve' && mode !== 'loft' && mode !== 'sweep' && mode !== 'cellGrid' && mode !== 'emboss' && mode !== 'select') hoveredProfile = undefined;
		if (mode === 'cellGrid') hovered = undefined;
		if (mode !== 'axis' && mode !== 'select' && mode !== 'patternAxis' && mode !== 'circularAxis') hoveredLine = undefined;
		if (!picksPieces(mode) && hoveredPiece !== undefined) {
			hoveredPiece = undefined;
			syncPieces();
		}
		if (!picksEdges(mode) && mode !== 'select' && mode !== 'sweepPath' && mode !== 'patternPath' && mode !== 'axis' && mode !== 'patternAxis' && mode !== 'circularAxis') hoveredEdge = undefined;
		if (mode !== 'patternConstruction' && mode !== 'mirrorConstruction' && mode !== 'patternAxis' && mode !== 'circularAxis' && mode !== 'sweepPath' && mode !== 'patternPath' && patternHoveredConstruction !== undefined) {
			patternHoveredConstruction = undefined;
			constructionGizmo.setMarkers([]);
		}
		if (mode !== 'sweepPath' && mode !== 'patternPath' && mode !== 'splitTool' && mode !== 'construction') hoveredSweepCurve = undefined;
		if (picksNothing(mode) || picksEdges(mode) || mode === 'sweepPath' || mode === 'patternPath' || mode === 'section') hovered = undefined;
		syncEdgeHighlights();
		if ((mode === 'sketch' || mode === 'extrude' || mode === 'revolve' || mode === 'loft' || mode === 'sweep') && !isPlanarFace(hovered)) hovered = undefined;
		syncOriginPlaneStyles();
		syncOriginAxisStyles();
		syncSelection();
		syncCursor();
		render();
		scheduleHover();
	}

	function setExtrudeGizmo(state: ExtrudeGizmoState | undefined): void {
		extrudeGizmo.setState(state);
		const handle = extrudeGizmo.distanceHandle(1);
		popupOrigins.extrude = state?.anchor ? undefined : handle?.origin;
		popupOrigins.surfaceExtrude = popupOrigins.contourFlange = state?.anchor ? handle?.origin : undefined;
		if (state) transformGizmo.setState(handle);
		extrudeDistance2Gizmo.setState(extrudeGizmo.distanceHandle(2));
		syncSelection();
		syncCursor();
		render();
	}

	function syncRevolvePreviewColor(): void {
		const operation = revolveGizmo.getState()?.operation ?? revolvePreviewOperation;
		revolvePreviewOperation = operation;
		const isBooleanHighlight = operation === 'cut' || operation === 'intersect';
		const color = heldPreviews.has('revolve') && !isBooleanHighlight
			? VIEWPORT_STYLES.body.surface.color
			: operationColor(operation, VIEWPORT_STYLES.previews.revolve.color);
		revolvePreview.material.color.set(resolveColor(color, theme));
	}

	function setRevolveGizmo(state: RevolveGizmoState | undefined): void {
		revolveGizmo.setState(state);
		popupOrigins.revolve = popupOrigins.surfaceRevolve = revolveGizmo.center();
		syncRevolvePreviewColor();
		syncCursor();
		render();
	}

	function setChamferGizmo(state: ChamferGizmoState | undefined): void {
		chamferGizmo.setState(state);
		popupOrigins.chamfer = state?.frame.origin;
		syncCursor();
		render();
	}

	function setFilletGizmo(state: FilletGizmoState | undefined): void {
		filletGizmo.setState(state);
		popupOrigins.fillet = state?.frame.origin;
		syncCursor();
		render();
	}

	function setTabSlotGizmo(state: TabSlotGizmoState | undefined): void {
		tabSlotGizmo.setState(state);
		syncCursor();
		render();
	}

	function setFlangeGizmo(state: FlangeGizmoState | undefined): void {
		flangeGizmo.setState(state);
		popupOrigins.flange = popupOrigins.hem = popupOrigins.bend = state?.frame.center;
		syncCursor();
		render();
	}

	function setPullGizmo(state: PullGizmoState | undefined): void {
		pullGizmo.setState(state);
		popupOrigins.pull = state?.frame.origin;
		syncCursor();
		render();
	}

	function setTransformGizmo(state: TransformGizmoState | undefined): void {
		transformGizmo.setState(state);
		popupOrigins.move = state?.origin;
		syncCursor();
		render();
	}

	function setMoveBodyPreview(preview?: {
		bodies: readonly number[];
		pivot?: Point3;
		/** The whole motion, in place of pivot, translation, rotation and scale. */
		matrix?: Matrix4;
		translation?: Point3;
		rotation?: Point3;
		scale?: Point3;
		createCopy?: boolean;
	}): void {
		if (moveBodyPreview) {
			for (const clone of moveBodyPreview.clones) scene.remove(clone.surface, clone.edges);
			moveBodyPreview = undefined;
		}
		if (preview && preview.bodies.length) {
			const [px, py, pz] = preview.pivot ?? [0, 0, 0];
			const [tx, ty, tz] = preview.translation ?? [0, 0, 0];
			const [rx, ry, rz] = preview.rotation ?? [0, 0, 0];
			const [sx, sy, sz] = preview.scale ?? [1, 1, 1];
			const createCopy = Boolean(preview.createCopy);
			const rad = Math.PI / 180;
			const matrix = preview.matrix?.clone() ?? new Matrix4()
				.makeTranslation(px + tx, py + ty, pz + tz)
				.multiply(new Matrix4().makeRotationFromEuler(new Euler(rx * rad, ry * rad, rz * rad, 'ZYX')))
				.multiply(new Matrix4().makeScale(sx, sy, sz))
				.multiply(new Matrix4().makeTranslation(-px, -py, -pz));
			const clones: { id: number; surface: Mesh; edges: LineSegments }[] = [];
			const clonesById = new Map<number, { id: number; surface: Mesh; edges: LineSegments }>();
			for (const id of preview.bodies) {
				const model = models.get(id);
				if (!model) continue;
				const surface = new Mesh(model.surface.geometry, drawnMaterial(id, selectedMaterial));
				surface.userData.body = id;
				surface.userData.movePreview = true;
				const edges = new LineSegments(model.edges.geometry, selectedBodyEdges);
				copyOpenEdges(edges, sheetMaterials);
				edges.renderOrder = VIEWPORT_STYLES.renderOrder.bodyEdges;
				surface.matrixAutoUpdate = edges.matrixAutoUpdate = false;
				surface.matrix.copy(matrix);
				edges.matrix.copy(matrix);
				surface.updateMatrixWorld(true);
				edges.updateMatrixWorld(true);
				scene.add(surface, edges);
				const entry = { id, surface, edges };
				clones.push(entry);
				clonesById.set(id, entry);
			}
			if (clones.length) {
				moveBodyPreviewVersion++;
				moveBodyPreview = { bodies: [...preview.bodies], createCopy, matrix, clones, clonesById };
			}
		}
		syncSelection();
		render();
	}

	function setMovePointOverlay(origin?: Point3, target?: Point3): void {
		movePointOverlay = { origin, target };
		popupOrigins.align = target;
		popupOrigins.scale = origin;
		render();
	}

	function setDraftState(gizmo: DraftGizmoState | undefined, faces: readonly BodyPick[], face: BodyPick | undefined, plane: SketchPlane | undefined): void {
		draftGizmo.setState(gizmo);
		popupOrigins.draft = gizmo?.frame.origin;
		faceToolFaces.draft = faces;
		draftNeutralFace = face;
		draftNeutralPlane = plane;
		if (plane) {
			const x = new Vector3(...plane.x_dir), y = new Vector3(...plane.y_dir);
			draftPlaneGroup.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(x, y, new Vector3().crossVectors(x, y)));
			draftPlaneGroup.position.set(...(gizmo?.frame.origin ?? plane.origin));
		}
		syncFaceHighlights();
		render();
	}

	function setMirrorState(face: BodyPick | undefined, plane: SketchPlane | undefined, faces: readonly BodyPick[] = []): void {
		mirrorFaces = faces;
		mirrorPlaneFace = face;
		mirrorPlaneFrame = plane;
		if (plane) {
			const x = new Vector3(...plane.x_dir), y = new Vector3(...plane.y_dir);
			draftPlaneGroup.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(x, y, new Vector3().crossVectors(x, y)));
			draftPlaneGroup.position.set(...plane.origin);
		}
		syncFaceHighlights();
		render();
	}

	function setSplitBodyState(face: BodyPick | undefined, plane: SketchPlane | undefined, curve?: readonly Point3[], targetBodies: readonly number[] = []): void {
		splitToolFace = face;
		splitToolPlane = plane;
		splitToolCurve = curve;
		splitTargetBodies = [...targetBodies];
		syncFaceHighlights();
		syncEdgeHighlights();
		render();
	}

	function setShellGizmos(states: Partial<Record<ShellSide, PullGizmoState>>): void {
		shellGizmos.inside.setState(states.inside);
		shellGizmos.outside.setState(states.outside);
		popupOrigins.shell = (states.inside ?? states.outside)?.frame.origin;
		syncCursor();
		render();
	}

	function setCoilGizmo(state: CoilGizmoState | undefined): void {
		coilGizmo.setState(state);
		syncCursor();
		render();
	}

	function setFaceToolSelection(mode: FaceTool, faces: readonly BodyPick[]): void {
		faceToolFaces[mode] = faces;
		syncFaceHighlights();
		render();
	}

	function threadMarkerGeometry(guides: readonly ThreadGuide[]): BufferGeometry {
		const coordinates: number[] = [];
		for (const guide of guides) {
			const axis = new Vector3(...guide.axis), radial = new Vector3(...guide.radial);
			const tangent = axis.clone().cross(radial), start = new Vector3(...guide.start);
			const point = new Vector3();
			const push = (z: number, angle: number) => {
				const wall = guide.crestRadius + z * guide.slope;
				const r = wall + (guide.internal ? -1 : 1) * Math.max(0.015, wall * 0.002);
				point.copy(start).addScaledVector(axis, z)
					.addScaledVector(radial, r * Math.cos(angle)).addScaledVector(tangent, r * Math.sin(angle));
				coordinates.push(point.x, point.y, point.z);
			};
			const mark = (z: number, segments: number, dashed = false) => {
				for (let i = 0; i < segments; i += dashed ? 2 : 1) {
					push(z, i / segments * 2 * Math.PI);
					push(z, (i + 1) / segments * 2 * Math.PI);
				}
			};
			mark(0, 48);
			mark(guide.length, 48);
			if (guide.gauge !== null && guide.gauge > 0 && guide.gauge < guide.length) mark(guide.gauge, 48, true);
		}
		return new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(coordinates), 3));
	}

	function setThreadGuides(guides: readonly LocatedThreadGuide[] = []): void {
		if (!guides.length && !threadPreviews.size) return;
		for (const preview of threadPreviews.values()) {
			scene.remove(preview);
			preview.geometry.dispose();
		}
		threadPreviews.clear();
		const byBody = new Map<number, ThreadGuide[]>();
		for (const { body, guide } of guides) {
			const group = byBody.get(body);
			if (group) group.push(guide);
			else byBody.set(body, [guide]);
		}
		for (const [body, group] of byBody) {
			const preview = new LineSegments(threadMarkerGeometry(group), edgeMaterial);
			threadPreviews.set(body, preview);
			scene.add(preview);
		}
		render();
	}

	function holdToolPreview(kind: ToolPreviewKind, options?: { hiddenTools?: readonly number[] }): void {
		if (kind === 'extrude') {
			extrudeGizmo.holdPreview();
			heldPreviews.add('extrude');
		} else if (kind === 'revolve') {
			revolveGizmo.holdPreview();
			heldPreviews.add('revolve');
			syncRevolvePreviewColor();
		} else if (kind === 'loft') {
			if (!loftPreview.geometry.hasAttribute('position')) return;
			heldPreviews.add('loft');
			syncLoftPreviewColor();
		} else if (kind === 'sweep') {
			if (!sweepPreview.geometry.hasAttribute('position')) return;
			heldPreviews.add('sweep');
			syncSweepPreviewColor();
		} else if (kind === 'primitive') {
			if (primitivePreview) heldPreviews.add('primitive');
		} else if (kind === 'fillet') {
			if (!filletPreviews.size) return;
			heldPreviews.add('fillet');
		} else if (kind === 'combine') {
			if (!combinePreview) return;
			heldPreviews.add('combine');
			heldCombineHiddenTools = options?.hiddenTools ?? [];
		} else if (kind === 'mirror') {
			if (!mirrorPreview) return;
			heldPreviews.add('mirror');
		} else if (kind === 'flatPattern') {
			if (!flatPreview) return;
			heldPreviews.add('flatPattern');
		} else if (kind === 'splitBody') {
			if (!splitBodyPreview) return;
			heldPreviews.add('splitBody');
		} else if (kind === 'pattern') {
			if (!patternPreview || patternPreview.kind === 'pending') return;
			heldPreviews.add('pattern');
		} else if (kind === 'faceTool') {
			if (!faceToolPreviews.size) return;
			heldPreviews.add('faceTool');
		} else if (kind === 'moveBody') {
			if (!moveBodyPreview) return;
			heldPreviews.add('moveBody');
			syncSelection();
		}
		render();
	}

	function setFaceToolPreview(
		mode?: FaceTool,
		bodies: readonly Pick<PullPreviewBody, 'id' | 'mesh' | 'faceMap'>[] = [],
		cosmeticGuides: readonly LocatedThreadGuide[] = [],
	): void {
		const hasPreview = bodies.length > 0 || cosmeticGuides.length > 0;
		if (!hasPreview && ((!faceToolPreviews.size && !cosmeticThreadPreviews.size) || (mode !== undefined && mode !== faceToolPreviewMode))) return;
		releaseFaceToolPreviews();
		faceToolPreviewMode = hasPreview ? mode : undefined;
		for (const { body, guide } of cosmeticGuides) {
			const group = cosmeticThreadPreviews.get(body);
			if (group) group.push(guide);
			else cosmeticThreadPreviews.set(body, [...(models.get(body)?.threads ?? []), guide]);
		}
		for (const { id, mesh, faceMap } of bodies) {
			const base = makeSolidPreview(mesh, surfaceMaterialFor(id));
			if (cosmeticThreadPreviews.has(id)) base.surface.geometry.computeBoundingBox();
			const faceTriangles = new Map<number, number[]>();
			mesh.faces.forEach((face, triangle) => {
				const group = faceTriangles.get(face);
				if (group) group.push(triangle * 3);
				else faceTriangles.set(face, [triangle * 3]);
			});
			const reverseFaceMap = new Map<number, number[]>();
			faceMap.forEach((origFace, previewFace) => {
				if (origFace === null) return;
				const list = reverseFaceMap.get(origFace);
				if (list) list.push(previewFace);
				else reverseFaceMap.set(origFace, [previewFace]);
			});
			faceToolPreviews.set(id, {
				...base,
				mesh,
				faceTriangles,
				faceBoundaries: new Map(),
				faceMap,
				reverseFaceMap,
			});
		}
		if (cosmeticThreadPreviews.size) syncSelection();
		syncFaceHighlights();
		render();
	}

	function syncGizmoSelectedPoints(): void {
		constructionGizmo.setSelectedPoints(isHoleMode() ? holePoints : (constructionSelection?.points ?? []));
	}

	function setHolePlacement(placement: HoleViewportPlacement | undefined): void {
		holeFace = placement?.face;
		holeEdges = placement?.edges ?? [];
		holePoints = placement?.points ?? [];
		holeDirection = placement?.direction;
		holeDimensions = placement?.dimensions ?? [];
		holeMultiple = placement?.multiple ?? false;
		faceToolFaces.hole = holeFace ? [holeFace] : [];
		if (!isHoleMode()) {
			holeHover = holeSnapFace = undefined;
			holeHoverMarkers = [];
		} else constructionGizmo.setMarkers(holeHoverMarkers, holeHover);
		syncGizmoSelectedPoints();
		syncEdgeHighlights();
		syncFaceHighlights();
		render();
		scheduleHover();
	}

	/** Whether an edge is picked before a sketch curve that lies on it. Alt picks the other one. */
	function setPathEdgesFirst(first: boolean): void {
		if (pathEdgesFirst === first) return;
		pathEdgesFirst = first;
		scheduleHover();
	}

	/** Whether the path being picked may go along splines of the construction. */
	function setPathSplines(allowed: boolean): void {
		if (pathSplines === allowed) return;
		pathSplines = allowed;
		scheduleHover();
	}

	function setAxisPickSource(source: AxisPickSource): void {
		axisSource = source;
		scheduleHover();
	}

	function setRevolveSelection(profiles: readonly ProfilePick[], faces: readonly BodyPick[], axis?: readonly [Point3, Point3], plane?: SketchPlane): void {
		revolveProfiles = profiles;
		revolveFaces = faces;
		revolvePlane = plane;
		selectedAxis = axis;
		syncSelection();
		render();
	}

	function makeSolidPreview(mesh: ModelMesh, fill = material, line = edgeMaterial) {
		const geometry = new BufferGeometry();
		geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
		geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
		geometry.setIndex(new BufferAttribute(mesh.indices, 1));
		const surface = new Mesh(geometry, fill);
		const edges = new LineSegments(new EdgesGeometry(geometry, VIEWPORT_STYLES.body.edges.thresholdAngle), line);
		edges.renderOrder = VIEWPORT_STYLES.renderOrder.bodyEdges;
		scene.add(surface, edges);
		return { surface, edges };
	}

	function releaseSolidPreview({ surface, edges }: { surface: Mesh; edges: LineSegments }): void {
		scene.remove(surface, edges);
		surface.geometry.dispose();
		edges.geometry.dispose();
	}

	function syncPrimitivePreviewColor(): void {
		const color = resolveColor(operationColor(primitivePreviewOperation, VIEWPORT_STYLES.previews.sweep.color), theme);
		primitivePreviewMaterial.color.set(color);
		primitivePreviewEdgeMaterial.color.set(color);
	}

	function setPrimitivePreview(mesh?: ModelMesh, operation: Operation = 'new'): void {
		if (!mesh && !primitivePreview) return;
		if (primitivePreview) releaseSolidPreview(primitivePreview);
		primitivePreviewOperation = operation;
		const translucent = operation === 'cut' || operation === 'intersect';
		syncPrimitivePreviewColor();
		primitivePreviewMaterial.transparent = translucent;
		primitivePreviewMaterial.opacity = translucent ? 0.35 : 1;
		primitivePreviewMaterial.depthTest = primitivePreviewMaterial.depthWrite = !translucent;
		primitivePreviewEdgeMaterial.depthTest = primitivePreviewEdgeMaterial.depthWrite = !translucent;
		primitivePreview = mesh ? makeSolidPreview(mesh, primitivePreviewMaterial, primitivePreviewEdgeMaterial) : undefined;
		if (primitivePreview) {
			primitivePreview.surface.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
			primitivePreview.edges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
		}
		render();
	}

	function setCombinePreview(target?: number, meshes: readonly ModelMesh[] = []): void {
		if (!combinePreview && target === undefined) return;
		combinePreview?.meshes.forEach(releaseSolidPreview);
		combinePreview = target !== undefined && meshes.length ? { target, meshes: meshes.map(mesh => makeSolidPreview(mesh)) } : undefined;
		render();
	}

	function setMirrorPreview(bodies: readonly MirrorPreviewBody[] = [], hiddenBodies: readonly number[] = []): void {
		if (!mirrorPreview && !bodies.length) return;
		mirrorPreview?.meshes.forEach(releaseSolidPreview);
		mirrorPreview = bodies.length ? {
			hiddenBodies: [...hiddenBodies],
			meshes: bodies.map(({ mesh, openEdges }) => {
				if (!openEdges?.length) return makeSolidPreview(mesh);
				const preview = makeSolidPreview(mesh, sheetMaterials.of(material));
				addOpenEdges(preview.edges, { mesh, openEdges }, sheetMaterials);
				return preview;
			}),
		} : undefined;
		render();
	}

	/** Draws the pieces that Trim removes and the cells that Boundary Fill fills as such, and marks the one under the pointer. */
	function syncPieces(): void {
		for (const { id, surface } of splitBodyPreview?.meshes ?? []) {
			const over = id === hoveredPiece;
			if (filledCells) {
				surface.material = filledCells.has(id) ? over ? hoveredFilledCellMaterial : filledCellMaterial
					: over ? hoveredCellMaterial : cellMaterial;
				continue;
			}
			surface.userData.kept ??= surface.material;
			surface.material = trimmedPieces.has(id) ? trimmedPieceMaterials[over ? 1 : 0]
				: over ? sheetMaterials.of(selectedMaterial) : surface.userData.kept as MeshPhysicalMaterial;
		}
	}

	function setTrimmedPieces(ids: readonly number[]): void {
		trimmedPieces = new Set(ids);
		syncPieces();
		render();
	}

	function syncCellColors(): void {
		for (const material of [cellMaterial, hoveredCellMaterial]) material.color.set(resolveColor(VIEWPORT_STYLES.operations.default, theme));
		const color = resolveColor(operationColor(fillOperation, VIEWPORT_STYLES.operations.join), theme);
		for (const material of [filledCellMaterial, hoveredFilledCellMaterial]) material.color.set(color);
	}

	/** Shows the bodies of the preview as the cells of a Boundary Fill, those in `ids` filled. */
	function setFilledCells(ids: readonly number[], operation: Operation): void {
		filledCells = new Set(ids);
		fillOperation = operation;
		syncCellColors();
		syncPieces();
		render();
	}

	/** The origin planes chosen in Boundary Fill, or undefined when it closes. */
	function setFillPlanes(axes?: readonly DatumAxis[]): void {
		fillPlanes = axes;
		syncOriginPlaneStyles();
		render();
	}

	/** Shows a sheet as it will lie flat: beside the model with its bend lines, or where it is. */
	function setFlatPreview(mesh?: ModelMesh, flat?: FlatPattern): void {
		if (!flatPreview && !mesh) return;
		if (flatPreview) releaseSolidPreview(flatPreview);
		flatPreview = markedBend = undefined;
		if (mesh) {
			flatPreview = { ...(flat ? makeSolidPreview(mesh, bodyMaterials.get(flat.source)?.material) : makeSolidPreview(mesh, unfoldPreviewMaterial, unfoldPreviewEdgeMaterial)), flat };
			if (flat) bendLines.add(flatPreview.edges, flat);
		}
		render();
	}

	/** Shows a sheet with the parts laid out on it, or nothing. */
	function setNestPreview(plane?: SketchPlane, size: readonly [number, number] = [0, 0], patterns: readonly DrawnPattern[] = []): void {
		if (plane) nestLines.show(plane, size, patterns);
		else if (!nestLines.group.children.length) return;
		else nestLines.clear();
		render();
	}

	/** Marks a bend of the flat pattern shown as a preview, or none. */
	function markBend(index?: number): void {
		if (!flatPreview?.flat || (index === undefined && !markedBend)) return;
		markedBend?.removeFromParent();
		const bend = index === undefined ? undefined : flatPreview.flat.bends[index];
		markedBend = bend && bendLines.mark(flatPreview.edges, flatPreview.flat, bend);
		render();
	}

	function setSplitBodyPreview(bodies: readonly SplitBodyPreviewBody[] = [], hiddenBodies: readonly number[] = []): void {
		if (!splitBodyPreview && !bodies.length) return;
		splitBodyPreview?.meshes.forEach(releaseFilletPreview);
		trimmedPieces = new Set();
		filledCells = undefined;
		hoveredPiece = undefined;
		splitBodyPreview = bodies.length
			? {
				hiddenBodies: [...hiddenBodies],
				meshes: bodies.map(({ id, sourceBody, mesh, seamEdges, kind, openEdges = [] }) => {
					const fill = bodyMaterials.get(sourceBody)?.material ?? material;
					const base = { id, ...makeSolidPreview(mesh, kind === 'surface' ? sheetMaterials.of(fill) : fill, edgeMaterial) };
					if (kind === 'surface') addOpenEdges(base.edges, { mesh, openEdges }, sheetMaterials);
					const positions: number[] = [];
					for (const index of seamEdges) {
						if (index >= 0 && index + 1 < mesh.edgeOffsets.length) appendEdge(positions, mesh, index);
					}
					if (!positions.length) return base;
					const geometry = new LineSegmentsGeometry();
					geometry.setPositions(positions);
					const featureEdges = new LineSegments2(geometry, splitSeamEdgeMaterial);
					featureEdges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
					scene.add(featureEdges);
					return { ...base, featureEdges };
				}),
			}
			: undefined;
		render();
	}

	function setPatternGizmos(arrow1?: TransformGizmoState, arrow2?: TransformGizmoState, anchor?: Point3): void {
		popupOrigins.pattern = anchor;
		patternSpacing1Gizmo.setState(arrow1);
		patternSpacing2Gizmo.setState(arrow2);
		syncCursor();
		render();
	}

	function setCircularPatternGizmo(state?: CircularPatternGizmoState): void {
		circularPatternGizmo.setState(state);
		// Full circles have a quantity editor but no angle handle.
		popupOrigins.circularPattern = circularPatternGizmo.center() ?? state?.anchor;
		syncCursor();
		render();
	}

	function setPathPatternGizmo(state?: PathPatternGizmoState, anchor = state?.anchor): void {
		popupOrigins.pathPattern = anchor;
		pathPatternGizmo.setState(state);
		syncCursor();
		render();
	}

	function setPathPickFilter(filter?: PathPickFilter): void {
		pathPickFilter = filter;
	}

	function setPatternAxisLine(points?: readonly [Point3, Point3]): void {
		selectedAxis = points;
		render();
	}

	function setPatternCheckboxes(items: readonly PatternCheckboxItem[]): void {
		patternGizmo.setItems(items);
	}

	function setPatternFaces(faces: readonly BodyPick[]): void {
		patternFaces = faces;
		syncFaceHighlights();
		render();
	}

	function setPatternAxes(axes: readonly GlobalAxis[], showOriginAxes = true): void {
		const sameAxes = axes.length === selectedOriginAxes.length && axes.every((axis, i) => axis === selectedOriginAxes[i]);
		if (sameAxes && patternOriginAxesVisible === showOriginAxes) return;
		selectedOriginAxes = axes;
		patternOriginAxesVisible = showOriginAxes;
		syncOriginAxesVisibility();
		syncOriginAxisStyles();
		syncCursor();
		render();
	}

	function syncPatternPendingColor(): void {
		const color = resolveColor(operationColor(patternPendingOperation, patternPendingStyle.color), theme);
		patternPendingMaterial.color.set(color);
	}

	function releasePatternPreview(): void {
		if (!patternPreview) return;
		if (patternPreview.kind === 'clones') {
			for (const clone of patternPreview.clones) scene.remove(clone.surface, clone.edges);
		} else if (patternPreview.kind === 'pending') {
			patternPreview.ghosts.dispose();
		} else {
			patternPreview.meshes.forEach(releaseSolidPreview);
		}
		patternPreview = undefined;
	}

	function showPendingPattern(request: PatternGhostRequest): void {
		patternPendingOperation = request.operation;
		syncPatternPendingColor();
		const ghosts = new PatternGhosts(scene, request, id => models.get(id), patternPendingMaterial);
		patternPreview = { kind: 'pending', request, ghosts };
	}

	function showClonePattern(request: { kind: 'clones'; bodies: readonly number[]; offsets?: readonly Point3[]; matrices?: readonly Matrix4[] }): void {
		const count = request.matrices?.length ?? request.offsets?.length ?? 0;
		if (!request.bodies.length || !count) return;
		const clones: { id: number; surface: Mesh; edges: LineSegments }[] = [];
		for (const id of request.bodies) {
			const model = models.get(id);
			if (!model) continue;
			const material = drawnMaterial(id, surfaceMaterialFor(id));
			for (let i = 0; i < count; i++) {
				const surface = new Mesh(model.surface.geometry, material);
				const edges = new LineSegments(model.edges.geometry, edgeMaterial);
				copyOpenEdges(edges, sheetMaterials);
				if (request.matrices) {
					surface.matrixAutoUpdate = false;
					edges.matrixAutoUpdate = false;
					surface.matrix.copy(request.matrices[i]);
					edges.matrix.copy(request.matrices[i]);
					surface.matrixWorldNeedsUpdate = true;
					edges.matrixWorldNeedsUpdate = true;
				} else if (request.offsets) {
					surface.position.set(...request.offsets[i]);
					edges.position.set(...request.offsets[i]);
				}
				surface.castShadow = model.surface.castShadow;
				surface.receiveShadow = model.surface.receiveShadow;
				scene.add(surface, edges);
				clones.push({ id, surface, edges });
			}
		}
		if (clones.length) patternPreview = { kind: 'clones', request, clones };
	}

	function setPatternPreview(
		preview?:
			| { kind: 'clones'; bodies: readonly number[]; offsets?: readonly Point3[]; matrices?: readonly Matrix4[] }
			| PatternGhostRequest
			| { kind: 'meshes'; meshes: readonly ModelMesh[]; hiddenBodies?: readonly number[] },
	): void {
		if (!patternPreview && !preview) return;
		releasePatternPreview();
		if (preview?.kind === 'clones') {
			showClonePattern(preview);
		} else if (preview?.kind === 'pending') {
			showPendingPattern(preview);
		} else if (preview?.kind === 'meshes' && preview.meshes.length) {
			patternPreview = {
				kind: 'meshes',
				hiddenBodies: [...(preview.hiddenBodies ?? [])],
				meshes: preview.meshes.map(mesh => makeSolidPreview(mesh)),
			};
		}
		render();
	}

	function makeFilletPreview({ id, mesh, featureEdges: edgeIndices, openEdges }: EdgeToolPreviewBody) {
		const fill = surfaceMaterialFor(id);
		const base = makeSolidPreview(mesh, openEdges ? sheetMaterials.of(fill) : fill);
		if (openEdges) addOpenEdges(base.edges, { mesh, openEdges }, sheetMaterials);
		const positions: number[] = [];
		for (const index of edgeIndices) {
			if (index >= 0 && index + 1 < mesh.edgeOffsets.length) appendEdge(positions, mesh, index);
		}
		if (!positions.length) return base;
		const geometry = new LineSegmentsGeometry();
		geometry.setPositions(positions);
		const featureEdges = new LineSegments2(geometry, edgeToolPreviewEdgeMaterial);
		featureEdges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
		scene.add(featureEdges);
		return { ...base, featureEdges };
	}

	function releaseFilletPreview(preview: { surface: Mesh; edges: LineSegments; featureEdges?: LineSegments2 }): void {
		releaseSolidPreview(preview);
		if (preview.featureEdges) {
			scene.remove(preview.featureEdges);
			preview.featureEdges.geometry.dispose();
		}
	}

	function setFilletPreview(
		bodies: readonly EdgeToolPreviewBody[] = [],
		tangent: readonly { body: number; indices: number[] }[] = [],
	): void {
		if (!bodies.length && !filletPreviews.size && !filletAutomatic.length) return;
		filletAutomatic = tangent;
		for (const preview of filletPreviews.values()) releaseFilletPreview(preview);
		filletPreviews.clear();
		for (const body of bodies) filletPreviews.set(body.id, makeFilletPreview(body));
		syncEdgeHighlights();
		render();
	}

	function syncLoftPreviewColor(): void {
		const isBooleanHighlight = loftPreviewOperation === 'cut' || loftPreviewOperation === 'intersect';
		if (heldPreviews.has('loft') && !isBooleanHighlight) {
			loftPreview.material.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
			loftPreviewEdges.material.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
			loftPreviewEdges.material.opacity = VIEWPORT_STYLES.body.edges.opacity;
			return;
		}
		const color = operationColor(loftPreviewOperation, VIEWPORT_STYLES.previews.loft.color);
		const resolved = resolveColor(color, theme);
		loftPreview.material.color.set(resolved);
		loftPreviewEdges.material.color.set(resolved);
		loftPreviewEdges.material.opacity = VIEWPORT_STYLES.previews.loft.edgeOpacity;
	}

	function setCellGridPreview(
		profiles: readonly ProfilePick[], faces: readonly BodyPick[], preview: CellGridPreview | undefined, onCell?: (key: CellGridCellKey) => void,
	): void {
		const facesChanged = faces.length !== cellGridFaces.length || faces.some((face, i) => !samePick(face, cellGridFaces[i]));
		cellGridProfiles = profiles;
		cellGridFaces = faces;
		if (facesChanged) syncSelection();
		onCellGridCell = onCell;
		const outlines = preview?.outlines ?? [];
		cellGridCells = outlines.map((outline, i) => ({ outline, key: preview!.outlineCells[i] }));
		const color = resolveColor(operationColor('cut', VIEWPORT_STYLES.previews.extrude.color), theme);
		const fill = (lines: LineSegments<BufferGeometry, LineBasicMaterial>, suppressed: boolean) => {
			lines.material.color.set(suppressed ? resolveColor(VIEWPORT_STYLES.previews.cellGridSuppressed, theme) : color);
			lines.geometry.dispose();
			lines.geometry = new BufferGeometry();
			const chosen = outlines.filter((_, i) => Boolean(preview?.outlineSuppressed[i]) === suppressed);
			const count = chosen.reduce((sum, outline) => sum + outline.length, 0);
			if (!count) return;
			const positions = new Float32Array(count * 6);
			let offset = 0;
			for (const outline of chosen) {
				for (let i = 0; i < outline.length; i++) {
					positions.set(outline[i], offset);
					positions.set(outline[(i + 1) % outline.length], offset + 3);
					offset += 6;
				}
			}
			lines.geometry.setAttribute('position', new BufferAttribute(positions, 3));
		};
		fill(cellGridOutlines, false);
		fill(cellGridSuppressed, true);
		syncSelection();
		render();
	}

	function setEmbossPreview(profiles: readonly ProfilePick[], faces: readonly BodyPick[], preview?: EmbossPreview, facesOnly = false): void {
		embossProfiles = profiles;
		embossFaces = faces;
		embossFacesOnly = facesOnly;
		embossOutlines.geometry.dispose();
		embossWalls.geometry.dispose();
		embossOutlines.geometry = new BufferGeometry();
		embossWalls.geometry = new BufferGeometry();
		if (preview) {
			const lines: number[] = [], walls: number[] = [];
			preview.foot.forEach((foot, ring) => {
				const top = preview.top[ring];
				foot.forEach((a, i) => {
					const next = (i + 1) % foot.length;
					lines.push(...a, ...foot[next], ...top[i], ...top[next]);
					walls.push(...a, ...foot[next], ...top[next], ...a, ...top[next], ...top[i]);
				});
			});
			embossOutlines.geometry.setAttribute('position', new BufferAttribute(new Float32Array(lines), 3));
			embossWalls.geometry.setAttribute('position', new BufferAttribute(new Float32Array(walls), 3));
			// The face under them is in the selection's colour, which the raised walls' is close to.
			embossOutlines.material.color.set(resolveColor(VIEWPORT_STYLES.previews.edgeTool.edgeColor, theme));
			embossWalls.material.color.set(resolveColor(operationColor(preview.raised ? 'join' : 'cut', VIEWPORT_STYLES.previews.extrude.color), theme));
		}
		syncSelection();
		render();
	}

	/** The previewed cell under the pointer, by its outline on screen. */
	function pickCellGridCellAt(x: number, y: number): CellGridCellKey | undefined {
		const pointer = pointerNdc(x, y);
		if (!pointer || !cellGridCells.length) return;
		const projected = new Vector3();
		for (const { outline, key } of cellGridCells) {
			let inside = false;
			let previous = projected.set(...outline[outline.length - 1]).project(camera).clone();
			for (const point of outline) {
				const current = projected.set(...point).project(camera).clone();
				if ((current.y > pointer.y) !== (previous.y > pointer.y)
					&& pointer.x < (previous.x - current.x) * (pointer.y - current.y) / (previous.y - current.y) + current.x) inside = !inside;
				previous = current;
			}
			if (inside) return key;
		}
	}

	function setLoftSelection(profiles: readonly ProfilePick[], faces: readonly BodyPick[], curves: readonly (readonly Point3[])[] = [], edges: readonly EdgePick[] = []): void {
		loftProfiles = profiles;
		loftFaces = faces;
		loftRailCurves = curves;
		loftRailEdges = edges;
		syncSelection();
		syncEdgeHighlights();
		render();
	}

	function setLoftPreview(mesh: ModelMesh | undefined, operation: Operation = 'new'): void {
		loftPreviewOperation = operation;
		syncLoftPreviewColor();
		loftPreview.geometry.dispose();
		loftPreview.geometry = new BufferGeometry();
		loftPreviewEdges.geometry.dispose();
		loftPreviewEdges.geometry = new BufferGeometry();
		if (mesh) {
			loftPreview.geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			loftPreview.geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
			loftPreview.geometry.setIndex(new BufferAttribute(mesh.indices, 1));
			const segments: number[] = [];
			const { edgeOffsets, edgePoints } = mesh;
			for (let edge = 0; edge + 1 < edgeOffsets.length; edge++) {
				for (let i = edgeOffsets[edge]; i + 1 < edgeOffsets[edge + 1]; i++) {
					const a = i * 3, b = (i + 1) * 3;
					segments.push(
						edgePoints[a], edgePoints[a + 1], edgePoints[a + 2],
						edgePoints[b], edgePoints[b + 1], edgePoints[b + 2],
					);
				}
			}
			if (segments.length) {
				loftPreviewEdges.geometry.setAttribute('position', new BufferAttribute(new Float32Array(segments), 3));
			}
		}
		render();
	}

	function syncSweepPreviewColor(): void {
		const isBooleanHighlight = sweepPreviewOperation === 'cut' || sweepPreviewOperation === 'intersect';
		if (heldPreviews.has('sweep') && !isBooleanHighlight) {
			sweepPreview.material.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
			sweepPreviewEdges.material.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
			sweepPreviewEdges.material.opacity = VIEWPORT_STYLES.body.edges.opacity;
			return;
		}
		const color = operationColor(sweepPreviewOperation, VIEWPORT_STYLES.previews.sweep.color);
		const resolved = resolveColor(color, theme);
		sweepPreview.material.color.set(resolved);
		sweepPreviewEdges.material.color.set(resolved);
		sweepPreviewEdges.material.opacity = VIEWPORT_STYLES.previews.sweep.edgeOpacity;
	}

	function setSweepSelection(
		profiles: readonly ProfilePick[],
		faces: readonly BodyPick[],
		curves: readonly (readonly Point3[])[],
		edges: readonly EdgePick[],
		edgeChain: readonly { body: number; indices: number[] }[],
	): void {
		sweepProfiles = profiles;
		sweepFaces = faces;
		sweepSketchCurves = curves;
		sweepEdges = edges;
		sweepEdgeChain = edgeChain;
		syncSelection();
		syncEdgeHighlights();
		render();
	}

	function setSweepPreview(mesh: ModelMesh | undefined, operation: Operation = 'new'): void {
		sweepPreviewOperation = operation;
		syncSweepPreviewColor();
		sweepPreview.geometry.dispose();
		sweepPreview.geometry = new BufferGeometry();
		sweepPreviewEdges.geometry.dispose();
		sweepPreviewEdges.geometry = new BufferGeometry();
		if (mesh) {
			sweepPreview.geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			sweepPreview.geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
			sweepPreview.geometry.setIndex(new BufferAttribute(mesh.indices, 1));
			const segments: number[] = [];
			const { edgeOffsets, edgePoints } = mesh;
			for (let edge = 0; edge + 1 < edgeOffsets.length; edge++) {
				for (let i = edgeOffsets[edge]; i + 1 < edgeOffsets[edge + 1]; i++) {
					const a = i * 3, b = (i + 1) * 3;
					segments.push(
						edgePoints[a], edgePoints[a + 1], edgePoints[a + 2],
						edgePoints[b], edgePoints[b + 1], edgePoints[b + 2],
					);
				}
			}
			if (segments.length) {
				sweepPreviewEdges.geometry.setAttribute('position', new BufferAttribute(new Float32Array(segments), 3));
			}
		}
		render();
	}

	function setRevolvePreview(mesh: ModelMesh | undefined, operation?: Operation): void {
		if (operation !== undefined) {
			revolvePreviewOperation = operation;
			syncRevolvePreviewColor();
		}
		revolvePreview.geometry.dispose();
		revolvePreview.geometry = new BufferGeometry();
		if (mesh) {
			revolvePreview.geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			revolvePreview.geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
			revolvePreview.geometry.setIndex(new BufferAttribute(mesh.indices, 1));
		}
		render();
	}

	function setOverlay(next: ViewportOverlay | undefined): void {
		if (overlay === next) return;
		if (overlay) {
			scene.remove(overlay.root);
			originPlanes.visible = false;
			hoveredPlane = undefined;
		}
		overlay = next;
		if (overlay) {
			clearHover();
			pointerStart = undefined;
			scene.add(overlay.root);
			overlay.setTheme?.(theme);
		}
		syncCursor();
		ensureCameraClipRange();
		render();
	}

	/** What an overlay needs to draw, pick and place gizmos in this viewport. */
	function overlayContext() {
		return {
			host, canvas: renderer.domElement, gizmoScene, controls, getCamera, render, pointerNdc, theme: () => theme, textures: triplanarTextures,
			fitImmediately(bounds: Box3) {
				cancelCameraAnimation();
				const fit = fitCamera(camera, controls.target, viewportAspect(), boxPositions(bounds), bounds);
				if (!fit) return;
				controls.target.copy(fit.target);
				framingPlaneZ = fit.planeZ;
				controls.update();
			},
			pickOriginPlaneAt,
			hoverOriginPlane(axis: DatumAxis | undefined) {
				if (hoveredPlane === axis) return;
				hoveredPlane = axis;
				syncOriginPlaneStyles();
				render();
			},
		};
	}

	function setTheme(value: Theme): void {
		theme = value;
		overlay?.setTheme?.(value);
		applyViewportCssStyles(host, theme);
		material.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
		edgeMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
		sheetMaterials.setTheme(theme);
		bendLines.setTheme(theme);
		nestLines.setTheme(theme);
		unfoldPreviewMaterial.color.set(resolveColor(VIEWPORT_STYLES.previews.unfold.color, theme));
		unfoldPreviewEdgeMaterial.color.copy(unfoldPreviewMaterial.color);
		references.setTheme(theme);
		selectedMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.highlight.color, theme));
		selectedMaterial.emissive.copy(selectedMaterial.color);
		selectedMaterial.emissiveIntensity = VIEWPORT_STYLES.body.highlight.emissiveIntensity;
		selectedBodyEdges.color.copy(selectedMaterial.color);
		selectedBodyOutline.color.set(resolveColor(VIEWPORT_STYLES.body.highlight.outlineColor, theme));
		syncCombineColors();
		syncPatternPendingColor();
		const faceColor = resolveColor(VIEWPORT_STYLES.faces.color, theme);
		hoverOverlay.surface.material.color.set(faceColor);
		selectedOverlay.surface.material.color.set(faceColor);
		faceOutlineMaterial.color.set(resolveColor(VIEWPORT_STYLES.faces.outline.color, theme));
		const neutral = resolveColor(draftNeutralStyle.color, theme);
		const neutralOutline = resolveColor(draftNeutralStyle.outline, theme);
		draftNeutralOverlay.surface.material.color.set(neutral);
		draftNeutralOutline.color.set(neutralOutline);
		draftPlaneFill.material.color.set(neutral);
		draftPlaneOutline.material.color.set(neutralOutline);
		const edgeOutline = resolveColor(VIEWPORT_STYLES.edges.outline.color, theme);
		hoverEdgeLine.setColors(resolveColor(VIEWPORT_STYLES.edges.hover.color, theme), edgeOutline);
		selectedEdgeLine.setColors(resolveColor(VIEWPORT_STYLES.edges.selected.color, theme), edgeOutline);
		edgeToolPreviewEdgeMaterial.color.set(resolveColor(VIEWPORT_STYLES.previews.edgeTool.edgeColor, theme));
		splitSeamEdgeMaterial.color.set(resolveColor(VIEWPORT_STYLES.previews.splitSeam.color, theme));
		for (const piece of trimmedPieceMaterials) piece.color.set(resolveColor(VIEWPORT_STYLES.operations.cut, theme));
		syncCellColors();
		profileIdleMaterial.color.set(resolveColor(VIEWPORT_STYLES.profiles.idle.color, theme));
		profileHoverMaterial.color.set(resolveColor(VIEWPORT_STYLES.profiles.hover.color, theme));
		profileSelectedMaterial.color.set(resolveColor(VIEWPORT_STYLES.profiles.selected.color, theme));
		profileOutlineMaterial.color.set(resolveColor(VIEWPORT_STYLES.profiles.outline.color, theme));
		const halo = resolveColor(VIEWPORT_STYLES.originPlanes.label.haloColor, theme);
		for (const view of originPlaneViews) {
			const color = resolveColor(VIEWPORT_STYLES.originPlanes.colors[view.axis], theme);
			view.fillMaterial.color.set(color);
			view.outlineMaterial.color.set(color);
			view.labelMaterial.map?.dispose();
			view.labelMaterial.map = makePlaneLabelTexture(view.axis, color, halo);
			view.labelMaterial.needsUpdate = true;
		}
		for (const view of originAxisViews) {
			const color = resolveColor(VIEWPORT_STYLES.originAxes.colors[view.axis], theme);
			view.lineMaterial.color.set(color);
			view.labelMaterial.map?.dispose();
			view.labelMaterial.map = makePlaneLabelTexture(view.axis, color, halo);
			view.labelMaterial.needsUpdate = true;
		}
		syncOriginPlaneStyles();
		syncOriginAxisStyles();
		extrudeGizmo.setTheme(theme);
		revolveGizmo.setTheme(theme);
		for (const { gizmo } of arrowGizmos) gizmo.setTheme(theme);
		patternGizmo.setTheme(theme);
		syncRevolvePreviewColor();
		syncLoftPreviewColor();
		syncSweepPreviewColor();
		syncPrimitivePreviewColor();
		const sketchColor = resolveColor(VIEWPORT_STYLES.sketches.color, theme);
		const highlightedSketchColor = resolveColor(VIEWPORT_STYLES.sketches.highlightedColor, theme);
		const sketchPointStroke = resolveColor(VIEWPORT_STYLES.sketches.points.strokeColor, theme);
		for (const paint of [sketchLines, sketchConstruction]) paint.color.set(sketchColor);
		for (const paint of [highlightedLines, highlightedConstruction]) paint.color.set(highlightedSketchColor);
		setSketchPointTexture(sketchPoints, sketchColor, sketchPointStroke);
		setSketchPointTexture(highlightedPoints, highlightedSketchColor, sketchPointStroke);
		if (bodyMaterials.size) syncSelection();
		render();
	}

	function setConstruction(items: readonly ConstructionDisplay[], preview: ConstructionPreview | undefined, mode: ConstructionViewportPickMode | undefined,
		references: ConstructionSelection | undefined, excluded: ReadonlySet<number>, onPick: (input: ConstructionViewportInput) => void,
		onAngle: (index: number, angle: number) => void, placementPlane?: SketchPlane, spline?: SplineDrawing): void {
		const active = items.length > 0 || Boolean(preview || mode || references || spline);
		if (!active && !hasConstruction) return;
		hasConstruction = active;
		if (constructionMode !== mode) {
			pointerStart = undefined;
			constructionHover = undefined;
			if (!isHoleMode()) constructionGizmo.setMarkers([]);
		}
		constructionMode = mode;
		primitivePlane = placementPlane;
		excludedConstruction = excluded;
		onConstructionPick = onPick;
		const updateSelection = Boolean(references || constructionSelection);
		constructionSelection = references;
		constructionItems = items;
		syncGizmoSelectedPoints();
		constructionGizmo.setItems(items);
		constructionGizmo.setPreview(preview?.geometry, preview?.handle, onAngle);
		splineDrawing = spline;
		constructionGizmo.setSpline(spline);
		splineHandleGizmo.update(spline?.handle);
		constructionPath = preview?.path?.curve;
		syncPathSnaps(mode === 'path' ? constructionPath : undefined);
		originPlanes.visible = pickMode === 'sketch' || pickMode === 'draftPlane' || pickMode === 'mirrorPlane' || pickMode === 'splitTool' || pickMode === 'sectionPlane' || (pickMode === 'construction' && picksPlanes(mode));
		syncOriginAxesVisibility();
		if (updateSelection) {
			syncOriginPlaneStyles();
			syncOriginAxisStyles();
			syncSelection();
			syncEdgeHighlights();
		}
		render();
		scheduleHover();
	}

	/** Marks a point of the drawn spline, as when the pointer is over its row in the panel. */
	function markFitPoint(index: number | undefined): void {
		constructionGizmo.setHoveredFitPoint(index);
		render();
	}

	function setEdgeStarts(points: readonly Point3[]): void {
		if (!points.length && !edgeStarts.visible) return;
		edgeStarts.visible = points.length > 0;
		edgeStarts.geometry.dispose();
		edgeStarts.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points.flat(), 3));
		render();
	}

	function syncPathSnaps(path: Path | undefined): void {
		pathSnaps.visible = Boolean(path);
		if (!path) return;
		pathSnaps.geometry.dispose();
		pathSnaps.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(path.snaps().flatMap(snap => snap.point), 3));
	}

	function bodySamples(body: number, face: number, model: NonNullable<ReturnType<typeof models.get>>, hole = false) {
		const cache = hole ? model.holeSnapPoints : model.snapPoints;
		let samples = cache.get(face);
		if (!samples) {
			const key = model.faceKeys[face];
			const axis = model.faceAxes[face];
			const center = model.roundCenters[face];
			samples = bodySnapPoints(model.mesh, model.faceTriangles.get(face) ?? [], model.edgeFaces[face] ?? [], model.arcCenters,
				key ? { body, face: key, edges: model.edgeKeys, axis, center } : undefined,
				hole ? reference => isHoleCenter(reference) && (reference.kind !== 'faceCenter' || Boolean(axis?.planar)) : undefined);
			cache.set(face, samples);
		}
		return activeClipPlanes.length
			? samples.filter(sample => !isPointClipped(tempClipPoint.set(...sample.point)))
			: samples;
	}

	function resolveSnapPoint(reference: SnapPointReference) {
		if (reference.kind === 'sketchPoint') {
			const view = sketches.get(reference.id);
			return view && resolveSketchPoint(view.data, reference);
		}
		const model = models.get(reference.body);
		if (!model) return;
		const faces = faceIndices(model, reference.face);
		if (faces.length === 1) return resolveBodyPoint(reference, model.mesh, model.faceTriangles.get(faces[0]) ?? [],
			{ edges: model.edgeKeys, arcCenters: model.arcCenters, axis: model.faceAxes[faces[0]], center: model.roundCenters[faces[0]] });
	}

	function faceCenter({ body, face }: BodyPick): Point3 | undefined {
		const model = models.get(body);
		if (!model || face === undefined) return;
		if (!model.faceCenters.has(face)) {
			const { positions, indices } = model.mesh;
			const vertex = (i: number) => new Vector3().fromArray(positions, indices[i] * 3);
			const triangles = function* () {
				for (const index of model.faceTriangles.get(face) ?? []) {
					yield new Triangle(vertex(index), vertex(index + 1), vertex(index + 2));
				}
			};
			model.faceCenters.set(face, triangleCenter(triangles())?.toArray());
		}
		return model.faceCenters.get(face);
	}

	/** Where Align's sources find shown geometry: a body snap's frame and a sketch's plane. */
	function alignSources(): Pick<AlignFrameSources, 'body' | 'sketchPoint'> {
		return {
			body: reference => {
				const body = snapBodies.find(entry => entry.id === reference.body);
				return body?.mesh ? referenceFrame(body as MeshBody, reference) : undefined;
			},
			sketchPoint: ({ id, sample }) => {
				const view = sketches.get(id);
				const point = view?.snapPoints.find(entry => entry.reference?.kind === 'sketchPoint' && entry.reference.sample === sample)?.point;
				return view && point && { point: [...point], plane: view.data.plane };
			},
		};
	}

	function sketchCenter(id: number, region?: number): Point3 | undefined {
		const sketch = sketches.get(id);
		if (!sketch) return;
		if (region !== undefined) return sketch.profiles.find(profile => profile.index === region)?.center;
		const center = new Vector3();
		let area = 0;
		for (const profile of sketch.profiles) {
			const weight = sketch.data.regions?.find(region => region.index === profile.index)?.area ?? 0;
			if (profile.center) {
				center.addScaledVector(new Vector3(...profile.center), weight);
				area += weight;
			}
		}
		if (area > 0) return center.divideScalar(area).toArray();
		const bounds = new Box3();
		for (const { geometry } of [sketch.lines, sketch.construction, sketch.points]) {
			if (geometry.boundingBox) bounds.union(geometry.boundingBox);
		}
		if (!bounds.isEmpty()) return bounds.getCenter(center).toArray();
	}

	function bodyCenter(id: number): Point3 | undefined {
		const model = models.get(id);
		const box = model?.surface.geometry.boundingBox;
		if (!box || box.isEmpty()) return;
		return box.getCenter(new Vector3()).toArray();
	}

	/** A body's mesh positions, x, y and z of each vertex. */
	function bodyPositions(id: number): ArrayLike<number> | undefined {
		return models.get(id)?.surface.geometry.getAttribute('position')?.array;
	}

	/** Show the volumes Interference found. */
	function setOverlaps(next: readonly Overlap[]): void {
		overlaps.set(next);
		render();
	}

	/** Show the meshes that the part is drawn after. */
	function setReferences(items: readonly ReferenceItem[]): void {
		references.set(items);
		if (hoveredReference !== undefined && !references.item(hoveredReference)) hoveredReference = undefined;
		ensureCameraClipRange();
		render();
	}

	/** What the open tool takes from meshes, with the surfaces it already has. */
	function setReferencePick(filter: ReferencePickFilter | undefined, chosen: readonly Pick<ReferenceRegion, 'id' | 'region'>[] = []): void {
		if (filter !== referenceFilter) {
			referenceFilter = filter;
			if (setReferenceHover(undefined)) constructionGizmo.setMarkers([]);
			scheduleHover();
		}
		if (references.mark('selected', chosen)) render();
	}

	/** Show the look of bodies that Surface Analysis gives them, or their usual one. */
	function setAnalysis(next: AnalysisView | undefined): void {
		analysis.set(next);
		render();
	}

	/** Color bodies by their distance to meshes, or meshes by their distance to bodies. */
	function setComparison(next: ComparisonView | undefined): void {
		comparison.set(next);
		if (!next) showHoverHint(undefined);
		render();
	}

	/** The points along an edge of a body, as segments. */
	function edgeSegments(id: number, edge: number): number[] {
		const positions: number[] = [];
		const mesh = models.get(id)?.mesh;
		if (mesh && edge + 1 < mesh.edgeOffsets.length) appendEdge(positions, mesh, edge);
		return positions;
	}

	function setMeasure(state: MeasureState | undefined): void {
		if (!measureState && !state) return;
		if (state?.filter !== measureState?.filter) {
			hovered = undefined;
			hoveredEdge = undefined;
			measureHover = undefined;
			centerGuide = undefined;
		}
		measureState = state;
		measureFaces = [];
		measureEdges = [];
		for (const target of state?.targets ?? []) {
			if (target.kind === 'body') measureFaces.push({ body: target.body });
			else if (target.kind === 'face') {
				const model = models.get(target.body);
				const face = model ? faceIndex(model, target.face) : -1;
				if (face >= 0) measureFaces.push({ body: target.body, face });
			} else if (target.kind === 'edge') measureEdges.push(target);
		}
		syncSelection();
		syncEdgeHighlights();
		syncCursor();
		render();
		scheduleHover();
	}

	function bodyBottomCenter(id: number): Point3 | undefined {
		const model = models.get(id);
		const box = model?.surface.geometry.boundingBox;
		if (!box || box.isEmpty()) return;
		return [(box.min.x + box.max.x) * 0.5, (box.min.y + box.max.y) * 0.5, box.min.z];
	}

	function setBodyMaterials(next?: Readonly<Record<number, BodyMaterial>>): void {
		bodyMaterialSpecs = next ?? {};
		syncSelection();
		for (const [id, entry] of bodyMaterials) {
			if (!bodyMaterialSpecs[id] && !entry.threadNormals) {
				entry.material.dispose();
				bodyMaterials.delete(id);
			}
		}
		render();
	}

	function sameExternalHover(a: ExternalHoverTarget, b: ExternalHoverTarget): boolean {
		if (a === b) return true;
		if (!a || !b || a.kind !== b.kind) return false;
		if (a.kind === 'sketch' && b.kind === 'sketch') return a.id === b.id && Boolean(a.revealHidden) === Boolean(b.revealHidden);
		if (a.kind === 'construction' && b.kind === 'construction') return a.id === b.id && a.ghost?.id === b.ghost?.id;
		if (a.kind === 'feature' && b.kind === 'feature') {
			return a.bodies.length === b.bodies.length
				&& a.faces.length === b.faces.length
				&& a.bodies.every((id, index) => id === b.bodies[index])
				&& a.faces.every((pick, index) => samePick(pick, b.faces[index]));
		}
		return false;
	}

	function setExternalHover(target: ExternalHoverTarget): void {
		if (sameExternalHover(externalHover, target)) return;
		externalHover = target;
		constructionGizmo.setExternalHover(
			target?.kind === 'construction' ? target.id : undefined,
			target?.kind === 'construction' ? target.ghost : undefined,
		);
		syncVisibility();
		syncSelection();
		render();
	}

	return { openEdges, setOverlay, overlayContext, setMeasure, setOverlaps, setAnalysis, setComparison, setReferences, setReferencePick, setSketchSection, referenceBounds: references.bounds, edgeSegments, bodyPositions, measureConstructionPoint, setConstruction, markFitPoint, setExternalHover, setSections, visibleBodyBounds, resolveSnapPoint, faceCenter, bodyCenter, bodyBottomCenter, sketchCenter, edgeEndpoints, edgeCurve, edgeLine, edgeSmoothChain, clear, fit, homeView: navigationCube.homeView, isNavigationCubeVisible: () => navigationCubeVisible, setNavigationCubeVisible, captureCamera, look, captureImage, restoreCamera, resetCamera, getProjection: () => projection, setProjection, getAmbientOcclusion: () => gtao.isEnabled(), setAmbientOcclusion, setGridVisible, setSketchView, pickSketchReference, enterSketchTransition, leaveSketchTransition, update, updateSketches, setSelection, setCombineTools, setCombinePreview, setSplitBodyState, setSplitBodyPreview, setFlatPreview, setNestPreview, markBend, setTrimmedPieces, setFilledCells, setFillPlanes, setMirrorState, setMirrorPreview, setPatternGizmos, setCircularPatternGizmo, setPathPatternGizmo, setPathPickFilter, setPatternAxisLine, setPatternCheckboxes, setPatternFaces, setPatternAxes, setPatternPreview, setExtrudeGizmo, setRevolveGizmo, setChamferGizmo, setFlangeGizmo, setTabSlotGizmo, setFilletGizmo, setPullGizmo, setTransformGizmo, setMoveBodyPreview, setMovePointOverlay, setAlignState, showAlignHover, alignSources, setShellGizmos, setCoilGizmo, setDraftState, setHolePlacement, setCellGridPreview, setEmbossPreview, setThreadGuides, setFaceToolSelection, setFaceToolPreview, holdToolPreview, releaseHeldPreviews, setAxisPickSource, setPathEdgesFirst, setPathSplines, setRevolveSelection, setRevolvePreview, setLoftSelection, setLoftPreview, setSweepSelection, setSweepPreview, setPrimitivePreview, setFilletPreview, setEdgeSelection, setEdgeStarts, setVisibility, setBodyMaterials, setTheme };
}
