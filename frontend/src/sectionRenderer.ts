import {
	AlwaysStencilFunc,
	BackSide,
	Box3,
	BufferAttribute,
	BufferGeometry,
	Color,
	DecrementWrapStencilOp,
	DoubleSide,
	EqualStencilFunc,
	FrontSide,
	IncrementWrapStencilOp,
	LessDepth,
	LineBasicMaterial,
	LineLoop,
	Matrix4,
	Mesh,
	MeshBasicMaterial,
	NotEqualStencilFunc,
	PerspectiveCamera,
	Plane,
	PlaneGeometry,
	ReplaceStencilOp,
	Scene,
	ShaderMaterial,
	SRGBColorSpace,
	Vector3,
	Vector4,
	WebGLRenderer,
} from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import type { ViewportCamera } from './camera';
import type { BodyMaterial, BodyTextureId } from './materials';
import { computeSectionPlaneBounds, sectionClipPlane, sectionViewClipPlane, type ResolvedSection } from './section';
import { resolveColor, resolveNumber, VIEWPORT_STYLES } from './styles';

const MAX_OTHER_CLIP_PLANES = 16;

// Keep visible cuts across bodies and planes while counting each solid's winding independently.
const CUT_MASK = 0x80;
const WINDING_MASK = 0x7f;

const TEXTURE_BASE_COLORS: Record<BodyTextureId, string> = {
	'oak-wood': '#b6895b',
	'pine-wood': '#e7bc7c',
	'maple-wood': '#efc991',
	'walnut-wood': '#66442c',
	'wenge-wood': '#422e22',
	'plywood': '#cca87c',
	'carbon-fiber': '#333840',
	'granite': '#8d8f93',
	'concrete': '#9ea2a6',
	'diamond-plate': '#aeb5bd',
	'brushed-steel': '#e6e6e6',
	'brushed-aluminum': '#e6e6e6',
	'brushed-copper': '#e6e6e6',
	'zinc-coated-iron': '#dddddd',
	'anodized-aluminum': '#f1f1f1',
	'powder-satin': '#f1f1f1',
	'powder-metallic': '#f1f1f1',
	'powder-hammered': '#d8d8d8',
	'powder-painted-iron-black': '#f1f1f1',
	'powder-painted-iron': '#f1f1f1',
	'powder-painted-iron-speckled': '#999999',
	'leather': '#7a4f38',
};

const CAP_VERTEX_SHADER = /* glsl */ `
varying vec3 vWorldPos;

void main() {
	vec4 worldPos = modelMatrix * vec4(position, 1.0);
	vWorldPos = worldPos.xyz;
	gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

// 2D screen-space 45° hatch locked to the integer pixel lattice
// so every diagonal line has identical thickness and color (no sub-pixel beating).
const CAP_FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uBaseColor;
uniform vec3 uHatchColor;
uniform float uOpacity;
uniform float uShowHatch;
uniform float uHatchLineWidthPx;
uniform float uHatchGapPx;
uniform vec3 uCapNormal;
uniform float uPixelRatio;
uniform int uOtherClipCount;
uniform vec4 uOtherClipPlanes[${MAX_OTHER_CLIP_PLANES}];

varying vec3 vWorldPos;

void main() {
	for (int i = 0; i < ${MAX_OTHER_CLIP_PLANES}; i++) {
		if (i >= uOtherClipCount) break;
		if (dot(uOtherClipPlanes[i].xyz, vWorldPos) + uOtherClipPlanes[i].w < 0.0) discard;
	}

	float hatch = 0.0;
	if (uShowHatch > 0.5) {
		float pr = max(uPixelRatio, 1.0);
		float lineSteps = max(1.0, floor(uHatchLineWidthPx * pr * 1.41421356 + 0.5));
		float gapSteps = max(1.0, floor(uHatchGapPx * pr * 1.41421356 + 0.5));
		float periodSteps = lineSteps + gapSteps;
		float k = floor(gl_FragCoord.x) - floor(gl_FragCoord.y);
		float m = mod(k, periodSteps);
		hatch = (m < lineSteps - 0.5 || m > periodSteps - 0.5) ? 1.0 : 0.0;
	}

	vec3 lightDir = normalize(vec3(-0.35, -0.65, 0.90));
	float shade = 0.88 + 0.12 * (0.5 + 0.5 * dot(normalize(uCapNormal), lightDir));
	vec3 baseLit = uBaseColor * shade;

	gl_FragColor = vec4(baseLit, uOpacity);
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
	gl_FragColor.rgb = mix(gl_FragColor.rgb, uHatchColor, hatch);
}
`;

