import { needsTarget, savedObjectType, setBlocked, waitFor } from './blocked';
import { planeFromNormal } from './construction';
import type { ConstructionDisplay } from './constructionGizmo';
import { copiedGeometry, reflectionMatrix, transformConstructionGeometry, constructionItemFromGeometry, type CopiedGeometry } from './patternConstruction';
import { copiesConstruction, initialPatternSelection, patternObjectControl, splineCopyRefusal, toggleFace, toggleId, type PatternSelection } from './patternObjects';
import { patternableFeatureIds, resolveFeatureFaces } from './patternFeatures';
import { datumFrame, faceIndices, mirrorStep } from './modelInputs';
import type { BodyPick, MirrorOperation, MirrorPlane, MirrorStep, ModelResult } from './modelProtocol';
import { withCopyNames, type MirrorFeature } from './project';
import { type PlanePickTarget } from './viewport';
import { button, element, segmented, select } from './dom';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'bodyOptions' | 'checkpoint' | 'constructionEntry' | 'constructionResolver' | 'currentId' | 'currentUnion'
	| 'documents' | 'hasFace' | 'history' | 'holdToolPreview' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker'
	| 'newId' | 'nextRequest' | 'previewHold' | 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks'
	| 'sceneSelection' | 'selectedBodyIds' | 'selectedEdges' | 'selectedFeatureId' | 'show' | 'sketchSession'
	| 'timeline' | 'timelineActiveCount' | 'selectedConstructionId' | 'selectedFaceRefs' | 'featureName' | 'refreshConstruction'
	| 'tool' | 'updateInspector' | 'view'
>;

export class MirrorController {
	readonly mirrorTool = button('mirror-tool');
	readonly mirrorSettings = element<HTMLFormElement>('mirror-settings');
	private readonly mirrorObject = patternObjectControl('mirror-object');
	private readonly operationRow = element('mirror-operation-row');
	private constructionPreview: (ConstructionDisplay & { geometry: CopiedGeometry })[] = [];
	private readonly mirrorPickObjects = button('mirror-pick-objects');
	private readonly mirrorClearObjects = button('mirror-clear-objects');
	private readonly mirrorPickPlane = button('mirror-pick-plane');
	private readonly mirrorClearPlane = button('mirror-clear-plane');
	private readonly mirrorOperation = segmented<MirrorOperation>('mirror-operation');
	private readonly mirrorTargetRow = element('mirror-target-row');
	private readonly mirrorTarget = select('mirror-target');
	private readonly mirrorStatus = element('mirror-preview-status');
	readonly mirrorButton = button('mirror');
	readonly missingMirrorPlane = 'A mirror object or plane is missing or ambiguous. Select it again.';

	mirrorEdit: PatternSelection & {
		feature?: MirrorFeature;
		plane?: MirrorFeature['plane'];
		pickingPlane: boolean;
		target?: number | null;
	} | undefined;

	private mirrorPreview: {
		key: string;
		request: number;
		step: MirrorStep;
		ready?: boolean;
		failure?: string;
	} | undefined;

	private inFlight = false;

	constructor(private readonly workspace: Workspace) {
		this.mirrorTool.onclick = () => this.beginMirror();
		button('cancel-mirror').onclick = () => this.cancelMirror();
		this.mirrorObject.onchange = () => {
			const edit = this.mirrorEdit;
			if (!edit || edit.feature) return;
			edit.object = this.mirrorObject.value;
			edit.pickingPlane = false;
			this.workspace.updateInspector(false);
		};
		this.mirrorPickObjects.onclick = () => {
			if (this.mirrorEdit) this.mirrorEdit.pickingPlane = false;
			this.workspace.updateInspector(false);
		};
		this.mirrorPickPlane.onclick = () => {
			if (this.mirrorEdit) this.mirrorEdit.pickingPlane = true;
			this.workspace.updateInspector(false);
		};
		this.mirrorClearObjects.onclick = () => {
			if (this.mirrorEdit) {
				const edit = this.mirrorEdit;
				if (edit.object === 'construction') edit.constructionIds = [];
				else edit[edit.object] = [];
				this.mirrorEdit.pickingPlane = false;
			}
			this.workspace.updateInspector(false);
		};
		this.mirrorClearPlane.onclick = () => {
			if (this.mirrorEdit) {
				this.mirrorEdit.plane = undefined;
				this.mirrorEdit.pickingPlane = true;
			}
			this.workspace.updateInspector(false);
		};
		this.mirrorOperation.onchange = () => this.syncMirror();
		this.mirrorTarget.onchange = () => {
			if (this.mirrorEdit) this.mirrorEdit.target = this.mirrorTarget.value ? Number(this.mirrorTarget.value) : null;
			this.syncMirror();
		};
		this.mirrorSettings.onsubmit = event => {
			event.preventDefault();
			this.applyMirror();
		};
	}

