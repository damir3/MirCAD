import { setBlocked, waitFor } from './blocked';
import type { ChamferCornerType, ChamferFrame, ChamferParameters, EdgePick, FilletCornerType, FilletParameters, ModelResult } from './modelProtocol';
import { sameEdgePick, validChamferParameters, validFilletParameters } from './modelProtocol';
import type { ChamferFeature, FilletFeature } from './project';
import { type SelectionMode } from './viewport';
import { button, input, segmented, element } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber' | 'hasEdge' | 'history'
	| 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'number' | 'previewHold'
	| 'profileRequestSeq' | 'profileSelection' | 'nextRequest' | 'restoreFeatureExpressions' | 'saveFeatureExpressions'
	| 'sceneSelection' | 'selectScenePicks' | 'selectedEdges' | 'selectedFeatureId' | 'show' | 'sketchSession'
	| 'tool' | 'updateInspector' | 'view'
>;

export class EdgeToolController {
	readonly filletTool = button('fillet-tool');
	readonly filletSettings = element<HTMLFormElement>('fillet-settings');
	private readonly filletRadiusType = segmented<FilletParameters['type']>('fillet-radius-type');
	private readonly filletRadius = input('fillet-radius');
	private readonly filletChord = input('fillet-chord');
	private readonly filletStartRadius = input('fillet-start-radius');
	private readonly filletEndRadius = input('fillet-end-radius');
	private readonly filletOffset1 = input('fillet-offset-1');
	private readonly filletOffset2 = input('fillet-offset-2');
	private readonly filletCornerType = segmented<FilletCornerType>('fillet-corner-type');
	private readonly filletTangentChain = input('fillet-tangent-chain');
	private readonly filletFlip = input('fillet-flip');
	private readonly filletParameterRows = Array.from(this.filletSettings.querySelectorAll<HTMLElement>('[data-fillet-radius-type]'));
	readonly fillet = button('fillet');
	private readonly filletEdgeStatus = element('fillet-edge-status');
	private readonly clearFilletEdge = button('fillet-clear-edge');
	readonly chamferTool = button('chamfer-tool');
	readonly chamferSettings = element<HTMLFormElement>('chamfer-settings');
	private readonly chamferType = segmented<ChamferParameters['type']>('chamfer-type');
	private readonly chamferDistance = input('chamfer-distance');
	private readonly chamferDistance1 = input('chamfer-distance-1');
	private readonly chamferDistance2 = input('chamfer-distance-2');
	private readonly chamferAngleDistance = input('chamfer-angle-distance');
	private readonly chamferAngle = input('chamfer-angle');
	private readonly chamferFlip = input('chamfer-flip');
	private readonly chamferCornerType = segmented<ChamferCornerType>('chamfer-corner-type');
	private readonly chamferTangentChain = input('chamfer-tangent-chain');
	private readonly chamferParameterRows = Array.from(this.chamferSettings.querySelectorAll<HTMLElement>('[data-chamfer-type]'));
	readonly chamfer = button('chamfer');
	private readonly chamferEdgeStatus = element('chamfer-edge-status');
	private readonly clearChamferEdge = button('chamfer-clear-edge');
	readonly missingFilletEdge = 'The fillet edge is missing or ambiguous. Select an edge again.';
	readonly missingChamferEdge = 'The chamfer edge is missing or ambiguous. Select an edge again.';
	filletFeature: FilletFeature | undefined;
	/** Edges of the edited operation that the model no longer has, taken out of its selection. */
	private droppedEdges = 0;
	filletEdges: EdgePick[] = [];
	private filletPreviewWanted: { request: number; key: string; failure?: string; feature: FilletFeature } | undefined;
	private filletPreviewTimer: number | undefined;
	private filletPreviewInFlight = false;
	private filletPreviewReady: FilletFeature | undefined;
	private filletTangentCount = 0;
	private filletFrame: ChamferFrame | undefined;
	private filletFrameKey = '';
	private filletFrameRequest = 0;
	chamferFeature: ChamferFeature | undefined;
	chamferEdges: EdgePick[] = [];
	private chamferPreviewWanted: { request: number; key: string; failure?: string; feature: ChamferFeature } | undefined;
	private chamferPreviewTimer: number | undefined;
	private chamferPreviewInFlight = false;
	private chamferPreviewReady: ChamferFeature | undefined;
	private chamferTangentCount = 0;
	private chamferFrame: ChamferFrame | undefined;
	private chamferFrameKey = '';
	private chamferFrameRequest = 0;

