import { BufferAttribute, BufferGeometry, Color, SRGBColorSpace } from 'three';
import type { ModelMesh, StepPaint } from './modelProtocol';
import type { BodyMaterial } from './materials';

/** Separate corners of painted triangles so neighbouring faces can disagree
 * even when the tessellator shared their vertices. Keep triangle pick order. */
export function bodyGeometry(mesh: ModelMesh, paint?: StepPaint): BufferGeometry {
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
	geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
	geometry.setIndex(new BufferAttribute(mesh.indices, 1));
	if (!paint?.paint.faces.length) return geometry;

	const surface = geometry.toNonIndexed();
	const base = new Color().setRGB(...paint.base, SRGBColorSpace);
	surface.userData.stepColor = '#' + base.getHexString();
	const overrides = new Map(paint.paint.faces.map(({ face, color }) => [face, new Color().setRGB(...color, SRGBColorSpace)]));
	const colors = new Float32Array(mesh.indices.length * 3);
	mesh.faces.forEach((face, index) => {
		const color = overrides.get(face) ?? base;
		for (let i = 0; i < 3; i++) color.toArray(colors, index * 9 + i * 3);
	});
	surface.setAttribute('color', new BufferAttribute(colors, 3));
	return surface;
}

/** Recolouring the body or applying a texture takes precedence over imported paint. */
export function useStepColors(surface: BufferGeometry, spec: BodyMaterial | undefined): boolean {
	return !!spec && !spec.texture && surface.userData.stepColor === spec.color.toLowerCase();
}
