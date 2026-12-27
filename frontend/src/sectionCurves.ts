import { meshDirection, meshPoint, type MeshPlacement } from './meshReference';
import type { MeshFrame, SectionCurve, SectionLoop, SectionSegment } from './meshSection';
import type { Point3, SketchPlane } from './modelProtocol';
import type { Coordinates } from './sketchProtocol';

/** Where a mesh was cut: which mesh, and the plane of the sketch in its coordinates. */
export interface SectionStamp extends MeshFrame {
	mesh: string;
}

/**
 * A curve that a sketch took from a section of a mesh, in the coordinates of the sketch. It stays as
 * it was cut: a new cut numbers its curves anew, and dimensions would jump to other ones.
 */
export interface MeshCurveSource {
	kind: 'meshCurve';
	reference: number;
	segments: SectionCurve;
	stamp: SectionStamp;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const areNumbers = (value: unknown, count: number): boolean => Array.isArray(value) && value.length === count && value.every(Number.isFinite);

function isSegment(value: unknown): value is SectionSegment {
	if (!isRecord(value)) return false;
	switch (value.type) {
		case 'line': return areNumbers(value.a, 2) && areNumbers(value.b, 2);
		case 'arc': return areNumbers(value.center, 2) && [value.radius, value.start, value.sweep].every(Number.isFinite) && (value.radius as number) > 0;
		case 'cubic': return [value.p0, value.p1, value.p2, value.p3].every(point => areNumbers(point, 2));
		default: return false;
	}
}

export function isMeshCurveSource(value: Record<string, unknown>): boolean {
	const { reference, segments, stamp } = value;
	return Number.isSafeInteger(reference) && (reference as number) > 0 && Array.isArray(segments) && segments.length > 0 && segments.every(isSegment)
		&& isRecord(stamp) && typeof stamp.mesh === 'string' && [stamp.origin, stamp.x, stamp.y].every(point => areNumbers(point, 3));
}

/** The plane of a sketch as a mesh that stands somewhere has it. */
export function sectionFrame({ origin, x_dir, y_dir }: SketchPlane, placement: MeshPlacement): MeshFrame {
	const axis = (direction: readonly [number, number, number]) =>
		meshDirection([...direction], placement).map(value => value / placement.scale) as unknown as Point3;
	return { origin: meshPoint([...origin], placement), x: axis(x_dir), y: axis(y_dir) };
}

const length = (vector: Point3) => Math.hypot(...vector);

/** Whether a curve was cut from the mesh where the sketch is now, to less than a micron. */
export function isCurrent({ stamp }: MeshCurveSource, mesh: string, frame: MeshFrame): boolean {
	const away = (a: Point3, b: Point3) => length([a[0] - b[0], a[1] - b[1], a[2] - b[2]]);
	const unit = length(frame.x);
	return stamp.mesh === mesh && away(stamp.origin, frame.origin) < unit * 1e-3
		&& away(stamp.x, frame.x) < unit * 1e-7 && away(stamp.y, frame.y) < unit * 1e-7;
}

function at(segment: SectionSegment, t: number): Coordinates {
	if (segment.type === 'line') return [0, 1].map(axis => segment.a[axis] + (segment.b[axis] - segment.a[axis]) * t) as Coordinates;
	if (segment.type === 'arc') {
		const angle = segment.start + segment.sweep * t;
		return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)];
	}
	const s = 1 - t;
	return [0, 1].map(axis => s ** 3 * segment.p0[axis] + 3 * s * s * t * segment.p1[axis] + 3 * s * t * t * segment.p2[axis] + t ** 3 * segment.p3[axis]) as Coordinates;
}

/** Points along a curve to draw it by. */
export function sectionPoints(curve: SectionCurve): Coordinates[] {
	return curve.flatMap((segment, index) => {
		const steps = segment.type === 'line' ? 1 : segment.type === 'arc' ? Math.max(2, Math.ceil(Math.abs(segment.sweep) / (Math.PI / 32))) : 8;
		return Array.from({ length: steps + (index ? 0 : 1) }, (_, step) => at(segment, (step + (index ? 1 : 0)) / steps));
	});
}

const isWhole = (curve: SectionCurve) => curve[0].type === 'arc' && Math.abs(curve[0].sweep) > 2 * Math.PI - 1e-6;
const shapeOf = (curve: SectionCurve) => isWhole(curve) ? 'circle' : curve[0].type;

/** Places to compare two curves by: the ends and the middle, or four sides of a circle. */
function marks(curve: SectionCurve): Coordinates[] {
	const [first] = curve;
	if (first.type === 'arc' && isWhole(curve)) {
		const [x, y] = first.center;
		return [[x + first.radius, y], [x, y + first.radius], [x - first.radius, y], [x, y - first.radius]];
	}
	const last = curve[curve.length - 1], middle = (curve.length - 1) / 2;
	return [at(first, 0), at(curve[Math.floor(middle)], curve.length % 2 ? 0.5 : 1), at(last, 1)];
}

const dot = (a: Point3, b: Point3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Take a place of one section to where the same place of the mesh is in another. */
function carried([u, v]: Coordinates, from: MeshFrame, to: MeshFrame): Coordinates {
	const offset = [0, 1, 2].map(axis => from.origin[axis] + from.x[axis] * u + from.y[axis] * v - to.origin[axis]) as unknown as Point3;
	return [dot(offset, to.x) / dot(to.x, to.x), dot(offset, to.y) / dot(to.y, to.y)];
}

/**
 * Find curves of an older section in a new one: of the same kind and near to where the mesh has them now.
 * What has no counterpart is left out.
 */
export function matchSection(sources: readonly { id: string; source: MeshCurveSource }[], loops: readonly SectionLoop[], frame: MeshFrame): Map<string, SectionCurve> {
	const candidates = loops.flatMap(({ curves }) => curves).map(curve => ({ curve, shape: shapeOf(curve), marks: marks(curve) }));
	const pairs = sources.flatMap(({ id, source }) => {
		const shape = shapeOf(source.segments);
		const old = marks(source.segments).map(point => carried(point, source.stamp, frame));
		const size = Math.max(...old.map(a => Math.max(...old.map(b => Math.hypot(a[0] - b[0], a[1] - b[1])))));
		return candidates.flatMap(candidate => {
			if (candidate.shape !== shape) return [];
			const apart = (points: readonly Coordinates[]) => Math.max(...points.map((point, index) => Math.hypot(point[0] - old[index][0], point[1] - old[index][1])));
			// A curve may be cut from its other end.
			const distance = Math.min(apart(candidate.marks), shape === 'circle' ? Infinity : apart([...candidate.marks].reverse()));
			return distance <= Math.max(0.5, size / 4) ? [{ id, candidate, distance }] : [];
		});
	}).sort((a, b) => a.distance - b.distance);
	const found = new Map<string, SectionCurve>();
	const taken = new Set<object>();
	for (const { id, candidate } of pairs) {
		if (found.has(id) || taken.has(candidate)) continue;
		found.set(id, candidate.curve);
		taken.add(candidate);
	}
	return found;
}
