import { Vector3 } from 'three';
import { poseAngles } from '../assembly';
import { planeNormal } from '../construction';
import { referenceAccuracy } from '../meshRecognition';
import { placedBounds, referenceMatrix, type MeshReference } from '../meshReference';
import type { SectionCurve, SectionLoop } from '../meshSection';
import type { MeshSurface, MeshSurfaces } from '../meshSurfaces';
import type { Point3, SketchPlane } from '../modelProtocol';
import { sectionFrame } from '../sectionCurves';
import type { MeshReader } from './meshReader';
import { AgentError, type ReferenceQuery, type Triple } from './protocol';
import { planeReport } from './planeReport';

type Fields = Record<string, unknown>;
type SurfaceQuery = Extract<ReferenceQuery, { kind: 'surfaces' }>;

/** Directions of an exact mesh are this near when they are the same, and those of a scan, as the sine of the angle. */
const sameDirection = { exact: 5e-3, scan: 0.05 };
const round = (value: number) => Math.round(value * 1e4) / 1e4 || 0;
const list = (values: readonly number[]) => values.map(round);
const box = (min: Point3, max: Point3) => ({ min: list(min), max: list(max), size: list(max.map((value, axis) => value - min[axis])) });

/** A mesh that the part is drawn after, as it stands. */
export async function referenceReport(item: MeshReference, reader: MeshReader): Promise<{ id: number } & Fields> {
	const { triangles, openEdges, noise } = await reader.info(item);
	const { min, max } = placedBounds(reader.data(item.mesh), item);
	return {
		id: item.id, name: item.name, triangles, bounds: box(min, max), position: list(item.pose.position), rotation: list(poseAngles({ position: [...item.pose.position], rotation: [...item.pose.rotation] })), scale: item.scale,
		...(noise ? { scan: true, noise: round(noise * item.scale) } : {}), tolerance: referenceAccuracy(item, noise).tolerance,
		...(openEdges ? { openEdges } : {}), ...(item.opacity === undefined ? {} : { opacity: item.opacity }),
	};
}

function distanceToBox(point: Vector3, { min, max }: MeshSurface): number {
	return point.distanceTo(point.clone().clamp(new Vector3(...min), new Vector3(...max)));
}

/** How far a point is from a surface, about: from the surface itself where it goes on, and from the box around it. */
function distanceTo(point: Vector3, surface: MeshSurface): number {
	const { shape } = surface, origin = new Vector3(...shape.origin), offset = point.clone().sub(origin);
	let own = 0;
	if (shape.kind === 'plane') own = Math.abs(offset.dot(new Vector3(...shape.direction)));
	else if (shape.kind === 'sphere') own = Math.abs(offset.length() - shape.radius);
	else {
		const axis = new Vector3(...shape.direction), along = offset.dot(axis), out = offset.addScaledVector(axis, -along).length();
		own = shape.kind === 'cylinder' ? Math.abs(out - shape.radius) : Math.abs(out * Math.cos(shape.angle) - along * Math.sin(shape.angle));
	}
	return Math.max(own, distanceToBox(point, surface));
}

function surfaceReport(item: MeshReference, surface: MeshSurface): Fields {
	const { shape, ends, radii, side, turn, area, min, max, triangle } = surface;
	const axis = ends ? { axis: { from: list(ends[0]), to: list(ends[1]), direction: list((shape as { direction: Point3 }).direction) }, length: round(new Vector3(...ends[0]).distanceTo(new Vector3(...ends[1]))) } : {};
	return {
		ref: { reference: item.id, surface: triangle }, type: shape.kind,
		...(shape.kind === 'plane' ? { normal: list(shape.direction), center: list(shape.origin) } : {}),
		...(shape.kind === 'cylinder' ? { radius: round(shape.radius), diameter: round(shape.radius * 2) } : {}),
		...(shape.kind === 'cone' && radii ? { radiusFrom: round(radii[0]), radiusTo: round(radii[1]), halfAngle: round(shape.angle * 180 / Math.PI) } : {}),
		...(shape.kind === 'sphere' ? { center: list(shape.origin), radius: round(shape.radius) } : {}),
		...axis, ...(side ? { side } : {}), ...(turn === undefined ? {} : { turn }), area: round(area), bounds: box(min, max),
	};
}

