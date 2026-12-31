import { defaultStitchTolerance } from '../modelProtocol';
import { operationFields, pick, solidOperation, type OperationInput } from './operationInput';
import type { PartOperation } from './protocol';
import { isFields, type Fields, type References } from './references';
import { pathField, railsField, sweepFields } from './solidInputs';

const curveFields = { sketch: 'The sketch with the curves. They need not close.', curves: 'Names or ids of curves that join end to end; all of its curves when left out.' };
const sheetFields = { bodies: 'Ids of whole surfaces.', faces: `Or single faces: ${pick}.` };

/** Curves of one sketch. Another sketch comes with curves of its own. */
async function curveChain(input: Fields, refs: References, current: Fields): Promise<Fields> {
	if (input.sketch === undefined && input.curves === undefined) return {};
	const sketch = refs.sketchId(input.sketch ?? current.sketch);
	return { sketch, curves: await refs.curves(sketch, input.curves, 'a surface') };
}

const profileFields = { ...curveFields, profile: `In place of sketch: body edges and splines in space that join end to end. Edges as ${pick}; a spline as { "construction": id }.` };

/** Curves of one sketch, or body edges and splines of the construction in their place. */
async function profileChain(input: Fields, refs: References, current: Fields): Promise<Fields> {
	if (input.profile === undefined) {
		const chain = await curveChain(input, refs, current);
		return chain.sketch !== undefined && current.profile !== undefined ? { ...chain, profile: undefined } : chain;
	}
	if (input.sketch !== undefined || input.curves !== undefined) throw new Error('Give either sketch or profile.');
	const profile = await refs.path(input.profile);
	if (profile.some(item => item.kind === 'sketch')) throw new Error('profile takes body edges and splines: give curves of a sketch as sketch.');
	return { profile, sketch: null, curves: [] };
}

/** Surfaces, and single faces of others. */
async function sheets(input: Fields, refs: References): Promise<Fields> {
	if (input.bodies === undefined && input.faces === undefined) return {};
	const bodies = input.bodies === undefined ? [] : await refs.bodies(input.bodies);
	const faces = input.faces === undefined || (Array.isArray(input.faces) && !input.faces.length) ? [] : await refs.faces(input.faces);
	return { bodies, faces: faces.filter(({ body }) => !bodies.includes(body)) };
}

const onlyBodies = async (input: Fields, refs: References): Promise<Fields> => ({ ...input, ...(input.bodies === undefined ? {} : { bodies: await refs.bodies(input.bodies) }) });

/** The sides of a patch: a path each, with how the patch meets the surface there. */
async function patchSides(value: unknown, refs: References): Promise<Fields[]> {
	const sides: Fields[] = [];
	for (const entry of Array.isArray(value) ? value : [value]) {
		if (!isFields(entry)) throw new Error('boundary lists curves of sketches, edges and splines.');
		const { continuity, weight, ...path } = entry;
		for (const ref of await refs.path(path)) sides.push({ ...ref, ...(continuity === undefined ? {} : { continuity }), ...(weight === undefined ? {} : { weight }) });
	}
	return sides;
}

const line = (as: string, plane: unknown, from: number[], to: number[]) => ({ op: 'add_sketch', as, plane, geometry: [{ line: { from, to } }] }) as PartOperation;
/** An open sheet in the plane XZ, 40 wide and 20 high. */
const sheet: PartOperation[] = [line('base', 'XY', [0, 0], [40, 0]), { op: 'add_feature', as: 'sheet', kind: 'surface_extrusion', sketch: '$base', depth: 20 }];
/** A tube of four walls without a top and a bottom. */
const tube: PartOperation[] = [
	{ op: 'add_sketch', as: 'outline', plane: 'XY', geometry: [{ rect: { center: [0, 0], width: 40, height: 30 } }] },
	{ op: 'add_feature', as: 'walls', kind: 'surface_extrusion', sketch: '$outline', depth: 20 },
];
const caps: PartOperation[] = [
	{ op: 'add_feature', as: 'floor', kind: 'patch', boundary: [{ body: '$walls', parallelTo: 'X', near: [0, -15, 0] }, { body: '$walls', near: [0, 15, 0] }, { body: '$walls', near: [-20, 0, 0] }, { body: '$walls', near: [20, 0, 0] }] },
];

