import { readAxisInput, readPointReference, type AxisInput } from '../construction';
import type { EdgePick, FacePick } from '../modelProtocol';
import type { CamTool, ToolKind } from './camTool';

export const operationKinds = ['face', 'pocket', 'adaptive', 'contour', 'chamfer', 'drill', 'bore', 'rough', 'parallel', 'waterline'] as const;
export type OperationKind = typeof operationKinds[number];
export const operationLabels: Record<OperationKind, string> = {
	face: 'Face', pocket: 'Pocket', adaptive: 'Adaptive', contour: 'Contour', chamfer: 'Chamfer', drill: 'Drill', bore: 'Bore', rough: 'Roughing',
	parallel: 'Parallel', waterline: 'Waterline',
};

/** What a height is measured from. `walls` is where the walls beside a contour end, `chosen` what was chosen itself. */
export const heightBases = ['stockTop', 'stockBottom', 'modelTop', 'modelBottom', 'chosen', 'walls', 'face'] as const;
export type HeightBase = typeof heightBases[number];
export type HeightRef = { from: Exclude<HeightBase, 'face'>; offset: number } | ({ from: 'face'; offset: number } & FacePick);

export const heightNames = ['clearance', 'retract', 'top', 'bottom'] as const;
export type HeightName = typeof heightNames[number];
/** What each kind of operation can measure its top and bottom from. */
export const basesOf: Record<OperationKind, readonly HeightBase[]> = {
	face: ['stockTop', 'stockBottom', 'modelTop', 'modelBottom', 'face'],
	pocket: heightBases, adaptive: heightBases, contour: heightBases,
	// Its depth comes from the chamfer.
	chamfer: ['stockTop', 'modelTop', 'chosen', 'face'],
	drill: ['stockTop', 'stockBottom', 'modelTop', 'modelBottom', 'chosen', 'face'],
	bore: ['stockTop', 'stockBottom', 'modelTop', 'modelBottom', 'chosen', 'face'],
	// They go by the whole part.
	rough: ['stockTop', 'stockBottom', 'modelTop', 'modelBottom', 'face'], parallel: ['stockBottom', 'modelTop', 'modelBottom', 'face'], waterline: ['stockBottom', 'modelTop', 'modelBottom', 'face'],
};

/** What a contour goes along, and what is around a pocket. */
export type ContourPick =
	/** The outline of the part as it is seen from above. A pocket cannot have it. */
	| { kind: 'outline' }
	/** All borders of a flat face. */
	| ({ kind: 'face' } & FacePick)
	| { kind: 'edges'; edges: EdgePick[] };

export interface CamTabs {
	/** How many every closed contour gets. */
	count: number;
	width: number;
	/** From the bottom of the cut. */
	height: number;
	/** Where the user moved them, from 0 to 1 along each contour; null for a contour that has them evenly. */
	places?: (number[] | null)[];
}

interface OperationBase {
	id: number;
	name: string;
	suppressed?: true;
	/** A tool of the document. */
	tool: number;
	speed: number;
	feeds: { cut: number; plunge: number; ramp: number };
	heights: Record<HeightName, HeightRef>;
}

export interface FaceOperation extends OperationBase {
	kind: 'face';
	stepdown: number;
	stepover: number;
	/** The direction of the passes, in degrees from X. */
	angle: number;
	oneWay: boolean;
}

export type ContourEntry = 'helix' | 'ramp' | 'plunge';

export interface ContourOperation extends OperationBase {
	kind: 'contour';
	geometry: ContourPick[];
	/** The tool goes on the other side of the walls than it would by itself. */
	flip: boolean;
	stepdown: number;
	/** What stays on the walls. */
	leave: number;
	climb: boolean;
	entry: ContourEntry;
	/** The steepest way down, in degrees. */
	rampAngle: number;
	/** The radius of the arcs to the wall and away from it. */
	lead: number;
	tabs?: CamTabs;
}

/** Clears what walls enclose: along them from the inside out, or in layers that keep the load of the tool. */
export interface PocketOperation extends OperationBase {
	kind: 'pocket' | 'adaptive';
	/** Floors of pockets, and closed edges around them, around windows and around islands in them. */
	geometry: ContourPick[];
	stepdown: number;
	/** How far the ways are apart; the thickest layer of an adaptive one. */
	stepover: number;
	/** What stays on the walls. */
	leave: number;
	climb: boolean;
	/** An adaptive one always takes a helix. */
	entry: ContourEntry;
	rampAngle: number;
	/** Only what an earlier tool of the document could not reach, and what it left on the walls. */
	rest?: { tool: number; leave: number };
}

