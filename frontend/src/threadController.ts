import { Vector3 } from 'three';
import { setBlocked, waitFor } from './blocked';
import { button, element, input, segmented, select } from './dom';
import { sameEdge, sameFacePick, type BodyPick, type FacePick, type LocatedThreadGuide, type ModelRequest, type ModelResult, type Point3, type ThreadFaceInfo, type ThreadReference, type ThreadStep } from './modelProtocol';
import type { Feature } from './project';
import { nearestThreadEntry, threadCatalogVersion, threadEntries, threadEntry, threadEntryForWall, threadFitForWall, threadFits, threadMajorDiameter, threadSeries, threadSeriesGroups, type ThreadEntry, type ThreadFit, type ThreadSeries } from './threadCatalog';
import { threadError, threadStep, type ThreadSettings } from './threadParameters';
import type { WorkspaceBindings } from './workspaceBindings';

type ThreadFeature = Extract<Feature, { kind: 'thread' }>;
type ThreadResult = Extract<ModelResult, { type: 'thread-face' | 'thread-preview' }>;
const threadSizeStorageKey = 'mircad.thread-size';

interface Draft {
	feature?: ThreadFeature;
	faces: DraftFace[];
	size?: ThreadEntry;
	/** The size that the offset and length were last set for. */
	extentSize?: ThreadEntry;
}

interface DraftFace {
	pick: FacePick;
	saved?: ThreadReference;
	point?: Point3;
	defaultReverse: boolean;
	support?: ThreadFaceInfo;
	request?: number;
	revision?: number;
	error?: string;
}

interface Preview {
	key: string;
	request: number;
	step: ThreadStep;
	result?: Extract<ThreadResult, { type: 'thread-preview' }>;
}

export class ThreadController {
	readonly toolButton = button('thread-tool');
	readonly form = element<HTMLFormElement>('thread-settings');
	readonly applyButton = button('thread-apply');
	readonly missingReference = 'The thread face or starting rim is missing or ambiguous. Select it again.';
	edit?: Draft;

	private readonly series = select('thread-series');
	private readonly designation = select('thread-designation');
	private readonly rememberSize = input('thread-remember-size');
	private readonly fit = select('thread-fit');
	private readonly diameterOffset = input('thread-diameter-offset');
	private readonly extent = segmented<'full' | 'length'>('thread-extent');
	private readonly offset = input('thread-offset');
	private readonly length = input('thread-length');
	private readonly modeled = input('thread-modeled');
	private readonly direction = segmented<'right' | 'left'>('thread-direction');
	private readonly pickButton = button('thread-pick-face');
	private readonly clearButton = button('thread-clear-face');
	private readonly flip = input('thread-flip-start');
	private readonly status = element('thread-status');
	private lastSize?: ThreadEntry;
	private selectionError?: string;
	private preview?: Preview;
	private previewWorker?: Worker;
	private activePreviewRequest?: number;
	private timer?: number;

	constructor(private readonly workspace: WorkspaceBindings) {
		this.series.replaceChildren(...threadSeriesGroups.map(([label, series]) => {
			const group = document.createElement('optgroup');
			group.label = label;
			group.append(...series.map(id => new Option(threadSeries[id], id)));
			return group;
		}));
		try {
			const saved = JSON.parse(localStorage.getItem(threadSizeStorageKey) ?? '{}');
			this.rememberSize.checked = saved?.remember === true;
			if (typeof saved?.designation === 'string' && typeof saved.internal === 'boolean') {
				this.lastSize = threadEntry(saved.designation, saved.internal);
			}
		} catch {
			// The tool can still remember sizes during this session.
		}
		this.toolButton.onclick = () => this.begin();
		button('cancel-thread').onclick = () => this.cancel();
		this.form.onsubmit = event => { event.preventDefault(); this.apply(); };
		const refreshSettings = () => this.sync();
		this.form.oninput = refreshSettings;
		this.form.onchange = refreshSettings;
		this.direction.onchange = refreshSettings;
		this.extent.onchange = refreshSettings;
		this.series.onchange = () => {
			this.updateDesignations(this.edit?.size ?? this.selectedSize());
			this.suggestExtent();
		};
		this.designation.onchange = () => {
			const size = this.selectedSize();
			if (size) this.setSize(size);
			this.suggestExtent();
		};
		this.rememberSize.onchange = () => {
			if (this.rememberSize.checked && !this.edit?.size && this.lastSize) {
				this.series.value = this.lastSize.series;
				this.updateDesignations(this.lastSize);
				this.suggestExtent();
			}
			this.saveSizePreference();
		};
		this.pickButton.onclick = () => element('viewport').focus();
		this.clearButton.onclick = () => this.clearPicks();
	}

