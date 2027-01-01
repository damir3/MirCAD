import { faceIndices } from './modelInputs';
import { constructionFrame } from './snapFrames';
import { constructionDependents, constructionDraftPick, constructionModes, picksConstruction } from './construction';
import type { BodyPick, BodySummary, EdgePick, FaceKey, FacePick, Point3 } from './modelProtocol';
import { sameEdge } from './modelProtocol';
import type { Feature, ProjectItem, UnionFeature } from './project';
import { isSheetTool } from './sheetToolController';
import type { SelectionMode, ModelSelectionTarget, SketchRegionSelection } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'lofting' | 'combine' | 'construction' | 'documents' | 'draftToolController' | 'extrusion' | 'interference' | 'surfaceAnalysis' | 'comparison'
	| 'circularPatternToolController' | 'measurements' | 'mirrorToolController' | 'modelBuild' | 'modelTools' | 'moveToolController' | 'pathPatternToolController' | 'patternToolController' | 'pickSketchTarget' | 'primitives' | 'profiles' | 'removeToolController'
	| 'scaleToolController' | 'alignToolController' | 'references' | 'sections' | 'sheetTools' | 'crossSlots' | 'boundaryFill' | 'trimTool' | 'shellToolController' | 'splitBodyToolController' | 'surfaceTools' | 'sweeping' | 'timeline' | 'updateInspector' | 'updateUnion'
>;

export class ModelSelectionController {
	currentId: number | undefined;
	tool: WorkspaceBindings['tool'] = 'select';
	sceneSelection: readonly BodyPick[] = [];
	readonly primaryScenePick = () => this.sceneSelection.at(-1);
	selectedRegions: SketchRegionSelection | undefined;
	selectedSketchLine: string | undefined;
	currentUnion: UnionFeature | undefined;
	selectedFeatureId: number | undefined;
	selectedEdges: EdgePick[] = [];
	readonly currentSketch = () => this.workspace.documents.project.sketches.find(sketch => sketch.id === this.currentId);
	readonly selectedBody = () => this.workspace.modelBuild.bodies.find(body => body.id === this.primaryScenePick()?.body);
	readonly pickedFace = () => this.planarFaceKey(this.selectedBody(), this.primaryScenePick()?.face);

	constructor(private readonly workspace: Workspace) {}

	planarFaceKey(body: BodySummary | undefined, face: number | undefined): FaceKey | undefined {
		if (!body || face === undefined) return;
		const axis = body.faceAxes[face];
		return body.faces[face]?.key ?? (axis?.planar ? axis.key : undefined);
	}

	selectedSketch(): number | undefined {
		return this.tool === 'select' && !this.sceneSelection.length && !this.currentUnion ? this.currentId : undefined;
	}

	/** The bodies picked, whole or by their faces; with `changing`, without flat patterns, which no operation changes. */
	selectedBodyIds(changing = false): number[] {
		const seen = new Set<number>();
		const ids: number[] = [];
		for (const pick of this.sceneSelection) {
			if (seen.has(pick.body) || !this.workspace.modelBuild.bodies.some(body => body.id === pick.body && !(changing && body.flat))) continue;
			seen.add(pick.body);
			ids.push(pick.body);
		}
		return ids;
	}

	isSurface(id: number): boolean {
		return this.workspace.modelBuild.bodies.find(body => body.id === id)?.kind === 'surface';
	}

