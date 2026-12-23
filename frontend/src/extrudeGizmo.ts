import {
	BufferAttribute, BufferGeometry, DoubleSide, EdgesGeometry, Group,
	LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshPhysicalMaterial, Path,
	Scene, Shape, ShapeGeometry, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import type { ViewportCamera } from './camera';
import type { BodyPick, ExtrudeDirection, Operation, SketchPlane } from './modelProtocol';
import type { Coordinates, Loop, Profile } from './sketchProtocol';
import { operationColor, resolveColor, VIEWPORT_STYLES } from './styles';
import type { TransformGizmoState } from './transformGizmo';

export const TAPER_SNAP_ANGLES = [-75, -60, -45, -30, -22.5, -15, 0, 15, 22.5, 30, 45, 60, 75] as const;
const TAPER_RADIUS_PX = VIEWPORT_STYLES.gizmos.arc.taperRadiusPx;
const TAPER_SNAP_THRESHOLD_DEG = 3.5;
const TAPER_MAX_DEG = 89;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ExtrudeGizmoState {
	plane: SketchPlane;
	profiles: readonly Profile[];
	/** Where the arrows stand when curves are extruded into a surface: no profile, preview or taper. */
	anchor?: Coordinates;
	direction: ExtrudeDirection;
	signedDistance: number;
	distance2: number;
	taperAngle: number;
	taperAngle2: number;
	offset: number;
	operation: Operation;
	selectedProfiles: readonly { sketchId: number; regionIndex: number }[];
	selectedFaces: readonly BodyPick[];
}

export type ExtrudeSide = 1 | 2;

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
	onTaperChange: (side: ExtrudeSide, taperAngle: number) => void;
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

function oppositeSideSign(state: ExtrudeGizmoState): number {
	return state.signedDistance < 0 ? 1 : -1;
}

function buildExtrudePreviewGeometry(state: ExtrudeGizmoState): BufferGeometry | undefined {
	const { plane, profiles, direction, signedDistance, distance2, taperAngle, taperAngle2, offset } = state;
	const oppositeDistance = direction === 'two' ? oppositeSideSign(state) * distance2
		: direction === 'symmetric' ? -signedDistance : 0;
	const sections = [
		{ distance: signedDistance, angle: taperAngle },
		{ distance: oppositeDistance, angle: direction === 'symmetric' ? taperAngle : taperAngle2 },
	].filter(({ distance }) => Math.abs(distance) >= 1e-4);
	if (!sections.length || !profiles.length) return undefined;

	const ox = plane.origin[0], oy = plane.origin[1], oz = plane.origin[2];
	const ux = plane.x_dir[0], uy = plane.x_dir[1], uz = plane.x_dir[2];
	const vx = plane.y_dir[0], vy = plane.y_dir[1], vz = plane.y_dir[2];
	const normal = new Vector3(ux, uy, uz).cross(new Vector3(vx, vy, vz)).normalize();
	const nx = normal.x, ny = normal.y, nz = normal.z;

	const positions: number[] = [];
	const push3D = (u: number, v: number, h: number) => {
		h += offset;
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

	for (const profile of profiles) {
		const outer = orientRing(loopToPoints2D(profile.outer), true);
		if (outer.length < 3) continue;
		const holes = profile.holes.map(hole => orientRing(loopToPoints2D(hole), false)).filter(h => h.length >= 3);
		const rings = [outer, ...holes];
		for (const { distance, angle } of sections) {
			const taperOffset = Math.abs(distance) * Math.tan(angle * Math.PI / 180);
			const top = rings.map(ring => offsetRing2D(ring, taperOffset));
			const positive = distance > 0;
			if (sections.length === 1) appendCap(ringsToShapeGeometry(outer, holes), 0, positive);
			appendCap(ringsToShapeGeometry(top[0], top.slice(1)), distance, !positive);

			const [low, high] = positive ? [rings, top] : [top, rings];
			const lowHeight = Math.min(0, distance), highHeight = Math.max(0, distance);
			for (let ring = 0; ring < low.length; ring++) {
				const count = low[ring].length;
				for (let i = 0; i < count; i++) {
					const next = (i + 1) % count;
					const b0 = low[ring][i], b1 = low[ring][next];
					const t0 = high[ring][i], t1 = high[ring][next];
					push3D(...b0, lowHeight);
					push3D(...b1, lowHeight);
					push3D(...t1, highHeight);
					push3D(...b0, lowHeight);
					push3D(...t1, highHeight);
					push3D(...t0, highHeight);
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
	const anchor3D = new Vector3();
	const normal3D = new Vector3(0, 0, 1);
	let taperDrag: { side: ExtrudeSide; pointerId: number; target: SVGElement } | undefined;
	let previewHeld = false;
	let heldOperation: Operation = 'new';

	// 3D Preview mesh
	const previewFillMaterial = new MeshPhysicalMaterial({
		...VIEWPORT_STYLES.solidMaterial,
		side: DoubleSide,
		polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
	});
	const previewEdgeMaterial = new LineBasicMaterial({
		transparent: true, opacity: VIEWPORT_STYLES.previews.extrude.edgeOpacity, depthWrite: false, toneMapped: false,
	});
	const previewMesh = new Mesh(new BufferGeometry(), previewFillMaterial);
	const previewEdges = new LineSegments(new BufferGeometry(), previewEdgeMaterial);
	previewMesh.renderOrder = VIEWPORT_STYLES.renderOrder.previewFill;
	previewEdges.renderOrder = VIEWPORT_STYLES.renderOrder.previewEdges;
	const previewGroup = new Group();
	previewGroup.visible = false;
	previewGroup.add(previewMesh, previewEdges);
	scene.add(previewGroup);

	const svg = svgEl('svg', { class: 'mircad-extrude-gizmo', 'aria-hidden': 'true' });
	svg.style.display = 'none';
	host.append(svg);
	let previewSignature = '';

	function rebuildPreview(): void {
		if (!state || !state.profiles.length) {
			previewGroup.visible = false;
			previewSignature = '';
			return;
		}
		const sig = [state.direction, state.signedDistance, state.distance2, state.taperAngle, state.taperAngle2, state.offset].join('|');
		if (sig === previewSignature && previewMesh.geometry.getAttribute('position')) return;
		previewSignature = sig;
		previewMesh.geometry.dispose();
		previewEdges.geometry.dispose();
		const geom = buildExtrudePreviewGeometry(state);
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
		const operation = previewHeld ? heldOperation : state?.operation;
		if (previewHeld && operation !== 'cut' && operation !== 'intersect') {
			previewFillMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.surface.color, theme));
			previewEdgeMaterial.color.set(resolveColor(VIEWPORT_STYLES.body.edges.color, theme));
			previewEdgeMaterial.opacity = VIEWPORT_STYLES.body.edges.opacity;
			return;
		}
		const previewStyle = VIEWPORT_STYLES.previews.extrude;
		const previewColor = resolveColor(operationColor(operation, previewStyle.color), theme);
		previewFillMaterial.color.set(previewColor);
		previewEdgeMaterial.color.set(previewColor);
		previewEdgeMaterial.opacity = previewStyle.edgeOpacity;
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

	function finishTaperDrag(): void {
		if (!taperDrag) return;
		const { target, pointerId } = taperDrag;
		taperDrag = undefined;
		controls.enabled = true;
		if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
	}

	function makeTaperControl(side: ExtrudeSide) {
		const angleKey = side === 1 ? 'taperAngle' : 'taperAngle2';
		const gizmoRoot = svgEl('g', { 'data-side': String(side) });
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

		gizmoRoot.append(trackArc, sweepArc, radialLine, ticksGroup, trackHit, handleHit, handleDot, anglePillGroup);
		svg.append(gizmoRoot);

		let center: { x: number; y: number } | undefined;
		let up = -1;
		let hovered = false;
		let snapped = true;

		function render(point: typeof center, vertical: number): void {
			center = point;
			up = vertical;
			gizmoRoot.style.display = center && state ? '' : 'none';
			if (!center || !state) {
				hovered = false;
				return;
			}
			const { x: cx, y: cy } = center;
			const angleValue = state[angleKey];
			const R = TAPER_RADIUS_PX;
			const arcD = `M ${(cx - R).toFixed(1)} ${cy.toFixed(1)} A ${R} ${R} 0 0 ${up < 0 ? 1 : 0} ${(cx + R).toFixed(1)} ${cy.toFixed(1)}`;
			trackArc.setAttribute('d', arcD);
			trackHit.setAttribute('d', arcD);

			const rad = angleValue * Math.PI / 180;
			const hx = cx + R * Math.sin(rad);
			const hy = cy + up * R * Math.cos(rad);

			if (Math.abs(angleValue) > 0.05) {
				const topX = cx, topY = cy + up * R;
				const sweepFlag = angleValue * up < 0 ? 1 : 0;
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
				const isActive = Math.abs(angleValue - angle) < 0.05;
				const inner = R - (isMajor ? 7 : 4.5);
				const outer = R + (isMajor ? 7 : 4.5);
				line.setAttribute('x1', (cx + inner * sin).toFixed(1));
				line.setAttribute('y1', (cy + up * inner * cos).toFixed(1));
				line.setAttribute('x2', (cx + outer * sin).toFixed(1));
				line.setAttribute('y2', (cy + up * outer * cos).toFixed(1));
				line.classList.toggle('active', isActive);
			}

			handleHit.setAttribute('cx', hx.toFixed(1));
			handleHit.setAttribute('cy', hy.toFixed(1));
			handleDot.setAttribute('cx', hx.toFixed(1));
			handleDot.setAttribute('cy', hy.toFixed(1));
			handleDot.setAttribute('r', String(taperDrag?.side === side || hovered ? VIEWPORT_STYLES.gizmos.arc.activeHandleRadiusPx : VIEWPORT_STYLES.gizmos.arc.handleRadiusPx));
			handleDot.classList.toggle('active', Boolean(taperDrag?.side === side || hovered));
			handleDot.classList.toggle('snapped', snapped);

			const pillR = R + 24;
			const px = cx + pillR * Math.sin(rad);
			const py = cy + up * pillR * Math.cos(rad);
			const label = state.direction === 'two' ? `${side} · ${formatAngle(angleValue)}` : formatAngle(angleValue);
			updatePill(anglePillGroup, anglePillBg, anglePillText, label, px, py);
		}

		function updateAngle(event: PointerEvent): void {
			if (!state || !center) return;
			const rect = host.getBoundingClientRect();
			const dx = event.clientX - rect.left - center.x;
			const dy = up * (event.clientY - rect.top - center.y);
			const result = snapTaperAngle(Math.atan2(dx, Math.max(0, dy)) * 180 / Math.PI, event.shiftKey);
			snapped = result.snapped;
			if (Math.abs(result.angle - state[angleKey]) > 1e-6) {
				state[angleKey] = result.angle;
				rebuildPreview();
				callbacks.onTaperChange(side, result.angle);
			}
			callbacks.requestRender();
		}

		for (const target of [handleHit, trackHit]) {
			target.addEventListener('pointerenter', () => {
				hovered = true;
				sync();
			});
			target.addEventListener('pointerleave', () => {
				hovered = false;
				sync();
			});
			target.addEventListener('pointerdown', event => {
				if (!event.isPrimary || event.button !== 0 || !state || !center || taperDrag) return;
				event.stopPropagation();
				event.preventDefault();
				target.setPointerCapture(event.pointerId);
				taperDrag = { side, pointerId: event.pointerId, target };
				controls.enabled = false;
				updateAngle(event);
			});
			target.addEventListener('pointermove', event => {
				if (taperDrag?.target !== target || event.pointerId !== taperDrag.pointerId) return;
				event.stopPropagation();
				updateAngle(event);
			});
			const finish = (event: PointerEvent) => {
				if (taperDrag?.target !== target || event.pointerId !== taperDrag.pointerId) return;
				event.stopPropagation();
				finishTaperDrag();
				if (event.type === 'pointerup') updateAngle(event);
				else sync();
			};
			target.addEventListener('pointerup', finish);
			target.addEventListener('pointercancel', finish);
			target.addEventListener('lostpointercapture', finish);
		}

		function syncSnap(angle: number): void {
			snapped = TAPER_SNAP_ANGLES.some(tick => Math.abs(angle - tick) < 0.05);
		}

		return { render, syncSnap };
	}

	const taper1 = makeTaperControl(1);
	const taper2 = makeTaperControl(2);
	const projectedEnd = new Vector3();

	function sync(): void {
		svg.style.display = state && !state.anchor ? '' : 'none';
		if (!state || state.anchor) {
			taper1.render(undefined, -1);
			taper2.render(undefined, 1);
			if (!previewHeld) previewGroup.visible = false;
			return;
		}
		const width = host.clientWidth, height = host.clientHeight;
		if (!width || !height) return;
		const camera = getCamera();
		camera.updateMatrixWorld();

		const offset = state.offset;
		const projectEnd = (distance: number) => {
			const point = projectedEnd.copy(anchor3D).addScaledVector(normal3D, offset + distance).project(camera);
			if (point.z < -1 || point.z > 1) return;
			return { x: (point.x + 1) * width / 2, y: (1 - point.y) * height / 2 };
		};
		const first = projectEnd(state.signedDistance);
		const second = state.direction === 'two' ? projectEnd(oppositeSideSign(state) * state.distance2) : undefined;
		// Keep both arcs accessible when the ends project to the same point.
		const up = first && second && first.y > second.y ? 1 : -1;
		taper1.render(first, up);
		taper2.render(second, -up);
		svg.classList.toggle('is-cut', state.operation === 'cut');
		svg.classList.toggle('is-intersect', state.operation === 'intersect');
	}

	function distanceHandle(side: ExtrudeSide): TransformGizmoState | undefined {
		if (!state || (side === 2 && state.direction !== 'two')) return;
		const axisSign = side === 2 ? oppositeSideSign(state) : 1;
		const distance = side === 2 ? state.distance2 : state.signedDistance;
		const { x_dir: x, y_dir: y } = state.plane;
		return {
			origin: anchor3D.clone().addScaledVector(normal3D, state.offset + axisSign * distance).toArray(),
			axes: { x, y, z: normal3D.clone().multiplyScalar(axisSign).toArray() },
			translation: [0, 0, distance],
			rotation: [0, 0, 0],
			translateAxes: ['z'],
			translatePlanes: [],
			rotateAxes: [],
			axisLabels: ['', '', state.direction === 'two' ? `${side} ·` : ''],
			axisColors: { z: operationColor(state.operation, VIEWPORT_STYLES.gizmos.arrow.color) },
			flipNegativeAxes: side === 1,
			arrowAnchor: 'tail',
		};
	}

	function setState(next: ExtrudeGizmoState | undefined): void {
		const profilesChanged = !state || !next
			|| state.plane !== next.plane
			|| state.profiles.length !== next.profiles.length
			|| state.profiles.some((p, i) => p !== next.profiles[i])
			|| state.anchor?.[0] !== next.anchor?.[0] || state.anchor?.[1] !== next.anchor?.[1];
		state = next && (next.profiles.length || next.anchor) ? { ...next } : undefined;
		if (!state || (state.direction !== 'two' && taperDrag?.side === 2)) finishTaperDrag();
		if (state) {
			previewHeld = false;
			if (profilesChanged) {
				const [cu, cv] = state.anchor ?? profilesCentroid2D(state.profiles);
				const { origin, x_dir: x, y_dir: y } = state.plane;
				anchor3D.set(
					origin[0] + cu * x[0] + cv * y[0],
					origin[1] + cu * x[1] + cv * y[1],
					origin[2] + cu * x[2] + cv * y[2],
				);
				normal3D.set(x[0], x[1], x[2]).cross(new Vector3(y[0], y[1], y[2])).normalize();
				previewSignature = '';
			}
			taper1.syncSnap(state.taperAngle);
			taper2.syncSnap(state.taperAngle2);
			rebuildPreview();
			if (currentTheme) applyPreviewColors(currentTheme);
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
		isDragging: () => Boolean(taperDrag),
		getState: () => state,
		distanceHandle,
	};
}
