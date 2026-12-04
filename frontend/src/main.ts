import './style.css';
import { Euler, Matrix4, Vector3 } from 'three';
import { setupGridToggle } from '../../vendor/svg-sketcher/src/ui/gridToggle';
import { constructionDependents, constructionModes, constructionPickMode, planeFromNormal, planeNormal, resolveConstruction,
	type ConstructionDefinition, type ConstructionInput, type ConstructionItem, type ConstructionKind, type ConstructionMode } from './construction';
import { cycleTheme, getNextTheme, getTheme, initTheme, onThemeChange, setTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import { findTheme } from '../../vendor/svg-sketcher/src/theme/themes';
import { controlExpression, featureInputIds, resolveFeature } from './featureParameters';
import { parameterGraph, renameExpression, mapSketchExpressions, sketchParameterResults, type Expressions, type ProjectParameter } from './parameters';
import { ParametersDialog } from './parametersDialog';
import { createFeatureValueControls } from './featureValueControls';
import { ICONS } from '../../vendor/svg-sketcher/src/ui/icons';
import { mircadIcons } from './icons';
import type { Coordinates, EditorEvent, EditorRequest, NamedSide, PointLink, Profile, ProjectedEdge, ProjectionResolution, Region, SketchState, SketchViewport } from './sketchProtocol';
import type { BodyPick, BodySummary, ChamferCornerType, ChamferFrame, ChamferParameters, CombineOperation, CombineStep, DatumAxis, DatumPlane, DisplayRegion, DisplaySketch, DraftFrame, DraftNeutralPlane, DraftStep, EdgePick, FaceKey, FacePick, FaceProjection, FilletCornerType, FilletParameters, LoftProfileStep, LoftStep, ModelMesh, ModelRequest, ModelResult, ModelStep, MoveObject, MoveStep, MoveType,
	Operation, Point3, ProfilePlane, PullFrame, RemovePick, RemoveStep, RevolutionStep, RevolveAxis, RevolveOperation, ShellDirection, ShellPreviewBody, ShellSide, ShellStep, SketchPlane, SketchSupport, SweepOrientation, SweepPathStep, SweepStep, WorldCurveCandidate } from './modelProtocol';
import { bodyOwner, defaultBodyName, defaultShellThickness, expandSketchTangentChain, faceAxisSegment, hasMoveMotion, maxShellThickness, sameEdge, sameEdgePick, sameFacePick, sameRemovePick, sketchCurveWorldEndpoints, sketchCurves, sketchPoint, splitBodyOwner, validChamferParameters, validDraftAngle, validFilletParameters, validMoveVector, validPullDistance, validShellThickness } from './modelProtocol';
import { validExtrudeDistances, type ExtrudeDirection, type ExtrusionExtents, type ExtrusionStep } from './modelProtocol';
import { coplanarPlanes, profileCentroid2D, reprojectProfile, type ExtrudeSide } from './extrudeGizmo';
import { VIEWPORT_STYLES } from './styles';
import { bodyTextureInfo, clampIor, clampOpacity, clampTextureScale, clampUnit, DEFAULT_IOR, DEFAULT_SPECULAR_INTENSITY, DEFAULT_TEXTURE_SCALE, defaultBodyMaterial, isBodyTextureId, matchingMaterialPreset, materialPresetById, normalizeHexColor, sameBodyMaterial, type BodyMaterial, type BodyTextureId } from './materials';
import { bodyIdsBefore, emptyProject, profileSources, featureSketchIds, featureSupports, FeatureChain, hasSketchInputs, planDeletion, readProject, resolvedRegion, revolutionAngles, sketchAxis, type RegionRef } from './project';
import type { AxisRef, ChamferFeature, CombineFeature, DeletionPlan, DraftFeature, ExtentType, ProfileSourceRef, ExtrusionFeature, Feature, FilletFeature, LoftFeature, MoveFeature, Project, ProjectItem, PullFeature, RemoveFeature, RevolutionFeature, RevolveDirection, ShellFeature, SketchFeature, SweepFeature, SweepPathRef, UnionFeature } from './project';
import type { PipeFeature, PrimitiveFeature, ProjectFile, ProjectScene } from './project';
import { activeDimensions, coilSections, coilTypes, defaultDimension, dimensionId, dimensionKeys, primitiveDimensions,
	primitiveNames, validPipe, validShape, type CoilType, type PipeType, type PrimitiveDimension, type PrimitiveShape,
	type PrimitiveTool } from './primitives';
import { ProjectHistory, type HistoryDirection, type HistoryEntry } from './projectHistory';
import { ConfirmDialog } from './confirmDialog';
import { ContextMenu, type ContextMenuEntry } from './contextMenu';
import { createViewport, type AxisPick, type AxisPickSource, type CameraProjection, type ConstructionSelection, type ConstructionViewportInput, type SelectionMode, type ModelPickTarget, type ModelSelectionTarget, type PullGizmoState, type SketchPickTarget, type SketchRegionSelection, type SketchTransitionTarget, type SweepPathPick, type ToolPreviewKind, type TransformGizmoState, type ViewportPickMode } from './viewport';

function element<T extends HTMLElement>(id: string): T {
	return document.getElementById(id) as T;
}
const button = (id: string) => element<HTMLButtonElement>(id);
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);

const parametersButton = button('project-parameters');
parametersButton.innerHTML = ICONS.parameters;
const frame = element<HTMLIFrameElement>('sketch-frame');
const modelShell = element('model-shell');
const viewportHost = element('viewport');
const modelCanvas = viewportHost.parentElement!;
const depth = input('depth');
const taperAngle = input('taper-angle');
const extrudeDirection = select('extrude-direction');
const extrudeDistance2 = input('extrude-distance-2');
const extrudeTaper2 = input('extrude-taper-2');
const extrudeOffset = input('extrude-offset');
const extrudeProfilesStatus = element('extrude-profiles-status');
const extrudeClearProfiles = button('extrude-clear-profiles');
const operation = select('operation');
const extrusionTarget = select('extrusion-target');
const extrusionTargetRow = element('extrusion-target-row');
const extrudeOperationStatus = element('extrude-operation-status');
const extrude = button('extrude');
const revolveTool = button('revolve-tool');
const loftTool = button('loft-tool');
const loftSettings = element<HTMLFormElement>('loft-settings');
const loftButton = button('loft');
const loftProfilesStatus = element('loft-profiles-status');
const loftClearProfiles = button('loft-clear-profiles');
const loftProfileList = element<HTMLOListElement>('loft-profile-list');
const loftOperation = select('loft-operation');
const loftTarget = select('loft-target');
const loftTargetRow = element('loft-target-row');
const sweepTool = button('sweep-tool');
const sweepSettings = element<HTMLFormElement>('sweep-settings');
const sweepButton = button('sweep');
const sweepProfilesBtn = button('sweep-pick-profiles');
const sweepClearProfiles = button('sweep-clear-profiles');
const sweepPathBtn = button('sweep-pick-path');
const sweepClearPath = button('sweep-clear-path');
const sweepChain = input('sweep-chain');
const sweepOrientation = select('sweep-orientation');
const sweepTwist = input('sweep-twist');
const sweepEndScale = input('sweep-end-scale');
const sweepOperation = select('sweep-operation');
const sweepTarget = select('sweep-target');
const sweepTargetRow = element('sweep-target-row');
const primitiveSettings = element<HTMLFormElement>('primitive-settings');
const primitiveApply = button('primitive-apply');
const primitiveOperation = select('primitive-operation');
const primitiveTarget = select('primitive-target');
const primitiveCoilType = select('primitive-coil-type');
const primitivePipeType = select('primitive-pipe-type');
const primitiveSection = select('primitive-section');
const primitiveChain = input('primitive-chain');
const primitiveClockwise = input('primitive-clockwise');
const primitiveReverse = input('primitive-reverse');
const primitivePointX = input('primitive-point-x');
const primitivePointY = input('primitive-point-y');
const primitivePointZ = input('primitive-point-z');
const primitivePointOffset = input('primitive-point-offset');
const primitiveTools = (Object.keys(primitiveNames) as PrimitiveTool[]).map(kind => {
	const control = document.createElement('button');
	control.type = 'button';
	control.className = 'tool-btn';
	control.id = `${kind}-tool`;
	control.title = primitiveNames[kind];
	control.setAttribute('aria-label', primitiveNames[kind]);
	control.innerHTML = mircadIcons[kind];
	control.onclick = () => beginPrimitive(kind);
	element('primitive-tools').append(control);
	return { kind, control };
});
const dimensionFields = (Object.keys(primitiveDimensions) as PrimitiveDimension[]).map(key => {
	const [caption, unit] = primitiveDimensions[key];
	const row = document.createElement('div');
	row.className = 'inspector-param-row';
	const label = document.createElement('label');
	label.className = 'inspector-param-label';
	label.htmlFor = dimensionId(key);
	label.textContent = caption;
	const group = document.createElement('span');
	group.className = 'inspector-value-group mircad-unit-input';
	const field = document.createElement('input');
	field.className = 'mircad-field';
	field.type = 'number';
	field.step = 'any';
	field.id = dimensionId(key);
	group.append(field);
	if (unit) {
		const suffix = document.createElement('span');
		suffix.textContent = unit;
		group.append(suffix);
	}
	row.append(label, group);
	element('primitive-dimensions').append(row);
	return { key, row, field };
});
for (const [control, options] of [[primitiveCoilType, coilTypes], [primitiveSection, coilSections]] as const) {
	control.replaceChildren(...Object.entries(options).map(([value, label]) => new Option(label, value)));
}
const filletTool = button('fillet-tool');
const filletSettings = element<HTMLFormElement>('fillet-settings');
const filletRadiusType = select('fillet-radius-type');
const filletRadius = input('fillet-radius');
const filletChord = input('fillet-chord');
const filletStartRadius = input('fillet-start-radius');
const filletEndRadius = input('fillet-end-radius');
const filletOffset1 = input('fillet-offset-1');
const filletOffset2 = input('fillet-offset-2');
const filletCornerType = select('fillet-corner-type');
const filletTangentChain = input('fillet-tangent-chain');
const filletFlip = input('fillet-flip');
const filletParameterRows = Array.from(filletSettings.querySelectorAll<HTMLElement>('[data-fillet-radius-type]'));
const filletVariableOption = filletRadiusType.querySelector<HTMLOptionElement>('option[value="variable"]')!;
const fillet = button('fillet');
const filletEdgeStatus = element('fillet-edge-status');
const clearFilletEdge = button('fillet-clear-edge');
const chamferTool = button('chamfer-tool');
const chamferSettings = element<HTMLFormElement>('chamfer-settings');
const chamferType = select('chamfer-type');
const chamferDistance = input('chamfer-distance');
const chamferDistance1 = input('chamfer-distance-1');
const chamferDistance2 = input('chamfer-distance-2');
const chamferAngleDistance = input('chamfer-angle-distance');
const chamferAngle = input('chamfer-angle');
const chamferFlip = input('chamfer-flip');
const chamferCornerType = select('chamfer-corner-type');
const chamferTangentChain = input('chamfer-tangent-chain');
const chamferParameterRows = Array.from(chamferSettings.querySelectorAll<HTMLElement>('[data-chamfer-type]'));
const chamfer = button('chamfer');
const chamferEdgeStatus = element('chamfer-edge-status');
const clearChamferEdge = button('chamfer-clear-edge');
const draftTool = button('draft-tool');
const draftSettings = element<HTMLFormElement>('draft-settings');
const draftPickFaces = button('draft-pick-faces');
const draftPickPlane = button('draft-pick-plane');
const draftClearFaces = button('draft-clear-faces');
const draftClearPlane = button('draft-clear-plane');
const draftTangentChain = input('draft-tangent-chain');
const draftAngle = input('draft-angle');
const draftButton = button('draft');
const moveTool = button('move-tool');
const removeTool = button('remove-tool');
const removeSettings = element<HTMLFormElement>('remove-settings');
const removeSelection = element('remove-selection');
const removeClearSelection = button('remove-clear-selection');
const removeApply = button('remove-apply');
const removeCancel = button('remove-cancel');
const moveSettings = element<HTMLFormElement>('move-settings');
const moveObjectSelect = select('move-object');
const movePickSelection = button('move-pick-selection');
const moveClearSelection = button('move-clear-selection');
const moveTypeSelect = select('move-type');
const movePivotRow = element('move-pivot-row');
const movePickPivot = button('move-pick-pivot');
const moveResetPivot = button('move-reset-pivot');
const moveOriginRow = element('move-origin-row');
const movePickOrigin = button('move-pick-origin');
const moveClearOrigin = button('move-clear-origin');
const moveTargetRow = element('move-target-row');
const movePickTarget = button('move-pick-target');
const moveClearTarget = button('move-clear-target');
const moveDx = input('move-dx');
const moveDy = input('move-dy');
const moveDz = input('move-dz');
const movePx = input('move-px');
const movePy = input('move-py');
const movePz = input('move-pz');
const moveRx = input('move-rx');
const moveRy = input('move-ry');
const moveRz = input('move-rz');
const moveCopyRow = element('move-copy-row');
const moveCopy = input('move-copy');
const moveButton = button('move');
const shellTool = button('shell-tool');
const shellSettings = element<HTMLFormElement>('shell-settings');
const shellDirection = select('shell-direction');
const shellInside = input('shell-inside-thickness');
const shellOutside = input('shell-outside-thickness');
const shellInsideRow = element('shell-inside-row');
const shellOutsideRow = element('shell-outside-row');
const shellTangentChain = input('shell-tangent-chain');
const shellButton = button('shell');
const shellTargetStatus = element('shell-target-status');
const clearShellTarget = button('shell-clear-target');
const pullTool = button('pull-tool');
const pullSettings = element<HTMLFormElement>('pull-settings');
const pullDistance = input('pull-distance');
const pullButton = button('pull');
const pullFaceStatus = element('pull-face-status');
const clearPullFaces = button('pull-clear-faces');
const revolutionSettings = element<HTMLFormElement>('revolution');
const revolve = button('revolve');
const revolveProfiles = button('revolve-pick-profiles');
const revolveAxisPicker = button('revolve-pick-axis');
const revolveAxisSource = select('revolve-axis-source');
const revolveAxisSourceRow = element('revolve-axis-source-row');
const revolveClearProfiles = button('revolve-clear-profiles');
const revolveClearAxis = button('revolve-clear-axis');
const revolveExtent = select('revolve-extent');
const revolveDirection = select('revolve-direction');
const revolveAngle = input('revolve-angle');
const revolveAngle2 = input('revolve-angle-2');
const revolveOperation = select('revolve-operation');
const revolveTarget = select('revolve-target');
const newSketch = button('new');
const newDocument = button('new-document');
const save = button('save');
const exportStep = button('export');
const fileInput = input('file');
const documentNameLabel = element('document-name');
const status = element('status');
const buildTime = element<HTMLOutputElement>('build-time');
const projectionButton = button('projection');
const aoButton = button('ambient-occlusion');
const undo = button('undo');
const redo = button('redo');
const notice = element('view-notice');
const themeButton = button('theme');
const extrudeTool = button('extrude-tool');
const newSketchSettings = element('new-sketch-settings');
const sketchPlaneTitle = element('sketch-plane-title');
const extrusionSettings = element<HTMLFormElement>('extrusion');
const reattach = button('reattach');
const open = button('open');
const tree = element('tree');
const bodyTree = element('body-tree');
const bodyTreeSection = element('body-tree-section');
const sketchTree = element('sketch-tree');
const sketchTreeSection = element('sketch-tree-section');
const bodyVisibility = button('body-visibility');
const sketchVisibility = button('sketch-visibility');
const constructionVisibility = button('construction-visibility');
const unionSettings = element<HTMLFormElement>('union-settings');
const unionTarget = select('union-target');
const unionSource = select('union-source');
const unionButton = button('union');
const combineTool = button('combine-tool');
const combineSettings = element<HTMLFormElement>('combine-settings');
const combineTarget = button('combine-target');
const clearCombineTarget = button('combine-clear-target');
const combineTools = button('combine-tools');
const clearCombineTools = button('combine-clear-tools');
const combineOperation = select('combine-operation');
const combineOffset = input('combine-offset');
const combineOffsetRow = element('combine-offset-row');
const combineKeepTools = input('combine-keep-tools');
const combineButton = button('combine');
const cancelCombine = button('cancel-combine');
const combinePreviewStatus = element('combine-preview-status');
const modelSidebar = element('model-sidebar');
const sidebarTreePane = element('sidebar-tree-pane');
const sidebarSplitter = element('sidebar-splitter');
const bodyMaterialSettings = element('body-material-settings');
const bodyMaterialTitle = element('body-material-title');
const bodyMaterialPreset = select('body-material-preset');
const bodyMaterialTexture = select('body-material-texture');
const bodyMaterialScaleRow = element('body-material-scale-row');
const bodyMaterialScale = input('body-material-scale');
const bodyMaterialScaleValue = element<HTMLOutputElement>('body-material-scale-value');
const bodyMaterialColor = input('body-material-color');
const bodyMaterialColorValue = element<HTMLOutputElement>('body-material-color-value');
const bodyMaterialOpacity = input('body-material-opacity');
const bodyMaterialOpacityValue = element<HTMLOutputElement>('body-material-opacity-value');
const bodyMaterialMetalness = input('body-material-metalness');
const bodyMaterialMetalnessValue = element<HTMLOutputElement>('body-material-metalness-value');
const bodyMaterialRoughness = input('body-material-roughness');
const bodyMaterialRoughnessValue = element<HTMLOutputElement>('body-material-roughness-value');
const bodyMaterialSpecular = input('body-material-specular');
const bodyMaterialSpecularValue = element<HTMLOutputElement>('body-material-specular-value');
const bodyMaterialIor = input('body-material-ior');
const bodyMaterialIorValue = element<HTMLOutputElement>('body-material-ior-value');
const bodyMaterialReset = button('body-material-reset');
const timelineRollEnd = button('timeline-roll-end');
const confirmDialog = new ConfirmDialog(modelShell);
const treeContextMenu = new ContextMenu(modelShell);

const constructionKinds = { plane: 'Plane', axis: 'Axis', point: 'Point' } as const;
const constructionTools = Object.keys(constructionKinds) as ConstructionKind[];
const constructionToolButtons = constructionTools.map(kind => button(`${kind}-tool`));
const constructionModeIds = Object.keys(constructionModes) as ConstructionMode[];
const constructionModeButtons = element('construction-modes');
const constructionValues = element('construction-values');
const constructionSettings = element<HTMLFormElement>('construction-settings');
const constructionApply = button('construction-apply');
const constructionClear = button('construction-clear');
const constructionTree = element('construction-tree');
const constructionTreeSection = element('construction-tree-section');
let constructionDraft: (ConstructionDefinition & { id?: number }) | undefined;
let selectedConstructionId: number | undefined;
let constructionDragStart = 0;

for (const icon of Array.from(document.querySelectorAll<HTMLElement>('[data-icon]'))) {
	icon.innerHTML = mircadIcons[icon.dataset.icon as keyof typeof mircadIcons];
}

initTheme();

let view: ReturnType<typeof createViewport> | undefined;
try {
	view = createViewport(
		viewportHost,
		getTheme(),
		selectModelTarget,
		pickSketchTarget,
		pickProfileTarget,
		pickRevolveAxis,
		handleExtrudeTaper,
		distance => handleExtrudeDistance(2, distance),
		handleRevolveAngle,
		pickFilletEdge,
		handleChamferChange,
		handleFilletChange,
		pickSweepPath,
		handlePullChange,
		(target, mode) => {
			if (mode === 'pull') pickPullFace(target);
			else if (mode === 'shell') pickShellFace(target);
			else if (mode === 'moveFace') pickMoveFace(target);
			else pickDraftFace(target);
		},
		handleShellChange,
		handleDraftAngle,
		pickDraftNeutral,
		handleTransformChange,
		pickMoveBody,
		pickMovePoint,
		fitToView,
	);
} catch {
	notice.textContent = 'WebGL 2 is unavailable.';
	notice.hidden = false;
	projectionButton.disabled = true;
	aoButton.disabled = true;
}

const worker = new Worker(new URL('./modelWorker.ts', import.meta.url), { type: 'module' });
const workerSend = (message: ModelRequest) => worker.postMessage(message);
const editorSend = (message: EditorRequest) => frame.contentWindow?.postMessage(message, location.origin);
const gridToggle = setupGridToggle(button('grid-toggle'), visible => {
	view?.setGridVisible(visible);
	editorSend({ type: 'mircad:grid', visible });
});
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });
const untitledDocumentName = 'Untitled';

let project = emptyProject();
let documentName = untitledDocumentName;
let parameterValues = parameterGraph(project.parameters).values;
const parametersDialog = new ParametersDialog(applyProjectParameters);
const featureValueControls = createFeatureValueControls(
	Array.from(document.querySelectorAll<HTMLInputElement>('form input[type="number"]')), () => parameterValues,
);

function fieldNumber(field: HTMLInputElement): number {
	return featureValueControls.number(field);
}

function featureExpressions(feature: Feature): Expressions | undefined {
	const expressions = Object.fromEntries(featureInputIds(feature).flatMap(id => {
		const expression = controlExpression(input(id));
		return expression ? [[id, expression]] : [];
	}));
	return Object.keys(expressions).length ? expressions : undefined;
}

function saveFeatureExpressions(feature: Feature): void {
	const expressions = featureExpressions(feature);
	if (expressions) feature.expressions = expressions;
	else delete feature.expressions;
}

function restoreFeatureExpressions(feature: Feature | undefined): void {
	for (const [id, expression] of Object.entries(feature?.expressions ?? {})) input(id).value = expression;
}
const states = new Map<number, SketchState>();
let currentId: number | undefined;
let loadedId: number | undefined;
let loadedSnapshot: unknown;
let loadedParameterValues: ReadonlyMap<string, number> | undefined;
function loadEditorDocument(request: Extract<EditorRequest, { type: 'mircad:reset' | 'mircad:restore' | 'mircad:parameters' }>): void {
	loadedParameterValues = request.parameters;
	editorSend(request);
}
let editorSession = 0;
let editorReady = false;
let requestId = 0;
let saving = false;
type OpenSource =
	| { fileName: string; scene?: ProjectScene; restore?: never }
	| { fileName?: never; scene?: never; restore: { direction: HistoryDirection; entry: HistoryEntry; current: HistoryEntry } };
let opening: (OpenSource & {
	request: number;
	project: Project;
}) | undefined;
interface ParameterEdit {
	parameters: ProjectParameter[];
	values: Map<string, number>;
	renames: Map<string, string>;
}
type SolvedSketch = { id: number; state: SketchState };
let parameterSolve: { request: number; resolve: (sketches: SolvedSketch[]) => void; reject: (error: Error) => void } | undefined;
let revision = 0;
let solidRevision: number | undefined;
let buildStartedAt: number | undefined;
let lastRequest = '';
let buildSequence = 0;
let preparedSequence: number | undefined;
let builtSteps: ModelStep[] = [];
let splitBodiesByFeature = new Map<number, number[]>();
const projectionRequests = new Map<number, { resolve: (projection: FaceProjection) => void; reject: (error: Error) => void }>();
const bodyIdRequests = new Map<number, { resolve: (bodies: number[]) => void; reject: (error: Error) => void }>();
const projectedStateRequests = new Map<number, { resolve: (result: ProjectionResolution) => void; reject: (error: Error) => void }>();
const history = new ProjectHistory();
let sketchEdit: { id: number; before: HistoryEntry; changed: boolean } | undefined;
let sketchPlaneEdit: SketchFeature | undefined;
let sketchMode: 'model' | 'preparing' | 'sketch' = 'model';
let pendingSketchEntry: { session: number; sketchId: number; fitRequest?: number } | undefined;
let sketchView: SketchViewport | undefined;
let blockedFeatures = new Map<number, string>();
let kernelBlockedFillets: readonly number[] = [];
const missingFilletEdge = 'The fillet edge is missing or ambiguous. Select an edge again.';
const missingChamferEdge = 'The chamfer edge is missing or ambiguous. Select an edge again.';
const missingDraftFace = 'A draft face or neutral plane is missing or ambiguous. Select it again.';
const missingShellFace = 'The shell face is missing or ambiguous. Select a face again.';
const missingPullFace = 'The pull face is missing or ambiguous. Select a face again.';
const missingMoveFace = 'A move face is missing or ambiguous. Select it again.';
let tool: 'select' | 'primitive' | 'extrude' | 'revolve' | 'loft' | 'sweep' | 'fillet' | 'chamfer' | 'pull' | 'shell' | 'draft' | 'move' | 'remove' | 'combine' | 'sketch' | 'construct' = 'select';
let sceneSelection: readonly BodyPick[] = [];
const primaryScenePick = () => sceneSelection.at(-1);
let selectedRegions: SketchRegionSelection | undefined;
let selectedSketchLine: string | undefined;
let bodies: BodySummary[] = [];
const defaultPlane: DatumPlane = { axis: 'XY', offset: 0 };
// Default axes for saved datum planes and construction references.
const datumAxes: Record<DatumAxis, Omit<SketchPlane, 'origin'>> = {
	XY: { x_dir: [1, 0, 0], y_dir: [0, 1, 0] },
	XZ: { x_dir: [1, 0, 0], y_dir: [0, 0, -1] },
	YZ: { x_dir: [0, 1, 0], y_dir: [0, 0, 1] },
};
const xzUpAxes: Omit<SketchPlane, 'origin'> = { x_dir: datumAxes.XZ.x_dir, y_dir: [0, 0, 1] };

function datumFrame({ axis, offset, z_up }: DatumPlane): SketchPlane {
	const origin: SketchPlane['origin'] = axis === 'XY' ? [0, 0, offset]
		: axis === 'XZ' ? [0, offset, 0] : [offset, 0, 0];
	return { origin, ...(axis === 'XZ' && z_up ? xzUpAxes : datumAxes[axis]) };
}
let placements = new Map<number, { support: FaceKey; projection: FaceProjection }>();
const visibility = {
	bodies: { group: true, hidden: new Set<number>() },
	sketches: { group: true, hidden: new Set<number>() },
	construction: { group: true, hidden: new Set<number>() },
};
const sketchVisibilityOverrides = new Set<number>();
let appliedExtrusionSketches: Map<number, Set<number>> | undefined = new Map();
type VisibilityGroup = keyof typeof visibility;
const treeVisibilityGroups = { body: 'bodies', sketch: 'sketches', construction: 'construction', feature: undefined } as const;
let currentUnion: UnionFeature | undefined;
let combineDraft: {
	feature?: CombineFeature;
	target?: number;
	tools: number[];
	picking: 'target' | 'tools';
} | undefined;
let combinePreview: { key: string; request: number; step: CombineStep; ready?: boolean; failure?: string } | undefined;
let combinePreviewInFlight = false;

type ProfileSelectionItem =
	| { kind: 'profile'; sketchId: number; regionIndex: number; plane: SketchPlane; region: Region }
	| { kind: 'face'; face: FaceKey; bodyId: number; pick?: BodyPick; plane: SketchPlane; profile: Profile };

type SolidPrimitiveFeature = (PrimitiveFeature | PipeFeature) & Pick<Feature, 'expressions'>;
type PrimitiveModelStep = Extract<ModelStep, { kind: 'primitive' | 'pipe' }>;
type PrimitiveDraft = {
	kind: PrimitiveTool;
	feature?: SolidPrimitiveFeature;
	profile?: Pick<PrimitiveFeature, 'support' | 'plane'>;
	profileName?: string;
	faceFrame?: SketchPlane;
	frameSequence?: number;
	point?: { kind: 'reference'; position: Point3 } | { kind: 'plane' };
	pickingProfile: boolean;
	pickingPoint: boolean;
	path: SweepPathRef[];
	pending: boolean;
	error?: string;
	previewError?: string;
};
let primitiveDraft: PrimitiveDraft | undefined;
let primitivePreviewKey = '';
let primitivePreviewReady = false;
let primitivePreviewTimer: number | undefined;
let primitivePreviewInFlight = false;
let primitivePreviewWanted: Extract<ModelRequest, { type: 'primitive-preview' }> | undefined;
let pipeSelectionActive = false;
let pipeChainKey = '';
let pipeChainRequest = 0;
let pipeChain: { body: number; indices: number[] }[] = [];

let selectedFeatureId: number | undefined;
let extrudeFeatureId: number | undefined;
let revolveFeatureId: number | undefined;
let loftFeatureId: number | undefined;
let sweepFeatureId: number | undefined;
let filletFeature: FilletFeature | undefined;
let selectedEdges: EdgePick[] = [];
let filletEdges: EdgePick[] = [];
let filletBaseRevision: number | undefined;
let filletPreviewWanted: { request: number; key: string; feature: FilletFeature } | undefined;
let filletPreviewTimer: number | undefined;
let filletPreviewInFlight = false;
let filletPreviewReady: FilletFeature | undefined;
let filletTangentCount = 0;
let filletFrame: ChamferFrame | undefined;
let filletFrameKey = '';
let filletFrameRequest = 0;
let chamferFeature: ChamferFeature | undefined;
let chamferEdges: EdgePick[] = [];
let chamferPreviewWanted: { request: number; key: string; feature: ChamferFeature } | undefined;
let chamferPreviewTimer: number | undefined;
let chamferPreviewInFlight = false;
let chamferPreviewReady: ChamferFeature | undefined;
let chamferTangentCount = 0;
let chamferFrame: ChamferFrame | undefined;
let chamferFrameKey = '';
let chamferFrameRequest = 0;
let draftEdit: {
	feature?: DraftFeature;
	target?: number;
	faces: FaceKey[];
	neutral?: DraftNeutralPlane;
	pickingPlane: boolean;
} | undefined;
let draftSelectionKey = '';
let draftFrame: DraftFrame | undefined;
let draftTangentFaces: number[] | undefined;
let draftWanted: { request: number; key: string; step: DraftStep } | undefined;
let draftReady: DraftStep | undefined;
let draftPreviewInFlight = false;
let draftPreviewTimer: number | undefined;
type MovePickSlot = 'selection' | 'pivot' | 'origin' | 'target';
let moveEdit: {
	feature?: MoveFeature;
	object: MoveObject;
	bodies: number[];
	faces: FacePick[];
	moveType: MoveType;
	pivot: Point3;
	customPivot: boolean;
	originPoint?: Point3;
	targetPoint?: Point3;
	pickSlot: MovePickSlot;
} | undefined;
let movePreviewWanted: { request: number; key: string; step: MoveStep } | undefined;
let movePreviewReady: MoveStep | undefined;
let movePreviewInFlight = false;
let movePreviewTimer: number | undefined;
let removeEdit: { feature?: RemoveFeature; selection: RemovePick[]; applying: boolean } | undefined;
let shellFeature: ShellFeature | undefined;
let shellTarget: number | undefined;
let shellFaces: FaceKey[] = [];
let shellSelectionKey = '';
let shellWanted: { request: number; key: string; step: ShellStep } | undefined;
let shellReady: ShellStep | undefined;
let shellPreview: { step: ShellStep; preview: ShellPreviewBody } | undefined;
let shellPreviewInFlight = false;
let shellPreviewTimer: number | undefined;
let pullFeature: PullFeature | undefined;
let pullFaces: FacePick[] = [];
let pullPreviewWanted: { request: number; key: string; feature: PullFeature } | undefined;
let pullPreviewTimer: number | undefined;
let pullPreviewInFlight = false;
let pullPreviewReady: PullFeature | undefined;
let previewHold = false;
let pullFrame: PullFrame | undefined;
let pullFrameKey = '';
let pullFrameRequest = 0;
let revolveAxis: AxisRef | undefined;
let rolledBackFeatureId: number | undefined;
/**
 * Manual timeline rollback marker position:
 * - `undefined`: at the end of the timeline (all features active).
 * - `null`: rolled back before the first feature (0 active features).
 * - `number`: rolled back immediately after the feature with this ID.
 */
let timelineMarkerAfterId: number | null | undefined;
let activeRebuild: Promise<void> = Promise.resolve();
let pickingAxis = false;
let revolveOperationManual = false;
let previousRevolveDirection: RevolveDirection = 'one';
let previewKey = '';
let previewRequest = 0;
let previewTimer: number | undefined;
let previewInFlight = false;
let pendingPreview: { request: number; steps: ModelStep[]; step: RevolutionStep } | undefined;
let revolvePreviewReady = false;
let revolvePreviewFailed = false;
let loftOperationManual = false;
let loftPreviewRequest = 0;
let loftPreviewKey = '';
let loftPreviewTimer: number | undefined;
let loftPreviewInFlight = false;
let pendingLoftPreview: { request: number; steps: ModelStep[]; step: LoftStep } | undefined;
let loftPreviewReady = false;
let loftSelectionActive = false;
let loftPreviewMesh: ModelMesh | undefined;
let loftDragIndex: number | undefined;
let pickingSweepPath = false;
let sweepPath: SweepPathRef[] = [];
let sweepOperationManual = false;
let sweepPreviewRequest = 0;
let sweepPreviewKey = '';
let sweepPreviewTimer: number | undefined;
let sweepPreviewInFlight = false;
let pendingSweepPreview: { request: number; steps: ModelStep[]; step: SweepStep } | undefined;
let sweepPreviewReady = false;
let sweepPreviewMesh: ModelMesh | undefined;
let sweepSelectionActive = false;
let sweepEdgeChainRequest = 0;
let sweepEdgeChainKey = '';
let sweepEdgeChain: { body: number; indices: number[] }[] = [];
let profileSelection: ProfileSelectionItem[] = [];
let extrudeOperationManual = false;
let extrusionCheck: { key: string; request: number; step: ExtrusionStep; done: boolean; failed?: boolean } | undefined;
let extrusionCheckInFlight = false;
let extrusionCheckTimer: number | undefined;
let profileRequestSeq = 0;
const extrudeDragHint = 'Drag an arrow for distance or a semicircle handle for taper angle.';
const regionCache = new WeakMap<SketchState, DisplayRegion[]>();

const currentSketch = () => project.sketches.find(sketch => sketch.id === currentId);
const currentExtrusion = () => project.features.find((feature): feature is ExtrusionFeature =>
	feature.kind === 'extrusion' && feature.id === extrudeFeatureId);

const sketchFeatureIndex = (sketch: number | undefined) => sketch === undefined ? -1
	: project.features.findIndex(feature => hasSketchInputs(feature) && featureSketchIds(feature).has(sketch));
const featureIndexById = (id: number | undefined) => id === undefined ? -1 : project.features.findIndex(feature => feature.id === id);
const selectedBody = () => bodies.find(body => body.id === primaryScenePick()?.body);
const pickedFace = () => planarFaceKey(selectedBody(), primaryScenePick()?.face);

function planarFaceKey(body: BodySummary | undefined, face: number | undefined): FaceKey | undefined {
	if (!body || face === undefined) return;
	const axis = body.faceAxes[face];
	return body.faces[face]?.key ?? (axis?.planar ? axis.key : undefined);
}

const newId = () => Math.max(0, ...project.sketches.map(sketch => sketch.id), ...project.features.map(feature => feature.id), ...project.construction.map(item => item.id)) + 1;
const bodyName = (id: number) => project.bodyNames?.[id] ?? defaultBodyName(id);

function defaultFeatureName(feature: Feature, index: number): string {
	if (feature.kind === 'union') return `Union ${index + 1}`;
	if (feature.kind === 'combine') return `Combine ${index + 1}`;
	if (feature.kind === 'fillet') return `Fillet ${index + 1}`;
	if (feature.kind === 'chamfer') return `Chamfer ${index + 1}`;
	if (feature.kind === 'pull') return `Pull ${index + 1}`;
	if (feature.kind === 'shell') return `Shell ${index + 1}`;
	if (feature.kind === 'draft') return `Draft ${index + 1}`;
	if (feature.kind === 'move') return `${feature.createCopy ? 'Copy' : 'Move'} ${index + 1}`;
	if (feature.kind === 'remove') return `Remove ${index + 1}`;
	if (feature.kind === 'revolution') return `Revolve ${index + 1}`;
	if (feature.kind === 'loft') return `Loft ${index + 1}`;
	if (feature.kind === 'sweep') return `Sweep ${index + 1}`;
	if (feature.kind === 'primitive' || feature.kind === 'pipe') return `${primitiveNames[primitiveKind(feature)]} ${index + 1}`;
	const opLabel = feature.operation === 'join' ? 'Join'
		: feature.operation === 'cut' ? 'Cut'
		: feature.operation === 'intersect' ? 'Intersect'
		: 'Extrude';
	return `${opLabel} ${index + 1}`;
}

function featureName(feature: Feature, index = project.features.indexOf(feature)): string {
	return feature.name ?? defaultFeatureName(feature, index);
}

function sketchProjection(sketch: SketchFeature): FaceProjection | undefined {
	const placement = placements.get(sketch.id);
	return placement && sameFace(sketch.support, placement.support) ? placement.projection : undefined;
}

function sketchPlaneFrame(sketch: SketchFeature): SketchPlane | undefined {
	if (sketch.support) return sketchProjection(sketch)?.frame;
	const plane = sketch.plane ?? defaultPlane;
	return 'axis' in plane ? datumFrame(plane) : plane;
}

function displayRegions(state: SketchState): DisplayRegion[] {
	let cached = regionCache.get(state);
	if (!cached) {
		cached = state.projectionError ? [] : state.regions.map((region, index) => ({
			index, profile: region.profile, area: region.area, signature: region.signature,
		}));
		regionCache.set(state, cached);
	}
	return cached;
}

function sameFace(a: FaceKey | null, b: FaceKey): boolean {
	return a?.feature === b.feature && a.role === b.role;
}

function selectedSketch(): number | undefined {
	return tool === 'select' && !sceneSelection.length && !currentUnion ? currentId : undefined;
}

function updateSketchViewport(): void {
	if (!view) return;
	syncSketchView();
	const drawings = project.sketches.flatMap((sketch): DisplaySketch[] => {
		const state = states.get(sketch.id);
		const projection = sketchProjection(sketch);
		const plane = sketchPlaneFrame(sketch);
		return state && plane ? [{
			id: sketch.id, plane, drawing: state.drawing, projectionError: state.projectionError,
			regions: displayRegions(state), projection, constructionEdges: sketch.constructionEdges,
		}] : [];
	});
	view.updateSketches(drawings);
}

function syncViewportVisibility(): void {
	view?.setVisibility(visibility.bodies.group, visibility.sketches.group, visibility.bodies.hidden, visibility.sketches.hidden);
}

function syncViewportBodyMaterials(): void {
	view?.setBodyMaterials(project.bodyMaterials);
}

let materialEditBefore: HistoryEntry | undefined;

function selectedBodyIds(): number[] {
	const seen = new Set<number>();
	const ids: number[] = [];
	for (const pick of sceneSelection) {
		if (seen.has(pick.body) || !bodies.some(body => body.id === pick.body)) continue;
		seen.add(pick.body);
		ids.push(pick.body);
	}
	return ids;
}

function commitMaterialHistory(): void {
	if (!materialEditBefore) return;
	const before = materialEditBefore;
	materialEditBefore = undefined;
	if (JSON.stringify(before.project.bodyMaterials ?? null) !== JSON.stringify(project.bodyMaterials ?? null)) {
		history.record(before);
		updateHistoryButtons();
	}
}

function formatMaterialPercent(value: number): string {
	return `${Math.round(value * 100)}%`;
}

function formatMaterialScale(value: number): string {
	return `${value.toFixed(2).replace(/0$/, '')}×`;
}

function syncBodyMaterialPanel(): void {
	const ids = selectedBodyIds();
	const visible = tool === 'select' && !opening && !currentUnion && selectedConstructionId === undefined && ids.length > 0;
	bodyMaterialSettings.hidden = !visible;
	if (!visible) {
		commitMaterialHistory();
		return;
	}
	bodyMaterialTitle.textContent = ids.length === 1 ? `${bodyName(ids[0])} Material` : `Material (${ids.length} bodies)`;
	const fallback = defaultBodyMaterial(getTheme());
	const firstRaw = project.bodyMaterials?.[ids[0]];
	const allSameRaw = ids.every(id => sameBodyMaterial(project.bodyMaterials?.[id], firstRaw));
	const hasCustom = ids.some(id => Boolean(project.bodyMaterials?.[id]));
	bodyMaterialPreset.value = allSameRaw ? matchingMaterialPreset(firstRaw) : 'mixed';
	const firstTexture = firstRaw?.texture;
	const allSameTexture = ids.every(id => project.bodyMaterials?.[id]?.texture === firstTexture);
	const hasAnyTexture = ids.some(id => Boolean(project.bodyMaterials?.[id]?.texture));
	bodyMaterialTexture.value = allSameTexture ? (firstTexture ?? '') : 'mixed';
	const primaryId = ids[ids.length - 1];
	const active = project.bodyMaterials?.[primaryId] ?? fallback;
	const scale = active.textureScale ?? DEFAULT_TEXTURE_SCALE;
	bodyMaterialScaleRow.hidden = !hasAnyTexture;
	bodyMaterialScale.value = String(scale);
	bodyMaterialScaleValue.textContent = formatMaterialScale(scale);
	bodyMaterialColor.value = active.color;
	bodyMaterialColorValue.textContent = active.color;
	bodyMaterialOpacity.value = String(active.opacity);
	bodyMaterialOpacityValue.textContent = formatMaterialPercent(active.opacity);
	bodyMaterialMetalness.value = String(active.metalness);
	bodyMaterialMetalnessValue.textContent = formatMaterialPercent(active.metalness);
	bodyMaterialRoughness.value = String(active.roughness);
	bodyMaterialRoughnessValue.textContent = formatMaterialPercent(active.roughness);
	const specular = active.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY;
	bodyMaterialSpecular.value = String(specular);
	bodyMaterialSpecularValue.textContent = formatMaterialPercent(specular);
	const ior = active.ior ?? DEFAULT_IOR;
	bodyMaterialIor.value = String(ior);
	bodyMaterialIorValue.textContent = ior.toFixed(2);
	bodyMaterialReset.disabled = !hasCustom;
}

function applyBodyMaterialPreset(preset: BodyMaterial): void {
	const ids = selectedBodyIds();
	if (!ids.length || opening) return;
	commitMaterialHistory();
	const before = checkpoint();
	for (const id of ids) {
		(project.bodyMaterials ??= {})[id] = { ...preset };
	}
	history.record(before);
	updateHistoryButtons();
	syncViewportBodyMaterials();
	syncBodyMaterialPanel();
}

function applyBodyMaterialTexture(texture: BodyTextureId | undefined): void {
	const ids = selectedBodyIds();
	if (!ids.length || opening) return;
	commitMaterialHistory();
	const before = checkpoint();
	const fallback = defaultBodyMaterial(getTheme());
	for (const id of ids) {
		const existing = project.bodyMaterials?.[id];
		if (texture) {
			if (!existing) {
				(project.bodyMaterials ??= {})[id] = { ...bodyTextureInfo(texture).defaultMaterial };
			} else {
				project.bodyMaterials![id] = {
					...existing,
					texture,
					textureScale: clampTextureScale(existing.textureScale ?? DEFAULT_TEXTURE_SCALE),
				};
			}
		} else if (existing) {
			const next: BodyMaterial = {
				color: existing.color,
				opacity: existing.opacity,
				metalness: existing.metalness,
				roughness: existing.roughness,
				...(existing.specularIntensity !== undefined ? { specularIntensity: existing.specularIntensity } : {}),
				...(existing.ior !== undefined ? { ior: existing.ior } : {}),
			};
			project.bodyMaterials![id] = next;
		} else {
			(project.bodyMaterials ??= {})[id] = { ...fallback };
		}
	}
	if (JSON.stringify(before.project.bodyMaterials ?? null) !== JSON.stringify(project.bodyMaterials ?? null)) {
		history.record(before);
		updateHistoryButtons();
	}
	syncViewportBodyMaterials();
	syncBodyMaterialPanel();
}

function applyBodyMaterialPatch(patch: Partial<BodyMaterial>, commitImmediately: boolean): void {
	const ids = selectedBodyIds();
	if (!ids.length || opening) return;
	if (!materialEditBefore) materialEditBefore = checkpoint();
	const fallback = defaultBodyMaterial(getTheme());
	for (const id of ids) {
		const base = project.bodyMaterials?.[id] ?? fallback;
		const texture = base.texture;
		const next: BodyMaterial = {
			color: normalizeHexColor(patch.color ?? base.color) ?? base.color,
			opacity: clampOpacity(patch.opacity ?? base.opacity),
			metalness: clampUnit(patch.metalness ?? base.metalness),
			roughness: clampUnit(patch.roughness ?? base.roughness),
			specularIntensity: clampUnit(patch.specularIntensity ?? base.specularIntensity ?? DEFAULT_SPECULAR_INTENSITY),
			ior: clampIor(patch.ior ?? base.ior ?? DEFAULT_IOR),
			...(texture ? { texture, textureScale: clampTextureScale(patch.textureScale ?? base.textureScale ?? DEFAULT_TEXTURE_SCALE) } : {}),
		};
		(project.bodyMaterials ??= {})[id] = next;
	}
	syncViewportBodyMaterials();
	syncBodyMaterialPanel();
	if (commitImmediately) commitMaterialHistory();
}

function resetSelectedBodyMaterials(): void {
	const ids = selectedBodyIds();
	if (!ids.length || opening || !project.bodyMaterials) return;
	if (!ids.some(id => Boolean(project.bodyMaterials?.[id]))) return;
	commitMaterialHistory();
	const before = checkpoint();
	for (const id of ids) delete project.bodyMaterials[id];
	if (!Object.keys(project.bodyMaterials).length) delete project.bodyMaterials;
	history.record(before);
	updateHistoryButtons();
	syncViewportBodyMaterials();
	syncBodyMaterialPanel();
}

function updateVisibility(): void {
	const picks: BodyPick[] = [];
	for (const pick of sceneSelection) {
		const next = visibility.bodies.group && !visibility.bodies.hidden.has(pick.body) ? pick : { body: pick.body };
		if (!picks.some(other => sameScenePick(other, next))) picks.push(next);
	}
	sceneSelection = picks;
	syncViewportVisibility();
	updateInspector();
}

function syncExtrudedSketchVisibility(steps: readonly ModelStep[]): void {
	const extrusions = new Set(steps.filter(step => step.kind === 'extrusion').map(step => step.id));
	const applied = new Map<number, Set<number>>();
	const usedSketches = new Set<number>();
	const hidden = visibility.sketches.hidden;
	for (const feature of project.features) {
		if (feature.kind !== 'extrusion' || !extrusions.has(feature.id)) continue;
		const sketches = featureSketchIds(feature);
		applied.set(feature.id, sketches);
		for (const sketch of sketches) {
			usedSketches.add(sketch);
			// A newly used sketch may have been shown deliberately to select its profile.
			if (appliedExtrusionSketches && !appliedExtrusionSketches.get(feature.id)?.has(sketch) && !hidden.has(sketch)) {
				sketchVisibilityOverrides.delete(sketch);
			}
		}
	}
	appliedExtrusionSketches = applied;
	for (const { id } of project.sketches) {
		if (sketchVisibilityOverrides.has(id)) continue;
		if (usedSketches.has(id)) hidden.add(id);
		else hidden.delete(id);
	}
	syncViewportVisibility();
}

function resetVisibility(scene?: ProjectScene): void {
	for (const kind of ['bodies', 'sketches', 'construction'] as const) {
		const saved = kind === 'construction' ? undefined : scene?.[kind];
		visibility[kind].group = saved?.group ?? true;
		visibility[kind].hidden = new Set(saved?.hidden);
	}
	sketchVisibilityOverrides.clear();
	for (const id of scene?.sketchVisibilityOverrides ?? []) sketchVisibilityOverrides.add(id);
	// The first rebuild of a saved scene must keep its manual sketch visibility overrides.
	appliedExtrusionSketches = scene ? undefined : new Map();
	syncViewportVisibility();
}

function checkpoint(): HistoryEntry {
	return history.checkpoint(project, currentId);
}

function updateHistoryButtons(): void {
	const locked = Boolean(opening || sketchEdit) || project.sketches.some(sketch => sketch.snapshot === undefined);
	undo.disabled = locked || !history.peek('undo');
	redo.disabled = locked || !history.peek('redo');
}

function beginOpen(next: Project, source: OpenSource): void {
	treeContextMenu.close(false);
	finishInlineRename(false, false);
	materialEditBefore = undefined;
	opening = { request: ++requestId, project: next, ...source };
	updateInspector();
	show(source.restore ? (source.restore.direction === 'undo' ? 'Undoing change…' : 'Redoing change…') : 'Opening part…');
	editorSend({ type: 'mircad:resolve', request: opening.request, sketches: next.sketches,
		parameters: parameterGraph(next.parameters).values });
}

function showParameters(): void {
	treeContextMenu.close(false);
	if (editorReady && !opening && !confirmDialog.open) parametersDialog.show(project.parameters);
}

async function applyProjectParameters(parameters: ProjectParameter[], renames: Map<string, string>): Promise<void> {
	if (opening || (JSON.stringify(project.parameters) === JSON.stringify(parameters) && !renames.size)) return;
	const values = parameterGraph(parameters).values;
	const sketches = project.sketches.flatMap(({ id, snapshot }) => {
		if (snapshot === undefined) return [];
		const renamed = mapSketchExpressions(snapshot, expression => renameExpression(expression, renames));
		if (renamed === snapshot
			&& JSON.stringify(sketchParameterResults(snapshot, parameterValues)) === JSON.stringify(sketchParameterResults(renamed, values))) return [];
		return [{ id, snapshot: renamed }];
	});
	const solved = sketches.length ? await new Promise<SolvedSketch[]>((resolve, reject) => {
		const request = ++requestId;
		parameterSolve = { request, resolve, reject };
		editorSend({ type: 'mircad:resolve', request, sketches, parameters: values });
	}) : [];
	commitProjectParameters({ parameters, values, renames }, solved);
}

function commitProjectParameters({ parameters, values, renames }: ParameterEdit, solved: SolvedSketch[]): void {
	const activeSketch = sketchMode === 'sketch' ? currentSketch() : undefined;
	if (activeSketch) finishSketchEdit();
	const before = checkpoint();
	let needsRebuild = solved.some(({ id }) => sketchFeatureIndex(id) >= 0);
	for (const feature of project.features) {
		if (!feature.expressions) continue;
		const previous = resolveFeature(feature, parameterValues);
		feature.expressions = Object.fromEntries(Object.entries(feature.expressions)
			.map(([field, expression]) => [field, renameExpression(expression, renames)]));
		const next = resolveFeature(feature, values);
		const key = (result: typeof next) => JSON.stringify([result.error, { ...result.feature, expressions: undefined }]);
		if (!feature.suppressed && key(previous) !== key(next)) needsRebuild = true;
	}
	if (renames.size) {
		for (const field of Array.from(document.querySelectorAll<HTMLInputElement>('form input[data-numeric-step]'))) {
			const expression = controlExpression(field);
			if (expression) field.value = renameExpression(expression, renames);
		}
	}
	for (const { id, state } of solved) {
		const sketch = project.sketches.find(entry => entry.id === id);
		if (!sketch) continue;
		sketch.snapshot = sketch.support ? mapSketchExpressions(sketch.snapshot, expression => renameExpression(expression, renames)) : state.snapshot;
		states.set(id, state);
		if (!sketch.support) {
			profileSelection = profileSelection.flatMap(item => {
				if (item.kind !== 'profile' || item.sketchId !== id) return [item];
				const region = resolvedRegion(state, regionReference(item));
				return region ? [{ ...item, region, regionIndex: state.regions.indexOf(region) }] : [];
			});
		}
	}
	const valuesChanged = parameterValues.size !== values.size
		|| [...parameterValues].some(([name, value]) => values.get(name) !== value);
	project.parameters = parameters;
	if (valuesChanged) parameterValues = values;
	history.record(before);
	if (activeSketch) {
		sketchEdit = { id: activeSketch.id, before: checkpoint(), changed: false };
		if (valuesChanged || solved.some(({ id }) => id === activeSketch.id)) {
			loadEditorDocument({ type: 'mircad:parameters', session: editorSession, snapshot: activeSketch.snapshot, parameters: parameterValues });
		}
	}
	show('Parameters updated.');
	updateInspector();
	if (needsRebuild) {
		activeRebuild = rebuild();
		if (activeSketch?.support) void activeRebuild.then(() => showProjection(activeSketch));
	} else {
		void updateDraftProjection();
	}

}

function restoreHistory(direction: HistoryDirection): void {
	commitMaterialHistory();
	if (sketchMode !== 'model' || (direction === 'undo' ? undo.disabled : redo.disabled)) return;
	const entry = history.peek(direction);
	if (entry) beginOpen(structuredClone(entry.project), { restore: { direction, entry, current: checkpoint() } });
}

function finishSketchEdit(): void {
	const edit = sketchEdit;
	sketchEdit = undefined;
	if (!edit?.changed) return;
	const previous = edit.before.project.sketches.find(sketch => sketch.id === edit.id);
	const current = project.sketches.find(sketch => sketch.id === edit.id);
	if (current && (JSON.stringify(previous?.snapshot) !== JSON.stringify(current.snapshot)
		|| JSON.stringify(previous?.constructionEdges) !== JSON.stringify(current.constructionEdges))) {
		history.record(edit.before);
	}
}

function show(message: string, error = false): void {
	status.textContent = message;
	status.toggleAttribute('data-error', error);
}

function updateProjectionButton(): void {
	const projection: CameraProjection = view?.getProjection() ?? 'orthographic';
	const isOrtho = projection === 'orthographic';
	projectionButton.innerHTML = isOrtho ? mircadIcons.projectionPerspective : mircadIcons.projectionOrtho;
	const label = isOrtho
		? 'Switch to Perspective Camera'
		: 'Switch to Orthographic Camera';
	projectionButton.title = label;
	projectionButton.setAttribute('aria-label', label);
	projectionButton.dataset.projection = projection;
}

const aoStorageKey = 'mircad:ao';
function updateAoButton(): void {
	const enabled = view?.getAmbientOcclusion() ?? false;
	aoButton.classList.toggle('active', enabled);
	aoButton.setAttribute('aria-pressed', String(enabled));
	aoButton.title = enabled ? 'Disable Ambient Occlusion' : 'Enable Ambient Occlusion';
}

function updateTheme(): void {
	const theme = getTheme();
	const next = getNextTheme();
	themeButton.innerHTML = next.id === 'dark' ? mircadIcons.themeDark : mircadIcons.themeLight;
	const label = `Switch to ${next.label} Theme`;
	themeButton.title = label;
	themeButton.setAttribute('aria-label', label);
	view?.setTheme(theme);
	syncBodyMaterialPanel();
	document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.ui['bg-surface']);
}

function sketchTransitionTarget(id: number, plane: SketchPlane, viewport: SketchViewport): SketchTransitionTarget {
	const frameRect = frame.getBoundingClientRect();
	return {
		id,
		plane,
		viewBox: viewport.viewBox,
		sketchRect: {
			x: frameRect.left + viewport.rect.x,
			y: frameRect.top + viewport.rect.y,
			width: viewport.rect.width,
			height: viewport.rect.height,
		},
	};
}

function syncSketchView(): void {
	if (!view || sketchMode !== 'sketch' || !sketchView || sketchView.session !== editorSession) return;
	const sketch = project.sketches.find(entry => entry.id === sketchEdit?.id);
	const plane = sketch && sketchPlaneFrame(sketch);
	if (!sketch || !plane) {
		viewportHost.hidden = true;
		return;
	}
	const frameRect = frame.getBoundingClientRect();
	const { x, y, width, height } = sketchView.rect;
	Object.assign(viewportHost.style, {
		left: `${frameRect.left + x}px`, top: `${frameRect.top + y}px`, width: `${width}px`, height: `${height}px`,
	});
	viewportHost.hidden = false;
	view.setSketchView({ id: sketch.id, plane, viewBox: sketchView.viewBox });
}

function enterSketchMode(sketch: SketchFeature): void {
	if (!view) {
		mode('sketch');
		return;
	}
	finishInlineRename(true, false);
	sketchMode = 'preparing';
	sketchView = undefined;
	pendingSketchEntry = { session: editorSession, sketchId: sketch.id };
	modelShell.inert = true;
	frame.classList.add('mircad-sketch-preparing');
	frame.setAttribute('aria-hidden', 'true');
	frame.tabIndex = -1;
	frame.hidden = false;
}

function requestSketchEntryFit(session: number, sketchId: number): void {
	if (sketchMode !== 'preparing' || pendingSketchEntry?.session !== session || pendingSketchEntry.sketchId !== sketchId) return;
	const fitRequest = ++requestId;
	pendingSketchEntry.fitRequest = fitRequest;
	editorSend({ type: 'mircad:fit', session, request: fitRequest });
}

function finishSketchEntry(initialView?: SketchViewport): void {
	pendingSketchEntry = undefined;
	sketchMode = 'sketch';
	modelShell.inert = false;
	sketchView = initialView;
	if (view) {
		viewportHost.inert = true;
		viewportHost.classList.add('mircad-sketch-underlay');
		frame.before(viewportHost);
		if (initialView) syncSketchView();
		else {
			viewportHost.hidden = true;
			view.setSketchView(undefined);
		}
	}
	frame.classList.remove('mircad-sketch-preparing');
	frame.removeAttribute('aria-hidden');
	frame.removeAttribute('tabindex');
	frame.hidden = false;
	modelShell.hidden = true;
	frame.focus();
	if (!initialView) requestAnimationFrame(() => editorSend({ type: 'mircad:fit' }));
}

function mode(value: 'model' | 'sketch', exitTarget?: SketchTransitionTarget): void {
	const editing = value === 'sketch';
	if (editing) {
		treeContextMenu.close(false);
		finishInlineRename(true, false);
	}
	const wasEditing = sketchMode === 'sketch';
	pendingSketchEntry = undefined;
	sketchMode = value;
	modelShell.inert = false;
	sketchView = undefined;
	frame.classList.remove('mircad-sketch-preparing');
	frame.removeAttribute('aria-hidden');
	frame.removeAttribute('tabindex');
	if (!wasEditing && view && editing) {
		viewportHost.hidden = true;
		viewportHost.inert = true;
		viewportHost.classList.add('mircad-sketch-underlay');
		frame.before(viewportHost);
	}
	frame.hidden = !editing;
	modelShell.hidden = editing;
	if (view && !editing) {
		if (viewportHost.parentElement !== modelCanvas) modelCanvas.prepend(viewportHost);
		viewportHost.classList.remove('mircad-sketch-underlay');
		Object.assign(viewportHost.style, { left: '', top: '', width: '', height: '' });
		viewportHost.inert = false;
		viewportHost.hidden = false;
		if (exitTarget) view.leaveSketchTransition(exitTarget);
		else view.setSketchView(undefined);
	}
	if (editing) requestAnimationFrame(() => {
		frame.focus();
		editorSend({ type: 'mircad:fit' });
	});
}

function askProjection(support: FaceKey, steps: ModelStep[]): Promise<FaceProjection> {
	return new Promise((resolve, reject) => {
		const request = ++requestId;
		projectionRequests.set(request, { resolve, reject });
		workerSend({ type: 'projection', request, support, steps });
	});
}

function sketchProjectionSteps(sketchId: number, steps: ModelStep[]): ModelStep[] {
	const firstUse = sketchFeatureIndex(sketchId);
	if (firstUse < 0) return steps;
	// The first consuming feature marks the sketch's position in the timeline.
	const earlier = new Set(project.features.slice(0, firstUse).map(feature => feature.id));
	return steps.filter(step => earlier.has(step.id));
}

function askBodyIds(steps: ModelStep[], validate?: number): Promise<number[]> {
	return new Promise((resolve, reject) => {
		const request = ++requestId;
		bodyIdRequests.set(request, { resolve, reject });
		workerSend({ type: 'body-ids', request, steps, validate });
	});
}

function resolveProjectedSketch(input: Omit<Extract<EditorRequest, { type: 'mircad:resolve-projection' }>, 'type' | 'request' | 'parameters'>): Promise<ProjectionResolution> {
	return new Promise((resolve, reject) => {
		const request = ++requestId;
		projectedStateRequests.set(request, { resolve, reject });
		editorSend({ type: 'mircad:resolve-projection', request, ...input, parameters: parameterValues });
	});
}

async function askProjectedState(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[]): Promise<SketchState> {
	return (await resolveProjectedSketch({ snapshot, links, edges, constructionEdges })).state;
}

async function showProjection(sketch: SketchFeature): Promise<void> {
	const session = editorSession;
	const selected = () => session === editorSession && sketch.id === loadedId && sketchMode !== 'model';
	if (!sketch.support) {
		editorSend({ type: 'mircad:projection', session, supported: false, constructionEdges: [], edges: [] });
		requestSketchEntryFit(session, sketch.id);
		return;
	}
	let edges: ProjectedEdge[] = [];
	let failure: string | undefined;
	let positioned = false;
	try {
		const support = sketch.support;
		const projected = await askProjection(support, sketchProjectionSteps(sketch.id, builtSteps));
		if (!selected() || !sameFace(sketch.support, support)) return;
		edges = projected.edges;
		placements.set(sketch.id, { support, projection: projected });
		positioned = true;
		updateSketchViewport();
		if (sketchFeatureIndex(sketch.id) < 0 && sketch.links.length) {
			const state = await askProjectedState(sketch.snapshot, sketch.links, edges, sketch.constructionEdges);
			if (!selected()) return;
			if (JSON.stringify(sketch.snapshot) !== JSON.stringify(state.snapshot)) {
				sketch.snapshot = state.snapshot;
				states.set(sketch.id, state);
				loadEditorDocument({ type: 'mircad:restore', session: ++editorSession, snapshot: sketch.snapshot, parameters: parameterValues });
				if (pendingSketchEntry?.sketchId === sketch.id) pendingSketchEntry.session = editorSession;
				return;
			}
		}
	} catch (error) {
		if (!selected()) return;
		if (!positioned) placements.delete(sketch.id);
		updateSketchViewport();
		failure = error instanceof Error ? error.message : String(error);
	}
	if (selected()) {
		editorSend({ type: 'mircad:projection', session, supported: true, constructionEdges: sketch.constructionEdges, edges, error: failure });
		requestSketchEntryFit(session, sketch.id);
	}
}

function editSketch(): void {
	const sketch = currentSketch();
	if (!editorReady || !sketch || sketch.snapshot === undefined || opening || sketchEdit) return;
	sketchEdit = { id: sketch.id, before: checkpoint(), changed: false };
	updateHistoryButtons();
	const restore = loadedId !== sketch.id || loadedSnapshot !== sketch.snapshot;
	const refreshParameters = loadedParameterValues !== parameterValues;
	if (!restore && refreshParameters) {
		loadEditorDocument({ type: 'mircad:parameters', session: editorSession, snapshot: sketch.snapshot, parameters: parameterValues });
	}
	if (restore) {
		loadedId = sketch.id;
		loadEditorDocument({ type: 'mircad:restore', session: ++editorSession, snapshot: sketch.snapshot, parameters: parameterValues });
	}
	editorSend({ type: 'mircad:name', name: sketch.name });
	enterSketchMode(sketch);
	if (!restore) void showProjection(sketch);
}

type TreeTarget = ProjectItem;

interface ActiveRename {
	target: TreeTarget;
	itemEl: HTMLElement;
	mainBtn: HTMLButtonElement;
	renameRow: HTMLDivElement;
	input: HTMLInputElement;
	settled: boolean;
}

let activeRename: ActiveRename | undefined;
let updatingTree = false;

function treeItem(
	label: string,
	icon: 'body' | 'extrude' | 'revolve' | 'loft' | 'sweep' | 'sketch' | 'fillet' | 'chamfer' | 'pull' | 'shell' | 'draft' | 'move' | 'remove' | 'combine' | ConstructionKind | PrimitiveTool,
	active: boolean,
	meta?: string,
): { item: HTMLDivElement; main: HTMLButtonElement } {
	const item = document.createElement('div');
	item.className = 'tree-item';
	item.classList.toggle('selected', active);
	const main = document.createElement('button');
	main.type = 'button';
	main.className = 'tree-item-button';
	const info = document.createElement('span');
	info.className = 'tree-item-info';
	const graphic = document.createElement('span');
	graphic.className = 'tree-icon';
	graphic.innerHTML = mircadIcons[icon];
	const name = document.createElement('span');
	name.className = 'tree-name';
	name.textContent = label;
	info.append(graphic, name);
	main.append(info);
	if (meta) {
		const detail = document.createElement('span');
		detail.className = 'tree-meta';
		detail.textContent = meta;
		main.append(detail);
	}
	item.append(main);
	item.onclick = event => {
		if (event.target === item && !main.hidden) main.click();
	};
	return { item, main };
}

function setEye(control: HTMLButtonElement, name: string, visible: boolean): void {
	const state = String(visible);
	if (control.getAttribute('aria-pressed') !== state || !control.firstElementChild) {
		control.innerHTML = visible ? mircadIcons.eye : mircadIcons.eyeOff;
	}
	control.setAttribute('aria-label', `Show ${name}`);
	control.setAttribute('aria-pressed', state);
	control.title = `${visible ? 'Hide' : 'Show'} ${name}`;
}

function toggleVisibilityItem(kind: VisibilityGroup, id: number): void {
	const layer = visibility[kind];
	if (layer.hidden.has(id)) layer.hidden.delete(id);
	else layer.hidden.add(id);
	if (kind === 'sketches') sketchVisibilityOverrides.add(id);
	updateVisibility();
}

function visibleTreeRow(row: HTMLElement, kind: VisibilityGroup, id: number, name: string): HTMLElement {
	const layer = visibility[kind];
	const wrapper = document.createElement('div');
	wrapper.className = 'mircad-tree-row';
	wrapper.toggleAttribute('data-hidden', !layer.group || layer.hidden.has(id));
	const eye = document.createElement('button');
	eye.type = 'button';
	eye.className = 'tree-eye';
	eye.id = `${kind}-visibility-${id}`;
	setEye(eye, name, !layer.hidden.has(id));
	eye.onclick = () => toggleVisibilityItem(kind, id);
	wrapper.append(row, eye);
	return wrapper;
}

function normalizeTimelineMarker(): void {
	if (timelineMarkerAfterId === undefined) return;
	if (!project.features.length) {
		timelineMarkerAfterId = undefined;
		return;
	}
	if (timelineMarkerAfterId === null) return;
	const index = featureIndexById(timelineMarkerAfterId);
	if (index < 0 || index >= project.features.length - 1) {
		timelineMarkerAfterId = undefined;
	}
}

function timelineActiveCount(): number {
	if (timelineMarkerAfterId === undefined) return project.features.length;
	if (timelineMarkerAfterId === null) return 0;
	const index = featureIndexById(timelineMarkerAfterId);
	return index >= 0 ? index + 1 : project.features.length;
}

function isTimelineRolledBack(): boolean {
	return timelineActiveCount() < project.features.length;
}

function isFeatureRolledBackByMarker(featureId: number): boolean {
	const activeCount = timelineActiveCount();
	if (activeCount >= project.features.length) return false;
	const index = featureIndexById(featureId);
	return index >= activeCount;
}

function insertFeature(feature: Feature): void {
	normalizeTimelineMarker();
	const activeCount = timelineActiveCount();
	if (activeCount < project.features.length) {
		project.features.splice(activeCount, 0, feature);
		timelineMarkerAfterId = feature.id;
	} else {
		project.features.push(feature);
	}
}

function timelineStatusMessage(): string | undefined {
	if (!isTimelineRolledBack()) return undefined;
	const active = timelineActiveCount();
	const total = project.features.length;
	if (active <= 0) return `Timeline rolled back to start (0/${total}).`;
	const anchor = project.features[active - 1];
	return `Timeline rolled back to “${featureName(anchor, active - 1)}” (${active}/${total}).`;
}

function setTimelineMarkerCount(nextCount: number): void {
	if (!editorReady || opening) return;
	treeContextMenu.close(false);
	finishInlineRename(true, false);
	const total = project.features.length;
	const clamped = Math.max(0, Math.min(total, nextCount));
	const nextAfterId: number | null | undefined = clamped >= total ? undefined : clamped <= 0 ? null : project.features[clamped - 1].id;
	if (nextAfterId === timelineMarkerAfterId && tool === 'select' && !currentUnion) return;
	timelineMarkerAfterId = nextAfterId;
	if (tool !== 'select' || currentUnion) {
		profileRequestSeq++;
		tool = 'select';
		currentUnion = undefined;
		extrudeFeatureId = undefined;
		profileSelection = [];
		selectedEdges = [];
		sceneSelection = [];
	}
	const previousBuild = buildSequence;
	updateInspector();
	if (buildSequence === previousBuild) void rebuild();
}

function rollTimelineMarkerAfter(featureId: number): void {
	const index = featureIndexById(featureId);
	if (index < 0) return;
	setTimelineMarkerCount(index + 1);
}

function toggleFeatureSuppression(feature: Feature): void {
	if (opening) return;
	const before = checkpoint();
	feature.suppressed = feature.suppressed ? undefined : true;
	blockedFeatures.delete(feature.id);
	history.record(before);
	if (tool === 'extrude') {
		const target = extrusionTarget.value ? Number(extrusionTarget.value) : currentExtrusion()?.target;
		setExtrusionTargets(extrusionTargets(), target);
	}
	if (tool === 'revolve') setRevolveTargets(revolveTarget.value ? Number(revolveTarget.value) : undefined);
	if (tool === 'loft') setLoftTargets(loftTarget.value ? Number(loftTarget.value) : undefined);
	if (tool === 'sweep') setSweepTargets(sweepTarget.value ? Number(sweepTarget.value) : undefined);
	updateUnion();
	updateInspector();
	if (!isFeatureRolledBackByMarker(feature.id)) void rebuild();
}

function featureTreeRow(row: HTMLElement, feature: Feature, rolledBack = false): HTMLElement {
	const wrapper = document.createElement('div');
	wrapper.className = 'mircad-tree-row';
	wrapper.toggleAttribute('data-suppressed', feature.suppressed === true);
	wrapper.toggleAttribute('data-rolled-back', rolledBack);
	wrapper.toggleAttribute('data-blocked', blockedFeatures.has(feature.id) || kernelBlockedFillets.includes(feature.id));
	wrapper.append(row);
	return wrapper;
}

function featureSelected(feature: Feature): boolean {
	if (feature.kind === 'union') return currentUnion === feature;
	if (feature.kind === 'revolution' && tool === 'revolve') return revolveFeatureId === feature.id;
	if (feature.kind === 'loft' && tool === 'loft') return loftFeatureId === feature.id;
	if (feature.kind === 'sweep' && tool === 'sweep') return sweepFeatureId === feature.id;
	if (feature.kind === 'extrusion' && tool === 'extrude') return extrudeFeatureId === feature.id;
	return selectedFeatureId === feature.id;
}

function editingFeatureId(): number | undefined {
	if (tool === 'sketch' && sketchPlaneEdit) return project.features[sketchFeatureIndex(sketchPlaneEdit.id)]?.id;
	if (tool === 'extrude') return extrudeFeatureId;
	if (tool === 'revolve') return revolveFeatureId;
	if (tool === 'loft') return loftFeatureId;
	if (tool === 'sweep') return sweepFeatureId;
	if (tool === 'primitive') return primitiveDraft?.feature?.id;
	if (tool === 'fillet') return filletFeature?.id;
	if (tool === 'chamfer') return chamferFeature?.id;
	if (tool === 'pull') return pullFeature?.id;
	if (tool === 'shell') return shellFeature?.id;
	if (tool === 'draft') return draftEdit?.feature?.id;
	if (tool === 'move') return moveEdit?.feature?.id;
	if (tool === 'remove') return removeEdit?.feature?.id;
	if (tool === 'combine') return combineDraft?.feature?.id;
	return currentUnion?.id;
}

function editingFeatureIndex(): number {
	return featureIndexById(editingFeatureId());
}

function syncFeatureRollback(): void {
	if (opening || !project.features.length) return;
	const targetId = editingFeatureId();
	if (targetId === rolledBackFeatureId) return;
	activeRebuild = rebuild();
}

function featureEditing(feature: Feature): boolean {
	if (feature.kind === 'primitive' || feature.kind === 'pipe') return tool === 'primitive' && primitiveDraft?.feature?.id === feature.id;
	if (feature.kind === 'extrusion') return tool === 'extrude' && extrudeFeatureId === feature.id;
	if (feature.kind === 'revolution') return tool === 'revolve' && revolveFeatureId === feature.id;
	if (feature.kind === 'loft') return tool === 'loft' && loftFeatureId === feature.id;
	if (feature.kind === 'sweep') return tool === 'sweep' && sweepFeatureId === feature.id;
	if (feature.kind === 'chamfer') return tool === 'chamfer' && chamferFeature === feature;
	if (feature.kind === 'pull') return tool === 'pull' && pullFeature === feature;
	if (feature.kind === 'shell') return tool === 'shell' && shellFeature === feature;
	if (feature.kind === 'draft') return tool === 'draft' && draftEdit?.feature === feature;
	if (feature.kind === 'move') return tool === 'move' && moveEdit?.feature === feature;
	if (feature.kind === 'remove') return tool === 'remove' && removeEdit?.feature === feature;
	if (feature.kind === 'combine') return tool === 'combine' && combineDraft?.feature === feature;
	return feature.kind === 'fillet' && tool === 'fillet' && filletFeature === feature;
}

function editFeature(feature: Feature): void {
	if (!editorReady || opening) return;
	if (isFeatureRolledBackByMarker(feature.id)) {
		show('Roll the timeline marker past this feature to edit it.');
		return;
	}
	if (feature.kind === 'extrusion') {
		if (tool === 'extrude' && extrudeFeatureId === feature.id) return;
		void editExtrusionFeature(feature);
	} else if (feature.kind === 'revolution') {
		if (tool === 'revolve' && revolveFeatureId === feature.id) return;
		beginRevolve(feature);
	} else if (feature.kind === 'loft') {
		if (tool === 'loft' && loftFeatureId === feature.id) return;
		beginLoft(feature);
	} else if (feature.kind === 'sweep') {
		if (tool === 'sweep' && sweepFeatureId === feature.id) return;
		beginSweep(feature);
	} else if (feature.kind === 'primitive' || feature.kind === 'pipe') {
		if (!featureEditing(feature)) beginPrimitive(primitiveKind(feature), feature);
	} else if (feature.kind === 'fillet') {
		beginFillet(feature);
	} else if (feature.kind === 'chamfer') {
		beginChamfer(feature);
	} else if (feature.kind === 'pull') {
		beginPull(feature);
	} else if (feature.kind === 'shell') {
		beginShell(feature);
	} else if (feature.kind === 'draft') {
		beginDraft(feature);
	} else if (feature.kind === 'move') {
		beginMove(feature);
	} else if (feature.kind === 'remove') {
		beginRemove(feature);
	} else if (feature.kind === 'combine') {
		beginCombine(feature);
	} else {
		selectedFeatureId = undefined;
		selectedEdges = [];
		currentUnion = feature;
		currentId = undefined;
		extrudeFeatureId = undefined;
		profileSelection = [];
		tool = 'select';
		sceneSelection = [];
		updateUnion();
		updateInspector();
		unionTarget.focus();
	}
}

function constructionEntry(id: number | undefined): ConstructionItem | undefined {
	return project.construction.find(item => item.id === id);
}

function constructionFace(key: FaceKey) {
	for (const body of bodies) {
		const axis = body.faceAxes.find(candidate => candidate && sameFace(candidate.key, key));
		if (axis) return axis;
	}
}

function constructionResolver() {
	return resolveConstruction(project.construction, {
		datum: axis => datumFrame({ axis, offset: 0 }),
		sketch: id => {
			const sketch = project.sketches.find(entry => entry.id === id);
			return sketch && sketchPlaneFrame(sketch);
		},
		face: key => {
			const axis = constructionFace(key);
			if (axis?.planar) return planeFromNormal(axis.origin, axis.direction);
		},
		center: input => {
			if (!view) return;
			if (input.kind === 'face') {
				for (const body of bodies) {
					const face = body.faceAxes.findIndex(axis => axis && sameFace(axis.key, input.face));
					if (face >= 0) return view.faceCenter({ body: body.id, face });
				}
				return;
			}
			const state = states.get(input.id);
			const region = input.region && resolvedRegion(state, input.region);
			return view.sketchCenter(input.id, region ? state?.regions.indexOf(region) : undefined);
		},
		axis: input => {
			if (input.kind === 'edge') return straightBodyEdge(input);
			if (input.kind === 'faceAxis') {
				const axis = constructionFace(input.face);
				if (!axis) return;
				if (input.boundary) {
					const edge = axis.boundary.find(edge => edge.key === input.boundary);
					return edge && [edge.a, edge.b];
				}
				const end: Point3 = [axis.origin[0] + axis.direction[0], axis.origin[1] + axis.direction[1], axis.origin[2] + axis.direction[2]];
				return [axis.origin, end];
			}
			const sketch = project.sketches.find(entry => entry.id === input.id);
			const plane = sketch && sketchPlaneFrame(sketch);
			const line = sketch && sketchAxis(states.get(sketch.id), input.line, sketchProjection(sketch));
			if (plane && line) return [sketchPoint(plane, line[0]), sketchPoint(plane, line[1])];
		},
	});
}

function constructionInputName(input: ConstructionInput): string {
	switch (input.kind) {
		case 'construction': return constructionEntry(input.id)?.name ?? 'Construction';
		case 'datum': return input.axis;
		case 'sketch': return project.sketches.find(sketch => sketch.id === input.id)?.name ?? 'Sketch';
		case 'face': return 'Planar face';
		case 'faceAxis': return 'Face axis';
		case 'sketchLine': return 'Sketch line';
		case 'edge': return 'Straight edge';
		case 'position': return 'Point';
	}
}

function refreshConstruction(): void {
	const draft = tool === 'construct' && !opening ? constructionDraft : undefined;
	const resolver = constructionResolver();
	const excluded = draft?.id === undefined ? new Set<number>()
		: constructionDependents(project.construction, new Set([draft.id]));
	const primitive = tool === 'primitive' && !opening ? primitiveDraft : undefined;
	const primitiveProfile = primitive?.profile;
	const placementPlane = primitive && primitiveProfileFrame(primitive);
	const placementPoint = primitive && placementPlane && primitivePlacementPoint(primitive, placementPlane);
	const primitivePickingPoint = Boolean(primitive && primitive.pickingPoint && !primitive.pickingProfile && placementPlane);
	const selected: ConstructionInput[] = primitiveProfile ? [
		...(primitiveProfile.support ? [{ kind: 'face' as const, face: primitiveProfile.support }]
			: primitiveProfile.plane && 'axis' in primitiveProfile.plane ? [{ kind: 'datum' as const, axis: primitiveProfile.plane.axis }] : []),
		...(placementPoint ? [{ kind: 'position' as const, point: placementPoint, normal: [0, 0, 1] as Point3 }] : []),
	] : draft && (draft.mode === 'midplane' || draft.mode === 'planeThroughEdges' || draft.mode === 'planeThroughPoints')
		? draft.inputs : [];
	const references: ConstructionSelection | undefined = selected.length
		? { datums: [], faces: [], edges: [], sketches: [], points: [] } : undefined;
	if (references) for (const input of selected) {
		switch (input.kind) {
			case 'datum':
				references.datums.push(input.axis);
				break;
			case 'face':
				for (const body of bodies) {
					const face = body.faceAxes.findIndex(axis => axis && sameFace(axis.key, input.face));
					if (face < 0) continue;
					references.faces.push({ body: body.id, face });
					break;
				}
				break;
			case 'sketch': {
				const state = states.get(input.id);
				const region = input.region && resolvedRegion(state, input.region);
				references.sketches.push({ id: input.id, region: region ? state?.regions.indexOf(region) : undefined });
				break;
			}
			case 'edge':
				references.edges.push(input);
				break;
			case 'position': {
				const point = resolver.resolvePoint(input)?.point.toArray();
				if (point) references.points.push(point);
				break;
			}
		}
	}
	const items = visibility.construction.group ? project.construction.flatMap(item => {
		if (item.id === draft?.id || visibility.construction.hidden.has(item.id)) return [];
		const result = resolver.item(item.id);
		return result ? [{ id: item.id, name: item.name, geometry: result.geometry, selected: item.id === selectedConstructionId,
			reference: selected.some(input => input.kind === 'construction' && input.id === item.id) }] : [];
	}) : [];
	const result = draft && resolver.evaluate(draft);
	const spec = draft && constructionModes[draft.mode];
	const pickMode = draft && constructionPickMode(draft.mode, draft.inputs.length);
	if (draft && spec) {
		element('construction-hint').textContent = pickMode === 'scenePoint'
			? 'Select a vertex, edge midpoint, face center or construction point, or apply at the face midpoint.' : spec.hint;
		const caption = draft.inputs.map(constructionInputName).join(' · ');
		const refs = element('construction-inputs');
		refs.textContent = caption || 'Select';
		refs.title = caption;
		refs.classList.toggle('empty', !caption);
		constructionClear.hidden = !draft.inputs.length;
		constructionApply.disabled = !result;
		const error = element('construction-error');
		error.hidden = draft.inputs.length < spec.count || Boolean(result);
		const errors: Partial<Record<ConstructionMode, string>> = {
			midplane: 'Select two distinct planes.',
			planeThroughEdges: 'Select two distinct, coplanar straight edges.',
			planeThroughPoints: 'Select three points that do not lie on one line.',
			twoPlanes: 'Select intersecting planes.',
			twoPoints: 'Select two distinct points.',
		};
		error.textContent = errors[draft.mode] ?? 'Check the reference and parameter values.';
	}
	view?.setConstruction(items, result,
		primitivePickingPoint ? 'primitivePoint' : draft?.mode === 'midplane' ? 'midplane' : pickMode,
		references, excluded, reference => {
			if (primitive) pickPrimitiveConstructionPoint(reference);
			else if (reference.kind !== 'planePoint') acceptConstructionInput(reference);
		}, dragConstruction, primitivePickingPoint ? placementPlane : undefined);
	if (primitive?.point && placementPlane && placementPoint && !primitivePickingPoint
		&& !primitive.pickingProfile && !primitive.pending) {
		const reference = primitive.point.kind === 'reference';
		view?.setTransformGizmo({
			origin: placementPoint,
			axes: { x: placementPlane.x_dir, y: placementPlane.y_dir, z: planeNormal(placementPlane).toArray() },
			translation: reference ? [0, 0, fieldNumber(primitivePointOffset)] : primitivePointCoordinates(),
			rotation: [0, 0, 0],
			translateAxes: reference ? ['z'] : ['x', 'y', 'z'],
			translatePlanes: [],
			rotateAxes: [],
			axisLabels: reference ? ['', '', 'Offset'] : undefined,
			arrowAnchor: reference ? 'tail' : undefined,
		});
	} else if (draft?.mode === 'spacePoint' && result?.geometry.kind === 'point') {
		view?.setTransformGizmo({
			origin: result.geometry.point,
			translation: [draft.values[0] ?? 0, draft.values[1] ?? 0, draft.values[2] ?? 0],
			rotation: [0, 0, 0],
			translateAxes: ['x', 'y', 'z'],
			translatePlanes: ['xy', 'yz', 'xz'],
			rotateAxes: [],
		});
	} else if ((draft?.mode === 'offsetPlane' || draft?.mode === 'angledPlane') && result?.geometry.kind === 'plane') {
		const { plane } = result.geometry;
		const offsetIndex = draft.mode === 'angledPlane' ? 1 : 0;
		view?.setTransformGizmo({
			origin: plane.origin,
			axes: { x: plane.x_dir, y: plane.y_dir, z: planeNormal(plane).toArray() },
			translation: [0, 0, draft.values[offsetIndex] ?? 0],
			rotation: [0, 0, 0],
			translateAxes: ['z'],
			translatePlanes: [],
			rotateAxes: [],
			axisLabels: ['', '', ''],
			axisColors: { z: VIEWPORT_STYLES.gizmos.axisOverlay.stroke },
			arrowAnchor: 'tail',
		});
	} else if (draft?.mode === 'vertexPoint' && result?.geometry.kind === 'point') {
		const anchor = draft.inputs[0] ? resolver.resolvePoint(draft.inputs[0]) : undefined;
		if (anchor) {
			const normal = anchor.normal.toArray();
			const frame = planeFromNormal(result.geometry.point, normal);
			view?.setTransformGizmo({
				origin: result.geometry.point,
				axes: { x: frame.x_dir, y: frame.y_dir, z: normal },
				translation: [0, 0, draft.values[0] ?? 0],
				rotation: [0, 0, 0],
				translateAxes: ['z'],
				translatePlanes: [],
				rotateAxes: [],
				axisLabels: ['', '', ''],
				axisColors: { z: VIEWPORT_STYLES.gizmos.axisOverlay.stroke },
				arrowAnchor: 'tail',
			});
		} else if (tool !== 'move' && tool !== 'extrude') {
			view?.setTransformGizmo(undefined);
		}
	} else if (tool !== 'move' && tool !== 'extrude') {
		view?.setTransformGizmo(undefined);
	}
}

function dragConstruction(index: number, amount: number, start: boolean): void {
	const draft = constructionDraft;
	if (tool !== 'construct' || !draft) return;
	if (start) {
		constructionDragStart = draft.values[index];
		return;
	}
	const value = Math.round((constructionDragStart + amount) * 1000) / 1000;
	if (!Number.isFinite(value)) return;
	draft.values[index] = value;
	input(`construction-value-${index}`).value = String(value);
	refreshConstruction();
}

function acceptConstructionInput(input: ConstructionInput): void {
	const draft = constructionDraft;
	if (tool !== 'construct' || !draft || opening) return;
	const { count } = constructionModes[draft.mode];
	if ((draft.mode === 'offsetPlane' || draft.mode === 'vertexPoint')
		&& JSON.stringify(draft.inputs[0]) !== JSON.stringify(input)) {
		draft.values[0] = 0;
		element<HTMLInputElement>('construction-value-0').value = '0';
	}
	if (draft.mode === 'perpendicularFace' && draft.inputs.length) draft.inputs[1] = input;
	else if (count === 1 || draft.inputs.length === count) draft.inputs = [input];
	else draft.inputs.push(input);
	refreshConstruction();
}

function resetConstructionControls(): void {
	const draft = constructionDraft;
	if (!draft) return;
	const spec = constructionModes[draft.mode];
	const name = constructionKinds[spec.kind];
	element('construction-title').textContent = `Construct ${name}`;
	element('construction-icon').innerHTML = mircadIcons[spec.kind];
	element('construction-hint').textContent = spec.hint;
	constructionApply.textContent = draft.id === undefined ? 'Create' : 'Update';
	constructionModeButtons.replaceChildren(...constructionModeIds.filter(mode => constructionModes[mode].kind === spec.kind).map((mode, index) => {
		const control = document.createElement('button');
		control.type = 'button';
		control.className = 'btn-header';
		control.textContent = constructionModes[mode].label;
		control.dataset.mode = mode;
		control.title = `${control.textContent} (Alt+${index + 1})`;
		control.setAttribute('aria-keyshortcuts', `Alt+${index + 1}`);
		control.setAttribute('aria-pressed', String(mode === draft.mode));
		control.onclick = () => switchConstructionMode(mode, true);
		return control;
	}));
	constructionValues.replaceChildren(...spec.fields.map((parameter, index) => {
		const row = document.createElement('label');
		row.className = 'inspector-param-row';
		const label = document.createElement('span');
		label.className = 'inspector-param-label';
		label.textContent = parameter.label;
		const group = document.createElement('span');
		group.className = 'inspector-value-group mircad-unit-input';
		const field = document.createElement('input');
		field.id = `construction-value-${index}`;
		field.className = 'mircad-field';
		field.type = 'number';
		field.step = 'any';
		field.required = true;
		field.value = String(draft.values[index]);
		field.oninput = () => {
			draft.values[index] = field.valueAsNumber;
			refreshConstruction();
		};
		const unit = document.createElement('span');
		unit.textContent = parameter.unit;
		group.append(field, unit);
		row.append(label, group);
		return row;
	}));
}

function switchConstructionMode(mode: ConstructionMode, focus = false): void {
	const draft = constructionDraft;
	if (!draft || draft.mode === mode) return;
	draft.mode = mode;
	draft.inputs = [];
	draft.values = constructionModes[mode].fields.map(field => field.value);
	resetConstructionControls();
	if (focus) constructionModeButtons.querySelector<HTMLButtonElement>(`[data-mode="${mode}"]`)?.focus();
	refreshConstruction();
}

function beginConstruction(kind: ConstructionKind, entry?: ConstructionItem): void {
	if (!editorReady || opening) return;
	if (tool === 'construct' && constructionDraft && constructionDraft.id === entry?.id
		&& constructionModes[constructionDraft.mode].kind === kind) return;
	finishInlineRename(true, false);
	profileRequestSeq++;
	const mode = entry?.mode ?? constructionModeIds.find(id => constructionModes[id].kind === kind)!;
	constructionDraft = entry ? structuredClone(entry)
		: { mode, inputs: [], values: constructionModes[mode].fields.map(field => field.value) };
	selectConstruction(entry?.id);
	tool = 'construct';
	resetConstructionControls();
	updateInspector();
	show(constructionModes[mode].hint);
}

function selectConstruction(id: number | undefined): void {
	selectedConstructionId = id;
	selectedEdges = [];
	selectedFeatureId = currentId = extrudeFeatureId = undefined;
	currentUnion = undefined;
	sceneSelection = [];
	profileSelection = [];
}

function applyConstruction(): void {
	const draft = constructionDraft;
	if (tool !== 'construct' || !draft || opening || !constructionResolver().evaluate(draft)) return;
	const before = checkpoint();
	const previous = constructionEntry(draft.id);
	const kind = constructionModes[draft.mode].kind;
	let suffix = 1;
	while (project.construction.some(item => item.name === `${constructionKinds[kind]} ${suffix}`)) suffix++;
	const id = previous?.id ?? newId();
	const entry = { mode: draft.mode, inputs: draft.inputs, values: draft.values,
		id, name: previous?.name ?? `${constructionKinds[kind]} ${suffix}` };
	if (previous) project.construction[project.construction.indexOf(previous)] = entry;
	else {
		visibility.construction.hidden.delete(id);
		project.construction.push(entry);
	}
	history.record(before);
	tool = 'select';
	selectConstruction(entry.id);
	updateInspector();
	show(`${previous ? 'Updated' : 'Created'} “${entry.name}”.`);
}

function cancelConstruction(): void {
	tool = 'select';
	updateInspector();
	show('Construction cancelled.');
}

function updateConstructionTree(): void {
	const resolver = constructionResolver();
	constructionTreeSection.hidden = !project.construction.length;
	setEye(constructionVisibility, 'construction', visibility.construction.group);
	constructionTree.replaceChildren(...project.construction.map(entry => {
		const spec = constructionModes[entry.mode];
		const target: TreeTarget = { kind: 'construction', id: entry.id };
		const { item, main } = treeItem(entry.name, spec.kind, selectedConstructionId === entry.id,
			resolver.item(entry.id) ? undefined : 'Missing reference');
		main.id = `construction-item-${entry.id}`;
		main.dataset.construction = String(entry.id);
		main.title = entry.name;
		main.onclick = () => selectTreeTarget(target);
		return visibleTreeRow(item, 'construction', entry.id, entry.name);
	}));
}

function targetCurrentName(target: TreeTarget): string | undefined {
	if (target.kind === 'construction') return constructionEntry(target.id)?.name;
	if (target.kind === 'body') return bodies.some(body => body.id === target.id) ? bodyName(target.id) : undefined;
	if (target.kind === 'sketch') return project.sketches.find(sketch => sketch.id === target.id)?.name;
	const index = project.features.findIndex(feature => feature.id === target.id);
	return index >= 0 ? featureName(project.features[index], index) : undefined;
}

function findTargetButton(target: TreeTarget): HTMLButtonElement | null {
	if (target.kind === 'construction') return constructionTree.querySelector<HTMLButtonElement>(`[data-construction="${target.id}"]`);
	if (target.kind === 'body') return bodyTree.querySelector<HTMLButtonElement>(`[data-body="${target.id}"]`);
	if (target.kind === 'sketch') return sketchTree.querySelector<HTMLButtonElement>(`[data-sketch="${target.id}"]`);
	return tree.querySelector<HTMLButtonElement>(`[data-feature="${target.id}"]`);
}

function targetSelected(target: TreeTarget): boolean {
	if (target.kind === 'construction') return selectedConstructionId === target.id;
	if (target.kind === 'body') return sceneSelection.some(pick => pick.body === target.id);
	if (target.kind === 'sketch') return selectedSketch() === target.id;
	const feature = project.features.find(entry => entry.id === target.id);
	return Boolean(feature && featureSelected(feature));
}

function refreshBodyLabels(bodyId: number): void {
	if (tool === 'extrude') {
		const target = extrusionTarget.value ? Number(extrusionTarget.value) : currentExtrusion()?.target;
		setExtrusionTargets(extrusionTargets(), target);
	}
	if (tool === 'revolve') {
		setRevolveTargets(revolveTarget.value ? Number(revolveTarget.value) : undefined);
	}
	updateUnion();
	syncCombine();
	syncBodyMaterialPanel();
	project.features.forEach(feature => {
		if ((feature.kind !== 'union' && feature.kind !== 'combine') || feature.target !== bodyId) return;
		if (feature.suppressed || blockedFeatures.has(feature.id)) return;
		const meta = tree.querySelector<HTMLElement>(`[data-feature="${feature.id}"] .tree-meta`);
		if (meta) meta.textContent = bodyName(bodyId);
	});
}

function applyRename(target: TreeTarget, rawName: string): void {
	if (opening) return;
	const next = rawName.trim().slice(0, 120).trimEnd();
	if (!next) return;
	if (target.kind === 'construction') {
		const item = constructionEntry(target.id);
		if (!item || next === item.name) return;
		const before = checkpoint();
		item.name = next;
		history.record(before);
		refreshConstruction();
		updateHistoryButtons();
		return;
	}
	if (target.kind === 'sketch') {
		const sketch = project.sketches.find(entry => entry.id === target.id);
		if (!sketch || next === sketch.name) return;
		const before = checkpoint();
		sketch.name = next;
		history.record(before);
		updateHistoryButtons();
		if (loadedId === sketch.id) editorSend({ type: 'mircad:name', name: next });
		return;
	}
	if (target.kind === 'feature') {
		const index = project.features.findIndex(entry => entry.id === target.id);
		if (index < 0) return;
		const feature = project.features[index];
		if (next === featureName(feature, index)) return;
		const before = checkpoint();
		if (next === defaultFeatureName(feature, index)) delete feature.name;
		else feature.name = next;
		history.record(before);
		updateHistoryButtons();
		return;
	}
	if (!bodies.some(body => body.id === target.id) || next === bodyName(target.id)) return;
	const before = checkpoint();
	if (next === defaultBodyName(target.id)) {
		if (project.bodyNames) {
			delete project.bodyNames[target.id];
			if (!Object.keys(project.bodyNames).length) delete project.bodyNames;
		}
	} else {
		(project.bodyNames ??= {})[target.id] = next;
	}
	history.record(before);
	updateHistoryButtons();
	refreshBodyLabels(target.id);
}

function attachRenameSession(session: ActiveRename, mainBtn: HTMLButtonElement): void {
	const itemEl = mainBtn.closest<HTMLElement>('.tree-item');
	if (!itemEl) return;
	const iconClone = mainBtn.querySelector('.tree-icon')?.cloneNode(true);
	session.renameRow.replaceChildren(...(iconClone ? [iconClone, session.input] : [session.input]));
	session.itemEl = itemEl;
	session.mainBtn = mainBtn;
	mainBtn.hidden = true;
	itemEl.classList.add('is-renaming');
	itemEl.append(session.renameRow);
}

function finishInlineRename(commit: boolean, restoreFocus: boolean): void {
	if (!activeRename || activeRename.settled) return;
	const session = activeRename;
	session.settled = true;
	activeRename = undefined;
	if (commit) applyRename(session.target, session.input.value);
	const label = targetCurrentName(session.target);
	if (session.itemEl.isConnected && label !== undefined) {
		session.renameRow.remove();
		session.itemEl.classList.remove('is-renaming');
		const nameEl = session.mainBtn.querySelector<HTMLElement>('.tree-name');
		if (nameEl) nameEl.textContent = label;
		session.mainBtn.hidden = false;
		const group = treeVisibilityGroups[session.target.kind];
		if (group) {
			const eye = document.getElementById(`${group}-visibility-${session.target.id}`) as HTMLButtonElement | null;
			if (eye) setEye(eye, label, !visibility[group].hidden.has(session.target.id));
		}
	}
	if (restoreFocus) {
		findTargetButton(session.target)?.focus({ preventScroll: true });
	}
}

function treeItemButtons(): HTMLButtonElement[] {
	return Array.from(sidebarTreePane.querySelectorAll<HTMLButtonElement>('.tree-item-button'))
		.filter(control => !control.disabled && !control.hidden && !control.closest('[hidden]'));
}

function treeTargetFromElement(el: Element | null): TreeTarget | undefined {
	const row = el?.closest('.mircad-tree-row');
	if (!row) return undefined;
	const constructionEl = row.querySelector<HTMLElement>('[data-construction]');
	if (constructionEl) return { kind: 'construction', id: Number(constructionEl.dataset.construction) };
	const bodyEl = row.querySelector<HTMLElement>('[data-body]');
	if (bodyEl) return { kind: 'body', id: Number(bodyEl.dataset.body) };
	const sketchEl = row.querySelector<HTMLElement>('[data-sketch]');
	if (sketchEl) return { kind: 'sketch', id: Number(sketchEl.dataset.sketch) };
	const featureEl = row.querySelector<HTMLElement>('[data-feature]');
	if (featureEl) return { kind: 'feature', id: Number(featureEl.dataset.feature) };
	return undefined;
}

function selectedTreeTarget(): TreeTarget | undefined {
	if (selectedConstructionId !== undefined) return { kind: 'construction', id: selectedConstructionId };
	const feature = project.features.find(featureSelected);
	if (feature) return { kind: 'feature', id: feature.id };
	const body = selectedBody();
	if (body) return { kind: 'body', id: body.id };
	const sketchId = selectedSketch();
	if (sketchId !== undefined) return { kind: 'sketch', id: sketchId };
	return undefined;
}

function resolveRenameTarget(): TreeTarget | undefined {
	const activeTarget = document.activeElement instanceof Element ? treeTargetFromElement(document.activeElement) : undefined;
	return activeTarget ?? selectedTreeTarget();
}

function requestDeletion(target: TreeTarget): boolean {
	if (!editorReady || opening || sketchMode !== 'model' || confirmDialog.open) return false;
	const name = targetCurrentName(target);
	const deletion = planDeletion(project, target, splitBodiesByFeature);
	if (name === undefined || !deletion) return false;

	const dependents = [
		...project.construction.flatMap(entry => deletion.construction.has(entry.id) && (target.kind !== 'construction' || target.id !== entry.id)
			? [`Construction “${entry.name}”`] : []),
		...bodies.flatMap(({ id }) => deletion.bodies.has(id) && (target.kind !== 'body' || id !== target.id)
			? [`Body “${bodyName(id)}”`] : []),
		...project.sketches.flatMap(({ id, name }) => deletion.sketches.has(id) && (target.kind !== 'sketch' || id !== target.id)
			? [`Sketch “${name}”`] : []),
		...project.features.flatMap((feature, index) => deletion.features.has(feature.id) && (target.kind !== 'feature' || feature.id !== target.id)
			? [`Feature “${featureName(feature, index)}”`] : []),
	];

	const activeProject = project;
	void confirmDialog.ask({
		title: `Delete ${target.kind}?`,
		message: `“${name}” will be removed from the model.`,
		details: dependents.length ? {
			heading: 'These dependent items will also be deleted.',
			items: dependents,
		} : undefined,
		buttons: [
			{ id: 'cancel', label: 'Cancel', autofocus: true },
			{ id: 'delete', label: 'Delete', tone: 'danger' },
		],
		cancelValue: 'cancel',
	}).then(choice => {
		if (choice === 'delete' && !opening && project === activeProject) {
			deleteProjectItems(deletion, name);
		}
	});
	return true;
}

function deleteProjectItems(deletion: DeletionPlan, name: string): void {
	const before = checkpoint();
	if (typeof timelineMarkerAfterId === 'number' && deletion.features.has(timelineMarkerAfterId)) {
		const markerIndex = featureIndexById(timelineMarkerAfterId);
		let previousId: number | null = null;
		for (let i = markerIndex - 1; i >= 0; i--) {
			if (!deletion.features.has(project.features[i].id)) {
				previousId = project.features[i].id;
				break;
			}
		}
		timelineMarkerAfterId = previousId;
	}
	project.sketches = project.sketches.filter(sketch => !deletion.sketches.has(sketch.id));
	project.features = project.features.filter(feature => !deletion.features.has(feature.id));
	normalizeTimelineMarker();
	project.construction = project.construction.filter(entry => !deletion.construction.has(entry.id));
	for (const id of deletion.construction) visibility.construction.hidden.delete(id);
	for (const id of deletion.sketches) {
		states.delete(id);
		placements.delete(id);
		visibility.sketches.hidden.delete(id);
		sketchVisibilityOverrides.delete(id);
	}
	if (loadedId !== undefined && deletion.sketches.has(loadedId)) {
		loadedId = undefined;
		loadedSnapshot = undefined;
		editorSession++;
	}
	for (const id of deletion.features) {
		blockedFeatures.delete(id);
	}
	for (const id of deletion.bodies) {
		visibility.bodies.hidden.delete(id);
		if (project.bodyNames) delete project.bodyNames[id];
		if (project.bodyMaterials) delete project.bodyMaterials[id];
	}
	if (project.bodyNames && !Object.keys(project.bodyNames).length) delete project.bodyNames;
	if (project.bodyMaterials && !Object.keys(project.bodyMaterials).length) delete project.bodyMaterials;
	syncViewportBodyMaterials();
	if (bodies.some(body => deletion.bodies.has(body.id))) {
		bodies = bodies.filter(body => !deletion.bodies.has(body.id));
		view?.update(bodies);
	}
	history.record(before);
	chooseSketch(currentSketch()?.id);
	if (deletion.features.size && project.features.length) {
		// Discard results from the previous timeline while the new one is prepared.
		lastRequest = '';
		invalidate();
	}
	sidebarTreePane.focus({ preventScroll: true });
	show(`Deleted “${name}”.`);
	void rebuild();
}

function selectTreeTarget(target: TreeTarget): void {
	if (tool === 'draft' && draftEdit?.pickingPlane && target.kind === 'construction') {
		pickDraftNeutral({ kind: 'construction', id: target.id });
		return;
	}
	if (tool === 'shell' && target.kind === 'body') {
		if (filletBaseRevision !== revision || rolledBackFeatureId !== shellFeature?.id) return;
		shellTarget = target.id;
		shellFaces = [];
		updateInspector();
		return;
	}
	if (tool === 'combine' && target.kind === 'body') {
		pickCombineBody(target.id);
		return;
	}
	if (tool === 'remove' && target.kind === 'body') {
		pickRemove({ body: target.id });
		return;
	}
	if (tool === 'move' && moveEdit) {
		if (target.kind === 'body' && moveEdit.object === 'bodies' && moveEdit.pickSlot === 'selection') {
			pickMoveBody({ body: target.id });
			return;
		}
		if (target.kind === 'construction' && moveEdit.pickSlot !== 'selection') {
			const entry = constructionEntry(target.id);
			const geom = entry && constructionResolver().item(entry.id)?.geometry;
			if (geom?.kind === 'point') {
				pickMovePoint(geom.point);
				return;
			}
		}
	}
	if (target.kind === 'construction') {
		const entry = constructionEntry(target.id);
		if (tool === 'primitive' && primitiveDraft?.kind !== 'pipe') {
			if (entry && constructionModes[entry.mode].kind === 'plane' && primitiveDraft?.pickingProfile) {
				pickPrimitiveProfile({ kind: 'construction', id: entry.id });
			} else if (entry && constructionModes[entry.mode].kind === 'point') {
				pickPrimitiveConstructionPoint({ kind: 'construction', id: entry.id });
			}
			return;
		}
		if (tool === 'sketch') {
			if (entry && constructionModes[entry.mode].kind === 'plane') pickSketchTarget({ kind: 'construction', id: entry.id });
			return;
		}
		if (!entry) return;
		const draft = tool === 'construct' ? constructionDraft : undefined;
		if (draft) {
			const excluded = draft.id === undefined ? new Set<number>() : constructionDependents(project.construction, new Set([draft.id]));
			const pick = constructionPickMode(draft.mode, draft.inputs.length);
			const kind = constructionModes[entry.mode].kind;
			if ((pick === kind || (pick === 'scenePoint' && kind === 'point')) && !excluded.has(entry.id)) {
				acceptConstructionInput({ kind: 'construction', id: entry.id });
			}
			return;
		}
		profileRequestSeq++;
		tool = 'select';
		selectConstruction(entry.id);
		// Keep the button attached so the browser can dispatch a double click on it.
		updateInspector(false);
		return;
	}
	if (target.kind === 'sketch' && tool === 'construct' && constructionDraft && constructionModes[constructionDraft.mode].pick === 'plane') {
		acceptConstructionInput({ kind: 'sketch', id: target.id });
		return;
	}
	selectedConstructionId = undefined;
	if (target.kind === 'body') {
		tool = 'select';
		selectScenePicks([{ body: target.id }]);
		return;
	}
	if (target.kind === 'sketch') {
		// Keep the button attached so the browser can dispatch a double click on it.
		chooseSketch(target.id, 'all', undefined, false);
		return;
	}
	const feature = project.features.find(entry => entry.id === target.id);
	if (!feature) return;
	if (feature.kind === 'union') {
		selectedFeatureId = undefined;
		selectedEdges = [];
		currentUnion = feature;
		currentId = undefined;
		extrudeFeatureId = undefined;
		profileSelection = [];
		tool = 'select';
		sceneSelection = [];
		updateUnion();
		updateInspector();
	} else {
		selectModelFeature(feature);
	}
}

function toggleTreeTargetVisibility(target: TreeTarget): boolean {
	const group = treeVisibilityGroups[target.kind];
	if (!group) return false;
	toggleVisibilityItem(group, target.id);
	return true;
}

function editTreeTarget(target: TreeTarget): boolean {
	if (!editorReady || opening) return false;
	if (target.kind === 'construction') {
		const entry = constructionEntry(target.id);
		if (!entry) return false;
		beginConstruction(constructionModes[entry.mode].kind, entry);
		return true;
	}
	if (target.kind === 'sketch') {
		const sketch = project.sketches.find(entry => entry.id === target.id);
		if (!sketch || sketch.snapshot === undefined) return false;
		if (selectedSketch() !== sketch.id) chooseSketch(sketch.id, 'all');
		editSketch();
		return true;
	}
	if (target.kind === 'feature') {
		const feature = project.features.find(entry => entry.id === target.id);
		if (!feature) return false;
		editFeature(feature);
		return true;
	}
	return false;
}

function moveTreeSelection(direction: 'up' | 'down' | 'first' | 'last'): boolean {
	if (opening || activeRename) return false;
	const items = treeItemButtons();
	if (!items.length) return false;
	const activeRowButton = document.activeElement instanceof Element
		? document.activeElement.closest('.mircad-tree-row')?.querySelector<HTMLButtonElement>('.tree-item-button') ?? null
		: null;
	const currentIndex = activeRowButton
		? items.indexOf(activeRowButton)
		: items.findIndex(control => control.closest('.tree-item')?.classList.contains('selected'));
	let nextIndex: number;
	if (direction === 'first') nextIndex = 0;
	else if (direction === 'last') nextIndex = items.length - 1;
	else if (currentIndex < 0) nextIndex = direction === 'down' ? 0 : items.length - 1;
	else nextIndex = Math.max(0, Math.min(items.length - 1, currentIndex + (direction === 'down' ? 1 : -1)));
	const nextButton = items[nextIndex];
	const nextTarget = treeTargetFromElement(nextButton);
	if (!nextTarget) return false;
	const nextId = nextButton.id;
	const alreadySelected = targetSelected(nextTarget);
	nextButton.focus({ preventScroll: true });
	if (!alreadySelected && tool !== 'combine') selectTreeTarget(nextTarget);
	const liveButton = document.getElementById(nextId);
	if (liveButton) {
		liveButton.focus({ preventScroll: true });
		liveButton.closest('.mircad-tree-row')?.scrollIntoView({ block: 'nearest' });
	}
	return true;
}

function openTreeContextMenu(
	target: TreeTarget,
	x: number,
	y: number,
	options?: { anchorEl?: HTMLElement | null; highlightEl?: HTMLElement | null; focusFirst?: boolean },
): void {
	if (!editorReady || opening || sketchMode !== 'model' || confirmDialog.open || parametersDialog.open) return;
	finishInlineRename(true, false);
	const name = targetCurrentName(target);
	if (name === undefined) return;
	const items: ContextMenuEntry[] = [];
	if (target.kind === 'feature') {
		const feature = project.features.find(entry => entry.id === target.id);
		if (!feature) return;
		const index = featureIndexById(feature.id);
		const rolledBack = isFeatureRolledBackByMarker(feature.id);
		const alreadyAtMarker = index + 1 === timelineActiveCount();
		items.push(
			{
				kind: 'action',
				id: 'edit',
				label: 'Edit',
				icon: mircadIcons.edit,
				shortcut: 'Enter',
				disabled: rolledBack,
				title: rolledBack ? 'Roll timeline marker past this feature to edit' : undefined,
				onSelect: () => editTreeTarget(target),
			},
			{
				kind: 'action',
				id: 'rename',
				label: 'Rename',
				icon: mircadIcons.rename,
				shortcut: 'F2',
				onSelect: () => startInlineRename(target),
			},
			{
				kind: 'action',
				id: 'suppress',
				label: feature.suppressed ? 'Unsuppress' : 'Suppress',
				icon: feature.suppressed ? mircadIcons.resume : mircadIcons.pause,
				onSelect: () => toggleFeatureSuppression(feature),
			},
			{
				kind: 'action',
				id: 'roll-timeline-marker',
				label: 'Roll timeline marker here',
				icon: mircadIcons.timelineMarker,
				disabled: alreadyAtMarker,
				title: alreadyAtMarker ? 'Timeline marker is already here' : undefined,
				onSelect: () => rollTimelineMarkerAfter(feature.id),
			},
			{ kind: 'separator' },
			{
				kind: 'action',
				id: 'delete',
				label: 'Delete',
				icon: mircadIcons.remove,
				shortcut: 'Del',
				tone: 'danger',
				onSelect: () => requestDeletion(target),
			},
		);
	} else if (target.kind === 'sketch') {
		const sketch = project.sketches.find(entry => entry.id === target.id);
		if (!sketch) return;
		items.push(
			{
				kind: 'action',
				id: 'edit',
				label: 'Edit',
				icon: mircadIcons.edit,
				shortcut: 'Enter',
				disabled: sketch.snapshot === undefined,
				onSelect: () => editTreeTarget(target),
			},
			{
				kind: 'action',
				id: 'change-sketch-plane',
				label: 'Change Sketch Plane',
				icon: mircadIcons.plane,
				disabled: sketch.snapshot === undefined || !view,
				onSelect: () => beginNewSketch(sketch),
			},
			{
				kind: 'action',
				id: 'rename',
				label: 'Rename',
				icon: mircadIcons.rename,
				shortcut: 'F2',
				onSelect: () => startInlineRename(target),
			},
			{ kind: 'separator' },
			{
				kind: 'action',
				id: 'delete',
				label: 'Delete',
				icon: mircadIcons.remove,
				shortcut: 'Del',
				tone: 'danger',
				onSelect: () => requestDeletion(target),
			},
		);
	} else if (target.kind === 'construction') {
		items.push(
			{
				kind: 'action',
				id: 'edit',
				label: 'Edit',
				icon: mircadIcons.edit,
				shortcut: 'Enter',
				onSelect: () => editTreeTarget(target),
			},
			{
				kind: 'action',
				id: 'rename',
				label: 'Rename',
				icon: mircadIcons.rename,
				shortcut: 'F2',
				onSelect: () => startInlineRename(target),
			},
			{ kind: 'separator' },
			{
				kind: 'action',
				id: 'delete',
				label: 'Delete',
				icon: mircadIcons.remove,
				shortcut: 'Del',
				tone: 'danger',
				onSelect: () => requestDeletion(target),
			},
		);
	} else {
		items.push(
			{
				kind: 'action',
				id: 'rename',
				label: 'Rename',
				icon: mircadIcons.rename,
				shortcut: 'F2',
				onSelect: () => startInlineRename(target),
			},
			{ kind: 'separator' },
			{
				kind: 'action',
				id: 'delete',
				label: 'Delete',
				icon: mircadIcons.remove,
				shortcut: 'Del',
				tone: 'danger',
				onSelect: () => requestDeletion(target),
			},
		);
	}
	const anchorEl = options?.anchorEl ?? findTargetButton(target);
	const highlightEl = options?.highlightEl ?? anchorEl?.closest<HTMLElement>('.mircad-tree-row') ?? null;
	treeContextMenu.open({
		x,
		y,
		items,
		label: `${name} actions`,
		anchorEl,
		highlightEl,
		focusFirst: options?.focusFirst,
	});
}

function handleTreeKeydown(event: KeyboardEvent): boolean {
	if (opening || activeRename) return false;
	const targetEl = event.target instanceof Element ? event.target : null;
	if (targetEl?.closest('.mircad-timeline-marker')) return false;
	const inTreePane = Boolean(targetEl && sidebarTreePane.contains(targetEl));
	const onTreeRowButton = Boolean(targetEl?.closest('.tree-item-button'));
	const onTreeAuxButton = inTreePane && Boolean(targetEl?.closest('.tree-eye, .tree-timeline-reset'));
	const onInteractiveOutside = !inTreePane && Boolean(targetEl?.closest('button, a, [role="separator"]'));

	if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
		const target = (inTreePane ? treeTargetFromElement(targetEl) : undefined) ?? (inTreePane ? selectedTreeTarget() : undefined);
		if (!target) return false;
		const anchor = findTargetButton(target);
		const rect = anchor?.getBoundingClientRect();
		if (!rect) return false;
		event.preventDefault();
		openTreeContextMenu(target, rect.left + Math.min(rect.width - 12, 24), rect.bottom + 4, {
			anchorEl: anchor,
			highlightEl: anchor?.closest<HTMLElement>('.mircad-tree-row') ?? null,
			focusFirst: true,
		});
		return true;
	}

	if (event.key === 'Delete' || event.key === 'Backspace') {
		if (event.repeat || event.isComposing || (!inTreePane && (onInteractiveOutside || tool !== 'select'))) return false;
		const target = (inTreePane ? treeTargetFromElement(targetEl) : undefined) ?? selectedTreeTarget();
		if (!target || !requestDeletion(target)) return false;
		event.preventDefault();
		return true;
	}

	if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
		if (!inTreePane && (onInteractiveOutside || tool !== 'select')) return false;
		const direction = event.key === 'ArrowDown' ? 'down'
			: event.key === 'ArrowUp' ? 'up'
			: event.key === 'Home' ? 'first' : 'last';
		if (moveTreeSelection(direction)) {
			event.preventDefault();
			return true;
		}
		return false;
	}

	if (event.key === ' ' || event.code === 'Space') {
		if (onTreeAuxButton) return false;
		if (!inTreePane && (onInteractiveOutside || tool !== 'select')) return false;
		const target = onTreeRowButton ? treeTargetFromElement(targetEl) : selectedTreeTarget();
		if (onTreeRowButton || inTreePane) {
			event.preventDefault();
			if (!event.repeat && target) toggleTreeTargetVisibility(target);
			return true;
		}
		if (target && treeVisibilityGroups[target.kind]) {
			event.preventDefault();
			if (!event.repeat) toggleTreeTargetVisibility(target);
			return true;
		}
		return false;
	}

	if (event.key === 'Enter') {
		if (onTreeAuxButton) return false;
		if (!inTreePane && (onInteractiveOutside || tool !== 'select')) return false;
		const target = onTreeRowButton ? treeTargetFromElement(targetEl) : selectedTreeTarget();
		if (onTreeRowButton) {
			event.preventDefault();
			if (!event.repeat && target) {
				if (tool === 'combine' && target.kind === 'body') pickCombineBody(target.id);
				else editTreeTarget(target);
			}
			return true;
		}
		if (target && (target.kind === 'sketch' || target.kind === 'feature' || target.kind === 'construction')) {
			event.preventDefault();
			if (!event.repeat) editTreeTarget(target);
			return true;
		}
		return false;
	}

	return false;
}

function startInlineRename(target = resolveRenameTarget()): void {
	if (opening || activeRename || !target) return;
	treeContextMenu.close(false);
	const current = targetCurrentName(target);
	const mainBtn = findTargetButton(target);
	const itemEl = mainBtn?.closest<HTMLElement>('.tree-item');
	if (current === undefined || !mainBtn || !itemEl) return;
	const renameRow = document.createElement('div');
	renameRow.className = 'tree-rename-row';
	renameRow.onclick = event => event.stopPropagation();
	renameRow.ondblclick = event => event.stopPropagation();
	const field = document.createElement('input');
	field.type = 'text';
	field.className = 'tree-rename-input';
	field.value = current;
	field.maxLength = 120;
	field.spellcheck = false;
	field.autocomplete = 'off';
	field.setAttribute('aria-label', `Rename ${current}`);
	const session: ActiveRename = {
		target,
		itemEl,
		mainBtn,
		renameRow,
		input: field,
		settled: false,
	};
	field.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			event.preventDefault();
			event.stopPropagation();
			finishInlineRename(true, true);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			finishInlineRename(false, true);
		} else if (event.key === 'F2') {
			event.preventDefault();
			event.stopPropagation();
		}
	});
	field.addEventListener('blur', () => {
		if (updatingTree) return;
		finishInlineRename(true, false);
	});
	activeRename = session;
	attachRenameSession(session, mainBtn);
	itemEl.scrollIntoView({ block: 'nearest' });
	field.focus({ preventScroll: true });
	field.select();
}

function selectModelFeature(feature: Exclude<Feature, UnionFeature>): void {
	if (tool === 'select' && selectedFeatureId === feature.id && !currentUnion && !sceneSelection.length && currentId === undefined) return;
	profileRequestSeq++;
	selectedFeatureId = feature.id;
	selectedEdges = [];
	currentUnion = undefined;
	currentId = undefined;
	sceneSelection = [];
	extrudeFeatureId = undefined;
	profileSelection = [];
	tool = 'select';
	selectedConstructionId = undefined;
	// Keep the button attached so the browser can dispatch a double click on it.
	updateInspector(false);
}

function updateTree(rebuildFeatures = true): void {
	const focus = document.activeElement?.id;
	const selectionStart = activeRename?.input.selectionStart ?? null;
	const selectionEnd = activeRename?.input.selectionEnd ?? null;
	updatingTree = true;
	try {
		bodyTreeSection.hidden = !bodies.length;
		sketchTreeSection.hidden = !project.sketches.length;
		setEye(bodyVisibility, 'bodies', visibility.bodies.group);
		setEye(sketchVisibility, 'sketches', visibility.sketches.group);
		bodyTree.replaceChildren(...bodies.map(body => {
			const name = bodyName(body.id);
			const toolBody = combineDraft?.tools.includes(body.id) ?? false;
			const target = tool === 'shell' ? shellTarget : combineDraft?.target;
			const selected = body.id === target || toolBody
				|| (removeEdit?.selection ?? sceneSelection).some(pick => pick.body === body.id);
			const { item, main } = treeItem(name, 'body', selected);
			main.setAttribute('aria-pressed', String(selected));
			if (toolBody) item.dataset.combineTool = combineOperation.value;
			main.id = `body-item-${body.id}`;
			main.dataset.body = String(body.id);
			main.onclick = () => selectTreeTarget({ kind: 'body', id: body.id });
			return visibleTreeRow(item, 'bodies', body.id, name);
		}));
		const canReuseSketches = !rebuildFeatures && sketchTree.children.length === project.sketches.length
			&& project.sketches.every(sketch => sketchTree.querySelector(`[data-sketch="${sketch.id}"]`) !== null);
		if (canReuseSketches) {
			const selectedId = selectedSketch();
			for (const sketch of project.sketches) {
				const item = sketchTree.querySelector<HTMLElement>(`[data-sketch="${sketch.id}"]`)?.closest<HTMLElement>('.tree-item');
				item?.classList.toggle('selected', sketch.id === selectedId);
			}
		} else {
			sketchTree.replaceChildren(...project.sketches.map(sketch => {
				const plane = sketch.plane ?? defaultPlane;
				const placement = sketch.support ? 'Face' : 'axis' in plane
					? plane.offset ? `${plane.axis} · ${number.format(plane.offset)} mm` : plane.axis
					: 'Plane';
				const selected = sketch.id === selectedSketch();
				const { item, main } = treeItem(sketch.name, 'sketch', selected, placement);
				main.id = `sketch-item-${sketch.id}`;
				main.dataset.sketch = String(sketch.id);
				main.onclick = () => selectTreeTarget({ kind: 'sketch', id: sketch.id });
				return visibleTreeRow(item, 'sketches', sketch.id, sketch.name);
			}));
		}
		const canReuseConstruction = !rebuildFeatures && constructionTree.children.length === project.construction.length
			&& project.construction.every(entry => constructionTree.querySelector(`[data-construction="${entry.id}"]`) !== null);
		if (canReuseConstruction) {
			constructionTreeSection.hidden = !project.construction.length;
			setEye(constructionVisibility, 'construction', visibility.construction.group);
			for (const entry of project.construction) {
				const item = constructionTree.querySelector<HTMLElement>(`[data-construction="${entry.id}"]`)?.closest<HTMLElement>('.tree-item');
				item?.classList.toggle('selected', selectedConstructionId === entry.id);
			}
		} else {
			updateConstructionTree();
		}
		if (rebuildFeatures) {
			updateFeatureTree();
		} else {
			for (const feature of project.features) {
				const item = tree.querySelector<HTMLElement>(`[data-feature="${feature.id}"]`)?.closest<HTMLElement>('.tree-item');
				const selected = featureSelected(feature);
				item?.classList.toggle('selected', selected);
			}
		}
		if (activeRename && !activeRename.settled) {
			const mainBtn = findTargetButton(activeRename.target);
			if (mainBtn && targetCurrentName(activeRename.target) !== undefined) {
				if (!activeRename.renameRow.isConnected) attachRenameSession(activeRename, mainBtn);
				activeRename.input.focus({ preventScroll: true });
				if (selectionStart !== null && selectionEnd !== null) {
					activeRename.input.setSelectionRange(selectionStart, selectionEnd);
				}
			} else {
				activeRename.settled = true;
				activeRename = undefined;
			}
		} else if (focus && /^(bodies-visibility-|sketches-visibility-|construction-visibility-|body-item-|sketch-item-|feature-item-|construction-item-|timeline-marker$|timeline-roll-end$)/.test(focus)) {
			const target = document.getElementById(focus) as HTMLElement | null;
			if (target && !target.hidden) target.focus({ preventScroll: true });
		}
	} finally {
		updatingTree = false;
	}
}

function createTimelineMarkerElement(markerCount: number, total: number): HTMLDivElement {
	const rolledBack = markerCount < total;
	const marker = document.createElement('div');
	marker.id = 'timeline-marker';
	marker.className = 'mircad-timeline-marker';
	marker.setAttribute('role', 'slider');
	marker.setAttribute('aria-orientation', 'vertical');
	marker.setAttribute('aria-label', 'Timeline rollback marker');
	marker.setAttribute('aria-valuemin', '0');
	marker.setAttribute('aria-valuemax', String(total));
	marker.setAttribute('aria-valuenow', String(markerCount));
	marker.tabIndex = 0;
	marker.toggleAttribute('data-rolled-back', rolledBack);
	marker.title = rolledBack
		? 'Drag to move timeline marker · Double-click to roll to end'
		: 'Drag up to roll back timeline';

	let drag: {
		pointerId: number;
		rows: HTMLElement[];
		midpoints: number[];
		slotY: number[];
		markerCenterY: number;
		initialCount: number;
		previewCount: number;
		moved: boolean;
	} | undefined;

	const placePreview = (slot: number) => {
		if (!drag) return;
		drag.previewCount = slot;
		const offsetY = Math.round(drag.slotY[slot] - drag.markerCenterY);
		marker.style.transform = offsetY ? `translateY(${offsetY}px)` : '';
		marker.toggleAttribute('data-rolled-back', slot < drag.rows.length);
		marker.setAttribute('aria-valuenow', String(slot));
		const editIdx = editingFeatureIndex();
		drag.rows.forEach((row, index) => {
			row.toggleAttribute('data-rolled-back', (editIdx >= 0 && index > editIdx) || index >= slot);
		});
	};

	const onWindowPointerMove = (event: PointerEvent) => {
		if (!drag || event.pointerId !== drag.pointerId) return;
		let slot = 0;
		while (slot < drag.midpoints.length && event.clientY > drag.midpoints[slot]) slot++;
		if (slot !== drag.previewCount) {
			drag.moved = true;
			placePreview(slot);
		}
	};

	const finishDrag = (commit: boolean, pointerId?: number) => {
		if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return;
		const state = drag;
		drag = undefined;
		window.removeEventListener('pointermove', onWindowPointerMove);
		window.removeEventListener('pointerup', onWindowPointerUp);
		window.removeEventListener('pointercancel', onWindowPointerCancel);
		window.removeEventListener('blur', onWindowBlur);
		marker.style.transform = '';
		marker.classList.remove('is-dragging');
		tree.classList.remove('is-dragging-timeline');
		if (marker.hasPointerCapture(state.pointerId)) {
			try {
				marker.releasePointerCapture(state.pointerId);
			} catch {
				// Ignore if capture was already released.
			}
		}
		if (commit && state.moved && state.previewCount !== state.initialCount) {
			setTimelineMarkerCount(state.previewCount);
		} else if (state.moved) {
			updateFeatureTree();
		}
	};

	const onWindowPointerUp = (event: PointerEvent) => finishDrag(true, event.pointerId);
	const onWindowPointerCancel = (event: PointerEvent) => finishDrag(false, event.pointerId);
	const onWindowBlur = () => finishDrag(false);

	marker.addEventListener('pointerdown', event => {
		if (event.button !== 0 || !editorReady || opening) return;
		const rows = Array.from(tree.querySelectorAll<HTMLElement>('.mircad-tree-row'));
		if (!rows.length) return;
		event.preventDefault();
		treeContextMenu.close(false);
		const rowRects = rows.map(row => row.getBoundingClientRect());
		const markerRect = marker.getBoundingClientRect();
		const markerCenterY = markerRect.top + markerRect.height / 2;
		const midpoints = rowRects.map(rect => rect.top + rect.height / 2);
		const slotY: number[] = [];
		for (let i = 0; i <= rowRects.length; i++) {
			if (i === markerCount) slotY.push(markerCenterY);
			else if (i === 0) slotY.push(rowRects[0].top);
			else if (i === rowRects.length) slotY.push(rowRects[rowRects.length - 1].bottom);
			else slotY.push((rowRects[i - 1].bottom + rowRects[i].top) / 2);
		}
		drag = {
			pointerId: event.pointerId,
			rows,
			midpoints,
			slotY,
			markerCenterY,
			initialCount: markerCount,
			previewCount: markerCount,
			moved: false,
		};
		try {
			marker.setPointerCapture(event.pointerId);
		} catch {
			// Window listeners handle tracking even without pointer capture.
		}
		marker.classList.add('is-dragging');
		tree.classList.add('is-dragging-timeline');
		window.addEventListener('pointermove', onWindowPointerMove);
		window.addEventListener('pointerup', onWindowPointerUp);
		window.addEventListener('pointercancel', onWindowPointerCancel);
		window.addEventListener('blur', onWindowBlur);
	});

	marker.addEventListener('lostpointercapture', event => finishDrag(true, event.pointerId));
	marker.addEventListener('dblclick', event => {
		event.preventDefault();
		event.stopPropagation();
		if (isTimelineRolledBack()) setTimelineMarkerCount(project.features.length);
	});
	marker.addEventListener('keydown', event => {
		if (!editorReady || opening) return;
		if (event.key === 'ArrowUp') {
			event.preventDefault();
			event.stopPropagation();
			setTimelineMarkerCount(markerCount - 1);
		} else if (event.key === 'ArrowDown') {
			event.preventDefault();
			event.stopPropagation();
			setTimelineMarkerCount(markerCount + 1);
		} else if (event.key === 'Home') {
			event.preventDefault();
			event.stopPropagation();
			setTimelineMarkerCount(0);
		} else if (event.key === 'End') {
			event.preventDefault();
			event.stopPropagation();
			setTimelineMarkerCount(total);
		}
	});
	marker.addEventListener('contextmenu', event => {
		event.preventDefault();
		event.stopPropagation();
		if (!isTimelineRolledBack() || !editorReady || opening) return;
		treeContextMenu.open({
			x: event.clientX,
			y: event.clientY,
			label: 'Timeline marker actions',
			anchorEl: marker,
			items: [{
				kind: 'action',
				id: 'roll-to-end',
				label: 'Roll timeline marker to end',
				icon: mircadIcons.timelineMarker,
				onSelect: () => setTimelineMarkerCount(project.features.length),
			}],
		});
	});
	return marker;
}

function updateFeatureTree(): void {
	normalizeTimelineMarker();
	tree.classList.remove('is-dragging-timeline');
	const rows: HTMLElement[] = [];
	const editIndex = editingFeatureIndex();
	const markerCount = timelineActiveCount();
	const total = project.features.length;
	const rolledBackByMarker = markerCount < total;
	timelineRollEnd.hidden = !rolledBackByMarker;
	timelineRollEnd.disabled = !editorReady || Boolean(opening);
	project.features.forEach((saved, index) => {
		const feature = resolveFeature(saved, parameterValues).feature;
		const label = featureName(saved, index);
		const selected = featureSelected(saved);
		const blocked = blockedFeatures.get(feature.id)
			?? (kernelBlockedFillets.includes(feature.id)
				? (feature.kind === 'chamfer' ? missingChamferEdge : feature.kind === 'pull' ? missingPullFace : feature.kind === 'shell' ? missingShellFace : feature.kind === 'draft' ? missingDraftFace : feature.kind === 'move' ? missingMoveFace : missingFilletEdge)
				: undefined);
		const status = feature.suppressed ? 'Suppressed' : blocked ? 'Blocked' : undefined;
		let entry: { item: HTMLDivElement; main: HTMLButtonElement };
		if (feature.kind === 'union' || feature.kind === 'combine') {
			entry = treeItem(label, 'combine', selected, status ?? bodyName(feature.target));
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'fillet') {
			entry = treeItem(label, 'fillet', selected, status ?? filletDetail(feature.parameters));
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'chamfer') {
			entry = treeItem(label, 'chamfer', selected, status ?? chamferDetail(feature.parameters));
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'draft') {
			entry = treeItem(label, 'draft', selected, status ?? `${number.format(feature.angle)}°`);
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'move') {
			const dist = Math.hypot(...feature.translation);
			const maxRot = Math.max(...feature.rotation.map(Math.abs));
			const parts: string[] = [];
			if (dist >= 1e-6) parts.push(`${number.format(dist)} mm`);
			if (maxRot >= 1e-6) parts.push(`${number.format(maxRot)}°`);
			if (feature.createCopy) parts.push('Copy');
			entry = treeItem(label, 'move', selected, status ?? (parts.join(' · ') || undefined));
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'remove') {
			entry = treeItem(label, 'remove', selected, status ?? removeSelectionLabel(feature.selection));
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'shell') {
			const thickness = (feature.direction === 'outside' ? 0 : feature.insideThickness)
				+ (feature.direction === 'inside' ? 0 : feature.outsideThickness);
			entry = treeItem(label, 'shell', selected, status ?? `${number.format(thickness)} mm`);
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'pull') {
			entry = treeItem(label, 'pull', selected, status ?? `${number.format(feature.distance)} mm`);
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'revolution') {
			const sweep = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2)?.sweepAngle;
			entry = treeItem(label, 'revolve', selected, status ?? (sweep === undefined ? undefined : `${number.format(sweep)}°`));
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'loft') {
			const detail = `${feature.sources.length} profiles`;
			entry = treeItem(label, 'loft', selected, status ?? detail);
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'primitive' || feature.kind === 'pipe') {
			entry = treeItem(label, primitiveKind(feature), selected, status);
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else if (feature.kind === 'sweep') {
			entry = treeItem(label, 'sweep', selected, status);
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		} else {
			const detail = feature.taperAngle ? `${number.format(feature.depth)} mm · ${number.format(feature.taperAngle)}°` : `${number.format(feature.depth)} mm`;
			entry = treeItem(label, 'extrude', selected, status ?? detail);
			entry.main.onclick = () => selectTreeTarget({ kind: 'feature', id: feature.id });
		}
		entry.main.id = `feature-item-${feature.id}`;
		entry.main.dataset.feature = String(feature.id);
		if (blocked) entry.main.title = blocked;
		const rowRolledBack = (editIndex >= 0 && index > editIndex) || index >= markerCount;
		rows.push(featureTreeRow(entry.item, saved, rowRolledBack));
	});
	if (total > 0) {
		rows.splice(markerCount, 0, createTimelineMarkerElement(markerCount, total));
	}
	tree.replaceChildren(...rows);
}

function syncExtrudeGizmo(): void {
	if (!view) return;
	if (tool !== 'extrude' || !profileSelection.length || opening) {
		view.setExtrudeGizmo(undefined);
		if (tool !== 'move' && tool !== 'construct') view.setTransformGizmo(undefined);
		return;
	}
	const basePlane = profileSelection[0].plane;
	const profiles = profileSelection.map(item =>
		reprojectProfile(item.kind === 'profile' ? item.region.profile : item.profile, item.plane, basePlane));
	const selectedProfiles = profileSelection
		.filter((item): item is Extract<ProfileSelectionItem, { kind: 'profile' }> => item.kind === 'profile')
		.map(item => ({ sketchId: item.sketchId, regionIndex: item.regionIndex }));
	const selectedFaces = profileSelection.flatMap(item => {
		if (item.kind !== 'face') return [];
		const match = findBodyPickForFace(item.face);
		return match ? [match] : [];
	});
	view.setExtrudeGizmo({
		plane: basePlane,
		profiles,
		direction: extrudeDirection.value as ExtrudeDirection,
		signedDistance: fieldNumber(depth) || 0,
		distance2: Math.max(0, fieldNumber(extrudeDistance2) || 0),
		taperAngle: Math.max(-89, Math.min(89, fieldNumber(taperAngle) || 0)),
		taperAngle2: Math.max(-89, Math.min(89, fieldNumber(extrudeTaper2) || 0)),
		offset: fieldNumber(extrudeOffset) || 0,
		isCut: operation.value === 'cut',
		selectedProfiles,
		selectedFaces,
	});
}

function holdToolPreview(kind: ToolPreviewKind, options?: { hiddenTools?: readonly number[] }): void {
	previewHold = true;
	view?.holdToolPreview(kind, options);
}

function clearPreviewHold(rerender = false): void {
	if (!previewHold) return;
	previewHold = false;
	view?.releaseHeldPreviews(rerender);
}

function updateInspector(rebuildFeatures = true): void {
	if (tool !== 'select' && previewHold) clearPreviewHold(false);
	if (selectedConstructionId !== undefined && !constructionEntry(selectedConstructionId)) selectedConstructionId = undefined;
	const constructing = tool === 'construct';
	if (!constructing) constructionDraft = undefined;
	if (tool !== 'primitive') primitiveDraft = undefined;
	primitiveSettings.hidden = !primitiveDraft || Boolean(opening);
	for (const { kind, control } of primitiveTools) {
		const pressed = primitiveDraft?.kind === kind;
		control.disabled = !editorReady || Boolean(opening) || !view;
		control.classList.toggle('active', pressed);
		control.setAttribute('aria-pressed', String(pressed));
	}
	const combining = tool === 'combine';
	if (!combining) combineDraft = undefined;
	if (tool !== 'select' && !constructing) selectedConstructionId = undefined;
	constructionSettings.hidden = !constructing || Boolean(opening);
	element('construction-actions').hidden = constructing || selectedConstructionId === undefined || Boolean(opening);
	for (const [index, control] of constructionToolButtons.entries()) {
		const pressed = constructing && constructionDraft !== undefined && constructionModes[constructionDraft.mode].kind === constructionTools[index];
		control.disabled = !editorReady || Boolean(opening) || !view;
		control.classList.toggle('active', pressed);
		control.setAttribute('aria-pressed', String(pressed));
	}
	const sketch = currentSketch();
	for (const control of [newSketch, newDocument, open, parametersButton]) control.disabled = !editorReady || Boolean(opening);
	extrudeTool.disabled = revolveTool.disabled = loftTool.disabled = sweepTool.disabled = filletTool.disabled = chamferTool.disabled = pullTool.disabled = shellTool.disabled = draftTool.disabled = moveTool.disabled = !editorReady || Boolean(opening);
	combineTool.disabled = !editorReady || Boolean(opening) || (!combining && (bodies.length < 2 || solidRevision !== revision));
	const revolving = tool === 'revolve';
	const lofting = tool === 'loft';
	const sweeping = tool === 'sweep';
	const filleting = tool === 'fillet';
	const chamfering = tool === 'chamfer';
	const pulling = tool === 'pull';
	const shelling = tool === 'shell';
	const drafting = tool === 'draft';
	const moving = tool === 'move';
	const removing = tool === 'remove';
	if (!removing) removeEdit = undefined;
	removeTool.disabled = !editorReady || Boolean(opening) || (!removing && !bodies.length);
	removeSettings.hidden = !removing;
	filletSettings.hidden = !filleting;
	chamferSettings.hidden = !chamfering;
	pullSettings.hidden = !pulling;
	shellSettings.hidden = !shelling;
	draftSettings.hidden = !drafting;
	moveSettings.hidden = !moving;
	revolutionSettings.hidden = !revolving;
	loftSettings.hidden = !lofting;
	sweepSettings.hidden = !sweeping;
	const extruding = tool === 'extrude';
	const pickingSketchPlane = tool === 'sketch';
	if (!pickingSketchPlane) sketchPlaneEdit = undefined;
	newSketchSettings.hidden = !pickingSketchPlane || Boolean(opening);
	sketchPlaneTitle.textContent = sketchPlaneEdit ? `Change Plane of ${sketchPlaneEdit.name}` : 'New Sketch';
	extrusionSettings.hidden = !extruding;
	const count = profileSelection.length;
	extrudeProfilesStatus.textContent = count ? `${count} selected` : 'Select';
	extrudeProfilesStatus.classList.toggle('empty', count === 0);
	extrudeClearProfiles.hidden = count === 0;
	extrude.textContent = currentExtrusion() ? 'Update' : 'Extrude';
	unionSettings.hidden = tool !== 'select' || !currentUnion;
	combineSettings.hidden = !combining;
	parametersButton.disabled = !editorReady || Boolean(opening);
	save.disabled = !editorReady || Boolean(opening) || project.sketches.some(sketch => sketch.snapshot === undefined);
	const key = pickedFace();
	reattach.disabled = Boolean(opening);
	const index = sketchFeatureIndex(currentId);
	const owner = key ? project.features.findIndex(feature => feature.id === key.feature) : -1;
	reattach.hidden = !key || !sketch?.support || owner < 0 || (index >= 0 && owner >= index);
	updateUnionButton();
	syncExtrudeOperation();
	updateExtrudeButton();
	updateHistoryButtons();
	for (const [control, pressed] of [[extrudeTool, extruding], [revolveTool, revolving], [loftTool, lofting], [sweepTool, sweeping], [filletTool, filleting], [chamferTool, chamfering], [pullTool, pulling], [shellTool, shelling], [draftTool, drafting], [moveTool, moving], [removeTool, removing], [combineTool, combining], [newSketch, pickingSketchPlane && !sketchPlaneEdit]] as const) {
		control.classList.toggle('active', pressed);
		control.setAttribute('aria-pressed', String(pressed));
	}
	const movePickMode: ViewportPickMode = moveEdit && moveEdit.pickSlot !== 'selection'
		? 'movePoint'
		: moveEdit?.object === 'faces' ? 'moveFace' : 'moveBody';
	const primitivePickMode: ViewportPickMode = primitiveDraft?.kind === 'pipe' ? 'sweepPath'
		: primitiveDraft?.pickingProfile ? 'sketch' : 'construction';
	const pickMode: ViewportPickMode = opening ? 'none' : primitiveDraft ? primitivePickMode : removing ? 'remove' : constructing ? 'construction' : pickingSketchPlane ? 'sketch' : extruding ? 'extrude' : lofting ? 'loft' : sweeping ? (pickingSweepPath ? 'sweepPath' : 'sweep') : revolving ? (pickingAxis ? 'axis' : 'revolve') : (filleting || chamfering) ? 'edge' : pulling ? 'pull' : shelling ? 'shell' : drafting ? (draftEdit?.pickingPlane ? 'draftPlane' : 'draft') : moving ? movePickMode : combining ? 'combine' : 'select';
	const sketchId = selectedSketch();
	if (sketchId === undefined) {
		selectedRegions = undefined;
		selectedSketchLine = undefined;
	} else if (selectedSketchLine !== undefined) {
		if (!sketch || !visibility.sketches.group || visibility.sketches.hidden.has(sketchId)
			|| !sketchAxis(states.get(sketchId), selectedSketchLine, sketchProjection(sketch))) selectedSketchLine = undefined;
	} else if (typeof selectedRegions === 'number') {
		const state = states.get(sketchId);
		if (!visibility.sketches.group || visibility.sketches.hidden.has(sketchId) || state?.projectionError
			|| !state?.regions[selectedRegions] || !sketch || !sketchPlaneFrame(sketch)) selectedRegions = undefined;
	}
	view?.setEdgeSelection(tool === 'fillet' ? filletEdges : tool === 'chamfer' ? chamferEdges : selectedEdges);
	const picks = removeEdit ? syncRemove(removeEdit) : combining && combineDraft?.target !== undefined
		? [{ body: combineDraft.target }]
		: moving && moveEdit?.object === 'bodies'
			? moveEdit.bodies.map(body => ({ body }))
			: sceneSelection;
	view?.setSelection(picks, sketchId, pickMode, pickMode === 'select' ? selectedRegions : undefined,
		pickMode === 'select' ? selectedSketchLine : undefined);
	syncCombine();
	updateSketchViewport();
	syncExtrudeGizmo();
	syncRevolve();
	syncLoft();
	syncSweep();
	syncPrimitive();
	syncFillet();
	syncChamfer();
	syncPull();
	syncShell();
	syncDraft();
	syncMove();
	featureValueControls.refresh();
	syncBodyMaterialPanel();
	refreshConstruction();
	updateTree(rebuildFeatures);
	syncFeatureRollback();
}

function sameScenePick(a: BodyPick, b: BodyPick): boolean {
	return a.body === b.body && a.face === b.face;
}

function selectScenePicks(next: readonly BodyPick[], keepEdges = false): void {
	if (tool !== 'select') return;
	commitMaterialHistory();
	selectedConstructionId = undefined;
	if (!keepEdges) selectedEdges = [];
	sceneSelection = next;
	selectedRegions = undefined;
	selectedFeatureId = undefined;
	currentUnion = undefined;
	extrudeFeatureId = undefined;
	profileSelection = [];
	updateUnion();
	updateInspector();
}

function selectModelTarget(
	target: ModelSelectionTarget | undefined,
	mode: SelectionMode = 'replace',
	initial: readonly BodyPick[] = sceneSelection,
): void {
	if (tool === 'combine') {
		if (target?.kind === 'face') pickCombineBody(target.pick.body);
		return;
	}
	if (tool === 'remove') {
		if (target?.kind === 'face') pickRemove(target.pick);
		return;
	}
	if (target?.kind === 'profile') {
		chooseSketch(target.sketchId, target.regionIndex);
	} else if (target?.kind === 'line') {
		chooseSketch(target.sketchId, undefined, target.line);
	} else if (target?.kind === 'face') {
		const pick = target.pick;
		const present = initial.some(other => sameScenePick(other, pick));
		if (mode === 'add' && present && initial === sceneSelection) return;
		selectScenePicks(mode === 'replace' ? [pick]
			: !present ? [...initial, pick]
			: mode === 'toggle' ? initial.filter(other => !sameScenePick(other, pick)) : initial);
	} else {
		currentId = undefined;
		selectScenePicks([]);
	}
}

function pickSketchTarget(target: SketchPickTarget): void {
	if (tool === 'primitive') {
		pickPrimitiveProfile(target);
		return;
	}
	if (tool !== 'sketch' || !editorReady || opening) return;
	const place = (support: FaceKey | null, plane?: ProfilePlane) => {
		if (sketchPlaneEdit) void changeSketchPlane(sketchPlaneEdit, support, plane);
		else addSketch(support, plane);
	};
	if (target.kind === 'plane') {
		const axis = target.axis;
		place(null, axis === 'XZ' ? { axis, offset: 0, z_up: true } : { axis, offset: 0 });
		return;
	}
	if (target.kind === 'construction') {
		const geometry = constructionResolver().item(target.id)?.geometry;
		if (geometry?.kind === 'plane') place(null, geometry.plane);
		else show('The construction plane is unavailable.', true);
		return;
	}
	const body = bodies.find(entry => entry.id === target.pick.body);
	const key = planarFaceKey(body, target.pick.face);
	if (key) place(key);
	else show('Select an origin plane, construction plane or planar face.', true);
}

function profileFeatureId(): number | undefined {
	if (tool === 'primitive') return primitiveDraft?.feature?.id;
	if (tool === 'revolve') return revolveFeatureId;
	if (tool === 'loft') return loftFeatureId;
	if (tool === 'sweep') return sweepFeatureId;
	return extrudeFeatureId;
}

function profileSteps(): ModelStep[] {
	const index = featureIndexById(profileFeatureId());
	if (index < 0) return builtSteps;
	const earlier = new Set(project.features.slice(0, index).map(feature => feature.id));
	return builtSteps.filter(step => earlier.has(step.id));
}

function canReferenceProfileFeature(featureId: number): boolean {
	const idx = featureIndexById(profileFeatureId());
	const limit = idx < 0 ? timelineActiveCount() : idx;
	return project.features.slice(0, limit).some(f => f.id === featureId);
}

function setDefaultsForFirstExtrudePick(preferredBodyId: number | undefined): void {
	if (extrudeFeatureId !== undefined) return;
	const candidates = extrusionTargets();
	if (!extrudeOperationManual) {
		operation.value = candidates.length ? 'join' : 'new';
	}
	const target = preferredBodyId && candidates.includes(preferredBodyId)
		? preferredBodyId
		: candidates.length === 1 ? candidates[0] : undefined;
	setExtrusionTargets(candidates, target);
}

function setDefaultsForFirstSketchProfilePick(preferredBodyId: number | undefined): void {
	if (tool === 'extrude') {
		setDefaultsForFirstExtrudePick(preferredBodyId);
	} else if (tool === 'loft') {
		if (loftFeatureId === undefined && !loftOperationManual) setLoftTargets(preferredBodyId);
	} else if (tool === 'sweep') {
		if (sweepFeatureId === undefined && !sweepOperationManual) setSweepTargets(preferredBodyId);
	} else if (revolveFeatureId === undefined && !revolveOperationManual) {
		setRevolveTargets(preferredBodyId);
	}
}

function addSketchProfiles(sketchId: number, selection: SketchRegionSelection): boolean {
	const sketch = project.sketches.find(entry => entry.id === sketchId);
	const state = states.get(sketchId);
	const plane = sketch ? sketchPlaneFrame(sketch) : undefined;
	if (!sketch || !state?.regions.length || state.projectionError || !plane) return false;
	if (selection !== 'all' && !state.regions[selection]) return false;
	if (sketch.support && !canReferenceProfileFeature(sketch.support.feature)) {
		show('Choose a sketch supported by an earlier operation.', true);
		return false;
	}
	const activePlane = profileSelection[0]?.plane;
	if (tool !== 'loft' && activePlane && !coplanarPlanes(plane, activePlane)) {
		show('All selected profiles must lie on the same plane. Clear selection to switch planes.', true);
		return false;
	}
	const wasEmpty = profileSelection.length === 0;
	const indices = selection === 'all'
		? (tool === 'loft' ? [0] : Array.from(state.regions.keys()))
		: [selection];
	for (const regionIndex of indices) {
		profileSelection.push({ kind: 'profile', sketchId, regionIndex, plane, region: state.regions[regionIndex] });
	}
	if (wasEmpty) {
		const support = sketch.support;
		const owner = support ? findBodyPickForFace(support) : undefined;
		setDefaultsForFirstSketchProfilePick(owner?.body);
	}
	return true;
}

async function pickProfileTarget(target: ModelPickTarget): Promise<void> {
	if ((tool !== 'extrude' && tool !== 'revolve' && tool !== 'loft' && tool !== 'sweep') || !editorReady || opening) return;
	const activeTool = tool;
	const seq = ++profileRequestSeq;
	if (target.kind === 'profile') {
		const index = profileSelection.findIndex(item =>
			item.kind === 'profile' && item.sketchId === target.sketchId && item.regionIndex === target.regionIndex);
		if (index >= 0) profileSelection.splice(index, 1);
		else if (addSketchProfiles(target.sketchId, target.regionIndex)) showProfileHint();
		else return;
		updateInspector();
		return;
	}

	const body = bodies.find(entry => entry.id === target.pick.body);
	const key = planarFaceKey(body, target.pick.face);
	if (!body || !key) {
		show('Select a sketch profile or a planar face.', true);
		return;
	}
	const existingIndex = profileSelection.findIndex(item =>
		item.kind === 'face' && sameFace(item.face, key));
	if (existingIndex >= 0) {
		const wasFirstFace = existingIndex === profileSelection.findIndex(item => item.kind === 'face');
		profileSelection.splice(existingIndex, 1);
		if (activeTool === 'revolve' && wasFirstFace) setRevolveProfileDefaults();
		else if (activeTool === 'loft' && wasFirstFace) setLoftProfileDefaults();
		else if (activeTool === 'sweep' && wasFirstFace) setSweepProfileDefaults();
		updateInspector();
		return;
	}
	if (!canReferenceProfileFeature(key.feature)) {
		show('Choose a face created by an earlier operation.', true);
		return;
	}
	try {
		const projected = await askProjection(key, profileSteps());
		if (seq !== profileRequestSeq || tool !== activeTool || opening) return;
		if (!projected.region) {
			show('Could not read the boundary of this face.', true);
			return;
		}
		const activePlane = profileSelection[0]?.plane;
		if (activeTool !== 'loft' && activePlane && !coplanarPlanes(projected.frame, activePlane)) {
			show('All selected profiles must lie on the same plane. Clear selection to switch planes.', true);
			return;
		}
		const wasEmpty = profileSelection.length === 0;
		const wasWithoutFaces = !profileSelection.some(item => item.kind === 'face');
		profileSelection.push({
			kind: 'face',
			face: key,
			bodyId: body.id,
			pick: target.pick,
			plane: projected.frame,
			profile: projected.region,
		});
		if (activeTool === 'revolve' && wasWithoutFaces) setRevolveProfileDefaults();
		else if (activeTool === 'loft' && wasWithoutFaces) setLoftProfileDefaults();
		else if (activeTool === 'sweep' && wasWithoutFaces) setSweepProfileDefaults();
		else if (activeTool === 'extrude' && wasEmpty) setDefaultsForFirstExtrudePick(body.id);
		updateInspector();
		showProfileHint();
	} catch (error) {
		if (seq !== profileRequestSeq) return;
		show(error instanceof Error ? error.message : String(error), true);
	}
}

function handleExtrudeDistance(side: ExtrudeSide, distance: number): void {
	if (tool !== 'extrude' || !profileSelection.length) return;
	if (side === 2 && extrudeDirection.value !== 'two') return;
	const field = side === 1 ? depth : extrudeDistance2;
	const value = side === 1 ? distance : Math.max(0, distance);
	field.value = String(Math.round(value * 1000) / 1000);
	syncExtrusionInputs();
}

function handleExtrudeTaper(side: ExtrudeSide, angle: number): void {
	if (tool !== 'extrude' || !profileSelection.length) return;
	const field = side === 1 ? taperAngle : extrudeTaper2;
	field.value = String(angle);
	syncExtrudeOperation();
	updateExtrudeButton();
}

function handleRevolveAngle(angle: number, angle2: number, commit: boolean): void {
	if (tool !== 'revolve' || !profileSelection.length || !revolveAxis) return;
	revolveAngle.value = String(angle);
	if (revolveDirection.value === 'two') {
		revolveAngle2.value = String(angle2);
	}
	syncRevolve(commit);
}

function handleChamferChange(parameters: ChamferParameters, commit: boolean): void {
	if (tool !== 'chamfer' || !chamferEdges.length) return;
	writeChamferParameters(parameters);
	syncChamfer(commit);
}

function handleFilletChange(parameters: FilletParameters, commit: boolean): void {
	if (tool !== 'fillet' || !filletEdges.length) return;
	writeFilletParameters(parameters);
	syncFillet(commit);
}

function handlePullChange(distance: number, commit: boolean): void {
	if (tool !== 'pull' || !pullFaces.length) return;
	pullDistance.value = String(distance);
	syncPull(commit);
}

function bodyOptions(control: HTMLSelectElement, ids: number[], selected: number | null | undefined, prompt: string): void {
	control.replaceChildren(new Option(prompt, ''), ...ids.map(id => new Option(bodyName(id), String(id))));
	control.value = selected !== undefined && selected !== null && ids.includes(selected) ? String(selected) : '';
}

function unionBodies(): number[] {
	const feature = currentUnion;
	if (!feature) return bodies.map(body => body.id);
	return bodyIdsBefore(project, project.features.indexOf(feature), splitBodiesByFeature);
}

function updateUnion(): void {
	const ids = unionBodies();
	const target = currentUnion?.target ?? primaryScenePick()?.body;
	bodyOptions(unionTarget, ids, target, 'Choose a target');
	const candidates = ids.filter(id => id !== target);
	bodyOptions(unionSource, candidates, currentUnion?.source ?? candidates[0], 'Choose a body to merge');
	unionButton.textContent = currentUnion ? 'Update Union' : 'Union';
	updateUnionButton();
}

function updateUnionButton(): void {
	unionButton.disabled = Boolean(opening) || !currentUnion
		|| unionTarget.value === '' || unionSource.value === '' || unionTarget.value === unionSource.value;
}

function beginCombine(feature?: CombineFeature): void {
	if (!editorReady || opening || (tool === 'combine' && combineDraft?.feature === feature)) return;
	if (!feature && (bodies.length < 2 || solidRevision !== revision)) return;
	const preselected = [...new Set(sceneSelection.map(pick => pick.body))];
	const target = feature?.target ?? preselected[0];
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedEdges = [];
	selectedFeatureId = feature?.id;
	profileSelection = [];
	sceneSelection = [];
	tool = 'combine';
	combineDraft = { feature, target, tools: [...(feature?.tools ?? preselected.slice(1))], picking: target === undefined ? 'target' : 'tools' };
	combineSettings.reset();
	combineOperation.value = feature?.operation ?? 'join';
	combineOffset.value = String(feature?.offset ?? 0);
	restoreFeatureExpressions(feature);
	combineKeepTools.checked = feature?.keepTools ?? false;
	show('Select bodies in the viewport or in the model tree.');
	updateInspector();
}

function combineBaseReady(): boolean {
	if (preparedSequence !== buildSequence) return false;
	return combineDraft?.feature
		? rolledBackFeatureId === combineDraft.feature.id && filletBaseRevision === revision
		: solidRevision === revision;
}

function pickCombineBody(id: number): void {
	const draft = combineDraft;
	if (!draft || opening || !combineBaseReady() || !bodies.some(body => body.id === id)) return;
	if (draft.picking === 'target') {
		draft.target = id;
		draft.tools = draft.tools.filter(tool => tool !== id);
		draft.picking = 'tools';
	} else if (id === draft.target) {
		return;
	} else {
		draft.tools = draft.tools.includes(id) ? draft.tools.filter(tool => tool !== id) : [...draft.tools, id];
	}
	updateInspector(false);
}

function syncCombinePreview(step?: CombineStep): void {
	if (!step) {
		combinePreview = undefined;
		if (!previewHold) view?.setCombinePreview();
		return;
	}
	const key = JSON.stringify([revision, step]);
	if (combinePreview?.key !== key) {
		combinePreview = { key, step, request: ++requestId };
		view?.setCombinePreview();
	}
	if (combinePreviewInFlight || combinePreview.ready !== undefined) return;
	combinePreviewInFlight = true;
	workerSend({ type: 'combine-preview', request: combinePreview.request, steps: builtSteps, step });
}

function receiveCombinePreview(data: Extract<ModelResult, { type: 'combine-preview' }>): void {
	combinePreviewInFlight = false;
	if (combinePreview?.request === data.request) {
		combinePreview.ready = Boolean(data.meshes?.length);
		combinePreview.failure = data.failure;
		view?.setCombinePreview(combinePreview.step.target, data.meshes);
	}
	syncCombine();
}

function syncCombine(): void {
	const draft = combineDraft;
	const operation = combineOperation.value as CombineOperation;
	view?.setCombineTools(draft?.tools ?? [], operation);
	if (!draft) {
		syncCombinePreview();
		return;
	}
	const isCut = operation === 'cut';
	combineOffsetRow.hidden = combineOffset.disabled = !isCut;
	combineTarget.textContent = draft.target === undefined ? 'Select body' : bodyName(draft.target);
	combineTarget.setAttribute('aria-pressed', String(draft.picking === 'target'));
	clearCombineTarget.hidden = draft.target === undefined;
	combineTools.textContent = draft.tools.length ? `${draft.tools.length} selected` : 'Select bodies';
	combineTools.title = draft.tools.map(bodyName).join(', ');
	combineTools.setAttribute('aria-pressed', String(draft.picking === 'tools'));
	clearCombineTools.hidden = !draft.tools.length;
	combineButton.textContent = draft.feature ? 'Update' : 'Combine';
	const available = new Set(bodies.map(body => body.id));
	const offset = isCut ? fieldNumber(combineOffset) : 0;
	const ready = !opening && combineBaseReady() && draft.target !== undefined && available.has(draft.target)
		&& draft.picking === 'tools' && draft.tools.length > 0 && draft.tools.every(id => available.has(id)) && Number.isFinite(offset);
	const needsPreview = operation !== 'join';
	syncCombinePreview(ready && needsPreview && draft.target !== undefined ? {
		kind: 'combine', id: draft.feature?.id ?? newId(), target: draft.target, tools: draft.tools, operation, offset, keepTools: false,
	} : undefined);
	combineButton.disabled = !ready || (needsPreview && combinePreview?.ready !== true);
	const message = draft.picking === 'target' ? 'Select the target in the viewport or tree.'
		: combinePreview?.failure ?? (combinePreview && combinePreview.ready === undefined ? 'Calculating preview…' : '');
	combinePreviewStatus.textContent = message;
	combinePreviewStatus.hidden = !message;
	combinePreviewStatus.toggleAttribute('data-error', Boolean(combinePreview?.failure));
}

function applyCombine(): void {
	const draft = combineDraft;
	if (tool !== 'combine' || !draft || draft.target === undefined || combineButton.disabled) return;
	const existing = draft.feature;
	const operation = combineOperation.value as CombineOperation;
	const feature: CombineFeature = {
		...existing, kind: 'combine', id: existing?.id ?? newId(), target: draft.target, tools: draft.tools,
		operation, offset: operation === 'cut' ? fieldNumber(combineOffset) : 0, keepTools: combineKeepTools.checked,
	};
	saveFeatureExpressions(feature);
	const changed = !existing || existing.target !== feature.target || existing.operation !== feature.operation
		|| JSON.stringify((existing as Feature).expressions) !== JSON.stringify((feature as Feature).expressions)
		|| existing.offset !== feature.offset || existing.keepTools !== feature.keepTools
		|| existing.tools.length !== feature.tools.length || existing.tools.some((id, index) => id !== feature.tools[index]);
	if (changed) {
		const before = checkpoint();
		if (existing) project.features[project.features.indexOf(existing)] = feature;
		else insertFeature(feature);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) {
		holdToolPreview('combine', { hiddenTools: feature.keepTools ? [] : feature.tools });
	}
	selectedFeatureId = feature.id;
	tool = 'select';
	updateInspector();
	if (!existing) void rebuild(feature);
}

function regionReference({ region, regionIndex }: Extract<ProfileSelectionItem, { kind: 'profile' }>): RegionRef {
	return { signature: region.signature, area: region.area, center: profileCentroid2D(region.profile), index: regionIndex };
}

function selectedProfileSources(): ProfileSourceRef[] {
	return profileSelection.map(item => item.kind === 'profile'
		? { kind: 'sketch', sketch: item.sketchId, region: regionReference(item) }
		: { kind: 'face', face: item.face });
}

function revolveParameters() {
	return {
		extent: revolveExtent.value as ExtentType,
		direction: revolveDirection.value as RevolveDirection,
		angle: fieldNumber(revolveAngle),
		angle2: fieldNumber(revolveAngle2),
	};
}

function setRevolveTargets(preferred?: number | null): void {
	const index = featureIndexById(revolveFeatureId);
	const candidates = bodyIdsBefore(project, index < 0 ? timelineActiveCount() : index, splitBodiesByFeature);
	for (const option of Array.from(revolveOperation.options)) option.disabled = option.value !== 'new' && !candidates.length;
	if (!candidates.length) revolveOperation.value = 'new';
	bodyOptions(revolveTarget, candidates, preferred ?? (candidates.length === 1 ? candidates[0] : undefined), 'Choose a target');
}

function setRevolveProfileDefaults(): void {
	if (revolveOperationManual) return;
	const face = profileSelection.find(item => item.kind === 'face');
	revolveOperation.value = face ? 'join' : 'new';
	setRevolveTargets(face?.bodyId);
}

function straightBodyEdge({ body, edge }: EdgePick): [Point3, Point3] | undefined {
	const model = bodies.find(entry => entry.id === body);
	if (!model) return;
	const index = model.edges.findIndex(key => key && sameEdge(key, edge));
	return model.straightEdges[index] ?? undefined;
}

function selectedProfileFaces(): BodyPick[] {
	return sceneSelection.filter(({ body, face }) => {
		if (face === undefined) return false;
		const model = bodies.find(entry => entry.id === body);
		return Boolean(model?.faces[face] || model?.faceAxes[face]?.planar);
	});
}

async function addSelectedProfileFaces(picks: readonly BodyPick[]): Promise<void> {
	const activeTool = tool;
	for (const pick of picks) {
		const sequence = profileRequestSeq + 1;
		await pickProfileTarget({ kind: 'face', pick });
		if (sequence !== profileRequestSeq || tool !== activeTool || opening) return;
	}
}

function beginRevolve(feature?: RevolutionFeature): void {
	if (!editorReady || opening || (!feature && tool === 'revolve' && revolveFeatureId === undefined)) return;
	const useSelection = !feature && tool === 'select';
	const sketchId = useSelection ? selectedSketch() : undefined;
	const regions = useSelection ? selectedRegions : undefined;
	const preselected = useSelection ? selectedProfileFaces() : [];
	const faceIndex = useSelection ? primaryScenePick()?.face : undefined;
	const faceAxis = faceIndex === undefined ? undefined : selectedBody()?.faceAxes[faceIndex];
	let initialAxis: AxisRef | undefined;
	if (sketchId !== undefined && selectedSketchLine !== undefined) {
		initialAxis = { kind: 'line', sketch: sketchId, line: selectedSketchLine };
	} else if (faceAxis && !faceAxis.planar) {
		initialAxis = { kind: 'face', face: faceAxis.key };
	} else if (useSelection && selectedEdges.length === 1 && straightBodyEdge(selectedEdges[0])) {
		initialAxis = { kind: 'edge', ...selectedEdges[0] };
	}
	const sequence = ++profileRequestSeq;
	tool = 'revolve';
	sceneSelection = [];
	currentUnion = undefined;
	selectedFeatureId = revolveFeatureId = feature?.id;
	profileSelection = [];
	revolveAxis = feature?.axis ?? initialAxis;
	revolveAxisSource.value = 'auto';
	view?.setAxisPickSource('auto');
	revolveOperationManual = Boolean(feature);
	revolveExtent.value = feature?.extent ?? 'partial';
	previousRevolveDirection = feature?.direction ?? 'one';
	revolveDirection.value = previousRevolveDirection;
	revolveAngle.value = String(feature?.angle ?? 360);
	revolveAngle2.value = String(feature?.angle2 ?? 0);
	restoreFeatureExpressions(feature);
	revolveOperation.value = feature?.operation ?? 'new';
	setRevolveTargets(feature?.target ?? preselected[0]?.body);
	const addedProfiles = sketchId !== undefined && regions !== undefined && addSketchProfiles(sketchId, regions);
	pickingAxis = !revolveAxis && Boolean(addedProfiles || preselected.length);
	updateInspector();
	if (feature) {
		void activeRebuild.then(() => {
			if (sequence !== profileRequestSeq || tool !== 'revolve' || revolveFeatureId !== feature.id || opening) return;
			return loadProfileSelection(feature, sequence);
		});
	} else if (preselected.length) {
		void addSelectedProfileFaces(preselected);
	}
	showProfileHint();
}

function showProfileHint(): void {
	if (tool === 'extrude') show(extrudeDragHint);
	else if (tool === 'loft') {
		if (!profileSelection.length) show('Select two or more sketch profiles or planar faces in order. Alt-click to pick a face through a sketch.');
		else if (profileSelection.length === 1) show('Select at least one more profile or planar face on a different plane.');
		else show('Select more profiles, reorder them in the list, or apply Loft.');
	}
	else if (tool === 'sweep') {
		if (pickingSweepPath) show(sweepPath.length
			? 'Click sketch curves or body edges to add/remove path segments, or apply Sweep.'
			: 'Select a sketch curve or body edge for the sweep path. Alt-click to pick a body edge behind a sketch.');
		else if (!profileSelection.length) show('Select one or more sketch profiles or planar faces, then click Path.');
		else if (!sweepPath.length) show('Click Path to select the sweep trajectory.');
		else show('Adjust Orientation, Twist or End Scale, then apply Sweep.');
	}
	else if (pickingAxis && !revolveAxis) {
		if (revolveAxisSource.value === 'face') show('Click a body face. For a parallel planar face, click near the straight edge to use.');
		else if (revolveAxisSource.value === 'line') show('Click a straight sketch line.');
		else show('Select a straight sketch line or a body face.');
	}
	else if (!profileSelection.length) show(pickingAxis ? 'Click Profiles to select sketch regions or planar faces.'
		: 'Select profiles or planar faces. Alt-click to pick a face through a sketch.');
	else if (!revolveAxis) show('Click Axis to select the axis of rotation.');
	else if (revolveExtent.value === 'partial') show('Drag the 3D angle handle or adjust the angles, then apply Revolve.');
	else show('Apply Revolve to create a full turn.');
}

function pickRevolveAxis(target: AxisPick): void {
	if (tool !== 'revolve' || !pickingAxis || opening) return;
	if (target.kind === 'line') {
		const sketch = project.sketches.find(sketch => sketch.id === target.sketchId);
		if (!sketch || !sketchAxis(states.get(sketch.id), target.line, sketchProjection(sketch))) return;
		if (sketch.support && !canReferenceProfileFeature(sketch.support.feature)) {
			show('Choose a line supported by an earlier operation.', true);
			return;
		}
		revolveAxis = { kind: 'line', sketch: sketch.id, line: target.line };
	} else {
		const index = target.pick.face;
		const body = bodies.find(body => body.id === target.pick.body);
		const axis = index === undefined ? undefined : body?.faceAxes[index];
		if (!axis) {
			show('This face has no usable axis. Choose a planar face or a face with an axis of revolution.', true);
			return;
		}
		if (!canReferenceProfileFeature(axis.key.feature)) {
			show('Choose an axis face created by an earlier operation.', true);
			return;
		}
		revolveAxis = { kind: 'face', face: axis.key,
			...(axis.planar ? { intersection: true, ...(target.boundary ? { boundary: target.boundary } : {}) } : {}),
		};
	}
	updateInspector();
	showProfileHint();
}

function updateRevolveButton(): void {
	const targetRequired = revolveOperation.value !== 'new';
	element('revolve-target-row').hidden = !targetRequired;
	revolve.disabled = Boolean(opening) || !revolvePreviewReady || (targetRequired && !revolveTarget.value);
}

function dispatchRevolvePreview(payload: { request: number; steps: ModelStep[]; step: RevolutionStep }): void {
	previewTimer = undefined;
	pendingPreview = undefined;
	previewInFlight = true;
	workerSend({ type: 'revolve-preview', ...payload });
}

function syncRevolve(immediatePreview = false): void {
	const active = tool === 'revolve' && !opening;
	if (!active) {
		view?.setRevolveGizmo(undefined);
		if (previewKey && !previewHold) view?.setRevolvePreview(undefined);
		if (previewKey || revolveAxis || revolveFeatureId !== undefined || pickingAxis) view?.setRevolveSelection([], []);
		if (previewKey) previewRequest++;
		window.clearTimeout(previewTimer);
		previewTimer = undefined;
		pendingPreview = undefined;
		previewKey = '';
		revolvePreviewReady = false;
		revolvePreviewFailed = false;
		revolveAxis = undefined;
		revolveFeatureId = undefined;
		pickingAxis = false;
		return;
	}
	const counts = [profileSelection.length, Number(Boolean(revolveAxis))];
	for (const [index, control] of [revolveProfiles, revolveAxisPicker].entries()) {
		const count = counts[index];
		control.textContent = count ? `${count} selected` : 'Select';
		control.classList.toggle('empty', count === 0);
		control.setAttribute('aria-pressed', String(index === Number(pickingAxis)));
	}
	revolveClearProfiles.hidden = !counts[0];
	revolveClearAxis.hidden = !counts[1];
	revolveAxisSourceRow.hidden = !pickingAxis;
	const partial = revolveExtent.value === 'partial';
	const twoSides = revolveDirection.value === 'two';
	const symmetric = revolveDirection.value === 'symmetric';
	element('revolve-angle-row').hidden = revolveAngle.disabled = !partial;
	element('revolve-angle-2-row').hidden = revolveAngle2.disabled = !partial || !twoSides;
	revolveAngle.min = symmetric ? '0' : '-360';
	revolveAngle.max = symmetric ? '' : '360';
	revolveAngle2.min = '-360';
	revolveAngle2.max = '360';
	const parameters = revolveParameters();
	element('revolve-angle-label').textContent = twoSides ? 'Angle 1' : 'Angle';
	revolveDirection.disabled = !partial;
	revolve.textContent = revolveFeatureId === undefined ? 'Revolve' : 'Update';

	let axis: RevolveAxis | undefined;
	let axisPoints: [Point3, Point3] | undefined;

	if (revolveAxis?.kind === 'line') {
		const { sketch: sketchId, line: lineId } = revolveAxis;
		const sketch = project.sketches.find(sketch => sketch.id === sketchId);
		const plane = sketch && sketchPlaneFrame(sketch);
		const line = sketch && sketchAxis(states.get(sketchId), lineId, sketchProjection(sketch));
		if (line && plane) {
			axisPoints = [sketchPoint(plane, line[0]), sketchPoint(plane, line[1])];
			axis = { kind: 'line', a: axisPoints[0], b: axisPoints[1] };
		}
	} else if (revolveAxis?.kind === 'edge') {
		axis = revolveAxis;
		axisPoints = straightBodyEdge(revolveAxis);
	} else if (revolveAxis?.kind === 'face') {
		const key = revolveAxis.face;
		axis = revolveAxis;
		for (const body of bodies) {
			const face = body.faceAxes.findIndex(axis => axis && sameFace(axis.key, key));
			if (face < 0) continue;
			const size = Math.max(10, ...profileSelection.map(item => item.kind === 'profile' ? Math.sqrt(item.region.area) : 0));
			axisPoints = faceAxisSegment(body.faceAxes[face]!, size, revolveAxis.intersection ? profileSelection[0]?.plane : undefined, revolveAxis.boundary);
			break;
		}
	}
	const profiles = profileSelection.flatMap(item => item.kind === 'profile'
		? [{ kind: 'profile' as const, sketchId: item.sketchId, regionIndex: item.regionIndex }] : []);
	const faces = profileSelection.flatMap(item => {
		if (item.kind !== 'face') return [];
		const match = findBodyPickForFace(item.face);
		return match ? [match] : [];
	});
	view?.setRevolveSelection(profiles, faces, axisPoints, profileSelection[0]?.plane);
	const angles = revolutionAngles(parameters.extent, parameters.direction, parameters.angle, parameters.angle2);
	const first = profileSelection[0];
	let step: RevolutionStep | undefined;
	if (first && axis && angles) {
		step = {
			kind: 'revolution', id: revolveFeatureId ?? newId(),
			support: first.kind === 'face' ? first.face : null, plane: first.kind === 'profile' ? first.plane : undefined,
			profiles: profileSelection.flatMap(item => item.kind === 'profile'
				? [reprojectProfile(item.region.profile, item.plane, first.plane)] : []),
			faces: profileSelection.flatMap(item => item.kind === 'face' ? [item.face] : []),
			axis, ...angles, operation: 'new', target: null,
		};
	}
	const steps = step ? profileSteps() : [];
	const key = step ? JSON.stringify([steps, step]) : '';
	if (key !== previewKey) {
		const request = ++previewRequest;
		previewKey = key;
		revolvePreviewReady = false;
		revolvePreviewFailed = false;
		window.clearTimeout(previewTimer);
		previewTimer = undefined;
		pendingPreview = undefined;
		view?.setRevolvePreview(undefined);
		if (step) {
			const payload = { request, steps, step };
			if (previewInFlight) {
				pendingPreview = payload;
			} else if (immediatePreview === true) {
				dispatchRevolvePreview(payload);
			} else {
				pendingPreview = payload;
				previewTimer = window.setTimeout(() => {
					if (pendingPreview && !previewInFlight) dispatchRevolvePreview(pendingPreview);
				}, 100);
			}
		}
	} else if (immediatePreview === true && pendingPreview && !previewInFlight) {
		window.clearTimeout(previewTimer);
		dispatchRevolvePreview(pendingPreview);
	}
	if (first && axisPoints && partial) {
		const gizmoProfiles = profileSelection.map(item =>
			reprojectProfile(item.kind === 'profile' ? item.region.profile : item.profile, item.plane, first.plane));
		view?.setRevolveGizmo({
			plane: first.plane,
			profiles: gizmoProfiles,
			axisPoints,
			direction: parameters.direction,
			angle: Number.isFinite(parameters.angle) ? parameters.angle : 0,
			angle2: Number.isFinite(parameters.angle2) ? parameters.angle2 : 0,
			isCut: revolveOperation.value === 'cut',
			previewBlocked: revolvePreviewFailed,
		});
	} else {
		view?.setRevolveGizmo(undefined);
	}
	if (!angles && first && revolveAxis) {
		show(symmetric ? 'Enter an angle greater than 0°.'
			: twoSides ? 'Enter Angle 1 and Angle 2 between -360° and 360° with a non-zero span.'
			: 'Enter a non-zero angle between -360° and 360°.', true);
	}
	updateRevolveButton();
}

function applyRevolve(): void {
	if (tool !== 'revolve' || revolve.disabled || !revolveAxis) return;
	const feature = project.features.find((entry): entry is RevolutionFeature =>
		entry.kind === 'revolution' && entry.id === revolveFeatureId);
	const operation = revolveOperation.value as RevolveOperation;
	const parameters = revolveParameters();
	const updated: RevolutionFeature = {
		kind: 'revolution', id: feature?.id ?? newId(),
		...(feature?.name ? { name: feature.name } : {}),
		suppressed: feature?.suppressed,
		sources: selectedProfileSources(), axis: revolveAxis, ...parameters,
		angle: Number.isFinite(parameters.angle) ? parameters.angle : 360,
		angle2: Number.isFinite(parameters.angle2) ? parameters.angle2 : 0,
		operation, target: operation === 'new' ? null : Number(revolveTarget.value),
	};
	saveFeatureExpressions(updated);
	const changed = JSON.stringify(updated) !== JSON.stringify(feature);
	if (changed) {
		const before = checkpoint();
		if (feature) project.features[project.features.indexOf(feature)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('revolve');
	tool = 'select';
	revolveFeatureId = undefined;
	profileSelection = [];
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(feature ? undefined : updated);
}

function setLoftTargets(preferred?: number | null): void {
	const index = featureIndexById(loftFeatureId);
	const candidates = bodyIdsBefore(project, index < 0 ? timelineActiveCount() : index, splitBodiesByFeature);
	for (const option of Array.from(loftOperation.options)) option.disabled = option.value !== 'new' && !candidates.length;
	if (!candidates.length) loftOperation.value = 'new';
	bodyOptions(loftTarget, candidates, preferred ?? (candidates.length === 1 ? candidates[0] : undefined), 'Choose a target');
}

function setLoftProfileDefaults(): void {
	if (loftOperationManual) return;
	const face = profileSelection.find(item => item.kind === 'face');
	loftOperation.value = face ? 'join' : 'new';
	setLoftTargets(face?.bodyId);
}

function beginLoft(feature?: LoftFeature): void {
	if (!editorReady || opening || (!feature && tool === 'loft' && loftFeatureId === undefined)) return;
	const useSelection = !feature && tool === 'select';
	const sketchId = useSelection ? selectedSketch() : undefined;
	const regions = useSelection ? selectedRegions : undefined;
	const preselected = useSelection ? selectedProfileFaces() : [];
	const sequence = ++profileRequestSeq;
	tool = 'loft';
	sceneSelection = [];
	currentUnion = undefined;
	selectedFeatureId = loftFeatureId = feature?.id;
	profileSelection = [];
	loftOperationManual = Boolean(feature);
	loftOperation.value = feature?.operation ?? 'new';
	setLoftTargets(feature?.target ?? preselected[0]?.body);
	if (sketchId !== undefined && regions !== undefined) addSketchProfiles(sketchId, regions);
	updateInspector();
	if (feature) {
		void activeRebuild.then(() => {
			if (sequence !== profileRequestSeq || tool !== 'loft' || loftFeatureId !== feature.id || opening) return;
			return loadProfileSelection(feature, sequence);
		});
	} else if (preselected.length) {
		void addSelectedProfileFaces(preselected);
	}
	showProfileHint();
}

function loftProfileLabel(item: ProfileSelectionItem): string {
	if (item.kind === 'profile') {
		const sketch = project.sketches.find(entry => entry.id === item.sketchId);
		const name = sketch?.name ?? `Sketch ${item.sketchId}`;
		const regionCount = states.get(item.sketchId)?.regions.length ?? 0;
		return regionCount > 1 ? `${name} · Profile ${item.regionIndex + 1}` : name;
	}
	const owner = bodies.find(body => body.faces.some(face => face && sameFace(face.key, item.face))
		|| body.faceAxes.some(axis => axis && sameFace(axis.key, item.face)));
	return `${bodyName(owner?.id ?? item.bodyId)} · Face`;
}

function moveLoftProfile(from: number, to: number): void {
	if (tool !== 'loft' || from === to || from < 0 || to < 0 || from >= profileSelection.length || to >= profileSelection.length) return;
	const [moved] = profileSelection.splice(from, 1);
	profileSelection.splice(to, 0, moved);
	updateInspector();
	showProfileHint();
}

function removeLoftProfile(index: number): void {
	if (tool !== 'loft' || index < 0 || index >= profileSelection.length) return;
	const removed = profileSelection[index];
	const wasFirstFace = removed.kind === 'face' && index === profileSelection.findIndex(item => item.kind === 'face');
	profileSelection.splice(index, 1);
	if (wasFirstFace) setLoftProfileDefaults();
	updateInspector();
	showProfileHint();
}

function renderLoftProfileList(): void {
	loftProfileList.hidden = profileSelection.length === 0;
	if (!profileSelection.length) {
		loftProfileList.replaceChildren();
		return;
	}
	loftProfileList.replaceChildren(...profileSelection.map((item, index) => {
		const row = document.createElement('li');
		row.className = 'mircad-ordered-item';
		row.draggable = profileSelection.length > 1;
		row.addEventListener('dragstart', event => {
			loftDragIndex = index;
			row.classList.add('is-dragging');
			event.dataTransfer?.setData('text/plain', String(index));
			if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
		});
		row.addEventListener('dragend', () => {
			loftDragIndex = undefined;
			row.classList.remove('is-dragging');
			for (const child of Array.from(loftProfileList.children)) child.classList.remove('is-drop-target');
		});
		row.addEventListener('dragover', event => {
			if (loftDragIndex === undefined || loftDragIndex === index) return;
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
			row.classList.add('is-drop-target');
		});
		row.addEventListener('dragleave', () => {
			row.classList.remove('is-drop-target');
		});
		row.addEventListener('drop', event => {
			event.preventDefault();
			row.classList.remove('is-drop-target');
			const from = loftDragIndex;
			loftDragIndex = undefined;
			if (from !== undefined && from !== index) moveLoftProfile(from, index);
		});

		const badge = document.createElement('span');
		badge.className = 'mircad-ordered-index';
		badge.textContent = String(index + 1);

		const label = document.createElement('span');
		label.className = 'mircad-ordered-label';
		const text = loftProfileLabel(item);
		label.textContent = text;
		label.title = text;

		const actions = document.createElement('span');
		actions.className = 'mircad-ordered-actions';

		const up = document.createElement('button');
		up.type = 'button';
		up.className = 'mircad-ordered-btn';
		up.textContent = '↑';
		up.title = 'Move profile up';
		up.setAttribute('aria-label', `Move ${text} up`);
		up.disabled = index === 0;
		up.onclick = () => moveLoftProfile(index, index - 1);

		const down = document.createElement('button');
		down.type = 'button';
		down.className = 'mircad-ordered-btn';
		down.textContent = '↓';
		down.title = 'Move profile down';
		down.setAttribute('aria-label', `Move ${text} down`);
		down.disabled = index === profileSelection.length - 1;
		down.onclick = () => moveLoftProfile(index, index + 1);

		const remove = document.createElement('button');
		remove.type = 'button';
		remove.className = 'mircad-ordered-btn';
		remove.innerHTML = '&times;';
		remove.title = 'Remove profile';
		remove.setAttribute('aria-label', `Remove ${text}`);
		remove.onclick = () => removeLoftProfile(index);

		actions.append(up, down, remove);
		row.append(badge, label, actions);
		return row;
	}));
}

function updateLoftButton(): void {
	const targetRequired = loftOperation.value !== 'new';
	loftTargetRow.hidden = !targetRequired;
	loftButton.disabled = Boolean(opening) || !loftPreviewReady || (targetRequired && !loftTarget.value);
}

function dispatchLoftPreview(payload: { request: number; steps: ModelStep[]; step: LoftStep }): void {
	loftPreviewTimer = undefined;
	pendingLoftPreview = undefined;
	loftPreviewInFlight = true;
	workerSend({ type: 'loft-preview', ...payload });
}

function syncLoft(immediatePreview = false): void {
	const active = tool === 'loft' && !opening;
	if (!active) {
		if ((loftPreviewKey || loftPreviewMesh) && !previewHold) view?.setLoftPreview(undefined, false);
		if (loftSelectionActive) {
			view?.setLoftSelection([], []);
			loftSelectionActive = false;
		}
		if (loftPreviewKey) loftPreviewRequest++;
		window.clearTimeout(loftPreviewTimer);
		loftPreviewTimer = undefined;
		pendingLoftPreview = undefined;
		loftPreviewKey = '';
		loftPreviewReady = false;
		loftPreviewMesh = undefined;
		loftFeatureId = undefined;
		return;
	}
	const count = profileSelection.length;
	loftProfilesStatus.textContent = count ? `${count} selected` : 'Select 2+';
	loftProfilesStatus.classList.toggle('empty', count === 0);
	loftClearProfiles.hidden = count === 0;
	loftButton.textContent = loftFeatureId === undefined ? 'Loft' : 'Update';
	renderLoftProfileList();

	const profiles = profileSelection.flatMap(item => item.kind === 'profile'
		? [{ kind: 'profile' as const, sketchId: item.sketchId, regionIndex: item.regionIndex }] : []);
	const faces = profileSelection.flatMap(item => {
		if (item.kind !== 'face') return [];
		const match = findBodyPickForFace(item.face);
		return match ? [match] : [];
	});
	loftSelectionActive = profiles.length > 0 || faces.length > 0;
	view?.setLoftSelection(profiles, faces);

	let step: LoftStep | undefined;
	if (profileSelection.length >= 2) {
		const loftProfiles: LoftProfileStep[] = [];
		let valid = true;
		for (const item of profileSelection) {
			if (item.kind === 'face') {
				loftProfiles.push({ kind: 'face', face: item.face });
			} else {
				const sketch = project.sketches.find(entry => entry.id === item.sketchId);
				if (!sketch) {
					valid = false;
					break;
				}
				loftProfiles.push({
					kind: 'sketch',
					support: null,
					plane: item.plane,
					profile: item.region.profile,
				});
			}
		}
		if (valid) {
			step = {
				kind: 'loft',
				id: loftFeatureId ?? newId(),
				profiles: loftProfiles,
				operation: 'new',
				target: null,
			};
		}
	}
	const steps = step ? profileSteps() : [];
	const key = step ? JSON.stringify([steps, step]) : '';
	if (key !== loftPreviewKey) {
		const request = ++loftPreviewRequest;
		loftPreviewKey = key;
		loftPreviewReady = false;
		loftPreviewMesh = undefined;
		window.clearTimeout(loftPreviewTimer);
		loftPreviewTimer = undefined;
		pendingLoftPreview = undefined;
		view?.setLoftPreview(undefined, loftOperation.value === 'cut');
		if (step) {
			const payload = { request, steps, step };
			if (loftPreviewInFlight) {
				pendingLoftPreview = payload;
			} else if (immediatePreview) {
				dispatchLoftPreview(payload);
			} else {
				pendingLoftPreview = payload;
				loftPreviewTimer = window.setTimeout(() => {
					if (pendingLoftPreview && !loftPreviewInFlight) dispatchLoftPreview(pendingLoftPreview);
				}, 80);
			}
		}
	} else {
		if (loftPreviewMesh) view?.setLoftPreview(loftPreviewMesh, loftOperation.value === 'cut');
		if (immediatePreview && pendingLoftPreview && !loftPreviewInFlight) {
			window.clearTimeout(loftPreviewTimer);
			dispatchLoftPreview(pendingLoftPreview);
		}
	}
	updateLoftButton();
}

function applyLoft(): void {
	if (tool !== 'loft' || loftButton.disabled || profileSelection.length < 2) return;
	const feature = project.features.find((entry): entry is LoftFeature =>
		entry.kind === 'loft' && entry.id === loftFeatureId);
	const op = loftOperation.value as RevolveOperation;
	const updated: LoftFeature = {
		kind: 'loft',
		id: feature?.id ?? newId(),
		...(feature?.name ? { name: feature.name } : {}),
		suppressed: feature?.suppressed,
		sources: selectedProfileSources(),
		operation: op,
		target: op === 'new' ? null : Number(loftTarget.value),
	};
	const changed = JSON.stringify(updated) !== JSON.stringify(feature);
	if (changed) {
		const before = checkpoint();
		if (feature) project.features[project.features.indexOf(feature)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('loft');
	tool = 'select';
	loftFeatureId = undefined;
	profileSelection = [];
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(feature ? undefined : updated);
}

function primitiveKind(feature: SolidPrimitiveFeature): PrimitiveTool {
	return feature.kind === 'pipe' ? 'pipe' : feature.shape.type;
}

function beginPrimitive(kind: PrimitiveTool, feature?: SolidPrimitiveFeature): void {
	if (!editorReady || opening || !view) return;
	const preselectedBody = tool === 'select' ? primaryScenePick()?.body : undefined;
	const initialPath: SweepPathRef[] = [];
	if (kind === 'pipe' && !feature && tool === 'select') {
		const sketch = selectedSketch();
		if (sketch !== undefined && selectedSketchLine !== undefined) {
			initialPath.push({ kind: 'sketch', sketch, curve: selectedSketchLine });
		} else {
			initialPath.push(...selectedEdges.map(edge => ({ kind: 'edge' as const, ...edge })));
		}
	}
	const placed = feature?.kind === 'primitive' ? feature : undefined;
	const pipe = feature?.kind === 'pipe' ? feature : undefined;
	const shape = placed?.shape;
	primitiveDraft = {
		kind, feature, profile: placed && { support: placed.support, plane: placed.plane },
		point: placed && (placed.planePoint ? { kind: 'plane' } : { kind: 'reference', position: placed.point }),
		pickingProfile: !placed, pickingPoint: false,
		path: pipe ? structuredClone(pipe.path) : initialPath, pending: false,
	};
	tool = 'primitive';
	++profileRequestSeq;
	sceneSelection = [];
	selectedEdges = [];
	currentUnion = undefined;
	selectedFeatureId = feature?.id;
	primitiveCoilType.value = shape?.type === 'coil' ? shape.coilType : 'revolution_pitch';
	primitiveSection.value = shape?.type === 'coil' ? shape.section : 'circular';
	primitiveClockwise.checked = shape?.type === 'coil' && shape.clockwise;
	primitiveReverse.checked = shape?.type === 'coil' && shape.reverseDirection;
	primitivePipeType.value = pipe?.wall != null ? 'hollow' : 'solid';
	primitiveChain.checked = pipe?.chainSelection ?? true;
	primitiveOperation.value = feature?.operation ?? 'new';
	const values = (shape ?? pipe) as Partial<Record<PrimitiveDimension, number | null>> | undefined;
	for (const { key, field } of dimensionFields) field.value = String(values?.[key] ?? defaultDimension(kind, key));
	primitivePointX.value = String(placed?.planePoint?.[0] ?? 0);
	primitivePointY.value = String(placed?.planePoint?.[1] ?? 0);
	primitivePointZ.value = String(placed?.planePoint?.[2] ?? 0);
	primitivePointOffset.value = String(placed?.pointOffset ?? 0);
	restoreFeatureExpressions(feature);
	setPrimitiveTargets(feature?.target ?? preselectedBody);
	element('primitive-title').textContent = primitiveNames[kind];
	element('primitive-icon').innerHTML = mircadIcons[kind];
	updateInspector();
}

function cancelPrimitive(): void {
	if (tool !== 'primitive') return;
	tool = 'select';
	updateInspector();
}

function setPrimitiveTargets(preferred?: number): void {
	const index = featureIndexById(primitiveDraft?.feature?.id);
	const ids = bodyIdsBefore(project, index < 0 ? timelineActiveCount() : index, splitBodiesByFeature);
	for (const option of Array.from(primitiveOperation.options)) option.disabled = option.value !== 'new' && !ids.length;
	bodyOptions(primitiveTarget, ids, preferred ?? (ids.length === 1 ? ids[0] : undefined), 'Choose a target');
}

function pickPrimitiveProfile(target: SketchPickTarget): void {
	const draft = primitiveDraft;
	if (!draft?.pickingProfile || draft.kind === 'pipe' || draft.pending || opening) return;
	if (target.kind === 'plane') {
		draft.profile = { support: null, plane: { axis: target.axis, offset: 0, ...(target.axis === 'XZ' ? { z_up: true } : {}) } };
		draft.profileName = target.axis;
	} else if (target.kind === 'construction') {
		const geometry = constructionResolver().item(target.id)?.geometry;
		if (geometry?.kind !== 'plane') return;
		draft.profile = { support: null, plane: geometry.plane };
		draft.profileName = constructionEntry(target.id)?.name;
	} else {
		const { body, face } = target.pick;
		const source = bodies.find(candidate => candidate.id === body);
		const axis = face === undefined ? undefined : source?.faceAxes[face];
		if (!axis?.planar || !canReferenceProfileFeature(axis.key.feature)) return;
		draft.profile = { support: axis.key };
		draft.profileName = 'Planar face';
		setPrimitiveTargets(body);
	}
	draft.pickingProfile = false;
	draft.pickingPoint = true;
	draft.faceFrame = undefined;
	draft.frameSequence = undefined;
	draft.point = undefined;
	draft.error = undefined;
	updateInspector();
}

function primitiveProfileFrame(draft: PrimitiveDraft): SketchPlane | undefined {
	const plane = draft.profile?.plane;
	return plane ? ('axis' in plane ? datumFrame(plane) : plane) : draft.faceFrame;
}

function loadPrimitiveFaceFrame(draft: PrimitiveDraft): void {
	const profile = draft.profile;
	const sequence = buildSequence;
	if (!profile?.support || preparedSequence !== sequence || draft.frameSequence === sequence) return;
	draft.frameSequence = sequence;
	void askProjection(profile.support, profileSteps()).then(projection => {
		if (primitiveDraft !== draft || draft.profile !== profile || buildSequence !== sequence) return;
		draft.faceFrame = projection.frame;
		draft.error = undefined;
		updateInspector(false);
	}, error => {
		if (primitiveDraft !== draft || draft.profile !== profile || buildSequence !== sequence) return;
		draft.faceFrame = undefined;
		draft.error = error instanceof Error ? error.message : String(error);
		updateInspector(false);
	});
}

function primitivePointCoordinates(): [number, number, number] {
	return [fieldNumber(primitivePointX), fieldNumber(primitivePointY), fieldNumber(primitivePointZ)];
}

function primitivePlaneCoordinates(plane: SketchPlane, point: Point3): Coordinates {
	const offset = new Vector3(...point).sub(new Vector3(...plane.origin));
	return [offset.dot(new Vector3(...plane.x_dir)), offset.dot(new Vector3(...plane.y_dir))];
}

function primitiveWorldPoint(plane: SketchPlane, [x, y, z]: Point3): Point3 {
	const point = sketchPoint(plane, [x, y]);
	return new Vector3(...point).addScaledVector(planeNormal(plane), z).toArray();
}

function primitivePlacementPoint(draft: PrimitiveDraft, plane: SketchPlane): Point3 | undefined {
	if (draft.point?.kind === 'reference') {
		const offset = fieldNumber(primitivePointOffset);
		if (Number.isFinite(offset)) return new Vector3(...draft.point.position).addScaledVector(planeNormal(plane), offset).toArray();
	}
	if (draft.point?.kind === 'plane') {
		const coordinates = primitivePointCoordinates();
		if (coordinates.every(Number.isFinite)) return primitiveWorldPoint(plane, coordinates);
	}
}

function pickPrimitiveConstructionPoint(reference: ConstructionViewportInput): void {
	const draft = primitiveDraft;
	if (!draft?.pickingPoint || draft.kind === 'pipe' || draft.pickingProfile || draft.pending || opening) return;
	const plane = primitiveProfileFrame(draft);
	if (!plane) return;
	if (reference.kind === 'planePoint') {
		const [x, y] = primitivePlaneCoordinates(plane, reference.point);
		primitivePointX.value = String(roundCoord(x));
		primitivePointY.value = String(roundCoord(y));
		primitivePointZ.value = '0';
		draft.point = { kind: 'plane' };
	} else {
		const resolved = constructionResolver().resolvePoint(reference);
		if (!resolved) return;
		const position = resolved.point.toArray();
		const previous = draft.point;
		if (previous?.kind !== 'reference' || position.some((value, i) => value !== previous.position[i])) {
			primitivePointOffset.value = '0';
		}
		draft.point = { kind: 'reference', position };
	}
	draft.pickingPoint = false;
	draft.error = undefined;
	updateInspector();
}

function readPrimitiveFeature(draft: PrimitiveDraft): SolidPrimitiveFeature | undefined {
	const operation = primitiveOperation.value as Operation;
	const target = operation === 'new' ? null : Number(primitiveTarget.value) || null;
	const settings = { id: draft.feature?.id ?? newId(), name: draft.feature?.name,
		suppressed: draft.feature?.suppressed, operation, target };
	const coilType = primitiveCoilType.value as CoilType;
	const pipeType = primitivePipeType.value as PipeType;
	const active = activeDimensions(draft.kind, coilType, pipeType);
	const values = Object.fromEntries(dimensionKeys(draft.kind).map(key => {
		const value = active.includes(key) ? fieldNumber(input(dimensionId(key))) : defaultDimension(draft.kind, key);
		return [key, value];
	}));
	if (draft.kind === 'pipe') {
		const { diameter } = values;
		const wall = pipeType === 'hollow' ? values.wall : null;
		if (!draft.path.length || !validPipe(diameter, wall)) return;
		return { kind: 'pipe', ...settings, path: [...draft.path], chainSelection: primitiveChain.checked, diameter, wall };
	}
	const plane = primitiveProfileFrame(draft);
	if (!draft.profile || !draft.point || !plane || draft.pickingProfile) return;
	const reference = draft.point.kind === 'reference' ? draft.point.position : undefined;
	const planePoint = reference ? undefined : primitivePointCoordinates();
	const pointOffset = reference ? fieldNumber(primitivePointOffset) : 0;
	if (!Number.isFinite(pointOffset) || (planePoint && !planePoint.every(Number.isFinite))) return;
	const point = planePoint ? primitiveWorldPoint(plane, planePoint) : reference;
	if (!point) return;
	const shape = (draft.kind === 'coil' ? {
		type: draft.kind, ...values, coilType, section: primitiveSection.value,
		clockwise: primitiveClockwise.checked, reverseDirection: primitiveReverse.checked,
	} : { type: draft.kind, ...values }) as PrimitiveShape;
	if (!validShape(shape)) return;
	return { kind: 'primitive', ...settings, ...draft.profile, point, planePoint, pointOffset: pointOffset || undefined, shape };
}

function primitiveModelStep(feature: SolidPrimitiveFeature, resolvedPath?: SweepPathStep[]): PrimitiveModelStep | undefined {
	const { kind, id, operation, target } = feature;
	if (kind === 'primitive') {
		const { support, plane, point, planePoint, pointOffset, shape } = feature;
		return { kind, id, operation, target, support, plane, point, planePoint, pointOffset, shape };
	}
	const { chainSelection, diameter, wall } = feature;
	const path = resolvedPath ?? liveSweepPath(feature.path, chainSelection).pathSteps;
	if (path.length) return { kind, id, operation, target, path, chainSelection, diameter, wall };
}

function dispatchPrimitivePreview(): void {
	if (!primitivePreviewWanted || primitivePreviewInFlight || primitivePreviewTimer !== undefined) return;
	primitivePreviewInFlight = true;
	workerSend(primitivePreviewWanted);
}

function requestPrimitivePreview(step?: PrimitiveModelStep, steps: ModelStep[] = []): void {
	const key = step ? JSON.stringify([steps, step]) : '';
	if (key === primitivePreviewKey) return;
	primitivePreviewKey = key;
	primitivePreviewReady = false;
	window.clearTimeout(primitivePreviewTimer);
	primitivePreviewTimer = undefined;
	primitivePreviewWanted = undefined;
	if (primitiveDraft) primitiveDraft.previewError = undefined;
	if (!step) {
		if (!previewHold) view?.setPrimitivePreview();
		return;
	}
	primitivePreviewWanted = { type: 'primitive-preview', request: ++requestId, steps, step };
	primitivePreviewTimer = window.setTimeout(() => {
		primitivePreviewTimer = undefined;
		dispatchPrimitivePreview();
	}, 80);
}

function syncPrimitive(): void {
	const draft = primitiveDraft;
	if (!draft || opening) {
		requestPrimitivePreview();
		if (pipeSelectionActive && tool !== 'sweep') view?.setSweepSelection([], [], [], [], []);
		pipeSelectionActive = false;
		pipeChainKey = '';
		pipeChain = [];
		return;
	}
	loadPrimitiveFaceFrame(draft);
	const plane = primitiveProfileFrame(draft);
	const isPipe = draft.kind === 'pipe';
	const isCoil = draft.kind === 'coil';
	for (const field of ['profile', 'point']) element(`primitive-${field}-row`).hidden = isPipe;
	for (const field of ['path', 'chain', 'pipe-type']) element(`primitive-${field}-row`).hidden = !isPipe;
	for (const field of ['coil-type', 'section', 'clockwise', 'reverse']) element(`primitive-${field}-row`).hidden = !isCoil;
	const active = activeDimensions(draft.kind, primitiveCoilType.value as CoilType, primitivePipeType.value as PipeType);
	for (const { key, row } of dimensionFields) row.hidden = !active.includes(key);
	element('primitive-target-row').hidden = primitiveOperation.value === 'new';
	const profile = button('primitive-profile');
	profile.textContent = draft.profileName ?? (draft.profile?.support ? 'Planar face'
		: draft.profile?.plane && 'axis' in draft.profile.plane ? draft.profile.plane.axis
		: draft.profile ? 'Construction plane' : 'Select');
	profile.setAttribute('aria-pressed', String(draft.pickingProfile && !isPipe));
	profile.classList.toggle('empty', !draft.profile);
	profile.disabled = draft.pending;
	const point = button('primitive-point');
	const isPlanePoint = draft.point?.kind === 'plane';
	point.textContent = draft.point?.kind === 'reference' ? draft.point.position.map(value => number.format(value)).join(', ')
		: isPlanePoint ? 'Free point' : 'Select';
	point.setAttribute('aria-pressed', String(draft.pickingPoint && !draft.pickingProfile));
	point.classList.toggle('empty', !draft.point);
	point.disabled = !plane || draft.pickingProfile || draft.pending;
	element('primitive-point-coordinates').hidden = !isPlanePoint || draft.pickingProfile;
	element('primitive-point-offset-row').hidden = draft.point?.kind !== 'reference' || draft.pickingProfile;
	let pathSteps: SweepPathStep[] | undefined;
	if (isPipe) {
		const pathInputs = liveSweepPath(draft.path, primitiveChain.checked);
		const { curves, edgePicks } = pathInputs;
		pathSteps = pathInputs.pathSteps;
		const steps = profileSteps();
		const key = primitiveChain.checked && edgePicks.length ? JSON.stringify([steps, edgePicks]) : '';
		if (key !== pipeChainKey) {
			pipeChainKey = key;
			pipeChain = [];
			pipeChainRequest = ++requestId;
			if (key) workerSend({ type: 'edge-chain', request: pipeChainRequest, steps, edges: edgePicks });
		}
		const count = curves.length + edgePicks.length;
		const path = element('primitive-path');
		path.textContent = count ? `${count} selected` : 'Select in 3D';
		path.classList.toggle('empty', !count);
		button('primitive-clear-path').hidden = !draft.path.length;
		button('primitive-clear-path').disabled = draft.pending;
		view?.setSweepSelection([], [], curves.map(curve => curve.points3D), edgePicks, pipeChain);
		pipeSelectionActive = true;
	} else if (pipeSelectionActive) {
		view?.setSweepSelection([], [], [], [], []);
		pipeSelectionActive = false;
		pipeChainKey = '';
		pipeChain = [];
	}
	const feature = readPrimitiveFeature(draft);
	const step = feature && primitiveModelStep(feature, pathSteps);
	const previewStep = step?.kind === 'primitive' && plane ? { ...step, support: null, plane } : step;
	const needsPathBodies = previewStep?.kind === 'pipe' && previewStep.path.some(item => item.kind === 'edge' || item.support);
	requestPrimitivePreview(previewStep, needsPathBodies ? profileSteps() : []);
	const hint = element('primitive-hint');
	hint.textContent = draft.error ?? (draft.pending ? 'Checking geometry…'
		: isPipe && !pathSteps?.length ? 'Select sketch curves or body edges to define the path.'
		: draft.pickingProfile ? 'Select an origin plane, construction plane or planar face.'
		: !isPipe && !plane ? 'Loading the placement plane…'
		: draft.pickingPoint ? 'Click on the plane or select a reference point. Hold Alt to place on the plane.'
		: draft.previewError ?? (!primitivePreviewReady && step ? 'Updating preview…' : ''));
	hint.hidden = !hint.textContent;
	const missingTarget = step && step.operation !== 'new' && step.target === null;
	primitiveApply.disabled = draft.pending || draft.pickingPoint || !step || !primitivePreviewReady || Boolean(missingTarget);
}

async function applyPrimitive(): Promise<void> {
	const draft = primitiveDraft;
	if (!draft || opening || primitiveApply.disabled) return;
	const feature = readPrimitiveFeature(draft);
	if (!feature) return;
	const step = primitiveModelStep(feature);
	if (!step) return;
	saveFeatureExpressions(feature);
	const activeProject = project;
	const version = buildSequence;
	draft.error = undefined;
	draft.pending = true;
	syncPrimitive();
	refreshConstruction();
	try {
		await activeRebuild;
		if (primitiveDraft !== draft || opening || project !== activeProject || buildSequence !== version) return;
		if (builtSteps.length && preparedSequence !== version) throw new Error('Wait for the model rebuild to finish before creating the primitive.');
		await askBodyIds([...profileSteps(), step], feature.id);
		if (primitiveDraft !== draft || opening || project !== activeProject || buildSequence !== version) return;
		const latest = readPrimitiveFeature(draft);
		if (!latest) return;
		saveFeatureExpressions(latest);
		if (JSON.stringify(latest) !== JSON.stringify(feature)) return;
		const index = featureIndexById(draft.feature?.id);
		if (draft.feature && index < 0) return;
		const previous = project.features[index];
		const changed = JSON.stringify(previous) !== JSON.stringify(feature);
		if (changed) {
			const before = checkpoint();
			if (previous) project.features[index] = feature;
			else insertFeature(feature);
			history.record(before);
		}
		const rolledBack = rolledBackFeatureId !== undefined;
		if (primitivePreviewReady && (changed || rolledBack)) holdToolPreview('primitive');
		selectedFeatureId = feature.id;
		tool = 'select';
		updateInspector();
		if (changed && !rolledBack) void rebuild(previous ? undefined : feature);
	} catch (error) {
		if (primitiveDraft === draft) draft.error = error instanceof Error ? error.message : String(error);
	} finally {
		if (primitiveDraft === draft) {
			draft.pending = false;
			syncPrimitive();
			refreshConstruction();
		}
	}
}

function sameSweepPathItem(a: SweepPathRef, b: SweepPathRef): boolean {
	if (a.kind === 'sketch') return b.kind === 'sketch' && a.sketch === b.sketch && a.curve === b.curve;
	return b.kind === 'edge' && sameEdgePick(a, b);
}

function collectWorldSketchCurves(
	allowedSketch: (sketch: SketchFeature) => boolean,
	getState: (sketch: SketchFeature) => { state: SketchState; plane: SketchPlane; projection?: FaceProjection } | undefined,
): WorldCurveCandidate[] {
	const candidates: WorldCurveCandidate[] = [];
	for (const sketch of project.sketches) {
		if (!allowedSketch(sketch)) continue;
		const resolved = getState(sketch);
		if (!resolved || resolved.state.projectionError) continue;
		const { state, plane, projection } = resolved;
		for (const entry of sketchCurves(state.drawing, projection).values()) {
			const ends = sketchCurveWorldEndpoints(plane, entry.segments);
			if (!ends) continue;
			candidates.push({
				sketchId: sketch.id,
				curveId: entry.id,
				plane,
				segments: entry.segments,
				points3D: entry.points.map(point => sketchPoint(plane, point)),
				...ends,
			});
		}
	}
	return candidates;
}

function setSweepTargets(preferred?: number | null): void {
	const index = featureIndexById(sweepFeatureId);
	const candidates = bodyIdsBefore(project, index < 0 ? timelineActiveCount() : index, splitBodiesByFeature);
	for (const option of Array.from(sweepOperation.options)) option.disabled = option.value !== 'new' && !candidates.length;
	if (!candidates.length) sweepOperation.value = 'new';
	bodyOptions(sweepTarget, candidates, preferred ?? (candidates.length === 1 ? candidates[0] : undefined), 'Choose a target');
}

function setSweepProfileDefaults(): void {
	if (sweepOperationManual) return;
	const face = profileSelection.find(item => item.kind === 'face');
	sweepOperation.value = face ? 'join' : 'new';
	setSweepTargets(face?.bodyId);
}

function beginSweep(feature?: SweepFeature): void {
	if (!editorReady || opening || (!feature && tool === 'sweep' && sweepFeatureId === undefined)) return;
	const useSelection = !feature && tool === 'select';
	const sketchId = useSelection ? selectedSketch() : undefined;
	const regions = useSelection ? selectedRegions : undefined;
	const preselected = useSelection ? selectedProfileFaces() : [];
	const initialPath: SweepPathRef[] = [];
	if (useSelection && sketchId !== undefined && selectedSketchLine !== undefined) {
		initialPath.push({ kind: 'sketch', sketch: sketchId, curve: selectedSketchLine });
	} else if (useSelection && selectedEdges.length) {
		for (const edge of selectedEdges) initialPath.push({ kind: 'edge', ...edge });
	}
	const sequence = ++profileRequestSeq;
	tool = 'sweep';
	sceneSelection = [];
	currentUnion = undefined;
	selectedFeatureId = sweepFeatureId = feature?.id;
	profileSelection = [];
	sweepPath = feature ? structuredClone(feature.path) : initialPath;
	sweepChain.checked = feature?.chainSelection ?? true;
	sweepOrientation.value = feature?.orientation ?? 'parallel';
	sweepTwist.value = String(feature?.twist ?? 0);
	sweepEndScale.value = String(feature?.endScale ?? 1);
	restoreFeatureExpressions(feature);
	sweepOperationManual = Boolean(feature);
	sweepOperation.value = feature?.operation ?? 'new';
	setSweepTargets(feature?.target ?? preselected[0]?.body);
	const addedProfiles = sketchId !== undefined && regions !== undefined && addSketchProfiles(sketchId, regions);
	pickingSweepPath = !sweepPath.length && Boolean(addedProfiles || preselected.length);
	updateInspector();
	if (feature) {
		void activeRebuild.then(() => {
			if (sequence !== profileRequestSeq || tool !== 'sweep' || sweepFeatureId !== feature.id || opening) return;
			return loadProfileSelection(feature, sequence);
		});
	} else if (preselected.length) {
		void addSelectedProfileFaces(preselected);
	}
	showProfileHint();
}

function pickSweepPath(target: SweepPathPick): void {
	const pipe = tool === 'primitive' && primitiveDraft?.kind === 'pipe' ? primitiveDraft : undefined;
	if (opening || (pipe ? pipe.pending : tool !== 'sweep' || !pickingSweepPath)) return;
	let item: SweepPathRef;
	if (target.kind === 'sketch') {
		const sketch = project.sketches.find(entry => entry.id === target.sketchId);
		if (!sketch) return;
		if (sketch.support && !canReferenceProfileFeature(sketch.support.feature)) {
			show('Choose a curve supported by an earlier operation.', true);
			return;
		}
		item = { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
	} else {
		if (!canReferenceProfileFeature(bodyOwner(target.body))) {
			show('Choose an edge from an earlier body.', true);
			return;
		}
		item = target;
	}
	const path = pipe?.path ?? sweepPath;
	const existing = path.findIndex(entry => sameSweepPathItem(entry, item));
	if (existing >= 0) path.splice(existing, 1);
	else path.push(item);
	if (pipe) {
		pipe.error = undefined;
		syncPrimitive();
	} else {
		updateInspector();
		showProfileHint();
	}
}

function resolveSweepPath(
	path: readonly SweepPathRef[], chainSelection: boolean,
	allowedSketch: Parameters<typeof collectWorldSketchCurves>[0],
	getState: Parameters<typeof collectWorldSketchCurves>[1],
) {
	const seeds = path.flatMap(entry => entry.kind === 'sketch' ? [{ sketchId: entry.sketch, curveId: entry.curve }] : []);
	const edgePicks = path.flatMap((entry): EdgePick[] => entry.kind === 'edge' ? [{ body: entry.body, edge: entry.edge }] : []);
	const candidates = seeds.length ? collectWorldSketchCurves(allowedSketch, getState) : [];
	const curves = chainSelection ? expandSketchTangentChain(candidates, seeds) : seeds.flatMap(seed => {
		const match = candidates.find(candidate => candidate.sketchId === seed.sketchId && candidate.curveId === seed.curveId);
		return match ? [match] : [];
	});
	const pathSteps: SweepPathStep[] = [
		...curves.map(({ plane, segments }): SweepPathStep => ({ kind: 'sketch', support: null, plane, segments })),
		...edgePicks.map(({ body, edge }): SweepPathStep => ({ kind: 'edge', body, edge })),
	];
	return { curves, edgePicks, pathSteps };
}

function liveSweepPath(path: readonly SweepPathRef[], chainSelection: boolean) {
	return resolveSweepPath(path, chainSelection,
		sketch => !sketch.support || canReferenceProfileFeature(sketch.support.feature),
		sketch => {
			const state = states.get(sketch.id);
			const plane = sketchPlaneFrame(sketch);
			return state && plane ? { state, plane, projection: sketchProjection(sketch) } : undefined;
		});
}

function updateSweepButton(): void {
	const targetRequired = sweepOperation.value !== 'new';
	sweepTargetRow.hidden = !targetRequired;
	const twist = fieldNumber(sweepTwist);
	const endScale = fieldNumber(sweepEndScale);
	const paramsOk = Number.isFinite(twist) && Math.abs(twist) <= 1440
		&& Number.isFinite(endScale) && endScale >= 0.01 && endScale <= 100;
	sweepButton.disabled = Boolean(opening) || !sweepPreviewReady || !paramsOk || (targetRequired && !sweepTarget.value);
}

function dispatchSweepPreview(payload: { request: number; steps: ModelStep[]; step: SweepStep }): void {
	sweepPreviewTimer = undefined;
	pendingSweepPreview = undefined;
	sweepPreviewInFlight = true;
	workerSend({ type: 'sweep-preview', ...payload });
}

function syncSweep(immediatePreview = false): void {
	const active = tool === 'sweep' && !opening;
	if (!active) {
		if ((sweepPreviewKey || sweepPreviewMesh) && !previewHold) view?.setSweepPreview(undefined, false);
		if (sweepSelectionActive) {
			view?.setSweepSelection([], [], [], [], []);
			sweepSelectionActive = false;
		}
		if (sweepPreviewKey) sweepPreviewRequest++;
		if (sweepEdgeChainKey) sweepEdgeChainRequest++;
		window.clearTimeout(sweepPreviewTimer);
		sweepPreviewTimer = undefined;
		pendingSweepPreview = undefined;
		sweepPreviewKey = '';
		sweepEdgeChainKey = '';
		sweepEdgeChain = [];
		sweepPreviewReady = false;
		sweepPreviewMesh = undefined;
		sweepPath = [];
		pickingSweepPath = false;
		sweepFeatureId = undefined;
		return;
	}
	const chainEnabled = sweepChain.checked;
	const orientation = sweepOrientation.value as SweepOrientation;
	const twist = fieldNumber(sweepTwist);
	const endScale = fieldNumber(sweepEndScale);
	const twistValid = Number.isFinite(twist) && Math.abs(twist) <= 1440;
	const scaleValid = Number.isFinite(endScale) && endScale >= 0.01 && endScale <= 100;

	const { curves: resolvedSketchCurves, edgePicks, pathSteps } = liveSweepPath(sweepPath, chainEnabled);

	const pathCount = resolvedSketchCurves.length + edgePicks.length
		+ (chainEnabled ? sweepEdgeChain.reduce((sum, entry) => sum + entry.indices.length, 0) : 0);
	const counts = [profileSelection.length, pathCount];
	for (const [index, control] of [sweepProfilesBtn, sweepPathBtn].entries()) {
		const count = counts[index];
		control.textContent = count ? `${count} selected` : 'Select';
		control.classList.toggle('empty', count === 0);
		control.setAttribute('aria-pressed', String(index === Number(pickingSweepPath)));
	}
	sweepClearProfiles.hidden = !profileSelection.length;
	sweepClearPath.hidden = !sweepPath.length;
	sweepButton.textContent = sweepFeatureId === undefined ? 'Sweep' : 'Update';

	// Query body edge tangent chain when chainSelection is enabled so 3D highlight shows the full chain.
	const steps = profileSteps();
	const chainKey = chainEnabled && edgePicks.length ? JSON.stringify([steps, edgePicks]) : '';
	if (chainKey !== sweepEdgeChainKey) {
		sweepEdgeChainKey = chainKey;
		sweepEdgeChain = [];
		const request = ++sweepEdgeChainRequest;
		if (chainKey) workerSend({ type: 'edge-chain', request, steps, edges: edgePicks });
	}

	const profiles = profileSelection.flatMap(item => item.kind === 'profile'
		? [{ kind: 'profile' as const, sketchId: item.sketchId, regionIndex: item.regionIndex }] : []);
	const faces = profileSelection.flatMap(item => {
		if (item.kind !== 'face') return [];
		const match = findBodyPickForFace(item.face);
		return match ? [match] : [];
	});
	const sketchPolylines = resolvedSketchCurves.map(curve => curve.points3D);
	const activeEdgeChain = chainEnabled ? sweepEdgeChain : [];
	sweepSelectionActive = profiles.length > 0 || faces.length > 0 || sketchPolylines.length > 0 || edgePicks.length > 0;
	view?.setSweepSelection(profiles, faces, sketchPolylines, edgePicks, activeEdgeChain);

	const first = profileSelection[0];
	let step: SweepStep | undefined;
	if (first && (resolvedSketchCurves.length || edgePicks.length) && twistValid && scaleValid) {
		if (pathSteps.length) {
			step = {
				kind: 'sweep',
				id: sweepFeatureId ?? newId(),
				support: first.kind === 'face' ? first.face : null,
				plane: first.kind === 'profile' ? first.plane : undefined,
				profiles: profileSelection.flatMap(item => item.kind === 'profile'
					? [reprojectProfile(item.region.profile, item.plane, first.plane)] : []),
				faces: profileSelection.flatMap(item => item.kind === 'face' ? [item.face] : []),
				path: pathSteps,
				chainSelection: chainEnabled,
				orientation,
				twist,
				endScale,
				operation: 'new',
				target: null,
			};
		}
	}
	const key = step ? JSON.stringify([steps, step]) : '';
	if (key !== sweepPreviewKey) {
		const request = ++sweepPreviewRequest;
		sweepPreviewKey = key;
		sweepPreviewReady = false;
		sweepPreviewMesh = undefined;
		window.clearTimeout(sweepPreviewTimer);
		sweepPreviewTimer = undefined;
		pendingSweepPreview = undefined;
		view?.setSweepPreview(undefined, sweepOperation.value === 'cut');
		if (step) {
			const payload = { request, steps, step };
			if (sweepPreviewInFlight) {
				pendingSweepPreview = payload;
			} else if (immediatePreview) {
				dispatchSweepPreview(payload);
			} else {
				pendingSweepPreview = payload;
				sweepPreviewTimer = window.setTimeout(() => {
					if (pendingSweepPreview && !sweepPreviewInFlight) dispatchSweepPreview(pendingSweepPreview);
				}, 80);
			}
		}
	} else {
		if (sweepPreviewMesh) view?.setSweepPreview(sweepPreviewMesh, sweepOperation.value === 'cut');
		if (immediatePreview && pendingSweepPreview && !sweepPreviewInFlight) {
			window.clearTimeout(sweepPreviewTimer);
			dispatchSweepPreview(pendingSweepPreview);
		}
	}
	if (first && sweepPath.length && (!twistValid || !scaleValid)) {
		show(!twistValid ? 'Twist must be between -1440° and +1440°.' : 'End Scale must be between 0.01 and 100.', true);
	}
	updateSweepButton();
}

function applySweep(): void {
	if (tool !== 'sweep' || sweepButton.disabled || !profileSelection.length || !sweepPath.length) return;
	const feature = project.features.find((entry): entry is SweepFeature =>
		entry.kind === 'sweep' && entry.id === sweepFeatureId);
	const op = sweepOperation.value as Operation;
	const updated: SweepFeature = {
		kind: 'sweep',
		id: feature?.id ?? newId(),
		...(feature?.name ? { name: feature.name } : {}),
		suppressed: feature?.suppressed,
		sources: selectedProfileSources(),
		path: structuredClone(sweepPath),
		chainSelection: sweepChain.checked,
		orientation: sweepOrientation.value as SweepOrientation,
		twist: fieldNumber(sweepTwist),
		endScale: fieldNumber(sweepEndScale),
		operation: op,
		target: op === 'new' ? null : Number(sweepTarget.value),
	};
	saveFeatureExpressions(updated);
	const changed = JSON.stringify(updated) !== JSON.stringify(feature);
	if (changed) {
		const before = checkpoint();
		if (feature) project.features[project.features.indexOf(feature)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('sweep');
	tool = 'select';
	sweepFeatureId = undefined;
	profileSelection = [];
	sweepPath = [];
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(feature ? undefined : updated);
}

function filletDetail(parameters: FilletParameters): string {
	switch (parameters.type) {
		case 'constant': return `R ${number.format(parameters.radius)} mm`;
		case 'chord': return `Chord ${number.format(parameters.length)} mm`;
		case 'variable': return `R ${number.format(parameters.startRadius)} → ${number.format(parameters.endRadius)} mm`;
		case 'asymmetric': return `${number.format(parameters.offset1)} / ${number.format(parameters.offset2)} mm`;
	}
}

function readFilletParameters(): FilletParameters {
	switch (filletRadiusType.value) {
		case 'chord': return { type: 'chord', length: fieldNumber(filletChord) };
		case 'variable': return { type: 'variable', startRadius: fieldNumber(filletStartRadius), endRadius: fieldNumber(filletEndRadius) };
		case 'asymmetric':
			return { type: 'asymmetric', offset1: fieldNumber(filletOffset1), offset2: fieldNumber(filletOffset2), flip: filletFlip.checked };
		default: return { type: 'constant', radius: fieldNumber(filletRadius) };
	}
}

function writeFilletParameters(parameters: FilletParameters): void {
	filletRadiusType.value = parameters.type;
	switch (parameters.type) {
		case 'constant':
			filletRadius.value = String(parameters.radius);
			break;
		case 'chord':
			filletChord.value = String(parameters.length);
			break;
		case 'variable':
			filletStartRadius.value = String(parameters.startRadius);
			filletEndRadius.value = String(parameters.endRadius);
			break;
		case 'asymmetric':
			filletOffset1.value = String(parameters.offset1);
			filletOffset2.value = String(parameters.offset2);
			filletFlip.checked = parameters.flip;
			break;
	}
}

function beginFillet(feature?: FilletFeature): void {
	if (!editorReady || opening || (tool === 'fillet' && filletFeature === feature)) return;
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedFeatureId = feature?.id;
	profileSelection = [];
	sceneSelection = [];
	tool = 'fillet';
	filletFeature = feature;
	filletEdges = [...(feature?.edges ?? selectedEdges)];
	filletSettings.reset();
	filletTangentChain.checked = feature?.tangentChain ?? true;
	filletCornerType.value = feature?.cornerType ?? 'rolling_ball';
	if (feature?.parameters) writeFilletParameters(feature.parameters);
	restoreFeatureExpressions(feature);
	show(filletEdges.length ? 'Set the fillet dimensions, drag the 3D gizmo, or select more edges.' : 'Select edges to fillet.');
	updateInspector();
}

function pickFilletEdge(target: EdgePick, mode: SelectionMode): void {
	if (opening || (tool !== 'fillet' && tool !== 'chamfer' && tool !== 'select')) return;
	if ((tool === 'fillet' || tool === 'chamfer') && filletBaseRevision !== revision) return;
	const edges = tool === 'fillet' ? filletEdges : tool === 'chamfer' ? chamferEdges : selectedEdges;
	const exists = edges.some(edge => sameEdgePick(edge, target));
	const next = mode === 'replace' ? [target] : !exists ? [...edges, target]
		: mode === 'toggle' ? edges.filter(edge => !sameEdgePick(edge, target)) : edges;
	if (tool === 'select') {
		selectedEdges = next;
		currentId = undefined;
		selectScenePicks([], true);
	} else if (tool === 'fillet') {
		filletEdges = next;
		updateInspector(false);
	} else {
		chamferEdges = next;
		updateInspector(false);
	}
}

function hasEdge(pick: EdgePick): boolean {
	return bodies.find(body => body.id === pick.body)?.edges.some(edge => edge && sameEdge(edge, pick.edge)) ?? false;
}

function dispatchFilletPreview(): void {
	if (!filletPreviewWanted || filletPreviewInFlight || filletPreviewTimer !== undefined) return;
	const { request, feature } = filletPreviewWanted;
	filletPreviewInFlight = true;
	workerSend({ type: 'fillet-preview', request, steps: builtSteps, step: feature });
}

function syncFillet(immediatePreview = false): void {
	const active = tool === 'fillet' && !opening;
	const count = filletEdges.length;
	if (active) {
		filletVariableOption.disabled = count !== 1;
		if (count !== 1 && filletRadiusType.value === 'variable') filletRadiusType.value = 'constant';
		for (const row of filletParameterRows) row.hidden = row.dataset.filletRadiusType !== filletRadiusType.value;
	}
	const parameters = readFilletParameters();
	const tangentChain = filletTangentChain.checked;
	const cornerType = filletCornerType.value as FilletCornerType;
	const ready = active && filletBaseRevision === revision && rolledBackFeatureId === filletFeature?.id;
	const usable = ready && count > 0 && filletEdges.every(hasEdge);

	const nextFrameKey = usable ? JSON.stringify([revision, filletFeature?.id, tangentChain, filletEdges]) : '';
	if (nextFrameKey !== filletFrameKey) {
		filletFrameKey = nextFrameKey;
		filletFrame = undefined;
		if (nextFrameKey) {
			const request = ++requestId;
			filletFrameRequest = request;
			workerSend({ type: 'chamfer-frame', request, steps: builtSteps, edges: filletEdges, tangentChain });
		}
	}
	view?.setFilletGizmo(usable && filletFrame ? { frame: filletFrame, parameters } : undefined);

	const key = usable && validFilletParameters(parameters, count)
		? JSON.stringify([revision, filletFeature?.id, parameters, tangentChain, cornerType, filletEdges]) : undefined;

	if (key !== filletPreviewWanted?.key) {
		window.clearTimeout(filletPreviewTimer);
		filletPreviewTimer = undefined;
		filletPreviewWanted = filletPreviewReady = undefined;
		filletTangentCount = 0;
		if (key === undefined) {
			if (!previewHold && tool !== 'chamfer') view?.setFilletPreview();
			if (usable) show('Enter valid fillet dimensions.', true);
			else if (ready) show(filletEdges.length ? missingFilletEdge : 'Select edges to fillet.', Boolean(filletEdges.length));
		} else {
			const feature: FilletFeature = {
				kind: 'fillet', id: filletFeature?.id ?? newId(),
				name: filletFeature?.name, suppressed: filletFeature?.suppressed,
				edges: filletEdges, parameters, tangentChain, cornerType,
			};
			filletPreviewWanted = { request: ++requestId, key, feature };
			if (immediatePreview && !filletPreviewInFlight) {
				dispatchFilletPreview();
			} else {
				filletPreviewTimer = window.setTimeout(() => {
					filletPreviewTimer = undefined;
					dispatchFilletPreview();
				}, 75);
			}
			show('Updating fillet preview…');
		}
	} else if (immediatePreview && filletPreviewWanted && !filletPreviewInFlight && filletPreviewTimer !== undefined) {
		window.clearTimeout(filletPreviewTimer);
		filletPreviewTimer = undefined;
		dispatchFilletPreview();
	}
	if (!active) return;
	fillet.disabled = !filletPreviewReady;
	fillet.textContent = filletFeature ? 'Update' : 'Fillet';
	filletEdgeStatus.textContent = !count ? 'Select in 3D'
		: ready && !usable ? 'Edge unavailable'
			: filletTangentCount ? `${count} selected · ${filletTangentCount} tangent` : `${count} selected`;
	filletEdgeStatus.classList.toggle('empty', !count);
	clearFilletEdge.hidden = !count;
}

function receiveFilletFrame(data: Extract<ModelResult, { type: 'chamfer-frame' }>): void {
	if (data.request !== filletFrameRequest || tool !== 'fillet' || opening) return;
	filletFrame = data.frame ?? undefined;
	syncFillet();
}

function receiveFilletPreview(data: Extract<ModelResult, { type: 'fillet-preview' }>): void {
	filletPreviewInFlight = false;
	if (filletPreviewWanted?.request !== data.request || tool !== 'fillet' || opening) {
		dispatchFilletPreview();
		return;
	}
	filletPreviewReady = data.bodies ? filletPreviewWanted.feature : undefined;
	filletTangentCount = data.chain?.reduce((count, body) => count + body.indices.length, 0) ?? 0;
	view?.setFilletPreview(data.bodies, data.chain);
	syncFillet();
	show(data.failure ?? 'Apply Fillet to keep the preview.', Boolean(data.failure));
}

function applyFillet(): void {
	const preview = filletPreviewReady;
	if (tool !== 'fillet' || opening || fillet.disabled || !preview) return;
	const updated = { ...preview };
	const previous = filletFeature;
	saveFeatureExpressions(updated);
	const changed = JSON.stringify(previous) !== JSON.stringify(updated);
	if (changed) {
		const before = checkpoint();
		if (previous) project.features[project.features.indexOf(previous)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('fillet');
	tool = 'select';
	selectedEdges = filletEdges = [];
	filletFeature = undefined;
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(previous ? undefined : updated);
}

function chamferDetail(parameters: ChamferParameters): string {
	switch (parameters.type) {
		case 'equal_distance': return `${number.format(parameters.distance)} mm`;
		case 'two_distances': return `${number.format(parameters.distance1)} / ${number.format(parameters.distance2)} mm`;
		case 'distance_angle': return `${number.format(parameters.distance)} mm · ${number.format(parameters.angle)}°`;
	}
}

function readChamferParameters(): ChamferParameters {
	switch (chamferType.value) {
		case 'two_distances':
			return { type: 'two_distances', distance1: fieldNumber(chamferDistance1), distance2: fieldNumber(chamferDistance2) };
		case 'distance_angle':
			return { type: 'distance_angle', distance: fieldNumber(chamferAngleDistance), angle: fieldNumber(chamferAngle), flip: chamferFlip.checked };
		default:
			return { type: 'equal_distance', distance: fieldNumber(chamferDistance) };
	}
}

function writeChamferParameters(parameters: ChamferParameters): void {
	chamferType.value = parameters.type;
	switch (parameters.type) {
		case 'equal_distance':
			chamferDistance.value = String(parameters.distance);
			break;
		case 'two_distances':
			chamferDistance1.value = String(parameters.distance1);
			chamferDistance2.value = String(parameters.distance2);
			break;
		case 'distance_angle':
			chamferAngleDistance.value = String(parameters.distance);
			chamferAngle.value = String(parameters.angle);
			chamferFlip.checked = parameters.flip;
			break;
	}
}

function beginChamfer(feature?: ChamferFeature): void {
	if (!editorReady || opening || (tool === 'chamfer' && chamferFeature === feature)) return;
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedFeatureId = feature?.id;
	profileSelection = [];
	sceneSelection = [];
	tool = 'chamfer';
	chamferFeature = feature;
	chamferEdges = [...(feature?.edges ?? selectedEdges)];
	chamferSettings.reset();
	chamferTangentChain.checked = feature?.tangentChain ?? true;
	chamferCornerType.value = feature?.cornerType ?? 'miter';
	if (feature?.parameters) writeChamferParameters(feature.parameters);
	restoreFeatureExpressions(feature);
	show(chamferEdges.length ? 'Set the chamfer dimensions, drag the 3D gizmo, or select more edges.' : 'Select edges to chamfer.');
	updateInspector();
}

function dispatchChamferPreview(): void {
	if (!chamferPreviewWanted || chamferPreviewInFlight || chamferPreviewTimer !== undefined) return;
	const { request, feature } = chamferPreviewWanted;
	chamferPreviewInFlight = true;
	workerSend({ type: 'chamfer-preview', request, steps: builtSteps, step: feature });
}

function syncChamfer(immediatePreview = false): void {
	const active = tool === 'chamfer' && !opening;
	const count = chamferEdges.length;
	if (active) {
		for (const row of chamferParameterRows) row.hidden = row.dataset.chamferType !== chamferType.value;
	}
	const parameters = readChamferParameters();
	const tangentChain = chamferTangentChain.checked;
	const cornerType = chamferCornerType.value as ChamferCornerType;
	const ready = active && filletBaseRevision === revision && rolledBackFeatureId === chamferFeature?.id;
	const usable = ready && count > 0 && chamferEdges.every(hasEdge);

	const nextFrameKey = usable ? JSON.stringify([revision, chamferFeature?.id, tangentChain, chamferEdges]) : '';
	if (nextFrameKey !== chamferFrameKey) {
		chamferFrameKey = nextFrameKey;
		chamferFrame = undefined;
		if (nextFrameKey) {
			const request = ++requestId;
			chamferFrameRequest = request;
			workerSend({ type: 'chamfer-frame', request, steps: builtSteps, edges: chamferEdges, tangentChain });
		}
	}
	view?.setChamferGizmo(usable && chamferFrame ? { frame: chamferFrame, parameters } : undefined);

	const key = usable && validChamferParameters(parameters)
		? JSON.stringify([revision, chamferFeature?.id, parameters, tangentChain, cornerType, chamferEdges]) : undefined;

	if (key !== chamferPreviewWanted?.key) {
		window.clearTimeout(chamferPreviewTimer);
		chamferPreviewTimer = undefined;
		chamferPreviewWanted = chamferPreviewReady = undefined;
		chamferTangentCount = 0;
		if (key === undefined) {
			if (!previewHold && tool !== 'fillet') view?.setFilletPreview();
			if (usable) show('Enter valid chamfer dimensions.', true);
			else if (ready) show(chamferEdges.length ? missingChamferEdge : 'Select edges to chamfer.', Boolean(chamferEdges.length));
		} else {
			const feature: ChamferFeature = {
				kind: 'chamfer', id: chamferFeature?.id ?? newId(),
				name: chamferFeature?.name, suppressed: chamferFeature?.suppressed,
				edges: chamferEdges, parameters, tangentChain, cornerType,
			};
			chamferPreviewWanted = { request: ++requestId, key, feature };
			if (immediatePreview && !chamferPreviewInFlight) {
				dispatchChamferPreview();
			} else {
				chamferPreviewTimer = window.setTimeout(() => {
					chamferPreviewTimer = undefined;
					dispatchChamferPreview();
				}, 75);
			}
			show('Updating chamfer preview…');
		}
	} else if (immediatePreview && chamferPreviewWanted && !chamferPreviewInFlight && chamferPreviewTimer !== undefined) {
		window.clearTimeout(chamferPreviewTimer);
		chamferPreviewTimer = undefined;
		dispatchChamferPreview();
	}
	if (!active) {
		chamferFeature = undefined;
		return;
	}
	chamfer.disabled = !chamferPreviewReady;
	chamfer.textContent = chamferFeature ? 'Update' : 'Chamfer';
	chamferEdgeStatus.textContent = !count ? 'Select in 3D'
		: ready && !usable ? 'Edge unavailable'
			: chamferTangentCount ? `${count} selected · ${chamferTangentCount} tangent` : `${count} selected`;
	chamferEdgeStatus.classList.toggle('empty', !count);
	clearChamferEdge.hidden = !count;
}

function receiveChamferFrame(data: Extract<ModelResult, { type: 'chamfer-frame' }>): void {
	if (data.request !== chamferFrameRequest || tool !== 'chamfer' || opening) return;
	chamferFrame = data.frame ?? undefined;
	syncChamfer();
}

function receiveChamferPreview(data: Extract<ModelResult, { type: 'chamfer-preview' }>): void {
	chamferPreviewInFlight = false;
	if (chamferPreviewWanted?.request !== data.request || tool !== 'chamfer' || opening) {
		dispatchChamferPreview();
		return;
	}
	chamferPreviewReady = data.bodies ? chamferPreviewWanted.feature : undefined;
	chamferTangentCount = data.chain?.reduce((count, body) => count + body.indices.length, 0) ?? 0;
	view?.setFilletPreview(data.bodies, data.chain);
	syncChamfer();
	show(data.failure ?? 'Apply Chamfer to keep the preview.', Boolean(data.failure));
}

function applyChamfer(): void {
	const preview = chamferPreviewReady;
	if (tool !== 'chamfer' || opening || chamfer.disabled || !preview) return;
	const updated = { ...preview };
	const previous = chamferFeature;
	saveFeatureExpressions(updated);
	const changed = JSON.stringify(previous) !== JSON.stringify(updated);
	if (changed) {
		const before = checkpoint();
		if (previous) project.features[project.features.indexOf(previous)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('fillet');
	tool = 'select';
	selectedEdges = chamferEdges = [];
	chamferFeature = undefined;
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(previous ? undefined : updated);
}

function hasFace(ref: FacePick): boolean {
	const body = bodies.find(entry => entry.id === ref.body);
	return Boolean(body?.faceKeys.some(candidate => candidate !== null && sameFace(candidate, ref.face)));
}

function selectedFaceRefs(bodyId?: number): FacePick[] {
	return sceneSelection.flatMap(({ body, face }) => {
		if (face === undefined || (bodyId !== undefined && body !== bodyId)) return [];
		const key = bodies.find(entry => entry.id === body)?.faceKeys[face];
		return key ? [{ body, face: key }] : [];
	});
}

function resolveFacePicks(faces: readonly FacePick[]): BodyPick[] {
	const picks: BodyPick[] = [];
	for (const ref of faces) {
		const body = bodies.find(entry => entry.id === ref.body);
		if (!body) continue;
		const face = body.faceKeys.findIndex(candidate => candidate !== null && sameFace(candidate, ref.face));
		if (face >= 0) picks.push({ body: body.id, face });
	}
	return picks;
}

function beginRemove(feature?: RemoveFeature): void {
	if (!editorReady || opening || (!feature && !bodies.length) || (removeEdit && removeEdit.feature === feature)) return;
	const wholeBodies = new Set(sceneSelection.filter(pick => pick.face === undefined).map(pick => pick.body));
	const selection: RemovePick[] = feature ? [...feature.selection] : [
		...[...wholeBodies].map((body): RemovePick => ({ kind: 'body', body })),
		...selectedFaceRefs().filter(pick => !wholeBodies.has(pick.body)).map((pick): RemovePick => ({ kind: 'face', ...pick })),
	];
	removeEdit = { feature, selection, applying: false };
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedFeatureId = feature?.id;
	selectedEdges = [];
	profileSelection = [];
	sceneSelection = [];
	tool = 'remove';
	updateInspector();
}

function removeBaseReady(edit: NonNullable<typeof removeEdit>): boolean {
	return !opening && filletBaseRevision === revision && preparedSequence === buildSequence
		&& rolledBackFeatureId === edit.feature?.id;
}

function pickRemove(pick: BodyPick): void {
	const edit = removeEdit;
	if (!edit || edit.applying || !removeBaseReady(edit)) return;
	const body = bodies.find(body => body.id === pick.body);
	if (!body) return;
	const face = pick.face === undefined ? undefined : body.faceKeys[pick.face];
	if (pick.face !== undefined && !face) return;
	const target: RemovePick = face ? { kind: 'face', body: body.id, face } : { kind: 'body', body: body.id };
	const alreadySelected = edit.selection.some(other => sameRemovePick(other, target));
	edit.selection = alreadySelected ? edit.selection.filter(other => !sameRemovePick(other, target))
		: [...edit.selection.filter(other => other.body !== target.body || other.kind === target.kind), target];
	updateInspector();
}

function removeSelectionLabel(selection: readonly RemovePick[]): string {
	const bodyCount = selection.filter(pick => pick.kind === 'body').length;
	const faceCount = selection.length - bodyCount;
	return [bodyCount ? `${bodyCount} ${bodyCount === 1 ? 'body' : 'bodies'}` : '',
		faceCount ? `${faceCount} ${faceCount === 1 ? 'face' : 'faces'}` : ''].filter(Boolean).join(', ');
}

function syncRemove(edit: NonNullable<typeof removeEdit>): BodyPick[] {
	const ready = removeBaseReady(edit);
	const picks: BodyPick[] = ready ? edit.selection.flatMap((pick): BodyPick[] => pick.kind === 'face'
		? resolveFacePicks([pick]) : bodies.some(body => body.id === pick.body) ? [{ body: pick.body }] : []) : [];
	const missing = ready && picks.length !== edit.selection.length;
	removeSelection.textContent = missing ? 'Selection unavailable' : removeSelectionLabel(edit.selection) || 'Select faces or bodies';
	removeSelection.classList.toggle('empty', !edit.selection.length);
	removeClearSelection.hidden = !edit.selection.length;
	removeClearSelection.disabled = edit.applying;
	removeApply.disabled = !ready || missing || !picks.length || edit.applying;
	removeApply.textContent = edit.applying ? 'Checking…' : edit.feature ? 'Update' : 'Remove';
	return picks;
}

function removeStep(feature: RemoveFeature): RemoveStep {
	const { kind, id, selection } = feature;
	return { kind, id, selection };
}

async function applyRemove(): Promise<void> {
	const edit = removeEdit;
	if (tool !== 'remove' || !edit || removeApply.disabled || !removeBaseReady(edit)) return;
	const previous = edit.feature;
	const updated: RemoveFeature = {
		kind: 'remove', id: previous?.id ?? newId(), selection: edit.selection,
		name: previous?.name, suppressed: previous?.suppressed,
	};
	const step = removeStep(updated);
	const changed = !previous || JSON.stringify(previous.selection) !== JSON.stringify(updated.selection);
	if (changed) {
		const sequence = buildSequence;
		edit.applying = true;
		updateInspector();
		try {
			await askBodyIds([...builtSteps, step]);
		} catch (error) {
			if (edit === removeEdit && sequence === buildSequence) show(error instanceof Error ? error.message : String(error), true);
			return;
		} finally {
			edit.applying = false;
			if (edit === removeEdit) updateInspector();
		}
		if (edit !== removeEdit || sequence !== buildSequence || !removeBaseReady(edit)) return;
		const before = checkpoint();
		if (previous) project.features[project.features.indexOf(previous)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	tool = 'select';
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(updated);
}

function beginPull(feature?: PullFeature): void {
	if (!editorReady || opening || (tool === 'pull' && pullFeature === feature)) return;
	const preselected = feature ? [] : selectedFaceRefs();
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedFeatureId = feature?.id;
	profileSelection = [];
	sceneSelection = [];
	tool = 'pull';
	clearPreviewHold(false);
	pullFeature = feature;
	pullFaces = [...(feature?.faces ?? preselected)];
	pullSettings.reset();
	pullDistance.value = String(feature?.distance ?? 0);
	restoreFeatureExpressions(feature);
	show(pullFaces.length ? 'Set the pull distance, drag the 3D arrow, or select more faces.' : 'Select faces to pull.');
	updateInspector();
}

function pickPullFace(target: BodyPick): void {
	if (opening || tool !== 'pull' || filletBaseRevision !== revision || target.face === undefined) return;
	const body = bodies.find(entry => entry.id === target.body);
	const key = body?.faceKeys[target.face];
	if (!key) return;
	const facePick: FacePick = { body: target.body, face: key };
	const existing = pullFaces.findIndex(item => sameFacePick(item, facePick));
	pullFaces = existing >= 0
		? pullFaces.filter((_, index) => index !== existing)
		: [...pullFaces, facePick];
	updateInspector(false);
}

function dispatchPullPreview(): void {
	if (!pullPreviewWanted || pullPreviewInFlight || pullPreviewTimer !== undefined) return;
	const { request, feature } = pullPreviewWanted;
	pullPreviewInFlight = true;
	workerSend({ type: 'pull-preview', request, steps: builtSteps, step: feature });
}

function syncPull(immediatePreview = false): void {
	const active = tool === 'pull' && !opening;
	const count = pullFaces.length;
	const distance = fieldNumber(pullDistance);
	const ready = active && filletBaseRevision === revision && rolledBackFeatureId === pullFeature?.id;
	const usable = ready && count > 0 && pullFaces.every(hasFace);

	view?.setFaceToolSelection('pull', active ? resolveFacePicks(pullFaces) : []);

	const nextFrameKey = usable ? JSON.stringify([revision, pullFeature?.id, pullFaces]) : '';
	if (nextFrameKey !== pullFrameKey) {
		pullFrameKey = nextFrameKey;
		pullFrame = undefined;
		if (nextFrameKey) {
			const request = ++requestId;
			pullFrameRequest = request;
			workerSend({ type: 'pull-frame', request, steps: builtSteps, faces: pullFaces });
		}
	}
	view?.setPullGizmo(usable && pullFrame ? { frame: pullFrame, distance: Number.isFinite(distance) ? distance : 0 } : undefined);

	const key = usable && validPullDistance(distance)
		? JSON.stringify([revision, pullFeature?.id, distance, pullFaces]) : undefined;

	if (key !== pullPreviewWanted?.key) {
		window.clearTimeout(pullPreviewTimer);
		pullPreviewTimer = undefined;
		pullPreviewWanted = pullPreviewReady = undefined;
		if (key === undefined) {
			if (!previewHold) view?.setFaceToolPreview('pull');
			if (usable) show(distance === 0 ? 'Drag the 3D arrow or enter a pull distance.' : 'Enter a valid pull distance.', distance !== 0);
			else if (ready) show(pullFaces.length ? missingPullFace : 'Select faces to pull.', Boolean(pullFaces.length));
		} else {
			const feature: PullFeature = {
				kind: 'pull', id: pullFeature?.id ?? newId(),
				name: pullFeature?.name, suppressed: pullFeature?.suppressed,
				faces: pullFaces, distance,
			};
			pullPreviewWanted = { request: ++requestId, key, feature };
			if (immediatePreview && !pullPreviewInFlight) {
				dispatchPullPreview();
			} else {
				pullPreviewTimer = window.setTimeout(() => {
					pullPreviewTimer = undefined;
					dispatchPullPreview();
				}, 50);
			}
			show('Updating pull preview…');
		}
	} else if (immediatePreview && pullPreviewWanted && !pullPreviewInFlight && pullPreviewTimer !== undefined) {
		window.clearTimeout(pullPreviewTimer);
		pullPreviewTimer = undefined;
		dispatchPullPreview();
	}
	if (!active) {
		pullFeature = undefined;
		if (!previewHold) view?.setFaceToolPreview('pull');
		return;
	}
	pullButton.disabled = !pullPreviewReady;
	pullButton.textContent = pullFeature ? 'Update' : 'Pull';
	pullFaceStatus.textContent = !count ? 'Select in 3D'
		: ready && !usable ? 'Face unavailable'
			: `${count} selected`;
	pullFaceStatus.classList.toggle('empty', !count);
	clearPullFaces.hidden = !count;
}

function receivePullFrame(data: Extract<ModelResult, { type: 'pull-frame' }>): void {
	if (data.request !== pullFrameRequest || tool !== 'pull' || opening) return;
	pullFrame = data.frame ?? undefined;
	syncPull();
}

function receivePullPreview(data: Extract<ModelResult, { type: 'pull-preview' }>): void {
	pullPreviewInFlight = false;
	if (pullPreviewWanted?.request !== data.request || tool !== 'pull' || opening) {
		dispatchPullPreview();
		return;
	}
	pullPreviewReady = data.bodies ? pullPreviewWanted.feature : undefined;
	view?.setFaceToolPreview('pull', data.bodies);
	syncPull();
	show(data.failure ?? 'Apply Pull to keep the preview.', Boolean(data.failure));
}

function applyPull(): void {
	const preview = pullPreviewReady;
	if (tool !== 'pull' || opening || pullButton.disabled || !preview) return;
	const updated = { ...preview };
	const previous = pullFeature;
	saveFeatureExpressions(updated);
	const changed = JSON.stringify(previous) !== JSON.stringify(updated);
	if (changed) {
		const before = checkpoint();
		if (previous) project.features[project.features.indexOf(previous)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('faceTool');
	tool = 'select';
	pullFaces = [];
	pullFeature = undefined;
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(previous ? undefined : updated);
}

function beginShell(feature?: ShellFeature): void {
	if (!editorReady || opening || (tool === 'shell' && shellFeature === feature)) return;
	shellTarget = feature?.target ?? primaryScenePick()?.body;
	shellFaces = feature ? [...feature.faces] : selectedFaceRefs(shellTarget).map(pick => pick.face);
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedFeatureId = feature?.id;
	profileSelection = [];
	sceneSelection = [];
	tool = 'shell';
	shellFeature = feature;
	shellSettings.reset();
	shellDirection.value = feature?.direction ?? 'inside';
	shellInside.value = String(feature?.insideThickness ?? defaultShellThickness);
	shellOutside.value = String(feature?.outsideThickness ?? defaultShellThickness);
	restoreFeatureExpressions(feature);
	shellTangentChain.checked = feature?.tangentChain ?? true;
	updateInspector();
}

function pickShellFace(target: BodyPick): void {
	if (opening || tool !== 'shell' || filletBaseRevision !== revision || rolledBackFeatureId !== shellFeature?.id
		|| target.face === undefined) return;
	const face = bodies.find(body => body.id === target.body)?.faceKeys[target.face];
	if (!face) return;
	if (shellTarget !== target.body) shellFaces = [];
	shellTarget = target.body;
	shellFaces = shellFaces.some(other => sameFace(other, face))
		? shellFaces.filter(other => !sameFace(other, face)) : [...shellFaces, face];
	if (!shellFaces.length) shellTarget = undefined;
	updateInspector();
}

function dispatchShellPreview(): void {
	if (!shellWanted || shellPreviewInFlight || shellPreviewTimer !== undefined) return;
	const { request, step } = shellWanted;
	shellPreviewInFlight = true;
	workerSend({ type: 'shell-preview', request, steps: builtSteps, step });
}

function syncShell(immediate = false): void {
	const active = tool === 'shell' && !opening;
	const ready = active && filletBaseRevision === revision && rolledBackFeatureId === shellFeature?.id;
	const direction = shellDirection.value as ShellDirection;
	const useInside = direction !== 'outside';
	const useOutside = direction !== 'inside';
	const thickness = (field: HTMLInputElement, used: boolean) => {
		const value = fieldNumber(field);
		return used || validShellThickness(value) ? value : defaultShellThickness;
	};
	const insideThickness = thickness(shellInside, useInside);
	const outsideThickness = thickness(shellOutside, useOutside);
	const valid = validShellThickness(insideThickness) && validShellThickness(outsideThickness)
		&& (direction !== 'both' || insideThickness + outsideThickness <= maxShellThickness);
	const target = shellTarget;
	const tangentChain = shellTangentChain.checked;
	const refs = target === undefined ? [] : shellFaces.map(face => ({ body: target, face }));
	const available = target !== undefined && bodies.some(body => body.id === target);
	const usable = ready && available && refs.every(hasFace);
	const selectionKey = usable ? JSON.stringify([revision, target, shellFaces, direction, tangentChain]) : '';
	if (selectionKey !== shellSelectionKey) {
		shellSelectionKey = selectionKey;
		shellPreview = undefined;
		if (!previewHold) view?.setFaceToolPreview('shell');
	}
	const key = usable && valid ? JSON.stringify([selectionKey, insideThickness, outsideThickness]) : undefined;
	if (key !== shellWanted?.key) {
		window.clearTimeout(shellPreviewTimer);
		shellPreviewTimer = undefined;
		shellWanted = shellReady = undefined;
		if (key && target !== undefined) {
			const step: ShellStep = { kind: 'shell', id: shellFeature?.id ?? newId(), target, faces: shellFaces,
				direction, insideThickness, outsideThickness, tangentChain };
			shellWanted = { request: ++requestId, key, step };
			show('Updating shell preview…');
			if (immediate) dispatchShellPreview();
			else shellPreviewTimer = window.setTimeout(() => {
				shellPreviewTimer = undefined;
				dispatchShellPreview();
			}, 70);
		}
	} else if (immediate && shellPreviewTimer !== undefined) {
		window.clearTimeout(shellPreviewTimer);
		shellPreviewTimer = undefined;
		dispatchShellPreview();
	}

	const gizmos: Partial<Record<ShellSide, PullGizmoState>> = {};
	if (shellPreview && visibility.bodies.group && !visibility.bodies.hidden.has(shellPreview.step.target)) {
		const { step, preview } = shellPreview;
		if (useInside && preview.frame.inside) gizmos.inside = {
			frame: preview.frame.inside, frameDistance: step.insideThickness,
			distance: validShellThickness(insideThickness) ? insideThickness : step.insideThickness,
		};
		if (useOutside && preview.frame.outside) gizmos.outside = {
			frame: preview.frame.outside, frameDistance: step.outsideThickness,
			distance: validShellThickness(outsideThickness) ? outsideThickness : step.outsideThickness,
		};
	}
	view?.setShellGizmos(gizmos);
	const lastPreview = shellPreview;
	const highlights = lastPreview
		? lastPreview.preview.openedFaces.map(face => ({ body: lastPreview.step.target, face }))
		: resolveFacePicks(refs);
	view?.setFaceToolSelection('shell', active ? highlights : []);

	if (!active) {
		shellFeature = undefined;
		shellTarget = undefined;
		shellFaces = [];
		return;
	}
	if (ready && target === undefined) show('Select faces in 3D or a body in the tree.');
	else if (ready && target !== undefined && !available) show(`Target ${bodyName(target)} is unavailable.`, true);
	else if (ready && !usable) show(missingShellFace, true);
	else if (usable && !valid) show('Enter valid shell thicknesses.', true);

	shellInsideRow.hidden = !useInside;
	shellOutsideRow.hidden = !useOutside;
	shellInside.disabled = !useInside;
	shellOutside.disabled = !useOutside;
	shellButton.disabled = !shellReady;
	shellButton.textContent = shellFeature ? 'Update' : 'Shell';
	const tangentCount = (shellPreview?.preview.openedFaces.length ?? refs.length) - refs.length;
	shellTargetStatus.textContent = target === undefined ? 'Select in 3D or tree'
		: !refs.length ? bodyName(target)
			: `${refs.length} selected${tangentCount > 0 ? ` · ${tangentCount} tangent` : ''}`;
	shellTargetStatus.classList.toggle('empty', target === undefined);
	clearShellTarget.hidden = target === undefined;
}

function handleShellChange(side: ShellSide, thickness: number, commit: boolean): void {
	if (tool !== 'shell') return;
	const field = side === 'inside' ? shellInside : shellOutside;
	field.value = String(thickness);
	syncShell(commit);
}

function receiveShellPreview(data: Extract<ModelResult, { type: 'shell-preview' }>): void {
	shellPreviewInFlight = false;
	if (shellWanted?.request !== data.request || tool !== 'shell' || opening) {
		dispatchShellPreview();
		return;
	}
	const preview = data.body;
	if (preview) {
		shellReady = shellWanted.step;
		shellPreview = { step: shellReady, preview };
		view?.setFaceToolPreview('shell', [preview]);
	}
	syncShell();
	show(data.failure ?? 'Apply Shell to keep the preview.', Boolean(data.failure));
}

function shellStep(feature: ShellFeature): ShellStep {
	const { kind, id, target, faces, direction, insideThickness, outsideThickness, tangentChain } = feature;
	return { kind, id, target, faces, direction, insideThickness, outsideThickness, tangentChain };
}

function applyShell(): void {
	if (tool !== 'shell' || opening || !shellReady) return;
	const step = shellReady;
	const previous = shellFeature;
	const updated: Feature = { ...step, name: previous?.name, suppressed: previous?.suppressed };
	saveFeatureExpressions(updated);
	const changed = !previous || JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
		|| JSON.stringify(shellStep(previous)) !== JSON.stringify(step);
	if (changed) {
		const before = checkpoint();
		if (previous) project.features[project.features.indexOf(previous)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('faceTool');
	tool = 'select';
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(previous ? undefined : updated);
}

function beginDraft(feature?: DraftFeature): void {
	if (!editorReady || opening || (tool === 'draft' && draftEdit?.feature === feature)) return;
	const preselected = feature ? [] : selectedFaceRefs(primaryScenePick()?.body);
	draftEdit = {
		feature,
		target: feature?.target ?? preselected[0]?.body,
		faces: feature ? [...feature.faces] : preselected.map(pick => pick.face),
		neutral: feature?.neutralPlane,
		pickingPlane: !feature && preselected.length > 0,
	};
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedFeatureId = feature?.id;
	profileSelection = [];
	sceneSelection = [];
	tool = 'draft';
	draftSettings.reset();
	draftAngle.value = String(feature?.angle ?? 0);
	restoreFeatureExpressions(feature);
	draftTangentChain.checked = feature?.tangentChain ?? true;
	updateInspector();
}

function draftBaseReady(): boolean {
	return tool === 'draft' && !opening && filletBaseRevision === revision
		&& rolledBackFeatureId === draftEdit?.feature?.id;
}

function pickDraftFace(target: BodyPick): void {
	const edit = draftEdit;
	if (!edit || !draftBaseReady() || target.face === undefined) return;
	const face = bodies.find(body => body.id === target.body)?.faceKeys[target.face];
	if (!face) return;
	if (edit.neutral?.kind === 'face' && edit.neutral.body === target.body && sameFace(edit.neutral.face, face)) {
		show('Choose a different face from the neutral plane.', true);
		return;
	}
	if (edit.target !== target.body) edit.faces = [];
	edit.target = target.body;
	edit.faces = edit.faces.some(other => sameFace(other, face))
		? edit.faces.filter(other => !sameFace(other, face)) : [...edit.faces, face];
	if (!edit.faces.length) edit.target = undefined;
	updateInspector();
}

function pickDraftNeutral(target: SketchPickTarget): void {
	const edit = draftEdit;
	if (!edit || !draftBaseReady() || !edit.pickingPlane) return;
	let neutral: DraftNeutralPlane;
	if (target.kind === 'plane') {
		neutral = { kind: 'datum', axis: target.axis };
	} else if (target.kind === 'construction') {
		const item = constructionEntry(target.id);
		const geometry = item && constructionResolver().item(item.id)?.geometry;
		if (geometry?.kind !== 'plane') return;
		neutral = { kind: 'frame', plane: geometry.plane, name: item?.name };
	} else {
		const { body, face: index } = target.pick;
		const summary = bodies.find(entry => entry.id === body);
		const face = index === undefined ? undefined : summary?.faceKeys[index];
		if (!face) return;
		if (body === edit.target && edit.faces.some(ref => sameFace(ref, face))) {
			show('Choose a different face for the neutral plane.', true);
			return;
		}
		neutral = { kind: 'face', body, face };
	}
	edit.neutral = neutral;
	edit.pickingPlane = false;
	updateInspector();
}

function dispatchDraftPreview(): void {
	if (!draftWanted || draftPreviewInFlight || draftPreviewTimer !== undefined) return;
	const { request, step } = draftWanted;
	draftPreviewInFlight = true;
	workerSend({ type: 'draft-preview', request, steps: builtSteps, step });
}

function syncDraft(immediate = false): void {
	const edit = tool === 'draft' && !opening ? draftEdit : undefined;
	if (!edit && !draftEdit) return;
	const target = edit?.target;
	const neutral = edit?.neutral;
	const refs = edit && target !== undefined ? edit.faces.map(face => ({ body: target, face })) : [];
	const ready = Boolean(edit && draftBaseReady());
	const missing = ready && (refs.some(ref => !hasFace(ref)) || (neutral?.kind === 'face' && !hasFace(neutral)));
	const tangentChain = draftTangentChain.checked;
	const angle = fieldNumber(draftAngle);
	const valid = validDraftAngle(angle);
	const available = ready && !missing && refs.length > 0 && neutral !== undefined;
	const selectionKey = available ? JSON.stringify([revision, target, edit?.faces, neutral, tangentChain]) : '';
	if (selectionKey !== draftSelectionKey) {
		draftSelectionKey = selectionKey;
		draftFrame = draftTangentFaces = undefined;
		if (!previewHold) view?.setFaceToolPreview('draft');
	}
	// Resolve the hinge at zero even when the angle field is empty or invalid.
	const previewAngle = valid ? angle : 0;
	const key = available ? JSON.stringify([selectionKey, previewAngle]) : undefined;
	if (key !== draftWanted?.key) {
		window.clearTimeout(draftPreviewTimer);
		draftPreviewTimer = undefined;
		draftWanted = draftReady = undefined;
		if (key && edit && target !== undefined && neutral) {
			const step: DraftStep = { kind: 'draft', id: edit.feature?.id ?? newId(), target,
				faces: edit.faces, neutralPlane: neutral, angle: previewAngle, tangentChain };
			draftWanted = { request: ++requestId, key, step };
			if (immediate || angle === 0) dispatchDraftPreview();
			else draftPreviewTimer = window.setTimeout(() => {
				draftPreviewTimer = undefined;
				dispatchDraftPreview();
			}, 70);
			if (valid) show(angle === 0 ? 'Locating the draft hinge…' : 'Updating draft preview…');
		}
	} else if (immediate && draftPreviewTimer !== undefined) {
		window.clearTimeout(draftPreviewTimer);
		draftPreviewTimer = undefined;
		dispatchDraftPreview();
	}
	const highlighted = target !== undefined && draftTangentFaces
		? draftTangentFaces.map(face => ({ body: target, face })) : resolveFacePicks(refs);
	const neutralFace = neutral?.kind === 'face' ? resolveFacePicks([neutral])[0] : undefined;
	const neutralPlane = neutral?.kind === 'datum' ? datumFrame({ axis: neutral.axis, offset: 0 })
		: neutral?.kind === 'frame' ? neutral.plane : undefined;
	const gizmo = draftFrame && target !== undefined && visibility.bodies.group && !visibility.bodies.hidden.has(target)
		? { frame: draftFrame, angle: previewAngle } : undefined;
	view?.setDraftState(gizmo, highlighted, neutralFace, neutralPlane);

	if (!edit) {
		draftEdit = undefined;
		return;
	}
	if (missing) show(missingDraftFace, true);
	else if (ready && edit.pickingPlane) show('Select a planar face, origin plane, or construction plane.');
	else if (ready && !refs.length) show('Select faces to draft.');
	else if (ready && !neutral) show('Pick the neutral plane.');
	else if (ready && !valid) show('Enter an angle between −89.9° and 89.9°.', true);

	const tangentCount = (draftTangentFaces?.length ?? refs.length) - refs.length;
	draftPickFaces.textContent = refs.length ? `${refs.length} selected${tangentCount > 0 ? ` · ${tangentCount} tangent` : ''}` : 'Select in 3D';
	draftPickFaces.classList.toggle('empty', !refs.length);
	draftPickFaces.setAttribute('aria-pressed', String(!edit.pickingPlane));
	draftPickPlane.textContent = neutral?.kind === 'face' ? 'Planar face'
		: neutral?.kind === 'datum' ? neutral.axis : neutral?.name ?? (neutral ? 'Construction plane' : 'Select in 3D');
	draftPickPlane.classList.toggle('empty', !neutral);
	draftPickPlane.setAttribute('aria-pressed', String(edit.pickingPlane));
	draftClearFaces.hidden = !refs.length;
	draftClearPlane.hidden = !neutral;
	draftButton.disabled = !draftReady;
	draftButton.textContent = edit.feature ? 'Update' : 'Draft';
}

function handleDraftAngle(angle: number, commit: boolean): void {
	if (tool !== 'draft') return;
	draftAngle.value = String(angle);
	syncDraft(commit);
}

function receiveDraftPreview(data: Extract<ModelResult, { type: 'draft-preview' }>): void {
	draftPreviewInFlight = false;
	if (draftWanted?.request !== data.request || tool !== 'draft' || opening) {
		dispatchDraftPreview();
		return;
	}
	const { step } = draftWanted;
	const preview = data.preview;
	draftFrame = preview?.frame;
	draftTangentFaces = preview?.faces;
	draftReady = preview?.mesh ? step : undefined;
	view?.setFaceToolPreview('draft', preview?.mesh
		? [{ id: step.target, mesh: preview.mesh, faceMap: preview.faceMap }] : []);
	syncDraft();
	const failure = data.failure ?? preview?.failure;
	if (failure) show(failure, true);
	else if (validDraftAngle(fieldNumber(draftAngle)) && !draftEdit?.pickingPlane) {
		show(draftReady ? 'Apply Draft to keep the preview.' : 'Drag the angle gizmo or enter an angle.');
	}
}

function draftStep(feature: DraftFeature): DraftStep {
	const { kind, id, target, faces, neutralPlane, angle, tangentChain } = feature;
	return { kind, id, target, faces, neutralPlane, angle, tangentChain };
}

function applyDraft(): void {
	if (tool !== 'draft' || opening || !draftReady) return;
	const step = draftReady;
	const previous = draftEdit?.feature;
	const updated: Feature = { ...step, name: previous?.name, suppressed: previous?.suppressed };
	saveFeatureExpressions(updated);
	const changed = !previous || JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
		|| JSON.stringify(draftStep(previous)) !== JSON.stringify(step);
	if (changed) {
		const before = checkpoint();
		if (previous) project.features[project.features.indexOf(previous)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('faceTool');
	tool = 'select';
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(previous ? undefined : updated);
}

function roundCoord(value: number): number {
	const rounded = Math.round(value * 1000) / 1000;
	return Object.is(rounded, -0) || Math.abs(rounded) < 1e-9 ? 0 : rounded;
}

function formatPoint3(p: Point3): string {
	return `${number.format(p[0])}, ${number.format(p[1])}, ${number.format(p[2])}`;
}

function setMoveVectorInputs(
	inputs: readonly [HTMLInputElement, HTMLInputElement, HTMLInputElement], values: Point3, keepUnchangedExpressions = false,
): void {
	for (const [index, field] of inputs.entries()) {
		const value = roundCoord(values[index]);
		if (keepUnchangedExpressions && controlExpression(field) && roundCoord(fieldNumber(field)) === value) continue;
		field.value = String(value);
	}
}

function beginMove(feature?: MoveFeature): void {
	if (!editorReady || opening || (tool === 'move' && moveEdit?.feature === feature)) return;
	let object: MoveObject = feature?.object ?? 'bodies';
	let selectedBodies: number[] = [];
	let selectedFaces: FacePick[] = [];
	let pivot: Point3 = [0, 0, 0];
	let customPivot = Boolean(feature);
	if (feature) {
		selectedBodies = [...feature.bodies];
		selectedFaces = feature.faces.map(pick => ({ body: pick.body, face: { ...pick.face } }));
		pivot = [...feature.pivot];
	} else {
		const bodySet = new Set<number>();
		for (const pick of sceneSelection) bodySet.add(pick.body);
		selectedBodies = [...bodySet];
		const lastPick = sceneSelection.at(-1);
		if (lastPick) {
			pivot = (lastPick.face !== undefined ? view?.faceCenter(lastPick) : undefined)
				?? view?.bodyCenter(lastPick.body) ?? [0, 0, 0];
		}
	}
	const moveType: MoveType = feature?.moveType ?? 'free';
	const originPoint: Point3 | undefined = feature?.originPoint ? [...feature.originPoint] : undefined;
	const targetPoint: Point3 | undefined = feature?.targetPoint ? [...feature.targetPoint] : undefined;
	moveEdit = {
		feature,
		object,
		bodies: selectedBodies,
		faces: selectedFaces,
		moveType,
		pivot,
		customPivot,
		originPoint,
		targetPoint,
		pickSlot: 'selection',
	};
	profileRequestSeq++;
	currentUnion = undefined;
	currentId = undefined;
	selectedFeatureId = feature?.id;
	profileSelection = [];
	sceneSelection = [];
	tool = 'move';
	moveSettings.reset();
	moveObjectSelect.value = object;
	moveTypeSelect.value = moveType;
	moveCopy.checked = feature?.createCopy ?? false;
	const tr: Point3 = feature ? feature.translation : [0, 0, 0];
	const rot: Point3 = feature ? feature.rotation : [0, 0, 0];
	setMoveVectorInputs([moveDx, moveDy, moveDz], tr);
	setMoveVectorInputs([moveRx, moveRy, moveRz], rot);
	const posBase = originPoint ?? pivot;
	setMoveVectorInputs([movePx, movePy, movePz], [posBase[0] + tr[0], posBase[1] + tr[1], posBase[2] + tr[2]]);
	restoreFeatureExpressions(feature);
	updateInspector();
}

function moveBaseReady(): boolean {
	return tool === 'move' && !opening && filletBaseRevision === revision
		&& rolledBackFeatureId === moveEdit?.feature?.id;
}

function defaultMovePivot(edit: NonNullable<typeof moveEdit>): Point3 {
	if (edit.object === 'faces') {
		const lastFace = edit.faces.at(-1);
		const resolved = lastFace ? resolveFacePicks([lastFace])[0] : undefined;
		return (resolved ? view?.faceCenter(resolved) : undefined) ?? [0, 0, 0];
	}
	const lastBody = edit.bodies.at(-1);
	return (lastBody !== undefined ? view?.bodyCenter(lastBody) : undefined) ?? [0, 0, 0];
}

function pickMoveBody(pick: BodyPick): void {
	const edit = moveEdit;
	if (!edit || !moveBaseReady() || edit.object !== 'bodies' || edit.pickSlot !== 'selection') return;
	const exists = edit.bodies.includes(pick.body);
	edit.bodies = exists ? edit.bodies.filter(id => id !== pick.body) : [...edit.bodies, pick.body];
	if (!edit.customPivot) {
		if (!exists) {
			edit.pivot = (pick.face !== undefined ? view?.faceCenter(pick) : undefined)
				?? view?.bodyCenter(pick.body) ?? [0, 0, 0];
		} else {
			edit.pivot = defaultMovePivot(edit);
		}
	}
	updateInspector();
}

function pickMoveFace(target: BodyPick): void {
	const edit = moveEdit;
	if (!edit || !moveBaseReady() || edit.object !== 'faces' || edit.pickSlot !== 'selection' || target.face === undefined) return;
	const face = bodies.find(body => body.id === target.body)?.faceKeys[target.face];
	if (!face) return;
	const pick: FacePick = { body: target.body, face };
	const exists = edit.faces.some(other => sameFacePick(other, pick));
	edit.faces = exists ? edit.faces.filter(other => !sameFacePick(other, pick)) : [...edit.faces, pick];
	if (!edit.customPivot) {
		if (!exists) {
			edit.pivot = view?.faceCenter(target) ?? [0, 0, 0];
		} else {
			edit.pivot = defaultMovePivot(edit);
		}
	}
	updateInspector();
}

function pickMovePoint(point: Point3): void {
	const edit = moveEdit;
	if (!edit || !moveBaseReady() || edit.pickSlot === 'selection') return;
	const clean: Point3 = [roundCoord(point[0]), roundCoord(point[1]), roundCoord(point[2])];
	if (edit.pickSlot === 'pivot') {
		const { pivot: curPivot, translation, rotation, valid } = readMoveTransform(edit);
		if (valid && edit.object === 'bodies' && hasMoveMotion(translation, rotation)) {
			// Map the clicked point back to the body's source frame and update translation so the moved body stays in place
			// while the gizmo lands exactly on the picked point.
			const rad = Math.PI / 180;
			const rotMat = new Matrix4().makeRotationFromEuler(new Euler(rotation[0] * rad, rotation[1] * rad, rotation[2] * rad, 'ZYX'));
			const invRot = rotMat.clone().transpose();
			const rel = new Vector3(
				clean[0] - curPivot[0] - translation[0],
				clean[1] - curPivot[1] - translation[1],
				clean[2] - curPivot[2] - translation[2],
			).applyMatrix4(invRot);
			const nextPivot: Point3 = [
				roundCoord(curPivot[0] + rel.x),
				roundCoord(curPivot[1] + rel.y),
				roundCoord(curPivot[2] + rel.z),
			];
			edit.pivot = nextPivot;
			if (edit.moveType !== 'rotate') {
				setMoveVectorInputs([moveDx, moveDy, moveDz], [
					clean[0] - nextPivot[0],
					clean[1] - nextPivot[1],
					clean[2] - nextPivot[2],
				]);
			}
		} else {
			edit.pivot = clean;
		}
		edit.customPivot = true;
		edit.pickSlot = 'selection';
	} else if (edit.pickSlot === 'origin') {
		edit.originPoint = clean;
		edit.pivot = clean;
		edit.customPivot = true;
		if (edit.moveType === 'point_to_point') {
			if (edit.targetPoint) {
				setMoveVectorInputs([moveDx, moveDy, moveDz], [
					edit.targetPoint[0] - clean[0],
					edit.targetPoint[1] - clean[1],
					edit.targetPoint[2] - clean[2],
				]);
				edit.pickSlot = 'selection';
			} else {
				edit.pickSlot = 'target';
			}
		} else if (edit.moveType === 'point_to_position') {
			setMoveVectorInputs([movePx, movePy, movePz], clean);
			edit.pickSlot = 'selection';
		} else {
			edit.pickSlot = 'selection';
		}
	} else if (edit.pickSlot === 'target') {
		edit.targetPoint = clean;
		if (edit.originPoint) {
			setMoveVectorInputs([moveDx, moveDy, moveDz], [
				clean[0] - edit.originPoint[0],
				clean[1] - edit.originPoint[1],
				clean[2] - edit.originPoint[2],
			]);
		}
		edit.pickSlot = 'selection';
	}
	updateInspector();
}

function handleTransformChange(
	next: { translation: [number, number, number]; rotation: [number, number, number] },
	commit: boolean,
): void {
	if (tool === 'primitive' && primitiveDraft?.point) {
		if (primitiveDraft.point.kind === 'reference') {
			primitivePointOffset.value = String(roundCoord(next.translation[2]));
		} else {
			primitivePointX.value = String(roundCoord(next.translation[0]));
			primitivePointY.value = String(roundCoord(next.translation[1]));
			primitivePointZ.value = String(roundCoord(next.translation[2]));
		}
		primitiveDraft.error = undefined;
		syncPrimitive();
		refreshConstruction();
		return;
	}
	if (tool === 'extrude') {
		handleExtrudeDistance(1, next.translation[2]);
		return;
	}
	if (tool === 'construct' && constructionDraft) {
		if (constructionDraft.mode === 'spacePoint') {
			for (let i = 0; i < 3; i++) {
				const value = roundCoord(next.translation[i]);
				constructionDraft.values[i] = value;
				input(`construction-value-${i}`).value = String(value);
			}
			refreshConstruction();
			return;
		}
		if (constructionDraft.mode === 'offsetPlane' || constructionDraft.mode === 'angledPlane' || constructionDraft.mode === 'vertexPoint') {
			const idx = constructionDraft.mode === 'angledPlane' ? 1 : 0;
			const value = roundCoord(next.translation[2]);
			constructionDraft.values[idx] = value;
			input(`construction-value-${idx}`).value = String(value);
			refreshConstruction();
			return;
		}
	}
	if (tool !== 'move' || !moveEdit) return;
	const edit = moveEdit;
	if (edit.moveType === 'point_to_position' && edit.originPoint) {
		setMoveVectorInputs([movePx, movePy, movePz], [
			edit.originPoint[0] + next.translation[0],
			edit.originPoint[1] + next.translation[1],
			edit.originPoint[2] + next.translation[2],
		], true);
	} else {
		if (edit.moveType !== 'rotate') {
			setMoveVectorInputs([moveDx, moveDy, moveDz], next.translation, true);
		}
		if (edit.moveType === 'free' || edit.moveType === 'rotate') {
			setMoveVectorInputs([moveRx, moveRy, moveRz], next.rotation, true);
		}
	}
	syncMove(commit);
}

function dispatchMovePreview(): void {
	if (!movePreviewWanted || movePreviewInFlight || movePreviewTimer !== undefined) return;
	const { request, step } = movePreviewWanted;
	movePreviewInFlight = true;
	workerSend({ type: 'move-preview', request, steps: builtSteps, step });
}

function readMoveTransform(edit: NonNullable<typeof moveEdit>): {
	pivot: Point3;
	translation: [number, number, number];
	rotation: [number, number, number];
	valid: boolean;
} {
	const type = edit.moveType;
	const pivot: Point3 = (type === 'point_to_point' || type === 'point_to_position') && edit.originPoint
		? edit.originPoint
		: edit.pivot;
	let translation: [number, number, number] = [0, 0, 0];
	let rotation: [number, number, number] = [0, 0, 0];
	let valid = true;
	if (type === 'point_to_position') {
		const px = fieldNumber(movePx), py = fieldNumber(movePy), pz = fieldNumber(movePz);
		if (!edit.originPoint || !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
			valid = false;
		} else {
			translation = [roundCoord(px - edit.originPoint[0]), roundCoord(py - edit.originPoint[1]), roundCoord(pz - edit.originPoint[2])];
		}
	} else if (type !== 'rotate') {
		const dx = fieldNumber(moveDx), dy = fieldNumber(moveDy), dz = fieldNumber(moveDz);
		if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) valid = false;
		else translation = [dx, dy, dz];
	}
	if (type === 'free' || type === 'rotate') {
		const rx = fieldNumber(moveRx), ry = fieldNumber(moveRy), rz = fieldNumber(moveRz);
		if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) valid = false;
		else rotation = [rx, ry, rz];
	}
	if (valid && (!validMoveVector(translation, 1e6) || !validMoveVector(rotation, 36_000))) valid = false;
	return { pivot, translation, rotation, valid };
}

function syncMove(immediate = false): void {
	const edit = tool === 'move' && !opening ? moveEdit : undefined;
	if (!edit && !moveEdit) return;
	if (!edit) {
		moveEdit = undefined;
		window.clearTimeout(movePreviewTimer);
		movePreviewTimer = undefined;
		movePreviewWanted = movePreviewReady = undefined;
		if (tool !== 'extrude' && tool !== 'construct') view?.setTransformGizmo(undefined);
		if (!previewHold) view?.setMoveBodyPreview(undefined);
		view?.setMovePointOverlay();
		view?.setFaceToolSelection('moveFace', []);
		if (!previewHold) view?.setFaceToolPreview('moveFace');
		return;
	}

	const ready = moveBaseReady();
	const { object, moveType } = edit;
	const createCopy = object === 'bodies' && moveCopy.checked;
	const bodyIds = new Set(bodies.map(b => b.id));
	const missingBodies = ready && object === 'bodies' && edit.bodies.some(id => !bodyIds.has(id));
	const missingFaces = ready && object === 'faces' && edit.faces.some(ref => !hasFace(ref));
	const hasSelection = object === 'bodies' ? edit.bodies.length > 0 : edit.faces.length > 0;
	const { pivot, translation, rotation, valid } = readMoveTransform(edit);
	const moving = hasMoveMotion(translation, rotation);
	const pointsReady = moveType === 'point_to_point'
		? Boolean(edit.originPoint && edit.targetPoint)
		: moveType === 'point_to_position'
			? Boolean(edit.originPoint)
			: true;

	// Update inspector row visibility
	movePivotRow.hidden = moveType === 'point_to_point' || moveType === 'point_to_position';
	moveOriginRow.hidden = moveType !== 'point_to_point' && moveType !== 'point_to_position';
	moveTargetRow.hidden = moveType !== 'point_to_point';
	moveCopyRow.hidden = object !== 'bodies';
	const showDistance = moveType === 'free' || moveType === 'translate' || moveType === 'point_to_point';
	const showPosition = moveType === 'point_to_position';
	const showAngle = moveType === 'free' || moveType === 'rotate';
	for (const row of Array.from(moveSettings.querySelectorAll<HTMLElement>('[data-move-field="distance"]'))) row.hidden = !showDistance;
	for (const row of Array.from(moveSettings.querySelectorAll<HTMLElement>('[data-move-field="position"]'))) row.hidden = !showPosition;
	for (const row of Array.from(moveSettings.querySelectorAll<HTMLElement>('[data-move-field="angle"]'))) row.hidden = !showAngle;

	// Selection & point button labels
	const selCount = object === 'bodies' ? edit.bodies.length : edit.faces.length;
	movePickSelection.textContent = selCount
		? `${selCount} ${object === 'bodies' ? (selCount === 1 ? 'body' : 'bodies') : (selCount === 1 ? 'face' : 'faces')}`
		: (object === 'bodies' ? 'Select bodies' : 'Select faces');
	movePickSelection.classList.toggle('empty', selCount === 0);
	movePickSelection.setAttribute('aria-pressed', String(edit.pickSlot === 'selection'));
	moveClearSelection.hidden = selCount === 0;

	movePickPivot.textContent = edit.customPivot ? formatPoint3(edit.pivot) : (hasSelection ? `Auto (${formatPoint3(edit.pivot)})` : 'Auto');
	movePickPivot.classList.toggle('empty', !edit.customPivot && !hasSelection);
	movePickPivot.setAttribute('aria-pressed', String(edit.pickSlot === 'pivot'));
	moveResetPivot.hidden = !edit.customPivot;

	movePickOrigin.textContent = edit.originPoint ? formatPoint3(edit.originPoint) : 'Select point';
	movePickOrigin.classList.toggle('empty', !edit.originPoint);
	movePickOrigin.setAttribute('aria-pressed', String(edit.pickSlot === 'origin'));
	moveClearOrigin.hidden = !edit.originPoint;

	movePickTarget.textContent = edit.targetPoint ? formatPoint3(edit.targetPoint) : 'Select point';
	movePickTarget.classList.toggle('empty', !edit.targetPoint);
	movePickTarget.setAttribute('aria-pressed', String(edit.pickSlot === 'target'));
	moveClearTarget.hidden = !edit.targetPoint;

	// Viewport face highlights & previews
	if (object === 'faces') {
		view?.setMoveBodyPreview(undefined);
		view?.setFaceToolSelection('moveFace', resolveFacePicks(edit.faces));
		const canPreviewFace = ready && !missingFaces && hasSelection && valid && moving && pointsReady;
		const key = canPreviewFace ? JSON.stringify([revision, edit.faces, pivot, translation, rotation]) : undefined;
		if (key !== movePreviewWanted?.key) {
			window.clearTimeout(movePreviewTimer);
			movePreviewTimer = undefined;
			movePreviewWanted = movePreviewReady = undefined;
			if (!key) {
				if (!previewHold) view?.setFaceToolPreview('moveFace');
			} else {
				const step: MoveStep = {
					kind: 'move',
					id: edit.feature?.id ?? newId(),
					object: 'faces',
					bodies: [],
					faces: edit.faces.map(pick => ({ body: pick.body, face: { ...pick.face } })),
					pivot: [...pivot],
					translation: [...translation],
					rotation: [...rotation],
					createCopy: false,
				};
				movePreviewWanted = { request: ++requestId, key, step };
				if (immediate) dispatchMovePreview();
				else movePreviewTimer = window.setTimeout(() => {
					movePreviewTimer = undefined;
					dispatchMovePreview();
				}, 70);
				show('Updating move preview…');
			}
		} else if (immediate && movePreviewTimer !== undefined) {
			window.clearTimeout(movePreviewTimer);
			movePreviewTimer = undefined;
			dispatchMovePreview();
		}
	} else {
		window.clearTimeout(movePreviewTimer);
		movePreviewTimer = undefined;
		movePreviewWanted = movePreviewReady = undefined;
		view?.setFaceToolSelection('moveFace', []);
		if (!previewHold) view?.setFaceToolPreview('moveFace');
		if (ready && !missingBodies && hasSelection && valid && (moving || createCopy)) {
			view?.setMoveBodyPreview({
				bodies: edit.bodies,
				pivot,
				translation,
				rotation,
				createCopy,
			});
		} else {
			view?.setMoveBodyPreview(undefined);
		}
	}

	// Point-to-point / point-to-position overlay
	if (moveType === 'point_to_point') {
		view?.setMovePointOverlay(edit.originPoint, edit.targetPoint);
	} else if (moveType === 'point_to_position' && edit.originPoint) {
		const targetPos: Point3 = [
			edit.originPoint[0] + translation[0],
			edit.originPoint[1] + translation[1],
			edit.originPoint[2] + translation[2],
		];
		view?.setMovePointOverlay(edit.originPoint, moving ? targetPos : undefined);
	} else {
		view?.setMovePointOverlay();
	}

	// Universal Translate + Rotate Gizmo
	const showGizmo = ready && hasSelection && !missingBodies && !missingFaces
		&& edit.pickSlot === 'selection'
		&& moveType !== 'point_to_point'
		&& (moveType !== 'point_to_position' || Boolean(edit.originPoint));
	if (showGizmo) {
		const gizmoOrigin: Point3 = [
			pivot[0] + translation[0],
			pivot[1] + translation[1],
			pivot[2] + translation[2],
		];
		const gizmoState: TransformGizmoState = {
			origin: gizmoOrigin,
			translation,
			rotation,
			translateAxes: moveType === 'rotate' ? [] : ['x', 'y', 'z'],
			translatePlanes: moveType === 'rotate' ? [] : ['xy', 'yz', 'xz'],
			rotateAxes: moveType === 'free' || moveType === 'rotate' ? ['x', 'y', 'z'] : [],
		};
		view?.setTransformGizmo(gizmoState);
	} else {
		view?.setTransformGizmo(undefined);
	}

	// Status hint & primary action button
	const canSubmit = object === 'bodies'
		? ready && !missingBodies && hasSelection && valid && pointsReady && (moving || createCopy)
		: Boolean(movePreviewReady);
	moveButton.disabled = !canSubmit;
	moveButton.textContent = edit.feature ? 'Update' : (createCopy ? 'Copy' : 'Move');

	if (missingFaces) show(missingMoveFace, true);
	else if (missingBodies) show('A selected body is unavailable.', true);
	else if (ready && edit.pickSlot === 'pivot') show('Click any vertex, midpoint, face center, sketch or construction point to set the pivot.');
	else if (ready && edit.pickSlot === 'origin') show('Select the origin point.');
	else if (ready && edit.pickSlot === 'target') show('Select the target point.');
	else if (ready && !hasSelection) show(object === 'bodies' ? 'Select bodies in 3D or the tree to move.' : 'Select faces in 3D to move.');
	else if (ready && moveType === 'point_to_point' && !edit.originPoint) show('Select an origin point.');
	else if (ready && moveType === 'point_to_point' && !edit.targetPoint) show('Select a target point.');
	else if (ready && moveType === 'point_to_position' && !edit.originPoint) show('Select an origin point.');
	else if (ready && !valid) show('Enter finite move distances and angles.', true);
	else if (ready && object === 'bodies' && canSubmit) show(`Apply ${createCopy ? 'Copy' : 'Move'} to keep the preview.`);
}

function receiveMovePreview(data: Extract<ModelResult, { type: 'move-preview' }>): void {
	movePreviewInFlight = false;
	if (movePreviewWanted?.request !== data.request || tool !== 'move' || opening) {
		dispatchMovePreview();
		return;
	}
	const { step } = movePreviewWanted;
	movePreviewReady = data.bodies?.length ? step : undefined;
	view?.setFaceToolPreview('moveFace', data.bodies ?? []);
	syncMove();
	if (data.failure) show(data.failure, true);
	else if (movePreviewReady) show('Apply Move to keep the preview.');
}

function moveStep(feature: MoveFeature): MoveStep {
	const { kind, id, object, bodies: moveBodies, faces, pivot, translation, rotation, createCopy } = feature;
	return { kind, id, object, bodies: moveBodies, faces, pivot, translation, rotation, createCopy };
}

function applyMove(): void {
	const edit = moveEdit;
	if (tool !== 'move' || opening || !edit || moveButton.disabled) return;
	const { pivot, translation, rotation, valid } = readMoveTransform(edit);
	if (!valid) return;
	const previous = edit.feature;
	const createCopy = edit.object === 'bodies' && moveCopy.checked;
	const step: MoveStep = edit.object === 'faces' && movePreviewReady
		? movePreviewReady
		: {
			kind: 'move',
			id: previous?.id ?? newId(),
			object: edit.object,
			bodies: edit.object === 'bodies' ? [...edit.bodies] : [],
			faces: edit.object === 'faces' ? edit.faces.map(pick => ({ body: pick.body, face: { ...pick.face } })) : [],
			pivot: [...pivot],
			translation: [...translation],
			rotation: [...rotation],
			createCopy,
		};
	const updated: MoveFeature & { expressions?: Expressions } = {
		...step,
		moveType: edit.moveType,
		...(edit.originPoint ? { originPoint: [...edit.originPoint] as Point3 } : {}),
		...(edit.targetPoint ? { targetPoint: [...edit.targetPoint] as Point3 } : {}),
		name: previous?.name,
		suppressed: previous?.suppressed,
	};
	saveFeatureExpressions(updated);
	const changed = !previous || JSON.stringify((previous as Feature).expressions) !== JSON.stringify(updated.expressions)
		|| JSON.stringify(moveStep(previous)) !== JSON.stringify(step)
		|| previous.moveType !== updated.moveType;
	if (changed) {
		const before = checkpoint();
		if (previous) project.features[project.features.indexOf(previous)] = updated;
		else insertFeature(updated);
		history.record(before);
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) {
		holdToolPreview(edit.object === 'faces' ? 'faceTool' : 'moveBody');
	}
	tool = 'select';
	selectedFeatureId = updated.id;
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(previous ? undefined : updated);
}

function extrudeInputsValid(): boolean {
	const twoSides = extrudeDirection.value === 'two';
	return validExtrudeDistances(fieldNumber(depth), twoSides ? fieldNumber(extrudeDistance2) : 0)
		&& Number.isFinite(fieldNumber(taperAngle))
		&& (!twoSides || (Number.isFinite(fieldNumber(extrudeTaper2)) ))
		&& Number.isFinite(fieldNumber(extrudeOffset));
}

function autoExtrudeOperation(): boolean {
	return tool === 'extrude' && !opening && !extrudeOperationManual && extrudeFeatureId === undefined
		&& profileSelection.length > 0 && extrusionTarget.options.length > 1;
}

function syncExtrudeOperation(): void {
	const first = profileSelection[0];
	if (!first || !autoExtrudeOperation() || !extrudeInputsValid() || preparedSequence !== buildSequence) {
		extrusionCheck = undefined;
		window.clearTimeout(extrusionCheckTimer);
		extrusionCheckTimer = undefined;
		return;
	}
	const step: ExtrusionStep = {
		kind: 'extrusion', id: newId(), support: null, plane: first.plane, profile: null, sides: [], target: null,
		profiles: profileSelection.flatMap(item => item.kind === 'profile'
			? [reprojectProfile(item.region.profile, item.plane, first.plane)] : []),
		faces: profileSelection.flatMap(item => item.kind === 'face' ? [item.face] : []),
		...readExtrusionExtents(),
		operation: fieldNumber(depth) < 0 ? 'cut' : 'join',
		reverse: false,
	};
	const key = JSON.stringify([buildSequence, step]);
	if (extrusionCheck?.key === key) return;
	extrusionCheck = { key, request: ++requestId, step, done: false };
	window.clearTimeout(extrusionCheckTimer);
	extrusionCheckTimer = window.setTimeout(() => {
		extrusionCheckTimer = undefined;
		dispatchExtrusionCheck();
	}, 80);
}

function dispatchExtrusionCheck(): void {
	if (extrusionCheckInFlight || !extrusionCheck || extrusionCheck.done) return;
	extrusionCheckInFlight = true;
	workerSend({ type: 'extrusion-targets', request: extrusionCheck.request, steps: builtSteps, step: extrusionCheck.step });
}

function receiveExtrusionTargets(data: Extract<ModelResult, { type: 'extrusion-targets' }>): void {
	extrusionCheckInFlight = false;
	if (extrusionCheck?.request !== data.request) {
		if (extrusionCheckTimer === undefined) dispatchExtrusionCheck();
		return;
	}
	extrusionCheck.done = true;
	extrusionCheck.failed = !data.result;
	if (data.result) {
		const { operation: next, targets } = data.result;
		operation.value = next;
		if (targets.length && !targets.includes(Number(extrusionTarget.value))) {
			extrusionTarget.value = targets.length === 1 ? String(targets[0]) : '';
		}
		syncExtrudeGizmo();
	}
	updateExtrudeButton();
}

function updateExtrudeButton(): void {
	const needsTarget = operation.value !== 'new';
	extrusionTargetRow.hidden = !needsTarget;
	const twoSides = extrudeDirection.value === 'two';
	element('extrude-distance-label').textContent = twoSides ? 'Distance 1' : 'Distance';
	element('extrude-taper-label').textContent = twoSides ? 'Taper Angle 1' : 'Taper Angle';
	element('extrude-distance-2-row').hidden = extrudeDistance2.disabled = !twoSides;
	element('extrude-taper-2-row').hidden = extrudeTaper2.disabled = !twoSides;
	const checking = autoExtrudeOperation() && extrudeInputsValid()
		&& (preparedSequence !== buildSequence || extrusionCheck?.done === false);
	extrudeOperationStatus.textContent = checking ? 'Checking for intersecting bodies…'
		: extrusionCheck?.failed ? 'Could not choose an operation automatically. Choose an operation.' : '';
	extrudeOperationStatus.hidden = !extrudeOperationStatus.textContent;
	extrude.disabled = Boolean(opening) || !profileSelection.length
		|| !extrudeInputsValid() || checking
		|| (needsTarget && extrusionTarget.value === '');
}

function extrusionTargets(): number[] {
	const index = featureIndexById(extrudeFeatureId);
	return bodyIdsBefore(project, index < 0 ? timelineActiveCount() : index, splitBodiesByFeature);
}

function setExtrusionTargets(candidates: number[], target: number | null | undefined): void {
	for (const option of Array.from(operation.options)) option.disabled = option.value !== 'new' && !candidates.length;
	if (!candidates.length) operation.value = 'new';
	bodyOptions(extrusionTarget, candidates, target, 'Choose a target');
}

function beginNewExtrude(): void {
	if (!editorReady || opening || (tool === 'extrude' && extrudeFeatureId === undefined)) return;
	const sketchId = selectedSketch();
	const regions = selectedRegions;
	const preselected = selectedProfileFaces();
	profileRequestSeq++;
	tool = 'extrude';
	sceneSelection = [];
	selectedFeatureId = undefined;
	currentUnion = undefined;
	extrudeFeatureId = undefined;
	profileSelection = [];
	depth.value = depth.defaultValue;
	extrudeDirection.value = 'one';
	extrudeDistance2.value = extrudeDistance2.defaultValue;
	extrudeTaper2.value = extrudeTaper2.defaultValue;
	extrudeOffset.value = extrudeOffset.defaultValue;
	extrudeOperationManual = false;
	taperAngle.value = taperAngle.defaultValue;
	const candidates = extrusionTargets();
	operation.value = candidates.length ? 'join' : 'new';
	setExtrusionTargets(candidates, candidates.length === 1 ? candidates[0] : undefined);
	const addedProfiles = sketchId !== undefined && regions !== undefined && addSketchProfiles(sketchId, regions);
	updateInspector();
	if (addedProfiles) {
		show(extrudeDragHint);
	} else if (preselected.length) {
		show('Reading selected faces…');
		void addSelectedProfileFaces(preselected);
	} else {
		show('Select one or more sketch profiles or planar faces on the same plane.');
	}
}

function findBodyPickForFace(key: FaceKey): BodyPick | undefined {
	for (const body of bodies) {
		const faceIndex = body.faces.findIndex((_, index) => sameFace(planarFaceKey(body, index) ?? null, key));
		if (faceIndex >= 0) return { body: body.id, face: faceIndex };
	}
	return undefined;
}

async function editExtrusionFeature(feature: ExtrusionFeature): Promise<void> {
	const seq = ++profileRequestSeq;
	tool = 'extrude';
	sceneSelection = [];
	selectedFeatureId = feature.id;
	currentUnion = undefined;
	extrudeFeatureId = feature.id;
	profileSelection = [];
	extrudeOperationManual = true;
	const isNegative = (feature.operation === 'cut') !== feature.reverse;
	depth.value = String(isNegative ? -feature.depth : feature.depth);
	taperAngle.value = String(feature.taperAngle ?? 0);
	extrudeDirection.value = feature.direction ?? 'one';
	extrudeDistance2.value = String(feature.depth2 ?? 0);
	extrudeTaper2.value = String(feature.taperAngle2 ?? 0);
	extrudeOffset.value = String(feature.offset ?? 0);
	restoreFeatureExpressions(feature);
	const candidates = extrusionTargets();
	operation.value = feature.operation;
	setExtrusionTargets(candidates, feature.target);
	updateInspector();
	await activeRebuild;
	if (seq !== profileRequestSeq || tool !== 'extrude' || extrudeFeatureId !== feature.id || opening) return;
	await loadProfileSelection(feature, seq);
}

async function loadProfileSelection(feature: ExtrusionFeature | RevolutionFeature | LoftFeature | SweepFeature, seq: number): Promise<void> {
	const sources = profileSources(feature);
	const earlierSteps = profileSteps();
	const activeTool = tool;

	const resolved: ProfileSelectionItem[] = [];
	for (const src of sources) {
		if (src.kind === 'sketch') {
			const sketch = project.sketches.find(entry => entry.id === src.sketch);
			const state = states.get(src.sketch);
			const region = resolvedRegion(state, src.region);
			const plane = sketch ? sketchPlaneFrame(sketch) : undefined;
			if (sketch && state && region && plane) {
				resolved.push({
					kind: 'profile',
					sketchId: sketch.id,
					regionIndex: state.regions.indexOf(region),
					plane,
					region,
				});
			}
		} else {
			try {
				const projected = await askProjection(src.face, earlierSteps);
				if (seq !== profileRequestSeq || tool !== activeTool || profileFeatureId() !== feature.id || opening) return;
				if (projected.region) {
					const match = findBodyPickForFace(src.face);
					resolved.push({
						kind: 'face',
						face: src.face,
						bodyId: match?.body ?? feature.target ?? src.face.feature,
						pick: match,
						plane: projected.frame,
						profile: projected.region,
					});
				}
			} catch (error) {
				if (seq !== profileRequestSeq) return;
				show(error instanceof Error ? error.message : String(error), true);
			}
		}
	}
	if (seq !== profileRequestSeq || tool !== activeTool || profileFeatureId() !== feature.id || opening) return;
	profileSelection = resolved;
	updateInspector();
}

function chooseSketch(id: number | undefined, regions?: SketchRegionSelection, line?: string, rebuildTree = true): void {
	selectedConstructionId = undefined;
	profileRequestSeq++;
	selectedEdges = [];
	currentId = id;
	selectedRegions = regions;
	selectedSketchLine = line;
	selectedFeatureId = undefined;
	currentUnion = undefined;
	extrudeFeatureId = undefined;
	profileSelection = [];
	tool = 'select';
	sceneSelection = [];
	updateInspector(rebuildTree);
}

async function updateDraftProjection(): Promise<void> {
	if (sketchMode !== 'model' || opening || preparedSequence !== buildSequence) return;
	const sequence = buildSequence;
	for (const sketch of project.sketches) {
		if (!sketch.support || sketch.snapshot === undefined || sketchFeatureIndex(sketch.id) >= 0) continue;
		const placement = placements.get(sketch.id);
		if (!placement || !sameFace(placement.support, sketch.support)) continue;
		const snapshot = sketch.snapshot;
		try {
			const state = await askProjectedState(snapshot, sketch.links, placement.projection.edges, sketch.constructionEdges);
			if (sequence !== buildSequence || opening) return;
			if (sketch.snapshot !== snapshot) continue;
			states.set(sketch.id, state);
			updateSketchViewport();
		} catch {
			if (sequence !== buildSequence) return;
		}
	}
}

function showBuildTime(startedAt = buildStartedAt): void {
	if (startedAt === undefined) return;
	buildStartedAt = undefined;
	const milliseconds = Math.round(performance.now() - startedAt);
	const duration = milliseconds < 1 ? '<1 ms'
		: milliseconds < 1000 ? `${number.format(milliseconds)} ms`
		: `${number.format(Math.round(milliseconds / 10) / 100)} s`;
	buildTime.value = `Build time ${duration}`;
	buildTime.hidden = false;
}

function invalidate(): void {
	revision++;
	solidRevision = undefined;
	filletBaseRevision = undefined;
	exportStep.disabled = true;
	buildStartedAt = undefined;
	buildTime.hidden = true;
	buildTime.value = '';
	sceneSelection = [];
	updateInspector();
}

function clearModel(): void {
	previewHold = false;
	buildSequence++;
	builtSteps = [];
	splitBodiesByFeature.clear();
	selectedEdges = [];
	kernelBlockedFillets = [];
	placements.clear();
	bodies = [];
	rolledBackFeatureId = undefined;
	invalidate();
	view?.clear();
	workerSend({ type: 'clear' });
	lastRequest = '';
}

async function rebuild(appended?: Feature): Promise<void> {
	const startedAt = performance.now();
	const editId = editingFeatureId();
	const editIndex = featureIndexById(editId);
	const rollingBack = editIndex >= 0;
	rolledBackFeatureId = rollingBack ? editId : undefined;
	normalizeTimelineMarker();
	const markerCount = timelineActiveCount();
	const markerRolledBack = markerCount < project.features.length;
	const targetCount = rollingBack ? Math.min(editIndex, markerCount) : markerCount;
	// An in-flight edit can still be preparing steps while the last mesh is visible.
	const append = !rollingBack && solidRevision === revision && preparedSequence === buildSequence && !blockedFeatures.size ? appended : undefined;
	const sequence = ++buildSequence;
	if (!project.features.length) {
		syncExtrudedSketchVisibility([]);
		clearModel();
		return;
	}
	const steps = append ? [...builtSteps] : [];
	const splitBodies = append ? new Map(splitBodiesByFeature) : new Map<number, number[]>();
	const applied = append || rollingBack ? new Map(placements) : new Map<number, { support: FaceKey; projection: FaceProjection }>();
	const chain = new FeatureChain();
	for (const step of steps) chain.add(step, splitBodies.get(step.id));
	const blocked = new Map<number, string>();
	const hasSuppression = project.features.some(feature => feature.suppressed);
	let incomplete: string | undefined;
	let resolvingProjection = false;
	let resolvingSplitBodies = false;
	const priorStatus = status.textContent ?? '';
	const priorError = status.hasAttribute('data-error');
	const targetFeatures = append ? [append] : project.features.slice(0, targetCount);
	const sketchResults = new Map(project.sketches.map(sketch => [sketch.id, sketchParameterResults(sketch.snapshot, parameterValues)]));
	const validateGeometry = project.features.some(feature => feature.expressions)
		|| [...sketchResults.values()].some(results => results.length > 0);
	const reusableSteps = solidRevision === revision ? builtSteps : [];
	let validatedPrefix = steps.length;
	const block = (feature: Feature, message: string) => {
		blocked.set(feature.id, message);
		if (validateGeometry) chain.block(feature);
	};
	async function acceptFeature(feature: Feature, split = false): Promise<void> {
		const index = steps.length - 1;
		const reusable = validateGeometry && !split && index === validatedPrefix
			&& JSON.stringify(steps[index]) === JSON.stringify(reusableSteps[index]);
		if (reusable) validatedPrefix++;
		if (split || (validateGeometry && !reusable)) {
			if (!resolvingSplitBodies) {
				resolvingSplitBodies = true;
				exportStep.disabled = true;
				if (!rollingBack) show('Rebuilding part…');
			}
			try {
				const ids = await askBodyIds(steps, validateGeometry ? feature.id : undefined);
				if (sequence !== buildSequence) return;
				if (split) splitBodies.set(feature.id, ids.filter(body => splitBodyOwner(body) === feature.id));
			} catch (error) {
				if (sequence !== buildSequence) return;
				const message = error instanceof Error ? error.message : String(error);
				steps.pop();
				if (validateGeometry) block(feature, message);
				else incomplete = message;
				return;
			}
		}
		chain.add(feature, splitBodies.get(feature.id));
	}
	features: for (const saved of targetFeatures) {
		const resolved = resolveFeature(saved, parameterValues);
		const feature = resolved.feature;
		const supports = featureSupports(project, feature);
		const missing = chain.missingInput(feature, supports);
		if (feature.suppressed) {
			// A suppressed feature can still have a visible sketch on its original support.
			if (hasSketchInputs(feature)) {
				for (const id of featureSketchIds(feature)) {
					const sketch = project.sketches.find(entry => entry.id === id);
					if (sketch?.support && chain.solids.has(sketch.support.feature)) {
						try {
							const support = sketch.support;
							const projection = await askProjection(support, sketchProjectionSteps(sketch.id, steps));
							if (sequence !== buildSequence) return;
							applied.set(sketch.id, { support, projection });
						} catch {
							if (sequence !== buildSequence) return;
						}
					}
				}
			}
			continue;
		}
		if (missing || resolved.error) {
			block(feature, resolved.error ?? missing!);
			continue;
		}
		if (hasSketchInputs(feature)) {
			const sketchIds = featureSketchIds(feature);
			const badSketch = project.sketches.find(sketch => sketchIds.has(sketch.id)
				&& (sketchResults.get(sketch.id)?.some(result => typeof result === 'string') || states.get(sketch.id)?.parameterSolveError));
			if (badSketch) {
				const error = sketchResults.get(badSketch.id)?.find(result => typeof result === 'string')
					?? states.get(badSketch.id)?.parameterSolveError;
				block(feature, `${badSketch.name}: ${error}`);
				continue;
			}
		}
		if (feature.kind === 'union') {
			const { kind, id, target, source } = feature;
			steps.push({ kind, id, target, source });
			await acceptFeature(feature);
			if (sequence !== buildSequence) return;
			continue;
		}
		if (feature.kind === 'combine') {
			const { kind, id, target, tools, operation, offset, keepTools } = feature;
			steps.push({ kind, id, target, tools, operation, offset, keepTools });
			await acceptFeature(feature, operation === 'intersect');
			if (sequence !== buildSequence) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'draft') {
			steps.push(draftStep(feature));
			await acceptFeature(feature);
			if (sequence !== buildSequence) return;
			continue;
		}
		if (feature.kind === 'move') {
			steps.push(moveStep(feature));
			await acceptFeature(feature, feature.object === 'bodies' && feature.createCopy && feature.bodies.length > 1);
			if (sequence !== buildSequence) return;
			if (incomplete) break;
			continue;
		}
		if (feature.kind === 'remove') {
			steps.push(removeStep(feature));
			await acceptFeature(feature);
			if (sequence !== buildSequence) return;
			continue;
		}
		if (feature.kind === 'shell') {
			steps.push(shellStep(feature));
			await acceptFeature(feature);
			if (sequence !== buildSequence) return;
			continue;
		}
		if (feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'pull') {
			if (feature.kind === 'fillet') {
				const { kind, id, edges, parameters, tangentChain, cornerType } = feature;
				steps.push({ kind, id, edges, parameters, tangentChain, cornerType: cornerType ?? 'rolling_ball' });
			} else if (feature.kind === 'chamfer') {
				const { kind, id, edges, parameters, tangentChain, cornerType } = feature;
				steps.push({ kind, id, edges, parameters, tangentChain, cornerType: cornerType ?? 'miter' });
			} else {
				const { kind, id, faces, distance } = feature;
				steps.push({ kind, id, faces, distance });
			}
			await acceptFeature(feature);
			if (sequence !== buildSequence) return;
			continue;
		}
		if (feature.kind === 'primitive') {
			const { kind, id, support, plane, point, planePoint, pointOffset, shape, operation, target } = feature;
			steps.push({ kind, id, support, plane, point, planePoint, pointOffset, shape, operation, target });
			await acceptFeature(feature);
			if (sequence !== buildSequence) return;
			continue;
		}
		const sources = feature.kind === 'pipe' ? [] : profileSources(feature);
		if (!sources.length && feature.kind !== 'pipe') {
			if (validateGeometry) {
				block(feature, `Operation ${feature.id}: Choose at least one profile or face.`);
				continue features;
			}
			incomplete = `Operation ${feature.id}: Choose at least one profile or face.`;
			break;
		}
		if (feature.kind === 'loft') {
			if (sources.length < 2) {
				if (validateGeometry) {
					block(feature, `Operation ${feature.id}: Choose at least two profiles to loft.`);
					continue features;
				}
				incomplete = `Operation ${feature.id}: Choose at least two profiles to loft.`;
				break;
			}
			const loftProfiles: LoftProfileStep[] = [];
			const solvedSketches = new Map<number, { state: SketchState; plane: ProfilePlane | undefined }>();
			let failed = false;
			let blockedHere = false;
			for (const src of sources) {
				if (src.kind === 'face') {
					try {
						await askProjection(src.face, steps);
						if (sequence !== buildSequence) return;
					} catch (error) {
						if (sequence !== buildSequence) return;
						const message = error instanceof Error ? error.message : String(error);
						if (hasSuppression && message.includes('supporting face is missing or ambiguous')) {
							block(feature, message);
							blockedHere = true;
							break;
						}
						incomplete = `Operation ${feature.id}: ${message}`;
						failed = true;
						break;
					}
					loftProfiles.push({ kind: 'face', face: src.face });
					continue;
				}
				const sketch = project.sketches.find(entry => entry.id === src.sketch);
				if (!sketch) return;
				const solved = solvedSketches.get(sketch.id);
				let state = solved?.state ?? states.get(sketch.id);
				let plane = solved?.plane ?? sketch.plane;
				if (!state) return;
				if (!solved && (sketch.support || sketch.links.length)) {
					if (!resolvingProjection) {
						resolvingProjection = true;
						exportStep.disabled = true;
						show('Updating projected edges…');
					}
					const support = sketch.support;
					if (!support) {
						incomplete = `${sketch.name}: Restore the linked sketch to a supported face.`;
						failed = true;
						break;
					}
					let projected: FaceProjection;
					try {
						projected = await askProjection(support, sketchProjectionSteps(sketch.id, steps));
						if (sequence !== buildSequence) return;
					} catch (error) {
						if (sequence !== buildSequence) return;
						const message = error instanceof Error ? error.message : String(error);
						if (hasSuppression && message.includes('supporting face is missing or ambiguous')) {
							block(feature, message);
							blockedHere = true;
							break;
						}
						incomplete = `${sketch.name}: ${message}`;
						failed = true;
						break;
					}
					applied.set(sketch.id, { support, projection: projected });
					plane = projected.frame;
					try {
						state = await askProjectedState(sketch.snapshot, sketch.links, projected.edges, sketch.constructionEdges);
						if (sequence !== buildSequence) return;
						if (JSON.stringify(states.get(sketch.id)) !== JSON.stringify(state)) {
							states.set(sketch.id, state);
							sketch.snapshot = state.snapshot;
						}
					} catch (error) {
						if (sequence !== buildSequence) return;
						incomplete = `${sketch.name}: ${error instanceof Error ? error.message : String(error)}`;
						failed = true;
						break;
					}
				}
				if (state.projectionError) {
					incomplete = `${sketch.name}: ${state.projectionError}`;
					failed = true;
					break;
				}
				solvedSketches.set(sketch.id, { state, plane });
				const region = resolvedRegion(state, src.region);
				if (!region) {
					incomplete = `Choose a closed profile for ${sketch.name}.`;
					failed = true;
					break;
				}
				loftProfiles.push({
					kind: 'sketch',
					support: null,
					plane,
					profile: region.profile,
				});
			}
			if (blockedHere) continue;
			if (failed) {
				if (!validateGeometry) break;
				block(feature, incomplete ?? 'The feature inputs are unavailable.');
				incomplete = undefined;
				continue;
			}
			steps.push({
				kind: 'loft',
				id: feature.id,
				profiles: loftProfiles,
				operation: feature.operation,
				target: feature.target,
			});
			await acceptFeature(feature);
			if (sequence !== buildSequence) return;
			continue;
		}
		let anchorSupport: FaceKey | null = null;
		let anchorPlane: ProfilePlane | undefined;
		let anchorFrame: SketchPlane | undefined;
		const profiles: Profile[] = [];
		const faces: FaceKey[] = [];
		const sidesMap = new Map<string, NamedSide>();
		const profileSides: NamedSide[][] = [];
		let failed = false;
		let blockedHere = false;

		const axisRef = feature.kind === 'revolution' ? feature.axis : undefined;
		let axis: RevolveAxis | undefined = axisRef?.kind === 'line' ? undefined : axisRef;
		const sweepPathSketches = feature.kind === 'sweep' || feature.kind === 'pipe'
			? [...new Set(feature.path.flatMap(entry => entry.kind === 'sketch' ? [entry.sketch] : []))]
				.map(sketch => ({ kind: 'pathSketch' as const, sketch }))
			: [];
		const inputs = axisRef?.kind === 'line'
			? [...sources, { kind: 'axisSketch' as const, sketch: axisRef.sketch, line: axisRef.line }]
			: [...sources, ...sweepPathSketches];
		const solvedSketches = new Map<number, { state: SketchState; frame: SketchPlane }>();
		for (const src of inputs) {
			if (src.kind === 'face') {
				if (!anchorFrame) {
					try {
						const projected = await askProjection(src.face, steps);
						if (sequence !== buildSequence) return;
						anchorFrame = projected.frame;
						anchorSupport = src.face;
					} catch (error) {
						if (sequence !== buildSequence) return;
						const message = error instanceof Error ? error.message : String(error);
						if (hasSuppression && message.includes('supporting face is missing or ambiguous')) {
							block(feature, message);
							blockedHere = true;
							break;
						}
						incomplete = `Operation ${feature.id}: ${message}`;
						failed = true;
						break;
					}
				}
				faces.push(src.face);
				continue;
			}

			const sketch = project.sketches.find(entry => entry.id === src.sketch);
			if (!sketch) return;
			const solved = solvedSketches.get(sketch.id);
			let state = solved?.state ?? states.get(sketch.id);
			if (!state) return;
			let sketchFrame: SketchPlane;
			if (solved) {
				sketchFrame = solved.frame;
			} else if (sketch.support || sketch.links.length) {
				if (!resolvingProjection) {
					resolvingProjection = true;
					exportStep.disabled = true;
					show('Updating projected edges…');
				}
				const support = sketch.support;
				if (!support) {
					incomplete = `${sketch.name}: Restore the linked sketch to a supported face.`;
					failed = true;
					break;
				}
				let projected: FaceProjection;
				try {
					projected = await askProjection(support, sketchProjectionSteps(sketch.id, steps));
					if (sequence !== buildSequence) return;
				} catch (error) {
					if (sequence !== buildSequence) return;
					const message = error instanceof Error ? error.message : String(error);
					if (hasSuppression && message.includes('supporting face is missing or ambiguous')) {
						block(feature, message);
						blockedHere = true;
						break;
					}
					incomplete = `${sketch.name}: ${message}`;
					failed = true;
					break;
				}
				applied.set(sketch.id, { support, projection: projected });
				sketchFrame = projected.frame;
				try {
					state = await askProjectedState(sketch.snapshot, sketch.links, projected.edges, sketch.constructionEdges);
					if (sequence !== buildSequence) return;
					if (JSON.stringify(states.get(sketch.id)) !== JSON.stringify(state)) {
						states.set(sketch.id, state);
						sketch.snapshot = state.snapshot;
					}
				} catch (error) {
					if (sequence !== buildSequence) return;
					incomplete = `${sketch.name}: ${error instanceof Error ? error.message : String(error)}`;
					failed = true;
					break;
				}
			} else {
				const placement = sketch.plane ?? defaultPlane;
				sketchFrame = 'axis' in placement ? datumFrame(placement) : placement;
			}
			if (state.projectionError) {
				incomplete = `${sketch.name}: ${state.projectionError}`;
				failed = true;
				break;
			}
			solvedSketches.set(sketch.id, { state, frame: sketchFrame });
			if (src.kind === 'pathSketch') continue;
			if (src.kind === 'axisSketch') {
				const line = sketchAxis(state, src.line, applied.get(sketch.id)?.projection);
				if (!line) {
					incomplete = `The Revolve axis line in ${sketch.name} is unavailable.`;
					failed = true;
					break;
				}
				axis = { kind: 'line', a: sketchPoint(sketchFrame, line[0]), b: sketchPoint(sketchFrame, line[1]) };
				continue;
			}
			const region = resolvedRegion(state, src.region);
			if (!region) {
				incomplete = `Choose a closed profile for ${sketch.name}.`;
				failed = true;
				break;
			}
			if (!anchorFrame) {
				anchorFrame = sketchFrame;
				anchorPlane = sketchFrame;
			} else if (!coplanarPlanes(sketchFrame, anchorFrame)) {
				incomplete = `Operation ${feature.id}: All selected profiles must lie on the same plane.`;
				failed = true;
				break;
			}
			profiles.push(reprojectProfile(region.profile, sketchFrame, anchorFrame));
			if (feature.kind === 'revolution') {
				const { origin, x_dir: x, y_dir: y } = anchorFrame;
				const projected = (point: typeof region.sides[number]['a']): typeof point => {
					const world = sketchPoint(sketchFrame, point);
					const coordinate = (direction: typeof x) => direction.reduce((sum, component, i) => sum + component * (world[i] - origin[i]), 0);
					return [coordinate(x), coordinate(y)];
				};
				profileSides.push(region.sides.map(({ id, a, b }) => ({ id: `${sketch.id}:${id}`, a: projected(a), b: projected(b) })));
			} else if (sketchFrame === anchorFrame) {
				for (const side of region.sides) sidesMap.set(side.id, side);
			}
		}
		if (blockedHere) continue;
		if (failed) {
			if (!validateGeometry) break;
			block(feature, incomplete ?? 'The feature inputs are unavailable.');
			incomplete = undefined;
			continue;
		}
		const inputsForStep = {
			id: feature.id, support: anchorSupport, plane: anchorPlane, target: feature.target, profiles, faces,
		};
		if (feature.kind === 'revolution') {
			const angles = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2);
			if (!axis || !angles) {
				if (validateGeometry) {
					block(feature, `Operation ${feature.id}: Choose an axis and valid angles.`);
					continue features;
				}
				incomplete = `Operation ${feature.id}: Choose an axis and valid angles.`;
				break;
			}
			steps.push({ ...inputsForStep, ...angles, kind: 'revolution', axis, profileSides, operation: feature.operation });
		} else if (feature.kind === 'sweep' || feature.kind === 'pipe') {
			const { pathSteps } = resolveSweepPath(feature.path, feature.chainSelection,
				sketch => !sketch.support || chain.solids.has(sketch.support.feature),
				sketch => {
					const solved = solvedSketches.get(sketch.id);
					const projection = applied.get(sketch.id)?.projection;
					if (solved) return { state: solved.state, plane: solved.frame, projection };
					const state = states.get(sketch.id);
					const placement = sketch.plane ?? defaultPlane;
					const plane = sketch.support ? projection?.frame : 'axis' in placement ? datumFrame(placement) : placement;
					return state && plane ? { state, plane, projection } : undefined;
				});
			if (!pathSteps.length) {
				const message = `Operation ${feature.id}: The ${feature.kind === 'pipe' ? 'Pipe' : 'Sweep'} path is unavailable.`;
				if (validateGeometry) {
					block(feature, message);
					continue features;
				}
				incomplete = message;
				break;
			}
			const { id, operation, target, chainSelection } = feature;
			if (feature.kind === 'pipe') {
				const { diameter, wall } = feature;
				steps.push({ kind: 'pipe', id, operation, target, path: pathSteps, chainSelection, diameter, wall });
			} else {
				steps.push({
					...inputsForStep, kind: 'sweep', path: pathSteps, chainSelection,
					orientation: feature.orientation, twist: feature.twist, endScale: feature.endScale, operation,
				});
			}
		} else {
			steps.push({
				...inputsForStep, kind: 'extrusion', operation: feature.operation, depth: feature.depth,
				taperAngle: feature.taperAngle ?? 0, reverse: feature.reverse, profile: null, sides: [...sidesMap.values()],
				direction: feature.direction, depth2: feature.depth2, taperAngle2: feature.taperAngle2, offset: feature.offset,
			});

		}
		await acceptFeature(feature, feature.kind === 'extrusion' && feature.operation === 'new' && sources.length > 1);
		if (sequence !== buildSequence) return;
		if (incomplete) break;
	}
	if (!rollingBack) {
		blockedFeatures = blocked;
		if (!incomplete && blocked.size) {
			const [id, message] = blocked.entries().next().value!;
			incomplete = `Operation ${id} is blocked: ${message}`;
		}
	}
	splitBodiesByFeature = splitBodies;
	if (!steps.length) {
		if (rollingBack) {
			builtSteps = [];
			filletBaseRevision = undefined;
			preparedSequence = sequence;
			bodies = [];
			solidRevision = undefined;
			exportStep.disabled = true;
			lastRequest = '';
			view?.clear();
			workerSend({ type: 'clear' });
			updateInspector();
			return;
		}
		if (markerRolledBack) {
			builtSteps = [];
			filletBaseRevision = undefined;
			preparedSequence = sequence;
			bodies = [];
			solidRevision = undefined;
			exportStep.disabled = true;
			lastRequest = '';
			syncExtrudedSketchVisibility([]);
			view?.clear();
			workerSend({ type: 'clear' });
			updateInspector();
			refreshConstruction();
			show(markerCount === 0
				? (timelineStatusMessage() ?? 'Timeline rolled back to start.')
				: 'All active operations before the timeline marker are suppressed.');
			return;
		}
		syncExtrudedSketchVisibility([]);
		clearModel();
		if (project.features.every(feature => feature.suppressed)) show('All operations are suppressed.');
		else {
			show(incomplete ?? 'Choose a closed profile first.', true);
			showBuildTime(startedAt);
		}
		return;
	}
	const drafts = project.sketches.flatMap((sketch): SketchSupport[] =>
		sketch.support && sketchFeatureIndex(sketch.id) < 0 ? [{ id: sketch.id, support: sketch.support }] : []);
	for (const draft of drafts) {
		const placement = placements.get(draft.id);
		if (placement && sameFace(draft.support, placement.support)) applied.set(draft.id, placement);
	}
	placements = applied;
	builtSteps = steps;
	preparedSequence = sequence;
	const next = JSON.stringify([steps, incomplete, drafts]);
	if (next === lastRequest) {
		clearPreviewHold(true);
		if (rollingBack) exportStep.disabled = true;
		if (resolvingProjection || resolvingSplitBodies) {
			exportStep.disabled = solidRevision === undefined || rollingBack || !bodies.length;
			show(priorStatus, priorError);
		} else if (!rollingBack) {
			const markerStatus = timelineStatusMessage();
			if (markerStatus) show(markerStatus);
			else if (priorStatus.startsWith('Timeline rolled back')) show(bodies.length ? 'Part built.' : 'No bodies in the model.');
		}
		updateInspector();
		if (solidRevision === revision && !rollingBack) void updateDraftProjection();
		return;
	}
	const baseRevision = solidRevision;
	invalidate();
	buildStartedAt = startedAt;
	lastRequest = next;
	if (!rollingBack) show('Rebuilding part…');
	workerSend({ type: 'rebuild', revision, baseRevision, steps, drafts, incomplete });
}

function addSketch(support: FaceKey | null, plane?: ProfilePlane): void {
	const id = newId();
	sketchEdit = { id, before: checkpoint(), changed: true };
	const sketch: SketchFeature = {
		id, name: `Sketch ${project.sketches.length + 1}`, support, plane,
		snapshot: undefined, links: [], constructionEdges: [],
	};
	project.sketches.push(sketch);
	chooseSketch(sketch.id);
	loadedId = sketch.id;
	loadEditorDocument({ type: 'mircad:reset', session: ++editorSession, parameters: parameterValues });
	editorSend({ type: 'mircad:name', name: sketch.name });
	enterSketchMode(sketch);
}

async function changeSketchPlane(sketch: SketchFeature, support: FaceKey | null, plane?: ProfilePlane): Promise<void> {
	if (opening || confirmDialog.open || sketch.snapshot === undefined) return;
	const samePlacement = support ? sameFace(sketch.support, support)
		: !sketch.support && JSON.stringify(sketch.plane ?? defaultPlane) === JSON.stringify(plane);
	if (samePlacement) {
		show(`${sketch.name} is already on that plane.`);
		return;
	}
	const sequence = ++profileRequestSeq;
	const build = buildSequence;
	const activeTool = tool;
	const snapshot = sketch.snapshot;
	const isCurrent = () => sequence === profileRequestSeq && build === buildSequence && tool === activeTool
		&& !opening && currentSketch() === sketch && sketch.snapshot === snapshot;
	try {
		let projection: FaceProjection | undefined;
		if (support) {
			await activeRebuild;
			if (!isCurrent()) return;
			const steps = sketchProjectionSteps(sketch.id, builtSteps);
			if (preparedSequence !== buildSequence || !steps.some(step => step.id === support.feature)) {
				throw new Error('Select a planar face available before the first operation that uses this sketch.');
			}
			projection = await askProjection(support, steps);
			if (!isCurrent()) return;
		}
		const edges = projection?.edges ?? [];
		const constructionEdges = sketch.constructionEdges.filter(key => edges.some(edge => edge.key === key));
		const { state, reattachment } = await resolveProjectedSketch({
			snapshot, links: sketch.links, edges, constructionEdges, reattach: true,
		});
		if (!isCurrent() || !reattachment) return;
		if (reattachment.missingReferences.length) {
			const choice = await confirmDialog.ask({
				title: 'Change sketch plane?',
				message: `Some projected geometry used by ${sketch.name} is unavailable on the new plane.`,
				details: { heading: 'Changing the plane will remove these constraints or links.', items: reattachment.missingReferences },
				buttons: [{ id: 'cancel', label: 'Cancel', autofocus: true }, { id: 'change', label: 'Change Plane' }],
				cancelValue: 'cancel',
			});
			if (choice !== 'change' || !isCurrent()) return;
		}
		const before = checkpoint();
		sketch.support = support;
		sketch.plane = plane;
		sketch.snapshot = state.snapshot;
		sketch.links = reattachment.links;
		sketch.constructionEdges = constructionEdges;
		states.set(sketch.id, state);
		if (support && projection) placements.set(sketch.id, { support, projection });
		else placements.delete(sketch.id);
		history.record(before);
		show(`Changed the plane of ${sketch.name}.`);
		chooseSketch(sketch.id, 'all');
		if (build === buildSequence && project.features.length) activeRebuild = rebuild();
	} catch (error) {
		if (isCurrent()) show(error instanceof Error ? error.message : String(error), true);
	}
}

function beginNewSketch(sketch?: SketchFeature): void {
	if (!editorReady || opening || sketchMode !== 'model') return;
	profileRequestSeq++;
	tool = 'sketch';
	sketchPlaneEdit = sketch;
	if (sketch) currentId = sketch.id;
	sceneSelection = [];
	selectedEdges = [];
	selectedFeatureId = undefined;
	currentUnion = undefined;
	extrudeFeatureId = undefined;
	profileSelection = [];
	updateInspector();
	show(sketch ? `Select an origin plane, construction plane or planar face for ${sketch.name}.`
		: 'Select an origin plane, construction plane or planar face.');
}

function setDocumentName(name = untitledDocumentName): void {
	documentName = name;
	documentNameLabel.textContent = name;
	documentNameLabel.title = name;
}

async function pickProjectFile(suggestedName: string): Promise<FileSystemFileHandle | null | undefined> {
	const pickerWindow = window as Window & {
		showSaveFilePicker?(options: {
			suggestedName: string;
			types: { description: string; accept: Record<string, string[]> }[];
			excludeAcceptAllOption: boolean;
		}): Promise<FileSystemFileHandle>;
	};
	try {
		return await pickerWindow.showSaveFilePicker?.({
			suggestedName,
			types: [{ description: 'MirCAD document', accept: { 'application/json': ['.mircad'] } }],
			excludeAcceptAllOption: true,
		});
	} catch (error) {
		if (error instanceof DOMException) {
			if (error.name === 'AbortError') return null;
			if (error.name === 'SecurityError') return undefined;
		}
		throw error;
	}
}

async function saveProject(): Promise<boolean> {
	if (saving || save.disabled || sketchMode !== 'model') return false;
	commitMaterialHistory();
	const name = documentName.replace(/(?:\s*\(\d+\))+$/, '') || untitledDocumentName;
	const suggestedName = `${name}.mircad`;
	const activeProject = project;
	const previousFocus = document.activeElement;
	saving = true;
	modelShell.inert = true;
	try {
		const handle = await pickProjectFile(suggestedName);
		if (handle === null || project !== activeProject) return false;
		const file: ProjectFile = {
			...activeProject,
			scene: {
				camera: view?.captureCamera(),
				bodies: { group: visibility.bodies.group, hidden: [...visibility.bodies.hidden] },
				sketches: { group: visibility.sketches.group, hidden: [...visibility.sketches.hidden] },
				sketchVisibilityOverrides: [...sketchVisibilityOverrides],
				timelineMarkerAfterId,
			},
		};
		const contents = JSON.stringify(file);
		if (!handle) {
			download(contents, suggestedName, 'application/json');
			show('Document download started.');
			// The browser does not report whether the download completes or is canceled.
			return false;
		}
		const version = history.currentVersion;
		const stream = await handle.createWritable();
		await stream.write(contents);
		await stream.close();
		if (project !== activeProject) return false;
		setDocumentName(handle.name.replace(/\.mircad$/i, '') || handle.name);
		history.save(version);
		show('Document saved.');
		return true;
	} catch (error) {
		show(`Could not save document. ${error instanceof Error ? error.message : String(error)}`, true);
		return false;
	} finally {
		saving = false;
		modelShell.inert = false;
		if (previousFocus instanceof HTMLElement && modelShell.contains(previousFocus)) previousFocus.focus();
	}
}

async function confirmUnsavedChanges(action: string): Promise<boolean> {
	commitMaterialHistory();
	if (!history.dirty) return true;
	const canSave = !save.disabled;
	const activeProject = project;
	const choice = await confirmDialog.ask({
		title: 'Save changes?',
		message: `The current document has unsaved changes. Do you want to save them before ${action}?`,
		buttons: [
			{ id: 'discard', label: 'Don’t Save', tone: 'danger', align: 'start' },
			{ id: 'cancel', label: 'Cancel', autofocus: !canSave },
			{ id: 'save', label: 'Save', tone: 'primary', autofocus: canSave, disabled: !canSave },
		],
		cancelValue: 'cancel',
	});
	if (opening || saving || project !== activeProject) return false;
	if (choice === 'save') return await saveProject() && !history.dirty;
	return choice === 'discard';
}

async function replacePart(): Promise<void> {
	if (!editorReady || opening || saving) return;
	if (!(await confirmUnsavedChanges('creating a new document'))) return;
	if (!editorReady || opening || saving) return;
	treeContextMenu.close(false);
	finishInlineRename(false, false);
	materialEditBefore = undefined;
	timelineMarkerAfterId = undefined;
	project = emptyProject();
	setDocumentName();
	parameterValues = parameterGraph(project.parameters).values;
	history.reset();
	sketchEdit = undefined;
	blockedFeatures.clear();
	resetVisibility();
	syncViewportBodyMaterials();
	states.clear();
	loadedId = undefined;
	currentId = undefined;
	currentUnion = undefined;
	opening = undefined;
	clearModel();
	view?.resetCamera();
	beginNewSketch();
}

frame.addEventListener('sketcher:view', event => {
	const viewport = (event as CustomEvent<SketchViewport>).detail;
	if (sketchMode !== 'sketch' || viewport.session !== editorSession) return;
	sketchView = viewport;
	syncSketchView();
});

window.addEventListener('message', ({ origin, source, data }: MessageEvent<EditorEvent>) => {
	if (origin !== location.origin || source !== frame.contentWindow) return;
	switch (data?.type) {
		case 'sketcher:ready':
			editorReady = true;
			sketcherHasCurves = Boolean(data.curves);
			editorSend({ type: 'mircad:theme', themeId: getTheme().id });
			editorSend({ type: 'mircad:grid', visible: gridToggle.isVisible() });
			updateInspector();
			show('Ready.');
			break;
		case 'sketcher:show-parameters':
			if (sketchMode === 'sketch' && data.session === editorSession) showParameters();
			break;
		case 'sketcher:fitted': {
			if (sketchMode !== 'preparing' || !pendingSketchEntry
				|| data.request !== pendingSketchEntry.fitRequest || data.session !== pendingSketchEntry.session) break;
			const entry = pendingSketchEntry;
			const sketch = project.sketches.find(candidate => candidate.id === entry.sketchId);
			const plane = sketch && sketchPlaneFrame(sketch);
			const targetView = data.viewport;
			if (!view || !sketch || !plane || !targetView) {
				finishSketchEntry(targetView);
				break;
			}
			const target = sketchTransitionTarget(sketch.id, plane, targetView);
			void view.enterSketchTransition(target).then(completed => {
				if (!completed || sketchMode !== 'preparing' || pendingSketchEntry !== entry) return;
				finishSketchEntry(targetView);
			});
			break;
		}
		case 'sketcher:show-model': {
			const exitSketch = project.sketches.find(entry => entry.id === sketchEdit?.id);
			const exitPlane = exitSketch && sketchPlaneFrame(exitSketch);
			const exitTarget = exitSketch && exitPlane && sketchView
				? sketchTransitionTarget(exitSketch.id, exitPlane, sketchView)
				: undefined;
			finishSketchEdit();
			chooseSketch(currentId);
			mode('model', exitTarget);
			updateHistoryButtons();
			break;
		}
		case 'sketcher:theme': {
			const theme = findTheme(data.themeId);
			if (theme && theme !== getTheme()) setTheme(theme, false);
			break;
		}
		case 'sketcher:grid':
			gridToggle.setVisible(data.visible);
			view?.setGridVisible(data.visible);
			break;
		case 'sketcher:projection-solved':
		case 'sketcher:projection-error': {
			const pending = projectedStateRequests.get(data.request);
			projectedStateRequests.delete(data.request);
			if (data.type === 'sketcher:projection-solved') pending?.resolve(data);
			else pending?.reject(new Error(data.message));
			break;
		}
		case 'sketcher:state': {
			if (data.session !== editorSession) break;
			const sketch = project.sketches.find(entry => entry.id === loadedId);
			if (!sketch) break;
			const replaced = data.replaced;
			const snapshotChanged = JSON.stringify(data.state.snapshot) !== JSON.stringify(sketch.snapshot);
			if (!replaced && JSON.stringify(data.state) === JSON.stringify(states.get(sketch.id))) break;
			sketch.snapshot = data.state.snapshot;
			loadedSnapshot = sketch.snapshot;
			states.set(sketch.id, data.state);
			updateSketchViewport();
			if (sketchEdit?.id === sketch.id && !replaced && data.edited && snapshotChanged) {
				sketchEdit.changed = true;
			}
			if (replaced && sketchMode !== 'model') void showProjection(sketch);
			if (sketch.id === currentId) updateInspector();
			if (data.parametersApplied) break;
			if (sketchFeatureIndex(sketch.id) >= 0) rebuild();
			else if (data.state.projectionError) show(data.state.projectionError, true);
			else show(data.state.regions.length ? 'Choose a profile to extrude, revolve, loft or sweep.'
				: data.state.skippedRegions ? 'No supported closed profile. Try lines, circles or arcs.'
					: 'Draw a closed profile in the sketch.');
			break;
		}
		case 'sketcher:resolved': {
			if (parameterSolve?.request === data.request) {
				parameterSolve.resolve(data.sketches);
				parameterSolve = undefined;
				break;
			}
			if (opening?.request !== data.request) break;
			const { restore, fileName, scene } = opening;
			materialEditBefore = undefined;
			project = opening.project;
			parameterValues = parameterGraph(project.parameters).values;
			opening = undefined;
			sketchEdit = undefined;
			blockedFeatures.clear();
			if (restore) {
				history.restore(restore.direction, restore.current);
				normalizeTimelineMarker();
			} else {
				setDocumentName(fileName.replace(/\.(mircad|json)$/i, '') || fileName);
				timelineMarkerAfterId = scene?.timelineMarkerAfterId;
				normalizeTimelineMarker();
				history.reset();
				resetVisibility(scene);
			}
			syncViewportBodyMaterials();
			loadedId = undefined;
			editorSession++;
			states.clear();
			for (const { id, state } of data.sketches) {
				states.set(id, state);
				const sketch = project.sketches.find(entry => entry.id === id);
				if (sketch && !sketch.support) sketch.snapshot = state.snapshot;
			}
			if (!project.features.length) syncExtrudedSketchVisibility([]);
			clearModel();
			const candidate = restore?.entry.sketch;
			const restoredSketch = project.sketches.some(sketch => sketch.id === candidate) ? candidate : project.sketches.at(-1)?.id;
			chooseSketch(restoredSketch);
			mode('model');
			if (view && !restore && scene?.camera) {
				view.restoreCamera(scene.camera);
				updateProjectionButton();
			}
			if (project.features.length) rebuild();
			else show('Part opened.');
			break;
		}
		case 'sketcher:resolve-error':
			if (parameterSolve?.request === data.request) {
				parameterSolve.reject(new Error(data.message));
				parameterSolve = undefined;
				break;
			}
			if (opening?.request !== data.request) break;
			opening = undefined;
			updateInspector();
			show(data.message, true);
			break;
		case 'sketcher:error':
			if (sketchMode === 'preparing' && pendingSketchEntry?.fitRequest === undefined) {
				finishSketchEdit();
				mode('model');
				updateHistoryButtons();
			}
			show(data.message, true);
			break;
	}
});

worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
	if (data.type === 'extrusion-targets') {
		receiveExtrusionTargets(data);
		return;
	}
	if (data.type === 'projection' || data.type === 'projection-error') {
		const pending = projectionRequests.get(data.request);
		projectionRequests.delete(data.request);
		if (data.type === 'projection') pending?.resolve(data.projection);
		else pending?.reject(new Error(data.message));
		return;
	}
	if (data.type === 'body-ids' || data.type === 'body-ids-error') {
		const pending = bodyIdRequests.get(data.request);
		bodyIdRequests.delete(data.request);
		if (data.type === 'body-ids') pending?.resolve(data.bodies);
		else pending?.reject(new Error(data.message));
		return;
	}
	if (data.type === 'combine-preview') {
		receiveCombinePreview(data);
		return;
	}
	if (data.type === 'fillet-preview') {
		receiveFilletPreview(data);
		return;
	}
	if (data.type === 'chamfer-preview') {
		receiveChamferPreview(data);
		return;
	}
	if (data.type === 'chamfer-frame') {
		receiveFilletFrame(data);
		receiveChamferFrame(data);
		return;
	}
	if (data.type === 'draft-preview') {
		receiveDraftPreview(data);
		return;
	}
	if (data.type === 'shell-preview') {
		receiveShellPreview(data);
		return;
	}
	if (data.type === 'pull-preview') {
		receivePullPreview(data);
		return;
	}
	if (data.type === 'move-preview') {
		receiveMovePreview(data);
		return;
	}
	if (data.type === 'pull-frame') {
		receivePullFrame(data);
		return;
	}
	if (data.type === 'revolve-preview') {
		previewInFlight = false;
		if (pendingPreview && tool === 'revolve' && !opening) {
			window.clearTimeout(previewTimer);
			dispatchRevolvePreview(pendingPreview);
		}
		if (tool !== 'revolve' || data.request !== previewRequest || opening) return;
		revolvePreviewReady = Boolean(data.mesh);
		revolvePreviewFailed = Boolean(data.failure);
		view?.setRevolvePreview(data.mesh);
		if (revolvePreviewFailed) syncRevolve();
		updateRevolveButton();
		if (data.failure) show(data.failure, true);
		else showProfileHint();
		return;
	}
	if (data.type === 'loft-preview') {
		loftPreviewInFlight = false;
		if (pendingLoftPreview && tool === 'loft' && !opening) {
			window.clearTimeout(loftPreviewTimer);
			dispatchLoftPreview(pendingLoftPreview);
		}
		if (tool !== 'loft' || data.request !== loftPreviewRequest || opening) return;
		loftPreviewReady = Boolean(data.mesh);
		loftPreviewMesh = data.mesh;
		view?.setLoftPreview(data.mesh, loftOperation.value === 'cut');
		updateLoftButton();
		if (data.failure) show(data.failure, true);
		else showProfileHint();
		return;
	}
	if (data.type === 'sweep-preview') {
		sweepPreviewInFlight = false;
		if (pendingSweepPreview && tool === 'sweep' && !opening) {
			window.clearTimeout(sweepPreviewTimer);
			dispatchSweepPreview(pendingSweepPreview);
		}
		if (tool !== 'sweep' || data.request !== sweepPreviewRequest || opening) return;
		sweepPreviewReady = Boolean(data.mesh);
		sweepPreviewMesh = data.mesh;
		view?.setSweepPreview(data.mesh, sweepOperation.value === 'cut');
		updateSweepButton();
		if (data.failure) show(data.failure, true);
		else showProfileHint();
		return;
	}
	if (data.type === 'primitive-preview') {
		primitivePreviewInFlight = false;
		const wanted = primitivePreviewWanted;
		if (primitiveDraft && !opening && data.request === wanted?.request) {
			primitivePreviewWanted = undefined;
			primitivePreviewReady = Boolean(data.mesh);
			primitiveDraft.previewError = data.failure;
			view?.setPrimitivePreview(data.mesh, wanted.step.operation === 'cut');
			syncPrimitive();
		}
		dispatchPrimitivePreview();
		return;
	}
	if (data.type === 'edge-chain') {
		if (tool === 'primitive' && primitiveDraft?.kind === 'pipe' && data.request === pipeChainRequest && !opening) {
			pipeChain = data.chain ?? [];
			syncPrimitive();
			return;
		}
		if (tool !== 'sweep' || data.request !== sweepEdgeChainRequest || opening) return;
		sweepEdgeChain = data.chain ?? [];
		syncSweep();
		return;
	}
	if (data.revision !== revision) return;
	if (data.type === 'error') {
		if (data.operation === 'rebuild') {
			previewHold = false;
			lastRequest = '';
			bodies = [];
			sceneSelection = [];
			view?.clear();
			updateInspector();
			showBuildTime();
		} else {
			exportStep.disabled = false;
		}
		show(data.message, true);
	} else if (data.type === 'mesh') {
		const rolledBack = rolledBackFeatureId !== undefined;
		solidRevision = data.failure || rolledBack ? undefined : data.revision;
		filletBaseRevision = data.failure ? undefined : data.revision;
		if (!rolledBack) kernelBlockedFillets = data.blockedFillets;
		bodies = data.bodies.map(({ id, faces, faceKeys, faceAxes, edges, straightEdges }) => ({ id, faces, faceKeys, faceAxes, edges, straightEdges }));
		if (!rolledBack) selectedEdges = selectedEdges.filter(hasEdge);
		sceneSelection = [];
		for (const placed of data.placements) {
			const sketch = project.sketches.find(candidate => candidate.id === placed.id);
			if (!sketch || sketchFeatureIndex(placed.id) >= 0 || !sameFace(sketch.support, placed.support)) continue;
			if (placed.projection) placements.set(placed.id, { support: placed.support, projection: placed.projection });
			else placements.delete(placed.id);
		}
		exportStep.disabled = Boolean(data.failure) || rolledBack || !bodies.length;
		if (!data.failure && !rolledBack && !opening && preparedSequence === buildSequence) {
			syncExtrudedSketchVisibility(builtSteps);
		}
		updateInspector();
		previewHold = false;
		view?.update(data.bodies);
		refreshConstruction();
		if (!rolledBack) {
			showBuildTime();
			show(data.failure ?? timelineStatusMessage() ?? (bodies.length ? 'Part built.' : 'No bodies in the model.'), Boolean(data.failure));
		} else if (data.failure) {
			show(data.failure, true);
		}
		void updateDraftProjection();
	} else {
		exportStep.disabled = false;
		download(data.contents, 'part.step', 'model/step');
	}
};

worker.onerror = () => {
	extrusionCheckInFlight = false;
	draftPreviewInFlight = false;
	shellPreviewInFlight = false;
	combinePreviewInFlight = false;
	filletPreviewInFlight = false;
	chamferPreviewInFlight = false;
	previewInFlight = false;
	pendingPreview = undefined;
	loftPreviewInFlight = false;
	pendingLoftPreview = undefined;
	sweepPreviewInFlight = false;
	pendingSweepPreview = undefined;
	const startedAt = buildStartedAt;
	for (const pending of projectionRequests.values()) pending.reject(new Error('The modelling worker could not load.'));
	projectionRequests.clear();
	for (const pending of bodyIdRequests.values()) pending.reject(new Error('The modelling worker could not load.'));
	bodyIdRequests.clear();
	clearModel();
	show('The modelling worker could not load.', true);
	showBuildTime(startedAt);
};

function download(contents: string, name: string, type: string): void {
	const url = URL.createObjectURL(new Blob([contents], { type }));
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

bodyVisibility.onclick = () => {
	visibility.bodies.group = !visibility.bodies.group;
	updateVisibility();
};
sketchVisibility.onclick = () => {
	visibility.sketches.group = !visibility.sketches.group;
	updateVisibility();
};
constructionVisibility.onclick = () => {
	visibility.construction.group = !visibility.construction.group;
	updateVisibility();
};

const sidebarSplitKey = 'mircad.sidebarTreeRatio';
const defaultSidebarRatio = 0.6;
let sidebarTreeRatio = defaultSidebarRatio;

function applySidebarRatio(next: number, persist = false): void {
	sidebarTreeRatio = Math.min(0.85, Math.max(0.15, next));
	modelSidebar.style.setProperty('--sidebar-tree-ratio', sidebarTreeRatio.toFixed(4));
	sidebarSplitter.setAttribute('aria-valuenow', String(Math.round(sidebarTreeRatio * 100)));
	if (persist) {
		try {
			localStorage.setItem(sidebarSplitKey, String(sidebarTreeRatio));
		} catch {
			// Storage may be unavailable in restricted contexts.
		}
	}
}

try {
	const savedRatio = Number(localStorage.getItem(sidebarSplitKey));
	if (Number.isFinite(savedRatio) && savedRatio >= 0.15 && savedRatio <= 0.85) {
		applySidebarRatio(savedRatio);
	}
} catch {
	// Keep default 60/40 split.
}

let splitterDrag: { pointerId: number; startY: number; startTreeHeight: number } | undefined;

sidebarSplitter.addEventListener('pointerdown', event => {
	if (event.button !== 0) return;
	event.preventDefault();
	splitterDrag = {
		pointerId: event.pointerId,
		startY: event.clientY,
		startTreeHeight: sidebarTreePane.getBoundingClientRect().height,
	};
	sidebarSplitter.classList.add('is-dragging');
	document.body.style.cursor = 'row-resize';
	sidebarSplitter.setPointerCapture(event.pointerId);
});

sidebarSplitter.addEventListener('pointermove', event => {
	if (!splitterDrag || event.pointerId !== splitterDrag.pointerId) return;
	const available = modelSidebar.getBoundingClientRect().height - sidebarSplitter.offsetHeight;
	if (available <= 0) return;
	const minPx = Math.min(96, available * 0.3);
	const nextHeight = Math.max(
		minPx,
		Math.min(available - minPx, splitterDrag.startTreeHeight + event.clientY - splitterDrag.startY),
	);
	applySidebarRatio(nextHeight / available);
});

function stopSplitterDrag(event: PointerEvent): void {
	if (!splitterDrag || event.pointerId !== splitterDrag.pointerId) return;
	splitterDrag = undefined;
	sidebarSplitter.classList.remove('is-dragging');
	document.body.style.cursor = '';
	if (sidebarSplitter.hasPointerCapture(event.pointerId)) {
		sidebarSplitter.releasePointerCapture(event.pointerId);
	}
	applySidebarRatio(sidebarTreeRatio, true);
}

sidebarSplitter.addEventListener('pointerup', stopSplitterDrag);
sidebarSplitter.addEventListener('pointercancel', stopSplitterDrag);
sidebarSplitter.addEventListener('lostpointercapture', () => {
	if (!splitterDrag) return;
	splitterDrag = undefined;
	sidebarSplitter.classList.remove('is-dragging');
	document.body.style.cursor = '';
	applySidebarRatio(sidebarTreeRatio, true);
});
sidebarSplitter.addEventListener('dblclick', () => applySidebarRatio(defaultSidebarRatio, true));
sidebarSplitter.addEventListener('keydown', event => {
	if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
		event.preventDefault();
		applySidebarRatio(sidebarTreeRatio + (event.key === 'ArrowDown' ? 0.05 : -0.05), true);
	} else if (event.key === 'Home') {
		event.preventDefault();
		applySidebarRatio(defaultSidebarRatio, true);
	}
});
undo.onclick = () => restoreHistory('undo');
redo.onclick = () => restoreHistory('redo');
extrudeTool.onclick = beginNewExtrude;
revolveTool.onclick = () => beginRevolve();
loftTool.onclick = () => beginLoft();
primitiveSettings.onsubmit = event => { event.preventDefault(); void applyPrimitive(); };
primitiveSettings.oninput = () => {
	if (primitiveDraft) primitiveDraft.error = undefined;
	syncPrimitive();
	refreshConstruction();
};
button('primitive-cancel').onclick = cancelPrimitive;
button('primitive-profile').onclick = () => {
	if (!primitiveDraft) return;
	primitiveDraft.pickingProfile = true;
	primitiveDraft.error = undefined;
	updateInspector();
};
button('primitive-point').onclick = () => {
	if (!primitiveDraft) return;
	primitiveDraft.pickingPoint = true;
	primitiveDraft.error = undefined;
	updateInspector();
};
button('primitive-clear-path').onclick = () => {
	if (!primitiveDraft) return;
	primitiveDraft.path = [];
	primitiveDraft.error = undefined;
	syncPrimitive();
};
sweepTool.onclick = () => beginSweep();
timelineRollEnd.onclick = () => setTimelineMarkerCount(project.features.length);
sidebarTreePane.addEventListener('click', event => {
	const target = event.target instanceof Element ? event.target : null;
	const itemButton = target?.closest<HTMLButtonElement>('.tree-item-button');
	if (itemButton && !itemButton.disabled && !itemButton.hidden && document.activeElement !== itemButton) {
		itemButton.focus({ preventScroll: true });
	}
}, true);
sidebarTreePane.addEventListener('contextmenu', event => {
	event.preventDefault();
	const targetEl = event.target instanceof Element
		? event.target
		: event.target instanceof Node ? event.target.parentElement : null;
	if (!targetEl || targetEl.closest('.tree-rename-row, .mircad-timeline-marker')) return;
	const row = targetEl.closest<HTMLElement>('.mircad-tree-row');
	const target = treeTargetFromElement(row);
	if (!row || !target) return;
	openTreeContextMenu(target, event.clientX, event.clientY, {
		anchorEl: row.querySelector<HTMLButtonElement>('.tree-item-button'),
		highlightEl: row,
	});
});
modelShell.addEventListener('contextmenu', event => {
	const targetEl = event.target instanceof Element
		? event.target
		: event.target instanceof Node ? event.target.parentElement : null;
	if (targetEl?.closest('input, textarea, [contenteditable]')) return;
	event.preventDefault();
});
constructionTree.ondblclick = event => {
	const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-construction]') : null;
	if (!item) return;
	editTreeTarget({ kind: 'construction', id: Number(item.dataset.construction) });
};
sketchTree.ondblclick = event => {
	const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-sketch]') : null;
	if (!item) return;
	const sketchId = Number(item.dataset.sketch);
	if (currentId !== sketchId) chooseSketch(sketchId, 'all');
	editSketch();
};
tree.ondblclick = event => {
	const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-feature]') : null;
	if (!item) return;
	const featureId = Number(item.dataset.feature);
	const feature = project.features.find(entry => entry.id === featureId);
	if (feature) editFeature(feature);
};
function fitToView(direction?: Vector3): void {
	const feature = tool === 'select' ? currentUnion ?? project.features.find(entry => entry.id === selectedFeatureId) : undefined;
	if (!feature || feature.suppressed || blockedFeatures.has(feature.id) || kernelBlockedFillets.includes(feature.id)) {
		view?.fit([], direction);
		return;
	}
	const results = new Set(feature.kind === 'fillet' || feature.kind === 'chamfer'
		? feature.edges.map(edge => edge.body)
		: feature.kind === 'pull'
			? feature.faces.map(face => face.body)
			: feature.kind === 'move'
				? (feature.object === 'bodies' ? (feature.createCopy ? [feature.id] : feature.bodies) : feature.faces.map(face => face.body))
				: feature.kind === 'remove' ? feature.selection.filter(pick => pick.kind === 'face').map(pick => pick.body)
				: [feature.target ?? feature.id]);
	for (const id of splitBodiesByFeature.get(feature.id) ?? []) results.add(id);
	const stepIndex = builtSteps.findIndex(step => step.id === feature.id);
	if (stepIndex >= 0) {
		for (const step of builtSteps.slice(stepIndex + 1)) {
			if (step.kind === 'union' && results.delete(step.source)) results.add(step.target);
			if (step.kind === 'combine' && !step.keepTools) {
				for (const id of step.tools) if (results.delete(id)) results.add(step.target);
			}
			if (step.kind === 'combine' && results.has(step.target)) {
				for (const id of splitBodiesByFeature.get(step.id) ?? []) results.add(id);
			}
			if (step.kind === 'remove') for (const pick of step.selection) if (pick.kind === 'body') results.delete(pick.body);
		}
	}
	view?.fit([...results], direction);
}

projectionButton.onclick = () => {
	if (!view) return;
	view.setProjection(view.getProjection() === 'orthographic' ? 'perspective' : 'orthographic');
	updateProjectionButton();
};
updateProjectionButton();
aoButton.innerHTML = mircadIcons.ambientOcclusion;
aoButton.setAttribute('aria-label', 'Ambient Occlusion');
try {
	const savedAo = localStorage.getItem(aoStorageKey);
	if (savedAo === '0' || savedAo === 'false') view?.setAmbientOcclusion(false);
} catch {
	// Keep default enabled state.
}
aoButton.onclick = () => {
	if (!view) return;
	const next = !view.getAmbientOcclusion();
	view.setAmbientOcclusion(next);
	try {
		localStorage.setItem(aoStorageKey, next ? '1' : '0');
	} catch {
		// Ignore storage restrictions.
	}
	updateAoButton();
};
updateAoButton();
themeButton.onclick = () => editorSend({ type: 'mircad:theme', themeId: cycleTheme().id });
onThemeChange(updateTheme);
updateTheme();

const modelToolShortcuts = new Map([
	['KeyE', extrudeTool],
	['KeyR', revolveTool],
	['KeyL', loftTool],
	['KeyS', sweepTool],
	['KeyC', chamferTool],
	['KeyF', filletTool],
	['KeyP', pullTool],
	['KeyM', moveTool],
]);

window.addEventListener('keydown', event => {
	if (saving || modelShell.hidden || sketchMode !== 'model' || confirmDialog.open || parametersDialog.open || treeContextMenu.isOpen || event.defaultPrevented) return;
	if (event.code === 'KeyP' && (event.ctrlKey || event.metaKey)) {
		event.preventDefault();
		showParameters();
		return;
	}
	if (event.altKey) {
		if (tool === 'construct' && constructionDraft && !opening && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
			const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
			const kind = constructionModes[constructionDraft.mode].kind;
			const mode = digit && constructionModeIds.filter(id => constructionModes[id].kind === kind)[Number(digit[1]) - 1];
			if (mode) {
				event.preventDefault();
				switchConstructionMode(mode, constructionModeButtons.contains(document.activeElement));
			}
		}
		return;
	}
	if (tool === 'construct' && event.key === 'Escape' && !opening) {
		event.preventDefault();
		cancelConstruction();
		return;
	}
	if (tool === 'primitive' && event.key === 'Escape' && !opening) {
		event.preventDefault();
		cancelPrimitive();
		return;
	}
	if (tool === 'combine' && event.key === 'Escape' && !opening) {
		event.preventDefault();
		cancelCombine.click();
		return;
	}
	if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable]')) return;
	if (event.ctrlKey || event.metaKey) {
		if (event.code === 'KeyZ' || (event.ctrlKey && event.code === 'KeyY')) {
			event.preventDefault();
			restoreHistory(event.shiftKey || event.code === 'KeyY' ? 'redo' : 'undo');
		}
		return;
	}
	if (event.key === 'F2' && !event.shiftKey) {
		event.preventDefault();
		startInlineRename();
		return;
	}
	if ((!event.shiftKey || event.key === 'F10') && handleTreeKeydown(event)) return;
	if (!event.shiftKey && !event.isComposing && !event.repeat) {
		const shortcut = modelToolShortcuts.get(event.code);
		if (shortcut && !shortcut.disabled) {
			event.preventDefault();
			shortcut.click();
			return;
		}
	}
	if (event.code === 'KeyZ') fitToView();
	if (event.key === 'Escape') {
		if (tool === 'fillet') button('cancel-fillet').click();
		else if (tool === 'chamfer') button('cancel-chamfer').click();
		else if (tool === 'pull') button('cancel-pull').click();
		else if (tool === 'shell') button('cancel-shell').click();
		else if (tool === 'draft') button('cancel-draft').click();
		else if (tool === 'remove') removeCancel.click();
		else if (tool === 'move') {
			if (moveEdit && moveEdit.pickSlot !== 'selection') {
				moveEdit.pickSlot = 'selection';
				updateInspector();
			} else {
				button('cancel-move').click();
			}
		}
		else chooseSketch(currentId);
	}
	if (event.key === 'Enter' && tool === 'construct' && !constructionApply.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyConstruction();
	}
	if (event.key === 'Enter' && tool === 'fillet' && !fillet.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyFillet();
	}
	if (event.key === 'Enter' && tool === 'chamfer' && !chamfer.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyChamfer();
	}
	if (event.key === 'Enter' && tool === 'pull' && !pullButton.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyPull();
	}
	if (event.key === 'Enter' && tool === 'draft' && !draftButton.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyDraft();
	}
	if (event.key === 'Enter' && tool === 'move' && !moveButton.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyMove();
	}
	if (event.key === 'Enter' && tool === 'remove' && !removeApply.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		void applyRemove();
	}
	if (event.key === 'Enter' && tool === 'shell' && !shellButton.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyShell();
	}
	if (event.key === 'Enter' && tool === 'combine' && !combineButton.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyCombine();
	}
	if (event.key === 'Enter' && tool === 'revolve' && !revolve.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyRevolve();
	}
	if (event.key === 'Enter' && tool === 'loft' && !loftButton.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applyLoft();
	}
	if (event.key === 'Enter' && tool === 'sweep' && !sweepButton.disabled && !(event.target instanceof HTMLButtonElement)) {
		event.preventDefault();
		applySweep();
	}
	if (event.key === 'Enter' && tool === 'extrude' && profileSelection.length && !extrude.disabled) {
		event.preventDefault();
		applyExtrusion();
	}
});
for (const [index, control] of constructionToolButtons.entries()) control.onclick = () => beginConstruction(constructionTools[index]);
constructionSettings.onsubmit = event => {
	event.preventDefault();
	applyConstruction();
};
constructionClear.onclick = () => {
	if (constructionDraft) constructionDraft.inputs = [];
	refreshConstruction();
};
button('construction-cancel').onclick = cancelConstruction;
button('construction-rename').onclick = () => startInlineRename();
button('construction-delete').onclick = () => {
	if (selectedConstructionId !== undefined) requestDeletion({ kind: 'construction', id: selectedConstructionId });
};
newSketch.onclick = () => {
	if (!editorReady || opening) return;
	const key = pickedFace();
	if (key) {
		addSketch(key);
		return;
	}
	const selection = selectedConstructionId;
	beginNewSketch();
	if (selection !== undefined && constructionResolver().item(selection)?.geometry.kind === 'plane') {
		pickSketchTarget({ kind: 'construction', id: selection });
	}
};
button('cancel-sketch').onclick = () => {
	chooseSketch(currentId);
	if (!project.sketches.length) show('New part.');
};
button('cancel-revolve').onclick = () => chooseSketch(currentId);
button('cancel-loft').onclick = () => chooseSketch(currentId);
loftClearProfiles.onclick = () => {
	if (tool !== 'loft') return;
	profileRequestSeq++;
	profileSelection = [];
	setLoftProfileDefaults();
	updateInspector();
	showProfileHint();
};
loftOperation.onchange = () => {
	loftOperationManual = true;
	syncLoft();
};
loftTarget.oninput = () => updateLoftButton();
loftSettings.onsubmit = event => {
	event.preventDefault();
	applyLoft();
};
button('cancel-sweep').onclick = () => chooseSketch(currentId);
sweepProfilesBtn.onclick = () => {
	pickingSweepPath = false;
	updateInspector();
	showProfileHint();
};
sweepPathBtn.onclick = () => {
	pickingSweepPath = true;
	updateInspector();
	showProfileHint();
};
sweepClearProfiles.onclick = () => {
	if (tool !== 'sweep') return;
	profileRequestSeq++;
	profileSelection = [];
	setSweepProfileDefaults();
	updateInspector();
	showProfileHint();
};
sweepClearPath.onclick = () => {
	if (tool !== 'sweep') return;
	sweepPath = [];
	pickingSweepPath = true;
	updateInspector();
	showProfileHint();
};
for (const field of [sweepTwist, sweepEndScale, sweepOrientation, sweepTarget]) field.oninput = () => syncSweep();
sweepChain.onchange = () => syncSweep();
sweepOperation.onchange = () => {
	sweepOperationManual = true;
	syncSweep();
};
sweepSettings.onsubmit = event => {
	event.preventDefault();
	applySweep();
};
filletTool.onclick = () => beginFillet();
button('cancel-fillet').onclick = () => {
	tool = 'select';
	filletFeature = undefined;
	filletEdges = [];
	updateInspector();
};
clearFilletEdge.onclick = () => {
	filletEdges = [];
	updateInspector(false);
};
filletSettings.oninput = () => syncFillet();
filletRadiusType.onchange = filletCornerType.onchange = () => syncFillet();
filletTangentChain.onchange = filletFlip.onchange = () => syncFillet();
filletSettings.onsubmit = event => {
	event.preventDefault();
	applyFillet();
};
chamferTool.onclick = () => beginChamfer();
button('cancel-chamfer').onclick = () => {
	tool = 'select';
	chamferFeature = undefined;
	chamferEdges = [];
	updateInspector();
};
clearChamferEdge.onclick = () => {
	chamferEdges = [];
	updateInspector(false);
};
chamferSettings.oninput = () => syncChamfer();
chamferType.onchange = chamferCornerType.onchange = () => syncChamfer();
chamferTangentChain.onchange = chamferFlip.onchange = () => syncChamfer();
chamferSettings.onsubmit = event => {
	event.preventDefault();
	applyChamfer();
};
draftTool.onclick = () => beginDraft();
button('cancel-draft').onclick = () => {
	tool = 'select';
	updateInspector();
};
draftPickFaces.onclick = () => {
	if (draftEdit) draftEdit.pickingPlane = false;
	updateInspector();
};
draftPickPlane.onclick = () => {
	if (draftEdit) draftEdit.pickingPlane = true;
	updateInspector();
};
draftClearFaces.onclick = () => {
	if (draftEdit) {
		draftEdit.target = undefined;
		draftEdit.faces = [];
		draftEdit.pickingPlane = false;
	}
	updateInspector();
};
draftClearPlane.onclick = () => {
	if (draftEdit) {
		draftEdit.neutral = undefined;
		draftEdit.pickingPlane = true;
	}
	updateInspector();
};
draftSettings.oninput = () => syncDraft();
draftSettings.onsubmit = event => {
	event.preventDefault();
	applyDraft();
};
removeTool.onclick = () => beginRemove();
removeCancel.onclick = () => {
	tool = 'select';
	updateInspector();
};
removeClearSelection.onclick = () => {
	if (!removeEdit) return;
	removeEdit.selection = [];
	updateInspector();
};
removeSettings.onsubmit = event => {
	event.preventDefault();
	void applyRemove();
};
moveTool.onclick = () => beginMove();
button('cancel-move').onclick = () => {
	tool = 'select';
	updateInspector();
};
moveObjectSelect.onchange = () => {
	if (!moveEdit) return;
	const next = moveObjectSelect.value as MoveObject;
	if (next === moveEdit.object) return;
	moveEdit.object = next;
	moveEdit.bodies = [];
	moveEdit.faces = [];
	if (!moveEdit.customPivot) moveEdit.pivot = [0, 0, 0];
	moveEdit.pickSlot = 'selection';
	if (next !== 'bodies') moveCopy.checked = false;
	updateInspector();
};
moveTypeSelect.onchange = () => {
	if (!moveEdit) return;
	const next = moveTypeSelect.value as MoveType;
	moveEdit.moveType = next;
	if (next === 'point_to_point') {
		moveEdit.pickSlot = moveEdit.originPoint ? (moveEdit.targetPoint ? 'selection' : 'target') : 'origin';
	} else if (next === 'point_to_position') {
		if (!moveEdit.originPoint && (moveEdit.bodies.length || moveEdit.faces.length)) {
			moveEdit.originPoint = [...moveEdit.pivot];
			setMoveVectorInputs([movePx, movePy, movePz], moveEdit.originPoint);
		}
		moveEdit.pickSlot = moveEdit.originPoint ? 'selection' : 'origin';
	} else {
		moveEdit.pickSlot = 'selection';
	}
	updateInspector();
};
movePickSelection.onclick = () => {
	if (!moveEdit) return;
	moveEdit.pickSlot = 'selection';
	updateInspector();
};
moveClearSelection.onclick = () => {
	if (!moveEdit) return;
	moveEdit.bodies = [];
	moveEdit.faces = [];
	if (!moveEdit.customPivot) moveEdit.pivot = [0, 0, 0];
	moveEdit.pickSlot = 'selection';
	updateInspector();
};
movePickPivot.onclick = () => {
	if (!moveEdit) return;
	moveEdit.pickSlot = moveEdit.pickSlot === 'pivot' ? 'selection' : 'pivot';
	updateInspector();
};
moveResetPivot.onclick = () => {
	if (!moveEdit) return;
	moveEdit.customPivot = false;
	moveEdit.pivot = defaultMovePivot(moveEdit);
	if (moveEdit.pickSlot === 'pivot') moveEdit.pickSlot = 'selection';
	updateInspector();
};
movePickOrigin.onclick = () => {
	if (!moveEdit) return;
	moveEdit.pickSlot = moveEdit.pickSlot === 'origin' ? 'selection' : 'origin';
	updateInspector();
};
moveClearOrigin.onclick = () => {
	if (!moveEdit) return;
	moveEdit.originPoint = undefined;
	moveEdit.pickSlot = 'origin';
	updateInspector();
};
movePickTarget.onclick = () => {
	if (!moveEdit) return;
	moveEdit.pickSlot = moveEdit.pickSlot === 'target' ? 'selection' : 'target';
	updateInspector();
};
moveClearTarget.onclick = () => {
	if (!moveEdit) return;
	moveEdit.targetPoint = undefined;
	moveEdit.pickSlot = 'target';
	updateInspector();
};
moveCopy.onchange = () => syncMove();
moveSettings.oninput = event => {
	if (event.target === moveObjectSelect || event.target === moveTypeSelect) return;
	syncMove();
};
moveSettings.onsubmit = event => {
	event.preventDefault();
	applyMove();
};
shellTool.onclick = () => beginShell();
button('cancel-shell').onclick = () => {
	tool = 'select';
	updateInspector();
};
clearShellTarget.onclick = () => {
	shellTarget = undefined;
	shellFaces = [];
	updateInspector();
};
shellSettings.oninput = () => syncShell();
shellSettings.onsubmit = event => {
	event.preventDefault();
	applyShell();
};
pullTool.onclick = () => beginPull();
button('cancel-pull').onclick = () => {
	tool = 'select';
	pullFeature = undefined;
	pullFaces = [];
	updateInspector();
};
clearPullFaces.onclick = () => {
	pullFaces = [];
	updateInspector(false);
};
pullSettings.oninput = () => syncPull();
pullSettings.onsubmit = event => {
	event.preventDefault();
	applyPull();
};
revolveProfiles.onclick = () => {
	pickingAxis = false;
	updateInspector();
	showProfileHint();
};
revolveAxisPicker.onclick = () => {
	pickingAxis = true;
	updateInspector();
	showProfileHint();
};
revolveAxisSource.onchange = () => {
	view?.setAxisPickSource(revolveAxisSource.value as AxisPickSource);
	showProfileHint();
};
revolveClearProfiles.onclick = () => {
	profileRequestSeq++;
	profileSelection = [];
	setRevolveProfileDefaults();
	updateInspector();
	showProfileHint();
};
revolveClearAxis.onclick = () => {
	revolveAxis = undefined;
	revolveAxisPicker.click();
};
for (const field of [revolveAngle, revolveAngle2, revolveExtent, revolveTarget]) field.oninput = () => syncRevolve();
revolveDirection.oninput = () => {
	const direction = revolveDirection.value as RevolveDirection;
	const angle = fieldNumber(revolveAngle);
	if (direction === 'symmetric' && angle < 0) {
		const expression = controlExpression(revolveAngle);
		revolveAngle.value = expression ? `-(${expression})` : String(-angle);
	}
	if (direction === 'two' && previousRevolveDirection !== 'two') {
		revolveAngle2.value = previousRevolveDirection === 'symmetric' ? revolveAngle.value : '0';
	}
	previousRevolveDirection = direction;
	syncRevolve();
};
revolveOperation.onchange = () => {
	revolveOperationManual = true;
	syncRevolve();
};
revolutionSettings.onsubmit = event => {
	event.preventDefault();
	applyRevolve();
};
button('cancel-extrude').onclick = () => {
	profileRequestSeq++;
	extrudeFeatureId = undefined;
	profileSelection = [];
	tool = 'select';
	updateInspector();
};
extrudeClearProfiles.onclick = () => {
	if (tool !== 'extrude') return;
	profileRequestSeq++;
	profileSelection = [];
	updateInspector();
	show('Selection cleared. Select profiles or planar faces on any plane.');
};
reattach.onclick = () => {
	const sketch = currentSketch(), key = pickedFace();
	if (sketch && key) void changeSketchPlane(sketch, key);
};
newDocument.onclick = () => void replacePart();

bodyMaterialPreset.onchange = () => {
	const value = bodyMaterialPreset.value;
	if (value === 'default') {
		resetSelectedBodyMaterials();
		return;
	}
	const preset = materialPresetById(value);
	if (!preset) return;
	applyBodyMaterialPreset(preset.material);
};
bodyMaterialTexture.onchange = () => {
	const value = bodyMaterialTexture.value;
	if (value === '') {
		applyBodyMaterialTexture(undefined);
	} else if (isBodyTextureId(value)) {
		applyBodyMaterialTexture(value);
	}
};
bodyMaterialScale.oninput = () => applyBodyMaterialPatch({ textureScale: bodyMaterialScale.valueAsNumber }, false);
bodyMaterialScale.onchange = () => commitMaterialHistory();
bodyMaterialColor.oninput = () => applyBodyMaterialPatch({ color: bodyMaterialColor.value }, false);
bodyMaterialColor.onchange = () => commitMaterialHistory();
bodyMaterialOpacity.oninput = () => applyBodyMaterialPatch({ opacity: bodyMaterialOpacity.valueAsNumber }, false);
bodyMaterialOpacity.onchange = () => commitMaterialHistory();
bodyMaterialMetalness.oninput = () => applyBodyMaterialPatch({ metalness: bodyMaterialMetalness.valueAsNumber }, false);
bodyMaterialMetalness.onchange = () => commitMaterialHistory();
bodyMaterialRoughness.oninput = () => applyBodyMaterialPatch({ roughness: bodyMaterialRoughness.valueAsNumber }, false);
bodyMaterialRoughness.onchange = () => commitMaterialHistory();
bodyMaterialSpecular.oninput = () => applyBodyMaterialPatch({ specularIntensity: bodyMaterialSpecular.valueAsNumber }, false);
bodyMaterialSpecular.onchange = () => commitMaterialHistory();
bodyMaterialIor.oninput = () => applyBodyMaterialPatch({ ior: bodyMaterialIor.valueAsNumber }, false);
bodyMaterialIor.onchange = () => commitMaterialHistory();
bodyMaterialReset.onclick = () => resetSelectedBodyMaterials();

function readExtrusionExtents(): ExtrusionExtents {
	const taper = fieldNumber(taperAngle);
	const direction = extrudeDirection.value as ExtrudeDirection;
	const taper2 = fieldNumber(extrudeTaper2);
	return {
		depth: Math.abs(fieldNumber(depth)),
		taperAngle: Math.abs(taper) >= 1e-6 ? taper : undefined,
		direction: direction === 'one' ? undefined : direction,
		depth2: direction === 'two' ? fieldNumber(extrudeDistance2) || undefined : undefined,
		taperAngle2: direction === 'two' && Math.abs(taper2) >= 1e-6 ? taper2 : undefined,
		offset: fieldNumber(extrudeOffset) || undefined,
	};
}

function applyExtrusion(): void {
	if (!profileSelection.length || extrude.disabled) return;
	const op = operation.value as Operation;
	const extents = readExtrusionExtents();
	const reverseDir = (fieldNumber(depth) < 0) !== (op === 'cut');
	const target = op === 'new' ? null : Number(extrusionTarget.value);
	const sources = selectedProfileSources();
	const first = sources[0];
	const primaryFields = first.kind === 'sketch'
		? { sketch: first.sketch, face: undefined as FaceKey | undefined, region: first.region }
		: { sketch: null as number | null, face: first.face, region: null };
	const extraSources = sources.length > 1 ? sources : undefined;
	const feature = currentExtrusion();

	const expressions = featureExpressions({ ...(feature ?? { kind: 'extrusion', id: 0, region: null }),
		...primaryFields, ...extents, operation: op, target, reverse: reverseDir });
	let changed = true;
	let created: Feature | undefined;
	if (feature) {
		const prevSources = profileSources(feature);
		changed = JSON.stringify((feature as Feature).expressions) !== JSON.stringify(expressions)
			|| feature.operation !== op
			|| feature.target !== target
			|| feature.depth !== extents.depth
			|| feature.reverse !== reverseDir
			|| (feature.taperAngle ?? 0) !== (extents.taperAngle ?? 0)
			|| feature.direction !== extents.direction
			|| feature.depth2 !== extents.depth2
			|| feature.taperAngle2 !== extents.taperAngle2
			|| feature.offset !== extents.offset
			|| JSON.stringify(prevSources) !== JSON.stringify(sources);
		if (changed) {
			const before = checkpoint();
			Object.assign(feature, {
				...primaryFields,
				sources: extraSources,
				operation: op,
				target,
				...extents,
				reverse: reverseDir,
				expressions,
			});
			history.record(before);
		}
		selectedFeatureId = feature.id;
	} else {
		const before = checkpoint();
		const id = newId();
		created = {
			kind: 'extrusion',
			id,
			...primaryFields,
			...(extraSources ? { sources: extraSources } : {}),
			operation: op,
			target,
			...extents,
			reverse: reverseDir,
			expressions,
		};
		insertFeature(created);
		history.record(before);
		selectedFeatureId = id;
	}
	const wasRolledBack = rolledBackFeatureId !== undefined;
	if (changed || wasRolledBack) holdToolPreview('extrude');
	tool = 'select';
	extrudeFeatureId = undefined;
	profileSelection = [];
	updateInspector();
	if (changed && !wasRolledBack) void rebuild(feature ? undefined : created);
}

function syncExtrusionInputs(): void {
	syncExtrudeOperation();
	updateExtrudeButton();
	syncExtrudeGizmo();
}
for (const control of [depth, taperAngle, extrudeDistance2, extrudeTaper2, extrudeOffset]) {
	control.oninput = syncExtrusionInputs;
	control.onchange = syncExtrusionInputs;
}
extrudeDirection.onchange = extrusionTarget.onchange = syncExtrusionInputs;
operation.onchange = () => {
	extrudeOperationManual = true;
	syncExtrusionInputs();
};
extrusionSettings.onsubmit = event => { event.preventDefault(); applyExtrusion(); };

combineTool.onclick = () => beginCombine();
for (const [control, role] of [[combineTarget, 'target'], [combineTools, 'tools']] as const) {
	control.onclick = () => {
		if (!combineDraft) return;
		combineDraft.picking = role;
		syncCombine();
	};
}
clearCombineTarget.onclick = () => {
	if (!combineDraft) return;
	combineDraft.target = undefined;
	combineDraft.picking = 'target';
	updateInspector(false);
};
clearCombineTools.onclick = () => {
	if (!combineDraft) return;
	combineDraft.tools = [];
	combineDraft.picking = 'tools';
	updateInspector(false);
};
combineOperation.onchange = () => updateInspector(false);
combineOffset.oninput = syncCombine;
combineSettings.onsubmit = event => { event.preventDefault(); applyCombine(); };
cancelCombine.onclick = () => {
	tool = 'select';
	if (solidRevision === revision) show('Part built.');
	updateInspector();
};

unionTarget.onchange = () => {
	const selected = unionSource.value ? Number(unionSource.value) : undefined;
	bodyOptions(unionSource, unionBodies().filter(id => String(id) !== unionTarget.value), selected, 'Choose a body to merge');
	updateUnionButton();
};
unionSource.onchange = updateUnionButton;
unionSettings.onsubmit = event => {
	event.preventDefault();
	const existing = currentUnion;
	if (!existing || unionButton.disabled) return;
	const target = Number(unionTarget.value), source = Number(unionSource.value);
	const wasRolledBack = rolledBackFeatureId !== undefined;
	const changed = existing.target !== target || existing.source !== source;
	if (changed) {
		const before = checkpoint();
		Object.assign(existing, { target, source });
		history.record(before);
	}
	currentUnion = undefined;
	selectedFeatureId = existing.id;
	currentId = undefined;
	sceneSelection = [];
	updateUnion();
	updateInspector();
	if (changed && !wasRolledBack) void rebuild();
};
parametersButton.onclick = showParameters;
open.onclick = () => fileInput.click();
fileInput.onchange = async () => {
	const file = fileInput.files?.[0];
	fileInput.value = '';
	if (!editorReady || saving || !file) return;
	try {
		const { scene, ...next } = readProject(await file.text(), project.parameters);
		if (opening || saving || !(await confirmUnsavedChanges('opening another document'))) return;
		if (!editorReady || opening || saving) return;
		beginOpen(next, { fileName: file.name, scene });
	} catch (error) {
		show(error instanceof Error ? error.message : String(error), true);
	}
};
save.onclick = () => void saveProject();
exportStep.onclick = () => {
	if (solidRevision === undefined || !bodies.length) return;
	exportStep.disabled = true;
	workerSend({ type: 'export', revision: solidRevision });
};
let sketcherHasCurves = false;
frame.src = './sketcher/';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
	navigator.serviceWorker.addEventListener('controllerchange', () => {
		if (!saving && !sketcherHasCurves && sketchMode === 'model' && !history.dirty) {
			editorReady = false;
			frame.src = './sketcher/';
		}
	});
	navigator.serviceWorker.register('./sw.js')
		.then(() => navigator.serviceWorker.ready)
		.then(() => { element('offline-status').hidden = false; })
		.catch(error => console.warn('Offline cache could not be installed.', error));
}