	selectTreeTarget(target: ProjectItem): void {
		if (target.kind === 'body' && this.workspace.modelTools.refuses(target.id)) return;
		if (this.tool !== 'select'
			&& (target.kind === 'construction' || target.kind === 'sketch')
			&& this.workspace.timeline.isItemRolledBackByMarker(target.id)) {
			return;
		}
		if (this.tool === 'measure') {
			if (target.kind === 'body') {
				this.workspace.measurements.pick({ kind: 'body', body: target.id });
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.measurements.pickConstruction(target.id);
				return;
			}
		}
		if (this.tool === 'interference' && target.kind === 'body') {
			this.workspace.interference.pickBody(target.id);
			return;
		}
		if (this.tool === 'analysis' && target.kind === 'body') {
			this.workspace.surfaceAnalysis.pickBody(target.id);
			return;
		}
		if (this.tool === 'compare' && target.kind === 'body') {
			this.workspace.comparison.pickBody(target.id);
			return;
		}
		if (this.tool === 'section' && this.workspace.sections.sectionDraft?.pickingPlane && target.kind === 'construction') {
			this.workspace.sections.pickPlane({ kind: 'construction', id: target.id });
			return;
		}
		if (target.kind === 'section') {
			const entry = this.workspace.sections.sectionEntry(target.id);
			if (!entry) return;
			this.workspace.profiles.profileRequestSeq++;
			this.tool = 'select';
			this.selectedFeatureId = undefined;
			this.currentUnion = undefined;
			this.currentId = undefined;
			this.sceneSelection = [];
			this.selectedEdges = [];
			this.workspace.construction.selectedConstructionId = undefined;
			this.workspace.references.selectedReferenceId = undefined;
			this.workspace.sections.selectedSectionId = entry.id;
			this.workspace.updateInspector(false);
			return;
		}
		if (target.kind === 'reference') {
			if (!this.workspace.references.entry(target.id)) return;
			this.chooseSketch(undefined, undefined, undefined, false);
			this.workspace.references.selectedReferenceId = target.id;
			this.workspace.updateInspector(false);
			return;
		}
		if (this.tool === 'draft' && this.workspace.draftToolController.draftEdit?.pickingPlane && target.kind === 'construction') {
			this.workspace.draftToolController.pickDraftNeutral({ kind: 'construction', id: target.id });
			return;
		}
		if (this.tool === 'mirror') {
			if (target.kind === 'feature') {
				this.workspace.mirrorToolController.pickFeature(target.id);
				return;
			}
			if (target.kind === 'body') {
				this.workspace.mirrorToolController.pickMirrorBody(target.id);
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.mirrorToolController.pickConstruction(target.id);
				return;
			}
		}
		if (this.tool === 'crossSlot' && target.kind === 'body') {
			this.workspace.crossSlots.pickBody(target.id);
			return;
		}
		if (this.tool === 'splitBody') {
			if (target.kind === 'body') {
				this.workspace.splitBodyToolController.pickBody(target.id);
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.splitBodyToolController.pickTool({ kind: 'construction', id: target.id });
				return;
			}
		}
		if (this.tool === 'pattern') {
			if (target.kind === 'feature') {
				this.workspace.patternToolController.pickFeature(target.id);
				return;
			}
			if (target.kind === 'body') {
				this.workspace.patternToolController.pickPatternBody(target.id);
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.patternToolController.pickPatternConstruction(target.id);
				return;
			}
		}
		if (this.tool === 'circularPattern') {
			if (target.kind === 'body') {
				this.workspace.circularPatternToolController.pickBody(target.id);
				return;
			}
			if (target.kind === 'feature' && this.workspace.circularPatternToolController.circularEdit?.object === 'features'
				&& this.workspace.circularPatternToolController.circularEdit.pickSlot === 'objects') {
				this.workspace.circularPatternToolController.pickFeature(target.id);
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.circularPatternToolController.pickConstruction(target.id);
				return;
			}
		}
		if (this.tool === 'pathPattern') {
			if (target.kind === 'body') {
				this.workspace.pathPatternToolController.pickBody(target.id);
				return;
			}
			if (target.kind === 'feature' && this.workspace.pathPatternToolController.pathEdit?.object === 'features'
				&& this.workspace.pathPatternToolController.pathEdit.pickSlot === 'objects') {
				this.workspace.pathPatternToolController.pickFeature(target.id);
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.pathPatternToolController.pickConstruction(target.id);
				return;
			}
		}
		if (this.tool === 'shell' && target.kind === 'body') {
			if (this.workspace.modelBuild.filletBaseRevision !== this.workspace.modelBuild.revision || this.workspace.modelBuild.rolledBackFeatureId !== this.workspace.shellToolController.shellFeature?.id) return;
			this.workspace.shellToolController.shellTarget = target.id;
			this.workspace.shellToolController.shellFaces = [];
			this.workspace.updateInspector();
			return;
		}
		if (this.tool === 'combine' && target.kind === 'body') {
			this.workspace.combine.pickBody(target.id);
			return;
		}
		if (this.tool === 'trim') {
			if (target.kind === 'body') {
				this.workspace.trimTool.pickBody(target.id);
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.trimTool.pickTool({ kind: 'construction', id: target.id });
				return;
			}
		}
		if (this.tool === 'boundaryFill') {
			if (target.kind === 'body') {
				this.workspace.boundaryFill.pickBody(target.id);
				return;
			}
			if (target.kind === 'construction') {
				this.workspace.boundaryFill.pickTool({ kind: 'construction', id: target.id });
				return;
			}
		}
		if (target.kind === 'body' && isSheetTool(this.tool)) {
			this.workspace.sheetTools.pick({ body: target.id });
			return;
		}
		if (this.tool === 'remove' && target.kind === 'body') {
			this.workspace.removeToolController.pickRemove({ body: target.id });
			return;
		}
		if (this.tool === 'move' && this.workspace.moveToolController.moveEdit) {
			if (target.kind === 'body' && this.workspace.moveToolController.moveEdit.object === 'bodies' && this.workspace.moveToolController.moveEdit.pickSlot === 'selection') {
				this.workspace.moveToolController.pickMoveBody({ body: target.id });
				return;
			}
			if (target.kind === 'construction' && this.workspace.moveToolController.moveEdit.pickSlot !== 'selection') {
				const entry = this.workspace.construction.constructionEntry(target.id);
				const geom = entry && this.workspace.construction.constructionResolver().item(entry.id)?.geometry;
				if (geom?.kind === 'point') {
					this.workspace.moveToolController.pickMovePoint(geom.point, { kind: 'construction', id: target.id });
					return;
				}
			}
		}
		if (this.tool === 'align' && this.workspace.alignToolController.alignEdit) {
			const edit = this.workspace.alignToolController.alignEdit;
			if (target.kind === 'body') {
				this.workspace.alignToolController.pickBody(target.id);
				return;
			}
			if (target.kind === 'construction' && (edit.pickSlot === 'from' || edit.pickSlot === 'to')) {
				const geometry = this.workspace.construction.constructionResolver().item(target.id)?.geometry;
				const frame = geometry && constructionFrame(geometry);
				if (frame) this.workspace.alignToolController.pickSnap({ snap: { kind: 'construction', id: target.id }, frame });
				return;
			}
		}
		if (this.tool === 'scale' && this.workspace.scaleToolController.scaleEdit) {
			if (target.kind === 'body') {
				this.workspace.scaleToolController.pickScaleBody(target.id);
				return;
			}
			if (target.kind === 'construction') {
				const entry = this.workspace.construction.constructionEntry(target.id);
				const geom = entry && this.workspace.construction.constructionResolver().item(entry.id)?.geometry;
				if (geom?.kind === 'point') {
					this.workspace.scaleToolController.pickScalePoint(geom.point, { kind: 'construction', id: target.id });
					return;
				}
			}
		}
		if (target.kind === 'construction') {
			const entry = this.workspace.construction.constructionEntry(target.id);
			if (this.tool === 'primitive' && this.workspace.primitives.primitiveDraft?.kind !== 'pipe') {
				if (entry && constructionModes[entry.mode].kind === 'plane' && this.workspace.primitives.primitiveDraft?.pickingProfile) {
					this.workspace.primitives.pickPrimitiveProfile({ kind: 'construction', id: entry.id });
				} else if (entry && constructionModes[entry.mode].kind === 'point') {
					this.workspace.primitives.pickPrimitiveConstructionPoint({ kind: 'construction', id: entry.id });
				}
				return;
			}
			if (this.tool === 'sketch') {
				if (entry && constructionModes[entry.mode].kind === 'plane') this.workspace.pickSketchTarget({ kind: 'construction', id: entry.id });
				return;
			}
			if (!entry) return;
			if (constructionModes[entry.mode].kind === 'curve' && this.pickPathSpline(entry.id)) return;
			const draft = this.tool === 'construct' ? this.workspace.construction.constructionDraft : undefined;
			if (draft) {
				const excluded = draft.id === undefined ? new Set<number>() : constructionDependents(this.workspace.documents.project.construction, new Set([draft.id]));
				const { kind } = constructionModes[entry.mode];
				if (picksConstruction(constructionDraftPick(draft), kind) && !excluded.has(entry.id)) {
					const input = { kind: 'construction', id: entry.id } as const;
					this.workspace.construction.acceptConstructionInput(kind === 'curve' ? { kind: 'pathCurve', curve: input } : input);
				}
				return;
			}
			this.workspace.profiles.profileRequestSeq++;
			this.tool = 'select';
			this.workspace.sections.selectedSectionId = undefined;
			this.workspace.references.selectedReferenceId = undefined;
			this.workspace.construction.selectConstruction(entry.id);
			// Keep the button attached so the browser can dispatch a double click on it.
			this.workspace.updateInspector(false);
			return;
		}
		const constructing = this.tool === 'construct' ? this.workspace.construction.constructionDraft : undefined;
		const constructionPick = constructing && constructionDraftPick(constructing);
		if (target.kind === 'sketch' && (constructionPick === 'plane' || constructionPick === 'perpendicularBase' || constructionPick === 'perpendicularReference')) {
			this.workspace.construction.acceptConstructionInput({ kind: 'sketch', id: target.id });
			return;
		}
		this.workspace.construction.selectedConstructionId = undefined;
		this.workspace.sections.selectedSectionId = undefined;
		this.workspace.references.selectedReferenceId = undefined;
		if (target.kind === 'body') {
			this.tool = 'select';
			this.selectScenePicks([{ body: target.id }]);
			return;
		}
		if (target.kind === 'sketch') {
			// Keep the button attached so the browser can dispatch a double click on it.
			this.chooseSketch(target.id, 'all', undefined, false);
			return;
		}
		const feature = this.workspace.documents.project.features.find(entry => entry.id === target.id);
		if (!feature) return;
		if (feature.kind === 'union') {
			this.selectedFeatureId = undefined;
			this.selectedEdges = [];
			this.currentUnion = feature;
			this.currentId = undefined;
			this.workspace.extrusion.extrudeFeatureId = undefined;
			this.workspace.profiles.profileSelection = [];
			this.tool = 'select';
			this.sceneSelection = [];
			this.workspace.updateUnion();
			this.workspace.updateInspector();
		} else {
			this.selectModelFeature(feature);
		}
	}

