import { BufferAttribute, BufferGeometry, DoubleSide, FrontSide, Group, type Side, type Intersection, type Matrix4, Mesh, MeshBasicMaterial, Sphere, Vector2, Vector3 } from 'three';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { type ViewportCamera, worldPerPixelAt } from './camera';
import { isCircularLoop, meshEdgePoints } from './constructionSnap';
import { enclosingMeasureCenter, measureCenterPreview, pickMeasureCenter } from './measureCenter';
import { createMeasureOverlay } from './measureOverlay';
import type { MeasureAnnotation, MeasureFilter } from './measureProtocol';
import type { ModelMesh, Point3 } from './modelProtocol';
import { OutlinedLineSegments } from './outlinedLines';
import { resolveColor, VIEWPORT_STYLES } from './styles';

/** What Measure picks in an assembly: a component's body, or a face, edge or edge end of it by its index in the body's record. */
export type AssemblyMeasureTarget =
	| { kind: 'body'; occurrence: number; body: number }
	| { kind: 'face'; occurrence: number; body: number; face: number }
	| { kind: 'edge'; occurrence: number; body: number; edge: number }
	| { kind: 'center'; occurrence: number; body: number; edge: number }
	| { kind: 'vertex'; occurrence: number; body: number; edge: number; end: boolean };

export interface AssemblyMeasureState {
	filter: MeasureFilter;
	targets: readonly AssemblyMeasureTarget[];
	annotation?: MeasureAnnotation;
	markers: readonly Point3[];
	massCenters: readonly Point3[];
}

/** A shown body of a component, where it stands. */
export interface PlacedMesh {
	/** A surface body: its back shows too. */
	sheet?: boolean;
	occurrence: number;
	body: number;
	mesh: ModelMesh;
	arcCenters?: readonly (Point3 | null)[];
	matrix: Matrix4;
	/** In the part's coordinates. */
	sphere: Sphere | null;
}

export interface AssemblyMeasureContext {
	host: HTMLElement;
	canvas: HTMLCanvasElement;
	getCamera(): ViewportCamera;
	pointerNdc(x: number, y: number): Vector2 | undefined;
	/** The nearest shown surface under the pointer. */
	hitAt(x: number, y: number): Intersection | undefined;
	/** Every shown body of every shown component. */
	meshes(): Iterable<PlacedMesh>;
	/** Whether a point shows: a section may cut it away. */
	kept(point: Vector3): boolean;
}

export function sameMeasureTarget(a: AssemblyMeasureTarget | undefined, b: AssemblyMeasureTarget | undefined): boolean {
	if (!a || !b) return a === b;
	if (a.kind !== b.kind || a.occurrence !== b.occurrence || a.body !== b.body) return false;
	switch (a.kind) {
		case 'body': return true;
		case 'face': return a.face === (b as typeof a).face;
		case 'center':
		case 'edge': return a.edge === (b as typeof a).edge;
		case 'vertex': return a.edge === (b as typeof a).edge && a.end === (b as typeof a).end;
	}
}

const point = new Vector3();
const other = new Vector3();

/**
 * Measure in the assembly view: picks faces, edges, edge ends and bodies of placed components
 * under the pointer, shows what is hovered and selected, and draws the measured dimension.
 */
