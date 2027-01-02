/**
 * What an open MirCAD tab and the `mircad-mcp` process on the same computer say to each other
 * over a WebSocket. The tab connects and says hello with the token of its connection code; from
 * then on the process asks and the tab answers. Both sides import this file.
 */
export const agentProtocolVersion = 1;

/** Close codes of the socket after which the tab must not try again with the same code. */
export const agentCloseCodes = { badToken: 4401, badProtocol: 4400 } as const;

export type AgentErrorCode = 'not_connected' | 'busy' | 'unavailable' | 'invalid_request' | 'not_found' | 'timeout' | 'failed'
	/** The document changed since the agent read it. */
	| 'version_conflict'
	/** An operation of an edit cannot be done. */
	| 'invalid_operation'
	/** The edit can be done, but the part does not build after it. */
	| 'build_failed'
	/** MirCAD asks the user something first. */
	| 'needs_user'
	/** A path outside the folders that the server may use. */
	| 'not_allowed'
	| 'file_exists';

/** The largest file that is read or written. It travels in one message, in base64. */
export const maxFileSize = 256 * 1024 ** 2;

export const screenshotViews = ['current', 'home', 'front', 'back', 'left', 'right', 'top', 'bottom'] as const;
export type ScreenshotView = typeof screenshotViews[number];

export interface AgentStatus {
	document: {
		name: string;
		/** Changes with every edit, undo and redo, and is never the same in two tabs or after a reload. */
		version: string;
		unsavedChanges: boolean;
	};
	/** What is on screen; absent when there is no screen. */
	workspace?: ViewWorkspace;
	/** Why the document cannot be changed right now; absent when it can. */
	busy?: string;
	parts: { id: number; name: string; active?: true }[];
	/** The part open in the Model workspace. */
	activePart: { sketches: number; features: number; bodies: number };
	/** The last build of what the workspace shows: the active part, or every part of the assembly. */
	build: { state: 'empty' | 'building' | 'ready' | 'failed'; message: string };
	assembly?: { components: number; joints: number };
	/** What Manufacture has. */
	cam?: { setups: number; operations: number; tools: number; programs?: number };
	/** Whether the tab is on screen. A hidden one works too, but browsers slow it down. */
	tabVisible?: boolean;
}

export const camCounts = ({ setups, tools, programs }: { setups: readonly { operations: readonly unknown[] }[]; tools: readonly unknown[]; programs?: readonly unknown[] }): NonNullable<AgentStatus['cam']> => ({
	setups: setups.length, operations: setups.reduce((sum, { operations }) => sum + operations.length, 0), tools: tools.length, ...(programs?.length ? { programs: programs.length } : {}),
});

export const shownWorkspaces = ['model', 'assembly', 'manufacture'] as const;
export type ShownWorkspace = typeof shownWorkspaces[number];

export interface ScreenshotOptions {
	/** Opens this workspace first, for the user too. By default the picture is of the one on screen. */
	workspace?: ShownWorkspace;
	/** The view on screen, or a standard one. */
	view: ScreenshotView;
	/** Frame everything that shows. Standard views always do. */
	fit: boolean;
	/** The longer side of the image, in pixels. It is never enlarged. */
	maxSize: number;
	/** Bodies in the Model and Surface workspaces, components in Assembly: show only these. */
	only?: number[];
	/** Leave these out of the picture. */
	hide?: number[];
	/** Frame these. */
	frame?: number[];
	/** Frame a small place. */
	zoom?: ZoomPlace;
	/** False leaves the sketches out. */
	sketches?: boolean;
	/** False leaves out the meshes that the part is drawn after; true shows them beside `only` too. */
	references?: boolean;
	section?: SectionCut;
	/** Manufacture: select this setup first, for the user too. */
	setup?: number;
	/** Manufacture: select this operation first, which then shows alone. */
	operation?: number;
}

export const viewWorkspaces = ['model', 'surface', 'sheet_metal', 'assembly', 'manufacture'] as const;
export type ViewWorkspace = typeof viewWorkspaces[number];

