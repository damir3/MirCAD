import type { FaceKey, NamedSide, Profile, ProjectedEdge } from './sketchProtocol';

export type { FaceKey } from './sketchProtocol';

export type Operation = 'new' | 'join' | 'cut';

export interface ModelStep {
  id: number;
  support: FaceKey | null;
  profile: Profile;
  depth: number;
  operation: Operation;
  reverse: boolean;
  sides: NamedSide[];
}

export interface ModelMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  faces: Uint32Array;
}

export type ModelRequest =
  | { type: 'projection'; request: number; support: FaceKey; steps: ModelStep[] }
  | { type: 'rebuild'; revision: number; steps: ModelStep[]; incomplete?: string }
  | { type: 'export'; revision: number }
  | { type: 'clear' };

export type ModelResult =
  | { type: 'projection'; request: number; edges: ProjectedEdge[] }
  | { type: 'projection-error'; request: number; message: string }
  | { type: 'mesh'; revision: number; mesh: ModelMesh; volume: number; faces: ({ key: FaceKey } | null)[]; failure?: string }
  | { type: 'step'; revision: number; contents: string }
  | { type: 'error'; revision: number; operation: 'rebuild' | 'export'; message: string };
