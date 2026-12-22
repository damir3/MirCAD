import { constructionModes } from './construction';
import { sketchAxis } from './project';
import { type ToolPreviewKind, type ViewportPickMode } from './viewport';
import { countProfiles } from './profileSelection';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyMaterials' | 'bom' | 'circularPatternToolController' | 'combine' | 'construction' | 'currentId' | 'currentSketch' | 'currentUnion' | 'documents'
	| 'pathPatternToolController' | 'threadToolController'
	| 'draftToolController' | 'edgeTools' | 'editingFeatureId' | 'extrusion' | 'featureValueControls' | 'holeToolController' | 'cellGridToolController' | 'embossToolController' | 'inspector' | 'interference'
	| 'lofting' | 'measurements' | 'mirrorToolController' | 'modelBuild' | 'moveToolController' | 'newSketch' | 'newSketchSettings' | 'patternToolController' | 'pickedFace'
	| 'primitives' | 'profiles' | 'projectTree' | 'pullToolController' | 'removeToolController' | 'revolution'
	| 'sceneSelection' | 'selectedEdges' | 'selectedRegions' | 'selectedSketch' | 'selectedSketchLine'
	| 'scaleToolController' | 'alignToolController' | 'sections' | 'shellToolController' | 'sketchFeatureIndex' | 'sketchPlaneEdit' | 'sketchPlaneFrame' | 'sketchProjection'
	| 'sketchSession' | 'splitBodyToolController' | 'sweeping' | 'timeline' | 'timelineBar' | 'tool' | 'updateHistoryButtons' | 'updateSketchViewport' | 'updateUnionButton'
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
		const constructing = this.workspace.tool === 'construct';
		const sectioning = this.workspace.tool === 'section';
		const measuring = this.workspace.tool === 'measure' && this.workspace.sketchSession.phase === 'model';
		const interfering = this.workspace.tool === 'interference';
		const combining = this.workspace.tool === 'combine';
		const splitting = this.workspace.tool === 'splitBody';
		const drilling = this.workspace.tool === 'hole';
		const gridding = this.workspace.tool === 'cellGrid';
		const embossing = this.workspace.tool === 'emboss';
		const threading = this.workspace.tool === 'thread';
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
		const available = this.workspace.sketchSession.isReady && !this.workspace.documents.isOpening;
		const selectedConstruction = this.workspace.construction.constructionDraft;
		const constructionKind = selectedConstruction && constructionModes[selectedConstruction.mode].kind;
		const key = this.workspace.pickedFace();
		const index = this.workspace.sketchFeatureIndex(this.workspace.currentId);
		const owner = key ? this.workspace.documents.project.features.findIndex(feature => feature.id === key.feature) : -1;
		this.workspace.inspector.render({
			documentAvailable: available,
			canReattach: !this.workspace.documents.isOpening,
			reattachVisible: Boolean(key && sketch?.support && owner >= 0 && (index < 0 || owner < index)),
			sketchPlaneName: this.workspace.sketchPlaneEdit?.name,
			profiles: countProfiles(this.workspace.profiles.profileSelection),
			showUnion: this.workspace.tool === 'select' && Boolean(this.workspace.currentUnion),
			showConstructionActions: !constructing && this.workspace.construction.selectedConstructionId !== undefined && !this.workspace.documents.isOpening,
			tools: [
				{ button: this.workspace.newSketch, panel: this.workspace.newSketchSettings, active: pickingSketchPlane && !this.workspace.sketchPlaneEdit,
					available, showPanel: pickingSketchPlane && !this.workspace.documents.isOpening },
				{ button: this.workspace.extrusion.extrudeTool, panel: this.workspace.extrusion.extrusionSettings, active: this.workspace.tool === 'extrude', available },
				{ button: this.workspace.revolution.revolveTool, panel: this.workspace.revolution.revolutionSettings, active: this.workspace.tool === 'revolve', available },
				{ button: this.workspace.lofting.loftTool, panel: this.workspace.lofting.loftSettings, active: this.workspace.tool === 'loft', available },
				{ button: this.workspace.sweeping.sweepTool, panel: this.workspace.sweeping.sweepSettings, active: this.workspace.tool === 'sweep', available },
				{ button: this.workspace.mirrorToolController.mirrorTool, panel: this.workspace.mirrorToolController.mirrorSettings, active: mirroring,
					available: available && (mirroring || this.workspace.documents.project.construction.length > 0 || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.patternToolController.patternTool, panel: this.workspace.patternToolController.patternSettings, active: patterning,
					available: available && (patterning || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) || this.workspace.documents.project.construction.length > 0) },
				{ button: this.workspace.circularPatternToolController.circularPatternTool, panel: this.workspace.circularPatternToolController.circularPatternSettings, active: circularPatterning,
					available: available && (circularPatterning || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) || this.workspace.documents.project.construction.length > 0) },
				{ button: this.workspace.pathPatternToolController.pathPatternTool, panel: this.workspace.pathPatternToolController.pathPatternSettings, active: pathPatterning,
					available: available && (pathPatterning || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) || this.workspace.documents.project.construction.length > 0) },
				{ button: this.workspace.edgeTools.filletTool, panel: this.workspace.edgeTools.filletSettings, active: this.workspace.tool === 'fillet', available },
				{ button: this.workspace.edgeTools.chamferTool, panel: this.workspace.edgeTools.chamferSettings, active: this.workspace.tool === 'chamfer', available },
				{ button: this.workspace.pullToolController.pullTool, panel: this.workspace.pullToolController.pullSettings, active: this.workspace.tool === 'pull', available },
				{ button: this.workspace.shellToolController.shellTool, panel: this.workspace.shellToolController.shellSettings, active: this.workspace.tool === 'shell', available },
				{ button: this.workspace.draftToolController.draftTool, panel: this.workspace.draftToolController.draftSettings, active: this.workspace.tool === 'draft', available },
				{ button: this.workspace.moveToolController.moveTool, panel: this.workspace.moveToolController.moveSettings, active: moving, available },
				{ button: this.workspace.scaleToolController.scaleTool, panel: this.workspace.scaleToolController.scaleSettings, active: scaling,
					available: available && (scaling || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.alignToolController.alignTool, panel: this.workspace.alignToolController.alignSettings, active: aligning,
					available: available && (aligning || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.removeToolController.removeTool, panel: this.workspace.removeToolController.removeSettings, active: removing,
					available: available && (removing || this.workspace.modelBuild.bodies.length > 0) },
				{ button: this.workspace.combine.control, panel: this.workspace.combine.settings, active: combining,
					available: available && (combining || (this.workspace.modelBuild.bodies.length >= 2 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.splitBodyToolController.splitBodyTool, panel: this.workspace.splitBodyToolController.splitBodySettings, active: splitting,
					available: available && (splitting || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.holeToolController.toolButton, panel: this.workspace.holeToolController.form, active: drilling,
					available: available && (drilling || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.cellGridToolController.toolButton, panel: this.workspace.cellGridToolController.form, active: gridding,
					available: available && (gridding || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.embossToolController.toolButton, panel: this.workspace.embossToolController.form, active: embossing,
					available: available && (embossing || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.threadToolController.toolButton, panel: this.workspace.threadToolController.form, active: threading,
					available: available && (threading || (this.workspace.modelBuild.bodies.length > 0 && this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision)) },
				{ button: this.workspace.sections.sectionTool, panel: this.workspace.sections.sectionSettings, active: sectioning,
					showPanel: sectioning || this.workspace.sections.assemblyActive,
					available: available && Boolean(this.workspace.view) },
				{ button: this.workspace.measurements.toolButton, panel: this.workspace.measurements.panel, active: measuring,
					available: available && Boolean(this.workspace.view) && this.workspace.sketchSession.phase === 'model',
					showPanel: measuring && !this.workspace.documents.isOpening },
				{ button: this.workspace.interference.toolButton, panel: this.workspace.interference.panel, active: interfering,
					available: available && Boolean(this.workspace.view) && (interfering || this.workspace.interference.available),
					showPanel: interfering && !this.workspace.documents.isOpening },
			],
			shortcuts: [
				...this.workspace.primitives.primitiveTools.map(({ control, isActive }) => ({
					button: control, active: isActive(), available: available && Boolean(this.workspace.view),
				})),
				...this.workspace.construction.constructionToolButtons.map((button, index) => ({
					button, active: constructing && constructionKind === this.workspace.construction.constructionTools[index], available: available && Boolean(this.workspace.view),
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
				: this.workspace.tool === 'chamfer' ? this.workspace.edgeTools.chamferEdges
				: this.workspace.tool === 'pattern' ? this.workspace.patternToolController.selectedAxisEdges()
				: this.workspace.tool === 'circularPattern' ? this.workspace.circularPatternToolController.selectedAxisEdges()
				: this.workspace.selectedEdges,
		);
		const picks = this.workspace.removeToolController.removeEdit ? this.workspace.removeToolController.syncRemove(this.workspace.removeToolController.removeEdit) : combining && this.workspace.combine.selection?.target !== undefined
			? [{ body: this.workspace.combine.selection.target }]
			: mirroring && this.workspace.mirrorToolController.mirrorEdit?.object === 'bodies'
				? this.workspace.mirrorToolController.mirrorEdit.bodies.map(body => ({ body }))
				: splitting && this.workspace.splitBodyToolController.splitEdit
					? this.workspace.splitBodyToolController.splitEdit.bodies.map(body => ({ body }))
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
		this.workspace.edgeTools.syncFillet();
		this.workspace.edgeTools.syncChamfer();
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
		this.workspace.measurements.refresh();
		this.workspace.interference.refresh();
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
			case 'interference': return 'patternBody';
			case 'fillet':
			case 'chamfer': return 'edge';
			case 'revolve': return this.workspace.revolution.pickingAxis ? 'axis' : 'revolve';
			case 'sweep': return this.workspace.sweeping.pickingSweepPath ? 'sweepPath' : 'sweep';
			case 'draft': return this.workspace.draftToolController.draftEdit?.pickingPlane ? 'draftPlane' : 'draft';
			case 'mirror': {
				const edit = this.workspace.mirrorToolController.mirrorEdit;
				if (edit?.pickingPlane) return 'mirrorPlane';
				return edit?.object === 'faces' || edit?.object === 'features' ? 'mirrorFace'
					: edit?.object === 'construction' ? 'mirrorConstruction' : 'mirror';
			}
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
			default: return this.workspace.tool;
		}
	}
}
