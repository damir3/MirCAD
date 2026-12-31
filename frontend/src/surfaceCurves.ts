import type { SplineGeometry } from './construction';
import { resolveSweepPath, splineStep } from './modelInputs';
import { sketchCurves, sketchPoint, type BendStep, type FaceProjection, type PatchCurveStep, type Point3, type CurveStep, type RevolveAxis, type SketchPlane, type SpatialCurveStep, type SurfaceCurveStep, type SurfaceStep } from './modelProtocol';
import { originAxisLine, pathSplines, revolutionAngles, sketchAxis, type AxisRef, type BendFeature, type CurveFeature, type SurfaceFeature, type SweepPathRef } from './project';
import type { Coordinates, NamedCurve, Segment, SketchState } from './sketchProtocol';

/** A solved sketch and its place in the model. */
export interface PlacedSketch {
	state: SketchState;
	frame: SketchPlane;
	projection?: FaceProjection;
}

export const lostPathSpline = 'A spline of the path is unavailable. Check its points and tangents, or choose the path again.';

/** The path of a surface Sweep: its curves, and those that run on smoothly from them in the same sketches. */
export function surfaceSweepPath(path: readonly SweepPathRef[], chainSelection: boolean, sketch: (id: number) => PlacedSketch | undefined,
	spline: (id: number) => SplineGeometry | undefined) {
	const ids = new Set(path.flatMap(item => item.kind === 'sketch' ? [item.sketch] : []));
	return resolveSweepPath([...ids].map(id => ({ id })), path, chainSelection, () => true, ({ id }) => {
		const placed = sketch(id);
		return placed && { state: placed.state, plane: placed.frame, projection: placed.projection };
	}, spline);
}