	beginMirror(feature?: MirrorFeature): void {
		if (!this.workspace.modelTools.canOpen('mirror', Boolean(feature))
			|| (this.workspace.tool === 'mirror' && this.mirrorEdit?.feature === feature)) return;
		const hasBodies = this.workspace.modelTools.contents().bodies > 0;
		const { selection, hasPreselected } = initialPatternSelection(this.workspace, hasBodies, feature);
		this.mirrorEdit = {
			feature,
			...selection,
			plane: feature?.plane,
			pickingPlane: hasPreselected,
			target: feature?.target,
		};
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedEdges = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.tool = 'mirror';
		this.mirrorSettings.reset();
		this.mirrorObject.value = selection.object;
		this.mirrorObject.blocked = feature && savedObjectType;
		this.mirrorOperation.value = feature?.operation ?? 'new';
		this.workspace.updateInspector();
	}

	cancelMirror(): void {
		this.workspace.tool = 'select';
		if (this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision) {
			this.workspace.show('Part built.');
		}
		this.workspace.updateInspector();
	}

	private baseReady(): boolean {
		if (this.workspace.tool !== 'mirror' || this.workspace.documents.isOpening) return false;
		if (this.mirrorEdit?.object === 'construction') return true;
		if (this.workspace.modelBuild.preparedSequence !== this.workspace.modelBuild.buildSequence) return false;
		return this.mirrorEdit?.feature
			? this.workspace.modelBuild.rolledBackFeatureId === this.mirrorEdit.feature.id
				&& this.workspace.modelBuild.filletBaseRevision === this.workspace.modelBuild.revision
			: this.workspace.modelBuild.solidRevision === this.workspace.modelBuild.revision;
	}

	pickMirrorBody(id: number): void {
		const edit = this.mirrorEdit;
		if (!edit || edit.object !== 'bodies' || edit.pickingPlane || !this.baseReady() || !this.workspace.modelBuild.bodies.some(body => body.id === id)) return;
		edit.bodies = toggleId(edit.bodies, id);
		this.workspace.updateInspector(false);
	}

	selectedFeatureIds(): readonly number[] {
		return this.mirrorEdit?.object === 'features' ? this.mirrorEdit.features : [];
	}

	patternableFeatureIds(): Set<number> {
		return patternableFeatureIds(this.workspace.documents.project.features, this.workspace.timelineActiveCount(), this.workspace.modelBuild.bodies, this.mirrorEdit?.feature);
	}

	pickFeature(id: number): void {
		const edit = this.mirrorEdit;
		if (!edit || edit.pickingPlane || edit.object !== 'features' || !this.baseReady() || !this.patternableFeatureIds().has(id)) return;
		edit.features = toggleId(edit.features, id);
		this.workspace.updateInspector(false);
	}

	pickFace(pick: BodyPick): void {
		const edit = this.mirrorEdit;
		if (!edit || edit.pickingPlane || !this.baseReady() || pick.face === undefined) return;
		const face = this.workspace.modelBuild.bodies.find(body => body.id === pick.body)?.faceKeys[pick.face];
		if (!face) return;
		if (edit.object === 'features') this.pickFeature(face.feature);
		else if (edit.object === 'faces') {
			edit.faces = toggleFace(edit.faces, { body: pick.body, face });
			this.workspace.updateInspector(false);
		}
	}

	selectedConstructionIds(): readonly number[] {
		return this.mirrorEdit?.object === 'construction' ? this.mirrorEdit.constructionIds : [];
	}