	begin(feature?: ThreadFeature): void {
		if (!this.workspace.modelTools.canOpen('thread', Boolean(feature))) return;
		if (this.workspace.tool === 'thread' && this.edit?.feature === feature) return;
		const settings = feature?.settings;
		const flipStart = settings?.flipStart ?? false;
		const faces = feature ? feature.faces.map(saved => ({ pick: saved, saved, defaultReverse: saved.reverse !== flipStart }))
			: this.workspace.selectedFaceRefs().map(pick => ({ pick, defaultReverse: false }));
		const definition = feature && threadEntryForWall(feature.settings.designation, feature.faces[0].internal);
		const size = feature ? definition : this.rememberSize.checked ? this.lastSize : undefined;
		this.edit = { feature, faces, size, extentSize: feature && definition };
		this.selectionError = undefined;
		this.series.value = size?.series ?? 'iso_coarse';
		this.extent.value = settings?.length != null ? 'length' : 'full';
		this.modeled.checked = settings?.modeled ?? true;
		this.flip.checked = flipStart;
		this.direction.value = settings?.left ? 'left' : 'right';
		this.diameterOffset.value = String(settings?.diameterOffset ?? 0);
		this.offset.value = String(settings?.offset ?? 0);
		this.length.value = String(settings?.length ?? 10);
		this.workspace.restoreFeatureExpressions(feature);
		this.workspace.profileRequestSeq++;
		this.workspace.currentUnion = undefined;
		this.workspace.currentId = undefined;
		this.workspace.selectedFeatureId = feature?.id;
		this.workspace.profileSelection = [];
		this.workspace.sceneSelection = [];
		this.workspace.selectedEdges = [];
		this.workspace.tool = 'thread';
		this.updateDesignations(size, settings?.fit);
		this.workspace.updateInspector();
	}

	cancel(): void {
		this.workspace.tool = 'select';
		this.workspace.updateInspector();
	}

	private clearPicks(): void {
		if (!this.edit) return;
		this.edit.faces = [];
		if (!this.rememberSize.checked) this.edit.size = undefined;
		this.selectionError = undefined;
		this.updateDesignations(this.edit.size);
		this.sync();
	}

	private baseReady(): boolean {
		const { modelBuild, documents, tool } = this.workspace;
		return tool === 'thread' && !documents.isOpening && modelBuild.preparedSequence === modelBuild.buildSequence
			&& modelBuild.rolledBackFeatureId === this.edit?.feature?.id
			&& (this.edit?.feature ? modelBuild.filletBaseRevision : modelBuild.solidRevision) === modelBuild.revision;
	}

	pick({ body, face }: BodyPick, point: Point3, addOnly: boolean): void {
		const draft = this.edit;
		if (!draft || !this.baseReady() || face === undefined) return;
		const key = this.workspace.modelBuild.bodies.find(item => item.id === body)?.faceKeys[face];
		if (!key) return;
		const pick = { body, face: key };
		const existing = draft.faces.findIndex(item => sameFacePick(item.pick, pick));
		if (existing >= 0) {
			if (addOnly) return;
			draft.faces.splice(existing, 1);
			this.updateDesignations(draft.size);
		} else {
			draft.faces.push({ pick, point, defaultReverse: false });
		}
		this.selectionError = undefined;
		this.sync();
	}

