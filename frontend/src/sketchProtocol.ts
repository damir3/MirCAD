export interface Point2 {
  x: number;
  y: number;
}

export type Coordinates = [x: number, y: number];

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

export interface Region {
  profile: Profile;
  area: number;
  signature: string;
}

export interface SketchState {
  snapshot: unknown;
  regions: Region[];
  skippedRegions: number;
}

export type EditorRequest =
  | { type: 'mircad:reset'; example: boolean }
  | { type: 'mircad:restore'; snapshot: unknown }
  | { type: 'mircad:fit' };

export type EditorEvent =
  | { type: 'sketcher:ready' }
  | { type: 'sketcher:state'; state: SketchState; replaced: boolean }
  | { type: 'sketcher:error'; message: string };
