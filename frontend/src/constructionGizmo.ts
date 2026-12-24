import { Plane, Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { SNAP_GRID_ATTRS } from '../../vendor/svg-sketcher/src/canvas/styles';
import { createSvgRect } from '../../vendor/svg-sketcher/src/canvas/svg';
import { Vec2 } from '../../vendor/svg-sketcher/src/math/vector';
import { createAngleGizmo } from './angleGizmo';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import { planeNormal, type ConstructionGeometry, type ConstructionHandle, type Segment } from './construction';
import { sketchPoint, type Point3, type SketchPlane } from './modelProtocol';

export interface ConstructionDisplay {
	id: number;
	name: string;
	geometry: ConstructionGeometry;
	selected: boolean;
	reference?: boolean;
}

function svgElement<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
	const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
	for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
	return el;
}

function pointText(point: Vector2): string {
	return `${point.x},${point.y}`;
}

function samePoint(a: Point3, b: Point3): boolean {
	const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
	return dx * dx + dy * dy + dz * dz < 1e-12;
}

function planeCorners(plane: SketchPlane, size: number): Point3[] {
	return [sketchPoint(plane, [-size, -size]), sketchPoint(plane, [size, -size]),
		sketchPoint(plane, [size, size]), sketchPoint(plane, [-size, size])];
}