	private selectedSize(): ThreadEntry | undefined {
		const id = this.designation.value;
		const faces = this.edit?.faces ?? [];
		const internal = faces.find(face => face.support)?.support?.internal ?? this.edit?.size?.internal ?? false;
		return threadEntry(id, internal) ?? threadEntry(id, !internal);
	}

	private setSize(size: ThreadEntry): void {
		if (this.edit) this.edit.size = size;
		if (size === this.lastSize) return;
		this.lastSize = size;
		this.saveSizePreference();
	}

	private wallLength(): number {
		return Math.min(...(this.edit?.faces ?? []).flatMap(({ support }) =>
			support ? [new Vector3(...support.ends[0]).distanceTo(new Vector3(...support.ends[1]))] : []));
	}

	/** A bottle's thread takes a part of its neck: fills in which one when such a size is chosen. */
	private suggestExtent(): void {
		const draft = this.edit;
		const available = this.wallLength();
		if (!draft?.size || draft.size === draft.extentSize || !Number.isFinite(available)) return;
		const previous = draft.extentSize?.extent;
		const { extent } = draft.size;
		draft.extentSize = draft.size;
		if (extent) {
			const length = Math.min(extent.length, available);
			this.extent.value = 'length';
			this.length.value = String(Number(length.toFixed(5)));
			this.offset.value = String(Number(Math.min(extent.offset, available - length).toFixed(5)));
		} else if (previous) {
			this.extent.value = 'full';
			this.offset.value = '0';
			this.length.value = String(Number(available.toFixed(5)));
		}
	}

	private saveSizePreference(): void {
		try {
			localStorage.setItem(threadSizeStorageKey, JSON.stringify({
				remember: this.rememberSize.checked,
				designation: this.lastSize?.id,
				internal: this.lastSize?.internal,
			}));
		} catch {
			// The tool can still remember sizes during this session.
		}
	}

	private updateDesignations(preferred?: ThreadEntry, preferredFit?: ThreadFit): void {
		const faces = this.edit?.faces ?? [];
		const supports = faces.flatMap(face => face.support ? [face.support] : []);
		const support = supports[0];
		const sides = faces.flatMap(face => {
			const side = face.support?.internal ?? face.saved?.internal;
			return side === undefined ? [] : [side];
		});
		const internal = support?.internal ?? sides[0] ?? preferred?.internal ?? false;
		const series = this.series.value as ThreadSeries;
		const entries = threadEntries(series, internal).filter(entry => supports.every(wall => {
			const definition = threadEntryForWall(entry.id, wall.internal);
			return definition && (definition.profile.taper || Math.abs(wall.radii[1] - wall.radii[0]) < 1e-6);
		}));
		const options = entries.map(({ id, label }) => new Option(label, id));
		this.designation.replaceChildren(...options);
		const previous = preferred && threadEntryForWall(preferred.id, internal);
		const size = entries.find(entry => entry.id === previous?.id) ?? (preferred
			? nearestThreadEntry(entries, threadMajorDiameter(preferred), 'major')
			: support && nearestThreadEntry(entries, support.radii[0] + support.radii[1]));
		if (size) {
			this.designation.value = size.id;
			this.setSize(size);
		}
		const fits = threadFits(series, internal, sides.some(side => side !== internal));
		const fit = preferredFit ?? this.fit.value as ThreadFit;
		this.fit.replaceChildren(...fits.map(option => new Option(
			option === 'basic' ? 'Basic' : option === 'custom' ? 'Custom' : option.replace('/', ' / '), option)));
		const sideFit = threadFitForWall(fit, internal);
		this.fit.value = fits.includes(fit) ? fit : fits.find(option => threadFitForWall(option, internal) === sideFit) ?? 'basic';
	}

