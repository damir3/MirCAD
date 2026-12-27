import {
	BufferAttribute, BufferGeometry, Color, DoubleSide, Group, Mesh, Points, PointsMaterial, ShaderMaterial, Vector3, type Plane, type Raycaster,
} from 'three';
import type { Deviations } from './meshCompare';
import type { Point3 } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';

const style = VIEWPORT_STYLES.comparison;

export interface ComparisonView {
	/** What is colored: bodies or meshes. The other ones do not show. */
	paint: 'body' | 'mesh';
	surfaces: readonly { id: number; surface: Deviations }[];
	/** What is nearer than this is as good as exact. */
	tolerance: number;
	/** The distance that gets the full color. */
	range: number;
	/** The worst places. */
	spots: readonly Point3[];
}

const vertexShader = /* glsl */ `
#include <common>
#include <clipping_planes_pars_vertex>
attribute float deviation;
varying float vDeviation;
varying vec3 vView;
void main() {
	vDeviation = deviation;
	vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
	vView = mvPosition.xyz;
	gl_Position = projectionMatrix * mvPosition;
	#include <clipping_planes_vertex>
}`;

const fragmentShader = /* glsl */ `
#include <common>
#include <clipping_planes_pars_fragment>
uniform float uTolerance;
uniform float uRange;
uniform vec3 uBelow[2];
uniform vec3 uWithin;
uniform vec3 uAbove[2];
varying float vDeviation;
varying vec3 vView;
void main() {
	#include <clipping_planes_fragment>
	float past = abs(vDeviation) - uTolerance;
	float share = clamp(past / max(uRange - uTolerance, 1e-6), 0.0, 1.0);
	vec3 color = past <= 0.0 ? uWithin : vDeviation > 0.0 ? mix(uAbove[0], uAbove[1], share) : mix(uBelow[0], uBelow[1], share);
	vec3 flatNormal = normalize(cross(dFdx(vView), dFdy(vView)));
	vec3 toEye = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(-vView);
	gl_FragColor = vec4(color * mix(0.62, 1.0, abs(dot(flatNormal, toEye))), 1.0);
}`;

/** The colors go to the screen as they are, so that they match the legend in the panel. */
const screenColor = (color: string) => new Color(color).convertLinearToSRGB();

export const distanceDigits = new Intl.NumberFormat('en', { maximumFractionDigits: 3, minimumFractionDigits: 3 });
export const signedDistance = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${distanceDigits.format(Math.abs(value))} mm`;

/** The legend of the colors, as wide on each side as the range. */
export function comparisonGradient(tolerance: number, range: number): string {
	const edge = Math.min(1, tolerance / range) * 50;
	const { below, within, above } = style;
	return `linear-gradient(to right, ${below[1]}, ${below[0]} ${50 - edge}%, ${within} ${50 - edge}%, ${within} ${50 + edge}%, ${above[0]} ${50 + edge}%, ${above[1]})`;
}

/** What Compare with Reference draws. */
export function createComparisonLayer() {
	const root = new Group();
	root.name = 'comparison';
	const material = new ShaderMaterial({
		vertexShader, fragmentShader, side: DoubleSide, clipping: true, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
		uniforms: {
			uTolerance: { value: 0 }, uRange: { value: 1 }, uWithin: { value: screenColor(style.within) },
			uBelow: { value: style.below.map(screenColor) }, uAbove: { value: style.above.map(screenColor) },
		},
	});
	const spotMaterial = new PointsMaterial({ color: '#ffffff', size: style.spotSize, sizeAttenuation: false, depthTest: false, transparent: true, toneMapped: false });
	const spots = new Points(new BufferGeometry(), spotMaterial);
	spots.renderOrder = VIEWPORT_STYLES.renderOrder.hoverEdges;
	spots.frustumCulled = false;
	root.add(spots);
	const painted = new Map<number, { surface: Deviations; mesh: Mesh }>();
	let view: ComparisonView | undefined;

	return {
		root,
		set(next: ComparisonView | undefined): void {
			const kept = next?.paint === view?.paint ? next?.surfaces ?? [] : [];
			for (const [id, entry] of painted) {
				if (kept.some(item => item.id === id && item.surface === entry.surface)) continue;
				root.remove(entry.mesh);
				entry.mesh.geometry.dispose();
				painted.delete(id);
			}
			view = next;
			for (const { id, surface } of next?.surfaces ?? []) {
				if (painted.has(id)) continue;
				const geometry = new BufferGeometry();
				geometry.setAttribute('position', new BufferAttribute(surface.positions, 3));
				geometry.setAttribute('deviation', new BufferAttribute(surface.values, 1));
				geometry.setIndex(new BufferAttribute(surface.indices, 1));
				const mesh = new Mesh(geometry, material);
				root.add(mesh);
				painted.set(id, { surface, mesh });
			}
			if (next) {
				material.uniforms.uTolerance.value = next.tolerance;
				material.uniforms.uRange.value = next.range;
			}
			spots.geometry.dispose();
			spots.geometry = new BufferGeometry().setFromPoints((next?.spots ?? []).map(point => new Vector3(...point)));
			spots.visible = Boolean(next?.spots.length);
		},
		/** What is drawn in colors now. */
		get paint(): ComparisonView['paint'] | undefined {
			return painted.size ? view?.paint : undefined;
		},
		has: (id: number): boolean => painted.has(id),
		show(id: number, visible: boolean): void {
			const entry = painted.get(id);
			if (entry) entry.mesh.visible = visible;
		},
		/** The distance at the first place that a ray meets. */
		valueAt(raycaster: Raycaster, isClipped: (point: Vector3) => boolean): number | undefined {
			const hits = raycaster.intersectObjects([...painted.values()].flatMap(({ mesh }) => mesh.visible ? [mesh] : []), false);
			const hit = hits.find(({ point }) => !isClipped(point));
			if (!hit?.face || !hit.barycoord) return undefined;
			const values = (hit.object as Mesh).geometry.getAttribute('deviation');
			const { face: { a, b, c }, barycoord } = hit;
			return values.getX(a) * barycoord.x + values.getX(b) * barycoord.y + values.getX(c) * barycoord.z;
		},
		setClippingPlanes(planes: Plane[] | null): void {
			for (const entry of [material, spotMaterial]) entry.clippingPlanes = planes;
		},
	};
}
