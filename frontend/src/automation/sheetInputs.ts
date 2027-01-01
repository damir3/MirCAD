import { defaultHemAngle, defaultSlotRelief, defaultTabCorners, maxTabs, sameEdgePick, type EdgePick } from '../modelProtocol';
import type { TabSlotDraft } from '../project';
import { defaultSheetRule, type Relief } from '../sheetRule';
import { pick, without, type OperationInput } from './operationInput';
import type { PartOperation } from './protocol';
import { isFields, onlyFields, type Fields, type References } from './references';

const fromRule = 'The rule\'s when left out or null.';
const tightSlots = 'Less than zero makes the slots tighter than what goes in, for a laser that burns away more than the sheets need to go together: the bodies then run into each other there, on purpose, and check finds that.';
const shared = {
	radius: `The inner radius of the bend. ${fromRule}`,
	kFactor: `Where in the thickness a bend keeps its length, from 0 (inside) to 1 (outside). ${fromRule}`,
	offsets: '[start, end]: how far the wall stays from the ends of its edge; [0, 0] by default.',
};
const sheetFace = `The flat face that stays where it is: one ref of find_geometry, or the one nearest to a point: { "body": 1, "near": [50, 30, 0] }. A direction alone often fits small faces at the corners too.`;
const wallEdges = `Straight edges of a large flat face of the sheet: ${pick}. The side matters, as an edge of the top face is another one than that of the bottom face below it. { "face": { "body": 1, "normal": "Z" }, "type": "line" } takes all straight edges around the top face, those of holes too.`;

/** A relief. One that was the rule's gets a usual size when only its shape is given; of another, what is left out stays. */
function relief(input: Fields, key: 'cornerRelief' | 'bendRelief', current: Fields): Fields {
	const value = input[key];
	if (value === undefined || value === null) return {};
	if (!isFields(value)) throw new Error(`${key} is { "shape": "none", "round" or "square", "size": 2 }, or null for the rule's.`);
	onlyFields(value, ['shape', 'size'], key);
	if (isFields(current[key])) return { [key]: value };
	const before: Relief = defaultSheetRule()[key];
	return { [key]: { shape: value.shape ?? before.shape, size: value.size ?? before.size } };
}

/** The corners of tabs or slots. What is left out stays, and `null` leaves them sharp. */
function shape(input: Fields, key: 'tabCorners' | 'slotRelief', size: 'size' | 'cutter'): Fields {
	const value = input[key];
	if (value === undefined) return {};
	if (value === null) return { [key]: { shape: 'none' } };
	if (!isFields(value)) throw new Error(`${key} is { "shape", "${size}" }, or null for sharp corners.`);
	onlyFields(value, ['shape', size], key);
	return { [key]: value };
}

const edges = async (input: Fields, refs: References): Promise<Fields> => input.edges === undefined ? {} : { edges: await refs.edges(input.edges) };
const face = async (input: Fields, refs: References): Promise<Fields> => input.face === undefined ? {} : { face: await refs.face(input.face) };

/** A plate 100 × 60, 2 thick. */
const plate: PartOperation[] = [
	{ op: 'add_sketch', as: 'base', plane: 'XY', geometry: [{ rect: { from: [0, 0], to: [100, 60] } }] },
	{ op: 'add_feature', as: 'plate', kind: 'base_flange', profile: { sketch: '$base' } },
];
const right = { body: '$plate', near: [100, 30, 2] };
const wall: PartOperation = { op: 'add_feature', as: 'wall', kind: 'flange', edges: right, length: 25 };
const unfold: PartOperation = { op: 'add_feature', as: 'flat', kind: 'unfold', face: { body: '$plate', near: [50, 30, 0] } };