/** What can be hidden in a part. Components of the assembly are hidden with `editAssembly`. */
export const viewLayers = ['bodies', 'sketches', 'construction', 'sections', 'references'] as const;
export type ViewLayer = typeof viewLayers[number];
export type LayerItems = Partial<Record<ViewLayer, number[] | 'all'>>;

export type StandardView = Exclude<ScreenshotView, 'current'>;

/** How the document looks, for the user and in the files that are written of it. It is no step of Undo. */
export interface ViewChange {
	workspace?: ViewWorkspace;
	/** The side to look from, or the way from the model to the viewer. Frames everything that shows, or `frame`. */
	view?: StandardView | Triple;
	/** Frame everything that shows, without turning. */
	fit?: boolean;
	/** Bodies, or components in Assembly, to frame. */
	frame?: number[];
	/** Items of the active part. `all` comes first, and the ids of the other list are then taken out of it. */
	show?: LayerItems;
	hide?: LayerItems;
}

export interface ViewState {
	workspace: ViewWorkspace;
	/** Of the active part. A layer whose `group` is off does not show at all. */
	layers: Record<ViewLayer, { group: boolean; hidden: ReadonlySet<number> }>;
}

/** A face, an edge, a body or a point, in the coordinates of what the picture shows. */
export interface ZoomPlace {
	at: GeometryRef | Triple;
	/** How much to show around the middle of it, in mm. */
	size?: number;
}

export const sectionPlanes = ['XY', 'XZ', 'YZ'] as const;

/** Cuts the view by a plane `offset` mm from an origin plane, and takes away what is between it and the viewer. */
export interface SectionCut {
	plane: typeof sectionPlanes[number];
	offset: number;
	/** Take away the far side instead. */
	flip: boolean;
}

export interface Screenshot {
	/** A PNG, in base64. */
	data: string;
	width: number;
	height: number;
}

export type Triple = [number, number, number];

export const documentSections = ['parameters', 'timeline', 'bodies', 'construction', 'sections', 'materials', 'references', 'assembly', 'bom', 'cam'] as const;
/** What is told when nothing is asked for: all but the BOM, which measures every part, and Manufacture, which works out every toolpath. */
export const usualSections = documentSections.filter(section => section !== 'bom' && section !== 'cam');
export type DocumentSection = typeof documentSections[number];

export interface DocumentQuery {
	/** The active part when left out. */
	part?: number;
	/** `usualSections` when left out. */
	include?: DocumentSection[];
	/** Timeline items to give in full. */
	items?: number[];
}

/** The names of faces and edges as the model has them, written out here so that the server does not depend on the application. */
export interface FaceName {
	feature: number;
	role: string;
	place?: { topology: string; middle: readonly [number, number, number] };
}
export type EdgeName =
	| { faces: [FaceName, FaceName] }
	| { face: FaceName; border: string }
	| { feature: number; signature: string; index: number; middle?: readonly [number, number, number] };

/**
 * A face or edge by the name MirCAD keeps for it through rebuilds. `index`, its place in the body as
 * it is built now, tells apart those that share a name or have none.
 */
export interface GeometryRef {
	/** One of the two: a part, in its own coordinates, or a component, where it stands in the assembly. */
	part?: number;
	component?: number;
	body: number;
	/** Null for one without a name, which only `index` tells. */
	face?: FaceName | null;
	edge?: EdgeName | null;
	index?: number;
}

export const faceTypes = ['plane', 'cylinder', 'cone', 'sphere', 'torus', 'freeform'] as const;
export const edgeTypes = ['line', 'circle', 'arc', 'curve'] as const;
export type FaceType = typeof faceTypes[number];
export type EdgeType = typeof edgeTypes[number];

