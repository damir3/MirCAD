import { beltProfiles } from '../beltCatalog';
import { planeNormal } from '../construction';
import { defaultHoleSettings, type HoleSettings } from '../holeParameters';
import { datumFrame } from '../modelInputs';
import { sketchPoint, type DatumPlane, type FacePick, type SketchPlane } from '../modelProtocol';
import { defaultDimension, dimensionKeys, primitiveNames, type PrimitiveTool } from '../primitives';
import type { Feature } from '../project';
import { box, operationFields, pick, solidOperation, without, type OperationInput } from './operationInput';
import { sectionPlanes } from './protocol';
import { isFields, type Fields, type References } from './references';
import { solidInputs } from './solidInputs';
import { sheetInputs } from './sheetInputs';
import { surfaceInputs } from './surfaceInputs';

const selectionFields = {
	bodies: 'Ids of whole bodies. Or, instead of bodies:',
	features: 'ids of operations to repeat, such as holes; or',
	faces: `faces: ${pick}.`,
};
const kept = {
	operation: 'For bodies: new (default) leaves the copies as bodies of their own. join adds each copy to the original if it touches it, or else to the one other body that it touches; a copy that touches none is an error.',
	target: 'For join: the only body that copies may be added to.',
};
const skipped = { skip: 'Copies to leave out, by their numbers: [2, 3]. The original is 0.' };

/** The copies that a pattern leaves out. In a grid the number of a copy has its places along both axes. */
function skippedCopies({ skip }: Fields, grid = false): Fields {
	if (skip === undefined) return {};
	const place = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < 1000;
	const indices = Array.isArray(skip) ? skip.map(copy => {
		const [i, j = 0, ...rest] = Array.isArray(copy) && grid ? copy as unknown[] : [copy];
		if (!place(i) || !place(j) || rest.length || i + j === 0) throw new Error(`skip lists copies by ${grid ? 'their places along axis1 and axis2, such as [[1, 0], [2, 1]]' : 'number, such as [2, 3]'}. The original is ${grid ? '[0, 0]' : '0'} and stays.`);
		return grid ? i * 1000 + j : i;
	}) : undefined;
	if (!indices) throw new Error('skip is a list.');
	return { suppression: indices.length > 0, suppressedIndices: indices };
}

/** What a move, a mirror or a pattern takes: bodies, faces or whole operations. */
async function selection(input: Fields, refs: References): Promise<Fields> {
	const given = ['bodies', 'faces', 'features'].filter(key => input[key] !== undefined && !(Array.isArray(input[key]) && !(input[key] as unknown[]).length));
	if (given.length > 1) throw new Error(`Give one of ${given.join(', ')}.`);
	const [object] = given;
	return {
		...(object ? {
			object, bodies: object === 'bodies' ? await refs.bodies(input.bodies) : [], faces: object === 'faces' ? await refs.faces(input.faces) : [],
			features: object === 'features' ? refs.featureIds(input.features) : [],
		} : {}),
		...(input.target === undefined || input.target === null ? {} : { target: await refs.body(input.target) }),
	};
}

const emptySelection = { object: 'bodies', bodies: [], faces: [], features: [], operation: 'new' };

/** The coordinates on `plane` of a point of the part. An expression stays one where the plane's axes are the part's. */
function planePoint(plane: SketchPlane, value: unknown[]): unknown[] {
	const { origin } = plane;
	return [plane.x_dir, plane.y_dir, planeNormal(plane).toArray()].map(axis => {
		if (value.every(entry => typeof entry === 'number')) return axis.reduce<number>((sum, entry, index) => sum + entry * ((value[index] as number) - origin[index]), 0);
		const along = axis.findIndex(entry => Math.abs(entry) > 1 - 1e-9);
		if (along < 0) throw new Error('at takes expressions only on XY, XZ and YZ. Give numbers.');
		const [entry, shift] = [value[along], origin[along]];
		if (typeof entry === 'number') return axis[along] * (entry - shift);
		const text = shift ? `(${String(entry)}) - (${shift})` : String(entry);
		return axis[along] < 0 ? `-(${text})` : text;
	});
}

const holeKeys = Object.keys(defaultHoleSettings) as (keyof HoleSettings)[];

