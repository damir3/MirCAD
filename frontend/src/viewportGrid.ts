import { Box2, Frustum, Matrix4, Vector2, Vector3 } from 'three';
import { getGridStep, GRID_SUBDIVISIONS } from '../../vendor/svg-sketcher/src/canvas/gridSpacing';
import { COLORS, STROKE_WIDTH, SVG_NS } from '../../vendor/svg-sketcher/src/canvas/styles';
import type { ViewportCamera } from './camera';

type GridAxis = 'x' | 'y';

function gridPath(stroke: string, width: number): SVGPathElement {
	const path = document.createElementNS(SVG_NS, 'path');
	path.setAttribute('stroke', stroke);
	path.setAttribute('stroke-width', String(width));
	return path;
}

function projectedGridScale(projection: Matrix4, point: Vector3, width: number, height: number): Vector2 {
	const m = projection.elements;
	const w = m[3] * point.x + m[7] * point.y + m[15];
	const ndc = point.clone().applyMatrix4(projection);
	const dx = new Vector2((m[0] - ndc.x * m[3]) * width / 2, (m[1] - ndc.y * m[3]) * height / 2).divideScalar(w);
	const dy = new Vector2((m[4] - ndc.x * m[7]) * width / 2, (m[5] - ndc.y * m[7]) * height / 2).divideScalar(w);
	// Spacing between neighboring lines is measured perpendicular to each line.
	const area = Math.abs(dx.cross(dy));
	return new Vector2(area / (dy.length() || 1), area / (dx.length() || 1));
}

