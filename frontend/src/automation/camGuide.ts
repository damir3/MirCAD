import type { CamEditOperation } from './protocol';

const walls = '"outline" (the outline of the part seen from above), { "face": ref or filter } (all borders of a level face), { "edges": refs or filter }, { "loop": an edge } (the closed contour that goes on from it), or a list of these';
const roundHoles = '"all", { "diameter": 5, "through": true } or { "diameter": { "min": 4, "max": 6 } }, { "face": ref or filter } for a face in each hole, or a list of these. Only holes along the tool count: the answer lists them under holes of the setup';

/** How milling is set up, for `describe_operations`. */
export const camGuide = {
	summary: 'Milling in three axes, flat parts and free shapes: tools, setups and operations of Manufacture, for edit_cam, with simulate and export_gcode.',
	steps: [
		'Build the part first. A setup is one clamping of it: its stock, which way the spindle looks, and where the program has its zero.',
		'Make tools, a setup and its operations, in one edit_cam. Toolpaths are made in that edit: one that cannot be made refuses it and says why.',
		'Read the answer: the places of stock, part and holes in the program, and of each operation its lowest place, its time and its notes.',
		'simulate plays the program on the stock. It finds rapid moves through material, hits of the shank, the holder and fixtures, and cuts into the part, and tells how much material is left where. Correct what it finds. Material may be left on purpose, such as tabs, or the underside that another setup makes.',
		'Ask the user for the machine, the material and the clamping if you do not know them. Speeds of new tools are careful ones to start from, not ones for a material: say so, or set them.',
		'export_gcode writes the program for the control of the machine.',
	],
	order: 'Operations run in their order. Usual: face, adaptive or pocket to clear, pocket with rest for corners, drill, bore, chamfer, and last the contour that cuts the part free. A free shape: rough, rough again with rest and a smaller tool if much is left, contour for upright walls, then parallel for what is flat and waterline for what is steep. Keep those with the same tool together: every change of the tool takes time, or a file of its own.',
	tools: {
		add_tool: '{ "op": "add_tool", "as", "kind", "diameter", and what differs from usual values }. flat, ball and bull are end mills (bull has corner, the radius of its corners), vbit and countersink have angle and tip (the diameter of their flat end), drill has angle, tap has pitch.',
		sizes: 'mm from the tip up: cutLength is how far the flutes go, stickout how far the tool stands out of the holder, shank its diameter above the flutes, holder { "diameter", "length" }. They decide what the simulation finds, so take those of the real tool for deep cuts.',
		speeds: 'speed in rpm, feed and plunge in mm/min. An operation takes them over when it gets the tool: later changes of the tool leave its operations as they are. number is T in the program.',
	},
	setup: {
		part: 'The id of a part; the active one by default. bodies: ids, or "all" solids. fixtures: bodies of the part that stand around it, such as the jaws of a vise, which the tool must not hit.',
		stock: '{ "kind": "box", "side": 1, "top": 1, "bottom": 0 }: the box of the part with this much more around it, over it and under it. { "kind": "block", "x", "y", "z", "top": 1 }: a block of this size, with the part in its middle and top over it. { "kind": "cylinder", "diameter", "height", "top" }. { "kind": "body", "body": id }: another body of the part, such as what an earlier setup leaves.',
		up: 'Where the spindle is: Z (default), -Z, X, -X, Y or -Y of the part, or { "face": ref or filter } for a flat face that looks at it, with flip for the other way. turn: 0, 90, 180 or 270 degrees of X and Y about Z. onPart in the answer has the axes of the program on the part.',
		origin: '{ "of": "stock" or "part", "at": [-1, -1, 1] }: a place of that box, -1 low side, 0 middle and 1 high side along X, Y and Z of the program; this one, the front left corner of the top of the stock, is the default. Or a point of the part: { "snap": [x, y, z] }, { "face": … } for its middle or the axis of a round one, { "edge": …, "at": "center" }. Part coordinates.',
		offset: '54 to 59 for G54 to G59.',
		machine: 'Its name, or a control: grbl, fluidnc, linuxcnc, mach3, fanuc, haas. Or an object with what differs: { "control": "grbl", "name": "My router", "travel": { "x": 600, "y": 400, "z": 90 }, "maxSpeed": 24000 }. toolChange is files (a file for each tool), pause (M0) or code (M6, not for GRBL), retract is home or clearance, coolant is off, mist or flood. A new setup gets that of the last one, or else the first one of the user: ask which machine they have.',
		program: 'O in G-code, 1 to 7999, for Fanuc and Haas.',
	},
	operations: {
		common: '{ "op": "add_operation", "as", "setup", "kind", "tool", and the fields of the kind }. Also name, suppressed, speed (rpm), feeds { "cut", "plunge", "ramp" } (mm/min), heights, and after: the operation it comes after, null for the first place. Without numbers, passes fit the tool and speeds are its own. With another tool in edit_operation they are set anew.',
		heights: 'clearance, retract, top and bottom, each { "from", "offset" } or { "face": ref or filter, "offset" }; a number changes the offset alone. from is stockTop, stockBottom, modelTop or modelBottom (the part), for top and bottom also chosen (the level of what was chosen), and for the bottom of pockets and contours walls (where the walls there end, the default). An offset goes up, so { "bottom": { "from": "modelBottom", "offset": -0.5 } } cuts through. z in the answer is the place in the program.',
		face: { does: 'Cuts the top of the stock flat, down to the top of the part.', tools: 'flat, bull', fields: 'stepdown, stepover, angle (of the passes, from X), oneWay' },
		adaptive: {
			does: 'Clears pockets in thin layers with an even load, so that it can go deep. The best for roughing.', tools: 'flat',
			fields: 'geometry, stepover (the load: 10 to 25 % of the diameter), stepdown, leave (what stays on the walls, for a later pass), rampAngle (of the helix down), climb, rest',
		},
		pocket: { does: 'Clears pockets and windows along their walls, and finishes the walls.', tools: 'flat, bull', fields: 'geometry, stepdown, stepover, leave, climb, entry (helix, ramp or plunge), rampAngle, rest' },
		contour: {
			does: 'Goes along walls: around the part, or in a window.', tools: 'flat, bull, ball',
			fields: 'geometry, stepdown, leave, climb, entry (helix, ramp or plunge), rampAngle, lead (the radius of the arcs to the wall), flip (the other side of the wall), tabs: { "count": 4, "width": 6, "height": 2 } on every closed contour, which hold the part in the stock; null for none',
		},
		chamfer: { does: 'Breaks sharp edges, or cuts the chamfers that the part has.', tools: 'vbit, countersink', fields: 'geometry (of a chamfer in the part, its edges), width (of a sharp edge; the part keeps it sharp, so the simulation finds a gouge there. Model the chamfer instead), tipOffset (how far the tip goes below), climb, lead, flip' },
		drill: {
			does: 'Drills, taps or countersinks holes.', tools: 'drill, countersink, vbit, tap, flat',
			fields: 'holes, cycle: drill, peck (up out of the hole), chip (short breaks), tap or sink; peck (the depth of each), through (how far the full diameter goes out of holes that go through), width (the diameter a countersink makes; absent for that in the part)',
		},
		bore: { does: 'Mills holes that are wider than the tool, round and round on the way down.', tools: 'flat, bull', fields: 'holes, pitch (down in a turn), stepover, leave, climb, open (the diameter that was drilled before), through' },
		rough: {
			does: 'Clears the stock around and over a part of any shape, level by level, in thin layers with an even load. Level faces get a level of their own.', tools: 'flat, bull',
			fields: 'stepdown (between levels: what stays as steps for finishing), stepover (the load: 10 to 25 % of the diameter), leave (what stays everywhere, 0.3 by default), rampAngle, climb, rest: { "tool": that of an earlier rough } for what it left',
		},
		parallel: {
			does: 'Finishes a shape with straight passes that follow it up and down. For what is flatter than slope.', tools: 'ball, bull',
			fields: 'scallop (the height of the ridges that a ball leaves, 0.01 by default) or stepover (the distance of the passes; needed for a bull), slope (only where the part leans up to this many degrees from level, 45 by default; 90 for all), angle (of the passes, from X), oneWay, leave, tolerance (0.005), faces, rest: { "tool": a larger one } for where that did not fit',
		},
		waterline: {
			does: 'Finishes a shape around it at one height after another. For what is steeper than slope.', tools: 'ball, bull',
			fields: 'scallop or stepdown (the distance of the heights), slope (only where the part leans at least this much, 45 by default), climb, leave, tolerance, faces, rest',
		},
		shape: 'rough, parallel and waterline go by the whole part and never cut into it. Their bottom is modelBottom by default: raise it to what another setup or a contour makes. faces is "all" (default), { "face": ref or filter }, or a list: only these are finished. Give parallel and waterline the same slope, then they meet. Large parts with small ridges take a while: start with a larger scallop.',
		geometry: `${walls}. A pocket takes its floor, or the edges around a window in it. Of a pocket with islands the floor has all borders.`,
		holes: `${roundHoles}.`,
		rest: '{ "tool": an earlier, larger tool, "leave": what its operation left on the walls } clears only what that tool could not reach. null clears all. rough, parallel and waterline take only the tool.',
	},
	programs: {
		add_program: '{ "op": "add_program", "as", "setup", "path" } reads G-code that another program wrote, in the folders that get_status lists, to play it on the stock of a setup: with simulate and program: its id. The zero of the setup has to be that of the program, and its stock the real one. Also name, unit (mm or inch, when the program does not say it), and tools: [{ "number": 3, "tool": id }], what the program means by T3.',
		tools: 'Numbers that tools leaves out are found by the number and what comments say of the size; a tool that is missing is made after the comments. The answer has them all. cannotPlay says what is still to be chosen. Check sizes with the user: the file itself has only numbers.',
		check: 'notFollowed lists codes that MirCAD does not know, with their lines: the moves there may differ from those of the machine, except when they are harmless. MirCAD plays such a program, and cannot change it or write it again.',
	},
	editing: 'edit_tool, edit_setup, edit_operation and edit_program take the same fields and change only those given. move { "id", "after" } changes the order of operations in a setup or of setups, with null for the first place. delete takes the id of a setup, an operation, a program or a tool that none uses.',
	moments: 'simulate takes at: { "operation": id } for its end, { "line": number } for that of a line of a program from a file, { "time": seconds } or { "move": number }, and tells where the tool is then and how much stock there is.',
	example: [
		{ op: 'add_tool', as: 'mill', kind: 'flat', diameter: 6 },
		{ op: 'add_tool', as: 'drill', kind: 'drill', diameter: 5 },
		{ op: 'add_setup', as: 'top', name: 'Top', stock: { kind: 'box', side: 8, top: 0, bottom: 0 }, origin: { of: 'stock', at: [-1, -1, 1] }, machine: 'grbl' },
		{ op: 'add_operation', setup: '$top', kind: 'adaptive', tool: '$mill', geometry: { face: { normal: 'Z', near: [30, 20, 6] } } },
		{ op: 'add_operation', setup: '$top', kind: 'drill', tool: '$drill', holes: { diameter: 5 }, cycle: 'peck' },
		{ op: 'add_operation', setup: '$top', kind: 'contour', tool: '$mill', geometry: 'outline', tabs: { count: 4, width: 6, height: 2 } },
	] satisfies CamEditOperation[],
};
