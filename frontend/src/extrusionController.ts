import { needsSolid, needsTarget, setBlocked, waitFor } from './blocked';
import { button, input, segmented, select, element } from './dom';
import type { ProfileSelectionItem } from './profileSelection';
import type { FaceKey, ModelResult, Operation } from './modelProtocol';
import { validExtrudeDistances, type ExtrudeDirection, type ExtrusionExtents, type ExtrusionStep } from './modelProtocol';
import { reprojectProfile, type ExtrudeSide } from './extrudeGizmo';
import { solidIdsBefore, profileSources } from './project';
import type { ExtrusionFeature, Feature } from './project';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'addSelectedProfileFaces' | 'addSketchProfiles' | 'bodyOptions' | 'checkpoint' | 'currentUnion' | 'documents'
	| 'featureExpressions' | 'featureIndexById' | 'fieldNumber' | 'findBodyPickForFace' | 'history' | 'holdToolPreview'
	| 'insertFeature' | 'loadProfileSelection' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'profileRequestSeq'
	| 'profileSelection' | 'nextRequest' | 'restoreFeatureExpressions' | 'sceneSelection' | 'selectedFeatureId'
	| 'selectedProfileFaces' | 'selectedProfileSources' | 'selectedRegions' | 'selectedSketch' | 'show'
	| 'sketchSession' | 'timelineActiveCount' | 'tool' | 'updateInspector' | 'view'
>;

export class ExtrusionController {
	private readonly depth = input('depth');
	private readonly taperAngle = input('taper-angle');
	private readonly extrudeDirection = segmented<ExtrudeDirection>('extrude-direction');
	private readonly extrudeDistance2 = input('extrude-distance-2');
	private readonly extrudeTaper2 = input('extrude-taper-2');
	private readonly extrudeOffset = input('extrude-offset');
	readonly extrudeProfilesStatus = element('extrude-profiles-status');
	readonly extrudeClearProfiles = button('extrude-clear-profiles');
	private readonly operation = segmented<Operation>('operation');
	readonly extrusionTarget = select('extrusion-target');
	private readonly extrusionTargetRow = element('extrusion-target-row');
	private readonly extrudeOperationStatus = element('extrude-operation-status');
	readonly extrude = button('extrude');
	readonly extrudeTool = button('extrude-tool');
	readonly extrusionSettings = element<HTMLFormElement>('extrusion');
	extrudeFeatureId: number | undefined;
	private extrudeOperationManual = false;
	private extrusionCheck: { key: string; request: number; step: ExtrusionStep; done: boolean; failed?: boolean } | undefined;
	private extrusionCheckInFlight = false;
	private extrusionCheckTimer: number | undefined;
	readonly extrudeDragHint = 'Drag an arrow for distance or a semicircle handle for taper angle.';
	readonly currentExtrusion = () => this.workspace.documents.project.features.find((feature): feature is ExtrusionFeature =>
		feature.kind === 'extrusion' && feature.id === this.extrudeFeatureId);

	constructor(private readonly workspace: Workspace) {
		this.extrudeTool.onclick = this.beginNewExtrude.bind(this);
		button('cancel-extrude').onclick = () => {
			this.workspace.profileRequestSeq++;
			this.extrudeFeatureId = undefined;
			this.workspace.profileSelection = [];
			this.workspace.tool = 'select';
			this.workspace.updateInspector();
		};
		this.extrudeClearProfiles.onclick = () => {
			if (this.workspace.tool !== 'extrude') return;
			this.workspace.profileRequestSeq++;
			this.workspace.profileSelection = [];
			this.workspace.updateInspector();
			this.workspace.show('Selection cleared. Select profiles or planar faces on any plane.');
		};
		for (const control of [this.depth, this.taperAngle, this.extrudeDistance2, this.extrudeTaper2, this.extrudeOffset]) {
			control.oninput = this.syncExtrusionInputs.bind(this);
			control.onchange = this.syncExtrusionInputs.bind(this);
		}
		this.extrudeDirection.onchange = this.syncExtrusionInputs.bind(this);
		this.extrusionTarget.onchange = this.syncExtrusionInputs.bind(this);
		this.operation.onchange = () => {
			this.extrudeOperationManual = true;
			this.syncExtrusionInputs();
		};
		this.extrusionSettings.onsubmit = event => { event.preventDefault(); this.applyExtrusion(); };
	}

