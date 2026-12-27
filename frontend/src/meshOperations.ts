import { compareBody, compareMesh, compareTarget, type CompareTarget } from './meshCompare';
import { encodeMesh, meshHash, type MeshData } from './meshData';
import { readMeshFile } from './meshImport';
import { meshNotReady, type MeshOperations } from './meshProtocol';
import { findRegions, meshAccuracy, type MeshAccuracy, type RegionFinder } from './meshRecognition';
import type { MeshTopology } from './meshRegion';
import { sectionMesh } from './meshSection';
import { prepareMesh, type MeshInfo, type PreparedMesh } from './meshShape';
import { simplifyMesh } from './meshSimplify';
import { detailSurface, listSurfaces } from './meshSurfaces';
import { meshPoint } from './meshReference';
import { Vector3 } from 'three';

/** The work on meshes, for the worker or, without a page, on this thread. */
export function createMeshOperations(): MeshOperations {
	const meshes = new Map<string, { topology: MeshTopology; info: MeshInfo; target?: CompareTarget; regions?: { scale: number; accuracy: MeshAccuracy; found: RegionFinder } }>();
	const prepare = (hash: string, data: MeshData): PreparedMesh => {
		const prepared = prepareMesh(data);
		const { min, max } = prepared.info;
		// What the answer holds goes to another thread; this side keeps its own.
		meshes.set(hash, { info: prepared.info, topology: { data, neighbors: prepared.neighbors.slice(), size: Math.max(...max.map((value, axis) => value - min[axis])) } });
		return prepared;
	};
	const known = (hash: string) => {
		const mesh = meshes.get(hash);
		if (!mesh) throw new Error(meshNotReady);
		return mesh;
	};
	// The tree that comes with the mesh has gone to draw it.
	const targetOf = (hash: string): CompareTarget => {
		const mesh = known(hash);
		return mesh.target ??= compareTarget(mesh.topology.data, mesh.info.openEdges === 0);
	};
	/** What is near enough to count as one surface depends on the scale. */
	const regionsOf = (hash: string, scale: number, tolerance?: number) => {
		const mesh = known(hash);
		const accuracy = meshAccuracy(mesh.info.noise, scale, tolerance);
		if (!mesh.regions || Math.abs(mesh.regions.scale / scale - 1) > 1e-6 || mesh.regions.accuracy.tolerance !== accuracy.tolerance) {
			mesh.regions = { scale, accuracy, found: findRegions(mesh.topology, accuracy) };
		}
		return { topology: mesh.topology, ...mesh.regions };
	};
	return {
		async read(bytes) {
			const file = readMeshFile(bytes);
			const read = [];
			for (const { name, data } of file.meshes) {
				const hash = await meshHash(encodeMesh(data));
				read.push({ ...(name ? { name } : {}), hash, data, prepared: prepare(hash, data) });
			}
			return { format: file.format, meshes: read };
		},
		async simplify(source, triangles, error, forget) {
			const { topology, info } = known(source);
			const { data, error: reached } = await simplifyMesh(topology.data, triangles, error, info.noise > 0);
			const hash = await meshHash(encodeMesh(data));
			if (forget) meshes.delete(source);
			return { hash, data, prepared: prepare(hash, data), error: reached };
		},
		async prepare(hash, data) {
			return prepare(hash, data);
		},
		async section(hash, frame, tolerance) {
			const { topology, accuracy, found } = regionsOf(hash, 1 / Math.hypot(...frame.x), tolerance);
			return sectionMesh(topology, frame, accuracy.tolerance, found);
		},
		async info(hash) {
			return known(hash).info;
		},
		async surfaces({ hash, ...placement }, tolerance) {
			const { topology, accuracy, found } = regionsOf(hash, placement.scale, tolerance);
			return listSurfaces(topology, found, accuracy.noise > 0, placement);
		},
		async surface({ hash, ...placement }, at, tolerance) {
			const { topology, found } = regionsOf(hash, placement.scale, tolerance);
			let triangle = at;
			if (typeof triangle !== 'number') triangle = targetOf(hash).tree.closestPointToPoint(new Vector3(...meshPoint(triangle, placement)))?.faceIndex ?? -1;
			if (!Number.isInteger(triangle) || triangle < 0 || triangle >= topology.data.indices.length / 3) throw new Error(`The mesh has no surface ${triangle}.`);
			return detailSurface(topology, found, triangle, placement);
		},
		async compareBody(surface, placed, progress) {
			return compareBody(surface, placed.map(({ hash, ...placement }) => ({ target: targetOf(hash), placement })), progress);
		},
		async compareMesh({ hash, ...placement }, bodies, progress) {
			return compareMesh(targetOf(hash), placement, bodies, progress);
		},
		async keep(hashes) {
			const kept = new Set(hashes);
			for (const hash of meshes.keys()) if (!kept.has(hash)) meshes.delete(hash);
		},
	};
}
