import type { Profile } from './sketchProtocol';

export interface ModelMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  faces: Uint32Array;
}

export type ModelRequest =
  | { type: 'extrude'; revision: number; depth: number; profile: Profile }
  | { type: 'export'; revision: number }
  | { type: 'clear' };

export type ModelResult =
  | { type: 'mesh'; revision: number; mesh: ModelMesh; volume: number }
  | { type: 'step'; revision: number; contents: string }
  | { type: 'error'; revision: number; operation: 'extrude' | 'export'; message: string };
