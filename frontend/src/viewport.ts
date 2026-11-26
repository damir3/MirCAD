import {
	Box3, BufferAttribute, BufferGeometry, CanvasTexture, Color, DirectionalLight, EdgesGeometry, GridHelper, Group,
	HemisphereLight, Line3, LineBasicMaterial, LineDashedMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, Points, PointsMaterial,
	DoubleSide, Matrix4, PerspectiveCamera, PlaneGeometry, Raycaster, Scene, Sprite, SpriteMaterial, SRGBColorSpace, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { coplanarPlanes, createExtrudeGizmo, profileToWorldGeometry, type ExtrudeGizmoState } from './extrudeGizmo';
import { createRevolveGizmo, type RevolveGizmoState } from './revolveGizmo';
import { faceAxisSegment, sameEdge, sameEdgePick, sketchAxisLines, sketchPoint, type BodyPick, type DatumAxis, type DisplayBody, type DisplaySketch, type EdgeKey, type EdgePick, type FaceAxis, type ModelMesh, type Point3, type SketchPlane } from './modelProtocol';
import type { Coordinates } from './sketchProtocol';

export type { ExtrudeGizmoState } from './extrudeGizmo';
export type { RevolveGizmoState } from './revolveGizmo';
export type ViewportPickMode = 'none' | 'select' | 'sketch' | 'extrude' | 'revolve' | 'axis' | 'edge';
export type SketchPickTarget =
	| { kind: 'plane'; axis: DatumAxis }
	| { kind: 'face'; pick: BodyPick };
export type ProfilePick = { kind: 'profile'; sketchId: number; regionIndex: number };
export type ModelPickTarget = ProfilePick | { kind: 'face'; pick: BodyPick };
export type AxisPick = { kind: 'line'; sketchId: number; line: string } | { kind: 'face'; pick: BodyPick; boundary?: string };
export type EdgeSelectionMode = 'replace' | 'add' | 'toggle';
export type AxisPickSource = 'auto' | 'face' | 'line';
export type SketchRegionSelection = number | 'all';

const ORIGIN_PLANE_PX = 200;
const ORIGIN_PLANE_RENDER_ORDER = 10;
const ORIGIN_AXES: readonly DatumAxis[] = ['XY', 'XZ', 'YZ'];
const originLabelPositions: Record<DatumAxis, [number, number, number]> = {
	XY: [0.36, -0.36, 0],
	XZ: [-0.36, 0, 0.36],
	YZ: [0, 0.36, 0.36],
};

type SketchRegionView = {
	index: number;
	mesh: Mesh<BufferGeometry, MeshBasicMaterial>;
	outline?: LineSegments2 | null;
};

function boundaryPositions(geometry: BufferGeometry): Float32Array {
	// Edges shared by triangles of the same face are internal to its contour.
	const edges = new EdgesGeometry(geometry, 180);
	const positions = edges.getAttribute('position').array as Float32Array;
	edges.dispose();
	return positions;
}

function highlightOutlineMaterial(): LineMaterial {
	return new LineMaterial({
		linewidth: 2.5, transparent: true, depthWrite: false, alphaToCoverage: true,
		polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
	});
}

function halfSpaceOrder(coordinate: number, viewer: number): number {
	if (coordinate === 0) return 1;
	return (coordinate > 0) === (viewer >= 0) ? 2 : 0;
}

function samePlane(a: SketchPlane | undefined, b: SketchPlane | undefined): boolean {
	if (a === b) return true;
	return Boolean(a && b && a.x_dir === b.x_dir && a.y_dir === b.y_dir
		&& a.origin.every((value, i) => value === b.origin[i]));
}

export function createViewport(
	host: HTMLElement,
	initialTheme: Theme,
	onSelect: (target: ModelPickTarget | undefined) => void,
	onSketchPick: (target: SketchPickTarget) => void,
	onProfilePick: (target: ModelPickTarget) => void,
	onAxisPick: (target: AxisPick) => void,
	onExtrudeDistance: (signedDistance: number, commit: boolean) => void,
	onExtrudeTaper: (taperAngle: number, commit: boolean) => void,
	onRevolveAngle: (angle: number, angle2: number, commit: boolean) => void,
	onEdgePick: (target: EdgePick, mode: EdgeSelectionMode) => void,
) {
	let revolveProfiles: readonly ProfilePick[] = [];
	let revolveFaces: readonly BodyPick[] = [];
	let revolvePlane: SketchPlane | undefined;
	let axisSource: AxisPickSource = 'auto';
	let hoveredLine: readonly [Point3, Point3] | undefined;
	let selectedAxis: readonly [Point3, Point3] | undefined;
	let hoveredEdge: EdgePick | undefined;
	let selectedEdges: readonly EdgePick[] = [];
	let theme = initialTheme;
	let selection: BodyPick | undefined;
	let pickMode: ViewportPickMode = 'select';
	let selectedSketch: number | undefined;
	let selectedRegions: SketchRegionSelection | undefined;
	let bodiesVisible = true;
	let sketchesVisible = true;
	let hiddenBodies: ReadonlySet<number> = new Set();
	let hiddenSketches: ReadonlySet<number> = new Set();
	const renderer = new WebGLRenderer({ antialias: true });
	renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
	renderer.domElement.setAttribute('aria-label', '3D model viewport');
	host.append(renderer.domElement);

	const scene = new Scene();
	scene.background = new Color(theme.canvas.background);
	const camera = new PerspectiveCamera(35, 1, 0.01, 10_000);
	camera.up.set(0, 0, 1);
	const controls = new OrbitControls(camera, renderer.domElement);
	const light = new DirectionalLight(0xffffff, 3.2);
	light.position.set(-35, -80, 115);
	scene.add(light, new HemisphereLight(0xf4f9ff, 0x8296aa, 2.15));

	const material = new MeshStandardMaterial({ color: 0x8eb3d4, roughness: 0.62 });
	const edgeMaterial = new LineBasicMaterial({ color: 0x294966, transparent: true, opacity: 0.7 });
	const selectedMaterial = material.clone();
	const selectedBodyEdges = edgeMaterial.clone();
	const models = new Map<number, {
		surface: Mesh<BufferGeometry, MeshStandardMaterial>;
		edges: LineSegments<BufferGeometry, LineBasicMaterial>;
		mesh: ModelMesh;
		faceTriangles: Map<number, number[]>;
		faceBoundaries: Map<number, Float32Array>;
		sketchableFaces: ReadonlySet<number>;
		faceAxes: readonly (FaceAxis | null)[];
		edgeKeys: readonly (EdgeKey | null)[];
	}>();
	const sketches = new Map<number, {
		data: DisplaySketch;
		group: Group;
		lines: LineSegments<BufferGeometry, LineBasicMaterial>;
		construction: LineSegments<BufferGeometry, LineDashedMaterial>;
		points: Points<BufferGeometry, PointsMaterial>;
		profiles: SketchRegionView[];
		axisLines: { id: string; points: [Point3, Point3] }[];
	}>();
	const svgNamespace = 'http://www.w3.org/2000/svg';
	const axisOverlay = document.createElementNS(svgNamespace, 'svg');
	axisOverlay.setAttribute('class', 'mircad-revolve-axis');
	axisOverlay.setAttribute('aria-hidden', 'true');
	const axisLine = document.createElementNS(svgNamespace, 'line');
	const hoverAxisLine = document.createElementNS(svgNamespace, 'line');
	axisOverlay.append(axisLine, hoverAxisLine);
	host.append(axisOverlay);
	const revolvePreview = new Mesh(new BufferGeometry(), new MeshBasicMaterial({
		side: DoubleSide, color: 0x4299e1, transparent: true, opacity: 0.36, depthWrite: false,
	}));
	revolvePreview.visible = false;
	revolvePreview.renderOrder = 4;
	scene.add(revolvePreview);
	let filletAutomatic: readonly { body: number; indices: number[] }[] = [];
	const filletPreviews = new Map<number, { surface: Mesh; edges: LineSegments }>();
	const profileIdleMaterial = new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: 0.16, depthWrite: false,
		polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
	});
	const profileHoverMaterial = new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: 0.50, depthWrite: false,
		polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
	});
	const profileSelectedMaterial = new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: 0.64, depthWrite: false,
		polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
	});
	const profileOutlineMaterial = highlightOutlineMaterial();
	const faceOutlineMaterial = highlightOutlineMaterial();
	const hoverEdgeLine = makeEdgeHighlight();
	const selectedEdgeLine = makeEdgeHighlight();

	function makeEdgeHighlight(): LineSegments2 {
		const material = highlightOutlineMaterial();
		material.linewidth = 4;
		const line = new LineSegments2(new LineSegmentsGeometry(), material);
		line.visible = false;
		line.renderOrder = 4;
		scene.add(line);
		return line;
	}
	const sketchLines = new LineBasicMaterial({ transparent: true, opacity: 0.9, depthTest: false, depthWrite: false });
	const sketchConstruction = new LineDashedMaterial({ transparent: true, opacity: 0.65,
		depthTest: false, depthWrite: false, dashSize: 1.6, gapSize: 0.8 });
	const sketchPoints = new PointsMaterial({ size: 4, sizeAttenuation: false,
		transparent: true, depthTest: false, depthWrite: false });
	const highlightedLines = sketchLines.clone();
	const highlightedConstruction = sketchConstruction.clone();
	const highlightedPoints = sketchPoints.clone();
	highlightedLines.opacity = 1;
	highlightedConstruction.opacity = 1;
	highlightedPoints.size = 6;
	let datumPlane: SketchPlane | undefined;
	const datumGeometry = new PlaneGeometry(1, 1);
	const datumFill = new Mesh(datumGeometry, new MeshBasicMaterial({
		side: DoubleSide, transparent: true, opacity: 0.12, depthWrite: false,
	}));
	const datumOutline = new LineSegments(new EdgesGeometry(datumGeometry), new LineBasicMaterial({
		transparent: true, opacity: 0.8, depthWrite: false,
	}));
	const datum = new Group();
	datum.visible = false;
	datum.add(datumFill, datumOutline);
	scene.add(datum);
	const originQuadrantGeometry = new PlaneGeometry(0.5, 0.5);
	const originOutlineGeometry = new EdgesGeometry(originQuadrantGeometry);
	const originPlanes = new Group();
	originPlanes.visible = false;
	scene.add(originPlanes);
	const originPlaneViews = ORIGIN_AXES.map(axis => {
		const fillMaterial = new MeshBasicMaterial({
			side: DoubleSide, transparent: true, depthTest: false, depthWrite: false,
		});
		const outlineMaterial = new LineBasicMaterial({
			transparent: true, depthTest: false, depthWrite: false,
		});
		const quadrants = [-0.25, 0.25].flatMap(u => [-0.25, 0.25].map(v => {
			const fill = new Mesh(originQuadrantGeometry, fillMaterial);
			fill.userData.axis = axis;
			if (axis === 'XZ') {
				fill.rotation.x = Math.PI / 2;
				fill.position.set(u, 0, v);
			} else if (axis === 'YZ') {
				fill.rotation.y = -Math.PI / 2;
				fill.position.set(0, v, u);
			} else {
				fill.position.set(u, v, 0);
			}
			const outline = new LineSegments(originOutlineGeometry, outlineMaterial);
			outline.rotation.copy(fill.rotation);
			outline.position.copy(fill.position);
			originPlanes.add(fill, outline);
			return { fill, outline };
		}));
		const labelMaterial = new SpriteMaterial({
			transparent: true, opacity: 0.85, depthTest: false, depthWrite: false,
		});
		const label = new Sprite(labelMaterial);
		label.userData.axis = axis;
		label.position.set(...originLabelPositions[axis]);
		label.scale.set(28 / ORIGIN_PLANE_PX, 17.5 / ORIGIN_PLANE_PX, 1);
		label.renderOrder = ORIGIN_PLANE_RENDER_ORDER + 2 * 27;
		originPlanes.add(label);
		return { axis, quadrants, fillMaterial, outlineMaterial, label, labelMaterial };
	});
	const originPlaneQuadrants = originPlaneViews.flatMap(view => view.quadrants);
	const originPlaneMeshes = originPlaneQuadrants.map(quadrant => quadrant.fill);
	const originPlaneLabels = originPlaneViews.map(view => view.label);
	const hoverOverlay = makeOverlay(0.48);
	const selectedOverlay = makeOverlay(0.85);
	let hovered: BodyPick | undefined;
	let hoveredPlane: DatumAxis | undefined;
	let hoveredProfile: ProfilePick | undefined;
	let grid: GridHelper | undefined;
	const raycaster = new Raycaster();
	let pointerStart: { id: number; x: number; y: number } | undefined;
	let hoverPosition: { x: number; y: number; altKey: boolean } | undefined;
	let hoverFrame = 0;

	const extrudeGizmo = createExtrudeGizmo(host, scene, camera, controls, {
		onDistanceChange: onExtrudeDistance,
		onTaperChange: onExtrudeTaper,
		requestRender: render,
	});
	const revolveGizmo = createRevolveGizmo(host, scene, camera, controls, {
		onAngleChange: onRevolveAngle,
		requestRender: render,
	});

	function makePlaneLabelTexture(axis: DatumAxis, color: string, halo: string): CanvasTexture {
		const canvas = document.createElement('canvas');
		canvas.width = 128;
		canvas.height = 80;
		const ctx = canvas.getContext('2d');
		if (ctx) {
			ctx.font = '700 44px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
			ctx.textAlign = 'center';
			ctx.textBaseline = 'middle';
			ctx.lineJoin = 'round';
			ctx.lineWidth = 10;
			ctx.strokeStyle = halo;
			ctx.strokeText(axis, canvas.width / 2, canvas.height / 2 + 2);
			ctx.fillStyle = color;
			ctx.fillText(axis, canvas.width / 2, canvas.height / 2 + 2);
		}
		const texture = new CanvasTexture(canvas);
		texture.colorSpace = SRGBColorSpace;
		texture.needsUpdate = true;
		return texture;
	}

	function syncOriginPlanes(): void {
		const height = host.clientHeight;
		if (!originPlanes.visible || !height) return;
		camera.updateMatrixWorld();
		const depth = Math.max(camera.near, -camera.matrixWorldInverse.elements[14]);
		const worldUnitsPerPixel = (2 * depth) / (height * camera.projectionMatrix.elements[5]);
		originPlanes.scale.setScalar(ORIGIN_PLANE_PX * worldUnitsPerPixel);
		originPlanes.updateMatrixWorld(true);
		// The axes split the quadrants into half-spaces. Draw the far side of each
		// split, its plane, then the near side so intersecting fills blend in order.
		const viewer = camera.position;
		for (const { fill, outline } of originPlaneQuadrants) {
			const { x, y, z } = fill.position;
			const order = 9 * halfSpaceOrder(x, viewer.x) + 3 * halfSpaceOrder(y, viewer.y) + halfSpaceOrder(z, viewer.z);
			fill.renderOrder = ORIGIN_PLANE_RENDER_ORDER + 2 * order;
			outline.renderOrder = fill.renderOrder + 1;
		}
	}

	function syncOriginPlaneStyles(): void {
		const idleFillOpacity = theme.colorScheme === 'dark' ? 0.3 : 0.26;
		const hoverFillOpacity = theme.colorScheme === 'dark' ? 0.52 : 0.46;
		for (const view of originPlaneViews) {
			const active = pickMode === 'sketch' && hoveredPlane === view.axis;
			view.fillMaterial.opacity = active ? hoverFillOpacity : idleFillOpacity;
			view.outlineMaterial.opacity = active ? 1 : 0.78;
			view.labelMaterial.opacity = active ? 1 : 0.85;
		}
	}

	function syncCursor(): void {
		if (extrudeGizmo.isDragging() || revolveGizmo.isDragging()) {
			renderer.domElement.style.cursor = 'grabbing';
			return;
		}
		if (extrudeGizmo.isArrowActive()) {
			renderer.domElement.style.cursor = 'grab';
			return;
		}
		const interactive = (pickMode === 'sketch' && (hoveredPlane !== undefined || hovered !== undefined))
			|| ((pickMode === 'extrude' || pickMode === 'revolve') && hovered !== undefined)
			|| hoveredLine !== undefined || hoveredProfile !== undefined || hoveredEdge !== undefined;
		renderer.domElement.style.cursor = interactive ? 'pointer' : '';
	}

	function sameProfilePick(
		a: { sketchId: number; regionIndex: number } | undefined,
		b: { sketchId: number; regionIndex: number } | undefined,
	): boolean {
		return a?.sketchId === b?.sketchId && a?.regionIndex === b?.regionIndex;
	}

	function syncProfileHighlights(): boolean {
		const pickingProfiles = pickMode === 'extrude' || pickMode === 'revolve';
		const selecting = pickMode === 'select';
		const profiles = pickMode === 'extrude' ? extrudeGizmo.getState()?.selectedProfiles ?? [] : revolveProfiles;
		let changed = false;
		for (const view of sketches.values()) {
			for (const profile of view.profiles) {
				const { mesh } = profile;
				const ref = { sketchId: view.data.id, regionIndex: profile.index };
				const isSel = (pickingProfiles || pickMode === 'axis') ? profiles.some(entry => sameProfilePick(entry, ref))
					: selecting && ref.sketchId === selectedSketch && (selectedRegions === 'all' || selectedRegions === ref.regionIndex);
				const isHov = (pickingProfiles || selecting) && !isSel && sameProfilePick(hoveredProfile, ref);
				const highlighted = isSel || isHov;
				const visible = pickingProfiles || highlighted;
				if (mesh.visible !== visible) {
					mesh.visible = visible;
					changed = true;
				}
				const targetMat = isSel ? profileSelectedMaterial : isHov ? profileHoverMaterial : profileIdleMaterial;
				const targetOrder = highlighted ? 5 : 2;
				if (mesh.material !== targetMat || mesh.renderOrder !== targetOrder) {
					mesh.material = targetMat;
					mesh.renderOrder = targetOrder;
					changed = true;
				}
				if (highlighted && profile.outline === undefined) {
					const positions = boundaryPositions(mesh.geometry);
					profile.outline = positions.length
						? new LineSegments2(new LineSegmentsGeometry().setPositions(positions), profileOutlineMaterial)
						: null;
					if (profile.outline) {
						profile.outline.renderOrder = 8;
						mesh.add(profile.outline);
						changed = true;
					}
				}
				if (profile.outline && profile.outline.visible !== highlighted) {
					profile.outline.visible = highlighted;
					changed = true;
				}
			}
		}
		return changed;
	}

	function faceCoplanarWithPlane(pick: BodyPick, plane: SketchPlane): boolean {
		const model = models.get(pick.body);
		if (!model || pick.face === undefined) return false;
		const triangles = model.faceTriangles.get(pick.face);
		if (!triangles?.length) return false;
		const { indices, positions } = model.mesh;
		const tri = triangles[0];
		const i0 = indices[tri] * 3, i1 = indices[tri + 1] * 3, i2 = indices[tri + 2] * 3;
		const a = new Vector3(positions[i0], positions[i0 + 1], positions[i0 + 2]);
		const b = new Vector3(positions[i1], positions[i1 + 1], positions[i1 + 2]);
		const c = new Vector3(positions[i2], positions[i2 + 1], positions[i2 + 2]);
		const faceNormal = b.sub(a).cross(c.sub(a));
		if (faceNormal.lengthSq() < 1e-12) return false;
		faceNormal.normalize();
		const planeNormal = new Vector3(...plane.x_dir).cross(new Vector3(...plane.y_dir)).normalize();
		if (Math.abs(faceNormal.dot(planeNormal)) < 1 - 1e-4) return false;
		const dist = Math.abs(
			(a.x - plane.origin[0]) * planeNormal.x
			+ (a.y - plane.origin[1]) * planeNormal.y
			+ (a.z - plane.origin[2]) * planeNormal.z,
		);
		return dist <= 1e-2;
	}

	function isTargetCompatibleWithExtrudePlane(target: ModelPickTarget): boolean {
		const activePlane = extrudeGizmo.getState()?.plane;
		if (!activePlane) return true;
		if (target.kind === 'profile') {
			const view = sketches.get(target.sketchId);
			return Boolean(view && coplanarPlanes(view.data.plane, activePlane));
		}
		return isSketchableFace(target.pick) && faceCoplanarWithPlane(target.pick, activePlane);
	}

	function pickModelTargetAt(x: number, y: number, preferFace = false): ModelPickTarget | undefined {
		if (preferFace) {
			const pick = pickAt(x, y);
			return pick ? { kind: 'face', pick } : undefined;
		}
		const pointer = pointerNdc(x, y);
		if (!pointer) return;
		camera.updateMatrixWorld();
		raycaster.setFromCamera(pointer, camera);

		const profileMeshes: Mesh[] = [];
		for (const view of sketches.values()) {
			if (!view.group.visible) continue;
			// Idle regions are still pickable in Select even when their fill is hidden.
			for (const { mesh } of view.profiles) profileMeshes.push(mesh);
		}
		const profileHit = profileMeshes.length ? raycaster.intersectObjects(profileMeshes, false)[0] : undefined;

		const surfaces = [...models.values()].map(model => model.surface).filter(surface => surface.visible);
		const bodyHit = surfaces.length ? raycaster.intersectObjects(surfaces, false)[0] : undefined;

		if (profileHit && (!bodyHit || profileHit.distance <= bodyHit.distance + 1e-2)) {
			return {
				kind: 'profile',
				sketchId: profileHit.object.userData.sketchId as number,
				regionIndex: profileHit.object.userData.regionIndex as number,
			};
		}
		if (bodyHit) {
			const body = bodyHit.object.userData.body as number;
			return {
				kind: 'face',
				pick: { body, face: bodyHit.faceIndex == null ? undefined : models.get(body)?.mesh.faces[bodyHit.faceIndex] },
			};
		}
		return undefined;
	}

	function projectViewportSegment(points: readonly [Point3, Point3], width: number, height: number): [Vector2, Vector2, number, number] | undefined {
		const [a, b] = points.map(point => new Vector3(...point).applyMatrix4(camera.matrixWorldInverse));
		const { near, far } = camera;
		const depthA = -a.z, depthB = -b.z;
		if (Math.max(depthA, depthB) < near || Math.min(depthA, depthB) > far) return;
		const clip = (from: Vector3, to: Vector3, depth: number, targetDepth: number) => {
			const visibleDepth = Math.max(near, Math.min(far, depth));
			return visibleDepth === depth ? from : from.clone().lerp(to, (visibleDepth - depth) / (targetDepth - depth));
		};
		const clippedA = clip(a, b, depthA, depthB);
		const clippedB = clip(b, a, depthB, depthA);
		const toScreen = (point: Vector3) => {
			point.applyMatrix4(camera.projectionMatrix);
			return new Vector2((point.x + 1) * width / 2, (1 - point.y) * height / 2);
		};
		const depth = [-clippedA.z, -clippedB.z] as const;
		return [toScreen(clippedA), toScreen(clippedB), ...depth];
	}

	function pickEdgeAt(x: number, y: number, radius: number): EdgePick | undefined {
		const rect = renderer.domElement.getBoundingClientRect();
		const pointer = new Vector2(x - rect.left, y - rect.top);
		camera.updateMatrixWorld();
		let nearest = radius * radius;
		let pick: EdgePick | undefined;
		for (const [body, { surface, mesh: { edgePoints, edgeOffsets }, edgeKeys }] of models) {
			if (!surface.visible) continue;
			for (const [i, edge] of edgeKeys.entries()) {
				if (!edge) continue;
				for (let j = edgeOffsets[i] + 1; j < edgeOffsets[i + 1]; j++) {
					const k = j * 3;
					const a: Point3 = [edgePoints[k - 3], edgePoints[k - 2], edgePoints[k - 1]];
					const b: Point3 = [edgePoints[k], edgePoints[k + 1], edgePoints[k + 2]];
					const screen = projectViewportSegment([a, b], rect.width, rect.height);
					if (!screen) continue;
					const [from, to, depthA, depthB] = screen;
					const delta = to.clone().sub(from);
					const lengthSquared = delta.lengthSq();
					const t = lengthSquared ? Math.max(0, Math.min(1, pointer.clone().sub(from).dot(delta) / lengthSquared)) : 0;
					const closest = from.addScaledVector(delta, t);
					const distance = closest.distanceToSquared(pointer);
					if (distance >= nearest) continue;
					const depth = 1 / ((1 - t) / depthA + t / depthB);
					const hit = pickSurfaceAt(closest.x + rect.left, closest.y + rect.top);
					const hitDepth = hit && -hit.point.applyMatrix4(camera.matrixWorldInverse).z;
					const pixelDepth = 2 * depth / (camera.projectionMatrix.elements[5] * rect.height);
					if (hitDepth !== undefined && hitDepth + pixelDepth * 2 < depth) continue;
					nearest = distance;
					pick = { body, edge };
				}
			}
		}
		return pick;
	}

	function appendEdge(positions: number[], mesh: ModelMesh, index: number): void {
		const { edgeOffsets, edgePoints } = mesh;
		for (let j = edgeOffsets[index] + 1; j < edgeOffsets[index + 1]; j++) {
			const k = j * 3;
			positions.push(...edgePoints.subarray(k - 3, k + 3));
		}
	}

	function paintEdges(line: LineSegments2, picks: readonly EdgePick[], chain = false): void {
		const positions: number[] = [];
		for (const pick of picks) {
			const model = models.get(pick.body);
			if (!model?.surface.visible) continue;
			const index = model.edgeKeys.findIndex(edge => edge && sameEdge(edge, pick.edge));
			if (index < 0) continue;
			appendEdge(positions, model.mesh, index);
		}
		if (chain) {
			for (const { body, indices } of filletAutomatic) {
				const model = models.get(body);
				if (model?.surface.visible) for (const index of indices) appendEdge(positions, model.mesh, index);
			}
		}
		line.visible = positions.length > 0;
		if (!line.visible) return;
		line.geometry.dispose();
		line.geometry = new LineSegmentsGeometry();
		line.geometry.setPositions(positions);
	}

	function syncEdgeHighlights(): void {
		const active = pickMode === 'select' || pickMode === 'edge';
		paintEdges(selectedEdgeLine, active ? selectedEdges : [], pickMode === 'edge');
		const hover = hoveredEdge;
		paintEdges(hoverEdgeLine, active && hover && !selectedEdges.some(edge => sameEdgePick(edge, hover)) ? [hover] : []);
	}

	function setEdgeSelection(next: readonly EdgePick[]): void {
		if (next.length === selectedEdges.length && next.every((edge, i) => sameEdgePick(edge, selectedEdges[i]))) return;
		selectedEdges = next;
		syncEdgeHighlights();
		render();
	}

	function pickAxisAt(x: number, y: number, radius: number, preferFace: boolean): { target: AxisPick; points?: [Point3, Point3] } | undefined {
		const source = preferFace ? 'face' : axisSource;
		const rect = renderer.domElement.getBoundingClientRect();
		const pointer = new Vector2(x - rect.left, y - rect.top);
		camera.updateMatrixWorld();
		let nearest = radius * radius;
		let line: { target: AxisPick; points: [Point3, Point3] } | undefined;
		for (const { data, group, axisLines } of source === 'face' ? [] : sketches.values()) {
			if (!group.visible) continue;
			for (const { id, points } of axisLines) {
				const screen = projectViewportSegment(points, rect.width, rect.height);
				if (!screen) continue;
				const [screenA, screenB] = screen;
				const offset = pointer.clone().sub(screenA);
				const delta = screenB.sub(screenA);
				const length = delta.lengthSq();
				const t = length > 0 ? Math.max(0, Math.min(1, offset.dot(delta) / length)) : 0;
				const distance = offset.distanceToSquared(delta.multiplyScalar(t));
				if (distance < nearest) {
					nearest = distance;
					line = { target: { kind: 'line', sketchId: data.id, line: id }, points };
				}
			}
		}
		if (source === 'line' || (line && nearest <= 16)) return line;

		const hit = pickSurfaceAt(x, y);
		if (!hit || hit.pick.face === undefined) return line;
		const model = models.get(hit.pick.body);
		const axis = model?.faceAxes[hit.pick.face];
		if (!axis) return line ?? { target: { kind: 'face', pick: hit.pick } };

		const edge = new Line3();
		const closest = new Vector3();
		let boundary: string | undefined;
		let distance = Infinity;
		for (const candidate of axis.boundary) {
			edge.start.set(...candidate.a);
			edge.end.set(...candidate.b);
			edge.closestPointToPoint(hit.point, true, closest);
			const next = closest.distanceToSquared(hit.point);
			if (next < distance) {
				distance = next;
				boundary = candidate.key;
			}
		}
		const size = model?.surface.geometry.boundingBox?.getSize(new Vector3()).length() ?? 0;
		return {
			target: { kind: 'face', pick: hit.pick, boundary },
			points: faceAxisSegment(axis, Math.max(10, size / 2), revolvePlane, boundary),
		};
	}

	function paintAxis(line: SVGLineElement, points: readonly [Point3, Point3] | undefined): void {
		const screen = points && projectViewportSegment(points, host.clientWidth, host.clientHeight);
		line.style.display = screen ? '' : 'none';
		if (!screen) return;
		const [a, b] = screen;
		line.setAttribute('x1', String(a.x));
		line.setAttribute('y1', String(a.y));
		line.setAttribute('x2', String(b.x));
		line.setAttribute('y2', String(b.y));
	}

	function makeOverlay(opacity: number) {
		const material = new MeshBasicMaterial({
			transparent: true, opacity, depthWrite: false,
			polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
		});
		const surface = new Mesh(new BufferGeometry(), material);
		surface.visible = false;
		surface.renderOrder = 1;
		const outline = new LineSegments2(new LineSegmentsGeometry(), faceOutlineMaterial);
		outline.visible = false;
		outline.renderOrder = 3;
		scene.add(surface, outline);
		return { surface, outline, signature: '' };
	}

	function samePick(a: BodyPick | undefined, b: BodyPick | undefined): boolean {
		return a?.body === b?.body && a?.face === b?.face;
	}

	function pointerNdc(x: number, y: number): Vector2 | undefined {
		const rect = renderer.domElement.getBoundingClientRect();
		if (!rect.width || !rect.height || x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return;
		return new Vector2((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
	}

	function pickOriginPlaneAt(x: number, y: number): DatumAxis | undefined {
		if (!originPlanes.visible) return;
		const pointer = pointerNdc(x, y);
		if (!pointer) return;
		syncOriginPlanes();
		raycaster.setFromCamera(pointer, camera);
		const hit = raycaster.intersectObjects(originPlaneLabels, false)[0]
			?? raycaster.intersectObjects(originPlaneMeshes, false)[0];
		return hit?.object.userData.axis as DatumAxis | undefined;
	}

	function pickSurfaceAt(x: number, y: number): { pick: BodyPick; point: Vector3 } | undefined {
		const pointer = pointerNdc(x, y);
		if (!pointer) return;
		const surfaces = [...models.values()].map(model => model.surface).filter(surface => surface.visible);
		camera.updateMatrixWorld();
		raycaster.setFromCamera(pointer, camera);
		const hit = raycaster.intersectObjects(surfaces, false)[0];
		if (!hit) return;
		const body = hit.object.userData.body as number;
		return {
			pick: { body, face: hit.faceIndex == null ? undefined : models.get(body)?.mesh.faces[hit.faceIndex] },
			point: hit.point,
		};
	}

	function pickAt(x: number, y: number): BodyPick | undefined {
		return pickSurfaceAt(x, y)?.pick;
	}

	function isSketchableFace(pick: BodyPick | undefined): boolean {
		return pick?.face !== undefined && Boolean(models.get(pick.body)?.sketchableFaces.has(pick.face));
	}

	function paintOverlays(overlay: typeof hoverOverlay, picks: readonly BodyPick[]): boolean {
		const groups: { model: NonNullable<ReturnType<typeof models.get>>; face: number; triangles: number[]; key: string }[] = [];
		for (const pick of picks) {
			const model = models.get(pick.body);
			if (pick.face === undefined || !model?.surface.visible) continue;
			const triangles = model.faceTriangles.get(pick.face);
			if (triangles?.length) groups.push({ model, face: pick.face, triangles, key: `${pick.body}:${pick.face}` });
		}
		const signature = groups.map(g => g.key).join(',');
		if (overlay.signature === signature) return false;
		const { surface, outline } = overlay;
		surface.geometry.dispose();
		surface.geometry = new BufferGeometry();
		surface.visible = groups.length > 0;
		outline.geometry.dispose();
		outline.geometry = new LineSegmentsGeometry();
		outline.visible = false;
		overlay.signature = signature;
		if (groups.length) {
			const totalTriangles = groups.reduce((sum, g) => sum + g.triangles.length, 0);
			const vertices = new Float32Array(totalTriangles * 9);
			const boundaries: Float32Array[] = [];
			let offset = 0;
			for (const { model, face, triangles } of groups) {
				const start = offset;
				const { indices, positions } = model.mesh;
				for (const index of triangles) {
					for (let i = 0; i < 3; i++) {
						const point = indices[index + i] * 3;
						vertices[offset++] = positions[point];
						vertices[offset++] = positions[point + 1];
						vertices[offset++] = positions[point + 2];
					}
				}
				let boundary = model.faceBoundaries.get(face);
				if (!boundary) {
					const geometry = new BufferGeometry();
					geometry.setAttribute('position', new BufferAttribute(vertices.subarray(start, offset), 3));
					boundary = boundaryPositions(geometry);
					model.faceBoundaries.set(face, boundary);
					geometry.dispose();
				}
				boundaries.push(boundary);
			}
			surface.geometry.setAttribute('position', new BufferAttribute(vertices, 3));
			const outlineVertices = new Float32Array(boundaries.reduce((sum, boundary) => sum + boundary.length, 0));
			offset = 0;
			for (const boundary of boundaries) {
				outlineVertices.set(boundary, offset);
				offset += boundary.length;
			}
			if (outlineVertices.length) {
				outline.geometry.setPositions(outlineVertices);
				outline.visible = true;
			}
		}
		return true;
	}

	function syncFaceHighlights(): boolean {
		const activeSelections: readonly BodyPick[] = pickMode === 'extrude'
			? (extrudeGizmo.getState()?.selectedFaces ?? [])
			: (pickMode === 'revolve' || pickMode === 'axis') ? revolveFaces : selection ? [selection] : [];
		const hoverActive = hovered && !activeSelections.some(entry => samePick(hovered, entry)) ? [hovered] : [];
		const hoverChanged = paintOverlays(hoverOverlay, hoverActive);
		const selectionChanged = paintOverlays(selectedOverlay, activeSelections);
		return hoverChanged || selectionChanged;
	}

	function clearHover(): void {
		hoverPosition = undefined;
		const lineChanged = hoveredLine !== undefined || hoveredEdge !== undefined;
		hoveredLine = undefined;
		hoveredEdge = undefined;
		syncEdgeHighlights();
		const planeChanged = hoveredPlane !== undefined;
		const profileChanged = hoveredProfile !== undefined;
		const arrowChanged = extrudeGizmo.setArrowHovered(false);
		hoveredPlane = undefined;
		hoveredProfile = undefined;
		hovered = undefined;
		if (planeChanged) syncOriginPlaneStyles();
		const profSync = syncProfileHighlights();
		syncCursor();
		if (syncFaceHighlights() || planeChanged || profileChanged || profSync || arrowChanged || lineChanged) render();
	}

	function scheduleHover(): void {
		if (pickMode === 'none' || extrudeGizmo.isDragging() || revolveGizmo.isDragging() || !hoverPosition || hoverFrame) return;
		hoverFrame = requestAnimationFrame(() => {
			hoverFrame = 0;
			if (pickMode === 'none' || extrudeGizmo.isDragging() || revolveGizmo.isDragging() || !hoverPosition) return;
			const { x, y, altKey } = hoverPosition;
			const previousPlane = hoveredPlane;
			const previousProfile = hoveredProfile;
			let arrowChanged = false;
			const previousLine = hoveredLine;
			const previousEdge = hoveredEdge;
			hoveredLine = undefined;
			hoveredEdge = undefined;
			if (pickMode === 'select' || pickMode === 'edge') hoveredEdge = pickEdgeAt(x, y, 9);
			if (pickMode === 'edge' || hoveredEdge) {
				hoveredPlane = hoveredProfile = hovered = undefined;
			} else if (pickMode === 'axis') {
				hoveredProfile = undefined;
				hoveredPlane = undefined;
				hovered = undefined;
				hoveredLine = pickAxisAt(x, y, 10, altKey)?.points;
			} else if (pickMode === 'sketch') {
				arrowChanged = extrudeGizmo.setArrowHovered(false);
				hoveredProfile = undefined;
				hoveredPlane = pickOriginPlaneAt(x, y);
				if (hoveredPlane) {
					hovered = undefined;
				} else {
					const candidate = pickAt(x, y);
					hovered = isSketchableFace(candidate) ? candidate : undefined;
				}
			} else {
				hoveredPlane = undefined;
				const ndc = pickMode === 'extrude' ? pointerNdc(x, y) : undefined;
				const overArrow = Boolean(ndc && extrudeGizmo.isArrowHit(ndc));
				arrowChanged = extrudeGizmo.setArrowHovered(overArrow);
				const target = overArrow ? undefined : pickModelTargetAt(x, y, pickMode === 'revolve' && altKey);
				const hit = target && (pickMode === 'select' || isTargetCompatibleWithExtrudePlane(target)) ? target : undefined;
				hoveredProfile = hit?.kind === 'profile' ? hit : undefined;
				hovered = hit?.kind === 'face' ? hit.pick : undefined;
			}
			const edgeChanged = previousEdge !== hoveredEdge && !(previousEdge && hoveredEdge && sameEdgePick(previousEdge, hoveredEdge));
			if (edgeChanged) syncEdgeHighlights();
			const lineChanged = Boolean(previousLine || hoveredLine || edgeChanged);
			const planeChanged = hoveredPlane !== previousPlane;
			const profileChanged = !sameProfilePick(hoveredProfile, previousProfile);
			if (planeChanged) syncOriginPlaneStyles();
			const profSync = syncProfileHighlights();
			syncCursor();
			if (syncFaceHighlights() || planeChanged || profileChanged || profSync || arrowChanged || lineChanged) render();
		});
	}

	host.addEventListener('pointerdown', event => {
		if (!event.isPrimary || pickMode !== 'extrude' || event.button !== 0 || event.target !== renderer.domElement) return;
		const ndc = pointerNdc(event.clientX, event.clientY);
		if (ndc && extrudeGizmo.beginArrowDrag(event, ndc)) {
			event.stopPropagation();
			event.preventDefault();
			renderer.domElement.setPointerCapture(event.pointerId);
			pointerStart = undefined;
			hovered = undefined;
			hoveredProfile = undefined;
			syncProfileHighlights();
			syncFaceHighlights();
			syncCursor();
			render();
		}
	}, { capture: true });

	renderer.domElement.addEventListener('pointerdown', event => {
		if (!event.isPrimary) return;
		clearHover();
		if (event.button === 0) pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
	});
	renderer.domElement.addEventListener('pointermove', event => {
		if (!event.isPrimary) return;
		if (extrudeGizmo.isDragging()) {
			const ndc = pointerNdc(event.clientX, event.clientY);
			if (ndc) extrudeGizmo.moveArrowDrag(event, ndc);
			return;
		}
		if (event.pointerType === 'touch') return;
		if (event.buttons) {
			clearHover();
			return;
		}
		hoverPosition = { x: event.clientX, y: event.clientY, altKey: event.altKey };
		scheduleHover();
	});
	renderer.domElement.addEventListener('pointerleave', () => {
		if (!extrudeGizmo.isDragging() && !revolveGizmo.isDragging()) clearHover();
	});
	renderer.domElement.addEventListener('pointercancel', event => {
		if (extrudeGizmo.endArrowDrag(event)) {
			if (renderer.domElement.hasPointerCapture(event.pointerId)) {
				renderer.domElement.releasePointerCapture(event.pointerId);
			}
			syncCursor();
			return;
		}
		pointerStart = undefined;
		clearHover();
	});
	renderer.domElement.addEventListener('pointerup', event => {
		if (extrudeGizmo.endArrowDrag(event)) {
			if (renderer.domElement.hasPointerCapture(event.pointerId)) {
				renderer.domElement.releasePointerCapture(event.pointerId);
			}
			if (event.pointerType !== 'touch' && !event.buttons) {
				hoverPosition = { x: event.clientX, y: event.clientY, altKey: event.altKey };
				scheduleHover();
			}
			syncCursor();
			return;
		}
		const start = pointerStart;
		pointerStart = undefined;
		if (event.pointerType !== 'touch' && !event.buttons) {
			hoverPosition = { x: event.clientX, y: event.clientY, altKey: event.altKey };
			scheduleHover();
		}
		if (pickMode === 'none' || !start || start.id !== event.pointerId) return;
		if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 4) {
			if (pickMode === 'sketch') {
				const axis = pickOriginPlaneAt(event.clientX, event.clientY);
				if (axis) {
					onSketchPick({ kind: 'plane', axis });
					return;
				}
				const bodyPick = pickAt(event.clientX, event.clientY);
				if (bodyPick) onSketchPick({ kind: 'face', pick: bodyPick });
			} else if (pickMode === 'axis') {
				const hit = pickAxisAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 10, event.altKey);
				if (hit) onAxisPick(hit.target);
			} else {
				if (pickMode === 'select' || pickMode === 'edge') {
					const edge = pickEdgeAt(event.clientX, event.clientY, event.pointerType === 'touch' ? 18 : 9);
					const additive = event.shiftKey || event.metaKey || event.ctrlKey;
					if (edge) {
						const mode = event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'add'
							: pickMode === 'edge' ? 'toggle' : 'replace';
						onEdgePick(edge, mode);
						return;
					}
					if (pickMode === 'edge' || (additive && selectedEdges.length)) return;
				}
				const target = pickModelTargetAt(event.clientX, event.clientY, pickMode === 'revolve' && event.altKey);
				if (pickMode === 'select') onSelect(target);
				else if (target) onProfilePick(target);
			}
		}
	});

	function render(): void {
		if (!host.clientWidth || !host.clientHeight) return;
		syncOriginPlanes();
		extrudeGizmo.sync();
		revolveGizmo.sync();
		revolvePreview.visible = pickMode !== 'axis' && !revolveGizmo.hasPreview() && revolvePreview.geometry.hasAttribute('position');
		// Render the tentative result in place, retaining the source body for picking.
		const originals: NonNullable<ReturnType<typeof models.get>>[] = [];
		for (const [id, preview] of filletPreviews) {
			const model = models.get(id);
			preview.surface.visible = preview.edges.visible = pickMode === 'edge' && Boolean(model?.surface.visible);
			if (model && preview.surface.visible) {
				originals.push(model);
				model.surface.visible = model.edges.visible = false;
			}
		}
		try {
			renderer.render(scene, camera);
		} finally {
			for (const model of originals) model.surface.visible = model.edges.visible = true;
		}
		paintAxis(axisLine, selectedAxis);
		paintAxis(hoverAxisLine, hoveredLine);
	}

	function contentBounds(): Box3 {
		const bounds = new Box3();
		for (const { surface } of models.values()) {
			if (surface.visible && surface.geometry.boundingBox) bounds.union(surface.geometry.boundingBox);
		}
		for (const { group, lines, construction, points } of sketches.values()) {
			if (!group.visible) continue;
			for (const primitive of [lines, construction, points]) {
				if (primitive.geometry.boundingBox) bounds.union(primitive.geometry.boundingBox);
			}
		}
		return bounds;
	}

	function syncDatumPlane(): void {
		if (!datumPlane) return;
		const bounds = contentBounds();
		const origin = new Vector3(...datumPlane.origin);
		const u = new Vector3(...datumPlane.x_dir);
		const v = new Vector3(...datumPlane.y_dir);
		const normal = new Vector3().crossVectors(u, v);
		const center = bounds.getCenter(new Vector3()).sub(origin);
		const size = bounds.isEmpty() ? 55 : Math.max(20, 1.1 * bounds.getSize(new Vector3()).length());
		datum.position.copy(origin).addScaledVector(u, center.dot(u)).addScaledVector(v, center.dot(v));
		datum.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(u, v, normal));
		datum.scale.set(size, size, 1);
	}

	function setDatumPlane(plane: SketchPlane | undefined): void {
		if (samePlane(datumPlane, plane)) return;
		datumPlane = plane;
		datum.visible = Boolean(plane);
		syncDatumPlane();
		render();
	}

	function resetGrid(): void {
		if (grid) {
			scene.remove(grid);
			grid.dispose();
		}
		const bounds = contentBounds();
		const center = bounds.getCenter(new Vector3());
		const size = bounds.isEmpty() ? 120 : Math.max(10, bounds.getSize(new Vector3()).length() * 2);
		const step = 10 ** Math.floor(Math.log10(size / 6));
		const divisions = Math.min(40, Math.max(6, Math.ceil(size / step)));
		grid = new GridHelper(step * divisions, divisions, theme.ui['border-strong'], theme.ui['border-color']);
		grid.rotation.x = Math.PI / 2;
		grid.position.set(center.x, center.y, -0.04);
		scene.add(grid);
	}

	function fit(): void {
		const bounds = contentBounds();
		if (datum.visible) bounds.expandByObject(datum);
		const center = bounds.getCenter(new Vector3());
		const extent = bounds.isEmpty() ? 60 : Math.max(1, bounds.getSize(new Vector3()).length());
		const verticalHalfAngle = Math.PI * camera.fov / 360;
		const limitingHalfAngle = Math.atan(Math.tan(verticalHalfAngle) * Math.min(1, camera.aspect));
		const distance = 0.66 * extent / Math.sin(limitingHalfAngle);
		camera.near = Math.max(0.001, extent / 1000);
		camera.far = Math.max(extent * 100, distance * 4);
		camera.updateProjectionMatrix();
		camera.position.copy(center).addScaledVector(new Vector3(1, -1.55, 1.06).normalize(), distance);
		controls.target.copy(center);
		controls.update();
		render();
	}

	controls.addEventListener('change', () => {
		render();
		scheduleHover();
	});
	const observer = new ResizeObserver(() => {
		const { clientWidth: width, clientHeight: height } = host;
		if (!width || !height) return;
		renderer.setSize(width, height);
		camera.aspect = width / height;
		camera.updateProjectionMatrix();
		render();
		scheduleHover();
	});
	observer.observe(host);
	setTheme(theme);
	fit();

	function releaseModels(keep?: ReadonlySet<number>): void {
		for (const [id, { surface, edges }] of models) {
			if (keep?.has(id)) continue;
			scene.remove(surface, edges);
			surface.geometry.dispose();
			edges.geometry.dispose();
			models.delete(id);
		}
		hovered = undefined;
		hoveredEdge = undefined;
		syncFaceHighlights();
		syncEdgeHighlights();
	}

	function clear(): void {
		releaseModels();
		syncDatumPlane();
		resetGrid();
		render();
	}

	function update(bodies: DisplayBody[], refit: boolean): void {
		releaseModels(new Set(bodies.filter(body => !body.mesh).map(body => body.id)));
		for (const { id, mesh, faces, faceAxes, edges: edgeKeys } of bodies) {
			if (!mesh) continue;
			const geometry = new BufferGeometry();
			geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
			geometry.setIndex(new BufferAttribute(mesh.indices, 1));
			geometry.computeBoundingBox();
			const surface = new Mesh(geometry, material);
			surface.visible = bodiesVisible && !hiddenBodies.has(id);
			surface.userData.body = id;
			const edges = new LineSegments(new EdgesGeometry(geometry, 24), edgeMaterial);
			edges.visible = surface.visible;
			edges.renderOrder = 2;
			const faceTriangles = new Map<number, number[]>();
			mesh.faces.forEach((face, triangle) => {
				const group = faceTriangles.get(face);
				if (group) group.push(triangle * 3);
				else faceTriangles.set(face, [triangle * 3]);
			});
			const sketchableFaces = new Set<number>();
			faces.forEach((face, index) => {
				if (face) sketchableFaces.add(index);
			});
			models.set(id, { surface, edges, mesh, faceTriangles, faceBoundaries: new Map(), sketchableFaces, faceAxes, edgeKeys });
			scene.add(surface, edges);
		}
		syncSelection();
		syncEdgeHighlights();
		syncDatumPlane();
		resetGrid();
		if (refit) fit();
		else render();
		scheduleHover();
	}

	function disposeSketch(view: NonNullable<ReturnType<typeof sketches.get>>): void {
		scene.remove(view.group);
		view.lines.geometry.dispose();
		view.construction.geometry.dispose();
		view.points.geometry.dispose();
		for (const { mesh, outline } of view.profiles) {
			mesh.geometry.dispose();
			outline?.geometry.dispose();
		}
	}

	function makeSketch(data: DisplaySketch) {
		const { origin, x_dir: x, y_dir: y } = data.plane;
		function append(buffer: number[], [u, v]: Coordinates): void {
			buffer.push(origin[0] + u * x[0] + v * y[0], origin[1] + u * x[1] + v * y[1], origin[2] + u * x[2] + v * y[2]);
		}
		function makeGeometry(positions: number[]): BufferGeometry {
			const geometry = new BufferGeometry();
			geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
			geometry.computeBoundingBox();
			return geometry;
		}
		const linePositions: number[] = [], dashedPositions: number[] = [], pointPositions: number[] = [];
		function addPath(points: Coordinates[], construction: boolean): void {
			const buffer = construction ? dashedPositions : linePositions;
			for (let i = 1; i < points.length; i++) {
				const a = points[i - 1], b = points[i];
				if (!a.every(Number.isFinite) || !b.every(Number.isFinite)) continue;
				append(buffer, a);
				append(buffer, b);
			}
		}
		for (const path of data.drawing.paths) addPath(path.points, path.construction);
		const constructionEdges = new Set(data.constructionEdges);
		for (const edge of data.projection?.edges ?? []) addPath(edge.points, constructionEdges.has(edge.key));
		for (const point of data.drawing.points) append(pointPositions, point);
		const lines = new LineSegments(makeGeometry(linePositions), sketchLines);
		const construction = new LineSegments(makeGeometry(dashedPositions), sketchConstruction).computeLineDistances();
		const points = new Points(makeGeometry(pointPositions), sketchPoints);
		const profiles: SketchRegionView[] = [];
		for (const region of data.regions ?? []) {
			const geom = profileToWorldGeometry(data.plane, region.profile);
			if (!geom) continue;
			const mesh = new Mesh(geom, profileIdleMaterial);
			mesh.userData = { sketchId: data.id, regionIndex: region.index };
			mesh.visible = pickMode === 'extrude';
			mesh.renderOrder = 2;
			profiles.push({ index: region.index, mesh });
		}
		const group = new Group();
		group.add(lines, construction, points, ...profiles.map(profile => profile.mesh));
		scene.add(group);
		const axisLines = data.projectionError ? [] : [...sketchAxisLines(data.drawing, data.projection)].map(([id, [a, b]]) => ({
			id, points: [sketchPoint(data.plane, a), sketchPoint(data.plane, b)] as [Point3, Point3],
		}));
		return { data, group, lines, construction, points, profiles, axisLines };
	}

	function updateSketches(drawings: DisplaySketch[]): void {
		const wasEmpty = !models.size && contentBounds().isEmpty();
		const live = new Set(drawings.map(drawing => drawing.id));
		let changed = false;
		for (const [id, view] of sketches) {
			if (live.has(id)) continue;
			disposeSketch(view);
			sketches.delete(id);
			changed = true;
		}
		for (const drawing of drawings) {
			const view = sketches.get(drawing.id);
			if (view?.data.drawing === drawing.drawing && samePlane(view.data.plane, drawing.plane)
				&& view.data.projection === drawing.projection && view.data.constructionEdges === drawing.constructionEdges
				&& view.data.regions === drawing.regions && view.data.projectionError === drawing.projectionError) continue;
			if (view) disposeSketch(view);
			sketches.set(drawing.id, makeSketch(drawing));
			changed = true;
		}
		if (!changed) return;
		syncVisibility();
		syncSelection();
		syncDatumPlane();
		if (wasEmpty && !contentBounds().isEmpty()) {
			resetGrid();
			fit();
		} else {
			render();
		}
	}

	function syncVisibility(): void {
		for (const [id, { surface, edges }] of models) {
			surface.visible = bodiesVisible && !hiddenBodies.has(id);
			edges.visible = surface.visible;
		}
		for (const [id, { group }] of sketches) group.visible = sketchesVisible && !hiddenSketches.has(id);
	}

	function setVisibility(bodies: boolean, sketches: boolean, bodiesHidden: ReadonlySet<number>, sketchesHidden: ReadonlySet<number>): void {
		bodiesVisible = bodies;
		sketchesVisible = sketches;
		hiddenBodies = bodiesHidden;
		hiddenSketches = sketchesHidden;
		syncVisibility();
		syncFaceHighlights();
		syncEdgeHighlights();
		syncDatumPlane();
		render();
		scheduleHover();
	}

	function syncSelection(): void {
		for (const [id, { surface, edges }] of models) {
			const bodySelected = pickMode !== 'extrude' && id === selection?.body && selection.face === undefined;
			surface.material = bodySelected ? selectedMaterial : material;
			edges.material = bodySelected ? selectedBodyEdges : edgeMaterial;
		}
		syncFaceHighlights();
		syncProfileHighlights();
		for (const [id, { lines, construction, points }] of sketches) {
			const selected = id === selectedSketch;
			lines.material = selected ? highlightedLines : sketchLines;
			construction.material = selected ? highlightedConstruction : sketchConstruction;
			points.material = selected ? highlightedPoints : sketchPoints;
			lines.renderOrder = construction.renderOrder = points.renderOrder = selected ? 4 : 3;
		}
	}

	function setSelection(pick: BodyPick | undefined, sketch: number | undefined, mode: ViewportPickMode, regions: SketchRegionSelection | undefined): void {
		if (samePick(selection, pick) && sketch === selectedSketch && mode === pickMode && selectedRegions === regions) return;
		selection = pick;
		selectedSketch = sketch;
		selectedRegions = regions;
		if (mode === 'axis' || pickMode === 'axis') hovered = undefined;
		pickMode = mode;
		originPlanes.visible = mode === 'sketch';
		if (mode !== 'sketch') hoveredPlane = undefined;
		if (mode !== 'extrude') extrudeGizmo.setArrowHovered(false);
		if (mode !== 'extrude' && mode !== 'revolve' && mode !== 'select') hoveredProfile = undefined;
		if (mode !== 'axis') hoveredLine = undefined;
		if (mode !== 'edge' && mode !== 'select') hoveredEdge = undefined;
		if (mode === 'none' || mode === 'edge') hovered = undefined;
		syncEdgeHighlights();
		if ((mode === 'sketch' || mode === 'extrude') && !isSketchableFace(hovered)) hovered = undefined;
		syncOriginPlaneStyles();
		syncSelection();
		syncCursor();
		render();
		scheduleHover();
	}

	function setExtrudeGizmo(state: ExtrudeGizmoState | undefined): void {
		extrudeGizmo.setState(state);
		syncSelection();
		syncCursor();
		render();
	}

	function syncRevolvePreviewColor(): void {
		const isCut = Boolean(revolveGizmo.getState()?.isCut);
		revolvePreview.material.color.set(isCut ? theme.ui['cad-red'] : theme.canvas.primary);
	}

	function setRevolveGizmo(state: RevolveGizmoState | undefined): void {
		revolveGizmo.setState(state);
		syncRevolvePreviewColor();
		syncCursor();
		render();
	}

	function setAxisPickSource(source: AxisPickSource): void {
		axisSource = source;
		scheduleHover();
	}

	function setRevolveSelection(profiles: readonly ProfilePick[], faces: readonly BodyPick[], axis?: readonly [Point3, Point3], plane?: SketchPlane): void {
		revolveProfiles = profiles;
		revolveFaces = faces;
		revolvePlane = plane;
		selectedAxis = axis;
		syncSelection();
		render();
	}

	function setFilletPreview(
		bodies: readonly { id: number; mesh: ModelMesh }[] = [],
		tangent: readonly { body: number; indices: number[] }[] = [],
	): void {
		if (!bodies.length && !filletPreviews.size && !filletAutomatic.length) return;
		filletAutomatic = tangent;
		for (const { surface, edges } of filletPreviews.values()) {
			scene.remove(surface, edges);
			surface.geometry.dispose();
			edges.geometry.dispose();
		}
		filletPreviews.clear();
		for (const { id, mesh } of bodies) {
			const geometry = new BufferGeometry();
			geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
			geometry.setIndex(new BufferAttribute(mesh.indices, 1));
			const surface = new Mesh(geometry, material);
			const edges = new LineSegments(new EdgesGeometry(geometry, 24), edgeMaterial);
			edges.renderOrder = 2;
			scene.add(surface, edges);
			filletPreviews.set(id, { surface, edges });
		}
		syncEdgeHighlights();
		render();
	}

	function setRevolvePreview(mesh: ModelMesh | undefined): void {
		revolvePreview.geometry.dispose();
		revolvePreview.geometry = new BufferGeometry();
		if (mesh) {
			revolvePreview.geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
			revolvePreview.geometry.setIndex(new BufferAttribute(mesh.indices, 1));
		}
		render();
	}

	function setTheme(value: Theme): void {
		theme = value;
		scene.background = new Color(theme.canvas.background);
		const dark = theme.colorScheme === 'dark';
		material.color.set(dark ? '#557f9e' : '#8eb3d4');
		edgeMaterial.color.set(dark ? '#a5c6df' : '#294966');
		selectedMaterial.color.set(theme.canvas.selected);
		selectedBodyEdges.color.set(theme.canvas.primary);
		hoverOverlay.surface.material.color.set(dark ? '#ffdd82' : '#f3b63f');
		selectedOverlay.surface.material.color.set(dark ? '#ffcb4f' : '#e5a11b');
		faceOutlineMaterial.color.set(dark ? '#fff0c4' : '#704508');
		hoverEdgeLine.material.color.set(dark ? '#ffd078' : '#c7770b');
		selectedEdgeLine.material.color.set(theme.canvas.primary);
		profileIdleMaterial.color.set(theme.canvas.primary);
		profileHoverMaterial.color.set(dark ? '#ffab86' : '#ff996d');
		profileSelectedMaterial.color.set(dark ? '#ff854f' : '#ff7639');
		profileOutlineMaterial.color.set(dark ? '#ffd0aa' : '#812c16');
		datumFill.material.color.set(theme.canvas.primary);
		datumOutline.material.color.set(theme.canvas.primary);
		const planeColors: Record<DatumAxis, string> = {
			XY: theme.ui['cad-blue'],
			XZ: theme.ui['cad-green'],
			YZ: theme.ui['cad-red'],
		};
		for (const view of originPlaneViews) {
			const color = planeColors[view.axis];
			view.fillMaterial.color.set(color);
			view.outlineMaterial.color.set(color);
			view.labelMaterial.map?.dispose();
			view.labelMaterial.map = makePlaneLabelTexture(view.axis, color, theme.canvas.background);
			view.labelMaterial.needsUpdate = true;
		}
		syncOriginPlaneStyles();
		extrudeGizmo.setTheme(theme);
		revolveGizmo.setTheme(theme);
		syncRevolvePreviewColor();
		for (const paint of [sketchLines, sketchConstruction, sketchPoints]) paint.color.set(theme.canvas.primary);
		for (const paint of [highlightedLines, highlightedConstruction, highlightedPoints]) paint.color.set(theme.canvas.selected);
		resetGrid();
		render();
	}

	return { clear, fit, update, updateSketches, setSelection, setExtrudeGizmo, setRevolveGizmo, setAxisPickSource, setRevolveSelection, setRevolvePreview, setFilletPreview, setEdgeSelection, setVisibility, setDatumPlane, setTheme };
}
