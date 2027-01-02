import type { OperationPath } from '../../../web/pkg/mircad_cam.js';
import type { PackedPath } from './camPaths';

/** Takes a toolpath out of the memory of the milling module. */
export function packedPath(path: OperationPath): PackedPath {
	try {
		return { moves: path.moves(), cycles: path.cycles(), tabs: path.tabs(), notes: path.notes() };
	} finally {
		path.free();
	}
}
