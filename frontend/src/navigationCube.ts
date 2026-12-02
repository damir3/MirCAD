import { Quaternion, Vector3 } from 'three';
import type { ViewportCamera } from './camera';
import { mircadIcons } from './icons';

const SVG_NS = 'http://www.w3.org/2000/svg';
const WIDTH = 124;
const HEIGHT = 116;
const FACE_HALF_SIZE = 24 * 1.1;
const CUBE_CENTER = [WIDTH / 2, 57] as const;
const AXIS_ORIGIN = new Vector3(-FACE_HALF_SIZE, -FACE_HALF_SIZE, -FACE_HALF_SIZE);
const AXIS_LENGTH = 2 * FACE_HALF_SIZE + 6;
const AXIS_LABEL_DISTANCE = AXIS_LENGTH + 11;
const DRAG_THRESHOLD = 4;
const HOME_DIRECTION = new Vector3(1, -1, 1);
const FACES = [
	{ name: 'Front', plane: 'XZ', normal: new Vector3(0, -1, 0) },
	{ name: 'Back', plane: 'XZ', normal: new Vector3(0, 1, 0) },
	{ name: 'Top', plane: 'XY', normal: new Vector3(0, 0, 1) },
	{ name: 'Bottom', plane: 'XY', normal: new Vector3(0, 0, -1) },
	{ name: 'Left', plane: 'YZ', normal: new Vector3(-1, 0, 0) },
	{ name: 'Right', plane: 'YZ', normal: new Vector3(1, 0, 0) },
];

function svgElement<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
	const element = document.createElementNS(SVG_NS, tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
	return element;
}

function navigationButton(label: string, className: string, onClick: () => void): HTMLButtonElement {
	const button = document.createElement('button');
	button.type = 'button';
	button.classList.add('mircad-navigation-button', className);
	button.title = label;
	button.setAttribute('aria-label', label);
	button.addEventListener('click', onClick);
	return button;
}

