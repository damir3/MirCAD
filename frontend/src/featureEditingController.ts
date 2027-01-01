import { needsTarget, setBlocked, waitFor } from './blocked';
import { featureToolsets, isCurveFeature, isSheetFeature, solidIdsBefore } from './project';
import type { Feature } from './project';
import { button, select, element } from './dom';
import { isSheetTool } from './sheetToolController';
import { isSurfaceTool } from './surfaceToolController';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyOptions' | 'checkpoint' | 'circularPatternToolController' | 'combine' | 'currentId' | 'currentUnion' | 'documents' | 'draftToolController'
	| 'pathPatternToolController' | 'threadToolController'
	| 'edgeTools' | 'flanges' | 'tabSlots' | 'crossSlots' | 'bends' | 'flatPatterns' | 'unfolds' | 'refolds' | 'extrusion' | 'featureIndexById' | 'history' | 'holeToolController' | 'cellGridToolController' | 'embossToolController' | 'lofting' | 'mirrorToolController' | 'modelBuild' | 'moveToolController' | 'patternToolController'
	| 'primaryScenePick' | 'primitives' | 'profiles' | 'pullToolController' | 'removeToolController' | 'revolution'
	| 'sceneSelection' | 'selectedEdges' | 'selectedFeatureId' | 'scaleToolController' | 'alignToolController' | 'shellToolController' | 'show' | 'showToolset' | 'sketchFeatureIndex'
	| 'sheetTools' | 'boundaryFill' | 'trimTool' | 'sketchPlaneEdit' | 'sketchSession' | 'splitBodyToolController' | 'surfaceTools' | 'sweeping' | 'timeline' | 'tool' | 'updateInspector'
>;

export class FeatureEditingController {
	readonly unionSettings = element<HTMLFormElement>('union-settings');
	private readonly unionTarget = select('union-target');
	private readonly unionSource = select('union-source');
	private readonly unionButton = button('union');

	constructor(private readonly workspace: Workspace) {
		this.unionTarget.onchange = () => {
			const selected = this.unionSource.value ? Number(this.unionSource.value) : undefined;
			this.workspace.bodyOptions(this.unionSource, this.unionBodies().filter(id => String(id) !== this.unionTarget.value), selected, 'Choose a body to merge');
			this.updateUnionButton();
		};
		this.unionSource.onchange = this.updateUnionButton.bind(this);
		button('cancel-union').onclick = () => {
			const existing = this.workspace.currentUnion;
			if (existing) this.closeUnionEditor(existing.id);
		};
		this.unionSettings.onsubmit = event => {
			event.preventDefault();
			const existing = this.workspace.currentUnion;
			if (!existing || this.unionButton.disabled) return;
			const target = Number(this.unionTarget.value), source = Number(this.unionSource.value);
			const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
			const changed = existing.target !== target || existing.source !== source;
			if (changed) {
				const before = this.workspace.checkpoint();
				Object.assign(existing, { target, source });
				this.workspace.history.record(before);
			}
			this.closeUnionEditor(existing.id);
			if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild();
		};
	}

	private closeUnionEditor(id: number): void {
		this.workspace.currentUnion = undefined;
		this.workspace.selectedFeatureId = id;
		this.workspace.currentId = undefined;
		this.workspace.sceneSelection = [];
		this.updateUnion();
		this.workspace.updateInspector();
	}

