import {
	Box3, BufferAttribute, BufferGeometry, EdgesGeometry, Group, LineBasicMaterial, LineSegments, Mesh, MeshPhysicalMaterial,
	Raycaster, type Scene, type Vector2,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { poseMatrix, type Occurrence, type Pose } from './assembly';
import type { ViewportCamera } from './camera';
import type { BodyMaterial } from './materials';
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

	function syncThemeColors(): void {
		baseMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
		defaultMaterials.hover.color.set(resolveColor(VIEWPORT_STYLES.body.hover.surfaceColor, theme));
		defaultMaterials.selected.color.set(resolveColor(VIEWPORT_STYLES.body.selected.surfaceColor, theme));
		edgeMaterials.none.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
		edgeMaterials.hover.color.set(resolveColor(VIEWPORT_STYLES.body.hover.edgeColor, theme));
		edgeMaterials.selected.color.set(resolveColor(VIEWPORT_STYLES.body.selected.edgeColor, theme));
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
		context.render();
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
	function pickAt(x: number, y: number): number | undefined {
		const ndc = context.pointerNdc(x, y);
		if (!ndc) return;
		raycaster.setFromCamera(ndc, context.getCamera());
		const targets = [...objects.values()].filter(object => object.group.visible).flatMap(object => object.surfaces);
		const [hit] = raycaster.intersectObjects(targets, false);
		return hit?.object.userData.occurrence as number | undefined;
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
		context.canvas.style.cursor = gizmo.isDragging() ? 'grabbing' : gizmo.isActive() ? 'grab' : hovered !== undefined ? 'pointer' : '';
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
			if (!active || !hoverPoint || gizmo.isDragging()) return;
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

	context.canvas.addEventListener('pointerdown', event => {
		if (!active || !event.isPrimary) return;
		pointerStart = event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
	});

	context.canvas.addEventListener('pointermove', event => {
		if (!active || !event.isPrimary) return;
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
		if (!active || gizmo.isDragging()) return;
		hoverPoint = undefined;
		setHovered(undefined);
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
		endDrag(event);
		pointerStart = undefined;
	});

	context.canvas.addEventListener('pointerup', event => {
		if (!active) return;
		if (endDrag(event)) return;
		const start = pointerStart;
		pointerStart = undefined;
		if (!start || start.id !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
		const mode: AssemblyPickMode = event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'add' : 'replace';
		const id = pickAt(event.clientX, event.clientY);
		if (id !== undefined || mode === 'replace') callbacks.pick(id, mode);
	});

	context.canvas.addEventListener('dblclick', event => {
		if (!active) return;
		const id = pickAt(event.clientX, event.clientY);
		if (id !== undefined) callbacks.open?.(id);
	});

	const overlay: ViewportOverlay = {
		root,
		bounds: () => bounds(),
		fitBounds: () => bounds(state.selected),
		beforeRender: () => gizmo.sync(),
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
		occurrenceBounds,
		bounds,
		/** Whether the view handles pointer input: only while the assembly shows. */
		setActive(next: boolean): void {
			active = next;
			if (!next) {
				pointerStart = undefined;
				hoverPoint = undefined;
				hovered = undefined;
				setGizmo(undefined);
				context.canvas.style.cursor = '';
			}
		},
		isDragging: () => gizmo.isDragging(),
	};
}

export type AssemblyView = ReturnType<typeof createAssemblyView>;

