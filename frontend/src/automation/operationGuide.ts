import { assemblyGuide } from './assemblyEdit';
import { camGuide } from './camGuide';
import { constructionExample, constructionGuide } from './constructionInputs';
import { featureInputs, operationKinds } from './featureInputs';
import { meshAxisForms, meshPlaneForms, meshPointForms } from './meshPlaces';
import { AgentError, type PartOperation } from './protocol';
import { sheetGuide } from './sheetInputs';

const place = '[x, y], or the name of a point that is there, such as "base.start"';

/** How sketches are drawn, for `add_sketch` and `edit_sketch`. */
const sketchGuide = {
	summary: 'Curves with constraints and dimensions on a plane or a planar face: { "op": "add_sketch", "as", "name", "plane", "geometry", "constraints" }.',
	fields: {
		plane: 'XY (default), XZ or YZ; { "axis": "XY", "offset": 10 }; { "face": ref or filter } for a planar face, whose edges are then in the sketch and bound its areas; { "construction": id } for a construction plane; { "origin": [x, y, z], "normal": "Z" }; { "reference": id, "surface": number } for a flat surface of a mesh. '
			+ 'On XY x and y are the part\'s; on XZ they are X and Z; on YZ they are Y and Z. On a face, take points of the part, [x, y, z]: they work in place of [x, y] everywhere.',
		mesh: 'Curves that the plane cuts out of a mesh, fixed in the sketch: { "reference": id, "curves": ["1", "2.3"], "as": name, "construction": true }, or a list of these. See kinds ["reference"].',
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
	sizes: 'Text in place of a number of a size or a coordinate makes a dimension: "80" or "40 * 2" holds it, and "bore" follows the parameter: { "circle": { "center": [0, 0], "diameter": "bore" } }. A coordinate that follows parameters may be zero or negative, and change its sign with them: ["-radius * cos(turn)", "rise"]; a size is always positive. Plain numbers only place things.',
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

/** How to draw a part after a mesh: `open_file` as a reference, `read_reference`, and what `edit_part` takes of it. */
const referenceGuide = {
	summary: 'A mesh of an STL or 3MF file that a part is drawn after: read its surfaces and sections, sketch on it, and put planes, axes and points on it.',
	steps: [
		'open_file with as: "reference" adds the file to the active part. It is no body and has no place in the timeline: nothing can be joined to it or cut from it. Compare its bounds with the size that the part should have, and correct units with scale.',
		'If it stands askew, put it in place before you draw: edit_reference with place. Sketches keep what they took from the mesh where it was.',
		'read_reference with kind "surfaces" lists planes, cylinders, cones and spheres with their sizes: holes are cylinders with side "inside" and turn 360, roundings have a smaller turn. kind "section" gives the outlines that a plane cuts out, as lines, circles, arcs and splines in the coordinates of a sketch on that plane.',
		'Build the part anew with sketches, operations and parameters. Take sizes from what you read and round them to what the designer would have meant: 11.98 is 12. Draw simple shapes yourself with dimensions, and take curves of the mesh only for outlines that have no simple description.',
		'Compare the result with the mesh: bounds and volume, sections at the same planes, and screenshot, which shows both.',
	],
	places: {
		plane: meshPlaneForms, axis: meshAxisForms, point: meshPointForms,
		use: 'Where the fields of a construction mode, the plane of add_sketch, or an end of align ask for a plane, an axis or a point. Construction made on a mesh moves with it, and so do the operations that use that construction. Numbers of surfaces stay the same when the mesh moves; a new tolerance or scale can change where a surface ends.',
	},
	mesh_curves: {
		take: 'add_sketch and edit_sketch take "mesh": { "reference": id, "curves": ["1", "2.3"], "as": "cut" }: an outline or single curves, by the names that read_reference gives for a section with the same plane; all of them without curves. They are fixed, bound areas like other curves, and with construction: true they only guide.',
		names: 'With as, curve 2.1 is cut.2.1, with cut.2.1.start, .end and .center. Otherwise the answer gives an ID for each under meshCurves. Constraints and dimensions can hold on to them: { "distance": ["pin.center", "cut.1.3"], "expression": 12 }.',
		update: 'edit_sketch with "update_mesh": true cuts them anew where the mesh is now, and what holds on to them follows. remove takes them away.',
	},
	edit_reference: {
		form: '{ "op": "edit_reference", "id", and some of the fields below }. They are made in this order: scale, then position and rotation or place, then move and turn.',
		scale: 'Millimeters in a unit of the file: 25.4 for inches. The middle of the mesh stays where it is.',
		position: 'Where the origin of the file is.', rotation: 'Degrees about the axes of the part: X first, then Y, then Z.',
		place: '{ "plane": "XY", "surface", "along", "origin", "flip", "angle" } puts it on an origin plane by its own geometry. surface goes onto the plane, with the mesh on its positive side; of a round surface, the axis stands square to the plane. along, a surface or { "edge": [x, y, z] }, turns to the first axis of the plane. origin, { "snap": [x, y, z] } or a surface, goes over the origin. '
			+ 'These are places on this mesh where it is before the edit, without its id: { "surface": number } or { "near": [x, y, z] }.',
		move: '[x, y, z] in mm.', turn: 'Degrees about X, then Y, then Z, through its middle or pivot: [x, y, z].',
		opacity: 'From 0.1 to 1.', tolerance: 'How near to a surface the mesh is to be on it, in mm. null for what its noise says: 0.01 for a mesh without any.',
	},
	scans: 'A scan has noise, which get_document tells. Its surfaces are averages, near to the real ones by much less than the noise. Edges and corners are ragged and are not found: take where planes meet, and centers of holes. rename and delete take kind "reference".',
	example: [
		{ op: 'edit_reference', id: 1, place: { plane: 'XY', surface: { near: [0, 0, 0] } } },
		{ op: 'add_construction', as: 'bore', mode: 'surfaceAxis', face: { reference: 1, near: [16, 5, 5] } },
		{ op: 'add_sketch', as: 'base', plane: 'XY', mesh: { reference: 1, as: 'cut' } },
		{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$base', at: [-25, -15] }, depth: 10 },
	] satisfies PartOperation[],
};

/** How to plan a part so that its timeline stays short and easy to change. */
const designGuide = {
	rules: [
		'Before you draw, look for what repeats and what is symmetric. Build one of each, in the middle or at one end.',
		'Put outlines that lie in parallel planes into one sketch, also where they overlap: they divide each other into areas. An operation takes all that it needs with at, a list of points: where two outlines overlap is an area of its own, often for both. offset and direction "symmetric" put it at its height. A new sketch is for another direction.',
		'Repeat operations with features of rectangular_pattern, circular_pattern or mirror. One pattern takes several operations at once, such as a boss, its hole and the cut beside it. Repeat them before you join what covers them.',
		'Let the outline of a boss run into the one that it stands on. If they only share an edge in the sketch, the boss cannot be repeated.',
		'If an operation cannot be repeated so ("could not be extracted"), make it a body of its own, copy that with a pattern of bodies or with move and createCopy, and join the copies with combine.',
		'Draw what is round about one axis as one section for revolution, not as a stack of cylinders. A plain box, cylinder or hole needs no sketch.',
		'Make parameters of the sizes that may change, such as counts, pitches and thicknesses, and give patterns and dimensions their names.',
		'Name operations after what they make. Try a plan with dryRun, then compare volume and bounds with what you expect.',
	],
	example: [
		{ op: 'set_parameter', name: 'lugs', expression: 3 },
		{ op: 'set_parameter', name: 'pitch', expression: 30 },
		{
			op: 'add_sketch', as: 'side', name: 'Plate and lug', plane: 'XZ',
			geometry: [
				{ rect: { from: [0, 0], to: [60, 8] } }, { rect: { from: [20, 4], to: [40, 40] } }, { circle: { center: [30, 28], radius: 5 } },
			],
		},
		{ op: 'add_feature', as: 'plate', kind: 'extrusion', name: 'Plate', profile: { sketch: '$side', at: [[5, 4], [30, 6]] }, depth: 'lugs * pitch / 2', direction: 'symmetric' },
		{ op: 'add_feature', as: 'lug', kind: 'extrusion', name: 'Lug', profile: { sketch: '$side', at: [[22, 20], [30, 6]] }, depth: 4, direction: 'symmetric', operation: 'join', target: '$plate' },
		{ op: 'add_feature', as: 'hole', kind: 'primitive', name: 'Screw hole', shape: { type: 'cylinder', diameter: 6, height: 10 }, at: [10, 0, -1], operation: 'cut', target: '$plate' },
		{ op: 'add_feature', kind: 'rectangular_pattern', name: 'Lugs and holes', features: ['$lug', '$hole'], axis1: 'Y', quantity1: 'lugs', spacing1: 'pitch', direction1: 'symmetric' },
	] satisfies PartOperation[],
};

const common = {
	design: designGuide,
	add_feature: '{ "op": "add_feature", "kind", "as": a name for later operations of this edit, "name": what the timeline shows, and the fields of the kind }. A new body has the id of the operation that made it.',
	names: '"$name" stands for the id of what an operation before it in the same edit made with "as": "name", and for its body.',
	others: 'set_material { "bodies", "material" } takes the id or name of a material of the document, a built-in one such as "aluminum", "steel" or "matte-plastic", or a new one: { "name", "color": "#c8a165", "density": g/cm³, "base": a built-in one for the rest }. '
		+ 'set_sheet_rule, add_nest and edit_nest are for sheet metal: see kinds ["sheet_metal"]. set_marker { "after" } rolls the timeline back to an item, for the operations after it to go in there; "end" brings it forward.',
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
			kinds: { sketch: sketchGuide.summary, construction: constructionGuide.summary, reference: referenceGuide.summary, assembly: assemblyGuide.summary, sheet_metal: sheetGuide.summary, milling: camGuide.summary, ...Object.fromEntries(operationKinds.map(kind => [kind, featureInputs[kind].summary])) },
			...common, next: 'Call again with kinds for their fields and examples.',
		};
	}
	return {
		shared: 'The rules for a short timeline, names, expressions, faces and edges come without kinds.',
		kinds: Object.fromEntries(kinds.map(kind => {
			if (kind === 'sketch') return [kind, sketchGuide];
			if (kind === 'reference') return [kind, referenceGuide];
			if (kind === 'assembly') return [kind, assemblyGuide];
			if (kind === 'sheet_metal') return [kind, sheetGuide];
			if (kind === 'milling') return [kind, camGuide];
			if (kind === 'construction') return [kind, { ...constructionGuide, example: constructionExample() }];
			if (!operationKinds.includes(kind)) throw new AgentError('not_found', `There is no description of "${kind}". These are described: ${guideKinds.join(', ')}, reference, assembly, sheet_metal, milling.`);
			const { summary, fields, needed, notes, example } = featureInputs[kind];
			return [kind, { summary, needs: needed.map(group => group.filter(key => key in fields).join(' or ')), fields, ...(notes ? { notes } : {}), example }];
		})),
	};
}
