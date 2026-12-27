import type { ContextMenu } from './contextMenu';
import { mircadIcons } from './icons';

export interface TimelineMarkerActions {
	editingSlotIndex(): number;
	setCount(count: number): void;
	isRolledBack(): boolean;
	totalCount(): number;
	slotLabel(slot: number): string;
	editorReady(): boolean;
	isOpening(): boolean;
	refresh(): void;
	onDragStateChange?(dragging: boolean): void;
	menu: Pick<ContextMenu, 'close' | 'open'>;
}

const EDGE_SCROLL_ZONE = 36;
const EDGE_SCROLL_MAX_STEP = 14;
const END_OFFSET_PX = 2;
const MARKER_NUDGE_X = -0.5;

function markerLeftPx(slotX: number): number {
	return Math.round(slotX) + MARKER_NUDGE_X;
}

export function computeTimelineSlots(track: HTMLElement): {
	nodes: HTMLElement[];
	midpoints: number[];
	slotX: number[];
} {
	const nodes = Array.from(track.querySelectorAll<HTMLElement>('.timeline-node'));
	if (!nodes.length) return { nodes, midpoints: [], slotX: [] };
	const midpoints = nodes.map(node => node.offsetLeft + node.offsetWidth / 2);
	const slotX: number[] = [];
	for (let i = 0; i <= nodes.length; i++) {
		if (i === 0) {
			slotX.push(Math.max(5, nodes[0].offsetLeft - END_OFFSET_PX));
		} else if (i === nodes.length) {
			const last = nodes[nodes.length - 1];
			slotX.push(last.offsetLeft + last.offsetWidth + END_OFFSET_PX);
		} else {
			const prev = nodes[i - 1];
			const next = nodes[i];
			slotX.push((prev.offsetLeft + prev.offsetWidth + next.offsetLeft) / 2);
		}
	}
	return { nodes, midpoints, slotX };
}

export function positionTimelineMarker(marker: HTMLElement, track: HTMLElement, slot: number): void {
	const { slotX } = computeTimelineSlots(track);
	if (!slotX.length) return;
	const clamped = Math.max(0, Math.min(slotX.length - 1, slot));
	marker.style.left = `${markerLeftPx(slotX[clamped])}px`;
}

