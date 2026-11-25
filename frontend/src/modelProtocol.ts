import type { FaceKey, NamedSide, Profile, ProjectedEdge, SketchDrawing } from './sketchProtocol';

export type { FaceKey } from './sketchProtocol';

export type Operation = 'new' | 'join' | 'cut';

export type DatumAxis = 'XY' | 'XZ' | 'YZ';

export interface DatumPlane {
  axis: DatumAxis;
  offset: number;
}

export type ModelStep =
  | {
      kind: 'extrusion';
      id: number;
      support: FaceKey | null;
      plane?: DatumPlane;
      profile: Profile | null;
      profiles?: Profile[];
      faces?: FaceKey[];
      depth: number;
      taperAngle?: number;
      operation: Operation;
      target: number | null;
      reverse: boolean;
      sides: NamedSide[];
    }
  | { kind: 'union'; id: number; target: number; source: number };

export interface ModelMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  faces: Uint32Array;
}

export interface BodySummary {
  id: number;
  faces: ({ key: FaceKey } | null)[];
}

export interface DisplayBody extends BodySummary {
  /** Omitted when this body can reuse its existing viewport mesh. */
  mesh?: ModelMesh;
}

export interface BodyPick {
  body: number;
  face?: number;
}

export interface SketchPlane {
  origin: readonly [number, number, number];
  x_dir: readonly [number, number, number];
  y_dir: readonly [number, number, number];
}

export interface FaceProjection {
  frame: SketchPlane;
  edges: ProjectedEdge[];
  region?: Profile | null;
}

export interface SketchSupport {
  id: number;
  support: FaceKey;
}

export interface SketchPlacement extends SketchSupport {
  projection: FaceProjection | null;
}

export interface DisplayRegion {
  index: number;
  profile: Profile;
  area: number;
  signature: string;
}

export interface DisplaySketch {
  id: number;
  plane: SketchPlane;
  drawing: SketchDrawing;
  regions?: readonly DisplayRegion[];
  projection?: FaceProjection;
  constructionEdges: readonly string[];
}

export type ModelRequest =
  | { type: 'projection'; request: number; support: FaceKey; steps: ModelStep[] }
  | { type: 'rebuild'; revision: number; baseRevision?: number; steps: ModelStep[]; drafts: SketchSupport[]; incomplete?: string }
  | { type: 'export'; revision: number }
  | { type: 'clear' };

export type ModelResult =
  | { type: 'projection'; request: number; projection: FaceProjection }
  | { type: 'projection-error'; request: number; message: string }
  | { type: 'mesh'; revision: number; bodies: DisplayBody[]; placements: SketchPlacement[]; failure?: string }
  | { type: 'step'; revision: number; contents: string }
  | { type: 'error'; revision: number; operation: 'rebuild' | 'export'; message: string };
