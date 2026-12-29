export interface Point2 {
	x: number;
	y: number;
}

export type Coordinates = [x: number, y: number];

export interface FaceKey {
	feature: number;
	role: string;
	/** Of a face named by its number. It is no part of the name. */
	place?: FacePlace;
}

/**
 * What a face named by its number was when it was named: the topology it was counted in, and the
 * mean of the middles of its edges. They find it when that topology is no longer made.
 */
export interface FacePlace {
	topology: string;
	middle: readonly [x: number, y: number, z: number];
}

export interface ProjectedLine {
	neighbour: FaceKey;
	a: Coordinates;
	b: Coordinates;
}

export interface ProjectedEdge {
	key: string;
	segments: Exclude<Segment, { type: 'conic' }>[];
	approximate: boolean;
	vertices: [Coordinates, Coordinates];
	points: Coordinates[];
	line: ProjectedLine | null;
	/** Projected on its own by the Project tool. Its key is the ID of the external reference. */
	reference?: true;
	construction?: true;
}

/** An external reference of a sketch, as the host sees it. */
export interface SketchReferenceKey {
	id: string;
	source: unknown;
}

export interface PointLink {
	point: string;
	edge: FaceKey;
	along: number;
	offset: number;
	wasFixed: boolean;
}


export type Segment =
	| { type: 'line'; a: Coordinates; b: Coordinates }
	| { type: 'arc'; center: Coordinates; radius: number; start: number; sweep: number }
	| { type: 'conic'; a: Coordinates; apex: Coordinates; b: Coordinates; w: number }
	| { type: 'cubic'; p0: Coordinates; p1: Coordinates; p2: Coordinates; p3: Coordinates };

export interface Loop {
	segs: Segment[];
}

export interface Profile {
	outer: Loop;
	holes: Loop[];
}

export interface NamedSide {
	id: string;
	a: Coordinates;
	b: Coordinates;
}

export interface NamedCircle {
	id: string;
	center: Coordinates;
	radius: number;
}

/** A sketch curve that is neither a line nor a circle, as a spline or an ellipse, with its segments. */
export interface NamedCurve {
	id: string;
	segments: Segment[];
}

export interface Region {
	profile: Profile;
	area: number;
	signature: string;
	/** The curve IDs around each ring, the outer ring first. */
	boundary?: string;
	/**
	 * As `boundary`, each ID signed by the way the ring runs along its curve: `+` with it, `-`
	 * against it. The region lies left of every piece, so it tells apart regions on either side
	 * of the same curves, such as the two halves of a circle cut by its diameter.
	 */
	orientedBoundary?: string;
	sides: NamedSide[];
	circularSides?: NamedCircle[];
	curveSides?: NamedCurve[];
	/**
	 * The sketch text this is a part of, such as one letter. The parts of a text are one profile
	 * to pick and to refer to, and come after every region that curves of the sketch bound.
	 */
	text?: string;
}

export interface SketchPath {
	id?: string;
	lineId?: string;
	segments?: Segment[];
	points: Coordinates[];
	construction: boolean;
}

export interface SketchDrawing {
	paths: SketchPath[];
	points: Coordinates[];
	pointIds?: string[];
}

export interface SketchState {
	snapshot: unknown;
	drawing: SketchDrawing;
	regions: Region[];
	skippedRegions: number;
	/** Fonts of texts in the sketch that cannot be loaded here: those texts make no regions. */
	missingFonts?: string[];
	hasProjectionConstraints: boolean;
	projectionError?: string;
	parameterSolveError?: string;
}

export interface ProjectionResolution {
	state: SketchState;
	reattachment?: { links: PointLink[]; missingReferences: string[] };
}

/** A number, or an expression of parameters as text. */
export type SketchValue = number | string;
/** Where a point is, or the name or ID of one that is there already, such as `base.start`. */
export type SketchPlace = [SketchValue, SketchValue] | string;

/** Curves to draw. `as` names them for the constraints and the report. */
export type SketchCurveCommand = { as?: string; construction?: boolean } & (
	| { point: SketchPlace }
	| { line: { from: SketchPlace; to: SketchPlace } }
	| { polyline: { points: SketchPlace[]; closed?: boolean } }
	| { rect: { from: SketchPlace; to: SketchPlace } | { center: SketchPlace; width: SketchValue; height: SketchValue } }
	| { circle: { center: SketchPlace } & ({ radius: SketchValue } | { diameter: SketchValue }) }
	| { arc: { center: SketchPlace; from: SketchPlace; to: SketchPlace; clockwise?: boolean } | { from: SketchPlace; through: [SketchValue, SketchValue]; to: SketchPlace } }
	| { slot: { from: SketchPlace; to: SketchPlace; width: SketchValue } }
	| { polygon: { center: SketchPlace; radius: SketchValue; sides: number; angle?: number; to?: 'vertex' | 'side' } }
	| { ellipse: { center: SketchPlace; radii: [SketchValue, SketchValue]; angle?: number } }
	| { spline: { points: SketchPlace[]; closed?: boolean } }
);

