import { Vector3 } from 'three';
import { button, element, input, segmented } from './dom';
import { faceIndices } from './modelInputs';
import {
	defaultEmbossSettings, embossRaises, embossSettingsError,
	type EmbossEffect, type EmbossPreview, type EmbossSettings, type EmbossStep, type FacePick, type ModelResult, type Point3,
} from './modelProtocol';
import { countProfiles, type ProfileSelectionItem } from './profileSelection';
import { reprojectProfile } from './extrudeGizmo';
import type { EmbossFeature } from './project';
import type { ModelPickTarget, TransformGizmoState } from './viewport';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'addSketchProfiles' | 'canReferenceProfileFeature' | 'checkpoint' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'hasFace'
	| 'history' | 'insertFeature' | 'loadProfileSelection' | 'modelBuild' | 'modelWorker' | 'newId' | 'nextRequest'
	| 'profileRequestSeq' | 'profileSelection' | 'resolveFacePicks' | 'restoreFeatureExpressions' | 'saveFeatureExpressions' | 'sceneSelection'
	| 'selectedFaceRefs' | 'selectedFeatureId' | 'selectedProfileSources' | 'selectedRegions' | 'selectedSketch' | 'show' | 'sketchSession'
	| 'tool' | 'updateInspector' | 'view'
>;

interface Preview {
	key: string;
	request: number;
	step: EmbossStep;
	result?: EmbossPreview;
	failure?: string;
}

type SketchProfile = Extract<ProfileSelectionItem, { kind: 'profile' }>;

export const embossPrompt = 'Select closed sketch profiles, then the flat or round face they go on.';
const facePrompt = 'Select a flat, cylindrical or conical face.';
const adjustPrompt = 'Adjust the emboss, then select OK.';
/** Steps of the arrows: along the face, along it, and the depth. */
const arrowSteps = [1, 1, 0.1] as const;

/** The Emboss tool: raises sketch profiles from a face of a body or sinks them into it. */
export class EmbossController {
	readonly toolButton = button('emboss-tool');
	readonly form = element<HTMLFormElement>('emboss-settings');
	readonly applyButton = button('emboss-apply');
	readonly missingReference = 'The emboss face is missing or ambiguous. Select a face again.';
	/** The feature being edited; undefined while a new emboss is made. */
	feature: EmbossFeature | undefined;
	/** Clicks pick faces even through a sketch in front of it. */
	pickingFace = false;

