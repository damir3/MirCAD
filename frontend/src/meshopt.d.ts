/** The part of meshoptimizer that comes with three.js and has no types there. */
declare module 'three/addons/libs/meshopt_simplifier.module.js' {
	export const MeshoptSimplifier: {
		ready: Promise<void>;
		simplify(
			indices: Uint32Array, positions: Float32Array, stride: number, targetIndices: number, targetError: number,
			flags?: ('LockBorder' | 'ErrorAbsolute' | 'Prune' | 'Regularize')[],
		): [indices: Uint32Array, error: number];
		/** Changes the indices and the positions it is given. */
		simplifyWithUpdate(
			indices: Uint32Array, positions: Float32Array, stride: number, attributes: Float32Array, attributeStride: number, attributeWeights: number[],
			lock: Uint8Array | null, targetIndices: number, targetError: number, flags?: ('LockBorder' | 'ErrorAbsolute' | 'Prune' | 'Regularize')[],
		): [indices: number, error: number];
	};
}