	syncExtrudeGizmo(): void {
		if (!this.workspace.view || this.workspace.tool === 'surfaceExtrude') return;
		if (this.workspace.tool !== 'extrude' || !this.workspace.profileSelection.length || this.workspace.documents.isOpening) {
			this.workspace.view.setExtrudeGizmo(undefined);
			if (this.workspace.tool !== 'move' && this.workspace.tool !== 'construct' && this.workspace.tool !== 'section' && this.workspace.tool !== 'emboss') this.workspace.view.setTransformGizmo(undefined);
			return;
		}
		const basePlane = this.workspace.profileSelection[0].plane;
		const profiles = this.workspace.profileSelection.map(item =>
			reprojectProfile(item.kind === 'profile' ? item.region.profile : item.profile, item.plane, basePlane));
		const selectedProfiles = this.workspace.profileSelection
			.filter((item): item is Extract<ProfileSelectionItem, { kind: 'profile' }> => item.kind === 'profile')
			.map(item => ({ sketchId: item.sketchId, regionIndex: item.regionIndex }));
		const selectedFaces = this.workspace.profileSelection.flatMap(item => {
			if (item.kind !== 'face') return [];
			const match = this.workspace.findBodyPickForFace(item.face);
			return match ? [match] : [];
		});
		this.workspace.view.setExtrudeGizmo({
			plane: basePlane,
			profiles,
			direction: this.extrudeDirection.value as ExtrudeDirection,
			signedDistance: this.workspace.fieldNumber(this.depth) || 0,
			distance2: Math.max(0, this.workspace.fieldNumber(this.extrudeDistance2) || 0),
			taperAngle: Math.max(-89, Math.min(89, this.workspace.fieldNumber(this.taperAngle) || 0)),
			taperAngle2: Math.max(-89, Math.min(89, this.workspace.fieldNumber(this.extrudeTaper2) || 0)),
			offset: this.workspace.fieldNumber(this.extrudeOffset) || 0,
			operation: this.operation.value as Operation,
			selectedProfiles,
			selectedFaces,
		});
	}

	setDefaultsForFirstExtrudePick(preferredBodyId: number | undefined): void {
		if (this.extrudeFeatureId !== undefined) return;
		const candidates = this.extrusionTargets();
		if (!this.extrudeOperationManual) {
			this.operation.value = candidates.length ? 'join' : 'new';
		}
		const target = preferredBodyId && candidates.includes(preferredBodyId)
			? preferredBodyId
			: candidates.length === 1 ? candidates[0] : undefined;
		this.setExtrusionTargets(candidates, target);
	}

	handleExtrudeDistance(side: ExtrudeSide, distance: number): void {
		if (this.workspace.tool !== 'extrude' || !this.workspace.profileSelection.length) return;
		if (side === 2 && this.extrudeDirection.value !== 'two') return;
		const field = side === 1 ? this.depth : this.extrudeDistance2;
		const value = side === 1 ? distance : Math.max(0, distance);
		field.value = String(Math.round(value * 1000) / 1000);
		this.syncExtrusionInputs();
	}

	handleExtrudeTaper(side: ExtrudeSide, angle: number): void {
		if (this.workspace.tool !== 'extrude' || !this.workspace.profileSelection.length) return;
		const field = side === 1 ? this.taperAngle : this.extrudeTaper2;
		field.value = String(angle);
		this.syncExtrusionInputs();
	}