export const surfaceInputs: Record<string, OperationInput> = {
	surface_extrusion: {
		summary: 'A surface: curves of a sketch extruded along its normal.',
		fields: { ...curveFields, depth: 'How far, more than 0.', reverse: 'true goes against the normal.', direction: 'one (default), symmetric, or two with depth2.', depth2: 'With direction two.', offset: 'Starts this far from the sketch, along its normal, whatever reverse is. Negative for the other side.' },
		needed: [['sketch'], ['depth']],
		example: sheet,
		base: () => ({ curves: [], depth: 10, reverse: false }),
		translate: async (input, refs, current) => ({ ...input, ...await curveChain(input, refs, current) }),
	},
	surface_revolution: {
		summary: 'A surface: curves of a sketch, or body edges and splines, turned around an axis.',
		fields: { ...profileFields, axis: 'As for revolution.', angle: 'Degrees; a full turn when left out.', direction: 'one (default), symmetric, or two with angle2.' },
		needed: [['sketch', 'profile'], ['axis']],
		example: [
			{ op: 'add_sketch', as: 'side', plane: 'XZ', geometry: [{ arc: { from: [20, 0], through: [30, 20], to: [20, 40] } }] },
			{ op: 'add_feature', kind: 'surface_revolution', sketch: '$side', axis: 'Z' },
		],
		base: () => ({ curves: [], extent: 'full', direction: 'one', angle: 360, angle2: 0 }),
		translate: async (input, refs, current) => ({
			...input, ...await profileChain(input, refs, current), ...(input.angle !== undefined && input.extent === undefined ? { extent: 'partial' } : {}),
			...(input.axis === undefined ? {} : { axis: await refs.revolveAxis(input.axis) }),
		}),
	},
	surface_loft: {
		summary: 'A surface through chains of curves, one after another.',
		fields: { profiles: `A list in order, two or more; each is ${pathField}`, rails: railsField },
		needed: [['profiles']],
		example: [
			line('low', 'XY', [0, 0], [40, 0]),
			{ op: 'add_sketch', as: 'high', plane: { axis: 'XY', offset: 20 }, geometry: [{ arc: { from: [0, 0], through: [20, 10], to: [40, 0] } }] },
			{ op: 'add_feature', kind: 'surface_loft', profiles: [{ sketch: '$low' }, { sketch: '$high' }] },
		],
		base: () => ({ profiles: [] }),
		translate: async (input, refs) => {
			const { profiles } = input;
			const rails = input.rails === undefined ? {} : { rails: Array.isArray(input.rails) && !input.rails.length ? [] : await refs.path(input.rails) };
			if (profiles === undefined) return { ...input, ...rails };
			if (!Array.isArray(profiles) || profiles.length < 2) throw new Error('profiles lists two or more chains of curves.');
			const chains: unknown[] = [];
			for (const profile of profiles) chains.push(await refs.path(profile));
			return { ...input, ...rails, profiles: chains };
		},
	},
	surface_sweep: {
		summary: 'A surface: curves of a sketch, or body edges and splines, swept along a path.',
		fields: { ...profileFields, path: pathField, ...sweepFields },
		needed: [['sketch', 'profile'], ['path']],
		example: [
			{ op: 'add_sketch', as: 'route', plane: 'XZ', geometry: [{ arc: { from: [0, 0], through: [30, 12], to: [60, 0] } }] },
			line('section', 'YZ', [-10, 0], [10, 0]),
			{ op: 'add_feature', kind: 'surface_sweep', sketch: '$section', path: { sketch: '$route' } },
		],
		base: () => ({ curves: [], path: [], chainSelection: true, orientation: 'perpendicular', twist: 0, endScale: 1 }),
		translate: async (input, refs, current) => ({ ...input, ...await profileChain(input, refs, current), ...(input.path === undefined ? {} : { path: await refs.path(input.path) }) }),
	},
	patch: {
		summary: 'A surface that closes a loop of curves.',
		fields: {
			boundary: `The curves of the loop, in any order: ${pathField} Each entry may have continuity: g0 (default) touches the surface at that edge, g1 is tangent to it, g2 goes on with its curvature; and weight.`,
		},
		needed: [['boundary']],
		example: [...tube, ...caps],
		base: () => ({ boundary: [] }),
		translate: async (input, refs) => ({ ...input, ...(input.boundary === undefined ? {} : { boundary: await patchSides(input.boundary, refs) }) }),
	},
	ruled: {
		summary: 'Strips of straight lines from edges, curves of sketches or splines in space.',
		fields: {
			edges: pathField, mode: 'normal (default) goes square to the surface at the edge, tangent goes on along it, direction goes along axis. A sketch curve or a spline takes only direction.', distance: 'How far; below zero the other way.',
			angle: 'Tilts the strip, in degrees.', axis: 'With mode direction: as for revolution.', alternate: 'true takes the other face at an edge between two.',
		},
		needed: [['edges'], ['distance']],
		example: [...sheet, { op: 'add_feature', kind: 'ruled', edges: { body: '$sheet', near: [20, 0, 20] }, mode: 'normal', distance: 10 }],
		base: () => ({ edges: [], mode: 'normal', distance: 10, angle: 0 }),
		translate: async (input, refs) => ({
			...input, ...(input.edges === undefined ? {} : { edges: await refs.path(input.edges) }), ...(input.axis === undefined ? {} : { axis: await refs.revolveAxis(input.axis) }),
			...(input.axis !== undefined && input.mode === undefined ? { mode: 'direction' } : {}),
		}),
	},
	stitch: {
		summary: 'Joins surfaces along their edges into one. Surfaces that enclose a space become a solid.',
		fields: { bodies: 'Ids, two or more.', tolerance: `The widest gap to close; ${defaultStitchTolerance} by default.` },
		needed: [['bodies']],
		example: [...tube, ...caps, { op: 'add_feature', kind: 'stitch', bodies: ['$walls', '$floor'] }],
		base: () => ({ bodies: [], tolerance: defaultStitchTolerance }),
		translate: onlyBodies,
	},
	unstitch: {
		summary: 'Takes faces of a surface or a solid apart into surfaces of their own.',
		fields: sheetFields,
		needed: [['bodies', 'faces']],
		example: [...tube, { op: 'add_feature', kind: 'unstitch', faces: { body: '$walls', normal: 'X' } }],
		base: () => ({ bodies: [], faces: [] }),
		translate: async (input, refs) => ({ ...input, ...await sheets(input, refs) }),
	},
	reverse_normal: {
		summary: 'Turns surfaces over, for thicken and offset_surface to go the other way.',
		fields: { bodies: 'Ids.' },
		needed: [['bodies']],
		example: [...sheet, { op: 'add_feature', kind: 'reverse_normal', bodies: ['$sheet'] }],
		base: () => ({ bodies: [] }),
		translate: onlyBodies,
	},
	thicken: {
		summary: 'Makes a solid wall of surfaces or faces.',
		fields: { ...sheetFields, thickness: 'Along the normal; below zero against it.', symmetric: 'true puts half on each side.', ...operationFields },
		needed: [['bodies', 'faces'], ['thickness']],
		example: [...sheet, { op: 'add_feature', kind: 'thicken', bodies: ['$sheet'], thickness: 2 }],
		base: () => ({ bodies: [], faces: [], thickness: 1, symmetric: false, operation: 'new', target: null }),
		translate: async (input, refs, current) => ({ ...input, ...await solidOperation(input, refs, current), ...await sheets(input, refs) }),
	},
	trim: {
		summary: 'Cuts a surface with a tool and takes pieces of it away.',
		fields: {
			target: 'The surface.', tool: 'XY, XZ or YZ; { "construction": id }; { "body": id }; { "face": ref or filter }; or { "sketch": id, "curve": name }.',
			remove: 'Points on the pieces to take away: [[x, y, z], …].', extendTool: 'true (default) runs a face or a curve on past its ends.',
		},
		needed: [['tool'], ['remove']],
		example: [
			...sheet, { op: 'add_construction', as: 'cut', mode: 'offsetPlane', plane: 'YZ', offset: 25 },
			{ op: 'add_feature', kind: 'trim', target: '$sheet', tool: { construction: '$cut' }, remove: [[35, 0, 10]] },
		],
		base: () => ({ extendTool: true, remove: [] }),
		translate: async (input, refs, current) => {
			const change: Fields = {
				...input, ...(input.target !== undefined || current.target === undefined ? { target: await refs.target(input.target) } : {}),
				...(input.tool === undefined ? {} : { tool: await refs.places.tool(input.tool, 'tool') }),
			};
			if (input.remove !== undefined) change.remove = await refs.places.pieces({ ...current, ...change, remove: [] }, input.remove, 'remove');
			return change;
		},
	},
	extend: {
		summary: 'Runs a surface on past its open edges.',
		fields: { edges: `Open edges: ${pick}.`, distance: 'How far.', mode: 'natural (default) goes on with the shape of the surface, tangent goes straight on, perpendicular goes square to it.' },
		needed: [['edges'], ['distance']],
		example: [...sheet, { op: 'add_feature', kind: 'extend', edges: { body: '$sheet', near: [20, 0, 20] }, distance: 5 }],
		base: () => ({ edges: [], mode: 'natural', distance: 5 }),
		translate: async (input, refs) => ({ ...input, ...(input.edges === undefined ? {} : { edges: await refs.edges(input.edges) }) }),
	},
	untrim: {
		summary: 'Gives a surface back what was trimmed off: closes its holes, or restores its outline.',
		fields: { faces: `Faces: ${pick}.`, mode: 'all (default), internal for the holes, external for the outline.', edges: 'Or edges of the holes to close.' },
		needed: [['faces', 'edges']],
		example: [
			...sheet, { op: 'add_sketch', as: 'round', plane: 'XZ', geometry: [{ circle: { center: [20, 10], radius: 4 }, as: 'ring' }] },
			{ op: 'add_feature', kind: 'trim', target: '$sheet', tool: { sketch: '$round', curve: 'ring' }, remove: [[20, 0, 10]] },
			{ op: 'add_feature', kind: 'untrim', faces: { body: '$sheet' }, mode: 'internal' },
		],
		base: () => ({ faces: [], edges: [], mode: 'all' }),
		translate: async (input, refs) => {
			if (input.faces !== undefined && input.edges !== undefined) throw new Error('Give faces or edges.');
			return {
				...input, ...(input.faces === undefined ? {} : { faces: await refs.faces(input.faces), edges: [] }),
				...(input.edges === undefined ? {} : { edges: await refs.edges(input.edges), faces: [], mode: 'manual' }),
			};
		},
	},
	offset_surface: {
		summary: 'A new surface beside faces, everywhere at the same distance.',
		fields: { ...sheetFields, distance: 'Along the normal; below zero against it; 0 copies the faces.', tangentChain: 'true takes the faces that run on smoothly too.' },
		needed: [['bodies', 'faces'], ['distance']],
		example: [...sheet, { op: 'add_feature', kind: 'offset_surface', bodies: ['$sheet'], distance: 5 }],
		base: () => ({ bodies: [], faces: [], distance: 5, tangentChain: false }),
		translate: async (input, refs) => ({ ...input, ...await sheets(input, refs) }),
	},
	boundary_fill: {
		summary: 'Solids that fill the spaces which surfaces, bodies and planes enclose together.',
		fields: {
			tools: 'What encloses them, a list: { "body": id }, XY, XZ, YZ or { "construction": id }.', cells: 'A point inside each space to fill: [[x, y, z], …].',
			removeTools: 'true takes the bodies among the tools away.', ...operationFields,
		},
		needed: [['tools'], ['cells']],
		example: [
			...tube, { op: 'add_construction', as: 'lid', mode: 'offsetPlane', plane: 'XY', offset: 15 },
			{ op: 'add_feature', kind: 'boundary_fill', tools: [{ body: '$walls' }, 'XY', { construction: '$lid' }], cells: [[0, 0, 5]], removeTools: true },
		],
		base: () => ({ tools: [], cells: [], operation: 'new', target: null, removeTools: false }),
		translate: async (input, refs, current) => {
			const change: Fields = { ...input, ...await solidOperation(input, refs, current) };
			if (input.tools !== undefined) {
				const tools: unknown[] = [];
				for (const tool of Array.isArray(input.tools) ? input.tools : [input.tools]) tools.push(await refs.places.tool(tool, 'tools', false));
				change.tools = tools;
			}
			if (input.cells !== undefined) change.cells = await refs.places.pieces({ ...current, ...change, cells: [] }, input.cells, 'cells');
			return change;
		},
	},
};