export function createNavigationCube(
	host: HTMLElement,
	orientCamera: (direction: Vector3) => void,
	rotateCamera: (dx: number, dy: number) => void,
	fitToView: (direction?: Vector3) => void,
) {
	const overlay = document.createElement('div');
	overlay.className = 'mircad-navigation-cube';
	overlay.setAttribute('role', 'group');
	overlay.setAttribute('aria-label', 'View orientation');
	const svg = svgElement('svg', { width: WIDTH, height: HEIGHT, viewBox: `0 0 ${WIDTH} ${HEIGHT}` });
	overlay.append(svg);

	const home = navigationButton('Home view', 'mircad-navigation-home', () => fitToView(HOME_DIRECTION));
	const homeIcon = svgElement('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
	homeIcon.append(svgElement('path', { d: 'M2 7.5 8 2l6 5.5M4 6v7h3V9.5h2V13h3V6' }));
	home.append(homeIcon);
	const fit = navigationButton('Fit to View', 'mircad-navigation-fit', () => fitToView());
	fit.title = 'Fit to View (Z)';
	fit.setAttribute('aria-keyshortcuts', 'Z');
	fit.innerHTML = mircadIcons.fit;
	fit.firstElementChild?.setAttribute('aria-hidden', 'true');
	overlay.append(home, fit);
	host.append(overlay);

	let drag: { id: number; x: number; y: number; active: boolean; tile: SVGRectElement; direction: Vector3 } | undefined;
	function finishDrag(id: number) {
		if (drag?.id !== id) return;
		const completed = drag;
		drag = undefined;
		overlay.classList.remove('is-dragging');
		return completed;
	}

	svg.addEventListener('pointermove', event => {
		if (drag?.id !== event.pointerId) return;
		const dx = event.clientX - drag.x;
		const dy = event.clientY - drag.y;
		if (!drag.active) {
			if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
			drag.active = true;
			overlay.classList.add('is-dragging');
		}
		drag.x = event.clientX;
		drag.y = event.clientY;
		rotateCamera(dx, dy);
	});
	svg.addEventListener('pointerup', event => {
		const completed = finishDrag(event.pointerId);
		if (completed && !completed.active && document.elementFromPoint(event.clientX, event.clientY) === completed.tile) {
			orientCamera(completed.direction);
		}
	});
	svg.addEventListener('pointercancel', event => finishDrag(event.pointerId));
	svg.addEventListener('lostpointercapture', event => {
		if (event.target === svg) finishDrag(event.pointerId);
	});

	const axisLabelLayer = { class: 'mircad-navigation-axes mircad-navigation-axis-labels', 'aria-hidden': 'true', 'pointer-events': 'none' };
	const rearAxisLabels = svgElement('g', axisLabelLayer);
	const frontAxisLabels = svgElement('g', axisLabelLayer);
	svg.append(rearAxisLabels);
	const regions = new Map<string, SVGRectElement[]>();
	const stops = [-FACE_HALF_SIZE, -FACE_HALF_SIZE * 2 / 3, FACE_HALF_SIZE * 2 / 3, FACE_HALF_SIZE];
	const faces = FACES.map(({ name, plane, normal }) => {
		const up = normal.z === 0 ? new Vector3(0, 0, 1) : new Vector3(0, normal.z, 0);
		const right = new Vector3().crossVectors(up, normal);
		const down = up.negate();
		const group = svgElement('g', { 'data-plane': plane });
		const bounds = { x: -FACE_HALF_SIZE, y: -FACE_HALF_SIZE, width: 2 * FACE_HALF_SIZE, height: 2 * FACE_HALF_SIZE };
		group.append(svgElement('rect', { ...bounds, fill: 'var(--bg-surface)' }));
		const outline = svgElement('rect', {
			...bounds,
			class: 'mircad-navigation-outline', 'vector-effect': 'non-scaling-stroke',
		});
		for (let row = 0; row < 3; row++) {
			for (let column = 0; column < 3; column++) {
				const direction = normal.clone().addScaledVector(right, column - 1).addScaledVector(down, row - 1);
				const key = direction.toArray().join(',');
				const sides = FACES.filter(face => direction.dot(face.normal) > 0).map(face => face.name);
				const label = sides.length === 1 ? `${name} (${plane})` : `${sides.join(' ')} ${sides.length === 2 ? 'edge' : 'corner'}`;
				const tile = svgElement('rect', {
					x: stops[column], y: stops[row], width: stops[column + 1] - stops[column], height: stops[row + 1] - stops[row],
					class: `mircad-navigation-region${sides.length === 1 ? ' is-face' : ''}`,
					role: 'button', 'aria-label': label,
				});
				const tiles = regions.get(key) ?? [];
				if (!tiles.length) regions.set(key, tiles);
				tiles.push(tile);
				const highlight = (active: boolean) => {
					for (const part of tiles) part.classList.toggle('is-highlighted', active);
				};
				tile.addEventListener('pointerenter', () => highlight(true));
				tile.addEventListener('pointerleave', () => highlight(false));
				tile.addEventListener('pointerdown', event => {
					if (drag || !event.isPrimary || event.button !== 0) return;
					event.preventDefault();
					if (document.activeElement instanceof SVGElement && svg.contains(document.activeElement)) document.activeElement.blur();
					drag = { id: event.pointerId, x: event.clientX, y: event.clientY, active: false, tile, direction };
					svg.setPointerCapture(event.pointerId);
				});
				tile.addEventListener('click', event => {
					if (event.detail === 0) orientCamera(direction);
				});
				tile.addEventListener('keydown', event => {
					if (event.key !== 'Enter' && event.key !== ' ') return;
					event.preventDefault();
					orientCamera(direction);
				});
				group.append(tile);
			}
		}
		const label = svgElement('text', { class: 'mircad-navigation-label', 'aria-hidden': 'true' });
		const title = svgElement('tspan', { x: 0, y: -1 });
		title.textContent = name;
		const subtitle = svgElement('tspan', { x: 0, y: 9, class: 'mircad-navigation-plane' });
		subtitle.textContent = plane;
		label.append(title, subtitle);
		group.append(outline, label);
		svg.append(group);
		return { group, normal, right, down };
	});

	const directions = svgElement('g', { class: 'mircad-navigation-axes', 'aria-hidden': 'true' });
	const textContext = document.createElement('canvas').getContext('2d');
	if (textContext) {
		const { fontWeight, fontSize, fontFamily } = getComputedStyle(rearAxisLabels);
		textContext.font = `${fontWeight} ${fontSize} ${fontFamily}`;
	}
	const axes = (['x', 'y', 'z'] as const).map((name, index) => {
		const line = svgElement('line', { 'data-axis': name });
		const label = svgElement('text', { 'data-axis': name });
		label.textContent = name;
		rearAxisLabels.append(label);
		directions.append(line);
		// Center the visible glyph, including descenders.
		const metrics = textContext?.measureText(name);
		if (metrics) {
			label.setAttribute('x', String((metrics.actualBoundingBoxLeft - metrics.actualBoundingBoxRight) / 2));
			label.setAttribute('y', String((metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2));
		} else {
			const bounds = label.getBBox();
			label.setAttribute('x', String(-bounds.x - bounds.width / 2));
			label.setAttribute('y', String(-bounds.y - bounds.height / 2));
		}
		return { direction: new Vector3().setComponent(index, 1), line, label };
	});
	svg.append(directions, frontAxisLabels);

	const previous = new Quaternion(0, 0, 0, 0);
	const inverse = new Quaternion();
	const viewNormal = new Vector3();
	const viewRight = new Vector3();
	const viewDown = new Vector3();
	const viewOrigin = new Vector3();
	const viewDirection = new Vector3();

	function render(camera: ViewportCamera): void {
		if (previous.equals(camera.quaternion)) return;
		previous.copy(camera.quaternion);
		inverse.copy(previous).invert();
		for (const { group, normal, right, down } of faces) {
			viewNormal.copy(normal).applyQuaternion(inverse);
			const visible = viewNormal.z > 0.001;
			group.style.display = visible ? '' : 'none';
			if (!visible) continue;
			viewRight.copy(right).applyQuaternion(inverse);
			viewDown.copy(down).applyQuaternion(inverse);
			const x = CUBE_CENTER[0] + FACE_HALF_SIZE * viewNormal.x;
			const y = CUBE_CENTER[1] - FACE_HALF_SIZE * viewNormal.y;
			group.setAttribute('transform', `matrix(${viewRight.x} ${-viewRight.y} ${viewDown.x} ${-viewDown.y} ${x} ${y})`);
		}
		for (const tiles of regions.values()) {
			const primary = tiles.find(tile => tile.parentElement?.style.display === '');
			for (const tile of tiles) tile.setAttribute('tabindex', tile === primary ? '0' : '-1');
		}

		viewOrigin.copy(AXIS_ORIGIN).applyQuaternion(inverse);
		const originX = CUBE_CENTER[0] + viewOrigin.x;
		const originY = CUBE_CENTER[1] - viewOrigin.y;
		viewDirection.set(0, 0, 1).applyQuaternion(previous);
		const visibleFromNegativeSide = [viewDirection.x < -0.001, viewDirection.y < -0.001, viewDirection.z < -0.001];
		for (const [index, { direction, line, label }] of axes.entries()) {
			viewNormal.copy(direction).applyQuaternion(inverse);
			const { x, y } = viewNormal;
			const endX = originX + AXIS_LENGTH * x;
			const endY = originY - AXIS_LENGTH * y;
			line.setAttribute('x1', String(originX));
			line.setAttribute('y1', String(originY));
			line.setAttribute('x2', String(endX));
			line.setAttribute('y2', String(endY));
			line.classList.toggle('is-occluded', !visibleFromNegativeSide.some((visible, side) => side !== index && visible));
			const labelX = originX + AXIS_LABEL_DISTANCE * x;
			const labelY = originY - AXIS_LABEL_DISTANCE * y;
			label.setAttribute('transform', `translate(${labelX} ${labelY})`);
			// Each label sits beyond its axis's positive face. That face's normal
			// determines which side of the cube the label is viewed from.
			const layer = viewNormal.z > 0 ? frontAxisLabels : rearAxisLabels;
			if (label.parentNode !== layer) layer.append(label);
		}
	}

	return { render, setVisible: (visible: boolean) => { overlay.hidden = !visible; } };
}
