import { planeFromNormal, planeNormal } from './construction';
import { datumFrame, splitBodyStep } from './modelInputs';
import { sketchCurves, sketchPoint } from './modelProtocol';
import type { ModelResult, Point3, SketchPlane, SplitBodyPreviewBody, SplitBodyStep } from './modelProtocol';
import type { SplitBodyFeature, SplitBodyFeatureTool } from './project';
import type { SplitToolPickTarget } from './viewport';
import { button, element, input } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyMaterials' | 'bodyName' | 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion'
	| 'documents' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelWorker'
	| 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks'
	| 'sceneSelection' | 'selectedBodyIds' | 'selectedEdges' | 'selectedFeatureId' | 'show'
	| 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession' | 'tool' | 'updateInspector' | 'view'
>;

export class SplitBodyController {
	readonly splitBodyTool = button('split-body-tool');
	readonly splitBodySettings = element<HTMLFormElement>('split-body-settings');
	private readonly pickBodiesButton = button('split-body-pick-bodies');
	private readonly clearBodiesButton = button('split-body-clear-bodies');
	private readonly pickToolButton = button('split-body-pick-tool');
	private readonly clearToolButton = button('split-body-clear-tool');
	private readonly extendRow = element('split-body-extend-row');
	private readonly extendCheckbox = input('split-body-extend');
	private readonly status = element('split-body-preview-status');
	readonly applyButton = button('split-body');
	readonly missingTool = 'The splitting tool is missing or ambiguous. Select it again.';

	splitEdit: {
		feature?: SplitBodyFeature;
		bodies: number[];
		tool?: SplitBodyFeatureTool;
		extendTool: boolean;
		picking: 'bodies' | 'tool';
	} | undefined;

	private preview: {
		key: string;
		request: number;
		step: SplitBodyStep;
		bodies?: SplitBodyPreviewBody[];
		ready?: boolean;
		failure?: string;
	} | undefined;

	private inFlight = false;

	constructor(private readonly workspace: Workspace) {
		this.splitBodyTool.onclick = () => this.beginSplitBody();
		button('cancel-split-body').onclick = () => this.cancelSplitBody();
		this.pickBodiesButton.onclick = () => {
			if (this.splitEdit) this.splitEdit.picking = 'bodies';
			this.workspace.updateInspector(false);
		};
		this.pickToolButton.onclick = () => {
			if (this.splitEdit) this.splitEdit.picking = 'tool';
			this.workspace.updateInspector(false);
		};
		this.clearBodiesButton.onclick = () => {
			if (this.splitEdit) {
				this.splitEdit.bodies = [];
				this.splitEdit.picking = 'bodies';
			}
			this.workspace.updateInspector(false);
		};
		this.clearToolButton.onclick = () => {
			if (this.splitEdit) {
				this.splitEdit.tool = undefined;
				this.splitEdit.picking = 'tool';
			}
			this.workspace.updateInspector(false);
		};
		this.extendCheckbox.onchange = () => {
			if (this.splitEdit) this.splitEdit.extendTool = this.extendCheckbox.checked;
			this.syncSplitBody();
		};
		this.splitBodySettings.onsubmit = event => {
			event.preventDefault();
			this.applySplitBody();
		};
	}

