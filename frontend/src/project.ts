import type { DatumPlane, FaceKey, ModelStep, Operation } from './modelProtocol';
import type { PointLink, Region, SketchState } from './sketchProtocol';

export interface RegionRef {
  signature: string;
  area: number;
}

export interface SketchFeature {
  id: number;
  name: string;
  support: FaceKey | null;
  plane?: DatumPlane;
  snapshot: unknown;
  links: PointLink[];
  constructionEdges: string[];
}

export type ExtrudeSourceRef =
  | { kind: 'sketch'; sketch: number; region: RegionRef | null }
  | { kind: 'face'; face: FaceKey };

export interface ExtrusionFeature {
  kind: 'extrusion';
  id: number;
  suppressed?: boolean;
  sketch: number | null;
  face?: FaceKey | null;
  sources?: ExtrudeSourceRef[];
  operation: Operation;
  target: number | null;
  depth: number;
  taperAngle?: number;
  reverse: boolean;
  region: RegionRef | null;
}

export function extrusionSources(feature: ExtrusionFeature): ExtrudeSourceRef[] {
  if (feature.sources?.length) return feature.sources;
  if (feature.sketch !== null) return [{ kind: 'sketch', sketch: feature.sketch, region: feature.region }];
  if (feature.face) return [{ kind: 'face', face: feature.face }];
  return [];
}

export interface UnionFeature {
  kind: 'union';
  id: number;
  suppressed?: boolean;
  target: number;
  source: number;
}

export type Feature = ExtrusionFeature | UnionFeature;

export interface Project {
  format: 'mircad';
  version: 4;
  sketches: SketchFeature[];
  features: Feature[];
}

export const emptyProject = (): Project => ({ format: 'mircad', version: 4, sketches: [], features: [] });

/** Track the inputs available after each successfully scheduled operation. */
export class FeatureChain {
  readonly bodies = new Set<number>();
  readonly extrusions = new Set<number>();

  missingInput(feature: Feature, supports?: (FaceKey | null | undefined)[] | FaceKey | null): string | undefined {
    const list = Array.isArray(supports) ? supports : supports ? [supports] : [];
    for (const support of list) {
      if (support && !this.extrusions.has(support.feature)) {
        return `Supporting operation #${support.feature} is unavailable.`;
      }
    }
    const target = feature.target;
    if (target !== null && !this.bodies.has(target)) return `Target Body ${target} is unavailable.`;
    if (feature.kind === 'union' && !this.bodies.has(feature.source)) return `Body ${feature.source} is unavailable.`;
  }

  add(feature: Feature | ModelStep): void {
    if (feature.kind === 'union') {
      this.bodies.delete(feature.source);
    } else {
      this.extrusions.add(feature.id);
      if (feature.operation === 'new') this.bodies.add(feature.id);
    }
  }
}

export function extrusionSupports(project: Project, feature: ExtrusionFeature): FaceKey[] {
  const keys: FaceKey[] = [];
  for (const source of extrusionSources(feature)) {
    if (source.kind === 'face') {
      keys.push(source.face);
    } else {
      const support = project.sketches.find(sketch => sketch.id === source.sketch)?.support;
      if (support) keys.push(support);
    }
  }
  return keys;
}

export function bodyIdsBefore(project: Project, end: number): number[] {
  const chain = new FeatureChain();
  for (const feature of project.features.slice(0, end)) {
    if (feature.suppressed) continue;
    const supports = feature.kind === 'extrusion' ? extrusionSupports(project, feature) : [];
    if (!chain.missingInput(feature, supports)) chain.add(feature);
  }
  return [...chain.bodies];
}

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

function readTaperAngle(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= 89.9) {
    throw new Error('Invalid extrusion taper angle.');
  }
  return Math.abs(value) < 1e-9 ? undefined : value;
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