	editingFeatureId(): number | undefined {
		if (this.workspace.tool === 'sketch' && this.workspace.sketchPlaneEdit) return this.workspace.documents.project.features[this.workspace.sketchFeatureIndex(this.workspace.sketchPlaneEdit.id)]?.id;
		if (this.workspace.tool === 'extrude') return this.workspace.extrusion.extrudeFeatureId;
		if (this.workspace.tool === 'revolve') return this.workspace.revolution.revolveFeatureId;
		if (this.workspace.tool === 'loft') return this.workspace.lofting.loftFeatureId;
		if (this.workspace.tool === 'sweep') return this.workspace.sweeping.sweepFeatureId;
		if (isSurfaceTool(this.workspace.tool)) return this.workspace.surfaceTools.feature?.id;
		if (this.workspace.tool === 'trim') return this.workspace.trimTool.feature?.id;
		if (this.workspace.tool === 'boundaryFill') return this.workspace.boundaryFill.feature?.id;
		if (isSheetTool(this.workspace.tool)) return this.workspace.sheetTools.feature?.id;
		if (this.workspace.tool === 'primitive') return this.workspace.primitives.primitiveDraft?.feature?.id;
		if (this.workspace.tool === 'bend') return this.workspace.bends.feature?.id;
		if (this.workspace.tool === 'flange' || this.workspace.tool === 'hem') return this.workspace.flanges.feature?.id;
		if (this.workspace.tool === 'tabSlot') return this.workspace.tabSlots.feature?.id;
		if (this.workspace.tool === 'crossSlot') return this.workspace.crossSlots.feature?.id;
		if (this.workspace.tool === 'flatPattern') return this.workspace.flatPatterns.feature?.id;
		if (this.workspace.tool === 'unfold') return this.workspace.unfolds.feature?.id;
		if (this.workspace.tool === 'refold') return this.workspace.refolds.feature?.id;
		if (this.workspace.tool === 'fillet') return this.workspace.edgeTools.filletFeature?.id;
		if (this.workspace.tool === 'chamfer') return this.workspace.edgeTools.chamferFeature?.id;
		if (this.workspace.tool === 'pull') return this.workspace.pullToolController.pullFeature?.id;
		if (this.workspace.tool === 'shell') return this.workspace.shellToolController.shellFeature?.id;
		if (this.workspace.tool === 'hole') return this.workspace.holeToolController.edit?.feature?.id;
		if (this.workspace.tool === 'cellGrid') return this.workspace.cellGridToolController.feature?.id;
		if (this.workspace.tool === 'emboss') return this.workspace.embossToolController.feature?.id;
		if (this.workspace.tool === 'thread') return this.workspace.threadToolController.edit?.feature?.id;
		if (this.workspace.tool === 'draft') return this.workspace.draftToolController.draftEdit?.feature?.id;
		if (this.workspace.tool === 'mirror') return this.workspace.mirrorToolController.mirrorEdit?.feature?.id;
		if (this.workspace.tool === 'pattern') return this.workspace.patternToolController.patternEdit?.feature?.id;
		if (this.workspace.tool === 'circularPattern') return this.workspace.circularPatternToolController.circularEdit?.feature?.id;
		if (this.workspace.tool === 'pathPattern') return this.workspace.pathPatternToolController.pathEdit?.feature?.id;
		if (this.workspace.tool === 'move') return this.workspace.moveToolController.moveEdit?.feature?.id;
		if (this.workspace.tool === 'scale') return this.workspace.scaleToolController.scaleEdit?.feature?.id;
		if (this.workspace.tool === 'align') return this.workspace.alignToolController.alignEdit?.feature?.id;
		if (this.workspace.tool === 'remove') return this.workspace.removeToolController.removeEdit?.feature?.id;
		if (this.workspace.tool === 'combine') return this.workspace.combine.selection?.feature?.id;
		if (this.workspace.tool === 'splitBody') return this.workspace.splitBodyToolController.splitEdit?.feature?.id;
		return this.workspace.currentUnion?.id;
	}

	editingFeatureIndex(): number {
		return this.workspace.featureIndexById(this.editingFeatureId());
	}