export interface GeometryQuery {
	kind: 'face' | 'edge';
	part?: number;
	component?: number;
	body?: number;
	type?: FaceType | EdgeType;
	/** Planar faces that look this way. */
	normal?: Triple;
	/** Straight edges and the axes of round faces that run along this, either way; the axes of round edges when `type` or `radius` asks for those. */
	parallelTo?: Triple;
	/** Round faces and edges. */
	radius?: { min: number; max: number };
	/** Cylindrical and conical faces: `inside` of a hole or `outside` of a shaft. */
	side?: 'inside' | 'outside';
	/** What this operation made. */
	feature?: number;
	/** Edges around this face. */
	face?: GeometryRef;
	/** Nearest first. */
	near?: Triple;
	limit: number;
}

export type MeasureTargetRef = GeometryRef | (GeometryRef & { end: 'start' | 'end' }) | { point: Triple };

/** What an edit names and deletes. A body has the id of the operation that makes it. */
export const itemKinds = ['feature', 'sketch', 'construction', 'section', 'body', 'reference'] as const;
export type ItemKind = typeof itemKinds[number];

/** The ID of an item, or `$name` of one that an operation before made in the same edit with `as`. */
export type ItemRef = number | string;

/** What a sketch is drawn on. */
export type SketchPlaneRef = typeof sectionPlanes[number]
	| { axis: typeof sectionPlanes[number]; offset?: number }
	/** A ref of `findGeometry`, or a filter that one planar face fits. */
	| { face: Record<string, unknown>; body?: ItemRef }
	| { construction: ItemRef }
	| { origin: Triple; normal: Triple | string }
	/** A flat surface of a mesh. */
	| MeshSurfaceRef;

/** A surface of a mesh: by the number that `readReference` gives, or the one nearest to a point. */
export interface MeshSurfaceRef {
	reference: ItemRef;
	surface?: number;
	near?: Triple;
}

/** Curves that the plane of a sketch cuts out of a mesh. They are fixed in the sketch. */
export interface SketchMeshCurves {
	reference: ItemRef;
	/** By the names that `readReference` gives: an outline, such as "1", or one of its curves, such as "1.2". All when left out. */
	curves?: string[];
	/** What the curves are called: `name.1.2`. */
	as?: string;
	construction?: boolean;
}

/** Curves and constraints as the sketch editor takes them; it checks them itself. */
interface SketchDrawingCommands {
	mesh?: SketchMeshCurves | SketchMeshCurves[];
	geometry?: Record<string, unknown>[];
	constraints?: Record<string, unknown>[];
}

export type MaterialChoice = number | string | null | Record<string, unknown>;

export type PartOperation =
	/** Creates the parameter when there is none of this name; it needs an expression then. */
	| { op: 'set_parameter'; name: string; expression?: string | number; comment?: string }
	| { op: 'rename_parameter'; name: string; to: string }
	| { op: 'delete_parameter'; name: string }
	/** Changes the fields of an operation, as `items` of the document gives them; text in a number's place is an expression. */
	| { op: 'edit_feature'; id: ItemRef; set?: Record<string, unknown>; unset?: string[] }
	/** The other fields are those of the kind: `describeOperations` gives them. */
	| ({ op: 'add_feature'; as?: string; kind: string; name?: string } & Record<string, unknown>)
	| ({ op: 'add_sketch'; as?: string; name?: string; plane?: SketchPlaneRef } & SketchDrawingCommands)
	/** Removes, then sets dimensions, then draws. `update_mesh` cuts its curves of meshes anew, where the meshes are now. */
	| ({ op: 'edit_sketch'; id: ItemRef; update_mesh?: boolean; remove?: string[]; dimensions?: { id: string; expression: string | number }[] } & SketchDrawingCommands)
	/** The other fields are those of the mode. */
	| ({ op: 'add_construction'; as?: string; mode: string; name?: string } & Record<string, unknown>)
	| ({ op: 'edit_construction'; id: ItemRef; mode: string } & Record<string, unknown>)
	/** Scales a mesh, then puts it at a pose or on a plane, then moves and turns it. */
	| ({ op: 'edit_reference'; id: ItemRef } & ReferenceFields)
	/** A material of the document, a built-in one, or a new one; none with null. */
	| { op: 'set_material'; bodies: ItemRef[]; material: MaterialChoice }
	/** What the sheet metal operations of the part share. Text in the place of a number is an expression. */
	| ({ op: 'set_sheet_rule' } & SheetRuleFields)
	/** Flat patterns laid out on a sheet, as a sketch. */
	| ({ op: 'add_nest'; as?: string; name?: string } & NestFields)
	/** Lays a nest out anew, also with nothing else to change. */
	| ({ op: 'edit_nest'; id: ItemRef } & NestFields)
	/** Rolls the timeline back to just after an item, to its start with null, or forward to the end. */
	| { op: 'set_marker'; after: ItemRef | null | 'end' }
	| { op: 'suppress'; ids: ItemRef[]; suppressed?: boolean }
	| { op: 'rename'; kind: ItemKind; id: ItemRef; name: string }
	/** With `cascade`, also what depends on the item. */
	| { op: 'delete'; kind: ItemKind; id: ItemRef; cascade?: boolean };

