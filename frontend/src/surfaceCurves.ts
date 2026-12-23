import { sketchCurves, sketchPoint, type FaceProjection, type PatchCurveStep, type Point3, type SketchPlane, type SurfaceStep } from './modelProtocol';
import { revolutionAngles, sketchAxis, type SurfaceFeature } from './project';
import type { Coordinates, NamedCurve, Segment, SketchState } from './sketchProtocol';

/** A solved sketch and its place in the model. */
export interface PlacedSketch {
	state: SketchState;
	frame: SketchPlane;
	projection?: FaceProjection;
}

/** The kernel's step for a surface made from curves, or why there is none. */
export function surfaceStep(feature: SurfaceFeature, sketch: (id: number) => PlacedSketch | undefined): SurfaceStep | string {
	const segments = (id: number, curve: string): { placed: PlacedSketch; segments: Segment[] } | undefined => {
		const placed = sketch(id);
		const found = placed && sketchCurves(placed.state.drawing, placed.projection).get(curve);
		return found && { placed, segments: found.segments };
	};
	if (feature.kind === 'patch') {
		const boundary: PatchCurveStep[] = [];
		for (const item of feature.boundary) {
			if (item.kind === 'edge') {
				boundary.push({ kind: 'edge', body: item.body, edge: item.edge });
				continue;
			}
			const found = segments(item.sketch, item.curve);
			if (!found) return 'A curve of the patch is missing. Choose the curves again.';
			boundary.push({ kind: 'sketch', name: `${item.sketch}:${item.curve}`, support: null, plane: found.placed.frame, segments: found.segments });
		}
		return boundary.length ? { kind: 'patch', id: feature.id, boundary } : 'Choose curves or edges that make a closed loop.';
	}
	const curves: NamedCurve[] = [];
	const plane = sketch(feature.sketch)?.frame;
	const act = feature.kind === 'surface_extrusion' ? 'extrude' : 'revolve';
	for (const id of feature.curves) {
		const found = segments(feature.sketch, id);
		if (!found) return `A curve to ${act} is missing. Choose the curves again.`;
		curves.push({ id, segments: found.segments });
	}
	if (!plane || !curves.length) return `Choose sketch curves to ${act}.`;
	if (feature.kind === 'surface_extrusion') {
		const { kind, id, depth, direction, depth2, offset, reverse } = feature;
		return { kind, id, support: null, plane, curves, depth, direction, depth2, offset, reverse };
	}
	const angles = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2);
	if (!angles) return 'Choose valid angles.';
	let axis: Extract<SurfaceStep, { kind: 'surface_revolution' }>['axis'];
	if (feature.axis.kind === 'line') {
		const placed = sketch(feature.axis.sketch);
		const line = placed && sketchAxis(placed.state, feature.axis.line, placed.projection);
		if (!line) return 'The axis line is missing. Choose the axis again.';
		axis = { kind: 'line', a: sketchPoint(placed.frame, line[0]), b: sketchPoint(placed.frame, line[1]) };
	} else axis = feature.axis;
	return { kind: 'surface_revolution', id: feature.id, support: null, plane, curves, axis, ...angles };
}

/** How close, in mm, the ends of two curves that join are. */
const joinDistance = 1e-3;
const near = (a: readonly number[], b: readonly number[]) => Math.hypot(...a.map((value, i) => value - b[i])) <= joinDistance;

/**
 * The curve `seed` and those that carry on from it end to end, whatever their angle. The chain
 * stops where nothing or more than one curve joins, and does not take curves closed on themselves.
 */
export function joinedChain<Curve extends { ends: readonly [Point3, Point3] }>(curves: readonly Curve[], seed: Curve): Curve[] {
	const open = curves.filter(curve => curve === seed || !near(...curve.ends));
	const chain = [seed];
	if (near(...seed.ends)) return chain;
	for (const side of [1, 0] as const) {
		let tip = seed.ends[side];
		let last = seed;
		for (;;) {
			const next = open.filter(curve => curve !== last && curve.ends.some(end => near(end, tip)));
			if (next.length !== 1 || chain.includes(next[0])) break;
			[last] = next;
			tip = near(last.ends[0], tip) ? last.ends[1] : last.ends[0];
			if (side) chain.push(last);
			else chain.unshift(last);
		}
	}
	return chain;
}

/** Whether curves make one chain, open or closed, with nothing left over. */
export function isOneChain(curves: readonly { ends: readonly [Point3, Point3] }[]): boolean {
	return curves.length > 0 && joinedChain(curves, curves[0]).length === curves.length;
}

/** The point half way along the longest of the curves, for the handles of a tool. */
export function curvesAnchor(curves: readonly (readonly Coordinates[])[]): Coordinates | undefined {
	let anchor: Coordinates | undefined;
	let longest = 0;
	for (const points of curves) {
		const lengths = points.slice(1).map((point, i) => Math.hypot(point[0] - points[i][0], point[1] - points[i][1]));
		const total = lengths.reduce((sum, length) => sum + length, 0);
		if (total <= longest) continue;
		longest = total;
		let left = total / 2;
		const index = lengths.findIndex(length => (left -= length) <= 0);
		const [a, b] = [points[index], points[index + 1]];
		const t = 1 + left / lengths[index];
		anchor = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
	}
	return anchor;
}
