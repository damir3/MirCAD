import { contentKey } from '../contentKey';
import type { Point3 } from '../modelProtocol';
import {
	hasHoles, hasWalls, heightNames, isFinish, isPocket, isShape, operationProblem, scallopWidth, toolFits, type CamOperation, type ChamferOperation, type ContourPick, type HeightRef,
	type HoleOperation, type PocketOperation, type RoughOperation, type WallOperation,
} from './camOperation';
import { toolKindLabels, toolShape, type CamTool } from './camTool';
import type { CamHole, CamWall, PartContours, PartSurface } from './partContours';
import { pathArea, pathContains, reversedPath, type Vertex } from './planarPath';
import type { SetupGeometry } from './setupGeometry';
import { packTool } from './toolpath';

/** What `cam/src/paths.rs` works out, in the coordinates of the program. */
export interface CamJob {
	tool: [number, number, number, number];
	feeds: { cut: number; plunge: number; ramp: number };
	heights: { clearance: number; retract: number };
	stepdown: number;
	work: {
		kind: 'face'; area: Vertex[]; top: number; bottom: number; stepover: number; angle: number; one_way: boolean;
	} | {
		kind: 'contour'; walls: { vertices: Vertex[]; closed: boolean; tabs?: number[] }[]; top: number; bottom: number; leave: number; climb: boolean;
		entry: 'helix' | 'ramp' | 'plunge'; angle: number; lead: number; tabs: { count: number; width: number; height: number } | null;
	} | {
		kind: 'drill'; holes: { x: number; y: number; top: number; bottom: number }[]; cycle: 'drill' | 'peck' | 'chip' | 'tap'; peck: number;
	} | {
		kind: 'pocket'; areas: { outer: Vertex[]; islands: Vertex[][] }[]; top: number; bottom: number; stepover: number; leave: number; climb: boolean;
		entry: 'helix' | 'ramp' | 'plunge'; angle: number; layers: boolean; rest: { diameter: number; leave: number; layers: EarlierLayers | null } | null;
	} | {
		kind: 'bore'; holes: { x: number; y: number; top: number; bottom: number; diameter: number }[]; pitch: number; stepover: number; leave: number; open: number; climb: boolean;
	} | {
		kind: 'rough'; stock: Vertex[]; top: number; bottom: number; stepover: number; leave: number; climb: boolean; angle: number;
		rest: { diameter: number; corner: number; leave: number; top: number; bottom: number; stepdown: number; stepover: number; climb: boolean } | null;
	} | (FinishJob & { kind: 'parallel'; stepover: number; angle: number; one_way: boolean }) | (FinishJob & { kind: 'waterline'; climb: boolean });
}

interface FinishJob {
	bottom: number;
	leave: number;
	slope: number;
	tolerance: number;
	scallop: number | null;
	/** What roughing left: all around, and between its levels. */
	over: { leave: number; step: number } | null;
	/** Of the triangles of the part. */
	only: [number, number][] | null;
	rest: { diameter: number; corner: number } | null;
}

/** What an operation comes to on the built part. */
export interface PlannedJob {
	/** One after the other they make the operation. `walls` says which of the contours each has. */
	jobs: { job: CamJob; walls: number[] }[];
	/** The part, which the jobs in three dimensions go by. */
	surface?: PartSurface;
	/** With the tool to their left. Around a pocket they come in the order of its `areas`. */
	walls: CamWall[];
	holes: CamHole[];
	/** The heights that are the same everywhere, in the program. */
	heights: Partial<Record<'clearance' | 'retract' | 'top' | 'bottom', number>>;
	/** Why there is no toolpath. */
	problems: string[];
	/** What is worth a look. */
	notes: string[];
}

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false });
const mm = (value: number) => `${number.format(value)} mm`;

/** How far the point of a tool goes below its full diameter. */
export function pointLength(tool: CamTool): number {
	const shape = toolShape(tool);
	return shape.kind === 'cone' ? (shape.diameter - shape.tip) / 2 / Math.tan(shape.angle * Math.PI / 360) : 0;
}