	private extrudeInputsValid(): boolean {
		const twoSides = this.extrudeDirection.value === 'two';
		return validExtrudeDistances(this.workspace.fieldNumber(this.depth), twoSides ? this.workspace.fieldNumber(this.extrudeDistance2) : 0)
			&& Number.isFinite(this.workspace.fieldNumber(this.taperAngle))
			&& (!twoSides || (Number.isFinite(this.workspace.fieldNumber(this.extrudeTaper2)) ))
			&& Number.isFinite(this.workspace.fieldNumber(this.extrudeOffset));
	}

	private autoExtrudeOperation(): boolean {
		return this.workspace.tool === 'extrude' && !this.workspace.documents.isOpening && !this.extrudeOperationManual && this.extrudeFeatureId === undefined
			&& this.workspace.profileSelection.length > 0 && this.extrusionTarget.options.length > 1;
	}

	syncExtrudeOperation(): void {
		const first = this.workspace.profileSelection[0];
		if (!first || !this.autoExtrudeOperation() || !this.extrudeInputsValid() || this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) {
			this.extrusionCheck = undefined;
			window.clearTimeout(this.extrusionCheckTimer);
			this.extrusionCheckTimer = undefined;
			return;
		}
		const step: ExtrusionStep = {
			kind: 'extrusion', id: this.workspace.newId(), support: null, plane: first.plane, profile: null, sides: [], target: null,
			profiles: this.workspace.profileSelection.flatMap(item => item.kind === 'profile'
				? [reprojectProfile(item.region.profile, item.plane, first.plane)] : []),
			faces: this.workspace.profileSelection.flatMap(item => item.kind === 'face' ? [item.face] : []),
			...this.readExtrusionExtents(),
			operation: this.workspace.fieldNumber(this.depth) < 0 ? 'cut' : 'join',
			reverse: false,
		};
		const key = JSON.stringify([this.workspace.modelBuild.buildSequence, step]);
		if (this.extrusionCheck?.key === key) return;
		this.extrusionCheck = { key, request: this.workspace.nextRequest(), step, done: false };
		window.clearTimeout(this.extrusionCheckTimer);
		this.extrusionCheckTimer = window.setTimeout(() => {
			this.extrusionCheckTimer = undefined;
			this.dispatchExtrusionCheck();
		}, 80);
	}

	private dispatchExtrusionCheck(): void {
		if (this.extrusionCheckInFlight || !this.extrusionCheck || this.extrusionCheck.done) return;
		this.extrusionCheckInFlight = true;
		this.workspace.modelWorker.send({ type: 'extrusion-targets', request: this.extrusionCheck.request, steps: this.workspace.modelBuild.builtSteps, step: this.extrusionCheck.step });
	}

	receiveExtrusionTargets(data: Extract<ModelResult, { type: 'extrusion-targets' }>): void {
		this.extrusionCheckInFlight = false;
		if (this.extrusionCheck?.request !== data.request) {
			if (this.extrusionCheckTimer === undefined) this.dispatchExtrusionCheck();
			return;
		}
		this.extrusionCheck.done = true;
		this.extrusionCheck.failed = !data.result;
		if (data.result) {
			const { operation: next, targets } = data.result;
			this.operation.value = next;
			if (targets.length && !targets.includes(Number(this.extrusionTarget.value))) {
				this.extrusionTarget.value = targets.length === 1 ? String(targets[0]) : '';
			}
			this.syncExtrudeGizmo();
		}
		this.updateExtrudeButton();
	}

