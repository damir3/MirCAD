import { MeshoptSimplifier } from 'three/addons/libs/meshopt_simplifier.module.js';
import type { MeshData } from './meshData';

/** A mesh with more triangles than this is offered to be simplified. */
export const simplifyAbove = 1_000_000;

/**
 * The mesh with about as many triangles, or with more when fewer would take it farther than `error`
 * from where it was, in its own units. Vertices that are left stay in their places. Those of a scan
 * go to the middle of what they stand for, or else those that stray the most would be left.
 */
export async function simplifyMesh(mesh: MeshData, triangles: number, error: number, isScan = false): Promise<{ data: MeshData; error: number }> {
	await MeshoptSimplifier.ready;
	const target = Math.max(4, Math.round(triangles)) * 3;
	let { positions, indices: kept } = mesh, reached: number;
	if (isScan) {
		// This works in place.
		positions = positions.slice();
		kept = kept.slice();
		let left: number;
		[left, reached] = MeshoptSimplifier.simplifyWithUpdate(kept, positions, 3, new Float32Array(), 0, [], null, target, error, ['ErrorAbsolute', 'Regularize']);
		kept = kept.subarray(0, left);
	} else [kept, reached] = MeshoptSimplifier.simplify(kept, positions, 3, target, error, ['ErrorAbsolute', 'Regularize']);
	const places = new Int32Array(positions.length / 3).fill(-1), next = new Uint32Array(kept.length);
	const left = new Float32Array(positions.length);
	let used = 0;
	kept.forEach((vertex, index) => {
		if (places[vertex] < 0) {
			places[vertex] = used;
			for (let axis = 0; axis < 3; axis++) left[used * 3 + axis] = positions[vertex * 3 + axis];
			used++;
		}
		next[index] = places[vertex];
	});
	return { data: { positions: left.slice(0, used * 3), indices: next }, error: reached };
}
