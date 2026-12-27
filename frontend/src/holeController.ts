import { setBlocked, waitFor } from './blocked';
import { planeNormal } from './construction';
import { resolveSketchPoint } from './constructionSnap';
import { button, element, input, segmented, select } from './dom';
import { activeHoleFields, defaultHoleSettings, holeCenterKey, holeDiameter, holeError, holeLocalPoint, holeMetricCatalog, holeNumericFields, holeReferenceNormal, holeStep,
	type HoleCenterReference, type HoleNumericField, type HoleReference, type HoleSettings } from './holeParameters';
import { HoleSection } from './holeSection';
import { faceIndices, sameFace } from './modelInputs';
import { sameEdge, sketchPoint, type BodyPick, type EdgePick, type FaceKey, type HoleStep, type ModelResult, type Point3, type SketchPlane } from './modelProtocol';
import type { Feature, HoleFeature } from './project';
import type { Coordinates } from './sketchProtocol';
import type { HoleDistancePreview, HoleViewportPick, ViewportPickMode } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'checkpoint' | 'currentId' | 'currentUnion' | 'documents' | 'fieldNumber' | 'history' | 'holdToolPreview'
	| 'insertFeature' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'newId' | 'nextRequest' | 'number' | 'previewHold' | 'profileRequestSeq'
	| 'profileSelection' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection' | 'selectedEdges'
	| 'selectedFeatureId' | 'show' | 'sketchPlaneFrame' | 'sketchProjection' | 'sketchSession' | 'tool' | 'updateInspector' | 'view'
>;

interface EntryFace { target: number; face: FaceKey }
interface HoleEdit {
	feature?: Extract<Feature, { kind: 'hole' }>;
	entry?: EntryFace;
	center?: Coordinates;
	point?: HoleCenterReference;
	references: HoleReference[];
	points: HoleCenterReference[];
	picking: 'face' | 'points' | 0 | 1;
}
interface Preview {
	key: string;
	request: number;
	step: HoleStep;
	ready?: boolean;
	failure?: string;
}

export class HoleController {
	readonly toolButton = button('hole-tool');
	readonly form = element<HTMLFormElement>('hole-settings');
	readonly applyButton = button('hole-apply');
	readonly missingReference = 'A Hole face, edge or sketch point is missing. Select it again.';
	edit: HoleEdit | undefined;

	private readonly placement = segmented<'single' | 'multiple'>('hole-placement');
	private readonly holeType = segmented<HoleSettings['holeType']>('hole-type');
	private readonly tapType = segmented<HoleSettings['tapType']>('hole-tap-type');
	private readonly extent = segmented<HoleSettings['extent']>('hole-extent');
	private readonly drillPoint = segmented<HoleSettings['drillPoint']>('hole-drill-point');
	private readonly size = select('hole-size');
	private readonly fit = select('hole-fit');
	private readonly pitch = select('hole-pitch');
	private readonly override = input('hole-override');
	private readonly fullThreadDepth = input('hole-full-thread-depth');
	private readonly status = element('hole-status');
	private readonly section = new HoleSection();
	private readonly referenceFields = [input('hole-reference-distance-1'), input('hole-reference-distance-2')];
	private readonly numeric = Object.fromEntries(Object.entries(holeNumericFields).map(([key, id]) => [key, input(id)])) as Record<HoleNumericField, HTMLInputElement>;
	private preview: Preview | undefined;
	private inFlight = false;
	private timer: number | undefined;
	private pickSequence = 0;
	private entryFrame: { revision: number; entry: EntryFace; frame?: SketchPlane } | undefined;
	private pickError: string | undefined;