	updateExtrudeButton(): void {
		const targetRequired = this.operation.value !== 'new';
		this.extrusionTargetRow.hidden = !targetRequired;
		const twoSides = this.extrudeDirection.value === 'two';
		element('extrude-distance-label').textContent = twoSides ? 'Distance 1' : 'Distance';
		element('extrude-taper-label').textContent = twoSides ? 'Taper Angle 1' : 'Taper Angle';
		element('extrude-distance-2-row').hidden = this.extrudeDistance2.disabled = !twoSides;
		element('extrude-taper-2-row').hidden = this.extrudeTaper2.disabled = !twoSides;
		const checking = this.autoExtrudeOperation() && this.extrudeInputsValid()
			&& (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence || this.extrusionCheck?.done === false);
		this.extrudeOperationStatus.textContent = checking ? 'Checking for intersecting bodies…'
			: this.extrusionCheck?.failed ? 'Could not choose an operation automatically. Choose an operation.' : '';
		this.extrudeOperationStatus.hidden = !this.extrudeOperationStatus.textContent;
		setBlocked(this.extrude, this.workspace.documents.isOpening ? waitFor.document
			: !this.workspace.profileSelection.length ? 'Select one or more sketch profiles or planar faces.'
			: !this.extrudeInputsValid() ? 'Enter a distance other than zero, and valid angles and offset.'
			: checking ? 'Wait for the check for intersecting bodies.'
			: targetRequired && this.extrusionTarget.value === '' ? needsTarget : undefined);
	}

	extrusionTargets(): number[] {
		const index = this.workspace.featureIndexById(this.extrudeFeatureId);
		return solidIdsBefore(this.workspace.documents.project, index < 0 ? this.workspace.timelineActiveCount() : index, this.workspace.modelBuild);
	}

	setExtrusionTargets(candidates: number[], target: number | null | undefined): void {
		this.operation.blockOptions(op => op !== 'new' && !candidates.length ? needsSolid : undefined);
		if (!candidates.length) this.operation.value = 'new';
		this.workspace.bodyOptions(this.extrusionTarget, candidates, target, 'Choose a target');
	}

	private beginNewExtrude(): void {
		if (!this.workspace.modelTools.canOpen('extrude') || (this.workspace.tool === 'extrude' && this.extrudeFeatureId === undefined)) return;
		const sketchId = this.workspace.selectedSketch();
		const regions = this.workspace.selectedRegions;
		const preselected = this.workspace.selectedProfileFaces();
		this.workspace.profileRequestSeq++;
		this.workspace.tool = 'extrude';
		this.workspace.sceneSelection = [];
		this.workspace.selectedFeatureId = undefined;
		this.workspace.currentUnion = undefined;
		this.extrudeFeatureId = undefined;
		this.workspace.profileSelection = [];
		this.depth.value = this.depth.defaultValue;
		this.extrudeDirection.value = 'one';
		this.extrudeDistance2.value = this.extrudeDistance2.defaultValue;
		this.extrudeTaper2.value = this.extrudeTaper2.defaultValue;
		this.extrudeOffset.value = this.extrudeOffset.defaultValue;
		this.extrudeOperationManual = false;
		this.taperAngle.value = this.taperAngle.defaultValue;
		const candidates = this.extrusionTargets();
		this.operation.value = candidates.length ? 'join' : 'new';
		this.setExtrusionTargets(candidates, candidates.length === 1 ? candidates[0] : undefined);
		const addedProfiles = sketchId !== undefined && regions !== undefined && this.workspace.addSketchProfiles(sketchId, regions);
		this.workspace.updateInspector();
		if (addedProfiles) {
			this.workspace.show(this.extrudeDragHint);
		} else if (preselected.length) {
			this.workspace.show('Reading selected faces…');
			void this.workspace.addSelectedProfileFaces(preselected);
		} else {
			this.workspace.show('Select one or more sketch profiles or planar faces on the same plane.');
		}
	}