function readPlane(value: unknown): DatumPlane {
  const { axis, offset } = object(value);
  if ((axis !== 'XY' && axis !== 'XZ' && axis !== 'YZ') || typeof offset !== 'number' || !Number.isFinite(offset)) {
    throw new Error('Invalid sketch plane.');
  }
  return { axis, offset };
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
      features: legacy ? [{ kind: 'extrusion', id: 2, sketch: 1, operation: 'new', target: null, depth: depth(legacy.depth), reverse: false,
        region: region(legacy.region) }] : [],
    };
  }
  const legacy = data.version === 2;
  const entries = legacy ? data.extrusions : data.features;
  if ((!legacy && data.version !== 3 && data.version !== 4) || !Array.isArray(data.sketches) || !Array.isArray(entries)) {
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
    const plane = sketch.plane === undefined ? undefined : readPlane(sketch.plane);
    if (reference && plane) throw new Error('A face sketch cannot also use a datum plane.');
    const construction = sketch.constructionEdges ?? [];
    if (!Array.isArray(construction) || construction.some(key => typeof key !== 'string')) {
      throw new Error('Invalid projected edge type.');
    }
    return {
      constructionEdges: [...new Set(construction)] as string[],
      id: unique(sketch.id), name: name(sketch.name), snapshot: snapshot(sketch.snapshot), links: readLinks(sketch.links),
      support: reference ? { feature: id(reference.feature), role: reference.role as string } : null, plane,
    };
  });
  const extruded = new Set<number>();
  const priorExtrusions = new Set<number>();
  let legacyBody: number | null = null;
  function body(value: unknown): number {
    const candidate = id(value);
    if (!priorExtrusions.has(candidate)) throw new Error('An operation refers to an unknown body.');
    return candidate;
  }

  const features = entries.map((value, i): Feature => {
    const feature = object(value);
    const featureId = unique(feature.id);
    const kind = legacy ? 'extrusion' : feature.kind;
    if (!legacy && feature.suppressed !== undefined && typeof feature.suppressed !== 'boolean') {
      throw new Error('Invalid operation suppression state.');
    }
    const suppressed = !legacy && feature.suppressed === true ? true : undefined;
    if (kind === 'union') {
      const target = body(feature.target), source = body(feature.source);
      if (target === source) throw new Error('Union requires two different bodies.');
      return { kind, id: featureId, target, source, suppressed };
    }
    if (kind !== 'extrusion') throw new Error('Invalid operation.');
    let sketchId: number | null = null;
    let face: FaceKey | null | undefined;
    let sources: ExtrudeSourceRef[] | undefined;
    if (!legacy && Array.isArray(feature.sources) && feature.sources.length) {
      sources = feature.sources.map((entry): ExtrudeSourceRef => {
        const src = object(entry);
        if (src.kind === 'face') {
          const faceObj = object(src.face);
          if (typeof faceObj.role !== 'string') throw new Error('Invalid extruded face.');
          const faceKey = { feature: id(faceObj.feature), role: faceObj.role };
          if (!priorExtrusions.has(faceKey.feature)) throw new Error('Invalid extrusion face dependency.');
          return { kind: 'face', face: faceKey };
        }
        if (src.kind === 'sketch') {
          const sid = id(src.sketch);
          const sk = sketches.find(candidate => candidate.id === sid);
          if (!sk || (sk.support && !priorExtrusions.has(sk.support.feature))) {
            throw new Error('Invalid extrusion order or sketch dependency.');
          }
          return { kind: 'sketch', sketch: sid, region: region(src.region) };
        }
        throw new Error('Invalid extrusion source.');
      });
      const first = sources[0];
      if (first.kind === 'sketch') {
        sketchId = first.sketch;
      } else {
        face = first.face;
      }
    } else if (feature.sketch === null && !legacy) {
      const faceObj = object(feature.face);
      if (typeof faceObj.role !== 'string') throw new Error('Invalid extruded face.');
      face = { feature: id(faceObj.feature), role: faceObj.role };
      if (!priorExtrusions.has(face.feature)) throw new Error('Invalid extrusion face dependency.');
    } else {
      sketchId = id(feature.sketch);
      const sketch = sketches.find(candidate => candidate.id === sketchId);
      if (!sketch || (legacy && extruded.has(sketchId)) || (sketch.support && !priorExtrusions.has(sketch.support.feature))) {
        throw new Error('Invalid extrusion order or sketch dependency.');
      }
      extruded.add(sketchId);
    }
    const operation = feature.operation;
    if ((operation !== 'new' && operation !== 'join' && operation !== 'cut')
      || (legacy && (i === 0 ? operation !== 'new' : operation === 'new'))
      || typeof feature.reverse !== 'boolean') throw new Error('Invalid extrusion operation.');
    let target: number | null = null;
    if (operation !== 'new') target = legacy ? legacyBody : body(feature.target);
    else if (legacy) legacyBody = featureId;
    else if (feature.target !== null) throw new Error('A new solid cannot target an existing body.');
    priorExtrusions.add(featureId);
    const taperAngle = readTaperAngle(feature.taperAngle);
    const firstRegion = sources?.[0]?.kind === 'sketch'
      ? sources[0].region
      : sketchId === null ? null : region(feature.region);
    return {
      kind, id: featureId, sketch: sketchId,
      ...(face ? { face } : {}),
      ...(sources ? { sources } : {}),
      operation, target, suppressed,
      depth: depth(feature.depth),
      ...(taperAngle !== undefined ? { taperAngle } : {}),
      reverse: feature.reverse,
      region: firstRegion,
    };
  });
  if (sketches.some(sketch => sketch.support && !priorExtrusions.has(sketch.support.feature))) {
    throw new Error('A sketch refers to an unknown operation.');
  }
  return { ...emptyProject(), sketches, features };
}

export function resolvedRegion(state: SketchState | undefined, ref: RegionRef | null): Region | undefined {
  if (!state) return undefined;
  if (ref === null) return state.regions[0];
  const matching = state.regions.filter(region => region.signature === ref.signature);
  if (matching.length === 1) return matching[0];
  const exact = matching.filter(region => Math.abs(region.area - ref.area) < 1e-6);
  return exact.length === 1 ? exact[0] : undefined;
}
