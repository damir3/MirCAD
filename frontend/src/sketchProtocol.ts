export interface Point2 {
  x: number;
  y: number;
}

export type Coordinates = [x: number, y: number];

export interface FaceKey {
  feature: number;
  role: string;
}

export interface ProjectedLine {
  neighbour: FaceKey;
  a: Coordinates;
  b: Coordinates;
}

export interface ProjectedEdge {
  key: string;
  segments: Segment[];
  approximate: boolean;
  vertices: [Coordinates, Coordinates];
  points: Coordinates[];
  line: ProjectedLine | null;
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

export interface Region {
  profile: Profile;
  area: number;
  signature: string;
  sides: NamedSide[];
}

export interface SketchPath {
  points: Coordinates[];
  construction: boolean;
}

export interface SketchDrawing {
  paths: SketchPath[];
  points: Coordinates[];
}

export interface SketchState {
  snapshot: unknown;
  drawing: SketchDrawing;
  regions: Region[];
  skippedRegions: number;
  hasProjectionConstraints: boolean;
  projectionError?: string;
}

export type EditorRequest =
  | { type: 'mircad:reset'; session: number; example: boolean }
  | { type: 'mircad:restore'; session: number; snapshot: unknown }
  | { type: 'mircad:resolve'; request: number; sketches: { id: number; snapshot: unknown }[] }
  | { type: 'mircad:resolve-projection'; request: number; snapshot: unknown; links: PointLink[]; edges: ProjectedEdge[]; constructionEdges: string[] }
  | { type: 'mircad:projection'; session: number; supported: boolean; edges: ProjectedEdge[]; constructionEdges: string[]; error?: string }
  | { type: 'mircad:fit' }
  | { type: 'mircad:name'; name: string }
  | { type: 'mircad:theme'; themeId: string };

export type EditorEvent =
  | { type: 'sketcher:projection-solved'; request: number; state: SketchState }
  | { type: 'sketcher:projection-error'; request: number; message: string }
  | { type: 'sketcher:projection-types'; session: number; constructionEdges: string[]; state: SketchState }
  | { type: 'sketcher:ready' }
  | { type: 'sketcher:show-model' }
  | { type: 'sketcher:theme'; themeId: string }
  | { type: 'sketcher:state'; session: number; state: SketchState; replaced: boolean; edited: boolean }
  | { type: 'sketcher:resolved'; request: number; sketches: { id: number; state: SketchState }[] }
  | { type: 'sketcher:resolve-error'; request: number; message: string }
  | { type: 'sketcher:error'; message: string };
