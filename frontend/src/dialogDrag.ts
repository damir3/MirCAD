/** Let a modal dialog be moved by its header, keeping it inside the window. */
export function draggableDialog(dialog: HTMLDialogElement): void {
	const header = dialog.querySelector('header')!;
	const viewport = document.documentElement;
	let x = 0;
	let y = 0;
	let drag: { pointerId: number; offsetX: number; offsetY: number } | undefined;
	const moveTo = (nextX: number, nextY: number) => {
		const maxX = Math.max(0, (viewport.clientWidth - dialog.offsetWidth) / 2);
		const maxY = Math.max(0, (viewport.clientHeight - dialog.offsetHeight) / 2);
		x = Math.max(-maxX, Math.min(maxX, nextX));
		y = Math.max(-maxY, Math.min(maxY, nextY));
		dialog.style.translate = `${x}px ${y}px`;
	};

	header.addEventListener('pointerdown', event => {
		if (drag || event.button !== 0 || (event.target instanceof Element && event.target.closest('button'))) return;
		event.preventDefault();
		dialog.setPointerCapture(event.pointerId);
		drag = { pointerId: event.pointerId, offsetX: event.clientX - x, offsetY: event.clientY - y };
		header.classList.add('dragging');
	});
	window.addEventListener('pointermove', event => {
		if (drag?.pointerId === event.pointerId) moveTo(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
	}, true);
	const stopDragging = () => {
		if (!drag) return;
		const { pointerId } = drag;
		drag = undefined;
		if (dialog.hasPointerCapture(pointerId)) dialog.releasePointerCapture(pointerId);
		header.classList.remove('dragging');
	};
	const onPointerEnd = (event: PointerEvent) => {
		if (drag?.pointerId === event.pointerId) stopDragging();
	};
	window.addEventListener('pointerup', event => {
		if (drag?.pointerId !== event.pointerId) return;
		moveTo(event.clientX - drag.offsetX, event.clientY - drag.offsetY);
		stopDragging();
	}, true);
	window.addEventListener('pointercancel', onPointerEnd, true);
	window.addEventListener('lostpointercapture', onPointerEnd, true);
	window.addEventListener('blur', stopDragging);
	dialog.addEventListener('close', stopDragging);

	const observer = new ResizeObserver(() => {
		if (dialog.open) moveTo(x, y);
	});
	observer.observe(viewport);
	observer.observe(dialog);
}
