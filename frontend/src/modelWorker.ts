import init, { rebuild_part } from '../../web/pkg/mircad_kernel.js';
import type { Model } from '../../web/pkg/mircad_kernel.js';
import type { BodySummary, FaceKey, FaceProjection, ModelRequest, ModelResult, SketchPlacement } from './modelProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let initialization: ReturnType<typeof init> | undefined;
let generation = 0;
let current: { revision: number; part: Model } | undefined;

function clear(): void {
  current?.part.free();
  current = undefined;
}

function send(message: ModelResult, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

function projectFace(part: Model, support: FaceKey): FaceProjection {
  return JSON.parse(part.projection(JSON.stringify(support))) as FaceProjection;
}

scope.onmessage = async ({ data }: MessageEvent<ModelRequest>) => {
  if (data.type === 'clear') {
    generation++;
    clear();
    return;
  }
  if (data.type === 'projection') {
    try {
      await (initialization ??= init());
      const part = rebuild_part(JSON.stringify(data.steps));
      try {
        if (!part.has_part()) throw new Error(part.failure() ?? 'No supporting solid.');
        send({ type: 'projection', request: data.request, projection: projectFace(part, data.support) });
      } finally {
        part.free();
      }
    } catch (error) {
      send({ type: 'projection-error', request: data.request,
        message: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  try {
    if (data.type === 'export') {
      if (current?.revision === data.revision) {
        send({ type: 'step', revision: data.revision, contents: current.part.step() });
      }
      return;
    }
    const requested = ++generation;
    await (initialization ??= init());
    if (requested !== generation) return;
    clear();
    const part = rebuild_part(JSON.stringify(data.steps));
    try {
      const failure = part.failure() ?? data.incomplete;
      if (!part.has_part()) throw new Error(failure ?? 'No solid was built');
      const transfer: Transferable[] = [];
      const bodies = (JSON.parse(part.bodies()) as BodySummary[]).map(body => {
        const result = part.mesh(body.id);
        try {
          const mesh = {
            positions: result.positions(),
            normals: result.normals(),
            indices: result.indices(),
            faces: result.triangle_faces(),
          };
          transfer.push(...Object.values(mesh).map(array => array.buffer as ArrayBuffer));
          return { ...body, mesh };
        } finally {
          result.free();
        }
      });
      const cached = new Map<string, FaceProjection | null>();
      const placements = data.drafts.map((draft): SketchPlacement => {
        const key = JSON.stringify(draft.support);
        if (!cached.has(key)) {
          try {
            cached.set(key, projectFace(part, draft.support));
          } catch {
            // An unresolved draft does not invalidate an already built body.
            cached.set(key, null);
          }
        }
        return { ...draft, projection: cached.get(key) ?? null };
      });
      send({ type: 'mesh', revision: data.revision, bodies, placements, failure }, transfer);
      if (!failure) current = { revision: data.revision, part };
    } finally {
      if (current?.part !== part) part.free();
    }
  } catch (error) {
    if (data.type === 'rebuild') clear();
    send({ type: 'error', revision: data.revision, operation: data.type,
      message: error instanceof Error ? error.message : String(error) });
  }
};