/** Breaks edges, or cuts the chamfers that the part has. */
export interface ChamferOperation extends OperationBase {
	kind: 'chamfer';
	geometry: ContourPick[];
	flip: boolean;
	/** Of edges that are sharp in the part, from above. */
	width: number;
	/** How far the tip goes below the chamfer, so that its end does not cut. */
	tipOffset: number;
	climb: boolean;
	lead: number;
}

export type DrillCycle = 'drill' | 'peck' | 'chip' | 'tap' | 'sink';

export interface DrillOperation extends OperationBase {
	kind: 'drill';
	/** A face of each hole. */
	holes: FacePick[];
	cycle: DrillCycle;
	peck: number;
	/** How far the full diameter goes out of a hole that goes through. */
	through: number;
	/** The diameter a countersink makes; absent when it is that of the cone in the part. */
	width?: number;
}

/** Goes around in holes that are wider than the tool. */
export interface BoreOperation extends OperationBase {
	kind: 'bore';
	holes: FacePick[];
	/** How far down each turn goes. */
	pitch: number;
	stepover: number;
	leave: number;
	climb: boolean;
	/** The diameter that was drilled before, 0 in full material. */
	open: number;
	through: number;
}

/** Clears the stock down to a part of any shape, one level after another, in layers that keep the load of the tool. */
export interface RoughOperation extends OperationBase {
	kind: 'rough';
	stepdown: number;
	/** The thickest layer. */
	stepover: number;
	/** What stays on the part everywhere. */
	leave: number;
	climb: boolean;
	rampAngle: number;
	/** Only what an earlier roughing with this tool left. */
	rest?: { tool: number };
}

interface FinishBase extends OperationBase {
	/** Only these faces; all of the part when there are none. */
	faces: FacePick[];
	/** The highest ridge that a ball leaves between its passes. It says how far they are apart. */
	scallop?: number;
	/** In degrees from level: straight passes go where the part is flatter, passes around it where it is steeper. */
	slope: number;
	leave: number;
	/** How far the lines may be from the part. */
	tolerance: number;
	/** Only where this larger tool does not get to. */
	rest?: { tool: number };
}

/** Straight passes that go up and down with the part. */
export interface ParallelOperation extends FinishBase {
	kind: 'parallel';
	stepover: number;
	/** The direction of the passes, in degrees from X. */
	angle: number;
	oneWay: boolean;
}

/** Passes around the part at one height after another. */
export interface WaterlineOperation extends FinishBase {
	kind: 'waterline';
	stepdown: number;
	climb: boolean;
}

export type CamOperation = FaceOperation | PocketOperation | ContourOperation | ChamferOperation | DrillOperation | BoreOperation | RoughOperation | ParallelOperation | WaterlineOperation;
/** Those that follow a part of any shape, and those that finish it. */
export type ShapeOperation = RoughOperation | ParallelOperation | WaterlineOperation;
export type FinishOperation = ParallelOperation | WaterlineOperation;
/** Those that go by walls, and those that go by holes. */
export type WallOperation = PocketOperation | ContourOperation | ChamferOperation;
export type HoleOperation = DrillOperation | BoreOperation;

export const hasWalls = (operation: CamOperation): operation is WallOperation => 'geometry' in operation;
export const hasHoles = (operation: CamOperation): operation is HoleOperation => 'holes' in operation;
export const isPocket = (operation: CamOperation): operation is PocketOperation => operation.kind === 'pocket' || operation.kind === 'adaptive';
export const isFinish = (operation: CamOperation): operation is FinishOperation => operation.kind === 'parallel' || operation.kind === 'waterline';
/** These take longer to work out, so they wait until they are asked for. */
export const isShape = (operation: CamOperation): operation is ShapeOperation => operation.kind === 'rough' || isFinish(operation);

/** The tools an operation depends on. */
export const toolsOf = (operation: CamOperation): number[] => 'rest' in operation && operation.rest ? [operation.tool, operation.rest.tool] : [operation.tool];