	constructor(private readonly workspace: Workspace) {
		this.size.replaceChildren(...holeMetricCatalog.map(({ size }) => new Option(`M${size}`, String(size))));
		this.toolButton.onclick = () => this.begin();
		button('cancel-hole').onclick = () => this.cancel();
		this.form.onsubmit = event => { event.preventDefault(); this.apply(); };
		this.form.oninput = event => {
			if (event.target instanceof HTMLInputElement && event.target.type !== 'checkbox') this.sync();
		};
		const refreshSettings = () => {
			this.updatePitches(Number(this.pitch.value));
			this.workspace.updateInspector(false);
		};
		this.form.onchange = refreshSettings;
		this.holeType.onchange = refreshSettings;
		this.tapType.onchange = refreshSettings;
		this.extent.onchange = refreshSettings;
		this.drillPoint.onchange = refreshSettings;
		this.placement.onchange = () => {
			const edit = this.edit;
			if (!edit) return;
			this.pickSequence++;
			edit.picking = edit.entry ? 'points' : 'face';
			if (this.multiple && !edit.points.length && edit.point) edit.points = [edit.point];
			if (!this.multiple && !edit.center && edit.points.length) {
				const frame = this.entryFrame?.frame;
				const point = this.resolvePoint(edit.points[0]);
				if (frame && point) this.setSingleCenter(holeLocalPoint(frame, point), edit.points[0]);
			}
			this.pickError = undefined;
			refreshSettings();
		};
		this.override.onchange = () => {
			if (this.override.checked) {
				const metric = holeMetricCatalog.find(entry => entry.size === Number(this.size.value));
				if (metric) this.numeric.diameter.value = String(metric.clearance[this.fit.value as HoleSettings['fit']]);
			}
		};
		for (const [id, mode] of [['face', 'face'], ['points', 'points'], ['reference-1', 0], ['reference-2', 1]] as const) {
			button(`hole-pick-${id}`).onclick = () => {
				if (this.edit) this.edit.picking = mode;
				this.pickError = undefined;
				this.workspace.updateInspector(false);
			};
			button(`hole-clear-${id}`).onclick = () => this.clearSelection(mode);
		}
	}

	begin(feature?: Extract<Feature, { kind: 'hole' }>): void {
		if (!this.workspace.modelTools.canOpen('hole', Boolean(feature))) return;
		if (this.workspace.tool === 'hole' && this.edit?.feature === feature) return;
		const position = feature?.position;
		this.edit = {
			feature,
			entry: feature && { target: feature.target, face: feature.face },
			center: position?.kind === 'face' ? position.center : undefined,
			point: position?.kind === 'face' ? position.point : undefined,
			references: position?.kind === 'face' ? structuredClone(position.references) : [],
			points: position?.kind === 'points' ? [...position.points] : [],
			picking: feature ? 'points' : 'face',
		};
		this.entryFrame = undefined;
		this.pickError = undefined;
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.selectedEdges = [];
		this.workspace.tool = 'hole';
		this.placement.value = position?.kind === 'points' ? 'multiple' : 'single';
		const settings = feature?.settings ?? defaultHoleSettings;
		this.holeType.value = settings.holeType;
		this.tapType.value = settings.tapType;
		this.extent.value = settings.extent;
		this.drillPoint.value = settings.drillPoint;
		this.size.value = String(settings.size);
		this.fit.value = settings.fit;
		this.updatePitches(settings.pitch);
		this.override.checked = settings.overrideDiameter;
		this.fullThreadDepth.checked = settings.fullThreadDepth;
		for (const key of Object.keys(holeNumericFields) as HoleNumericField[]) this.numeric[key].value = String(settings[key]);
		this.referenceFields.forEach((field, index) => { field.value = String(this.edit?.references[index]?.distance ?? 0); });
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.updateInspector();
	}

	cancel(): void {
		this.workspace.tool = 'select';
		this.workspace.updateInspector();
	}

	private get multiple(): boolean { return this.placement.value === 'multiple'; }

	pickMode(): ViewportPickMode {
		const picking = this.edit?.picking;
		if (picking === 'points') return 'holePoints';
		if (typeof picking === 'number') return 'holeEdge';
		return 'holeFace';
	}

