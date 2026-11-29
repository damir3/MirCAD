import {
	BufferAttribute, BufferGeometry, ConeGeometry, CylinderGeometry, DoubleSide, EdgesGeometry, Group,
	LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, Path,
	Quaternion, Raycaster, Scene, Shape, ShapeGeometry, SphereGeometry, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { arrowDragAxis, cameraFacingAxis, worldPerPixelAt, type ViewportCamera } from './camera';
import type { BodyPick, SketchPlane } from './modelProtocol';
import type { Coordinates, Loop, Profile } from './sketchProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

export const TAPER_SNAP_ANGLES = [-75, -60, -45, -30, -22.5, -15, 0, 15, 22.5, 30, 45, 60, 75] as const;
const TAPER_RADIUS_PX = VIEWPORT_STYLES.gizmos.arc.taperRadiusPx;
const TAPER_SNAP_THRESHOLD_DEG = 3.5;
const TAPER_MAX_DEG = 89;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ExtrudeGizmoState {
	plane: SketchPlane;
	profiles: readonly Profile[];
	signedDistance: number;
	taperAngle: number;
	isCut: boolean;
	selectedProfiles: readonly { sketchId: number; regionIndex: number }[];
	selectedFaces: readonly BodyPick[];
}

export function coplanarPlanes(a: SketchPlane, b: SketchPlane): boolean {
	const na = new Vector3(...a.x_dir).cross(new Vector3(...a.y_dir));
	const nb = new Vector3(...b.x_dir).cross(new Vector3(...b.y_dir));
	const la = na.length(), lb = nb.length();
	if (la < 1e-9 || lb < 1e-9) return false;
	na.divideScalar(la);
	nb.divideScalar(lb);
	if (Math.abs(na.dot(nb)) < 1 - 1e-5) return false;
	const dx = b.origin[0] - a.origin[0];
	const dy = b.origin[1] - a.origin[1];
	const dz = b.origin[2] - a.origin[2];
	return Math.abs(dx * na.x + dy * na.y + dz * na.z) <= 1e-3;
}

export function reprojectProfile(profile: Profile, from: SketchPlane, to: SketchPlane): Profile {
	if (from === to) return profile;
	const sameOrigin = from.origin.every((v, i) => Math.abs(v - to.origin[i]) <= 1e-9);
	const sameX = from.x_dir.every((v, i) => Math.abs(v - to.x_dir[i]) <= 1e-9);
	const sameY = from.y_dir.every((v, i) => Math.abs(v - to.y_dir[i]) <= 1e-9);
	if (sameOrigin && sameX && sameY) return profile;

	const mapPoint = ([u, v]: Coordinates): Coordinates => {
		const wx = from.origin[0] + u * from.x_dir[0] + v * from.y_dir[0] - to.origin[0];
		const wy = from.origin[1] + u * from.x_dir[1] + v * from.y_dir[1] - to.origin[1];
		const wz = from.origin[2] + u * from.x_dir[2] + v * from.y_dir[2] - to.origin[2];
		return [
			wx * to.x_dir[0] + wy * to.x_dir[1] + wz * to.x_dir[2],
			wx * to.y_dir[0] + wy * to.y_dir[1] + wz * to.y_dir[2],
		];
	};
	const dot3 = (a: readonly [number, number, number], b: readonly [number, number, number]) =>
		a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	const det = dot3(from.x_dir, to.x_dir) * dot3(from.y_dir, to.y_dir)
		- dot3(from.x_dir, to.y_dir) * dot3(from.y_dir, to.x_dir);
	const flip = det < 0;

	const mapSeg = (seg: Loop['segs'][number]): Loop['segs'][number] => {
		if (seg.type === 'line') {
			const a = mapPoint(seg.a), b = mapPoint(seg.b);
			return flip ? { type: 'line', a: b, b: a } : { type: 'line', a, b };
		}
		if (seg.type === 'cubic') {
			const p0 = mapPoint(seg.p0), p1 = mapPoint(seg.p1), p2 = mapPoint(seg.p2), p3 = mapPoint(seg.p3);
			return flip ? { type: 'cubic', p0: p3, p1: p2, p2: p1, p3: p0 } : { type: 'cubic', p0, p1, p2, p3 };
		}
		if (seg.type === 'conic') {
			return { type: 'conic', a: mapPoint(flip ? seg.b : seg.a), apex: mapPoint(seg.apex),
				b: mapPoint(flip ? seg.a : seg.b), w: seg.w };
		}
		const center = mapPoint(seg.center);
		const sPt = mapPoint([
			seg.center[0] + seg.radius * Math.cos(seg.start),
			seg.center[1] + seg.radius * Math.sin(seg.start),
		]);
		const mappedStart = Math.atan2(sPt[1] - center[1], sPt[0] - center[0]);
		if (!flip) {
			return { type: 'arc', center, radius: seg.radius, start: mappedStart, sweep: seg.sweep };
		}
		const ePt = mapPoint([
			seg.center[0] + seg.radius * Math.cos(seg.start + seg.sweep),
			seg.center[1] + seg.radius * Math.sin(seg.start + seg.sweep),
		]);
		const mappedEnd = Math.atan2(ePt[1] - center[1], ePt[0] - center[0]);
		return { type: 'arc', center, radius: seg.radius, start: mappedEnd, sweep: seg.sweep };
	};
	const mapLoop = (loop: Loop): Loop => ({
		segs: flip ? loop.segs.map(mapSeg).reverse() : loop.segs.map(mapSeg),
	});
	return { outer: mapLoop(profile.outer), holes: profile.holes.map(mapLoop) };
}

export interface ExtrudeGizmoCallbacks {
	onDistanceChange: (signedDistance: number, commit: boolean) => void;
	onTaperChange: (taperAngle: number, commit: boolean) => void;
	requestRender: () => void;
}

function segStart(seg: Loop['segs'][number]): Coordinates {
	if (seg.type === 'line' || seg.type === 'conic') return seg.a;
	if (seg.type === 'cubic') return seg.p0;
	return [seg.center[0] + seg.radius * Math.cos(seg.start), seg.center[1] + seg.radius * Math.sin(seg.start)];
}

export function loopToPoints2D(loop: Loop): [number, number][] {
	if (!loop.segs.length) return [];
	const raw: [number, number][] = [segStart(loop.segs[0])];
	for (const seg of loop.segs) {
		if (seg.type === 'line') {
			raw.push([seg.b[0], seg.b[1]]);
		} else if (seg.type === 'arc') {
			const steps = Math.max(4, Math.ceil(Math.abs(seg.sweep) / (Math.PI / 24)));
			for (let i = 1; i <= steps; i++) {
				const angle = seg.start + seg.sweep * (i / steps);
				raw.push([seg.center[0] + seg.radius * Math.cos(angle), seg.center[1] + seg.radius * Math.sin(angle)]);
			}
		} else if (seg.type === 'conic') {
			for (let i = 1; i <= 16; i++) {
				const t = i / 16;
				const a = (1 - t) ** 2, b = 2 * (1 - t) * t * seg.w, c = t ** 2;
				const sum = a + b + c;
				raw.push([(a * seg.a[0] + b * seg.apex[0] + c * seg.b[0]) / sum,
					(a * seg.a[1] + b * seg.apex[1] + c * seg.b[1]) / sum]);
			}
		} else {
			const steps = 16;
			const [p0, p1, p2, p3] = [seg.p0, seg.p1, seg.p2, seg.p3];
			for (let i = 1; i <= steps; i++) {
				const t = i / steps, mt = 1 - t;
				const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
				raw.push([
					a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
					a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
				]);
			}
		}
	}
	const clean: [number, number][] = [];
	for (const pt of raw) {
		const prev = clean[clean.length - 1];
		if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-5) clean.push(pt);
	}
	while (clean.length > 2) {
		const first = clean[0], last = clean[clean.length - 1];
		if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5) clean.pop();
		else break;
	}
	return clean;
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

