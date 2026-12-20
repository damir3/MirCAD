import { Vector3 } from 'three';
import {
	renderAngleDimensionVisual,
	renderLinearDimensionVisual,
} from '../../vendor/svg-sketcher/src/canvas/dimensionGeometry';
import { COLORS, DIM_ARROWS, EXTENSION_LINE_ATTRS, STROKE_WIDTH } from '../../vendor/svg-sketcher/src/canvas/styles';
import { createSvgCircle, createSvgElement, createSvgLine, createSvgPath, renderDimensionLabel } from '../../vendor/svg-sketcher/src/canvas/svg';
import { Vec2 } from '../../vendor/svg-sketcher/src/math/vector';
import { type ViewportCamera, worldPerPixelAt } from './camera';
import { measureValue, type MeasureAnnotation } from './measureProtocol';
import type { Point3 } from './modelProtocol';

const axisNames = ['X', 'Y', 'Z'] as const;
const turn = 2 * Math.PI;
const outlineColor = '#ffffff';

/** How far from an arrow's tip its line ends, in pixels: the arrow is wider than the line there. */
const arrowInset = 8;

/** End lines inside their arrows, or they would blunt the tips. Dashes do it without moving the arrows. */
function trimUnderArrows(drawing: SVGGElement): void {
	drawing.querySelectorAll<SVGLineElement | SVGPathElement>('[marker-start], [marker-end]').forEach(line => {
		const at = (name: string) => Number(line.getAttribute(name));
		const length = line instanceof SVGPathElement ? line.getTotalLength() : Math.hypot(at('x2') - at('x1'), at('y2') - at('y1'));
		const start = line.hasAttribute('marker-start') ? arrowInset : 0;
		const end = line.hasAttribute('marker-end') ? arrowInset : 0;
		line.setAttribute('stroke-dasharray', `0 ${start} ${Math.max(0, length - start - end)} ${length + 1}`);
	});
}

/** The drawing's lines, arrows and points in a wider outline, to go under it. Labels have their own outline. */
function outlineOf(drawing: SVGGElement, arrowId: string): SVGGElement {
	const outline = drawing.cloneNode(true) as SVGGElement;
	outline.setAttribute('class', 'mircad-measure-outline');
	outline.querySelectorAll('.dimension-label').forEach(label => label.remove());
	setArrows(outline, arrowId);
	return outline;
}

/** Point the drawing's arrows at this marker. */
function setArrows(drawing: SVGGElement, id: string): void {
	for (const end of ['marker-start', 'marker-end']) {
		drawing.querySelectorAll(`[${end}]`).forEach(line => line.setAttribute(end, `url(#${id})`));
	}
}

const massCenterRadius = 7;

/** The usual center of mass symbol: a circle with two opposite quarters filled. */
function drawMassCenter({ x, y }: Vec2, parent: SVGElement): void {
	const r = massCenterRadius;
	const symbol = createSvgElement('g', { class: 'mircad-mass-center' }, parent);
	createSvgCircle(new Vec2(x, y), r, {}, symbol);
	createSvgPath(`M ${x} ${y} V ${y - r} A ${r} ${r} 0 0 1 ${x + r} ${y} H ${x - r} A ${r} ${r} 0 0 0 ${x} ${y + r} Z`, {}, symbol);
}

let overlays = 0;