	constructor(private readonly workspace: Workspace) {
		this.filletTool.onclick = () => this.beginFillet();
		button('cancel-fillet').onclick = () => {
			this.workspace.tool = 'select';
			this.filletFeature = undefined;
			this.filletEdges = [];
			this.workspace.updateInspector();
		};
		this.clearFilletEdge.onclick = () => {
			this.filletEdges = [];
			this.workspace.updateInspector(false);
		};
		this.filletSettings.oninput = () => this.syncFillet();
		this.filletRadiusType.onchange = () => this.syncFillet();
		this.filletCornerType.onchange = () => this.syncFillet();
		this.filletTangentChain.onchange = this.filletFlip.onchange = () => this.syncFillet();
		this.filletSettings.onsubmit = event => {
			event.preventDefault();
			this.applyFillet();
		};
		this.chamferTool.onclick = () => this.beginChamfer();
		button('cancel-chamfer').onclick = () => {
			this.workspace.tool = 'select';
			this.chamferFeature = undefined;
			this.chamferEdges = [];
			this.workspace.updateInspector();
		};
		this.clearChamferEdge.onclick = () => {
			this.chamferEdges = [];
			this.workspace.updateInspector(false);
		};
		this.chamferSettings.oninput = () => this.syncChamfer();
		this.chamferType.onchange = this.chamferCornerType.onchange = () => this.syncChamfer();
		this.chamferTangentChain.onchange = this.chamferFlip.onchange = () => this.syncChamfer();
		this.chamferSettings.onsubmit = event => {
			event.preventDefault();
			this.applyChamfer();
		};
	}

	handleChamferChange(parameters: ChamferParameters, commit: boolean): void {
		if (this.workspace.tool !== 'chamfer' || !this.chamferEdges.length) return;
		this.writeChamferParameters(parameters);
		this.syncChamfer(commit);
	}

	handleFilletChange(parameters: FilletParameters, commit: boolean): void {
		if (this.workspace.tool !== 'fillet' || !this.filletEdges.length) return;
		this.writeFilletParameters(parameters);
		this.syncFillet(commit);
	}

	filletDetail(parameters: FilletParameters): string {
		switch (parameters.type) {
			case 'constant': return `R ${this.workspace.number.format(parameters.radius)} mm`;
			case 'chord': return `Chord ${this.workspace.number.format(parameters.length)} mm`;
			case 'variable': return `R ${this.workspace.number.format(parameters.startRadius)} → ${this.workspace.number.format(parameters.endRadius)} mm`;
			case 'asymmetric': return `${this.workspace.number.format(parameters.offset1)} / ${this.workspace.number.format(parameters.offset2)} mm`;
		}
	}

	private readFilletParameters(): FilletParameters {
		switch (this.filletRadiusType.value) {
			case 'chord': return { type: 'chord', length: this.workspace.fieldNumber(this.filletChord) };
			case 'variable': return { type: 'variable', startRadius: this.workspace.fieldNumber(this.filletStartRadius), endRadius: this.workspace.fieldNumber(this.filletEndRadius) };
			case 'asymmetric':
				return { type: 'asymmetric', offset1: this.workspace.fieldNumber(this.filletOffset1), offset2: this.workspace.fieldNumber(this.filletOffset2), flip: this.filletFlip.checked };
			default: return { type: 'constant', radius: this.workspace.fieldNumber(this.filletRadius) };
		}
	}

