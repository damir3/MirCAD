import { assemblyGuide } from './assemblyEdit';
import { constructionExample, constructionGuide } from './constructionInputs';
import { featureInputs, operationKinds } from './featureInputs';
import { AgentError, type PartOperation } from './protocol';

const place = '[x, y], or the name of a point that is there, such as "base.start"';

/** How sketches are drawn, for `add_sketch` and `edit_sketch`. */
const sketchGuide = {
	summary: 'Curves with constraints and dimensions on a plane or a planar face: { "op": "add_sketch", "as", "name", "plane", "geometry", "constraints" }.',
	fields: {
		plane: 'XY (default), XZ or YZ; { "axis": "XY", "offset": 10 }; { "face": ref or filter } for a planar face, whose edges are then in the sketch and bound its areas; { "construction": id } for a construction plane; { "origin": [x, y, z], "normal": "Z" }. '
			+ 'On XY x and y are the part\'s; on XZ they are X and Z; on YZ they are Y and Z. On a face, take points of the part, [x, y, z]: they work in place of [x, y] everywhere.',
		geometry: 'A list of curves, each { one of the shapes below, "as": name, "construction": true for a helper line }. Points given at one place are one point, so that lines meet there, and [0, 0] is held on the origin.',
		constraints: 'A list of relations between names, each { one of the constraints below, "as": name }; a dimension also has an "expression": a number, or text with parameters. Draw things where they belong first: constraints move them as little as they can.',
	},
	geometry: {
		point: place,
		line: '{ "from", "to" }',
		polyline: '{ "points": [ … ], "closed": true }. Its lines are name.1, name.2 and so on.',
		rect: '{ "from", "to" } or { "center", "width", "height" }. Its parts are name.bottom, right, top, left, bottomLeft, bottomRight, topRight, topLeft, and center in the second form.',
		circle: '{ "center", "radius" or "diameter" }',
		arc: '{ "center", "from", "to", "clockwise": false } or { "from", "through": [x, y], "to" }',
		slot: '{ "from", "to", "width" }, from and to are the centers of the round ends. Its parts are name.axis, side1, side2, end1, end2.',
		polygon: '{ "center", "radius", "sides", "angle", "to": "vertex" or "side" }. Its lines are name.1 and so on, and name.center.',
		ellipse: '{ "center", "radii": [a, b], "angle" }',
		spline: '{ "points": [ … ], "closed": false }, through its points',
	},
	sizes: 'Text in place of a number of a size or a coordinate makes a dimension: "80" or "40 * 2" holds it, and "bore" follows the parameter: { "circle": { "center": [0, 0], "diameter": "bore" } }. Plain numbers only place things.',
	names: 'A curve by its "as", its ends as name.start and name.end, the center of a circle or an arc as name.center; origin, and the axes x and y; or an ID from get_document or the answer of an edit. Names last for one edit: a later one takes the IDs.',
	constraints: {
		'with an expression': 'distance (a line, two points, a point and a line, parallel lines), horizontal_distance and vertical_distance (a line, two points, or one point from the origin), radius, diameter, angle (two lines)',
		'without one': 'coincident (two points, or a point and a curve), horizontal, vertical, parallel, perpendicular, collinear, equal, tangent, concentric, midpoint (a point and a line), symmetric (two points or lines, and the line between them), fixed',
	},
	answer: 'The edit returns, for each sketch, the IDs of names, its closed areas (regions) with a point in each (approxArea is close, not exact), how many degrees of freedom are left and which curves are free.',
	edit_sketch: '{ "op": "edit_sketch", "id", "remove": [names or IDs], "dimensions": [{ "id", "expression" }], "geometry", "constraints" } goes on with a sketch. get_document gives its curves and dimensions with items: [id].',
	example: [
		{ op: 'set_parameter', name: 'width', expression: 60 },
		{
			op: 'add_sketch', as: 'base', plane: 'XY',
			geometry: [{ rect: { from: [0, 0], to: [60, 40] }, as: 'r' }, { circle: { center: [30, 20], diameter: 12 }, as: 'hole' }],
			constraints: [
				{ distance: 'r.bottom', expression: 'width' }, { distance: 'r.right', expression: 40 }, { diameter: 'hole', expression: 12 },
				{ horizontal_distance: 'hole.center', expression: 'width / 2' }, { vertical_distance: 'hole.center', expression: 20 },
			],
		},
	] satisfies PartOperation[],
};

const common = {
	add_feature: '{ "op": "add_feature", "kind", "as": a name for later operations of this edit, "name": what the timeline shows, and the fields of the kind }. A new body has the id of the operation that made it.',
	names: '"$name" stands for the id of what an operation before it in the same edit made with "as": "name", and for its body.',
	others: 'set_material { "bodies", "material" } takes the id or name of a material of the document, a built-in one such as "aluminum", "steel" or "matte-plastic", or a new one: { "name", "color": "#c8a165", "density": g/cm³, "base": a built-in one for the rest }. '
		+ 'set_marker { "after" } rolls the timeline back to an item, for the operations after it to go in there; "end" brings it forward.',
	expressions: 'In place of a number, text is an expression: "width / 2".',
	geometry: 'Faces and edges are given by a ref of find_geometry, or by a filter. For edges: body, face (the edges around it), type, parallelTo, radius, feature. For faces: body, type, normal, parallelTo, radius, side, feature. '
		+ 'parallelTo means straight edges, unless type or radius asks for round ones: then it is their axis. near: [x, y, z] takes the nearest one, or as many as limit says. Directions are X, -Z or three numbers. The edit returns what a filter chose, under chosen: check it. An operation follows the faces and edges it was given when the model changes. A ref can change with the model, so find it again after an edit.',
};

/** What `edit_part` makes. The assembly has a guide of its own. */
export const guideKinds = ['sketch', 'construction', ...operationKinds];

/** What an agent can build: a list of the kinds, or how to give those asked for. */
export function describeOperations(kinds: readonly string[] = []): Record<string, unknown> {
	if (!kinds.length) {
		return {
			kinds: { sketch: sketchGuide.summary, construction: constructionGuide.summary, assembly: assemblyGuide.summary, ...Object.fromEntries(operationKinds.map(kind => [kind, featureInputs[kind].summary])) },
			...common, next: 'Call again with kinds for their fields and examples.',
		};
	}
	return {
		shared: 'The rules for names, expressions, faces and edges come without kinds.',
		kinds: Object.fromEntries(kinds.map(kind => {
			if (kind === 'sketch') return [kind, sketchGuide];
			if (kind === 'assembly') return [kind, assemblyGuide];
			if (kind === 'construction') return [kind, { ...constructionGuide, example: constructionExample() }];
			if (!operationKinds.includes(kind)) throw new AgentError('not_found', `There is no description of "${kind}". These are described: ${guideKinds.join(', ')}, assembly.`);
			const { summary, fields, needed, notes, example } = featureInputs[kind];
			return [kind, { summary, needs: needed.map(group => group.filter(key => key in fields).join(' or ')), fields, ...(notes ? { notes } : {}), example }];
		})),
	};
}