export interface SheetRuleFields {
	/** What new sheets are made of, as in `set_material`. */
	material?: MaterialChoice;
	thickness?: number | string;
	radius?: number | string;
	kFactor?: number | string;
	gap?: number | string;
	clearance?: number | string;
	kerf?: number | string;
	corner?: string;
	cornerRelief?: { shape?: string; size?: number | string };
	bendRelief?: { shape?: string; size?: number | string };
}

export interface NestFields {
	parts?: { pattern: ItemRef; quantity?: number }[];
	size?: [number, number];
	gap?: number;
	margin?: number;
	turns?: string;
}

export interface ReferenceFields {
	/** Millimeters in a unit of the file. The middle of the mesh stays where it is. */
	scale?: number;
	/** Where the origin of the file is in the part. */
	position?: Triple;
	/** In degrees about the axes of the part: X, then Y, then Z. */
	rotation?: Triple;
	place?: ReferencePlace;
	move?: Triple;
	/** Turns it further, about `pivot` or its middle, before it moves. */
	turn?: Triple;
	pivot?: Triple;
	/** From 0.1 to 1. */
	opacity?: number;
	/** How near to a surface the mesh is on it, in mm; null for what its noise says. */
	tolerance?: number | null;
}

/** Puts a mesh on an origin plane by its own geometry. Each of these is a place on the mesh, without its id. */
export interface ReferencePlace {
	plane?: typeof sectionPlanes[number];
	/** Goes onto the plane, with the mesh on the positive side; a round one stands with its axis square to it. */
	surface?: Record<string, unknown>;
	/** Goes along the first axis of the plane. */
	along?: Record<string, unknown>;
	/** Goes over the origin. */
	origin?: Record<string, unknown>;
	flip?: boolean;
	/** A further turn about the normal of the plane, in degrees. */
	angle?: number;
}

/** Operations made together: all of them as one undoable step, or none. */
export interface PartEdit {
	/** The version of the document the agent has read. */
	expectedVersion: string;
	/** What the edit is, for the user. */
	label: string;
	operations: PartOperation[];
	/** The part to change. Another one than the active is opened first. */
	part?: number;
	/** Try the edit and report what it would do. */
	dryRun?: boolean;
	/** Make it even if operations fail after it. */
	allowBroken?: boolean;
}

/** Operations on the parts of the document, made together as one undoable step. */
export type DocumentOperation =
	| { op: 'add_part'; as?: string; name?: string }
	| { op: 'rename_part'; id: ItemRef; name: string }
	| { op: 'duplicate_part'; id: ItemRef; as?: string; name?: string }
	/** The part that `editPart` changes. Opening one is no step of Undo by itself. */
	| { op: 'activate_part'; id: ItemRef }
	/** With `cascade`, also its components in the assembly. */
	| { op: 'delete_part'; id: ItemRef; cascade?: boolean };

export interface DocumentEdit {
	expectedVersion: string;
	label: string;
	operations: DocumentOperation[];
}

/** A number, or an expression with parameters of the document. */
export type NumberOrText = number | string;

