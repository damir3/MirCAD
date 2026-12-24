import {
	BufferAttribute, BufferGeometry, DoubleSide, EdgesGeometry, Group,
	LineBasicMaterial, LineSegments, MathUtils, Mesh, MeshPhysicalMaterial, Path,
	Scene, Shape, ShapeGeometry, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { createAngleGizmo, type AngleHandle } from './angleGizmo';
import type { ViewportCamera } from './camera';
import { svgEl } from './gizmoSvg';
import type { Operation, Point3, SketchPlane } from './modelProtocol';
import { revolutionAngles, type RevolveDirection } from './project';
import type { Profile } from './sketchProtocol';
import { loopToPoints2D, profilesCentroid2D } from './extrudeGizmo';
import { operationColor, resolveColor, VIEWPORT_STYLES } from './styles';

const MIN_POSITIVE_ANGLE = 1;
const PREVIEW_STEP_DEG = 6;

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
	let currentTheme: Theme | undefined;
	let previewSignature = '';
	let previewHeld = false;
	let heldOperation: Operation = 'new';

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

	const svg = svgEl('svg', { class: 'mircad-revolve-gizmo', 'aria-hidden': 'true' });
	host.append(svg);
	const dial = createAngleGizmo(svg, host, getCamera, controls, { onChange: turnTo, onStateChange: sync });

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

	function turnTo(value: number, commit: boolean, handle: number): void {
		if (!state) return;
		const key = state.direction === 'two' && handle === 1 ? 'angle2' : 'angle';
		if (state[key] !== value) {
			state[key] = value;
			state.previewBlocked = false;
			rebuildPreview();
		}
		sync();
		callbacks.onAngleChange(state.angle, state.angle2, commit);
		callbacks.requestRender();
	}

	function dialHandles({ direction, angle, angle2 }: RevolveGizmoState): AngleHandle[] {
		const handle = (value: number, min: number, max: number, turn = 1): AngleHandle =>
			({ value: MathUtils.clamp(Number.isFinite(value) ? value : 0, min, max), min, max, turn });
		if (direction === 'one') return [handle(angle, -360, 360)];
		if (direction === 'two') return [handle(angle, -360, 360), handle(angle2, -360, 360, -1)];
		return [handle(angle, MIN_POSITIVE_ANGLE, 180), handle(angle, MIN_POSITIVE_ANGLE, 180, -1)];
	}

	function sync(): void {
		if (!state || !basis) return dial.update(undefined);
		svg.classList.toggle('is-cut', state.operation === 'cut');
		svg.classList.toggle('is-intersect', state.operation === 'intersect');
		const swept = revolutionAngles('partial', state.direction, state.angle, state.angle2);
		dial.update({
			center: basis.center,
			zero: basis.uDir,
			quarter: basis.vDir,
			handles: dialHandles(state),
			sweep: swept ? [swept.startAngle, swept.startAngle + swept.sweepAngle] : [0, 0],
		});
	}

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
			rebuildPreview();
			if (currentTheme) applyPreviewColors(currentTheme);
		} else {
			basis = undefined;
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
		isDragging: dial.isDragging,
		hasPreview: () => previewGroup.visible,
		getState: () => state,
		center: () => basis?.center.toArray(),
	};
}
