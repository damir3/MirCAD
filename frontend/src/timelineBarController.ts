import { needsWebGL, setBlocked, waitFor } from './blocked';
import { constructionModes } from './construction';
import type { ConstructionDisplay } from './constructionGizmo';
import type { ContextMenuEntry } from './contextMenu';
import { button, element } from './dom';
import {
	describeConstruction,
	describeFeature,
	describeSketch,
	lostEdgesMessage,
	type TimelineItemPresentation,
} from './featurePresentation';
import { mircadIcons } from './icons';
import { toothedFace } from './primitives';
import { UNRESOLVED_REFERENCE } from './modelProtocol';
import { isSheetFeature, isCurveFeature } from './project';
import type { Feature, ProjectItem } from './project';
import {
	resolveFeatureHoverGeometry,
	type TimelineEntry,
} from './timelineModel';
import { createTimelineMarker, positionTimelineMarker } from './timelineMarkerView';
import { missingSheetEdge, missingSheetFace } from './sheetToolController';
import { missingTabJoint } from './tabSlotController';
import { missingTrimInput } from './trimToolController';
import { missingFillInput } from './boundaryFillController';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'nests' | 'applyRename' | 'beginNewSketch' | 'sketchOnFace' | 'bodyName' | 'chooseSketch' | 'circularPatternToolController'
	| 'confirmDialog' | 'construction' | 'currentId' | 'currentUnion' | 'documents' | 'draftToolController'
	| 'edgeTools' | 'editFeature' | 'editingFeatureId' | 'extrusion' | 'featureIndexById' | 'featureName'
	| 'finishInlineRename' | 'holeToolController' | 'embossToolController' | 'threadToolController' | 'isFeatureRolledBackByMarker' | 'isTimelineRolledBack'
	| 'lofting' | 'mirrorToolController' | 'modelBuild' | 'modelShell' | 'moveToolController' | 'number'
	| 'modalOpen' | 'pathPatternToolController' | 'patternToolController' | 'primitives'
	| 'pullToolController' | 'removeToolController' | 'requestDeletion' | 'revolution'
	| 'scaleToolController' | 'selectTreeTarget' | 'selectedFeatureId' | 'selectedSketch'
	| 'shellToolController' | 'show' | 'sketchSession' | 'sketchVisibilityOverrides' | 'splitBodyToolController'
	| 'sheetTools' | 'boundaryFill' | 'trimTool' | 'surfaceTools' | 'sweeping' | 'timeline' | 'toggleFeatureSuppression' | 'tool' | 'treeContextMenu' | 'updateVisibility'
	| 'view' | 'visibility'
>;

interface ActiveTimelineRename {
	entry: TimelineEntry;
	input: HTMLInputElement;
	settled: boolean;
}

const VIEWPORT_MARGIN = 8;

export class TimelineBarController {
	private readonly bar = element('timeline-bar');
	private readonly startBtn = button('timeline-start');
	private readonly prevBtn = button('timeline-prev');
	private readonly playBtn = button('timeline-play');
	private readonly nextBtn = button('timeline-next');
	private readonly endBtn = button('timeline-end');
	private readonly trackWrap = element('timeline-track-wrap');
	private readonly track = element('timeline-track');
	private readonly counter = button('timeline-counter');

	private readonly tooltip: HTMLDivElement;
	private readonly renamePopover: HTMLDivElement;
	private readonly supportsPopover: boolean;

	private activeRename: ActiveTimelineRename | undefined;
	private hoveredEntry: TimelineEntry | undefined;
	private draggingMarker = false;
	private updating = false;
	private lastEntryCount = 0;
	private lastMarkerAfterId: number | null | undefined;
	private presentations = new Map<number, TimelineItemPresentation>();

	constructor(private readonly workspace: Workspace) {
		this.tooltip = document.createElement('div');
		this.tooltip.className = 'mircad-timeline-tooltip';
		this.tooltip.setAttribute('role', 'tooltip');
		this.tooltip.hidden = true;

		this.renamePopover = document.createElement('div');
		this.renamePopover.className = 'mircad-timeline-rename';
		this.renamePopover.hidden = true;

		this.supportsPopover = typeof (this.tooltip as HTMLElement & { showPopover?: unknown }).showPopover === 'function';
		if (this.supportsPopover) {
			this.tooltip.setAttribute('popover', 'manual');
			this.renamePopover.setAttribute('popover', 'manual');
		}
		this.workspace.modelShell.append(this.tooltip, this.renamePopover);

		this.startBtn.onclick = () => this.workspace.timeline.rollToStart();
		this.prevBtn.onclick = () => this.workspace.timeline.stepBack();
		this.playBtn.onclick = () => {
			this.clearHover();
			this.workspace.timeline.togglePlayback();
		};
		this.nextBtn.onclick = () => this.workspace.timeline.stepForward();
		this.endBtn.onclick = () => this.workspace.timeline.rollToEnd();
		this.counter.onclick = () => {
			if (this.workspace.timeline.isTimelineRolledBack()) this.workspace.timeline.rollToEnd();
		};

		this.workspace.timeline.setPlaybackListener(() => {
			if (this.workspace.timeline.isPlaying) this.clearHover();
			this.syncTransport();
		});

		this.track.addEventListener('wheel', event => {
			if (this.track.scrollWidth <= this.track.clientWidth) return;
			if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && !event.ctrlKey) {
				event.preventDefault();
				this.track.scrollLeft += event.deltaY;
				this.hideTooltip();
				this.syncOverflowIndicators();
			}
		}, { passive: false });

		this.track.addEventListener('scroll', () => {
			this.hideTooltip();
			this.syncOverflowIndicators();
			if (this.activeRename && !this.activeRename.settled) {
				const btn = this.findEntryButton(this.activeRename.entry);
				if (btn) this.positionAbove(this.renamePopover, btn, 8);
			}
		}, { passive: true });

		this.track.addEventListener('pointerleave', () => this.clearHover());
		this.track.addEventListener('click', event => {
			const target = event.target instanceof Element ? event.target : null;
			const btn = target?.closest<HTMLButtonElement>('.timeline-node-button');
			if (btn && !btn.disabled && document.activeElement !== btn) {
				btn.focus({ preventScroll: true });
			}
		}, true);

		this.track.addEventListener('dblclick', event => {
			const btn = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.timeline-node-button') : null;
			const entry = this.entryFromElement(btn);
			if (entry) this.editEntry(entry);
		});

