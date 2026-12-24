import type { DisplayMesh, Model } from '../../web/pkg/mircad_kernel.js';
import type { ModelMesh } from './modelProtocol';

/** A body's mesh out of the kernel. Its arrays are added to `transfer`. */
export function readMesh(part: Model, body: number, transfer: Transferable[]): ModelMesh {
	return readDisplayMesh(part.mesh(BigInt(body)), transfer);
}

export function readDisplayMesh(result: DisplayMesh, transfer: Transferable[]): ModelMesh {
	try {
		const mesh = {
			positions: result.positions(),
			normals: result.normals(),
			indices: result.indices(),
			faces: result.triangle_faces(),
			edgeOffsets: result.edge_offsets(),
			edgePoints: result.edge_points(),
		};
		transfer.push(...Object.values(mesh).map(array => array.buffer as ArrayBuffer));
		return mesh;
	} finally {
		result.free();
	}
}