export function profileCentroid2D(profile: Profile): [number, number] {
	const pts = loopToPoints2D(profile.outer);
	if (!pts.length) return [0, 0];
	let area2 = 0, cx = 0, cy = 0;
	for (let i = 0; i < pts.length; i++) {
		const a = pts[i], b = pts[(i + 1) % pts.length];
		const cross = a[0] * b[1] - b[0] * a[1];
		area2 += cross;
		cx += (a[0] + b[0]) * cross;
		cy += (a[1] + b[1]) * cross;
	}
	if (Math.abs(area2) > 1e-9) return [cx / (3 * area2), cy / (3 * area2)];
	let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
	for (const [x, y] of pts) {
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}
	return [(minX + maxX) / 2, (minY + maxY) / 2];
}

function ringsToShapeGeometry(outer: readonly [number, number][], holes: readonly (readonly [number, number][])[]): ShapeGeometry | undefined {
	if (outer.length < 3) return undefined;
	const shape = new Shape(outer.map(([x, y]) => new Vector2(x, y)));
	for (const hole of holes) {
		if (hole.length >= 3) shape.holes.push(new Path(hole.map(([x, y]) => new Vector2(x, y))));
	}
	return new ShapeGeometry(shape);
}

export function profileToWorldGeometry(plane: SketchPlane, profile: Profile): BufferGeometry | undefined {
	const outer = orientRing(loopToPoints2D(profile.outer), true);
	const holes = profile.holes.map(hole => orientRing(loopToPoints2D(hole), false)).filter(h => h.length >= 3);
	const geom = ringsToShapeGeometry(outer, holes);
	if (!geom) return undefined;
	const u = new Vector3(...plane.x_dir);
	const v = new Vector3(...plane.y_dir);
	const n = new Vector3().crossVectors(u, v).normalize();
	const basis = new Matrix4().makeBasis(u, v, n).setPosition(plane.origin[0], plane.origin[1], plane.origin[2]);
	geom.applyMatrix4(basis);
	geom.computeBoundingBox();
	geom.computeBoundingSphere();
	return geom;
}