/** The kernel's step for a surface made from curves, or why there is none. `spline` gives those of the construction, for a path or a curve of a surface. */
export function surfaceStep(feature: SurfaceFeature, sketch: (id: number) => PlacedSketch | undefined, spline?: (id: number) => SplineGeometry | undefined): SurfaceStep | string;
/** As for a surface. A sheet needs its thickness and radius: its own, or already those of the rule. */
export function surfaceStep(feature: CurveFeature, sketch: (id: number) => PlacedSketch | undefined, spline?: (id: number) => SplineGeometry | undefined): CurveStep | string;
export function surfaceStep(feature: CurveFeature, sketch: (id: number) => PlacedSketch | undefined, spline: (id: number) => SplineGeometry | undefined = () => undefined): CurveStep | string {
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
	const curve = (item: SweepPathRef): SurfaceCurveStep | undefined => {
		if (item.kind === 'construction') {
			const found = spline(item.id);
			return found && { ...splineStep(found), name: `spline:${item.id}` };
		}
		if (item.kind === 'edge') return { kind: 'edge', body: item.body, edge: item.edge };
		const found = segments(item.sketch, item.curve);
		return found && { kind: 'sketch', name: `${item.sketch}:${item.curve}`, support: null, plane: found.placed.frame, segments: found.segments };
	};
	const all = (items: readonly SweepPathRef[]) => {
		const steps = items.flatMap(item => curve(item) ?? []);
		return steps.length === items.length ? steps : undefined;
	};
	if (feature.kind === 'patch' || feature.kind === 'ruled' || feature.kind === 'surface_loft') {
		const what = feature.kind === 'patch' ? 'patch' : feature.kind === 'ruled' ? 'ruled surface' : 'loft';
		const lost = `A curve of the ${what} is missing. Choose the curves again.`;
		if (feature.kind === 'surface_loft') {
			const profiles = feature.profiles.map(all);
			const rails = all(feature.rails ?? []);
			if (!rails) return 'A loft rail is unavailable. Choose the rails again.';
			if (profiles.length < 2) return 'Choose at least two profiles.';
			return profiles.every(curves => curves !== undefined)
				? { kind: 'surface_loft', id: feature.id, profiles: profiles.map(curves => ({ curves })), ...(rails.length ? { rails } : {}) } : lost;
		}
		if (feature.kind === 'patch') {
			const curves = all(feature.boundary);
			if (!curves) return lost;
			const boundary = curves.map((step, i): PatchCurveStep => {
				const { continuity, weight } = feature.boundary[i];
				return { ...step, ...(continuity ? { continuity } : {}), ...(weight === undefined ? {} : { weight }) };
			});
			return boundary.length ? { kind: 'patch', id: feature.id, boundary } : 'Choose curves, edges or splines that make a closed loop.';
		}
		const { id, mode, distance, angle, alternate } = feature;
		const edges = all(feature.edges);
		if (!edges) return lost;
		if (!edges.length) return 'Choose edges, sketch curves or splines.';
		if (mode !== 'direction') return { kind: 'ruled', id, edges, mode, distance, angle, ...(alternate ? { alternate } : {}) };
		if (!feature.axis) return 'Choose an axis for the direction.';
		const axis = axisOf(feature.axis);
		return axis ? { kind: 'ruled', id, edges, mode, distance, angle, axis } : lostAxis;
	}
	const curves: NamedCurve[] = [];
	const act = feature.kind === 'contour_flange' ? 'bend a sheet along' : feature.kind === 'surface_extrusion' ? 'extrude' : feature.kind === 'surface_revolution' ? 'revolve' : 'sweep';
	/** The edges and splines that are the profile of a Revolve or a Sweep in place of sketch curves. */
	let spatial: SpatialCurveStep[] | undefined;
	let plane: SketchPlane | undefined;
	if ((feature.kind === 'surface_revolution' || feature.kind === 'surface_sweep') && feature.profile) {
		spatial = all(feature.profile)?.filter(step => step.kind !== 'sketch');
		if (!spatial) return `A curve to ${act} is missing. Choose the curves again.`;
	} else {
		const { sketch: id } = feature;
		plane = id === null ? undefined : sketch(id)?.frame;
		for (const curve of feature.curves) {
			const found = id === null ? undefined : segments(id, curve);
			if (!found) return `A curve to ${act} is missing. Choose the curves again.`;
			curves.push({ id: curve, segments: found.segments });
		}
		if (!plane || !curves.length) return `Choose sketch curves to ${act}.`;
	}
	// Edges and splines lie in no sketch plane.
	const profile = spatial ? { curves, profile: spatial } : { plane: plane!, curves };
	if (feature.kind === 'contour_flange') {
		const { kind, id, thickness, radius, length, symmetric, flipSide, reverse } = feature;
		if (thickness === null || radius === null) return 'The sheet metal rule has no value for this operation.';
		return { kind, id, support: null, plane: plane!, curves, thickness, radius, length, symmetric, flipSide, reverse };
	}
	if (feature.kind === 'surface_extrusion') {
		const { kind, id, depth, direction, depth2, offset, reverse } = feature;
		return { kind, id, support: null, plane: plane!, curves, depth, direction, depth2, offset, reverse };
	}
	if (feature.kind === 'surface_sweep') {
		const { kind, id, chainSelection, orientation, twist, endScale } = feature;
		const { curves: found, splines, pathSteps } = surfaceSweepPath(feature.path, chainSelection, sketch, spline);
		const lost = feature.path.some(item => item.kind === 'sketch'
			&& !found.some(curve => curve.sketchId === item.sketch && curve.curveId === item.curve));
		if (lost) return 'A curve of the path is missing. Choose the path again.';
		if (pathSplines(feature.path).some(item => !splines.some(({ id }) => id === item.id))) return lostPathSpline;
		if (!pathSteps.length) return 'Choose a path to sweep along.';
		return { kind, id, support: null, ...profile, path: pathSteps, chainSelection, orientation, twist, endScale };
	}
	const angles = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2);
	if (!angles) return 'Choose valid angles.';
	// With edges and splines there is no sketch plane for a face to cross: the axis is the face's own.
	const axis = axisOf(spatial && feature.axis.kind === 'face' ? { kind: 'face', face: feature.axis.face } : feature.axis);
	return axis ? { kind: 'surface_revolution', id: feature.id, support: null, ...profile, axis, ...angles } : lostAxis;
}

/** The kernel's step for a bend, whose radius and K factor are its own or already those of the rule, or why there is none. */
export function bendStep(feature: Omit<BendFeature, 'body'> & { body: number | null }, sketch: (id: number) => PlacedSketch | undefined): BendStep | string {
	const { kind, id, body, curve, angle, radius, line, otherSide, flip, kFactor } = feature;
	const placed = sketch(feature.sketch);
	const found = placed && sketchCurves(placed.state.drawing, placed.projection).get(curve);
	if (!found) return 'The bend line is missing. Choose the line again.';
	if (radius === null || kFactor === null) return 'The sheet metal rule has no value for this operation.';
	return {
		kind, id, body, support: null, plane: placed.frame, curves: [{ id: curve, segments: found.segments }], angle, radius, kFactor, line, otherSide, flip,
	};
}

