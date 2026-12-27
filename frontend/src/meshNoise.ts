import type { MeshData } from './meshData';

/** A mesh with fewer triangles has too little to tell noise from shape by. */
const minTriangles = 400;
/** Triangles that turn by less than this, in radians, are on one plane. */
const flat = 3e-4;
/** A program makes flat faces of several triangles; a scanner almost never does. */
const maxFlatShare = 0.03;
/** Next to a triangle of a noisy surface the mesh turns both ways; on a smooth one, mostly one way. */
const minMixedShare = 0.5;
/** Thin triangles come from programs too: they span a long face or a round one from end to end. */
const maxThinShare = 0.1;
const thin = 6;

/**
 * How far the vertices of a scan stray from its surface: the standard deviation in the units of the
 * file, or 0 for a mesh that a program made.
 */
export function meshNoise({ positions: p, indices }: MeshData, neighbors: Int32Array): number {
	const triangles = indices.length / 3, vertices = p.length / 3;
	if (triangles < minTriangles) return 0;
	const facing = new Float32Array(indices.length);
	const normals = new Float32Array(p.length);
	let slivers = 0;
	for (let at = 0; at < indices.length; at += 3) {
		const a = indices[at] * 3, b = indices[at + 1] * 3, c = indices[at + 2] * 3;
		const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
		const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
		const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, length = Math.hypot(x, y, z) || 1;
		const longest = Math.max(ux * ux + uy * uy + uz * uz, vx * vx + vy * vy + vz * vz, (ux - vx) ** 2 + (uy - vy) ** 2 + (uz - vz) ** 2);
		if (longest * Math.sqrt(3) / 2 > thin * length) slivers++;
		facing[at] = x / length;
		facing[at + 1] = y / length;
		facing[at + 2] = z / length;
		for (const vertex of [a, b, c]) {
			normals[vertex] += x;
			normals[vertex + 1] += y;
			normals[vertex + 2] += z;
		}
	}

	if (slivers > triangles * maxThinShare) return 0;

	let edges = 0, even = 0, mixed = 0;
	for (let triangle = 0; triangle < triangles; triangle++) {
		const at = triangle * 3, corner = indices[at] * 3;
		let up = 0, down = 0;
		for (let side = 0; side < 3; side++) {
			const next = neighbors[at + side] * 3;
			if (next < 0) continue;
			edges++;
			const dot = facing[at] * facing[next] + facing[at + 1] * facing[next + 1] + facing[at + 2] * facing[next + 2];
			if (dot > 1 - flat * flat / 2) {
				even++;
				continue;
			}
			// The corner across the edge is over the triangle, or under it.
			const from = indices[at + side], to = indices[at + (side + 1) % 3];
			const across = [indices[next], indices[next + 1], indices[next + 2]].find(vertex => vertex !== from && vertex !== to);
			if (across === undefined) continue;
			const height = (p[across * 3] - p[corner]) * facing[at] + (p[across * 3 + 1] - p[corner + 1]) * facing[at + 1] + (p[across * 3 + 2] - p[corner + 2]) * facing[at + 2];
			if (height > 0) up++;
			else down++;
		}
		if (up && down) mixed++;
	}
	if (!edges || even > edges * maxFlatShare || mixed < triangles * minMixedShare) return 0;

	// How far each vertex is over the middle of those around it. What a curved surface adds is much the
	// same at its neighbors, so taking their mean away leaves the noise.
	const middle = new Float32Array(p.length), count = new Uint16Array(vertices);
	const sides = (visit: (from: number, to: number) => void) => {
		for (let at = 0; at < indices.length; at += 3) {
			visit(indices[at], indices[at + 1]);
			visit(indices[at + 1], indices[at + 2]);
			visit(indices[at + 2], indices[at]);
		}
	};
	sides((from, to) => {
		count[from]++;
		for (let axis = 0; axis < 3; axis++) middle[from * 3 + axis] += p[to * 3 + axis];
	});
	const over = new Float32Array(vertices), around = new Float32Array(vertices);
	for (let vertex = 0; vertex < vertices; vertex++) {
		if (!count[vertex]) continue;
		const at = vertex * 3, length = Math.hypot(normals[at], normals[at + 1], normals[at + 2]) || 1;
		for (let axis = 0; axis < 3; axis++) over[vertex] += (p[at + axis] - middle[at + axis] / count[vertex]) * normals[at + axis] / length;
	}
	sides((from, to) => { around[from] += over[to]; });
	const strays: number[] = [];
	const step = Math.ceil(vertices / 50_000);
	for (let vertex = 0; vertex < vertices; vertex += step) if (count[vertex]) strays.push(Math.abs(over[vertex] - around[vertex] / count[vertex]));
	strays.sort((a, b) => a - b);
	// The middle one of values with a normal spread is at 0.6745 of their deviation, and what was taken
	// away here makes that 1.36 times as large on an even mesh.
	return strays[strays.length >> 1] / 0.6745 / 1.36;
}

/**
 * Which way the surface of a scan goes at each vertex, as if there were no noise. `noise` is in the
 * units of the file. The vectors are not of length one: those of small triangles count for less.
 */
export function smoothNormals({ positions: p, indices }: MeshData, noise: number): Float32Array {
	let sums = new Float32Array(p.length), length = 0;
	for (let at = 0; at < indices.length; at += 3) {
		const a = indices[at] * 3, b = indices[at + 1] * 3, c = indices[at + 2] * 3;
		const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
		const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
		const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
		length += Math.sqrt(ux * ux + uy * uy + uz * uz);
		for (const corner of [a, b, c]) {
			sums[corner] += x;
			sums[corner + 1] += y;
			sums[corner + 2] += z;
		}
	}
	// The shorter the edges are next to the noise, the wider it takes to see which way the surface goes.
	const passes = Math.min(9, Math.ceil(noise * 20 * indices.length / 3 / (length || 1)));
	for (let pass = 0; pass < passes; pass++) {
		const next = new Float32Array(p.length);
		for (let at = 0; at < indices.length; at += 3) {
			const a = indices[at] * 3, b = indices[at + 1] * 3, c = indices[at + 2] * 3;
			// A vertex has about six triangles with three corners each: this keeps the size as it is.
			const x = (sums[a] + sums[b] + sums[c]) / 18, y = (sums[a + 1] + sums[b + 1] + sums[c + 1]) / 18, z = (sums[a + 2] + sums[b + 2] + sums[c + 2]) / 18;
			for (const corner of [a, b, c]) {
				next[corner] += x;
				next[corner + 1] += y;
				next[corner + 2] += z;
			}
		}
		sums = next;
	}
	return sums;
}
