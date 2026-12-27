import type { MeshData } from '../meshData';
import { meshNotReady, type MeshOperations } from '../meshProtocol';
import type { MeshReference } from '../meshReference';
import type { Point3 } from '../modelProtocol';
import type { MeshFrame } from '../meshSection';

/** The meshes of the document, and who works on them. */
export interface MeshHost {
	operations: Pick<MeshOperations, 'read' | 'simplify' | 'prepare' | 'info' | 'surfaces' | 'surface' | 'section'>;
	get(hash: string): MeshData | undefined;
	set(hash: string, data: MeshData): void;
}

type Placed = Pick<MeshReference, 'mesh' | 'pose' | 'scale' | 'tolerance'>;
const placed = ({ mesh, pose, scale }: Placed) => ({ hash: mesh, pose, scale });

/** Asks about the meshes of references. What is asked first gets a mesh ready. */
export class MeshReader {
	constructor(private readonly host: MeshHost) {}

	private async ask<T>(hash: string, question: () => Promise<T>): Promise<T> {
		try {
			return await question();
		} catch (error) {
			if (!(error instanceof Error) || error.message !== meshNotReady) throw error;
			await this.host.operations.prepare(hash, this.data(hash));
			return question();
		}
	}

	data(hash: string): MeshData {
		const data = this.host.get(hash);
		if (!data) throw new Error('The mesh of this reference is not in the document.');
		return data;
	}

	info({ mesh }: Placed) { return this.ask(mesh, () => this.host.operations.info(mesh)); }
	surfaces(item: Placed) { return this.ask(item.mesh, () => this.host.operations.surfaces(placed(item), item.tolerance)); }
	/** The surface of a triangle, or the nearest to a point of the part. */
	surface(item: Placed, at: number | Point3) { return this.ask(item.mesh, () => this.host.operations.surface(placed(item), at, item.tolerance)); }
	section(item: Pick<Placed, 'mesh' | 'tolerance'>, frame: MeshFrame) { return this.ask(item.mesh, () => this.host.operations.section(item.mesh, frame, item.tolerance)); }
}
