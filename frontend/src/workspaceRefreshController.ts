import { constructionModes } from './construction';
import { sketchAxis } from './project';
import { type ToolPreviewKind, type ViewportPickMode } from './viewport';
import { countProfiles } from './profileSelection';
import { isSheetTool } from './sheetToolController';
import type { ModelTool } from './toolAvailability';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyMaterials' | 'bom' | 'circularPatternToolController' | 'combine' | 'construction' | 'currentId' | 'currentSketch' | 'currentUnion' | 'documents'
	| 'pathPatternToolController' | 'threadToolController'
	| 'draftToolController' | 'edgeTools' | 'editingFeatureId' | 'flanges' | 'tabSlots' | 'crossSlots' | 'bends' | 'flatPatterns' | 'nests' | 'unfolds' | 'refolds' | 'extrusion' | 'featureValueControls' | 'holeToolController' | 'cellGridToolController' | 'embossToolController' | 'inspector' | 'interference' | 'surfaceAnalysis' | 'comparison'
	| 'lofting' | 'measurements' | 'mirrorToolController' | 'modelBuild' | 'modelTools' | 'moveToolController' | 'newSketch' | 'newSketchSettings' | 'patternToolController' | 'pickedFace'
	| 'primitives' | 'references' | 'profiles' | 'projectTree' | 'pullToolController' | 'removeToolController' | 'revolution'
	| 'sceneSelection' | 'selectedEdges' | 'selectedRegions' | 'selectedSketch' | 'selectedSketchLine'
	| 'scaleToolController' | 'alignToolController' | 'sections' | 'shellToolController' | 'sketchFeatureIndex' | 'sketchPlaneEdit' | 'sketchPlaneFrame' | 'sketchProjection'
	| 'sheetRules' | 'sheetTools' | 'boundaryFill' | 'trimTool' | 'sketchSession' | 'splitBodyToolController' | 'surfaceTools' | 'sweeping' | 'timeline' | 'timelineBar' | 'tool' | 'updateHistoryButtons' | 'updateSketchViewport' | 'updateUnionButton'
	| 'view' | 'visibility'
>;

export class WorkspaceRefreshController {
	previewHold = false;

	constructor(private readonly workspace: Workspace) {}

	private syncFeatureRollback(): void {
		if (this.workspace.documents.isOpening || !this.workspace.documents.project.features.length) return;
		const targetId = this.workspace.editingFeatureId();
		if (targetId === this.workspace.modelBuild.rolledBackFeatureId) return;
		this.workspace.modelBuild.track();
	}

	holdToolPreview(kind: ToolPreviewKind, options?: { hiddenTools?: readonly number[] }): void {
		this.previewHold = true;
		this.workspace.view?.holdToolPreview(kind, options);
	}

	clearPreviewHold(rerender = false): void {
		if (!this.previewHold) return;
		this.previewHold = false;
		this.workspace.view?.releaseHeldPreviews(rerender);
	}

