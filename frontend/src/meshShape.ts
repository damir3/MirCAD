import { Box3, BufferAttribute, BufferGeometry, Vector3 } from 'three';
import { CENTER, MeshBVH, type SerializedBVH } from 'three-mesh-bvh';
import type { MeshData } from './meshData';
import { meshNoise, smoothNormals } from './meshNoise';
import type { Point3 } from './modelProtocol';

export interface MeshInfo {
	triangles: number;
	min: Point3;
	max: Point3;
	/** Edges with a triangle on one side only: the mesh has holes. */
	openEdges: number;
	/** Edges that more than two triangles share, or that two run along the same way. */
	badEdges: number;
	/** How far vertices stray from the surface, in units of the file: 0 unless the mesh is a scan. */
	noise: number;
}

/** What the view and the tools need of a mesh besides its triangles. */
export interface PreparedMesh {
	info: MeshInfo;
	/** The triangle across each side of each triangle, or -1. */
	neighbors: Int32Array;
	/** Lines to draw: sharp and open edges, six coordinates each. A scan has none, as it bends everywhere. */
	edges: Float32Array;
	/** Four numbers from -127 to 127 a vertex, the last one unused: how a scan is lit, as its triangles face every way. */
	normals?: Int8Array;
	tree: SerializedBVH;
}

/** Edges are drawn where the surface turns by more than this, as those of bodies are. */
const edgeAngle = 24;

export function meshGeometry({ positions, indices }: MeshData): BufferGeometry {
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(positions, 3));
	geometry.setIndex(new BufferAttribute(indices, 1));
	return geometry;
}

/** The unit normal of a triangle, or zeros when it has no area. */
export function triangleNormal({ positions: p, indices }: MeshData, triangle: number, target = new Vector3()): Vector3 {
	const a = indices[triangle * 3] * 3, b = indices[triangle * 3 + 1] * 3, c = indices[triangle * 3 + 2] * 3;
	const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
	const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
	target.set(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
	const length = target.length();
	return length > 0 ? target.divideScalar(length) : target;
}

export function prepareMesh(data: MeshData): PreparedMesh {
	const { positions, indices } = data;
	const sides = indices.length;
	const neighbors = new Int32Array(sides).fill(-1);
	const next = (side: number) => side % 3 === 2 ? side - 2 : side + 1;
	let capacity = 1;
	while (capacity < sides * 2) capacity *= 2;
	// The first side found along each edge.
	const table = new Int32Array(capacity).fill(-1);
	const full = new Uint8Array(sides);
	let badEdges = 0;
	for (let side = 0; side < sides; side++) {
		const from = indices[side], to = indices[next(side)];
		const low = Math.min(from, to), high = Math.max(from, to);
		let slot = Math.imul(low, 73856093) ^ Math.imul(high, 19349663);
		slot = (slot ^ slot >>> 15) & capacity - 1;
		for (; ; slot = slot + 1 & capacity - 1) {
			const other = table[slot];
			if (other < 0) {
				table[slot] = side;
				break;
			}
			const start = indices[other], end = indices[next(other)];
			if (Math.min(start, end) !== low || Math.max(start, end) !== high) continue;
			if (full[other] || start === from) {
				if (full[other] < 2) badEdges++;
				full[other] = 2;
			} else {
				full[other] = 1;
				neighbors[side] = other / 3 | 0;
				neighbors[other] = side / 3 | 0;
			}
			break;
		}
	}

	const noise = meshNoise(data, neighbors);
	const lines: number[] = [];
	const sharp = Math.cos(edgeAngle * Math.PI / 180);
	const one = new Vector3(), two = new Vector3();
	let openEdges = 0;
	for (let slot = 0; slot < capacity; slot++) {
		const side = table[slot];
		if (side < 0) continue;
		if (noise) {
			if (!full[side]) openEdges++;
			continue;
		}
		const across = neighbors[side];
		if (across < 0) {
			if (!full[side]) openEdges++;
		} else if (triangleNormal(data, side / 3 | 0, one).dot(triangleNormal(data, across, two)) > sharp || !one.lengthSq() || !two.lengthSq()) {
			continue;
		}
		for (const vertex of [indices[side], indices[next(side)]]) lines.push(positions[vertex * 3], positions[vertex * 3 + 1], positions[vertex * 3 + 2]);
	}

	let normals: Int8Array | undefined;
	if (noise) {
		const smooth = smoothNormals(data, noise);
		normals = new Int8Array(positions.length / 3 * 4);
		for (let at = 0, to = 0; at < smooth.length; at += 3, to += 4) {
			const size = Math.hypot(smooth[at], smooth[at + 1], smooth[at + 2]) || 1;
			for (let axis = 0; axis < 3; axis++) normals[to + axis] = Math.round(smooth[at + axis] / size * 127);
		}
	}
	const geometry = meshGeometry(data);
	const tree = new MeshBVH(geometry, { strategy: CENTER, indirect: true });
	const box = new Box3();
	for (const vertex of indices) box.expandByPoint(one.fromArray(positions, vertex * 3));
	return {
		info: { triangles: sides / 3, min: box.min.toArray(), max: box.max.toArray(), openEdges, badEdges, noise },
		neighbors,
		edges: Float32Array.from(lines),
		...(normals ? { normals } : {}),
		tree: MeshBVH.serialize(tree, { cloneBuffers: false }),
	};
}

/** A mesh ready to be drawn and picked. */
export interface LoadedMesh {
	readonly hash: string;
	readonly data: MeshData;
	readonly info: MeshInfo;
	readonly neighbors: Int32Array;
	readonly edges: Float32Array;
	readonly geometry: BufferGeometry;
	readonly tree: MeshBVH;
}

export function loadMesh(hash: string, data: MeshData, { info, neighbors, edges, normals, tree }: PreparedMesh): LoadedMesh {
	const geometry = meshGeometry(data);
	if (normals) geometry.setAttribute('normal', new BufferAttribute(normals, 4, true));
	geometry.boundingBox = new Box3(new Vector3(...info.min), new Vector3(...info.max));
	return { hash, data, info, neighbors, edges, geometry, tree: MeshBVH.deserialize(tree, geometry, { setIndex: false }) };
}

/** Buffers of a prepared mesh that move to another thread without a copy. */
export function preparedBuffers({ neighbors, edges, normals, tree }: PreparedMesh): ArrayBuffer[] {
	return [neighbors.buffer, edges.buffer, ...(normals ? [normals.buffer] : []), ...tree.roots, ...(tree.indirectBuffer ? [tree.indirectBuffer.buffer] : [])] as ArrayBuffer[];
}