/** How an earlier operation kept the load of its tool. */
export interface EarlierLayers {
	stepover: number;
	climb: boolean;
}

/** An adaptive operation before this one may have left narrow places to the tool that comes after it. */
export function earlierLayers(operation: CamOperation, all: readonly CamOperation[]): EarlierLayers | null {
	if (!isPocket(operation) || !operation.rest) return null;
	const own = all.findIndex(({ id }) => id === operation.id), { rest } = operation;
	const earlier = all.slice(0, own < 0 ? all.length : own).filter((other): other is PocketOperation => isPocket(other) && !other.suppressed && other.tool === rest.tool);
	const picks = new Set(operation.geometry.map(pick => contentKey(pick)));
	const same = earlier.filter(({ geometry }) => geometry.some(pick => picks.has(contentKey(pick))));
	const counted = same.length ? same : earlier, last = counted.at(-1);
	// A usual pocket gets everywhere.
	return last && counted.every(({ kind }) => kind === 'adaptive') ? { stepover: last.stepover, climb: last.climb } : null;
}

/** What those before an operation in the program left for it. */
export interface EarlierWork {
	layers: EarlierLayers | null;
	/** All that roughed the part, the last one last. */
	rough: readonly RoughOperation[];
}

export function earlierWork(operation: CamOperation, all: readonly CamOperation[]): EarlierWork {
	const own = all.findIndex(({ id }) => id === operation.id);
	const before = isShape(operation) ? all.slice(0, own < 0 ? all.length : own) : [];
	return {
		layers: earlierLayers(operation, all),
		// What they are called changes nothing.
		rough: before.flatMap(other => other.kind === 'rough' && !other.suppressed ? [{ ...other, id: 0, name: '' }] : []),
	};
}

