import {
	BufferAttribute, BufferGeometry, DoubleSide, EdgesGeometry, Group,
	LineBasicMaterial, LineSegments, Mesh, MeshPhysicalMaterial, Path,
	Raycaster, Scene, Shape, ShapeGeometry, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { cameraDirectionFrom, worldPerPixelAt, type ViewportCamera } from './camera';
import type { Operation, Point3, SketchPlane } from './modelProtocol';
import { revolutionAngles, type RevolveDirection } from './project';
import type { Profile } from './sketchProtocol';
import { loopToPoints2D, profilesCentroid2D } from './extrudeGizmo';
import { operationColor, resolveColor, VIEWPORT_STYLES } from './styles';

export const REVOLVE_TICK_ANGLES = [
	0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180,
	195, 210, 225, 240, 255, 270, 285, 300, 315, 330, 345,
] as const;

const REVOLVE_RADIUS_PX = VIEWPORT_STYLES.gizmos.arc.revolveRadiusPx;
const REVOLVE_SNAP_STEP_DEG = 15;
const REVOLVE_SNAP_THRESHOLD_DEG = 3.5;
const MIN_POSITIVE_ANGLE = 1;
const HANDLE_COLLIDE_DEG = 14;
const HANDLE_SPLIT_PX = 12;
const ARC_STEP_DEG = 5;
const PREVIEW_STEP_DEG = 6;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface RevolveGizmoState {
	plane: SketchPlane;
	profiles: readonly Profile[];
	axisPoints: readonly [Point3, Point3];
	direction: RevolveDirection;
	angle: number;
	angle2: number;
	operation: Operation;
	previewBlocked?: boolean;
}

export interface RevolveGizmoCallbacks {
	onAngleChange: (angle: number, angle2: number, commit: boolean) => void;
	requestRender: () => void;
}

interface CircleBasis {
	center: Vector3;
	axisOrigin: Vector3;
	axisDir: Vector3;
	uDir: Vector3;
	vDir: Vector3;
}

interface HandleElements {
	side: 1 | 2;
	radialLine: SVGLineElement;
	handleHit: SVGCircleElement;
	handleDot: SVGCircleElement;
	pillGroup: SVGGElement;
	pillBg: SVGRectElement;
	pillText: SVGTextElement;
}

interface HandleRuntime {
	visible: boolean;
	sign: 1 | -1;
	minAngle: number;
	maxAngle: number;
	value: number;
	signedDeg: number;
	pillX: number;
	pillY: number;
	pillW: number;
	pillH: number;
}

interface DragSession {
	side: 1 | 2;
	pointerId: number;
	accumulated: number;
	lastRawDeg: number | undefined;
	lastClientX: number;
	lastClientY: number;
	target: Element;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string>): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG_NS, tag);
	if (attrs) {
		for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
	}
	return el;
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function wrapDeltaDeg(delta: number): number {
	let wrapped = ((delta + 180) % 360 + 360) % 360 - 180;
	if (wrapped === -180 && delta > 0) wrapped = 180;
	return wrapped;
}

function snapRevolveAngle(rawDeg: number, minAngle: number, maxAngle: number, disableSnap: boolean): { angle: number; snapped: boolean } {
	const clamped = clamp(rawDeg, minAngle, maxAngle);
	if (!disableSnap) {
		const nearest = Math.round(clamped / REVOLVE_SNAP_STEP_DEG) * REVOLVE_SNAP_STEP_DEG;
		if (nearest >= minAngle - 1e-6 && nearest <= maxAngle + 1e-6 && Math.abs(clamped - nearest) <= REVOLVE_SNAP_THRESHOLD_DEG) {
			return { angle: nearest === 0 ? 0 : nearest, snapped: true };
		}
	}
	const rounded = clamp(Math.round(clamped * 2) / 2, minAngle, maxAngle);
	return { angle: rounded === 0 ? 0 : rounded, snapped: false };
}

function isAngleSnapped(angle: number, minAngle: number, maxAngle: number): boolean {
	const nearest = Math.round(angle / REVOLVE_SNAP_STEP_DEG) * REVOLVE_SNAP_STEP_DEG;
	return nearest >= minAngle - 1e-6 && nearest <= maxAngle + 1e-6 && Math.abs(angle - nearest) < 0.05;
}

function formatAngle(angle: number): string {
	const rounded = Math.round(angle * 10) / 10;
	const clean = rounded === 0 ? 0 : rounded;
	const text = Number.isInteger(clean) ? String(clean) : clean.toFixed(1);
	return `${text}°`;
}

function signedArea2D(pts: readonly [number, number][]): number {
	let area = 0;
	for (let i = 0; i < pts.length; i++) {
		const a = pts[i], b = pts[(i + 1) % pts.length];
		area += a[0] * b[1] - b[0] * a[1];
	}
	return 0.5 * area;
}

function orientRing(pts: [number, number][], ccw: boolean): [number, number][] {
	const area = signedArea2D(pts);
	if ((area >= 0) === ccw) return pts;
	return [...pts].reverse();
}

function ringsToShapeGeometry(outer: readonly [number, number][], holes: readonly (readonly [number, number][])[]): ShapeGeometry | undefined {
	if (outer.length < 3) return undefined;
	const shape = new Shape(outer.map(([x, y]) => new Vector2(x, y)));
	for (const hole of holes) {
		if (hole.length >= 3) shape.holes.push(new Path(hole.map(([x, y]) => new Vector2(x, y))));
	}
	return new ShapeGeometry(shape);
}

