import {
	Box3, BufferAttribute, BufferGeometry, DoubleSide, Group, LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial,
	Ray, Vector3, type Plane,
} from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { placedCircle, placedPoint, placedShape, referenceMatrix, type MeshPlacement } from './meshReference';
import { findRegions, referenceAccuracy, type RegionFinder } from './meshRecognition';
import type { MeshCircle, MeshRegion, RegionFeatures } from './meshRegion';
import type { LoadedMesh } from './meshShape';
import type { Point3 } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';

export interface ReferenceItem extends MeshPlacement {
	id: number;
	mesh: LoadedMesh;
	opacity: number;
	/** In millimeters; the noise of the mesh says when it is not set. */
	tolerance?: number;
	visible: boolean;
	selected: boolean;
}

/** Where a ray meets a mesh, in the coordinates of the part. */
export interface ReferenceHit {
	id: number;
	distance: number;
	point: Vector3;
	triangle: number;
}

/** The surface of a mesh at a place, in the coordinates of the part and of the mesh itself. */
export interface ReferenceRegion {
	id: number;
	region: MeshRegion;
	/** The shape where it is in the part. */
	shape: MeshRegion['shape'];
	corners: Point3[];
	edges: [Point3, Point3][];
	circles: MeshCircle[];
}

interface Shown {
	item: ReferenceItem;
	group: Group;
	depth: Mesh;
	surface: Mesh<BufferGeometry, MeshStandardMaterial>;
	edges: LineSegments;
	matrix: Matrix4;
	inverse: Matrix4;
}

interface Recognized {
	scale: number;
	tolerance: number;
	regions: RegionFinder;
	features: Map<MeshRegion, RegionFeatures>;
}