	private writeFilletParameters(parameters: FilletParameters): void {
		this.filletRadiusType.value = parameters.type;
		switch (parameters.type) {
			case 'constant':
				this.filletRadius.value = String(parameters.radius);
				break;
			case 'chord':
				this.filletChord.value = String(parameters.length);
				break;
			case 'variable':
				this.filletStartRadius.value = String(parameters.startRadius);
				this.filletEndRadius.value = String(parameters.endRadius);
				break;
			case 'asymmetric':
				this.filletOffset1.value = String(parameters.offset1);
				this.filletOffset2.value = String(parameters.offset2);
				this.filletFlip.checked = parameters.flip;
				break;
		}
	}

	/** `edges` without those the model no longer has, as after an edit to the sketch they were made from. */
	private withoutMissingEdges(edges: EdgePick[]): EdgePick[] {
		const kept = edges.filter(this.workspace.hasEdge);
		if (kept.length === edges.length) return edges;
		this.droppedEdges += edges.length - kept.length;
		return kept;
	}

	private withDroppedEdges(message: string): string {
		const count = this.droppedEdges;
		if (!count) return message;
		return `${count} ${count === 1 ? 'edge was' : 'edges were'} not found and removed from the selection. ${message}`;
	}

	beginFillet(feature?: FilletFeature): void {
		if (!this.workspace.modelTools.canOpen('fillet', Boolean(feature)) || (this.workspace.tool === 'fillet' && this.filletFeature === feature)) return;
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'fillet';
		this.filletFeature = feature;
		this.filletEdges = [...(feature?.edges ?? this.workspace.selectedEdges.filter(({ edge }) => !('border' in edge)))];
		this.droppedEdges = 0;
		this.filletSettings.reset();
		this.filletTangentChain.checked = feature?.tangentChain ?? true;
		this.filletCornerType.value = feature?.cornerType ?? 'rolling_ball';
		if (feature?.parameters) this.writeFilletParameters(feature.parameters);
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.show(this.filletEdges.length ? 'Set the fillet dimensions, drag the 3D gizmo, or select more edges.' : 'Select edges to fillet.');
		this.workspace.updateInspector();
	}

	pickFilletEdge(target: EdgePick, mode: SelectionMode): void {
		if (this.workspace.documents.isOpening || (this.workspace.tool !== 'fillet' && this.workspace.tool !== 'chamfer' && this.workspace.tool !== 'select')) return;
		if ((this.workspace.tool === 'fillet' || this.workspace.tool === 'chamfer') && this.workspace.modelBuild.filletBaseRevision !== this.workspace.modelBuild.revision) return;
		if (this.workspace.tool !== 'select' && 'border' in target.edge) {
			this.workspace.show('Select edges between two faces. An open edge has only one.', true);
			return;
		}
		const edges = this.workspace.tool === 'fillet' ? this.filletEdges : this.workspace.tool === 'chamfer' ? this.chamferEdges : this.workspace.selectedEdges;
		const exists = edges.some(edge => sameEdgePick(edge, target));
		const next = mode === 'replace' ? [target] : !exists ? [...edges, target]
			: mode === 'toggle' ? edges.filter(edge => !sameEdgePick(edge, target)) : edges;
		if (this.workspace.tool === 'select') {
			this.workspace.selectedEdges = next;
			this.workspace.currentId = undefined;
			this.workspace.selectScenePicks([], true);
		} else if (this.workspace.tool === 'fillet') {
			this.filletEdges = next;
			this.workspace.updateInspector(false);
		} else {
			this.chamferEdges = next;
			this.workspace.updateInspector(false);
		}
	}