/** One relation by its name, with what it holds between: `{ distance: ['a.start', 'b'], expression: 'width' }`. */
export type SketchConstraintCommand = { as?: string; expression?: SketchValue } & Record<string, unknown>;

/** What to do with a sketch, in this order. */
export interface SketchCommands {
	/** IDs of curves, points and constraints. */
	remove?: string[];
	/** New values of dimensions. */
	set?: { id: string; expression: SketchValue }[];
	geometry?: SketchCurveCommand[];
	constraints?: SketchConstraintCommand[];
}

export interface SketchBuildInput {
	/** The sketch to go on from; what it leaves out is empty. */
	snapshot?: unknown;
	links: PointLink[];
	/** What the model projects into the sketch. */
	edges: ProjectedEdge[];
	constructionEdges: string[];
	commands: SketchCommands;
	/** Names given to its curves, points and constraints before, with their IDs. */
	names?: Readonly<Record<string, string>>;
	parameters: Map<string, number>;
}

export interface SketchBuildReport {
	/** IDs of the curves, points and constraints that got a name. */
	names: Record<string, string>;
	degreesOfFreedom: number;
	/** The curves and points that can still move, by name where they have one. */
	free: string[];
	notes: string[];
}

export interface ViewRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface SketchViewport {
	session: number;
	rect: ViewRect;
	viewBox: ViewRect;
}

/** Starts the error of a sketch whose references have lost their source. */
export const MISSING_REFERENCES = 'Projected geometry is missing from the model';

export const SKETCH_EXPRESSION_FIELDS = ['expression', 'distance1Expression', 'distance2Expression', 'totalAngleExpression'] as const;

export type EditorRequest =
	| { type: 'mircad:reset'; session: number; parameters: Map<string, number> }
	| { type: 'mircad:restore'; session: number; snapshot: unknown; parameters: Map<string, number> }
	| { type: 'mircad:parameters'; session: number; snapshot: unknown; parameters: Map<string, number> }
	| { type: 'mircad:resolve'; request: number; sketches: { id: number; snapshot: unknown }[]; parameters: Map<string, number> }
	| { type: 'mircad:resolve-projection'; request: number; snapshot: unknown; links: PointLink[]; edges: ProjectedEdge[]; constructionEdges: string[]; parameters: Map<string, number>; reattach?: true }
	| ({ type: 'mircad:build-sketch'; request: number } & SketchBuildInput)
	| { type: 'mircad:projection'; session: number; supported: boolean; edges: ProjectedEdge[]; constructionEdges: string[]; error?: string; copy?: true; references?: SketchReferenceKey[]; keepView?: true }
	| { type: 'mircad:reference-hover'; points: Coordinates[] }
	/** Several at once are one step of the history. */
	| { type: 'mircad:add-references'; session: number; construction: boolean; references: { source: unknown; edge: ProjectedEdge }[] }
	/** Give references other sources and keep what is attached to them. */
	| { type: 'mircad:replace-references'; session: number; references: { id: string; source: unknown; edge: ProjectedEdge }[] }
	/** Whether meshes can be cut away above the sketch, and which references are from a section that has changed since. */
	| { type: 'mircad:section'; session: number; available: boolean; slice: boolean; outdated: number; lost: string[] }
	| { type: 'mircad:reference-rejected'; message: string }
	| { type: 'mircad:fit'; session?: number; request?: number }
	| { type: 'mircad:name'; name: string }
	/** Fonts that could not be loaded may be there now. */
	| { type: 'mircad:retry-fonts' }
	| { type: 'mircad:grid'; visible: boolean }
	| { type: 'mircad:theme'; themeId: string };

export type EditorEvent =
	| ({ type: 'sketcher:projection-solved'; request: number } & ProjectionResolution)
	| { type: 'sketcher:projection-error'; request: number; message: string }
	| { type: 'sketcher:sketch-built'; request: number; state: SketchState; report: SketchBuildReport }
	| { type: 'sketcher:build-error'; request: number; message: string }
	| { type: 'sketcher:ready'; curves?: boolean }
	| { type: 'sketcher:show-model' }
	| { type: 'sketcher:show-parameters'; session: number }
	| { type: 'sketcher:project-hover'; client: Coordinates | null }
	| { type: 'sketcher:project-pick'; client: Coordinates; construction: boolean }
	| { type: 'sketcher:slice'; slice: boolean }
	/** Cut the changed sections anew, or keep the curves as they are. */
	| { type: 'sketcher:update-section'; session: number; keep: boolean }
	| { type: 'sketcher:grid'; visible: boolean }
	| { type: 'sketcher:theme'; themeId: string }
	| { type: 'sketcher:state'; session: number; state: SketchState; replaced: boolean; edited: boolean; parametersApplied?: boolean }
	| { type: 'sketcher:fitted'; request: number; session: number; viewport?: SketchViewport }
	| { type: 'sketcher:resolved'; request: number; sketches: { id: number; state: SketchState }[] }
	| { type: 'sketcher:resolve-error'; request: number; message: string }
	| { type: 'sketcher:error'; message: string };
