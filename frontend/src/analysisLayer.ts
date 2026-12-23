import {
	Box3, BufferAttribute, BufferGeometry, Color, DoubleSide, EdgesGeometry, Group, LineSegments, Mesh, Points, PointsMaterial, ShaderMaterial, Vector3,
	type Material, type Plane,
} from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { bodyOutlineMaterial } from './bodyOutline';
import type { CurvedMesh, Point3 } from './modelProtocol';
import { VIEWPORT_STYLES } from './styles';
import { seamClasses, type CurvatureMeasure, type SeamClass } from './surfaceAnalysis';

const style = VIEWPORT_STYLES.analysis;

export type AnalysisPaint =
	| { kind: 'zebra'; stripes: number; direction: 'vertical' | 'horizontal' }
	/** `range` is the value that gets the full color. */
	| { kind: 'curvature'; measure: CurvatureMeasure; range: number };

export interface SeamLine {
	/** Segments, six numbers each. */
	positions: number[];
	grade: SeamClass;
	/** Where the focused seam is at its worst; the others have none. */
	focus?: Point3;
}

export interface AnalysisView {
	paint?: AnalysisPaint;
	bodies: readonly { id: number; mesh: CurvedMesh }[];
	seams: readonly SeamLine[];
}

const vertexShader = /* glsl */ `
#include <common>
#include <clipping_planes_pars_vertex>
attribute vec2 curvature;
varying vec3 vShownNormal;
varying vec3 vToEye;
varying vec2 vCurvature;
void main() {
	vShownNormal = normalMatrix * normal;
	vCurvature = curvature;
	vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
	vToEye = -mvPosition.xyz;
	gl_Position = projectionMatrix * mvPosition;
	#include <clipping_planes_vertex>
}`;

const fragmentHead = /* glsl */ `
#include <common>
#include <clipping_planes_pars_fragment>
varying vec3 vShownNormal;
varying vec3 vToEye;
varying vec2 vCurvature;
vec3 shownNormal() {
	vec3 n = normalize(vShownNormal);
	return gl_FrontFacing ? n : -n;
}
vec3 toEye() {
	return isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vToEye);
}`;

/*
 * The model stands between walls with even stripes, and each place shows the stripe that the eye
 * sees reflected there. What it sees depends on the normal alone: the stripes break where faces
 * meet at an angle, bend where only the curvature jumps, and run on smoothly where it does not.
 */
const zebraShader = /* glsl */ `${fragmentHead}
uniform float uStripes;
uniform bool uHorizontal;
void main() {
	#include <clipping_planes_fragment>
	vec3 n = shownNormal();
	vec3 eye = toEye();
	vec3 side = uHorizontal ? normalize(cross(eye, vec3(1.0, 0.0, 0.0))) : normalize(cross(vec3(0.0, 1.0, 0.0), eye));
	// How far to the side the reflection looks. Across a ball it goes there and back on either half.
	float turn = 2.0 * dot(n, eye) * dot(n, side) * uStripes * 0.25;
	float toStripe = abs(fract(turn + 0.5) - 0.5);
	float blur = max(fwidth(turn), 1e-5) * 0.75;
	float light = smoothstep(0.25 - blur, 0.25 + blur, toStripe);
	// Stripes thinner than a pixel turn gray.
	light = mix(light, 0.5, clamp(blur * 2.0 - 0.5, 0.0, 1.0));
	gl_FragColor = vec4(vec3(mix(0.06, 0.96, light)) * mix(0.8, 1.0, clamp(dot(n, eye), 0.0, 1.0)), 1.0);
}`;

const curvatureShader = /* glsl */ `${fragmentHead}
uniform int uMeasure;
uniform float uRange;
uniform vec3 uColors[5];
void main() {
	#include <clipping_planes_fragment>
	float value = uMeasure == 0 ? vCurvature.x * vCurvature.y
		: uMeasure == 1 ? 0.5 * (vCurvature.x + vCurvature.y)
		: uMeasure == 2 ? vCurvature.x : vCurvature.y;
	float place = uRange > 0.0 ? clamp(value / uRange, -1.0, 1.0) * 2.0 + 2.0 : 2.0;
	vec3 color = place < 1.0 ? mix(uColors[0], uColors[1], place)
		: place < 2.0 ? mix(uColors[1], uColors[2], place - 1.0)
		: place < 3.0 ? mix(uColors[2], uColors[3], place - 2.0)
		: mix(uColors[3], uColors[4], place - 3.0);
	gl_FragColor = vec4(color * mix(0.7, 1.0, clamp(dot(shownNormal(), toEye()), 0.0, 1.0)), 1.0);
}`;

/** The colors go to the screen as they are, so that they match the legend in the panel. */
const screenColor = (color: string) => new Color(color).convertLinearToSRGB();
const measures: readonly CurvatureMeasure[] = ['gaussian', 'mean', 'maximum', 'minimum'];