export const jointTypeNames = ['rigid', 'revolute', 'slider', 'cylindrical', 'pinSlot', 'planar', 'ball'] as const;
export const jointAxisNames = ['x', 'y', 'z'] as const;
export const dofNames = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz'] as const;
type DofName = typeof dofNames[number];

/** A place on a component, in the coordinates of its part; the origin of the part when left out. */
export interface JointPlace {
	component: ItemRef;
	place?: 'origin' | Triple | Record<string, unknown>;
}

export interface JointFields {
	type?: typeof jointTypeNames[number];
	child?: JointPlace;
	parent?: JointPlace;
	/** Joins the components as they stand: the parent then has no place. */
	asBuilt?: boolean;
	axis?: typeof jointAxisNames[number];
	offset?: [NumberOrText, NumberOrText, NumberOrText];
	angle?: NumberOrText;
	flip?: boolean;
	values?: Partial<Record<DofName, NumberOrText>>;
	limits?: Partial<Record<DofName, { min?: number; max?: number; rest?: number } | null>>;
	name?: string;
	suppressed?: boolean;
}

interface LinkEnd {
	joint: ItemRef;
	/** May be left out for a joint that moves in one way. */
	dof?: DofName;
}

export interface LinkFields {
	driver?: LinkEnd;
	driven?: LinkEnd;
	ratio?: number;
	offset?: number;
	name?: string;
}

export interface ExplodeStepFields {
	/** Every component is in one of the moves. */
	moves?: { components: ItemRef[]; translation: Triple }[];
	/** All components of the step turn about the pivot, in degrees, before they move. */
	turn?: { pivot: Triple; angles: Triple } | null;
	/** The step it plays after, or null for the first; the last by default. */
	after?: ItemRef | null;
}

export type AssemblyOperation =
	/** `rotation` is in degrees about the axes of the assembly: X, then Y, then Z. */
	| { op: 'add_component'; as?: string; part: number; position?: Triple; rotation?: Triple; grounded?: boolean; name?: string }
	| { op: 'edit_component'; id: ItemRef; part?: number; position?: Triple; rotation?: Triple; grounded?: boolean; hidden?: boolean; suppressed?: boolean; name?: string }
	| ({ op: 'add_joint'; as?: string } & JointFields)
	| ({ op: 'edit_joint'; id: ItemRef } & JointFields)
	| ({ op: 'add_motion_link'; as?: string } & LinkFields)
	| ({ op: 'edit_motion_link'; id: ItemRef } & LinkFields)
	| { op: 'add_rigid_group'; as?: string; components: ItemRef[]; name?: string }
	/** The first step makes the exploded view, collapsed. */
	| ({ op: 'add_explode_step'; as?: string } & ExplodeStepFields)
	| ({ op: 'edit_explode_step'; id: ItemRef } & ExplodeStepFields)
	/** Shows the components exploded or assembled, and how far the steps are played: 1 is all of them. */
	| { op: 'set_explode'; shown?: boolean; factor?: number }
	/** A component, joint, motion link, rigid group or explode step; with `cascade`, also what depends on it. */
	| { op: 'delete'; id: ItemRef; cascade?: boolean };

export interface AssemblyEdit {
	expectedVersion: string;
	label: string;
	operations: AssemblyOperation[];
	dryRun?: boolean;
	/** Make it even if joints do not close. */
	allowBroken?: boolean;
}

export const camToolKinds = ['flat', 'ball', 'bull', 'vbit', 'drill', 'countersink', 'tap'] as const;
export const camOperationKinds = ['face', 'pocket', 'adaptive', 'contour', 'chamfer', 'drill', 'bore', 'rough', 'parallel', 'waterline'] as const;
export const camHeightNames = ['clearance', 'retract', 'top', 'bottom'] as const;

/** Lengths in mm, from the tip up; speeds in rpm, feeds in mm/min. What is left out of a new tool gets a usual value for its kind and diameter. */
export interface CamToolFields {
	kind?: typeof camToolKinds[number];
	diameter?: number;
	/** T in G-code. */
	number?: number;
	name?: string;
	corner?: number;
	angle?: number;
	tip?: number;
	pitch?: number;
	flutes?: number;
	cutLength?: number;
	stickout?: number;
	shank?: number;
	holder?: { diameter?: number; length?: number };
	speed?: number;
	feed?: number;
	plunge?: number;
}

