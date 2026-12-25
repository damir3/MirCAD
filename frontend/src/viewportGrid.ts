import { Box2, Frustum, Matrix3, Matrix4, OrthographicCamera, Vector2, Vector3 } from 'three';
import { SNAP_GRID_DISTANCE_PX } from '../../vendor/svg-sketcher/src/canvas/distances';
import { getGridStep, GRID_SUBDIVISIONS } from '../../vendor/svg-sketcher/src/canvas/gridSpacing';
import { COLORS, STROKE_WIDTH, SVG_NS } from '../../vendor/svg-sketcher/src/canvas/styles';
import type { ViewportCamera } from './camera';
import type { Point3, SketchPlane } from './modelProtocol';
import type { Coordinates } from './sketchProtocol';

type GridAxis = 'x' | 'y';

// Where the grid starts to fade, from its far edge (0) to the point in focus (1), by reciprocal depth.
const FADE_START = 0.4;
// Smoothstep, so that neither end of the fade shows as a line.
const FADE_STOPS = [0, 0.25, 0.5, 0.75, 1].map(t => [t, t * t * (3 - 2 * t)]);

function gridPath(stroke: string, width: number): SVGPathElement {
	const path = document.createElementNS(SVG_NS, 'path');
	path.setAttribute('stroke', stroke);
	path.setAttribute('stroke-width', String(width));
	return path;
}

function projectedGridScale(projection: Matrix4, x: number, y: number, width: number, height: number, axis: GridAxis): number {
	const m = projection.elements;
	const w = m[3] * x + m[7] * y + m[15];
	const u = (m[0] * x + m[4] * y + m[12]) / w;
	const v = (m[1] * x + m[5] * y + m[13]) / w;
	const dx = (m[0] - u * m[3]) * width / (2 * w);
	const dy = (m[1] - v * m[3]) * height / (2 * w);
	const ex = (m[4] - u * m[7]) * width / (2 * w);
	const ey = (m[5] - v * m[7]) * height / (2 * w);
	// Spacing between neighboring lines is measured perpendicular to each line.
	const length = axis === 'x' ? Math.hypot(ex, ey) : Math.hypot(dx, dy);
	return Math.abs(dx * ey - dy * ex) / (length || 1);
}

/**
 * A CSS mask that fades the grid out toward the depth where its lines are clipped. The reciprocal
 * of depth on the grid plane is linear across the screen, so a linear gradient follows it exactly.
 */
