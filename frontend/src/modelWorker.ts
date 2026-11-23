import init, { extrude_profile } from '../../web/pkg/mircad_kernel.js';
import type { Extrusion } from '../../web/pkg/mircad_kernel.js';
import type { ModelRequest, ModelResult } from './modelProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let initialization: ReturnType<typeof init> | undefined;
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
    clear();
    return;
  }
  try {
    if (data.type === 'export') {
      if (current?.revision === data.revision) {
        send({ type: 'step', revision: data.revision, contents: current.part.step() });
      }
      return;
    }
    await (initialization ??= init());
    clear();
    const part = extrude_profile(JSON.stringify(data.profile), data.depth);
    current = { revision: data.revision, part };
    const volume = part.volume();
    const result = part.mesh();
    try {
      const mesh = {
        positions: result.positions(),
        normals: result.normals(),
        indices: result.indices(),
        faces: result.triangle_faces(),
      };
      send({ type: 'mesh', revision: data.revision, mesh, volume },
        Object.values(mesh).map(array => array.buffer as ArrayBuffer));
    } finally {
      result.free();
    }
  } catch (error) {
    if (data.type === 'extrude') clear();
    send({ type: 'error', revision: data.revision, operation: data.type,
      message: error instanceof Error ? error.message : String(error) });
  }
};