export interface CamSetupFields {
	name?: string;
	/** The active part when left out. */
	part?: number;
	bodies?: number[] | 'all';
	fixtures?: number[];
	stock?: Record<string, unknown>;
	/** Where Z of the program goes: `+z`, or out of a flat face. */
	up?: string | Record<string, unknown>;
	flip?: boolean;
	turn?: number;
	/** A place of the box of the stock or of the part, or a point of the part. */
	origin?: Record<string, unknown>;
	offset?: number;
	/** A machine by its name or its control, or one with other values than that. */
	machine?: string | Record<string, unknown>;
	program?: number;
}

/** The fields of each kind are checked with the kind: `describeOperations` gives them. */
export type CamOperationFields = {
	tool?: ItemRef;
	name?: string;
	suppressed?: boolean;
	speed?: number;
	feeds?: { cut?: number; plunge?: number; ramp?: number };
	heights?: Partial<Record<typeof camHeightNames[number], number | Record<string, unknown>>>;
} & Record<string, unknown>;

/** G-code from a file, which is played on the stock of a setup. */
export interface CamProgramFields {
	name?: string;
	/** What is in the file. The server reads it: an agent gives its path. */
	text?: string;
	/** What its numbers are in, when it does not say so itself. */
	unit?: typeof programUnits[number];
	/** The tools that it means by its numbers. Those left out are found by their number and the comments. */
	tools?: { number: number; tool: ItemRef }[];
}
export const programUnits = ['mm', 'inch'] as const;

/** Setups, tools, milling operations and programs share their ids. */
export type CamEditOperation =
	| ({ op: 'add_tool'; as?: string } & CamToolFields)
	| ({ op: 'edit_tool'; id: ItemRef } & CamToolFields)
	| ({ op: 'add_setup'; as?: string } & CamSetupFields)
	| ({ op: 'edit_setup'; id: ItemRef } & CamSetupFields)
	| ({ op: 'add_operation'; as?: string; setup: ItemRef; kind: typeof camOperationKinds[number]; after?: ItemRef | null } & CamOperationFields)
	| ({ op: 'edit_operation'; id: ItemRef } & CamOperationFields)
	| ({ op: 'add_program'; as?: string; setup: ItemRef } & CamProgramFields)
	| ({ op: 'edit_program'; id: ItemRef } & CamProgramFields)
	/** After another operation of the same setup, or after another setup; to the first place with null. */
	| { op: 'move'; id: ItemRef; after: ItemRef | null }
	| { op: 'delete'; id: ItemRef };

export interface CamEdit {
	expectedVersion: string;
	label: string;
	operations: CamEditOperation[];
	dryRun?: boolean;
	/** Make it even if toolpaths cannot be made after it. */
	allowBroken?: boolean;
}

/** A moment of a program: the end of an operation, or of a line of a program from a file, a time from its start in seconds, or a number of moves. */
export type ProgramMoment = { operation: number } | { line: number } | { time: number } | { move: number };
export const simulationColors = ['operation', 'deviation'] as const;

export interface SimulationRequest {
	/** The only one when left out. */
	setup?: number;
	/** A program from a file, in place of the operations of the setup. */
	program?: number;
	/** The end when left out. */
	at?: ProgramMoment;
	/** What the surface may differ from the part, in mm. */
	tolerance?: number;
	/** Shows the stock at that moment in Manufacture, for the user too, and takes a picture of it. */
	picture?: SimulationPicture;
}

export interface SimulationPicture {
	view?: ScreenshotView;
	maxSize?: number;
	/** What colors the stock: the operation that cut it, or how far it is from the part. */
	colors?: typeof simulationColors[number];
	/** The tool, with its holder. */
	tool?: boolean;
	zoom?: { at: Triple; size?: number };
}

