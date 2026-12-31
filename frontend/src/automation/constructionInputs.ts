import { faceIndex } from '../modelInputs';
import { computedConstruction, constructionModes, pathExtent, type ConstructionDefinition, type ConstructionInput, type ConstructionMode } from '../construction';
import { meshPlaneForms } from './meshPlaces';
import { axisForms, planeForms, pointForms, type Places } from './places';
import type { PartOperation } from './protocol';
import { isFields, onlyFields, type Fields, type References } from './references';
import { entryOf, someExpressions, splitEntries, sumOf, type Entry } from '../valueExpressions';
import { isPlace, readPlace, splineMaker } from './splineInputs';

/** The values are numbers, or expressions that are still to be computed. */
export type MadeConstruction = Pick<ConstructionDefinition, 'inputs' | 'tangents'> & { values: readonly Entry[] };

/** A plane, an axis, a point or a spline as an agent makes it. */
export interface ConstructionMaker {
	summary: string;
	fields: Record<string, string>;
	needed: string[];
	/** A field that is given instead of those that are needed. */
	instead?: string;
	/** What to give, on the box of {@link constructionExample}. */
	example: Fields;
	/** `now` is the item that is edited, as it is before. */
	read(input: Fields, refs: References, now?: ConstructionDefinition): Promise<MadeConstruction>;
}

const points = `each point is ${pointForms}`;

function number(input: Fields, key: string, fallback = 0): Entry {
	const value = input[key] ?? fallback;
	if (typeof value !== 'string' && !Number.isFinite(value)) throw new Error(`${key} is a number, or an expression as a string.`);
	return entryOf(value as Entry);
}

async function several<T>(input: Fields, key: string, count: number, read: (value: unknown, what: string) => Promise<T>): Promise<T[]> {
	const list = input[key];
	if (!Array.isArray(list) || list.length !== count) throw new Error(`${key} is a list of ${count}.`);
	const result: T[] = [];
	for (const [index, value] of list.entries()) result.push(await read(value, `${key}[${index}]`));
	return result;
}

const optional = async <T>(value: unknown, read: (value: unknown) => Promise<T>): Promise<T[]> => value === undefined ? [] : [await read(value)];

/** A plane, or a round face for its axis. */
async function planeOrRound(places: Places, refs: References, value: unknown, what: string): Promise<ConstructionInput> {
	if (isFields(value) && value.reference !== undefined) return places.mesh.planeOrAxis(value, what);
	const input = await places.plane(value, what);
	if (input.kind !== 'face') return input;
	const { body, face } = await refs.face(places.inner('face', value as Fields), what);
	const { faceKeys, roundSurfaces } = await refs.shape(body);
	return roundSurfaces?.[faceIndex({ faceKeys }, face)] ? { kind: 'faceAxis', face } : input;
}

async function roundFace(refs: References, input: Fields): Promise<ConstructionInput> {
	if (isFields(input.face) && input.face.reference !== undefined) return refs.places.mesh.axis(input.face, 'face');
	return { kind: 'faceAxis', face: (await refs.face(input.face, 'face')).face };
}

const roundField = 'A cylindrical or conical face: a ref or a filter, such as { "body": 1, "type": "cylinder" }; or a round surface of a mesh: { "reference": id, "surface": number }.';

