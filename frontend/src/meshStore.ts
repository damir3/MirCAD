import { encodeMesh, meshHash, type MeshData } from './meshData';

/**
 * The meshes of a document, by the hash of their contents. The parts and their history hold only the
 * hashes, so an undo step does not copy a mesh. A mesh stays while the document is open, for Undo to
 * bring back what uses it; a file gets only those in use.
 */
export class MeshStore {
	private readonly meshes = new Map<string, MeshData>();

	get(hash: string): MeshData | undefined {
		return this.meshes.get(hash);
	}

	/** Keep a mesh and return its hash. The same mesh is kept once. */
	async add(data: MeshData): Promise<string> {
		const hash = await meshHash(encodeMesh(data));
		this.set(hash, data);
		return hash;
	}

	/** Keep a mesh whose hash is known. */
	set(hash: string, data: MeshData): void {
		if (!this.meshes.has(hash)) this.meshes.set(hash, data);
	}

	addAll(meshes: ReadonlyMap<string, MeshData> | undefined): void {
		for (const [hash, data] of meshes ?? []) this.set(hash, data);
	}

	/** Keep only these meshes, as when another document opens. */
	replace(meshes: ReadonlyMap<string, MeshData> | undefined): void {
		this.meshes.clear();
		this.addAll(meshes);
	}

	/** Those of the given meshes that are here. */
	pick(hashes: Iterable<string>): Map<string, MeshData> {
		return new Map([...hashes].flatMap(hash => {
			const data = this.meshes.get(hash);
			return data ? [[hash, data] as const] : [];
		}));
	}
}