	/** Takes a spline from the tree for the path that a tool is picking. */
	private pickPathSpline(id: number): boolean {
		const target = { kind: 'construction', id } as const;
		if (this.workspace.lofting.pickingRail) this.workspace.lofting.pickRail(target);
		else if (this.workspace.sweeping.pickingPath) this.workspace.sweeping.pickSweepPath(target);
		else if (this.workspace.surfaceTools.pickingPath) this.workspace.surfaceTools.pickCurve(target);
		else if (this.workspace.pathPatternToolController.pickingPath) this.workspace.pathPatternToolController.pickPath(target);
		else return false;
		return true;
	}

	private selectModelFeature(feature: Exclude<Feature, UnionFeature>): void {
		if (this.tool === 'select' && this.selectedFeatureId === feature.id && !this.currentUnion && !this.sceneSelection.length && this.currentId === undefined) return;
		this.workspace.profiles.profileRequestSeq++;
		this.selectedFeatureId = feature.id;
		this.selectedEdges = [];
		this.currentUnion = undefined;
		this.currentId = undefined;
		this.sceneSelection = [];
		this.workspace.extrusion.extrudeFeatureId = undefined;
		this.workspace.profiles.profileSelection = [];
		this.tool = 'select';
		this.workspace.construction.selectedConstructionId = undefined;
		this.workspace.sections.selectedSectionId = undefined;
		this.workspace.references.selectedReferenceId = undefined;
		// Keep the button attached so the browser can dispatch a double click on it.
		this.workspace.updateInspector(false);
	}

