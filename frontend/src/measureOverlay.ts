import { Vector3 } from 'three';
import {
	computeDistanceDimensionGeometry,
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

export function createMeasureOverlay(host: HTMLElement) {
	const svg = createSvgElement('svg', { class: 'mircad-measure-overlay', 'aria-hidden': 'true' });
	const defs = createSvgElement('defs', undefined, svg);
	// These are SVG Sketcher's dimension markers. Its own copies live in the sketch iframe.
	const arrow = createSvgElement('marker', {
		id: 'dim-arrow', viewBox: '0 0 16 10', refX: 16, refY: 5,
		markerWidth: 12, markerHeight: 8, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse',
	}, defs);
	createSvgPath('M 0 1.5 L 16 5 L 0 8.5 z', { fill: COLORS.primary }, arrow);
	const layer = createSvgElement('g', undefined, svg);
	host.append(svg);
	svg.style.display = 'none';

	function render(camera: ViewportCamera, annotation: MeasureAnnotation | undefined, markers: readonly Point3[], hover?: Point3): void {
		const visible = Boolean(annotation || markers.length || hover);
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
		const labelAtPoint = (point: Vec2, label: string) => {
			if (point.x < 0 || point.x > width || point.y < 0 || point.y > height) return;
			const halfWidth = label.length * 4 + 4;
			const x = Math.max(halfWidth, Math.min(width - halfWidth, point.x));
			const y = Math.max(10, point.y - 12);
			renderDimensionLabel(parent, new Vec2(x, y), label, COLORS.primary, 'linear');
		};
		const linear = (a: Vec2, b: Vec2, label: string, offset: number) => {
			const screenLength = a.distanceTo(b);
			if (screenLength < 1) {
				labelAtPoint(a, label);
				return;
			}
			const side = b.x > a.x || (a.x === b.x && b.y < a.y) ? -1 : 1;
			const geometry = computeDistanceDimensionGeometry(a, b, offset ? 'aligned' : 'direct', offset * side);
			if (geometry) renderLinearDimensionVisual({ ...geometry, parent, label });
		};

		for (const point of markers) {
			const screen = project(point);
			if (screen) createSvgCircle(screen, 3.5, { class: 'mircad-measure-point' }, parent);
		}
		const hovered = hover && project(hover);
		if (hovered) createSvgCircle(hovered, 3.5, { class: 'mircad-measure-point is-hovered' }, parent);

		if (annotation?.axes) {
			const [from, to] = annotation.axes;
			let previous = from;
			for (const [i, axis] of axisNames.entries()) {
				const next: [number, number, number] = [...previous];
				next[i] = to[i];
				const a = project(previous);
				const b = project(next);
				const delta = to[i] - from[i];
				if (a && b && Math.abs(delta) >= 0.0005 && a.distanceToSquared(b) > 16) {
					linear(a, b, `Δ${axis} ${measureValue(delta)}`, -14);
				}
				previous = next;
			}
		}
		if (annotation?.line) {
			const a = project(annotation.line[0]);
			const b = project(annotation.line[1]);
			if (a && b) linear(a, b, annotation.label, annotation.direct ? 0 : 22);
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
			if (point) labelAtPoint(point, annotation.label);
		}
		layer.replaceChildren(parent);
	}

	return { render };
}