	beginSplitBody(feature?: SplitBodyFeature): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening
			|| (this.workspace.tool === 'splitBody' && this.splitEdit?.feature === feature)) return;
		if (!feature && (!this.workspace.modelBuild.bodies.length
			|| this.workspace.modelBuild.solidRevision !== this.workspace.modelBuild.revision)) return;
		const preselected = feature ? [] : this.workspace.selectedBodyIds();
		this.splitEdit = {
			feature,
			bodies: feature ? [...feature.bodies] : preselected,
			tool: feature?.tool,
			extendTool: feature?.extendTool ?? true,
			picking: !feature && preselected.length > 0 ? 'tool' : 'bodies',
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'splitBody';
		this.splitBodySettings.reset();
		this.extendCheckbox.checked = this.splitEdit.extendTool;
		this.workspace.updateInspector();
	}

	cancelSplitBody(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'splitBody' || this.workspace.documents.isOpening) return false;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.splitEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.splitEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	pickBody(id: number): void {
		const edit = this.splitEdit;
		if (!edit || !this.baseReady() || !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = edit.bodies.includes(id)
			? edit.bodies.filter(body => body !== id)
			: [...edit.bodies, id];
		this.workspace.updateInspector(false);
	}

	pickTool(target: SplitToolPickTarget): void {
		const edit = this.splitEdit;
		if (!edit || !this.baseReady()) return;
		let tool: SplitBodyFeatureTool;
		if (target.kind === 'plane') {
			tool = { kind: 'datum', axis: target.axis };
		} else if (target.kind === 'construction') {
			const item = this.workspace.constructionEntry(target.id);
			const geometry = item && this.workspace.constructionResolver().item(item.id)?.geometry;
			if (!item || geometry?.kind !== 'plane') return;
			tool = { kind: 'construction', id: item.id, name: item.name, plane: geometry.plane };
		} else if (target.kind === 'sketch') {
			tool = { kind: 'sketch', sketch: target.sketchId, curve: target.curveId };
		} else {
			const { body, face: index } = target.pick;
			const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
			const face = index === undefined ? undefined : summary?.faceKeys[index];
			if (!face) return;
			tool = { kind: 'face', body, face };
		}
		edit.tool = tool;
		edit.picking = 'bodies';
		this.workspace.updateInspector(false);
	}

	selectedConstructionId(): number | undefined {
		return this.workspace.tool === 'splitBody' && this.splitEdit?.tool?.kind === 'construction'
			? this.splitEdit.tool.id
			: undefined;
	}

	private resolveConstructionPlane(id: number): SketchPlane | undefined {
		const geometry = this.workspace.constructionResolver().item(id)?.geometry;
		return geometry?.kind === 'plane' ? geometry.plane : undefined;
	}

	private resolveSketchCurve(sketchId: number, curveId: string) {
		const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === sketchId);
		const state = sketch ? this.workspace.sketchSession.states.get(sketch.id) : undefined;
		const plane = sketch ? this.workspace.sketchPlaneFrame(sketch) : undefined;
		if (!sketch || !state || state.projectionError || !plane) return;
		const projection = this.workspace.sketchProjection(sketch);
		const entry = sketchCurves(state.drawing, projection).get(curveId);
		if (!entry) return;
		return {
			plane,
			segments: entry.segments,
			points3D: entry.points.map(pt => sketchPoint(plane, pt)),
			sketchName: sketch.name,
		};
	}

	private syncPreview(step?: SplitBodyStep): void {
		if (!step) {
			this.preview = undefined;
			if (!this.workspace.previewHold) this.workspace.view?.setSplitBodyPreview();
			return;
		}
		const key = JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (this.preview?.key !== key) {
			this.preview = { key, step, request: this.workspace.nextRequest() };
			if (!this.workspace.previewHold) this.workspace.view?.setSplitBodyPreview();
		}
		if (this.inFlight || this.preview.ready !== undefined) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({
			type: 'split-body-preview',
			request: this.preview.request,
			steps: this.workspace.modelBuild.builtSteps,
			step,
		});
	}

	receiveSplitBodyPreview(data: Extract<ModelResult, { type: 'split-body-preview' }>): void {
		this.inFlight = false;
		if (this.preview?.request === data.request && this.workspace.tool === 'splitBody' && !this.workspace.documents.isOpening) {
			this.preview.ready = Boolean(data.bodies?.length);
			this.preview.bodies = data.bodies;
			this.preview.failure = data.failure;
			const hiddenBodies = this.preview.step.bodies;
			this.workspace.view?.setSplitBodyPreview(data.bodies ?? [], hiddenBodies);
		}
		this.syncSplitBody();
	}

	workerFailed(): void {
		this.inFlight = false;
		this.preview = undefined;
	}

	private toolLabel(tool: SplitBodyFeatureTool | undefined): string {
		if (!tool) return 'Select tool';
		if (tool.kind === 'datum') return tool.axis;
		if (tool.kind === 'construction') {
			return this.workspace.constructionEntry(tool.id)?.name ?? tool.name ?? 'Construction plane';
		}
		if (tool.kind === 'frame') return tool.name ?? 'Construction plane';
		if (tool.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(entry => entry.id === tool.sketch);
			return sketch ? `${sketch.name} curve` : 'Sketch curve';
		}
		const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === tool.body);
		const faceIndex = summary?.faceKeys.findIndex(key => key !== null && key.feature === tool.face.feature && key.role === tool.face.role) ?? -1;
		const isPlanar = faceIndex >= 0 && Boolean(summary?.faces[faceIndex] || summary?.faceAxes[faceIndex]?.planar);
		return isPlanar ? 'Planar face' : 'Face';
	}

	syncSplitBody(): void {
		const edit = this.workspace.tool === 'splitBody' && !this.workspace.documents.isOpening ? this.splitEdit : undefined;
		if (!edit && !this.splitEdit) return;
		const tool = edit?.tool;
		const toolFace = tool?.kind === 'face' ? this.workspace.resolveFacePicks([tool])[0] : undefined;
		const resolvedCurve = tool?.kind === 'sketch' ? this.resolveSketchCurve(tool.sketch, tool.curve) : undefined;
		let toolPlane: SketchPlane | undefined;
		if (tool?.kind === 'datum') {
			toolPlane = datumFrame({ axis: tool.axis, offset: 0 });
		} else if (tool?.kind === 'construction') {
			toolPlane = this.resolveConstructionPlane(tool.id) ?? tool.plane;
		} else if (tool?.kind === 'frame') {
			toolPlane = tool.plane;
		} else if (tool?.kind === 'face' && edit?.extendTool) {
			const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === tool.body);
			const faceIndex = summary?.faceKeys.findIndex(key => key !== null && key.feature === tool.face.feature && key.role === tool.face.role) ?? -1;
			const axis = faceIndex >= 0 ? summary?.faceAxes[faceIndex] : undefined;
			if (axis?.planar) {
				toolPlane = planeFromNormal(axis.origin, axis.direction);
			}
		} else if (tool?.kind === 'sketch' && edit?.extendTool && resolvedCurve?.segments.length === 1 && resolvedCurve.segments[0].type === 'line') {
			const seg = resolvedCurve.segments[0];
			const p0 = sketchPoint(resolvedCurve.plane, seg.a);
			const p1 = sketchPoint(resolvedCurve.plane, seg.b);
			const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
			const len = Math.hypot(dx, dy, dz);
			if (len > 1e-9) {
				const n = planeNormal(resolvedCurve.plane);
				toolPlane = { origin: p0, x_dir: [dx / len, dy / len, dz / len], y_dir: [n.x, n.y, n.z] };
			}
		}
		const toolCurve: readonly Point3[] | undefined = resolvedCurve?.points3D;
		this.workspace.view?.setSplitBodyState(toolFace, toolPlane, toolCurve, edit?.bodies ?? []);

		if (!edit) {
			this.splitEdit = undefined;
			this.syncPreview();
			return;
		}

		const ready = this.baseReady();
		const available = new Set(this.workspace.modelBuild.bodies.map(body => body.id));
		const missingBody = ready && edit.bodies.some(id => !available.has(id));
		const missingToolFace = ready && tool?.kind === 'face' && !this.workspace.hasFace(tool);
		const missingToolPlane = ready && tool?.kind === 'construction' && !toolPlane;
		const missingToolSketch = ready && tool?.kind === 'sketch' && !resolvedCurve;
		const missingTool = missingToolFace || missingToolPlane || missingToolSketch;

		const isInfinitePlane = tool?.kind === 'datum' || tool?.kind === 'construction' || tool?.kind === 'frame';
		this.extendRow.hidden = isInfinitePlane;
		this.extendCheckbox.checked = edit.extendTool;

		const canResolve = ready && !missingBody && !missingTool && edit.bodies.length > 0 && tool !== undefined;
		const step = canResolve
			? splitBodyStep(
				{ id: edit.feature?.id ?? this.workspace.newId(), bodies: edit.bodies, tool, extendTool: isInfinitePlane ? true : edit.extendTool },
				id => this.resolveConstructionPlane(id),
				(sketchId, curveId) => this.resolveSketchCurve(sketchId, curveId),
			)
			: undefined;

		this.syncPreview(step);

		this.pickBodiesButton.textContent = edit.bodies.length === 1
			? this.workspace.bodyName(edit.bodies[0])
			: edit.bodies.length > 1 ? `${edit.bodies.length} selected` : 'Select bodies';
		this.pickBodiesButton.title = edit.bodies.map(id => this.workspace.bodyName(id)).join(', ');
		this.pickBodiesButton.classList.toggle('empty', !edit.bodies.length);
		this.pickBodiesButton.setAttribute('aria-pressed', String(edit.picking === 'bodies'));
		this.clearBodiesButton.hidden = !edit.bodies.length;

		this.pickToolButton.textContent = this.toolLabel(tool);
		this.pickToolButton.classList.toggle('empty', !tool);
		this.pickToolButton.setAttribute('aria-pressed', String(edit.picking === 'tool'));
		this.clearToolButton.hidden = !tool;

		const error = missingBody ? 'A selected body is unavailable. Select bodies again.'
			: missingTool ? this.missingTool
			: this.preview?.failure;
		const previewCount = this.preview?.bodies?.length;
		const message = error
			?? (this.preview && this.preview.ready === undefined
				? 'Calculating preview…'
				: previewCount ? `Splits into ${previewCount} bodies.` : '');
		this.status.textContent = message;
		this.status.hidden = !message;
		this.status.toggleAttribute('data-error', Boolean(error));

		if (error) this.workspace.show(error, true);
		else if (ready && edit.picking === 'tool') this.workspace.show('Select a plane, face, or sketch curve as the splitting tool.');
		else if (ready && !edit.bodies.length) this.workspace.show('Select bodies to split in the viewport or tree.');
		else if (ready && !tool) this.workspace.show('Select a splitting tool.');
		else if (ready && this.preview?.ready) this.workspace.show(`Apply Split to create ${previewCount} bodies.`);

		this.applyButton.disabled = !step || this.preview?.ready !== true;
		this.applyButton.textContent = edit.feature ? 'Update' : 'Split';
	}

	applySplitBody(): void {
		const edit = this.splitEdit;
		const preview = this.preview;
		if (this.workspace.tool !== 'splitBody' || this.workspace.documents.isOpening || !edit || !edit.tool || !preview?.ready || this.applyButton.disabled) return;
		const previous = edit.feature;
		const isInfinitePlane = edit.tool.kind === 'datum' || edit.tool.kind === 'construction' || edit.tool.kind === 'frame';
		const updatedTool: SplitBodyFeatureTool = edit.tool.kind === 'construction'
			? {
				...edit.tool,
				name: this.workspace.constructionEntry(edit.tool.id)?.name ?? edit.tool.name,
				plane: this.resolveConstructionPlane(edit.tool.id) ?? edit.tool.plane,
			}
			: edit.tool;
		const updated: SplitBodyFeature = {
			kind: 'split_body',
			id: preview.step.id,
			bodies: [...edit.bodies],
			tool: updatedTool,
			extendTool: isInfinitePlane ? true : edit.extendTool,
			...(previous?.name ? { name: previous.name } : {}),
			...(previous?.suppressed ? { suppressed: previous.suppressed } : {}),
		};
		const changed = !previous
			|| JSON.stringify(previous.bodies) !== JSON.stringify(updated.bodies)
			|| JSON.stringify(previous.tool) !== JSON.stringify(updated.tool)
			|| previous.extendTool !== updated.extendTool;

		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) {
				const index = this.workspace.documents.project.features.indexOf(previous);
				if (index >= 0) this.workspace.documents.project.features[index] = updated;
			} else {
				this.workspace.insertFeature(updated);
			}
			// Copy source body's material onto every newly created fragment.
			const existingMaterials = this.workspace.documents.project.bodyMaterials;
			if (existingMaterials && preview.bodies) {
				for (const fragment of preview.bodies) {
					if (fragment.id === fragment.sourceBody) continue;
					const sourceMat = existingMaterials[fragment.sourceBody];
					if (sourceMat && !existingMaterials[fragment.id]) {
						existingMaterials[fragment.id] = { ...sourceMat };
					}
				}
			}
			// If a source body had a custom name before a new split, name its pieces <name>-1, <name>-2, ...
			const existingNames = this.workspace.documents.project.bodyNames;
			if (!previous && existingNames && preview.bodies) {
				const bySource = new Map<number, number[]>();
				for (const fragment of preview.bodies) {
					if (fragment.id === fragment.sourceBody) continue;
					const list = bySource.get(fragment.sourceBody) ?? [];
					list.push(fragment.id);
					bySource.set(fragment.sourceBody, list);
				}
				for (const [sourceId, createdIds] of bySource) {
					const custom = existingNames[sourceId];
					if (!custom) continue;
					createdIds.sort((a, b) => a - b);
					existingNames[sourceId] = `${custom}-1`;
					createdIds.forEach((createdId, index) => {
						if (!existingNames[createdId]) existingNames[createdId] = `${custom}-${index + 2}`;
					});
				}
			}
			this.workspace.history.record(before);
			this.workspace.bodyMaterials.syncViewportBodyMaterials();
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('splitBody');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}
}