	private feature(): ThreadFeature | undefined {
		const draft = this.edit;
		if (!draft?.faces.length) return;
		const flipStart = this.flip.checked;
		const faces: ThreadReference[] = [];
		for (const { pick, support, defaultReverse } of draft.faces) {
			if (!support) return;
			const reverse = defaultReverse !== flipStart;
			faces.push({ body: pick.body, face: pick.face, internal: support.internal, reverse,
				startEdge: support.edgeKeys[Number(reverse)][0] });
		}
		const partial = this.extent.value === 'length';
		const fit = this.fit.value as ThreadFit;
		const settings: ThreadSettings = {
			catalog: threadCatalogVersion, designation: this.designation.value, fit,
			...(fit === 'custom' ? { diameterOffset: this.workspace.fieldNumber(this.diameterOffset) } : {}),
			modeled: this.modeled.checked, left: this.direction.value === 'left',
			offset: partial ? this.workspace.fieldNumber(this.offset) : 0,
			length: partial ? this.workspace.fieldNumber(this.length) : null,
			...(flipStart ? { flipStart } : {}),
		};
		return { kind: 'thread', id: draft.feature?.id ?? this.workspace.newId(), faces, settings,
			...(draft.feature?.name ? { name: draft.feature.name } : {}), ...(draft.feature?.suppressed ? { suppressed: true } : {}) };
	}

	private guide(step: ThreadStep, target: ThreadStep['targets'][number], support: ThreadFaceInfo): LocatedThreadGuide | undefined {
		const first = Number(target.reverse);
		const ends = support.ends.map(point => new Vector3(...point));
		const axis = ends[1 - first].clone().sub(ends[first]);
		const available = axis.length();
		const length = step.length ?? available - step.offset;
		if (length <= 0 || length + step.offset > available + 1e-7) return;
		axis.normalize();
		const slope = (support.radii[1 - first] - support.radii[first]) / available;
		return { body: target.target, guide: { start: ends[first].addScaledVector(axis, step.offset).toArray(), axis: axis.toArray(), radial: support.radial,
			length, crestRadius: support.radii[first] + slope * step.offset, slope, internal: support.internal, left: step.left,
			pitch: target.profile.pitch, starts: target.profile.starts ?? 1, gauge: target.profile.taper ? target.profile.gaugeOffset : null } };
	}