function distanceFadeMask(projection: Matrix4, width: number, height: number, focusDepth: number, endDepth: number): string {
	const m = projection.elements;
	const inverse = new Matrix3().set(
		m[0], m[4], m[12],
		m[1], m[5], m[13],
		m[3], m[7], m[15],
	).invert().elements;
	// Reciprocal depth at the center of the screen, and how it changes per pixel.
	const middle = inverse[8];
	const dx = inverse[2] * 2 / width;
	const dy = -inverse[5] * 2 / height;
	const slope = Math.hypot(dx, dy);
	const end = 1 / endDepth;
	const start = end + (1 / focusDepth - end) * FADE_START;
	// CSS gradients run through the center, between the perpendiculars from two opposite corners.
	const half = (Math.abs(dx) * width + Math.abs(dy) * height) / (2 * slope);
	// Nothing on the screen is far enough to fade, as when looking straight at the plane.
	if (!(slope > 0) || middle - half * slope >= start) return 'none';
	const stops = FADE_STOPS.map(([position, opacity]) => {
		const offset = half + (end + (start - end) * position - middle) / slope;
		return `rgb(0 0 0 / ${opacity}) ${offset.toFixed(1)}px`;
	});
	return `linear-gradient(${Math.atan2(dx, -dy).toFixed(5)}rad, ${stops.join(', ')})`;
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
	const previousLocalTarget = new Vector3();
	const planeToWorld = new Matrix4();
	const worldToPlane = new Matrix4();
	const localTarget = new Vector3();
	const frustum = new Frustum();
	const sidePlanes = frustum.planes.slice(0, 4);
	const farPlane = frustum.planes[4];
	let planes = frustum.planes;
	const bounds = new Box2();
	const corner = new Vector3();
	const center = new Vector3();
	const projected = new Vector3();
	const snapSpacing = new Vector2();
	let previousWidth = 0;
	let previousHeight = 0;
	let previousVisible = false;
	let previousFrame: SketchPlane | undefined;

	function inGridView(point: Vector3, tolerance = 0): boolean {
		return planes.every(plane => plane.distanceToPoint(point) >= -tolerance);
	}

	function screen(x: number, y: number): Vector2 {
		projected.set(x, y, 0).applyMatrix4(projection);
		return new Vector2((projected.x + 1) * previousWidth / 2, (1 - projected.y) * previousHeight / 2);
	}

	function snapCoordinates(point: Point3): Coordinates | undefined {
		if (!snapSpacing.x || !snapSpacing.y) return;
		const { x, y } = new Vector3(...point).applyMatrix4(worldToPlane);
		const nearestX = Number((Math.round(x / snapSpacing.x) * snapSpacing.x).toFixed(10));
		const nearestY = Number((Math.round(y / snapSpacing.y) * snapSpacing.y).toFixed(10));
		if (!inGridView(new Vector3(nearestX, nearestY, 0))) return;
		if (screen(x, y).distanceToSquared(screen(nearestX, nearestY)) <= SNAP_GRID_DISTANCE_PX ** 2) {
			return [nearestX, nearestY];
		}
	}

	function updateBounds(): number {
		bounds.makeEmpty();
		center.set(0, 0, 0);
		let corners = 0;
		for (const [i, a] of planes.entries()) {
			for (const b of planes.slice(i + 1)) {
				const det = a.normal.x * b.normal.y - a.normal.y * b.normal.x;
				if (Math.abs(det) < 1e-10) continue;
				corner.set(
					(a.normal.y * b.constant - b.normal.y * a.constant) / det,
					(b.normal.x * a.constant - a.normal.x * b.constant) / det,
					0,
				);
				if (!inGridView(corner, 1e-7)) continue;
				bounds.expandByPoint(corner);
				center.add(corner);
				corners++;
			}
		}
		return corners;
	}

	function render(camera: ViewportCamera, target: Vector3, width: number, height: number, frame?: SketchPlane): void {
		const visible = !svg.hasAttribute('hidden');
		camera.updateMatrixWorld();
		if (frame !== previousFrame) {
			svg.toggleAttribute('data-placement-grid', Boolean(frame));
			if (frame) {
				const x = new Vector3(...frame.x_dir);
				const y = new Vector3(...frame.y_dir);
				const z = new Vector3().crossVectors(x, y);
				planeToWorld.makeBasis(x, y, z).setPosition(...frame.origin);
			} else {
				planeToWorld.identity();
			}
			worldToPlane.copy(planeToWorld).invert();
			previousFrame = frame;
		}
		projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(planeToWorld);
		localTarget.copy(target).applyMatrix4(worldToPlane).setZ(0);
		if (visible === previousVisible && width === previousWidth && height === previousHeight && projection.equals(previousProjection)
			&& localTarget.equals(previousLocalTarget)) return;
		previousProjection.copy(projection);
		previousLocalTarget.copy(localTarget);
		previousWidth = width;
		previousHeight = height;
		previousVisible = visible;
		snapSpacing.set(0, 0);

		// In grid coordinates the placement plane is XY, so clipping and spacing
		// work the same way for origin planes, faces, and construction planes.
		frustum.setFromProjectionMatrix(projection);
		// Orthographic grid lines extend past the model's near and far planes.
		// Keep depth bounds when the grid is edge-on and the side planes alone
		// cannot enclose a finite region, or when projecting in perspective.
		const perspective = !(camera instanceof OrthographicCamera);
		planes = !perspective && Math.abs(farPlane.normal.z) >= 1e-10 ? sidePlanes : frustum.planes;
		let focus = localTarget;
		if (!inGridView(focus)) {
			const count = updateBounds();
			if (count) focus = center.clone().divideScalar(count);
		}
		let mask = 'none';
		if (perspective) {
			// Clip both families of lines at one depth before computing their
			// ranges. At three times the focus depth, spacing along the view
			// direction has already shrunk to roughly a ninth of its size.
			const m = projection.elements;
			const depth = m[3] * focus.x + m[7] * focus.y + m[15];
			farPlane.constant = Math.min(farPlane.constant, 3 * depth - m[15]);
			mask = distanceFadeMask(projection, width, height, depth, farPlane.constant + m[15]);
		}
		const corners = updateBounds();

		const minorLines: string[] = [];
		const majorLines: string[] = [];
		const nextLabels = document.createDocumentFragment();
		const axes = { x: '', y: '' };
		if (corners) {
			const size = bounds.getSize(new Vector2());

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
				const zoom = projectedGridScale(projection, focus.x, focus.y, width, height, axis);
				const scaleAt = (value: number, coord: number) => axis === 'x'
					? projectedGridScale(projection, value, coord, width, height, axis)
					: projectedGridScale(projection, coord, value, width, height, axis);
				const { step, subStep } = getGridStep(perspective ? zoom : Math.min(zoom, 1600 / size[axis]));
				const showMinor = subStep * zoom >= 6;
				const showLines = step * zoom >= 6 && Number.isFinite(subStep);
				snapSpacing[axis] = showLines ? (showMinor ? subStep : step) : 0;
				if (!visible) continue;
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

					if (perspective && scaleAt(value, 0) * step < 20) return;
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
		if (!visible) return;
		svg.style.maskImage = mask;
		minor.setAttribute('d', minorLines.join(' '));
		major.setAttribute('d', majorLines.join(' '));
		xAxis.setAttribute('d', axes.x);
		yAxis.setAttribute('d', axes.y);
		labels.replaceChildren(nextLabels);
	}

	return { render, snapCoordinates, setVisible: (visible: boolean) => { svg.toggleAttribute('hidden', !visible); } };
}