/** Whether a tool can do an operation of this kind. */
export const toolFits: Record<OperationKind, readonly ToolKind[]> = {
	face: ['flat', 'bull'], pocket: ['flat', 'bull'], adaptive: ['flat'], contour: ['flat', 'bull', 'ball'], chamfer: ['vbit', 'countersink'],
	drill: ['drill', 'countersink', 'vbit', 'tap', 'flat'], bore: ['flat', 'bull'],
	rough: ['flat', 'bull'], parallel: ['ball', 'bull'], waterline: ['ball', 'bull'],
};

const round = (value: number, step = 0.1) => Math.max(step, Math.round(value / step) * step);
const tidy = (value: number) => Math.round(value * 1e4) / 1e4;

/** The cycle a tool is usually used with. */
export const usualCycle = ({ kind }: Pick<CamTool, 'kind'>): DrillCycle => kind === 'tap' ? 'tap' : kind === 'countersink' || kind === 'vbit' ? 'sink' : 'drill';

/** What a tool brings into an operation: its speeds, and passes of its size. */
export function takeTool(operation: CamOperation, tool: CamTool): void {
	operation.tool = tool.id;
	operation.speed = tool.speed;
	operation.feeds = { cut: tool.feed, plunge: tool.plunge, ramp: tidy(round((tool.feed + tool.plunge) / 2, 1)) };
	if (operation.kind === 'drill') {
		const cycle = usualCycle(tool);
		// Pecks stay when one drill takes the place of another.
		if (cycle !== 'drill' || operation.cycle === 'tap' || operation.cycle === 'sink') operation.cycle = cycle;
		operation.peck = tidy(round(tool.diameter));
		return;
	}
	if (isFinish(operation)) {
		// The ridges of other ends are not all as high.
		if (tool.kind !== 'ball') delete operation.scallop;
		if (operation.kind === 'parallel') operation.stepover = tidy(round(tool.diameter * 0.08, 0.05));
		else operation.stepdown = tidy(round(tool.diameter * 0.08, 0.05));
		return;
	}
	const { diameter } = tool, flat = diameter - 2 * tool.corner;
	switch (operation.kind) {
		case 'bore':
			operation.pitch = tidy(round(diameter * 0.2));
			operation.stepover = tidy(Math.min(flat, round(diameter * 0.4)));
			return;
		case 'chamfer':
			operation.lead = tidy(round(diameter / 8));
			return;
		// Layers are thin and go as deep as the flutes do well.
		case 'adaptive': case 'rough':
			operation.stepover = tidy(Math.min(flat / 2, round(diameter * 0.2, 0.05)));
			break;
		case 'pocket': operation.stepover = tidy(Math.min(flat / 2, round(diameter * 0.4))); break;
		case 'face': operation.stepover = tidy(round(flat * 0.7)); break;
		case 'contour': operation.lead = tidy(round(diameter / 4));
	}
	operation.stepdown = tidy(Math.min(tool.cutLength, round(diameter * ({ face: 0.2, adaptive: 1, pocket: 0.4, contour: 0.4, rough: 0.5 })[operation.kind])));
}

/** How far from each other the passes of a ball are for a ridge of a height, along the part. */
export const scallopWidth = (scallop: number, { diameter }: Pick<CamTool, 'diameter'>): number => 2 * Math.sqrt(Math.max(0, scallop * (diameter - scallop)));