	sameScenePick(a: BodyPick, b: BodyPick): boolean {
		return a.body === b.body && a.face === b.face;
	}

	selectScenePicks(next: readonly BodyPick[], keepEdges = false): void {
		if (this.tool !== 'select') return;
		this.workspace.construction.selectedConstructionId = undefined;
		this.workspace.sections.selectedSectionId = undefined;
		this.workspace.references.selectedReferenceId = undefined;
		if (!keepEdges) this.selectedEdges = [];
		this.sceneSelection = next;
		this.selectedRegions = undefined;
		this.selectedFeatureId = undefined;
		this.currentUnion = undefined;
		this.workspace.extrusion.extrudeFeatureId = undefined;
		this.workspace.profiles.profileSelection = [];
		this.workspace.updateUnion();
		this.workspace.updateInspector();
	}

	selectModelTarget(
		target: ModelSelectionTarget | undefined,
		mode: SelectionMode = 'replace',
		initial: readonly BodyPick[] = this.sceneSelection,
	): void {
		if (target?.kind === 'face' && this.workspace.modelTools.refuses(target.pick.body)) return;
		if (this.tool === 'combine') {
			if (target?.kind === 'face') this.workspace.combine.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'interference') {
			if (target?.kind === 'face') this.workspace.interference.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'analysis') {
			if (target?.kind === 'face') this.workspace.surfaceAnalysis.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'compare') {
			if (target?.kind === 'face' && !this.workspace.comparison.colorsMesh) this.workspace.comparison.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'mirror') {
			if (target?.kind === 'face') this.workspace.mirrorToolController.pickMirrorBody(target.pick.body);
			return;
		}
		if (this.tool === 'crossSlot') {
			if (target?.kind === 'face') this.workspace.crossSlots.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'splitBody') {
			if (target?.kind === 'face') this.workspace.splitBodyToolController.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'pattern') {
			if (target?.kind === 'face') this.workspace.patternToolController.pickPatternBody(target.pick.body);
			return;
		}
		if (this.tool === 'circularPattern') {
			if (target?.kind === 'face') this.workspace.circularPatternToolController.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'pathPattern') {
			if (target?.kind === 'face') this.workspace.pathPatternToolController.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'scale') {
			if (target?.kind === 'face') this.workspace.scaleToolController.pickScaleBody(target.pick.body);
			return;
		}
		if (this.tool === 'align') {
			if (target?.kind === 'face') this.workspace.alignToolController.pickBody(target.pick.body);
			return;
		}
		if (this.tool === 'trim') {
			if (target?.kind === 'face') this.workspace.trimTool.pickBody(target.pick.body);
			return;
		}
		if (isSheetTool(this.tool)) {
			if (target?.kind === 'face') this.workspace.sheetTools.pick(target.pick);
			return;
		}
		if (this.tool === 'remove') {
			if (target?.kind === 'face') this.workspace.removeToolController.pickRemove(target.pick);
			return;
		}
		if (target?.kind === 'profile') {
			this.chooseSketch(target.sketchId, target.regionIndex);
		} else if (target?.kind === 'line') {
			this.chooseSketch(target.sketchId, undefined, target.line);
		} else if (target?.kind === 'face') {
			const pick = target.pick;
			const present = initial.some(other => this.sameScenePick(other, pick));
			if (mode === 'add' && present && initial === this.sceneSelection) return;
			this.selectScenePicks(mode === 'replace' ? [pick]
				: !present ? [...initial, pick]
				: mode === 'toggle' ? initial.filter(other => !this.sameScenePick(other, pick)) : initial);
		} else {
			this.currentId = undefined;
			this.selectScenePicks([]);
		}
	}