	previewConstructionItems(): readonly ConstructionDisplay[] {
		return this.constructionPreview;
	}

	pickConstruction(id: number): void {
		const edit = this.mirrorEdit;
		const item = this.workspace.constructionEntry(id);
		if (!edit || !item) return;
		if (edit.pickingPlane || edit.object !== 'construction') {
			this.pickMirrorPlane({ kind: 'construction', id });
			return;
		}
		if (!copiesConstruction(item)) return this.workspace.show(splineCopyRefusal);
		edit.constructionIds = toggleId(edit.constructionIds, id);
		this.workspace.updateInspector(false);
	}

	pickMirrorPlane(target: PlanePickTarget): void {
		const edit = this.mirrorEdit;
		if (!edit || !this.baseReady()) return;
		let plane: MirrorFeature['plane'];
		if (target.kind === 'plane') {
			plane = { kind: 'datum', axis: target.axis };
		} else if (target.kind === 'construction') {
			const item = this.workspace.constructionEntry(target.id);
			const geometry = item && this.workspace.constructionResolver().item(item.id)?.geometry;
			if (geometry?.kind !== 'plane') return;
			plane = { kind: 'construction', id: target.id };
		} else {
			const { body, face: index } = target.pick;
			const summary = this.workspace.modelBuild.bodies.find(entry => entry.id === body);
			const face = index === undefined ? undefined : summary?.faceKeys[index];
			if (!face) return;
			plane = { kind: 'face', body, face };
		}
		edit.plane = plane;
		edit.pickingPlane = false;
		this.workspace.updateInspector(false);
	}

	private syncPreview(step?: MirrorStep): void {
		if (!step) {
			this.mirrorPreview = undefined;
			if (!this.workspace.previewHold) this.workspace.view?.setMirrorPreview();
			return;
		}
		const key = JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (this.mirrorPreview?.key !== key) {
			this.mirrorPreview = { key, step, request: this.workspace.nextRequest() };
			if (!this.workspace.previewHold) this.workspace.view?.setMirrorPreview();
		}
		if (this.inFlight || this.mirrorPreview.ready !== undefined) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({
			type: 'mirror-preview',
			request: this.mirrorPreview.request,
			steps: this.workspace.modelBuild.builtSteps,
			step,
		});
	}

	receiveMirrorPreview(data: Extract<ModelResult, { type: 'mirror-preview' }>): void {
		this.inFlight = false;
		if (this.mirrorPreview?.request === data.request && this.workspace.tool === 'mirror' && !this.workspace.documents.isOpening) {
			this.mirrorPreview.ready = Boolean(data.bodies?.length);
			this.mirrorPreview.failure = data.failure;
			const existing = new Set(this.workspace.modelBuild.bodies.map(body => body.id));
			const hiddenBodies = this.mirrorPreview.step.object === 'bodies' && this.mirrorPreview.step.operation === 'new'
				? []
				: (data.bodies ?? []).map(body => body.id).filter(id => existing.has(id));
			this.workspace.view?.setMirrorPreview(data.bodies, hiddenBodies);
		}
		this.syncMirror();
	}