function offsetRing2D(pts: readonly [number, number][], offset: number): [number, number][] {
	if (Math.abs(offset) < 1e-9 || pts.length < 3) return pts.map(([x, y]) => [x, y]);
	const n = pts.length;
	const edges = pts.map((a, i) => {
		const b = pts[(i + 1) % n];
		const dx = b[0] - a[0], dy = b[1] - a[1];
		const len = Math.hypot(dx, dy) || 1;
		const tx = dx / len, ty = dy / len;
		return { tx, ty, nx: ty, ny: -tx };
	});
	const miterLimit = Math.abs(offset) * 4;
	return pts.map((p, i) => {
		const prev = edges[(i + n - 1) % n];
		const curr = edges[i];
		const det = prev.tx * curr.ty - prev.ty * curr.tx;
		if (Math.abs(det) > 1e-4) {
			const rx = offset * (curr.nx - prev.nx);
			const ry = offset * (curr.ny - prev.ny);
			const s = (rx * curr.ty - ry * curr.tx) / det;
			const dx = offset * prev.nx + s * prev.tx;
			const dy = offset * prev.ny + s * prev.ty;
			const mag = Math.hypot(dx, dy);
			if (mag <= miterLimit) return [p[0] + dx, p[1] + dy];
			const scale = miterLimit / mag;
			return [p[0] + dx * scale, p[1] + dy * scale];
		}
		const nx = prev.nx + curr.nx, ny = prev.ny + curr.ny;
		const nlen = Math.hypot(nx, ny) || 1;
		return [p[0] + offset * nx / nlen, p[1] + offset * ny / nlen];
	});
}

export function profilesCentroid2D(profiles: readonly Profile[]): [number, number] {
	let totalArea = 0, sumX = 0, sumY = 0;
	for (const profile of profiles) {
		const pts = loopToPoints2D(profile.outer);
		const area = Math.abs(signedArea2D(pts));
		const [cx, cy] = profileCentroid2D(profile);
		const weight = area > 1e-9 ? area : 1;
		totalArea += weight;
		sumX += cx * weight;
		sumY += cy * weight;
	}
	return totalArea > 0 ? [sumX / totalArea, sumY / totalArea] : [0, 0];
}

function buildExtrudePreviewGeometry(
	plane: SketchPlane,
	profiles: readonly Profile[],
	signedDistance: number,
	taperAngleDeg: number,
): BufferGeometry | undefined {
	const absDist = Math.abs(signedDistance);
	if (absDist < 1e-4 || !profiles.length) return undefined;
	const clampedAngle = Math.max(-TAPER_MAX_DEG, Math.min(TAPER_MAX_DEG, taperAngleDeg));
	const offset = absDist * Math.tan(clampedAngle * Math.PI / 180);

	const ox = plane.origin[0], oy = plane.origin[1], oz = plane.origin[2];
	const ux = plane.x_dir[0], uy = plane.x_dir[1], uz = plane.x_dir[2];
	const vx = plane.y_dir[0], vy = plane.y_dir[1], vz = plane.y_dir[2];
	const normal = new Vector3(ux, uy, uz).cross(new Vector3(vx, vy, vz)).normalize();
	const nx = normal.x, ny = normal.y, nz = normal.z;

	const positions: number[] = [];
	const push3D = (u: number, v: number, h: number) => {
		positions.push(ox + u * ux + v * vx + h * nx, oy + u * uy + v * vy + h * ny, oz + u * uz + v * vz + h * nz);
	};
	const appendCap = (geom: ShapeGeometry | undefined, h: number, flip: boolean) => {
		if (!geom) return;
		const pos = geom.getAttribute('position');
		const idx = geom.getIndex();
		if (!idx) return;
		const arr = idx.array;
		for (let i = 0; i < arr.length; i += 3) {
			const a = arr[i], b = flip ? arr[i + 2] : arr[i + 1], c = flip ? arr[i + 1] : arr[i + 2];
			push3D(pos.getX(a), pos.getY(a), h);
			push3D(pos.getX(b), pos.getY(b), h);
			push3D(pos.getX(c), pos.getY(c), h);
		}
		geom.dispose();
	};

	const flipBase = signedDistance > 0;
	for (const profile of profiles) {
		const outer = orientRing(loopToPoints2D(profile.outer), true);
		if (outer.length < 3) continue;
		const holes = profile.holes.map(hole => orientRing(loopToPoints2D(hole), false)).filter(h => h.length >= 3);
		const outerTop = offsetRing2D(outer, offset);
		const holesTop = holes.map(hole => offsetRing2D(hole, offset));

		appendCap(ringsToShapeGeometry(outer, holes), 0, flipBase);
		appendCap(ringsToShapeGeometry(outerTop, holesTop), signedDistance, !flipBase);

		const ringPairs: [readonly [number, number][], readonly [number, number][]][] = [
			[outer, outerTop],
			...holes.map((h, i): [readonly [number, number][], readonly [number, number][]] => [h, holesTop[i]]),
		];
		for (const [baseRing, topRing] of ringPairs) {
			const count = baseRing.length;
			for (let i = 0; i < count; i++) {
				const next = (i + 1) % count;
				const b0 = baseRing[i], b1 = baseRing[next];
				const t0 = topRing[i], t1 = topRing[next];
				if (signedDistance > 0) {
					push3D(b0[0], b0[1], 0);
					push3D(b1[0], b1[1], 0);
					push3D(t1[0], t1[1], signedDistance);
					push3D(b0[0], b0[1], 0);
					push3D(t1[0], t1[1], signedDistance);
					push3D(t0[0], t0[1], signedDistance);
				} else {
					push3D(b0[0], b0[1], 0);
					push3D(t1[0], t1[1], signedDistance);
					push3D(b1[0], b1[1], 0);
					push3D(b0[0], b0[1], 0);
					push3D(t0[0], t0[1], signedDistance);
					push3D(t1[0], t1[1], signedDistance);
				}
			}
		}
	}

	if (!positions.length) return undefined;
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
	geometry.computeVertexNormals();
	return geometry;
}

