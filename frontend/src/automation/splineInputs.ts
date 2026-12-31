import { faceIndex } from '../modelInputs';
import { Vector3 } from 'three';
import { constructionModes, constructionReferences, type ConstructionDefinition, type ConstructionInput, type OwnPoint, type SplinePoint } from '../construction';
import type { Point3 } from '../modelProtocol';
import { heldReach } from '../splineCurve';
import { SplineEdit, type BoundTangent } from '../splineDraft';
import type { ConstructionMaker, MadeConstruction } from './constructionInputs';
import { pointForms } from './places';
import { entryOf, joinEntries, someExpressions, splitEntries, type Entry } from '../valueExpressions';
import { isFields, onlyFields, readDirection, type Fields, type References } from './references';

const { count: mostPoints } = constructionModes.fitSpline;
const aligns = ['normal', 'tangent'] as const;

/** A tangent as an agent gives it, with what it is bound to found on the model. */
type GivenTangent = { index: number; length: number | null } & (
	{ direction: Point3 } | { bound: DistributiveOmit<BoundTangent, 'flip' | 'length'>; flip?: boolean }
);
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const guides = '{ "face": ref or filter } to stand square to a face; { "edge": ref or filter }, or { "sketch": id, "curve": name }, to run along it; or { "direction": "Z", "-X" or [x, y, z] }';

/** Which point a tangent is for: counted from 1, as the panel shows them. */
function pointIndex(value: unknown, count: number, what: string): number {
	const index = value === 'first' ? 0 : value === 'last' ? count - 1 : Number.isInteger(value) ? (value as number) - 1 : -1;
	if (index < 0 || index >= count) throw new Error(`${what}: point is "first", "last", or the number of a point, from 1 to ${count}.`);
	return index;
}

async function readTangent(value: unknown, count: number, refs: References, what: string): Promise<GivenTangent> {
	if (!isFields(value)) throw new Error(`${what} is { "point": "first" }, with ${guides}.`);
	const { point, length = null, flip, align, direction, ...guide } = value;
	const index = pointIndex(point, count, what);
	if (length !== null && !(typeof length === 'number' && Number.isFinite(length) && length > 0)) throw new Error(`${what}: length is a number above zero: construction items do not follow parameters.`);
	if (flip !== undefined && typeof flip !== 'boolean') throw new Error(`${what}: flip is true or false.`);
	if (align !== undefined && !(aligns as readonly unknown[]).includes(align)) throw new Error(`${what}: align is ${aligns.join(' or ')}.`);
	const given = [direction, guide.sketch, guide.edge, guide.face].filter(entry => entry !== undefined).length;
	if (given !== 1) throw new Error(`${what} takes one of these: ${guides}.`);
	if (align !== undefined && guide.face === undefined) throw new Error(`${what}: align is for a face.`);
	if (direction !== undefined) {
		if (flip !== undefined) throw new Error(`${what}: a direction has no flip. Turn it round with a minus.`);
		onlyFields(guide, [], `${what}, with a direction,`);
		return { index, length, direction: readDirection(direction, `${what}: direction`) };
	}
	const turned = { index, length, ...(flip === undefined ? {} : { flip }) };
	if (guide.sketch !== undefined) {
		onlyFields(guide, ['sketch', 'curve'], what);
		const id = refs.sketchId(guide.sketch);
		return { ...turned, bound: { kind: 'edge', edge: { kind: 'sketchLine', id, line: await refs.curve(id, guide.curve) } } };
	}
	if (guide.edge !== undefined) return { ...turned, bound: { kind: 'edge', edge: { kind: 'edge', ...await refs.edge(refs.places.inner('edge', guide), what) } } };
	const { body, face } = await refs.face(refs.places.inner('face', guide), what);
	const { faceAxes, faceKeys, roundSurfaces } = await refs.shape(body);
	const at = faceIndex({ faceKeys }, face);
	const round = Boolean(roundSurfaces?.[at]);
	if (at >= 0 && !round && !faceAxes[at]?.planar) throw new Error(`${what}: this face is of a free form. Take a flat, cylindrical, conical or toroidal one, or give a direction.`);
	return { ...turned, bound: { kind: 'face', face: { kind: round ? 'faceAxis' : 'face', face }, align: align as 'normal' | undefined ?? 'normal' } };
}