export function operationJob(operation: CamOperation, tools: readonly CamTool[], geometry: SetupGeometry, part: PartContours, { layers, rough }: EarlierWork = { layers: null, rough: [] }): PlannedJob {
	const result: PlannedJob = { jobs: [], walls: [], holes: [], heights: {}, problems: [], notes: [] };
	const { problems, notes } = result;
	const fail = (problem: string) => void (problems.includes(problem) || problems.push(problem));
	const tool = tools.find(({ id }) => id === operation.tool);
	const { model, stock } = geometry;
	const areas = isPocket(operation) ? pocketAreas(operation, part, fail, notes) : [];
	if (isPocket(operation)) result.walls = areas.flatMap(({ outer, islands }) => [outer, ...islands]);
	else if (hasWalls(operation)) result.walls = contourWalls(operation, part, fail);
	if (hasHoles(operation)) result.holes = chosenHoles(operation, part, fail);
	if (!tool) fail('The tool is gone. Choose another one.');
	else if (!toolFits[operation.kind].includes(tool.kind)) fail(`A ${toolKindLabels[tool.kind].toLowerCase()} cannot do this. Choose another tool.`);
	const problem = operationProblem(operation);
	if (problem) fail(problem);
	// What is wrong with the setup, such as a stock that is too small, is said there.
	if (!model || !stock) fail(geometry.problems[0] ?? 'The setup has no stock.');

	/** A height where it is the same for everything, or for a wall or a hole. */
	const height = (ref: HeightRef, chosen?: number, walls?: number): number | undefined => {
		let from: number | undefined;
		switch (ref.from) {
			case 'stockTop': from = stock && part.height(stock.max[2]); break;
			case 'stockBottom': from = stock && part.height(stock.min[2]); break;
			case 'modelTop': from = model && part.height(model.max[2]); break;
			case 'modelBottom': from = model && part.height(model.min[2]); break;
			case 'chosen': from = chosen; break;
			case 'walls': from = walls ?? chosen; break;
			case 'face': {
				from = part.faceHeight(ref);
				if (from === undefined) fail('A face that a height is measured from is gone or not level. Choose the height again.');
			}
		}
		return from === undefined ? undefined : from + ref.offset;
	};
	const { heights } = operation;
	for (const name of heightNames) {
		if ((name === 'bottom' && operation.kind === 'chamfer') || (name === 'top' && isFinish(operation))) continue;
		const value = height(heights[name]);
		if (value !== undefined) result.heights[name] = value;
	}
	if (problems.length || !tool || !model || !stock) return result;
	const { clearance, retract } = result.heights;
	if (clearance === undefined || retract === undefined) {
		fail('Choose the clearance and retract heights.');
		return result;
	}
	if (retract > clearance + 1e-6) fail('The clearance height must not be below the retract height.');
	const order = (top: number, bottom: number, level = false) => {
		if (top > retract + 1e-6) fail('The retract height must not be below the top.');
		if (bottom > top + 1e-6 || (!level && bottom > top - 1e-6)) fail('The bottom must be below the top.');
	};
	const job = { tool: packTool(toolShape(tool)), feeds: { ...operation.feeds }, heights: { clearance, retract } };
	const deepest = (depth: number, name: string) => {
		if (depth > tool.stickout + 1e-6) notes.push(`${name} is ${mm(depth)} deep, and the tool stands out of its holder by ${mm(tool.stickout)}.`);
	};
	const stockTop = part.height(stock.max[2]), modelTop = part.height(model.max[2]);
	if (retract < stockTop - 1e-6) notes.push('The retract height is inside of the stock, where the tool moves fast.');

	/** The stock from above. */
	const stockOutline = (): Vertex[] => {
		const corner = ([x, y]: readonly [number, number], bulge = 0): Vertex => {
			const place = part.place([x, y, stock.max[2]] as Point3);
			return [place[0], place[1], bulge];
		};
		const [x0, y0] = stock.min, [x1, y1] = stock.max, middle = (y0 + y1) / 2;
		return stock.kind === 'cylinder' ? [corner([x0, middle], 1), corner([x1, middle], 1)] : ([[x0, y0], [x1, y0], [x1, y1], [x0, y1]] as const).map(point => corner(point));
	};

	if (isShape(operation)) {
		const { bottom } = result.heights as { bottom: number }, corner = toolShapeCorner(tool);
		const earlier = operation.rest && tools.find(({ id }) => id === operation.rest!.tool);
		if (operation.rest && !earlier) fail('The earlier tool is gone. Choose another one.');
		deepest(stockTop - bottom, 'The cut');
		result.surface = part.surface();
		if (operation.kind === 'rough') {
			const { stepover, leave, climb } = operation, { top } = result.heights as { top: number }, flat = tool.diameter / 2 - corner;
			order(top, bottom);
			if (flat < tool.diameter / 8) fail('The corners of the tool are too round for roughing. Choose one with a wider flat end.');
			else if (stepover > flat + 1e-6) fail(`The load must not be more than ${mm(flat)}, half of the flat end of the tool.`);
			if (operation.stepdown > tool.cutLength + 1e-6) notes.push(`The stepdown is more than the ${mm(tool.cutLength)} that the tool cuts with.`);
			if (stock.kind === 'body') notes.push('The stock counts as the box around it.');
			// Of several with that tool the last one counts.
			const last = operation.rest && rough.findLast(other => other.tool === operation.rest!.tool);
			if (earlier && !last) fail('No roughing with the earlier tool comes before this operation.');
			else if (earlier && earlier.diameter < tool.diameter - 1e-6) fail('The earlier tool must not be narrower than this one.');
			const before = earlier && last && { top: height(last.heights.top), bottom: height(last.heights.bottom) };
			if (problems.length) return result;
			result.jobs.push({
				walls: [], job: {
					...job, stepdown: operation.stepdown,
					work: {
						kind: 'rough', stock: stockOutline(), top, bottom, stepover, leave, climb, angle: operation.rampAngle,
						rest: before && before.top !== undefined && before.bottom !== undefined ? {
							diameter: earlier.diameter, corner: toolShapeCorner(earlier), leave: last.leave, top: before.top, bottom: before.bottom, stepdown: last.stepdown, stepover: last.stepover, climb: last.climb,
						} : null,
					},
				},
			});
			return result;
		}
		if (bottom >= modelTop - 1e-6) fail('The bottom must be below the top of the part.');
		if (earlier && earlier.diameter <= tool.diameter + 1e-6) fail('The earlier tool must be wider than this one.');
		const { faces, slope, leave, tolerance } = operation, scallop = tool.kind === 'ball' ? operation.scallop : undefined;
		if (operation.scallop !== undefined && tool.kind !== 'ball') fail('Only a ball end mill leaves ridges of a given height. Enter the distance of the passes.');
		if (scallop !== undefined && scallop >= tool.diameter / 4) fail('The scallop height must be much less than the tool is wide.');
		const only = faces.flatMap(pick => {
			const own = part.faceTriangles(pick);
			if (!own) fail(geometry.bodies.includes(pick.body) ? 'Some of the chosen faces are gone. Choose the faces again.' : 'Some of the chosen faces are on a body that the setup does not make.');
			return own ?? [];
		});
		const wide = scallop === undefined ? undefined : scallopWidth(scallop, tool), lean = (degrees: number) => degrees * Math.PI / 180;
		// Seen from above passes are nearer to each other than along a slope. Where that is not enough, more come between them.
		const stepover = operation.kind === 'parallel' ? wide === undefined ? operation.stepover : wide * Math.cos(lean(Math.min(slope, 60))) : 0;
		const stepdown = operation.kind === 'waterline' ? wide === undefined ? operation.stepdown : wide * Math.sin(lean(Math.max(slope, 20))) : 1;
		if (stepover > tool.diameter / 2 + 1e-6) fail('The stepover must not be more than half of the tool.');
		if (problems.length) return result;
		const finish = {
			bottom, leave, slope, tolerance, scallop: scallop ?? null, only: faces.length ? only.sort(([a], [b]) => a - b) : null,
			over: rough.length ? { leave: Math.max(...rough.map(({ leave: left }) => left)), step: Math.max(...rough.map(other => other.stepdown)) } : null,
			rest: earlier ? { diameter: earlier.diameter, corner: toolShapeCorner(earlier) } : null,
		};
		result.jobs.push({
			walls: [], job: {
				...job, stepdown,
				work: operation.kind === 'parallel' ? { kind: 'parallel', ...finish, stepover, angle: operation.angle, one_way: operation.oneWay } : { kind: 'waterline', ...finish, climb: operation.climb },
			},
		});
		return result;
	}

	if (operation.kind === 'face') {
		const { top, bottom } = result.heights as { top: number; bottom: number };
		order(top, bottom, true);
		if (bottom < modelTop - 1e-4) notes.push(`The bottom is ${mm(modelTop - bottom)} below the top of the part.`);
		deepest(stockTop - bottom, 'The cut');
		if (problems.length) return result;
		const area = stockOutline();
		result.jobs.push({
			walls: [], job: {
				...job, stepdown: operation.stepdown,
				work: { kind: 'face', area, top, bottom, stepover: operation.stepover, angle: operation.angle, one_way: operation.oneWay },
			},
		});
		return result;
	}

	if (isPocket(operation)) {
		const earlier = operation.rest && tools.find(({ id }) => id === operation.rest!.tool);
		if (operation.rest && !earlier) fail('The earlier tool is gone. Choose another one.');
		else if (earlier && earlier.diameter <= tool.diameter + 1e-6) fail('The earlier tool must be wider than this one.');
		const flat = tool.diameter / 2 - toolShapeCorner(tool);
		if (operation.stepover > flat + 1e-6) {
			fail(operation.kind === 'adaptive' ? `The load must not be more than ${mm(flat)}, half of the tool.` : `The stepover must not be more than ${mm(flat)}, half of the flat end of the tool.`);
		}
		if (operation.leave <= -tool.diameter / 2) fail('The stock to leave takes away more than the radius of the tool.');
		// Pockets of other depths are cleared each to its own.
		const groups: { top: number; bottom: number; areas: PocketArea[]; walls: number[] }[] = [];
		let wall = 0;
		for (const area of areas) {
			const top = height(heights.top, area.outer.level, area.floor)!, bottom = height(heights.bottom, area.outer.level, area.floor)!;
			order(top, bottom);
			let there = groups.find(group => Math.abs(group.top - top) < 1e-3 && Math.abs(group.bottom - bottom) < 1e-3);
			if (!there) groups.push(there = { top, bottom, areas: [], walls: [] });
			there.areas.push(area);
			there.walls.push(...[area.outer, ...area.islands].map(() => wall++));
		}
		if (groups.length) deepest(stockTop - Math.min(...groups.map(({ bottom }) => bottom)), 'The pocket');
		if (operation.stepdown > tool.cutLength + 1e-6) notes.push(`The stepdown is more than the ${mm(tool.cutLength)} that the tool cuts with.`);
		if (problems.length) return result;
		for (const { top, bottom, areas, walls } of groups) {
			result.jobs.push({
				walls, job: {
					...job, stepdown: operation.stepdown,
					work: {
						kind: 'pocket', areas: areas.map(({ outer, islands }) => ({ outer: outer.vertices, islands: islands.map(({ vertices }) => vertices) })), top, bottom,
						stepover: operation.stepover, leave: operation.leave, climb: operation.climb, entry: operation.kind === 'adaptive' ? 'helix' : operation.entry,
						angle: operation.rampAngle, layers: operation.kind === 'adaptive', rest: earlier ? { diameter: earlier.diameter, leave: operation.rest!.leave, layers } : null,
					},
				},
			});
		}
		return result;
	}

	if (operation.kind === 'chamfer') {
		const cuts = result.walls.map(wall => chamferCut(operation, tool, wall, fail));
		const groups: { top: number; bottom: number; off: number; walls: number[] }[] = [];
		cuts.forEach((cut, index) => {
			if (!cut) return;
			const top = Math.max(cut.top, height(heights.top, cut.top)!);
			if (top > retract + 1e-6) fail('The retract height must not be below the top.');
			const there = groups.find(group => Math.abs(group.top - top) < 1e-3 && Math.abs(group.bottom - cut.bottom) < 1e-3 && Math.abs(group.off - cut.off) < 1e-3);
			if (there) there.walls.push(index);
			else groups.push({ top, bottom: cut.bottom, off: cut.off, walls: [index] });
		});
		if (problems.length) return result;
		for (const { top, bottom, off, walls } of groups) {
			result.jobs.push({
				walls, job: {
					// In one pass.
					...job, stepdown: top - bottom + 1,
					work: {
						kind: 'contour', walls: walls.map(index => operation.flip ? reversedPath(result.walls[index]) : { vertices: result.walls[index].vertices, closed: result.walls[index].closed }),
						top, bottom, leave: off - tool.diameter / 2, climb: operation.climb, entry: 'plunge', angle: 90, lead: operation.lead, tabs: null,
					},
				},
			});
		}
		return result;
	}

	if (operation.kind === 'contour') {
		// Walls that end at other heights are cut each to its own.
		const groups: { top: number; bottom: number; walls: number[] }[] = [];
		result.walls.forEach((wall, index) => {
			const top = height(heights.top, wall.level, wall.floor)!, bottom = height(heights.bottom, wall.level, wall.floor)!;
			order(top, bottom);
			const there = groups.find(group => Math.abs(group.top - top) < 1e-3 && Math.abs(group.bottom - bottom) < 1e-3);
			if (there) there.walls.push(index);
			else groups.push({ top, bottom, walls: [index] });
		});
		if (operation.leave <= -tool.diameter / 2) fail('The stock to leave takes away more than the radius of the tool.');
		if (groups.length) deepest(stockTop - Math.min(...groups.map(({ bottom }) => bottom)), 'The cut');
		if (operation.tabs && !result.walls.some(({ closed }) => closed)) notes.push('Only closed contours get tabs.');
		if (problems.length) return result;
		const given = result.walls.map((wall, index) => {
			const places = operation.tabs?.places?.[index];
			return {
				...(operation.flip ? reversedPath(wall) : { vertices: wall.vertices, closed: wall.closed }),
				...(places ? { tabs: places.map(at => operation.flip ? 1 - at : at) } : {}),
			};
		});
		// What goes around the outside, and so lets the part go, is last.
		const around = (index: number) => given[index].closed && pathArea(given[index]) < 0;
		groups.sort((a, b) => Number(a.walls.some(around)) - Number(b.walls.some(around)) || b.bottom - a.bottom);
		for (const { top, bottom, walls } of groups) {
			result.jobs.push({
				walls, job: {
					...job, stepdown: operation.stepdown,
					work: {
						kind: 'contour', walls: walls.map(index => given[index]), top, bottom, leave: operation.leave, climb: operation.climb,
						entry: operation.entry, angle: operation.rampAngle, lead: operation.lead,
						tabs: operation.tabs ? { count: operation.tabs.count, width: operation.tabs.width, height: operation.tabs.height } : null,
					},
				},
			});
		}
		return result;
	}

	if (operation.kind === 'bore') {
		const narrow = result.holes.filter(({ diameter }) => diameter / 2 - operation.leave < tool.diameter / 2 + 0.01);
		if (narrow.length) fail(`The tool must be narrower than the holes: ${mm(Math.min(...narrow.map(({ diameter }) => diameter)))} is the smallest.`);
		if (operation.stepover > tool.diameter - 2 * toolShapeCorner(tool) + 1e-6) fail('The stepover must not be more than the flat end of the tool.');
		const holes = result.holes.map(hole => {
			const top = height(heights.top, hole.top)!, chosen = heights.bottom.from === 'chosen';
			let bottom = height(heights.bottom, hole.bottom)!;
			if (hole.through && (chosen || bottom < hole.bottom + 1e-4)) bottom -= operation.through;
			order(top, bottom);
			return { x: hole.x, y: hole.y, top, bottom, diameter: hole.diameter };
		});
		if (holes.length) deepest(stockTop - Math.min(...holes.map(({ bottom }) => bottom)), 'The deepest hole');
		if (problems.length) return result;
		const { pitch, stepover, leave, open, climb } = operation;
		result.jobs.push({ walls: [], job: { ...job, stepdown: 1, work: { kind: 'bore', holes, pitch, stepover, leave, open, climb } } });
		return result;
	}

	const point = tool.kind === 'drill' ? pointLength(tool) : 0;
	const wide = result.holes.filter(({ diameter }) => tool.kind !== 'tap' && operation.cycle !== 'sink' && tool.diameter > diameter + 0.01);
	if (wide.length) notes.push(`The tool is wider than ${wide.length === result.holes.length ? 'the holes' : `${wide.length} of the holes`}.`);
	if (operation.cycle === 'sink' && toolShape(tool).kind !== 'cone') fail('A countersink needs a tool with a point, such as a countersink or a V-bit.');
	const tap = tool.kind === 'tap';
	if (tap !== (operation.cycle === 'tap')) fail(tap ? 'A tap needs the tapping cycle.' : 'Tapping needs a tap.');
	const holes = result.holes.map(hole => {
		const top = height(heights.top, hole.top)!;
		if (operation.cycle === 'sink') {
			const width = operation.width ?? hole.sink;
			if (width === undefined) fail('Enter the diameter of the countersink: the part has none in these holes.');
			else if (width > tool.diameter + 1e-6) fail(`The tool is narrower than the countersink of ${mm(width)}.`);
			const depth = ((width ?? 0) - tool.tip) / 2 / Math.tan(tool.angle * Math.PI / 360);
			if (width !== undefined && depth <= 0) fail('The tip of the tool is wider than the countersink.');
			const bottom = hole.top - depth;
			if (!problems.length) order(top, bottom);
			return { x: hole.x, y: hole.y, top, bottom };
		}
		const chosen = heights.bottom.from === 'chosen';
		let bottom = height(heights.bottom, chosen && !hole.through && !tap ? hole.tip : hole.bottom)!;
		// The full diameter goes all the way through, and a tap does not go into the point that the drill left.
		if (hole.through && (chosen || bottom < hole.bottom + 1e-4)) bottom -= operation.through + point;
		order(top, bottom);
		return { x: hole.x, y: hole.y, top, bottom };
	});
	if (holes.length) deepest(stockTop - Math.min(...holes.map(({ bottom }) => bottom)), 'The deepest hole');
	if (problems.length) return result;
	result.jobs.push({
		walls: [], job: {
			...job, feeds: tap ? { ...job.feeds, plunge: operation.speed * tool.pitch } : job.feeds,
			stepdown: 1, work: { kind: 'drill', holes, cycle: operation.cycle === 'sink' ? 'drill' : operation.cycle, peck: operation.peck },
		},
	});
	return result;
}

