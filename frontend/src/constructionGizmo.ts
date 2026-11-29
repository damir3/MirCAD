import { Plane, Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { projectedAxisInView, worldPerPixelAt, type ViewportCamera } from './camera';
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

function planeCorners(plane: SketchPlane, size: number): Point3[] {
	return [sketchPoint(plane, [-size, -size]), sketchPoint(plane, [size, -size]),
		sketchPoint(plane, [size, size]), sketchPoint(plane, [-size, size])];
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
	let extent = 1;
	let hoveredId: number | undefined;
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

	function startDrag(event: PointerEvent, handle: ConstructionHandle, screenAxis: Vector2, scale: number): void {
		if (event.button !== 0 || !event.isPrimary || drag || !onDrag) return;
		event.preventDefault();
		event.stopPropagation();
		const callback = onDrag;
		const start = new Vector2(event.clientX, event.clientY);
		const origin = new Vector3(...handle.origin);
		const direction = new Vector3(...handle.direction);
		const angularPlane = handle.radial ? new Plane().setFromNormalAndCoplanarPoint(direction, origin) : undefined;
		const rotateVector = (event: PointerEvent) => angularPlane && pointerRay(event).intersectPlane(angularPlane, new Vector3())?.sub(origin).normalize();
		const exactAngle = angularPlane && Math.abs(pointerRay(event).direction.dot(direction)) > 0.15;
		let previous = exactAngle ? rotateVector(event) : undefined;
		let angle = 0;
		drag = {
			id: event.pointerId,
			move: next => {
				const delta = new Vector2(next.clientX, next.clientY).sub(start);
				let amount = delta.dot(screenAxis) * scale;
				if (handle.radial) {
					const current = exactAngle ? rotateVector(next) : undefined;
					if (current && previous) {
						angle += Math.atan2(direction.dot(previous.clone().cross(current)), previous.dot(current)) * 180 / Math.PI;
						previous = current;
						amount = angle;
					} else {
						amount = delta.dot(screenAxis) * 0.8;
					}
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

	function addHandle(handle: ConstructionHandle, axisLabels: Vector2[]): void {
		const center = toScreen(handle.origin);
		if (!center) return;
		const scale = scaleAt(handle.origin);
		const origin = new Vector3(...handle.origin);
		const direction = new Vector3(...handle.direction);
		const group = svgElement('g', { class: 'construction-handle' });
		if (handle.color) group.style.color = handle.color;
		let tip: Vector2;
		let screenAxis: Vector2;
		let movementScale = scale;
		let shaftHit: SVGPolylineElement | undefined;
		if (handle.radial) {
			const radial = new Vector3(...handle.radial);
			const radius = VIEWPORT_STYLES.gizmos.arc.constructionRadiusPx * scale;
			const circlePoint = (angle: number) => toScreen(radial.clone().applyAxisAngle(direction, angle).multiplyScalar(radius).add(origin).toArray());
			const ring = Array.from({ length: 49 }, (_, index) => circlePoint(index * Math.PI / 24));
			if (!ring.every(point => point !== undefined)) return;
			group.append(svgElement('polyline', { class: 'construction-angle-ring', points: ring.map(pointText).join(' ') }));
			tip = ring[0];
			screenAxis = ring[1].clone().sub(tip).normalize();
			if (!screenAxis.lengthSq()) screenAxis.set(0, -1);
		} else {
			const style = VIEWPORT_STYLES.gizmos.arrow;
			const projected = projectedAxisInView(getCamera(), origin, direction);
			const delta = new Vector2(projected.x, -projected.y);
			const length = delta.length();
			if (handle.worldAxis && length < 1e-8) return;
			const fallback = !handle.worldAxis && length < 0.05;
			screenAxis = fallback ? new Vector2(0, -1) : delta.normalize();
			movementScale = fallback ? scale : scale / Math.max(length, 0.05);
			tip = center.clone().addScaledVector(screenAxis, style.lengthPx);
			const base = tip.clone().addScaledVector(screenAxis, -style.coneLengthPx);
			const shaft = [center, base].map(pointText).join(' ');
			const fullShaft = [center, tip].map(pointText).join(' ');
			const cross = new Vector2(-screenAxis.y, screenAxis.x).multiplyScalar(style.coneRadiusPx);
			const arrow = [tip, base.clone().add(cross), base.sub(cross)].map(pointText).join(' ');
			group.append(
				svgElement('polyline', { class: 'construction-shaft-outline', points: shaft }),
				svgElement('polygon', { class: 'construction-arrow-outline', points: arrow }),
				svgElement('polyline', { points: shaft }),
				svgElement('polygon', { points: arrow }),
			);
			shaftHit = svgElement('polyline', { class: 'construction-shaft-hit', points: fullShaft });
			group.append(shaftHit);
		}
		const x = String(tip.x), y = String(tip.y);
		if (handle.radial) group.append(svgElement('circle', { cx: x, cy: y, r: '5' }));
		const hit = svgElement('circle', { class: 'construction-handle-hit', cx: x, cy: y, r: '12' });
		const onPointerDown = (event: PointerEvent) => startDrag(event, handle, screenAxis, movementScale);
		hit.addEventListener('pointerdown', onPointerDown);
		shaftHit?.addEventListener('pointerdown', onPointerDown);
		group.append(hit);
		if (handle.showLabel !== false) {
			const title = svgElement('title');
			title.textContent = handle.label;
			hit.append(title);
			const label = new Vector2(tip.x + 8, tip.y - 8);
			if (handle.worldAxis) {
				while (axisLabels.some(other => other.distanceToSquared(label) < 16 * 16)) label.y += 17;
				axisLabels.push(label);
			}
			const text = svgElement('text', { x: String(label.x), y: String(label.y) });
			text.textContent = handle.label;
			if (handle.worldAxis) {
				text.classList.add('construction-axis-label');
				text.addEventListener('pointerdown', onPointerDown);
			}
			group.append(text);
		}
		handleLayer.append(group);
	}

	function sync(size: () => number): void {
		if (host.clientHeight < 1) return;
		if (!items.length && !preview && !markers.length && !selectedPoints.length && !geometryLayer.hasChildNodes()
			&& !markerLayer.hasChildNodes() && !handleLayer.hasChildNodes()) return;
		getCamera().updateMatrixWorld();
		extent = size();
		geometryLayer.replaceChildren();
		for (const item of items) addGeometry(item.geometry, item.selected || item.id === hoveredId || Boolean(item.reference), item.name, item.reference);
		if (preview) addGeometry(preview, true);
		markerLayer.replaceChildren();
		for (const marker of markers) {
			const dot = toScreen(marker);
			if (dot) markerLayer.append(svgElement('circle', {
				cx: String(dot.x), cy: String(dot.y), r: marker === hover ? '6' : '3.5',
				class: marker === hover ? 'active' : '',
			}));
		}
		for (const point of selectedPoints) {
			const dot = toScreen(point);
			if (dot) markerLayer.append(svgElement('circle', {
				cx: String(dot.x), cy: String(dot.y), r: '5.5', class: 'construction-selected-point',
			}));
		}

		handleLayer.replaceChildren();
		const axisLabels: Vector2[] = [];
		for (const handle of handles) addHandle(handle, axisLabels);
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
		setItems: (next: readonly ConstructionDisplay[]) => { items = next; },
		setPreview: (next: ConstructionGeometry | undefined, nextHandles: readonly ConstructionHandle[], callback?: typeof onDrag) => {
			preview = next;
			handles = nextHandles;
			onDrag = callback;
			if (!next) finishDrag();
		},
		setSelectedPoints: (next: readonly Point3[]) => { selectedPoints = next; },
		setMarkers: (next: readonly Point3[], highlighted?: Point3, id?: number) => {
			markers = next;
			hover = highlighted;
			hoveredId = id;
		},
	};
}
