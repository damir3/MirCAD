import { Group, type LineSegments, type Plane } from 'three';
import type { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { bodyOutlineMaterial } from './bodyOutline';
import type { DrawnPattern } from './flatDxf';
import { sketchPoint, type FlatBend, type FlatPattern, type OutlineSegment, type SketchPlane } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

const style = VIEWPORT_STYLES.body.flat;

/** The middles of bends of a flat pattern as segments, six numbers each; with `band`, also where each bend starts and ends. */
export function bendPositions({ plane: { origin, x_dir: x, y_dir: y } }: Pick<FlatPattern, 'plane'>, bends: readonly Pick<FlatBend, 'ends' | 'width'>[], band = false): number[] {
	const place = (u: number, v: number) => origin.map((value, axis) => value + u * x[axis] + v * y[axis]);
	return bends.flatMap(({ ends: [a, b], width }) => {
		const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
		const across = length ? [(a[1] - b[1]) / length, (b[0] - a[0]) / length] : [0, 0];
		return (band ? [0, -width / 2, width / 2] : [0]).flatMap(shift => [a, b].flatMap(([u, v]) => place(u + across[0] * shift, v + across[1] * shift)));
	});
}

/** The same axes on the other side of the sheet. */
export function farSide({ plane, thickness }: Pick<FlatPattern, 'plane' | 'thickness'>): Pick<FlatPattern, 'plane'> {
	const { origin, x_dir: x, y_dir: y } = plane;
	const normal = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
	return { plane: { ...plane, origin: [origin[0] - normal[0] * thickness, origin[1] - normal[1] * thickness, origin[2] - normal[2] * thickness] } };
}

/** Draws the bend lines of flat patterns on both sides, in one colour where the sheet bends towards the viewer and in another where it
 * bends away. What is up on the side of the face chosen is down on the other. */
export class BendLines {
	private readonly up: LineMaterial = bodyOutlineMaterial(style.linewidth);
	private readonly down: LineMaterial = bodyOutlineMaterial(style.linewidth);
	private readonly hovered: LineMaterial = bodyOutlineMaterial(style.hoverLinewidth);

	constructor(theme: Theme) {
		this.down.dashed = true;
		[this.down.dashSize, this.down.gapSize] = style.dash;
		this.setTheme(theme);
	}

	setTheme(theme: Theme): void {
		this.up.color.set(resolveColor(style.up, theme));
		this.down.color.set(resolveColor(style.down, theme));
		this.hovered.color.set(resolveColor(VIEWPORT_STYLES.body.highlight.color, theme));
	}

	setClippingPlanes(planes: Plane[] | null): void {
		for (const material of [this.up, this.down, this.hovered]) material.clippingPlanes = planes;
	}

	/** Draw them with the edges of the body: they show, move and are disposed of together. */
	add(edges: LineSegments, flat: FlatPattern): void {
		for (const [up, material] of [[true, this.up], [false, this.down]] as const) {
			const [near, far] = [up, !up].map(side => flat.bends.filter(bend => bend.up === side));
			this.draw(edges, [...bendPositions(flat, near), ...bendPositions(farSide(flat), far)], material);
		}
	}

	/** Mark one bend on both sides, drawn until it is removed. */
	mark(edges: LineSegments, flat: FlatPattern, bend: FlatBend): LineSegments2 | undefined {
		return this.draw(edges, [flat, farSide(flat)].flatMap(side => bendPositions(side, [bend], true)), this.hovered);
	}

	private draw(edges: LineSegments, positions: number[], material: LineMaterial): LineSegments2 | undefined {
		if (!positions.length) return;
		const geometry = new LineSegmentsGeometry().setPositions(positions);
		const lines = new LineSegments2(geometry, material);
		if (material.dashed) lines.computeLineDistances();
		lines.renderOrder = VIEWPORT_STYLES.renderOrder.openEdges;
		const source = edges.geometry;
		const release = () => {
			source.removeEventListener('dispose', release);
			geometry.dispose();
		};
		source.addEventListener('dispose', release);
		edges.add(lines);
		return lines;
	}
}

/** Points along a curve, close enough to draw it. */
function along(segment: OutlineSegment): (readonly [number, number])[] {
	if (segment.type === 'line') return [segment.a, segment.b];
	const steps = segment.type === 'cubic' ? 16 : Math.max(2, Math.ceil(Math.abs(segment.sweep) * 180 / Math.PI / 6));
	return Array.from({ length: steps + 1 }, (_, index) => {
		const t = index / steps, s = 1 - t;
		if (segment.type === 'arc') {
			const angle = segment.start + segment.sweep * t;
			return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)] as const;
		}
		const { p0, p1, p2, p3 } = segment;
		const at = (axis: 0 | 1) => s ** 3 * p0[axis] + 3 * s * s * t * p1[axis] + 3 * s * t * t * p2[axis] + t ** 3 * p3[axis];
		return [at(0), at(1)] as const;
	});
}

/** Draws a sheet and the patterns laid out on it, before they are a sketch. */
export class NestLines {
	readonly group = new Group();
	private readonly sheet: LineMaterial = bodyOutlineMaterial(style.linewidth);
	private readonly outline: LineMaterial = bodyOutlineMaterial(style.linewidth);
	private readonly up: LineMaterial = bodyOutlineMaterial(style.linewidth);
	private readonly down: LineMaterial = bodyOutlineMaterial(style.linewidth);

	constructor(theme: Theme) {
		this.setTheme(theme);
	}

	setTheme(theme: Theme): void {
		for (const kind of ['sheet', 'outline', 'up', 'down'] as const) this[kind].color.set(resolveColor(style[kind], theme));
	}

	clear(): void {
		for (const lines of this.group.children.splice(0)) (lines as LineSegments2).geometry.dispose();
	}

	show(plane: SketchPlane, [width, height]: readonly [number, number], patterns: readonly DrawnPattern[]): void {
		this.clear();
		const corners = [[0, 0], [width, 0], [width, height], [0, height], [0, 0]] as const;
		const bends = (up: boolean) => patterns.flatMap(pattern => pattern.bends.filter(bend => bend.up === up).map(({ ends }) => ends));
		const outlines = patterns.flatMap(({ outline: { outer, holes } }) => [outer, ...holes].flatMap(({ segs }) => segs.map(along)));
		for (const [curves, material] of [[[corners], this.sheet], [outlines, this.outline], [bends(true), this.up], [bends(false), this.down]] as const) {
			const positions = curves.flatMap(points => points.slice(1).flatMap((point, index) => [...sketchPoint(plane, [...points[index]]), ...sketchPoint(plane, [...point])]));
			if (!positions.length) continue;
			const lines = new LineSegments2(new LineSegmentsGeometry().setPositions(positions), material);
			lines.renderOrder = VIEWPORT_STYLES.renderOrder.openEdges;
			this.group.add(lines);
		}
	}
}