/** How round the edge of its end is. */
const toolShapeCorner = (tool: CamTool): number => tool.kind === 'bull' ? tool.corner : tool.kind === 'ball' ? tool.diameter / 2 : 0;

interface PocketArea {
	outer: CamWall;
	islands: CamWall[];
	/** How deep it goes. */
	floor: number;
}

/** What is to be cleared: each chosen floor, and what the chosen edges enclose. */
function pocketAreas({ geometry }: Extract<CamOperation, { kind: 'pocket' | 'adaptive' }>, part: PartContours, fail: (problem: string) => void, notes: string[]): PocketArea[] {
	if (!geometry.length) fail('Choose the floors of pockets, or the edges around pockets and windows.');
	const areas: PocketArea[] = [];
	for (const pick of geometry) {
		if (pick.kind !== 'face') continue;
		const level = part.faceHeight(pick);
		if (level === undefined) {
			fail('A chosen face is gone or not level. Choose the pocket again.');
			continue;
		}
		const walls = (part.faceWalls(pick) ?? []).filter(({ closed }) => closed).sort((a, b) => Math.abs(pathArea(b)) - Math.abs(pathArea(a)));
		const [outer, ...inner] = walls;
		if (!outer || outer.raised < 1e-3) {
			fail('A chosen face has no walls around it. Choose the floor of a pocket, or the edges of a window.');
			continue;
		}
		if (outer.raised < 0.999) notes.push('A side of the pocket is open. The tool stays inside of it, so the corners there are not cleared.');
		// The edges of a hole in the floor are no walls.
		areas.push({ outer, islands: inner.filter(({ raised }) => raised > 1e-3), floor: level });
	}
	const loops: CamWall[] = [];
	for (const pick of geometry) {
		if (pick.kind !== 'edges') continue;
		const { walls, lost, slanted } = part.edgeWalls(pick.edges);
		if (lost) fail('Some of the chosen edges are gone. Choose the pocket again.');
		if (slanted) fail('A chosen edge is not level. Choose edges across the axis of the tool.');
		if (walls.some(({ closed }) => !closed)) fail('The edges around a pocket must be closed.');
		loops.push(...walls.filter(({ closed }) => closed));
	}
	// Seen from above, a loop inside of another one is an island in it, and one in that is a pocket again.
	const within = (loop: CamWall) => loops.filter(other => other !== loop && Math.abs(pathArea(other)) > Math.abs(pathArea(loop)) && pathContains(other, insideOf(loop)));
	const made = new Map<CamWall, PocketArea>();
	for (const loop of loops) if (within(loop).length % 2 === 0) made.set(loop, { outer: loop, islands: [], floor: loop.floor });
	for (const loop of loops) {
		const around = within(loop);
		if (around.length % 2 === 0) continue;
		const nearest = around.filter(other => made.has(other)).sort((a, b) => Math.abs(pathArea(a)) - Math.abs(pathArea(b)))[0];
		made.get(nearest)?.islands.push(loop);
	}
	return [...areas, ...made.values()];
}