export interface ProgramRequest {
	setup?: number;
	/** A page for the one who sets the machine up. */
	setupSheet?: boolean;
	/** Give the program out although the simulation found collisions or gouges. */
	allowCollisions?: boolean;
	/** The user has read the warning about G-code, and agreed to it for this program. */
	riskAccepted?: boolean;
}

/** Looks for solids that share material: of a part, or of the assembly as its joints place it. */
export interface InterferenceCheck {
	part?: number;
	bodies?: number[];
	assembly: boolean;
	/** Without them, all that show. */
	components?: number[];
	/** Joints at other values than now: each position is checked, and the document stays as it is. */
	positions?: JointPosition[];
}

/** Values of some joints. The others stay where they are. */
export type JointPosition = { joint: number; values: Partial<Record<DofName, number>> }[];

/**
 * Takes joints through a range of values, each step from where the one before left the assembly, as a drag
 * does. The document stays as it is.
 */
export interface MotionRequest {
	/** These move together, from the first step to the last. */
	drive: {
		joint: number;
		/** May be left out for a joint that moves in one way. */
		dof?: DofName;
		/** Where the joint stands now, when left out. */
		from?: number;
		to: number;
		/** What expressions call the value. */
		as?: string;
	}[];
	steps: number;
	watch: MotionWatch[];
	/** Checked at every step. Both sides are expressions with the names of `drive` and `watch`, and parameters. */
	expect: { value: string; equals: string; tolerance: number }[];
	/** How many of the steps to list. */
	rows: number;
}

/** A value of a joint, or where a point of a component goes, in the assembly. */
export type MotionWatch = { as: string; joint: number; dof?: DofName } | { as: string; component: number; at?: Triple };

/** Looks at how faces meet along their edges. */
export interface SeamCheck {
	part?: number;
	bodies?: number[];
	/** What still counts as none: mm, degrees and 1/mm. */
	tolerances: { gap: number; angle: number; curvature: number };
	limit: number;
}

export type CheckRequest =
	| ({ kind: 'interference' } & Partial<InterferenceCheck>)
	| ({ kind: 'seams' } & Partial<Omit<SeamCheck, 'tolerances'>> & { tolerances?: Partial<SeamCheck['tolerances']> });

export interface HistoryRequest {
	direction: 'undo' | 'redo';
	steps: number;
	/** Go through changes that the user made too. */
	includeUser?: boolean;
}

export const meshSurfaceTypes = ['plane', 'cylinder', 'cone', 'sphere'] as const;

/** Reads a mesh that a part is drawn after: the surfaces it stands for, or what a plane cuts out of it. */
export type ReferenceQuery = { reference: number; part?: number } & (
	| {
		kind: 'surfaces';
		type?: typeof meshSurfaceTypes[number];
		/** Flat ones that look this way. */
		normal?: Triple;
		/** Round ones with their axis along this, either way. */
		parallelTo?: Triple;
		radius?: { min: number; max: number };
		side?: 'inside' | 'outside';
		/** Nearest first, instead of the largest. */
		near?: Triple;
		limit: number;
	}
	/** The plane is that of a new sketch, or of one that is there. */
	| { kind: 'section'; plane: SketchPlaneRef | { sketch: number } }
);

/** What becomes of a file: it is opened in place of the document, or its contents are added to that. */
export const fileUses = ['document', 'bodies', 'components', 'reference'] as const;
export type FileUse = typeof fileUses[number];
export const fileUnits = ['mm', 'cm', 'm', 'inch'] as const;

export interface FileToOpen {
	/** With its extension, which tells what it is. */
	name: string;
	/** The contents, in base64. */
	data: string;
	use: FileUse;
	/** For a reference. STL files do not say their units, nor which way is up. */
	units?: typeof fileUnits[number];
	up?: 'y' | 'z';
	/** Simplifies larger meshes to about so many triangles. */
	maxTriangles?: number;
}

export const exportFormats = ['step', 'stl', '3mf', 'dxf', 'csv'] as const;

