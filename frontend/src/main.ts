import type { Box3 } from 'three';
import './style.css';
import { waitFor } from './blocked';
import { keepFieldEventsInside } from './fieldEvents';
import { createInspectorPopup } from './inspectorPopup';
import { datumFrame, roundCoord } from './modelInputs';
import { bindWorkspaceKeyboard, cancelModelTool, trackFieldEntries } from './workspaceKeyboard';
import { WorkspaceViewport } from './workspaceViewport';
import type { WorkspaceBindings } from './workspaceBindings';
import { ModelSelectionController } from './modelSelectionController';
import { SketchCommands } from './sketchCommands';
import { ProjectCommands } from './projectCommands';
import { WorkspaceRefreshController } from './workspaceRefreshController';
import { FeatureEditingController } from './featureEditingController';
import { SceneVisibilityController } from './sceneVisibilityController';
import { InspectorView } from './inspectorView';
import { ProjectTreeController } from './projectTreeController';
import { TimelineBarController } from './timelineBarController';
import { TimelineController } from './timelineController';
import { ModelTools } from './toolAvailability';
import { importIntoProject } from './stepDocument';
import { ProjectParametersController } from './projectParametersController';
import { ProfileSelectionController } from './profileSelectionController';
import { ExtrusionController } from './extrusionController';
import { RevolveController } from './revolveController';
import { LoftController } from './loftController';
import { PrimitiveController } from './primitiveController';
import { SheetToolController } from './sheetToolController';
import { SheetRuleController } from './sheetRuleController';
import { SurfaceToolController } from './surfaceToolController';
import { SweepController } from './sweepController';
import { ConstructionController } from './constructionController';
import { ReferenceController } from './referenceController';
import { isMeshFile } from './meshImport';
import { MeshSimplifyDialog } from './meshSimplifyDialog';
import { MeshUnitsDialog } from './meshUnitsDialog';
import { MeshConverter } from './meshConverter';
import { MeshWorkerClient } from './meshWorkerClient';
import { SectionController } from './sectionController';
import { MeasureController } from './measureController';
import { InterferenceController } from './interferenceController';
import { CompareController } from './compareController';
import { SurfaceAnalysisController } from './surfaceAnalysisController';
import { BomController } from './bomController';
import { BomDialog } from './bomDialog';
import { takeCam } from './cam/camData';
import { isGcodeFile } from './cam/gcodeExtensions';
import { loadMachines } from './cam/camMachine';
import { CamController } from './cam/camController';
import { createCamView, type CamView } from './cam/camView';
import { BodyMaterialController } from './bodyMaterialController';
import { button, input, element } from './dom';
import { installInspectorIconFields } from './inspectorIconFields';
import { EdgeToolController } from './edgeToolController';
import { BendController } from './bendController';
import { FlangeController } from './flangeController';
import { CrossSlotController } from './crossSlotController';
import { TabSlotController } from './tabSlotController';
import { FlatPatternController } from './flatPatternController';
import { NestController } from './nestController';
import { NestRunner } from './nestRunner';
import { RefoldController, UnfoldController } from './unfoldController';
import { RemoveController } from './removeController';
import { PullController } from './pullController';
import { ShellController } from './shellController';
import { DraftController } from './draftController';
import { MirrorController } from './mirrorController';
import { SplitBodyController } from './splitBodyController';
import { TrimToolController } from './trimToolController';
import { BoundaryFillController } from './boundaryFillController';
import { HoleController } from './holeController';
import { CellGridController } from './cellGridController';
import { EmbossController } from './embossController';
import { ThreadController } from './threadController';
import { MoveController } from './moveController';
import { ScaleController } from './scaleController';
import { AlignController } from './alignController';
import { RectangularPatternController } from './rectangularPatternController';
import { CircularPatternController } from './circularPatternController';
import { PathPatternController } from './pathPatternController';
import { CombineController } from './combineController';
import { SketchSections } from './sketchSections';
import { SketchSession } from './sketchSession';
import { ModelBuildCoordinator } from './modelBuildCoordinator';
import { sketchFeatureIndex as findSketchFeatureIndex, sketchProjectionSteps as projectionStepsForSketch } from './modelInputs';
import { ModelWorkerClient } from './modelWorkerClient';
import { SketchEditorClient } from './sketchEditorClient';
import { SidebarSplitter } from './sidebarSplitter';
import { DocumentController } from './documentController';
import { download, pickProjectFile } from './browserFiles';
import { constructionModes } from './construction';
import { getTheme, initTheme, setTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import { findTheme } from '../../vendor/svg-sketcher/src/theme/themes';
import { defaultFeatureName } from './featureName';
import { controlExpression, featureInputIds, projectBodyName, projectDefaultBodyName } from './featureParameters';
import { lostEdgesMessage } from './featurePresentation';
import { type Expressions } from './parameters';
import { createFeatureValueControls } from './featureValueControls';
import { canAskWhereToSave } from '../../vendor/svg-sketcher/src/ui/fileSave';
import { ICONS } from '../../vendor/svg-sketcher/src/ui/icons';
import { mircadIcons } from './icons';
import { UNRESOLVED_REFERENCE, type ImportedStepBody, type ModelStep, type Point3 } from './modelProtocol';
import { materialBodies, nextItemId, withoutFlatPatterns, type Feature, type Project } from './project';
import { type HistoryDirection, type HistoryEntry } from './projectHistory';
import { ConfirmDialog } from './confirmDialog';
import { ContextMenu, type ContextMenuEntry } from './contextMenu';
import { partProject, type Toolset } from './mircadDocument';
import { resolveSectionPlane, type ResolvedSection } from './section';
import { PartsHeaderController, type WorkspaceChoice } from './partsHeaderController';
import { BodyPartCommands } from './bodyPartCommands';
import { addOccurrence, type WorkspaceMode } from './assembly';
import { AssemblyController } from './assemblyController';
import { createAssemblyView, type AssemblyView } from './assemblyView';
import type { ModelCameraState } from './camera';
import { PartBuildService, kernelProblems, sketchProblems, type TimelineMarker } from './partBuildService';
import { SketchResolver } from './sketchResolver';
import { fontBrowser, SystemFontAccess } from './systemFonts';
import { applyUiCssStyles } from './styles';
import { createViewport } from './viewport';
import { AgentConnection } from './automation/agentConnection';
import { AgentPanel } from './automation/agentPanel';
import { createCommands } from './automation/commands';
import type { DocumentSource, PartGeometry, PartSource } from './automation/documentReport';
import { AgentError, camCounts, type AgentStatus, type Screenshot, type ScreenshotOptions, type SectionCut, type ViewWorkspace } from './automation/protocol';
import { viewDirections, type LayerChange } from './automation/viewEdit';

const parametersButton = button('project-parameters');
parametersButton.innerHTML = ICONS.parameters;
const fileMenu = button('file-menu');
const editMenu = button('edit-menu');
const viewMenu = button('view-menu');
const frame = element<HTMLIFrameElement>('sketch-frame');
const modelShell = element('model-shell');
const viewportHost = element('viewport');
const modelCanvas = viewportHost.parentElement!;
const newSketch = button('new');
const exportFormats = {
	step: 'model/step',
	stl: 'model/stl',
	'3mf': 'model/3mf',
} as const;
const fileInput = input('file');
const importInput = input('import-file');
const documentNameLabel = element('document-name');
const status = element('status');
// Selecting the status text must not reach the viewport's orbit, pick and box-select handlers.
for (const message of [status, status.nextElementSibling]) {
	for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick'] as const) message?.addEventListener(type, event => event.stopPropagation());
}
const buildTime = element<HTMLOutputElement>('build-time');
const notice = element('view-notice');
const newSketchSettings = element('new-sketch-settings');
const sketchPlaneTitle = element('sketch-plane-title');
const reattach = button('reattach');
const modelSidebar = element('model-sidebar');
const sidebarTreePane = element('sidebar-tree-pane');
const sidebarSplitter = element('sidebar-splitter');
const confirmDialog = new ConfirmDialog(modelShell);
const treeContextMenu = new ContextMenu(modelShell);

for (const icon of Array.from(document.querySelectorAll<HTMLElement>('[data-icon]'))) {
	icon.innerHTML = mircadIcons[icon.dataset.icon as keyof typeof mircadIcons];
}

initTheme();
keepFieldEventsInside(document.body);
applyUiCssStyles(document.documentElement);

let view: ReturnType<typeof createViewport> | undefined;
let assemblyView: AssemblyView | undefined;
let assembly: AssemblyController | undefined;
let camView: CamView | undefined;
let cam: CamController | undefined;
/** The workspace on screen; `documents.mode` is the one the document asks for. */
let shownMode: WorkspaceMode = 'model';
let modelExportEnabled = false;
/** The camera of the workspace that is not on screen. */
let modelCamera: ModelCameraState | undefined;
let assemblyCamera: ModelCameraState | undefined;
/** The same, for Manufacture. */
let camCamera: ModelCameraState | undefined;
let fitImportedBodies = false;
/** Most warnings about a file that are listed. */
const shownWarnings = 8;
let requestId = 0;
const nextRequest = () => ++requestId;
const modelWorker = new ModelWorkerClient(new Worker(new URL('./modelWorker.ts', import.meta.url), { type: 'module' }), nextRequest);
const meshWorker = new MeshWorkerClient(() => new Worker(new URL('./meshWorker.ts', import.meta.url), { type: 'module' }));
const meshUnits = new MeshUnitsDialog();
const meshSimplify = new MeshSimplifyDialog();
const sketchEditor = new SketchEditorClient(frame, nextRequest);
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });
const documents: DocumentController = new DocumentController({ download, pickProjectFile }, {
	editorReady: () => sketchSession.isReady,
	inModelMode: () => sketchSession.phase === 'model',
	canSave,
	canRestore,
	closeInteractions: () => {
		timelineBar.closeInteractions();
		treeContextMenu.close(false);
		projectTree.finishInlineRename(false, false);
	},
	setName: name => {
		documentNameLabel.textContent = name;
		documentNameLabel.title = name;
	},
	beginSave: () => {
		const previousFocus = document.activeElement;
		modelShell.inert = true;
		return () => {
			modelShell.inert = false;
			if (previousFocus instanceof HTMLElement && modelShell.contains(previousFocus)) previousFocus.focus();
		};
	},
	confirmReplace: (action, canSave) => confirmDialog.ask({
		title: 'Save changes?',
		message: `The current document has unsaved changes. Do you want to save them before ${action}?`,
		buttons: [
			{ id: 'discard', label: 'Don’t Save', tone: 'danger', align: 'start' },
			{ id: 'cancel', label: 'Cancel', autofocus: !canSave },
			{ id: 'save', label: 'Save', tone: 'primary', autofocus: canSave, blocked: canSave ? undefined : waitFor.document },
		],
		cancelValue: 'cancel',
	}),
	warn: (fileName, warnings) => void confirmDialog.ask({
		title: 'Some of the file could not be read',
		message: `The rest of ${fileName} is in the document.`,
		details: { items: warnings.length > shownWarnings ? [...warnings.slice(0, shownWarnings), `And ${warnings.length - shownWarnings} more.`] : warnings },
		buttons: [{ id: 'ok', label: 'OK', tone: 'primary', autofocus: true }],
	}),
	captureAssemblyCamera: () => shownMode === 'assembly' && !assembly?.waitingForInitialFit ? view?.captureCamera() : assemblyCamera,
	captureCamCamera: () => shownMode === 'manufacture' && !cam?.waitingForInitialFit ? view?.captureCamera() : camCamera,
	captureScene: () => ({
		camera: shownMode === 'model' ? view?.captureCamera() : modelCamera,
		bodies: { group: sceneVisibility.visibility.bodies.group, hidden: sceneVisibility.savedHiddenBodies },
		sketches: { group: sceneVisibility.visibility.sketches.group, hidden: [...sceneVisibility.visibility.sketches.hidden] },
		construction: { group: sceneVisibility.visibility.construction.group, hidden: [...sceneVisibility.visibility.construction.hidden] },
		sections: { group: sceneVisibility.visibility.sections.group, hidden: [...sceneVisibility.visibility.sections.hidden] },
		...(documents.project.references?.length ? { references: { group: sceneVisibility.visibility.references.group, hidden: [...sceneVisibility.visibility.references.hidden] } } : {}),
		sketchVisibilityOverrides: [...sceneVisibility.sketchVisibilityOverrides],
		timelineMarkerAfterId: timeline.timelineMarkerAfterId,
	}),
	selectedSketch: () => selection.currentId,
	changed: (...args) => {
		workspaceRefresh.updateInspector(...args);
		assembly?.scheduleRefresh();
		cam?.scheduleRefresh();
	},
	opened: (source, sketches) => {
		const { restore, scene, imported, partChanged, fileName, applied } = source;
		// A file or another part brings its own scene. Undo and an edit within the same part keep the current one.
		const newScene = !(restore || applied) || partChanged === true;
		fitImportedBodies = imported === true && documents.mode === 'model';
		sketchSession.discardEdit();
		modelBuild.clearDiagnostics();
		if (newScene) timeline.timelineMarkerAfterId = scene?.timelineMarkerAfterId;
		else if (applied) timeline.timelineMarkerAfterId = applied.marker;
		timeline.normalizeTimelineMarker();
		if (newScene) sceneVisibility.resetVisibility(scene);
		else if (applied) sceneVisibility.forgetMissing(documents.project);
		if (fileName !== undefined) {
			fontAccess.forget();
			references.documentOpened();
		}
		if (newScene) projectTree.showPartFolders(documents.activePartId, partChanged !== true);
		bodyMaterials.syncViewportBodyMaterials();
		sketchSession.loadStates(sketches);
		if (!documents.project.features.length) sceneVisibility.syncUsedItems([]);
		modelBuild.clear(false, documents.project.features.length > 0);
		const candidate = restore?.entry.sketch;
		const restoredSketch = documents.project.sketches.some(sketch => sketch.id === candidate) ? candidate : documents.project.sketches.at(-1)?.id;
		selection.chooseSketch(restoredSketch);
		sketchSession.setMode('model');
		if (fileName !== undefined) {
			syncWorkspace({ model: scene?.camera, assembly: source.assemblyCamera, manufacture: source.camCamera });
		} else if (view && newScene && scene?.camera) {
			// The other workspaces keep their own camera: the part's waits until Model returns.
			if (shownMode === 'model') view.restoreCamera(scene.camera);
			else modelCamera = scene.camera;
		}
		if (documents.project.features.length) void modelBuild.rebuild();
		else {
			if (fitImportedBodies) {
				fitImportedBodies = false;
				references.refresh();
				view?.fit();
			}
			if (shownMode === 'model') show('Part opened.');
			void sketchCommands.updateDraftProjection();
		}
		assembly?.forgetStatus();
		assembly?.scheduleRefresh();
		cam?.forgetStatus();
		cam?.scheduleRefresh();
		void fontAccess.request(sketches.flatMap(({ state }) => state.missingFonts ?? []));
	},
	created: () => {
		syncWorkspace({});
		fitImportedBodies = false;
		timeline.timelineMarkerAfterId = undefined;
		sketchSession.discardEdit();
		modelBuild.clearDiagnostics();
		sceneVisibility.resetVisibility();
		bodyMaterials.syncViewportBodyMaterials();
		sketchSession.reset();
		selection.currentId = undefined;
		selection.currentUnion = undefined;
		modelBuild.clear();
		view?.resetCamera();
		sketchCommands.beginNewSketch();
	},
	show,
}, nextRequest, request => sketchEditor.send(request), (contents, flat, progress) => modelWorker.importStep(contents, flat, progress));
const history = documents.history;
const partsHeader = new PartsHeaderController({
	mode: button('workspace-mode'),
	picker: button('part-picker'),
	name: element('part-name'),
	rename: input('part-rename'),
}, {
	documents,
	menu: treeContextMenu,
	confirmDialog,
	available: () => sketchSession.isReady && sketchSession.phase === 'model' && !documents.isOpening && !documents.isSaving,
	mode: () => shownMode !== 'model' ? shownMode : documents.toolset === 'solid' ? 'model' : documents.toolset,
	setMode: choice => void chooseWorkspace(choice),
	show,
});
const sketchResolver = new SketchResolver(request => sketchEditor.send(request), nextRequest);
const partBuilds = new PartBuildService({
	resolveSketches: async (sketches, parameters) => {
		const resolved = await sketchResolver.resolve(sketches.map(({ id, snapshot }) => ({ id, snapshot })), parameters);
		void fontAccess.request(resolved.flatMap(({ state }) => state.missingFonts ?? []));
		return resolved;
	},
	solveProjection: async (snapshot, links, edges, constructionEdges, parameters) =>
		(await sketchEditor.resolveProjection({ snapshot, links, edges, constructionEdges, parameters })).state,
	worker: modelWorker,
	progress: (key, percent) => assembly?.partProgressed(key, percent),
});
const fontAccess = new SystemFontAccess(fontBrowser(), confirmDialog, () => {
	sketchEditor.send({ type: 'mircad:retry-fonts' });
	partBuilds.clear();
	assembly?.rebuildParts();
	cam?.rebuildParts();
	void sketchSession.loadMissingFonts(sketchResolver).then(loaded => {
		if (!loaded) return;
		workspaceViewport.refreshSketches();
		if (documents.project.features.length) void modelBuild.rebuild();
		else void sketchCommands.updateDraftProjection();
	});
}, show);
const modelBuild: ModelBuildCoordinator = new ModelBuildCoordinator(
	modelWorker,
	() => documents.project,
	() => documents.parameterValues,
	() => documents.isOpening,
	{
		editingFeatureId: (...args) => featureEditingController.editingFeatureId(...args),
		normalizeMarker: () => timeline.normalizeTimelineMarker(),
		activeCount: () => timeline.timelineActiveCount(),
		status: () => timeline.timelineStatusMessage(),
		blockedStatus: (id, reason) => {
			const feature = documents.project.features.find(candidate => candidate.id === id);
			const named = feature && (reason === undefined || reason === UNRESOLVED_REFERENCE) ? timelineBar.missingReference(feature) : undefined;
			const why = named ?? reason ?? 'A reference it uses is missing.';
			return `${feature ? featureName(feature) : `Operation ${id}`} is blocked: ${why}`;
		},
		lostEdgesStatus: lost => {
			const feature = documents.project.features.find(candidate => candidate.id === lost.id);
			return feature ? `${featureName(feature)}: ${lostEdgesMessage(feature, lost)}` : 'Part built.';
		},
	},
	{
		get states() { return sketchSession.states; },
		setState: (id, state) => { sketchSession.states.set(id, state); },
		solveProjection: (snapshot, links, edges, constructionEdges) => sketchSession.solveProjectedState(snapshot, links, edges, constructionEdges),
		updateDrafts: (...args) => sketchCommands.updateDraftProjection(...args),
	},
	{
		setExportEnabled: enabled => {
			modelExportEnabled = enabled;
			syncExportAction();
		},
		buildTime: value => {
			buildTime.value = value ?? '';
			buildTime.hidden = value === undefined;
		},
		// The active part still rebuilds under the assembly, which reports its own progress.
		show: (message, error) => { if (shownMode === 'model') show(message, error); },
		status: () => ({ message: status.textContent ?? '', error: status.hasAttribute('data-error') }),
		clearSelection: () => { selection.sceneSelection = []; },
		clearEdgeSelection: () => { selection.selectedEdges = []; },
		pruneEdgeSelection: () => { selection.selectedEdges = selection.selectedEdges.filter(selection.hasEdge.bind(selection)); },
		clearScene: () => view?.clear(),
		showBodies: bodies => {
			bodyMaterials.inherit(bodies);
			view?.update(bodies);
			if (fitImportedBodies && bodies.length) {
				fitImportedBodies = false;
				view?.fit();
			}
		},
		releasePreview: () => { workspaceRefresh.previewHold = false; },
		clearPreview: (...args) => workspaceRefresh.clearPreviewHold(...args),
		syncSketchVisibility: (...args) => sceneVisibility.syncUsedItems(...args),
		revealUnusedSurfaces: (...args) => sceneVisibility.revealUnusedSurfaces(...args),
		refresh: (...args) => workspaceRefresh.updateInspector(...args),
		refreshConstruction: () => {
			construction.refreshConstruction();
			sections.refreshSections();
		},
		downloadModel: (format, contents, fileName) => {
			const name = fileName ?? (format === 'step' ? 'part' : documentNameLabel.textContent?.trim() || 'part');
			download(contents, `${name}.${format}`, exportFormats[format]);
		},
	},
);
const sketchSession: SketchSession = new SketchSession(
	sketchEditor, modelWorker, modelBuild, documents,
	{ frame, modelShell, viewportHost, modelCanvas },
	() => view, nextRequest,
	{
		currentSketch: () => selection.currentSketch(),
		checkpoint,
		planeFrame: (...args) => workspaceViewport.planeFrame(...args),
		sketchFeatureIndex: id => sketchFeatureIndex(id),
		projectionSteps: sketchProjectionSteps,
		updateDrafts: () => { void sketchCommands.updateDraftProjection(); },
		finishRename: () => {
			timelineBar.closeInteractions();
			projectTree.finishInlineRename(true, false);
		},
		closeMenu: () => treeContextMenu.close(false),
		historyChanged: updateHistoryButtons,
		refresh: (...args) => workspaceRefresh.updateInspector(...args),
		refreshSketches: (...args) => workspaceViewport.refreshSketches(...args),
		selectSketch: (...args) => selection.chooseSketch(...args),
		show,
	},
	new SketchSections(meshWorker, () => {
		const { group, hidden } = sceneVisibility.visibility.references;
		return (documents.project.references ?? []).map(item => ({ ...item, visible: group && !hidden.has(item.id) }));
	}, () => view, message => show(message, true)),
);
const modelTools = new ModelTools({
	get documents() { return documents; },
	get modelBuild() { return modelBuild; },
	get sketchSession() { return sketchSession; },
	get timeline() { return timeline; },
	get tool() { return selection.tool; },
	get view() { return view; },
	// Gone with the next click: the message is about this one.
	show: message => showHint(message, true),
});
const combine = new CombineController(
	modelBuild, modelWorker, () => view, nextRequest,
	{
		canOpen: editing => modelTools.canOpen('combine', editing),
		isOpening: () => documents.isOpening,
		isActive: () => selection.tool === 'combine',
		selectedBodies: () => selection.sceneSelection.filter(pick => !selection.isSurface(pick.body)),
		activate: id => {
			profiles.profileRequestSeq++;
			selection.currentUnion = undefined;
			selection.currentId = undefined;
			selection.selectedEdges = [];
			selection.selectedFeatureId = id;
			profiles.profileSelection = [];
			selection.sceneSelection = [];
			selection.tool = 'combine';
		},
		select: id => {
			if (id !== undefined) selection.selectedFeatureId = id;
			selection.tool = 'select';
		},
		commit: (feature, existing) => {
			const before = checkpoint();
			if (existing) documents.project.features[documents.project.features.indexOf(existing)] = feature;
			else timeline.insertFeature(feature);
			history.record(before);
		},
		restoreExpressions: restoreFeatureExpressions,
		saveExpressions: saveFeatureExpressions,
		fieldNumber,
		bodyName: id => bodyName(id),
		newId: () => newId(),
		previewHeld: () => workspaceRefresh.previewHold,
		holdPreview: hiddenTools => workspaceRefresh.holdToolPreview('combine', { hiddenTools }),
		show,
		refresh: (...args) => workspaceRefresh.updateInspector(...args),
	},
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

const sketchFeatureIndex = (id: number | undefined) => findSketchFeatureIndex(documents.project, id);
const featureIndexById = (id: number | undefined) => id === undefined ? -1 : documents.project.features.findIndex(feature => feature.id === id);

const newId = () => nextItemId(documents.project);
const bodyNameContext = () => ({
	activeFeatureIds: new Set(modelBuild.builtSteps.map(step => step.id)),
	bodies: modelBuild.bodies,
});
const defaultBodyNameFor = (id: number) => projectDefaultBodyName(documents.project, id, documents.parameterValues, new Set(), bodyNameContext());
const bodyName = (id: number) => projectBodyName(documents.project, id, documents.parameterValues, bodyNameContext());

function featureName(feature: Feature, index = documents.project.features.indexOf(feature)): string {
	return feature.name ?? defaultFeatureName(feature, index);
}

function checkpoint(): HistoryEntry {
	return documents.checkpoint(selection.currentId);
}

function updateHistoryButtons(): void {
	partsHeader.refresh();
	assembly?.scheduleRefresh();
	cam?.scheduleRefresh();
	treeContextMenu.setActionBlocked(editMenu, 'undo', restoreBlocked('undo'));
	treeContextMenu.setActionBlocked(editMenu, 'redo', restoreBlocked('redo'));
	treeContextMenu.setActionBlocked(fileMenu, 'save', saveBlocked());
	treeContextMenu.setActionBlocked(fileMenu, 'save-as', saveBlocked());
}

function canSave(): boolean {
	return sketchSession.isReady && !documents.isOpening && documents.project.sketches.every(sketch => sketch.snapshot !== undefined);
}

function saveBlocked(): string | undefined {
	return canSave() ? undefined : waitFor.document;
}

function canRestore(direction: HistoryDirection): boolean {
	return restoreBlocked(direction) === undefined;
}

/** Why Undo or Redo has nothing to do now. */
function restoreBlocked(direction: HistoryDirection): string | undefined {
	return saveBlocked() ?? (sketchSession.hasEdit ? 'Finish the sketch first.' : history.peek(direction) ? undefined : `Nothing to ${direction}.`);
}

function restoreHistory(direction: HistoryDirection): void {
	documents.restore(direction, selection.currentId);
}

/** Undo and Redo as the user asks for them: a spline that is drawn has steps of its own. */
function restoreStep(direction: HistoryDirection): void {
	if (!construction.restoreSpline(direction)) restoreHistory(direction);
}

function restoreStepBlocked(direction: HistoryDirection): string | undefined {
	const canRestore = construction.canRestoreSpline(direction);
	return canRestore === undefined ? restoreBlocked(direction) : canRestore ? undefined : `Nothing to ${direction}.`;
}

function show(message: string, error = false): void {
	status.textContent = message;
	status.toggleAttribute('data-error', error);
}

/** Shows a message until the next key or click, then brings back the status it covered. */
function showHint(message: string, asError = false): void {
	const covered = status.textContent ?? '', error = status.hasAttribute('data-error');
	const done = new AbortController();
	const restore = () => {
		done.abort();
		if (status.textContent === message) show(covered, error);
	};
	show(message, asError);
	for (const type of ['keydown', 'pointerdown']) window.addEventListener(type, restore, { capture: true, signal: done.signal });
}

function sketchProjectionSteps(sketchId: number, steps: ModelStep[]): ModelStep[] {
	return projectionStepsForSketch(documents.project, sketchId, steps);
}

function bodyOptions(control: HTMLSelectElement, ids: number[], selected: number | null | undefined, prompt: string): void {
	control.replaceChildren(new Option(prompt, ''), ...ids.map(id => new Option(bodyName(id), String(id))));
	control.value = selected !== undefined && selected !== null && ids.includes(selected) ? String(selected) : '';
}

function handleTransformChange({ translation, rotation }: { translation: Point3; rotation: Point3 }, commit: boolean): void {
	switch (selection.tool) {
		case 'primitive': primitives.dragPoint(translation); break;
		case 'extrude': extrusion.handleExtrudeDistance(1, translation[2]); break;
		case 'surfaceExtrude':
		case 'contourFlange': surfaceTools.dragDistance(1, translation[2]); break;
		case 'construct': construction.dragPlacement(translation, commit); break;
		case 'section': sections.dragGizmo({ translation, rotation }, commit); break;
		case 'reference': references.dragGizmo(translation, rotation); break;
		case 'move': moveToolController.dragTransform(translation, rotation, commit); break;
		case 'emboss': embossToolController.dragPlacement(translation, rotation[2]); break;
	}
}

const workspaceViewport = new WorkspaceViewport(
	() => view, modelBuild, sketchSession,
	// While a nest is laid out again, only its preview shows.
	() => documents.project.sketches.filter(sketch => !timeline.isItemRolledBackByMarker(sketch.id) && !(selection.tool === 'nest' && nests.sketch === sketch)),
	() => selection.tool === 'select'
		? selection.currentUnion ?? documents.project.features.find(feature => feature.id === selection.selectedFeatureId)
		: undefined,
	themeId => sketchEditor.send({ type: 'mircad:theme', themeId }),
	visible => sketchEditor.send({ type: 'mircad:grid', visible }),
	() => bodyMaterials.syncBodyMaterialPanel(),
);

const bodyPartCommands = new BodyPartCommands({
	documents,
	modelBuild,
	modelWorker,
	bodyName: id => bodyName(id),
	newId: () => newId(),
	insertFeature: feature => timeline.insertFeature(feature),
	available: () => sketchSession.isReady && sketchSession.phase === 'model' && !documents.isOpening && !documents.isSaving,
	show,
});

const workspace: WorkspaceBindings = {
	bodyPartCommands,
	get sketchVisibilityOverrides() { return sceneVisibility.sketchVisibilityOverrides; },
	addSelectedProfileFaces: (...args) => profiles.addSelectedProfileFaces(...args),
	addSketchProfiles: (...args) => profiles.addSketchProfiles(...args),
	applyRename: (...args) => projectCommands.applyRename(...args),
	beginNewSketch: (...args) => sketchCommands.beginNewSketch(...args),
	sketchOnFace: (...args) => sketchCommands.sketchOnFace(...args),
	get bodyMaterials() { return bodyMaterials; },
	get bodyName() { return bodyName; },
	get defaultBodyName() { return defaultBodyNameFor; },
	bodyOptions,
	canReferenceProfileFeature: (...args) => profiles.canReferenceProfileFeature(...args),
	checkpoint,
	chooseSketch: (...args) => selection.chooseSketch(...args),
	clearPreviewHold: (...args) => workspaceRefresh.clearPreviewHold(...args),
	get combine() { return combine; },
	get confirmDialog() { return confirmDialog; },
	get construction() { return construction; },
	constructionEntry: (...args) => construction.constructionEntry(...args),
	constructionResolver: (...args) => construction.constructionResolver(...args),
	get currentId() { return selection.currentId; },
	set currentId(value) { selection.currentId = value; },
	currentSketch: (...args) => selection.currentSketch(...args),
	get currentUnion() { return selection.currentUnion; },
	set currentUnion(value) { selection.currentUnion = value; },
	defaultFeatureName,
	deleteProjectItems: (...args) => projectCommands.deleteProjectItems(...args),
	get documents() { return documents; },
	get draftToolController() { return draftToolController; },
	get edgeTools() { return edgeTools; },
	get flanges() { return flanges; },
	get tabSlots() { return tabSlots; },
	get crossSlots() { return crossSlots; },
	get bends() { return bends; },
	get flatPatterns() { return flatPatterns; },
	get nests() { return nests; },
	get unfolds() { return unfolds; },
	get refolds() { return refolds; },
	editFeature: (...args) => featureEditingController.editFeature(...args),
	editingFeatureId: (...args) => featureEditingController.editingFeatureId(...args),
	editingFeatureIndex: (...args) => featureEditingController.editingFeatureIndex(...args),
	get extrudeDragHint() { return extrusion.extrudeDragHint; },
	get extrudeFeatureId() { return extrusion.extrudeFeatureId; },
	set extrudeFeatureId(value) { extrusion.extrudeFeatureId = value; },
	get extrusion() { return extrusion; },
	featureExpressions,
	get featureIndexById() { return featureIndexById; },
	featureName,
	get featureValueControls() { return featureValueControls; },
	fieldNumber,
	findBodyPickForFace: (...args) => profiles.findBodyPickForFace(...args),
	finishInlineRename: (commit, restoreFocus) => {
		projectTree.finishInlineRename(commit, restoreFocus);
		timelineBar.finishRename(commit, restoreFocus);
	},
	hasEdge: (...args) => selection.hasEdge(...args),
	hasFace: (...args) => selection.hasFace(...args),
	get history() { return history; },
	holdToolPreview: (...args) => workspaceRefresh.holdToolPreview(...args),
	insertFeature: (...args) => timeline.insertFeature(...args),
	get inspector() { return inspector; },
	isSurface: (...args) => selection.isSurface(...args),
	isFeatureRolledBackByMarker: (...args) => timeline.isFeatureRolledBackByMarker(...args),
	isTimelineRolledBack: (...args) => timeline.isTimelineRolledBack(...args),
	liveSweepPath: (...args) => sweeping.liveSweepPath(...args),
	loadProfileSelection: (...args) => profiles.loadProfileSelection(...args),
	get loftFeatureId() { return lofting.loftFeatureId; },
	get lofting() { return lofting; },
	get loftOperationManual() { return lofting.loftOperationManual; },
	get mirrorToolController() { return mirrorToolController; },
	get splitBodyToolController() { return splitBodyToolController; },
	get holeToolController() { return holeToolController; },
	get cellGridToolController() { return cellGridToolController; },
	get embossToolController() { return embossToolController; },
	get threadToolController() { return threadToolController; },
	get modelBuild() { return modelBuild; },
	get modelShell() { return modelShell; },
	get modelTools() { return modelTools; },
	get modelWorker() { return modelWorker; },
	get moveToolController() { return moveToolController; },
	get scaleToolController() { return scaleToolController; },
	get alignToolController() { return alignToolController; },
	get references() { return references; },
	get sections() { return sections; },
	get measurements() { return measurements; },
	get interference() { return interference; },
	get surfaceAnalysis() { return surfaceAnalysis; },
	get comparison() { return comparison; },
	get bom() { return bom; },
	fit: () => workspaceViewport.fit(),
	get newId() { return newId; },
	get newSketch() { return newSketch; },
	get newSketchSettings() { return newSketchSettings; },
	get nextRequest() { return nextRequest; },
	normalizeTimelineMarker: (...args) => timeline.normalizeTimelineMarker(...args),
	get number() { return number; },
	modalOpen: () => projectParameters.isOpen || bodyMaterials.dialogOpen || bomDialog.isOpen || meshUnits.isOpen || meshSimplify.isOpen,
	get patternToolController() { return patternToolController; },
	get circularPatternToolController() { return circularPatternToolController; },
	get pathPatternToolController() { return pathPatternToolController; },
	pickedFace: (...args) => selection.pickedFace(...args),
	get pickingAxis() { return revolution.pickingAxis; },
	get pickingSweepPath() { return sweeping.pickingSweepPath; },
	pickPrimitiveConstructionPoint: (...args) => primitives.pickPrimitiveConstructionPoint(...args),
	pickSketchTarget: (...args) => sketchCommands.pickSketchTarget(...args),
	planarFaceKey: (...args) => selection.planarFaceKey(...args),
	get previewHold() { return workspaceRefresh.previewHold; },
	primaryScenePick: (...args) => selection.primaryScenePick(...args),
	get primitiveDraft() { return primitives.primitiveDraft; },
	primitivePlacementPoint: (...args) => primitives.primitivePlacementPoint(...args),
	primitivePointCoordinates: (...args) => primitives.primitivePointCoordinates(...args),
	primitivePointOffset: () => primitives.pointOffset(),
	primitiveProfileFrame: (...args) => primitives.primitiveProfileFrame(...args),
	get primitives() { return primitives; },
	get profileRequestSeq() { return profiles.profileRequestSeq; },
	set profileRequestSeq(value) { profiles.profileRequestSeq = value; },
	get profiles() { return profiles; },
	get profileSelection() { return profiles.profileSelection; },
	set profileSelection(value) { profiles.profileSelection = value; },
	profileSteps: (...args) => profiles.profileSteps(...args),
	get projectTree() { return projectTree; },
	get pullToolController() { return pullToolController; },
	get reattach() { return reattach; },
	refreshConstruction: (...args) => construction.refreshConstruction(...args),
	get removeToolController() { return removeToolController; },
	requestDeletion: (...args) => projectTree.requestDeletion(...args),
	resolveFacePicks: (...args) => selection.resolveFacePicks(...args),
	restoreFeatureExpressions,
	get revolution() { return revolution; },
	get revolveAxis() { return revolution.revolveAxis; },
	get revolveAxisSource() { return revolution.revolveAxisSource; },
	get revolveExtent() { return revolution.revolveExtent; },
	get revolveFeatureId() { return revolution.revolveFeatureId; },
	get revolveOperationManual() { return revolution.revolveOperationManual; },
	rollTimelineMarkerAfter: (...args) => timeline.rollTimelineMarkerAfter(...args),
	roundCoord,
	sameScenePick: (...args) => selection.sameScenePick(...args),
	saveFeatureExpressions,
	get sceneSelection() { return selection.sceneSelection; },
	set sceneSelection(value) { selection.sceneSelection = value; },
	get selectedBody() { return selection.selectedBody; },
	selectedBodyIds: (...args) => selection.selectedBodyIds(...args),
	get selectedConstructionId() { return construction.selectedConstructionId; },
	get selectedEdges() { return selection.selectedEdges; },
	set selectedEdges(value) { selection.selectedEdges = value; },
	selectedFaceRefs: (...args) => selection.selectedFaceRefs(...args),
	get selectedFeatureId() { return selection.selectedFeatureId; },
	set selectedFeatureId(value) { selection.selectedFeatureId = value; },
	selectedProfileFaces: (...args) => profiles.selectedProfileFaces(...args),
	selectedProfileSources: (...args) => profiles.selectedProfileSources(...args),
	get selectedRegions() { return selection.selectedRegions; },
	set selectedRegions(value) { selection.selectedRegions = value; },
	selectedSketch: (...args) => selection.selectedSketch(...args),
	get selectedSketchLine() { return selection.selectedSketchLine; },
	set selectedSketchLine(value) { selection.selectedSketchLine = value; },
	selectScenePicks: (...args) => selection.selectScenePicks(...args),
	selectTreeTarget: (...args) => selection.selectTreeTarget(...args),
	setDefaultsForFirstExtrudePick: (...args) => extrusion.setDefaultsForFirstExtrudePick(...args),
	setLoftProfileDefaults: (...args) => lofting.setLoftProfileDefaults(...args),
	setLoftTargets: (...args) => lofting.setLoftTargets(...args),
	setRevolveProfileDefaults: (...args) => revolution.setRevolveProfileDefaults(...args),
	setRevolveTargets: (...args) => revolution.setRevolveTargets(...args),
	setSweepProfileDefaults: (...args) => sweeping.setSweepProfileDefaults(...args),
	setSweepTargets: (...args) => sweeping.setSweepTargets(...args),
	setTimelineMarkerCount: (...args) => timeline.setTimelineMarkerCount(...args),
	get shellToolController() { return shellToolController; },
	show,
	showToolset,
	showProfileHint: (...args) => profiles.showProfileHint(...args),
	get sidebarTreePane() { return sidebarTreePane; },
	get sketchEditor() { return sketchEditor; },
	get sketchFeatureIndex() { return sketchFeatureIndex; },
	get sketchPlaneEdit() { return sketchCommands.sketchPlaneEdit; },
	set sketchPlaneEdit(value) { sketchCommands.sketchPlaneEdit = value; },
	sketchPlaneFrame: (...args) => workspaceViewport.planeFrame(...args),
	sketchProjection: (...args) => workspaceViewport.projection(...args),
	sketchProjectionSteps,
	get sketchSession() { return sketchSession; },
	startInlineRename: target => {
		if (target) {
			if (target.kind === 'feature') {
				timelineBar.startRename({ kind: 'feature', id: target.id });
			} else {
				projectTree.startInlineRename(target);
			}
			return;
		}
		const timelineTarget = timelineBar.contains(document.activeElement)
			? timelineBar.resolveRenameTarget()
			: (!sidebarTreePane.contains(document.activeElement) ? timelineBar.selectedFeatureTarget() : undefined);
		if (timelineTarget) timelineBar.startRename(timelineTarget);
		else projectTree.startInlineRename();
	},
	straightBodyEdge: (...args) => selection.straightBodyEdge(...args),
	get sweepFeatureId() { return sweeping.sweepFeatureId; },
	get sheetTools() { return sheetTools; },
	get trimTool() { return trimTool; },
	get boundaryFill() { return boundaryFill; },
	get sheetRules() { return sheetRules; },
	get surfaceTools() { return surfaceTools; },
	get sweeping() { return sweeping; },
	get sweepOperationManual() { return sweeping.sweepOperationManual; },
	get sweepPath() { return sweeping.sweepPath; },
	syncPrimitive: (...args) => primitives.syncPrimitive(...args),
	get timeline() { return timeline; },
	get timelineBar() { return timelineBar; },
	timelineActiveCount: (...args) => timeline.timelineActiveCount(...args),
	toggleFeatureSuppression: (...args) => timeline.toggleFeatureSuppression(...args),
	get tool() { return selection.tool; },
	set tool(value) { selection.tool = value; },
	get treeContextMenu() { return treeContextMenu; },
	updateDraftProjection: (...args) => sketchCommands.updateDraftProjection(...args),
	updateHistoryButtons,
	updateInspector: (...args) => workspaceRefresh.updateInspector(...args),
	updateSketchViewport: (...args) => workspaceViewport.refreshSketches(...args),
	updateUnion: (...args) => featureEditingController.updateUnion(...args),
	updateUnionButton: (...args) => featureEditingController.updateUnionButton(...args),
	updateVisibility: (...args) => sceneVisibility.updateVisibility(...args),
	get view() { return view; },
	get visibility() { return sceneVisibility.visibility; },
};

const selection: ModelSelectionController = new ModelSelectionController(workspace);
const sketchCommands: SketchCommands = new SketchCommands(workspace);
const projectCommands: ProjectCommands = new ProjectCommands(workspace);
const workspaceRefresh: WorkspaceRefreshController = new WorkspaceRefreshController(workspace);
const featureEditingController: FeatureEditingController = new FeatureEditingController(workspace);
const sceneVisibility: SceneVisibilityController = new SceneVisibilityController(workspace);

const projectTree: ProjectTreeController = new ProjectTreeController(workspace);
const timeline: TimelineController = new TimelineController(workspace);
const timelineBar: TimelineBarController = new TimelineBarController(workspace);
const projectParameters: ProjectParametersController = new ProjectParametersController(workspace);

const profiles: ProfileSelectionController = new ProfileSelectionController(workspace);
const extrusion: ExtrusionController = new ExtrusionController(workspace);
const revolution: RevolveController = new RevolveController(workspace);
const lofting: LoftController = new LoftController(workspace);
const primitives: PrimitiveController = new PrimitiveController(workspace);
const sweeping: SweepController = new SweepController(workspace);
const surfaceTools: SurfaceToolController = new SurfaceToolController(workspace);
const sheetRules: SheetRuleController = new SheetRuleController(workspace);
const sheetTools: SheetToolController = new SheetToolController(workspace);
const trimTool: TrimToolController = new TrimToolController(workspace);
const boundaryFill: BoundaryFillController = new BoundaryFillController(workspace);
const construction: ConstructionController = new ConstructionController(workspace);
const references: ReferenceController = new ReferenceController(
	workspace, meshWorker, { units: meshUnits, simplify: meshSimplify }, new MeshConverter(() => new Worker(new URL('./meshConvertWorker.ts', import.meta.url), { type: 'module' })),
);
const sections: SectionController = new SectionController(workspace);
const measurements = new MeasureController(workspace);
const interference: InterferenceController = new InterferenceController(workspace);
const surfaceAnalysis: SurfaceAnalysisController = new SurfaceAnalysisController(workspace);
const comparison: CompareController = new CompareController(workspace, meshWorker);
const bomDialog = new BomDialog();
const bom: BomController = new BomController(workspace, bomDialog, download, () => documentNameLabel.textContent?.trim() || 'part');
const bodyMaterials: BodyMaterialController = new BodyMaterialController(workspace, () => assembly?.refreshMaterials());

// Neither mesh simplification nor the handle of a spline follows parameters. The other fields of construction are made as its mode asks.
const featureValueControls = createFeatureValueControls(
	Array.from(document.querySelectorAll<HTMLInputElement>('form:not(#mesh-simplify-panel) input[type="number"]:not(#spline-tangent-length)')), () => documents.parameterValues,
);

const edgeTools = new EdgeToolController(workspace);
const flanges = new FlangeController(workspace);
const tabSlots = new TabSlotController(workspace);
const crossSlots = new CrossSlotController(workspace);
const bends = new BendController(workspace);
const flatPatterns = new FlatPatternController(workspace);
const startNesting = () => new Worker(new URL('./nestWorker.ts', import.meta.url), { type: 'module' });
const nests = new NestController(workspace, new NestRunner(startNesting), sketchResolver);
const unfolds = new UnfoldController(workspace);
const refolds = new RefoldController(workspace);
const removeToolController = new RemoveController(workspace);
const pullToolController = new PullController(workspace);
const shellToolController = new ShellController(workspace);
const draftToolController = new DraftController(workspace);
const mirrorToolController = new MirrorController(workspace);
const splitBodyToolController = new SplitBodyController(workspace);
const holeToolController = new HoleController(workspace);
const cellGridToolController = new CellGridController(workspace);
const embossToolController = new EmbossController(workspace);
const threadToolController = new ThreadController(workspace);
const patternToolController = new RectangularPatternController(workspace);
const circularPatternToolController = new CircularPatternController(workspace);
const pathPatternToolController = new PathPatternController(workspace);
const moveToolController = new MoveController(workspace);
const scaleToolController = new ScaleController(workspace);
const alignToolController = new AlignController(workspace);
const inspector = new InspectorView({
	documentActions: [fileMenu, editMenu, parametersButton],
	reattach,
	sketchPlaneTitle,
	profileCount: extrusion.extrudeProfilesStatus,
	clearProfiles: extrusion.extrudeClearProfiles,
	unionPanel: featureEditingController.unionSettings,
});

try {
	view = createViewport(
		viewportHost,
		getTheme(),
		selection.selectModelTarget.bind(selection),
		sketchCommands.pickSketchTarget.bind(sketchCommands),
		target => { if (target.kind !== 'face' || !modelTools.refuses(target.pick.body)) void profiles.pickProfileTarget(target); },
		target => { if (!surfaceTools.pickAxis(target)) revolution.pickRevolveAxis(target); },
		extrusion.handleExtrudeTaper.bind(extrusion),
		distance => {
			if (selection.tool === 'surfaceExtrude') surfaceTools.dragDistance(2, distance);
			else extrusion.handleExtrudeDistance(2, distance);
		},
		(...args) => { if (!surfaceTools.dragAngle(...args)) revolution.handleRevolveAngle(...args); },
		(target, mode) => {
			if (selection.tool === 'extend' || selection.tool === 'untrim') sheetTools.pickEdge(target, mode);
			else if (modelTools.refuses(target.body)) return;
			else if (selection.tool === 'flange' || selection.tool === 'hem') flanges.pickEdge(target, mode);
			else if (selection.tool === 'tabSlot') tabSlots.pickEdge(target, mode);
			else edgeTools.pickFilletEdge(target, mode);
		},
		edgeTools.handleChamferChange.bind(edgeTools),
		edgeTools.handleFilletChange.bind(edgeTools),
		change => { if (!bends.handleGizmo(change)) flanges.handleGizmo(change); },
		(key, value) => tabSlots.handleGizmo(key, value),
		target => { if (!lofting.pickRail(target) && !surfaceTools.pickCurve(target) && !bends.pickLine(target)) sweeping.pickSweepPath(target); },
		pullToolController.handlePullChange.bind(pullToolController),
		(target, mode) => {
			if (modelTools.refuses(target.body, true)) return;
			if (mode === 'pull') pullToolController.pickPullFace(target);
			else if (mode === 'shell') shellToolController.pickShellFace(target);
			else if (mode === 'moveFace') moveToolController.pickMoveFace(target);
			else if (mode === 'flatPattern') flatPatterns.pickFace(target);
			else if (mode === 'unfold') unfolds.pickFace(target);
			else if (mode === 'tabWall') tabSlots.pickWall(target);
			else draftToolController.pickDraftFace(target);
		},
		shellToolController.handleShellChange.bind(shellToolController),
		primitives.dragCoil.bind(primitives),
		draftToolController.handleDraftAngle.bind(draftToolController),
		target => {
			if (selection.tool === 'section') sections.pickPlane(target);
			else if (target.kind === 'mesh') return;
			else if (selection.tool === 'mirror') mirrorToolController.pickMirrorPlane(target);
			else draftToolController.pickDraftNeutral(target);
		},
		handleTransformChange,
		pick => { if (!modelTools.refuses(pick.body)) moveToolController.pickMoveBody(pick); },
		(point, reference, movedPreview) => {
			if (selection.tool === 'scale') scaleToolController.pickScalePoint(point, reference);
			else if (selection.tool === 'cellGrid') cellGridToolController.pickAnchor(point, reference);
			else moveToolController.pickMovePoint(point, reference, movedPreview);
		},
		(...args) => workspaceViewport.fit(...args),
		{
			spacing: (axis, spacing, commit) => {
				if (selection.tool === 'pathPattern') pathPatternToolController.handleSpacingDrag(spacing, commit);
				else patternToolController.handleSpacingDrag(axis, spacing, commit);
			},
			toggleSuppression: copyIndex => {
				if (selection.tool === 'circularPattern') circularPatternToolController.toggleSuppression(copyIndex);
				else if (selection.tool === 'pathPattern') pathPatternToolController.toggleSuppression(copyIndex);
				else patternToolController.toggleSuppression(copyIndex);
			},
			pickFace: pick => {
				if (modelTools.refuses(pick.body, true)) return;
				if (selection.tool === 'mirror') mirrorToolController.pickFace(pick);
				else if (selection.tool === 'circularPattern') circularPatternToolController.pickFace(pick);
				else if (selection.tool === 'pathPattern') pathPatternToolController.pickFace(pick);
				else patternToolController.pickPatternFace(pick);
			},
			pickConstruction: id => {
				if (selection.tool === 'mirror') mirrorToolController.pickConstruction(id);
				else if (selection.tool === 'circularPattern') circularPatternToolController.pickConstruction(id);
				else if (selection.tool === 'pathPattern') pathPatternToolController.pickConstruction(id);
				else patternToolController.pickPatternConstruction(id);
			},
			pickAxis: target => patternToolController.pickPatternAxis(target),
			pickCircularAxis: target => circularPatternToolController.pickAxis(target),
			circularAngle: (angle, commit) => circularPatternToolController.handleAngleDrag(angle, commit),
			pickPath: target => pathPatternToolController.pickPath(target),
			pathStart: (value, commit) => pathPatternToolController.handleStartDrag(value, commit),
		},
		target => {
			if (selection.tool === 'trim') trimTool.pickTool(target);
			else if (selection.tool === 'boundaryFill') boundaryFill.pickTool(target);
			else splitBodyToolController.pickTool(target);
		},
		id => { if (selection.tool === 'boundaryFill') boundaryFill.pickCell(id); else trimTool.pickPiece(id); },
		target => { if (target.kind === 'point' || !modelTools.refuses(target.pick.body)) void holeToolController.pick(target); },
		(pick, point, addOnly) => { if (!modelTools.refuses(pick.body)) threadToolController.pick(pick, point, addOnly); },
		target => measurements.pick(target),
		candidate => alignToolController.pickSnap(candidate),
		createInspectorPopup(() => selection.tool, () => documents.parameterValues),
		target => references.pick(target),
	);
	assemblyView = createAssemblyView(view.overlayContext(), {
		pick: (id, mode) => assembly?.select(id, mode),
		open: id => {
			const part = documents.assembly?.occurrences.find(entry => entry.id === id)?.part;
			if (part !== undefined) editPart(part);
		},
		transform: (next, commit) => assembly?.transform(next, commit),
		snap: pick => assembly?.snap(pick),
		canDragComponent: (id, alt) => assembly?.canDragComponent(id, alt) ?? false,
		dragStart: input => assembly?.dragStart(input) ?? false,
		dragMove: (ray, view, last) => assembly?.dragMove(ray, view, last) ?? false,
		dragEnd: commit => assembly?.dragEnd(commit),
		measurePick: target => assembly?.measurePick(target),
	});
	camView = createCamView(view.overlayContext(), {
		pickBody: body => cam?.pickBody(body),
		pickFace: face => cam?.pickFace(face),
		pickPoint: point => cam?.pickPoint(point),
		pickEdges: edges => cam?.pickEdges(edges),
		pickHole: hole => cam?.pickHole(hole),
		moveTab: (wall, tab, at) => cam?.moveTab(wall, tab, at),
	});
} catch {
	notice.textContent = 'WebGL 2 is unavailable.';
	notice.hidden = false;
}

sketchEditor.connect(data => {
	switch (data.type) {
		case 'sketcher:ready':
			sketchSession.ready(Boolean(data.curves));
			sketchEditor.send({ type: 'mircad:theme', themeId: getTheme().id });
			sketchEditor.send({ type: 'mircad:grid', visible: workspaceViewport.isGridVisible() });
			workspaceRefresh.updateInspector();
			show('Ready.');
			break;
		case 'sketcher:show-parameters':
			if (sketchSession.isActive(data.session)) projectParameters.showParameters();
			break;
		case 'sketcher:fitted':
			sketchSession.fitted(data);
			break;
		case 'sketcher:show-model':
			sketchSession.showModel();
			break;
		case 'sketcher:theme': {
			const theme = findTheme(data.themeId);
			if (theme && theme !== getTheme()) setTheme(theme, false);
			break;
		}
		case 'sketcher:project-hover':
			sketchSession.hoverReference(data.client);
			break;
		case 'sketcher:project-pick':
			void sketchSession.pickReference(data.client, data.construction);
			break;
		case 'sketcher:slice':
			sketchSession.setSlice(data.slice);
			break;
		case 'sketcher:update-section':
			void sketchSession.updateSection(data.session, data.keep);
			break;
		case 'sketcher:grid':
			workspaceViewport.setGridVisible(data.visible);
			break;
		case 'sketcher:state':
			sketchSession.receiveState(data);
			break;
		case 'sketcher:resolved': {
			if (sketchResolver.receive(data.request, data.sketches)) break;
			if (projectParameters.receiveSolved(data.request, data.sketches)) break;
			documents.completeOpen(data.request, data.sketches);
			break;
		}
		case 'sketcher:resolve-error':
			if (sketchResolver.fail(data.request, data.message)) break;
			if (projectParameters.receiveError(data.request, data.message)) break;
			documents.failOpen(data.request, data.message);
			break;
		case 'sketcher:error':
			sketchSession.receiveError(data);
			break;
	}
}, viewport => sketchSession.receiveViewport(viewport));

modelWorker.connect(data => {
	if (data.type === 'extrusion-targets') {
		extrusion.receiveExtrusionTargets(data);
		return;
	}
	if (data.type === 'combine-preview') {
		combine.receive(data);
		return;
	}
	if (data.type === 'split-body-preview') {
		splitBodyToolController.receiveSplitBodyPreview(data);
		return;
	}
	if (data.type === 'sheet-preview') {
		if (!trimTool.receivePreview(data) && !boundaryFill.receivePreview(data)) sheetTools.receivePreview(data);
		return;
	}
	if (data.type === 'hole-preview') {
		holeToolController.receive(data);
		return;
	}
	if (data.type === 'cell-grid-preview') {
		cellGridToolController.receive(data);
		return;
	}
	if (data.type === 'emboss-preview') {
		embossToolController.receive(data);
		return;
	}
	if (data.type === 'thread-face') {
		threadToolController.receive(data);
		return;
	}
	if (data.type === 'thread-preview') return;
	if (data.type === 'mirror-preview') {
		mirrorToolController.receiveMirrorPreview(data);
		return;
	}
	if (data.type === 'pattern-preview') {
		patternToolController.receivePatternPreview(data);
		return;
	}
	if (data.type === 'circular-pattern-preview') {
		circularPatternToolController.receiveCircularPatternPreview(data);
		return;
	}
	if (data.type === 'path-pattern-preview') {
		pathPatternToolController.receivePathPatternPreview(data);
		return;
	}
	if (data.type === 'sample-path') {
		pathPatternToolController.receiveSamplePath(data);
		return;
	}
	if (data.type === 'flange-preview') {
		flanges.receivePreview(data);
		return;
	}
	if (data.type === 'cross-slot-preview') {
		crossSlots.receivePreview(data);
		return;
	}
	if (data.type === 'tab-slot-preview') {
		tabSlots.receivePreview(data);
		return;
	}
	if (data.type === 'bend-preview') {
		bends.receivePreview(data);
		return;
	}
	if (data.type === 'flat-pattern-preview') {
		flatPatterns.receivePreview(data);
		return;
	}
	if (data.type === 'unfold-preview') {
		unfolds.receivePreview(data);
		refolds.receivePreview(data);
		return;
	}
	if (data.type === 'fillet-preview') {
		edgeTools.receiveFilletPreview(data);
		return;
	}
	if (data.type === 'chamfer-preview') {
		edgeTools.receiveChamferPreview(data);
		return;
	}
	if (data.type === 'chamfer-frame') {
		edgeTools.receiveFilletFrame(data);
		edgeTools.receiveChamferFrame(data);
		return;
	}
	if (data.type === 'draft-preview') {
		draftToolController.receiveDraftPreview(data);
		return;
	}
	if (data.type === 'shell-preview') {
		shellToolController.receiveShellPreview(data);
		return;
	}
	if (data.type === 'pull-preview') {
		pullToolController.receivePullPreview(data);
		return;
	}
	if (data.type === 'move-preview') {
		moveToolController.receiveMovePreview(data);
		return;
	}
	if (data.type === 'pull-frame') {
		pullToolController.receivePullFrame(data);
		return;
	}
	if (data.type === 'revolve-preview') {
		revolution.receiveRevolvePreview(data);
		return;
	}
	if (data.type === 'loft-preview') {
		lofting.receiveLoftPreview(data);
		return;
	}
	if (data.type === 'sweep-preview') {
		sweeping.receiveSweepPreview(data);
		return;
	}
	if (data.type === 'surface-preview') {
		surfaceTools.receivePreview(data);
		return;
	}
	if (data.type === 'primitive-preview') {
		primitives.receivePrimitivePreview(data);
		return;
	}
	if (data.type === 'edge-chain') {
		if (selection.tool === 'pathPattern') pathPatternToolController.receiveEdgeChain(data);
		else if (!primitives.receivePipeChain(data)) sweeping.receiveSweepChain(data);
		return;
	}
	modelBuild.receive(data);
}, error => {
	extrusion.workerFailed();
	draftToolController.workerFailed();
	mirrorToolController.workerFailed();
	splitBodyToolController.workerFailed();
	holeToolController.workerFailed();
	cellGridToolController.workerFailed();
	embossToolController.workerFailed();
	threadToolController.workerFailed();
	patternToolController.workerFailed();
	circularPatternToolController.workerFailed();
	pathPatternToolController.workerFailed();
	shellToolController.workerFailed();
	combine.workerFailed();
	edgeTools.workerFailed();
	flanges.workerFailed();
	tabSlots.workerFailed();
	crossSlots.workerFailed();
	bends.workerFailed();
	flatPatterns.workerFailed();
	unfolds.workerFailed();
	refolds.workerFailed();
	revolution.workerFailed();
	lofting.workerFailed();
	sweeping.workerFailed();
	surfaceTools.workerFailed();
	sheetTools.workerFailed();
	trimTool.workerFailed();
	boundaryFill.workerFailed();
	modelBuild.workerFailed(error);
});

assembly = new AssemblyController({
	sections,
	documents,
	builds: partBuilds,
	activeMarker: () => timeline.timelineMarkerAfterId,
	view: () => assemblyView,
	menu: treeContextMenu,
	confirmDialog,
	bomDialog,
	editPart,
	restoreHistory,
	fit: () => workspaceViewport.fit(),
	number: field => featureValueControls.number(field),
	refreshFields: () => featureValueControls.refresh(),
	materials: () => bodyMaterials.shownMaterials,
	modalOpen: () => workspace.modalOpen(),
	checkInterference: (records, pairs, options) => modelWorker.interference(records, pairs, options),
	measureBodies: records => modelWorker.bodySizes(records),
	measurePlaced: (records, placements, picks) => modelWorker.measureAssembly(records, placements, picks),
	exportAssembly: (format, spec) => modelWorker.exportAssembly(format, spec),
	exportChanged: syncExportAction,
	download,
	documentName: () => documentNameLabel.textContent?.trim() || 'assembly',
	show,
	showHint,
});

const camWorkers = {
	startPaths: () => new Worker(new URL('./cam/camWorker.ts', import.meta.url), { type: 'module' }),
	startSimulation: () => new Worker(new URL('./cam/simWorker.ts', import.meta.url), { type: 'module' }),
};

cam = new CamController({
	documents,
	builds: partBuilds,
	activeMarker: () => timeline.timelineMarkerAfterId,
	view: () => camView,
	menu: treeContextMenu,
	confirmDialog,
	modalOpen: () => workspace.modalOpen() || agentPanel.isOpen,
	restoreHistory,
	editPart,
	download,
	show,
	documentName: () => documentNameLabel.textContent?.trim() || 'program',
	fileCommandsChanged: () => {
		if (shownMode !== 'manufacture') return;
		treeContextMenu.setActionBlocked(fileMenu, 'import', gcodeBlocked('importBlocked'));
		syncExportAction();
	},
	picture: () => view?.captureImage({ maxSize: 1400 })?.toDataURL('image/png'),
	...camWorkers,
});

installInspectorIconFields(modelShell, treeContextMenu);

function canSwitchWorkspace(): boolean {
	return sketchSession.isReady && sketchSession.phase === 'model' && !documents.isOpening && !documents.isSaving
		&& !assemblyView?.isDragging();
}

/** Leave the Model workspace's current tool, as Escape would. Returns whether nothing is left open. */
function closeModelTool(): boolean {
	timelineBar.closeInteractions();
	treeContextMenu.close(false);
	projectTree.finishInlineRename(true, false);
	if (!cancelModelTool() && selection.tool !== 'select') resetSelection();
	return selection.tool === 'select' && featureEditingController.editingFeatureId() === undefined;
}

/** Show the tools for solids, those of Surface or those of Sheet Metal. The part, its view and the selection stay. */
function showToolset(toolset: Toolset): void {
	if (documents.toolset === toolset) return;
	documents.toolset = toolset;
	syncToolset();
}

function syncToolset(): void {
	modelShell.dataset.toolset = documents.toolset;
	partsHeader.refresh();
}

async function chooseWorkspace(choice: WorkspaceChoice): Promise<void> {
	if (choice === 'assembly' || choice === 'manufacture') return setWorkspaceMode(choice);
	if (!canSwitchWorkspace()) return;
	const toolset = choice === 'model' ? 'solid' : choice;
	if (shownMode === 'model' && toolset !== documents.toolset && !closeModelTool()) {
		show('Finish or cancel the current tool before changing the workspace.', true);
		return;
	}
	showToolset(toolset);
	await setWorkspaceMode('model');
}

async function setWorkspaceMode(mode: WorkspaceMode): Promise<void> {
	const from = shownMode;
	if (mode === shownMode || !canSwitchWorkspace()) return;
	if (mode === 'model') {
		documents.mode = 'model';
		syncWorkspace();
		return;
	}
	const manufacture = mode === 'manufacture';
	if (!view || !assemblyView || !camView) {
		show(`${manufacture ? 'Manufacture' : 'The assembly'} needs WebGL 2.`, true);
		return;
	}
	if (shownMode === 'model' && !closeModelTool()) {
		show(`Finish or cancel the current tool before opening ${manufacture ? 'Manufacture' : 'the assembly'}.`, true);
		return;
	}
	if (!manufacture && !documents.assembly) {
		// The first visit places the active part, or a part for each of its bodies.
		let parts = [documents.activePartId];
		const bodies = materialBodies(modelBuild.bodies, modelBuild.builtSteps).map(body => body.id);
		if (bodies.length > 1 && bodyPartCommands.canCopy(bodies)) {
			const name = documents.activePartName;
			const answer = await confirmDialog.ask({
				title: 'Start the Assembly',
				message: `${name} has ${bodies.length} bodies. Make a part from each body so that each one can move on its own? ${name} keeps its bodies.`,
				buttons: [
					{ id: 'cancel', label: 'Cancel', align: 'start' },
					{ id: 'whole', label: 'Keep One Part' },
					{ id: 'split', label: 'Part per Body', tone: 'primary', autofocus: true },
				],
				cancelValue: 'cancel',
			});
			if (answer !== 'whole' && answer !== 'split') return;
			if (!canSwitchWorkspace() || shownMode !== from) return;
			if (answer === 'split') {
				const added = await bodyPartCommands.copyToNewParts(bodies, false);
				if (!added.length) return;
				parts = added;
			}
		}
		if (!documents.editAssembly(assembly => { for (const part of parts) addOccurrence(assembly, part); })) return;
	}
	documents.mode = mode;
	syncWorkspace();
}

/** Show the workspace the document asks for. */
function syncWorkspace(opened?: { model?: ModelCameraState; assembly?: ModelCameraState; manufacture?: ModelCameraState }): void {
	syncToolset();
	const mode = view && assemblyView && assembly && camView && cam ? documents.mode : 'model';
	if (opened) {
		// A new file replaces every view, even when the workspace stays the same.
		modelCamera = opened.model;
		assemblyCamera = opened.assembly;
		camCamera = opened.manufacture;
	}
	if ((opened || mode !== shownMode) && view && assemblyView && assembly && camView && cam) {
		if (shownMode === 'assembly') {
			if (!opened && !assembly.waitingForInitialFit) assemblyCamera = view.captureCamera();
			assembly.leave();
			assemblyView.setActive(false);
		} else if (shownMode === 'manufacture') {
			if (!opened && !cam.waitingForInitialFit) camCamera = view.captureCamera();
			cam.leave();
			camView.setActive(false);
		} else if (!opened) modelCamera = view.captureCamera();
		if (opened) {
			assembly.resetDocument();
			cam.resetDocument();
		}
		shownMode = mode;
		modelShell.dataset.workspace = mode;
		if (mode === 'model') {
			view.setOverlay(undefined);
			if (modelCamera) view.restoreCamera(modelCamera);
			modelCamera = undefined;
			if (!opened) show(modelBuild.bodies.length ? 'Part built.' : 'Ready.');
		} else {
			const camera = mode === 'assembly' ? assemblyCamera : camCamera;
			if (camera) view.restoreCamera(camera);
			else if (modelCamera) view.restoreCamera(modelCamera);
			else view.resetCamera();
			if (mode === 'assembly') {
				view.setOverlay(assemblyView.overlay);
				assemblyView.setActive(true);
				assembly.enter(!camera);
			} else {
				view.setOverlay(camView.overlay);
				camView.setActive(true);
				cam.enter(!camera);
			}
		}
		workspaceRefresh.updateInspector();
	}
	syncExportAction();
	updateHistoryButtons();
}

/** Open a part in the Model workspace. */
function editPart(id: number): void {
	if (!canSwitchWorkspace()) return;
	documents.mode = 'model';
	syncWorkspace();
	if (id !== documents.activePartId) documents.activatePart(id);
}

new SidebarSplitter(modelSidebar, sidebarTreePane, sidebarSplitter);

workspaceViewport.connect();

function resetSelection(): void {
	selection.chooseSketch(selection.currentId);
}
const keyboardBlocked = () => documents.isSaving || modelShell.hidden || sketchSession.phase !== 'model'
	|| confirmDialog.open || projectParameters.isOpen || bodyMaterials.dialogOpen || bomDialog.isOpen || meshUnits.isOpen || meshSimplify.isOpen || agentPanel.isOpen || treeContextMenu.isOpen || cam?.toolsOpen === true;

const documentCommands = {
	new: () => void documents.create(),
	open: () => fileInput.click(),
	import: () => {
		if (shownMode === 'manufacture') cam?.importProgram();
		else if (canImport()) importInput.click();
	},
	save: () => void documents.save(),
	saveAs: () => { if (canAskWhereToSave()) void documents.save(true); },
	export: showExportFormats,
	parameters: () => projectParameters.showParameters(),
	materials: () => bodyMaterials.openDialog(),
};

const commonShortcuts = [
	['KeyM', moveToolController.moveTool], ['KeyA', alignToolController.alignTool],
	['KeyI', measurements.toolButton], ['KeyB', bom.toolButton],
] as const;
const solidShortcuts = new Map<string, HTMLButtonElement>([
	['KeyE', extrusion.extrudeTool], ['KeyR', revolution.revolveTool], ['KeyL', lofting.loftTool], ['KeyS', sweeping.sweepTool],
	['KeyC', edgeTools.chamferTool], ['KeyF', edgeTools.filletTool], ['KeyP', pullToolController.pullTool],
	...commonShortcuts,
]);
const surfaceShortcuts = new Map<string, HTMLButtonElement>([
	['KeyE', surfaceTools.panels.surfaceExtrude.toolButton], ['KeyR', surfaceTools.panels.surfaceRevolve.toolButton],
	['KeyL', surfaceTools.panels.surfaceLoft.toolButton], ['KeyS', surfaceTools.panels.surfaceSweep.toolButton],
	['KeyT', trimTool.toolButton], ['KeyC', edgeTools.chamferTool], ['KeyF', edgeTools.filletTool],
	...commonShortcuts,
]);

const sheetShortcuts = new Map<string, HTMLButtonElement>([
	['KeyE', extrusion.extrudeTool], ['KeyC', edgeTools.chamferTool], ['KeyF', flanges.toolButton],
	['KeyU', unfolds.toolButton],
	...commonShortcuts,
]);

trackFieldEntries(document);
bindWorkspaceKeyboard({
	documentCommands,
	documentBlocked: () => keyboardBlocked() || fileMenu.disabled,
	viewToggles: workspaceViewport.toggles,
	viewBlocked: keyboardBlocked,
	tool: () => selection.tool,
	showHint,
	blocked: () => keyboardBlocked() || shownMode !== 'model',
	opening: () => documents.isOpening,
	modeShortcuts: {
		construct: index => {
			if (!construction.constructionDraft) return false;
			const kind = constructionModes[construction.constructionDraft.mode].kind;
			const mode = construction.constructionModeIds.filter(id => constructionModes[id].kind === kind)[index];
			if (!mode) return false;
			construction.switchConstructionMode(mode, construction.constructionModeButtons.contains(document.activeElement));
			return true;
		},
		primitive: index => primitives.selectCylinderMode(index),
	},
	restoreHistory: restoreStep,
	rename: () => workspace.startInlineRename(),
	treeKeydown: event => timelineBar.handleKeydown(event) || projectTree.handleTreeKeydown(event),
	fit: () => workspaceViewport.fit(),
	toggleHidden: () => projectTree.toggleSelectionHidden(),
	resetSelection,
	shortcuts: () => documents.toolset === 'surface' ? surfaceShortcuts : documents.toolset === 'sheet' ? sheetShortcuts : solidShortcuts,
});

parametersButton.onclick = documentCommands.parameters;
fileInput.onchange = () => {
	const file = fileInput.files?.[0];
	fileInput.value = '';
	if (file) openDocument(file);
};
importInput.onchange = () => {
	const file = importInput.files?.[0];
	importInput.value = '';
	if (file) void importFile(file);
};

function openDocument(file: File): void {
	void documents.open(file, isMeshFile(file.name) ? () => references.readDocument(file) : undefined);
}

/** Why a file cannot be imported now. */
function importBlocked(): string | undefined {
	if (shownMode === 'manufacture') return 'Switch to Model or Assembly to import a model.';
	if (shownMode === 'assembly') return assembly ? assembly.insertFileBlocked : waitFor.document;
	return sketchSession.phase !== 'model' ? 'Finish the sketch first.' : documents.canEdit ? undefined : waitFor.document;
}
const canImport = () => importBlocked() === undefined;
/** In Manufacture, files with G-code take the place of models in Import and Export. */
function gcodeBlocked(command: 'importBlocked' | 'exportBlocked'): string | undefined {
	return cam ? cam[command] : waitFor.document;
}

const dragsFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
window.addEventListener('dragover', event => {
	if (!dragsFiles(event)) return;
	event.preventDefault();
	event.dataTransfer!.dropEffect = keyboardBlocked() || documents.isOpening ? 'none' : 'copy';
});
/** Take a program of another CAM into the shown setup. */
function importGcode(file: File): void {
	const blocked = gcodeBlocked('importBlocked');
	if (blocked) show(blocked, true);
	else void cam?.openProgram(file);
}
// A MirCAD file opens; a file of another program joins the document, as with Import.
window.addEventListener('drop', event => {
	if (!dragsFiles(event)) return;
	event.preventDefault();
	const file = event.dataTransfer!.files[0];
	if (!file || keyboardBlocked() || documents.isOpening) return;
	if (/\.mircad$/i.test(file.name)) openDocument(file);
	else if (isGcodeFile(file.name)) {
		if (shownMode === 'manufacture') importGcode(file);
		else show('Switch to Manufacture to import G-code.', true);
	}
	else if (!isMeshFile(file.name) && !/\.(step|stp)$/i.test(file.name)) show('MirCAD opens .mircad, STEP, STL and 3MF files.', true);
	else if (canImport()) void importFile(file);
	else show(importBlocked()!, true);
});

/**
 * Add a file to the document without closing what is open. An STL or 3MF file becomes a reference of the
 * active part. A STEP file gives bodies: in Model, its bodies join the
 * active part as one STEP Import feature at the timeline marker; in Assembly, its parts are
 * inserted as components.
 */
async function importFile(file: File): Promise<void> {
	if (!canImport()) return;
	if (isMeshFile(file.name)) {
		if (shownMode === 'assembly') {
			show('Mesh files are references of a part. Switch to Model and import it there.', true);
			return;
		}
		try {
			await references.importFile(file, () => shownMode === 'model' && canImport());
		} catch (error) {
			show(error instanceof Error ? error.message : String(error), true);
		}
		return;
	}
	if (shownMode === 'assembly') return assembly?.insertFile(file);
	const project = documents.project;
	let bodies: ImportedStepBody[], warnings: string[];
	try {
		({ bodies, warnings } = await documents.readStepBodies(file));
	} catch (error) {
		show(error instanceof Error ? error.message : String(error), true);
		return;
	}
	if (documents.project !== project || shownMode !== 'model' || !canImport()) {
		show('The part changed while the STEP file was read. Import it again.', true);
		return;
	}
	const before = checkpoint();
	const feature = importIntoProject(project, newId(), bodies, file.name);
	if (bodies.some(body => body.material)) bodyMaterials.syncViewportBodyMaterials();
	timeline.insertFeature(feature);
	history.record(before);
	selection.selectedFeatureId = feature.id;
	workspaceRefresh.updateInspector();
	show(`Imported ${bodies.length === 1 ? 'a body' : `${bodies.length} bodies`} from ${file.name}.`);
	documents.warn(file, warnings);
	void modelBuild.rebuild(feature);
}
function showHeaderMenu(anchor: HTMLButtonElement, label: string, items: ContextMenuEntry[]): void {
	const bounds = anchor.getBoundingClientRect();
	treeContextMenu.open({ x: bounds.left, y: bounds.bottom + 4, anchorEl: anchor, label, focusFirst: true, items });
}

const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const shortcut = (key: string, shift = false) => mac
	? (shift ? '⇧⌘' : '⌘') + key
	: (shift ? 'Ctrl+Shift+' : 'Ctrl+') + key;
const shiftKey = (key: string) => (mac ? '⇧' : 'Shift+') + key;

const examples = import.meta.glob<string>([
	'../../tests/assets/*.mircad',
	'!../../tests/assets/patched-panel.mircad',
	'!../../tests/assets/robot-arms.mircad',
], {
	query: '?url&no-inline', import: 'default', eager: true,
});

async function openExample(name: string, url: string): Promise<void> {
	try {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		openDocument(new File([await response.blob()], name));
	} catch (error) {
		show(`Could not load ${name}: ${error instanceof Error ? error.message : String(error)}`, true);
	}
}

function exampleItems() {
	return Object.entries(examples).map(([path, url]) => {
		const name = path.slice(path.lastIndexOf('/') + 1);
		const label = name.replace(/\.mircad$/, '').replaceAll('-', ' ').replace(/\b\w/g, letter => letter.toUpperCase());
		return { kind: 'action' as const, id: name, label, icon: mircadIcons.body, onSelect: () => openExample(name, url) };
	});
}

fileMenu.onclick = () => {
	showHeaderMenu(fileMenu, 'File', [
		{ kind: 'action', id: 'new-document', label: 'New', icon: mircadIcons.newDocument, shortcut: shortcut('N'), onSelect: documentCommands.new },
		{ kind: 'action', id: 'open', label: 'Open…', icon: mircadIcons.open, shortcut: shortcut('O'), onSelect: documentCommands.open },
		{ kind: 'action', id: 'import', label: shownMode === 'manufacture' ? 'Import G-code…' : 'Import…', icon: mircadIcons.insertFile, shortcut: shortcut('I'),
			blocked: shownMode === 'manufacture' ? gcodeBlocked('importBlocked') : importBlocked(), onSelect: documentCommands.import },
		{ kind: 'submenu', id: 'examples', label: 'Examples', icon: mircadIcons.folder, items: exampleItems() },
		{ kind: 'separator' },
		{ kind: 'action', id: 'save', label: 'Save', icon: mircadIcons.save, shortcut: shortcut('S'), blocked: saveBlocked(), onSelect: documentCommands.save },
		// Without a file to write to again, every save is a new download, and Save As would be the same command.
		...(canAskWhereToSave() ? [{
			kind: 'action' as const, id: 'save-as', label: 'Save As…', icon: mircadIcons.saveAs, shortcut: shortcut('S', true),
			blocked: saveBlocked(), onSelect: documentCommands.saveAs,
		}] : []),
		{ kind: 'separator' },
		{ kind: 'action', id: 'export', label: shownMode === 'assembly' ? 'Export Assembly…' : shownMode === 'manufacture' ? 'Export G-code…' : 'Export Model…',
			icon: mircadIcons.export, shortcut: shortcut('E'), blocked: exportBlocked(), onSelect: documentCommands.export },
		{ kind: 'separator' },
		agentPanel.menuItem(),
	]);
};

editMenu.onclick = () => showHeaderMenu(editMenu, 'Edit', [
	{ kind: 'action', id: 'undo', label: 'Undo', icon: mircadIcons.undo, shortcut: shortcut('Z'), blocked: restoreStepBlocked('undo'), onSelect: () => restoreStep('undo') },
	{ kind: 'action', id: 'redo', label: 'Redo', icon: mircadIcons.redo, shortcut: shortcut('Z', true), blocked: restoreStepBlocked('redo'), onSelect: () => restoreStep('redo') },
	{ kind: 'separator' },
	hideSelectionItem(),
	{ kind: 'separator' },
	{ kind: 'action', id: 'parameters', label: 'Parameters…', icon: ICONS.parameters, shortcut: shortcut('P'), onSelect: documentCommands.parameters },
	{ kind: 'action', id: 'materials', label: 'Materials…', icon: mircadIcons.body, onSelect: documentCommands.materials },
]);

/** Edit ▸ Hide or Show: the selected browser items in Model, the selected components in Assembly. */
function hideSelectionItem(): ContextMenuEntry {
	const hidden = shownMode === 'assembly' ? assembly?.selectionHidden : shownMode === 'model' ? projectTree.selectionHidden() : undefined;
	return {
		kind: 'action', id: 'hide', label: hidden ? 'Show' : 'Hide', icon: hidden ? mircadIcons.eye : mircadIcons.eyeOff,
		shortcut: 'H', blocked: hidden === undefined ? 'Select items to hide or show' : documents.isOpening && waitFor.document,
		onSelect: () => shownMode === 'assembly' ? assembly?.toggleSelectionHidden() : projectTree.toggleSelectionHidden(),
	};
}

viewMenu.onclick = () => showHeaderMenu(viewMenu, 'View', workspaceViewport.viewItems(shiftKey));

function canExport(): boolean {
	return exportBlocked() === undefined;
}

/** Why there is nothing to export now. */
function exportBlocked(): string | undefined {
	if (shownMode === 'manufacture') return gcodeBlocked('exportBlocked');
	if (shownMode === 'assembly') return assembly ? assembly.exportBlocked : waitFor.document;
	return modelExportEnabled ? undefined : modelBuild.exportBlocked ?? waitFor.model;
}

function syncExportAction(): void {
	treeContextMenu.setActionBlocked(fileMenu, 'export', exportBlocked());
}

function showExportFormats(): void {
	if (!canExport()) return;
	if (shownMode === 'manufacture') {
		cam?.exportProgram();
		return;
	}
	const items = shownMode === 'assembly' && assembly ? assembly.exportItems()
		: (['step', 'stl', '3mf'] as const).map(format => ({
			kind: 'action' as const,
			id: format,
			label: format.toUpperCase(),
			onSelect: () => modelBuild.exportModel(format, format === '3mf'
				? Object.fromEntries(modelBuild.bodies.map(({ id }) => [id, bodyName(id)]))
				: undefined),
		}));
	showHeaderMenu(fileMenu, 'Export format', items);
}

/** Sets the versions of this page apart from those of other tabs, and from those before a reload. */
const sessionId = Math.random().toString(36).slice(2, 8);
const agentVersion = () => `${sessionId}-${history.currentVersion}`;

/** Why an agent cannot change the document now, or undefined when it can. */
function agentBlock(): string | undefined {
	if (!sketchSession.isReady) return 'MirCAD is still loading.';
	if (documents.isOpening) return 'A document is opening.';
	if (documents.isSaving) return 'The document is being saved.';
	if (sketchSession.phase !== 'model') return 'The user is editing a sketch.';
	if (confirmDialog.open || projectParameters.isOpen || bodyMaterials.dialogOpen || bomDialog.isOpen || meshUnits.isOpen || meshSimplify.isOpen || agentPanel.isOpen || cam?.toolsOpen) return 'A dialog is open.';
	if (shownMode === 'model' && (selection.tool !== 'select' || featureEditingController.editingFeatureId() !== undefined)) {
		return `The user has a tool open: ${selection.tool}.`;
	}
	if (assembly?.editing) return 'The user has an assembly tool open.';
	if (cam?.editing) return 'The user is editing a milling setup or operation.';
}

function agentStatus(): AgentStatus {
	const { project, activePartId, assembly: placed, cam: milling } = documents;
	const { building, failed } = modelBuild;
	const busy = agentBlock();
	return {
		document: { name: documentNameLabel.textContent ?? '', version: agentVersion(), unsavedChanges: history.dirty },
		workspace: agentWorkspace(),
		...(busy ? { busy } : {}),
		parts: documents.parts.map(({ id, name }) => ({ id, name, ...(id === activePartId ? { active: true as const } : {}) })),
		activePart: { sketches: project.sketches.length, features: project.features.length, bodies: withoutFlatPatterns(modelBuild.bodies).length },
		build: {
			state: shownMode === 'assembly' ? assembly?.buildState ?? 'empty' : shownMode === 'manufacture' ? cam?.buildState ?? 'empty'
				: building ? 'building' : !project.features.length ? 'empty' : failed ? 'failed' : 'ready',
			message: status.textContent ?? '',
		},
		...(placed ? { assembly: { components: placed.occurrences.length, joints: placed.joints.length } } : {}),
		...(milling ? { cam: camCounts(milling) } : {}),
		tabVisible: document.visibilityState === 'visible',
	};
}

/** The cut an agent asked for, seen from `viewer`. Its normal points to the side that stays. */
function agentSection({ plane, offset, flip }: SectionCut, viewer: Point3): ResolvedSection {
	const cut = resolveSectionPlane({
		id: 0, name: 'Agent section', plane: { kind: 'datum', axis: plane }, distance: 0, angle1: 0, angle2: 0, flip: false, showHatch: true, showPlane: false,
	}, datumFrame({ axis: plane, offset }), undefined);
	const across = { YZ: 0, XZ: 1, XY: 2 }[plane];
	// Seen edge-on, the positive side goes.
	const kept = (viewer[across] < -1e-6) === flip ? -1 : 1;
	return { ...cut, cutNormal: [across === 0 ? kept : 0, across === 1 ? kept : 0, across === 2 ? kept : 0], flip };
}

/** Manufacture shows a part with its stock, which cannot be arranged. */
const manufactureShows = 'The Manufacture workspace is on screen, which shows a milling setup as it is. Ask for workspace "model" or "assembly" to choose what shows, or take a closer picture with zoom.';

function agentScreenshot({ view: side, fit, maxSize, only, hide, frame, section, sketches, references: showReferences }: ScreenshotOptions, place?: Box3, direction?: Point3): Screenshot | undefined {
	const inAssembly = shownMode === 'assembly';
	if (shownMode === 'manufacture' && (only || hide || frame || section)) throw new AgentError('unavailable', manufactureShows);
	const present = new Set(inAssembly ? documents.assembly?.occurrences.map(({ id }) => id) : modelBuild.bodies.map(({ id }) => id));
	const unknown = [...only ?? [], ...hide ?? [], ...frame ?? []].find(id => !present.has(id));
	if (unknown !== undefined) {
		throw new AgentError('not_found', `There is no ${inAssembly ? 'component' : 'body'} ${unknown} in the ${inAssembly ? 'Assembly' : 'Model'} workspace, which is on screen.`);
	}
	const options = { direction: direction ?? (side === 'current' ? undefined : viewDirections[side]), fit, maxSize };
	const camera = view?.captureCamera();
	const [x, y, z] = [0, 1, 2].map(axis => camera ? camera.position[axis] - camera.target[axis] : 0);
	const viewer = options.direction ?? [x, y, z];
	const arranged = { only, hide, section: section && agentSection(section, viewer) };
	const image = inAssembly
		? assemblyView?.arranged(arranged, () => view?.captureImage({ ...options, ...(place ? { frame: place } : frame ? { frame: assemblyView!.bounds(frame) } : {}) }))
		: view?.captureImage({ ...options, ...arranged, frame: place ?? frame, sketches, references: showReferences });
	return image && { data: image.toDataURL('image/png').replace(/^data:[^,]*,/, ''), width: image.width, height: image.height };
}

async function agentShow(mode: WorkspaceMode): Promise<void> {
	if (mode !== shownMode) {
		const reason = agentBlock();
		if (reason) throw new AgentError('busy', `${reason} The workspace stays as it is.`);
		// Opened by hand, the first assembly starts with a part. An agent places the parts itself.
		if (mode === 'assembly' && !documents.assembly) throw new AgentError('not_found', 'The document has no assembly yet. Place parts with edit_assembly.');
		await setWorkspaceMode(mode);
		if (mode !== shownMode) throw new AgentError('unavailable', `The ${mode === 'assembly' ? 'Assembly' : mode === 'manufacture' ? 'Manufacture' : 'Model'} workspace cannot be opened now.`);
	}
	await (mode === 'assembly' ? assembly?.whenBuilt() : mode === 'manufacture' ? cam?.whenBuilt() : modelBuild.whenBuilt());
}

/** The workspace that is open, with the tools it shows. */
function agentWorkspace(): ViewWorkspace {
	return shownMode !== 'model' ? shownMode : documents.toolset === 'surface' ? 'surface' : documents.toolset === 'sheet' ? 'sheet_metal' : 'model';
}

async function agentOpenWorkspace(workspace: ViewWorkspace): Promise<void> {
	if (workspace === 'assembly' || workspace === 'manufacture') return agentShow(workspace);
	await agentShow('model');
	showToolset(workspace === 'model' ? 'solid' : workspace === 'sheet_metal' ? 'sheet' : workspace);
}

function agentSetLayers(changes: readonly LayerChange[]): void {
	for (const { layer, hidden, chosen } of changes) {
		Object.assign(sceneVisibility.visibility[layer], { group: true, hidden });
		if (layer === 'sketches') for (const id of chosen) sceneVisibility.sketchVisibilityOverrides.add(id);
	}
	sceneVisibility.updateVisibility();
}

function agentDocument(): DocumentSource {
	const { assembly: placed, parts, activePartId } = documents;
	return {
		name: documentNameLabel.textContent ?? '', version: agentVersion(), activePart: activePartId, parts, assembly: placed,
		featureName,
	};
}

function agentPart(id: number): PartSource | undefined {
	const record = documents.parts.find(part => part.id === id);
	if (!record) return;
	const { project } = documents;
	if (id !== documents.activePartId) {
		return { id, name: record.name, project: partProject(record, project.parameters, project.materials), marker: record.scene?.timelineMarkerAfterId };
	}
	return {
		id, name: record.name, project, marker: timeline.timelineMarkerAfterId, hiddenBodies: sceneVisibility.visibility.bodies.hidden,
		hiddenReferences: sceneVisibility.visibility.references.group ? sceneVisibility.visibility.references.hidden : new Set(record.project.references?.map(({ id }) => id)),
		problems: agentProblems(), splitBodies: modelBuild.splitBodiesByFeature,
	};
}

/** What is wrong in the active part, as a build apart would report it. */
function agentProblems(): Map<number, string> {
	return new Map([
		...sketchProblems(sketchSession.states), ...modelBuild.blockedFeatures,
		...kernelProblems([...modelBuild.kernelBlockedFillets], modelBuild.kernelLostEdges.values()),
	]);
}

/** The active part's bodies come from the model on screen, unless it is rolled back or failed; the others are built apart. */
async function agentGeometry({ id, project, marker }: PartSource): Promise<PartGeometry> {
	if (id === documents.activePartId) {
		await modelBuild.whenBuilt();
		const revision = modelBuild.solidRevision;
		if (revision !== undefined && documents.project === project) {
			return {
				bodies: withoutFlatPatterns(modelBuild.displayBodies), flats: new Map(modelBuild.bodies.flatMap(({ id, flat }) => flat ? [[id, flat] as const] : [])), tabSlots: modelBuild.tabSlotsMade, crossSlots: modelBuild.crossSlotsMade,
				records: ids => modelWorker.bodyRecords(revision, [...ids]), problems: agentProblems(),
			};
		}
	}
	return agentBuild(project, marker);
}

/** Apart from the one of the Nest panel, which gives up its question for the next. */
const agentNests = new NestRunner(startNesting);

async function agentBuild(project: Project, marker?: TimelineMarker): Promise<PartGeometry> {
	const { bodies, flats, tabSlots, crossSlots, records, failure, problems } = await partBuilds.build(project, marker);
	return { bodies, flats, tabSlots, crossSlots, records: async ids => ids.map(body => records?.get(body)), failure, problems };
}

/** Waits until what the workspace shows is built: the active part, and the placed parts in Assembly. */
async function agentBuilt(): Promise<void> {
	await modelBuild.whenBuilt();
	if (shownMode === 'assembly') await assembly?.whenBuilt();
	else if (shownMode === 'manufacture') await cam?.whenBuilt();
}

/** Waits for a change of the document that began, and for its build. False if the document stayed as it was. */
async function agentChange(begin: () => boolean | Promise<boolean>): Promise<boolean> {
	const before = history.currentVersion;
	if (!await begin()) return false;
	await documents.whenOpened();
	if (history.currentVersion === before) return false;
	await agentBuilt();
	return true;
}

/** Reads a file for an agent. The user sees why it could not be read, too. */
async function agentRead<T>(file: File, work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		show(`The agent could not open ${file.name}: ${error instanceof Error ? error.message : String(error)}`, true);
		throw error;
	}
}