export const constructionInputs: Record<ConstructionMode, ConstructionMaker> = {
	offsetPlane: {
		summary: 'A plane beside another.', fields: { plane: planeForms, offset: 'Along the normal.' }, needed: ['plane'], example: { plane: 'XY', offset: 25 },
		read: async (input, { places }) => ({ inputs: [await places.plane(input.plane, 'plane')], values: [number(input, 'offset')] }),
	},
	angledPlane: {
		summary: 'A plane through an axis, turned around it.', fields: { axis: axisForms, angle: 'Degrees.', offset: 'Along the normal.' }, needed: ['axis'], example: { axis: 'X', angle: 30 },
		read: async (input, { places }) => ({ inputs: [await places.axis(input.axis, 'axis')], values: [number(input, 'angle'), number(input, 'offset')] }),
	},
	midplane: {
		summary: 'Midway between two planes.', fields: { planes: `Two; each is ${planeForms}` }, needed: ['planes'],
		example: { planes: [{ face: { body: '$block', normal: 'X' } }, { face: { body: '$block', normal: '-X' } }] },
		read: async (input, { places }) => ({ inputs: await several(input, 'planes', 2, (value, what) => places.plane(value, what)), values: [] }),
	},
	planeThroughEdges: {
		summary: 'Through two straight edges that lie in one plane.', fields: { edges: 'Two edges, each by a ref or a filter.' }, needed: ['edges'],
		example: { edges: [{ near: [0, -20, 0] }, { near: [0, 20, 10] }] },
		read: async (input, refs) => ({ inputs: await several(input, 'edges', 2, async (value, what) => ({ kind: 'edge' as const, ...await refs.edge(value, what) })), values: [] }),
	},
	planeThroughPoints: {
		summary: 'Through three points.', fields: { points: `Three; ${points}, but no construction` }, needed: ['points'],
		example: { points: [[0, 0, 0], { snap: [30, 20, 10] }, { snap: [-30, 20, 10] }] },
		read: async (input, { places }) => ({ inputs: await several(input, 'points', 3, (value, what) => places.point(value, what)), values: [] }),
	},
	tangentPlane: {
		summary: 'Touches a cylinder or a cone.', fields: { face: roundField, plane: `To measure the angle from: ${planeForms}`, angle: 'Around the axis, in degrees.', offset: 'Off the face.' }, needed: ['face'],
		example: { face: { type: 'cylinder' }, plane: 'XZ', angle: 90 },
		read: async (input, refs) => ({
			inputs: [await roundFace(refs, input), ...await optional(input.plane, value => refs.places.plane(value, 'plane'))], values: [number(input, 'angle'), number(input, 'offset')],
		}),
	},
	perpendicularPlane: {
		summary: 'Stands on a plane, or on a round face.', fields: {
			plane: `${planeForms}, or a round face.`, plane2: 'Another plane to be along, instead of at.', at: `Where it stands: ${pointForms}`, direction: 'U (default): along the X of the plane or the axis of the face; V: across.', distance: 'Shifts it.',
		}, needed: ['plane'], example: { plane: { face: { near: [20, 10, 10] } }, at: [10, 0, 10], direction: 'V' },
		read: async (input, refs) => {
			const { places } = refs;
			const { direction = 'U' } = input;
			if (direction !== 'U' && direction !== 'V') throw new Error('direction is U or V.');
			if (input.plane2 !== undefined && input.at !== undefined) throw new Error('Give plane2 or at.');
			return {
				inputs: [await planeOrRound(places, refs, input.plane, 'plane'), ...await optional(input.plane2, value => places.plane(value, 'plane2')), ...await optional(input.at, value => places.point(value, 'at'))],
				values: [direction === 'U' ? 0 : 1, number(input, 'distance')],
			};
		},
	},
	planeAlongPath: {
		summary: 'Square to a path, at a place along it.', fields: {
			path: 'Curves that follow one another: { "sketch": id, "curves": [names] }, or edges by a ref or a filter; { "construction": id } for a spline or an axis; or X, Y, Z or an axis of a mesh.',
			fraction: 'Where: from 0 at its start to 1 at its end.', distance: 'Or how far from its start.', to: `Or level with a point: ${pointForms}`, offset: 'Moves it on along the path, with to.',
		}, needed: ['path'], example: { path: { near: [0, -20, 10] }, fraction: 0.25 },
		read: async (input, refs) => {
			const { places } = refs;
			const { path, to } = input;
			const single = typeof path === 'string' || (isFields(path) && (path.reference !== undefined || (path.construction !== undefined && !places.isSpline(path.construction))));
			const curves = single ? [await places.axis(path, 'path')]
				: (await refs.path(path)).map((ref): ConstructionInput => ref.kind === 'sketch' ? { kind: 'sketchLine', id: ref.sketch, line: ref.curve }
					: ref.kind === 'construction' ? { ...ref, curve: true } : ref);
			const given = ['fraction', 'distance', 'to'].filter(key => input[key] !== undefined);
			if (given.length > 1) throw new Error(`Give one of ${given.join(' and ')}.`);
			const extent = to !== undefined ? pathExtent.toObject : input.distance !== undefined ? pathExtent.absolute : pathExtent.proportional;
			return { inputs: [...curves, ...await optional(to, value => places.point(value, 'to'))], values: [extent, number(input, 'fraction', 0.5), number(input, 'distance'), number(input, 'offset')] };
		},
	},
	surfaceAxis: {
		summary: 'The axis of a round face.', fields: { face: roundField }, needed: ['face'], example: { face: { type: 'cylinder' } },
		read: async (input, refs) => ({ inputs: [await roundFace(refs, input)], values: [] }),
	},
	perpendicularFace: {
		summary: 'Square to a planar face.', fields: { face: `A planar face: a ref or a filter; or ${meshPlaneForms}.`, at: `Where; the middle of the face by default: ${pointForms}` }, needed: ['face'],
		example: { face: { near: [20, 10, 10] }, at: [10, 5, 10] },
		read: async (input, refs) => {
			const face: ConstructionInput = isFields(input.face) && input.face.reference !== undefined ? await refs.places.mesh.plane(input.face, 'face')
				: { kind: 'face', face: (await refs.face(input.face, 'face')).face };
			return { inputs: [face, ...await optional(input.at, value => refs.places.point(value, 'at'))], values: [] };
		},
	},
	twoPlanes: {
		summary: 'Where two planes meet.', fields: { planes: `Two; each is ${planeForms}` }, needed: ['planes'], example: { planes: ['XZ', { face: { near: [20, 10, 10] } }] },
		read: async (input, { places }) => ({ inputs: await several(input, 'planes', 2, (value, what) => places.plane(value, what)), values: [] }),
	},
	twoPoints: {
		summary: 'Through two points.', fields: { points: `Two; ${points}` }, needed: ['points'], example: { points: [[0, 0, 0], { snap: [30, 20, 10] }] },
		read: async (input, { places }) => ({ inputs: await several(input, 'points', 2, (value, what) => places.point(value, what)), values: [] }),
	},
	edgeAxis: {
		summary: 'Along a straight edge.', fields: { edge: 'A ref or a filter; or a straight edge of a mesh: { "reference": id, "edge": [x, y, z] }, the one nearest to the point.' }, needed: ['edge'], example: { edge: { near: [30, 20, 5] } },
		read: async (input, refs) => {
			if (!isFields(input.edge) || input.edge.reference === undefined) return { inputs: [{ kind: 'edge', ...await refs.edge(input.edge, 'edge') }], values: [] };
			const axis = await refs.places.mesh.axis(input.edge, 'edge');
			if (axis.round) throw new Error('edge is a straight edge. The axis of a round surface is of surfaceAxis.');
			return { inputs: [axis], values: [] };
		},
	},
	spacePoint: {
		summary: 'A point, moved along the axes of the part.', fields: { point: `${pointForms}. The numbers of [x, y, z] can be expressions.`, offset: '[x, y, z]: numbers or expressions.' }, needed: ['point'], example: { point: { snap: [30, 20, 10] }, offset: [0, 0, 15] },
		read: async (input, { places }) => {
			const { point, offset = [0, 0, 0] } = input;
			if (!isPlace(offset)) throw new Error('offset is [x, y, z]: numbers, or expressions as strings.');
			const moved = readPlace(offset);
			// Expressions are of the offset, so a point that has them in its coordinates is moved from the origin.
			if (isPlace(point) && point.some(entry => typeof entry === 'string')) {
				return { inputs: [await places.point([0, 0, 0], 'point')], values: readPlace(point).map((entry, axis) => sumOf(entry, moved[axis])) };
			}
			return { inputs: [await places.point(point, 'point')], values: moved };
		},
	},
	vertexPoint: {
		summary: 'A point on the model, moved off its face.', fields: { point: pointForms, offset: 'Along the normal of the face.' }, needed: ['point'], example: { point: { snap: [30, 20, 10] }, offset: 5 },
		read: async (input, { places }) => ({ inputs: [await places.point(input.point, 'point')], values: [number(input, 'offset')] }),
	},
	fitSpline: splineMaker,
};