/** Without edges to go by, a hole or step of a scan shows by its walls: they are darker than what lies flat. */
function shadeWalls(material: MeshStandardMaterial): void {
	material.onBeforeCompile = shader => {
		shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
	diffuseColor.rgb *= mix(0.42, 1.0, abs(dot(normal, normalize((viewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz))));`);
	};
	material.customProgramCacheKey = () => 'scan';
}

/** Meshes from STL and 3MF files: how they look, and what is under the pointer on them. */
export function createReferenceLayer(initialTheme: Theme) {
	const root = new Group();
	root.name = 'references';
	const { renderOrder, body, faces, reference: style } = VIEWPORT_STYLES;
	const shown = new Map<number, Shown>();
	const recognized = new WeakMap<LoadedMesh, Recognized>();
	let theme = initialTheme;
	let hovered: number | undefined;
	let clipping: Plane[] | null = null;

	// The nearest surface goes into the depth buffer first, so that no triangle behind it shows through.
	// That leaves nothing to sort, so both sides of a triangle are drawn at once: it is half the work.
	const depthMaterial = new MeshBasicMaterial({ side: DoubleSide, forceSinglePass: true, transparent: true, colorWrite: false, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 });
	const edgeMaterial = new LineBasicMaterial({ transparent: true, opacity: style.edges.opacity, depthWrite: false, toneMapped: false });
	const activeEdges = new LineBasicMaterial({ transparent: true, depthWrite: false, toneMapped: false });
	const sectionMaterial = new LineMaterial({ linewidth: style.section.linewidth, transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
	const section = new LineSegments2(new LineSegmentsGeometry(), sectionMaterial);
	section.renderOrder = renderOrder.referenceSection;
	section.frustumCulled = false;
	section.visible = false;
	root.add(section);
	let slicing = false;
	const regionMaterial = (opacity: number) => new MeshBasicMaterial({
		side: DoubleSide, forceSinglePass: true, transparent: true, opacity, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
	});
	const regionMeshes = {
		hover: new Mesh(new BufferGeometry(), regionMaterial(faces.hover.opacity)),
		selected: new Mesh(new BufferGeometry(), regionMaterial(faces.selected.opacity)),
	};
	for (const mesh of Object.values(regionMeshes)) {
		mesh.renderOrder = renderOrder.referenceRegion;
		mesh.matrixAutoUpdate = false;
		mesh.visible = false;
		mesh.frustumCulled = false;
		root.add(mesh);
	}
	const regionKeys: Record<keyof typeof regionMeshes, string> = { hover: '', selected: '' };

	function paint({ surface, edges, item }: Shown): void {
		const active = item.selected || hovered === item.id;
		surface.material.color.set(resolveColor(style.color, theme));
		surface.material.emissive.set(resolveColor(body.highlight.color, theme));
		surface.material.emissiveIntensity = item.selected ? 0.4 : hovered === item.id ? 0.18 : 0;
		surface.material.opacity = item.opacity;
		surface.material.clippingPlanes = clipping;
		edges.material = active ? activeEdges : edgeMaterial;
	}

	function syncColors(): void {
		edgeMaterial.color.set(resolveColor(style.edges.color, theme));
		sectionMaterial.color.set(resolveColor(style.section.color, theme));
		activeEdges.color.set(resolveColor(body.highlight.color, theme));
		for (const mesh of Object.values(regionMeshes)) mesh.material.color.set(resolveColor(faces.color, theme));
		for (const entry of shown.values()) paint(entry);
	}

	function create(item: ReferenceItem): Shown {
		const group = new Group();
		group.matrixAutoUpdate = false;
		const { geometry } = item.mesh;
		const depth = new Mesh(geometry, depthMaterial);
		depth.renderOrder = renderOrder.referenceDepth;
		const surface = new Mesh(geometry, new MeshStandardMaterial({
			side: DoubleSide, forceSinglePass: true, transparent: true, depthWrite: false, flatShading: !item.mesh.info.noise, roughness: 0.75, metalness: 0,
			polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2,
		}));
		if (item.mesh.info.noise) shadeWalls(surface.material);
		surface.renderOrder = renderOrder.referenceFill;
		const lines = new BufferGeometry();
		lines.setAttribute('position', new BufferAttribute(item.mesh.edges, 3));
		const edges = new LineSegments(lines, edgeMaterial);
		edges.renderOrder = renderOrder.referenceEdges;
		group.add(depth, surface, edges);
		root.add(group);
		return { item, group, depth, surface, edges, matrix: new Matrix4(), inverse: new Matrix4() };
	}

	function release(entry: Shown): void {
		root.remove(entry.group);
		entry.surface.material.dispose();
		entry.edges.geometry.dispose();
	}

	function set(items: readonly ReferenceItem[]): void {
		const ids = new Set(items.map(({ id }) => id));
		for (const [id, entry] of shown) {
			if (ids.has(id) && items.some(item => item.id === id && item.mesh === entry.item.mesh)) continue;
			release(entry);
			shown.delete(id);
		}
		for (const item of items) {
			let entry = shown.get(item.id);
			if (!entry) shown.set(item.id, entry = create(item));
			entry.item = item;
			entry.matrix.copy(referenceMatrix(item));
			entry.inverse.copy(entry.matrix).invert();
			entry.group.matrix.copy(entry.matrix);
			entry.group.matrixWorldNeedsUpdate = true;
			entry.group.visible = item.visible;
			paint(entry);
		}
		if (hovered !== undefined && !ids.has(hovered)) hovered = undefined;
	}

	const local = new Ray();

	/** The first place where a ray meets a mesh that shows there. */
	function pick(ray: Ray, isClipped: (point: Vector3) => boolean): ReferenceHit | undefined {
		let best: ReferenceHit | undefined;
		for (const { item, matrix, inverse } of shown.values()) {
			if (!item.visible) continue;
			local.copy(ray).applyMatrix4(inverse);
			local.direction.normalize();
			const hits = clipping?.length ? item.mesh.tree.raycast(local, DoubleSide).sort((a, b) => a.distance - b.distance)
				: [item.mesh.tree.raycastFirst(local, DoubleSide)];
			for (const hit of hits) {
				if (!hit || hit.faceIndex == null) continue;
				const point = hit.point.clone().applyMatrix4(matrix);
				if (isClipped(point)) continue;
				const distance = point.distanceTo(ray.origin);
				if (!best || distance < best.distance) best = { id: item.id, distance, point, triangle: hit.faceIndex };
				break;
			}
		}
		return best;
	}

	function recognize({ mesh, scale, tolerance }: ReferenceItem): Recognized {
		const known = recognized.get(mesh);
		const accuracy = referenceAccuracy({ scale, tolerance }, mesh.info.noise);
		if (known?.scale === scale && known.tolerance === accuracy.tolerance) return known;
		const { min, max } = mesh.info;
		const topology = { data: mesh.data, neighbors: mesh.neighbors, size: Math.max(...max.map((value, axis) => value - min[axis])) };
		const next = { scale, tolerance: accuracy.tolerance, regions: findRegions(topology, accuracy), features: new Map() };
		recognized.set(mesh, next);
		return next;
	}

	/** What the mesh is where the ray met it. */
	function regionAt({ id, triangle }: Pick<ReferenceHit, 'id' | 'triangle'>): ReferenceRegion | undefined {
		const item = shown.get(id)?.item;
		if (!item) return undefined;
		const { regions, features } = recognize(item);
		const region = regions.at(triangle, item.scale);
		let found = features.get(region);
		if (!found) features.set(region, found = regions.features(region, item.scale));
		return {
			id, region, shape: placedShape(region.shape, item),
			corners: found.corners.map(point => placedPoint(point, item)),
			edges: found.edges.map(([a, b]) => [placedPoint(a, item), placedPoint(b, item)]),
			circles: found.circles.map(circle => placedCircle(circle, item)),
		};
	}

	/** The corners of a triangle, where they are in the part. */
	function triangleCorners({ id, triangle }: Pick<ReferenceHit, 'id' | 'triangle'>): Point3[] {
		const item = shown.get(id)?.item;
		if (!item) return [];
		const { positions, indices } = item.mesh.data;
		return [0, 1, 2].map(corner => {
			const at = indices[triangle * 3 + corner] * 3;
			return placedPoint([positions[at], positions[at + 1], positions[at + 2]], item);
		});
	}

	/** Mark surfaces of meshes: those under the pointer, or those chosen. True when it changed. */
	function mark(role: keyof typeof regionMeshes, regions: readonly { id: number; region: MeshRegion }[]): boolean {
		// All the surfaces of one mark are drawn together, in the coordinates of the part.
		const key = regions.map(({ id, region }) => `${id}:${region.triangles[0]}:${region.triangles.length}:${shown.get(id)?.matrix.elements.join() ?? ''}`).join('|');
		if (key === regionKeys[role]) return false;
		regionKeys[role] = key;
		const target = regionMeshes[role];
		target.geometry.dispose();
		target.geometry = new BufferGeometry();
		const count = regions.reduce((sum, { region }) => sum + region.triangles.length, 0);
		const positions = new Float32Array(count * 9);
		const point = new Vector3();
		let at = 0;
		for (const { id, region } of regions) {
			const entry = shown.get(id);
			if (!entry) continue;
			const { data } = entry.item.mesh;
			for (const triangle of region.triangles) {
				for (let corner = 0; corner < 3; corner++, at += 3) {
					point.fromArray(data.positions, data.indices[triangle * 3 + corner] * 3).applyMatrix4(entry.matrix).toArray(positions, at);
				}
			}
		}
		target.geometry.setAttribute('position', new BufferAttribute(positions, 3));
		target.visible = at > 0;
		return true;
	}

	/** Mark the mesh under the pointer. True when it changed. */
	function setHover(id: number | undefined): boolean {
		if (hovered === id) return false;
		const changed = [hovered, id].flatMap(entry => entry === undefined ? [] : shown.get(entry) ?? []);
		hovered = id;
		for (const entry of changed) paint(entry);
		return changed.length > 0;
	}

	function boundsOf(id?: number, selected = false): Box3 {
		const bounds = new Box3();
		for (const { item, matrix } of shown.values()) {
			if (!item.visible || (id !== undefined && item.id !== id) || (selected && !item.selected)) continue;
			const { min, max } = item.mesh.info;
			bounds.union(new Box3(new Vector3(...min), new Vector3(...max)).applyMatrix4(matrix));
		}
		return bounds;
	}

	function applyClipping(planes: Plane[] | null): void {
		for (const material of [depthMaterial, edgeMaterial, activeEdges, ...Object.values(regionMeshes).map(mesh => mesh.material)]) material.clippingPlanes = planes;
		for (const { surface } of shown.values()) surface.material.clippingPlanes = planes;
	}

	function setClippingPlanes(planes: Plane[] | null): void {
		clipping = planes;
		applyClipping(planes);
	}

	/** Lines of a section, six coordinates each. They show only while `showSection` says so. */
	function setSection(lines: readonly number[]): void {
		section.geometry.dispose();
		section.geometry = new LineSegmentsGeometry();
		if (lines.length) section.geometry.setPositions([...lines]);
		section.userData.empty = !lines.length;
	}

	/** Draw the section over the meshes, and cut them away in front of a plane. */
	function showSection(visible: boolean, slice?: Plane): void {
		section.visible = visible && section.userData.empty === false;
		if (!slice && !slicing) return;
		slicing = slice !== undefined;
		applyClipping(slice ? [...clipping ?? [], slice] : clipping);
	}

	syncColors();
	return {
		root, set, pick, regionAt, triangleCorners, mark, setHover, bounds: boundsOf, setClippingPlanes, setSection, showSection,
		item: (id: number) => shown.get(id)?.item,
		setTheme(next: Theme) {
			theme = next;
			syncColors();
		},
	};
}