/** A place on a path, off its corners, where another one seldom passes. */
function insideOf({ vertices }: CamWall): [number, number] {
	const [[x, y, bulge], [nx, ny]] = vertices;
	return [(x + nx) / 2 + bulge * (ny - y) / 2, (y + ny) / 2 - bulge * (nx - x) / 2];
}

/** Where the tip of a pointed tool goes beside an edge, and how far from it. */
function chamferCut({ width: wanted, tipOffset }: ChamferOperation, tool: CamTool, wall: CamWall, fail: (problem: string) => void): { top: number; bottom: number; off: number } | undefined {
	const lean = Math.tan(tool.angle * Math.PI / 360), { slant } = wall;
	// The part has the chamfer already, or only a sharp edge.
	if (slant && Math.abs(Math.atan(slant.out) * 180 / Math.PI - tool.angle / 2) > 0.5) {
		return void fail(`A chamfer of the part needs a tool of ${number.format(Math.round(Math.atan(slant.out) * 3600 / Math.PI) / 10)}°, and this one has ${number.format(tool.angle)}°.`);
	}
	const top = slant?.high ?? wall.level, depth = slant ? slant.high - slant.low : wanted / lean, width = depth * lean;
	if (!slant && wall.level - depth < wall.floor - 1e-4) return void fail('The chamfer is deeper than its wall.');
	// The cone is this wide where the chamfer ends below.
	const low = tool.tip / 2 + tipOffset * lean;
	if (low + width > tool.diameter / 2 + 1e-6) return void fail(`The tool is too narrow for a chamfer of ${mm(width)} with this tip offset.`);
	if (low <= 1e-3) return void fail('The tip offset must be above 0, or the tip itself cuts.');
	return { top, bottom: top - depth - tipOffset, off: low };
}