	private baseReady(): boolean {
		const { modelBuild, documents, tool } = this.workspace;
		return tool === 'hole' && !documents.isOpening && modelBuild.preparedSequence === modelBuild.buildSequence
			&& modelBuild.rolledBackFeatureId === this.edit?.feature?.id
			&& (this.edit?.feature ? modelBuild.filletBaseRevision : modelBuild.solidRevision) === modelBuild.revision;
	}

	private updatePitches(preferred: number): void {
		const threads = holeMetricCatalog.find(size => size.size === Number(this.size.value))?.threads ?? [];
		if (this.pitch.options.length !== threads.length || threads.some(([pitch], index) => this.pitch.options[index]?.value !== String(pitch))) {
			this.pitch.replaceChildren(...threads.map(([pitch]) => new Option(`${pitch} mm`, String(pitch))));
		}
		if (threads.some(([pitch]) => pitch === preferred)) this.pitch.value = String(preferred);
	}

	private clearSelection(mode: HoleEdit['picking']): void {
		const edit = this.edit;
		if (!edit) return;
		this.pickSequence++;
		this.pickError = undefined;
		if (mode === 'face') {
			edit.entry = edit.center = this.entryFrame = undefined;
			edit.point = undefined;
			edit.references = [];
			edit.points = [];
		} else if (mode === 'points') {
			if (this.multiple) edit.points = [];
			else {
				edit.center = edit.point = undefined;
				edit.references = [];
			}
		} else {
			edit.references.splice(mode, 1);
			if (mode === 0 && edit.references.length) this.referenceFields[0].value = this.referenceFields[1].value;
			if (mode === 1 && !edit.references.length) mode = 0;
		}
		edit.picking = mode;
		this.workspace.updateInspector(false);
	}

	private currentFace(): { pick: BodyPick; face: FaceKey } | undefined {
		const entry = this.edit?.entry;
		if (!entry) return;
		const body = this.workspace.modelBuild.bodies.find(body => body.id === entry.target);
		const index = body ? faceIndices(body, entry.face)[0] ?? -1 : -1;
		return index >= 0 ? { pick: { body: entry.target, face: index }, face: entry.face } : undefined;
	}

	private syncFrame(entry: EntryFace): void {
		const revision = this.workspace.modelBuild.revision;
		if (this.entryFrame?.entry === entry && this.entryFrame.revision === revision) return;
		const pending = { entry, revision, frame: undefined as SketchPlane | undefined };
		this.entryFrame = pending;
		void this.workspace.modelWorker.projectFace(entry.face, this.workspace.modelBuild.builtSteps).then(({ frame }) => {
			if (this.entryFrame !== pending || !this.baseReady() || this.edit?.entry !== entry) return;
			pending.frame = frame;
			this.sync();
		}).catch(() => {
			if (this.entryFrame === pending && this.edit?.entry === entry && this.baseReady()) {
				this.pickError = this.missingReference;
				this.sync();
			}
		});
	}

