import { resolveSweepPath } from './modelInputs';
import { sketchCurves, sketchPoint, type FaceProjection, type PatchCurveStep, type Point3, type RevolveAxis, type SketchPlane, type SurfaceCurveStep, type SurfaceStep } from './modelProtocol';
import { originAxisLine, revolutionAngles, sketchAxis, type AxisRef, type SurfaceFeature, type SweepPathRef } from './project';
import type { Coordinates, NamedCurve, Segment, SketchState } from './sketchProtocol';

/** A solved sketch and its place in the model. */
export interface PlacedSketch {
	state: SketchState;
	frame: SketchPlane;
	projection?: FaceProjection;
}

/** The path of a surface Sweep: its curves, and those that run on smoothly from them in the same sketches. */
export function surfaceSweepPath(path: readonly SweepPathRef[], chainSelection: boolean, sketch: (id: number) => PlacedSketch | undefined) {
	const ids = new Set(path.flatMap(item => item.kind === 'sketch' ? [item.sketch] : []));
	return resolveSweepPath([...ids].map(id => ({ id })), path, chainSelection, () => true, ({ id }) => {
		const placed = sketch(id);
		return placed && { state: placed.state, plane: placed.frame, projection: placed.projection };
	});
}

/** The kernel's step for a surface made from curves, or why there is none. */
export function surfaceStep(feature: SurfaceFeature, sketch: (id: number) => PlacedSketch | undefined): SurfaceStep | string {
	const segments = (id: number, curve: string): { placed: PlacedSketch; segments: Segment[] } | undefined => {
		const placed = sketch(id);
		const found = placed && sketchCurves(placed.state.drawing, placed.projection).get(curve);
		return found && { placed, segments: found.segments };
	};
	const axisOf = (ref: AxisRef): RevolveAxis | undefined => {
		if (ref.kind === 'global') return originAxisLine(ref.axis);
		if (ref.kind !== 'line') return ref;
		const placed = sketch(ref.sketch);
		const line = placed && sketchAxis(placed.state, ref.line, placed.projection);
		return line && { kind: 'line', a: sketchPoint(placed.frame, line[0]), b: sketchPoint(placed.frame, line[1]) };
	};
	const lostAxis = 'The axis line is missing. Choose the axis again.';
	if (feature.kind === 'patch' || feature.kind === 'ruled' || feature.kind === 'surface_loft') {
		const what = feature.kind === 'patch' ? 'patch' : feature.kind === 'ruled' ? 'ruled surface' : 'loft';
		const lost = `A curve of the ${what} is missing. Choose the curves again.`;
		const curve = (item: SweepPathRef): SurfaceCurveStep | undefined => {
			if (item.kind === 'edge') return { kind: 'edge', body: item.body, edge: item.edge };
			const found = segments(item.sketch, item.curve);
			return found && { kind: 'sketch', name: `${item.sketch}:${item.curve}`, support: null, plane: found.placed.frame, segments: found.segments };
		};
		const all = (items: readonly SweepPathRef[]) => {
			const steps = items.flatMap(item => curve(item) ?? []);
			return steps.length === items.length ? steps : undefined;
		};
		if (feature.kind === 'surface_loft') {
			const profiles = feature.profiles.map(all);
			if (profiles.length < 2) return 'Choose at least two profiles.';
			return profiles.every(curves => curves !== undefined)
				? { kind: 'surface_loft', id: feature.id, profiles: profiles.map(curves => ({ curves })) } : lost;
		}
		if (feature.kind === 'patch') {
			const curves = all(feature.boundary);
			if (!curves) return lost;
			const boundary = curves.map((step, i): PatchCurveStep => {
				const { continuity, weight } = feature.boundary[i];
				return { ...step, ...(continuity ? { continuity } : {}), ...(weight === undefined ? {} : { weight }) };
			});
			return boundary.length ? { kind: 'patch', id: feature.id, boundary } : 'Choose curves or edges that make a closed loop.';
		}
		const { id, mode, distance, angle, alternate } = feature;
		const edges = all(feature.edges);
		if (!edges) return lost;
		if (!edges.length) return 'Choose edges or sketch curves.';
		if (mode !== 'direction') return { kind: 'ruled', id, edges, mode, distance, angle, ...(alternate ? { alternate } : {}) };
		if (!feature.axis) return 'Choose an axis for the direction.';
		const axis = axisOf(feature.axis);
		return axis ? { kind: 'ruled', id, edges, mode, distance, angle, axis } : lostAxis;
	}
	const curves: NamedCurve[] = [];
	const plane = sketch(feature.sketch)?.frame;
	const act = feature.kind === 'surface_extrusion' ? 'extrude' : feature.kind === 'surface_revolution' ? 'revolve' : 'sweep';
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
	if (feature.kind === 'surface_sweep') {
		const { kind, id, chainSelection, orientation, twist, endScale } = feature;
		const { curves: found, edgePicks, pathSteps } = surfaceSweepPath(feature.path, chainSelection, sketch);
		const lost = feature.path.some(item => item.kind === 'sketch'
			&& !found.some(curve => curve.sketchId === item.sketch && curve.curveId === item.curve));
		if (lost) return 'A curve of the path is missing. Choose the path again.';
		if (!found.length && !edgePicks.length) return 'Choose a path to sweep along.';
		return { kind, id, support: null, plane, curves, path: pathSteps, chainSelection, orientation, twist, endScale };
	}
	const angles = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2);
	if (!angles) return 'Choose valid angles.';
	const axis = axisOf(feature.axis);
	return axis ? { kind: 'surface_revolution', id: feature.id, support: null, plane, curves, axis, ...angles } : lostAxis;
}

/** Whether a step reads the bodies made before it. */
export function surfaceUsesBodies(step: SurfaceStep): boolean {
	const onEdge = (items: readonly { kind: string }[]) => items.some(item => item.kind === 'edge');
	const onBody = (axis: RevolveAxis | undefined) => axis !== undefined && axis.kind !== 'line';
	switch (step.kind) {
		case 'patch': return onEdge(step.boundary);
		case 'ruled': return onEdge(step.edges) || onBody(step.axis);
		case 'surface_loft': return step.profiles.some(profile => onEdge(profile.curves));
		case 'surface_sweep': return step.support !== null || onEdge(step.path);
		case 'surface_revolution': return step.support !== null || onBody(step.axis);
		default: return step.support !== null;
	}
}

/** How close, in mm, the ends of two curves that join are. */
const joinDistance = 1e-3;
const near = (a: readonly number[], b: readonly number[]) => Math.hypot(...a.map((value, i) => value - b[i])) <= joinDistance;

/** Whether two curves meet at an end. */
export const joins = (a: readonly Point3[], b: readonly Point3[]): boolean => a.some(end => b.some(other => near(end, other)));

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