/** Whether these are three numbers or expressions. */
export const isPlace = (value: unknown): value is Entry[] => Array.isArray(value) && value.length === 3 && value.every(entry => typeof entry === 'string' || Number.isFinite(entry));
export const readPlace = (value: readonly Entry[]): Entry[] => value.map(entryOf);

/** A place that the spline goes through, with an offset from it. Its expressions are still to be computed. */
async function readPoint(value: unknown, refs: References, what: string): Promise<SplinePoint> {
	const triple = (entries: readonly Entry[]) => {
		const { numbers: [x, y, z], expressions } = splitEntries(readPlace(entries));
		return { numbers: [x, y, z] satisfies Point3, follows: someExpressions(expressions) };
	};
	if (isPlace(value)) {
		const { numbers, follows } = triple(value);
		return { ...await refs.places.point(numbers, what) as OwnPoint, ...follows };
	}
	if (!isFields(value) || value.offset === undefined) return refs.places.point(value, what);
	const { offset, ...place } = value;
	if (!isPlace(offset)) throw new Error(`${what}: offset is [x, y, z]: numbers, or expressions as strings.`);
	const point = await refs.places.point(place, what);
	if (point.kind === 'construction') throw new Error(`${what}: a construction point has no offset here. Move the point itself with edit_construction.`);
	const { numbers, follows } = triple(offset);
	return { ...point, offset: numbers, ...follows };
}

/** The spline as it is, with some of its points in other places. */
async function movedSpline({ move, ...rest }: Fields, refs: References, now: ConstructionDefinition | undefined): Promise<MadeConstruction> {
	onlyFields(rest, [], 'fitSpline, with move,');
	if (now?.mode !== 'fitSpline') throw new Error('move is for edit_construction of a spline. Give points.');
	if (!Array.isArray(move) || !move.length) throw new Error('move is a list: [{ "point": 3, "to": [x, y, z] }].');
	const { tangents } = now;
	const values = joinEntries(now.values, now.expressions);
	const inputs: ConstructionInput[] = [...now.inputs];
	const moved = new Set<number>();
	for (const [at, entry] of move.entries()) {
		const what = `move[${at}]`;
		if (!isFields(entry) || entry.to === undefined) throw new Error(`${what} is { "point": 3, "to": a place as in points }.`);
		onlyFields(entry, ['point', 'to'], what);
		const index = pointIndex(entry.point, inputs.length, what);
		if (moved.has(index)) throw new Error('move has the same point twice.');
		moved.add(index);
		inputs[index] = await readPoint(entry.to, refs, `${what}.to`);
	}
	return { inputs, values, ...(tangents ? { tangents } : {}) };
}

