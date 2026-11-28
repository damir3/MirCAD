import init, { run_probe } from './pkg/mircad_kernel.js';

self.onmessage = async () => {
  try {
    await init({ module_or_path: new URL('./pkg/mircad_kernel_bg.wasm', import.meta.url) });
    const output = run_probe();
    const mesh = output.take_mesh();
    try {
      const result = {
        volumes: output.volumes(),
        positions: mesh.positions(),
        normals: mesh.normals(),
        indices: mesh.indices(),
        triangleFaces: mesh.triangle_faces(),
        step: output.step(),
      };
      self.postMessage(result, [
        result.volumes.buffer,
        result.positions.buffer,
        result.normals.buffer,
        result.indices.buffer,
        result.triangleFaces.buffer,
      ]);
    } finally {
      mesh.free();
      output.free();
    }
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