	syncMirror(): void {
		const edit = this.workspace.tool === 'mirror' && !this.workspace.documents.isOpening ? this.mirrorEdit : undefined;
		if (!edit && !this.mirrorEdit) return;
		if (!edit) {
			this.mirrorEdit = undefined;
			this.constructionPreview = [];
			this.workspace.view?.setMirrorState(undefined, undefined);
			this.syncPreview();
			return;
		}

		const ready = this.baseReady();
		const isBodies = edit.object === 'bodies';
		const isConstruction = edit.object === 'construction';
		const resolver = isConstruction || edit.plane?.kind === 'construction' ? this.workspace.constructionResolver() : undefined;
		const ref = edit.plane;
		const geometry = ref?.kind === 'construction' ? resolver?.item(ref.id)?.geometry : undefined;
		const plane: MirrorPlane | undefined = ref?.kind !== 'construction' ? ref
			: geometry?.kind === 'plane' ? { kind: 'frame', plane: geometry.plane } : undefined;
		const planeFace = plane?.kind === 'face' ? this.workspace.resolveFacePicks([plane])[0] : undefined;
		const planeFrame = plane?.kind === 'datum' ? datumFrame({ axis: plane.axis, offset: 0 })
			: plane?.kind === 'frame' ? plane.plane : undefined;

		const candidates = this.workspace.modelBuild.bodies.map(body => body.id);
		const resolved = resolveFeatureFaces(this.workspace.modelBuild.bodies, this.selectedFeatureIds());
		this.workspace.view?.setMirrorState(planeFace, planeFrame, edit.object === 'faces' ? this.workspace.resolveFacePicks(edit.faces) : resolved.faces);
		const allowed = edit.object === 'features' ? this.patternableFeatureIds() : undefined;
		const missingObject = ready && (isBodies ? edit.bodies.some(id => !candidates.includes(id))
			: edit.object === 'faces' ? edit.faces.some(face => !this.workspace.hasFace(face))
			: edit.object === 'features' ? resolved.missing.size > 0 || edit.features.some(id => !allowed?.has(id))
			: edit.constructionIds.some(id => !resolver?.item(id)));
		const count = edit.object === 'construction' ? edit.constructionIds.length : edit[edit.object].length;
		const missingPlane = ready && Boolean(ref && (!plane || (plane.kind === 'face' && !this.workspace.hasFace(plane))));
		this.operationRow.hidden = !isBodies;
		const operation = (isBodies ? this.mirrorOperation.value : 'new') as MirrorOperation;
		const targetRequired = isBodies && operation !== 'new';
		const targetCandidates = candidates.filter(id => !edit.bodies.includes(id));
		const showTarget = targetRequired && targetCandidates.length > 0;
		this.mirrorTargetRow.hidden = !showTarget;
		const preferredTarget = edit.target != null && targetCandidates.includes(edit.target)
			? edit.target : targetCandidates[0];
		if (showTarget) {
			this.workspace.bodyOptions(this.mirrorTarget, targetCandidates, preferredTarget, 'Choose a target');
		}
		const target = showTarget && this.mirrorTarget.value ? Number(this.mirrorTarget.value) : null;
		const canPreview = ready && !missingObject && !missingPlane && count > 0 && plane !== undefined && (!showTarget || target !== null);

		this.syncPreview(canPreview && edit.object !== 'construction' ? withCopyNames<MirrorStep>({
			kind: 'mirror',
			id: edit.feature?.id ?? this.workspace.newId(),
			object: edit.object,
			bodies: isBodies ? edit.bodies : [],
			faces: edit.object === 'faces' ? edit.faces : [],
			features: edit.object === 'features' ? edit.features : [],
			plane,
			operation,
			...(target !== null ? { target } : {}),
		}, edit.feature) : undefined);

		const copies: typeof this.constructionPreview = [];
		if (canPreview && isConstruction) {
			const body = plane.kind === 'face' ? this.workspace.modelBuild.bodies.find(entry => entry.id === plane.body) : undefined;
			const [face] = body && plane.kind === 'face' ? faceIndices(body, plane.face) : [];
			const axis = face === undefined ? undefined : body?.faceAxes[face];
			const frame = planeFrame ?? (axis?.planar ? planeFromNormal(axis.origin, axis.direction) : undefined);
			if (frame) {
				const matrix = reflectionMatrix(frame);
				for (const id of edit.constructionIds) {
					const source = copiedGeometry(resolver?.item(id));
					const item = this.workspace.constructionEntry(id);
					if (source && item) copies.push({ id: -id, name: item.name,
						geometry: transformConstructionGeometry(source, matrix), selected: false, reference: false });
				}
			}
		}
		if (JSON.stringify(copies) !== JSON.stringify(this.constructionPreview)) {
			this.constructionPreview = copies;
			this.workspace.refreshConstruction();
		}

		const single = edit.object === 'features' && count === 1
			? this.workspace.documents.project.features.find(item => item.id === edit.features[0]) : undefined;
		this.mirrorPickObjects.textContent = !count ? 'Select ' + edit.object
			: single ? this.workspace.featureName(single)
			: isBodies && count === 1 ? this.workspace.bodyName(edit.bodies[0]) : count + ' selected';
		this.mirrorPickObjects.title = isBodies ? edit.bodies.map(id => this.workspace.bodyName(id)).join(', ') : this.mirrorPickObjects.textContent;
		this.mirrorPickObjects.classList.toggle('empty', !count);
		this.mirrorPickObjects.setAttribute('aria-pressed', String(!edit.pickingPlane));
		this.mirrorClearObjects.hidden = !count;

		this.mirrorPickPlane.textContent = ref?.kind === 'construction' ? this.workspace.constructionEntry(ref.id)?.name ?? 'Missing plane'
			: plane?.kind === 'face' ? 'Planar face'
			: plane?.kind === 'datum' ? plane.axis : plane?.name ?? (plane ? 'Construction plane' : 'Select plane');
		this.mirrorPickPlane.classList.toggle('empty', !ref);
		this.mirrorPickPlane.setAttribute('aria-pressed', String(edit.pickingPlane));
		this.mirrorClearPlane.hidden = !ref;

		const error = missingObject ? 'A selected object is unavailable. Select objects again.'
			: missingPlane ? this.missingMirrorPlane
			: isConstruction && canPreview && copies.length !== count ? 'Select a planar mirror face.'
			: this.mirrorPreview?.failure;
		const message = error
			?? (this.mirrorPreview && this.mirrorPreview.ready === undefined ? 'Calculating preview…' : '');
		this.mirrorStatus.textContent = message;
		this.mirrorStatus.hidden = !message;
		this.mirrorStatus.toggleAttribute('data-error', Boolean(error));

		if (error) this.workspace.show(error, true);
		else if (ready && edit.pickingPlane) this.workspace.show('Select a planar face, origin plane, or construction plane.');
		else if (ready && !count) this.workspace.show(edit.object === 'features' ? 'Select features in the timeline or click their faces in 3D.'
			: isConstruction ? 'Select construction planes, axes, or points.' : 'Select ' + edit.object + ' to mirror.');
		else if (ready && !plane) this.workspace.show('Select a mirror plane.');
		else if (ready && (isConstruction || this.mirrorPreview?.ready)) this.workspace.show('Select OK to keep the preview.');

		const canApply = canPreview && !error && (isConstruction || this.mirrorPreview?.ready === true);
		setBlocked(this.mirrorButton, canApply ? undefined
			: !ready ? waitFor.model
			: error ? error
			: !count ? `Select ${isConstruction ? 'construction planes, axes or points' : edit.object} to mirror.`
			: !plane ? 'Select a mirror plane.'
			: showTarget && target === null ? needsTarget : waitFor.preview);
	}