export interface SectionRenderBody {
	id: number;
	mesh: Mesh;
	material?: BodyMaterial;
	boundingBox?: Box3;
	/** A surface has no inside: the cut shows as a line, not filled. */
	surface?: boolean;
}

export function deriveSectionColors(
	spec: BodyMaterial | undefined,
	theme: Theme,
): { base: Color; hatch: Color; opacity: number } {
	const raw = new Color(spec ? spec.color : resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
	if (spec?.texture) {
		raw.multiply(new Color(TEXTURE_BASE_COLORS[spec.texture]));
	}
	const srgb = { r: 0, g: 0, b: 0 };
	raw.getRGB(srgb);
	const sr = Math.pow(Math.max(0, srgb.r), 1 / 2.2);
	const sg = Math.pow(Math.max(0, srgb.g), 1 / 2.2);
	const sb = Math.pow(Math.max(0, srgb.b), 1 / 2.2);
	const lum = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;

	const black = new Color(0x000000);
	const white = new Color(0xffffff);
	const base = raw.clone();

	if (lum >= 0.34) {
		base.lerp(black, 0.08);
	} else if (lum >= 0.20) {
		base.lerp(white, 0.04);
	} else {
		base.lerp(white, 0.10);
	}

	const opacity = spec ? Math.min(1, spec.opacity < 1 ? Math.max(0.25, spec.opacity * 1.15) : 1) : 1;
	const hatch = new Color(resolveColor(VIEWPORT_STYLES.sectionHatch.color, theme));
	return { base, hatch, opacity };
}

const IDENTITY_MATRIX = new Matrix4();
const TEMP_CORNER = new Vector3();
const TEMP_CAM_DIR = new Vector3();
const TEMP_INV_MATRIX = new Matrix4();
const TEMP_LOCAL_PLANE = new Plane();
const TEMP_LINE_DIR = new Vector3();
const TEMP_V0 = new Vector3();
const TEMP_V1 = new Vector3();

function clipSegmentByPlanes(
	ax: number, ay: number, az: number,
	bx: number, by: number, bz: number,
	planes: readonly Plane[],
	skipIndex = -1,
): [number, number, number, number, number, number] | undefined {
	let tMin = 0;
	let tMax = 1;
	const dx = bx - ax;
	const dy = by - ay;
	const dz = bz - az;
	for (let i = 0; i < planes.length; i++) {
		if (i === skipIndex) continue;
		const plane = planes[i];
		const n = plane.normal;
		const da = n.x * ax + n.y * ay + n.z * az + plane.constant;
		const denom = n.x * dx + n.y * dy + n.z * dz;
		if (Math.abs(denom) < 1e-10) {
			if (da < -1e-4) return undefined;
			continue;
		}
		const t = -da / denom;
		if (denom > 0) {
			if (t > tMin) tMin = t;
		} else {
			if (t < tMax) tMax = t;
		}
		if (tMin > tMax + 1e-6) return undefined;
	}
	const cMin = Math.max(0, Math.min(1, tMin));
	const cMax = Math.max(cMin, Math.min(1, tMax));
	if (cMax - cMin < 1e-7) return undefined;
	return [
		ax + dx * cMin, ay + dy * cMin, az + dz * cMin,
		ax + dx * cMax, ay + dy * cMax, az + dz * cMax,
	];
}

/**
 * Extracts exact world-space line segments forming the perimeter of a solid mesh's cross-section
 * on `plane`, clipped against all `otherPlanes` (including interior crease chords along plane intersections,
 * which a surface, having no inside, goes without).
 */
export function extractSectionCutPerimeter(
	geometry: BufferGeometry,
	matrixWorld: Matrix4,
	plane: Plane,
	otherPlanes: readonly Plane[],
	surface = false,
): number[] {
	const posAttr = geometry.getAttribute('position');
	if (!posAttr || posAttr.count < 3) return [];
	const pos = posAttr.array as ArrayLike<number>;
	const index = geometry.getIndex()?.array;
	const triCount = index ? Math.floor(index.length / 3) : Math.floor(posAttr.count / 3);
	if (triCount === 0) return [];

	const hasTransform = !matrixWorld.equals(IDENTITY_MATRIX);
	const localPlane = hasTransform
		? TEMP_LOCAL_PLANE.copy(plane).applyMatrix4(TEMP_INV_MATRIX.copy(matrixWorld).invert())
		: plane;

	const nx = localPlane.normal.x;
	const ny = localPlane.normal.y;
	const nz = localPlane.normal.z;
	const c = localPlane.constant;

	const rawSegments: number[] = [];

	for (let t = 0; t < triCount; t++) {
		const i0 = (index ? index[t * 3] : t * 3) * 3;
		const i1 = (index ? index[t * 3 + 1] : t * 3 + 1) * 3;
		const i2 = (index ? index[t * 3 + 2] : t * 3 + 2) * 3;

		const x0 = pos[i0], y0 = pos[i0 + 1], z0 = pos[i0 + 2];
		const x1 = pos[i1], y1 = pos[i1 + 1], z1 = pos[i1 + 2];
		const x2 = pos[i2], y2 = pos[i2 + 1], z2 = pos[i2 + 2];

		const d0 = nx * x0 + ny * y0 + nz * z0 + c;
		const d1 = nx * x1 + ny * y1 + nz * z1 + c;
		const d2 = nx * x2 + ny * y2 + nz * z2 + c;

		const s0 = d0 >= 0;
		const s1 = d1 >= 0;
		const s2 = d2 >= 0;
		if (s0 === s1 && s1 === s2) continue;

		let ax = 0, ay = 0, az = 0;
		let bx = 0, by = 0, bz = 0;
		let count = 0;

		if (s0 !== s1) {
			const f = d0 / (d0 - d1);
			ax = x0 + (x1 - x0) * f;
			ay = y0 + (y1 - y0) * f;
			az = z0 + (z1 - z0) * f;
			count = 1;
		}
		if (s1 !== s2) {
			const f = d1 / (d1 - d2);
			const px = x1 + (x2 - x1) * f;
			const py = y1 + (y2 - y1) * f;
			const pz = z1 + (z2 - z1) * f;
			if (count === 0) {
				ax = px; ay = py; az = pz; count = 1;
			} else {
				bx = px; by = py; bz = pz; count = 2;
			}
		}
		if (s2 !== s0 && count < 2) {
			const f = d2 / (d2 - d0);
			bx = x2 + (x0 - x2) * f;
			by = y2 + (y0 - y2) * f;
			bz = z2 + (z0 - z2) * f;
			count = 2;
		}
		if (count !== 2) continue;

		if (hasTransform) {
			TEMP_V0.set(ax, ay, az).applyMatrix4(matrixWorld);
			TEMP_V1.set(bx, by, bz).applyMatrix4(matrixWorld);
			ax = TEMP_V0.x; ay = TEMP_V0.y; az = TEMP_V0.z;
			bx = TEMP_V1.x; by = TEMP_V1.y; bz = TEMP_V1.z;
		}

		const dx = bx - ax;
		const dy = by - ay;
		const dz = bz - az;
		if (dx * dx + dy * dy + dz * dz < 1e-10) continue;

		rawSegments.push(ax, ay, az, bx, by, bz);
	}

	if (!rawSegments.length || !otherPlanes.length) return rawSegments;

	const result: number[] = [];
	for (let i = 0; i < rawSegments.length; i += 6) {
		const clipped = clipSegmentByPlanes(
			rawSegments[i], rawSegments[i + 1], rawSegments[i + 2],
			rawSegments[i + 3], rawSegments[i + 4], rawSegments[i + 5],
			otherPlanes,
		);
		if (clipped) result.push(...clipped);
	}

	if (surface) return result;

	// Add interior intersection chords along each line L_k = plane ∩ otherPlanes[k]
	for (let k = 0; k < otherPlanes.length; k++) {
		const other = otherPlanes[k];
		TEMP_LINE_DIR.crossVectors(plane.normal, other.normal);
		const dirLen = TEMP_LINE_DIR.length();
		if (dirLen < 1e-6) continue;
		TEMP_LINE_DIR.divideScalar(dirLen);
		const lx = TEMP_LINE_DIR.x, ly = TEMP_LINE_DIR.y, lz = TEMP_LINE_DIR.z;
		const on = other.normal;
		const oc = other.constant;

		const crossings: { t: number; x: number; y: number; z: number }[] = [];
		for (let i = 0; i < rawSegments.length; i += 6) {
			const ax = rawSegments[i], ay = rawSegments[i + 1], az = rawSegments[i + 2];
			const bx = rawSegments[i + 3], by = rawSegments[i + 4], bz = rawSegments[i + 5];
			const da = on.x * ax + on.y * ay + on.z * az + oc;
			const db = on.x * bx + on.y * by + on.z * bz + oc;
			if ((da >= 0) === (db >= 0)) continue;
			const f = da / (da - db);
			const x = ax + (bx - ax) * f;
			const y = ay + (by - ay) * f;
			const z = az + (bz - az) * f;
			crossings.push({ t: x * lx + y * ly + z * lz, x, y, z });
		}
		if (crossings.length < 2) continue;
		crossings.sort((a, b) => a.t - b.t);
		for (let i = 0; i + 1 < crossings.length; i += 2) {
			const p0 = crossings[i];
			const p1 = crossings[i + 1];
			if (p1.t - p0.t < 1e-5) continue;
			const clipped = clipSegmentByPlanes(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, otherPlanes, k);
			if (clipped) result.push(...clipped);
		}
	}

	return result;
}

function boxIntersectsPlane(box: Box3, plane: Plane, matrixWorld?: Matrix4): boolean {
	const { min, max } = box;
	const n = plane.normal;
	const c = plane.constant;
	if (!matrixWorld || matrixWorld.equals(IDENTITY_MATRIX)) {
		const pX = n.x >= 0 ? max.x : min.x;
		const pY = n.y >= 0 ? max.y : min.y;
		const pZ = n.z >= 0 ? max.z : min.z;
		const nX = n.x >= 0 ? min.x : max.x;
		const nY = n.y >= 0 ? min.y : max.y;
		const nZ = n.z >= 0 ? min.z : max.z;
		const maxDist = n.x * pX + n.y * pY + n.z * pZ + c;
		const minDist = n.x * nX + n.y * nY + n.z * nZ + c;
		return minDist < 1e-4 && maxDist > -1e-4;
	}
	let minDist = Infinity;
	let maxDist = -Infinity;
	const xs = [min.x, max.x];
	const ys = [min.y, max.y];
	const zs = [min.z, max.z];
	for (const x of xs) {
		for (const y of ys) {
			for (const z of zs) {
				TEMP_CORNER.set(x, y, z).applyMatrix4(matrixWorld);
				const dist = plane.distanceToPoint(TEMP_CORNER);
				if (dist < minDist) minDist = dist;
				if (dist > maxDist) maxDist = dist;
			}
		}
	}
	return minDist < 1e-4 && maxDist > -1e-4;
}

function capFacesCamera(plane: Plane, camera: ViewportCamera): boolean {
	if (camera instanceof PerspectiveCamera) {
		return plane.distanceToPoint(camera.position) < -1e-5;
	}
	const dir = camera.getWorldDirection(TEMP_CAM_DIR);
	return dir.dot(plane.normal) > 1e-5;
}

function planeKey(plane: Plane): string {
	return `${plane.normal.x.toFixed(5)},${plane.normal.y.toFixed(5)},${plane.normal.z.toFixed(5)},${plane.constant.toFixed(5)}`;
}

function matrixKey(matrix: Matrix4): string {
	if (matrix.equals(IDENTITY_MATRIX)) return 'I';
	return matrix.elements.map(v => v.toFixed(4)).join(',');
}

interface PerimeterCacheEntry {
	geometry: LineSegmentsGeometry | null;
	lastUsedFrame: number;
}

export class SectionRenderer {
	private readonly stencilScene = new Scene();
	private readonly stencilBackMat: MeshBasicMaterial;
	private readonly stencilFrontMat: MeshBasicMaterial;
	private readonly stencilDummyGeometry = new BufferGeometry();
	private readonly stencilMesh: Mesh;

	private readonly capScene = new Scene();
	private readonly capGeometry = new PlaneGeometry(1, 1);
	private readonly capOpaqueMat: ShaderMaterial;
	private readonly capTransparentMat: ShaderMaterial;
	private readonly capMesh: Mesh;

	private readonly perimeterScene = new Scene();
	private readonly perimeterDummyGeometry = new LineSegmentsGeometry();
	private readonly perimeterMat: LineMaterial;
	private readonly perimeterLines: LineSegments2;
	private readonly perimeterCache = new Map<string, PerimeterCacheEntry>();
	private frameCounter = 0;

	private readonly planeScene = new Scene();
	private readonly planeQuadGeometry = new PlaneGeometry(1, 1);
	private readonly planeBorderGeometry: BufferGeometry;
	private readonly planeFillMat: MeshBasicMaterial;
	private readonly planeBorderMat: LineBasicMaterial;
	private readonly planeFillMesh: Mesh;
	private readonly planeBorderLine: LineLoop;

	private readonly tempBasis = new Matrix4();
	private readonly tempX = new Vector3();
	private readonly tempY = new Vector3();
	private readonly tempZ = new Vector3();
	private readonly tempOrigin = new Vector3();
	private readonly tempCenter = new Vector3();
	private readonly tempScale = new Vector3();

	constructor() {
		this.stencilBackMat = new MeshBasicMaterial({
			colorWrite: false,
			depthWrite: false,
			depthTest: false,
			side: BackSide,
			stencilWrite: true,
			stencilWriteMask: WINDING_MASK,
			stencilFunc: AlwaysStencilFunc,
			stencilFail: IncrementWrapStencilOp,
			stencilZFail: IncrementWrapStencilOp,
			stencilZPass: IncrementWrapStencilOp,
		});
		this.stencilFrontMat = new MeshBasicMaterial({
			colorWrite: false,
			depthWrite: false,
			depthTest: false,
			side: FrontSide,
			stencilWrite: true,
			stencilWriteMask: WINDING_MASK,
			stencilFunc: AlwaysStencilFunc,
			stencilFail: DecrementWrapStencilOp,
			stencilZFail: DecrementWrapStencilOp,
			stencilZPass: DecrementWrapStencilOp,
		});
		this.stencilMesh = new Mesh(this.stencilDummyGeometry, this.stencilBackMat);
		this.stencilMesh.matrixAutoUpdate = false;
		this.stencilMesh.frustumCulled = false;
		this.stencilScene.add(this.stencilMesh);

		const makeCapMaterial = (transparent: boolean) => new ShaderMaterial({
			vertexShader: CAP_VERTEX_SHADER,
			fragmentShader: CAP_FRAGMENT_SHADER,
			uniforms: {
				uBaseColor: { value: new Color() },
				uHatchColor: { value: new Vector3(0, 0, 0) },
				uOpacity: { value: 1 },
				uShowHatch: { value: 1 },
				uHatchLineWidthPx: { value: VIEWPORT_STYLES.sectionHatch.lineWidthPx },
				uHatchGapPx: { value: VIEWPORT_STYLES.sectionHatch.gapPx },
				uCapNormal: { value: new Vector3(0, 0, 1) },
				uPixelRatio: { value: 1 },
				uOtherClipCount: { value: 0 },
				uOtherClipPlanes: { value: Array.from({ length: MAX_OTHER_CLIP_PLANES }, () => new Vector4()) },
			},
			side: FrontSide,
			transparent,
			depthTest: true,
			depthWrite: !transparent,
			polygonOffset: true,
			polygonOffsetFactor: 0.5,
			polygonOffsetUnits: 0.5,
			stencilWrite: true,
			stencilRef: CUT_MASK,
			stencilFuncMask: WINDING_MASK,
			stencilWriteMask: CUT_MASK,
			stencilFunc: NotEqualStencilFunc,
			stencilZPass: ReplaceStencilOp,
		});
		this.capOpaqueMat = makeCapMaterial(false);
		this.capTransparentMat = makeCapMaterial(true);
		this.capMesh = new Mesh(this.capGeometry, this.capOpaqueMat);
		this.capMesh.matrixAutoUpdate = false;
		this.capMesh.frustumCulled = false;
		this.capScene.add(this.capMesh);

		this.perimeterMat = new LineMaterial({
			color: 0x000000,
			linewidth: VIEWPORT_STYLES.sectionHatch.perimeterWidthPx,
			transparent: false,
			depthTest: true,
			depthWrite: false,
			toneMapped: false,
			polygonOffset: true,
			polygonOffsetFactor: -2,
			polygonOffsetUnits: -2,
			stencilWrite: true,
			stencilRef: CUT_MASK,
			stencilWriteMask: CUT_MASK,
			stencilZPass: ReplaceStencilOp,
		});
		this.perimeterLines = new LineSegments2(this.perimeterDummyGeometry, this.perimeterMat);
		this.perimeterLines.frustumCulled = false;
		this.perimeterScene.add(this.perimeterLines);

		this.planeBorderGeometry = new BufferGeometry();
		this.planeBorderGeometry.setAttribute('position', new BufferAttribute(new Float32Array([
			-0.5, -0.5, 0,
			0.5, -0.5, 0,
			0.5, 0.5, 0,
			-0.5, 0.5, 0,
		]), 3));

		const outsideCut = {
			stencilWrite: true,
			stencilWriteMask: 0,
			stencilFunc: EqualStencilFunc,
			stencilFuncMask: CUT_MASK,
		};
		this.planeFillMat = new MeshBasicMaterial({
			...outsideCut,
			color: 0xf59e0b,
			transparent: true,
			opacity: 0.12,
			side: DoubleSide,
			depthTest: true,
			depthFunc: LessDepth,
			depthWrite: false,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 4,
		});
		this.planeBorderMat = new LineBasicMaterial({
			...outsideCut,
			color: 0xd97706,
			transparent: true,
			opacity: 0.85,
			depthTest: true,
			depthWrite: false,
			toneMapped: false,
		});
		this.planeFillMesh = new Mesh(this.planeQuadGeometry, this.planeFillMat);
		this.planeFillMesh.matrixAutoUpdate = false;
		this.planeFillMesh.frustumCulled = false;
		this.planeBorderLine = new LineLoop(this.planeBorderGeometry, this.planeBorderMat);
		this.planeBorderLine.matrixAutoUpdate = false;
		this.planeBorderLine.frustumCulled = false;
		this.planeScene.add(this.planeFillMesh, this.planeBorderLine);
	}

	private positionQuad(
		target: { matrix: Matrix4; matrixWorld: Matrix4 },
		section: ResolvedSection,
		bounds: { width: number; height: number; centerU: number; centerV: number },
		faceOutward: boolean,
	): void {
		this.tempX.set(...section.xDir).normalize();
		this.tempZ.set(...section.cutNormal).normalize();
		if (faceOutward) this.tempZ.negate();
		this.tempY.crossVectors(this.tempZ, this.tempX).normalize();
		this.tempX.crossVectors(this.tempY, this.tempZ).normalize();

		const origX = new Vector3(...section.xDir).normalize();
		const origY = new Vector3(...section.yDir).normalize();
		this.tempOrigin.set(...section.origin);
		this.tempCenter.copy(this.tempOrigin)
			.addScaledVector(origX, bounds.centerU)
			.addScaledVector(origY, bounds.centerV);

		this.tempBasis.makeBasis(this.tempX, this.tempY, this.tempZ);
		this.tempScale.set(Math.max(1e-3, bounds.width), Math.max(1e-3, bounds.height), 1);
		this.tempBasis.scale(this.tempScale);
		this.tempBasis.setPosition(this.tempCenter);
		target.matrix.copy(this.tempBasis);
		target.matrixWorld.copy(this.tempBasis);
	}

	private getPerimeterGeometry(
		body: SectionRenderBody,
		plane: Plane,
		otherPlanes: readonly Plane[],
		pKey: string,
		othersKey: string,
	): LineSegmentsGeometry | null {
		const geom = body.mesh.geometry;
		const key = `${body.id}|${geom.uuid}|${matrixKey(body.mesh.matrixWorld)}|${pKey}|${othersKey}`;
		const cached = this.perimeterCache.get(key);
		if (cached) {
			cached.lastUsedFrame = this.frameCounter;
			return cached.geometry;
		}
		const positions = extractSectionCutPerimeter(geom, body.mesh.matrixWorld, plane, otherPlanes, body.surface);
		let lineGeom: LineSegmentsGeometry | null = null;
		if (positions.length >= 6) {
			lineGeom = new LineSegmentsGeometry();
			lineGeom.setPositions(positions);
		}
		this.perimeterCache.set(key, { geometry: lineGeom, lastUsedFrame: this.frameCounter });
		return lineGeom;
	}

	private prunePerimeterCache(): void {
		for (const [key, entry] of this.perimeterCache) {
			if (this.frameCounter - entry.lastUsedFrame > 4) {
				entry.geometry?.dispose();
				this.perimeterCache.delete(key);
			}
		}
	}

	render(
		renderer: WebGLRenderer,
		camera: ViewportCamera,
		sections: readonly ResolvedSection[],
		bodies: readonly SectionRenderBody[],
		visibleBodyBounds: Box3,
		theme: Theme,
		cssWidth: number,
		cssHeight: number,
	): void {
		if (!sections.length) return;
		this.frameCounter++;

		const clipPlanes = sections.map(section => sectionClipPlane(section));
		const prevAutoClear = renderer.autoClear;
		const pixelRatio = renderer.getPixelRatio();

		const opaqueBodies: SectionRenderBody[] = [];
		const transparentBodies: SectionRenderBody[] = [];
		for (const body of bodies) {
			if ((body.material?.opacity ?? 1) < 1) transparentBodies.push(body);
			else opaqueBodies.push(body);
		}
		const orderedBodies = [...opaqueBodies, ...transparentBodies];

		try {
			renderer.autoClear = false;
			renderer.clearStencil();
			let hasWinding = false;
			const hatchStyle = VIEWPORT_STYLES.sectionHatch;
			const hatchColor = new Color(resolveColor(hatchStyle.color, theme));
			const hatchSrgb = { r: 0, g: 0, b: 0 };
			hatchColor.getRGB(hatchSrgb, SRGBColorSpace);
			this.perimeterMat.color.set(resolveColor(hatchStyle.perimeterColor, theme));
			this.perimeterMat.linewidth = hatchStyle.perimeterWidthPx;
			this.perimeterMat.resolution.set(Math.max(1, cssWidth), Math.max(1, cssHeight));

			// 1. Render stencil-masked hatched cross-section caps and 2px black cut perimeters
			if (orderedBodies.length > 0) {
				for (let sIndex = 0; sIndex < sections.length; sIndex++) {
					const section = sections[sIndex];
					const plane = clipPlanes[sIndex];
					const showCap = capFacesCamera(plane, camera);

					const otherPlanes: Plane[] = [];
					for (let j = 0; j < clipPlanes.length; j++) {
						if (j !== sIndex) otherPlanes.push(clipPlanes[j]);
					}

					if (showCap) {
						const capBounds = computeSectionPlaneBounds(section, visibleBodyBounds, {
							marginRatio: 0.08,
							minMargin: 4,
							includeOrigin: false,
						});
						this.positionQuad(this.capMesh, section, capBounds, true);

						const singleClip = [sectionViewClipPlane(section)];
						this.stencilBackMat.clippingPlanes = singleClip;
						this.stencilFrontMat.clippingPlanes = singleClip;

						const otherCount = Math.min(otherPlanes.length, MAX_OTHER_CLIP_PLANES);
						const setupCapUniforms = (mat: ShaderMaterial) => {
							mat.uniforms.uShowHatch.value = section.showHatch ? 1 : 0;
							(mat.uniforms.uHatchColor.value as Vector3).set(hatchSrgb.r, hatchSrgb.g, hatchSrgb.b);
							mat.uniforms.uHatchLineWidthPx.value = hatchStyle.lineWidthPx;
							mat.uniforms.uHatchGapPx.value = hatchStyle.gapPx;
							(mat.uniforms.uCapNormal.value as Vector3).set(...section.cutNormal).normalize().negate();
							mat.uniforms.uPixelRatio.value = pixelRatio;
							mat.uniforms.uOtherClipCount.value = otherCount;
							const otherArr = mat.uniforms.uOtherClipPlanes.value as Vector4[];
							for (let i = 0; i < otherCount; i++) {
								const other = otherPlanes[i];
								otherArr[i].set(other.normal.x, other.normal.y, other.normal.z, other.constant);
							}
						};
						setupCapUniforms(this.capOpaqueMat);
						setupCapUniforms(this.capTransparentMat);
					}

					const pKey = planeKey(plane);
					const othersKey = otherPlanes.map(planeKey).join(';');

					for (let bIndex = 0; bIndex < orderedBodies.length; bIndex++) {
						const body = orderedBodies[bIndex];
						const geom = body.mesh.geometry;
						const bbox = body.boundingBox ?? geom.boundingBox;
						if (bbox && !boxIntersectsPlane(bbox, plane, body.mesh.matrixWorld)) continue;

						if (showCap && !body.surface) {
							if (hasWinding) {
								// Three's clearStencil resets the write mask, which would erase earlier cuts.
								const gl = renderer.getContext();
								renderer.state.buffers.stencil.setMask(WINDING_MASK);
								gl.clear(gl.STENCIL_BUFFER_BIT);
							}
							hasWinding = true;

							this.stencilMesh.geometry = geom;
							this.stencilMesh.matrix.copy(body.mesh.matrixWorld);
							this.stencilMesh.matrixWorld.copy(body.mesh.matrixWorld);

							this.stencilMesh.material = this.stencilBackMat;
							renderer.render(this.stencilScene, camera);

							this.stencilMesh.material = this.stencilFrontMat;
							renderer.render(this.stencilScene, camera);

							const colors = deriveSectionColors(body.material, theme);
							const isTransparent = colors.opacity < 1;
							const capMat = isTransparent ? this.capTransparentMat : this.capOpaqueMat;
							(capMat.uniforms.uBaseColor.value as Color).copy(colors.base);
							capMat.uniforms.uOpacity.value = colors.opacity;

							this.capMesh.material = capMat;
							renderer.render(this.capScene, camera);
						}

						// 2. Render 2px black perimeter outline around the cut cross-section of this body
						const perimeterGeom = this.getPerimeterGeometry(body, plane, otherPlanes, pKey, othersKey);
						if (perimeterGeom) {
							this.perimeterLines.geometry = perimeterGeom;
							renderer.render(this.perimeterScene, camera);
						}
					}
				}
			}

			// 3. Render visible section plane indicator quads (unclipped, sized to visible body bbox + tilt)
			const style = VIEWPORT_STYLES.sectionPlane;
			for (const section of sections) {
				if (!section.showPlane) continue;
				const bounds = computeSectionPlaneBounds(section, visibleBodyBounds, {
					marginRatio: 0.14,
					minMargin: 8,
					fallbackHalfSize: 35,
					includeOrigin: true,
				});
				const highlight = Boolean(section.selected || section.isPreview);
				this.planeFillMat.color.set(resolveColor(highlight ? style.selectedFill : style.fill, theme));
				this.planeFillMat.opacity = resolveNumber(highlight ? style.selectedFillOpacity : style.fillOpacity, theme);
				this.planeBorderMat.color.set(resolveColor(highlight ? style.selectedBorder : style.border, theme));
				this.planeBorderMat.opacity = highlight ? style.selectedBorderOpacity : style.borderOpacity;

				this.positionQuad(this.planeFillMesh, section, bounds, true);
				this.planeBorderLine.matrix.copy(this.planeFillMesh.matrix);
				this.planeBorderLine.matrixWorld.copy(this.planeFillMesh.matrixWorld);
				renderer.render(this.planeScene, camera);
			}
		} finally {
			renderer.clearStencil();
			renderer.autoClear = prevAutoClear;
			this.prunePerimeterCache();
		}
	}

	dispose(): void {
		this.stencilBackMat.dispose();
		this.stencilFrontMat.dispose();
		this.stencilDummyGeometry.dispose();
		this.capGeometry.dispose();
		this.capOpaqueMat.dispose();
		this.capTransparentMat.dispose();
		this.perimeterMat.dispose();
		this.perimeterDummyGeometry.dispose();
		for (const entry of this.perimeterCache.values()) entry.geometry?.dispose();
		this.perimeterCache.clear();
		this.planeQuadGeometry.dispose();
		this.planeBorderGeometry.dispose();
		this.planeFillMat.dispose();
		this.planeBorderMat.dispose();
	}
}