	straightBodyEdge({ body, edge }: EdgePick): [Point3, Point3] | undefined {
		const model = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
		if (!model) return;
		const index = model.edges.findIndex(key => key && sameEdge(key, edge));
		return model.straightEdges[index] ?? undefined;
	}

	hasEdge(pick: EdgePick): boolean {
		return this.workspace.modelBuild.bodies.find(body => body.id === pick.body)?.edges.some(edge => edge && sameEdge(edge, pick.edge)) ?? false;
	}

	hasFace(ref: FacePick): boolean {
		const body = this.workspace.modelBuild.bodies.find(entry => entry.id === ref.body);
		return Boolean(body && faceIndices(body, ref.face).length);
	}

	/** The selected faces of solids: no tool works on some faces of a surface or of a flat pattern. */
	selectedFaceRefs(bodyId?: number): FacePick[] {
		return this.sceneSelection.flatMap(({ body, face }) => {
			if (face === undefined || this.isSurface(body) || (bodyId !== undefined && body !== bodyId)) return [];
			const picked = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
			const key = picked?.flat ? undefined : picked?.faceKeys[face];
			return key ? [{ body, face: key }] : [];
		});
	}

	resolveFacePicks(faces: readonly FacePick[]): BodyPick[] {
		const picks: BodyPick[] = [];
		for (const ref of faces) {
			const body = this.workspace.modelBuild.bodies.find(entry => entry.id === ref.body);
			if (!body) continue;
			const [face] = faceIndices(body, ref.face);
			if (face !== undefined) picks.push({ body: body.id, face });
		}
		return picks;
	}

	chooseSketch(id: number | undefined, regions?: SketchRegionSelection, line?: string, rebuildTree = true): void {
		this.workspace.construction.selectedConstructionId = undefined;
		this.workspace.sections.selectedSectionId = undefined;
		this.workspace.references.selectedReferenceId = undefined;
		this.workspace.profiles.profileRequestSeq++;
		this.selectedEdges = [];
		this.currentId = id;
		this.selectedRegions = regions;
		this.selectedSketchLine = line;
		this.selectedFeatureId = undefined;
		this.currentUnion = undefined;
		this.workspace.extrusion.extrudeFeatureId = undefined;
		this.workspace.profiles.profileSelection = [];
		this.tool = 'select';
		this.sceneSelection = [];
		this.workspace.updateInspector(rebuildTree);
	}
}