		this.track.addEventListener('contextmenu', event => {
			const targetEl = event.target instanceof Element
				? event.target
				: event.target instanceof Node ? event.target.parentElement : null;
			if (!targetEl || targetEl.closest('.mircad-timeline-marker')) return;
			event.preventDefault();
			const node = targetEl.closest<HTMLElement>('.timeline-node');
			const btn = node?.querySelector<HTMLButtonElement>('.timeline-node-button') ?? null;
			const entry = this.entryFromElement(node);
			if (!node || !entry) return;
			this.openContextMenu(entry, event.clientX, event.clientY, {
				anchorEl: btn,
				highlightEl: node,
			});
		});

		if (typeof ResizeObserver !== 'undefined') {
			new ResizeObserver(() => {
				const marker = document.getElementById('timeline-marker');
				if (marker && this.track.contains(marker)) {
					positionTimelineMarker(marker, this.track, this.workspace.timeline.timelineSlotCount());
				}
				this.syncOverflowIndicators();
			}).observe(this.track);
		}
		window.addEventListener('resize', () => {
			this.syncOverflowIndicators();
			this.hideTooltip();
			if (this.activeRename && !this.activeRename.settled) {
				const btn = this.findEntryButton(this.activeRename.entry);
				if (btn) this.positionAbove(this.renamePopover, btn, 8);
			}
		});
		window.addEventListener('blur', () => this.clearHover());
	}

	get element(): HTMLElement {
		return this.bar;
	}

	focusTrack(): void {
		const active = this.track.querySelector<HTMLButtonElement>('.timeline-node.selected .timeline-node-button')
			?? this.track.querySelector<HTMLButtonElement>('.timeline-node-button')
			?? this.track;
		active.focus({ preventScroll: true });
	}

	contains(node: Node | null): boolean {
		return Boolean(node && (this.bar.contains(node) || this.renamePopover.contains(node)));
	}

	hasActiveRename(): boolean {
		return Boolean(this.activeRename && !this.activeRename.settled);
	}

	closeInteractions(): void {
		this.workspace.timeline.stopPlayback();
		this.clearHover();
		this.finishRename(false, false);
	}

	clearHover(): void {
		this.hoveredEntry = undefined;
		this.hideTooltip();
		this.workspace.view?.setExternalHover(undefined);
	}

	private showPopoverElement(el: HTMLElement): void {
		el.hidden = false;
		if (this.supportsPopover) {
			try {
				(el as HTMLElement & { showPopover: () => void }).showPopover();
			} catch {
				// Ignore if already open.
			}
		}
	}

	private hidePopoverElement(el: HTMLElement): void {
		if (this.supportsPopover) {
			try {
				(el as HTMLElement & { hidePopover: () => void }).hidePopover();
			} catch {
				// Ignore if already closed.
			}
		}
		el.hidden = true;
	}

	private positionAbove(el: HTMLElement, anchor: HTMLElement, gap = 6): void {
		const anchorRect = anchor.getBoundingClientRect();
		const width = el.offsetWidth;
		const height = el.offsetHeight;
		const centerX = anchorRect.left + anchorRect.width / 2;
		const left = Math.max(VIEWPORT_MARGIN, Math.min(window.innerWidth - width - VIEWPORT_MARGIN, Math.round(centerX - width / 2)));
		let top = Math.round(anchorRect.top - height - gap);
		if (top < VIEWPORT_MARGIN) {
			top = Math.min(window.innerHeight - height - VIEWPORT_MARGIN, Math.round(anchorRect.bottom + gap));
		}
		el.style.left = `${left}px`;
		el.style.top = `${top}px`;
	}

	private hideTooltip(): void {
		if (!this.tooltip.hidden) this.hidePopoverElement(this.tooltip);
	}

	private showTooltip(entry: TimelineEntry, stepIndex: number, total: number, anchor: HTMLElement, rolledBack: boolean, editing: boolean): void {
		if (this.draggingMarker || this.workspace.treeContextMenu.isOpen || this.hasActiveRename()) {
			this.hideTooltip();
			return;
		}
		const info = this.presentations.get(entry.id);
		if (!info) {
			this.hideTooltip();
			return;
		}
		const header = document.createElement('div');
		header.className = 'mircad-timeline-tooltip-header';
		const title = document.createElement('span');
		title.className = 'mircad-timeline-tooltip-title';
		title.textContent = info.label;
		const indexBadge = document.createElement('span');
		indexBadge.className = 'mircad-timeline-tooltip-index';
		indexBadge.textContent = `#${stepIndex + 1}/${total}`;
		header.append(title, indexBadge);

		const nodes: HTMLElement[] = [header];
		if (info.detail) {
			const detail = document.createElement('div');
			detail.className = 'mircad-timeline-tooltip-detail';
			detail.textContent = info.detail;
			nodes.push(detail);
		}
		const warning = editing || rolledBack ? undefined : info.warning;
		const statusText = info.blockedReason ?? warning
			?? (editing ? 'Editing' : rolledBack ? 'Rolled back' : info.status);
		if (statusText) {
			const status = document.createElement('div');
			status.className = 'mircad-timeline-tooltip-status';
			if (info.blockedReason) status.classList.add('is-error');
			else if (warning) status.classList.add('is-warning');
			else if (editing) status.classList.add('is-editing');
			status.textContent = statusText;
			nodes.push(status);
		}
		this.tooltip.replaceChildren(...nodes);
		this.showPopoverElement(this.tooltip);
		this.positionAbove(this.tooltip, anchor, 8);
	}

	private apply3DHover(entry: TimelineEntry, rolledBack: boolean): void {
		const view = this.workspace.view;
		if (!view || this.draggingMarker || this.workspace.timeline.isPlaying || this.workspace.sketchSession.phase !== 'model' || rolledBack) {
			view?.setExternalHover(undefined);
			return;
		}
		if (entry.kind === 'feature') {
			const feature = this.workspace.documents.project.features.find(f => f.id === entry.id);
			if (!feature) {
				view.setExternalHover(undefined);
				return;
			}
			const blocked = this.workspace.modelBuild.blockedFeatures.has(feature.id)
				|| this.workspace.modelBuild.kernelBlockedFillets.includes(feature.id);
			const geom = resolveFeatureHoverGeometry(
				feature,
				this.workspace.modelBuild.bodies,
				this.workspace.modelBuild.splitBodiesByFeature,
				this.workspace.modelBuild.builtSteps,
				blocked,
			);
			view.setExternalHover(geom.faces.length || geom.bodies.length
				? { kind: 'feature', faces: geom.faces, bodies: geom.bodies }
				: undefined);
			return;
		}
		if (entry.kind === 'sketch') {
			const hidden = !this.workspace.visibility.sketches.group || this.workspace.visibility.sketches.hidden.has(entry.id);
			view.setExternalHover({ kind: 'sketch', id: entry.id, revealHidden: hidden });
			return;
		}
		const item = this.workspace.construction.constructionEntry(entry.id);
		if (!item) {
			view.setExternalHover(undefined);
			return;
		}
		const hidden = !this.workspace.visibility.construction.group || this.workspace.visibility.construction.hidden.has(entry.id);
		let ghost: ConstructionDisplay | undefined;
		if (hidden) {
			const resolved = this.workspace.construction.constructionResolver().item(entry.id);
			if (resolved) {
				ghost = { id: entry.id, name: item.name, geometry: resolved.geometry, selected: false };
			}
		}
		view.setExternalHover({ kind: 'construction', id: entry.id, ghost });
	}

	private blockedMessage(feature: Feature): string | undefined {
		const direct = this.workspace.modelBuild.blockedFeatures.get(feature.id);
		if (direct === UNRESOLVED_REFERENCE) return this.missingReference(feature) ?? direct;
		if (direct) return direct;
		if (!this.workspace.modelBuild.kernelBlockedFillets.includes(feature.id)) return undefined;
		return this.missingReference(feature);
	}

	/** Why the model could not build `feature`, when a reference it uses is missing. */
	missingReference(feature: Feature): string | undefined {
		switch (feature.kind) {
			case 'chamfer': return this.workspace.edgeTools.missingChamferEdge;
			case 'pull': return this.workspace.pullToolController.missingPullFace;
			case 'shell': return this.workspace.shellToolController.missingShellFace;
			case 'hole': return this.workspace.holeToolController.missingReference;
			case 'emboss': return this.workspace.embossToolController.missingReference;
			case 'thread': return this.workspace.threadToolController.missingReference;
			case 'draft': return this.workspace.draftToolController.missingDraftFace;
			case 'mirror': return this.workspace.mirrorToolController.missingMirrorPlane;
			case 'split_body': return this.workspace.splitBodyToolController.missingTool;
			case 'rectangular_pattern': return this.workspace.patternToolController.missingPatternReference;
			case 'circular_pattern': return this.workspace.circularPatternToolController.missingReference;
			case 'path_pattern': return this.workspace.pathPatternToolController.missingReference;
			case 'move': return this.workspace.moveToolController.missingMoveFace;
			case 'bend':
			case 'refold':
			case 'contour_flange':
			case 'surface_extrusion':
			case 'surface_revolution':
			case 'patch':
			case 'ruled':
			case 'surface_loft':
			case 'surface_sweep':
			case 'stitch':
			case 'reverse_normal':
			case 'align': return undefined;
			case 'unstitch':
			case 'thicken':
			case 'untrim':
			case 'flat_pattern':
			case 'unfold':
			case 'offset_surface': return missingSheetFace;
			case 'flange':
			case 'hem':
			case 'extend': return missingSheetEdge;
			case 'tab_slot': return missingTabJoint;
			case 'trim': return missingTrimInput;
			case 'boundary_fill': return missingFillInput;
			default: return this.workspace.edgeTools.missingFilletEdge;
		}
	}

	private entrySelected(entry: TimelineEntry): boolean {
		if (entry.kind === 'sketch') return this.workspace.selectedSketch() === entry.id;
		if (entry.kind === 'construction') return this.workspace.construction.selectedConstructionId === entry.id;
		const feature = this.workspace.documents.project.features.find(item => item.id === entry.id);
		if (!feature) return false;
		if (this.workspace.tool === 'mirror' && this.workspace.mirrorToolController.selectedFeatureIds().includes(feature.id)) return true;
		if (this.workspace.tool === 'pattern' && this.workspace.patternToolController.selectedFeatureIds().includes(feature.id)) return true;
		if (this.workspace.tool === 'circularPattern' && this.workspace.circularPatternToolController.selectedFeatureIds().includes(feature.id)) return true;
		if (this.workspace.tool === 'pathPattern' && this.workspace.pathPatternToolController.selectedFeatureIds().includes(feature.id)) return true;
		if (feature.kind === 'union') return this.workspace.currentUnion === feature;
		if (feature.kind === 'revolution' && this.workspace.tool === 'revolve') return this.workspace.revolution.revolveFeatureId === feature.id;
		if (feature.kind === 'loft' && this.workspace.tool === 'loft') return this.workspace.lofting.loftFeatureId === feature.id;
		if (isCurveFeature(feature) && this.workspace.surfaceTools.feature) return this.workspace.surfaceTools.feature.id === feature.id;
		if (feature.kind === 'boundary_fill' && this.workspace.boundaryFill.feature) return this.workspace.boundaryFill.feature.id === feature.id;
		if (feature.kind === 'trim' && this.workspace.trimTool.feature) return this.workspace.trimTool.feature.id === feature.id;
		if (isSheetFeature(feature) && this.workspace.sheetTools.feature) return this.workspace.sheetTools.feature.id === feature.id;
		if (feature.kind === 'sweep' && this.workspace.tool === 'sweep') return this.workspace.sweeping.sweepFeatureId === feature.id;
		if (feature.kind === 'extrusion' && this.workspace.tool === 'extrude') return this.workspace.extrusion.extrudeFeatureId === feature.id;
		return this.workspace.selectedFeatureId === feature.id;
	}

	private editingEntryId(): number | undefined {
		const featureId = this.workspace.editingFeatureId();
		if (featureId !== undefined) return featureId;
		if (this.workspace.tool === 'construct' && this.workspace.construction.constructionDraft?.id !== undefined) {
			return this.workspace.construction.constructionDraft.id;
		}
		return undefined;
	}

	private activePatternPickFilter(): ReadonlySet<number> | undefined {
		if (this.workspace.tool === 'mirror' && this.workspace.mirrorToolController.mirrorEdit?.object === 'features'
			&& !this.workspace.mirrorToolController.mirrorEdit.pickingPlane) {
			return this.workspace.mirrorToolController.patternableFeatureIds();
		}
		if (this.workspace.tool === 'pattern' && this.workspace.patternToolController.patternEdit?.object === 'features'
			&& this.workspace.patternToolController.patternEdit.pickSlot === 'objects') {
			return this.workspace.patternToolController.patternableFeatureIds();
		}
		if (this.workspace.tool === 'circularPattern'
			&& this.workspace.circularPatternToolController.circularEdit?.object === 'features'
			&& this.workspace.circularPatternToolController.circularEdit.pickSlot === 'objects') {
			return this.workspace.circularPatternToolController.patternableFeatureIds();
		}
		if (this.workspace.tool === 'pathPattern'
			&& this.workspace.pathPatternToolController.pathEdit?.object === 'features'
			&& this.workspace.pathPatternToolController.pathEdit.pickSlot === 'objects') {
			return this.workspace.pathPatternToolController.patternableFeatureIds();
		}
		return undefined;
	}

	private entryFromElement(el: Element | null): TimelineEntry | undefined {
		const node = el?.closest<HTMLElement>('.timeline-node');
		if (!node) return undefined;
		const kind = node.dataset.kind as TimelineEntry['kind'] | undefined;
		const id = Number(node.dataset.id);
		if ((kind === 'feature' || kind === 'sketch' || kind === 'construction') && Number.isFinite(id)) {
			return { kind, id };
		}
		return undefined;
	}

	private findEntryButton(entry: TimelineEntry): HTMLButtonElement | null {
		return this.track.querySelector<HTMLButtonElement>(`.timeline-node[data-kind="${entry.kind}"][data-id="${entry.id}"] .timeline-node-button`);
	}

	private entryCurrentName(entry: TimelineEntry): string | undefined {
		if (entry.kind === 'sketch') return this.workspace.documents.project.sketches.find(sketch => sketch.id === entry.id)?.name;
		if (entry.kind === 'construction') return this.workspace.construction.constructionEntry(entry.id)?.name;
		const index = this.workspace.documents.project.features.findIndex(feature => feature.id === entry.id);
		return index >= 0 ? this.workspace.featureName(this.workspace.documents.project.features[index], index) : undefined;
	}

	selectedFeatureTarget(): TimelineEntry | undefined {
		const feature = this.workspace.documents.project.features.find(f => this.entrySelected({ kind: 'feature', id: f.id }));
		return feature ? { kind: 'feature', id: feature.id } : undefined;
	}

	/** With `drawing`, a sketch that Nest made opens in the sketch editor. */
	private editEntry(entry: TimelineEntry, drawing = false): boolean {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening) return false;
		if (entry.kind === 'feature') {
			const feature = this.workspace.documents.project.features.find(f => f.id === entry.id);
			if (!feature || feature.kind === 'step_import') return false;
			this.workspace.editFeature(feature);
			return true;
		}
		if (entry.kind === 'sketch') {
			if (this.workspace.timeline.isItemRolledBackByMarker(entry.id)) {
				this.workspace.show('Roll the timeline marker past this sketch to edit it.');
				return false;
			}
			const sketch = this.workspace.documents.project.sketches.find(s => s.id === entry.id);
			if (!sketch || sketch.snapshot === undefined) return false;
			this.workspace.timeline.stopPlayback();
			// It cannot be drawn on without its face: choose one first.
			if (this.workspace.modelBuild.sketchesWithoutFace.has(sketch.id)) {
				this.workspace.beginNewSketch(sketch);
				return true;
			}
			if (sketch.nest && !drawing) {
				this.workspace.nests.begin(sketch);
				return true;
			}
			if (this.workspace.selectedSketch() !== sketch.id) this.workspace.chooseSketch(sketch.id, 'all');
			this.workspace.sketchSession.editSelected();
			return true;
		}
		const item = this.workspace.construction.constructionEntry(entry.id);
		if (!item) return false;
		this.workspace.construction.beginConstruction(constructionModes[item.mode].kind, item);
		return true;
	}

	private toggleVisibility(entry: { kind: 'sketch' | 'construction'; id: number }): void {
		const group = entry.kind === 'sketch' ? 'sketches' : 'construction';
		const layer = this.workspace.visibility[group];
		if (layer.hidden.has(entry.id)) layer.hidden.delete(entry.id);
		else layer.hidden.add(entry.id);
		if (group === 'sketches') this.workspace.sketchVisibilityOverrides.add(entry.id);
		this.workspace.updateVisibility();
	}

	private openContextMenu(
		entry: TimelineEntry,
		x: number,
		y: number,
		options?: { anchorEl?: HTMLElement | null; highlightEl?: HTMLElement | null; focusFirst?: boolean },
	): void {
		if (!this.workspace.sketchSession.isReady || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || this.workspace.confirmDialog.open || this.workspace.modalOpen()) return;
		this.clearHover();
		this.workspace.finishInlineRename(true, false);
		const name = this.entryCurrentName(entry);
		if (name === undefined) return;
		const index = this.workspace.timeline.entryIndexById(entry.id);
		const markerSlot = this.workspace.timeline.timelineSlotCount();
		const rolledBack = this.workspace.timeline.isItemRolledBackByMarker(entry.id);
		const alreadyAfter = index + 1 === markerSlot;
		const alreadyBefore = index === markerSlot;
		const items: ContextMenuEntry[] = [];

		if (entry.kind === 'feature') {
			const feature = this.workspace.documents.project.features.find(f => f.id === entry.id);
			if (!feature) return;
			if (feature.kind !== 'step_import') items.push({
				kind: 'action',
				id: 'edit',
				label: 'Edit',
				icon: mircadIcons.edit,
				shortcut: 'Enter',
				blocked: rolledBack && 'Roll timeline marker past this feature to edit',
				onSelect: () => this.editEntry(entry),
			});
			items.push(
				{
					kind: 'action',
					id: 'rename',
					label: 'Rename',
					icon: mircadIcons.rename,
					shortcut: 'F2',
					onSelect: () => this.startRename(entry),
				},
				{
					kind: 'action',
					id: 'suppress',
					label: feature.suppressed ? 'Unsuppress' : 'Suppress',
					icon: feature.suppressed ? mircadIcons.resume : mircadIcons.pause,
					onSelect: () => this.workspace.toggleFeatureSuppression(feature),
				},
			);
			if (feature.kind === 'primitive' && feature.shape.type === 'gear') {
				const toothed = toothedFace(feature.shape);
				const face = { feature: feature.id, role: toothed ?? 'start' };
				items.push({
					kind: 'action',
					id: 'sketch-on-gear',
					label: 'Sketch on Gear Face',
					icon: mircadIcons.new,
					blocked: rolledBack ? 'Roll timeline marker past this gear to sketch on it' : feature.suppressed && 'Unsuppress this gear to sketch on it',
					title: `A sketch on the gear's ${face.role} face, with its outline projected`,
					onSelect: () => this.workspace.sketchOnFace(face),
				}, {
					kind: 'action',
					id: 'copy-gear-profile',
					label: 'Copy Gear Profile to Sketch',
					icon: mircadIcons.new,
					blocked: rolledBack ? 'Roll timeline marker past this gear to sketch on it' : feature.suppressed ? 'Unsuppress this gear to sketch on it' : !toothed && 'Flanges cover the teeth at both ends of this pulley',
					title: 'A sketch with a fixed copy of the gear\'s outline, which does not follow later changes to the gear',
					onSelect: () => this.workspace.sketchOnFace(face, true),
				});
			}
		} else if (entry.kind === 'sketch') {
			const sketch = this.workspace.documents.project.sketches.find(s => s.id === entry.id);
			if (!sketch) return;
			const hidden = this.workspace.visibility.sketches.hidden.has(entry.id);
			items.push(
				{
					kind: 'action',
					id: 'edit',
					label: 'Edit',
					icon: mircadIcons.edit,
					shortcut: 'Enter',
					blocked: rolledBack ? 'Roll timeline marker past this sketch to edit' : sketch.snapshot === undefined && 'Wait until the sketch is loaded.',
					onSelect: () => this.editEntry(entry),
				},
				...sketch.nest ? [{
					kind: 'action' as const,
					id: 'edit-sketch',
					label: 'Edit Sketch',
					icon: mircadIcons.sketch,
					blocked: rolledBack ? 'Roll timeline marker past this sketch to edit' : sketch.snapshot === undefined && 'Wait until the sketch is loaded.',
					title: 'Draw on the sheet. Laying the parts out again replaces the drawing',
					onSelect: () => this.editEntry(entry, true),
				}] : [],
				{
					kind: 'action',
					id: 'change-sketch-plane',
					label: 'Change Sketch Plane',
					icon: mircadIcons.plane,
					blocked: rolledBack ? 'Roll timeline marker past this sketch to change its plane' : sketch.snapshot === undefined ? 'Wait until the sketch is loaded.' : !this.workspace.view && needsWebGL,
					onSelect: () => this.workspace.beginNewSketch(sketch),
				},
				{
					kind: 'action',
					id: 'toggle-visibility',
					label: hidden ? 'Show' : 'Hide',
					icon: hidden ? mircadIcons.eye : mircadIcons.eyeOff,
					onSelect: () => this.toggleVisibility({ kind: 'sketch', id: entry.id }),
				},
				{
					kind: 'action',
					id: 'rename',
					label: 'Rename',
					icon: mircadIcons.rename,
					shortcut: 'F2',
					onSelect: () => this.startRename(entry),
				},
			);
		} else {
			const item = this.workspace.construction.constructionEntry(entry.id);
			if (!item) return;
			const hidden = this.workspace.visibility.construction.hidden.has(entry.id);
			items.push(
				{
					kind: 'action',
					id: 'edit',
					label: 'Edit',
					icon: mircadIcons.edit,
					shortcut: 'Enter',
					blocked: rolledBack && 'Roll timeline marker past this construction item to edit',
					onSelect: () => this.editEntry(entry),
				},
				{
					kind: 'action',
					id: 'toggle-visibility',
					label: hidden ? 'Show' : 'Hide',
					icon: hidden ? mircadIcons.eye : mircadIcons.eyeOff,
					onSelect: () => this.toggleVisibility({ kind: 'construction', id: entry.id }),
				},
				{
					kind: 'action',
					id: 'rename',
					label: 'Rename',
					icon: mircadIcons.rename,
					shortcut: 'F2',
					onSelect: () => this.startRename(entry),
				},
			);
		}

		items.push(
			{ kind: 'separator' },
			{
				kind: 'action',
				id: 'roll-timeline-marker',
				label: 'Roll timeline marker here',
				icon: mircadIcons.timelineMarker,
				blocked: alreadyAfter && 'Timeline marker is already here',
				onSelect: () => this.workspace.timeline.rollTimelineMarkerAfter(entry.id),
			},
			{
				kind: 'action',
				id: 'roll-timeline-before',
				label: 'Roll timeline marker before',
				icon: mircadIcons.timelineStart,
				blocked: alreadyBefore && 'Timeline marker is already before this item',
				onSelect: () => this.workspace.timeline.rollTimelineMarkerBefore(entry.id),
			},
			{ kind: 'separator' },
			{
				kind: 'action',
				id: 'delete',
				label: 'Delete',
				icon: mircadIcons.remove,
				shortcut: 'Del',
				tone: 'danger',
				onSelect: () => this.workspace.requestDeletion(entry as ProjectItem),
			},
		);

		const anchorEl = options?.anchorEl ?? this.findEntryButton(entry);
		const highlightEl = options?.highlightEl ?? anchorEl?.closest<HTMLElement>('.timeline-node') ?? null;
		this.workspace.treeContextMenu.open({
			x,
			y,
			items,
			label: `${name} actions`,
			anchorEl,
			highlightEl,
			focusFirst: options?.focusFirst,
		});
	}

	startRename(entry: TimelineEntry): boolean {
		if (this.workspace.documents.isOpening || this.hasActiveRename()) return false;
		const current = this.entryCurrentName(entry);
		const btn = this.findEntryButton(entry);
		if (current === undefined || !btn) return false;
		this.clearHover();
		this.workspace.treeContextMenu.close(false);
		btn.closest('.timeline-node')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });

		const iconEl = document.createElement('span');
		iconEl.className = 'timeline-rename-icon';
		const info = this.presentations.get(entry.id);
		if (info) iconEl.innerHTML = mircadIcons[info.icon];

		const field = document.createElement('input');
		field.type = 'text';
		field.className = 'timeline-rename-input';
		field.value = current;
		field.maxLength = 120;
		field.spellcheck = false;
		field.autocomplete = 'off';
		field.setAttribute('aria-label', `Rename ${current}`);

		const session: ActiveTimelineRename = { entry, input: field, settled: false };
		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') {
				event.preventDefault();
				event.stopPropagation();
				this.finishRename(true, true);
			} else if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.finishRename(false, true);
			} else if (event.key === 'F2') {
				event.preventDefault();
				event.stopPropagation();
			}
		});
		field.addEventListener('blur', () => {
			if (this.updating) return;
			this.finishRename(true, false);
		});

		this.activeRename = session;
		this.renamePopover.replaceChildren(iconEl, field);
		this.showPopoverElement(this.renamePopover);
		this.positionAbove(this.renamePopover, btn, 8);
		field.focus({ preventScroll: true });
		field.select();
		return true;
	}

	finishRename(commit: boolean, restoreFocus: boolean): void {
		if (!this.activeRename || this.activeRename.settled) return;
		const session = this.activeRename;
		session.settled = true;
		this.activeRename = undefined;
		this.hidePopoverElement(this.renamePopover);
		this.renamePopover.replaceChildren();
		if (commit) this.workspace.applyRename(session.entry as ProjectItem, session.input.value);
		if (restoreFocus) {
			this.findEntryButton(session.entry)?.focus({ preventScroll: true });
		}
	}

	private moveSelection(direction: 'prev' | 'next' | 'first' | 'last'): boolean {
		if (this.workspace.documents.isOpening || this.hasActiveRename()) return false;
		const buttons = Array.from(this.track.querySelectorAll<HTMLButtonElement>('.timeline-node-button'))
			.filter(btn => !btn.disabled && !btn.hidden);
		if (!buttons.length) return false;
		const focusedBtn = document.activeElement instanceof Element
			? document.activeElement.closest<HTMLButtonElement>('.timeline-node-button')
			: null;
		const currentIndex = focusedBtn
			? buttons.indexOf(focusedBtn)
			: buttons.findIndex(btn => btn.closest('.timeline-node')?.classList.contains('selected'));
		let nextIndex: number;
		if (direction === 'first') nextIndex = 0;
		else if (direction === 'last') nextIndex = buttons.length - 1;
		else if (currentIndex < 0) nextIndex = direction === 'next' ? 0 : buttons.length - 1;
		else nextIndex = Math.max(0, Math.min(buttons.length - 1, currentIndex + (direction === 'next' ? 1 : -1)));

		const nextBtn = buttons[nextIndex];
		const nextEntry = this.entryFromElement(nextBtn);
		if (!nextEntry) return false;
		const nextId = nextBtn.id;
		const alreadySelected = this.entrySelected(nextEntry);
		nextBtn.focus({ preventScroll: true });
		if (!alreadySelected && this.workspace.tool !== 'combine') {
			this.workspace.selectTreeTarget(nextEntry as ProjectItem);
		}
		const live = document.getElementById(nextId);
		if (live) {
			live.focus({ preventScroll: true });
			live.closest('.timeline-node')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
		}
		return true;
	}

	handleKeydown(event: KeyboardEvent): boolean {
		if (this.workspace.documents.isOpening || this.hasActiveRename()) return false;
		const targetEl = event.target instanceof Element ? event.target : null;
		if (targetEl?.closest('.mircad-timeline-marker')) return false;
		const inBar = Boolean(targetEl && this.bar.contains(targetEl));
		const onNodeBtn = Boolean(targetEl?.closest('.timeline-node-button'));
		const onAuxBtn = inBar && Boolean(targetEl?.closest('.timeline-transport-btn, .timeline-counter-btn'));

		if (inBar) {
			if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
				const entry = this.entryFromElement(targetEl) ?? this.selectedFeatureTarget();
				if (!entry) return false;
				const anchor = this.findEntryButton(entry);
				const rect = anchor?.getBoundingClientRect();
				if (!rect) return false;
				event.preventDefault();
				this.openContextMenu(entry, rect.left + Math.min(rect.width / 2, 16), rect.top - 4, {
					anchorEl: anchor,
					highlightEl: anchor?.closest<HTMLElement>('.timeline-node') ?? null,
					focusFirst: true,
				});
				return true;
			}
			if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
				if (onAuxBtn) return false;
				const dir = event.key === 'ArrowLeft' ? 'prev'
					: event.key === 'ArrowRight' ? 'next'
					: event.key === 'Home' ? 'first' : 'last';
				if (this.moveSelection(dir)) {
					event.preventDefault();
					return true;
				}
				return false;
			}
			if (event.key === 'Delete' || event.key === 'Backspace') {
				if (event.repeat || event.isComposing || onAuxBtn) return false;
				const entry = this.entryFromElement(targetEl) ?? this.selectedFeatureTarget();
				if (!entry || !this.workspace.requestDeletion(entry as ProjectItem)) return false;
				event.preventDefault();
				return true;
			}
			if (event.key === 'Enter' && onNodeBtn) {
				event.preventDefault();
				const entry = this.entryFromElement(targetEl);
				if (!event.repeat && entry) {
					const patternFilter = this.activePatternPickFilter();
					if (patternFilter && entry.kind === 'feature') {
						this.workspace.selectTreeTarget(entry as ProjectItem);
					} else {
						this.editEntry(entry);
					}
				}
				return true;
			}
			return false;
		}

		// Global fallback when a feature is selected outside the sidebar/timeline.
		const onInteractiveOutside = Boolean(targetEl?.closest('button, a, [role="separator"]'));
		if (onInteractiveOutside || this.workspace.tool !== 'select') return false;
		const selectedFeature = this.selectedFeatureTarget();
		if (!selectedFeature) return false;

		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (event.repeat || event.isComposing) return false;
			if (!this.workspace.requestDeletion(selectedFeature as ProjectItem)) return false;
			event.preventDefault();
			return true;
		}
		if (event.key === 'Enter') {
			event.preventDefault();
			if (!event.repeat) this.editEntry(selectedFeature);
			return true;
		}
		return false;
	}

	resolveRenameTarget(): TimelineEntry | undefined {
		if (document.activeElement instanceof Element && this.bar.contains(document.activeElement)) {
			const focused = this.entryFromElement(document.activeElement);
			if (focused) return focused;
		}
		return this.selectedFeatureTarget();
	}

	refreshBodyLabels(bodyId: number): void {
		const features = this.workspace.documents.project.features;
		features.forEach((feature, index) => {
			if ((feature.kind !== 'union' && feature.kind !== 'combine') || feature.target !== bodyId) return;
			const info = this.presentations.get(feature.id);
			if (info) {
				this.presentations.set(feature.id, describeFeature(feature, index, this.presentationContext()));
			}
		});
	}

	private presentationContext() {
		return {
			sheetRule: this.workspace.documents.project.sheetRule,
			parameterValues: this.workspace.documents.parameterValues,
			number: this.workspace.number,
			featureName: (feature: Feature, index: number) => this.workspace.featureName(feature, index),
			bodyName: (id: number) => this.workspace.bodyName(id),
			constructionName: (id: number) => this.workspace.construction.constructionEntry(id)?.name,
			filletDetail: this.workspace.edgeTools.filletDetail.bind(this.workspace.edgeTools),
			chamferDetail: this.workspace.edgeTools.chamferDetail.bind(this.workspace.edgeTools),
			removeSelectionLabel: this.workspace.removeToolController.removeSelectionLabel.bind(this.workspace.removeToolController),
			blockedMessage: (feature: Feature) => this.blockedMessage(feature),
			warningMessage: (feature: Feature) => {
				const lost = this.workspace.modelBuild.kernelLostEdges.get(feature.id);
				return lost && lostEdgesMessage(feature, lost);
			},
		};
	}

	syncTransport(): void {
		const entries = this.workspace.timeline.entries();
		const total = entries.length;
		const markerSlot = this.workspace.timeline.timelineSlotCount();
		const playing = this.workspace.timeline.isPlaying;
		const rolledBack = markerSlot < total;

		const blocked = !this.workspace.sketchSession.isReady || this.workspace.documents.isOpening ? waitFor.document
			: this.workspace.sketchSession.phase !== 'model' ? 'Finish the sketch first.'
			: total === 0 ? 'Add a sketch or an operation first.' : undefined;
		const atStart = blocked ?? (markerSlot <= 0 ? 'The timeline is at its start.' : undefined);
		const atEnd = blocked ?? (rolledBack ? undefined : 'The timeline is at its end.');
		setBlocked(this.startBtn, atStart, 'Move to start');
		setBlocked(this.prevBtn, atStart, 'Previous step');
		setBlocked(this.playBtn, blocked, playing ? 'Pause timeline playback' : 'Play construction history');
		setBlocked(this.nextBtn, atEnd, 'Next step');
		setBlocked(this.endBtn, atEnd, 'Move to end');
		this.endBtn.classList.toggle('is-rolled-back', rolledBack);

		this.playBtn.innerHTML = playing ? mircadIcons.pause : mircadIcons.resume;
		this.playBtn.classList.toggle('active', playing);
		this.playBtn.setAttribute('aria-pressed', String(playing));
		this.playBtn.setAttribute('aria-label', playing ? 'Pause timeline playback' : 'Play construction history');

		this.counter.hidden = total === 0;
		this.counter.textContent = rolledBack ? `${markerSlot} / ${total}` : `${total}`;
		this.counter.classList.toggle('is-rolled-back', rolledBack);
		if (rolledBack) setBlocked(this.counter, blocked, `Timeline rolled back (${markerSlot} of ${total})${blocked ? '' : ' · Click to roll to end'}`);
		else {
			// A plain count: there is nothing to roll.
			this.counter.disabled = true;
			this.counter.title = `${total} construction history ${total === 1 ? 'item' : 'items'}`;
		}
	}

	private syncOverflowIndicators(): void {
		const overflowLeft = this.track.scrollLeft > 2;
		const overflowRight = this.track.scrollLeft + this.track.clientWidth < this.track.scrollWidth - 2;
		this.trackWrap.toggleAttribute('data-overflow-left', overflowLeft);
		this.trackWrap.toggleAttribute('data-overflow-right', overflowRight);
	}

	update(rebuild = true): void {
		const focusId = document.activeElement?.id;
		const selectionStart = this.activeRename?.input.selectionStart ?? null;
		const selectionEnd = this.activeRename?.input.selectionEnd ?? null;
		this.updating = true;
		try {
			this.workspace.timeline.normalizeTimelineMarker();
			const entries = this.workspace.timeline.entries();
			const total = entries.length;
			const markerSlot = this.workspace.timeline.timelineSlotCount();
			const editingId = this.editingEntryId();
			const editingSlot = editingId !== undefined ? entries.findIndex(e => e.id === editingId) : -1;
			const patternFilter = this.activePatternPickFilter();

			this.track.toggleAttribute('data-picking-features', Boolean(patternFilter));
			this.syncTransport();

			const canReuse = !rebuild
				&& this.track.querySelectorAll('.timeline-node').length === total
				&& entries.every(entry => this.track.querySelector(`.timeline-node[data-kind="${entry.kind}"][data-id="${entry.id}"]`) !== null);

			if (canReuse) {
				entries.forEach((entry, index) => {
					const node = this.track.querySelector<HTMLElement>(`.timeline-node[data-kind="${entry.kind}"][data-id="${entry.id}"]`);
					if (!node) return;
					const selected = this.entrySelected(entry);
					node.classList.toggle('selected', selected);
					node.toggleAttribute('data-editing', entry.id === editingId);
					node.toggleAttribute('data-rolled-back', (editingSlot >= 0 && index > editingSlot) || index >= markerSlot);
					node.toggleAttribute('data-pick-disabled', Boolean(patternFilter && (entry.kind !== 'feature' || !patternFilter.has(entry.id))));
					const btn = node.querySelector<HTMLButtonElement>('.timeline-node-button');
					btn?.setAttribute('aria-pressed', String(selected));
				});
				const marker = document.getElementById('timeline-marker');
				if (marker && this.track.contains(marker)) {
					positionTimelineMarker(marker, this.track, markerSlot);
				}
			} else {
				this.track.classList.remove('is-dragging-timeline');
				this.presentations.clear();
				const featureContext = this.presentationContext();
				const constructionResolver = this.workspace.construction.constructionResolver();
				const featureIndexMap = new Map(this.workspace.documents.project.features.map((f, i) => [f.id, i]));
				const sketchMap = new Map(this.workspace.documents.project.sketches.map(s => [s.id, s]));
				const constructionMap = new Map(this.workspace.documents.project.construction.map(c => [c.id, c]));

				const children: HTMLElement[] = [];
				entries.forEach((entry, index) => {
					const rolledBack = (editingSlot >= 0 && index > editingSlot) || index >= markerSlot;
					const editing = entry.id === editingId;
					const selected = this.entrySelected(entry);
					let info: TimelineItemPresentation | undefined;
					let suppressed = false;
					let hidden = false;

					if (entry.kind === 'feature') {
						const fi = featureIndexMap.get(entry.id);
						if (fi !== undefined) {
							const feature = this.workspace.documents.project.features[fi];
							suppressed = feature.suppressed === true;
							info = describeFeature(feature, fi, featureContext);
						}
					} else if (entry.kind === 'sketch') {
						const sketch = sketchMap.get(entry.id);
						if (sketch) {
							hidden = !this.workspace.visibility.sketches.group || this.workspace.visibility.sketches.hidden.has(sketch.id);
							info = describeSketch(sketch, this.workspace.number, this.workspace.sketchSession.states.get(sketch.id), hidden,
								this.workspace.modelBuild.sketchesWithoutFace.has(sketch.id), this.workspace.nests.outdated(sketch));
						}
					} else {
						const item = constructionMap.get(entry.id);
						if (item) {
							hidden = !this.workspace.visibility.construction.group || this.workspace.visibility.construction.hidden.has(item.id);
							const resolved = this.workspace.modelBuild.awaitingBodies || Boolean(constructionResolver.item(item.id));
							info = describeConstruction(item, resolved, hidden, rolledBack);
						}
					}
					if (!info) return;
					this.presentations.set(entry.id, info);

					const node = document.createElement('div');
					node.className = 'timeline-node';
					node.dataset.kind = entry.kind;
					node.dataset.id = String(entry.id);
					node.classList.toggle('selected', selected);
					node.toggleAttribute('data-editing', editing);
					node.toggleAttribute('data-suppressed', suppressed);
					node.toggleAttribute('data-hidden', hidden && !rolledBack);
					node.toggleAttribute('data-rolled-back', rolledBack);
					node.toggleAttribute('data-blocked', Boolean(info.blockedReason));
					node.toggleAttribute('data-warning', Boolean(info.warning) && !rolledBack);
					node.toggleAttribute('data-pick-disabled', Boolean(patternFilter && (entry.kind !== 'feature' || !patternFilter.has(entry.id))));

					const btn = document.createElement('button');
					btn.type = 'button';
					btn.className = 'timeline-node-button';
					btn.id = `timeline-item-${entry.kind}-${entry.id}`;
					btn.setAttribute('aria-label', info.detail ? `${info.label} (${info.detail})` : info.label);
					btn.setAttribute('aria-pressed', String(selected));

					const icon = document.createElement('span');
					icon.className = 'timeline-node-icon';
					icon.innerHTML = mircadIcons[info.icon];
					btn.append(icon);

					btn.onclick = () => this.workspace.selectTreeTarget(entry as ProjectItem);
					btn.addEventListener('pointerenter', () => {
						this.hoveredEntry = entry;
						this.showTooltip(entry, index, total, btn, rolledBack, editing);
						this.apply3DHover(entry, rolledBack);
					});
					btn.addEventListener('pointerleave', () => {
						if (this.hoveredEntry?.id === entry.id && this.hoveredEntry?.kind === entry.kind) {
							this.clearHover();
						}
					});
					btn.addEventListener('focus', () => {
						if (btn.matches(':focus-visible')) {
							this.hoveredEntry = entry;
							this.showTooltip(entry, index, total, btn, rolledBack, editing);
							this.apply3DHover(entry, rolledBack);
						}
					});
					btn.addEventListener('blur', () => {
						if (this.hoveredEntry?.id === entry.id && this.hoveredEntry?.kind === entry.kind) {
							this.clearHover();
						}
					});

					node.append(btn);
					children.push(node);
				});

				let marker: HTMLDivElement | undefined;
				if (total > 0) {
					marker = createTimelineMarker(this.track, markerSlot, total, {
						editingSlotIndex: () => {
							const id = this.editingEntryId();
							return id !== undefined ? this.workspace.timeline.entryIndexById(id) : -1;
						},
						setCount: slot => this.workspace.timeline.setTimelineMarkerCount(slot),
						isRolledBack: () => this.workspace.timeline.isTimelineRolledBack(),
						totalCount: () => this.workspace.timeline.entries().length,
						slotLabel: slot => {
							const list = this.workspace.timeline.entries();
							if (slot <= 0) return `Start (0 / ${list.length})`;
							const anchor = list[Math.min(slot - 1, list.length - 1)];
							return `${slot} / ${list.length} · ${this.workspace.timeline.entryLabel(anchor)}`;
						},
						editorReady: () => this.workspace.sketchSession.isReady,
						isOpening: () => this.workspace.documents.isOpening,
						refresh: () => this.update(true),
						onDragStateChange: dragging => {
							this.draggingMarker = dragging;
							if (dragging) this.clearHover();
						},
						menu: this.workspace.treeContextMenu,
					});
					children.push(marker);
				}

				this.track.replaceChildren(...children);
				if (marker) positionTimelineMarker(marker, this.track, markerSlot);
			}

			// Scroll newly added items or moved marker into view.
			const markerMoved = this.workspace.timeline.timelineMarkerAfterId !== this.lastMarkerAfterId;
			const grew = total > this.lastEntryCount;
			this.lastEntryCount = total;
			this.lastMarkerAfterId = this.workspace.timeline.timelineMarkerAfterId;
			if (markerMoved) {
				document.getElementById('timeline-marker')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
			} else if (grew) {
				const target = this.workspace.timeline.timelineMarkerAfterId === undefined
					? this.track.querySelector<HTMLElement>('.timeline-node:last-of-type')
					: document.getElementById('timeline-marker');
				target?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
			}

			// Keep hover state fresh if a hovered item disappeared.
			if (this.hoveredEntry && !entries.some(e => e.id === this.hoveredEntry!.id && e.kind === this.hoveredEntry!.kind)) {
				this.clearHover();
			}

			// Restore rename popover positioning or button focus.
			if (this.activeRename && !this.activeRename.settled) {
				const btn = this.findEntryButton(this.activeRename.entry);
				if (btn && this.entryCurrentName(this.activeRename.entry) !== undefined) {
					this.positionAbove(this.renamePopover, btn, 8);
					this.activeRename.input.focus({ preventScroll: true });
					if (selectionStart !== null && selectionEnd !== null) {
						this.activeRename.input.setSelectionRange(selectionStart, selectionEnd);
					}
				} else {
					this.finishRename(false, false);
				}
			} else if (focusId && /^(timeline-item-|timeline-marker$|timeline-(?:start|prev|play|next|end|counter)$)/.test(focusId)) {
				const target = document.getElementById(focusId) as HTMLElement | null;
				if (target && !target.hidden && !(target instanceof HTMLButtonElement && target.disabled)) {
					target.focus({ preventScroll: true });
				}
			}

			this.syncOverflowIndicators();
		} finally {
			this.updating = false;
		}
	}
}