	applyMirror(): void {
		const edit = this.mirrorEdit;
		const preview = this.mirrorPreview;
		if (this.workspace.tool !== 'mirror' || this.workspace.documents.isOpening || !edit?.plane || this.mirrorButton.disabled) return;
		if (edit.object === 'construction') {
			const before = this.workspace.checkpoint();
			const names = new Set(this.workspace.documents.project.construction.map(item => item.name));
			for (const copy of this.constructionPreview) {
				let n = 1;
				while (names.has(copy.name + ' (' + n + ')')) n++;
				const name = copy.name + ' (' + n + ')';
				names.add(name);
				this.workspace.timeline.insertConstruction(constructionItemFromGeometry(this.workspace.newId(), name, copy.geometry));
			}
			this.workspace.history.record(before);
			this.workspace.tool = 'select';
			this.workspace.updateInspector();
			return;
		}
		if (!preview?.ready) return;
		const previous = edit.feature;
		const updated: MirrorFeature = { ...preview.step, plane: edit.plane, name: previous?.name, suppressed: previous?.suppressed };
		const changed = !previous || JSON.stringify(previous.plane) !== JSON.stringify(edit.plane)
			|| JSON.stringify(mirrorStep(previous, preview.step.plane)) !== JSON.stringify(preview.step);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) this.workspace.documents.project.features[this.workspace.documents.project.features.indexOf(previous)] = updated;
			else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const wasRolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || wasRolledBack) this.workspace.holdToolPreview('mirror');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !wasRolledBack) void this.workspace.modelBuild.rebuild(previous ? undefined : updated);
	}

	workerFailed(): void {
		this.inFlight = false;
	}
}