export function createMeasureOverlay(host: HTMLElement) {
	const svg = createSvgElement('svg', { class: 'mircad-measure-overlay', 'aria-hidden': 'true' });
	const defs = createSvgElement('defs', undefined, svg);
	// These are SVG Sketcher's dimension markers. Its own copies live in the sketch iframe.
	// Each overlay has its own ids: a marker found in another, hidden overlay would not draw.
	const arrowId = `measure-arrow-${++overlays}`;
	const arrowOutlineId = `${arrowId}-outline`;
	const arrow = createSvgElement('marker', {
		id: arrowId, viewBox: '0 0 16 10', refX: 16, refY: 5,
		markerWidth: 12, markerHeight: 8, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse',
	}, defs);
	createSvgPath('M 0 1.5 L 16 5 L 0 8.5 z', { fill: COLORS.primary }, arrow);
	// The same arrow for the outline, 0.5px wider all round: the viewBox is drawn at 0.75 scale.
	const arrowOutline = arrow.cloneNode(true) as SVGMarkerElement;
	arrowOutline.id = arrowOutlineId;
	arrowOutline.setAttribute('overflow', 'visible');
	const outlineShape = arrowOutline.querySelector('path')!;
	for (const [name, value] of Object.entries({ fill: outlineColor, stroke: outlineColor, 'stroke-width': '1.33', 'stroke-linejoin': 'round' })) {
		outlineShape.setAttribute(name, value);
	}
	defs.append(arrowOutline);
	const layer = createSvgElement('g', undefined, svg);
	svg.style.setProperty('--measure-outline', outlineColor);
	host.append(svg);
	svg.style.display = 'none';

	/** `massCenters` get the center of mass symbol. `hover` is the point a click picks; `guide`, drawn smaller, is one the pointer has yet to reach. */
	function render(camera: ViewportCamera, annotation: MeasureAnnotation | undefined, markers: readonly Point3[], massCenters: readonly Point3[], hover?: Point3, guide?: Point3): void {
		const visible = Boolean(annotation || markers.length || massCenters.length || hover || guide);
		if (!visible) {
			if (layer.firstChild) layer.replaceChildren();
			svg.style.display = 'none';
			return;
		}
		svg.style.display = '';
		const width = host.clientWidth;
		const height = host.clientHeight;
		camera.updateMatrixWorld();
		const parent = createSvgElement('g');
		const project = (point: Point3): Vec2 | undefined => {
			const { x, y, z } = new Vector3(...point).project(camera);
			if (Number.isFinite(x) && Number.isFinite(y) && z >= -1 && z <= 1) {
				return new Vec2((x + 1) * width / 2, (1 - y) * height / 2);
			}
		};
		const labelAtPoint = (point: Vec2, label: string, gap = 12) => {
			if (point.x < 0 || point.x > width || point.y < 0 || point.y > height) return;
			const halfWidth = label.length * 4 + 4;
			const x = Math.max(halfWidth, Math.min(width - halfWidth, point.x));
			const y = Math.max(10, point.y - gap);
			renderDimensionLabel(parent, new Vec2(x, y), label, COLORS.primary, 'linear');
		};
		const linear = (a: Vec2, b: Vec2, label: string) => {
			const screenLength = a.distanceTo(b);
			if (screenLength < 1) {
				labelAtPoint(a, label);
				return;
			}
			renderLinearDimensionVisual({ d1: a, d2: b, parent, label });
		};

		for (const point of markers) {
			const screen = project(point);
			if (screen) createSvgCircle(screen, 3.5, { class: 'mircad-measure-point' }, parent);
		}
		for (const point of massCenters) {
			const screen = project(point);
			if (screen) drawMassCenter(screen, parent);
		}
		const guided = guide && project(guide);
		if (guided) createSvgCircle(guided, 2, { class: 'mircad-measure-point is-hovered' }, parent);
		const hovered = hover && project(hover);
		if (hovered) createSvgCircle(hovered, 3.5, { class: 'mircad-measure-point is-hovered' }, parent);

		if (annotation?.axes) {
			const [from, to] = annotation.axes;
			const steps: [Vec2, Vec2, string][] = [];
			let previous = from;
			for (const [i, axis] of axisNames.entries()) {
				const next: [number, number, number] = [...previous];
				next[i] = to[i];
				const a = project(previous);
				const b = project(next);
				const delta = to[i] - from[i];
				if (a && b && Math.abs(delta) >= 0.0005 && a.distanceToSquared(b) > 16) {
					steps.push([a, b, `Δ${axis} ${measureValue(delta)}`]);
				}
				previous = next;
			}
			// A single step runs along the distance itself and would be drawn over it.
			if (steps.length > 1) for (const step of steps) linear(...step);
		}
		if (annotation?.line) {
			const a = project(annotation.line[0]);
			const b = project(annotation.line[1]);
			if (a && b) linear(a, b, annotation.label);
		} else if (annotation?.angle) {
			const { origin, directions, value, middle } = annotation.angle;
			const anchor = project(origin);
			if (anchor) {
				const center = new Vector3(...origin);
				const scale = worldPerPixelAt(camera, center, height);
				const ray = (direction: Point3) => project(center.clone().addScaledVector(new Vector3(...direction), scale * 50).toArray());
				const [a, b] = directions.map(ray);
				const mid = middle && ray(middle);
				if (!a || !b || a.distanceToSquared(anchor) < 1 || b.distanceToSquared(anchor) < 1 || value === 0) {
					labelAtPoint(anchor, annotation.label);
				} else {
					const a1 = anchor.angleToPoint(a);
					const a2 = anchor.angleToPoint(b);
					let delta = Math.atan2(Math.sin(a2 - a1), Math.cos(a2 - a1));
					if (mid && mid.distanceToSquared(anchor) >= 1) {
						const forward = ((a2 - a1) + turn) % turn;
						const midAngle = ((anchor.angleToPoint(mid) - a1) + turn) % turn;
						delta = midAngle <= forward ? forward : forward - turn;
					}
					const rScreen = 36;
					if (Math.abs(delta) < 1e-3) {
						labelAtPoint(anchor, annotation.label);
					} else if (Math.abs(delta) <= Math.PI) {
						renderAngleDimensionVisual({
							parent, sCenter: anchor, a1, a2, delta, rScreen, label: annotation.label,
							extensionLines: [a1, a2].map(angle => ({ angle, pA: anchor, pB: anchor })),
						});
					} else {
						// Sketcher's angle renderer handles the short arc. Retain its markers, lines and type for reflex angles.
						const start = anchor.clone().add(Vec2.fromPolar(rScreen, a1));
						const end = anchor.clone().add(Vec2.fromPolar(rScreen, a2));
						for (const angle of [a1, a2]) {
							createSvgLine(anchor, anchor.clone().add(Vec2.fromPolar(rScreen + 8, angle)), EXTENSION_LINE_ATTRS, parent);
						}
						createSvgPath(`M ${start.x} ${start.y} A ${rScreen} ${rScreen} 0 1 ${delta > 0 ? 1 : 0} ${end.x} ${end.y}`, {
							stroke: COLORS.primary, 'stroke-width': STROKE_WIDTH.dimension, fill: 'none',
							'marker-start': DIM_ARROWS.default, 'marker-end': DIM_ARROWS.default,
						}, parent);
						const text = anchor.clone().add(Vec2.fromPolar(rScreen + 9, a1 + delta / 2));
						renderDimensionLabel(parent, text, annotation.label, COLORS.primary, 'angle');
					}
				}
			}
		} else if (annotation?.point) {
			const point = project(annotation.point);
			// Clear of the symbol when the label is at a center of mass.
			if (point) labelAtPoint(point, annotation.label, massCenters.includes(annotation.point) ? massCenterRadius + 10 : undefined);
		}
		trimUnderArrows(parent);
		setArrows(parent, arrowId);
		layer.replaceChildren(outlineOf(parent, arrowOutlineId), parent);
	}

	return { render };
}
