import { Plane, Raycaster, Vector2, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { getSplinePreviewStrokeAttrs, SNAP_GRID_ATTRS, SPLINE_CHECKMARK_CIRCLE_ATTRS, SPLINE_CHECKMARK_PATH_ATTRS, SPLINE_PREVIEW_GUIDE_ATTRS, SPLINE_PREVIEW_VERTEX_ATTRS } from '../../vendor/svg-sketcher/src/canvas/styles';
import { createSvgCircle, createSvgLine, createSvgPath, createSvgRect } from '../../vendor/svg-sketcher/src/canvas/svg';
import { Vec2 } from '../../vendor/svg-sketcher/src/math/vector';
import { createAngleGizmo } from './angleGizmo';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import { planeNormal, type ConstructionGeometry, type ConstructionHandle, type Segment } from './construction';
import { sketchPoint, type Point3, type SketchPlane } from './modelProtocol';
import { splinePoint, type SplinePlace } from './splineCurve';
import type { SplineHandle } from './splineHandleGizmo';

export interface ConstructionDisplay {
	id: number;
	name: string;
	geometry: ConstructionGeometry;
	selected: boolean;
	reference?: boolean;
}

/** A spline that is drawn or edited in the view. */
export interface SplineDrawing {
	points: readonly Point3[];
	selected?: number;
	/** The spline with one more point at its end; absent while clicks add no points. */
	extended?: (point: Point3) => ConstructionGeometry | undefined;
	/** Whether a click on the first point closes it. */
	closable: boolean;
	/** The handle of the selected point. */
	handle?: SplineHandle;
}

/** From the last point to the middle of the checkmark that finishes a spline, as in a sketch. */
const finishOffset = new Vector2(20, -12);
const finishRadius = 11;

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

/** How far along the segment, from 0 to 1, it is nearest to the point. */
function nearestOnSegment(point: Vector2, a: Vector2, b: Vector2): number {
	const ab = b.clone().sub(a);
	return ab.lengthSq() ? Math.min(1, Math.max(0, point.clone().sub(a).dot(ab) / ab.lengthSq())) : 0;
}

function segmentDistance(point: Vector2, a: Vector2, b: Vector2): number {
	return point.distanceTo(a.clone().lerp(b, nearestOnSegment(point, a, b)));
}

function planeCorners(plane: SketchPlane, size: number): Point3[] {
	return [sketchPoint(plane, [-size, -size]), sketchPoint(plane, [size, -size]),
		sketchPoint(plane, [size, size]), sketchPoint(plane, [-size, size])];
}

export function createConstructionGizmo(host: HTMLElement, getCamera: () => ViewportCamera, controls: OrbitControls<ViewportCamera>) {
	const svg = svgElement('svg', { class: 'mircad-construction-gizmo', 'aria-hidden': 'true' });
	const geometryLayer = svgElement('g');
	const markerLayer = svgElement('g');
	/** Apart from the rest, as it has the colors of the sketcher. */
	const splineLayer = svgElement('svg', { class: 'mircad-spline-drawing', 'aria-hidden': 'true' });
	const dialLayer = svgElement('svg', { class: 'mircad-revolve-gizmo', 'aria-hidden': 'true' });
	svg.append(geometryLayer, markerLayer);
	host.append(svg, splineLayer, dialLayer);
	let items: readonly ConstructionDisplay[] = [];
	let preview: ConstructionGeometry | undefined;
	let handle: ConstructionHandle | undefined;
	let markers: readonly Point3[] = [];
	let selectedPoints: readonly Point3[] = [];
	let hover: Point3 | undefined;
	let gridSnap = false;
	let spline: SplineDrawing | undefined;
	/** The spline up to the pointer, and the pointer's place. */
	let splineTip: { point: Point3; geometry?: ConstructionGeometry } | undefined;
	let hoveredFitPoint: number | undefined;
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

	/** The parts of a line through points that are on screen. */
	function screenLines(points: readonly Point3[]): Vector2[][] {
		const lines: Vector2[][] = [[]];
		for (const point of points) {
			const dot = toScreen(point);
			if (dot) lines[lines.length - 1].push(dot);
			else if (lines[lines.length - 1].length) lines.push([]);
		}
		return lines.filter(line => line.length > 1);
	}

	const curveLines = ({ path }: Extract<ConstructionGeometry, { kind: 'curve' }>) => screenLines(path.outline().map(({ point }) => point));

	/** Where the checkmark that finishes the spline is, once there is a spline to finish. */
	function finishMark(): Vector2 | undefined {
		if (!spline?.extended || !preview) return;
		return toScreen(spline.points[spline.points.length - 1])?.add(finishOffset);
	}

	/** Draws the spline in the look that the sketcher gives one while it is drawn. */
	function addSpline({ points, selected }: SplineDrawing): void {
		const shown = splineTip?.geometry ?? preview;
		if (shown?.kind === 'curve') for (const line of curveLines(shown)) {
			createSvgPath(`M ${line.map(({ x, y }) => `${x} ${y}`).join(' L ')}`, getSplinePreviewStrokeAttrs(), splineLayer);
		}
		const last = points.length ? toScreen(points[points.length - 1]) : undefined;
		const tip = splineTip && toScreen(splineTip.point);
		if (last && tip) createSvgLine(last, tip, SPLINE_PREVIEW_GUIDE_ATTRS, splineLayer);
		for (const [index, point] of points.entries()) {
			const dot = toScreen(point);
			if (!dot) continue;
			createSvgCircle(dot, index === hoveredFitPoint ? 6 : index === selected ? 4.5 : 3, SPLINE_PREVIEW_VERTEX_ATTRS, splineLayer);
		}
		const mark = finishMark();
		if (!mark) return;
		createSvgCircle(mark, finishRadius, SPLINE_CHECKMARK_CIRCLE_ATTRS, splineLayer);
		createSvgPath(`M ${mark.x - 4} ${mark.y} L ${mark.x - 1} ${mark.y + 3.5} L ${mark.x + 4.5} ${mark.y - 3.5}`, SPLINE_CHECKMARK_PATH_ATTRS, splineLayer);
	}

	function addGeometry(geometry: ConstructionGeometry, active: boolean, name?: string, reference = false): void {
		const group = svgElement('g', { class: `construction-geometry${geometry.kind === 'curve' ? ' construction-curve' : ''}${active ? ' active' : ''}${reference ? ' construction-reference' : ''}` });
		if (geometry.kind === 'plane') {
			const corners = planeCorners(geometry.plane, planeSize(geometry.plane)).map(toScreen);
			if (corners.every(point => point !== undefined)) {
				group.append(svgElement('polygon', { points: corners.map(pointText).join(' ') }));
			}
		} else if (geometry.kind === 'axis') {
			const [a, b] = axisEndpoints(geometry.points).map(toScreen);
			if (a && b) group.append(svgElement('polyline', { points: [a, b].map(pointText).join(' ') }));
		} else if (geometry.kind === 'curve') {
			for (const line of curveLines(geometry)) group.append(svgElement('polyline', { points: line.map(pointText).join(' ') }));
		} else {
			const dot = toScreen(geometry.point);
			if (dot) group.append(svgElement('circle', { cx: String(dot.x), cy: String(dot.y), r: active ? '5' : '4' }));
		}
		if (name && active) {
			const point = toScreen(geometry.kind === 'plane' ? geometry.plane.origin : geometry.kind === 'axis' ? geometry.points[0]
				: geometry.kind === 'curve' ? geometry.path.outline()[0].point : geometry.point);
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
		if (!items.length && !externalGhost && !preview && !markers.length && !selectedPoints.length && !hover && !spline && !splineLayer.hasChildNodes() && !geometryLayer.hasChildNodes()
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
		if (preview && !spline) addGeometry(preview, true);
		markerLayer.replaceChildren();
		splineLayer.replaceChildren();
		if (spline) addSpline(spline);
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
				distance = segmentDistance(cursor, a, b);
			} else if (geometry.kind === 'curve') {
				distance = Math.min(...curveLines(geometry).flatMap(line => line.slice(1).map((end, i) => segmentDistance(cursor, line[i], end))), Infinity);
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

	function cursorAt(x: number, y: number): Vector2 {
		const rect = host.getBoundingClientRect();
		return new Vector2(x - rect.left, y - rect.top);
	}

	/** Which point of the drawn spline is under the pointer. */
	function pickFitPoint(x: number, y: number, radius: number): number | undefined {
		const cursor = cursorAt(x, y);
		let nearest = radius, index: number | undefined;
		for (const [at, point] of (spline?.points ?? []).entries()) {
			const distance = toScreen(point)?.distanceTo(cursor);
			if (distance === undefined || distance >= nearest) continue;
			nearest = distance;
			index = at;
		}
		return index;
	}

	/** The place on the drawn spline that is under the pointer. */
	function pickSplineCurve(x: number, y: number, radius: number): SplinePlace | undefined {
		if (preview?.kind !== 'curve') return;
		const cursor = cursorAt(x, y);
		const { curve } = preview;
		const steps = 32;
		let nearest = radius, place: SplinePlace | undefined;
		for (const segment of curve.keys()) {
			let from = toScreen(splinePoint(curve, segment, 0));
			for (let i = 1; i <= steps; i++) {
				const to = toScreen(splinePoint(curve, segment, i / steps));
				const distance = from && to ? segmentDistance(cursor, from, to) : Infinity;
				if (distance < nearest) {
					nearest = distance;
					place = { segment, point: splinePoint(curve, segment, (i - 1 + nearestOnSegment(cursor, from!, to!)) / steps) };
				}
				from = to;
			}
		}
		return place;
	}

	return {
		sync, pick, toScreen, pickFitPoint, pickSplineCurve,
		/** Whether the pointer is over the checkmark that finishes the spline. */
		overFinish: (x: number, y: number): boolean => (finishMark()?.distanceTo(cursorAt(x, y)) ?? Infinity) <= finishRadius + 1,
		setSpline: (next: SplineDrawing | undefined) => {
			spline = next;
			splineTip = undefined;
			hoveredFitPoint = undefined;
		},
		/** Runs the drawn spline up to the pointer. */
		setSplineTip: (point: Point3 | undefined) => {
			splineTip = point && spline?.extended ? { point, geometry: spline.extended(point) } : undefined;
		},
		setHoveredFitPoint: (index: number | undefined) => { hoveredFitPoint = index; },
		fitPoints: (selected: boolean): Point3[] => items.flatMap(({ geometry, selected: active }): Point3[] => {
			if (selected && !active) return [];
			if (geometry.kind === 'plane') return planeCorners(geometry.plane, planeSize(geometry.plane));
			if (geometry.kind === 'axis') return [...axisEndpoints(geometry.points)];
			if (geometry.kind === 'curve') return geometry.path.outline().map(({ point }) => point);
			const point = new Vector3(...geometry.point);
			const padding = Math.max(extent * 0.04, 1);
			return [point.clone().addScalar(-padding).toArray(), point.addScalar(padding).toArray()];
		}),
		setVisible: (visible: boolean) => {
			svg.style.display = splineLayer.style.display = visible ? '' : 'none';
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
