import type { ContextMenu } from './contextMenu';
import { mircadIcons } from './icons';

interface TimelineMarkerActions {
	editingFeatureIndex(): number;
	setCount(count: number): void;
	isRolledBack(): boolean;
	featureCount(): number;
	editorReady(): boolean;
	isOpening(): boolean;
	refresh(): void;
	menu: Pick<ContextMenu, 'close' | 'open'>;
}

export function createTimelineMarker(
	tree: HTMLElement,
	markerCount: number,
	total: number,
	actions: TimelineMarkerActions,
): HTMLDivElement {
	const rolledBack = markerCount < total;
	const marker = document.createElement('div');
	marker.id = 'timeline-marker';
	marker.className = 'mircad-timeline-marker';
	marker.setAttribute('role', 'slider');
	marker.setAttribute('aria-orientation', 'vertical');
	marker.setAttribute('aria-label', 'Timeline rollback marker');
	marker.setAttribute('aria-valuemin', '0');
	marker.setAttribute('aria-valuemax', String(total));
	marker.setAttribute('aria-valuenow', String(markerCount));
	marker.tabIndex = 0;
	marker.toggleAttribute('data-rolled-back', rolledBack);
	marker.title = rolledBack
		? 'Drag to move timeline marker · Double-click to roll to end'
		: 'Drag up to roll back timeline';

	let drag: {
		pointerId: number;
		rows: HTMLElement[];
		midpoints: number[];
		slotY: number[];
		markerCenterY: number;
		initialCount: number;
		previewCount: number;
		moved: boolean;
	} | undefined;

	const placePreview = (slot: number) => {
		if (!drag) return;
		drag.previewCount = slot;
		const offsetY = Math.round(drag.slotY[slot] - drag.markerCenterY);
		marker.style.transform = offsetY ? `translateY(${offsetY}px)` : '';
		marker.toggleAttribute('data-rolled-back', slot < drag.rows.length);
		marker.setAttribute('aria-valuenow', String(slot));
		const editIdx = actions.editingFeatureIndex();
		drag.rows.forEach((row, index) => {
			row.toggleAttribute('data-rolled-back', (editIdx >= 0 && index > editIdx) || index >= slot);
		});
	};

	const onWindowPointerMove = (event: PointerEvent) => {
		if (!drag || event.pointerId !== drag.pointerId) return;
		let slot = 0;
		while (slot < drag.midpoints.length && event.clientY > drag.midpoints[slot]) slot++;
		if (slot !== drag.previewCount) {
			drag.moved = true;
			placePreview(slot);
		}
	};

	const finishDrag = (commit: boolean, pointerId?: number) => {
		if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return;
		const state = drag;
		drag = undefined;
		window.removeEventListener('pointermove', onWindowPointerMove);
		window.removeEventListener('pointerup', onWindowPointerUp);
		window.removeEventListener('pointercancel', onWindowPointerCancel);
		window.removeEventListener('blur', onWindowBlur);
		marker.style.transform = '';
		marker.classList.remove('is-dragging');
		tree.classList.remove('is-dragging-timeline');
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
			actions.refresh();
		}
	};

	const onWindowPointerUp = (event: PointerEvent) => finishDrag(true, event.pointerId);
	const onWindowPointerCancel = (event: PointerEvent) => finishDrag(false, event.pointerId);
	const onWindowBlur = () => finishDrag(false);

	marker.addEventListener('pointerdown', event => {
		if (event.button !== 0 || !actions.editorReady() || actions.isOpening()) return;
		const rows = Array.from(tree.querySelectorAll<HTMLElement>('.mircad-tree-row'));
		if (!rows.length) return;
		event.preventDefault();
		actions.menu.close(false);
		const rowRects = rows.map(row => row.getBoundingClientRect());
		const markerRect = marker.getBoundingClientRect();
		const markerCenterY = markerRect.top + markerRect.height / 2;
		const midpoints = rowRects.map(rect => rect.top + rect.height / 2);
		const slotY: number[] = [];
		for (let i = 0; i <= rowRects.length; i++) {
			if (i === markerCount) slotY.push(markerCenterY);
			else if (i === 0) slotY.push(rowRects[0].top);
			else if (i === rowRects.length) slotY.push(rowRects[rowRects.length - 1].bottom);
			else slotY.push((rowRects[i - 1].bottom + rowRects[i].top) / 2);
		}
		drag = {
			pointerId: event.pointerId,
			rows,
			midpoints,
			slotY,
			markerCenterY,
			initialCount: markerCount,
			previewCount: markerCount,
			moved: false,
		};
		try {
			marker.setPointerCapture(event.pointerId);
		} catch {
			// Window listeners handle tracking even without pointer capture.
		}
		marker.classList.add('is-dragging');
		tree.classList.add('is-dragging-timeline');
		window.addEventListener('pointermove', onWindowPointerMove);
		window.addEventListener('pointerup', onWindowPointerUp);
		window.addEventListener('pointercancel', onWindowPointerCancel);
		window.addEventListener('blur', onWindowBlur);
	});

	marker.addEventListener('lostpointercapture', event => finishDrag(true, event.pointerId));
	marker.addEventListener('dblclick', event => {
		event.preventDefault();
		event.stopPropagation();
		if (actions.isRolledBack()) actions.setCount(actions.featureCount());
	});
	marker.addEventListener('keydown', event => {
		if (!actions.editorReady() || actions.isOpening()) return;
		if (event.key === 'ArrowUp') {
			event.preventDefault();
			event.stopPropagation();
			actions.setCount(markerCount - 1);
		} else if (event.key === 'ArrowDown') {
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
		if (!actions.isRolledBack() || !actions.editorReady() || actions.isOpening()) return;
		actions.menu.open({
			x: event.clientX,
			y: event.clientY,
			label: 'Timeline marker actions',
			anchorEl: marker,
			items: [{
				kind: 'action',
				id: 'roll-to-end',
				label: 'Roll timeline marker to end',
				icon: mircadIcons.timelineMarker,
				onSelect: () => actions.setCount(actions.featureCount()),
			}],
		});
	});
	return marker;
}