	async pick(target: HoleViewportPick): Promise<void> {
		const edit = this.edit;
		if (!edit || !this.baseReady()) return;
		this.pickError = undefined;
		if (target.kind === 'face') {
			const summary = this.workspace.modelBuild.bodies.find(body => body.id === target.pick.body);
			const index = target.pick.face;
			const face = index === undefined ? undefined : summary?.faceKeys[index];
			if (!face || index === undefined || (!summary?.faces[index] && !summary?.faceAxes[index]?.planar)) return;
			const request = ++this.pickSequence;
			const revision = this.workspace.modelBuild.revision;
			try {
				const { frame } = await this.workspace.modelWorker.projectFace(face, this.workspace.modelBuild.builtSteps);
				if (request !== this.pickSequence || this.edit !== edit || !this.baseReady() || revision !== this.workspace.modelBuild.revision) return;
				if (edit.entry?.target !== target.pick.body || !sameFace(edit.entry?.face, face)) {
					edit.references = [];
					edit.points = [];
					edit.center = edit.point = undefined;
				}
				const entry = { target: target.pick.body, face };
				edit.entry = entry;
				this.entryFrame = { revision, entry, frame };
				edit.picking = 'points';
				if (!this.multiple) this.setSingleCenter(holeLocalPoint(frame, target.point), target.reference);
			} catch {
				if (this.edit === edit && request === this.pickSequence) this.pickError = this.missingReference;
			}
		} else if (target.kind === 'point') {
			const frame = this.entryFrame?.frame;
			if (this.multiple && target.reference) {
				const key = holeCenterKey(target.reference);
				const index = edit.points.findIndex(point => holeCenterKey(point) === key);
				if (index >= 0) edit.points.splice(index, 1);
				else edit.points.push(target.reference);
			} else if (!this.multiple && frame) {
				this.setSingleCenter(holeLocalPoint(frame, target.point), target.reference);
			}
		} else if (typeof edit.picking === 'number') {
			const index = edit.picking;
			const ref = this.reference(target.pick);
			if (!ref) this.pickError = 'Select a straight edge of the entry face.';
			else if (edit.references.some((other, refIndex) => refIndex !== index && sameEdge(other.edge, ref.edge))) {
				this.pickError = 'Select a different reference edge.';
			} else {
				edit.references[index] = ref;
				this.referenceFields[index].value = String(ref.distance);
				edit.picking = index === 0 && edit.references.length === 1 ? 1 : 'points';
			}
		}
		this.workspace.updateInspector(false);
	}

	private setSingleCenter(center: Coordinates, point?: HoleCenterReference): void {
		const edit = this.edit;
		if (!edit?.entry) return;
		edit.center = center;
		edit.point = point;
		const { target } = edit.entry;
		edit.references = edit.references.flatMap(ref => {
			const updated = this.reference({ body: target, edge: ref.edge });
			return updated ? [updated] : [];
		});
		for (const [index, ref] of edit.references.entries()) this.referenceFields[index].value = String(ref.distance);
	}

	private reference(pick: EdgePick): HoleReference | undefined {
		const edit = this.edit;
		const frame = this.entryFrame?.frame;
		const endpoints = this.edgeOnFace(pick);
		if (!frame || !endpoints || !edit?.center) return;
		const center = this.singleCenter(frame, edit);
		if (!center) return;
		const [a, b] = endpoints.map(point => holeLocalPoint(frame, point));
		const delta: Coordinates = [center[0] - a[0], center[1] - a[1]];
		const normal = holeReferenceNormal(a, b, delta);
		if (!normal.every(Number.isFinite)) return;
		const distance = Math.abs(delta[0] * normal[0] + delta[1] * normal[1]);
		return { edge: pick.edge, normal, distance: Number(distance.toPrecision(10)) };
	}

	private edgeOnFace(pick: EdgePick): [Point3, Point3] | undefined {
		const face = this.currentFace()?.pick;
		if (face?.body !== pick.body || face.face === undefined) return;
		const body = this.workspace.modelBuild.bodies.find(body => body.id === pick.body);
		const index = body?.edges.findIndex(key => key && sameEdge(key, pick.edge)) ?? -1;
		if (index < 0 || !body?.faceEdges?.[face.face]?.includes(index)) return;
		return body.straightEdges[index] ?? undefined;
	}

	private resolvePoint(ref: HoleCenterReference): Point3 | undefined {
		if (ref.kind !== 'sketchPoint') return this.workspace.view?.resolveSnapPoint(ref)?.point;
		const sketch = this.workspace.documents.project.sketches.find(sketch => sketch.id === ref.id);
		const state = sketch && this.workspace.sketchSession.states.get(sketch.id);
		const plane = sketch && this.workspace.sketchPlaneFrame(sketch);
		if (!sketch || !state || !plane || state.parameterSolveError) return;
		return resolveSketchPoint({ id: ref.id, plane, drawing: state.drawing, projectionError: state.projectionError,
			projection: this.workspace.sketchProjection(sketch) }, ref)?.point;
	}

