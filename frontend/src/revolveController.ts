import { needsPartialExtent, needsSolid, needsTarget, setBlocked, waitFor } from './blocked';
import { modelPreviewKey } from './modelStepEncoding';
import { button, iconOptions, input, segmented, select, element } from './dom';
import { axisPickSourceIcons } from './icons';
import { faceIndices } from './modelInputs';
import { controlExpression } from './featureParameters';
import type { ModelResult, ModelStep, Point3, RevolutionStep, RevolveAxis, RevolveOperation, SketchPlane } from './modelProtocol';
import { bodyOwner, faceAxisSegment, sketchPoint } from './modelProtocol';
import { reprojectProfile } from './extrudeGizmo';
import { edgeSupports, originAxisLine, solidIdsBefore, revolutionAngles, sketchAxis } from './project';
import type { AxisRef, ExtentType, RevolutionFeature, RevolveDirection } from './project';
import type { AxisPick, AxisPickSource } from './viewport';
import { countProfiles } from './profileSelection';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'addSelectedProfileFaces' | 'addSketchProfiles' | 'bodyOptions' | 'canReferenceProfileFeature' | 'checkpoint'
	| 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureIndexById' | 'fieldNumber'
	| 'findBodyPickForFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'loadProfileSelection'
	| 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'previewHold' | 'primaryScenePick' | 'profileRequestSeq'
	| 'profileSelection' | 'profileSteps' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedBody' | 'selectedEdges' | 'selectedFeatureId' | 'selectedProfileFaces' | 'selectedProfileSources'
	| 'selectedRegions' | 'selectedSketch' | 'selectedSketchLine' | 'show' | 'showProfileHint' | 'sketchPlaneFrame'
	| 'sketchProjection' | 'sketchSession' | 'straightBodyEdge' | 'timelineActiveCount' | 'tool' | 'updateInspector'
	| 'view'
>;

export function revolveAxisSourceControl(id: string) {
	return iconOptions<AxisPickSource>(id, {
		auto: 'Any',
		line: 'Sketch Line',
		edge: 'Body Edge',
		face: 'Body Face',
		origin: 'Origin Axis',
	}, axisPickSourceIcons);
}

export class RevolveController {
	readonly revolveTool = button('revolve-tool');
	readonly revolutionSettings = element<HTMLFormElement>('revolution');
	readonly revolve = button('revolve');
	private readonly revolveProfiles = button('revolve-pick-profiles');
	private readonly revolveAxisPicker = button('revolve-pick-axis');
	readonly revolveAxisSource = revolveAxisSourceControl('revolve-axis-source');
	private readonly revolveAxisSourceRow = element('revolve-axis-source-row');
	private readonly revolveClearProfiles = button('revolve-clear-profiles');
	private readonly revolveClearAxis = button('revolve-clear-axis');
	readonly revolveExtent = segmented<ExtentType>('revolve-extent');
	private readonly revolveDirection = segmented<RevolveDirection>('revolve-direction');
	private readonly revolveAngle = input('revolve-angle');
	private readonly revolveAngle2 = input('revolve-angle-2');
	private readonly revolveOperation = segmented<RevolveOperation>('revolve-operation');
	readonly revolveTarget = select('revolve-target');
	revolveFeatureId: number | undefined;
	revolveAxis: AxisRef | undefined;
	pickingAxis = false;
	revolveOperationManual = false;
	private previousRevolveDirection: RevolveDirection = 'one';
	private previewKey = '';
	private previewRequest = 0;
	private previewTimer: number | undefined;
	private previewInFlight = false;
	private pendingPreview: { request: number; steps: ModelStep[]; step: RevolutionStep } | undefined;
	private revolvePreviewReady = false;
	private revolvePreviewFailure: string | undefined;
	private revolvePreviewFailed = false;

