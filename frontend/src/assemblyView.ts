import {
	Box3, BufferAttribute, BufferGeometry, EdgesGeometry, Float32BufferAttribute, Group, type Intersection, LineBasicMaterial, LineDashedMaterial, LineSegments,
	Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, PerspectiveCamera, type Ray, Raycaster, type Scene, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { frameMatrix, poseMatrix, transformFrame, type Frame, type JointSnap, type Occurrence, type Pose, type Vec3 } from './assembly';
import type { DragView } from './assemblyDrag';
import type { ViewportCamera } from './camera';
import { faceSnaps, partSnaps } from './jointSnaps';
import type { BodyMaterial } from './materials';
import type { ModelMesh } from './modelProtocol';
import type { PartBuild } from './partBuildService';
import { resolveColor, VIEWPORT_STYLES } from './styles';
import { createTransformGizmo, type TransformGizmoState } from './transformGizmo';
import type { ViewportOverlay } from './viewport';

export interface AssemblyViewContext {
	host: HTMLElement;
	canvas: HTMLCanvasElement;
	gizmoScene: Scene;
	controls: OrbitControls;
	getCamera(): ViewportCamera;
	render(): void;
	pointerNdc(x: number, y: number): Vector2 | undefined;
	theme(): Theme;
}

export type AssemblyPickMode = 'replace' | 'add' | 'toggle';

export interface AssemblyViewCallbacks {
	pick(occurrence: number | undefined, mode: AssemblyPickMode): void;
	/** Double-click on a component. */
	open?(occurrence: number): void;
	transform(next: { translation: [number, number, number]; rotation: [number, number, number] }, commit: boolean): void;
	/** A click on a joint snap while snapping. */
	snap?(pick: SnapPick): void;
	/** A press on a component: whether dragging it moves it, along its joint or freely. */
	dragStart?(input: { occurrence: number; grab: Vec3; alt: boolean; viewDirection: Vec3 }): boolean;
	dragMove?(ray: Ray, view: DragView): void;
	/** The drag ended: `commit` is false when the pointer did not move, or the drag was cancelled. */
	dragEnd?(commit: boolean): void;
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
}

export type MarkerTone = 'hover' | 'picked' | 'joint' | 'option';

export interface FrameMarker {
	/** In assembly coordinates. */
	frame: Frame;
	tone: MarkerTone;
}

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
	/** In an exploded view: where moved components are assembled, for lines from there to where they show. */
	trails?: ReadonlyMap<number, Pose>;
}