/** An operation without the faces, edges and holes that are gone, or undefined when nothing is. */
export function withoutLost(operation: CamOperation, part: PartContours): CamOperation | undefined {
	if (hasHoles(operation)) {
		const holes = operation.holes.filter(pick => part.holeOf(pick));
		return holes.length < operation.holes.length ? { ...operation, holes } : undefined;
	}
	if (isFinish(operation)) {
		const faces = operation.faces.filter(pick => part.faceTriangles(pick));
		return faces.length < operation.faces.length ? { ...operation, faces } : undefined;
	}
	if (!hasWalls(operation)) return undefined;
	let lost = false;
	const geometry = operation.geometry.flatMap((pick): ContourPick[] => {
		if (pick.kind === 'outline') return [pick];
		const edges = pick.kind === 'edges' ? pick.edges.filter(edge => part.hasEdge(edge)) : [];
		const there = pick.kind === 'edges' ? edges.length === pick.edges.length : part.faceHeight(pick) !== undefined;
		lost ||= !there;
		return there ? [pick] : edges.length ? [{ kind: 'edges' as const, edges }] : [];
	});
	if (!lost) return undefined;
	if (operation.kind !== 'contour') return { ...operation, geometry };
	// Moved tabs are kept by the number of their contour, which is another one now.
	const { places: _, ...tabs } = operation.tabs ?? { count: 0, width: 0, height: 0 };
	return { ...operation, geometry, ...(operation.tabs ? { tabs } : {}) };
}