	private dispatchFilletPreview(): void {
		if (!this.filletPreviewWanted || this.filletPreviewInFlight || this.filletPreviewTimer !== undefined) return;
		const { request, feature } = this.filletPreviewWanted;
		this.filletPreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'fillet-preview', request, steps: this.workspace.modelBuild.builtSteps, step: feature });
	}

	syncFillet(immediatePreview = false): void {
		const active = this.workspace.tool === 'fillet' && !this.workspace.documents.isOpening;
		const ready = active && this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision && this.workspace.modelBuild.rolledBackFeatureId === this.filletFeature?.id;
		if (ready) {
			const kept = this.withoutMissingEdges(this.filletEdges);
			if (kept !== this.filletEdges && !kept.length) this.workspace.show(this.withDroppedEdges('Select edges to fillet.'));
			this.filletEdges = kept;
		}
		const count = this.filletEdges.length;
		if (active) {
			this.filletRadiusType.blockOptions(type => type === 'variable' && count !== 1 ? 'Select a single edge to vary its radius.' : undefined);
			if (count !== 1 && this.filletRadiusType.value === 'variable') this.filletRadiusType.value = 'constant';
			for (const row of this.filletParameterRows) row.hidden = row.dataset.filletRadiusType !== this.filletRadiusType.value;
		}
		const parameters = this.readFilletParameters();
		const tangentChain = this.filletTangentChain.checked;
		const cornerType = this.filletCornerType.value as FilletCornerType;
		const usable = ready && count > 0 && this.filletEdges.every(this.workspace.hasEdge);

		const nextFrameKey = usable ? JSON.stringify([this.workspace.modelBuild.revision, this.filletFeature?.id, tangentChain, this.filletEdges]) : '';
		if (nextFrameKey !== this.filletFrameKey) {
			this.filletFrameKey = nextFrameKey;
			this.filletFrame = undefined;
			if (nextFrameKey) {
				const request = this.workspace.nextRequest();
				this.filletFrameRequest = request;
				this.workspace.modelWorker.send({ type: 'chamfer-frame', request, steps: this.workspace.modelBuild.builtSteps, edges: this.filletEdges, tangentChain });
			}
		}
		this.workspace.view?.setFilletGizmo(usable && this.filletFrame ? { frame: this.filletFrame, parameters } : undefined);

		const key = usable && validFilletParameters(parameters, count)
			? JSON.stringify([this.workspace.modelBuild.revision, this.filletFeature?.id, parameters, tangentChain, cornerType, this.filletEdges]) : undefined;

		if (key !== this.filletPreviewWanted?.key) {
			window.clearTimeout(this.filletPreviewTimer);
			this.filletPreviewTimer = undefined;
			this.filletPreviewWanted = this.filletPreviewReady = undefined;
			this.filletTangentCount = 0;
			if (key === undefined) {
				if (!this.workspace.previewHold && this.workspace.tool !== 'chamfer') this.workspace.view?.setFilletPreview();
				if (usable) this.workspace.show('Enter valid fillet dimensions.', true);
				else if (ready) this.workspace.show(this.filletEdges.length ? this.missingFilletEdge : this.withDroppedEdges('Select edges to fillet.'), Boolean(this.filletEdges.length));
			} else {
				const feature: FilletFeature = {
					kind: 'fillet', id: this.filletFeature?.id ?? this.workspace.newId(),
					name: this.filletFeature?.name, suppressed: this.filletFeature?.suppressed,
					edges: this.filletEdges, parameters, tangentChain, cornerType,
				};
				this.filletPreviewWanted = { request: this.workspace.nextRequest(), key, feature };
				if (immediatePreview && !this.filletPreviewInFlight) {
					this.dispatchFilletPreview();
				} else {
					this.filletPreviewTimer = window.setTimeout(() => {
						this.filletPreviewTimer = undefined;
						this.dispatchFilletPreview();
					}, 75);
				}
				this.workspace.show('Updating fillet preview…');
			}
		} else if (immediatePreview && this.filletPreviewWanted && !this.filletPreviewInFlight && this.filletPreviewTimer !== undefined) {
			window.clearTimeout(this.filletPreviewTimer);
			this.filletPreviewTimer = undefined;
			this.dispatchFilletPreview();
		}
		if (!active) return;
		setBlocked(this.fillet, this.filletPreviewReady ? undefined
			: !ready ? waitFor.model
			: !count ? 'Select edges to fillet.'
			: !usable ? this.missingFilletEdge
			: !this.filletPreviewWanted ? 'Enter valid fillet dimensions.'
			: this.filletPreviewWanted.failure ?? waitFor.preview);
		this.filletEdgeStatus.textContent = !count ? 'Select in 3D'
			: ready && !usable ? 'Edge unavailable'
				: this.filletTangentCount ? `${count} selected · ${this.filletTangentCount} tangent` : `${count} selected`;
		this.filletEdgeStatus.classList.toggle('empty', !count);
		this.clearFilletEdge.hidden = !count;
	}

	receiveFilletFrame(data: Extract<ModelResult, { type: 'chamfer-frame' }>): void {
		if (data.request !== this.filletFrameRequest || this.workspace.tool !== 'fillet' || this.workspace.documents.isOpening) return;
		this.filletFrame = data.frame ?? undefined;
		this.syncFillet();
	}

	receiveFilletPreview(data: Extract<ModelResult, { type: 'fillet-preview' }>): void {
		this.filletPreviewInFlight = false;
		if (this.filletPreviewWanted?.request !== data.request || this.workspace.tool !== 'fillet' || this.workspace.documents.isOpening) {
			this.dispatchFilletPreview();
			return;
		}
		this.filletPreviewWanted.failure = data.failure;
		this.filletPreviewReady = data.bodies ? this.filletPreviewWanted.feature : undefined;
		this.filletTangentCount = data.chain?.reduce((count, body) => count + body.indices.length, 0) ?? 0;
		this.workspace.view?.setFilletPreview(data.bodies, data.chain);
		this.syncFillet();
		this.workspace.show(data.failure ?? this.withDroppedEdges('Select OK to keep the preview.'), Boolean(data.failure));
	}

	applyFillet(): void {
		const preview = this.filletPreviewReady;
		if (this.workspace.tool !== 'fillet' || this.workspace.documents.isOpening || this.fillet.disabled || !preview) return;
		const updated = { ...preview };
		const previous = this.filletFeature;
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(previous) !== JSON.stringify(updated);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('fillet');
		this.workspace.tool = 'select';
		this.workspace.selectedEdges = this.filletEdges = [];
		this.filletFeature = undefined;
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}

	chamferDetail(parameters: ChamferParameters): string {
		switch (parameters.type) {
			case 'equal_distance': return `${this.workspace.number.format(parameters.distance)} mm`;
			case 'two_distances': return `${this.workspace.number.format(parameters.distance1)} / ${this.workspace.number.format(parameters.distance2)} mm`;
			case 'distance_angle': return `${this.workspace.number.format(parameters.distance)} mm · ${this.workspace.number.format(parameters.angle)}°`;
		}
	}

	private readChamferParameters(): ChamferParameters {
		switch (this.chamferType.value) {
			case 'two_distances':
				return { type: 'two_distances', distance1: this.workspace.fieldNumber(this.chamferDistance1), distance2: this.workspace.fieldNumber(this.chamferDistance2) };
			case 'distance_angle':
				return { type: 'distance_angle', distance: this.workspace.fieldNumber(this.chamferAngleDistance), angle: this.workspace.fieldNumber(this.chamferAngle), flip: this.chamferFlip.checked };
			default:
				return { type: 'equal_distance', distance: this.workspace.fieldNumber(this.chamferDistance) };
		}
	}

	private writeChamferParameters(parameters: ChamferParameters): void {
		this.chamferType.value = parameters.type;
		switch (parameters.type) {
			case 'equal_distance':
				this.chamferDistance.value = String(parameters.distance);
				break;
			case 'two_distances':
				this.chamferDistance1.value = String(parameters.distance1);
				this.chamferDistance2.value = String(parameters.distance2);
				break;
			case 'distance_angle':
				this.chamferAngleDistance.value = String(parameters.distance);
				this.chamferAngle.value = String(parameters.angle);
				this.chamferFlip.checked = parameters.flip;
				break;
		}
	}

	beginChamfer(feature?: ChamferFeature): void {
		if (!this.workspace.modelTools.canOpen('chamfer', Boolean(feature)) || (this.workspace.tool === 'chamfer' && this.chamferFeature === feature)) return;
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'chamfer';
		this.chamferFeature = feature;
		this.chamferEdges = [...(feature?.edges ?? this.workspace.selectedEdges.filter(({ edge }) => !('border' in edge)))];
		this.droppedEdges = 0;
		this.chamferSettings.reset();
		this.chamferTangentChain.checked = feature?.tangentChain ?? true;
		this.chamferCornerType.value = feature?.cornerType ?? 'miter';
		if (feature?.parameters) this.writeChamferParameters(feature.parameters);
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.show(this.chamferEdges.length ? 'Set the chamfer dimensions, drag the 3D gizmo, or select more edges.' : 'Select edges to chamfer.');
		this.workspace.updateInspector();
	}

	private dispatchChamferPreview(): void {
		if (!this.chamferPreviewWanted || this.chamferPreviewInFlight || this.chamferPreviewTimer !== undefined) return;
		const { request, feature } = this.chamferPreviewWanted;
		this.chamferPreviewInFlight = true;
		this.workspace.modelWorker.send({ type: 'chamfer-preview', request, steps: this.workspace.modelBuild.builtSteps, step: feature });
	}

	syncChamfer(immediatePreview = false): void {
		const active = this.workspace.tool === 'chamfer' && !this.workspace.documents.isOpening;
		const ready = active && this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision && this.workspace.modelBuild.rolledBackFeatureId === this.chamferFeature?.id;
		if (ready) {
			const kept = this.withoutMissingEdges(this.chamferEdges);
			if (kept !== this.chamferEdges && !kept.length) this.workspace.show(this.withDroppedEdges('Select edges to chamfer.'));
			this.chamferEdges = kept;
		}
		const count = this.chamferEdges.length;
		if (active) {
			for (const row of this.chamferParameterRows) row.hidden = row.dataset.chamferType !== this.chamferType.value;
		}
		const parameters = this.readChamferParameters();
		const tangentChain = this.chamferTangentChain.checked;
		const cornerType = this.chamferCornerType.value;
		const usable = ready && count > 0 && this.chamferEdges.every(this.workspace.hasEdge);

		const nextFrameKey = usable ? JSON.stringify([this.workspace.modelBuild.revision, this.chamferFeature?.id, tangentChain, this.chamferEdges]) : '';
		if (nextFrameKey !== this.chamferFrameKey) {
			this.chamferFrameKey = nextFrameKey;
			this.chamferFrame = undefined;
			if (nextFrameKey) {
				const request = this.workspace.nextRequest();
				this.chamferFrameRequest = request;
				this.workspace.modelWorker.send({ type: 'chamfer-frame', request, steps: this.workspace.modelBuild.builtSteps, edges: this.chamferEdges, tangentChain });
			}
		}
		this.workspace.view?.setChamferGizmo(usable && this.chamferFrame ? { frame: this.chamferFrame, parameters } : undefined);

		const key = usable && validChamferParameters(parameters)
			? JSON.stringify([this.workspace.modelBuild.revision, this.chamferFeature?.id, parameters, tangentChain, cornerType, this.chamferEdges]) : undefined;

		if (key !== this.chamferPreviewWanted?.key) {
			window.clearTimeout(this.chamferPreviewTimer);
			this.chamferPreviewTimer = undefined;
			this.chamferPreviewWanted = this.chamferPreviewReady = undefined;
			this.chamferTangentCount = 0;
			if (key === undefined) {
				if (!this.workspace.previewHold && this.workspace.tool !== 'fillet') this.workspace.view?.setFilletPreview();
				if (usable) this.workspace.show('Enter valid chamfer dimensions.', true);
				else if (ready) this.workspace.show(this.chamferEdges.length ? this.missingChamferEdge : this.withDroppedEdges('Select edges to chamfer.'), Boolean(this.chamferEdges.length));
			} else {
				const feature: ChamferFeature = {
					kind: 'chamfer', id: this.chamferFeature?.id ?? this.workspace.newId(),
					name: this.chamferFeature?.name, suppressed: this.chamferFeature?.suppressed,
					edges: this.chamferEdges, parameters, tangentChain, cornerType,
				};
				this.chamferPreviewWanted = { request: this.workspace.nextRequest(), key, feature };
				if (immediatePreview && !this.chamferPreviewInFlight) {
					this.dispatchChamferPreview();
				} else {
					this.chamferPreviewTimer = window.setTimeout(() => {
						this.chamferPreviewTimer = undefined;
						this.dispatchChamferPreview();
					}, 75);
				}
				this.workspace.show('Updating chamfer preview…');
			}
		} else if (immediatePreview && this.chamferPreviewWanted && !this.chamferPreviewInFlight && this.chamferPreviewTimer !== undefined) {
			window.clearTimeout(this.chamferPreviewTimer);
			this.chamferPreviewTimer = undefined;
			this.dispatchChamferPreview();
		}
		if (!active) {
			this.chamferFeature = undefined;
			return;
		}
		setBlocked(this.chamfer, this.chamferPreviewReady ? undefined
			: !ready ? waitFor.model
			: !count ? 'Select edges to chamfer.'
			: !usable ? this.missingChamferEdge
			: !this.chamferPreviewWanted ? 'Enter valid chamfer dimensions.'
			: this.chamferPreviewWanted.failure ?? waitFor.preview);
		this.chamferEdgeStatus.textContent = !count ? 'Select in 3D'
			: ready && !usable ? 'Edge unavailable'
				: this.chamferTangentCount ? `${count} selected · ${this.chamferTangentCount} tangent` : `${count} selected`;
		this.chamferEdgeStatus.classList.toggle('empty', !count);
		this.clearChamferEdge.hidden = !count;
	}

	receiveChamferFrame(data: Extract<ModelResult, { type: 'chamfer-frame' }>): void {
		if (data.request !== this.chamferFrameRequest || this.workspace.tool !== 'chamfer' || this.workspace.documents.isOpening) return;
		this.chamferFrame = data.frame ?? undefined;
		this.syncChamfer();
	}

	receiveChamferPreview(data: Extract<ModelResult, { type: 'chamfer-preview' }>): void {
		this.chamferPreviewInFlight = false;
		if (this.chamferPreviewWanted?.request !== data.request || this.workspace.tool !== 'chamfer' || this.workspace.documents.isOpening) {
			this.dispatchChamferPreview();
			return;
		}
		this.chamferPreviewWanted.failure = data.failure;
		this.chamferPreviewReady = data.bodies ? this.chamferPreviewWanted.feature : undefined;
		this.chamferTangentCount = data.chain?.reduce((count, body) => count + body.indices.length, 0) ?? 0;
		this.workspace.view?.setFilletPreview(data.bodies, data.chain);
		this.syncChamfer();
		this.workspace.show(data.failure ?? this.withDroppedEdges('Select OK to keep the preview.'), Boolean(data.failure));
	}

	applyChamfer(): void {
		const preview = this.chamferPreviewReady;
		if (this.workspace.tool !== 'chamfer' || this.workspace.documents.isOpening || this.chamfer.disabled || !preview) return;
		const updated = { ...preview };
		const previous = this.chamferFeature;
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(previous) !== JSON.stringify(updated);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('fillet');
		this.workspace.tool = 'select';
		this.workspace.selectedEdges = this.chamferEdges = [];
		this.chamferFeature = undefined;
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}

	workerFailed(): void {
		this.filletPreviewInFlight = false;
		this.chamferPreviewInFlight = false;
	}
}