function holeSettings(input: Fields, adding: boolean): Fields {
	const given = Object.fromEntries(holeKeys.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
	const settings = { ...(isFields(input.settings) ? input.settings : {}), ...given };
	return {
		...(settings.depth !== undefined ? { extent: 'distance' } : adding ? { extent: 'through' } : {}),
		...(settings.counterboreDiameter !== undefined || settings.counterboreDepth !== undefined ? { holeType: 'counterbore' } : {}),
		...(settings.countersinkDiameter !== undefined || settings.countersinkAngle !== undefined ? { holeType: 'countersink' } : {}),
		...(settings.size !== undefined && adding ? { tapType: 'clearance' } : {}),
		...settings,
	};
}

const basicInputs: Record<string, OperationInput> = {
	extrusion: {
		summary: 'Extrudes closed areas of a sketch, or planar faces, straight along their normal.',
		fields: {
			profile: '{ "sketch": id, "at": [x, y] } takes the area with this point in it (or a list of points); "region": number or "all": true instead of at; nothing when the sketch has one area. { "face": … } takes a planar face. Or a list of these.',
			depth: 'How far, more than 0.',
			...operationFields,
			reverse: 'By default (false) a cut goes against the normal of the sketch, which is into the body from a sketch on its face, and everything else goes along the normal. true turns either around, but not offset.',
			direction: 'one (default), symmetric: depth to each side, or two: depth one way and depth2 the other.',
			depth2: 'With direction two.',
			offset: 'Starts this far from the sketch, along its normal, whatever reverse and operation are. Negative for the other side of the sketch.',
			taperAngle: 'Degrees; taperAngle2 for the second side.',
		},
		needed: [['profile', 'sources'], ['depth']],
		notes: 'The normal of a sketch on XY is +Z, on XZ -Y, on YZ +X, and on a face it points out of the body; add_sketch returns it.',
		example: [
			{ op: 'add_sketch', as: 'base', plane: 'XY', geometry: [{ rect: { from: [0, 0], to: [60, 40] } }, { circle: { center: [30, 20], radius: 6 } }] },
			{ op: 'add_feature', as: 'plate', kind: 'extrusion', profile: { sketch: '$base', at: [5, 5] }, depth: 10 },
			{ op: 'add_sketch', as: 'top', plane: { face: { body: '$plate', normal: 'Z' } }, geometry: [{ rect: { from: [2, 2, 10], to: [12, 12, 10] } }] },
			{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$top', at: [7, 7, 10] }, depth: 4, operation: 'cut' },
		],
		base: () => ({ sketch: null, region: null, sources: [], operation: 'new', target: null, reverse: false, depth: 10 }),
		translate: async (input, refs, current) => ({
			...without(input, 'profile'), ...await solidOperation(input, refs, current),
			...(input.profile === undefined ? {} : { sources: await refs.profile(input.profile) }),
		}),
	},
	revolution: {
		summary: 'Revolves closed areas of a sketch, or planar faces, around an axis.',
		fields: {
			profile: 'As for extrusion. It must not cross the axis.',
			axis: 'X, Y or Z of the part; { "sketch": id, "line": name or id }; { "edge": … } or a round { "face": … } by a ref or a filter.',
			angle: 'Degrees; a full turn when left out.',
			...operationFields,
			direction: 'one (default), symmetric: angle to each side, or two: angle and angle2.',
		},
		needed: [['profile', 'sources'], ['axis']],
		notes: 'To draw the section of a part around Z, sketch on XZ: x is the radius and y is the height.',
		example: [
			{ op: 'add_sketch', as: 'section', plane: 'XZ', geometry: [{ polyline: { points: [[0, 0], [20, 0], [20, 5], [8, 5], [8, 30], [0, 30]], closed: true } }] },
			{ op: 'add_feature', kind: 'revolution', profile: { sketch: '$section' }, axis: 'Z' },
		],
		base: () => ({ sources: [], axis: { kind: 'global', axis: 'Z' }, extent: 'full', direction: 'one', angle: 360, angle2: 0, operation: 'new', target: null }),
		translate: async (input, refs, current) => ({
			...without(input, 'profile'), ...await solidOperation(input, refs, current),
			...(input.angle !== undefined && input.extent === undefined ? { extent: 'partial' } : {}),
			...(input.profile === undefined ? {} : { sources: await refs.profile(input.profile) }),
			...(input.axis === undefined ? {} : { axis: await refs.revolveAxis(input.axis) }),
		}),
	},
	primitive: {
		summary: 'A box, cylinder, cone, sphere, torus, coil or gear, without a sketch.',
		fields: {
			shape: '{ "type": "box", "length": along X, "width": along Y, "height" }; cylinder: diameter, height; cone: diameter, topDiameter, height; sphere: radius; torus: majorRadius, minorRadius; '
				+ 'coil: coilType (revolution_pitch, revolution_height, height_pitch, spiral), diameter, revolutions, pitch, height, coilAngle (degrees the coil widens by, negative narrows), sectionSize, section (circular, square), clockwise; '
				+ 'gear: gearType (spur, helical, herringbone, internal, rack, bevel), module, teeth, width, bore, pressureAngle, helix; or gearType pulley for a timing belt: '
				+ `belt (${Object.keys(beltProfiles).join(', ')}), teeth, width of the toothed rim, bore, flanges (none, both, start, end) with flangeHeight and flangeThickness, groovePlay (backlash: extra groove width, half of it on each side of the belt\'s tooth and under it; 0 by default, 0.2 suits a printed pulley); or gearType belt for a timing belt around that pulley, with its profile: `
				+ 'mate { gear: the operation of the pulley, position: degrees to the second pulley }, teeth of the belt, mateTeeth of the second pulley, width, groovePlay (makes its teeth narrower and lower in the same way, on top of that of the pulleys; a negative one makes the whole belt larger by half of it all around, to cut a slot that holds the belt: use it with operation cut); the distance between the axes follows from the teeth. '
				+ 'The second pulley is gearType pulley with mate { gear: the operation of the belt, position: 0 }: it takes its place, belt and teeth from it. '
				+ 'boreType is round, keyway (keyWidth, keyDepth) or d_flat (flatDepth).',
			at: '[x, y, z] of the part: the middle of the base, or the center of a sphere or a torus. The origin by default. Takes expressions.',
			plane: 'What it stands on: XY (default, up along +Z), XZ (along +Y) or YZ (along +X).',
			face: 'Or the face it stands on: a ref or a filter. Then at is a point on it, in numbers.',
			...operationFields,
		},
		needed: [['shape']],
		example: [
			box(60, 40, 10),
			{ op: 'add_feature', kind: 'primitive', shape: { type: 'cylinder', diameter: 16, height: 20 }, at: [0, 0, 10], operation: 'join' },
		],
		base: ({ shape }) => {
			const type = isFields(shape) ? shape.type : undefined;
			if (typeof type !== 'string' || type === 'pipe' || !Object.hasOwn(primitiveNames, type)) throw new Error('shape has a type: box, cylinder, cone, sphere, torus, coil or gear.');
			const tool = type as PrimitiveTool;
			return {
				support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], planePoint: [0, 0, 0], operation: 'new', target: null,
				shape: {
					type, ...Object.fromEntries(dimensionKeys(tool).map(key => [key, defaultDimension(tool, key)])),
					...(tool === 'coil' ? { coilType: 'revolution_pitch', section: 'circular', clockwise: false, reverseDirection: false } : {}),
					...(tool === 'gear' ? { gearType: 'spur', hand: 'right', boreType: 'round', pitchType: 'module', belt: 'gt2_2m', flanges: 'none' } : {}),
				},
			};
		},
		translate: async (input, refs, current) => {
			const raw = { ...without(input, 'at', 'face'), ...await solidOperation(input, refs, current) };
			const { at } = input;
			if (at !== undefined && !(Array.isArray(at) && at.length === 3)) throw new Error('at is [x, y, z] in the part.');
			if (input.face !== undefined) {
				const { face } = await refs.face(input.face);
				if (!Array.isArray(at) || !at.every(Number.isFinite)) throw new Error('On a face, at is a point of the part in numbers.');
				return { ...raw, support: face, plane: undefined, planePoint: undefined, point: at };
			}
			if (typeof raw.plane === 'string') {
				const axis = sectionPlanes.find(name => name === (raw.plane as string).toUpperCase());
				if (!axis) throw new Error('plane is XY, XZ or YZ.');
				raw.plane = { axis, offset: 0 };
			}
			if (at === undefined && raw.plane === undefined) return raw;
			const plane = (raw.plane ?? current.plane) as DatumPlane | SketchPlane | undefined;
			if (!plane) {
				if (!(at as unknown[]).every(Number.isFinite)) throw new Error('On a face, at is a point of the part in numbers.');
				return { ...raw, point: at };
			}
			const frame = 'axis' in plane ? datumFrame(plane) : plane;
			const local = at === undefined ? current.planePoint as number[] ?? [0, 0, 0] : planePoint(frame, at as unknown[]);
			// The coordinates on the plane are what places it: the point follows them.
			const [u, v, height] = local.map(value => typeof value === 'number' ? value : 0);
			const normal = planeNormal(frame);
			return { ...raw, support: null, plane, planePoint: local, point: sketchPoint(frame, [u, v]).map((value, axis) => value + normal.getComponent(axis) * height) };
		},
	},
	hole: {
		summary: 'Drills holes into a face: plain, counterbored, countersunk, for a metric screw or tapped.',
		fields: {
			face: 'The planar face to drill into, by a ref or a filter: { "body": 1, "normal": "Z" }. May be left out with points of a sketch on that face.',
			at: 'The center as a point of the part: [x, y, z], in numbers. When the face moves, the hole goes with it.',
			points: 'Or centers from a sketch: { "sketch": id, "points": ["c1.center", …] }; without points, every point that stands alone.',
			diameter: 'Of a plain hole.',
			depth: 'Goes through everything when left out.',
			drillPoint: 'flat (default) or angle, with tipAngle.',
			counterboreDiameter: 'With counterboreDepth makes a counterbore.',
			countersinkDiameter: 'With countersinkAngle makes a countersink.',
			tapType: 'plain (default); clearance for a screw of metric size and fit (close, normal, loose); tapped for a thread of size and pitch, with fullThreadDepth or threadDepth.',
			size: 'Metric size: 3 for M3.',
			pitch: 'Of the thread, such as 0.5 for M3.',
		},
		needed: [['face', 'points', 'position'], ['at', 'points', 'position']],
		example: [
			box(60, 40, 10),
			{ op: 'add_feature', kind: 'hole', face: { body: '$block', normal: 'Z' }, at: [20, 10, 10], diameter: 5 },
			{ op: 'add_sketch', as: 'centers', plane: { face: { body: '$block', normal: 'Z' } }, geometry: [{ point: [-20, 10, 10] }, { point: [-20, -10, 10] }] },
			{ op: 'add_feature', kind: 'hole', points: { sketch: '$centers' }, diameter: 4, depth: 6, counterboreDiameter: 8, counterboreDepth: 2 },
		],
		base: () => ({ settings: { ...defaultHoleSettings } }),
		translate: async (input, refs, current) => {
			const raw = without(input, 'at', 'points', 'settings', ...holeKeys);
			let face: FacePick | undefined;
			if (input.points !== undefined) {
				if (input.at !== undefined) throw new Error('Give at or points.');
				raw.position = { kind: 'points', points: await refs.sketchPoints(input.points) };
				if (input.face === undefined && !current.face) face = await refs.sketchFace((input.points as Fields).sketch as number);
				if (!face && input.face === undefined && !current.face) throw new Error('This sketch is not on a face. Say which face to drill into.');
			}
			if (input.face !== undefined) face = await refs.face(input.face);
			if (face) Object.assign(raw, { face: face.face, target: input.target === undefined ? face.body : await refs.body(input.target) });
			const entry = face?.face ?? current.face as FacePick['face'] | undefined;
			if (input.at !== undefined) raw.position = { kind: 'face', center: await refs.onFace(entry!, input.at), references: [] };
			const settings = holeSettings(input, !current.face);
			return { ...raw, ...(Object.keys(settings).length ? { settings } : {}) };
		},
	},
	fillet: {
		summary: 'Rounds edges.',
		fields: {
			edges: `Edges: ${pick}. { "body": 1, "face": ref } takes the edges around a face.`,
			radius: 'The radius.',
			parameters: 'Instead of radius: { "type": "variable", "startRadius", "endRadius" }, { "type": "asymmetric", "offset1", "offset2" } or { "type": "chord", "length" }.',
			tangentChain: 'true (default) goes on along edges that run on smoothly.',
			cornerType: 'rolling_ball (default) or setback.',
		},
		needed: [['edges'], ['radius', 'parameters']],
		notes: 'Fillet the largest radii first, and late in the timeline.',
		example: [box(60, 40, 10), { op: 'add_feature', kind: 'fillet', edges: { body: '$block', parallelTo: 'Z' }, radius: 5 }],
		base: () => ({ edges: [], parameters: { type: 'constant', radius: 1 }, tangentChain: true, cornerType: 'rolling_ball' }),
		translate: async (input, refs) => ({
			...without(input, 'radius'),
			...(input.edges === undefined ? {} : { edges: await refs.edges(input.edges) }),
			...(input.radius === undefined ? {} : { parameters: { type: 'constant', radius: input.radius } }),
		}),
	},
	chamfer: {
		summary: 'Cuts edges at an angle.',
		fields: {
			edges: `Edges: ${pick}.`,
			distance: 'From the edge, on both faces.',
			distance2: 'On the second face, if it differs.',
			angle: 'Or the angle in degrees from the first face.',
			tangentChain: 'true (default) goes on along edges that run on smoothly.',
			cornerType: 'miter (default), chamfer, blend or smooth_blend.',
		},
		needed: [['edges'], ['distance', 'parameters']],
		example: [box(60, 40, 10), { op: 'add_feature', kind: 'chamfer', edges: { body: '$block', face: { normal: 'Z' } }, distance: 1 }],
		base: () => ({ edges: [], parameters: { type: 'equal_distance', distance: 1 }, tangentChain: true, cornerType: 'miter' }),
		translate: async (input, refs) => {
			const { distance, distance2, angle } = input;
			if (distance === undefined && (distance2 !== undefined || angle !== undefined)) throw new Error('Give distance too.');
			if (distance2 !== undefined && angle !== undefined) throw new Error('Give distance2 or angle.');
			return {
				...without(input, 'distance', 'distance2', 'angle'),
				...(input.edges === undefined ? {} : { edges: await refs.edges(input.edges) }),
				...(distance === undefined ? {} : {
					parameters: distance2 !== undefined ? { type: 'two_distances', distance1: distance, distance2 }
						: angle !== undefined ? { type: 'distance_angle', distance, angle } : { type: 'equal_distance', distance },
				}),
			};
		},
	},
	shell: {
		summary: 'Hollows a body out, and opens the faces given.',
		fields: {
			faces: `Faces to take away: ${pick}. Without any, the body is hollow and closed.`,
			thickness: 'Of the walls.',
			direction: 'inside (default) keeps the outer size; outside, or both with insideThickness and outsideThickness.',
			target: 'The body; that of the faces by default.',
		},
		needed: [['thickness', 'insideThickness', 'outsideThickness']],
		example: [box(60, 40, 20), { op: 'add_feature', kind: 'shell', faces: { body: '$block', normal: 'Z' }, thickness: 2 }],
		base: () => ({ faces: [], direction: 'inside', insideThickness: 1, outsideThickness: 1, tangentChain: true }),
		translate: async (input, refs, current) => {
			const { thickness } = input;
			const direction = input.direction ?? current.direction;
			const faces = input.faces === undefined || (Array.isArray(input.faces) && !input.faces.length) ? undefined : await refs.faces(input.faces);
			const target = input.target !== undefined ? await refs.body(input.target) : faces ? faces[0].body : current.target === undefined ? await refs.target() : undefined;
			const other = faces?.find(({ body }) => body !== (target ?? current.target));
			if (other) throw new Error(`faces are of one body, and one of them is of body ${other.body}.`);
			return {
				...without(input, 'thickness'), ...(target === undefined ? {} : { target }), ...(faces ? { faces: faces.map(({ face }) => face) } : {}),
				...(thickness === undefined || direction === 'outside' ? {} : { insideThickness: thickness }),
				...(thickness === undefined || direction === 'inside' ? {} : { outsideThickness: thickness }),
			};
		},
	},
	combine: {
		summary: 'Joins bodies, cuts them out of one, or keeps what they have in common.',
		fields: {
			target: 'The body that stays.', tools: 'Ids of the other bodies.', operation: 'join (default), cut or intersect.',
			keepTools: 'true leaves the other bodies as they are.', offset: 'With cut: the gap left around them.',
		},
		needed: [['target'], ['tools']],
		example: [
			box(60, 40, 10), { op: 'add_feature', as: 'pin', kind: 'primitive', shape: { type: 'cylinder', diameter: 10, height: 30 } },
			{ op: 'add_feature', kind: 'combine', target: '$block', tools: ['$pin'], operation: 'cut', offset: 0.2 },
		],
		base: () => ({ tools: [], operation: 'join', offset: 0, keepTools: false }),
		translate: async (input, refs) => ({
			...input, ...(input.target === undefined ? {} : { target: await refs.body(input.target) }), ...(input.tools === undefined ? {} : { tools: await refs.bodies(input.tools) }),
		}),
	},
	move: {
		summary: 'Moves and turns bodies or faces, or makes a moved copy of bodies.',
		fields: {
			bodies: 'Ids of bodies.', faces: `Or faces: ${pick}.`, translation: '[x, y, z]', rotation: '[x, y, z] in degrees around the axes through pivot.',
			pivot: '[x, y, z]; the origin by default.', createCopy: 'true leaves the bodies and moves a copy.',
		},
		needed: [['bodies', 'faces'], ['translation', 'rotation']],
		example: [box(20, 20, 20), { op: 'add_feature', kind: 'move', bodies: ['$block'], translation: [40, 0, 0], rotation: [0, 0, 45], pivot: [0, 0, 0], createCopy: true }],
		base: () => ({ object: 'bodies', bodies: [], faces: [], pivot: [0, 0, 0], translation: [0, 0, 0], rotation: [0, 0, 0], createCopy: false }),
		translate: async (input, refs) => ({ ...input, ...without(await selection(input, refs), 'features') }),
	},
	mirror: {
		summary: 'Mirrors bodies, faces or operations.',
		fields: { ...selectionFields, plane: 'XY, XZ or YZ; { "construction": id }; or a planar face by a ref or { "face": filter }.', ...kept },
		needed: [['bodies', 'features', 'faces'], ['plane']],
		example: [
			box(60, 40, 10), { op: 'add_feature', as: 'hole', kind: 'hole', face: { body: '$block', normal: 'Z' }, at: [20, 0, 10], diameter: 6 },
			{ op: 'add_feature', kind: 'mirror', features: ['$hole'], plane: 'YZ' },
		],
		base: () => ({ ...emptySelection }),
		translate: async (input, refs) => ({ ...input, ...await selection(input, refs), ...(input.plane === undefined ? {} : { plane: await refs.mirrorPlane(input.plane) }) }),
	},
	rectangular_pattern: {
		summary: 'Repeats bodies, faces or operations in a row or a grid.',
		fields: {
			...selectionFields, axis1: 'X, Y or Z, -X and so on, three numbers, or { "edge": … }.', quantity1: 'How many, with the original.', spacing1: 'From one to the next.',
			axis2: 'For a grid, with quantity2 and spacing2.', direction1: 'one_direction (default) or symmetric; direction2 too.', ...kept,
			skip: 'Copies to leave out, by their places along axis1 and axis2: [[1, 0], [2, 1]]. The original is [0, 0].',
		},
		needed: [['bodies', 'features', 'faces'], ['axis1'], ['quantity1'], ['spacing1']],
		example: [
			box(60, 40, 10), { op: 'add_feature', as: 'hole', kind: 'hole', face: { body: '$block', normal: 'Z' }, at: [-20, -10, 10], diameter: 5 },
			{ op: 'add_feature', kind: 'rectangular_pattern', features: ['$hole'], axis1: 'X', quantity1: 3, spacing1: 20, axis2: 'Y', quantity2: 2, spacing2: 20 },
		],
		base: () => ({ ...emptySelection, direction1: 'one_direction', quantity1: 2, spacing1: 10, direction2: 'one_direction', quantity2: 1, spacing2: 0, suppression: false, suppressedIndices: [] }),
		translate: async (input, refs) => ({
			...without(input, 'skip'), ...await selection(input, refs), ...skippedCopies(input, true),
			...(input.axis1 === undefined ? {} : { axis1: await refs.patternDirection(input.axis1, 'axis1') }),
			...(input.axis2 === undefined ? {} : { axis2: await refs.patternDirection(input.axis2, 'axis2') }),
		}),
	},
	circular_pattern: {
		summary: 'Repeats bodies, faces or operations around an axis.',
		fields: {
			...selectionFields, axis: 'X, Y or Z of the part; { "through": [x, y, z], "direction": "Z" }; { "edge": … } or a round { "face": … }.', quantity: 'How many, with the original.',
			distribution: 'full (default): evenly around; partial: over totalAngle; symmetric: totalAngle to both sides.', totalAngle: 'Degrees.', ...kept, ...skipped,
		},
		needed: [['bodies', 'features', 'faces'], ['axis'], ['quantity']],
		example: [
			{ op: 'add_feature', as: 'disc', kind: 'primitive', shape: { type: 'cylinder', diameter: 60, height: 8 } },
			{ op: 'add_feature', as: 'hole', kind: 'hole', face: { body: '$disc', normal: 'Z' }, at: [22, 0, 8], diameter: 5 },
			{ op: 'add_feature', kind: 'circular_pattern', features: ['$hole'], axis: 'Z', quantity: 6 },
		],
		base: () => ({ ...emptySelection, distribution: 'full', totalAngle: 180, quantity: 3, suppression: false, suppressedIndices: [] }),
		translate: async (input, refs) => ({
			...without(input, 'skip'), ...await selection(input, refs), ...skippedCopies(input), ...(input.axis === undefined ? {} : { axis: await refs.turnAxis(input.axis) }),
			...(input.totalAngle !== undefined && input.distribution === undefined ? { distribution: 'partial' } : {}),
		}),
	},
	path_pattern: {
		summary: 'Repeats bodies, faces or operations along curves.',
		fields: {
			...selectionFields, path: '{ "sketch": id, "curves": [names or ids] }, all of its curves without curves; { "body": 1, … } for edges; or { "construction": id } for a spline.', quantity: 'How many, with the original.',
			spacing: 'Along the path.', startType: 'distance (default) with startDistance, or fraction with startFraction from 0 to 1.', distribution: 'one_direction (default) or symmetric.',
			orientation: 'identical (default), or path_direction to turn with the path.', flipDirection: 'true goes the other way.', ...kept, ...skipped,
		},
		needed: [['bodies', 'features', 'faces'], ['path'], ['quantity'], ['spacing']],
		example: [
			{ op: 'add_feature', as: 'post', kind: 'primitive', shape: { type: 'cylinder', diameter: 4, height: 10 } },
			{ op: 'add_sketch', as: 'track', plane: 'XY', geometry: [{ arc: { from: [0, 0], through: [30, 30], to: [60, 0] }, as: 'bow' }] },
			{ op: 'add_feature', kind: 'path_pattern', bodies: ['$post'], path: { sketch: '$track', curves: ['bow'] }, quantity: 4, spacing: 20 },
		],
		base: () => ({
			...emptySelection, path: [], tangentChain: true, quantity: 4, spacing: 10, startType: 'distance', startDistance: 0, startFraction: 0,
			distribution: 'one_direction', orientation: 'identical', suppression: false, suppressedIndices: [],
		}),
		translate: async (input, refs) => ({ ...without(input, 'skip'), ...await selection(input, refs), ...skippedCopies(input), ...(input.path === undefined ? {} : { path: await refs.path(input.path) }) }),
	},
};

/** Every operation that an agent can add. */
export const featureInputs: Record<string, OperationInput> = { ...basicInputs, ...solidInputs, ...surfaceInputs, ...sheetInputs };

/** What an operation is called here: a Base Flange is kept as an extrusion. */
export const inputKind = (feature: Feature): string => feature.kind === 'extrusion' && feature.sheet ? 'base_flange' : feature.kind;

export const operationKinds = Object.keys(featureInputs);

/** The fields an operation cannot do without. */
export function checkNeeded(kind: string, input: Fields): void {
	const missing = featureInputs[kind].needed.filter(group => !group.some(key => input[key] !== undefined));
	if (missing.length) throw new Error(`${kind} needs ${missing.map(group => group.filter(key => key in featureInputs[kind].fields).join(' or ')).join(', and ')}.`);
}

/** What an agent gave for an operation, as the operation keeps it. An operation that is not described takes its own fields only. */
export async function translateInput(kind: string, input: Fields, refs: References, current: Fields): Promise<Fields> {
	return Object.hasOwn(featureInputs, kind) ? featureInputs[kind].translate(input, refs, current) : input;
}
