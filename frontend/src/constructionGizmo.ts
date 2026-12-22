import { Plane, Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { SNAP_GRID_ATTRS } from '../../vendor/svg-sketcher/src/canvas/styles';
import { createSvgRect } from '../../vendor/svg-sketcher/src/canvas/svg';
import { Vec2 } from '../../vendor/svg-sketcher/src/math/vector';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import { planeNormal, type ConstructionGeometry, type ConstructionHandle, type Segment } from './construction';
import { VIEWPORT_STYLES } from './styles';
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

/** The angle a handle is turned by: an arc from where it is measured to where it is now. */
function angleArc(handle: ConstructionHandle, center: Vector2, radius: number, toScreen: (point: Point3) => Vector2 | undefined): SVGElement[] {
	if (!handle.from || handle.angle === undefined || !Number.isFinite(handle.angle)) return [];
	const origin = new Vector3(...handle.origin), direction = new Vector3(...handle.direction), from = new Vector3(...handle.from);
	const turn = handle.angle % 360 * Math.PI / 180;
	const steps = Math.max(1, Math.ceil(Math.abs(turn) / (Math.PI / 24)));
	const arc = Array.from({ length: steps + 1 }, (_, i) =>
		toScreen(from.clone().applyAxisAngle(direction, turn * i / steps).multiplyScalar(radius).add(origin).toArray()));
	if (!arc.every(point => point !== undefined)) return [];
	const line = (to: Vector2, cls: string) => svgElement('line', { class: cls, x1: String(center.x), y1: String(center.y), x2: String(to.x), y2: String(to.y) });
	const zero = line(arc[0], 'construction-angle-zero');
	return turn ? [svgElement('polyline', { class: 'construction-angle-arc', points: arc.map(pointText).join(' ') }),
		zero, line(arc[steps], 'construction-angle-side')] : [zero];
}

export function createConstructionGizmo(host: HTMLElement, getCamera: () => ViewportCamera, controls: OrbitControls<ViewportCamera>) {
	const svg = svgElement('svg', { class: 'mircad-construction-gizmo', 'aria-hidden': 'true' });
	const geometryLayer = svgElement('g');
	const markerLayer = svgElement('g');
	const handleLayer = svgElement('g');
	svg.append(geometryLayer, markerLayer, handleLayer);
	host.append(svg);
	let items: readonly ConstructionDisplay[] = [];
	let preview: ConstructionGeometry | undefined;
	let handles: readonly ConstructionHandle[] = [];
	let markers: readonly Point3[] = [];
	let selectedPoints: readonly Point3[] = [];
	let hover: Point3 | undefined;
	let gridSnap = false;
	let extent = 1;
	let hoveredId: number | undefined;
	let externalHoveredId: number | undefined;
	let externalGhost: ConstructionDisplay | undefined;
	let onDrag: ((index: number, amount: number, start: boolean) => void) | undefined;
	let drag: { id: number; move: (event: PointerEvent) => void } | undefined;
	const ray = new Raycaster();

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

	function startDrag(event: PointerEvent, handle: ConstructionHandle, screenAxis: Vector2): void {
		if (event.button !== 0 || !event.isPrimary || drag || !onDrag) return;
		event.preventDefault();
		event.stopPropagation();
		const callback = onDrag;
		const start = new Vector2(event.clientX, event.clientY);
		const origin = new Vector3(...handle.origin);
		const direction = new Vector3(...handle.direction);
		const angularPlane = new Plane().setFromNormalAndCoplanarPoint(direction, origin);
		const rotateVector = (event: PointerEvent) => pointerRay(event).intersectPlane(angularPlane, new Vector3())?.sub(origin).normalize();
		const exactAngle = Math.abs(pointerRay(event).direction.dot(direction)) > 0.15;
		let previous = exactAngle ? rotateVector(event) : undefined;
		let angle = 0;
		drag = {
			id: event.pointerId,
			move: next => {
				const delta = new Vector2(next.clientX, next.clientY).sub(start);
				let amount: number;
				const current = exactAngle ? rotateVector(next) : undefined;
				if (current && previous) {
					angle += Math.atan2(direction.dot(previous.clone().cross(current)), previous.dot(current)) * 180 / Math.PI;
					previous = current;
					amount = angle;
				} else {
					amount = delta.dot(screenAxis) * 0.8;
				}
				callback(handle.index, amount, false);
			},
		};
		controls.enabled = false;
		svg.setPointerCapture(event.pointerId);
		callback(handle.index, 0, true);
	}

	function finishDrag(): void {
		if (!drag) return;
		const { id } = drag;
		drag = undefined;
		controls.enabled = true;
		if (svg.hasPointerCapture(id)) svg.releasePointerCapture(id);
	}

	svg.addEventListener('pointermove', event => {
		if (drag?.id === event.pointerId) drag.move(event);
	});
	for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
		svg.addEventListener(type, event => {
			if (drag?.id === event.pointerId) finishDrag();
		});
	}

	function addHandle(handle: ConstructionHandle): void {
		if (!toScreen(handle.origin)) return;
		const scale = scaleAt(handle.origin);
		const origin = new Vector3(...handle.origin);
		const direction = new Vector3(...handle.direction);
		const radial = new Vector3(...handle.radial);
		const radius = VIEWPORT_STYLES.gizmos.arc.constructionRadiusPx * scale;
		const circlePoint = (angle: number) => toScreen(radial.clone().applyAxisAngle(direction, angle).multiplyScalar(radius).add(origin).toArray());
		const ring = Array.from({ length: 49 }, (_, index) => circlePoint(index * Math.PI / 24));
		if (!ring.every(point => point !== undefined)) return;
		const tip = ring[0];
		const center = toScreen(handle.origin)!;
		const screenAxis = ring[1].clone().sub(tip).normalize();
		if (!screenAxis.lengthSq()) screenAxis.set(0, -1);
		const group = svgElement('g', { class: 'construction-handle' });
		const x = String(tip.x), y = String(tip.y);
		group.append(
			svgElement('polyline', { class: 'construction-angle-ring', points: ring.map(pointText).join(' ') }),
			...angleArc(handle, center, radius, toScreen),
			svgElement('circle', { cx: x, cy: y, r: '5' }),
		);
		const hit = svgElement('circle', { class: 'construction-handle-hit', cx: x, cy: y, r: '12' });
		hit.addEventListener('pointerdown', event => startDrag(event, handle, screenAxis));
		const title = svgElement('title');
		title.textContent = handle.label;
		hit.append(title);
		const text = svgElement('text', { x: String(tip.x + 8), y: String(tip.y - 8) });
		text.textContent = handle.angle === undefined ? handle.label : `${handle.label} ${Math.round(handle.angle * 100) / 100}°`;
		group.append(hit, text);
		handleLayer.append(group);
	}

	function sync(size: () => number): void {
		if (host.clientHeight < 1) return;
		if (!items.length && !externalGhost && !preview && !markers.length && !selectedPoints.length && !hover && !geometryLayer.hasChildNodes()
			&& !markerLayer.hasChildNodes() && !handleLayer.hasChildNodes()) return;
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

		handleLayer.replaceChildren();
		for (const handle of handles) addHandle(handle);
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
			if (!visible) finishDrag();
		},
		setItems: (next: readonly ConstructionDisplay[]) => { items = next; },
		setPreview: (next: ConstructionGeometry | undefined, nextHandles: readonly ConstructionHandle[], callback?: typeof onDrag) => {
			preview = next;
			handles = nextHandles;
			onDrag = callback;
			if (!next) finishDrag();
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