export function createConstructionGizmo(host: HTMLElement, getCamera: () => ViewportCamera, controls: OrbitControls<ViewportCamera>) {
	const svg = svgElement('svg', { class: 'mircad-construction-gizmo', 'aria-hidden': 'true' });
	const geometryLayer = svgElement('g');
	const markerLayer = svgElement('g');
	const dialLayer = svgElement('svg', { class: 'mircad-revolve-gizmo', 'aria-hidden': 'true' });
	svg.append(geometryLayer, markerLayer);
	host.append(svg, dialLayer);
	let items: readonly ConstructionDisplay[] = [];
	let preview: ConstructionGeometry | undefined;
	let handle: ConstructionHandle | undefined;
	let markers: readonly Point3[] = [];
	let selectedPoints: readonly Point3[] = [];
	let hover: Point3 | undefined;
	let gridSnap = false;
	let extent = 1;
	let hoveredId: number | undefined;
	let externalHoveredId: number | undefined;
	let externalGhost: ConstructionDisplay | undefined;
	let onTurn: ((index: number, angle: number) => void) | undefined;
	const ray = new Raycaster();
	const dial = createAngleGizmo(dialLayer, host, getCamera, controls, {
		onChange: angle => { if (handle) onTurn?.(handle.index, angle); },
		onStateChange: syncDial,
	});

	function toScreen(value: Point3): Vector2 | undefined {
		const projected = new Vector3(...value).project(getCamera());
		if (!Number.isFinite(projected.x) || !Number.isFinite(projected.y) || Math.abs(projected.z) > 1) return;
		return new Vector2((projected.x + 1) * host.clientWidth / 2, (1 - projected.y) * host.clientHeight / 2);
	}

	function pointerRay(event: { clientX: number; clientY: number }) {
		const rect = host.getBoundingClientRect();
		ray.setFromCamera(new Vector2((event.clientX - rect.left) * 2 / rect.width - 1, 1 - (event.clientY - rect.top) * 2 / rect.height), getCamera());
		return ray.ray;
	}

	function scaleAt(point: Point3): number {
		return worldPerPixelAt(getCamera(), new Vector3(...point), host.clientHeight);
	}

	function planeSize(plane: SketchPlane): number {
		return Math.max(extent * 0.21, 26 * scaleAt(plane.origin));
	}

	function axisEndpoints(points: Segment): Segment {
		const a = new Vector3(...points[0]), b = new Vector3(...points[1]);
		const center = a.clone().lerp(b, 0.5);
		const size = Math.max(a.distanceTo(b) / 2, extent * 0.35, 38 * scaleAt(center.toArray()));
		const direction = b.sub(a).normalize();
		return [center.clone().addScaledVector(direction, -size).toArray(), center.addScaledVector(direction, size).toArray()];
	}

	function addGeometry(geometry: ConstructionGeometry, active: boolean, name?: string, reference = false): void {
		const group = svgElement('g', { class: `construction-geometry${active ? ' active' : ''}${reference ? ' construction-reference' : ''}` });
		if (geometry.kind === 'plane') {
			const corners = planeCorners(geometry.plane, planeSize(geometry.plane)).map(toScreen);
			if (corners.every(point => point !== undefined)) {
				group.append(svgElement('polygon', { points: corners.map(pointText).join(' ') }));
			}
		} else if (geometry.kind === 'axis') {
			const [a, b] = axisEndpoints(geometry.points).map(toScreen);
			if (a && b) group.append(svgElement('polyline', { points: [a, b].map(pointText).join(' ') }));
		} else {
			const dot = toScreen(geometry.point);
			if (dot) group.append(svgElement('circle', { cx: String(dot.x), cy: String(dot.y), r: active ? '5' : '4' }));
		}
		if (name && active) {
			const point = toScreen(geometry.kind === 'plane' ? geometry.plane.origin : geometry.kind === 'axis' ? geometry.points[0] : geometry.point);
			if (point) {
				const label = svgElement('text', { x: String(point.x + 9), y: String(point.y - 9) });
				label.textContent = name;
				group.append(label);
			}
		}
		geometryLayer.append(group);
	}

	function syncDial(): void {
		if (!handle) return dial.update(undefined);
		const zero = new Vector3(...handle.from);
		dial.update({
			center: new Vector3(...handle.origin),
			zero,
			quarter: new Vector3(...handle.direction).cross(zero),
			handles: [{ value: handle.angle }],
		});
	}

	function sync(size: () => number): void {
		if (host.clientHeight < 1) return;
		if (!items.length && !externalGhost && !preview && !markers.length && !selectedPoints.length && !hover && !geometryLayer.hasChildNodes()
			&& !markerLayer.hasChildNodes()) return;
		getCamera().updateMatrixWorld();
		extent = size();
		geometryLayer.replaceChildren();
		let ghostDrawn = false;
		for (const item of items) {
			if (externalGhost && item.id === externalGhost.id) ghostDrawn = true;
			addGeometry(item.geometry, item.selected || item.id === hoveredId || item.id === externalHoveredId || Boolean(item.reference), item.name, item.reference);
		}
		if (externalGhost && !ghostDrawn) addGeometry(externalGhost.geometry, true, externalGhost.name, false);
		if (preview) addGeometry(preview, true);
		markerLayer.replaceChildren();
		const drawn: Point3[] = [];
		const addDot = (point: Point3, r: string, cls: string) => {
			if ((hover && samePoint(point, hover)) || drawn.some(existing => samePoint(existing, point))) return;
			const dot = toScreen(point);
			if (!dot) return;
			drawn.push(point);
			markerLayer.append(svgElement('circle', { cx: String(dot.x), cy: String(dot.y), r, class: cls }));
		};
		for (const marker of markers) if (!selectedPoints.some(point => samePoint(point, marker))) addDot(marker, '3.5', '');
		for (const point of selectedPoints) addDot(point, '5.5', 'construction-selected-point');
		if (hover) {
			const dot = toScreen(hover);
			if (dot) {
				if (gridSnap) createSvgRect(new Vec2(dot.x - 5, dot.y - 5), new Vec2(10, 10), { ...SNAP_GRID_ATTRS, rx: 1 }, markerLayer);
				else markerLayer.append(svgElement('circle', {
					cx: String(dot.x), cy: String(dot.y), r: '6',
					class: selectedPoints.some(point => samePoint(point, hover!)) ? 'construction-selected-point active' : 'active',
				}));
			}
		}

		syncDial();
	}

	function pick(x: number, y: number, kind: ConstructionGeometry['kind'], exclude: ReadonlySet<number>, radius: number): number | undefined {
		const rect = host.getBoundingClientRect();
		const cursor = new Vector2(x - rect.left, y - rect.top);
		let nearest = kind === 'plane' ? Infinity : radius;
		let id: number | undefined;
		for (const entry of items) {
			if (entry.geometry.kind !== kind || exclude.has(entry.id)) continue;
			const { geometry } = entry;
			let distance: number;
			if (geometry.kind === 'plane') {
				const normal = planeNormal(geometry.plane);
				const origin = new Vector3(...geometry.plane.origin);
				const plane = new Plane().setFromNormalAndCoplanarPoint(normal, origin);
				const pointer = pointerRay({ clientX: x, clientY: y });
				const hit = pointer.intersectPlane(plane, new Vector3());
				if (!hit) continue;
				const local = hit.clone().sub(origin);
				const size = planeSize(geometry.plane);
				if (Math.abs(local.dot(new Vector3(...geometry.plane.x_dir))) > size
					|| Math.abs(local.dot(new Vector3(...geometry.plane.y_dir))) > size) continue;
				distance = hit.distanceTo(pointer.origin);
			} else if (geometry.kind === 'axis') {
				const [a, b] = axisEndpoints(geometry.points).map(toScreen);
				if (!a || !b) continue;
				const ab = b.sub(a);
				const t = ab.lengthSq() ? Math.min(1, Math.max(0, cursor.clone().sub(a).dot(ab) / ab.lengthSq())) : 0;
				distance = cursor.distanceTo(a.addScaledVector(ab, t));
			} else {
				const p = toScreen(geometry.point);
				if (!p) continue;
				distance = cursor.distanceTo(p);
			}
			if (distance < nearest) {
				nearest = distance;
				id = entry.id;
			}
		}
		return id;
	}

	return {
		sync, pick, toScreen,
		fitPoints: (selected: boolean): Point3[] => items.flatMap(({ geometry, selected: active }): Point3[] => {
			if (selected && !active) return [];
			if (geometry.kind === 'plane') return planeCorners(geometry.plane, planeSize(geometry.plane));
			if (geometry.kind === 'axis') return [...axisEndpoints(geometry.points)];
			const point = new Vector3(...geometry.point);
			const padding = Math.max(extent * 0.04, 1);
			return [point.clone().addScalar(-padding).toArray(), point.addScalar(padding).toArray()];
		}),
		setVisible: (visible: boolean) => {
			svg.style.display = visible ? '' : 'none';
			if (!visible) dial.update(undefined);
		},
		setItems: (next: readonly ConstructionDisplay[]) => { items = next; },
		setPreview: (next: ConstructionGeometry | undefined, nextHandle?: ConstructionHandle, callback?: typeof onTurn) => {
			preview = next;
			handle = nextHandle;
			onTurn = callback;
			if (!handle) dial.update(undefined);
		},
		setSelectedPoints: (next: readonly Point3[]) => { selectedPoints = next; },
		setExternalHover: (id?: number, ghost?: ConstructionDisplay) => {
			externalHoveredId = id;
			externalGhost = ghost;
		},
		setMarkers: (next: readonly Point3[], highlighted?: Point3, id?: number, isGridSnap = false) => {
			markers = next;
			hover = highlighted;
			hoveredId = id;
			gridSnap = isGridSnap;
		},
	};
}