export const constructionModeNames = Object.keys(constructionInputs) as ConstructionMode[];

/** The definition that an agent gives, as the part keeps it. */
export async function readConstructionInput({ mode, ...input }: Fields, refs: References, parameters: ReadonlyMap<string, number>, now?: ConstructionDefinition): Promise<ConstructionDefinition> {
	if (typeof mode !== 'string' || !Object.hasOwn(constructionInputs, mode)) throw new Error(`mode is one of: ${constructionModeNames.join(', ')}.`);
	const { fields, needed, instead, read } = constructionInputs[mode as ConstructionMode];
	onlyFields(input, Object.keys(fields), mode);
	const missing = instead && input[instead] !== undefined ? [] : needed.filter(key => input[key] === undefined);
	if (missing.length) throw new Error(`${mode} needs ${missing.join(' and ')}.`);
	const { values, ...made } = await read(input, refs, now);
	const { numbers, expressions } = splitEntries(values);
	return computedConstruction({ mode: mode as ConstructionMode, ...made, values: numbers, ...someExpressions(expressions) }, parameters);
}

const block: PartOperation[] = [
	{ op: 'add_feature', as: 'block', kind: 'primitive', shape: { type: 'box', length: 60, width: 40, height: 10 } },
	{ op: 'add_feature', kind: 'primitive', shape: { type: 'cylinder', diameter: 16, height: 20 }, at: [0, 0, 10], operation: 'join' },
];