	private singleCenter(frame: SketchPlane, edit: HoleEdit): Coordinates | undefined {
		if (!edit.point) return edit.center;
		const point = this.resolvePoint(edit.point);
		return point && holeLocalPoint(frame, point);
	}

	private readSettings(): HoleSettings {
		const settings: HoleSettings = { ...(this.edit?.feature?.settings ?? defaultHoleSettings),
			holeType: this.holeType.value, tapType: this.tapType.value,
			extent: this.extent.value, drillPoint: this.drillPoint.value,
			size: Number(this.size.value), pitch: Number(this.pitch.value), fit: this.fit.value as HoleSettings['fit'],
			overrideDiameter: this.override.checked, fullThreadDepth: this.fullThreadDepth.checked,
		};
		const active = activeHoleFields(settings);
		for (const key of Object.keys(holeNumericFields) as HoleNumericField[]) {
			const enabled = active.includes(key);
			this.numeric[key].disabled = !enabled;
			element(`${holeNumericFields[key]}-row`).hidden = !enabled;
			if (enabled) settings[key] = this.workspace.fieldNumber(this.numeric[key]);
		}
		return settings;
	}

	private feature(settings: HoleSettings): HoleFeature | undefined {
		const edit = this.edit;
		if (!edit?.entry) return;
		const position = this.multiple
			? edit.points.length ? { kind: 'points' as const, points: [...edit.points] } : undefined
			: edit.center ? { kind: 'face' as const, center: edit.center, references: edit.references.map((ref, index) => ({
				...ref, distance: this.workspace.fieldNumber(this.referenceFields[index]),
			})), ...(edit.point ? { point: edit.point } : {}) } : undefined;
		if (position) return { kind: 'hole', id: edit.feature?.id ?? this.workspace.newId(), ...edit.entry, position, settings,
			...(edit.feature?.name ? { name: edit.feature.name } : {}), ...(edit.feature?.suppressed ? { suppressed: true } : {}) };
	}

	private dispatch(): void {
		if (this.inFlight || !this.preview || this.preview.ready !== undefined || !this.baseReady()) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({ type: 'hole-preview', request: this.preview.request, step: this.preview.step, steps: this.workspace.modelBuild.builtSteps });
	}

	private syncPreview(step?: HoleStep): void {
		const key = step && JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (key === this.preview?.key) return;
		window.clearTimeout(this.timer);
		this.preview = key && step ? { key, step, request: this.workspace.nextRequest() } : undefined;
		if (!this.workspace.previewHold) this.workspace.view?.setFaceToolPreview('hole');
		if (this.preview) this.timer = window.setTimeout(() => this.dispatch(), 80);
	}