/** An operation as its button starts it. */
export function newOperation(kind: OperationKind, name: string, tool: CamTool): CamOperation {
	const height = (from: Exclude<HeightBase, 'face'>, offset = 0): HeightRef => ({ from, offset });
	const base = {
		id: 0, name, tool: tool.id, speed: 0, feeds: { cut: 0, plunge: 0, ramp: 0 },
		heights: {
			clearance: height('stockTop', 10), retract: height('stockTop', 3), top: height('stockTop'),
			bottom: height(kind === 'rough' || kind === 'parallel' || kind === 'waterline' ? 'modelBottom' : kind === 'face' ? 'modelTop' : kind === 'drill' || kind === 'bore' || kind === 'chamfer' ? 'chosen' : 'walls'),
		},
	};
	const operation: CamOperation = kind === 'face' ? { ...base, kind, stepdown: 1, stepover: 1, angle: 0, oneWay: false }
		: kind === 'pocket' || kind === 'adaptive' ? { ...base, kind, geometry: [], stepdown: 1, stepover: 1, leave: 0, climb: true, entry: 'helix', rampAngle: 3 }
		: kind === 'chamfer' ? { ...base, kind, geometry: [], flip: false, width: 1, tipOffset: 0.3, climb: true, lead: 1 }
		: kind === 'bore' ? { ...base, kind, holes: [], pitch: 1, stepover: 1, leave: 0, climb: true, open: 0, through: 1 }
		: kind === 'rough' ? { ...base, kind, stepdown: 1, stepover: 1, leave: 0.3, climb: true, rampAngle: 3 }
		: kind === 'parallel' ? { ...base, kind, faces: [], scallop: 0.01, stepover: 1, angle: 0, oneWay: false, slope: 45, leave: 0, tolerance: 0.005 }
		: kind === 'waterline' ? { ...base, kind, faces: [], scallop: 0.01, stepdown: 1, climb: true, slope: 45, leave: 0, tolerance: 0.005 }
		: kind === 'contour' ? { ...base, kind, geometry: [], flip: false, stepdown: 1, leave: 0, climb: true, entry: 'helix', rampAngle: 3, lead: 1 }
		: { ...base, kind, holes: [], cycle: 'drill', peck: 1, through: 1 };
	takeTool(operation, tool);
	return operation;
}

export function nextOperationName(operations: readonly CamOperation[], kind: OperationKind): string {
	const names = new Set(operations.map(({ name }) => name));
	for (let index = 1; ; index++) if (!names.has(`${operationLabels[kind]} ${index}`)) return `${operationLabels[kind]} ${index}`;
}

/** Why an operation cannot have its numbers, or undefined when it can. */
export function operationProblem(operation: CamOperation): string | undefined {
	const above = (value: number, label: string) => value > 0 && value <= 1e6 ? undefined : `${label} must be above 0.`;
	const common = above(operation.speed, 'The spindle speed') ?? above(operation.feeds.cut, 'The cutting feed')
		?? above(operation.feeds.plunge, 'The plunge feed') ?? above(operation.feeds.ramp, 'The ramp feed');
	if (common) return common;
	if (Object.values(operation.heights).some(({ offset }) => !(Math.abs(offset) <= 1e5))) return 'Enter the heights.';
	switch (operation.kind) {
		case 'face': return above(operation.stepdown, 'The depth of a pass') ?? above(operation.stepover, 'The stepover')
			?? (Math.abs(operation.angle) <= 360 ? undefined : 'The angle must be from −360° to 360°.');
		case 'pocket': case 'adaptive': return above(operation.stepdown, 'The depth of a pass')
			?? above(operation.stepover, operation.kind === 'adaptive' ? 'The load' : 'The stepover')
			?? (Math.abs(operation.leave) <= 1e5 ? undefined : 'Enter the stock to leave.')
			?? (operation.rampAngle > 0 && operation.rampAngle <= 45 ? undefined : 'The ramp angle must be above 0° and up to 45°.')
			?? (!operation.rest || Math.abs(operation.rest.leave) <= 1e5 ? undefined : 'Enter what the earlier tool left.');
		case 'chamfer': return above(operation.width, 'The width of the chamfer')
			?? (operation.tipOffset >= 0 && operation.tipOffset <= 1e5 ? undefined : 'The tip offset must be 0 or more.')
			?? (operation.lead >= 0 && operation.lead <= 1e5 ? undefined : 'The lead radius must be 0 or more.');
		case 'bore': return above(operation.pitch, 'The pitch') ?? above(operation.stepover, 'The stepover')
			?? (Math.abs(operation.leave) <= 1e5 ? undefined : 'Enter the stock to leave.')
			?? (operation.open >= 0 && operation.open <= 1e5 ? undefined : 'The diameter that is open must be 0 or more.')
			?? (operation.through >= 0 && operation.through <= 1e5 ? undefined : 'The way through must be 0 or more.');
		case 'contour': {
			const { leave, lead, rampAngle, tabs } = operation;
			return above(operation.stepdown, 'The depth of a pass')
				?? (Math.abs(leave) <= 1e5 ? undefined : 'Enter the stock to leave.')
				?? (lead >= 0 && lead <= 1e5 ? undefined : 'The lead radius must be 0 or more.')
				?? (rampAngle > 0 && rampAngle <= 45 ? undefined : 'The ramp angle must be above 0° and up to 45°.')
				?? (tabs && !(Number.isInteger(tabs.count) && tabs.count >= 1 && tabs.count <= 100) ? 'The number of tabs must be from 1 to 100.' : undefined)
				?? (tabs && above(tabs.width, 'The width of a tab')) ?? (tabs && above(tabs.height, 'The height of a tab'));
		}
		case 'rough': return above(operation.stepdown, 'The depth of a pass') ?? above(operation.stepover, 'The load')
			?? (operation.leave >= 0 && operation.leave <= 1e5 ? undefined : 'The stock to leave must be 0 or more.')
			?? (operation.rampAngle > 0 && operation.rampAngle <= 45 ? undefined : 'The ramp angle must be above 0° and up to 45°.');
		case 'parallel': case 'waterline': return (operation.kind === 'parallel' ? above(operation.stepover, 'The stepover') : above(operation.stepdown, 'The stepdown'))
			?? (operation.scallop === undefined ? undefined : above(operation.scallop, 'The scallop height'))
			?? (operation.slope >= 0 && operation.slope <= 90 ? undefined : 'The slope must be from 0° to 90°.')
			?? (operation.leave >= 0 && operation.leave <= 1e5 ? undefined : 'The stock to leave must be 0 or more.')
			?? (operation.tolerance >= 0.001 && operation.tolerance <= 1 ? undefined : 'The tolerance must be from 0.001 to 1 mm.')
			?? (operation.kind === 'waterline' || Math.abs(operation.angle) <= 360 ? undefined : 'The angle must be from −360° to 360°.');
		case 'drill': return (operation.cycle === 'peck' || operation.cycle === 'chip' ? above(operation.peck, 'The depth of a peck') : undefined)
			?? (operation.through >= 0 && operation.through <= 1e5 ? undefined : 'The way through must be 0 or more.')
			?? (operation.width === undefined ? undefined : above(operation.width, 'The diameter'));
	}
}