/** One of every mode, on a box with a cylinder on it, and a cable along the spline. */
export const constructionExample = (): PartOperation[] => [
	...block, ...constructionModeNames.map((mode): PartOperation => ({ op: 'add_construction', ...(mode === 'fitSpline' ? { as: 'route' } : {}), mode, ...constructionInputs[mode].example })),
	{ op: 'add_feature', kind: 'pipe', path: { construction: '$route' }, diameter: 4 },
];

export const constructionGuide = {
	summary: 'Planes, axes, points and splines that other operations refer to: { "op": "add_construction", "as", "name", "mode", and the fields of the mode }. edit_construction with id, a mode and its fields gives an item another definition.',
	use: 'Refer to one as { "construction": "$name" } where a plane, an axis or a point is asked for: the plane of add_sketch, a mirror, a tool of split_body, an end of align, a joint. A spline is a path in space for pipe, sweep, surface_sweep, path_pattern and planeAlongPath: "path": { "construction": "$name" }. Surfaces go through splines too: the profiles of surface_loft, the boundary of patch, the edges of ruled, and, as "profile" in place of a sketch, the profile of surface_revolution and surface_sweep. A sketch keeps the plane as it was when it was drawn.',
	numbers: 'Offsets, angles, distances, and the coordinates and offsets of a spacePoint and of the points of a spline are numbers, or expressions as strings, such as "width / 2" or "-radius * cos(angle)", which follow the parameters. They may be zero or negative. Coordinates in other places are plain numbers.',
	modes: Object.fromEntries(constructionModeNames.map(mode => {
		const { summary, fields, needed } = constructionInputs[mode];
		return [mode, { makes: constructionModes[mode].kind, summary, needs: needed, fields }];
	})),
};
