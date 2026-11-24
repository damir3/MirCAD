import type { FaceKey, Operation } from './modelProtocol';
import type { PointLink, Region, SketchState } from './sketchProtocol';

export interface RegionRef {
  signature: string;
  area: number;
}

export interface SketchFeature {
  id: number;
  name: string;
  support: FaceKey | null;
  snapshot: unknown;
  links: PointLink[];
  constructionEdges: string[];
}

export interface ExtrusionFeature {
  id: number;
  sketch: number;
  operation: Operation;
  depth: number;
  reverse: boolean;
  region: RegionRef | null;
}

export interface Project {
  format: 'mircad';
  version: 2;
  sketches: SketchFeature[];
  extrusions: ExtrusionFeature[];
}

export const emptyProject = (): Project => ({ format: 'mircad', version: 2, sketches: [], extrusions: [] });

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MirCAD document.');
  return value as Record<string, unknown>;
}

function id(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) {
    throw new Error('Invalid feature identifier.');
  }
  return value;
}

function depth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.001) throw new Error('Invalid extrusion depth.');
  return value;
}

function snapshot(value: unknown): unknown {
  const data = object(value);
  if (!Array.isArray(data.points) || !Array.isArray(data.constraints)) throw new Error('Invalid sketch snapshot.');
  return value;
}

function name(value: unknown): string {
  if (value === undefined) return 'Sketch 1';
  if (typeof value !== 'string') throw new Error('Invalid sketch name.');
  return value.trim().slice(0, 120) || 'Sketch 1';
}

function region(value: unknown): RegionRef | null {
  if (value === null) return null;
  const data = object(value);
  if (typeof data.signature !== 'string' || typeof data.area !== 'number' || !Number.isFinite(data.area)) {
    throw new Error('Invalid sketch profile reference.');
  }
  return { signature: data.signature, area: data.area };
}

function readLinks(value: unknown): PointLink[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Invalid projected edge links.');
  const used = new Set<string>();
  return value.map(entry => {
    const link = object(entry);
    const edge = object(link.edge);
    if (typeof link.point !== 'string' || used.has(link.point) || typeof edge.role !== 'string'
      || typeof link.along !== 'number' || !Number.isFinite(link.along) || link.along < 0
      || typeof link.offset !== 'number' || !Number.isFinite(link.offset) || typeof link.wasFixed !== 'boolean') {
      throw new Error('Invalid projected edge link.');
    }
    used.add(link.point);
    return { point: link.point, edge: { feature: id(edge.feature), role: edge.role },
      along: link.along, offset: link.offset, wasFixed: link.wasFixed };
  });
}

export function readProject(text: string): Project {
  const data = object(JSON.parse(text));
  if (data.format !== 'mircad') throw new Error('This is not a MirCAD file.');
  if (data.version === 1) {
    const legacy = data.extrusion === null ? null : object(data.extrusion);
    return {
      ...emptyProject(),
      sketches: [{ id: 1, name: name(data.sketchName), support: null, snapshot: snapshot(data.sketch), links: [], constructionEdges: [] }],
      extrusions: legacy ? [{ id: 2, sketch: 1, operation: 'new', depth: depth(legacy.depth), reverse: false,
        region: region(legacy.region) }] : [],
    };
  }
  if (data.version !== 2 || !Array.isArray(data.sketches) || !Array.isArray(data.extrusions)) {
    throw new Error('Unsupported MirCAD file version.');
  }
  const allIds = new Set<number>();
  function unique(value: unknown): number {
    const candidate = id(value);
    if (allIds.has(candidate)) throw new Error('Duplicate feature identifier.');
    allIds.add(candidate);
    return candidate;
  }
  const sketches: SketchFeature[] = data.sketches.map(value => {
    const sketch = object(value);
    const reference = sketch.support === null ? null : object(sketch.support);
    if (reference && typeof reference.role !== 'string') throw new Error('Invalid supporting face.');
    const construction = sketch.constructionEdges ?? [];
    if (!Array.isArray(construction) || construction.some(key => typeof key !== 'string')) {
      throw new Error('Invalid projected edge type.');
    }
    return {
      constructionEdges: [...new Set(construction)] as string[],
      id: unique(sketch.id), name: name(sketch.name), snapshot: snapshot(sketch.snapshot), links: readLinks(sketch.links),
      support: reference ? { feature: id(reference.feature), role: reference.role as string } : null,
    };
  });
  const extruded = new Set<number>();
  const built = new Set<number>();
  const extrusions: ExtrusionFeature[] = data.extrusions.map((value, i) => {
    const extrusion = object(value);
    const sketchId = id(extrusion.sketch);
    const sketch = sketches.find(candidate => candidate.id === sketchId);
    if (!sketch || extruded.has(sketchId) || (sketch.support && !built.has(sketch.support.feature))) {
      throw new Error('Invalid extrusion order or sketch dependency.');
    }
    const operation = extrusion.operation;
    if ((i === 0 ? operation !== 'new' : operation !== 'join' && operation !== 'cut')
      || typeof extrusion.reverse !== 'boolean') throw new Error('Invalid extrusion operation.');
    const feature = unique(extrusion.id);
    extruded.add(sketchId);
    built.add(feature);
    return { id: feature, sketch: sketchId, operation: operation as Operation, depth: depth(extrusion.depth),
      reverse: extrusion.reverse, region: region(extrusion.region) };
  });
  if (sketches.some(sketch => sketch.support && !built.has(sketch.support.feature))) {
    throw new Error('A sketch refers to an unknown operation.');
  }
  return { ...emptyProject(), sketches, extrusions };
}

export function resolvedRegion(state: SketchState | undefined, ref: RegionRef | null): Region | undefined {
  if (!state) return undefined;
  if (ref === null) return state.regions[0];
  const matching = state.regions.filter(region => region.signature === ref.signature);
  if (matching.length === 1) return matching[0];
  const exact = matching.filter(region => Math.abs(region.area - ref.area) < 1e-6);
  return exact.length === 1 ? exact[0] : undefined;
}
