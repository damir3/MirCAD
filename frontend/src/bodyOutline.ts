import type { BufferGeometry, LineSegments } from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { VIEWPORT_STYLES } from './styles';

/** Wide lines over the edges of a hovered or selected body, hidden where the body is. */
export function bodyOutlineMaterial(linewidth: number): LineMaterial {
	return new LineMaterial({
		linewidth, transparent: true, depthWrite: false, alphaToCoverage: true, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
	});
}

const wideGeometries = new WeakMap<BufferGeometry, LineSegmentsGeometry>();

/** The same segments for wide lines, made once and disposed of with the body's edges. */
function wideGeometry(source: BufferGeometry): LineSegmentsGeometry {
	let wide = wideGeometries.get(source);
	if (!wide) {
		const created = wide = new LineSegmentsGeometry().setPositions(source.getAttribute('position').array as Float32Array);
		wideGeometries.set(source, created);
		const release = () => {
			source.removeEventListener('dispose', release);
			wideGeometries.delete(source);
			created.dispose();
		};
		source.addEventListener('dispose', release);
	}
	return wide;
}

const outlineName = 'body-outline';

/** Outline a body along its edges, or stop. The outline is a child of the edges: it shows and moves with them. */
export function setBodyOutline(edges: LineSegments, material: LineMaterial | undefined): void {
	const current = edges.children.find((child): child is LineSegments2 => child instanceof LineSegments2 && child.name === outlineName);
	if (!material || !edges.geometry.getAttribute('position')?.count) {
		current?.removeFromParent();
		return;
	}
	if (current) {
		current.material = material;
		return;
	}
	const outline = new LineSegments2(wideGeometry(edges.geometry), material);
	outline.name = outlineName;
	outline.renderOrder = VIEWPORT_STYLES.renderOrder.bodyOutline;
	edges.add(outline);
}
