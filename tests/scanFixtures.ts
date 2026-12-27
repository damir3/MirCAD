import type { MeshData } from '../frontend/src/meshData';
import type { Point3 } from '../frontend/src/modelProtocol';

/** Numbers from 0 to 1 that are the same at every run. */
export function randomNumbers(seed = 1): () => number {
	return () => {
		seed = seed + 0x6d2b79f5 | 0;
		let value = Math.imul(seed ^ seed >>> 15, 1 | seed);
		value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
		return ((value ^ value >>> 14) >>> 0) / 2 ** 32;
	};
}

/** Numbers with a normal spread and a deviation of one. */
export function normalNumbers(seed = 1): () => number {
	const random = randomNumbers(seed);
	return () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

type Distance = (x: number, y: number, z: number) => number;

/**
 * The surface where a distance is zero, as scanners give it: triangles of about one size that know
 * nothing of edges. Vertices stray by `noise`, their standard deviation.
 */
export function scan(distance: Distance, min: Point3, max: Point3, step: number, noise = 0, seed = 1): MeshData {
	// A grid that is out of line with the shape cuts it as unevenly as a scanner does.
	const from = min.map((value, axis) => value - step * (1.37 + 0.21 * axis));
	const [nx, ny, nz] = max.map((value, axis) => Math.ceil((value - from[axis]) / step) + 2);
	const values = new Float32Array(nx * ny * nz);
	const at = (x: number, y: number, z: number) => (z * ny + y) * nx + x;
	for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
		values[at(x, y, z)] = distance(from[0] + x * step, from[1] + y * step, from[2] + z * step);
	}
	const random = normalNumbers(seed);
	const positions: number[] = [], cells = new Int32Array(values.length).fill(-1), indices: number[] = [];
	const corners = Array.from({ length: 8 }, (_, corner) => [corner & 1, corner >> 1 & 1, corner >> 2 & 1]);
	const edges = corners.flatMap((_, a) => [1, 2, 4].flatMap(bit => a & bit ? [] : [[a, a | bit]]));
	for (let z = 0; z < nz - 1; z++) for (let y = 0; y < ny - 1; y++) for (let x = 0; x < nx - 1; x++) {
		const around = corners.map(([i, j, k]) => values[at(x + i, y + j, z + k)]);
		const sum = [0, 0, 0];
		let crossed = 0;
		for (const [a, b] of edges) {
			if (around[a] < 0 === around[b] < 0) continue;
			const share = around[a] / (around[a] - around[b]);
			corners[a].forEach((value, axis) => { sum[axis] += value + (corners[b][axis] - value) * share; });
			crossed++;
		}
		if (!crossed) continue;
		const place = [x, y, z].map((value, axis) => from[axis] + (value + sum[axis] / crossed) * step);
		// Two steps down the slope put the vertex on the surface, where this grid has cut off a corner.
		for (let pass = 0; pass < 2; pass++) {
			const here = distance(place[0], place[1], place[2]), h = step * 1e-3;
			const slope = [0, 1, 2].map(axis => (distance(place[0] + (axis === 0 ? h : 0), place[1] + (axis === 1 ? h : 0), place[2] + (axis === 2 ? h : 0)) - here) / h);
			const size = slope.reduce((total, value) => total + value * value, 0) || 1;
			slope.forEach((value, axis) => { place[axis] -= here * value / size; });
		}
		cells[at(x, y, z)] = positions.length / 3;
		positions.push(...place.map(value => value + noise * random()));
	}
	const quad = (a: number, b: number, c: number, d: number, out: boolean) => {
		if (!out) [b, d] = [d, b];
		indices.push(a, b, c, a, c, d);
	};
	for (let z = 1; z < nz - 1; z++) for (let y = 1; y < ny - 1; y++) for (let x = 1; x < nx - 1; x++) {
		const inside = values[at(x, y, z)] < 0;
		const cell = (i: number, j: number, k: number) => cells[at(x - i, y - j, z - k)];
		if (inside !== values[at(x + 1, y, z)] < 0) quad(cell(0, 1, 1), cell(0, 0, 1), cell(0, 0, 0), cell(0, 1, 0), inside);
		if (inside !== values[at(x, y + 1, z)] < 0) quad(cell(1, 0, 1), cell(1, 0, 0), cell(0, 0, 0), cell(0, 0, 1), inside);
		if (inside !== values[at(x, y, z + 1)] < 0) quad(cell(1, 1, 0), cell(0, 1, 0), cell(0, 0, 0), cell(1, 0, 0), inside);
	}
	return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
}

/** A box around the origin of XY, from Z 0 up, with round holes through it. */
export function plateDistance(width: number, depth: number, height: number, holes: readonly { x: number; y: number; radius: number }[]): Distance {
	return (x, y, z) => {
		const dx = Math.abs(x) - width / 2, dy = Math.abs(y) - depth / 2, dz = Math.abs(z - height / 2) - height / 2;
		const box = Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0)) + Math.min(Math.max(dx, dy, dz), 0);
		return holes.reduce((most, hole) => Math.max(most, hole.radius - Math.hypot(x - hole.x, y - hole.y)), box);
	};
}

/** The mesh without the triangles whose middle passes a test: a place the scanner did not see. */
export function without({ positions, indices }: MeshData, test: (x: number, y: number, z: number) => boolean): MeshData {
	const kept: number[] = [];
	for (let at = 0; at < indices.length; at += 3) {
		const [x, y, z] = [0, 1, 2].map(axis => (positions[indices[at] * 3 + axis] + positions[indices[at + 1] * 3 + axis] + positions[indices[at + 2] * 3 + axis]) / 3);
		if (!test(x, y, z)) kept.push(indices[at], indices[at + 1], indices[at + 2]);
	}
	return { positions, indices: Uint32Array.from(kept) };
}
