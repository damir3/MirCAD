import { type Box3, BufferAttribute, BufferGeometry, Group, Mesh, MeshBasicMaterial } from 'three';
import type { ModelMesh } from './modelProtocol';

export interface Overlap {
	mesh: ModelMesh;
	focused: boolean;
}

/** The volumes bodies share, in red, seen through the bodies around them. */
export function createOverlapLayer() {
	const root = new Group();
	root.name = 'interference';
	const style = { color: '#e53935', transparent: true, depthTest: false, depthWrite: false, toneMapped: false };
	const materials = {
		focused: new MeshBasicMaterial({ ...style, opacity: 0.85 }),
		other: new MeshBasicMaterial({ ...style, opacity: 0.4 }),
	};
	let focus: Box3 | undefined;

	return {
		root,
		/** Show shared volumes, in scene coordinates; the focused one is brighter and is what Fit frames. */
		set(overlaps: readonly Overlap[]): void {
			for (const child of root.children) (child as Mesh).geometry.dispose();
			root.clear();
			focus = undefined;
			for (const { mesh, focused } of overlaps) {
				const geometry = new BufferGeometry();
				geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
				geometry.setIndex(new BufferAttribute(mesh.indices, 1));
				geometry.computeBoundingBox();
				const object = new Mesh(geometry, focused ? materials.focused : materials.other);
				object.renderOrder = focused ? 901 : 900;
				root.add(object);
				if (focused && geometry.boundingBox) focus = geometry.boundingBox.clone();
			}
		},
		/** Bounds of the focused volume. */
		focusBounds: (): Box3 | undefined => focus?.clone(),
	};
}