export function surfacesReport(item: MeshReference, { surfaces, area, complete }: MeshSurfaces, query: SurfaceQuery, { tolerance, noise }: { tolerance: number; noise: number }): Fields {
	const { type, normal, parallelTo, radius, side, near, limit } = query;
	const unit = (value: Triple, name: string) => {
		const result = new Vector3(...value);
		if (!result.lengthSq()) throw new AgentError('invalid_request', `${name} has no direction.`);
		return result.normalize();
	};
	const way = normal && unit(normal, 'normal'), along = parallelTo && unit(parallelTo, 'parallelTo');
	const close = noise ? sameDirection.scan : sameDirection.exact;
	const fits = ({ shape, side: own }: MeshSurface) => {
		if (type && shape.kind !== type || side && own !== side) return false;
		const direction = 'direction' in shape ? new Vector3(...shape.direction) : undefined;
		if (way && !(shape.kind === 'plane' && direction!.dot(way) > 0 && direction!.clone().cross(way).length() < close)) return false;
		if (along && !(shape.kind !== 'plane' && direction && direction.cross(along).length() < close)) return false;
		return !radius || 'radius' in shape && shape.radius >= radius.min - tolerance && shape.radius <= radius.max + tolerance;
	};
	const found = surfaces.filter(fits);
	const at = near && new Vector3(...near);
	const shown = at ? found.map(surface => ({ surface, distance: distanceTo(at, surface) })).sort((a, b) => a.distance - b.distance) : found.map(surface => ({ surface, distance: undefined }));
	return {
		total: found.length,
		surfaces: shown.slice(0, limit).map(({ surface, distance }) => ({ ...surfaceReport(item, surface), ...(distance === undefined ? {} : { distance: round(distance) }) })),
		meshArea: round(area), tolerance,
		...(complete ? {} : { note: 'The mesh is made of very many small surfaces, as free forms are, and not all were looked at. Read it by sections.' }),
	};
}

const isWhole = (curve: SectionCurve) => curve[0].type === 'arc' && Math.abs(curve[0].sweep) > 2 * Math.PI - 1e-6;

/** A curve of a section, with the fields that draw it again. */
export function curveReport(curve: SectionCurve): Fields {
	const [first] = curve;
	if (first.type === 'line') return { type: 'line', from: list(first.a), to: list(first.b), length: round(Math.hypot(first.b[0] - first.a[0], first.b[1] - first.a[1])) };
	if (first.type === 'arc') {
		const { center, radius, start, sweep } = first;
		if (isWhole(curve)) return { type: 'circle', center: list(center), radius: round(radius), diameter: round(radius * 2) };
		const at = (angle: number) => list([center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle)]);
		return { type: 'arc', center: list(center), radius: round(radius), from: at(start), to: at(start + sweep), ...(sweep < 0 ? { clockwise: true } : {}), turn: round(Math.abs(sweep) * 180 / Math.PI) };
	}
	const spans = curve.flatMap(segment => segment.type === 'cubic' ? [segment] : []);
	return { type: 'spline', points: [spans[0].p0, ...spans.map(({ p3 }) => p3)].map(list) };
}

/** What an outline and its curves are called, here and in a sketch. */
export const loopName = (loop: number) => String(loop + 1);
export const curveName = (loop: number, curve: number) => `${loop + 1}.${curve + 1}`;

const mostCurves = 400;

function outlinesReport(loops: readonly SectionLoop[]): Fields {
	let left = mostCurves;
	const outlines = loops.flatMap(({ closed, curves }, loop) => {
		if (left <= 0) return [];
		const shown = curves.slice(0, left);
		left -= shown.length;
		return [{ outline: loopName(loop), ...(closed ? { closed } : { closed, note: 'The mesh has a hole here.' }), curves: shown.map((curve, index) => ({ curve: curveName(loop, index), ...curveReport(curve) })) }];
	});
	const total = loops.reduce((sum, { curves }) => sum + curves.length, 0);
	return { outlines, ...(total > mostCurves ? { curvesLeftOut: total - mostCurves } : {}) };
}

/** What a plane cuts out of a mesh, in the coordinates that a sketch on this plane has. */
export async function sectionReport(item: MeshReference, plane: SketchPlane, reader: MeshReader): Promise<Fields> {
	const loops = await reader.section(item, sectionFrame(plane, item));
	if (loops.length) return { plane: planeReport(plane), ...outlinesReport(loops) };
	const { positions } = reader.data(item.mesh), normal = planeNormal(plane), origin = new Vector3(...plane.origin), matrix = referenceMatrix(item), point = new Vector3();
	let low = Infinity, high = -Infinity;
	for (let at = 0; at < positions.length; at += 3) {
		const away = point.fromArray(positions, at).applyMatrix4(matrix).sub(origin).dot(normal);
		low = Math.min(low, away);
		high = Math.max(high, away);
	}
	return { plane: planeReport(plane), outlines: [], note: `The plane does not cut the mesh, which is from ${round(low)} to ${round(high)} mm along its normal.` };
}