/** The operations of the Sheet Metal workspace. */
export const sheetInputs: Record<string, OperationInput> = {
	base_flange: {
		summary: 'Sheet metal: a flat plate of a sketch, as thick as the sheet metal rule says. A sheet starts with this or with contour_flange.',
		fields: {
			profile: 'As for extrusion: the closed areas, with their holes.', thickness: `Of this plate alone. ${fromRule}`,
			reverse: 'true lays it on the other side of the sketch.',
		},
		needed: [['profile', 'sources']],
		notes: 'In the timeline it is an extrusion with sheet: "rule" or "own".',
		example: plate,
		base: () => ({ kind: 'extrusion', sketch: null, region: null, sources: [], operation: 'new', target: null, reverse: false, depth: defaultSheetRule().thickness, sheet: 'rule' }),
		translate: async (input, refs) => {
			const thickness = input.thickness === undefined ? input.depth : input.thickness;
			return {
				...without(input, 'profile', 'thickness', 'depth'), ...(input.profile === undefined ? {} : { sources: await refs.profile(input.profile) }),
				...(thickness === undefined ? {} : thickness === null ? { sheet: 'rule' } : { sheet: 'own', depth: thickness }),
			};
		},
	},
	contour_flange: {
		summary: 'Sheet metal: a sheet bent along an open chain of lines and arcs, such as an L, a U or a Z drawn from the side.',
		fields: {
			sketch: 'The sketch with the chain.', curves: 'Names or ids of its curves; all of them when left out.',
			length: 'How far the sheet goes along the normal of the sketch.', symmetric: 'true puts half of the length on each side.', reverse: 'true goes against the normal.',
			flip: 'By default the curves are the outer side of the sheet, so that sizes in the sketch are outer sizes. true puts the sheet on their other side.',
			thickness: fromRule, radius: `The inner radius of the bend at each corner. Arcs keep their own. ${fromRule}`,
		},
		needed: [['sketch'], ['length']],
		notes: 'Draw corners sharp: each one gets a bend. A closed outline cannot be laid flat.',
		example: [
			{ op: 'add_sketch', as: 'side', plane: 'XZ', geometry: [{ polyline: { points: [[0, 40], [0, 0], [60, 0], [60, 40]] } }] },
			{ op: 'add_feature', kind: 'contour_flange', sketch: '$side', length: 50 },
		],
		base: () => ({ curves: [], thickness: null, radius: null, length: 50, symmetric: false, flipSide: false, reverse: false }),
		translate: async (input, refs, current) => {
			const change = without(input, 'flip');
			const adding = current.sketch === undefined;
			if (input.sketch !== undefined || input.curves !== undefined) {
				change.sketch = refs.sketchId(input.sketch ?? current.sketch);
				change.curves = await refs.curves(change.sketch as number, input.curves, 'a sheet');
			}
			if (input.flip !== undefined && typeof input.flip !== 'boolean') throw new Error('flip is true or false.');
			if ((adding || input.flip !== undefined) && input.flipSide === undefined) {
				const outer = await refs.outerSide((change.sketch ?? current.sketch) as number, (change.curves ?? current.curves) as string[]);
				change.flipSide = Boolean(input.flip) !== outer;
			}
			return change;
		},
	},
	flange: {
		summary: 'Sheet metal: walls bent up from straight edges of a sheet. Walls of one operation meet at the corners, so give all edges round a box at once. That holds for the tips of its walls too: where lips on them would run into each other, they are mitered with the gap.',
		fields: {
			edges: wallEdges, length: 'The height of the wall, by measure.',
			measure: 'What length counts: outer (default) is the whole height from the outer side of the sheet, inner is from its inner side, wall is the straight piece alone.',
			angle: 'How far the wall turns from flat, from 5 to 180 degrees; 90 (default) stands up, more leans over the sheet.', radius: shared.radius,
			position: 'inside (default) keeps the outer size of the plate, outside puts the inner side of the wall at the edge, adjacent starts the bend at the edge.',
			flip: 'true bends to the other side of the sheet.', offsets: shared.offsets,
			gap: `Between walls that meet at a corner. ${fromRule}`, corner: `miter, overlap or open. ${fromRule}`,
			cornerRelief: `What is cut out where two bends meet: { "shape": "none", "round" or "square", "size": 2 }. ${fromRule}`,
			bendRelief: `The same at the ends of a bend that is shorter than its edge. ${fromRule}`,
		},
		needed: [['edges'], ['length']],
		notes: 'A wall goes to the side that its edges face: for walls that go up, take edges of the top face.',
		example: [...plate, { op: 'add_feature', as: 'walls', kind: 'flange', edges: { face: { body: '$plate', normal: 'Z' } }, length: 25 }],
		base: () => ({ edges: [], length: 20, measure: 'outer', angle: 90, radius: null, position: 'inside', flip: false, offsets: [0, 0], gap: null, corner: null, cornerRelief: null, bendRelief: null }),
		translate: async (input, refs, current) => ({ ...input, ...await edges(input, refs), ...relief(input, 'cornerRelief', current), ...relief(input, 'bendRelief', current) }),
	},
	hem: {
		summary: 'Sheet metal: edges folded back over the sheet, to be safe to touch and stiff.',
		fields: {
			edges: wallEdges,
			type: 'open (default) folds the edge flat over the sheet, twice the radius above it. flat lies right on the sheet. rolled is a round curl with no straight piece. teardrop goes round until the end of its straight piece meets the sheet. rope goes round a loop and down, with its straight piece on the sheet.',
			length: 'Of the straight piece; 10 by default. A rolled hem has none.', angle: 'Of a rolled hem alone: how far round it goes, from 180 to 345 degrees; 270 by default. With a small radius less fits, and the error says how much.',
			radius: `The inner radius. A flat hem does not use it. ${fromRule}`,
			position: 'inside (default) keeps the outer size of the sheet: the fold ends where the edge was. outside puts the inner side of the fold there, adjacent starts the bend at the edge.',
			flip: 'true folds to the other side.', offsets: shared.offsets, gap: `Between hems that meet at a corner. ${fromRule}`,
		},
		needed: [['edges']],
		notes: 'It folds to the side that the edges face. Hems that lie on the sheet stay 0.01 mm above it, so that they are not joined to it.',
		example: [...plate, { op: 'add_feature', kind: 'hem', edges: right, length: 10, radius: 1 }],
		base: () => ({ edges: [], type: 'open', length: 10, angle: defaultHemAngle, radius: null, position: 'inside', flip: false, offsets: [0, 0], gap: null }),
		translate: async (input, refs) => ({ ...input, ...await edges(input, refs) }),
	},
	bend: {
		summary: 'Sheet metal: bends a flat sheet along a line of a sketch on it.',
		fields: {
			sketch: 'A sketch on a flat face of the sheet, with a line from edge to edge.', curve: 'The line, by name or id, when the sketch has more curves.',
			angle: 'From 5 to 180 degrees; 90 by default.', radius: shared.radius, line: 'Where the line is in the bend: start, center (default) or end.',
			otherSide: 'By default the smaller part of the sheet turns. true turns the larger one.', flip: 'By default the sheet bends to the side that the sketch is on. true is the other way.',
			kFactor: shared.kFactor, body: 'The sheet; that of the face with the sketch by default.',
		},
		needed: [['sketch']],
		notes: 'The flat length stays the same.',
		example: [
			...plate, { op: 'add_sketch', as: 'fold', plane: { face: { body: '$plate', normal: 'Z' } }, geometry: [{ line: { from: [40, 0, 2], to: [40, 60, 2] } }] },
			{ op: 'add_feature', kind: 'bend', sketch: '$fold', angle: 90 },
		],
		base: () => ({ angle: 90, radius: null, kFactor: null, line: 'center', otherSide: false, flip: false }),
		translate: async (input, refs, current) => {
			const change: Fields = { ...input };
			if (input.sketch !== undefined || input.curve !== undefined) {
				const sketch = refs.sketchId(input.sketch ?? current.sketch);
				const lines = await refs.curves(sketch, input.curve, 'a bend');
				if (lines.length !== 1) throw new Error(`A bend takes one line, and sketch ${sketch} has ${lines.length} curves. Say which with curve.`);
				Object.assign(change, { sketch, curve: lines[0] });
				if (input.body === undefined && input.sketch !== undefined) change.body = (await refs.sketchFace(sketch))?.body ?? await refs.target(current.body);
			}
			if (input.body !== undefined) change.body = await refs.target(input.body);
			return change;
		},
	},
	tab_slot: {
		summary: 'Sheet metal: tabs on straight edges of a sheet, and slots for them in the walls that the edges face, so that sheets find their place and lock before they are welded or folded. The sheets are bodies of this part, or walls of one body, such as those at the corner of a box.',
		fields: {
			edges: `Edges where a large flat face of the sheet meets the narrow side that faces the wall: ${pick}. One edge for each side of the sheet, as both edges of a narrow side stand for the same tabs.`,
			wall: 'The flat face that the tabs go through, one for all of the edges: a ref of find_geometry or a filter. The nearest face that an edge faces when left out or null.',
			make: 'both (default), tabs for the tabs alone, or slots for the slots alone.',
			layout: 'tabs (default), with room between them, or fingers over all of the edge, with gaps as wide as the fingers, as in a box joint.',
			ends: 'With fingers, what is at both ends of the edge: gaps (default) or fingers. Sheets that meet at a corner get one of each.',
			count: `How many tabs on each edge, up to ${maxTabs}. When left out or null, one for about every 15 thicknesses, or fingers about 5 thicknesses wide.`,
			width: 'Of a tab along the edge. When left out or null, up to 5 thicknesses. Not for fingers, which get theirs from their number.',
			offsets: '[start, end]: lengths at the ends of each edge that stay free of tabs; [0, 0] by default. The answer gives the start of each edge.',
			protrusion: 'How far the tabs come out at the far side of the wall: 0 (default) is flush, less than 0 leaves them inside. The tip of a tab that leans is flush with one of its edges.',
			clearance: `Between a tab and its slot, on every side, measured along the wall. ${tightSlots} ${fromRule}`,
			tabCorners: 'The two corners at the tip of a tab, to put it in with ease: { "shape": "none" (default), "chamfer" or "fillet", "size": 1 }. size is the distance of the chamfer or the radius of the fillet, up to half of the width and the whole length of the tab.',
			slotRelief: 'For slots cut with a milling cutter, which leaves corners round: { "shape": "none" (default, for a laser), "dogbone" or "rounded", "cutter": 2 }. cutter is its diameter, no more than the slot is wide. dogbone cuts a circle into each corner. rounded makes the slot longer by half of the cutter at each end, and round there.',
		},
		needed: [['edges']],
		notes: 'The sheet has to touch the wall or stay a little off it, and not run into it. It may lean, down to 30° between the two: the slots then get wider by themselves, as sheets are cut square to their faces. Its edge has to run along the wall. Make bends first: an edge with tabs is no longer one edge for a flange. Walls of one body need a clearance. '
			+ 'The answer has the tabs, slots, angles and warnings under tabSlots. In the timeline, joints holds the edges with their walls.',
		example: [
			...plate, { op: 'add_sketch', as: 'rib', plane: { axis: 'XZ', offset: 30 }, geometry: [{ rect: { from: [20, 2], to: [80, 42] } }] },
			{ op: 'add_feature', as: 'shelf', kind: 'base_flange', profile: { sketch: '$rib' } },
			{ op: 'add_feature', kind: 'tab_slot', edges: { body: '$shelf', near: [50, 30, 2] } },
		],
		base: () => ({ joints: [], make: 'both', layout: 'tabs', ends: 'gaps', count: null, width: null, offsets: [0, 0], protrusion: 0, clearance: null, tabCorners: defaultTabCorners(), slotRelief: defaultSlotRelief() }),
		translate: async (input, refs, current) => {
			const fingers = (input.layout ?? current.layout) === 'fingers';
			if (fingers && input.width !== undefined && input.width !== null) throw new Error('Fingers have no width of their own: it follows from count and the length of the edge. Leave width out, or set layout to "tabs".');
			if (!fingers && input.ends === 'fingers') throw new Error('ends is for fingers: set layout to "fingers" too.');
			const change = { ...without(input, 'edges', 'wall'), ...shape(input, 'tabCorners', 'size'), ...shape(input, 'slotRelief', 'cutter') };
			if (input.edges === undefined && input.wall === undefined) return change;
			const before = current.joints as TabSlotDraft['joints'];
			const edges: EdgePick[] = input.edges === undefined ? before.map(({ edge }) => edge) : await refs.edges(input.edges);
			const wall = input.wall === undefined || input.wall === null ? null : await refs.face(input.wall, 'wall');
			// An edge that stays keeps its wall, unless another is given or null asks for the nearest.
			const kept = (edge: EdgePick) => input.wall === undefined ? before.find(joint => sameEdgePick(joint.edge, edge))?.wall ?? null : wall;
			return { ...change, joints: edges.map(edge => ({ edge, wall: kept(edge) })) };
		},
	},
	cross_slot: {
		summary: 'Sheet metal: slots half way into sheets that run through each other, so that they slide together, as the dividers of a box or the ribs of a grid do.',
		fields: {
			bodies: 'Ids of two or more sheets. All crossings between them get slots: for a grid give all of its sheets at once.',
			flip: 'The first sheet, and all that stand like it, is cut from above and those that cross it from below. true swaps them. The answer gives the direction that counts as up.',
			clearance: `Between a sheet and its slot, on each side. ${tightSlots} ${fromRule}`,
			slotRelief: 'For slots cut with a milling cutter: as for tab_slot.',
		},
		needed: [['bodies']],
		notes: 'Make the sheets run through each other first, as flat plates where they cross and at 30° or more to each other. Away from 90° the slots get wider by themselves. Each needs to be a body of its own. For a T, where one sheet ends at the other, use tab_slot. '
			+ 'The answer has the crossings with their angles, slots and warnings under crossSlots.',
		example: [
			{ op: 'add_sketch', as: 'long', plane: 'XZ', geometry: [{ rect: { from: [0, 0], to: [100, 40] } }] },
			{ op: 'add_feature', as: 'first', kind: 'base_flange', profile: { sketch: '$long' } },
			{ op: 'add_sketch', as: 'short', plane: { axis: 'YZ', offset: 50 }, geometry: [{ rect: { from: [-40, 0], to: [40, 40] } }] },
			{ op: 'add_feature', as: 'second', kind: 'base_flange', profile: { sketch: '$short' } },
			{ op: 'add_feature', kind: 'cross_slot', bodies: ['$first', '$second'] },
		],
		base: () => ({ bodies: [], flip: false, clearance: null, slotRelief: defaultSlotRelief() }),
		translate: async (input, refs) => ({
			...input, ...shape(input, 'slotRelief', 'cutter'), ...(input.bodies === undefined ? {} : { bodies: await refs.bodies(input.bodies) }),
		}),
	},
	unfold: {
		summary: 'Sheet metal: lays bends of a sheet flat where it stands, to cut across them. refold bends it back with the cuts.',
		fields: {
			face: sheetFace, bends: `Only some of the bends: a round face of each, as ${pick}. null, as by default, is all of them.`, kFactor: shared.kFactor,
		},
		needed: [['face']],
		notes: 'Cut straight through the sheet, with a cut that is square to it. Then add refold.',
		example: [...plate, wall, unfold],
		base: () => ({ bends: null, kFactor: null }),
		translate: async (input, refs) => ({
			...input, ...await face(input, refs),
			...(input.bends === undefined || input.bends === null ? {} : { bends: await refs.faces(input.bends, 'bends') }),
		}),
	},
	refold: {
		summary: 'Sheet metal: bends a sheet back as it was before an unfold, with all that was cut since.',
		fields: { unfold: 'The id of the unfold; the one that is not bent back yet by default.' },
		needed: [],
		example: [
			...plate, wall, unfold,
			{ op: 'add_sketch', as: 'slot', plane: { face: { body: '$plate', normal: 'Z' } }, geometry: [{ circle: { center: [97, 30, 2], radius: 5 } }] },
			{ op: 'add_feature', kind: 'extrusion', profile: { sketch: '$slot', at: [97, 30, 2] }, depth: 5, operation: 'cut' },
			{ op: 'add_feature', kind: 'refold', unfold: '$flat' },
		],
		base: () => ({}),
		translate: async (input, refs, current) => input.unfold === undefined && current.unfold !== undefined ? input : { ...input, ...refs.unfolded(input.unfold) },
	},
	flat_pattern: {
		summary: 'Sheet metal: the sheet laid flat beside the model, to be cut out. It gives its size and its bends, and export_model writes it as DXF.',
		fields: { face: `${sheetFace} Bends are up or down as seen from it.`, kFactor: shared.kFactor, offset: '[x, y]: moves it from where it goes by itself, beside the model.' },
		needed: [['face']],
		notes: 'It follows the model. It is no body of the part: it has no mass, and no operation changes it. Add it after the operations that shape the sheet.',
		example: [...plate, wall, { op: 'add_feature', kind: 'flat_pattern', face: { body: '$plate', near: [50, 30, 0] } }],
		base: () => ({ kFactor: null, offset: [0, 0] }),
		translate: async (input, refs) => ({ ...input, ...await face(input, refs) }),
	},
};