async function readSpline(input: Fields, refs: References, now?: ConstructionDefinition): Promise<MadeConstruction> {
	if (input.move !== undefined) return movedSpline(input, refs, now);
	const { points, closed = false, tangents = [] } = input;
	const { places } = refs;
	if (typeof closed !== 'boolean') throw new Error('closed is true or false.');
	const fewest = closed ? 3 : 2;
	if (!Array.isArray(points) || points.length < fewest || points.length > mostPoints) throw new Error(`points is a list of ${fewest} to ${mostPoints}${closed ? ' for a closed spline' : ''}.`);
	if (!Array.isArray(tangents)) throw new Error('tangents is a list: [{ "point": "first", "face": … }].');
	const draft: ConstructionDefinition = { mode: 'fitSpline', inputs: [], values: [0] };
	// The same steps that a person takes, so that the spline comes out the same.
	const edit = new SplineEdit(draft, true);
	for (const [index, value] of points.entries()) edit.addPoint(await readPoint(value, refs, `points[${index}]`));
	edit.setClosed(closed);
	const given: GivenTangent[] = [];
	for (const [index, value] of tangents.entries()) given.push(await readTangent(value, points.length, refs, `tangents[${index}]`));
	if (new Set(given.map(({ index }) => index)).size < given.length) throw new Error('tangents has two for the same point.');
	const bound = given.flatMap(tangent => 'bound' in tangent ? [tangent.bound.kind === 'edge' ? tangent.bound.edge : tangent.bound.face] : []);
	const { evaluate } = await places.resolver(places.items, [...constructionReferences(draft), ...bound]);
	const natural = given.length ? evaluate(draft) : undefined;
	/** The handle of a point given only a direction: it must not fold the spline on its shorter side. */
	const ownLength = (index: number): number => {
		if (natural?.geometry.kind !== 'curve' || !natural.handles) return 1;
		const { curve, path } = natural.geometry;
		const length = Math.hypot(...natural.handles[index]);
		const [before, after] = [index || !path.closed ? curve[index - 1] : curve[curve.length - 1], curve[index]]
			.map(segment => segment?.type === 'cubic' ? new Vector3(...segment.p0).distanceTo(new Vector3(...segment.p3)) : Infinity);
		return length * Math.min(...heldReach(length, [before, after]));
	};
	for (const tangent of given) {
		const { index, length } = tangent;
		if ('direction' in tangent) {
			const [x, y, z] = tangent.direction;
			const scale = (length ?? ownLength(index)) / Math.hypot(x, y, z);
			edit.setTangent(index, { kind: 'free', vector: [x * scale, y * scale, z * scale] });
			continue;
		}
		edit.bindTangent(index, { ...tangent.bound, length }, evaluate);
		const now = edit.tangent(index);
		if (tangent.flip !== undefined && now && now.kind !== 'free') edit.setTangent(index, { ...now, flip: tangent.flip });
	}
	return { inputs: draft.inputs, values: draft.values, ...(draft.tangents ? { tangents: draft.tangents } : {}) };
}

export const splineMaker: ConstructionMaker = {
	summary: 'A smooth curve in space through points, for a path, or a curve of a surface: see surface_loft, patch, ruled, surface_revolution and surface_sweep. The answer gives where its points are, its length, and leastBendRadius: a pipe along it needs a diameter below twice that.',
	fields: {
		points: `From 2 to ${mostPoints} in order; each is ${pointForms}. A form with braces also takes "offset": [x, y, z], from that place along the axes of the part. Each number of [x, y, z] can be an expression, such as ["-radius * sin(angle)", 0, "height"]. `
			+ 'The points belong to the spline. Take { "construction": id } only for a point that other operations use too: the spline then follows it.',
		move: 'With edit_construction, instead of all other fields: [{ "point": 3, "to": a place as in points }] gives these points other places, and leaves the rest of the spline and its tangents as they are.',
		closed: 'true joins the last point to the first. Do not repeat the first point.',
		tangents: `For points where the spline should not find its way by itself: [{ "point": "first", "last" or a number from 1, and one of: ${guides} }]. The spline follows the face, edge or curve when it changes. `
			+ 'align: normal (default) or tangent, for a face. length: from the point to the end of its handle in mm, about a third of the way to the next point by default; more holds the direction longer. '
			+ 'flip: by default the way that the spline runs there. To say it yourself for normal: false runs out of the face, true into it.',
	},
	needed: ['points'],
	instead: 'move',
	example: { points: [{ face: { near: [0, 0, 30] } }, [0, 30, 55], [40, 40, 40], [60, 0, 20]], tangents: [{ point: 'first', face: { near: [0, 0, 30] }, length: 12 }, { point: 'last', direction: '-Z' }] },
	read: readSpline,
};