	private dispatch(): void {
		const preview = this.preview;
		if (!preview || preview.result || !this.baseReady()) return;
		const request = { type: 'thread-preview', request: preview.request,
			step: preview.step, steps: this.workspace.modelBuild.builtSteps } satisfies ModelRequest;
		// Keep the preview booleans out of the worker that measures new picks.
		if (!this.previewWorker) {
			const worker = new Worker(new URL('./modelWorker.ts', import.meta.url), { type: 'module' });
			worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
				if (this.previewWorker === worker && data.type === 'thread-preview') this.receive(data);
			};
			worker.onerror = () => {
				if (this.previewWorker !== worker) return;
				const request = this.activePreviewRequest;
				this.stopPreview(true);
				if (request !== undefined && this.preview?.request === request) {
					this.preview.result = { type: 'thread-preview', request, failure: 'The modeling worker could not preview the threads.' };
					this.sync();
				}
			};
			this.previewWorker = worker;
		}
		this.activePreviewRequest = preview.request;
		this.previewWorker.postMessage(request);
	}

	private stopPreview(release = false): void {
		window.clearTimeout(this.timer);
		if (!release && this.activePreviewRequest === undefined) return;
		this.previewWorker?.terminate();
		this.previewWorker = undefined;
		this.activePreviewRequest = undefined;
	}

	private measureFaces(draft: Draft, revision: number): void {
		for (const face of draft.faces) {
			if (face.revision === revision || !this.workspace.hasFace(face.pick)) continue;
			face.support = undefined;
			face.error = undefined;
			face.revision = revision;
			face.request = this.workspace.nextRequest();
			this.workspace.modelWorker.send({ type: 'thread-face', request: face.request, pick: face.pick, steps: this.workspace.modelBuild.builtSteps });
		}
	}

	/** Whether the thread differs when it starts from the other end. */
	private hasDirection(internal: boolean): boolean {
		const profile = threadEntryForWall(this.designation.value, internal)?.profile;
		return Boolean(profile && (profile.taper || profile.flanks[0] !== profile.flanks[1]));
	}

	sync(): void {
		const draft = this.edit;
		const view = this.workspace.view;
		if (!draft || this.workspace.tool !== 'thread' || this.workspace.documents.isOpening) {
			if (draft) {
				this.stopPreview(true);
				this.edit = this.preview = undefined;
				view?.setThreadGuides();
				if (!this.workspace.previewHold) view?.setFaceToolPreview('thread');
			}
			return;
		}
		const ready = this.baseReady();
		const revision = this.workspace.modelBuild.revision;
		const picks = ready ? this.workspace.resolveFacePicks(draft.faces.map(face => face.pick)) : [];
		if (ready) this.measureFaces(draft, revision);
		const count = draft.faces.length;
		this.pickButton.textContent = count ? `${count} selected` : 'Select in 3D';
		this.pickButton.setAttribute('aria-label', count ? `${count} thread ${count === 1 ? 'wall' : 'walls'} selected` : 'Select thread walls');
		this.pickButton.classList.toggle('empty', !count);
		setBlocked(this.pickButton, ready ? undefined : waitFor.model);
		this.clearButton.hidden = !count;
		this.designation.disabled = !draft.faces.some(face => face.support);
		const custom = this.fit.value === 'custom';
		this.diameterOffset.disabled = element('thread-diameter-offset-row').hidden = !custom;
		const partial = this.extent.value === 'length';
		this.offset.disabled = this.length.disabled = !partial;
		element('thread-offset-row').hidden = element('thread-length-row').hidden = !partial;
		element('thread-start-row').hidden = !partial && !draft.faces.some(face => face.support
			&& this.hasDirection(face.support.internal));
		this.flip.disabled = !ready || draft.faces.some(face => !face.support);
		view?.setFaceToolSelection('thread', picks);
		const feature = ready && picks.length === count ? this.feature() : undefined;
		const referenceError = draft.faces.find(face => face.error)?.error
			?? (ready && count !== picks.length ? this.missingReference : undefined);
		const step = feature && !referenceError ? threadStep(feature) : undefined;
		const key = step && JSON.stringify([revision, step]);
		if (this.preview?.key !== key) {
			this.stopPreview();
			this.preview = step && key ? { key, step, request: this.workspace.nextRequest() } : undefined;
			view?.setFaceToolPreview('thread');
			view?.setThreadGuides(step?.modeled ? step.targets.flatMap((target, index) => {
				const guide = this.guide(step, target, draft.faces[index].support!);
				return guide ? [guide] : [];
			}) : undefined);
			if (step) this.timer = window.setTimeout(() => this.dispatch(), 100);
		}
		const error = referenceError ?? (feature && threadError(feature.settings, feature.faces)) ?? this.preview?.result?.failure;
		const message = error ?? this.selectionError ?? (!ready ? 'Preparing model…' : !count ? 'Select round walls on shafts or holes.'
			: !feature ? 'Measuring the walls…' : !this.preview?.result ? (feature.settings.modeled ? 'Building modeled thread preview…' : 'Updating preview…')
				: 'Click a selected wall to remove it. Shift-click adds walls.');
		this.status.textContent = message;
		this.status.classList.toggle('error', Boolean(error || this.selectionError));
		setBlocked(this.applyButton, !ready || this.preview?.result?.guides?.length !== count || error ? message : undefined);
	}

	receive(data: ThreadResult): void {
		if (data.type === 'thread-face') {
			const draft = this.edit;
			const face = draft?.faces.find(face => face.request === data.request);
			if (!draft || !face || !this.baseReady() || face.revision !== this.workspace.modelBuild.revision) return;
			if (!data.face) {
				const error = data.failure ?? this.missingReference;
				if (face.saved) face.error = error;
				else {
					draft.faces = draft.faces.filter(item => item !== face);
					this.selectionError = error;
				}
			} else {
				const keepSize = this.rememberSize.checked || draft.feature !== undefined || draft.faces.some(item => item.support);
				this.measureStart(face, data.face, draft.feature?.settings.flipStart ?? false);
				this.updateDesignations(keepSize ? draft.size : undefined);
				if (this.extent.value === 'full') {
					this.length.value = String(Number(this.wallLength().toFixed(5)));
				}
				this.suggestExtent();
			}
		} else {
			const preview = this.preview;
			if (preview?.request !== data.request || !this.baseReady()) return;
			if (data.request === this.activePreviewRequest) this.activePreviewRequest = undefined;
			preview.result = data;
			if (preview.step.modeled && data.guides) this.workspace.view?.setThreadGuides(data.guides);
			if (data.guides) this.workspace.view?.setFaceToolPreview('thread',
				data.bodies?.map(body => ({ ...body, faceMap: [] })), preview.step.modeled ? undefined : data.guides);
		}
		this.sync();
	}

	private measureStart(face: DraftFace, support: ThreadFaceInfo, savedFlip: boolean): void {
		face.support = support;
		const { ends, radii, internal, edgeKeys } = support;
		if (face.saved) {
			const { startEdge } = face.saved;
			if (internal !== face.saved.internal) face.error = this.missingReference;
			if (startEdge) {
				const indices = edgeKeys.flatMap((edges, index) => edges.some(edge => sameEdge(edge, startEdge)) ? [index] : []);
				if (indices.length === 1) face.defaultReverse = (indices[0] === 1) !== savedFlip;
				else face.error = this.missingReference;
			}
		} else if (Math.abs(radii[1] - radii[0]) > 1e-6) {
			face.defaultReverse = internal ? radii[1] > radii[0] : radii[1] < radii[0];
		} else if (face.point) {
			const point = new Vector3(...face.point);
			face.defaultReverse = point.distanceToSquared(new Vector3(...ends[1])) < point.distanceToSquared(new Vector3(...ends[0]));
		}
	}

	workerFailed(): void {
		for (const face of this.edit?.faces ?? []) face.error = 'The modeling worker could not preview the threads.';
		this.sync();
	}

	apply(): void {
		this.sync();
		const updated = this.feature();
		if (!updated || this.applyButton.disabled) return;
		this.workspace.saveFeatureExpressions(updated);
		const previous = this.edit?.feature;
		const changed = !previous || JSON.stringify(previous.faces) !== JSON.stringify(updated.faces)
			|| JSON.stringify(previous.settings) !== JSON.stringify(updated.settings)
			|| JSON.stringify(previous.expressions) !== JSON.stringify(updated.expressions);
		if (changed) {
			const before = this.workspace.checkpoint();
			if (previous) {
				const index = this.workspace.documents.project.features.indexOf(previous);
				if (index < 0) return;
				this.workspace.documents.project.features[index] = updated;
			} else this.workspace.insertFeature(updated);
			this.workspace.history.record(before);
		}
		const rolledBack = this.workspace.modelBuild.rolledBackFeatureId !== undefined;
		if (this.preview?.result?.bodies?.length && (changed || rolledBack)) this.workspace.holdToolPreview('faceTool');
		this.workspace.tool = 'select';
		this.workspace.selectedFeatureId = updated.id;
		this.workspace.updateInspector();
		if (changed && !rolledBack) void this.workspace.modelBuild.rebuild(updated);
	}
}