/** What Surface Analysis draws: bodies with stripes or colors on them, and the seams between faces. */
export function createAnalysisLayer(edgeMaterial: Material) {
	const root = new Group();
	root.name = 'surface-analysis';
	const common = {
		vertexShader, side: DoubleSide, clipping: true, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
	};
	const zebra = new ShaderMaterial({ ...common, fragmentShader: zebraShader, uniforms: { uStripes: { value: 12 }, uHorizontal: { value: false } } });
	const curvature = new ShaderMaterial({ ...common, fragmentShader: curvatureShader, uniforms: {
		uMeasure: { value: 0 }, uRange: { value: 0 }, uColors: { value: style.curvatureColors.map(screenColor) },
	} });
	const lines = Object.fromEntries(seamClasses.map(grade => {
		const usual = bodyOutlineMaterial(style.seamWidth);
		const focused = bodyOutlineMaterial(style.focusedSeamWidth);
		// The chosen seam shows through the bodies in front of it.
		focused.depthTest = false;
		for (const material of [usual, focused]) material.color.set(style.seamColors[grade]);
		return [grade, { usual, focused }];
	})) as Record<SeamClass, Record<'usual' | 'focused', ReturnType<typeof bodyOutlineMaterial>>>;
	const spotMaterial = new PointsMaterial({ color: style.spotColor, size: style.spotSize, sizeAttenuation: false, depthTest: false, transparent: true, toneMapped: false });
	const painted = new Map<number, { mesh: CurvedMesh; surface: Mesh; edges: LineSegments }>();
	const seams = new Group();
	root.add(seams);
	let focus: Box3 | undefined;

	function release(id: number): void {
		const body = painted.get(id);
		if (!body) return;
		root.remove(body.surface, body.edges);
		body.surface.geometry.dispose();
		body.edges.geometry.dispose();
		painted.delete(id);
	}

	function paintBody(id: number, mesh: CurvedMesh, material: ShaderMaterial): void {
		const current = painted.get(id);
		if (current?.mesh === mesh) {
			current.surface.material = material;
			return;
		}
		release(id);
		const geometry = new BufferGeometry();
		geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
		geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
		geometry.setAttribute('curvature', new BufferAttribute(mesh.curvatures, 2));
		geometry.setIndex(new BufferAttribute(mesh.indices, 1));
		const surface = new Mesh(geometry, material);
		const edges = new LineSegments(new EdgesGeometry(geometry, VIEWPORT_STYLES.body.edges.thresholdAngle), edgeMaterial);
		edges.renderOrder = VIEWPORT_STYLES.renderOrder.bodyEdges;
		root.add(surface, edges);
		painted.set(id, { mesh, surface, edges });
	}

	function setSeams(next: readonly SeamLine[]): void {
		for (const child of seams.children) (child as LineSegments2 | Points).geometry.dispose();
		seams.clear();
		focus = undefined;
		const add = (positions: number[], grade: SeamClass, focused: boolean) => {
			if (!positions.length) return;
			const geometry = new LineSegmentsGeometry();
			geometry.setPositions(positions);
			const line = new LineSegments2(geometry, lines[grade][focused ? 'focused' : 'usual']);
			line.renderOrder = focused ? VIEWPORT_STYLES.renderOrder.selectedEdges : VIEWPORT_STYLES.renderOrder.openEdges + 1;
			seams.add(line);
		};
		// All the seams of a class are one object: a body can have thousands.
		for (const grade of seamClasses) add(next.filter(seam => seam.grade === grade && !seam.focus).flatMap(seam => seam.positions), grade, false);
		for (const { positions, grade, focus: spot } of next) {
			if (!spot) continue;
			add(positions, grade, true);
			const geometry = new BufferGeometry().setFromPoints([new Vector3(...spot)]);
			const point = new Points(geometry, spotMaterial);
			point.renderOrder = VIEWPORT_STYLES.renderOrder.hoverEdges;
			seams.add(point);
			focus = new Box3().setFromArray(positions);
		}
	}

	return {
		root,
		set(view: AnalysisView | undefined): void {
			const { paint, bodies = [] } = view ?? {};
			for (const id of [...painted.keys()]) if (!paint || !bodies.some(body => body.id === id)) release(id);
			if (paint) {
				if (paint.kind === 'zebra') {
					zebra.uniforms.uStripes.value = paint.stripes;
					zebra.uniforms.uHorizontal.value = paint.direction === 'horizontal';
				} else {
					curvature.uniforms.uMeasure.value = measures.indexOf(paint.measure);
					curvature.uniforms.uRange.value = paint.range;
				}
				for (const { id, mesh } of bodies) paintBody(id, mesh, paint.kind === 'zebra' ? zebra : curvature);
			}
			setSeams(view?.seams ?? []);
		},
		/** The bodies drawn here in place of the usual ones. */
		painted: (): Iterable<number> => painted.keys(),
		show(id: number, visible: boolean): void {
			const body = painted.get(id);
			if (body) body.surface.visible = body.edges.visible = visible;
		},
		setClippingPlanes(planes: Plane[] | null): void {
			for (const material of [zebra, curvature, spotMaterial, ...seamClasses.flatMap(grade => Object.values(lines[grade]))]) material.clippingPlanes = planes;
		},
		/** Bounds of the focused seam. */
		focusBounds: (): Box3 | undefined => focus?.clone(),
	};
}