function contourWalls({ kind, geometry }: WallOperation, part: PartContours, fail: (problem: string) => void): CamWall[] {
	if (!geometry.length) fail('Choose what to cut along: the outline of the part, faces or edges.');
	return geometry.flatMap(pick => {
		if (pick.kind === 'outline') return part.outline();
		if (pick.kind === 'face') {
			if (part.faceHeight(pick) === undefined) fail('A chosen face is gone or not level. Choose the contour again.');
			return kind === 'chamfer' ? part.edgeWalls(part.underChamfers(part.faceEdges(pick))).walls : part.faceWalls(pick) ?? [];
		}
		const { walls, lost, slanted } = part.edgeWalls(kind === 'chamfer' ? part.underChamfers(pick.edges) : pick.edges);
		if (lost) fail('Some of the chosen edges are gone. Choose the contour again.');
		if (slanted) fail('A chosen edge is not level. Choose edges across the axis of the tool.');
		return walls;
	});
}

function chosenHoles({ holes }: HoleOperation, part: PartContours, fail: (problem: string) => void): CamHole[] {
	if (!holes.length) fail('Choose the holes.');
	return [...new Set(holes.flatMap(pick => {
		const hole = part.holeOf(pick);
		if (!hole) fail('Some of the chosen holes are gone. Choose the holes again.');
		return hole ? [hole] : [];
	}))];
}