export function createAssemblyMeasureLayer(context: AssemblyMeasureContext) {
	const root = new Group();
	root.name = 'assembly-measure';
	const overlay = createMeasureOverlay(context.host);
	let state: AssemblyMeasureState | undefined;
	/** A center the pointer is inside the circle of, but not near enough to pick. */
	let centerGuide: Point3 | undefined;
	let hover: { target: AssemblyMeasureTarget; point?: Point3 } | undefined;

	const faceMaterial = (opacity: number) => new MeshBasicMaterial({
		transparent: true, opacity, depthWrite: false, toneMapped: false,
		polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
	});
	const layers = {
		hoverFaces: new Mesh(new BufferGeometry(), faceMaterial(VIEWPORT_STYLES.faces.hover.opacity)),
		selectedFaces: new Mesh(new BufferGeometry(), faceMaterial(VIEWPORT_STYLES.faces.selected.opacity)),
		hoverEdges: new OutlinedLineSegments(VIEWPORT_STYLES.edges.hover, VIEWPORT_STYLES.renderOrder.hoverEdges, VIEWPORT_STYLES.renderOrder.edgeOutlines),
		selectedEdges: new OutlinedLineSegments(VIEWPORT_STYLES.edges.selected, VIEWPORT_STYLES.renderOrder.selectedEdges, VIEWPORT_STYLES.renderOrder.edgeOutlines),
	};
	layers.hoverFaces.renderOrder = layers.selectedFaces.renderOrder = VIEWPORT_STYLES.renderOrder.faceOverlay;
	for (const layer of Object.values(layers)) {
		layer.traverse(part => part.frustumCulled = false);
		layer.visible = false;
		root.add(layer);
	}

	function setTheme(theme: Theme): void {
		const face = resolveColor(VIEWPORT_STYLES.faces.color, theme);
		layers.hoverFaces.material.color.set(face);
		layers.selectedFaces.material.color.set(face);
		const edgeOutline = resolveColor(VIEWPORT_STYLES.edges.outline.color, theme);
		layers.hoverEdges.setColors(resolveColor(VIEWPORT_STYLES.edges.hover.color, theme), edgeOutline);
		layers.selectedEdges.setColors(resolveColor(VIEWPORT_STYLES.edges.selected.color, theme), edgeOutline);
	}

	function placed(target: AssemblyMeasureTarget): PlacedMesh | undefined {
		for (const entry of context.meshes()) if (entry.occurrence === target.occurrence && entry.body === target.body) return entry;
	}

	/** The triangles of the targets' faces, or of whole bodies, in assembly coordinates. */
	function paintFaces(mesh: Mesh<BufferGeometry, MeshBasicMaterial>, targets: readonly AssemblyMeasureTarget[]): void {
		const positions: number[] = [];
		// The face of a surface shows from behind too.
		let side: Side = FrontSide;
		for (const target of targets) {
			if (target.kind !== 'face' && target.kind !== 'body') continue;
			const entry = placed(target);
			if (!entry) continue;
			if (entry.sheet) side = DoubleSide;
			const { indices, faces, positions: source } = entry.mesh;
			for (let triangle = 0; triangle < faces.length; triangle++) {
				if (target.kind === 'face' && faces[triangle] !== target.face) continue;
				for (let corner = 0; corner < 3; corner++) {
					const vertex = indices[triangle * 3 + corner];
					point.set(source[vertex * 3], source[vertex * 3 + 1], source[vertex * 3 + 2]).applyMatrix4(entry.matrix);
					positions.push(point.x, point.y, point.z);
				}
			}
		}
		mesh.visible = positions.length > 0;
		if (mesh.material.side !== side) {
			mesh.material.side = side;
			mesh.material.needsUpdate = true;
		}
		mesh.geometry.dispose();
		mesh.geometry = new BufferGeometry();
		if (mesh.visible) mesh.geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
	}

	function paintEdges(line: OutlinedLineSegments, targets: readonly AssemblyMeasureTarget[]): void {
		const positions: number[] = [];
		for (const target of targets) {
			if (target.kind !== 'edge') continue;
			const entry = placed(target);
			if (!entry) continue;
			const points = meshEdgePoints(entry.mesh, target.edge).map(entry_ => entry_.applyMatrix4(entry.matrix));
			for (let index = 1; index < points.length; index++) positions.push(...points[index - 1].toArray(), ...points[index].toArray());
		}
		line.setPositions(positions);
	}

	function sync(): void {
		const selected = state?.targets ?? [];
		const hovered = hover && state && !selected.some(target => sameMeasureTarget(target, hover!.target)) ? [hover.target] : [];
		paintFaces(layers.selectedFaces, selected);
		paintFaces(layers.hoverFaces, hovered);
		paintEdges(layers.selectedEdges, selected);
		paintEdges(layers.hoverEdges, hovered);
	}

	/** The point's depth from the camera, along its view. */
	function depth(camera: ViewportCamera, at: Vector3): number {
		return -other.copy(at).applyMatrix4(camera.matrixWorldInverse).z;
	}

	/** The shown edge nearest the pointer within `radius` pixels, the point on it nearest the pointer, and its screen position. */
	function edgeAt(x: number, y: number, radius: number): { target: Extract<AssemblyMeasureTarget, { kind: 'edge' }>; points: Vector3[]; screen: Vector2[] } | undefined {
		const camera = context.getCamera();
		camera.updateMatrixWorld();
		const rect = context.canvas.getBoundingClientRect();
		if (!rect.width || !rect.height) return;
		const pointer = new Vector2(x - rect.left, y - rect.top);
		const toScreen = (world: Vector3) => {
			point.copy(world).project(camera);
			return point.z > 1 || point.z < -1 ? undefined : new Vector2((point.x + 1) * rect.width / 2, (1 - point.y) * rect.height / 2);
		};
		const sphere = new Sphere();
		let best = radius;
		let found: ReturnType<typeof edgeAt>;
		for (const entry of context.meshes()) {
			// Skip bodies whose bounds are not near the pointer.
			if (entry.sphere) {
				sphere.copy(entry.sphere).applyMatrix4(entry.matrix);
				const center = toScreen(sphere.center);
				const pixels = sphere.radius / worldPerPixelAt(camera, sphere.center, rect.height);
				if (center && center.distanceTo(pointer) > pixels + radius) continue;
			}
			const count = entry.mesh.edgeOffsets.length - 1;
			for (let edge = 0; edge < count; edge++) {
				const points = meshEdgePoints(entry.mesh, edge).map(local => local.applyMatrix4(entry.matrix));
				const screen = points.map(toScreen);
				for (let index = 1; index < points.length; index++) {
					const a = screen[index - 1], b = screen[index];
					if (!a || !b) continue;
					const along = b.clone().sub(a);
					const length = along.lengthSq();
					const t = length ? Math.max(0, Math.min(1, pointer.clone().sub(a).dot(along) / length)) : 0;
					const nearest = a.clone().addScaledVector(along, t);
					const distance = nearest.distanceTo(pointer);
					if (distance >= best) continue;
					// An edge behind a surface, or cut away by a section, does not count.
					const at = points[index - 1].clone().lerp(points[index], t);
					if (!context.kept(at)) continue;
					const surface = context.hitAt(nearest.x + rect.left, nearest.y + rect.top);
					if (surface && depth(camera, surface.point) + 2 * worldPerPixelAt(camera, at, rect.height) < depth(camera, at)) continue;
					best = distance;
					found = { target: { kind: 'edge', occurrence: entry.occurrence, body: entry.body, edge }, points, screen: screen as Vector2[] };
				}
			}
		}
		return found;
	}

	/** The center to lead the pointer to: of the edge under it, or of the circle it is inside. */
	function guideAt(hit: { target: AssemblyMeasureTarget; point?: Point3 } | undefined, x: number, y: number): Point3 | undefined {
		if (hit?.point) return hit.target.kind === 'edge' ? hit.point : undefined;
		const filter = state?.filter ?? 'auto';
		if (filter === 'edge' || filter === 'face' || filter === 'body') return;
		return enclosingMeasureCenter(context.meshes(), context.getCamera(), context.canvas.getBoundingClientRect(), x, y, context.kept,
			filter === 'center' ? undefined : (sx, sy) => context.hitAt(sx, sy)?.point);
	}

	/** What a click at the pointer measures, with the filter: a center, an edge end, an edge, a face or a body. */
	function pickAt(x: number, y: number, radius: number, preview = false): { target: AssemblyMeasureTarget; point?: Point3 } | undefined {
		const filter = state?.filter ?? 'auto';
		if (filter === 'auto' || filter === 'vertex' || filter === 'center') {
			const hit = pickMeasureCenter(context.meshes(), context.getCamera(), context.canvas.getBoundingClientRect(),
				x, y, filter === 'auto' ? radius * 0.8 : radius, context.kept,
				filter === 'center' ? undefined : (sx, sy) => context.hitAt(sx, sy)?.point);
			if (hit) return { target: { kind: 'center', occurrence: hit.source.occurrence, body: hit.source.body, edge: hit.edge }, point: hit.point };
			if (filter === 'center' && !preview) return;
		}
		const edge = filter === 'auto' || filter === 'edge' || filter === 'vertex' || filter === 'center' ? edgeAt(x, y, radius) : undefined;
		if (edge && (filter === 'auto' || filter === 'vertex') && !isCircularLoop(edge.points)) {
			const rect = context.canvas.getBoundingClientRect();
			const pointer = new Vector2(x - rect.left, y - rect.top);
			const ends = [0, edge.points.length - 1] as const;
			let best = radius * (filter === 'vertex' ? 1 : 0.8);
			let end: number | undefined;
			for (const [index, at] of ends.entries()) {
				const screen = edge.screen[at];
				const distance = screen?.distanceTo(pointer) ?? Infinity;
				if (distance < best) {
					best = distance;
					end = index;
				}
			}
			if (end !== undefined) {
				const at = edge.points[ends[end]];
				return { target: { ...edge.target, kind: 'vertex', end: end === 1 }, point: [at.x, at.y, at.z] };
			}
		}
		if (edge && preview) {
			const source = placed(edge.target);
			const point = source && measureCenterPreview(source, edge.target.edge, context.kept);
			if (point) return { target: edge.target, point };
		}
		if (filter === 'vertex' || filter === 'center') return;
		if (edge) return { target: edge.target };
		if (filter === 'edge') return;
		const hit = context.hitAt(x, y);
		if (!hit || hit.faceIndex === undefined || hit.faceIndex === null) return;
		const occurrence = hit.object.userData.occurrence as number;
		const body = hit.object.userData.body as number;
		if (filter === 'body') return { target: { kind: 'body', occurrence, body } };
		const entry = placed({ kind: 'body', occurrence, body });
		const face = entry?.mesh.faces[hit.faceIndex];
		return face === undefined ? undefined : { target: { kind: 'face', occurrence, body, face } };
	}

	return {
		root,
		pickAt,
		setTheme,
		/** Measure starts, changes or ends (undefined). */
		setState(next: AssemblyMeasureState | undefined): void {
			if (next?.filter !== state?.filter) {
				hover = undefined;
				centerGuide = undefined;
			}
			state = next;
			sync();
		},
		/** What the pointer would pick; whether that changed. */
		setHover(next: { target: AssemblyMeasureTarget; point?: Point3 } | undefined, pointer?: { x: number; y: number }): boolean {
			const previous = centerGuide;
			centerGuide = pointer ? guideAt(next, pointer.x, pointer.y) : undefined;
			if (sameMeasureTarget(next?.target, hover?.target)) return previous?.join() !== centerGuide?.join();
			hover = next;
			sync();
			return true;
		},
		/** Shapes follow components that moved. */
		sync,
		beforeRender(): void {
			overlay.render(context.getCamera(), state?.annotation, state?.markers ?? [], state?.massCenters ?? [], hover?.target.kind === 'edge' ? undefined : hover?.point, centerGuide);
		},
		active: () => Boolean(state),
	};
}

export type AssemblyMeasureLayer = ReturnType<typeof createAssemblyMeasureLayer>;