	updateInspector(rebuildFeatures = true): void {
		if (this.workspace.tool !== 'select') this.workspace.timeline.stopPlayback();
		if (this.workspace.tool !== 'select' && this.previewHold) this.clearPreviewHold(false);
		if (this.workspace.construction.selectedConstructionId !== undefined && !this.workspace.construction.constructionEntry(this.workspace.construction.selectedConstructionId)) this.workspace.construction.selectedConstructionId = undefined;
		if (this.workspace.sections.selectedSectionId !== undefined && !this.workspace.sections.sectionEntry(this.workspace.sections.selectedSectionId)) this.workspace.sections.selectedSectionId = undefined;
		this.workspace.references.validate();
		const constructing = this.workspace.tool === 'construct';
		const sectioning = this.workspace.tool === 'section';
		const measuring = this.workspace.tool === 'measure' && this.workspace.sketchSession.phase === 'model';
		const interfering = this.workspace.tool === 'interference';
		const combining = this.workspace.tool === 'combine';
		const splitting = this.workspace.tool === 'splitBody';
		const mirroring = this.workspace.tool === 'mirror';
		const patterning = this.workspace.tool === 'pattern';
		const circularPatterning = this.workspace.tool === 'circularPattern';
		const pathPatterning = this.workspace.tool === 'pathPattern';
		const removing = this.workspace.tool === 'remove';
		const moving = this.workspace.tool === 'move';
		const scaling = this.workspace.tool === 'scale';
		const aligning = this.workspace.tool === 'align';
		const pickingSketchPlane = this.workspace.tool === 'sketch';
		if (!constructing) this.workspace.construction.constructionDraft = undefined;
		if (!sectioning && !this.workspace.sections.assemblyActive) this.workspace.sections.sectionDraft = undefined;
		if (this.workspace.tool !== 'primitive') this.workspace.primitives.primitiveDraft = undefined;
		this.workspace.combine.setActive(combining);
		if (this.workspace.tool !== 'select' && !constructing) this.workspace.construction.selectedConstructionId = undefined;
		if (this.workspace.tool !== 'select' && !sectioning) this.workspace.sections.selectedSectionId = undefined;
		if (!removing) this.workspace.removeToolController.removeEdit = undefined;
		if (!pickingSketchPlane) this.workspace.sketchPlaneEdit = undefined;

		const sketch = this.workspace.currentSketch();
		const { modelTools } = this.workspace;
		const contents = modelTools.contents();
		const blocked = (id: ModelTool) => modelTools.blocked(id, contents);
		const tool = (id: Exclude<Workspace['tool'], 'select'>, button: HTMLButtonElement, panel: HTMLElement) =>
			({ button, panel, active: this.workspace.tool === id, blocked: blocked(id) });
		const selectedConstruction = this.workspace.construction.constructionDraft;
		const constructionKind = selectedConstruction && constructionModes[selectedConstruction.mode].kind;
		const key = this.workspace.pickedFace();
		const index = this.workspace.sketchFeatureIndex(this.workspace.currentId);
		const owner = key ? this.workspace.documents.project.features.findIndex(feature => feature.id === key.feature) : -1;
		this.workspace.inspector.render({
			documentAvailable: modelTools.ready,
			canReattach: !this.workspace.documents.isOpening,
			reattachVisible: Boolean(key && sketch?.support && owner >= 0 && (index < 0 || owner < index)),
			sketchPlaneName: this.workspace.sketchPlaneEdit?.name,
			profiles: countProfiles(this.workspace.profiles.profileSelection),
			showUnion: this.workspace.tool === 'select' && Boolean(this.workspace.currentUnion),
			tools: [
				{ button: this.workspace.newSketch, panel: this.workspace.newSketchSettings, active: pickingSketchPlane && !this.workspace.sketchPlaneEdit,
					blocked: blocked('sketch'), showPanel: pickingSketchPlane && !this.workspace.documents.isOpening },
				// Base Flange is Extrude for a sheet, with a button of its own.
				{ ...tool('extrude', this.workspace.extrusion.extrudeTool, this.workspace.extrusion.extrusionSettings),
					active: this.workspace.tool === 'extrude' && !this.workspace.extrusion.baseFlange, showPanel: this.workspace.tool === 'extrude' },
				// The rule opens from its row in the browser.
				{ panel: this.workspace.sheetRules.form, active: this.workspace.tool === 'sheetRule' },
				tool('revolve', this.workspace.revolution.revolveTool, this.workspace.revolution.revolutionSettings),
				tool('loft', this.workspace.lofting.loftTool, this.workspace.lofting.loftSettings),
				tool('sweep', this.workspace.sweeping.sweepTool, this.workspace.sweeping.sweepSettings),
				...Object.values(this.workspace.surfaceTools.panels).map(panel => tool(panel.tool, panel.toolButton, panel.form)),
				...Object.values(this.workspace.sheetTools.panels).map(panel => tool(panel.tool, panel.toolButton, panel.form)),
				tool('boundaryFill', this.workspace.boundaryFill.toolButton, this.workspace.boundaryFill.form),
				tool('trim', this.workspace.trimTool.toolButton, this.workspace.trimTool.form),
				tool('mirror', this.workspace.mirrorToolController.mirrorTool, this.workspace.mirrorToolController.mirrorSettings),
				tool('pattern', this.workspace.patternToolController.patternTool, this.workspace.patternToolController.patternSettings),
				tool('circularPattern', this.workspace.circularPatternToolController.circularPatternTool, this.workspace.circularPatternToolController.circularPatternSettings),
				tool('pathPattern', this.workspace.pathPatternToolController.pathPatternTool, this.workspace.pathPatternToolController.pathPatternSettings),
				// Hem is Flange with less to choose, and has a button of its own.
				{ ...tool('flange', this.workspace.flanges.toolButton, this.workspace.flanges.form), showPanel: this.workspace.tool === 'flange' || this.workspace.tool === 'hem' },
				tool('tabSlot', this.workspace.tabSlots.toolButton, this.workspace.tabSlots.form),
				tool('crossSlot', this.workspace.crossSlots.toolButton, this.workspace.crossSlots.form),
				tool('bend', this.workspace.bends.toolButton, this.workspace.bends.form),
				tool('unfold', this.workspace.unfolds.toolButton, this.workspace.unfolds.form),
				tool('refold', this.workspace.refolds.toolButton, this.workspace.refolds.form),
				tool('flatPattern', this.workspace.flatPatterns.toolButton, this.workspace.flatPatterns.form),
				tool('nest', this.workspace.nests.toolButton, this.workspace.nests.form),
				tool('fillet', this.workspace.edgeTools.filletTool, this.workspace.edgeTools.filletSettings),
				tool('chamfer', this.workspace.edgeTools.chamferTool, this.workspace.edgeTools.chamferSettings),
				tool('pull', this.workspace.pullToolController.pullTool, this.workspace.pullToolController.pullSettings),
				tool('shell', this.workspace.shellToolController.shellTool, this.workspace.shellToolController.shellSettings),
				tool('draft', this.workspace.draftToolController.draftTool, this.workspace.draftToolController.draftSettings),
				tool('move', this.workspace.moveToolController.moveTool, this.workspace.moveToolController.moveSettings),
				tool('scale', this.workspace.scaleToolController.scaleTool, this.workspace.scaleToolController.scaleSettings),
				tool('align', this.workspace.alignToolController.alignTool, this.workspace.alignToolController.alignSettings),
				tool('remove', this.workspace.removeToolController.removeTool, this.workspace.removeToolController.removeSettings),
				tool('combine', this.workspace.combine.control, this.workspace.combine.settings),
				tool('splitBody', this.workspace.splitBodyToolController.splitBodyTool, this.workspace.splitBodyToolController.splitBodySettings),
				tool('hole', this.workspace.holeToolController.toolButton, this.workspace.holeToolController.form),
				tool('cellGrid', this.workspace.cellGridToolController.toolButton, this.workspace.cellGridToolController.form),
				tool('emboss', this.workspace.embossToolController.toolButton, this.workspace.embossToolController.form),
				tool('thread', this.workspace.threadToolController.toolButton, this.workspace.threadToolController.form),
				{ ...tool('section', this.workspace.sections.sectionTool, this.workspace.sections.sectionSettings),
					showPanel: sectioning || this.workspace.sections.assemblyActive },
				{ ...tool('measure', this.workspace.measurements.toolButton, this.workspace.measurements.panel),
					active: measuring, showPanel: measuring && !this.workspace.documents.isOpening },
				{ ...tool('interference', this.workspace.interference.toolButton, this.workspace.interference.panel),
					showPanel: interfering && !this.workspace.documents.isOpening },
				{ ...tool('analysis', this.workspace.surfaceAnalysis.toolButton, this.workspace.surfaceAnalysis.panel),
					showPanel: this.workspace.tool === 'analysis' && !this.workspace.documents.isOpening },
				{ ...tool('compare', this.workspace.comparison.toolButton, this.workspace.comparison.panel),
					showPanel: this.workspace.tool === 'compare' && !this.workspace.documents.isOpening },
			],
			shortcuts: [
				{ button: this.workspace.flanges.hemTool, active: this.workspace.tool === 'hem', blocked: blocked('hem') },
				{ button: this.workspace.extrusion.baseFlangeTool, active: this.workspace.tool === 'extrude' && this.workspace.extrusion.baseFlange, blocked: blocked('baseFlange') },
				...this.workspace.primitives.primitiveTools.map(({ control, tool, isActive }) => ({ button: control, active: isActive(), blocked: blocked(tool) })),
				...this.workspace.construction.constructionToolButtons.map((button, index) => ({
					button, active: constructing && constructionKind === this.workspace.construction.constructionTools[index], blocked: blocked('construct'),
				})),
			],
		});
		this.workspace.primitives.primitiveSettings.hidden = !this.workspace.primitives.primitiveDraft || this.workspace.documents.isOpening;
		this.workspace.construction.constructionSettings.hidden = !constructing || this.workspace.documents.isOpening;
		this.workspace.updateUnionButton();
		this.workspace.extrusion.syncExtrudeOperation();
		this.workspace.extrusion.updateExtrudeButton();
		this.workspace.updateHistoryButtons();
		const pickMode = this.viewportPickMode();
		this.workspace.view?.setPathSplines(this.workspace.lofting.pickingRail || this.workspace.sweeping.pickingPath || this.workspace.surfaceTools.pickingPath);
		const sketchId = this.workspace.selectedSketch();
		if (sketchId === undefined) {
			this.workspace.selectedRegions = undefined;
			this.workspace.selectedSketchLine = undefined;
		} else if (this.workspace.selectedSketchLine !== undefined) {
			if (!sketch || !this.workspace.visibility.sketches.group || this.workspace.visibility.sketches.hidden.has(sketchId)
				|| !sketchAxis(this.workspace.sketchSession.states.get(sketchId), this.workspace.selectedSketchLine, this.workspace.sketchProjection(sketch))) this.workspace.selectedSketchLine = undefined;
		} else if (typeof this.workspace.selectedRegions === 'number') {
			const state = this.workspace.sketchSession.states.get(sketchId);
			if (!this.workspace.visibility.sketches.group || this.workspace.visibility.sketches.hidden.has(sketchId) || state?.projectionError
				|| !state?.regions[this.workspace.selectedRegions] || !sketch || !this.workspace.sketchPlaneFrame(sketch)) this.workspace.selectedRegions = undefined;
		}
		this.workspace.view?.setEdgeSelection(
			this.workspace.tool === 'fillet' ? this.workspace.edgeTools.filletEdges
				: this.workspace.tool === 'flange' || this.workspace.tool === 'hem' ? this.workspace.flanges.edges
				: this.workspace.tool === 'tabSlot' ? this.workspace.tabSlots.edges
				: this.workspace.tool === 'chamfer' ? this.workspace.edgeTools.chamferEdges
				: this.workspace.tool === 'pattern' ? this.workspace.patternToolController.selectedAxisEdges()
				: this.workspace.tool === 'circularPattern' ? this.workspace.circularPatternToolController.selectedAxisEdges()
				: isSheetTool(this.workspace.tool) ? this.workspace.sheetTools.selectedEdges()
				: this.workspace.selectedEdges,
		);
		const sheetPicks = this.workspace.tool === 'trim' ? this.workspace.trimTool.selection()
			: this.workspace.tool === 'boundaryFill' ? this.workspace.boundaryFill.selection() : this.workspace.sheetTools.selection();
		const picks = sheetPicks.length ? sheetPicks : this.workspace.removeToolController.removeEdit ? this.workspace.removeToolController.syncRemove(this.workspace.removeToolController.removeEdit) : combining && this.workspace.combine.selection?.target !== undefined
			? [{ body: this.workspace.combine.selection.target }]
			: mirroring && this.workspace.mirrorToolController.mirrorEdit?.object === 'bodies'
				? this.workspace.mirrorToolController.mirrorEdit.bodies.map(body => ({ body }))
				: splitting && this.workspace.splitBodyToolController.splitEdit
					? this.workspace.splitBodyToolController.selection()
				: patterning && this.workspace.patternToolController.patternEdit?.object === 'bodies'
					? this.workspace.patternToolController.patternEdit.bodies.map(body => ({ body }))
					: circularPatterning && this.workspace.circularPatternToolController.circularEdit?.object === 'bodies'
						? this.workspace.circularPatternToolController.circularEdit.bodies.map(body => ({ body }))
						: pathPatterning && this.workspace.pathPatternToolController.pathEdit?.object === 'bodies'
							? this.workspace.pathPatternToolController.pathEdit.bodies.map(body => ({ body }))
						: moving && this.workspace.moveToolController.moveEdit?.object === 'bodies'
						? this.workspace.moveToolController.moveEdit.bodies.map(body => ({ body }))
						: scaling && this.workspace.scaleToolController.scaleEdit
							? this.workspace.scaleToolController.scaleEdit.bodies.map(body => ({ body }))
						: aligning && this.workspace.alignToolController.alignEdit
							? this.workspace.alignToolController.alignEdit.bodies.map(body => ({ body }))
						: this.workspace.tool === 'crossSlot' ? this.workspace.crossSlots.bodies.map(body => ({ body }))
						: this.workspace.sceneSelection;
		this.workspace.view?.setSelection(picks, sketchId, pickMode, pickMode === 'select' ? this.workspace.selectedRegions : undefined,
			pickMode === 'select' ? this.workspace.selectedSketchLine : undefined);
		this.workspace.combine.sync();
		this.workspace.updateSketchViewport();
		this.workspace.extrusion.syncExtrudeGizmo();
		this.workspace.revolution.syncRevolve();
		this.workspace.lofting.syncLoft();
		this.workspace.sweeping.syncSweep();
		this.workspace.primitives.syncPrimitive();
		this.workspace.surfaceTools.sync();
		this.workspace.sheetRules.sync();
		this.workspace.sheetTools.sync();
		this.workspace.trimTool.sync();
		this.workspace.boundaryFill.sync();
		this.workspace.edgeTools.syncFillet();
		this.workspace.edgeTools.syncChamfer();
		this.workspace.flanges.sync();
		this.workspace.tabSlots.sync();
		this.workspace.crossSlots.sync();
		this.workspace.bends.sync();
		this.workspace.flatPatterns.sync();
		this.workspace.nests.sync();
		this.workspace.unfolds.sync();
		this.workspace.refolds.sync();
		this.workspace.pullToolController.syncPull();
		this.workspace.shellToolController.syncShell();
		this.workspace.draftToolController.syncDraft();
		this.workspace.mirrorToolController.syncMirror();
		this.workspace.splitBodyToolController.syncSplitBody();
		this.workspace.holeToolController.sync();
		this.workspace.cellGridToolController.sync();
		this.workspace.embossToolController.sync();
		this.workspace.threadToolController.sync();
		this.workspace.patternToolController.syncPattern();
		this.workspace.circularPatternToolController.syncCircularPattern();
		this.workspace.pathPatternToolController.syncPathPattern();
		this.workspace.moveToolController.syncMove();
		this.workspace.scaleToolController.syncScale();
		this.workspace.alignToolController.syncAlign();
		this.workspace.featureValueControls.refresh();
		this.workspace.bodyMaterials.syncBodyMaterialPanel();
		this.workspace.construction.refreshConstruction();
		this.workspace.sections.syncForm();
		this.workspace.sections.refreshSections();
		this.workspace.references.refresh();
		this.workspace.measurements.refresh();
		this.workspace.interference.refresh();
		this.workspace.surfaceAnalysis.refresh();
		this.workspace.comparison.refresh();
		this.workspace.bom.refresh();
		this.workspace.projectTree.updateTree(rebuildFeatures);
		this.workspace.timelineBar.update(rebuildFeatures);
		this.syncFeatureRollback();
	}

