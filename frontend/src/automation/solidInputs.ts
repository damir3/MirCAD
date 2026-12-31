import { faceIndex } from '../modelInputs';
import { defaultCellGridSettings, defaultEmbossSettings, type FacePick, type ThreadReference } from '../modelProtocol';
import type { CellGridCellSource } from '../project';
import { threadCatalogVersion, threadEntries, threadEntryForWall, threadFits, threadSeries, type ThreadFit, type ThreadSeries } from '../threadCatalog';
import { threadError, type ThreadSettings } from '../threadParameters';
import { nearFarEnd, faceShapes } from './geometryQuery';
import { box, operationFields, pick, solidOperation, without, type OperationInput } from './operationInput';
import { planeForms, pointForms } from './places';
import type { PartOperation } from './protocol';
import { isTriple, type Fields, type References } from './references';

const curveForms = '{ "sketch": id, "curves": [names or ids] }, all of its curves without curves; or edges by refs or a filter: { "body": 1, … }';
/** The curves that a surface starts from. */
export const curvesField = `${curveForms}. A list joins them.`;
export const pathField = `${curveForms}; or { "construction": id } for a spline in space, made with add_construction and fitSpline. A list joins them.`;
export const railsField = `Optional independent guides, up to 16: ${curveForms}; or { "construction": id } for a spline in space. Each selected curve is one rail and must intersect every profile.`;
export const sweepFields = {
	chainSelection: 'true (default) goes on along what runs on smoothly.',
	orientation: 'perpendicular (default) turns the profile with the path; parallel keeps it as it was drawn.',
	twist: 'Degrees from the start to the end.', endScale: 'The size at the end: 1 (default) keeps it.',
};
const cuttingTool = 'XY, XZ or YZ; { "construction": id }; { "body": id }; { "face": ref or filter }; or { "sketch": id, "curve": name }.';

/** The faces of one body, as operations on that body keep them. */
async function facesOfOne(value: unknown, refs: References): Promise<{ target: number; faces: FacePick['face'][] }> {
	const faces = await refs.faces(value);
	const other = faces.find(({ body }) => body !== faces[0].body);
	if (other) throw new Error(`faces are of one body, and these are of ${faces[0].body} and ${other.body}.`);
	return { target: faces[0].body, faces: faces.map(({ face }) => face) };
}

const threadKeys = ['series', 'fit', 'diameterOffset', 'modeled', 'left', 'offset', 'length'];
const plainSize = (value: string) => value.toLowerCase().replace(/[x*]/g, '×').replace(/\s+/g, '');

/** A thread of the catalog by its size as people write it: M10, M10x1.25, 1/4-20 UNC, G 1/2, Tr 20x4. */
function threadSize(size: unknown, internal: boolean, series?: unknown): string {
	if (series !== undefined && !(typeof series === 'string' && Object.hasOwn(threadSeries, series))) throw new Error(`series is one of: ${Object.keys(threadSeries).join(', ')}.`);
	const wanted = typeof size === 'number' ? `m${size}` : typeof size === 'string' ? plainSize(size) : '';
	const lists = (series ? [series as ThreadSeries] : Object.keys(threadSeries) as ThreadSeries[]).map(name => threadEntries(name, internal));
	for (const entries of lists) {
		const found = entries.find(({ id, label }) => plainSize(id) === wanted || plainSize(label) === wanted) ?? entries.find(({ label }) => plainSize(label).split('×')[0] === wanted);
		if (found) return found.id;
	}
	const known = (series ? lists[0] : threadEntries('iso_coarse', internal)).map(({ label }) => label);
	throw new Error(`There is no thread ${JSON.stringify(size)}${series ? ` in ${String(series)}` : ''} for ${internal ? 'a hole' : 'the outside'}. ${series ? 'It has' : 'Metric coarse ones'}: ${known.join(', ')}.${series ? '' : ` Other series: ${Object.keys(threadSeries).slice(1).join(', ')}.`}`);
}

