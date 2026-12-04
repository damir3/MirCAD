const storageKey = 'mircad.sidebarTreeRatio';
const defaultRatio = 0.6;

export class SidebarSplitter {
	private ratio = defaultRatio;
	private drag: { pointerId: number; startY: number; startTreeHeight: number } | undefined;

	constructor(
		private readonly sidebar: HTMLElement,
		private readonly treePane: HTMLElement,
		private readonly splitter: HTMLElement,
	) {
		try {
			const saved = Number(localStorage.getItem(storageKey));
			if (Number.isFinite(saved) && saved >= 0.15 && saved <= 0.85) this.applyRatio(saved);
		} catch {
			// Keep the default 60/40 split when storage is unavailable.
		}

		splitter.addEventListener('pointerdown', event => this.startDrag(event));
		splitter.addEventListener('pointermove', event => this.moveDrag(event));
		splitter.addEventListener('pointerup', event => this.stopDrag(event));
		splitter.addEventListener('pointercancel', event => this.stopDrag(event));
		splitter.addEventListener('lostpointercapture', () => this.finishDrag());
		splitter.addEventListener('dblclick', () => this.applyRatio(defaultRatio, true));
		splitter.addEventListener('keydown', event => {
			if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
				event.preventDefault();
				this.applyRatio(this.ratio + (event.key === 'ArrowDown' ? 0.05 : -0.05), true);
			} else if (event.key === 'Home') {
				event.preventDefault();
				this.applyRatio(defaultRatio, true);
			}
		});
	}

	private applyRatio(next: number, persist = false): void {
		this.ratio = Math.min(0.85, Math.max(0.15, next));
		this.sidebar.style.setProperty('--sidebar-tree-ratio', this.ratio.toFixed(4));
		this.splitter.setAttribute('aria-valuenow', String(Math.round(this.ratio * 100)));
		if (persist) {
			try {
				localStorage.setItem(storageKey, String(this.ratio));
			} catch {
				// Storage may be unavailable in restricted contexts.
			}
		}
	}

	private startDrag(event: PointerEvent): void {
		if (event.button !== 0) return;
		event.preventDefault();
		this.drag = {
			pointerId: event.pointerId,
			startY: event.clientY,
			startTreeHeight: this.treePane.getBoundingClientRect().height,
		};
		this.splitter.classList.add('is-dragging');
		document.body.style.cursor = 'row-resize';
		this.splitter.setPointerCapture(event.pointerId);
	}

	private moveDrag(event: PointerEvent): void {
		if (!this.drag || event.pointerId !== this.drag.pointerId) return;
		const available = this.sidebar.getBoundingClientRect().height - this.splitter.offsetHeight;
		if (available <= 0) return;
		const minPx = Math.min(96, available * 0.3);
		const nextHeight = Math.max(minPx, Math.min(available - minPx, this.drag.startTreeHeight + event.clientY - this.drag.startY));
		this.applyRatio(nextHeight / available);
	}

	private stopDrag(event: PointerEvent): void {
		if (this.drag?.pointerId !== event.pointerId) return;
		this.finishDrag();
		if (this.splitter.hasPointerCapture(event.pointerId)) this.splitter.releasePointerCapture(event.pointerId);
	}

	private finishDrag(): void {
		if (!this.drag) return;
		this.drag = undefined;
		this.splitter.classList.remove('is-dragging');
		document.body.style.cursor = '';
		this.applyRatio(this.ratio, true);
	}
}