	private syncPicks(): void {
		const edit = this.edit!;
		const multiple = this.multiple;
		const ready = this.baseReady();
		const frame = this.entryFrame?.frame;
		const face = ready ? this.currentFace()?.pick : undefined;
		const center = frame && !multiple ? this.singleCenter(frame, edit) : undefined;
		const count = multiple ? edit.points.length : Number(Boolean(edit.center));
		const rows = [
			{ id: 'face', mode: 'face', label: edit.entry ? this.workspace.bodyName(edit.entry.target) : 'Select in 3D', selected: Boolean(edit.entry), blocked: ready ? undefined : waitFor.model, shown: true },
			{ id: 'points', mode: 'points', label: count ? `${count} selected` : 'Select in 3D', selected: count > 0, blocked: face ? undefined : !ready ? waitFor.model : 'Select the entry face first.', shown: Boolean(edit.entry) || multiple },
			...this.referenceFields.map((field, index) => {
				const shown = Boolean(face && !multiple && edit.center && (index === 0 || edit.references[0]));
				const selected = Boolean(edit.references[index]);
				field.disabled = !shown || !selected;
				element(`${field.id}-row`).hidden = field.disabled;
				return { id: `reference-${index + 1}`, mode: index, label: selected ? 'Edge selected' : 'Select edge', selected, blocked: frame ? undefined : waitFor.model, shown };
			}),
		];
		for (const row of rows) {
			const pick = button(`hole-pick-${row.id}`);
			pick.textContent = row.label;
			setBlocked(pick, row.blocked);
			pick.classList.toggle('empty', !row.selected);
			pick.setAttribute('aria-pressed', String(edit.picking === row.mode));
			button(`hole-clear-${row.id}`).hidden = !row.selected;
			element(`hole-${row.id}-row`).hidden = !row.shown;
		}
		const edges = !multiple && edit.entry ? edit.references.map(ref => ({ body: edit.entry!.target, edge: ref.edge })) : [];
		const points: Point3[] = [];
		let dimensions: HoleDistancePreview[] = [];
		if (ready && frame && multiple) {
			for (const ref of edit.points) {
				const point = this.resolvePoint(ref);
				if (point) points.push(sketchPoint(frame, holeLocalPoint(frame, point)));
			}
		} else if (ready && frame && center) {
			const positioned = this.displayCenter(frame, center, edges);
			points.push(sketchPoint(frame, positioned));
			dimensions = this.referenceDimensions(frame, positioned, edges);
		}
		const direction = frame && planeNormal(frame).negate().toArray();
		this.workspace.view?.setHolePlacement({ face, edges, points, direction, dimensions, multiple });
	}

	private referenceDimensions(frame: SketchPlane, center: Coordinates, edges: EdgePick[]): HoleDistancePreview[] {
		return edges.flatMap(edge => {
			const endpoints = this.edgeOnFace(edge);
			if (!endpoints) return [];
			const [a, b] = endpoints.map(point => holeLocalPoint(frame, point));
			const normal = holeReferenceNormal(a, b, [center[0] - a[0], center[1] - a[1]]);
			const distance = (center[0] - a[0]) * normal[0] + (center[1] - a[1]) * normal[1];
			if (!Number.isFinite(distance)) return [];
			return [{
				from: sketchPoint(frame, [center[0] - normal[0] * distance, center[1] - normal[1] * distance]),
				to: sketchPoint(frame, center),
				label: `${this.workspace.number.format(Math.abs(distance))} mm`,
			}];
		});
	}

	private displayCenter(frame: SketchPlane, center: Coordinates, edges: EdgePick[]): Coordinates {
		const lines = edges.map((edge, index) => {
			const endpoints = this.edgeOnFace(edge);
			if (!endpoints) return;
			const [a, b] = endpoints.map(point => holeLocalPoint(frame, point));
			const [x, y] = holeReferenceNormal(a, b, this.edit!.references[index].normal);
			return { x, y, d: a[0] * x + a[1] * y + this.workspace.fieldNumber(this.referenceFields[index]) };
		});
		const [a, b] = lines;
		if (!a || !Number.isFinite(a.d)) return center;
		if (!b || !Number.isFinite(b.d)) {
			const delta = a.d - a.x * center[0] - a.y * center[1];
			return [center[0] + a.x * delta, center[1] + a.y * delta];
		}
		const determinant = a.x * b.y - a.y * b.x;
		return Math.abs(determinant) <= 1e-8 ? center : [(a.d * b.y - a.y * b.d) / determinant, (a.x * b.d - a.d * b.x) / determinant];
	}