	async editExtrusionFeature(feature: ExtrusionFeature): Promise<void> {
		const seq = ++this.workspace.profileRequestSeq;
		this.workspace.tool = 'extrude';
		this.workspace.sceneSelection = [];
		this.workspace.selectedFeatureId = feature.id;
		this.workspace.currentUnion = undefined;
		this.extrudeFeatureId = feature.id;
		this.workspace.profileSelection = [];
		this.extrudeOperationManual = true;
		const isNegative = (feature.operation === 'cut') !== feature.reverse;
		this.depth.value = String(isNegative ? -feature.depth : feature.depth);
		this.taperAngle.value = String(feature.taperAngle ?? 0);
		this.extrudeDirection.value = feature.direction ?? 'one';
		this.extrudeDistance2.value = String(feature.depth2 ?? 0);
		this.extrudeTaper2.value = String(feature.taperAngle2 ?? 0);
		this.extrudeOffset.value = String(feature.offset ?? 0);
		this.workspace.restoreFeatureExpressions(feature);
		const candidates = this.extrusionTargets();
		this.operation.value = feature.operation;
		this.setExtrusionTargets(candidates, feature.target);
		this.workspace.updateInspector();
		await this.workspace.modelBuild.whenPrepared;
		if (seq !== this.workspace.profileRequestSeq || this.workspace.tool !== 'extrude' || this.extrudeFeatureId !== feature.id || this.workspace.documents.isOpening) return;
		await this.workspace.loadProfileSelection(feature, seq);
	}

	private readExtrusionExtents(): ExtrusionExtents {
		const taper = this.workspace.fieldNumber(this.taperAngle);
		const direction = this.extrudeDirection.value as ExtrudeDirection;
		const taper2 = this.workspace.fieldNumber(this.extrudeTaper2);
		return {
			depth: Math.abs(this.workspace.fieldNumber(this.depth)),
			taperAngle: Math.abs(taper) >= 1e-6 ? taper : undefined,
			direction: direction === 'one' ? undefined : direction,
			depth2: direction === 'two' ? this.workspace.fieldNumber(this.extrudeDistance2) || undefined : undefined,
			taperAngle2: direction === 'two' && Math.abs(taper2) >= 1e-6 ? taper2 : undefined,
			offset: this.workspace.fieldNumber(this.extrudeOffset) || undefined,
		};
	}

	applyExtrusion(): void {
		if (!this.workspace.profileSelection.length || this.extrude.disabled) return;
		const op = this.operation.value as Operation;
		const extents = this.readExtrusionExtents();
		const reverseDir = (this.workspace.fieldNumber(this.depth) < 0) !== (op === 'cut');
		const target = op === 'new' ? null : Number(this.extrusionTarget.value);
		const sources = this.workspace.selectedProfileSources();
		const first = sources[0];
		const primaryFields = first.kind === 'sketch'
			? { sketch: first.sketch, face: undefined as FaceKey | undefined, region: first.region }
			: { sketch: null as number | null, face: first.face, region: null };
		const extraSources = sources.length > 1 ? sources : undefined;
		const feature = this.currentExtrusion();

		const expressions = this.workspace.featureExpressions({ ...(feature ?? { kind: 'extrusion', id: 0, region: null }),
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
				const before = this.workspace.checkpoint();
				Object.assign(feature, {
					...primaryFields,
					sources: extraSources,
					operation: op,
					target,
					...extents,
					reverse: reverseDir,
					expressions,
				});
				this.workspace.history.record(before);
			}
			this.workspace.selectedFeatureId = feature.id;
		} else {
			const before = this.workspace.checkpoint();
			const id = this.workspace.newId();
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
			this.workspace.insertFeature(created);
			this.workspace.history.record(before);
			this.workspace.selectedFeatureId = id;
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('extrude');
		this.workspace.tool = 'select';
		this.extrudeFeatureId = undefined;
		this.workspace.profileSelection = [];
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(feature ? undefined : created);
	}

	private syncExtrusionInputs(): void {
		this.syncExtrudeOperation();
		this.updateExtrudeButton();
		this.syncExtrudeGizmo();
	}

	workerFailed(): void {
		this.extrusionCheckInFlight = false;
	}
}