export function createTimelineMarker(
	track: HTMLElement,
	markerCount: number,
	total: number,
	actions: TimelineMarkerActions,
): HTMLDivElement {
	const rolledBack = markerCount < total;
	const marker = document.createElement('div');
	marker.id = 'timeline-marker';
	marker.className = 'mircad-timeline-marker';
	marker.setAttribute('role', 'slider');
	marker.setAttribute('aria-orientation', 'horizontal');
	marker.setAttribute('aria-label', 'Timeline rollback marker');
	marker.setAttribute('aria-valuemin', '0');
	marker.setAttribute('aria-valuemax', String(total));
	marker.setAttribute('aria-valuenow', String(markerCount));
	marker.tabIndex = 0;
	marker.toggleAttribute('data-rolled-back', rolledBack);
	marker.title = rolledBack
		? 'Drag to move timeline marker · Double-click to roll to end'
		: 'Drag left to roll back timeline';
	marker.innerHTML = '<svg viewBox="0 0 10 32" preserveAspectRatio="xMidYMin slice" aria-hidden="true"><path d="M0 0 H10 V3.5 L6 7.5 V32 H4 V7.5 L0 3.5 Z" fill="currentColor"/></svg>';

	let drag: {
		pointerId: number;
		nodes: HTMLElement[];
		midpoints: number[];
		slotX: number[];
		initialCount: number;
		previewCount: number;
		lastClientX: number;
		moved: boolean;
		autoScrollRaf: number | undefined;
		previewBadge: HTMLDivElement;
	} | undefined;

	const positionBadge = (badge: HTMLDivElement) => {
		const rect = marker.getBoundingClientRect();
		const width = badge.offsetWidth;
		const centerX = rect.left + rect.width / 2;
		const left = Math.max(8, Math.min(window.innerWidth - width - 8, Math.round(centerX - width / 2)));
		const top = Math.max(8, Math.round(rect.top - badge.offsetHeight - 8));
		badge.style.left = `${left}px`;
		badge.style.top = `${top}px`;
	};

	const placePreview = (slot: number) => {
		if (!drag) return;
		drag.previewCount = slot;
		marker.style.left = `${markerLeftPx(drag.slotX[slot])}px`;
		marker.toggleAttribute('data-rolled-back', slot < drag.nodes.length);
		marker.setAttribute('aria-valuenow', String(slot));
		const editIdx = actions.editingSlotIndex();
		drag.nodes.forEach((node, index) => {
			node.toggleAttribute('data-rolled-back', (editIdx >= 0 && index > editIdx) || index >= slot);
		});
		drag.previewBadge.textContent = actions.slotLabel(slot);
		positionBadge(drag.previewBadge);
	};

	const updateFromPointer = (clientX: number) => {
		if (!drag) return;
		drag.lastClientX = clientX;
		const trackRect = track.getBoundingClientRect();
		const contentX = clientX - trackRect.left + track.scrollLeft;
		let slot = 0;
		while (slot < drag.midpoints.length && contentX > drag.midpoints[slot]) slot++;
		if (slot !== drag.previewCount) {
			drag.moved = true;
			placePreview(slot);
		} else {
			positionBadge(drag.previewBadge);
		}
	};

	const tickAutoScroll = () => {
		if (!drag) return;
		drag.autoScrollRaf = undefined;
		const rect = track.getBoundingClientRect();
		let delta = 0;
		if (drag.lastClientX < rect.left + EDGE_SCROLL_ZONE && track.scrollLeft > 0) {
			const ratio = Math.min(1, (rect.left + EDGE_SCROLL_ZONE - drag.lastClientX) / EDGE_SCROLL_ZONE);
			delta = -Math.ceil(ratio * EDGE_SCROLL_MAX_STEP);
		} else if (drag.lastClientX > rect.right - EDGE_SCROLL_ZONE && track.scrollLeft + track.clientWidth < track.scrollWidth) {
			const ratio = Math.min(1, (drag.lastClientX - (rect.right - EDGE_SCROLL_ZONE)) / EDGE_SCROLL_ZONE);
			delta = Math.ceil(ratio * EDGE_SCROLL_MAX_STEP);
		}
		if (delta !== 0) {
			track.scrollLeft += delta;
			updateFromPointer(drag.lastClientX);
			drag.autoScrollRaf = requestAnimationFrame(tickAutoScroll);
		}
	};

	const onWindowPointerMove = (event: PointerEvent) => {
		if (!drag || event.pointerId !== drag.pointerId) return;
		updateFromPointer(event.clientX);
		if (drag && drag.autoScrollRaf === undefined) {
			const rect = track.getBoundingClientRect();
			if (event.clientX < rect.left + EDGE_SCROLL_ZONE || event.clientX > rect.right - EDGE_SCROLL_ZONE) {
				drag.autoScrollRaf = requestAnimationFrame(tickAutoScroll);
			}
		}
	};

	const onWindowKeydown = (event: KeyboardEvent) => {
		if (!drag || event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		finishDrag(false);
	};

	const finishDrag = (commit: boolean, pointerId?: number) => {
		if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return;
		const state = drag;
		drag = undefined;
		if (state.autoScrollRaf !== undefined) cancelAnimationFrame(state.autoScrollRaf);
		window.removeEventListener('pointermove', onWindowPointerMove);
		window.removeEventListener('pointerup', onWindowPointerUp);
		window.removeEventListener('pointercancel', onWindowPointerCancel);
		window.removeEventListener('keydown', onWindowKeydown, true);
		window.removeEventListener('blur', onWindowBlur);
		state.previewBadge.remove();
		marker.classList.remove('is-dragging');
		track.classList.remove('is-dragging-timeline');
		actions.onDragStateChange?.(false);
		if (marker.hasPointerCapture(state.pointerId)) {
			try {
				marker.releasePointerCapture(state.pointerId);
			} catch {
				// Ignore if capture was already released.
			}
		}
		if (commit && state.moved && state.previewCount !== state.initialCount) {
			actions.setCount(state.previewCount);
		} else if (state.moved) {
			marker.style.left = `${markerLeftPx(state.slotX[state.initialCount])}px`;
			actions.refresh();
		}
	};

	const onWindowPointerUp = (event: PointerEvent) => finishDrag(true, event.pointerId);
	const onWindowPointerCancel = (event: PointerEvent) => finishDrag(false, event.pointerId);
	const onWindowBlur = () => finishDrag(false);

	marker.addEventListener('pointerdown', event => {
		if (event.button !== 0 || !actions.editorReady() || actions.isOpening()) return;
		const { nodes, midpoints, slotX } = computeTimelineSlots(track);
		if (!nodes.length) return;
		event.preventDefault();
		actions.menu.close(false);

		const previewBadge = document.createElement('div');
		previewBadge.className = 'mircad-timeline-drag-badge';
		previewBadge.textContent = actions.slotLabel(markerCount);
		document.body.append(previewBadge);

		drag = {
			pointerId: event.pointerId,
			nodes,
			midpoints,
			slotX,
			initialCount: markerCount,
			previewCount: markerCount,
			lastClientX: event.clientX,
			moved: false,
			autoScrollRaf: undefined,
			previewBadge,
		};
		positionBadge(previewBadge);
		actions.onDragStateChange?.(true);
		try {
			marker.setPointerCapture(event.pointerId);
		} catch {
			// Window listeners handle tracking even without pointer capture.
		}
		marker.classList.add('is-dragging');
		track.classList.add('is-dragging-timeline');
		window.addEventListener('pointermove', onWindowPointerMove);
		window.addEventListener('pointerup', onWindowPointerUp);
		window.addEventListener('pointercancel', onWindowPointerCancel);
		window.addEventListener('keydown', onWindowKeydown, true);
		window.addEventListener('blur', onWindowBlur);
	});

	marker.addEventListener('lostpointercapture', event => finishDrag(true, event.pointerId));
	marker.addEventListener('dblclick', event => {
		event.preventDefault();
		event.stopPropagation();
		if (actions.isRolledBack()) actions.setCount(actions.totalCount());
	});
	marker.addEventListener('keydown', event => {
		if (!actions.editorReady() || actions.isOpening()) return;
		if (event.key === 'ArrowLeft') {
			event.preventDefault();
			event.stopPropagation();
			actions.setCount(markerCount - 1);
		} else if (event.key === 'ArrowRight') {
			event.preventDefault();
			event.stopPropagation();
			actions.setCount(markerCount + 1);
		} else if (event.key === 'Home') {
			event.preventDefault();
			event.stopPropagation();
			actions.setCount(0);
		} else if (event.key === 'End') {
			event.preventDefault();
			event.stopPropagation();
			actions.setCount(total);
		}
	});
	marker.addEventListener('contextmenu', event => {
		event.preventDefault();
		event.stopPropagation();
		if (!actions.editorReady() || actions.isOpening() || total === 0) return;
		actions.menu.open({
			x: event.clientX,
			y: event.clientY,
			label: 'Timeline marker actions',
			anchorEl: marker,
			items: [
				{
					kind: 'action',
					id: 'roll-to-start',
					label: 'Roll timeline marker to start',
					icon: mircadIcons.timelineStart,
					blocked: markerCount <= 0 && 'Timeline marker is already at the start',
					onSelect: () => actions.setCount(0),
				},
				{
					kind: 'action',
					id: 'roll-to-end',
					label: 'Roll timeline marker to end',
					icon: mircadIcons.timelineEnd,
					blocked: !actions.isRolledBack() && 'Timeline marker is already at the end',
					onSelect: () => actions.setCount(actions.totalCount()),
				},
			],
		});
	});
	return marker;
}
