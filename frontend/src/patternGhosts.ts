import { BufferAttribute, BufferGeometry, InstancedMesh, Matrix4, type MeshBasicMaterial, type Scene } from 'three';
import type { BodyPick, ModelMesh, Operation, Point3 } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';

export type PatternGhostRequest = {
	kind: 'pending';
	operation?: Operation;
	offsets?: readonly Point3[];
	matrices?: readonly Matrix4[];
} & ({ bodies: readonly number[] } | { faces: readonly BodyPick[] });

type FaceMesh = Pick<ModelMesh, 'indices' | 'positions'>;

interface PatternGhostSource {
	surface: { geometry: BufferGeometry };
	mesh: FaceMesh;
	faceTriangles: ReadonlyMap<number, readonly number[]>;
}

function faceGeometry(mesh: FaceMesh, groups: readonly (readonly number[])[]): BufferGeometry {
	const positions = new Float32Array(groups.reduce((count, group) => count + group.length, 0) * 9);
	let offset = 0;
	for (const group of groups) {
		for (const triangle of group) {
			for (let vertex = 0; vertex < 3; vertex++) {
				const index = mesh.indices[triangle + vertex] * 3;
				positions[offset++] = mesh.positions[index];
				positions[offset++] = mesh.positions[index + 1];
				positions[offset++] = mesh.positions[index + 2];
			}
		}
	}
	return new BufferGeometry().setAttribute('position', new BufferAttribute(positions, 3));
}

export class PatternGhosts {
	private readonly copies: { body: number; mesh: InstancedMesh; ownsGeometry: boolean }[] = [];

	constructor(scene: Scene, request: PatternGhostRequest, source: (body: number) => PatternGhostSource | undefined, material: MeshBasicMaterial) {
		const count = request.matrices?.length ?? request.offsets?.length ?? 0;
		if (!count) return;
		const translation = new Matrix4();
		const add = (body: number, geometry: BufferGeometry, ownsGeometry: boolean) => {
			const mesh = new InstancedMesh(geometry, material, count);
			if (request.matrices) {
				request.matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
			} else if (request.offsets) {
				request.offsets.forEach((offset, index) => mesh.setMatrixAt(index, translation.makeTranslation(...offset)));
			}
			mesh.instanceMatrix.needsUpdate = true;
			mesh.frustumCulled = false;
			mesh.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
			scene.add(mesh);
			this.copies.push({ body, mesh, ownsGeometry });
		};

		if ('bodies' in request) {
			for (const body of request.bodies) {
				const model = source(body);
				if (model) add(body, model.surface.geometry, false);
			}
			return;
		}

		const facesByBody = new Map<number, number[]>();
		for (const { body, face } of request.faces) {
			if (face === undefined) continue;
			const faces = facesByBody.get(body) ?? [];
			faces.push(face);
			facesByBody.set(body, faces);
		}
		for (const [body, faces] of facesByBody) {
			const model = source(body);
			if (!model) continue;
			const groups = faces.flatMap(face => {
				const triangles = model.faceTriangles.get(face);
				return triangles?.length ? [triangles] : [];
			});
			if (groups.length) add(body, faceGeometry(model.mesh, groups), true);
		}
	}

	updateVisibility(visible: boolean, sourceVisible: (body: number) => boolean): void {
		for (const { body, mesh } of this.copies) mesh.visible = visible && sourceVisible(body);
	}

	dispose(): void {
		for (const { mesh, ownsGeometry } of this.copies) {
			mesh.removeFromParent();
			mesh.dispose();
			if (ownsGeometry) mesh.geometry.dispose();
		}
		this.copies.length = 0;
	}
}
