import { Color, DoubleSide, type BufferGeometry, type LineSegments, type MeshPhysicalMaterial, type Plane } from 'three';
import type { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { bodyOutlineMaterial } from './bodyOutline';
import type { DisplayBody, ModelMesh } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

const style = VIEWPORT_STYLES.body.sheet;

/**
 * How surfaces are drawn: from both sides, the back in a shade of its own, and their open edges
 * in a colour. Each material of a body has a twin for surfaces, which follows it.
 */
export class SheetMaterials {
	private readonly twins = new Map<MeshPhysicalMaterial, MeshPhysicalMaterial>();
	private readonly back = { value: new Color() };
	readonly openEdges: LineMaterial = bodyOutlineMaterial(style.openEdges.linewidth);

	constructor(theme: Theme) {
		this.setTheme(theme);
	}

	setTheme(theme: Theme): void {
		this.back.value.set(resolveColor(style.back.color, theme));
		this.openEdges.color.set(resolveColor(style.openEdges.color, theme));
	}

	/** The twin of a material, as the material is now. */
	of(base: MeshPhysicalMaterial): MeshPhysicalMaterial {
		const twin = this.twins.get(base) ?? this.create(base);
		if (twin.transparent !== base.transparent) twin.needsUpdate = true;
		twin.transparent = base.transparent;
		twin.opacity = base.opacity;
		twin.depthWrite = base.depthWrite;
		twin.metalness = base.metalness;
		twin.roughness = base.roughness;
		twin.specularIntensity = base.specularIntensity;
		twin.ior = base.ior;
		twin.emissiveIntensity = base.emissiveIntensity;
		return twin;
	}

	setClippingPlanes(planes: Plane[] | null): void {
		this.openEdges.clippingPlanes = planes;
		for (const twin of this.twins.values()) twin.clippingPlanes = planes;
	}

	private create(base: MeshPhysicalMaterial): MeshPhysicalMaterial {
		const twin = base.clone();
		// The same colours, not copies: themes and highlights change them in place.
		twin.color = base.color;
		twin.emissive = base.emissive;
		twin.side = DoubleSide;
		twin.clippingPlanes = base.clippingPlanes;
		// A clone leaves out the shader hooks that textures and threads use.
		twin.customProgramCacheKey = () => `${base.customProgramCacheKey()}|mircad-sheet`;
		twin.onBeforeCompile = (shader, renderer) => {
			base.onBeforeCompile(shader, renderer);
			shader.uniforms.uSheetBack = this.back;
			shader.fragmentShader = shader.fragmentShader
				.replace('#include <common>', '#include <common>\nuniform vec3 uSheetBack;')
				.replace('#include <color_fragment>', `#include <color_fragment>
if (!gl_FrontFacing) diffuseColor.rgb = mix(diffuseColor.rgb, uSheetBack, ${style.back.amount.toFixed(2)});`);
		};
		this.twins.set(base, twin);
		const release = () => {
			base.removeEventListener('dispose', release);
			this.twins.delete(base);
			twin.dispose();
		};
		base.addEventListener('dispose', release);
		return twin;
	}
}

/** The open edges of a body as segments, six numbers each. */
export function openEdgePositions({ edgePoints, edgeOffsets }: Pick<ModelMesh, 'edgePoints' | 'edgeOffsets'>, openEdges: readonly number[]): number[] {
	const positions: number[] = [];
	for (const edge of openEdges) {
		for (let point = edgeOffsets[edge] + 1; point < edgeOffsets[edge + 1]; point++) {
			positions.push(...edgePoints.subarray((point - 1) * 3, (point + 1) * 3));
		}
	}
	return positions;
}

const borders = new WeakMap<BufferGeometry, LineSegmentsGeometry>();

/** Draws a surface's open edges with its other edges, for as long as those last. */
export function addOpenEdges(edges: LineSegments, body: Pick<DisplayBody, 'openEdges' | 'mesh'>, materials: SheetMaterials): void {
	const source = edges.geometry;
	if (!borders.has(source)) {
		const positions = body.mesh ? openEdgePositions(body.mesh, body.openEdges) : [];
		if (!positions.length) return;
		const geometry = new LineSegmentsGeometry().setPositions(positions);
		borders.set(source, geometry);
		const release = () => {
			source.removeEventListener('dispose', release);
			borders.delete(source);
			geometry.dispose();
		};
		source.addEventListener('dispose', release);
	}
	copyOpenEdges(edges, materials);
}

/** Draws them with a copy of the edges `addOpenEdges` was given: one that shares their geometry. */
export function copyOpenEdges(edges: LineSegments, materials: SheetMaterials): void {
	const geometry = borders.get(edges.geometry);
	if (!geometry) return;
	const line = new LineSegments2(geometry, materials.openEdges);
	line.renderOrder = VIEWPORT_STYLES.renderOrder.openEdges;
	edges.add(line);
}
