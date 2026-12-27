import type { MeshData } from './meshData';
import type { BodySurface, Deviations } from './meshCompare';
import type { MeshPlacement } from './meshReference';
import type { MeshFrame, SectionLoop } from './meshSection';
import type { MeshInfo, PreparedMesh } from './meshShape';
import type { MeshSurfaceDetail, MeshSurfaces } from './meshSurfaces';
import type { Point3 } from './modelProtocol';

/** A mesh of a file, ready to use. */
export interface ReadMesh {
	name?: string;
	hash: string;
	data: MeshData;
	prepared: PreparedMesh;
}

export interface ReadMeshes {
	format: 'stl' | '3mf';
	meshes: ReadMesh[];
}

/** A mesh of the document where it stands in the part. */
export type PlacedMesh = MeshPlacement & { hash: string };

/** What a question about a mesh that the worker does not have fails with. */
export const meshNotReady = 'The mesh is not ready.';

/** What the mesh worker answers, by name. A mesh is named by its hash once the worker has it. */
export interface MeshOperations {
	/** Read an STL or 3MF file. */
	read(bytes: Uint8Array): Promise<ReadMeshes>;
	/**
	 * Leave out triangles of a mesh that the worker has, down to so many or until it would move by more than
	 * `error`, in units of the file. With `forget`, the worker lets the mesh as it was go.
	 */
	simplify(hash: string, triangles: number, error: number, forget: boolean): Promise<ReadMesh & { error: number }>;
	/** Give the worker a mesh of the document. */
	prepare(hash: string, data: MeshData): Promise<PreparedMesh>;
	/** Cut a mesh that the worker has with the plane of a sketch. The tolerance is the noise of the mesh unless it is given, in millimeters. */
	section(hash: string, frame: MeshFrame, tolerance?: number): Promise<SectionLoop[]>;
	/** What is known of a mesh that the worker has. */
	info(hash: string): Promise<MeshInfo>;
	/** The surfaces that a mesh stands for. The tolerance is that of `section`. */
	surfaces(mesh: PlacedMesh, tolerance?: number): Promise<MeshSurfaces>;
	/** One of them: that of a triangle, or the one nearest to a point of the part. */
	surface(mesh: PlacedMesh, at: number | Point3, tolerance?: number): Promise<MeshSurfaceDetail>;
	/** How far the surface of a body is from meshes that the worker has. `progress` gets shares of the work. */
	compareBody(surface: BodySurface, meshes: PlacedMesh[], progress?: (share: number) => void): Promise<Deviations>;
	/** How far a mesh is from bodies; those that enclose a space are `closed`. */
	compareMesh(mesh: PlacedMesh, bodies: (BodySurface & { closed: boolean })[], progress?: (share: number) => void): Promise<Deviations>;
	/** Let go of all meshes but these. */
	keep(hashes: string[]): Promise<void>;
}

export type MeshOperation = keyof MeshOperations;

export interface MeshRequest {
	request: number;
	operation: MeshOperation;
	input: unknown[];
}

export type MeshResponse = { request: number } & ({ result: unknown } | { error: string } | { progress: number });