	private readonly profilesStatus = element('emboss-profiles-status');
	private readonly clearProfiles = button('emboss-clear-profiles');
	private readonly faceButton = button('emboss-face');
	private readonly clearFace = button('emboss-clear-face');
	private readonly tangentChain = input('emboss-tangent-chain');
	private readonly effect = segmented<EmbossEffect>('emboss-effect');
	private readonly depth = input('emboss-depth');
	private readonly horizontal = input('emboss-horizontal');
	private readonly vertical = input('emboss-vertical');
	private readonly angle = input('emboss-angle');
	private readonly flip = input('emboss-flip');
	private readonly status = element('emboss-status');
	private active = false;
	/** The faces of one body the profiles go on, the first chosen first. */
	private faces: FacePick[] = [];
	private preview: Preview | undefined;
	private inFlight = false;
	private timer: number | undefined;
	/** The last outlines drawn, kept on screen while the next ones are worked out. */
	private shown: EmbossPreview | undefined;
	/** Where the profiles last lay and the settings that put them there, for the arrows: they stay
	 *  while a drag passes over values that cannot be built. */
	private placed: { frame: EmbossPreview['frame']; settings: EmbossSettings } | undefined;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => void this.begin();
		button('cancel-emboss').onclick = () => this.cancel();
		this.form.onsubmit = event => { event.preventDefault(); this.apply(); };
		this.form.oninput = event => {
			if (event.target instanceof HTMLInputElement && event.target.type !== 'checkbox') this.sync();
		};
		this.form.onchange = () => this.sync();
		this.effect.onchange = () => this.sync();
		this.faceButton.onclick = () => {
			if (this.workspace.tool !== 'emboss') return;
			this.pickingFace = !this.pickingFace;
			this.workspace.show(this.pickingFace ? facePrompt : embossPrompt);
			this.workspace.updateInspector(false);
		};
		this.clearFace.onclick = () => {
			if (this.workspace.tool !== 'emboss') return;
			this.faces = [];
			this.workspace.updateInspector(false);
		};
		this.clearProfiles.onclick = () => {
			if (this.workspace.tool !== 'emboss') return;
			this.workspace.profileRequestSeq++;
			this.workspace.profileSelection = [];
			this.workspace.updateInspector();
			this.workspace.show(embossPrompt);
		};
	}

	async begin(feature?: EmbossFeature): Promise<void> {
		const { sketchSession, documents, modelBuild } = this.workspace;
		if (!sketchSession.isReady || documents.isOpening || (!feature && (!modelBuild.bodies.length || modelBuild.solidRevision !== modelBuild.revision))) return;
		if (this.workspace.tool === 'emboss' && this.feature === feature) return;
		const sketchId = feature ? undefined : this.workspace.selectedSketch();
		const regions = this.workspace.selectedRegions;
		const chosen = feature ? [] : this.workspace.selectedFaceRefs();
		const seq = ++this.workspace.profileRequestSeq;
		this.workspace.currentUnion = undefined;
		this.workspace.sceneSelection = [];
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.feature = feature;
		this.faces = feature ? feature.faces.map(face => ({ body: feature.target, face })) : chosen.filter(({ body }) => body === chosen[0].body);
		this.pickingFace = false;
		this.active = true;
		this.preview = this.shown = this.placed = undefined;
		this.workspace.tool = 'emboss';
		this.writeSettings(feature ?? defaultEmbossSettings);
		this.workspace.restoreFeatureExpressions(feature);
		if (sketchId !== undefined && regions !== undefined) this.workspace.addSketchProfiles(sketchId, regions);
		this.workspace.updateInspector();
		this.workspace.show(!feature && !this.workspace.profileSelection.length ? embossPrompt : this.faces.length ? adjustPrompt : facePrompt);
		if (!feature) return;
		await modelBuild.whenPrepared;
		if (seq !== this.workspace.profileRequestSeq || this.workspace.tool !== 'emboss' || this.feature !== feature) return;
		await this.workspace.loadProfileSelection(feature, seq);
	}

	cancel(): void {
		this.workspace.profileRequestSeq++;
		this.workspace.profileSelection = [];
		this.workspace.tool = 'select';
		this.workspace.updateInspector();
	}

	/** Add the clicked face to those the profiles go on, or start again on another body; a click
	 *  on a chosen face lets it go. */
	pickFace({ body, face }: Extract<ModelPickTarget, { kind: 'face' }>['pick']): void {
		if (this.workspace.tool !== 'emboss' || face === undefined) return;
		const key = this.workspace.modelBuild.bodies.find(entry => entry.id === body)?.faceKeys[face];
		if (!key) {
			this.workspace.show('This face cannot be referenced. Select another face.', true);
			return;
		}
		if (!this.workspace.canReferenceProfileFeature(key.feature)) {
			this.workspace.show('Choose a face created by an earlier operation.', true);
			return;
		}
		const chosen = this.workspace.resolveFacePicks(this.faces).some(pick => pick.body === body && pick.face === face);
		const same = this.faces.filter(pick => pick.body === body);
		this.faces = chosen
			? same.filter(pick => !this.workspace.resolveFacePicks([pick]).some(resolved => resolved.face === face))
			: [...same, { body, face: key }];
		this.pickingFace = false;
		this.workspace.show(!this.faces.length ? facePrompt : this.workspace.profileSelection.length ? adjustPrompt : 'Select closed sketch profiles to emboss.');
		this.workspace.updateInspector(false);
	}

	private writeSettings(settings: EmbossSettings): void {
		this.effect.value = settings.effect;
		this.depth.value = String(settings.depth);
		this.horizontal.value = String(settings.horizontal);
		this.vertical.value = String(settings.vertical);
		this.angle.value = String(settings.angle);
		this.flip.checked = settings.flip;
		this.tangentChain.checked = settings.tangentChain;
	}

	private readSettings(): EmbossSettings {
		const number = (field: HTMLInputElement) => this.workspace.fieldNumber(field);
		return {
			effect: this.effect.value, depth: number(this.depth),
			horizontal: number(this.horizontal), vertical: number(this.vertical), angle: number(this.angle), flip: this.flip.checked,
			tangentChain: this.tangentChain.checked,
		};
	}

	private baseReady(): boolean {
		const { modelBuild, documents, tool } = this.workspace;
		return tool === 'emboss' && !documents.isOpening && modelBuild.preparedSequence === modelBuild.buildSequence
			&& modelBuild.rolledBackFeatureId === this.feature?.id
			&& (this.feature ? modelBuild.filletBaseRevision : modelBuild.solidRevision) === modelBuild.revision;
	}

	private profiles(): SketchProfile[] {
		return this.workspace.profileSelection.filter((item): item is SketchProfile => item.kind === 'profile');
	}

	/** Whether the profiles can go on the other side of a chosen face: one that runs round. */
	private roundFace(): boolean {
		const body = this.workspace.modelBuild.bodies.find(entry => entry.id === this.faces[0]?.body);
		return Boolean(body && this.faces.some(({ face }) => faceIndices(body, face).some(index => body.faceAxes[index]?.planar === false)));
	}

	private step(settings: EmbossSettings): EmbossStep | undefined {
		const profiles = this.profiles();
		const plane = profiles[0]?.plane;
		if (!plane || !this.faces.length) return;
		return {
			kind: 'emboss', id: this.feature?.id ?? this.workspace.newId(), support: null, plane,
			profiles: profiles.map(item => reprojectProfile(item.region.profile, item.plane, plane)),
			target: this.faces[0].body, faces: this.faces.map(({ face }) => face), ...settings,
		};
	}

	private dispatch(): void {
		if (this.inFlight || !this.preview || this.preview.result || this.preview.failure !== undefined || !this.baseReady()) return;
		this.inFlight = true;
		this.workspace.modelWorker.send({ type: 'emboss-preview', request: this.preview.request, step: this.preview.step, steps: this.workspace.modelBuild.builtSteps });
	}

	private syncPreview(step: EmbossStep | undefined): void {
		const key = step && JSON.stringify([this.workspace.modelBuild.revision, step]);
		if (key === this.preview?.key) return;
		window.clearTimeout(this.timer);
		this.preview = key && step ? { key, step, request: this.workspace.nextRequest() } : undefined;
		if (this.preview) this.timer = window.setTimeout(() => this.dispatch(), 60);
	}

	sync(): void {
		if (this.workspace.tool !== 'emboss' || this.workspace.documents.isOpening) {
			if (!this.active) return;
			this.active = false;
			this.feature = this.shown = this.placed = undefined;
			this.faces = [];
			this.pickingFace = false;
			this.syncPreview(undefined);
			this.workspace.view?.setEmbossPreview([], []);
			this.syncArrows(undefined);
			return;
		}
		const settings = this.readSettings();
		const profiles = this.profiles();
		const ready = this.baseReady();
		const invalid = embossSettingsError(settings);
		const missing = ready && this.faces.some(face => !this.workspace.hasFace(face)) ? this.missingReference : undefined;
		const step = invalid || missing ? undefined : this.step(settings);
		// Made only on a model that is ready, so that it is always asked for.
		this.syncPreview(ready ? step : undefined);
		const result = this.preview?.result;
		const failure = this.preview?.failure;
		if (result) {
			this.shown = result;
			this.placed = { frame: result.frame, settings };
		}
		if (!profiles.length || !this.faces.length || missing) this.placed = undefined;
		if (!step || failure !== undefined) this.shown = undefined;
		const count = countProfiles(this.workspace.profileSelection);
		this.profilesStatus.textContent = profiles.length ? `${count} profile${count === 1 ? '' : 's'}` : 'Select';
		this.profilesStatus.classList.toggle('empty', !profiles.length);
		this.clearProfiles.hidden = !profiles.length;
		this.faceButton.textContent = this.pickingFace ? 'Select a face' : missing ? 'Missing'
			: this.faces.length ? `${this.faces.length} face${this.faces.length === 1 ? '' : 's'}` : 'Select';
		this.faceButton.classList.toggle('empty', !this.faces.length);
		this.faceButton.setAttribute('aria-pressed', String(this.pickingFace));
		this.clearFace.hidden = !this.faces.length;
		element('emboss-flip-row').hidden = !settings.flip && !this.roundFace();
		this.workspace.view?.setEmbossPreview(
			profiles.map(({ sketchId, regionIndex }) => ({ kind: 'profile' as const, sketchId, regionIndex })),
			[...this.workspace.resolveFacePicks(this.faces), ...this.shown?.faces.map(face => ({ body: this.faces[0].body, face })) ?? []],
			this.shown,
			this.pickingFace,
		);
		this.syncArrows(settings);
		const error = invalid ?? missing ?? failure;
		this.status.textContent = error ?? (this.pickingFace ? facePrompt
			: !profiles.length ? embossPrompt
				: !this.faces.length ? facePrompt
					: !ready ? 'Preparing model…'
						: !result ? 'Laying the profiles on the face…'
							: result.pastEdge ? 'Part of the profiles hangs past the edge of the face.'
								: `Select OK to ${embossRaises(settings) ? 'raise the profiles from' : 'sink the profiles into'} the face.`);
		this.status.classList.toggle('error', Boolean(error));
		this.applyButton.disabled = !ready || !result || Boolean(error);
	}

	/** The arrows that shift the profiles along the face and set the depth, and the ring that turns them. */
	private syncArrows(settings: EmbossSettings | undefined): void {
		const { view } = this.workspace;
		if (!view) return;
		view.setTransformGizmo(settings && this.placed && !this.pickingFace ? embossArrows(this.placed, settings) : undefined);
	}

	/** The values an arrow or the ring was dragged to. */
	dragPlacement(translation: Point3, angle: number): void {
		if (this.workspace.tool !== 'emboss' || !this.placed) return;
		const depth = embossDraggedDepth(this.placed.frame, this.effect.value, translation[2]);
		const settings = this.readSettings();
		const write = (field: HTMLInputElement, before: number, value: number) => {
			// A value the drag leaves alone keeps its formula.
			if (Math.abs(before - value) > 1e-9) field.value = String(value);
		};
		write(this.horizontal, settings.horizontal, translation[0]);
		write(this.vertical, settings.vertical, translation[1]);
		write(this.angle, settings.angle, angle);
		// There is no emboss of no depth: the drag passes over it.
		if (depth) write(this.depth, settings.depth, depth);
		this.workspace.featureValueControls.refresh();
		this.sync();
	}

	receive(data: Extract<ModelResult, { type: 'emboss-preview' }>): void {
		this.inFlight = false;
		const preview = this.preview;
		if (this.baseReady() && preview?.request === data.request) {
			preview.result = data.preview;
			preview.failure = data.preview ? undefined : data.failure ?? 'The profiles could not be laid on the face.';
			this.sync();
		} else {
			this.dispatch();
		}
	}

	workerFailed(): void {
		this.inFlight = false;
		if (this.preview) this.preview.failure = 'The modelling worker could not preview the Emboss.';
		this.sync();
	}

	apply(): void {
		this.sync();
		if (!this.faces.length || this.applyButton.disabled) return;
		const previous = this.feature;
		const updated: EmbossFeature = {
			kind: 'emboss', id: previous?.id ?? this.workspace.newId(),
			...(previous?.name ? { name: previous.name } : {}), ...(previous?.suppressed ? { suppressed: true } : {}),
			sources: this.workspace.selectedProfileSources().flatMap(source => source.kind === 'sketch' ? [source] : []),
			target: this.faces[0].body, faces: this.faces.map(({ face }) => face), ...this.readSettings(),
		};
		this.workspace.saveFeatureExpressions(updated);
		const changed = !previous || embossKey(previous) !== embossKey(updated);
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
		this.workspace.profileSelection = [];
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !rolledBack) void this.workspace.modelBuild.rebuild(updated);
	}
}