export function createViewportGrid(host: HTMLElement) {
	const svg = document.createElementNS(SVG_NS, 'svg');
	svg.classList.add('mircad-viewport-grid');
	svg.setAttribute('aria-hidden', 'true');
	svg.setAttribute('fill', 'none');
	const minor = gridPath(COLORS.gridMinor, STROKE_WIDTH.minorGrid);
	const major = gridPath(COLORS.gridMajor, STROKE_WIDTH.majorGrid);
	const labels = document.createElementNS(SVG_NS, 'g');
	const xAxis = gridPath(COLORS.xAxis, STROKE_WIDTH.dimension);
	const yAxis = gridPath(COLORS.yAxis, STROKE_WIDTH.dimension);
	svg.append(minor, major, labels, xAxis, yAxis);
	host.append(svg);
	const projection = new Matrix4();
	const previousProjection = new Matrix4();
	const previousTarget = new Vector3();
	const frustum = new Frustum();
	const bounds = new Box2();
	const corner = new Vector3();
	const center = new Vector3();
	const projected = new Vector3();
	let previousWidth = 0;
	let previousHeight = 0;

	function render(camera: ViewportCamera, target: Vector3, width: number, height: number): void {
		if (svg.hasAttribute('hidden')) return;
		camera.updateMatrixWorld();
		projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
		if (width === previousWidth && height === previousHeight && projection.equals(previousProjection)
			&& target.equals(previousTarget)) return;
		previousProjection.copy(projection);
		previousTarget.copy(target);
		previousWidth = width;
		previousHeight = height;

		// The grid lives on world XY. Intersections of the frustum planes with
		// XY form the visible polygon, even when the viewport crosses the horizon.
		frustum.setFromProjectionMatrix(projection);
		bounds.makeEmpty();
		center.set(0, 0, 0);
		let corners = 0;
		const { planes } = frustum;
		for (const [i, a] of planes.entries()) {
			for (const b of planes.slice(i + 1)) {
				const det = a.normal.x * b.normal.y - a.normal.y * b.normal.x;
				if (Math.abs(det) < 1e-10) continue;
				corner.set(
					(a.normal.y * b.constant - b.normal.y * a.constant) / det,
					(b.normal.x * a.constant - a.normal.x * b.constant) / det,
					0,
				);
				if (!planes.every(plane => plane.distanceToPoint(corner) >= -1e-7)) continue;
				bounds.expandByPoint(corner);
				center.add(corner);
				corners++;
			}
		}

		const minorLines: string[] = [];
		const majorLines: string[] = [];
		const nextLabels = document.createDocumentFragment();
		const axes = { x: '', y: '' };
		if (corners) {
			const size = bounds.getSize(new Vector2());
			const focus = corner.set(target.x, target.y, 0);
			if (!frustum.containsPoint(focus)) focus.copy(center).divideScalar(corners);
			const scale = projectedGridScale(projection, focus, width, height);

			const screen = (x: number, y: number): Vector2 => {
				projected.set(x, y, 0).applyMatrix4(projection);
				return new Vector2((projected.x + 1) * width / 2, (1 - projected.y) * height / 2);
			};

			const clippedRange = (axis: GridAxis, across: GridAxis, value: number): [number, number] => {
				let lo = bounds.min[across];
				let hi = bounds.max[across];
				for (const { normal, constant } of planes) {
					const offset = normal[axis] * value + constant;
					const slope = normal[across];
					if (slope > 1e-10) lo = Math.max(lo, -offset / slope);
					else if (slope < -1e-10) hi = Math.min(hi, -offset / slope);
					else if (offset < -1e-7) return [0, 0];
				}
				return [lo, hi];
			};

			for (const axis of ['x', 'y'] as const) {
				const across = axis === 'x' ? 'y' : 'x';
				const zoom = scale[axis];
				// Bound the number of lines when a perspective view reaches the far plane.
				const { step, subStep } = getGridStep(Math.min(zoom, 1600 / size[axis]));
				const showMinor = subStep * zoom >= 6;
				const showLines = step * zoom >= 6 && Number.isFinite(subStep);
				const drawLine = (index: number): void => {
					const isMajor = index % GRID_SUBDIVISIONS === 0;
					if (!isMajor && !showMinor) return;
					const value = index === 0 ? 0 : index * subStep;
					const [lo, hi] = clippedRange(axis, across, value);
					if (lo >= hi) return;
					const pointAt = (coord: number) => axis === 'x' ? screen(value, coord) : screen(coord, value);
					const a = pointAt(lo);
					const b = pointAt(hi);
					if (a.distanceToSquared(b) < 1) return;
					const segment = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} L ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
					if (index === 0) axes[across] = segment;
					if (showLines) (isMajor ? majorLines : minorLines).push(segment);
					// Label ticks only where their intersection with the axis is in view.
					if (!isMajor || index === 0 || lo > 0 || hi < 0) return;
					const label = Number((index / GRID_SUBDIVISIONS * step).toFixed(6));
					if (Math.abs(label) <= 1e-4) return;

					const anchor = pointAt(0);
					const x = (anchor.x + (axis === 'y' ? 8 : 0)).toFixed(1);
					const y = (anchor.y + (axis === 'x' ? 4 : 0)).toFixed(1);
					const text = document.createElementNS(SVG_NS, 'text');
					text.classList.add('grid-label');
					text.textContent = String(label);
					text.setAttribute('text-anchor', axis === 'x' ? 'end' : 'start');
					text.setAttribute('x', x);
					text.setAttribute('y', y);
					if (axis === 'x') text.setAttribute('transform', `rotate(-90 ${x} ${y})`);
					nextLabels.append(text);
				};
				if (!showLines) {
					drawLine(0);
					continue;
				}
				const start = Math.ceil(bounds.min[axis] / subStep);
				const end = Math.floor(bounds.max[axis] / subStep);
				if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
				for (let index = start; index <= end; index++) {
					drawLine(index);
				}
			}
		}
		minor.setAttribute('d', minorLines.join(' '));
		major.setAttribute('d', majorLines.join(' '));
		xAxis.setAttribute('d', axes.x);
		yAxis.setAttribute('d', axes.y);
		labels.replaceChildren(nextLabels);
	}

	return { render, setVisible: (visible: boolean) => { svg.toggleAttribute('hidden', !visible); } };
}