/** Whether a step reads the bodies made before it. */
export function surfaceUsesBodies(step: CurveStep): boolean {
	const onEdge = (items: readonly { kind: string }[]) => items.some(item => item.kind === 'edge');
	const onBody = (axis: RevolveAxis | undefined) => axis !== undefined && axis.kind !== 'line';
	switch (step.kind) {
		case 'patch': return onEdge(step.boundary);
		case 'ruled': return onEdge(step.edges) || onBody(step.axis);
		case 'surface_loft': return step.profiles.some(profile => onEdge(profile.curves)) || onEdge(step.rails ?? []);
		case 'surface_sweep': return step.support !== null || onEdge(step.path) || onEdge(step.profile ?? []);
		case 'surface_revolution': return step.support !== null || onBody(step.axis) || onEdge(step.profile ?? []);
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

/**
 * Where curves in space come to in a half plane on `axis` when turned into it, for the angle handle of
 * a Revolve. The plane runs out to the point farthest from the axis, and the segments frame all of
 * them there: the handle takes the middle of an outline, which an open curve has none of. Nothing when
 * all of them lie on the axis.
 */
export function meridian(curves: readonly (readonly Point3[])[], axis: readonly [Point3, Point3]): { plane: SketchPlane; segments: Segment[] } | undefined {
	const [origin, end] = axis;
	const dot = (a: Point3, b: Point3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	const length = Math.hypot(end[0] - origin[0], end[1] - origin[1], end[2] - origin[2]);
	if (!length) return undefined;
	const along: Point3 = [(end[0] - origin[0]) / length, (end[1] - origin[1]) / length, (end[2] - origin[2]) / length];
	let out: Point3 | undefined;
	let near = Infinity, far = joinDistance, low = Infinity, high = -Infinity;
	for (const point of curves.flat()) {
		const off: Point3 = [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
		const height = dot(off, along);
		const radial: Point3 = [off[0] - along[0] * height, off[1] - along[1] * height, off[2] - along[2] * height];
		const radius = Math.hypot(...radial);
		near = Math.min(near, radius);
		low = Math.min(low, height);
		high = Math.max(high, height);
		if (radius > far) {
			far = radius;
			out = [radial[0] / radius, radial[1] / radius, radial[2] / radius];
		}
	}
	if (!out) return undefined;
	const corners: Coordinates[] = [[near, low], [far, low], [far, high], [near, high]];
	const segments = corners.map((a, i): Segment => ({ type: 'line', a, b: corners[(i + 1) % 4] }));
	return { plane: { origin, x_dir: out, y_dir: along }, segments };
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

/**
 * The side of a chain of curves, as its first curve runs, on which a sheet has the curves for its
 * outer side: true for the right one. The sheet lies where the chain turns to, or on the left of one
 * that turns as much each way.
 */
export function outwardFlip(curves: readonly NamedCurve[]): boolean {
	interface Link { from: Coordinates; to: Coordinates; start: number; end: number; turn: number }
	const links = curves.map(({ segments }): Link | undefined => {
		let link: Link | undefined;
		for (const segment of segments) {
			const next = segmentLink(segment);
			if (!next) return undefined;
			link = link ? { from: link.from, to: next.to, start: link.start, end: next.end, turn: link.turn + angleBetween(link.end, next.start) + next.turn } : next;
		}
		return link;
	});
	const [first, ...rest] = links;
	if (!first || rest.some(link => !link)) return false;
	const left = rest as Link[];
	const reversed = (link: Link): Link => ({ from: link.to, to: link.from, start: link.end + Math.PI, end: link.start + Math.PI, turn: -link.turn });
	let { turn } = first;
	for (const forward of [true, false]) {
		// Backwards the chain is walked from the start of its first curve, where turns count the other way.
		let at = forward ? first : reversed(first);
		for (;;) {
			const index = left.findIndex(link => near(link.from, at.to) || near(link.to, at.to));
			if (index < 0) break;
			const [found] = left.splice(index, 1);
			const next = near(found.from, at.to) ? found : reversed(found);
			turn += (angleBetween(at.end, next.start) + next.turn) * (forward ? 1 : -1);
			at = next;
		}
	}
	return turn < -1e-6;
}

/** The turn from one direction to another, in radians: to the left when positive. */
const angleBetween = (from: number, to: number): number => Math.atan2(Math.sin(to - from), Math.cos(to - from));

/** The ends of a line or an arc, the directions it has there, and how far it turns. */
function segmentLink(segment: Segment) {
	if (segment.type === 'line') {
		const { a, b } = segment;
		const way = Math.atan2(b[1] - a[1], b[0] - a[0]);
		return { from: a, to: b, start: way, end: way, turn: 0 };
	}
	if (segment.type !== 'arc') return undefined;
	const { center, radius, start, sweep } = segment;
	const point = (angle: number): Coordinates => [center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle)];
	const way = (angle: number) => angle + Math.sign(sweep) * Math.PI / 2;
	return { from: point(start), to: point(start + sweep), start: way(start), end: way(start + sweep), turn: sweep };
}