export interface ExportRequest {
	format: typeof exportFormats[number];
	/** The active part when neither this nor `assembly` is given. */
	part?: number;
	assembly?: boolean;
	/** Only these bodies of the part. */
	bodies?: number[];
	/** 3MF only: each part flat on the print bed, one beside another. */
	plate?: boolean;
	/** DXF and CSV only: a Flat Pattern, or for DXF a nest. The only one when left out. */
	item?: number;
}

/** A file made in the tab, for the server to write. The other fields are for the agent. */
export type MadeFile = { data: string } & Record<string, unknown>;

/** Every command: what it takes and what it gives back. */
export interface AgentCommands {
	status: { params: undefined; result: AgentStatus };
	screenshot: { params: ScreenshotOptions; result: Screenshot };
	setView: { params: ViewChange; result: Record<string, unknown> };
	document: { params: DocumentQuery; result: Record<string, unknown> };
	findGeometry: { params: GeometryQuery; result: Record<string, unknown> };
	measure: { params: { targets: MeasureTargetRef[] }; result: Record<string, unknown> };
	readReference: { params: ReferenceQuery; result: Record<string, unknown> };
	describeOperations: { params: { kinds?: string[] }; result: Record<string, unknown> };
	editPart: { params: PartEdit; result: Record<string, unknown> };
	tryMotion: { params: Partial<MotionRequest>; result: Record<string, unknown> };
	newDocument: { params: undefined; result: Record<string, unknown> };
	check: { params: CheckRequest; result: Record<string, unknown> };
	editDocument: { params: DocumentEdit; result: Record<string, unknown> };
	editAssembly: { params: AssemblyEdit; result: Record<string, unknown> };
	editCam: { params: CamEdit; result: Record<string, unknown> };
	simulate: { params: SimulationRequest; result: { picture?: Screenshot } & Record<string, unknown> };
	/** The files are in base64. */
	exportProgram: { params: ProgramRequest; result: { files: { name: string; data: string }[] } & Record<string, unknown> };
	history: { params: HistoryRequest; result: Record<string, unknown> };
	openFile: { params: FileToOpen; result: Record<string, unknown> };
	saveCopy: { params: undefined; result: MadeFile };
	exportModel: { params: ExportRequest; result: MadeFile };
}

export type AgentCommandName = keyof AgentCommands;

export type TabMessage =
	| { type: 'hello'; protocol: number; token: string }
	/** The user turned to this tab: commands go to the tab used last. */
	| { type: 'focus' }
	| { type: 'result'; id: number; result: unknown }
	| { type: 'error'; id: number; code: AgentErrorCode; message: string; details?: Record<string, unknown> };

export type ServerMessage =
	| { type: 'welcome' }
	| { type: 'request'; id: number; command: string; params?: unknown }
	/** Nobody waits for the answer any more. An edit that has not been made yet is not made. */
	| { type: 'cancel'; id: number };

export class AgentError extends Error {
	constructor(readonly code: AgentErrorCode, message: string, readonly details?: Record<string, unknown>) {
		super(message);
		this.name = 'AgentError';
	}
}

/** Also for an error of code bundled on its own, which has another class of the same name. */
export const isAgentError = (error: unknown): error is AgentError => error instanceof Error && error.name === 'AgentError';

export interface ConnectionCode {
	port: number;
	token: string;
}

/** The address fragment of a connection link, as in `http://127.0.0.1:5174/#mcp=5190:token`. */
const linkMark = '#mcp=';

export function connectionCode({ port, token }: ConnectionCode): string {
	return `${port}:${token}`;
}

export function connectionLink(app: string, code: ConnectionCode): string {
	return app.replace(/#.*$/, '') + linkMark + connectionCode(code);
}

/** Reads a connection code, or the whole link it came in. */
export function readConnectionCode(text: string): ConnectionCode | undefined {
	const mark = text.indexOf(linkMark);
	const match = /^(\d{1,5}):([\w-]{16,128})$/.exec((mark < 0 ? text : text.slice(mark + linkMark.length)).trim());
	const port = Number(match?.[1]);
	return match && port > 0 && port < 65536 ? { port, token: match[2] } : undefined;
}