/** The walls to thread, each with its side, and with the end that the thread starts from. */
async function threadWalls(value: unknown, start: unknown, refs: References): Promise<ThreadReference[]> {
	if (start !== undefined && !isTriple(start)) throw new Error('start is a point near the end to start from, three numbers.');
	const walls: ThreadReference[] = [];
	for (const wall of await refs.faces(value)) {
		const body = await refs.shape(wall.body);
		const index = faceIndex(body, wall.face);
		const shape = body.mesh && faceShapes({ ...body, mesh: body.mesh })[index];
		if (!shape || (shape.type !== 'cylinder' && shape.type !== 'cone')) throw new Error('A thread goes on cylindrical and conical faces: { "body": 1, "type": "cylinder", "side": "inside" }.');
		const internal = shape.side === 'inside';
		const { slope } = body.roundSurfaces![index]!;
		// A tapered thread starts from where a mating part comes on: the wide end of a hole, the narrow one of a pipe.
		const reverse = start ? nearFarEnd(body.mesh!, index, shape.axis!, start) : internal ? slope > 0 : slope < 0;
		walls.push({ ...wall, reverse, internal });
	}
	return walls;
}

const plate: PartOperation = box(60, 40, 10);

export const solidInputs: Record<string, OperationInput> = {
	loft: {
		summary: 'A solid through closed areas of sketches or planar faces, one after another.',
		fields: { profiles: 'A list in order, two or more; each as the profile of extrusion: { "sketch": id, "at": [x, y] } or { "face": … }.', rails: railsField, ...operationFields },
		needed: [['profiles', 'sources']],
		notes: 'Profiles with the same number of corners, begun at the same side, give the cleanest result.',
		example: [
			{ op: 'add_sketch', as: 'bottom', plane: 'XY', geometry: [{ rect: { center: [0, 0], width: 40, height: 40 } }] },
			{ op: 'add_sketch', as: 'top', plane: { axis: 'XY', offset: 30 }, geometry: [{ rect: { center: [0, 0], width: 20, height: 20 } }] },
			{ op: 'add_feature', kind: 'loft', profiles: [{ sketch: '$bottom' }, { sketch: '$top' }] },
		],
		base: () => ({ sources: [], operation: 'new', target: null }),
		translate: async (input, refs, current) => ({
			...without(input, 'profiles'), ...(input.rails === undefined ? {} : { rails: Array.isArray(input.rails) && !input.rails.length ? [] : await refs.path(input.rails) }), ...await solidOperation(input, refs, current), ...(input.profiles === undefined ? {} : { sources: await refs.profile(input.profiles) }),
		}),
	},
	sweep: {
		summary: 'Sweeps closed areas of a sketch, or planar faces, along a path.',
		fields: { profile: 'As for extrusion. It stands across the path, at its start.', path: pathField, ...sweepFields, ...operationFields },
		needed: [['profile', 'sources'], ['path']],
		notes: 'For a round bar or a tube, pipe needs no profile.',
		example: [
			{ op: 'add_sketch', as: 'route', plane: 'XZ', geometry: [{ line: { from: [0, 0], to: [0, 20] } }, { arc: { from: [0, 20], center: [15, 20], to: [15, 35], clockwise: true } }] },
			{ op: 'add_sketch', as: 'section', plane: 'XY', geometry: [{ rect: { center: [0, 0], width: 8, height: 4 } }] },
			{ op: 'add_feature', kind: 'sweep', profile: { sketch: '$section' }, path: { sketch: '$route' } },
		],
		base: () => ({ sources: [], path: [], chainSelection: true, orientation: 'perpendicular', twist: 0, endScale: 1, operation: 'new', target: null }),
		translate: async (input, refs, current) => ({
			...without(input, 'profile'), ...await solidOperation(input, refs, current),
			...(input.profile === undefined ? {} : { sources: await refs.profile(input.profile) }), ...(input.path === undefined ? {} : { path: await refs.path(input.path) }),
		}),
	},
	pipe: {
		summary: 'A round bar or a tube along a path.',
		fields: { path: pathField, diameter: 'Outside.', wall: 'Of a tube; a solid bar when left out.', chainSelection: sweepFields.chainSelection, ...operationFields },
		needed: [['path'], ['diameter']],
		example: [
			{ op: 'add_sketch', as: 'route', plane: 'XZ', geometry: [{ line: { from: [0, 0], to: [0, 20] } }, { arc: { from: [0, 20], center: [15, 20], to: [15, 35], clockwise: true } }] },
			{ op: 'add_feature', kind: 'pipe', path: { sketch: '$route' }, diameter: 10, wall: 1.5 },
		],
		base: () => ({ path: [], chainSelection: true, diameter: 10, wall: null, operation: 'new', target: null }),
		translate: async (input, refs, current) => ({ ...input, ...await solidOperation(input, refs, current), ...(input.path === undefined ? {} : { path: await refs.path(input.path) }) }),
	},
	split_body: {
		summary: 'Cuts bodies in two with a plane, a face, a curve of a sketch or another body.',
		fields: { bodies: 'Ids; the only body when left out.', tool: cuttingTool, extendTool: 'true (default) runs a face or a curve on past its ends.' },
		needed: [['tool']],
		notes: 'One piece keeps the id of the body. The others get ids of their own, which the result lists.',
		example: [plate, { op: 'add_feature', kind: 'split_body', bodies: ['$block'], tool: 'YZ' }],
		base: () => ({ bodies: [], extendTool: true }),
		translate: async (input, refs, current) => ({
			...input, ...(input.tool === undefined ? {} : { tool: await refs.places.tool(input.tool, 'tool') }),
			...(input.bodies !== undefined ? { bodies: await refs.bodies(input.bodies) } : (current.bodies as unknown[]).length ? {} : { bodies: [await refs.target()] }),
		}),
	},
	pull: {
		summary: 'Moves faces of a body along their normals, and the faces around them follow.',
		fields: { faces: `Faces: ${pick}.`, distance: 'Out of the body; below zero into it.' },
		needed: [['faces'], ['distance']],
		example: [plate, { op: 'add_feature', kind: 'pull', faces: { body: '$block', normal: 'X' }, distance: 5 }],
		base: () => ({ faces: [], distance: 1 }),
		translate: async (input, refs) => ({ ...input, ...(input.faces === undefined ? {} : { faces: await refs.faces(input.faces) }) }),
	},
	draft: {
		summary: 'Tilts faces, for a part to come out of its mold.',
		fields: {
			faces: `Faces of one body: ${pick}.`, neutralPlane: `Where the faces keep their place; the angle is from its normal: ${planeForms}`,
			angle: 'Degrees, up to 89.9; below zero the other way.', tangentChain: 'true (default) takes the faces that run on smoothly too.',
		},
		needed: [['faces'], ['neutralPlane'], ['angle']],
		example: [plate, { op: 'add_feature', kind: 'draft', faces: [{ body: '$block', normal: 'X' }, { body: '$block', normal: '-X' }], neutralPlane: 'XY', angle: 5 }],
		base: () => ({ faces: [], angle: 1, tangentChain: true }),
		translate: async (input, refs) => ({
			...input, ...(input.faces === undefined ? {} : await facesOfOne(input.faces, refs)),
			...(input.neutralPlane === undefined ? {} : { neutralPlane: await refs.places.neutralPlane(input.neutralPlane, 'neutralPlane') }),
		}),
	},
	thread: {
		summary: 'A standard thread on a cylinder or a cone: a bolt, or a hole that is there.',
		fields: {
			faces: 'Cylindrical or conical faces: refs, or a filter such as { "body": 1, "type": "cylinder", "side": "inside" }.',
			size: 'M10, M10x1.25, "1/4-20 UNC", "G 1/2", "1/2-14 NPT", "Tr 20x4", "1/2-10 ACME", "Tr 8x8 P2" (a lead screw of four starts), "SFU 1605" (a ball screw), "S 20x4", "Rd 20x1/8", or for bottles and their caps "PCO 1881", "28-400", "GL 45".', series: `To choose among: ${Object.keys(threadSeries).join(', ')}.`,
			fit: 'basic (default); 6g or 6h outside and 6H or 6G inside for metric threads; 2A, 3A, 2B, 3B for unified ones; custom with diameterOffset, a gap for 3D printing.',
			diameterOffset: 'With fit custom.', modeled: 'true (default) makes the real shape; false only marks the thread.', left: 'true for a left-hand thread.',
			start: 'A point near the end to start from: [x, y, z].', offset: 'From the start, zero or more.', length: 'All of the face when left out.',
		},
		needed: [['faces'], ['size', 'settings']],
		notes: 'The wall should have the diameter of the thread: its nominal size outside, and in a hole its tap drill. To drill and tap in one go, use hole with tapType tapped. '
			+ 'A bottle thread is a ridge on the neck or in the cap, and takes only a part of the wall: give offset and length, such as 1.7 and 6.5 for PCO 1881, 1.2 and 6.6 for 28-400, 1 and 8.7 for GL 45. '
			+ 'A thread begins where its cylinder does, so one cut after a chamfer leaves a thin lip there. Leave the chamfer out, thread the full cylinder, and cut the bevel last: a revolution with operation cut of a triangle over the edge. chamfer cannot take a threaded edge.',
		example: [
			{ op: 'add_feature', as: 'bolt', kind: 'primitive', shape: { type: 'cylinder', diameter: 10, height: 20 } },
			{ op: 'add_feature', kind: 'thread', faces: { body: '$bolt', type: 'cylinder' }, size: 'M10', start: [0, 0, 20], length: 12 },
		],
		base: () => ({ faces: [], settings: { catalog: threadCatalogVersion, designation: '', fit: 'basic', modeled: true, left: false, offset: 0, length: null } }),
		translate: async (input, refs, current) => {
			const { faces: value, size, start, series } = input;
			if (start !== undefined && value === undefined) throw new Error('Give faces along with start.');
			const faces = value === undefined ? undefined : await threadWalls(value, start, refs);
			const walls = faces ?? current.faces as ThreadReference[];
			const given = Object.fromEntries(threadKeys.filter(key => key !== 'series' && input[key] !== undefined).map(key => [key, input[key]]));
			const settings = {
				...input.settings as Fields | undefined, ...given, ...(size === undefined ? {} : { designation: threadSize(size, walls[0].internal, series) }),
				...(input.diameterOffset !== undefined && input.fit === undefined ? { fit: 'custom' } : {}),
			};
			// Numbers may still be expressions here. What a class or a size is wrong about shows without them.
			const next = { ...current.settings as Fields, ...settings, offset: 0, length: null } as unknown as ThreadSettings;
			const entry = threadEntryForWall(next.designation, walls[0].internal);
			const problem = next.fit === 'custom' ? undefined : threadError(next, walls);
			if (problem) {
				const fits = entry && threadFits(entry.series, walls[0].internal, walls.some(({ internal }) => internal !== walls[0].internal));
				throw new Error(fits && !fits.includes(next.fit as ThreadFit) ? `fit is one of ${fits.join(', ')} here.` : problem);
			}
			return { ...without(input, 'size', 'start', 'settings', ...threadKeys), ...(faces ? { faces } : {}), ...(Object.keys(settings).length ? { settings } : {}) };
		},
	},
	align: {
		summary: 'Moves bodies so that a place on them meets another place: a face to a face, a hole to a hole.',
		fields: {
			bodies: 'Ids of the bodies to move.', from: `A place on them: ${pointForms}. Or origin, X, Y, Z, XY, XZ, YZ.`, to: 'Where it goes, given the same way.',
			offset: '[x, y, z] along the axes of the target place; z is along its normal.', angle: 'Degrees around that normal.',
			flip: 'By default the normals point at each other, as of two faces that touch. true points them the same way.', createCopy: 'true leaves the bodies and moves a copy.',
		},
		needed: [['bodies'], ['from'], ['to']],
		example: [
			plate, { op: 'add_feature', as: 'pin', kind: 'primitive', shape: { type: 'cylinder', diameter: 8, height: 12 }, at: [80, 0, 0] },
			{ op: 'add_feature', kind: 'align', bodies: ['$pin'], from: { face: { body: '$pin', normal: '-Z' } }, to: { face: { body: '$block', normal: 'Z' } } },
		],
		base: () => ({ bodies: [], offset: [0, 0, 0], angle: 0, createCopy: false }),
		translate: async (input, refs) => ({
			...input, ...(input.bodies === undefined ? {} : { bodies: await refs.bodies(input.bodies) }),
			...(input.from === undefined ? {} : { from: await refs.places.alignSide(input.from, 'from') }), ...(input.to === undefined ? {} : { to: await refs.places.alignSide(input.to, 'to') }),
		}),
	},
	scale: {
		summary: 'Makes bodies larger or smaller.',
		fields: { bodies: 'Ids.', factor: '2 doubles the size.', xScale: 'Or a factor for each axis: xScale, yScale, zScale.', yScale: '', zScale: '', point: `What stays in place: ${pointForms}. The middle of the base of the first body when left out.` },
		needed: [['bodies'], ['factor', 'scaleFactor', 'xScale', 'yScale', 'zScale']],
		example: [plate, { op: 'add_feature', kind: 'scale', bodies: ['$block'], factor: 1.5, point: [0, 0, 0] }],
		base: () => ({ bodies: [], scaleType: 'uniform', scaleFactor: 1, xScale: 1, yScale: 1, zScale: 1 }),
		translate: async (input, refs) => {
			const { factor, point } = input;
			const single = factor ?? input.scaleFactor;
			const axes = ['xScale', 'yScale', 'zScale'].some(key => input[key] !== undefined);
			if (single !== undefined && axes) throw new Error('Give factor, or xScale, yScale and zScale.');
			return {
				...without(input, 'factor', 'point'), ...(input.bodies === undefined ? {} : { bodies: await refs.bodies(input.bodies) }),
				...(single !== undefined ? { scaleType: 'uniform', scaleFactor: single } : axes ? { scaleType: 'per_axis' } : {}),
				...(point === undefined ? {} : isTriple(point) ? { point, pointReference: undefined } : { point: undefined, pointReference: await refs.places.point(point, 'point') }),
			};
		},
	},
	remove: {
		summary: 'Takes bodies away, or takes faces away and closes the body over them: a hole, a fillet, a boss.',
		fields: { bodies: 'Ids of bodies.', faces: `Or faces: ${pick}.` },
		needed: [['bodies', 'faces', 'selection']],
		example: [
			plate, { op: 'add_feature', kind: 'hole', face: { body: '$block', normal: 'Z' }, at: [10, 0, 10], diameter: 6 },
			{ op: 'add_feature', kind: 'remove', faces: { body: '$block', type: 'cylinder' } },
		],
		base: () => ({ selection: [] }),
		translate: async (input, refs) => {
			const bodies = input.bodies === undefined ? [] : await refs.bodies(input.bodies);
			const faces = input.faces === undefined ? [] : await refs.faces(input.faces);
			return {
				...without(input, 'bodies', 'faces'),
				...(bodies.length + faces.length ? { selection: [...bodies.map(body => ({ kind: 'body', body })), ...faces.map(face => ({ kind: 'face', ...face }))] } : {}),
			};
		},
	},
	union: {
		summary: 'Joins one body to another. combine does the same for several, and cuts.',
		fields: { target: 'The body that stays.', source: 'The body that goes into it.' },
		needed: [['target'], ['source']],
		example: [
			plate, { op: 'add_feature', as: 'post', kind: 'primitive', shape: { type: 'cylinder', diameter: 10, height: 30 } },
			{ op: 'add_feature', kind: 'union', target: '$block', source: '$post' },
		],
		base: () => ({}),
		translate: async (input, refs) => ({
			...input, ...(input.target === undefined ? {} : { target: await refs.body(input.target) }), ...(input.source === undefined ? {} : { source: await refs.body(input.source) }),
		}),
	},
	cell_grid: {
		summary: 'Fills an area with cells, such as a honeycomb: cut through bodies, or raised.',
		fields: {
			profile: 'The area to fill: a closed area of a sketch, or a planar face, as for extrusion. Its holes stay solid.', targets: 'Ids of the bodies to cut; every body under the area when left out.',
			shape: 'hexagon (default), square, circle, triangle, polygon with sides, voronoi with seed and irregularity, or sketch with cell.',
			cellSize: 'Across a cell.', web: 'Of material between cells.', margin: 'Left along the outline.', cornerRadius: 'Of the cells.', angle: 'Turns the grid, in degrees.',
			depth: 'Of the cells; through everything when left out.', mode: 'cut (default), or raised with depth.', direction: 'along (default), reverse or symmetric.',
			clip: 'whole (default) leaves out cells that do not fit; free cuts them at the outline; snap sizes the grid to it.', keepOutClip: 'The same for the holes of the area.',
			anchor: `Where a cell has its middle: ${pointForms}`, cell: 'For shape sketch: { "sketch": id, "at": [x, y] }, with pitchX, pitchY, stagger, cellAngle and flip.',
		},
		needed: [['profile', 'sources']],
		notes: 'Hundreds of cells take long to build. Try a larger cellSize first.',
		example: [
			plate, { op: 'add_sketch', as: 'area', plane: { face: { body: '$block', normal: 'Z' } }, geometry: [{ rect: { from: [-25, -15, 10], to: [25, 15, 10] } }] },
			{ op: 'add_feature', kind: 'cell_grid', profile: { sketch: '$area', at: [0, 0, 10] }, targets: ['$block'], cellSize: 6, web: 1.5, direction: 'reverse' },
		],
		base: () => ({ sources: [], targets: [], ...structuredClone(defaultCellGridSettings) }),
		translate: async (input, refs) => {
			const { anchor, cell } = input;
			const reference = anchor === undefined ? undefined : await refs.places.point(anchor, 'anchor');
			let cellSource: CellGridCellSource | undefined;
			if (cell !== undefined) {
				const [source, ...rest] = await refs.profile(cell);
				if (source.kind !== 'sketch' || rest.length) throw new Error('cell is one closed area of a sketch: { "sketch": id, "at": [x, y] }.');
				cellSource = source;
			}
			return {
				...without(input, 'profile', 'anchor', 'cell'), ...(input.profile === undefined ? {} : { sources: await refs.profile(input.profile) }),
				...(input.targets === undefined ? {} : { targets: Array.isArray(input.targets) && !input.targets.length ? [] : await refs.bodies(input.targets) }),
				...(input.depth !== undefined && input.throughAll === undefined ? { throughAll: false } : {}),
				...(reference ? { anchorPoint: await refs.places.where(reference), anchorReference: reference.kind === 'position' ? undefined : reference } : {}),
				...(cellSource ? { cellSource, shape: 'sketch' } : {}),
			};
		},
	},
	emboss: {
		summary: 'Raises closed areas of a sketch, such as a sign or a text outline, from a face, or sinks them into it. The face may be round.',
		fields: {
			profile: 'Closed areas of one sketch, as for extrusion.', faces: `Faces of one body that they go on: ${pick}.`, effect: 'emboss (default) raises, deboss sinks.', depth: 'How far, 1 by default.',
			horizontal: 'Shifts them on the face along the X of the sketch; vertical along its Y.', vertical: '', angle: 'Turns them, in degrees.', flip: 'true puts them on the other side of a round face.',
			tangentChain: 'true (default) takes the faces that run on smoothly too.',
		},
		needed: [['profile', 'sources'], ['faces']],
		notes: 'Draw the sketch on a plane beside the face, or on the face. On a cylinder the areas are wrapped around it.',
		example: [
			{ op: 'add_feature', as: 'can', kind: 'primitive', shape: { type: 'cylinder', diameter: 40, height: 40 } },
			{ op: 'add_sketch', as: 'mark', plane: { axis: 'XZ', offset: 30 }, geometry: [{ rect: { center: [0, 20], width: 16, height: 8 } }] },
			{ op: 'add_feature', kind: 'emboss', profile: { sketch: '$mark' }, faces: { body: '$can', type: 'cylinder' }, depth: 1 },
		],
		base: () => ({ sources: [], faces: [], ...defaultEmbossSettings }),
		translate: async (input, refs) => {
			const sources = input.profile === undefined ? undefined : await refs.profile(input.profile);
			if (sources?.some(({ kind }) => kind !== 'sketch')) throw new Error('profile of emboss is of a sketch.');
			return { ...without(input, 'profile'), ...(sources ? { sources } : {}), ...(input.faces === undefined ? {} : await facesOfOne(input.faces, refs)) };
		},
	},
};
