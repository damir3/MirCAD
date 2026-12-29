import { profileToWorldGeometry } from '../extrudeGizmo';
import type { SketchPlane } from '../modelProtocol';
import type { Coordinates, Region, SketchState } from '../sketchProtocol';
import { sketchReferences } from '../sketchReferences';
import { curveReport } from './referenceQuery';

type Fields = Record<string, unknown>;
type Primitive = { id: string } & Fields;

const flat: SketchPlane = { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] };
const round = (value: number) => Math.round(value * 1e4) / 1e4 || 0;
const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object';

/** The triangles of a region, on the sketch's plane. */
function triangles(region: Region): [Coordinates, Coordinates, Coordinates][] {
	const geometry = profileToWorldGeometry(flat, region.profile);
	if (!geometry) return [];
	const position = geometry.getAttribute('position');
	const index = geometry.getIndex();
	const corner = (at: number): Coordinates => {
		const vertex = index?.getX(at) ?? at;
		return [position.getX(vertex), position.getY(vertex)];
	};
	const result: [Coordinates, Coordinates, Coordinates][] = [];
	for (let at = 0; at + 2 < (index?.count ?? position.count); at += 3) result.push([corner(at), corner(at + 1), corner(at + 2)]);
	geometry.dispose();
	return result;
}

const cross = (a: Coordinates, b: Coordinates, c: Coordinates) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** A point well inside a region, which its centroid need not be. */
export function pointInside(region: Region): Coordinates | undefined {
	let largest = 0;
	let found: Coordinates | undefined;
	for (const [a, b, c] of triangles(region)) {
		const size = Math.abs(cross(a, b, c));
		if (size <= largest) continue;
		largest = size;
		found = [round((a[0] + b[0] + c[0]) / 3), round((a[1] + b[1] + c[1]) / 3)];
	}
	return found;
}

/** The region a point is in, by its place in the sketch. */
export function regionAt({ regions }: Pick<SketchState, 'regions'>, point: Coordinates): number | undefined {
	const index = regions.findIndex(region => triangles(region).some(([a, b, c]) => {
		const turns = [cross(a, b, point), cross(b, c, point), cross(c, a, point)];
		return turns.every(turn => turn >= -1e-9) || turns.every(turn => turn <= 1e-9);
	}));
	return index < 0 ? undefined : index;
}

/** The closed areas of a sketch, as a profile takes them. */
export function regionsReport({ regions }: Pick<SketchState, 'regions'>, limit = 40) {
	return regions.slice(0, limit).map((region, index) => ({ region: index + 1, approxArea: round(region.area), at: pointInside(region), ...(region.text ? { text: true } : {}) }));
}

function primitives(snapshot: unknown, list: string): Primitive[] {
	const entries = isFields(snapshot) ? snapshot[list] : undefined;
	return Array.isArray(entries) ? entries.filter((entry): entry is Primitive => isFields(entry) && typeof entry.id === 'string') : [];
}

/** The ID of a point of the sketch: its own, or the `start`, `end` or `center` of a curve, as in `Line-1.end`. */
export function sketchPointId(snapshot: unknown, ref: string): string | undefined {
	if (primitives(snapshot, 'points').some(({ id }) => id === ref)) return ref;
	const dot = ref.lastIndexOf('.');
	const owner = ref.slice(0, dot), end = ref.slice(dot + 1);
	const curve = ['lines', 'circles', 'arcs', 'ellipses', 'ellipticalArcs', 'splines'].flatMap(list => primitives(snapshot, list)).find(({ id }) => id === owner);
	const points = Array.isArray(curve?.pointIds) ? curve.pointIds as unknown[] : [];
	const found = end === 'start' ? curve?.p1Id ?? curve?.startPointId ?? points[0]
		: end === 'end' ? curve?.p2Id ?? curve?.endPointId ?? points.at(-1)
			: end === 'center' ? curve?.centerId : undefined;
	return typeof found === 'string' ? found : undefined;
}

/** Where a point of the sketch is. */
export function sketchPointPlace(snapshot: unknown, id: string): Coordinates | undefined {
	const point = primitives(snapshot, 'points').find(entry => entry.id === id);
	return point && [Number(point.x), Number(point.y)];
}

const drawn = (type: unknown) => type !== 'spline_handle';
/** What holds a curve together is part of the curve. */
const ownConstraints = new Set(['arc_endpoints', 'ellipse_axis', 'elliptical_arc_endpoints', 'drag_point']);