	private featureEditing(feature: Feature): boolean {
		if (feature.kind === 'primitive' || feature.kind === 'pipe') return this.workspace.tool === 'primitive' && this.workspace.primitives.primitiveDraft?.feature?.id === feature.id;
		if (feature.kind === 'extrusion') return this.workspace.tool === 'extrude' && this.workspace.extrusion.extrudeFeatureId === feature.id;
		if (feature.kind === 'revolution') return this.workspace.tool === 'revolve' && this.workspace.revolution.revolveFeatureId === feature.id;
		if (feature.kind === 'loft') return this.workspace.tool === 'loft' && this.workspace.lofting.loftFeatureId === feature.id;
		if (isCurveFeature(feature)) return this.workspace.surfaceTools.feature === feature;
		if (feature.kind === 'trim') return this.workspace.trimTool.feature === feature;
		if (feature.kind === 'boundary_fill') return this.workspace.boundaryFill.feature === feature;
		if (isSheetFeature(feature)) return this.workspace.sheetTools.feature === feature;
		if (feature.kind === 'sweep') return this.workspace.tool === 'sweep' && this.workspace.sweeping.sweepFeatureId === feature.id;
		if (feature.kind === 'bend') return this.workspace.tool === 'bend' && this.workspace.bends.feature === feature;
		if (feature.kind === 'flange' || feature.kind === 'hem') return this.workspace.tool === feature.kind && this.workspace.flanges.feature === feature;
		if (feature.kind === 'tab_slot') return this.workspace.tool === 'tabSlot' && this.workspace.tabSlots.feature === feature;
		if (feature.kind === 'cross_slot') return this.workspace.tool === 'crossSlot' && this.workspace.crossSlots.feature === feature;
		if (feature.kind === 'flat_pattern') return this.workspace.tool === 'flatPattern' && this.workspace.flatPatterns.feature === feature;
		if (feature.kind === 'unfold') return this.workspace.tool === 'unfold' && this.workspace.unfolds.feature === feature;
		if (feature.kind === 'refold') return this.workspace.tool === 'refold' && this.workspace.refolds.feature === feature;
		if (feature.kind === 'chamfer') return this.workspace.tool === 'chamfer' && this.workspace.edgeTools.chamferFeature === feature;
		if (feature.kind === 'pull') return this.workspace.tool === 'pull' && this.workspace.pullToolController.pullFeature === feature;
		if (feature.kind === 'shell') return this.workspace.tool === 'shell' && this.workspace.shellToolController.shellFeature === feature;
		if (feature.kind === 'hole') return this.workspace.tool === 'hole' && this.workspace.holeToolController.edit?.feature === feature;
		if (feature.kind === 'cell_grid') return this.workspace.tool === 'cellGrid' && this.workspace.cellGridToolController.feature === feature;
		if (feature.kind === 'emboss') return this.workspace.tool === 'emboss' && this.workspace.embossToolController.feature === feature;
		if (feature.kind === 'thread') return this.workspace.tool === 'thread' && this.workspace.threadToolController.edit?.feature === feature;
		if (feature.kind === 'draft') return this.workspace.tool === 'draft' && this.workspace.draftToolController.draftEdit?.feature === feature;
		if (feature.kind === 'mirror') return this.workspace.tool === 'mirror' && this.workspace.mirrorToolController.mirrorEdit?.feature === feature;
		if (feature.kind === 'rectangular_pattern') return this.workspace.tool === 'pattern' && this.workspace.patternToolController.patternEdit?.feature === feature;
		if (feature.kind === 'circular_pattern') return this.workspace.tool === 'circularPattern' && this.workspace.circularPatternToolController.circularEdit?.feature === feature;
		if (feature.kind === 'path_pattern') return this.workspace.tool === 'pathPattern' && this.workspace.pathPatternToolController.pathEdit?.feature === feature;
		if (feature.kind === 'move') return this.workspace.tool === 'move' && this.workspace.moveToolController.moveEdit?.feature === feature;
		if (feature.kind === 'scale') return this.workspace.tool === 'scale' && this.workspace.scaleToolController.scaleEdit?.feature === feature;
		if (feature.kind === 'align') return this.workspace.tool === 'align' && this.workspace.alignToolController.alignEdit?.feature === feature;
		if (feature.kind === 'remove') return this.workspace.tool === 'remove' && this.workspace.removeToolController.removeEdit?.feature === feature;
		if (feature.kind === 'combine') return this.workspace.tool === 'combine' && this.workspace.combine.selection?.feature === feature;
		if (feature.kind === 'split_body') return this.workspace.tool === 'splitBody' && this.workspace.splitBodyToolController.splitEdit?.feature === feature;
		return feature.kind === 'fillet' && this.workspace.tool === 'fillet' && this.workspace.edgeTools.filletFeature === feature;
	}