	private viewportPickMode(): ViewportPickMode {
		if (this.workspace.documents.isOpening) return 'none';
		const primitive = this.workspace.primitives.primitiveDraft;
		if (primitive) {
			if (primitive.kind === 'pipe') return 'sweepPath';
			return primitive.pickingProfile ? 'sketch' : 'construction';
		}
		switch (this.workspace.tool) {
			case 'primitive': return 'select';
			case 'construct': return 'construction';
			case 'section': return this.workspace.sections.sectionDraft?.pickingPlane ? 'sectionPlane' : 'section';
			case 'measure': return 'measure';
			case 'interference':
			case 'analysis':
			case 'compare': return 'patternBody';
			case 'fillet':
			case 'chamfer':
			case 'flange':
			case 'hem': return 'edge';
			case 'tabSlot': return this.workspace.tabSlots.pickingWall ? 'tabWall' : 'edge';
			case 'crossSlot': return 'crossSheets';
			case 'bend': return 'sweepPath';
			case 'revolve': return this.workspace.revolution.pickingAxis ? 'axis' : 'revolve';
			case 'refold': return 'refold';
			case 'nest':
			case 'sheetRule': return 'none';
			case 'contourFlange':
			case 'surfaceExtrude':
			case 'surfaceRevolve':
			case 'surfaceLoft':
			case 'surfaceSweep':
			case 'ruled':
			case 'patch': return this.workspace.surfaceTools.pickingAxis ? 'axis' : 'sweepPath';
			case 'loft': return this.workspace.lofting.pickingRail ? 'sweepPath' : 'loft';
			case 'sweep': return this.workspace.sweeping.pickingSweepPath ? 'sweepPath' : 'sweep';
			case 'draft': return this.workspace.draftToolController.draftEdit?.pickingPlane ? 'draftPlane' : 'draft';
			case 'mirror': {
				const edit = this.workspace.mirrorToolController.mirrorEdit;
				if (edit?.pickingPlane) return 'mirrorPlane';
				return edit?.object === 'faces' || edit?.object === 'features' ? 'mirrorFace'
					: edit?.object === 'construction' ? 'mirrorConstruction' : 'mirror';
			}
			case 'trim': return this.workspace.trimTool.pickMode;
			case 'boundaryFill': return this.workspace.boundaryFill.pickMode;
			case 'splitBody': return this.workspace.splitBodyToolController.splitEdit?.picking === 'tool' ? 'splitTool' : 'splitBody';
			case 'hole': return this.workspace.holeToolController.pickMode();
			case 'thread': return 'thread';
			case 'pattern': {
				const edit = this.workspace.patternToolController.patternEdit;
				if (!edit) return 'select';
				if (edit.pickSlot === 'axes') return 'patternAxis';
				return edit.object === 'faces' || edit.object === 'features' ? 'patternFace' : edit.object === 'construction' ? 'patternConstruction' : 'patternBody';
			}
			case 'circularPattern': {
				const edit = this.workspace.circularPatternToolController.circularEdit;
				if (!edit) return 'select';
				if (edit.pickSlot === 'axis') return 'circularAxis';
				return edit.object === 'faces' || edit.object === 'features' ? 'patternFace' : edit.object === 'construction' ? 'patternConstruction' : 'patternBody';
			}
			case 'pathPattern': {
				const edit = this.workspace.pathPatternToolController.pathEdit;
				if (!edit) return 'select';
				if (edit.pickSlot === 'path') return 'patternPath';
				return edit.object === 'faces' || edit.object === 'features' ? 'patternFace' : edit.object === 'construction' ? 'patternConstruction' : 'patternBody';
			}
			case 'move': {
				const edit = this.workspace.moveToolController.moveEdit;
				if (edit && edit.pickSlot !== 'selection') return 'movePoint';
				return edit?.object === 'faces' ? 'moveFace' : 'moveBody';
			}
			case 'cellGrid': return this.workspace.cellGridToolController.pickingAnchor ? 'cellGridPoint' : 'cellGrid';
			case 'align': {
				const slot = this.workspace.alignToolController.alignEdit?.pickSlot;
				return slot === 'from' || slot === 'to' ? 'alignSnap' : slot === 'bodies' ? 'alignBody' : 'align';
			}
			case 'scale': {
				const edit = this.workspace.scaleToolController.scaleEdit;
				if (edit?.pickSlot === 'point') return 'scalePoint';
				return 'scaleBody';
			}
			default: return isSheetTool(this.workspace.tool) ? this.workspace.sheetTools.pickMode(this.workspace.tool) : this.workspace.tool;
		}
	}
}