function computeBasis(plane: SketchPlane, profiles: readonly Profile[], axisPoints: readonly [Point3, Point3]): CircleBasis | undefined {
	const axisOrigin = new Vector3(...axisPoints[0]);
	const axisDir = new Vector3(...axisPoints[1]).sub(axisOrigin);
	const axisLen = axisDir.length();
	if (axisLen < 1e-8) return undefined;
	axisDir.divideScalar(axisLen);

	const { origin, x_dir: x, y_dir: y } = plane;
	const toWorld = ([u, v]: readonly [number, number]): Vector3 => new Vector3(
		origin[0] + u * x[0] + v * y[0],
		origin[1] + u * x[1] + v * y[1],
		origin[2] + u * x[2] + v * y[2],
	);

	const centroid3D = toWorld(profilesCentroid2D(profiles));
	const tCentroid = centroid3D.clone().sub(axisOrigin).dot(axisDir);
	const center = axisOrigin.clone().addScaledVector(axisDir, tCentroid);

	let furthestRadial: Vector3 | undefined;
	let furthestRadialSq = 0;
	for (const profile of profiles) {
		for (const pt2 of loopToPoints2D(profile.outer)) {
			const offset = toWorld(pt2).sub(axisOrigin);
			const t = offset.dot(axisDir);
			const radial = offset.clone().addScaledVector(axisDir, -t);
			const rSq = radial.lengthSq();
			if (rSq > furthestRadialSq) {
				furthestRadialSq = rSq;
				furthestRadial = radial;
			}
		}
	}

	const centroidRadial = centroid3D.clone().sub(center);
	let uDir: Vector3;
	if (centroidRadial.lengthSq() > 1e-10) {
		uDir = centroidRadial.normalize();
	} else if (furthestRadial && furthestRadialSq > 1e-10) {
		uDir = furthestRadial.clone().normalize();
	} else {
		const planeNormal = new Vector3(...x).cross(new Vector3(...y));
		const candidate = new Vector3().crossVectors(axisDir, planeNormal);
		if (candidate.lengthSq() > 1e-10) {
			uDir = candidate.normalize();
		} else {
			const fallback = Math.abs(axisDir.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
			uDir = new Vector3().crossVectors(axisDir, fallback).normalize();
		}
	}

	const vDir = new Vector3().crossVectors(axisDir, uDir).normalize();
	return { center, axisOrigin, axisDir, uDir, vDir };
}

interface RevolveVertex {
	bx: number; by: number; bz: number;
	rx: number; ry: number; rz: number;
	tx: number; ty: number; tz: number;
	rSq: number;
}

function buildRevolvePreviewGeometry(
	plane: SketchPlane,
	profiles: readonly Profile[],
	basis: CircleBasis,
	startAngleDeg: number,
	sweepAngleDeg: number,
): BufferGeometry | undefined {
	if (sweepAngleDeg < 1e-4 || !profiles.length) return undefined;

	const ox = plane.origin[0], oy = plane.origin[1], oz = plane.origin[2];
	const ux = plane.x_dir[0], uy = plane.x_dir[1], uz = plane.x_dir[2];
	const vx = plane.y_dir[0], vy = plane.y_dir[1], vz = plane.y_dir[2];
	const ax = basis.axisOrigin.x, ay = basis.axisOrigin.y, az = basis.axisOrigin.z;
	const adx = basis.axisDir.x, ady = basis.axisDir.y, adz = basis.axisDir.z;

	const decompose = (u: number, v: number): RevolveVertex => {
		const px = ox + u * ux + v * vx;
		const py = oy + u * uy + v * vy;
		const pz = oz + u * uz + v * vz;
		const dx = px - ax, dy = py - ay, dz = pz - az;
		const h = dx * adx + dy * ady + dz * adz;
		const bx = ax + h * adx, by = ay + h * ady, bz = az + h * adz;
		const rx = dx - h * adx, ry = dy - h * ady, rz = dz - h * adz;
		const tx = ady * rz - adz * ry;
		const ty = adz * rx - adx * rz;
		const tz = adx * ry - ady * rx;
		return { bx, by, bz, rx, ry, rz, tx, ty, tz, rSq: rx * rx + ry * ry + rz * rz };
	};

	const isFull = sweepAngleDeg >= 359.999;
	const segments = Math.max(8, Math.ceil(sweepAngleDeg / PREVIEW_STEP_DEG));
	const startRad = startAngleDeg * Math.PI / 180;
	const sweepRad = sweepAngleDeg * Math.PI / 180;
	const cosTable = new Float64Array(segments + 1);
	const sinTable = new Float64Array(segments + 1);
	for (let k = 0; k <= segments; k++) {
		const rad = isFull && k === segments ? startRad : startRad + sweepRad * (k / segments);
		cosTable[k] = Math.cos(rad);
		sinTable[k] = Math.sin(rad);
	}

	const positions: number[] = [];
	const pushRotated = (v: RevolveVertex, cos: number, sin: number) => {
		positions.push(
			v.bx + v.rx * cos + v.tx * sin,
			v.by + v.ry * cos + v.ty * sin,
			v.bz + v.rz * cos + v.tz * sin,
		);
	};

	for (const profile of profiles) {
		const outer = orientRing(loopToPoints2D(profile.outer), true);
		if (outer.length < 3) continue;
		const holes = profile.holes.map(hole => orientRing(loopToPoints2D(hole), false)).filter(h => h.length >= 3);

		for (const ring of [outer, ...holes]) {
			const verts = ring.map(([u, v]) => decompose(u, v));
			const count = verts.length;
			for (let i = 0; i < count; i++) {
				const a = verts[i];
				const b = verts[(i + 1) % count];
				const aOnAxis = a.rSq < 1e-10;
				const bOnAxis = b.rSq < 1e-10;
				if (aOnAxis && bOnAxis) continue;
				for (let k = 0; k < segments; k++) {
					const c0 = cosTable[k], s0 = sinTable[k];
					const c1 = cosTable[k + 1], s1 = sinTable[k + 1];
					if (aOnAxis) {
						pushRotated(a, c0, s0);
						pushRotated(b, c0, s0);
						pushRotated(b, c1, s1);
					} else if (bOnAxis) {
						pushRotated(a, c0, s0);
						pushRotated(b, c0, s0);
						pushRotated(a, c1, s1);
					} else {
						pushRotated(a, c0, s0);
						pushRotated(b, c0, s0);
						pushRotated(b, c1, s1);
						pushRotated(a, c0, s0);
						pushRotated(b, c1, s1);
						pushRotated(a, c1, s1);
					}
				}
			}
		}

		if (!isFull) {
			const capGeom = ringsToShapeGeometry(outer, holes);
			if (capGeom) {
				const pos = capGeom.getAttribute('position');
				const idx = capGeom.getIndex();
				if (idx) {
					const capVerts: RevolveVertex[] = new Array(pos.count);
					for (let i = 0; i < pos.count; i++) {
						capVerts[i] = decompose(pos.getX(i), pos.getY(i));
					}
					const arr = idx.array;
					const cStart = cosTable[0], sStart = sinTable[0];
					const cEnd = cosTable[segments], sEnd = sinTable[segments];
					for (let i = 0; i < arr.length; i += 3) {
						const i0 = arr[i], i1 = arr[i + 1], i2 = arr[i + 2];
						pushRotated(capVerts[i0], cStart, sStart);
						pushRotated(capVerts[i2], cStart, sStart);
						pushRotated(capVerts[i1], cStart, sStart);
						pushRotated(capVerts[i0], cEnd, sEnd);
						pushRotated(capVerts[i1], cEnd, sEnd);
						pushRotated(capVerts[i2], cEnd, sEnd);
					}
				}
				capGeom.dispose();
			}
		}
	}

	if (!positions.length) return undefined;
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
	geometry.computeVertexNormals();
	return geometry;
}

export function createRevolveGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: RevolveGizmoCallbacks,
) {
	let state: RevolveGizmoState | undefined;
	let basis: CircleBasis | undefined;
	let drag: DragSession | undefined;
	let currentTheme: Theme | undefined;
	let previewSignature = '';
	let currentRadius3D = 1;
	let previewHeld = false;
	let heldOperation: Operation = 'new';
	const hoveredSide: Record<1 | 2, boolean> = { 1: false, 2: false };

	// Instant 60 FPS 3D Revolve Preview mesh (fill + feature edges, matching extrudeGizmo)
	const previewFillMaterial = new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial,
		side: DoubleSide,
		polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
	});
	const previewEdgeMaterial = new LineBasicMaterial({
		transparent: true, opacity: VIEWPORT_STYLES.previews.revolve.edgeOpacity, depthWrite: false, toneMapped: false,
	});
	const previewMesh = new Mesh(new BufferGeometry(), previewFillMaterial);
	const previewEdges = new LineSegments(new BufferGeometry(), previewEdgeMaterial);
	previewMesh.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
	previewEdges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
	const previewGroup = new Group();
	previewGroup.visible = false;
	previewGroup.add(previewMesh, previewEdges);
	scene.add(previewGroup);

	// Single 3D-projected SVG circle with 1 or 2 handles
	const svg = svgEl('svg', { class: 'mircad-revolve-gizmo', 'aria-hidden': 'true' });
	const gizmoRoot = svgEl('g');
	const trackArc = svgEl('path', { class: 'mircad-taper-track' });
	const sweepArc = svgEl('path', { class: 'mircad-taper-sweep' });
	const trackHit = svgEl('path', { class: 'mircad-taper-hit' });
	const zeroLine = svgEl('line', { class: 'mircad-revolve-zero' });
	const centerDot = svgEl('circle', { class: 'mircad-revolve-center', r: String(VIEWPORT_STYLES.gizmos.arc.centerDotRadiusPx) });
	const ticksGroup = svgEl('g');
	const ticks = REVOLVE_TICK_ANGLES.map(angle => {
		const major = angle % 90 === 0;
		const medium = !major && angle % 45 === 0;
		const cls = major ? 'mircad-taper-tick major' : medium ? 'mircad-taper-tick medium' : 'mircad-taper-tick';
		const line = svgEl('line', { class: cls });
		ticksGroup.append(line);
		return { angle, line };
	});

	function createHandleElements(side: 1 | 2): HandleElements {
		const radialLine = svgEl('line', { class: `mircad-taper-radial mircad-revolve-radial-${side}` });
		const handleHit = svgEl('circle', { class: `mircad-taper-handle-hit mircad-revolve-handle-hit-${side}`, r: '16' });
		const handleDot = svgEl('circle', { class: `mircad-taper-handle mircad-revolve-handle-${side}`, r: String(VIEWPORT_STYLES.gizmos.arc.handleRadiusPx) });
		const pillGroup = svgEl('g', { class: `mircad-gizmo-pill mircad-revolve-pill-${side}` });
		const pillBg = svgEl('rect', { rx: '4', ry: '4' });
		const pillText = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
		pillGroup.append(pillBg, pillText);
		return { side, radialLine, handleHit, handleDot, pillGroup, pillBg, pillText };
	}

	const handles: Record<1 | 2, HandleElements> = {
		1: createHandleElements(1),
		2: createHandleElements(2),
	};

	gizmoRoot.append(
		trackArc,
		sweepArc,
		zeroLine,
		handles[2].radialLine,
		handles[1].radialLine,
		centerDot,
		ticksGroup,
		trackHit,
		handles[2].handleHit,
		handles[2].handleDot,
		handles[1].handleHit,
		handles[1].handleDot,
		handles[2].pillGroup,
		handles[1].pillGroup,
	);
	svg.append(gizmoRoot);
	svg.style.display = 'none';
	host.append(svg);

	const runtimes: Record<1 | 2, HandleRuntime> = {
		1: { visible: false, sign: 1, minAngle: -360, maxAngle: 360, value: 360, signedDeg: 360, pillX: 0, pillY: 0, pillW: 0, pillH: 0 },
		2: { visible: false, sign: -1, minAngle: 0, maxAngle: 360, value: 0, signedDeg: 0, pillX: 0, pillY: 0, pillW: 0, pillH: 0 },
	};

	const raycaster = new Raycaster();
	const tempVec = new Vector3();

	function applyPreviewColors(theme: Theme): void {
		const operation = previewHeld ? heldOperation : state?.operation;
		if (previewHeld && operation !== 'cut' && operation !== 'intersect') {
			previewFillMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
			previewEdgeMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
			previewEdgeMaterial.opacity = VIEWPORT_STYLES.body.edges.opacity;
			return;
		}
		const style = VIEWPORT_STYLES.previews.revolve;
		const color = resolveColor(operationColor(operation, style.color), theme);
		previewFillMaterial.color.set(color);
		previewEdgeMaterial.color.set(color);
		previewEdgeMaterial.opacity = style.edgeOpacity;
	}

	function setTheme(theme: Theme): void {
		currentTheme = theme;
		applyPreviewColors(theme);
	}

	function rebuildPreview(): void {
		if (!state || !basis || state.previewBlocked) {
			previewGroup.visible = false;
			previewSignature = '';
			return;
		}
		const angles = revolutionAngles('partial', state.direction, state.angle, state.angle2);
		if (!angles) {
			previewGroup.visible = false;
			previewSignature = '';
			return;
		}
		const sig = `${angles.startAngle.toFixed(3)}|${angles.sweepAngle.toFixed(3)}|${state.axisPoints[0].join(',')}|${state.axisPoints[1].join(',')}|${state.plane.origin.join(',')}|${state.profiles.length}`;
		if (sig === previewSignature && previewMesh.geometry.getAttribute('position')) {
			previewGroup.visible = true;
			return;
		}
		previewSignature = sig;
		previewMesh.geometry.dispose();
		previewEdges.geometry.dispose();
		const geom = buildRevolvePreviewGeometry(state.plane, state.profiles, basis, angles.startAngle, angles.sweepAngle);
		if (!geom) {
			previewMesh.geometry = new BufferGeometry();
			previewEdges.geometry = new BufferGeometry();
			previewGroup.visible = false;
			return;
		}
		previewMesh.geometry = geom;
		previewEdges.geometry = new EdgesGeometry(geom, VIEWPORT_STYLES.previews.revolve.edgeThresholdAngle);
		previewGroup.visible = true;
	}

	function projectPoint(point: Vector3, width: number, height: number): Vector2 | undefined {
		const camera = getCamera();
		const cam = tempVec.copy(point).applyMatrix4(camera.matrixWorldInverse);
		const depth = -cam.z;
		if (depth < camera.near || depth > camera.far) return undefined;
		cam.applyMatrix4(camera.projectionMatrix);
		return new Vector2((cam.x + 1) * width * 0.5, (1 - cam.y) * height * 0.5);
	}

	function projectSegment(a: Vector3, b: Vector3, width: number, height: number): [Vector2, Vector2] | undefined {
		const camera = getCamera();
		const camA = a.clone().applyMatrix4(camera.matrixWorldInverse);
		const camB = b.clone().applyMatrix4(camera.matrixWorldInverse);
		const { near, far } = camera;
		const depthA = -camA.z;
		const depthB = -camB.z;
		if (Math.max(depthA, depthB) < near || Math.min(depthA, depthB) > far) return undefined;
		const clip = (from: Vector3, to: Vector3, depth: number, targetDepth: number) => {
			const visibleDepth = clamp(depth, near, far);
			return visibleDepth === depth ? from : from.clone().lerp(to, (visibleDepth - depth) / (targetDepth - depth));
		};
		const clippedA = clip(camA, camB, depthA, depthB).applyMatrix4(camera.projectionMatrix);
		const clippedB = clip(camB, camA, depthB, depthA).applyMatrix4(camera.projectionMatrix);
		return [
			new Vector2((clippedA.x + 1) * width * 0.5, (1 - clippedA.y) * height * 0.5),
			new Vector2((clippedB.x + 1) * width * 0.5, (1 - clippedB.y) * height * 0.5),
		];
	}

	function pointOnCircle(radius: number, signedDeg: number, out: Vector3): Vector3 {
		const rad = signedDeg * Math.PI / 180;
		const cos = Math.cos(rad);
		const sin = Math.sin(rad);
		return out.copy(basis!.center)
			.addScaledVector(basis!.uDir, radius * cos)
			.addScaledVector(basis!.vDir, radius * sin);
	}

	function buildArcPath(
		radius: number,
		startSignedDeg: number,
		endSignedDeg: number,
		width: number,
		height: number,
		closed = false,
	): string {
		const span = endSignedDeg - startSignedDeg;
		const steps = Math.max(2, Math.ceil(Math.abs(span) / ARC_STEP_DEG));
		let d = '';
		let penDown = false;
		const p = new Vector3();
		for (let i = 0; i <= steps; i++) {
			const deg = startSignedDeg + span * (i / steps);
			pointOnCircle(radius, deg, p);
			const screen = projectPoint(p, width, height);
			if (!screen) {
				penDown = false;
				continue;
			}
			d += `${penDown ? 'L' : 'M'}${screen.x.toFixed(1)} ${screen.y.toFixed(1)}`;
			penDown = true;
		}
		if (closed && penDown) d += 'Z';
		return d;
	}

	function setPillPosition(el: HandleElements, label: string, x: number, y: number): { width: number; height: number } {
		el.pillText.textContent = label;
		const width = Math.max(38, label.length * 7.2 + 12);
		const height = 22;
		el.pillBg.setAttribute('x', (x - width / 2).toFixed(1));
		el.pillBg.setAttribute('y', (y - height / 2).toFixed(1));
		el.pillBg.setAttribute('width', width.toFixed(1));
		el.pillBg.setAttribute('height', String(height));
		el.pillText.setAttribute('x', x.toFixed(1));
		el.pillText.setAttribute('y', y.toFixed(1));
		el.pillGroup.style.display = '';
		return { width, height };
	}

	function updateRuntimes(): void {
		if (!state) {
			runtimes[1].visible = false;
			runtimes[2].visible = false;
			return;
		}
		const a1 = Number.isFinite(state.angle) ? state.angle : 0;
		const a2 = Number.isFinite(state.angle2) ? state.angle2 : 0;
		if (state.direction === 'one') {
			const clamped = clamp(a1, -360, 360);
			runtimes[1] = { ...runtimes[1], visible: true, sign: 1, minAngle: -360, maxAngle: 360, value: clamped, signedDeg: clamped };
			runtimes[2] = { ...runtimes[2], visible: false };
		} else if (state.direction === 'symmetric') {
			const clamped = clamp(a1, 0, 180);
			runtimes[1] = { ...runtimes[1], visible: true, sign: 1, minAngle: MIN_POSITIVE_ANGLE, maxAngle: 180, value: clamped, signedDeg: clamped };
			runtimes[2] = { ...runtimes[2], visible: true, sign: -1, minAngle: MIN_POSITIVE_ANGLE, maxAngle: 180, value: clamped, signedDeg: -clamped };
		} else {
			const c1 = clamp(a1, -360, 360);
			const c2 = clamp(a2, -360, 360);
			runtimes[1] = { ...runtimes[1], visible: true, sign: 1, minAngle: -360, maxAngle: 360, value: c1, signedDeg: c1 };
			runtimes[2] = { ...runtimes[2], visible: true, sign: -1, minAngle: -360, maxAngle: 360, value: c2, signedDeg: -c2 };
		}
	}

	function hideHandle(el: HandleElements): void {
		el.radialLine.style.display = 'none';
		el.handleHit.style.display = 'none';
		el.handleDot.style.display = 'none';
		el.pillGroup.style.display = 'none';
	}

	function syncHandle(
		side: 1 | 2,
		centerScreen: Vector2,
		handleRadius3D: number,
		width: number,
		height: number,
	): void {
		const el = handles[side];
		const rt = runtimes[side];
		if (!rt.visible) {
			hideHandle(el);
			return;
		}

		const handleWorld = pointOnCircle(handleRadius3D, rt.signedDeg, new Vector3());
		const handleScreen = projectPoint(handleWorld, width, height);
		const radialSeg = projectSegment(basis!.center, handleWorld, width, height);
		if (radialSeg) {
			el.radialLine.setAttribute('x1', radialSeg[0].x.toFixed(1));
			el.radialLine.setAttribute('y1', radialSeg[0].y.toFixed(1));
			el.radialLine.setAttribute('x2', radialSeg[1].x.toFixed(1));
			el.radialLine.setAttribute('y2', radialSeg[1].y.toFixed(1));
			el.radialLine.style.display = '';
		} else {
			el.radialLine.style.display = 'none';
		}

		const isActive = hoveredSide[side] || drag?.side === side;
		const isSnapped = isAngleSnapped(rt.value, rt.minAngle, rt.maxAngle);
		if (handleScreen) {
			el.handleHit.setAttribute('cx', handleScreen.x.toFixed(1));
			el.handleHit.setAttribute('cy', handleScreen.y.toFixed(1));
			el.handleHit.style.display = '';
			el.handleDot.setAttribute('cx', handleScreen.x.toFixed(1));
			el.handleDot.setAttribute('cy', handleScreen.y.toFixed(1));
			el.handleDot.setAttribute('r', String(isActive ? VIEWPORT_STYLES.gizmos.arc.activeHandleRadiusPx : VIEWPORT_STYLES.gizmos.arc.handleRadiusPx));
			el.handleDot.classList.toggle('active', isActive);
			el.handleDot.classList.toggle('snapped', isSnapped);
			el.handleDot.style.display = '';

			let outX = handleScreen.x - centerScreen.x;
			let outY = handleScreen.y - centerScreen.y;
			const outLen = Math.hypot(outX, outY);
			if (outLen > 2) {
				outX /= outLen;
				outY /= outLen;
			} else {
				outX = 0;
				outY = side === 1 ? -1 : 1;
			}
			const pillX = handleScreen.x + outX * 26;
			const pillY = handleScreen.y + outY * 26;
			const { width: pillW, height: pillH } = setPillPosition(el, formatAngle(rt.value), pillX, pillY);
			rt.pillX = pillX;
			rt.pillY = pillY;
			rt.pillW = pillW;
			rt.pillH = pillH;
		} else {
			el.handleHit.style.display = 'none';
			el.handleDot.style.display = 'none';
			el.pillGroup.style.display = 'none';
		}
	}

	function sync(): void {
		if (!state || !basis) {
			svg.style.display = 'none';
			return;
		}
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return;

		const camera = getCamera();
		camera.updateMatrixWorld();
		const centerScreen = projectPoint(basis.center, width, height);
		if (!centerScreen) {
			svg.style.display = 'none';
			return;
		}

		const wpp = worldPerPixelAt(camera, basis.center, height);
		const radius3D = REVOLVE_RADIUS_PX * wpp;
		currentRadius3D = radius3D;

		const trackD = buildArcPath(radius3D, 0, 360, width, height, true);
		if (!trackD) {
			svg.style.display = 'none';
			return;
		}
		trackArc.setAttribute('d', trackD);
		trackHit.setAttribute('d', trackD);

		centerDot.setAttribute('cx', centerScreen.x.toFixed(1));
		centerDot.setAttribute('cy', centerScreen.y.toFixed(1));

		const zeroWorld = pointOnCircle(radius3D, 0, new Vector3());
		const zeroSeg = projectSegment(basis.center, zeroWorld, width, height);
		if (zeroSeg) {
			zeroLine.setAttribute('x1', zeroSeg[0].x.toFixed(1));
			zeroLine.setAttribute('y1', zeroSeg[0].y.toFixed(1));
			zeroLine.setAttribute('x2', zeroSeg[1].x.toFixed(1));
			zeroLine.setAttribute('y2', zeroSeg[1].y.toFixed(1));
			zeroLine.style.display = '';
		} else {
			zeroLine.style.display = 'none';
		}

		updateRuntimes();

		const angles = revolutionAngles('partial', state.direction, state.angle, state.angle2);
		if (angles && angles.sweepAngle > 0.05) {
			const sweepD = buildArcPath(
				radius3D,
				angles.startAngle,
				angles.startAngle + angles.sweepAngle,
				width,
				height,
				angles.sweepAngle >= 359.95,
			);
			sweepArc.setAttribute('d', sweepD);
			sweepArc.style.display = sweepD ? '' : 'none';
		} else {
			sweepArc.style.display = 'none';
		}

		const activeNormAngles: number[] = [];
		for (const side of [1, 2] as const) {
			if (!runtimes[side].visible) continue;
			const norm = ((runtimes[side].signedDeg % 360) + 360) % 360;
			activeNormAngles.push(norm);
		}

		const tickP1 = new Vector3();
		const tickP2 = new Vector3();
		for (const tick of ticks) {
			const isMajor = tick.angle % 90 === 0;
			const isMedium = !isMajor && tick.angle % 45 === 0;
			const halfLen = (isMajor ? 7 : isMedium ? 5.5 : 4) * wpp;
			pointOnCircle(radius3D - halfLen, tick.angle, tickP1);
			pointOnCircle(radius3D + halfLen, tick.angle, tickP2);
			const seg = projectSegment(tickP1, tickP2, width, height);
			if (!seg) {
				tick.line.style.display = 'none';
				continue;
			}
			tick.line.setAttribute('x1', seg[0].x.toFixed(1));
			tick.line.setAttribute('y1', seg[0].y.toFixed(1));
			tick.line.setAttribute('x2', seg[1].x.toFixed(1));
			tick.line.setAttribute('y2', seg[1].y.toFixed(1));
			const isActive = activeNormAngles.some(a => Math.abs(wrapDeltaDeg(a - tick.angle)) < 0.05);
			tick.line.classList.toggle('active', isActive);
			tick.line.style.display = '';
		}

		// When two handles coincide on the single circle (e.g. 360° & 0° or ±180°),
		// gently offset them radially so both remain visible and individually grabbable.
		let r1 = radius3D;
		let r2 = radius3D;
		if (runtimes[1].visible && runtimes[2].visible) {
			const angDiff = Math.abs(wrapDeltaDeg(runtimes[1].signedDeg - runtimes[2].signedDeg));
			if (angDiff < HANDLE_COLLIDE_DEG) {
				const blend = 1 - angDiff / HANDLE_COLLIDE_DEG;
				const split = HANDLE_SPLIT_PX * wpp * blend;
				r1 = radius3D + split;
				r2 = Math.max(radius3D * 0.4, radius3D - split);
			}
		}

		syncHandle(1, centerScreen, r1, width, height);
		syncHandle(2, centerScreen, r2, width, height);

		if (runtimes[1].visible && runtimes[2].visible
			&& handles[1].pillGroup.style.display !== 'none'
			&& handles[2].pillGroup.style.display !== 'none') {
			const rt1 = runtimes[1];
			const rt2 = runtimes[2];
			const dx = rt2.pillX - rt1.pillX;
			const dy = rt2.pillY - rt1.pillY;
			const minDx = (rt1.pillW + rt2.pillW) * 0.5 + 4;
			const minDy = (rt1.pillH + rt2.pillH) * 0.5 + 4;
			if (Math.abs(dx) < minDx && Math.abs(dy) < minDy) {
				const pushY = dy >= 0 ? minDy : -minDy;
				setPillPosition(handles[2], formatAngle(rt2.value), rt2.pillX, rt1.pillY + pushY);
			}
		}

		svg.classList.toggle('is-cut', state.operation === 'cut');
		svg.classList.toggle('is-intersect', state.operation === 'intersect');
		svg.style.display = '';
	}

	type RayPlaneResult =
		| { kind: 'angle'; deg: number }
		| { kind: 'center' }
		| { kind: 'grazing' };

	function rayAngleOnPlane(event: PointerEvent): RayPlaneResult {
		if (!basis) return { kind: 'grazing' };
		const rect = host.getBoundingClientRect();
		if (!rect.width || !rect.height) return { kind: 'grazing' };
		const ndc = new Vector2(
			((event.clientX - rect.left) / rect.width) * 2 - 1,
			1 - ((event.clientY - rect.top) / rect.height) * 2,
		);
		const camera = getCamera();
		camera.updateMatrixWorld();
		raycaster.setFromCamera(ndc, camera);
		const ro = raycaster.ray.origin;
		const rd = raycaster.ray.direction;
		const denom = rd.dot(basis.axisDir);
		if (Math.abs(denom) < 0.08) return { kind: 'grazing' };
		const t = tempVec.copy(basis.center).sub(ro).dot(basis.axisDir) / denom;
		if (t <= 0) return { kind: 'grazing' };
		const local = tempVec.copy(ro).addScaledVector(rd, t).sub(basis.center);
		const x = local.dot(basis.uDir);
		const y = local.dot(basis.vDir);
		const minR = currentRadius3D * 0.08;
		if (x * x + y * y < minR * minR) return { kind: 'center' };
		return { kind: 'angle', deg: Math.atan2(y, x) * 180 / Math.PI };
	}

	function grazingDeltaDeg(side: 1 | 2, dx: number, dy: number): number {
		if (!basis) return 0;
		const rt = runtimes[side];
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return 0;
		const toCam = cameraDirectionFrom(getCamera(), basis.center);
		toCam.addScaledVector(basis.axisDir, -toCam.dot(basis.axisDir));
		if (toCam.lengthSq() < 1e-8) return 0;
		toCam.normalize();
		const frontTangent = new Vector3().crossVectors(basis.axisDir, toCam).normalize();
		const s0 = projectPoint(basis.center, width, height);
		const s1 = projectPoint(basis.center.clone().addScaledVector(frontTangent, currentRadius3D), width, height);
		if (!s0 || !s1) return 0;
		const tx = s1.x - s0.x;
		const ty = s1.y - s0.y;
		const len = Math.hypot(tx, ty);
		if (len < 1) return 0;
		const projPx = (dx * tx + dy * ty) / len;
		return (projPx / REVOLVE_RADIUS_PX) * (180 / Math.PI) * rt.sign;
	}

	function angleFromTrackClick(side: 1 | 2, rawDeg: number): number {
		const rt = runtimes[side];
		if (!state) return rt.value;
		if (state.direction === 'symmetric') {
			return clamp(Math.abs(rawDeg), rt.minAngle, rt.maxAngle);
		}
		const dirDeg = rt.sign * rawDeg;
		const candPos = dirDeg >= 0 ? dirDeg : dirDeg + 360;
		const candNeg = dirDeg <= 0 ? dirDeg : dirDeg - 360;
		const chosen = Math.abs(candPos - rt.value) <= Math.abs(candNeg - rt.value) ? candPos : candNeg;
		return clamp(chosen, rt.minAngle, rt.maxAngle);
	}

	function pickSideForTrackClick(rawDeg: number | undefined): 1 | 2 {
		if (!state || state.direction === 'one') return 1;
		if (rawDeg === undefined) return 1;
		if (state.direction === 'symmetric') return rawDeg < 0 ? 2 : 1;
		const d1 = Math.abs(wrapDeltaDeg(rawDeg - runtimes[1].signedDeg));
		const d2 = Math.abs(wrapDeltaDeg(rawDeg - runtimes[2].signedDeg));
		return d2 < d1 ? 2 : 1;
	}

	function applyDraggedAngle(side: 1 | 2, rawAngle: number, disableSnap: boolean, commit: boolean): void {
		if (!state) return;
		const rt = runtimes[side];
		const snapped = snapRevolveAngle(rawAngle, rt.minAngle, rt.maxAngle, disableSnap);
		const prevAngle = state.angle;
		const prevAngle2 = state.angle2;

		if (state.direction === 'symmetric' || side === 1) {
			state.angle = snapped.angle;
		} else {
			state.angle2 = snapped.angle;
		}

		const changed = Math.abs(state.angle - prevAngle) > 1e-6 || Math.abs(state.angle2 - prevAngle2) > 1e-6;
		if (changed) {
			state.previewBlocked = false;
			rebuildPreview();
		}
		sync();
		if (changed || commit) {
			callbacks.onAngleChange(state.angle, state.angle2, commit);
			callbacks.requestRender();
		}
	}

	function cancelDrag(): void {
		if (!drag) return;
		const { target, pointerId } = drag;
		drag = undefined;
		controls.enabled = true;
		if (target.hasPointerCapture(pointerId)) {
			target.releasePointerCapture(pointerId);
		}
	}

	function beginDrag(side: 1 | 2, target: Element, event: PointerEvent, jumpToTrack: boolean): void {
		if (!state || !runtimes[side].visible) return;
		const ray = rayAngleOnPlane(event);
		const rawDeg = ray.kind === 'angle' ? ray.deg : undefined;
		let startAccumulated = runtimes[side].value;
		if (jumpToTrack && rawDeg !== undefined) {
			startAccumulated = angleFromTrackClick(side, rawDeg);
		}
		drag = {
			side,
			pointerId: event.pointerId,
			accumulated: startAccumulated,
			lastRawDeg: rawDeg,
			lastClientX: event.clientX,
			lastClientY: event.clientY,
			target,
		};
		controls.enabled = false;
		target.setPointerCapture(event.pointerId);
		applyDraggedAngle(side, startAccumulated, event.shiftKey, false);
	}

	function moveDrag(event: PointerEvent): void {
		if (!drag || event.pointerId !== drag.pointerId || !state) return;
		event.stopPropagation();
		const side = drag.side;
		const rt = runtimes[side];
		const ray = rayAngleOnPlane(event);
		let delta = 0;
		if (ray.kind === 'angle') {
			if (drag.lastRawDeg !== undefined) {
				delta = rt.sign * wrapDeltaDeg(ray.deg - drag.lastRawDeg);
			}
			drag.lastRawDeg = ray.deg;
		} else if (ray.kind === 'grazing') {
			delta = grazingDeltaDeg(side, event.clientX - drag.lastClientX, event.clientY - drag.lastClientY);
			drag.lastRawDeg = undefined;
		}
		drag.lastClientX = event.clientX;
		drag.lastClientY = event.clientY;
		if (ray.kind === 'center') return;
		drag.accumulated = clamp(drag.accumulated + delta, rt.minAngle, rt.maxAngle);
		applyDraggedAngle(side, drag.accumulated, event.shiftKey, false);
	}

	function finishDrag(target: Element, event: PointerEvent): void {
		if (!drag || event.pointerId !== drag.pointerId) return;
		event.stopPropagation();
		const { side, accumulated } = drag;
		if (target.hasPointerCapture(event.pointerId)) {
			target.releasePointerCapture(event.pointerId);
		}
		drag = undefined;
		controls.enabled = true;
		applyDraggedAngle(side, accumulated, event.shiftKey, true);
		sync();
	}

	function wireHandle(side: 1 | 2): void {
		const target = handles[side].handleHit;
		target.addEventListener('pointerenter', () => {
			hoveredSide[side] = true;
			sync();
		});
		target.addEventListener('pointerleave', () => {
			hoveredSide[side] = false;
			sync();
		});
		target.addEventListener('pointerdown', event => {
			if (!event.isPrimary || event.button !== 0 || !state) return;
			event.stopPropagation();
			event.preventDefault();
			beginDrag(side, target, event, false);
		});
		target.addEventListener('pointermove', moveDrag);
		target.addEventListener('pointerup', event => finishDrag(target, event));
		target.addEventListener('pointercancel', event => finishDrag(target, event));
		target.addEventListener('lostpointercapture', () => {
			if (!drag || drag.target !== target) return;
			drag = undefined;
			controls.enabled = true;
			sync();
		});
	}

	wireHandle(1);
	wireHandle(2);

	trackHit.addEventListener('pointerdown', event => {
		if (!event.isPrimary || event.button !== 0 || !state) return;
		event.stopPropagation();
		event.preventDefault();
		const ray = rayAngleOnPlane(event);
		const side = pickSideForTrackClick(ray.kind === 'angle' ? ray.deg : undefined);
		beginDrag(side, trackHit, event, true);
	});
	trackHit.addEventListener('pointermove', moveDrag);
	trackHit.addEventListener('pointerup', event => finishDrag(trackHit, event));
	trackHit.addEventListener('pointercancel', event => finishDrag(trackHit, event));
	trackHit.addEventListener('lostpointercapture', () => {
		if (!drag || drag.target !== trackHit) return;
		drag = undefined;
		controls.enabled = true;
		sync();
	});

	function setState(next: RevolveGizmoState | undefined): void {
		const geomChanged = !state || !next
			|| state.plane !== next.plane
			|| state.profiles.length !== next.profiles.length
			|| state.profiles.some((p, i) => p !== next.profiles[i])
			|| state.axisPoints[0].some((v, i) => v !== next.axisPoints[0][i])
			|| state.axisPoints[1].some((v, i) => v !== next.axisPoints[1][i]);
		state = next && next.profiles.length ? { ...next } : undefined;
		if (state) {
			previewHeld = false;
			if (geomChanged) {
				basis = computeBasis(state.plane, state.profiles, state.axisPoints);
				previewSignature = '';
			}
			if (!basis) cancelDrag();
			rebuildPreview();
			if (currentTheme) applyPreviewColors(currentTheme);
		} else {
			basis = undefined;
			hoveredSide[1] = false;
			hoveredSide[2] = false;
			cancelDrag();
			if (!previewHeld) {
				previewGroup.visible = false;
				previewSignature = '';
			}
		}
		sync();
	}

	function holdPreview(): void {
		if (!previewGroup.visible) return;
		previewHeld = true;
		heldOperation = state?.operation ?? 'new';
		if (currentTheme) applyPreviewColors(currentTheme);
	}

	function releaseHeldPreview(): void {
		if (!previewHeld) return;
		previewHeld = false;
		if (!state) {
			previewGroup.visible = false;
			previewSignature = '';
		} else if (currentTheme) {
			applyPreviewColors(currentTheme);
		}
	}

	return {
		setState,
		setTheme,
		sync,
		holdPreview,
		releaseHeldPreview,
		isDragging: () => Boolean(drag),
		hasPreview: () => previewGroup.visible,
		getState: () => state,
		center: () => basis?.center.toArray(),
	};
}