	editFeature(feature: Feature): void {
		if (feature.kind === 'step_import' || !this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return;
		this.workspace.timeline.stopPlayback();
		if (this.workspace.timeline.isFeatureRolledBackByMarker(feature.id)) {
			this.workspace.show('Roll the timeline marker past this feature to edit it.');
			return;
		}
		const toolsets = featureToolsets(feature);
		if (!toolsets.includes(this.workspace.documents.toolset)) this.workspace.showToolset(toolsets[0]);
		if (isCurveFeature(feature)) {
			this.workspace.surfaceTools.editFeature(feature);
		} else if (feature.kind === 'trim') {
			this.workspace.trimTool.begin(feature);
		} else if (feature.kind === 'boundary_fill') {
			this.workspace.boundaryFill.begin(feature);
		} else if (isSheetFeature(feature)) {
			this.workspace.sheetTools.editFeature(feature);
		} else if (feature.kind === 'extrusion') {
			if (this.workspace.tool === 'extrude' && this.workspace.extrusion.extrudeFeatureId === feature.id) return;
			void this.workspace.extrusion.editExtrusionFeature(feature);
		} else if (feature.kind === 'revolution') {
			if (this.workspace.tool === 'revolve' && this.workspace.revolution.revolveFeatureId === feature.id) return;
			this.workspace.revolution.beginRevolve(feature);
		} else if (feature.kind === 'loft') {
			if (this.workspace.tool === 'loft' && this.workspace.lofting.loftFeatureId === feature.id) return;
			this.workspace.lofting.beginLoft(feature);
		} else if (feature.kind === 'sweep') {
			if (this.workspace.tool === 'sweep' && this.workspace.sweeping.sweepFeatureId === feature.id) return;
			this.workspace.sweeping.beginSweep(feature);
		} else if (feature.kind === 'primitive' || feature.kind === 'pipe') {
			if (!this.featureEditing(feature)) this.workspace.primitives.beginPrimitive(this.workspace.primitives.primitiveKind(feature), feature);
		} else if (feature.kind === 'fillet') {
			this.workspace.edgeTools.beginFillet(feature);
		} else if (feature.kind === 'flange' || feature.kind === 'hem') {
			this.workspace.flanges.editFeature(feature);
		} else if (feature.kind === 'tab_slot') {
			this.workspace.tabSlots.begin(feature);
		} else if (feature.kind === 'cross_slot') {
			this.workspace.crossSlots.begin(feature);
		} else if (feature.kind === 'bend') {
			this.workspace.bends.begin(feature);
		} else if (feature.kind === 'flat_pattern') {
			this.workspace.flatPatterns.begin(feature);
		} else if (feature.kind === 'unfold') {
			this.workspace.unfolds.begin(feature);
		} else if (feature.kind === 'refold') {
			this.workspace.refolds.begin(feature);
		} else if (feature.kind === 'chamfer') {
			this.workspace.edgeTools.beginChamfer(feature);
		} else if (feature.kind === 'pull') {
			this.workspace.pullToolController.beginPull(feature);
		} else if (feature.kind === 'shell') {
			this.workspace.shellToolController.beginShell(feature);
		} else if (feature.kind === 'hole') {
			this.workspace.holeToolController.begin(feature);
		} else if (feature.kind === 'cell_grid') {
			if (!this.featureEditing(feature)) void this.workspace.cellGridToolController.begin(feature);
		} else if (feature.kind === 'emboss') {
			if (!this.featureEditing(feature)) void this.workspace.embossToolController.begin(feature);
		} else if (feature.kind === 'thread') {
			this.workspace.threadToolController.begin(feature);
		} else if (feature.kind === 'draft') {
			this.workspace.draftToolController.beginDraft(feature);
		} else if (feature.kind === 'mirror') {
			this.workspace.mirrorToolController.beginMirror(feature);
		} else if (feature.kind === 'rectangular_pattern') {
			this.workspace.patternToolController.beginPattern(feature);
		} else if (feature.kind === 'circular_pattern') {
			this.workspace.circularPatternToolController.beginCircularPattern(feature);
		} else if (feature.kind === 'path_pattern') {
			this.workspace.pathPatternToolController.beginPathPattern(feature);
		} else if (feature.kind === 'move') {
			this.workspace.moveToolController.beginMove(feature);
		} else if (feature.kind === 'scale') {
			this.workspace.scaleToolController.beginScale(feature);
		} else if (feature.kind === 'align') {
			this.workspace.alignToolController.beginAlign(feature);
		} else if (feature.kind === 'remove') {
			this.workspace.removeToolController.beginRemove(feature);
		} else if (feature.kind === 'combine') {
			this.workspace.combine.begin(feature);
		} else if (feature.kind === 'split_body') {
			this.workspace.splitBodyToolController.beginSplitBody(feature);
		} else {
			this.workspace.selectedFeatureId = undefined;
			this.workspace.selectedEdges = [];
			this.workspace.currentUnion = feature;
			this.workspace.currentId = undefined;
			this.workspace.extrusion.extrudeFeatureId = undefined;
			this.workspace.profiles.profileSelection = [];
			this.workspace.tool = 'select';
			this.workspace.sceneSelection = [];
			this.updateUnion();
			this.workspace.updateInspector();
			this.unionTarget.focus();
		}
	}

	private unionBodies(): number[] {
		const feature = this.workspace.currentUnion;
		if (!feature) return this.workspace.modelBuild.bodies.filter(body => body.kind !== 'surface').map(body => body.id);
		return solidIdsBefore(this.workspace.documents.project, this.workspace.documents.project.features.indexOf(feature), this.workspace.modelBuild);
	}

	updateUnion(): void {
		const ids = this.unionBodies();
		const target = this.workspace.currentUnion?.target ?? this.workspace.primaryScenePick()?.body;
		this.workspace.bodyOptions(this.unionTarget, ids, target, 'Choose a target');
		const candidates = ids.filter(id => id !== target);
		this.workspace.bodyOptions(this.unionSource, candidates, this.workspace.currentUnion?.source ?? candidates[0], 'Choose a body to merge');
		this.updateUnionButton();
	}

	updateUnionButton(): void {
		setBlocked(this.unionButton, this.workspace.documents.isOpening || !this.workspace.currentUnion ? waitFor.document
			: this.unionTarget.value === '' ? needsTarget
			: this.unionSource.value === '' || this.unionTarget.value === this.unionSource.value ? 'Choose another body to merge.' : undefined);
	}
}