/** The curves, dimensions and constraints of a sketch, by the IDs that `edit_sketch` takes. */
export function sketchView(snapshot: unknown): Fields {
	const points = new Map(primitives(snapshot, 'points').map(({ id, x, y, fixed }) => [id, { at: [round(Number(x)), round(Number(y))], fixed: fixed === true }]));
	const lines = primitives(snapshot, 'lines');
	const handles = new Set(lines.filter(({ lineType }) => !drawn(lineType)).flatMap(({ id, p1Id, p2Id }) => [id, p1Id as string, p2Id as string]));
	const point = (id: unknown) => ({ id, at: points.get(id as string)?.at ?? [0, 0] });
	const construction = ({ lineType, isConstruction }: Fields) => lineType === 'construction' || isConstruction === true ? { construction: true } : {};
	const curves = [
		...lines.filter(({ lineType }) => drawn(lineType)).map(line => ({ id: line.id, type: 'line', start: point(line.p1Id), end: point(line.p2Id), ...construction(line) })),
		...primitives(snapshot, 'circles').map(circle => ({ id: circle.id, type: 'circle', center: point(circle.centerId), radius: round(Number(circle.radius)), ...construction(circle) })),
		...primitives(snapshot, 'arcs').map(arc => ({
			id: arc.id, type: 'arc', center: point(arc.centerId), start: point(arc.startPointId), end: point(arc.endPointId), radius: round(Number(arc.radius)),
			...(arc.clockwise ? { clockwise: true } : {}), ...construction(arc),
		})),
		...primitives(snapshot, 'ellipses').map(ellipse => ({ id: ellipse.id, type: 'ellipse', center: point(ellipse.centerId), axes: [point(ellipse.majorAxisPointId), point(ellipse.minorAxisPointId)], ...construction(ellipse) })),
		...primitives(snapshot, 'ellipticalArcs').map(arc => ({ id: arc.id, type: 'elliptical_arc', center: point(arc.centerId), start: point(arc.startPointId), end: point(arc.endPointId), ...construction(arc) })),
		...primitives(snapshot, 'splines').map(spline => ({ id: spline.id, type: 'spline', points: (Array.isArray(spline.pointIds) ? spline.pointIds : []).map(point), ...(spline.isClosed ? { closed: true } : {}), ...construction(spline) })),
	];
	const used = new Set(curves.flatMap(curve => Object.values(curve).flat().flatMap(value => isFields(value) && typeof value.id === 'string' ? [value.id] : [])));
	const all = primitives(snapshot, 'constraints').filter(({ type, entityIds }) => !ownConstraints.has(String(type))
		&& !(Array.isArray(entityIds) && entityIds.some(id => handles.has(id as string))));
	/** Fixed ones, that the sketch took from a mesh. */
	const cut = sketchReferences({ snapshot }).flatMap(({ id, source, construction: guide }) => source.kind === 'meshCurve'
		? [{ id: `projection:${id}:0`, reference: source.reference, ...curveReport(source.segments), ...(guide ? { construction: true } : {}) }] : []);
	const of = ({ entityIds }: Fields) => Array.isArray(entityIds) ? entityIds : [];
	return {
		curves,
		points: [...points].filter(([id]) => !used.has(id) && !handles.has(id)).map(([id, { at }]) => ({ id, at })),
		dimensions: all.filter(({ isDimensional }) => isDimensional === true).map(entry => {
			const diameter = entry.displayMode === 'diameter';
			return {
				id: entry.id, type: diameter ? 'diameter' : entry.type === 'distance' && entry.orientation !== 'aligned' ? `${String(entry.orientation)}_distance` : entry.type,
				of: of(entry), value: round(Number(entry.value) * (diameter ? 2 : 1)),
				...(entry.expression ? { expression: entry.expression } : {}), ...(entry.isReference ? { measuresOnly: true } : {}),
			};
		}),
		constraints: all.filter(({ isDimensional }) => isDimensional !== true).map(entry => ({ id: entry.id, type: entry.type, of: of(entry) })),
		...(cut.length ? { meshCurves: cut } : {}),
		...(primitives(snapshot, 'texts').length ? { texts: primitives(snapshot, 'texts').map(({ id, text }) => ({ id, text })) } : {}),
	};
}