/** 1 where the sketch faces off the face the profiles lie on, or else -1. */
function facing({ horizontal, vertical, normal }: EmbossPreview['frame']): 1 | -1 {
	return new Vector3(...horizontal).cross(new Vector3(...vertical)).dot(new Vector3(...normal)) < 0 ? -1 : 1;
}

/** The arrows of an emboss last laid at `placed`, moved on to `settings` until it is laid there. */
export function embossArrows({ frame, settings: laid }: { frame: EmbossPreview['frame']; settings: EmbossSettings }, settings: EmbossSettings): TransformGizmoState {
	const value = (key: 'depth' | 'horizontal' | 'vertical' | 'angle') => Number.isFinite(settings[key]) ? settings[key] : laid[key];
	const [horizontal, vertical, angle] = [value('horizontal'), value('vertical'), value('angle')];
	const lift = settings.effect === 'emboss' ? value('depth') : -value('depth');
	const [x, y, normal] = [frame.horizontal, frame.vertical, frame.normal].map(way => new Vector3(...way));
	const origin = new Vector3(...frame.origin)
		.addScaledVector(x, horizontal - laid.horizontal)
		.addScaledVector(y, vertical - laid.vertical)
		.addScaledVector(normal, lift);
	return {
		origin: origin.toArray(),
		axes: { x: frame.horizontal, y: frame.vertical, z: x.clone().cross(y).toArray() },
		translation: [horizontal, vertical, lift * facing(frame)],
		rotation: [0, 0, angle],
		translatePlanes: ['xy'],
		rotateAxes: ['z'],
		rotateFrom: { z: frame.vertical },
		axisLabels: ['Offset X', 'Offset Y', 'Depth'],
		rotateLabels: ['', '', 'Angle'],
		// The depth arrow points where the profiles go; the others always along their axes.
		flipNegativeAxes: ['z'],
		steps: arrowSteps,
	};
}

/** The depth that puts the depth arrow at `height`. */
export function embossDraggedDepth(frame: EmbossPreview['frame'], effect: EmbossEffect, height: number): number {
	return height * facing(frame) * (effect === 'emboss' ? 1 : -1);
}

/** Everything that changes the built emboss, to tell whether an edit changed anything. */
function embossKey({ sources, target, faces, effect, depth, horizontal, vertical, angle, flip, tangentChain, expressions }: EmbossFeature & { expressions?: unknown }): string {
	return JSON.stringify([sources, target, faces.map(({ feature, role }) => [feature, role]), effect, depth, horizontal, vertical, angle, flip, tangentChain, expressions]);
}