	constructor(private readonly workspace: Workspace) {
		this.revolveTool.onclick = () => this.beginRevolve();
		button('cancel-revolve').onclick = () => this.workspace.chooseSketch(this.workspace.currentId);
		this.revolveProfiles.onclick = () => {
			this.pickingAxis = false;
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		this.revolveAxisPicker.onclick = () => {
			this.pickingAxis = true;
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		this.revolveAxisSource.onchange = () => {
			this.workspace.view?.setAxisPickSource(this.revolveAxisSource.value);
			this.workspace.showProfileHint();
		};
		this.revolveClearProfiles.onclick = () => {
			this.workspace.profileRequestSeq++;
			this.workspace.profileSelection = [];
			this.setRevolveProfileDefaults();
			this.workspace.updateInspector();
			this.workspace.showProfileHint();
		};
		this.revolveClearAxis.onclick = () => {
			this.revolveAxis = undefined;
			this.revolveAxisPicker.click();
		};
		for (const field of [this.revolveAngle, this.revolveAngle2, this.revolveTarget]) field.oninput = () => this.syncRevolve();
		this.revolveExtent.onchange = () => this.syncRevolve();
		this.revolveDirection.onchange = () => {
			const direction = this.revolveDirection.value as RevolveDirection;
			const angle = this.workspace.fieldNumber(this.revolveAngle);
			if (direction === 'symmetric' && angle < 0) {
				const expression = controlExpression(this.revolveAngle);
				this.revolveAngle.value = expression ? `-(${expression})` : String(-angle);
			}
			if (direction === 'two' && this.previousRevolveDirection !== 'two') {
				this.revolveAngle2.value = this.previousRevolveDirection === 'symmetric' ? this.revolveAngle.value : '0';
			}
			this.previousRevolveDirection = direction;
			this.syncRevolve();
		};
		this.revolveOperation.onchange = () => {
			this.revolveOperationManual = true;
			this.syncRevolve();
		};
		this.revolutionSettings.onsubmit = event => {
			event.preventDefault();
			this.applyRevolve();
		};
	}

	handleRevolveAngle(angle: number, angle2: number, commit: boolean): void {
		if (this.workspace.tool !== 'revolve' || !this.workspace.profileSelection.length || !this.revolveAxis) return;
		this.revolveAngle.value = String(angle);
		if (this.revolveDirection.value === 'two') {
			this.revolveAngle2.value = String(angle2);
		}
		this.syncRevolve(commit);
	}

	private revolveParameters() {
		return {
			extent: this.revolveExtent.value as ExtentType,
			direction: this.revolveDirection.value as RevolveDirection,
			angle: this.workspace.fieldNumber(this.revolveAngle),
			angle2: this.workspace.fieldNumber(this.revolveAngle2),
		};
	}

	setRevolveTargets(preferred?: number | null): void {
		const index = this.workspace.featureIndexById(this.revolveFeatureId);
		const candidates = solidIdsBefore(this.workspace.documents.project, index < 0 ? this.workspace.timelineActiveCount() : index, this.workspace.modelBuild);
		this.revolveOperation.blockOptions(op => op !== 'new' && !candidates.length ? needsSolid : undefined);
		if (!candidates.length) this.revolveOperation.value = 'new';
		this.workspace.bodyOptions(this.revolveTarget, candidates, preferred ?? (candidates.length === 1 ? candidates[0] : undefined), 'Choose a target');
	}

	setRevolveProfileDefaults(): void {
		if (this.revolveOperationManual) return;
		const face = this.workspace.profileSelection.find(item => item.kind === 'face');
		this.revolveOperation.value = face ? 'join' : 'new';
		this.setRevolveTargets(face?.bodyId);
	}

	beginRevolve(feature?: RevolutionFeature): void {
		if (!this.workspace.modelTools.canOpen('revolve', Boolean(feature)) || (!feature && this.workspace.tool === 'revolve' && this.revolveFeatureId === undefined)) return;
		const useSelection = !feature && this.workspace.tool === 'select';
		const sketchId = useSelection ? this.workspace.selectedSketch() : undefined;
		const regions = useSelection ? this.workspace.selectedRegions : undefined;
		const preselected = useSelection ? this.workspace.selectedProfileFaces() : [];
		const initialAxis = useSelection ? this.selectedAxis(sketchId) : undefined;
		const sequence = ++this.workspace.profileRequestSeq;
		this.workspace.tool = 'revolve';
		this.workspace.sceneSelection = [];
		this.workspace.currentUnion = undefined;
		this.workspace.selectedFeatureId = this.revolveFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.revolveAxis = feature?.axis ?? initialAxis;
		this.revolveAxisSource.value = 'auto';
		this.workspace.view?.setAxisPickSource('auto');
		this.revolveOperationManual = Boolean(feature);
		this.revolveExtent.value = feature?.extent ?? 'partial';
		this.previousRevolveDirection = feature?.direction ?? 'one';
		this.revolveDirection.value = this.previousRevolveDirection;
		this.revolveAngle.value = String(feature?.angle ?? 360);
		this.revolveAngle2.value = String(feature?.angle2 ?? 0);
		this.workspace.restoreFeatureExpressions(feature);
		this.revolveOperation.value = feature?.operation ?? 'new';
		this.setRevolveTargets(feature?.target ?? preselected[0]?.body);
		const addedProfiles = sketchId !== undefined && regions !== undefined && this.workspace.addSketchProfiles(sketchId, regions);
		this.pickingAxis = !this.revolveAxis && Boolean(addedProfiles || preselected.length);
		this.workspace.updateInspector();
		if (feature) {
			void this.workspace.modelBuild.whenPrepared.then(() => {
				if (sequence !== this.workspace.profileRequestSeq || this.workspace.tool !== 'revolve' || this.revolveFeatureId !== feature.id || this.workspace.documents.isOpening) return;
				return this.workspace.loadProfileSelection(feature, sequence);
			});
		} else if (preselected.length) {
			void this.workspace.addSelectedProfileFaces(preselected);
		}
		this.workspace.showProfileHint();
	}

	/** The axis the selection gives before the tool opens: a line of `sketch`, a round face or one straight edge. */
	selectedAxis(sketch: number | undefined): AxisRef | undefined {
		const { selectedSketchLine, selectedEdges } = this.workspace;
		if (sketch !== undefined && selectedSketchLine !== undefined) return { kind: 'line', sketch, line: selectedSketchLine };
		const face = this.workspace.primaryScenePick()?.face;
		const axis = face === undefined ? undefined : this.workspace.selectedBody()?.faceAxes[face];
		if (axis && !axis.planar) return { kind: 'face', face: axis.key };
		return selectedEdges.length === 1 && this.workspace.straightBodyEdge(selectedEdges[0]) ? { kind: 'edge', ...selectedEdges[0] } : undefined;
	}

	/** The axis a pick in the viewport names, or undefined with the reason shown. */
	axisFromPick(target: AxisPick): AxisRef | undefined {
		if (target.kind === 'line') {
			const sketch = this.workspace.documents.project.sketches.find(sketch => sketch.id === target.sketchId);
			if (!sketch || !sketchAxis(this.workspace.sketchSession.states.get(sketch.id), target.line, this.workspace.sketchProjection(sketch))) return;
			if (sketch.support && !this.workspace.canReferenceProfileFeature(sketch.support.feature)) {
				this.workspace.show('Choose a line supported by an earlier operation.', true);
				return;
			}
			return { kind: 'line', sketch: sketch.id, line: target.line };
		}
		if (target.kind === 'global') return target;
		if (target.kind === 'edge') {
			const { body, edge } = target.pick;
			if (!this.workspace.straightBodyEdge(target.pick)) {
				this.workspace.show('Choose a straight edge for the axis.', true);
				return;
			}
			if (![bodyOwner(body), ...edgeSupports(edge).map(face => face.feature)].every(id => this.workspace.canReferenceProfileFeature(id))) {
				this.workspace.show('Choose an axis edge created by an earlier operation.', true);
				return;
			}
			return { kind: 'edge', body, edge };
		}
		const index = target.pick.face;
		const body = this.workspace.modelBuild.bodies.find(body => body.id === target.pick.body);
		const axis = index === undefined ? undefined : body?.faceAxes[index];
		if (!axis) {
			this.workspace.show('This face has no usable axis. Choose a planar face or a face with an axis of revolution.', true);
			return;
		}
		if (!this.workspace.canReferenceProfileFeature(axis.key.feature)) {
			this.workspace.show('Choose an axis face created by an earlier operation.', true);
			return;
		}
		return { kind: 'face', face: axis.key,
			...(axis.planar ? { intersection: true, ...(target.boundary ? { boundary: target.boundary } : {}) } : {}),
		};
	}

	pickRevolveAxis(target: AxisPick): void {
		if (this.workspace.tool !== 'revolve' || !this.pickingAxis || this.workspace.documents.isOpening) return;
		const axis = this.axisFromPick(target);
		if (!axis) return;
		this.revolveAxis = axis;
		this.workspace.updateInspector();
		this.workspace.showProfileHint();
	}

	/** An axis for the kernel, and the ends of the line that shows it. `plane` holds what turns about it. */
	axisGeometry(ref: AxisRef, plane: SketchPlane | undefined, size = 10): { axis?: RevolveAxis; points?: [Point3, Point3] } {
		if (ref.kind === 'line') {
			const sketch = this.workspace.documents.project.sketches.find(sketch => sketch.id === ref.sketch);
			const frame = sketch && this.workspace.sketchPlaneFrame(sketch);
			const line = sketch && sketchAxis(this.workspace.sketchSession.states.get(ref.sketch), ref.line, this.workspace.sketchProjection(sketch));
			if (!line || !frame) return {};
			const points: [Point3, Point3] = [sketchPoint(frame, line[0]), sketchPoint(frame, line[1])];
			return { axis: { kind: 'line', a: points[0], b: points[1] }, points };
		}
		if (ref.kind === 'global') {
			const axis = originAxisLine(ref.axis);
			const at = (length: number): Point3 => [axis.b[0] * length, axis.b[1] * length, axis.b[2] * length];
			return { axis, points: [at(-size), at(size)] };
		}
		if (ref.kind === 'edge') return { axis: ref, points: this.workspace.straightBodyEdge(ref) };
		for (const body of this.workspace.modelBuild.bodies) {
			const face = faceIndices(body, ref.face).find(index => body.faceAxes[index]);
			if (face === undefined) continue;
			return { axis: ref, points: faceAxisSegment(body.faceAxes[face]!, size, ref.intersection ? plane : undefined, ref.boundary) };
		}
		return { axis: ref };
	}

	private updateRevolveButton(): void {
		const targetRequired = this.revolveOperation.value !== 'new';
		element('revolve-target-row').hidden = !targetRequired;
		setBlocked(this.revolve, this.workspace.documents.isOpening ? waitFor.document
			: !this.workspace.profileSelection.length ? 'Select one or more sketch profiles or planar faces.'
			: !this.revolveAxis ? 'Select the axis of rotation.'
			: !this.revolvePreviewReady ? this.revolvePreviewFailure ?? waitFor.preview
			: targetRequired && !this.revolveTarget.value ? needsTarget : undefined);
	}

	private dispatchRevolvePreview(payload: { request: number; steps: ModelStep[]; step: RevolutionStep }): void {
		this.previewTimer = undefined;
		this.pendingPreview = undefined;
		this.previewInFlight = true;
		this.workspace.modelWorker.send({ type: 'revolve-preview', ...payload });
	}

	syncRevolve(immediatePreview = false): void {
		const active = this.workspace.tool === 'revolve' && !this.workspace.documents.isOpening;
		if (!active) {
			if (this.workspace.tool !== 'surfaceRevolve') this.workspace.view?.setRevolveGizmo(undefined);
			if (this.previewKey && !this.workspace.previewHold) this.workspace.view?.setRevolvePreview(undefined);
			if (this.previewKey || this.revolveAxis || this.revolveFeatureId !== undefined || this.pickingAxis) this.workspace.view?.setRevolveSelection([], []);
			if (this.previewKey) this.previewRequest++;
			window.clearTimeout(this.previewTimer);
			this.previewTimer = undefined;
			this.pendingPreview = undefined;
			this.previewKey = '';
			this.revolvePreviewReady = false;
			this.revolvePreviewFailure = undefined;
			this.revolvePreviewFailed = false;
			this.revolveAxis = undefined;
			this.revolveFeatureId = undefined;
			this.pickingAxis = false;
			return;
		}
		const counts = [countProfiles(this.workspace.profileSelection), Number(Boolean(this.revolveAxis))];
		for (const [index, control] of [this.revolveProfiles, this.revolveAxisPicker].entries()) {
			const count = counts[index];
			control.textContent = count ? `${count} selected` : 'Select';
			control.classList.toggle('empty', count === 0);
			control.setAttribute('aria-pressed', String(index === Number(this.pickingAxis)));
		}
		this.revolveClearProfiles.hidden = !counts[0];
		this.revolveClearAxis.hidden = !counts[1];
		this.revolveAxisSourceRow.hidden = !this.pickingAxis;
		const partial = this.revolveExtent.value === 'partial';
		const twoSides = this.revolveDirection.value === 'two';
		const symmetric = this.revolveDirection.value === 'symmetric';
		element('revolve-angle-row').hidden = this.revolveAngle.disabled = !partial;
		element('revolve-angle-2-row').hidden = this.revolveAngle2.disabled = !partial || !twoSides;
		this.revolveAngle.min = symmetric ? '0' : '-360';
		this.revolveAngle.max = symmetric ? '' : '360';
		this.revolveAngle2.min = '-360';
		this.revolveAngle2.max = '360';
		const parameters = this.revolveParameters();
		element('revolve-angle-label').textContent = twoSides ? 'Angle 1' : 'Angle';
		this.revolveDirection.blocked = partial ? undefined : needsPartialExtent;

		const size = Math.max(10, ...this.workspace.profileSelection.map(item => item.kind === 'profile' ? Math.sqrt(item.region.area) : 0));
		const { axis, points: axisPoints } = this.revolveAxis ? this.axisGeometry(this.revolveAxis, this.workspace.profileSelection[0]?.plane, size) : {};
		const profiles = this.workspace.profileSelection.flatMap(item => item.kind === 'profile'
			? [{ kind: 'profile' as const, sketchId: item.sketchId, regionIndex: item.regionIndex }] : []);
		const faces = this.workspace.profileSelection.flatMap(item => {
			if (item.kind !== 'face') return [];
			const match = this.workspace.findBodyPickForFace(item.face);
			return match ? [match] : [];
		});
		this.workspace.view?.setRevolveSelection(profiles, faces, axisPoints, this.workspace.profileSelection[0]?.plane);
		const angles = revolutionAngles(parameters.extent, parameters.direction, parameters.angle, parameters.angle2);
		const first = this.workspace.profileSelection[0];
		let step: RevolutionStep | undefined;
		if (first && axis && angles) {
			step = {
				kind: 'revolution', id: this.revolveFeatureId ?? this.workspace.newId(),
				support: first.kind === 'face' ? first.face : null, plane: first.kind === 'profile' ? first.plane : undefined,
				profiles: this.workspace.profileSelection.flatMap(item => item.kind === 'profile'
					? [reprojectProfile(item.region.profile, item.plane, first.plane)] : []),
				faces: this.workspace.profileSelection.flatMap(item => item.kind === 'face' ? [item.face] : []),
				axis, ...angles, operation: 'new', target: null,
			};
		}
		const steps = step ? this.workspace.profileSteps() : [];
		const key = step ? modelPreviewKey(steps, step) : '';
		if (key !== this.previewKey) {
			const request = ++this.previewRequest;
			this.previewKey = key;
			this.revolvePreviewReady = false;
			this.revolvePreviewFailure = undefined;
			this.revolvePreviewFailed = false;
			window.clearTimeout(this.previewTimer);
			this.previewTimer = undefined;
			this.pendingPreview = undefined;
			this.workspace.view?.setRevolvePreview(undefined);
			if (step) {
				const payload = { request, steps, step };
				if (this.previewInFlight) {
					this.pendingPreview = payload;
				} else if (immediatePreview === true) {
					this.dispatchRevolvePreview(payload);
				} else {
					this.pendingPreview = payload;
					this.previewTimer = window.setTimeout(() => {
						if (this.pendingPreview && !this.previewInFlight) this.dispatchRevolvePreview(this.pendingPreview);
					}, 100);
				}
			}
		} else if (immediatePreview === true && this.pendingPreview && !this.previewInFlight) {
			window.clearTimeout(this.previewTimer);
			this.dispatchRevolvePreview(this.pendingPreview);
		}
		if (first && axisPoints && partial) {
			const gizmoProfiles = this.workspace.profileSelection.map(item =>
				reprojectProfile(item.kind === 'profile' ? item.region.profile : item.profile, item.plane, first.plane));
			this.workspace.view?.setRevolveGizmo({
				plane: first.plane,
				profiles: gizmoProfiles,
				axisPoints,
				direction: parameters.direction,
				angle: Number.isFinite(parameters.angle) ? parameters.angle : 0,
				angle2: Number.isFinite(parameters.angle2) ? parameters.angle2 : 0,
				operation: this.revolveOperation.value as RevolveOperation,
				previewBlocked: this.revolvePreviewFailed,
			});
		} else {
			this.workspace.view?.setRevolveGizmo(undefined);
		}
		if (!angles && first && this.revolveAxis) {
			this.workspace.show(symmetric ? 'Enter an angle greater than 0°.'
				: twoSides ? 'Enter Angle 1 and Angle 2 between -360° and 360° with a non-zero span.'
				: 'Enter a non-zero angle between -360° and 360°.', true);
		}
		this.updateRevolveButton();
	}

	applyRevolve(): void {
		if (this.workspace.tool !== 'revolve' || this.revolve.disabled || !this.revolveAxis) return;
		const feature = this.workspace.documents.project.features.find((entry): entry is RevolutionFeature =>
			entry.kind === 'revolution' && entry.id === this.revolveFeatureId);
		const operation = this.revolveOperation.value as RevolveOperation;
		const parameters = this.revolveParameters();
		const updated: RevolutionFeature = {
			kind: 'revolution', id: feature?.id ?? this.workspace.newId(),
			...(feature?.name ? { name: feature.name } : {}),
			suppressed: feature?.suppressed,
			sources: this.workspace.selectedProfileSources(), axis: this.revolveAxis, ...parameters,
			angle: Number.isFinite(parameters.angle) ? parameters.angle : 360,
			angle2: Number.isFinite(parameters.angle2) ? parameters.angle2 : 0,
			operation, target: operation === 'new' ? null : Number(this.revolveTarget.value),
		};
		this.workspace.saveFeatureExpressions(updated);
		const changed = JSON.stringify(updated) !== JSON.stringify(feature);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (feature) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(feature)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('revolve');
		this.workspace.tool = 'select';
		this.revolveFeatureId = undefined;
		this.workspace.profileSelection = [];
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(feature ? undefined : updated);
	}

	receiveRevolvePreview(data: Extract<ModelResult, { type: 'revolve-preview' }>): void {
		this.previewInFlight = false;
		if (this.pendingPreview && this.workspace.tool === 'revolve' && !this.workspace.documents.isOpening) {
			window.clearTimeout(this.previewTimer);
			this.dispatchRevolvePreview(this.pendingPreview);
		}
		if (this.workspace.tool !== 'revolve' || data.request !== this.previewRequest || this.workspace.documents.isOpening) return;
		this.revolvePreviewReady = Boolean(data.mesh);
		this.revolvePreviewFailed = Boolean(data.failure);
		this.revolvePreviewFailure = data.failure;
		this.workspace.view?.setRevolvePreview(data.mesh, this.revolveOperation.value as RevolveOperation);
		if (this.revolvePreviewFailed) this.syncRevolve();
		this.updateRevolveButton();
		if (data.failure) this.workspace.show(data.failure, true);
		else this.workspace.showProfileHint();
	}

	workerFailed(): void {
		this.previewInFlight = false;
		this.pendingPreview = undefined;
	}
}