function agentCopy(): Promise<ArrayBuffer> {
	if (sketchSession.phase !== 'model') throw new AgentError('busy', 'The user is editing a sketch, which is not in the document until they finish it. Nothing was written.');
	if (!canSave()) throw new AgentError('busy', 'The document cannot be saved now. Nothing was written. Try again.');
	return documents.copy();
}

const agentConnection = new AgentConnection({
	execute: createCommands({
		status: agentStatus,
		showWorkspace: agentShow,
		whenShown: () => references.whenLoaded(),
		screenshot: agentScreenshot,
		view: () => ({ workspace: agentWorkspace(), layers: sceneVisibility.visibility }),
		openWorkspace: agentOpenWorkspace,
		setLayers: agentSetLayers,
		lookFrom: (direction, frame) => {
			if (frame && shownMode === 'manufacture') throw new AgentError('unavailable', manufactureShows);
			return view?.look(direction, frame && shownMode === 'assembly' ? assemblyView?.bounds(frame) : frame) ?? false;
		},
		shownSetup: () => cam?.shownSetup,
		showSetup: async (setup, operation) => {
			if (!await cam?.showSetup(setup, operation)) throw new AgentError('not_found', `Manufacture has no ${operation === undefined ? `setup ${setup}` : `operation ${operation}${setup === undefined ? '' : ` in setup ${setup}`}`}.`);
		},
		showProgram: async (setup, place, shows, program) => {
			if (!view || !cam) return false;
			const problem = await cam.showProgram(setup, place, shows, program);
			if (problem) throw new AgentError('unavailable', `The simulation does not show: ${problem}`);
			return true;
		},
		cam: () => documents.cam,
		changeCam: (next, label) => agentChange(() => documents.editCam(state => takeCam(state, next), label)),
		machines: loadMachines,
		...camWorkers,
		meshes: { operations: meshWorker, get: hash => documents.meshes.get(hash), set: (hash, data) => documents.meshes.set(hash, data) },
		unreadable: () => !sketchSession.isReady ? 'MirCAD is still loading.' : documents.isOpening ? 'A document is opening.' : undefined,
		document: agentDocument,
		part: agentPart,
		geometry: agentGeometry,
		measure: (...args) => modelWorker.measureAssembly(...args),
		blocked: agentBlock,
		tryBuild: agentBuild,
		placeSketch: (...args) => partBuilds.sketch(...args),
		projectFace: (...args) => partBuilds.projectFace(...args),
		pieces: (...args) => partBuilds.pieces(...args),
		tabSlotMade: (...args) => partBuilds.tabSlotMade(...args),
		buildSketch: input => sketchEditor.buildSketch(input),
		nest: input => agentNests.run(input),
		sizes: records => modelWorker.bodySizes(records),
		apply: change => agentChange(() => documents.applyProject(change)),
		changeDocument: async (change, label) => {
			const [version, active] = [history.currentVersion, documents.activePartId];
			let kept = true;
			const began = documents.changeDocument(state => {
				const next = change(state);
				kept = next.activePart === active;
				return next;
			}, label);
			if (!began) return false;
			await documents.whenOpened();
			await agentBuilt();
			return kept || history.currentVersion !== version || documents.activePartId !== active;
		},
		partBuild: ({ project, marker }) => partBuilds.build(project, marker),
		interference: (records, pairs, signal) => modelWorker.interference(records, pairs, { signal }),
		seams: (...args) => partBuilds.seams(...args),
		historyStep: direction => history.peek(direction),
		openFile: (file, { asking, signal, warned }) => agentRead(file, agentChange(() => documents.openFile(file, { asking, signal, warned, action: `the agent opens ${file.name}` }))),
		newDocument: ({ asking, signal }) => agentChange(async () => {
			if (!await documents.create({ asking, signal, action: 'the agent makes a new document' })) return false;
			// Made by hand, a document starts with the choice of a plane for its first sketch.
			closeModelTool();
			show('The agent made a new document.');
			return true;
		}),
		readBodies: file => agentRead(file, documents.readStepBodies(file)),
		readDocument: file => agentRead(file, documents.readFile(file)),
		insertTarget: () => documents.insertTarget(timeline.timelineMarkerAfterId),
		insert: (insertion, label) => {
			if (!documents.insertDocument(insertion, label)) return false;
			const { components } = insertion;
			show(`The agent inserted ${components.length === 1 ? 'a component' : `${components.length} components`}.`);
			return true;
		},
		settled: async () => await assembly?.settledAssembly() ?? { poses: new Map(documents.assembly?.occurrences.map(({ id, pose }) => [id, pose])), values: new Map() },
		saveCopy: async () => agentCopy(),
		exportBodies: (format, spec) => modelWorker.exportAssembly(format, spec),
		restore: direction => agentChange(() => {
			if (!canRestore(direction)) return false;
			restoreHistory(direction);
			return true;
		}),
	}),
	changed: () => agentPanel.refresh(),
	refused: message => show(message, true),
	storage: sessionStorage,
});
const agentPanel = new AgentPanel(agentConnection, showHeaderMenu, () => history.labels);
agentConnection.resume();
agentPanel.readLink();
window.addEventListener('hashchange', () => agentPanel.readLink());
window.addEventListener('focus', () => agentConnection.focus());

sketchEditor.load();

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
	navigator.serviceWorker.addEventListener('controllerchange', () => {
		if (!documents.isSaving && !sketchSession.hasCurves && sketchSession.phase === 'model' && !history.dirty) {
			sketchSession.reload();
		}
	});
	navigator.serviceWorker.register('./sw.js')
		.catch(error => console.warn('Offline cache could not be installed.', error));
}