	sync(): void {
		if (this.workspace.tool !== 'hole' || this.workspace.documents.isOpening || !this.edit) {
			if (!this.edit) return;
			this.edit = this.entryFrame = undefined;
			this.pickSequence++;
			this.syncPreview();
			this.workspace.view?.setHolePlacement(undefined);
			return;
		}
		const { entry, picking } = this.edit;
		const ready = this.baseReady();
		const face = ready ? this.currentFace() : undefined;
		if (face && entry) this.syncFrame(entry);
		const settings = this.readSettings();
		const tapped = settings.tapType === 'tapped';
		const clearance = settings.tapType === 'clearance';
		element('hole-size-row').hidden = settings.tapType === 'plain';
		element('hole-pitch-row').hidden = !tapped;
		element('hole-fit-row').hidden = !clearance;
		element('hole-override-row').hidden = !clearance;
		element('hole-full-thread-depth-row').hidden = !tapped;
		element('hole-drill-point-row').hidden = settings.extent !== 'distance';
		element('hole-catalog-diameter-row').hidden = !tapped && (!clearance || settings.overrideDiameter);
		element('hole-catalog-diameter-label').textContent = tapped ? 'Tap Drill Diameter' : 'Clearance Diameter';
		const diameter = holeDiameter(settings);
		element('hole-catalog-diameter').textContent = Number.isFinite(diameter) ? `${diameter} mm` : '—';
		const invalid = holeError(settings);
		this.section.render(settings, invalid);
		const feature = this.feature(settings);
		const invalidReferences = feature?.position.kind === 'face' && feature.position.references.some(ref => !Number.isFinite(ref.distance) || ref.distance < 0);
		const step = face && feature && !invalid && !invalidReferences ? holeStep(feature, ref => this.resolvePoint(ref)) : undefined;
		this.syncPreview(step);
		this.syncPicks();
		const prompt = !entry || picking === 'face' ? 'Select a planar entry face in 3D.'
			: typeof picking === 'number' ? 'Select a straight reference edge of the entry face.'
				: this.multiple ? 'Select sketch points or geometric centers.' : 'Select a sketch point or geometric center. Hold Alt for free placement.';
		const error = this.pickError ?? (entry && ready && !face ? this.missingReference : undefined) ?? invalid
			?? (invalidReferences ? 'Enter a nonnegative reference distance.' : undefined)
			?? (face && feature && !step ? this.missingReference : undefined) ?? this.preview?.failure;
		const message = error ?? (!ready ? 'Preparing model…' : this.preview?.ready ? (typeof picking === 'number' ? prompt : 'Select OK to keep the preview.')
			: step ? 'Updating Hole preview…' : prompt);
		this.status.textContent = message;
		this.status.classList.toggle('error', Boolean(error));
		setBlocked(this.applyButton, !ready || !this.preview?.ready ? message : undefined);
	}

	receive(data: Extract<ModelResult, { type: 'hole-preview' }>): void {
		this.inFlight = false;
		const preview = this.preview;
		if (this.baseReady() && preview?.request === data.request) {
			preview.ready = Boolean(data.mesh);
			preview.failure = data.failure;
			this.workspace.view?.setFaceToolPreview('hole', data.mesh ? [{ id: preview.step.target, mesh: data.mesh, faceMap: [] }] : []);
			this.sync();
		} else {
			this.dispatch();
		}
	}

	workerFailed(): void {
		this.inFlight = false;
		if (this.preview) {
			this.preview.ready = false;
			this.preview.failure = 'The modelling worker could not build the Hole preview.';
		}
		this.sync();
	}

	apply(): void {
		this.sync();
		const previous = this.edit?.feature;
		const updated: Feature | undefined = this.feature(this.readSettings());
		if (!updated || this.applyButton.disabled || !this.preview?.ready) return;
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous || JSON.stringify(previous.position) !== JSON.stringify(updated.position)
			|| JSON.stringify(previous.settings) !== JSON.stringify(updated.settings)
			|| previous.target !== updated.target || !sameFace(previous.face, updated.face)
			|| JSON.stringify(previous.expressions) !== JSON.stringify(updated.expressions);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) {
				const index = this.workspace.documents.project.features.indexOf(previous);
				if (index < 0) return;
				this.workspace.documents.project.features[index] = updated;
			} else {
				this.workspace.insertFeature(updated);
			}
			this.workspace.history.record(before);
		}
		const rolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (changed || rolledBack) this.workspace.holdToolPreview('faceTool');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !rolledBack) void this.workspace.modelBuild.rebuild(updated);
	}
}