/** How the operations go together, and what is not one of them: the rule, nests and files. */
export const sheetGuide = {
	summary: 'Parts bent of sheet: a rule with thickness and bend radius, walls and bends, flat patterns with bend tables, and parts laid out on a sheet, as DXF.',
	steps: [
		'Set the rule first: { "op": "set_sheet_rule", "material": "steel", "thickness": 1.5, "radius": 2 }. Every operation takes its values from there, so that one change of the rule changes the whole part.',
		'Start the sheet with base_flange, a flat plate, or contour_flange, a section bent along lines. Add walls with flange, folded edges with hem, and folds along a line with bend. Join sheets that meet with tab_slot, after the bends, and sheets that run through each other with cross_slot.',
		'Cut holes with hole or an extrusion with operation "cut". A sketch on a wall has axes of its own: give its points as [x, y, z] of the part. Compare the volume after a cut, as one that misses the sheet is no error. To cut across a bend, unfold the sheet, cut, and refold it.',
		'Keep one thickness throughout: shell, pull, thicken and the like make a body that cannot be laid flat.',
		'Add flat_pattern. The answer has its size, the bends and warnings: tell the user about the warnings, also those of tab_slot and cross_slot. A DXF has the outline on the layer OUTLINE and the bend lines on BEND_UP and BEND_DOWN.',
		'To cut several parts from one sheet, add_nest lays flat patterns out on it.',
	],
	set_sheet_rule: {
		form: '{ "op": "set_sheet_rule", and some of the fields below }. In place of a number, text is an expression: "wall". A part gets a rule with these defaults along with its first sheet metal operation.',
		thickness: '2 by default.', radius: 'The inner radius of bends, 2.', kFactor: '0.44. It depends on the material and the tools: ask the user when flat sizes matter.', gap: 'Between walls at a corner, 1.',
		clearance: 'Between a tab and its slot, on every side, 0.1. It may be less than zero, for sheets that hold each other tight. Without kerf it also has to make up for what a laser burns away: half of its cut on each side of the slot, and as much off the tab. With kerf it does not. It depends on the laser and the sheet: ask the user when the fit matters.',
		kerf: 'How wide the laser cuts, 0 by default. DXF files of flat patterns and nests then have outlines moved by half of it, outwards, and inwards in holes, so that parts come out as drawn. The model, the sizes in the answers and the nests stay as they are. Ask the user: it depends on the laser, and its software may do the same, which would count it twice.',
		material: 'What the sheets are made of, as in set_material: "brushed-aluminum" by default, null for none. New sheets get it, and those that had the material of the rule change with it. It sets the look and the mass, not the radius or the K factor. set_material still changes a single body.',
		corner: 'miter (default), overlap or open.', cornerRelief: '{ "shape": "none", "round" or "square", "size": 2 }, where two bends meet; none by default.', bendRelief: 'The same at the ends of a bend.',
	},
	nest: {
		add_nest: '{ "op": "add_nest", "as", "name", "parts": [{ "pattern": id of a flat_pattern, "quantity": 4 }], "size": [width, height], "gap", "margin", "turns" }. It makes a sketch beside the model with the parts on the sheet. '
			+ 'Without parts it takes each flat pattern once. The sheet is 250 × 250, gap between parts and margin along its sides 1, and turns by steps of a quarter by default; half and none are for sheets with a grain.',
		edit_nest: '{ "op": "edit_nest", "id", and the fields to change }. Without any, it lays the parts out anew: do that when get_document or an edit says that a nest is outdated.',
		answer: 'How many parts lie on the sheet, how much of it they use, and which are left over. Lay those out on another sheet with a second add_nest.',
		limits: 'Up to 500 parts of one thickness on one sheet.',
	},
	files: 'export_model with a path that ends in .dxf writes a flat pattern or a nest, and .csv the bend table of a flat pattern. item says which, when there are more.',
	example: [
		{ op: 'set_parameter', name: 'wall', expression: 1.5 }, { op: 'set_sheet_rule', thickness: 'wall', radius: 1.5 },
		...plate,
		{ op: 'add_feature', as: 'walls', kind: 'flange', edges: { face: { body: '$plate', normal: 'Z' } }, length: 25 },
		{ op: 'add_feature', as: 'pattern', kind: 'flat_pattern', face: { body: '$plate', near: [50, 30, 0] } },
		{ op: 'add_nest', parts: [{ pattern: '$pattern', quantity: 4 }], size: [300, 250] },
	] satisfies PartOperation[],
};