const invalid = () => new Error('Invalid milling operation.');
const entries = ['helix', 'ramp', 'plunge'] as const;

function record(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
	return value as Record<string, unknown>;
}

function number(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
	return value;
}

function flag(value: unknown): boolean {
	if (typeof value !== 'boolean') throw invalid();
	return value;
}

function list(value: unknown): unknown[] {
	if (!Array.isArray(value) || value.length > 1e5) throw invalid();
	return value;
}

function oneOf<T>(value: unknown, options: readonly T[]): T {
	const found = options.find(option => option === value);
	if (found === undefined) throw invalid();
	return found;
}

/** A face is named as it is in a point on it. */
export function readFacePick(value: unknown): FacePick {
	const { body, face } = readPointReference({ ...record(value), kind: 'faceCenter' }, false) as { kind: 'faceCenter' } & FacePick;
	return { body, face };
}

function readEdgePick(value: unknown): EdgePick {
	const { body, edge } = readAxisInput({ ...record(value), kind: 'edge' }, 'edge') as Extract<AxisInput, { kind: 'edge' }>;
	return { body, edge };
}

function readHeight(value: unknown): HeightRef {
	const data = record(value), from = oneOf(data.from, heightBases), offset = number(data.offset);
	return from === 'face' ? { from, offset, ...readFacePick(data) } : { from, offset };
}

function readContourPick(value: unknown): ContourPick {
	const data = record(value);
	if (data.kind === 'outline') return { kind: 'outline' };
	if (data.kind === 'face') return { kind: 'face', ...readFacePick(data) };
	const edges = list(data.edges).map(readEdgePick);
	if (data.kind !== 'edges' || !edges.length) throw invalid();
	return { kind: 'edges', edges };
}

function readPocketPicks(value: unknown): ContourPick[] {
	const picks = list(value).map(readContourPick);
	if (picks.some(({ kind }) => kind === 'outline')) throw invalid();
	return picks;
}

function readRestTool(value: unknown, tools: ReadonlySet<number>): { tool: number } {
	const tool = number(record(value).tool);
	if (!tools.has(tool)) throw new Error('A milling operation refers to a missing tool.');
	return { tool };
}

const readRest = (value: unknown, tools: ReadonlySet<number>): NonNullable<PocketOperation['rest']> => ({ ...readRestTool(value, tools), leave: number(record(value).leave) });