interface BodyGeometry {
	id: number;
	surface: BufferGeometry;
	edges: BufferGeometry;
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

type Highlight = 'none' | 'hover' | 'selected';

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
		hover: new LineBasicMaterial({ transparent: true, opacity: 1, toneMapped: false }),
		selected: new LineBasicMaterial({ transparent: true, opacity: 1, toneMapped: false }),
	};
	const defaultMaterials: Record<Highlight, MeshPhysicalMaterial> = {
		none: baseMaterial, hover: baseMaterial.clone(), selected: baseMaterial.clone(),
	};
	/** Materials for custom appearances, by their spec and highlight. */
	const customMaterials = new Map<string, MeshPhysicalMaterial>();
	const trailMaterial = new LineDashedMaterial({ dashSize: 1.5, gapSize: 1, toneMapped: false });

	function syncThemeColors(): void {
		baseMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
		defaultMaterials.hover.color.set(resolveColor(VIEWPORT_STYLES.body.hover.surfaceColor, theme));
		defaultMaterials.selected.color.set(resolveColor(VIEWPORT_STYLES.body.selected.surfaceColor, theme));
		edgeMaterials.none.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
		edgeMaterials.hover.color.set(resolveColor(VIEWPORT_STYLES.body.hover.edgeColor, theme));
		edgeMaterials.selected.color.set(resolveColor(VIEWPORT_STYLES.body.selected.edgeColor, theme));
		trailMaterial.color.set(resolveColor({ light: '#4d6b8a', dark: '#9db3c8' }, theme));
		for (const material of customMaterials.values()) material.dispose();
		customMaterials.clear();
	}
	syncThemeColors();

	function surfaceMaterial(spec: BodyMaterial | undefined, highlight: Highlight): MeshPhysicalMaterial {
		if (!spec) return defaultMaterials[highlight];
		const key = `${highlight}:${JSON.stringify(spec)}`;
		let material = customMaterials.get(key);
		if (!material) {
			material = baseMaterial.clone();
			applySpec(material, spec);
			if (highlight !== 'none') {
				material.emissive.copy(defaultMaterials[highlight].color);
				material.emissiveIntensity = VIEWPORT_STYLES.body[highlight].materialEmissiveIntensity;
			}
			customMaterials.set(key, material);
		}
		return material;
	}

	function partGeometry(build: PartBuild): PartGeometry {
		let entry = geometries.get(build);
		if (entry) return entry;
		const bounds = new Box3();
		const bodies = build.bodies.flatMap(({ id, mesh }): BodyGeometry[] => {
			if (!mesh) return [];
			const surface = new BufferGeometry();
			surface.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			surface.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
			surface.setIndex(new BufferAttribute(mesh.indices, 1));
			surface.computeBoundingBox();
			surface.computeBoundingSphere();
			if (surface.boundingBox) bounds.union(surface.boundingBox);
			return [{ id, surface, edges: new EdgesGeometry(surface, VIEWPORT_STYLES.body.edges.thresholdAngle) }];
		});
		entry = { bodies, bounds, used: true };
		geometries.set(build, entry);
		return entry;
	}

	function highlightOf(id: number): Highlight {
		return state.selected.has(id) ? 'selected' : hovered === id ? 'hover' : 'none';
	}

	function paint(id: number): void {
		const object = objects.get(id);
		if (!object) return;
		const highlight = highlightOf(id);
		const materials = state.parts.get(object.part)?.materials;
		object.surfaces.forEach((surface, index) => {
			surface.material = surfaceMaterial(materials?.[object.geometry.bodies[index].id], highlight);
		});
		for (const edges of object.edges) {
			edges.material = edgeMaterials[highlight];
			edges.renderOrder = highlight === 'none' ? VIEWPORT_STYLES.renderOrder.bodyEdges : VIEWPORT_STYLES.renderOrder.bodyEdges + 1;
		}
	}

	function removeObject(id: number): void {
		const object = objects.get(id);
		if (!object) return;
		root.remove(object.group);
		objects.delete(id);
	}

	function update(next: AssemblyViewState): void {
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
				const edges = geometry.bodies.map(body => new LineSegments(body.edges, edgeMaterials.none));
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
			}
			geometries.delete(build);
		}
		if (hovered !== undefined && !objects.get(hovered)?.group.visible) hovered = undefined;
		root.updateMatrixWorld(true);
		syncTrails();
		context.render();
	}

	// Trails: dashed lines from where exploded components are assembled to where they show.
	const trails = new LineSegments(new BufferGeometry(), trailMaterial);
	trails.name = 'explode-trails';
	trails.renderOrder = 10;
	root.add(trails);

	function syncTrails(): void {
		const points: number[] = [];
		const from = new Vector3(), to = new Vector3();
		for (const [id, assembled] of state.trails ?? []) {
			const object = objects.get(id);
			if (!object?.group.visible || object.geometry.bounds.isEmpty()) continue;
			const centre = object.geometry.bounds.getCenter(new Vector3());
			from.copy(centre).applyMatrix4(poseMatrix(assembled));
			to.copy(centre).applyMatrix4(object.group.matrix);
			if (from.distanceToSquared(to) < 1e-8) continue;
			points.push(...from.toArray(), ...to.toArray());
		}
		const size = bounds().getSize(new Vector3()).length();
		trailMaterial.dashSize = Math.max(0.2, size / 60);
		trailMaterial.gapSize = trailMaterial.dashSize * 0.6;
		trails.geometry.dispose();
		trails.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
		trails.computeLineDistances();
		trails.visible = points.length > 0;
	}

	function occurrenceBounds(id: number): Box3 {
		const object = objects.get(id);
		if (!object || object.geometry.bounds.isEmpty()) return new Box3();
		object.group.updateMatrixWorld(true);
		return object.geometry.bounds.clone().applyMatrix4(object.group.matrixWorld);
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
	function hitAt(x: number, y: number, exclude?: number): Intersection | undefined {
		const ndc = context.pointerNdc(x, y);
		if (!ndc) return;
		raycaster.setFromCamera(ndc, context.getCamera());
		const targets = [...objects].filter(([id, object]) => id !== exclude && object.group.visible).flatMap(([, object]) => object.surfaces);
		return raycaster.intersectObjects(targets, false)[0];
	}

	function pickAt(x: number, y: number): number | undefined {
		return hitAt(x, y)?.object.userData.occurrence as number | undefined;
	}

	// Joint snaps: the snap on the face under the pointer nearest to it on screen.
	let snapping: { exclude?: number } | undefined;
	let snapHover: SnapPick | undefined;
	const projected = new Vector3();

	/** Origins and construction items of the shown components, where they stand. */
	function partOptions(): SnapPick[] {
		if (!snapping) return [];
		return [...objects].flatMap(([occurrence, object]) => {
			const build = state.parts.get(object.part)?.build;
			if (occurrence === snapping?.exclude || !object.group.visible || !build) return [];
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
		const candidates = faceSnaps(build, body, mesh.faces[hit.faceIndex]);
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
		return { occurrence, snap: { kind: 'point', reference: best.reference }, frame: best.frame, world: transformFrame(best.frame, object.group.matrixWorld) };
	}

	function setSnapping(next: { exclude?: number } | undefined): void {
		snapping = next;
		snapHover = undefined;
		context.canvas.title = '';
		if (!next) setHovered(undefined);
		syncMarkers();
	}

	// Joint frame markers: a ring in the frame's XY plane, a Z arrow and an X tick, a fixed size on screen.
	const markerRoot = new Group();
	markerRoot.name = 'joint-markers';
	root.add(markerRoot);
	const markerGeometry = (() => {
		const points: number[] = [];
		const segments = 40;
		for (let index = 0; index < segments; index++) {
			const a = (index / segments) * Math.PI * 2, b = ((index + 1) / segments) * Math.PI * 2;
			points.push(Math.cos(a), Math.sin(a), 0, Math.cos(b), Math.sin(b), 0);
		}
		points.push(0, 0, 0, 0, 0, 2.2, 0, 0, 2.2, 0.35, 0, 1.7, 0, 0, 2.2, -0.35, 0, 1.7, 1, 0, 0, 1.6, 0, 0, -0.25, 0, 0, 0.25, 0, 0, 0, -0.25, 0, 0, 0.25, 0);
		return new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
	})();
	const markerColors: Record<MarkerTone, string> = { hover: '#1e88e5', picked: '#f57c00', joint: '#f57c00', option: '#6a1b9a' };
	const markerMaterials = Object.fromEntries(Object.entries(markerColors).map(([tone, color]) => [
		tone, new LineBasicMaterial({ color, depthTest: false, depthWrite: false, transparent: true, opacity: tone === 'option' ? 0.8 : 1, toneMapped: false }),
	])) as Record<MarkerTone, LineBasicMaterial>;
	let markers: FrameMarker[] = [];
	const markerPixels = 12;

	function syncMarkers(): void {
		const options = partOptions().map(option => ({ frame: option.world, tone: 'option' as const }));
		const shown = [...options, ...markers, ...snapHover ? [{ frame: snapHover.world, tone: 'hover' as const }] : []];
		while (markerRoot.children.length > shown.length) markerRoot.remove(markerRoot.children.at(-1)!);
		shown.forEach((marker, index) => {
			let line = markerRoot.children[index] as LineSegments<BufferGeometry, LineBasicMaterial> | undefined;
			if (!line) {
				line = new LineSegments(markerGeometry, markerMaterials.hover);
				line.matrixAutoUpdate = false;
				line.renderOrder = 1000;
				markerRoot.add(line);
			}
			line.material = markerMaterials[marker.tone];
			line.userData.frame = frameMatrix(marker.frame);
		});
		scaleMarkers();
		context.render();
	}

	function scaleMarkers(): void {
		if (!markerRoot.children.length) return;
		const camera = context.getCamera();
		const height = Math.max(1, context.canvas.clientHeight);
		const position = new Vector3();
		for (const line of markerRoot.children) {
			const frame = line.userData.frame as Matrix4;
			position.setFromMatrixPosition(frame);
			const perPixel = camera instanceof PerspectiveCamera
				? 2 * position.distanceTo(camera.position) * Math.tan((camera.fov * Math.PI) / 360) / height
				: (camera.top - camera.bottom) / camera.zoom / height;
			const scale = perPixel * ((line as LineSegments).material === markerMaterials.option ? markerPixels * 0.7 : markerPixels);
			line.matrix.copy(frame).multiply(new Matrix4().makeScale(scale, scale, scale));
			line.matrixWorldNeedsUpdate = true;
		}
		markerRoot.updateMatrixWorld(true);
	}

	function setMarkers(next: FrameMarker[]): void {
		markers = next;
		syncMarkers();
	}

	// Interference: shared volumes in red, seen through the components around them.
	const overlapRoot = new Group();
	overlapRoot.name = 'interference';
	root.add(overlapRoot);
	const overlapMaterials = {
		focused: new MeshBasicMaterial({ color: '#e53935', transparent: true, opacity: 0.85, depthTest: false, depthWrite: false, toneMapped: false }),
		other: new MeshBasicMaterial({ color: '#e53935', transparent: true, opacity: 0.4, depthTest: false, depthWrite: false, toneMapped: false }),
	};
	let overlapFocus: Box3 | undefined;

	/** Show shared volumes, in assembly coordinates; the focused one is brighter and is what Fit frames. */
	function setOverlaps(overlaps: readonly { mesh: ModelMesh; focused: boolean }[]): void {
		for (const child of overlapRoot.children) (child as Mesh).geometry.dispose();
		overlapRoot.clear();
		overlapFocus = undefined;
		for (const { mesh, focused } of overlaps) {
			const geometry = new BufferGeometry();
			geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			geometry.setIndex(new BufferAttribute(mesh.indices, 1));
			geometry.computeBoundingBox();
			const object = new Mesh(geometry, focused ? overlapMaterials.focused : overlapMaterials.other);
			object.renderOrder = focused ? 901 : 900;
			overlapRoot.add(object);
			if (focused && geometry.boundingBox) overlapFocus = geometry.boundingBox.clone();
		}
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

	function syncCursor(): void {
		if (!active) return;
		context.canvas.style.cursor = gizmo.isDragging() || componentDrag?.moved ? 'grabbing' : gizmo.isActive() ? 'grab' : hovered !== undefined ? 'pointer' : '';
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
	let componentDrag: { id: number; x: number; y: number; moved: boolean; mode: AssemblyPickMode; occurrence: number } | undefined;
	const pickMode = (event: MouseEvent): AssemblyPickMode => event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'add' : 'replace';

	context.host.addEventListener('pointerdown', event => {
		if (!active || snapping || componentDrag || !event.isPrimary || event.button !== 0 || event.target !== context.canvas) return;
		if (event.shiftKey || event.metaKey || event.ctrlKey || gizmo.isDragging() || !callbacks.dragStart) return;
		const hit = hitAt(event.clientX, event.clientY);
		if (!hit) return;
		const occurrence = hit.object.userData.occurrence as number;
		const camera = context.getCamera();
		const viewDirection = camera.getWorldDirection(new Vector3()).toArray() as Vec3;
		if (!callbacks.dragStart({ occurrence, grab: hit.point.toArray() as Vec3, alt: event.altKey, viewDirection })) return;
		event.stopPropagation();
		event.preventDefault();
		context.canvas.setPointerCapture(event.pointerId);
		componentDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, mode: pickMode(event), occurrence };
		pointerStart = undefined;
		syncCursor();
	}, { capture: true });

	function moveComponent(event: PointerEvent): void {
		const drag = componentDrag!;
		if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 4) return;
		drag.moved = true;
		const ndc = context.pointerNdc(event.clientX, event.clientY);
		if (!ndc) return;
		const camera = context.getCamera();
		raycaster.setFromCamera(ndc, camera);
		const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize().toArray() as Vec3;
		const up = new Vector3().setFromMatrixColumn(camera.matrixWorld, 1).normalize().toArray() as Vec3;
		callbacks.dragMove?.(raycaster.ray, { right, up, pixels: [event.clientX - drag.x, event.clientY - drag.y] });
		syncCursor();
	}

	function endComponentDrag(event: PointerEvent, cancelled: boolean): boolean {
		const drag = componentDrag;
		if (!drag || drag.id !== event.pointerId) return false;
		componentDrag = undefined;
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

	context.canvas.addEventListener('pointermove', event => {
		if (!active || !event.isPrimary) return;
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
		const mode = pickMode(event);
		const id = pickAt(event.clientX, event.clientY);
		if (id !== undefined || mode === 'replace') callbacks.pick(id, mode);
	});

	context.canvas.addEventListener('dblclick', event => {
		if (!active || snapping) return;
		const id = pickAt(event.clientX, event.clientY);
		if (id !== undefined) callbacks.open?.(id);
	});

	const overlay: ViewportOverlay = {
		root,
		bounds: () => bounds(),
		fitBounds: () => overlapFocus?.clone() ?? bounds(state.selected),
		beforeRender: () => {
			gizmo.sync();
			scaleMarkers();
		},
		setTheme: next => {
			theme = next;
			syncThemeColors();
			gizmo.setTheme(next);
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
		occurrenceBounds,
		bounds,
		/** Whether the view handles pointer input: only while the assembly shows. */
		setActive(next: boolean): void {
			active = next;
			if (!next) {
				if (componentDrag) callbacks.dragEnd?.(false);
				componentDrag = undefined;
				pointerStart = undefined;
				hoverPoint = undefined;
				hovered = undefined;
				snapping = undefined;
				snapHover = undefined;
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

