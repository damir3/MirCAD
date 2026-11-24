import init, { rebuild_part } from '../../web/pkg/mircad_kernel.js';
import type { Extrusion } from '../../web/pkg/mircad_kernel.js';
import type { ModelRequest, ModelResult } from './modelProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let initialization: ReturnType<typeof init> | undefined;
let generation = 0;
let current: { revision: number; part: Extrusion } | undefined;

function clear(): void {
  current?.part.free();
  current = undefined;
}

function send(message: ModelResult, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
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
        const edges = JSON.parse(part.projection(JSON.stringify(data.support))) as Extract<ModelResult, { type: 'projection' }>['edges'];
        send({ type: 'projection', request: data.request, edges });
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
      const volume = part.volume();
      const faces = JSON.parse(part.faces()) as Extract<ModelResult, { type: 'mesh' }>['faces'];
      const result = part.mesh();
      try {
        const mesh = {
          positions: result.positions(),
          normals: result.normals(),
          indices: result.indices(),
          faces: result.triangle_faces(),
        };
        send({ type: 'mesh', revision: data.revision, mesh, volume, faces, failure },
          Object.values(mesh).map(array => array.buffer as ArrayBuffer));
        if (!failure) current = { revision: data.revision, part };
      } finally {
        result.free();
      }
    } finally {
      if (current?.part !== part) part.free();
    }
  } catch (error) {
    if (data.type === 'rebuild') clear();
    send({ type: 'error', revision: data.revision, operation: data.type,
      message: error instanceof Error ? error.message : String(error) });
  }
};