function readTabs(value: unknown): CamTabs {
	const data = record(value);
	const places = data.places === undefined ? undefined : list(data.places).map(entry => entry === null ? null : list(entry).map(at => {
		const share = number(at);
		if (share < 0 || share > 1) throw invalid();
		return share;
	}));
	return { count: number(data.count), width: number(data.width), height: number(data.height), ...(places ? { places } : {}) };
}

/** Check an operation of a file. `tools` are the ids of the document's tools. */
export function readOperation(value: unknown, tools: ReadonlySet<number>): CamOperation {
	const data = record(value), feeds = record(data.feeds), heights = record(data.heights);
	const id = number(data.id), tool = number(data.tool);
	if (!Number.isSafeInteger(id) || id < 1 || typeof data.name !== 'string' || !data.name.trim()) throw invalid();
	if (!tools.has(tool)) throw new Error('A milling operation refers to a missing tool.');
	const base = {
		id, name: data.name.trim().slice(0, 80), ...(data.suppressed === true ? { suppressed: true as const } : {}), tool, speed: number(data.speed),
		feeds: { cut: number(feeds.cut), plunge: number(feeds.plunge), ramp: number(feeds.ramp) },
		heights: Object.fromEntries(heightNames.map(name => [name, readHeight(heights[name])])) as Record<HeightName, HeightRef>,
	};
	const kind = oneOf(data.kind, operationKinds);
	const after = data.rest === undefined ? {} : { rest: readRestTool(data.rest, tools) };
	const finish = () => ({
		faces: list(data.faces).map(readFacePick), ...(data.scallop === undefined ? {} : { scallop: number(data.scallop) }), slope: number(data.slope), leave: number(data.leave), tolerance: number(data.tolerance), ...after,
	});
	const operation: CamOperation = kind === 'face' ? {
		...base, kind, stepdown: number(data.stepdown), stepover: number(data.stepover), angle: number(data.angle), oneWay: flag(data.oneWay),
	} : kind === 'pocket' || kind === 'adaptive' ? {
		...base, kind, geometry: readPocketPicks(data.geometry), stepdown: number(data.stepdown), stepover: number(data.stepover), leave: number(data.leave),
		climb: flag(data.climb), entry: oneOf(data.entry, entries), rampAngle: number(data.rampAngle), ...(data.rest === undefined ? {} : { rest: readRest(data.rest, tools) }),
	} : kind === 'chamfer' ? {
		...base, kind, geometry: list(data.geometry).map(readContourPick), flip: flag(data.flip), width: number(data.width), tipOffset: number(data.tipOffset),
		climb: flag(data.climb), lead: number(data.lead),
	} : kind === 'bore' ? {
		...base, kind, holes: list(data.holes).map(readFacePick), pitch: number(data.pitch), stepover: number(data.stepover), leave: number(data.leave),
		climb: flag(data.climb), open: number(data.open), through: number(data.through),
	} : kind === 'rough' ? {
		...base, kind, stepdown: number(data.stepdown), stepover: number(data.stepover), leave: number(data.leave), climb: flag(data.climb), rampAngle: number(data.rampAngle), ...after,
	} : kind === 'parallel' ? {
		...base, kind, stepover: number(data.stepover), angle: number(data.angle), oneWay: flag(data.oneWay), ...finish(),
	} : kind === 'waterline' ? {
		...base, kind, stepdown: number(data.stepdown), climb: flag(data.climb), ...finish(),
	} : kind === 'contour' ? {
		...base, kind, geometry: list(data.geometry).map(readContourPick), flip: flag(data.flip), stepdown: number(data.stepdown), leave: number(data.leave),
		climb: flag(data.climb), entry: oneOf(data.entry, entries), rampAngle: number(data.rampAngle), lead: number(data.lead),
		...(data.tabs === undefined ? {} : { tabs: readTabs(data.tabs) }),
	} : {
		...base, kind, holes: list(data.holes).map(readFacePick), cycle: oneOf(data.cycle, ['drill', 'peck', 'chip', 'tap', 'sink'] as const),
		peck: number(data.peck), through: number(data.through), ...(data.width === undefined ? {} : { width: number(data.width) }),
	};
	const problem = operationProblem(operation);
	if (problem) throw new Error(`Invalid milling operation. ${problem}`);
	return operation;
}
