import { bodyGeometry, useStepColors } from './bodyGeometry';
import {
	Box3, BufferGeometry, CanvasTexture, Color, EdgesGeometry, Float32BufferAttribute, Group, type Intersection, LineBasicMaterial, LineSegments,
	type Material, Matrix4, Mesh, MeshPhysicalMaterial, PerspectiveCamera, type Plane, Points, PointsMaterial, type Ray, Raycaster, type Scene, Sphere, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { sectionClipPlane, sectionViewClipPlane, type ResolvedSection } from './section';
import type { SectionRenderBody } from './sectionRenderer';
import { poseMatrix, transformFrame, type Frame, type JointSnap, type Occurrence, type Pose, type Vec3 } from './assembly';
import { dragTiming } from './dragTiming';
import type { DragView } from './assemblyDrag';
import { bodyOutlineMaterial, setBodyOutline } from './bodyOutline';
import { addOpenEdges, SheetMaterials } from './sheetDisplay';
import { createAssemblyMeasureLayer, type AssemblyMeasureState, type AssemblyMeasureTarget, type PlacedMesh } from './assemblyMeasureLayer';
import type { ViewportCamera } from './camera';
import { createFrameMarkers, type FrameMarker } from './frameMarkers';
import { planeFromNormal } from './construction';
import type { PlacedSectionPlane } from './sectionController';
import { faceSnaps, partSnaps, planarFace } from './jointSnaps';
import { createSnapPoints } from './snapPoints';
import type { BodyMaterial } from './materials';
import type { TriplanarTextureManager, TriplanarUniforms } from './textures';
import type { DatumAxis, DisplayBody, FaceAxis, Point3 } from './modelProtocol';
import { createOverlapLayer, type Overlap } from './overlapLayer';
import type { PartBuild } from './partBuildService';
import { resolveColor, VIEWPORT_STYLES } from './styles';
import { attachThreadNormals } from './threadNormals';
import { createTransformGizmo, type TransformGizmoState } from './transformGizmo';
import type { ViewportOverlay } from './viewport';

export function sectionFacePlane(axis: FaceAxis, center: Point3, matrix: Matrix4): PlacedSectionPlane {
	const origin = new Vector3(...center).applyMatrix4(matrix);
	const normal = new Vector3(...axis.direction).transformDirection(matrix);
	return {
		plane: { kind: 'face', face: axis.key },
		base: planeFromNormal(origin.toArray(), normal.toArray()),
		label: 'Planar face',
	};
}

export interface AssemblyViewContext {
	fitImmediately(bounds: Box3): void;
	pickOriginPlaneAt(x: number, y: number): DatumAxis | undefined;
	hoverOriginPlane(axis: DatumAxis | undefined): void;
	host: HTMLElement;
	canvas: HTMLCanvasElement;
	gizmoScene: Scene;
	controls: OrbitControls;
	getCamera(): ViewportCamera;
	render(): void;
	pointerNdc(x: number, y: number): Vector2 | undefined;
	theme(): Theme;
	/** Shares the model viewport's textures, for textured materials. */
	textures: TriplanarTextureManager;
}

export type AssemblyPickMode = 'replace' | 'add' | 'toggle';

export interface AssemblyViewCallbacks {
	pick(occurrence: number | undefined, mode: AssemblyPickMode): void;
	/** Double-click on a component. */
	open?(occurrence: number): void;
	transform(next: { translation: [number, number, number]; rotation: [number, number, number] }, commit: boolean): void;
	/** A click on a joint snap while snapping. */
	snap?(pick: SnapPick): void;
	canDragComponent?(occurrence: number, alt: boolean): boolean;
	/** A press on a component: whether dragging it moves it, along its joint or freely. */
	dragStart?(input: { occurrence: number; grab: Vec3; alt: boolean; viewDirection: Vec3 }): boolean;
	/** The pointer moved, for the `last` time before the drag ends. Whether the component is still on its way there. */
	dragMove?(ray: Ray, view: DragView, last: boolean): boolean;
	/** The drag ended: `commit` is false when the pointer did not move, or the drag was cancelled. */
	dragEnd?(commit: boolean): void;
	/** A click on what Measure measures. */
	measurePick?(target: AssemblyMeasureTarget): void;
}

/** A joint snap under the pointer. */
export interface SnapPick {
	occurrence: number;
	snap: Exclude<JointSnap, { kind: 'fixed' }>;
	/** What the snap is, for the status line: a construction item's name, or Origin. */
	label?: string;
	/** In the part's coordinates. */
	frame: Frame;
	/** In assembly coordinates. */
	world: Frame;
	/** The face it was found on, for a snap on a body. */
	face?: { body: number; face: number };
}

export type { FrameMarker, MarkerTone } from './frameMarkers';

export interface AssemblyPartView {
	build: PartBuild;
	materials?: Readonly<Record<number, BodyMaterial>>;
}

export interface AssemblyViewState {
	parts: ReadonlyMap<number, AssemblyPartView | undefined>;
	occurrences: readonly Occurrence[];
	selected: ReadonlySet<number>;
	/** When set, only these components show. */
	isolated?: ReadonlySet<number>;
	/** Poses that differ from the saved ones while a component is dragged. */
	poses?: ReadonlyMap<number, Pose>;
	/**
	 * In an exploded view, for each moved component: where it is assembled, then where each step that
	 * moved it left it. Its trail runs through them to where it shows.
	 */
	trails?: ReadonlyMap<number, readonly Pose[]>;
}

interface BodyGeometry {
	id: number;
	surface: BufferGeometry;
	edges: BufferGeometry;
	/** Set for a surface body. */
	sheet?: Pick<DisplayBody, 'mesh' | 'openEdges'>;
	/** Threads drawn as relief, in the part's coordinates. */
	threads?: DisplayBody['threads'];
	/** The body's own materials if it has threads: their shader holds where the threads are. */
	threadMaterials: Map<string, MeshPhysicalMaterial>;
}

interface PartGeometry {
	bodies: BodyGeometry[];
	bounds: Box3;
	used: boolean;
}

interface OccurrenceObject {
	group: Group;
	part: number;
	geometry: PartGeometry;
	surfaces: Mesh<BufferGeometry, MeshPhysicalMaterial>[];
	edges: LineSegments<BufferGeometry, LineBasicMaterial>[];
}

type Highlight = 'none' | 'muted' | 'grounded' | 'selected';

// Tint the lit surface after tone mapping so textures, STEP colours and shadows stay visible.
function attachHighlightTint(material: MeshPhysicalMaterial, tint: { color: Color; amount: number }): void {
	const compile = material.onBeforeCompile;
	const key = material.customProgramCacheKey();
	material.customProgramCacheKey = () => `${key}|mircad-assembly-highlight`;
	material.onBeforeCompile = (shader, renderer) => {
		compile.call(material, shader, renderer);
		shader.uniforms.uHighlightColor = { value: tint.color };
		shader.uniforms.uHighlightAmount = { value: tint.amount };
		shader.fragmentShader = shader.fragmentShader
			.replace('#include <common>', '#include <common>\nuniform vec3 uHighlightColor;\nuniform float uHighlightAmount;')
			.replace('#include <colorspace_fragment>', `gl_FragColor.rgb = mix(gl_FragColor.rgb, uHighlightColor, uHighlightAmount);
#include <colorspace_fragment>`);
	};
}

function applySpec(target: MeshPhysicalMaterial, spec: BodyMaterial): void {
	const transparent = spec.opacity < 1;
	if (target.transparent !== transparent) target.needsUpdate = true;
	target.color.set(spec.color);
	target.opacity = spec.opacity;
	target.transparent = transparent;
	target.depthWrite = !transparent;
	target.metalness = spec.metalness;
	target.roughness = spec.roughness;
	target.specularIntensity = spec.specularIntensity ?? VIEWPORT_STYLES.solidMaterial.specularIntensity;
	target.ior = spec.ior ?? VIEWPORT_STYLES.solidMaterial.ior;
}

const trailStyle = {
	color: { light: '#3d6a99', dark: '#8fb6dc' },
	/** On screen, in CSS pixels. */
	linewidth: 0.75,
	dash: 6,
	gap: 4,
	dot: 6,
	opacity: 0.9,
	/** Where parts are in front of the trail. */
	hiddenOpacity: 0.22,
};

/** A round dot with a soft edge, white so a material's colour tints it. */
function dotTexture(): CanvasTexture | null {
	if (typeof document === 'undefined') return null;
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 32;
	const context = canvas.getContext('2d');
	if (!context) return null;
	context.fillStyle = '#ffffff';
	context.beginPath();
	context.arc(16, 16, 13, 0, Math.PI * 2);
	context.fill();
	return new CanvasTexture(canvas);
}

/**
 * Draws the assembly in the model viewport: each component shares its part's geometry and sits
 * at its pose. Clicking picks whole components; a transform gizmo moves the selected ones.
 */
export function createAssemblyView(context: AssemblyViewContext, callbacks: AssemblyViewCallbacks) {
	const root = new Group();
	root.name = 'assembly';
	const geometries = new Map<PartBuild, PartGeometry>();
	const objects = new Map<number, OccurrenceObject>();
	let state: AssemblyViewState = { parts: new Map(), occurrences: [], selected: new Set() };
	let hovered: number | undefined;
	let theme = context.theme();

	const baseMaterial = new MeshPhysicalMaterial({ ...VIEWPORT_STYLES.solidMaterial });
	const edgeMaterials: Record<Highlight, LineBasicMaterial> = {
		none: new LineBasicMaterial({ transparent: true, opacity: VIEWPORT_STYLES.body.edges.opacity, toneMapped: false }),
		muted: new LineBasicMaterial({ transparent: true, opacity: 0.75, toneMapped: false }),
		grounded: new LineBasicMaterial({ transparent: true, opacity: 0.75, toneMapped: false }),
		selected: new LineBasicMaterial({ transparent: true, opacity: 1, toneMapped: false }),
	};
	const sheetMaterials = new SheetMaterials(theme);
	const selectedOutline = bodyOutlineMaterial(VIEWPORT_STYLES.body.highlight.outlineWidth);
	const defaultMaterials: Record<Highlight, MeshPhysicalMaterial> = {
		none: baseMaterial, muted: baseMaterial.clone(), grounded: baseMaterial.clone(), selected: baseMaterial.clone(),
	};
	const blue = new Color();
	const tints = {
		grounded: { color: new Color(), amount: 0.16 },
		muted: { color: blue, amount: 0.16 },
		selected: { color: blue, amount: 0.5 },
	};
	for (const kind of ['grounded', 'muted', 'selected'] as const) {
		defaultMaterials[kind].color = baseMaterial.color;
		attachHighlightTint(defaultMaterials[kind], tints[kind]);
	}
	/** Materials for custom appearances, by their spec and highlight. */
	const customMaterials = new Map<string, MeshPhysicalMaterial>();
	/** The textured ones' shader uniforms, set again when their textures load. */
	const texturedMaterials = new Map<MeshPhysicalMaterial, { uniforms: TriplanarUniforms; spec: BodyMaterial }>();
	context.textures.onTextureLoaded(() => {
		if (!texturedMaterials.size) return;
		for (const { uniforms, spec } of texturedMaterials.values()) context.textures.applyUniforms(uniforms, spec);
		context.render();
	});
	// Trails: dashes of a fixed size on screen, brighter where they show and faint where parts hide them.
	const trailLine = (opacity: number, depthTest: boolean) => new LineMaterial({
		linewidth: trailStyle.linewidth, dashed: true, dashSize: trailStyle.dash, gapSize: trailStyle.gap,
		transparent: true, opacity, depthTest, depthWrite: false, toneMapped: false,
	});
	const trailMaterials = { shown: trailLine(trailStyle.opacity, true), hidden: trailLine(trailStyle.hiddenOpacity, false) };
	const trailStart = new PointsMaterial({
		map: dotTexture(), size: trailStyle.dot, sizeAttenuation: false, transparent: true, alphaTest: 0.05,
		depthWrite: false, toneMapped: false,
	});

	function releaseMaterials(materials: Map<string, MeshPhysicalMaterial>): void {
		for (const material of materials.values()) {
			texturedMaterials.delete(material);
			material.dispose();
		}
		materials.clear();
	}

	function syncThemeColors(): void {
		sheetMaterials.setTheme(theme);
		baseMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
		edgeMaterials.none.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
		blue.set(resolveColor(VIEWPORT_STYLES.body.highlight.color, theme));
		tints.grounded.color.set(theme.ui['cad-green']);
		edgeMaterials.muted.color.copy(edgeMaterials.none.color).lerp(blue, 0.4);
		edgeMaterials.grounded.color.copy(edgeMaterials.none.color).lerp(tints.grounded.color, 0.22);
		edgeMaterials.selected.color.copy(blue);
		selectedOutline.color.set(resolveColor(VIEWPORT_STYLES.body.highlight.outlineColor, theme));
		const trailColor = resolveColor(trailStyle.color, theme);
		for (const material of [trailMaterials.shown, trailMaterials.hidden, trailStart]) material.color.set(trailColor);
		releaseMaterials(customMaterials);
		for (const { bodies } of geometries.values()) for (const body of bodies) releaseMaterials(body.threadMaterials);
	}
	syncThemeColors();

	function surfaceMaterial(body: BodyGeometry, spec: BodyMaterial | undefined, highlight: Highlight): MeshPhysicalMaterial {
		const threads = body.threads?.length ? body.threads : undefined;
		if (!spec && !threads) return defaultMaterials[highlight];
		const materials = threads ? body.threadMaterials : customMaterials;
		const painted = useStepColors(body.surface, spec);
		const key = `${highlight}:${painted}:${JSON.stringify(spec)}`;
		let material = materials.get(key);
		if (!material) {
			if (spec?.texture) {
				// Textures sit on the part, in its own coordinates, so they move with the component.
				const textured = context.textures.createMaterial();
				material = textured.material;
				material.color.copy(baseMaterial.color);
				context.textures.applyUniforms(textured.uniforms, spec);
				texturedMaterials.set(material, { uniforms: textured.uniforms, spec });
			} else {
				material = baseMaterial.clone();
			}
			if (spec) applySpec(material, spec);
			if (painted) {
				material.vertexColors = true;
				material.color.set(0xffffff);
			}
			if (highlight !== 'none') attachHighlightTint(material, tints[highlight]);
			if (threads) {
				const box = body.surface.boundingBox;
				attachThreadNormals(material)(threads, Math.max((box ? box.min.distanceTo(box.max) : 1) * 0.001, 0.001));
			}
			materials.set(key, material);
		}
		return material;
	}

	function partGeometry(build: PartBuild): PartGeometry {
		let entry = geometries.get(build);
		if (entry) return entry;
		const bounds = new Box3();
		const bodies = build.bodies.flatMap(({ id, kind, openEdges, mesh, threads, stepPaint }): BodyGeometry[] => {
			if (!mesh) return [];
			const surface = bodyGeometry(mesh, stepPaint);
			surface.computeBoundingBox();
			surface.computeBoundingSphere();
			if (surface.boundingBox) bounds.union(surface.boundingBox);
			return [{
				id, surface, edges: new EdgesGeometry(surface, VIEWPORT_STYLES.body.edges.thresholdAngle),
				sheet: kind === 'surface' ? { mesh, openEdges } : undefined, threads, threadMaterials: new Map(),
			}];
		});
		entry = { bodies, bounds, used: true };
		geometries.set(build, entry);
		return entry;
	}

	function highlightOf(id: number): Highlight {
		if (state.selected.has(id)) return 'selected';
		if (hovered !== id) return 'none';
		if (snapping) return 'selected';
		if (state.occurrences.find(entry => entry.id === id)?.grounded) return 'grounded';
		return callbacks.canDragComponent?.(id, altHeld) === false ? 'muted' : 'selected';
	}

	function paint(id: number): void {
		const object = objects.get(id);
		if (!object) return;
		const highlight = highlightOf(id);
		const materials = state.parts.get(object.part)?.materials;
		object.surfaces.forEach((surface, index) => {
			const body = object.geometry.bodies[index];
			const base = surfaceMaterial(body, materials?.[body.id], highlight);
			surface.material = body.sheet ? sheetMaterials.of(base) : base;
		});
		for (const edges of object.edges) {
			edges.material = edgeMaterials[highlight];
			edges.renderOrder = highlight === 'none' ? VIEWPORT_STYLES.renderOrder.bodyEdges : VIEWPORT_STYLES.renderOrder.bodyEdges + 1;
			setBodyOutline(edges, highlight === 'selected' ? selectedOutline : undefined);
		}
	}

	function removeObject(id: number): void {
		const object = objects.get(id);
		if (!object) return;
		root.remove(object.group);
		objects.delete(id);
	}

	function update(next: AssemblyViewState, initialFit = false): void {
		state = next;
		for (const entry of geometries.values()) entry.used = false;
		const present = new Set<number>();
		for (const occurrence of next.occurrences) {
			const part = next.parts.get(occurrence.part);
			if (!part) {
				removeObject(occurrence.id);
				continue;
			}
			const geometry = partGeometry(part.build);
			geometry.used = true;
			present.add(occurrence.id);
			let object = objects.get(occurrence.id);
			if (object && (object.geometry !== geometry || object.part !== occurrence.part)) {
				removeObject(occurrence.id);
				object = undefined;
			}
			if (!object) {
				const group = new Group();
				group.matrixAutoUpdate = false;
				group.userData.occurrence = occurrence.id;
				const surfaces = geometry.bodies.map(body => {
					const surface = new Mesh(body.surface, baseMaterial);
					surface.userData.occurrence = occurrence.id;
					surface.userData.body = body.id;
					return surface;
				});
				const edges = geometry.bodies.map(body => {
					const lines = new LineSegments(body.edges, edgeMaterials.none);
					if (body.sheet) addOpenEdges(lines, body.sheet, sheetMaterials);
					return lines;
				});
				if (surfaces.length) group.add(...surfaces, ...edges);
				root.add(group);
				object = { group, part: occurrence.part, geometry, surfaces, edges };
				objects.set(occurrence.id, object);
			}
			poseMatrix(next.poses?.get(occurrence.id) ?? occurrence.pose, object.group.matrix);
			object.group.matrixWorldNeedsUpdate = true;
			object.group.visible = !occurrence.hidden && (!next.isolated || next.isolated.has(occurrence.id));
			paint(occurrence.id);
		}
		for (const id of [...objects.keys()]) if (!present.has(id)) removeObject(id);
		for (const [build, entry] of geometries) {
			if (entry.used) continue;
			for (const body of entry.bodies) {
				body.surface.dispose();
				body.edges.dispose();
				releaseMaterials(body.threadMaterials);
			}
			geometries.delete(build);
		}
		if (hovered !== undefined && !objects.get(hovered)?.group.visible) hovered = undefined;
		root.updateMatrixWorld(true);
		syncTrails();
		measure.sync();
		if (initialFit) context.fitImmediately(bounds());
		context.render();
	}

	// Trails: dashed paths from where exploded components are assembled, through each step that moved
	// them, to where they show, with a dot where they started.
	const trailHidden = new LineSegments2(new LineSegmentsGeometry(), trailMaterials.hidden);
	const trailShown = new LineSegments2(trailHidden.geometry, trailMaterials.shown);
	const trailStarts = new Points(new BufferGeometry(), trailStart);
	const trails = new Group();
	trails.name = 'explode-trails';
	trailHidden.renderOrder = 9;
	trailShown.renderOrder = 10;
	trailStarts.renderOrder = 11;
	for (const object of [trailHidden, trailShown, trailStarts]) object.frustumCulled = false;
	trails.add(trailHidden, trailShown, trailStarts);
	root.add(trails);
	const trailSphere = new Sphere();
	// Keep the dashes the same size on screen however near the trails are: scale world lengths to
	// pixels. The faint pass draws first, so it sets the scale for both.
	const setResolution = trailHidden.onBeforeRender.bind(trailHidden);
	trailHidden.onBeforeRender = renderer => {
		setResolution(renderer);
		const camera = context.getCamera();
		const height = trailMaterials.hidden.resolution.y || 1;
		let worldPerPixel: number;
		if ((camera as PerspectiveCamera).isPerspectiveCamera) {
			const perspective = camera as PerspectiveCamera;
			const depth = Math.max(1e-6, -trailSphere.center.clone().applyMatrix4(perspective.matrixWorldInverse).z);
			worldPerPixel = (2 * depth * Math.tan((perspective.fov * Math.PI) / 360)) / perspective.zoom / height;
		} else {
			const ortho = camera as ViewportCamera & { top: number; bottom: number; zoom: number };
			worldPerPixel = (ortho.top - ortho.bottom) / ortho.zoom / height;
		}
		trailMaterials.shown.dashScale = trailMaterials.hidden.dashScale = 1 / worldPerPixel;
	};

	function syncTrails(): void {
		const segments: number[] = [];
		const starts: number[] = [];
		for (const [id, path] of state.trails ?? []) {
			const object = objects.get(id);
			if (!object?.group.visible || object.geometry.bounds.isEmpty() || !path.length) continue;
			const centre = object.geometry.bounds.getCenter(new Vector3());
			const points = [...path.map(pose => centre.clone().applyMatrix4(poseMatrix(pose))), centre.clone().applyMatrix4(object.group.matrix)];
			let last = points[0];
			for (const point of points.slice(1)) {
				if (point.distanceToSquared(last) < 1e-8) continue;
				segments.push(...last.toArray(), ...point.toArray());
				last = point;
			}
			if (last !== points[0]) starts.push(...points[0].toArray());
		}
		trails.visible = segments.length > 0;
		if (!trails.visible) return;
		// A new geometry each time: WebGL keeps the first instance count it saw for a geometry.
		trailHidden.geometry.dispose();
		trailHidden.geometry = trailShown.geometry = new LineSegmentsGeometry().setPositions(segments);
		trailHidden.computeLineDistances();
		trailShown.computeLineDistances();
		trailStarts.geometry.dispose();
		trailStarts.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(starts, 3));
		trailSphere.setFromPoints(Array.from({ length: segments.length / 3 }, (_, index) => new Vector3().fromArray(segments, index * 3)));
	}

	/** Where a shown component stands as it shows, exploded or not. */
	function occurrenceMatrix(id: number): Matrix4 | undefined {
		const object = objects.get(id);
		if (!object?.group.visible) return;
		object.group.updateMatrixWorld(true);
		return object.group.matrixWorld.clone();
	}

	function occurrenceBounds(id: number): Box3 {
		const object = objects.get(id);
		if (!object || object.geometry.bounds.isEmpty()) return new Box3();
		object.group.updateMatrixWorld(true);
		return object.geometry.bounds.clone().applyMatrix4(object.group.matrixWorld);
	}

	/** Bounds of components were they at these poses. */
	function boundsAt(poses: ReadonlyMap<number, Pose>, ids: Iterable<number>): Box3 {
		const result = new Box3();
		for (const id of ids) {
			const object = objects.get(id);
			const pose = poses.get(id);
			if (!object || !pose || object.geometry.bounds.isEmpty()) continue;
			result.union(object.geometry.bounds.clone().applyMatrix4(poseMatrix(pose)));
		}
		return result;
	}

	function bounds(ids?: Iterable<number>): Box3 {
		const result = new Box3();
		for (const id of ids ?? objects.keys()) {
			const object = objects.get(id);
			if (object?.group.visible) result.union(occurrenceBounds(id));
		}
		return result;
	}

	const raycaster = new Raycaster();
	function hitAt(x: number, y: number, exclude?: ReadonlySet<number>): Intersection | undefined {
		const ndc = context.pointerNdc(x, y);
		if (!ndc) return;
		raycaster.setFromCamera(ndc, context.getCamera());
		const targets = [...objects].filter(([id, object]) => !exclude?.has(id) && object.group.visible).flatMap(([, object]) => object.surfaces);
		return raycaster.intersectObjects(targets, false).find(hit => kept(hit.point));
	}

	// Section Analysis.
	let section: ResolvedSection | undefined;
	let pickPlane: Plane | undefined;
	let clipPlanes: Plane[] | null = null;

	/** Whether a point is on the side of the section the view keeps. */
	function kept(point: Vector3): boolean {
		return !pickPlane || pickPlane.distanceToPoint(point) >= -1e-6;
	}

	/** Cut everything the view draws by the section's plane, and nothing once it is gone. */
	function syncClipping(): void {
		root.traverse(object => {
			const material = (object as Mesh).material as Material | Material[] | undefined;
			if (!material) return;
			for (const entry of Array.isArray(material) ? material : [material]) {
				if (entry.clippingPlanes !== clipPlanes) entry.clippingPlanes = clipPlanes;
			}
		});
	}

	type SectionPick = (plane: DatumAxis | PlacedSectionPlane) => void;
	let pickSection: SectionPick | undefined;

	function setSection(next: ResolvedSection | undefined, pick?: SectionPick): void {
		if (Boolean(pickSection) !== Boolean(pick)) {
			// Share Measure's face hit testing and highlight while selecting a section.
			measure.setState(pick ? { filter: 'face', targets: [], markers: [], massCenters: [] } : undefined);
			measureHovered = false;
			setHovered(undefined);
			context.hoverOriginPlane(undefined);
			syncCursor();
		}
		pickSection = pick;
		section = next;
		pickPlane = next && sectionClipPlane(next);
		clipPlanes = next ? [sectionViewClipPlane(next)] : null;
		syncClipping();
		context.render();
	}

	/** The cut, and every shown body to cap where it is cut. */
	function sectionCut(): { sections: readonly ResolvedSection[]; bodies: SectionRenderBody[] } | undefined {
		if (!section) return;
		const bodies: SectionRenderBody[] = [];
		let id = 0;
		for (const object of objects.values()) {
			if (!object.group.visible) continue;
			const materials = state.parts.get(object.part)?.materials;
			object.surfaces.forEach((surface, index) => {
				surface.updateMatrixWorld(true);
				bodies.push({ id: id++, mesh: surface, material: materials?.[object.geometry.bodies[index].id], surface: Boolean(object.geometry.bodies[index].sheet), boundingBox: surface.geometry.boundingBox ?? undefined });
			});
		}
		return { sections: [section], bodies };
	}

	/** Runs `take` with only some components showing, or a cut through them, and puts the view back. */
	function arranged<T>({ only, hide = [], section: cut }: { only?: readonly number[]; hide?: readonly number[]; section?: ResolvedSection }, take: () => T): T {
		if (!only && !hide.length && !cut) return take();
		const before = { state, section };
		update({
			...state,
			...(only ? { isolated: undefined, trails: undefined } : {}),
			occurrences: state.occurrences.map(entry => ({ ...entry, hidden: (only ? !only.includes(entry.id) : entry.hidden) || hide.includes(entry.id) })),
		});
		if (cut) setSection(cut, pickSection);
		try {
			return take();
		} finally {
			if (cut) setSection(before.section, pickSection);
			update(before.state);
		}
	}

	function pickAt(x: number, y: number): number | undefined {
		return hitAt(x, y)?.object.userData.occurrence as number | undefined;
	}

	/** Every shown body of every shown component, where it stands. */
	function* placedMeshes(): Iterable<PlacedMesh> {
		for (const [occurrence, object] of objects) {
			if (!object.group.visible) continue;
			const build = state.parts.get(object.part)?.build;
			for (const [index, body] of object.geometry.bodies.entries()) {
				const source = build?.bodies.find(entry => entry.id === body.id);
				if (source?.mesh) yield { occurrence, body: body.id, sheet: Boolean(body.sheet), mesh: source.mesh, arcCenters: source.arcCenters, matrix: object.group.matrixWorld, sphere: object.surfaces[index]?.geometry.boundingSphere ?? null };
			}
		}
	}

	const measure = createAssemblyMeasureLayer({
		host: context.host, canvas: context.canvas, getCamera: context.getCamera, pointerNdc: context.pointerNdc,
		hitAt: (x, y) => hitAt(x, y), meshes: placedMeshes, kept,
	});
	measure.setTheme(theme);
	root.add(measure.root);
	const measuring = () => measure.active();
	const measureRadius = (event: PointerEvent) => event.pointerType === 'touch' ? 17 : 9;

	function sectionTarget(x: number, y: number, preferFace: boolean) {
		const axis = preferFace ? undefined : context.pickOriginPlaneAt(x, y);
		if (axis) return axis;
		const target = measure.pickAt(x, y, 0)?.target;
		if (target?.kind !== 'face') return;
		const object = objects.get(target.occurrence);
		const build = object && state.parts.get(object.part)?.build;
		if (!build?.bodies.find(body => body.id === target.body)?.faceAxes[target.face]?.planar) return;
		return { target, build };
	}

	function pickSectionAt(x: number, y: number, preferFace: boolean): void {
		const hit = sectionTarget(x, y, preferFace);
		if (!hit || !pickSection) return;
		if (typeof hit === 'string') return pickSection(hit);
		const { occurrence, body, face } = hit.target;
		const matrix = occurrenceMatrix(occurrence);
		const local = planarFace(hit.build, body, face);
		if (!matrix || !local) return;
		pickSection(sectionFacePlane(local.axis, local.center, matrix));
	}

	// Joint snaps: the snap on the face under the pointer nearest to it on screen.
	/** While a tool picks snaps; it never offers ones on the excluded components. */
	let snapping: { exclude?: ReadonlySet<number> } | undefined;
	let snapHover: SnapPick | undefined;
	/** Every snap of the component under the pointer, shown while Alt is held. */
	let altHeld = false;
	const snapPoints = createSnapPoints(context.render);
	root.add(snapPoints.root);
	const projected = new Vector3();

	/** Origins and construction items of the shown components, where they stand. */
	function partOptions(): SnapPick[] {
		if (!snapping) return [];
		return [...objects].flatMap(([occurrence, object]) => {
			const build = state.parts.get(object.part)?.build;
			if (snapping?.exclude?.has(occurrence) || !object.group.visible || !build) return [];
			return partSnaps(build).map(entry => ({
				occurrence, snap: entry.snap, label: entry.label, frame: entry.frame, world: transformFrame(entry.frame, object.group.matrixWorld),
			}));
		});
	}

	const optionPixels = 14;

	function snapAt(x: number, y: number): SnapPick | undefined {
		const pointer = context.pointerNdc(x, y);
		if (!pointer) return;
		const camera = context.getCamera();
		const width = context.canvas.clientWidth, height = context.canvas.clientHeight;
		let option: SnapPick | undefined;
		let nearest = optionPixels;
		for (const candidate of partOptions()) {
			projected.set(...candidate.world.origin).project(camera);
			if (projected.z > 1) continue;
			const distance = Math.hypot((projected.x - pointer.x) * width / 2, (projected.y - pointer.y) * height / 2);
			if (distance < nearest) {
				nearest = distance;
				option = candidate;
			}
		}
		if (option) return option;
		const hit = hitAt(x, y, snapping?.exclude);
		if (!hit || hit.faceIndex === undefined || hit.faceIndex === null) return;
		const occurrence = hit.object.userData.occurrence as number;
		const body = hit.object.userData.body as number;
		const object = objects.get(occurrence);
		const build = object && state.parts.get(object.part)?.build;
		const mesh = build?.bodies.find(entry => entry.id === body)?.mesh;
		if (!object || !build || !mesh) return;
		const face = mesh.faces[hit.faceIndex];
		const candidates = faceSnaps(build, body, face);
		const size = new Vector2(width, height);
		let best: (typeof candidates)[number] | undefined;
		let distance = Infinity;
		for (const candidate of candidates) {
			projected.set(...candidate.frame.origin).applyMatrix4(object.group.matrixWorld).project(camera);
			const next = Math.hypot((projected.x - pointer.x) * size.x, (projected.y - pointer.y) * size.y);
			if (next < distance) {
				distance = next;
				best = candidate;
			}
		}
		if (!best) return;
		return {
			occurrence, snap: { kind: 'point', reference: best.reference }, frame: best.frame,
			world: transformFrame(best.frame, object.group.matrixWorld), face: { body, face },
		};
	}

	function syncSnapPoints(): void {
		const object = snapping && altHeld && snapHover ? objects.get(snapHover.occurrence) : undefined;
		const build = object && state.parts.get(object.part)?.build;
		snapPoints.set(object && build ? {
			build, bodies: object.geometry.bodies.map(body => body.id), face: snapHover?.face, matrix: object.group.matrixWorld,
		} : undefined);
	}

	function setSnapping(next: { exclude?: ReadonlySet<number> } | undefined): void {
		snapping = next;
		snapHover = undefined;
		context.canvas.title = '';
		if (!next) setHovered(undefined);
		syncMarkers();
	}

	function setAltHeld(held: boolean): void {
		if (altHeld === held) return;
		altHeld = held;
		if (pickSection) scheduleHover();
		if (snapping) syncSnapPoints();
		else if (hovered !== undefined) paint(hovered);
		else return;
		context.render();
	}

	// Joint frame markers, a fixed size on screen.
	const frameMarkers = createFrameMarkers({ getCamera: context.getCamera, canvas: context.canvas });
	frameMarkers.root.name = 'joint-markers';
	root.add(frameMarkers.root);
	let markers: FrameMarker[] = [];

	function syncMarkers(): void {
		syncSnapPoints();
		const options = partOptions().map(option => ({ frame: option.world, tone: 'option' as const }));
		frameMarkers.set([...options, ...markers, ...snapHover ? [{ frame: snapHover.world, tone: 'hover' as const }] : []]);
		context.render();
	}

	function setMarkers(next: FrameMarker[]): void {
		markers = next;
		syncMarkers();
	}

	const overlaps = createOverlapLayer();
	root.add(overlaps.root);

	function setOverlaps(next: readonly Overlap[]): void {
		overlaps.set(next);
		context.render();
	}

	// Moving components.
	const gizmo = createTransformGizmo(context.host, context.gizmoScene, context.getCamera, context.controls, {
		onChange: (next, commit) => callbacks.transform(next, commit),
		requestRender: context.render,
	});
	gizmo.setTheme(theme);
	let gizmoState: TransformGizmoState | undefined;

	function setGizmo(next: TransformGizmoState | undefined): void {
		gizmoState = next;
		gizmo.setState(next);
		syncCursor();
		context.render();
	}

	let active = false;
	let pointerStart: { id: number; x: number; y: number } | undefined;
	let hoverFrame = 0;
	let hoverPoint: { x: number; y: number } | undefined;

	let measureHovered = false;

	function syncCursor(): void {
		if (!active) return;
		context.canvas.style.cursor = gizmo.isDragging() || componentDrag?.moved ? 'grabbing' : gizmo.isActive() ? 'grab'
			: hovered !== undefined || measureHovered ? 'pointer' : '';
	}

	function setHovered(id: number | undefined): void {
		if (hovered === id) return;
		const previous = hovered;
		hovered = id;
		if (previous !== undefined) paint(previous);
		if (id !== undefined) paint(id);
		syncCursor();
		context.render();
	}

	function scheduleHover(): void {
		if (hoverFrame) return;
		hoverFrame = requestAnimationFrame(() => {
			hoverFrame = 0;
			if (!active || !hoverPoint || gizmo.isDragging() || componentDrag) return;
			if (pickSection) {
				const hit = sectionTarget(hoverPoint.x, hoverPoint.y, altHeld);
				measureHovered = Boolean(hit);
				syncCursor();
				context.hoverOriginPlane(typeof hit === 'string' ? hit : undefined);
				if (measure.setHover(typeof hit === 'string' ? undefined : hit)) context.render();
				return;
			}
			if (measuring()) {
				const hit = measure.pickAt(hoverPoint.x, hoverPoint.y, 9, true);
				measureHovered = Boolean(hit);
				syncCursor();
				if (measure.setHover(hit, hoverPoint)) context.render();
				return;
			}
			if (snapping) {
				snapHover = snapAt(hoverPoint.x, hoverPoint.y);
				context.canvas.title = snapHover?.label ?? '';
				setHovered(snapHover?.occurrence);
				syncMarkers();
				return;
			}
			const ndc = context.pointerNdc(hoverPoint.x, hoverPoint.y);
			const target = gizmoState && ndc ? gizmo.hitTarget(ndc) : undefined;
			const changed = gizmo.setHoveredTarget(target);
			setHovered(target ? undefined : pickAt(hoverPoint.x, hoverPoint.y));
			syncCursor();
			if (changed) context.render();
		});
	}

	context.host.addEventListener('pointerdown', event => {
		if (!active || !gizmoState || !event.isPrimary || event.button !== 0 || event.target !== context.canvas) return;
		const ndc = context.pointerNdc(event.clientX, event.clientY);
		if (!ndc || !gizmo.beginDrag(event, ndc)) return;
		event.stopPropagation();
		event.preventDefault();
		context.canvas.setPointerCapture(event.pointerId);
		pointerStart = undefined;
		setHovered(undefined);
		syncCursor();
	}, { capture: true });

	// Dragging a component along its joint, or freely in the screen plane.
	let componentDrag: { id: number; x: number; y: number; moved: boolean; mode: AssemblyPickMode; occurrence: number; next?: { x: number; y: number }; frame?: number } | undefined;
	const pickMode = (event: MouseEvent): AssemblyPickMode => event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'add' : 'replace';

	context.host.addEventListener('pointerdown', event => {
		if (!active || snapping || measuring() || componentDrag || !event.isPrimary || event.button !== 0 || event.target !== context.canvas) return;
		if (event.shiftKey || event.metaKey || event.ctrlKey || gizmo.isDragging() || !callbacks.dragStart) return;
		const hit = hitAt(event.clientX, event.clientY);
		if (!hit) return;
		const occurrence = hit.object.userData.occurrence as number;
		const camera = context.getCamera();
		const viewDirection = camera.getWorldDirection(new Vector3()).toArray() as Vec3;
		setAltHeld(event.altKey);
		if (!callbacks.dragStart({ occurrence, grab: hit.point.toArray() as Vec3, alt: event.altKey, viewDirection })) return;
		event.stopPropagation();
		event.preventDefault();
		context.canvas.setPointerCapture(event.pointerId);
		componentDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, mode: pickMode(event), occurrence };
		setHovered(occurrence);
		pointerStart = undefined;
		syncCursor();
	}, { capture: true });

	function moveComponent(event: PointerEvent): void {
		const drag = componentDrag!;
		if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 4) return;
		if (!drag.moved) dragTiming.begin();
		drag.moved = true;
		// Solving a mechanism can take longer than events are apart: move once a frame, to where the pointer is by then.
		drag.next = { x: event.clientX, y: event.clientY };
		scheduleFollow(drag);
		syncCursor();
	}

	function scheduleFollow(drag: NonNullable<typeof componentDrag>): void {
		drag.frame ??= requestAnimationFrame(() => {
			drag.frame = undefined;
			if (componentDrag === drag) followPointer(drag, false);
		});
	}

	/** Move the dragged component to the last place of the pointer it has not gone to yet. */
	function followPointer(drag: NonNullable<typeof componentDrag>, last: boolean): void {
		const { next } = drag;
		drag.next = undefined;
		const ndc = next && context.pointerNdc(next.x, next.y);
		if (!ndc) return;
		const camera = context.getCamera();
		raycaster.setFromCamera(ndc, camera);
		const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize().toArray() as Vec3;
		const up = new Vector3().setFromMatrixColumn(camera.matrixWorld, 1).normalize().toArray() as Vec3;
		const more = dragTiming.time('move', () => callbacks.dragMove?.(raycaster.ray, { right, up, pixels: [next.x - drag.x, next.y - drag.y] }, last));
		if (!more || last) return;
		drag.next = next;
		scheduleFollow(drag);
	}

	function endComponentDrag(event: PointerEvent, cancelled: boolean): boolean {
		const drag = componentDrag;
		if (!drag || drag.id !== event.pointerId) return false;
		if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
		if (!cancelled) followPointer(drag, true);
		dragTiming.end();
		componentDrag = undefined;
		if (drag.moved || cancelled) {
			hoverPoint = cancelled ? undefined : { x: event.clientX, y: event.clientY };
			if (hoverPoint) scheduleHover();
			else setHovered(undefined);
		}
		if (context.canvas.hasPointerCapture(event.pointerId)) context.canvas.releasePointerCapture(event.pointerId);
		callbacks.dragEnd?.(drag.moved && !cancelled);
		if (!drag.moved && !cancelled) callbacks.pick(drag.occurrence, drag.mode);
		syncCursor();
		return true;
	}

	context.canvas.addEventListener('pointerdown', event => {
		if (!active || !event.isPrimary) return;
		pointerStart = event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
	});

	const updateAlt = (event: KeyboardEvent) => {
		if (active && event.key === 'Alt') setAltHeld(event.altKey);
	};
	window.addEventListener('keydown', updateAlt);
	window.addEventListener('keyup', updateAlt);
	window.addEventListener('blur', () => setAltHeld(false));

	context.canvas.addEventListener('pointermove', event => {
		if (!active || !event.isPrimary) return;
		setAltHeld(event.altKey);
		if (componentDrag) {
			moveComponent(event);
			return;
		}
		if (gizmo.isDragging()) {
			const ndc = context.pointerNdc(event.clientX, event.clientY);
			if (ndc) gizmo.moveDrag(event, ndc);
			return;
		}
		if (event.pointerType === 'touch') return;
		if (event.buttons) {
			setHovered(undefined);
			return;
		}
		hoverPoint = { x: event.clientX, y: event.clientY };
		scheduleHover();
	});

	context.canvas.addEventListener('pointerleave', () => {
		if (!active || gizmo.isDragging() || componentDrag) return;
		hoverPoint = undefined;
		setHovered(undefined);
		measureHovered = false;
		if (pickSection) context.hoverOriginPlane(undefined);
		if (measure.setHover(undefined)) context.render();
		if (snapHover) {
			snapHover = undefined;
			syncMarkers();
		}
		if (gizmo.setHoveredTarget(undefined)) context.render();
	});

	const endDrag = (event: PointerEvent): boolean => {
		if (!gizmo.endDrag(event)) return false;
		if (context.canvas.hasPointerCapture(event.pointerId)) context.canvas.releasePointerCapture(event.pointerId);
		syncCursor();
		return true;
	};

	context.canvas.addEventListener('pointercancel', event => {
		if (!active) return;
		endComponentDrag(event, true);
		endDrag(event);
		pointerStart = undefined;
	});

	context.canvas.addEventListener('pointerup', event => {
		if (!active) return;
		if (endComponentDrag(event, false) || endDrag(event)) return;
		const start = pointerStart;
		pointerStart = undefined;
		if (!start || start.id !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
		if (snapping) {
			const pick = snapAt(event.clientX, event.clientY);
			if (pick) callbacks.snap?.(pick);
			return;
		}
		if (pickSection) return pickSectionAt(event.clientX, event.clientY, event.altKey);
		if (measuring()) {
			const pick = measure.pickAt(event.clientX, event.clientY, measureRadius(event));
			if (pick) callbacks.measurePick?.(pick.target);
			return;
		}
		const mode = pickMode(event);
		const id = pickAt(event.clientX, event.clientY);
		if (id !== undefined || mode === 'replace') callbacks.pick(id, mode);
	});

	context.canvas.addEventListener('dblclick', event => {
		if (!active || snapping || measuring()) return;
		const id = pickAt(event.clientX, event.clientY);
		if (id !== undefined) callbacks.open?.(id);
	});

	const overlay: ViewportOverlay = {
		get pickingOriginPlane() { return Boolean(pickSection); },
		root,
		bounds: () => bounds(),
		orbitPoint: (x, y) => hitAt(x, y)?.point,
		fitBounds: () => overlaps.focusBounds() ?? bounds(state.selected),
		beforeRender: () => {
			gizmo.sync();
			frameMarkers.scale();
			measure.beforeRender();
			// Materials swap with highlights and some are cached: cut whatever draws this frame, or nothing.
			syncClipping();
		},
		sections: sectionCut,
		setTheme: next => {
			theme = next;
			syncThemeColors();
			gizmo.setTheme(next);
			measure.setTheme(next);
			for (const id of objects.keys()) paint(id);
		},
	};

	return {
		overlay,
		update,
		setGizmo,
		setSnapping,
		setMarkers,
		setOverlaps,
		/** Measure picks in the view while set; undefined ends it. */
		setMeasure(next: AssemblyMeasureState | undefined): void {
			measure.setState(next);
			if (!next) measureHovered = false;
			syncCursor();
			context.render();
		},
		occurrenceBounds,
		occurrenceMatrix,
		/** Cut the view by a section plane; undefined shows it whole. */
		setSection,
		arranged,
		bounds,
		boundsAt,
		/** Whether the view handles pointer input: only while the assembly shows. */
		setActive(next: boolean): void {
			active = next;
			if (!next) {
				if (componentDrag) {
					callbacks.dragEnd?.(false);
					dragTiming.end();
				}
				componentDrag = undefined;
				pointerStart = undefined;
				hoverPoint = undefined;
				hovered = undefined;
				snapping = undefined;
				snapHover = undefined;
				measure.setState(undefined);
				measureHovered = false;
				markers = [];
				syncMarkers();
				setOverlaps([]);
				setGizmo(undefined);
				context.canvas.style.cursor = '';
			}
		},
		isDragging: () => gizmo.isDragging() || Boolean(componentDrag?.moved),
	};
}

export type AssemblyView = ReturnType<typeof createAssemblyView>;