function snapTaperAngle(rawDeg: number, disableSnap: boolean): { angle: number; snapped: boolean } {
	const clamped = Math.max(-TAPER_MAX_DEG, Math.min(TAPER_MAX_DEG, rawDeg));
	if (!disableSnap) {
		let best: number | undefined;
		let bestDist = Infinity;
		for (const candidate of TAPER_SNAP_ANGLES) {
			const dist = Math.abs(clamped - candidate);
			if (dist <= TAPER_SNAP_THRESHOLD_DEG && dist < bestDist) {
				best = candidate;
				bestDist = dist;
			}
		}
		if (best !== undefined) return { angle: best, snapped: true };
	}
	return { angle: Math.round(clamped * 2) / 2, snapped: false };
}

function formatAngle(angle: number): string {
	const abs = Math.abs(angle);
	const text = Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
	if (angle > 0) return `+${text}°`;
	if (angle < 0) return `-${text}°`;
	return '0°';
}

function formatDistance(distance: number): string {
	const rounded = Math.round(distance * 10) / 10;
	return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} mm`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string>): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG_NS, tag);
	if (attrs) {
		for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
	}
	return el;
}

export function createExtrudeGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: ExtrudeGizmoCallbacks,
) {
	let state: ExtrudeGizmoState | undefined;
	let anchor3D = new Vector3();
	let normal3D = new Vector3(0, 0, 1);
	let arrowHovered = false;
	let arrowDrag: { pointerId: number; startDist: number; startT: number } | undefined;
	let taperDrag: { pointerId: number } | undefined;
	let taperHovered = false;
	let snappedAngle = true;

	// 3D Preview mesh
	const previewFillMaterial = new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial,
		side: DoubleSide,
		polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
	});
	const previewEdgeMaterial = new LineBasicMaterial({
		transparent: true, opacity: VIEWPORT_STYLES.previews.extrude.edgeOpacity, depthWrite: false,
	});
	const previewMesh = new Mesh(new BufferGeometry(), previewFillMaterial);
	const previewEdges = new LineSegments(new BufferGeometry(), previewEdgeMaterial);
	previewMesh.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
	previewEdges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
	const previewGroup = new Group();
	previewGroup.visible = false;
	previewGroup.add(previewMesh, previewEdges);
	scene.add(previewGroup);

	// 3D Distance Arrow gizmo
	const arrowMaterial = new MeshBasicMaterial({
		depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity,
	});
	const arrowOutlineMaterial = new MeshBasicMaterial({
		depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity,
	});
	const arrowHitMaterial = new MeshBasicMaterial({ visible: false });
	const dotGeo = new SphereGeometry(1, 14, 10);
	const anchorDotOutline = new Mesh(dotGeo, arrowOutlineMaterial);
	const anchorDot = new Mesh(dotGeo, arrowMaterial);
	const shaftGeo = new CylinderGeometry(1, 1, 1, 10);
	shaftGeo.translate(0, 0.5, 0);
	const shaftOutlineMesh = new Mesh(shaftGeo, arrowOutlineMaterial);
	const shaftMesh = new Mesh(shaftGeo, arrowMaterial);
	const shaftHitMesh = new Mesh(shaftGeo, arrowHitMaterial);
	const coneGeo = new ConeGeometry(1, 1, 16);
	coneGeo.translate(0, 0.5, 0);
	const coneOutlineMesh = new Mesh(coneGeo, arrowOutlineMaterial);
	const coneMesh = new Mesh(coneGeo, arrowMaterial);
	const coneHitMesh = new Mesh(coneGeo, arrowHitMaterial);
	anchorDotOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
	shaftOutlineMesh.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
	coneOutlineMesh.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
	anchorDot.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoAnchor;
	shaftMesh.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoShaft;
	coneMesh.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoCone;
	const arrowGroup = new Group();
	arrowGroup.visible = false;
	arrowGroup.add(anchorDotOutline, shaftOutlineMesh, coneOutlineMesh, anchorDot, shaftMesh, shaftHitMesh, coneMesh, coneHitMesh);
	scene.add(arrowGroup);
	const arrowHitMeshes = [coneHitMesh, shaftHitMesh];

	// 2D Taper Angle Semicircle SVG Overlay
	const svg = svgEl('svg', { class: 'mircad-extrude-gizmo', 'aria-hidden': 'true' });
	const gizmoRoot = svgEl('g');
	const trackArc = svgEl('path', { class: 'mircad-taper-track' });
	const trackHit = svgEl('path', { class: 'mircad-taper-hit' });
	const sweepArc = svgEl('path', { class: 'mircad-taper-sweep' });
	const radialLine = svgEl('line', { class: 'mircad-taper-radial' });
	const ticksGroup = svgEl('g');
	const tickLines = TAPER_SNAP_ANGLES.map(angle => {
		const major = angle === 0 || Math.abs(angle) === 45;
		const line = svgEl('line', { class: major ? 'mircad-taper-tick major' : 'mircad-taper-tick' });
		ticksGroup.append(line);
		return { angle, line };
	});
	const handleHit = svgEl('circle', { class: 'mircad-taper-handle-hit', r: '16' });
	const handleDot = svgEl('circle', { class: 'mircad-taper-handle', r: String(VIEWPORT_STYLES.gizmos.arc.handleRadiusPx) });
	const anglePillGroup = svgEl('g', { class: 'mircad-gizmo-pill' });
	const anglePillBg = svgEl('rect', { rx: '4', ry: '4' });
	const anglePillText = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
	anglePillGroup.append(anglePillBg, anglePillText);

	const distPillGroup = svgEl('g', { class: 'mircad-gizmo-pill' });
	const distPillBg = svgEl('rect', { rx: '4', ry: '4' });
	const distPillText = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
	distPillGroup.append(distPillBg, distPillText);

	gizmoRoot.append(trackArc, sweepArc, radialLine, ticksGroup, trackHit, handleHit, handleDot, anglePillGroup, distPillGroup);
	svg.append(gizmoRoot);
	svg.style.display = 'none';
	host.append(svg);

	const raycaster = new Raycaster();
	const upAxis = new Vector3(0, 1, 0);
	const tempQuat = new Quaternion();
	const tempDir = new Vector3();
	const tempTip = new Vector3();
	const tempConeOutlineBase = new Vector3();
	const projectedAnchor = new Vector3();
	const projectedTip = new Vector3();
	let lastCenter = { x: 0, y: 0 };
	let previewSignature = '';

	function rebuildPreview(): void {
		if (!state || !state.profiles.length) {
			previewGroup.visible = false;
			previewSignature = '';
			return;
		}
		const sig = `${state.signedDistance.toFixed(4)}|${state.taperAngle.toFixed(3)}|${state.isCut}|${state.plane.origin.join(',')}|${state.profiles.length}`;
		if (sig === previewSignature && previewMesh.geometry.getAttribute('position')) return;
		previewSignature = sig;
		previewMesh.geometry.dispose();
		previewEdges.geometry.dispose();
		const geom = buildExtrudePreviewGeometry(state.plane, state.profiles, state.signedDistance, state.taperAngle);
		if (!geom) {
			previewMesh.geometry = new BufferGeometry();
			previewEdges.geometry = new BufferGeometry();
			previewGroup.visible = false;
			return;
		}
		previewMesh.geometry = geom;
		previewEdges.geometry = new EdgesGeometry(geom, VIEWPORT_STYLES.previews.extrude.edgeThresholdAngle);
		previewGroup.visible = true;
	}

	function applyPreviewColors(theme: Theme): void {
		const previewStyle = VIEWPORT_STYLES.previews.extrude;
		const arrowStyle = VIEWPORT_STYLES.gizmos.arrow;
		const previewColor = resolveColor(state?.isCut ? previewStyle.cutColor : previewStyle.color, theme);
		const arrowColor = resolveColor(state?.isCut ? arrowStyle.cutColor : arrowStyle.color, theme);
		const activeArrowColor = resolveColor(arrowStyle.activeColor, theme);
		previewFillMaterial.color.set(previewColor);
		previewEdgeMaterial.color.set(previewColor);
		arrowMaterial.color.set(arrowHovered || arrowDrag ? activeArrowColor : arrowColor);
		arrowOutlineMaterial.color.set(resolveColor(arrowStyle.outlineColor, theme));
	}

	let currentTheme: Theme | undefined;

	function setTheme(theme: Theme): void {
		currentTheme = theme;
		applyPreviewColors(theme);
	}

	function updatePill(group: SVGGElement, bg: SVGRectElement, text: SVGTextElement, label: string, x: number, y: number): void {
		text.textContent = label;
		const width = Math.max(38, label.length * 7.2 + 12);
		const height = 22;
		bg.setAttribute('x', String(x - width / 2));
		bg.setAttribute('y', String(y - height / 2));
		bg.setAttribute('width', String(width));
		bg.setAttribute('height', String(height));
		text.setAttribute('x', String(x));
		text.setAttribute('y', String(y));
		group.style.display = '';
	}

	function sync(): void {
		if (!state) {
			arrowGroup.visible = false;
			previewGroup.visible = false;
			svg.style.display = 'none';
			return;
		}
		const width = host.clientWidth, height = host.clientHeight;
		if (!width || !height) return;

		const camera = getCamera();
		camera.updateMatrixWorld();
		const wpp = worldPerPixelAt(camera, anchor3D, height);
		const sign = state.signedDistance < 0 ? -1 : 1;
		tempDir.copy(cameraFacingAxis(camera, anchor3D, normal3D)).multiplyScalar(sign);
		const arrowStyle = VIEWPORT_STYLES.gizmos.arrow;
		const outline = arrowStyle.outlineWidthPx * wpp;
		const shaftLen = (arrowStyle.lengthPx - arrowStyle.coneLengthPx) * wpp;
		const coneLen = arrowStyle.coneLengthPx * wpp;
		const coneRad = arrowStyle.coneRadiusPx * wpp;
		const shaftRad = (arrowHovered || arrowDrag ? arrowStyle.activeShaftRadiusPx : arrowStyle.shaftRadiusPx) * wpp;
		const anchorRad = arrowStyle.anchorRadiusPx * wpp;
		const coneSlant = Math.hypot(coneRad, coneLen);
		const coneOutlineRad = outline > 0 && coneLen > 1e-9 ? coneRad + outline * (coneSlant + coneRad) / coneLen : coneRad;
		const coneOutlineLen = coneLen + outline + (outline > 0 && coneRad > 1e-9 ? outline * coneSlant / coneRad : 0);

		tempQuat.setFromUnitVectors(upAxis, tempDir);
		anchorDotOutline.position.copy(anchor3D);
		anchorDotOutline.scale.setScalar(anchorRad + outline);

		anchorDot.position.copy(anchor3D);
		anchorDot.scale.setScalar(anchorRad);

		shaftOutlineMesh.position.copy(anchor3D);
		shaftOutlineMesh.quaternion.copy(tempQuat);
		shaftOutlineMesh.scale.set(shaftRad + outline, shaftLen, shaftRad + outline);

		shaftMesh.position.copy(anchor3D);
		shaftMesh.quaternion.copy(tempQuat);
		shaftMesh.scale.set(shaftRad, shaftLen, shaftRad);

		shaftHitMesh.position.copy(anchor3D);
		shaftHitMesh.quaternion.copy(tempQuat);
		shaftHitMesh.scale.set(11 * wpp, shaftLen, 11 * wpp);

		tempTip.copy(anchor3D).addScaledVector(tempDir, shaftLen);
		tempConeOutlineBase.copy(tempTip).addScaledVector(tempDir, -outline);
		coneOutlineMesh.position.copy(tempConeOutlineBase);
		coneOutlineMesh.quaternion.copy(tempQuat);
		coneOutlineMesh.scale.set(coneOutlineRad, coneOutlineLen, coneOutlineRad);

		coneMesh.position.copy(tempTip);
		coneMesh.quaternion.copy(tempQuat);
		coneMesh.scale.set(coneRad, coneLen, coneRad);

		coneHitMesh.position.copy(tempTip);
		coneHitMesh.quaternion.copy(tempQuat);
		coneHitMesh.scale.set(15 * wpp, coneLen * 1.4, 15 * wpp);

		arrowGroup.visible = true;
		arrowGroup.updateMatrixWorld(true);

		// Project anchor3D to 2D screen for the 100px upward semicircle
		projectedAnchor.copy(anchor3D).project(camera);
		if (projectedAnchor.z > 1 || projectedAnchor.z < -1) {
			svg.style.display = 'none';
			return;
		}
		const cx = (projectedAnchor.x * 0.5 + 0.5) * width;
		const cy = (-projectedAnchor.y * 0.5 + 0.5) * height;
		lastCenter = { x: cx, y: cy };

		const R = TAPER_RADIUS_PX;
		const arcD = `M ${(cx - R).toFixed(1)} ${cy.toFixed(1)} A ${R} ${R} 0 0 1 ${(cx + R).toFixed(1)} ${cy.toFixed(1)}`;
		trackArc.setAttribute('d', arcD);
		trackHit.setAttribute('d', arcD);

		const rad = state.taperAngle * Math.PI / 180;
		const hx = cx + R * Math.sin(rad);
		const hy = cy - R * Math.cos(rad);

		if (Math.abs(state.taperAngle) > 0.05) {
			const topX = cx, topY = cy - R;
			const sweepFlag = state.taperAngle > 0 ? 1 : 0;
			sweepArc.setAttribute('d', `M ${topX.toFixed(1)} ${topY.toFixed(1)} A ${R} ${R} 0 0 ${sweepFlag} ${hx.toFixed(1)} ${hy.toFixed(1)}`);
			sweepArc.style.display = '';
		} else {
			sweepArc.style.display = 'none';
		}

		radialLine.setAttribute('x1', cx.toFixed(1));
		radialLine.setAttribute('y1', cy.toFixed(1));
		radialLine.setAttribute('x2', hx.toFixed(1));
		radialLine.setAttribute('y2', hy.toFixed(1));

		for (const { angle, line } of tickLines) {
			const a = angle * Math.PI / 180;
			const sin = Math.sin(a), cos = Math.cos(a);
			const isMajor = angle === 0 || Math.abs(angle) === 45;
			const isActive = Math.abs(state.taperAngle - angle) < 0.05;
			const inner = R - (isMajor ? 7 : 4.5);
			const outer = R + (isMajor ? 7 : 4.5);
			line.setAttribute('x1', (cx + inner * sin).toFixed(1));
			line.setAttribute('y1', (cy - inner * cos).toFixed(1));
			line.setAttribute('x2', (cx + outer * sin).toFixed(1));
			line.setAttribute('y2', (cy - outer * cos).toFixed(1));
			line.classList.toggle('active', isActive);
		}

		handleHit.setAttribute('cx', hx.toFixed(1));
		handleHit.setAttribute('cy', hy.toFixed(1));
		handleDot.setAttribute('cx', hx.toFixed(1));
		handleDot.setAttribute('cy', hy.toFixed(1));
		handleDot.setAttribute('r', String(taperDrag || taperHovered ? VIEWPORT_STYLES.gizmos.arc.activeHandleRadiusPx : VIEWPORT_STYLES.gizmos.arc.handleRadiusPx));
		handleDot.classList.toggle('active', Boolean(taperDrag || taperHovered));
		handleDot.classList.toggle('snapped', snappedAngle);

		const pillR = R + 24;
		const px = cx + pillR * Math.sin(rad);
		const py = cy - pillR * Math.cos(rad);
		updatePill(anglePillGroup, anglePillBg, anglePillText, formatAngle(state.taperAngle), px, py);

		// Distance pill near the 3D arrow tip
		projectedTip.copy(tempTip).addScaledVector(tempDir, coneLen * 0.5).project(camera);
		if (projectedTip.z >= -1 && projectedTip.z <= 1) {
			const tx = (projectedTip.x * 0.5 + 0.5) * width;
			const ty = (-projectedTip.y * 0.5 + 0.5) * height;
			updatePill(distPillGroup, distPillBg, distPillText, formatDistance(state.signedDistance), tx + 42, ty);
		} else {
			distPillGroup.style.display = 'none';
		}

		svg.classList.toggle('is-cut', state.isCut);
		svg.style.display = '';
	}

	function setState(next: ExtrudeGizmoState | undefined): void {
		const profilesChanged = !state || !next
			|| state.plane !== next.plane
			|| state.profiles.length !== next.profiles.length
			|| state.profiles.some((p, i) => p !== next.profiles[i]);
		state = next && next.profiles.length ? { ...next } : undefined;
		if (state) {
			if (profilesChanged) {
				const [cu, cv] = profilesCentroid2D(state.profiles);
				const { origin, x_dir: x, y_dir: y } = state.plane;
				anchor3D.set(
					origin[0] + cu * x[0] + cv * y[0],
					origin[1] + cu * x[1] + cv * y[1],
					origin[2] + cu * x[2] + cv * y[2],
				);
				normal3D.set(x[0], x[1], x[2]).cross(new Vector3(y[0], y[1], y[2])).normalize();
				previewSignature = '';
			}
			snappedAngle = TAPER_SNAP_ANGLES.some(a => Math.abs(state!.taperAngle - a) < 0.05);
			rebuildPreview();
			if (currentTheme) applyPreviewColors(currentTheme);
		} else {
			arrowHovered = false;
			taperHovered = false;
			if (arrowDrag || taperDrag) {
				arrowDrag = undefined;
				taperDrag = undefined;
				controls.enabled = true;
			}
			previewGroup.visible = false;
			previewSignature = '';
		}
		sync();
	}

	function projectRayToAxis(ndc: Vector2): number | undefined {
		const camera = getCamera();
		camera.updateMatrixWorld();
		raycaster.setFromCamera(ndc, camera);
		const ro = raycaster.ray.origin;
		const rd = raycaster.ray.direction;
		const w = anchor3D.clone().sub(ro);
		const dir = arrowDragAxis(camera, anchor3D, normal3D);
		const b = dir.dot(rd);
		const denom = 1 - b * b;
		if (denom < 1e-4) return undefined;
		const d = dir.dot(w);
		const e = rd.dot(w);
		return (b * e - d) / denom;
	}

	function isArrowHit(ndc: Vector2): boolean {
		if (!state || !arrowGroup.visible) return false;
		sync();
		raycaster.setFromCamera(ndc, getCamera());
		return raycaster.intersectObjects(arrowHitMeshes, false).length > 0;
	}

	function setArrowHovered(hovered: boolean): boolean {
		if (arrowHovered === hovered) return false;
		arrowHovered = hovered;
		if (currentTheme) applyPreviewColors(currentTheme);
		sync();
		return true;
	}

	function beginArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!state || !isArrowHit(ndc)) return false;
		const startT = projectRayToAxis(ndc);
		if (startT === undefined) return false;
		arrowDrag = { pointerId: event.pointerId, startDist: state.signedDistance, startT };
		controls.enabled = false;
		if (currentTheme) applyPreviewColors(currentTheme);
		sync();
		return true;
	}

	function moveArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!arrowDrag || !state || event.pointerId !== arrowDrag.pointerId) return false;
		const t = projectRayToAxis(ndc);
		if (t === undefined) return true;
		const raw = arrowDrag.startDist + (t - arrowDrag.startT);
		const step = event.shiftKey ? 0.1 : 0.5;
		const snapped = Math.round(raw / step) * step;
		if (Math.abs(snapped - state.signedDistance) < 1e-6) return true;
		state.signedDistance = snapped;
		rebuildPreview();
		sync();
		callbacks.onDistanceChange(snapped, false);
		callbacks.requestRender();
		return true;
	}

	function endArrowDrag(event: PointerEvent): boolean {
		if (!arrowDrag || event.pointerId !== arrowDrag.pointerId) return false;
		arrowDrag = undefined;
		controls.enabled = true;
		if (currentTheme) applyPreviewColors(currentTheme);
		sync();
		if (state) callbacks.onDistanceChange(state.signedDistance, true);
		callbacks.requestRender();
		return true;
	}

	// 2D Taper semicircle pointer events
	function updateTaperFromEvent(event: PointerEvent, commit: boolean): void {
		if (!state) return;
		const rect = host.getBoundingClientRect();
		const px = event.clientX - rect.left;
		const py = event.clientY - rect.top;
		const dx = px - lastCenter.x;
		const dy = lastCenter.y - py;
		let rawDeg: number;
		if (dy < 0 && Math.abs(dx) > 4) {
			rawDeg = dx < 0 ? -TAPER_MAX_DEG : TAPER_MAX_DEG;
		} else {
			rawDeg = Math.atan2(dx, Math.max(0, dy)) * 180 / Math.PI;
		}
		const result = snapTaperAngle(rawDeg, event.shiftKey);
		snappedAngle = result.snapped;
		const changed = Math.abs(result.angle - state.taperAngle) > 1e-6;
		state.taperAngle = result.angle;
		if (changed) {
			rebuildPreview();
			sync();
			callbacks.onTaperChange(result.angle, commit);
			callbacks.requestRender();
		} else if (commit) {
			callbacks.onTaperChange(result.angle, true);
		}
	}

	for (const target of [handleHit, trackHit]) {
		target.addEventListener('pointerenter', () => {
			taperHovered = true;
			sync();
		});
		target.addEventListener('pointerleave', () => {
			taperHovered = false;
			sync();
		});
		target.addEventListener('pointerdown', event => {
			if (!event.isPrimary || event.button !== 0 || !state) return;
			event.stopPropagation();
			event.preventDefault();
			taperDrag = { pointerId: event.pointerId };
			controls.enabled = false;
			target.setPointerCapture(event.pointerId);
			updateTaperFromEvent(event, false);
		});
		target.addEventListener('pointermove', event => {
			if (!taperDrag || event.pointerId !== taperDrag.pointerId) return;
			event.stopPropagation();
			updateTaperFromEvent(event, false);
		});
		const finishTaper = (event: PointerEvent) => {
			if (!taperDrag || event.pointerId !== taperDrag.pointerId) return;
			event.stopPropagation();
			taperDrag = undefined;
			controls.enabled = true;
			updateTaperFromEvent(event, true);
			sync();
		};
		target.addEventListener('pointerup', finishTaper);
		target.addEventListener('pointercancel', finishTaper);
	}

	return {
		setState,
		setTheme,
		sync,
		isArrowHit,
		setArrowHovered,
		beginArrowDrag,
		moveArrowDrag,
		endArrowDrag,
		isDragging: () => Boolean(arrowDrag || taperDrag),
		isArrowActive: () => Boolean(arrowHovered || arrowDrag),
		getState: () => state,
	};
}
