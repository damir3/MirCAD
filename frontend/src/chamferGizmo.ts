import {
	ConeGeometry, CylinderGeometry, Group, Mesh, MeshBasicMaterial,
	Quaternion, Raycaster, Scene, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { arrowDragAxis, cameraDirectionFrom, cameraFacingAxis, worldPerPixelAt, type ViewportCamera } from './camera';
import type { ChamferFrame, ChamferParameters } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

const ANGLE_RADIUS_PX = VIEWPORT_STYLES.gizmos.arc.chamferRadiusPx;
const ANGLE_SNAP_STEP_DEG = 15;
const ANGLE_SNAP_THRESHOLD_DEG = 3.5;
const ANGLE_ARC_STEP_DEG = 4;
const MIN_DISTANCE = 0.1;
const MIN_ANGLE_DEG = 1;
const ANGLE_MARGIN_DEG = 1;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ChamferGizmoState {
	frame: ChamferFrame;
	parameters: ChamferParameters;
}

export interface ChamferGizmoCallbacks {
	onChange: (parameters: ChamferParameters, commit: boolean) => void;
	requestRender: () => void;
}

interface AngleBasis {
	center: Vector3;
	axisDir: Vector3;
	uDir: Vector3;
	vDir: Vector3;
	maxAngleDeg: number;
}

interface ArrowMeshes {
	side: 1 | 2;
	material: MeshBasicMaterial;
	group: Group;
	shaftOutline: Mesh;
	coneOutline: Mesh;
	shaft: Mesh;
	shaftHit: Mesh;
	cone: Mesh;
	coneHit: Mesh;
}

interface PillElements {
	group: SVGGElement;
	bg: SVGRectElement;
	text: SVGTextElement;
}

interface PillBox {
	x: number;
	y: number;
	w: number;
	h: number;
	label: string;
	visible: boolean;
}

interface ArrowDrag {
	side: 1 | 2;
	pointerId: number;
	anchor: Vector3;
	dir: Vector3;
	dragScale: number;
	startDist: number;
	startT: number;
}

interface AngleDrag {
	pointerId: number;
	accumulated: number;
	lastRawDeg: number | undefined;
	lastClientX: number;
	lastClientY: number;
	target: Element;
}

function computeBisector(frame: ChamferFrame): Vector3 {
	const d1 = new Vector3(...frame.dir1);
	const d2 = new Vector3(...frame.dir2);
	if (d1.lengthSq() > 1e-12) d1.normalize();
	if (d2.lengthSq() > 1e-12) d2.normalize();
	const sum = d1.clone().add(d2);
	if (sum.lengthSq() > 1e-10) return sum.normalize();
	return d1.lengthSq() > 1e-12 ? d1 : new Vector3(0, 0, 1);
}

function clampedHalfWedge(wedge: number): number {
	const half = Number.isFinite(wedge) ? wedge * 0.5 : Math.PI * 0.25;
	return Math.max(1e-3, Math.min(Math.PI * 0.5 - 1e-3, half));
}

function chamferBisectorScale(wedge: number): number {
	return Math.max(0, Math.cos(clampedHalfWedge(wedge)));
}

function pillSize(label: string): { w: number; h: number } {
	return { w: Math.max(38, label.length * 7.2 + 12), h: 22 };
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

function formatDistance(distance: number): string {
	const rounded = Math.round(distance * 100) / 100;
	return `${Number.isInteger(rounded) ? rounded : Number(rounded.toFixed(2))} mm`;
}

function formatAngle(angle: number): string {
	const rounded = Math.round(angle * 10) / 10;
	const clean = rounded === 0 ? 0 : rounded;
	const text = Number.isInteger(clean) ? String(clean) : clean.toFixed(1);
	return `${text}°`;
}

function snapChamferAngle(rawDeg: number, minAngle: number, maxAngle: number, disableSnap: boolean): { angle: number; snapped: boolean } {
	const clamped = clamp(rawDeg, minAngle, maxAngle);
	if (!disableSnap) {
		const nearest = Math.round(clamped / ANGLE_SNAP_STEP_DEG) * ANGLE_SNAP_STEP_DEG;
		if (nearest >= minAngle - 1e-6 && nearest <= maxAngle + 1e-6 && Math.abs(clamped - nearest) <= ANGLE_SNAP_THRESHOLD_DEG) {
			return { angle: nearest, snapped: true };
		}
	}
	const rounded = clamp(Math.round(clamped * 2) / 2, minAngle, maxAngle);
	return { angle: rounded, snapped: false };
}

function isAngleSnapped(angle: number, minAngle: number, maxAngle: number): boolean {
	const nearest = Math.round(angle / ANGLE_SNAP_STEP_DEG) * ANGLE_SNAP_STEP_DEG;
	return nearest >= minAngle - 1e-6 && nearest <= maxAngle + 1e-6 && Math.abs(angle - nearest) < 0.05;
}

function computeAngleBasis(frame: ChamferFrame, flip: boolean): AngleBasis | undefined {
	const center = new Vector3(...frame.origin);
	const primary = new Vector3(...(flip ? frame.dir2 : frame.dir1));
	const secondary = new Vector3(...(flip ? frame.dir1 : frame.dir2));
	if (primary.lengthSq() < 1e-10 || secondary.lengthSq() < 1e-10) return undefined;
	primary.normalize();
	secondary.normalize();

	// At angle 0° the chamfer is parallel to face 1 (-primary); at angle (180° - wedge)
	// it aligns with face 2 (+secondary). This keeps the arc in open space away from
	// the distance arrow (+primary) and aligns the radial line with the bevel slope.
	const uDir = primary.clone().negate();
	const vDir = secondary.clone().addScaledVector(primary, -secondary.dot(primary));
	if (vDir.lengthSq() < 1e-10) return undefined;
	vDir.normalize();
	const axisDir = new Vector3().crossVectors(uDir, vDir);
	if (axisDir.lengthSq() < 1e-10) return undefined;
	axisDir.normalize();

	const wedgeDeg = frame.wedge * 180 / Math.PI;
	const maxAngleDeg = clamp(180 - wedgeDeg, MIN_ANGLE_DEG + ANGLE_MARGIN_DEG + 1, 179);
	return { center, axisDir, uDir, vDir, maxAngleDeg };
}

export function createChamferGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: ChamferGizmoCallbacks,
) {
	let state: ChamferGizmoState | undefined;
	let angleBasis: AngleBasis | undefined;
	let hoveredArrow: 1 | 2 | undefined;
	let angleHovered = false;
	let arrowDrag: ArrowDrag | undefined;
	let angleDrag: AngleDrag | undefined;
	let currentTheme: Theme | undefined;
	let currentRadius3D = 1;

	// Shared 3D geometries for distance arrows (matching extrudeGizmo)
	const arrowHitMaterial = new MeshBasicMaterial({ visible: false });
	const outlineMaterial = new MeshBasicMaterial({
		depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity, toneMapped: false,
	});
	const shaftGeo = new CylinderGeometry(1, 1, 1, 10);
	shaftGeo.translate(0, 0.5, 0);
	const coneGeo = new ConeGeometry(1, 1, 16);
	coneGeo.translate(0, 0.5, 0);

	function makeArrow(side: 1 | 2): ArrowMeshes {
		const material = new MeshBasicMaterial({
			depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity, toneMapped: false,
		});
		const shaftOutline = new Mesh(shaftGeo, outlineMaterial);
		const coneOutline = new Mesh(coneGeo, outlineMaterial);
		const shaft = new Mesh(shaftGeo, material);
		const shaftHit = new Mesh(shaftGeo, arrowHitMaterial);
		const cone = new Mesh(coneGeo, material);
		const coneHit = new Mesh(coneGeo, arrowHitMaterial);
		shaftOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
		coneOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
		shaft.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoShaft;
		cone.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoCone;
		shaftHit.userData.chamferArrowSide = side;
		coneHit.userData.chamferArrowSide = side;
		const group = new Group();
		group.visible = false;
		group.add(shaftOutline, coneOutline, shaft, shaftHit, cone, coneHit);
		return { side, material, group, shaftOutline, coneOutline, shaft, shaftHit, cone, coneHit };
	}

	const arrows: Record<1 | 2, ArrowMeshes> = {
		1: makeArrow(1),
		2: makeArrow(2),
	};
	const arrowRoot = new Group();
	arrowRoot.visible = false;
	arrowRoot.add(arrows[1].group, arrows[2].group);
	scene.add(arrowRoot);

	// 3D-projected SVG overlay for distance pills and angle gizmo (matching revolveGizmo)
	const svg = svgEl('svg', { class: 'mircad-chamfer-gizmo', 'aria-hidden': 'true' });
	const angleGroup = svgEl('g');
	const trackArc = svgEl('path', { class: 'mircad-taper-track' });
	const sweepArc = svgEl('path', { class: 'mircad-taper-sweep' });
	const trackHit = svgEl('path', { class: 'mircad-taper-hit' });
	const zeroLine = svgEl('line', { class: 'mircad-revolve-zero' });
	const maxLine = svgEl('line', { class: 'mircad-revolve-zero' });
	const radialLine = svgEl('line', { class: 'mircad-taper-radial' });
	const centerDot = svgEl('circle', { class: 'mircad-revolve-center', r: String(VIEWPORT_STYLES.gizmos.arc.centerDotRadiusPx) });
	const ticksGroup = svgEl('g');
	const tickAngles = [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165];
	const ticks = tickAngles.map(angle => {
		const major = angle % 90 === 0;
		const medium = !major && angle % 45 === 0;
		const cls = major ? 'mircad-taper-tick major' : medium ? 'mircad-taper-tick medium' : 'mircad-taper-tick';
		const line = svgEl('line', { class: cls });
		ticksGroup.append(line);
		return { angle, line };
	});
	const handleHit = svgEl('circle', { class: 'mircad-taper-handle-hit', r: '16' });
	const handleDot = svgEl('circle', { class: 'mircad-taper-handle', r: String(VIEWPORT_STYLES.gizmos.arc.handleRadiusPx) });

	function makePill(): PillElements {
		const group = svgEl('g', { class: 'mircad-gizmo-pill' });
		const bg = svgEl('rect', { rx: '4', ry: '4' });
		const text = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
		group.append(bg, text);
		group.style.display = 'none';
		return { group, bg, text };
	}

	const distPills: Record<1 | 2, PillElements> = { 1: makePill(), 2: makePill() };
	const anglePill = makePill();

	angleGroup.append(
		trackArc,
		sweepArc,
		zeroLine,
		maxLine,
		radialLine,
		centerDot,
		ticksGroup,
		trackHit,
		handleHit,
		handleDot,
		anglePill.group,
	);
	angleGroup.style.display = 'none';
	svg.append(angleGroup, distPills[2].group, distPills[1].group);
	svg.style.display = 'none';
	host.append(svg);

	const raycaster = new Raycaster();
	const upAxis = new Vector3(0, 1, 0);
	const tempVec = new Vector3();
	const tempQuat = new Quaternion();
	const tempTip = new Vector3();
	const tempFillTip = new Vector3();
	const tempTail = new Vector3();
	const tempConeBase = new Vector3();
	const tempShaftOutlinePos = new Vector3();
	const tempConeOutlineBase = new Vector3();
	const originVec = new Vector3();

	function applyColors(): void {
		if (!currentTheme) return;
		const base = resolveColor(VIEWPORT_STYLES.gizmos.arrow.color, currentTheme);
		const active = resolveColor(VIEWPORT_STYLES.gizmos.arrow.activeColor, currentTheme);
		outlineMaterial.color.set(resolveColor(VIEWPORT_STYLES.gizmos.arrow.outlineColor, currentTheme));
		arrows[1].material.color.set(hoveredArrow === 1 || arrowDrag?.side === 1 ? active : base);
		arrows[2].material.color.set(hoveredArrow === 2 || arrowDrag?.side === 2 ? active : base);
	}

	function setTheme(theme: Theme): void {
		currentTheme = theme;
		applyColors();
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

	function pointOnArc(radius: number, deg: number, out: Vector3): Vector3 {
		const rad = deg * Math.PI / 180;
		return out.copy(angleBasis!.center)
			.addScaledVector(angleBasis!.uDir, radius * Math.cos(rad))
			.addScaledVector(angleBasis!.vDir, radius * Math.sin(rad));
	}

	function buildArcPath(radius: number, startDeg: number, endDeg: number, width: number, height: number): string {
		const span = endDeg - startDeg;
		const steps = Math.max(2, Math.ceil(Math.abs(span) / ANGLE_ARC_STEP_DEG));
		let d = '';
		let penDown = false;
		const p = new Vector3();
		for (let i = 0; i <= steps; i++) {
			const deg = startDeg + span * (i / steps);
			pointOnArc(radius, deg, p);
			const screen = projectPoint(p, width, height);
			if (!screen) {
				penDown = false;
				continue;
			}
			d += `${penDown ? 'L' : 'M'}${screen.x.toFixed(1)} ${screen.y.toFixed(1)}`;
			penDown = true;
		}
		return d;
	}

	function setPillPosition(el: PillElements, label: string, x: number, y: number): PillBox {
		el.text.textContent = label;
		const { w, h } = pillSize(label);
		el.bg.setAttribute('x', (x - w / 2).toFixed(1));
		el.bg.setAttribute('y', (y - h / 2).toFixed(1));
		el.bg.setAttribute('width', w.toFixed(1));
		el.bg.setAttribute('height', String(h));
		el.text.setAttribute('x', x.toFixed(1));
		el.text.setAttribute('y', y.toFixed(1));
		el.group.style.display = '';
		return { x, y, w, h, label, visible: true };
	}

	function arrowSpec(side: 1 | 2): { dir: Vector3; tipOffset: number; dragScale: number; distance: number; label: string } | undefined {
		if (!state) return undefined;
		const { frame, parameters } = state;
		if (parameters.type === 'equal_distance') {
			if (side !== 1) return undefined;
			const dist = Number.isFinite(parameters.distance) && parameters.distance > 0 ? parameters.distance : 0;
			const scale = chamferBisectorScale(frame.wedge);
			return {
				dir: computeBisector(frame),
				tipOffset: dist * scale,
				dragScale: Math.max(scale, 0.1),
				distance: dist,
				label: formatDistance(dist),
			};
		}
		if (parameters.type === 'two_distances') {
			const raw = side === 1 ? parameters.distance1 : parameters.distance2;
			const dist = Number.isFinite(raw) && raw > 0 ? raw : 0;
			const dir = new Vector3(...(side === 1 ? frame.dir1 : frame.dir2)).normalize();
			return { dir, tipOffset: dist, dragScale: 1, distance: dist, label: `D${side} ${formatDistance(dist)}` };
		}
		if (side !== 1) return undefined;
		const dist = Number.isFinite(parameters.distance) && parameters.distance > 0 ? parameters.distance : 0;
		const dir = new Vector3(...(parameters.flip ? frame.dir2 : frame.dir1)).normalize();
		return { dir, tipOffset: dist, dragScale: 1, distance: dist, label: formatDistance(dist) };
	}

	function syncArrow(side: 1 | 2, width: number, height: number): PillBox {
		const mesh = arrows[side];
		const pill = distPills[side];
		const spec = arrowSpec(side);
		if (!spec) {
			mesh.group.visible = false;
			pill.group.style.display = 'none';
			return { x: 0, y: 0, w: 0, h: 0, label: '', visible: false };
		}

		const tipPos = tempTip.copy(originVec).addScaledVector(spec.dir, spec.tipOffset);
		const wpp = worldPerPixelAt(getCamera(), tipPos, height);
		const isActive = hoveredArrow === side || arrowDrag?.side === side;
		const arrowStyle = VIEWPORT_STYLES.gizmos.arrow;
		const outline = arrowStyle.outlineWidthPx * wpp;
		const totalLen = arrowStyle.edgeToolLengthPx * wpp;
		const coneLen = Math.min(arrowStyle.coneLengthPx * wpp, totalLen);
		const shaftLen = Math.max(0, totalLen - coneLen);
		const coneRad = arrowStyle.coneRadiusPx * wpp;
		const shaftRad = (isActive ? arrowStyle.activeShaftRadiusPx : arrowStyle.shaftRadiusPx) * wpp;

		const coneSlant = Math.hypot(coneRad, coneLen);
		const tipExt = outline > 0 && coneRad > 1e-9 ? outline * coneSlant / coneRad : 0;
		const coneOutlineRad = outline > 0 && coneLen > 1e-9 ? coneRad + outline * (coneSlant + coneRad) / coneLen : coneRad;
		const coneOutlineLen = coneLen + outline + tipExt;

		const visualDir = cameraFacingAxis(getCamera(), tipPos, spec.dir);
		tempQuat.setFromUnitVectors(upAxis, visualDir);
		const fillTip = tempFillTip.copy(tipPos).addScaledVector(visualDir, -tipExt);
		const tailPos = tempTail.copy(fillTip).addScaledVector(visualDir, -totalLen);
		const coneBase = tempConeBase.copy(fillTip).addScaledVector(visualDir, -coneLen);
		const shaftOutlinePos = tempShaftOutlinePos.copy(tailPos).addScaledVector(visualDir, -outline);
		const coneOutlineBase = tempConeOutlineBase.copy(coneBase).addScaledVector(visualDir, -outline);

		mesh.shaftOutline.position.copy(shaftOutlinePos);
		mesh.shaftOutline.quaternion.copy(tempQuat);
		mesh.shaftOutline.scale.set(shaftRad + outline, shaftLen + outline, shaftRad + outline);

		mesh.coneOutline.position.copy(coneOutlineBase);
		mesh.coneOutline.quaternion.copy(tempQuat);
		mesh.coneOutline.scale.set(coneOutlineRad, coneOutlineLen, coneOutlineRad);

		mesh.shaft.position.copy(tailPos);
		mesh.shaft.quaternion.copy(tempQuat);
		mesh.shaft.scale.set(shaftRad, shaftLen, shaftRad);

		mesh.shaftHit.position.copy(tailPos);
		mesh.shaftHit.quaternion.copy(tempQuat);
		mesh.shaftHit.scale.set(11 * wpp, shaftLen, 11 * wpp);

		mesh.cone.position.copy(coneBase);
		mesh.cone.quaternion.copy(tempQuat);
		mesh.cone.scale.set(coneRad, coneLen, coneRad);

		mesh.coneHit.position.copy(coneBase);
		mesh.coneHit.quaternion.copy(tempQuat);
		mesh.coneHit.scale.set(15 * wpp, coneLen * 1.4, 15 * wpp);
		mesh.group.visible = true;

		const tipScreen = projectPoint(tipPos, width, height);
		const tailScreen = projectPoint(shaftOutlinePos, width, height);
		if (tailScreen) {
			let outX = tipScreen ? tailScreen.x - tipScreen.x : -1;
			let outY = tipScreen ? tailScreen.y - tipScreen.y : 0;
			const outLen = Math.hypot(outX, outY);
			if (outLen > 2) {
				outX /= outLen;
				outY /= outLen;
			} else {
				outX = 1;
				outY = 0;
			}
			const { w, h } = pillSize(spec.label);
			const pillX = tailScreen.x + outX * (w * 0.5 + 10);
			const pillY = tailScreen.y + outY * (h * 0.5 + 8);
			return setPillPosition(pill, spec.label, pillX, pillY);
		}
		pill.group.style.display = 'none';
		return { x: 0, y: 0, w: 0, h: 0, label: '', visible: false };
	}

	function separatePills(a: PillBox, b: PillBox, elB: PillElements): void {
		if (!a.visible || !b.visible) return;
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const minDx = (a.w + b.w) * 0.5 + 4;
		const minDy = (a.h + b.h) * 0.5 + 4;
		if (Math.abs(dx) < minDx && Math.abs(dy) < minDy) {
			const pushY = dy >= 0 ? minDy : -minDy;
			const nextY = a.y + pushY;
			b.y = nextY;
			setPillPosition(elB, b.label, b.x, nextY);
		}
	}

	function sync(): void {
		if (!state) {
			arrowRoot.visible = false;
			svg.style.display = 'none';
			return;
		}
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return;

		const camera = getCamera();
		camera.updateMatrixWorld();
		originVec.set(...state.frame.origin);
		const wpp = worldPerPixelAt(camera, originVec, height);
		const centerScreen = projectPoint(originVec, width, height);

		const pill1 = syncArrow(1, width, height);
		const pill2 = syncArrow(2, width, height);
		arrowRoot.visible = true;
		arrowRoot.updateMatrixWorld(true);

		let anglePillBox: PillBox = { x: 0, y: 0, w: 0, h: 0, label: '', visible: false };

		if (state.parameters.type === 'distance_angle' && angleBasis && centerScreen) {
			const radius3D = ANGLE_RADIUS_PX * wpp;
			currentRadius3D = radius3D;
			const maxDeg = angleBasis.maxAngleDeg;
			const minDrag = MIN_ANGLE_DEG;
			const maxDrag = Math.max(minDrag, maxDeg - ANGLE_MARGIN_DEG);
			const rawAngle = Number.isFinite(state.parameters.angle) ? state.parameters.angle : 45;
			const displayDeg = clamp(rawAngle, 0.1, maxDeg - 0.1);

			const trackD = buildArcPath(radius3D, 0, maxDeg, width, height);
			if (trackD) {
				trackArc.setAttribute('d', trackD);
				trackHit.setAttribute('d', trackD);

				const sweepD = buildArcPath(radius3D, 0, displayDeg, width, height);
				sweepArc.setAttribute('d', sweepD);
				sweepArc.style.display = sweepD ? '' : 'none';

				centerDot.setAttribute('cx', centerScreen.x.toFixed(1));
				centerDot.setAttribute('cy', centerScreen.y.toFixed(1));

				const zeroWorld = pointOnArc(radius3D, 0, new Vector3());
				const zeroSeg = projectSegment(angleBasis.center, zeroWorld, width, height);
				if (zeroSeg) {
					zeroLine.setAttribute('x1', zeroSeg[0].x.toFixed(1));
					zeroLine.setAttribute('y1', zeroSeg[0].y.toFixed(1));
					zeroLine.setAttribute('x2', zeroSeg[1].x.toFixed(1));
					zeroLine.setAttribute('y2', zeroSeg[1].y.toFixed(1));
					zeroLine.style.display = '';
				} else {
					zeroLine.style.display = 'none';
				}

				const maxWorld = pointOnArc(radius3D, maxDeg, new Vector3());
				const maxSeg = projectSegment(angleBasis.center, maxWorld, width, height);
				if (maxSeg) {
					maxLine.setAttribute('x1', maxSeg[0].x.toFixed(1));
					maxLine.setAttribute('y1', maxSeg[0].y.toFixed(1));
					maxLine.setAttribute('x2', maxSeg[1].x.toFixed(1));
					maxLine.setAttribute('y2', maxSeg[1].y.toFixed(1));
					maxLine.style.display = '';
				} else {
					maxLine.style.display = 'none';
				}

				const handleWorld = pointOnArc(radius3D, displayDeg, new Vector3());
				const handleScreen = projectPoint(handleWorld, width, height);
				const radialSeg = projectSegment(angleBasis.center, handleWorld, width, height);
				if (radialSeg) {
					radialLine.setAttribute('x1', radialSeg[0].x.toFixed(1));
					radialLine.setAttribute('y1', radialSeg[0].y.toFixed(1));
					radialLine.setAttribute('x2', radialSeg[1].x.toFixed(1));
					radialLine.setAttribute('y2', radialSeg[1].y.toFixed(1));
					radialLine.style.display = '';
				} else {
					radialLine.style.display = 'none';
				}

				const tickP1 = new Vector3();
				const tickP2 = new Vector3();
				for (const tick of ticks) {
					if (tick.angle > maxDeg + 0.05) {
						tick.line.style.display = 'none';
						continue;
					}
					const isMajor = tick.angle % 90 === 0;
					const isMedium = !isMajor && tick.angle % 45 === 0;
					const halfLen = (isMajor ? 7 : isMedium ? 5.5 : 4) * wpp;
					pointOnArc(radius3D - halfLen, tick.angle, tickP1);
					pointOnArc(radius3D + halfLen, tick.angle, tickP2);
					const seg = projectSegment(tickP1, tickP2, width, height);
					if (!seg) {
						tick.line.style.display = 'none';
						continue;
					}
					tick.line.setAttribute('x1', seg[0].x.toFixed(1));
					tick.line.setAttribute('y1', seg[0].y.toFixed(1));
					tick.line.setAttribute('x2', seg[1].x.toFixed(1));
					tick.line.setAttribute('y2', seg[1].y.toFixed(1));
					tick.line.classList.toggle('active', Math.abs(rawAngle - tick.angle) < 0.05);
					tick.line.style.display = '';
				}

				const isActive = angleHovered || Boolean(angleDrag);
				const isSnapped = isAngleSnapped(rawAngle, minDrag, maxDrag);
				if (handleScreen) {
					handleHit.setAttribute('cx', handleScreen.x.toFixed(1));
					handleHit.setAttribute('cy', handleScreen.y.toFixed(1));
					handleHit.style.display = '';
					handleDot.setAttribute('cx', handleScreen.x.toFixed(1));
					handleDot.setAttribute('cy', handleScreen.y.toFixed(1));
					handleDot.setAttribute('r', String(isActive ? VIEWPORT_STYLES.gizmos.arc.activeHandleRadiusPx : VIEWPORT_STYLES.gizmos.arc.handleRadiusPx));
					handleDot.classList.toggle('active', isActive);
					handleDot.classList.toggle('snapped', isSnapped);
					handleDot.style.display = '';

					let outX = handleScreen.x - centerScreen.x;
					let outY = handleScreen.y - centerScreen.y;
					const outLen = Math.hypot(outX, outY);
					if (outLen > 2) {
						outX /= outLen;
						outY /= outLen;
					} else {
						outX = 0;
						outY = -1;
					}
					const pillX = handleScreen.x + outX * 26;
					const pillY = handleScreen.y + outY * 26;
					anglePillBox = setPillPosition(anglePill, formatAngle(rawAngle), pillX, pillY);
				} else {
					handleHit.style.display = 'none';
					handleDot.style.display = 'none';
					anglePill.group.style.display = 'none';
				}
				angleGroup.style.display = '';
			} else {
				angleGroup.style.display = 'none';
			}
		} else {
			angleGroup.style.display = 'none';
		}

		separatePills(pill1, pill2, distPills[2]);
		separatePills(pill1, anglePillBox, anglePill);

		svg.style.display = '';
	}

	function projectRayToAxis(ndc: Vector2, anchor: Vector3, dir: Vector3): number | undefined {
		const camera = getCamera();
		camera.updateMatrixWorld();
		raycaster.setFromCamera(ndc, camera);
		const ro = raycaster.ray.origin;
		const rd = raycaster.ray.direction;
		const w = anchor.clone().sub(ro);
		const dragAxis = arrowDragAxis(camera, anchor, dir);
		const b = dragAxis.dot(rd);
		const denom = 1 - b * b;
		if (denom < 1e-4) return undefined;
		const d = dragAxis.dot(w);
		const e = rd.dot(w);
		return (b * e - d) / denom;
	}

	function hitArrow(ndc: Vector2): 1 | 2 | undefined {
		if (!state || !arrowRoot.visible) return undefined;
		sync();
		const hitMeshes: Mesh[] = [];
		if (arrows[1].group.visible) hitMeshes.push(arrows[1].coneHit, arrows[1].shaftHit);
		if (arrows[2].group.visible) hitMeshes.push(arrows[2].coneHit, arrows[2].shaftHit);
		if (!hitMeshes.length) return undefined;
		raycaster.setFromCamera(ndc, getCamera());
		const hit = raycaster.intersectObjects(hitMeshes, false)[0];
		return hit?.object.userData.chamferArrowSide as 1 | 2 | undefined;
	}

	function setHoveredArrow(side: 1 | 2 | undefined): boolean {
		if (hoveredArrow === side) return false;
		hoveredArrow = side;
		applyColors();
		sync();
		return true;
	}

	function beginArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!state) return false;
		const side = hitArrow(ndc);
		if (!side) return false;
		const spec = arrowSpec(side);
		if (!spec) return false;
		const dragOrigin = new Vector3(...state.frame.origin).addScaledVector(spec.dir, spec.tipOffset);
		const startT = projectRayToAxis(ndc, dragOrigin, spec.dir);
		if (startT === undefined) return false;
		arrowDrag = {
			side,
			pointerId: event.pointerId,
			anchor: dragOrigin,
			dir: spec.dir.clone(),
			dragScale: spec.dragScale,
			startDist: spec.distance,
			startT,
		};
		controls.enabled = false;
		applyColors();
		sync();
		return true;
	}

	function updatedParametersForArrow(side: 1 | 2, distance: number): ChamferParameters | undefined {
		if (!state) return undefined;
		const p = state.parameters;
		if (p.type === 'equal_distance') return { type: 'equal_distance', distance };
		if (p.type === 'two_distances') {
			return side === 1
				? { type: 'two_distances', distance1: distance, distance2: p.distance2 }
				: { type: 'two_distances', distance1: p.distance1, distance2: distance };
		}
		return { type: 'distance_angle', distance, angle: p.angle, flip: p.flip };
	}

	function moveArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!arrowDrag || !state || event.pointerId !== arrowDrag.pointerId) return false;
		const t = projectRayToAxis(ndc, arrowDrag.anchor, arrowDrag.dir);
		if (t === undefined) return true;
		const raw = arrowDrag.startDist + (t - arrowDrag.startT) / arrowDrag.dragScale;
		const step = event.shiftKey ? 0.1 : 0.5;
		const snapped = Math.max(MIN_DISTANCE, Math.round(Math.round(raw / step) * step * 1000) / 1000);
		const next = updatedParametersForArrow(arrowDrag.side, snapped);
		if (!next) return true;
		const prev = state.parameters;
		const unchanged = JSON.stringify(prev) === JSON.stringify(next);
		if (unchanged) return true;
		state.parameters = next;
		sync();
		callbacks.onChange(next, false);
		callbacks.requestRender();
		return true;
	}

	function endArrowDrag(event: PointerEvent): boolean {
		if (!arrowDrag || event.pointerId !== arrowDrag.pointerId) return false;
		arrowDrag = undefined;
		controls.enabled = true;
		applyColors();
		sync();
		if (state) callbacks.onChange(state.parameters, true);
		callbacks.requestRender();
		return true;
	}

	type RayPlaneResult =
		| { kind: 'angle'; deg: number }
		| { kind: 'center' }
		| { kind: 'grazing' };

	function rayAngleOnPlane(event: PointerEvent): RayPlaneResult {
		if (!angleBasis) return { kind: 'grazing' };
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
		const denom = rd.dot(angleBasis.axisDir);
		if (Math.abs(denom) < 0.08) return { kind: 'grazing' };
		const t = tempVec.copy(angleBasis.center).sub(ro).dot(angleBasis.axisDir) / denom;
		if (t <= 0) return { kind: 'grazing' };
		const local = tempVec.copy(ro).addScaledVector(rd, t).sub(angleBasis.center);
		const x = local.dot(angleBasis.uDir);
		const y = local.dot(angleBasis.vDir);
		const minR = currentRadius3D * 0.08;
		if (x * x + y * y < minR * minR) return { kind: 'center' };
		return { kind: 'angle', deg: Math.atan2(y, x) * 180 / Math.PI };
	}

	function grazingDeltaDeg(dx: number, dy: number): number {
		if (!angleBasis) return 0;
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return 0;
		const toCam = cameraDirectionFrom(getCamera(), angleBasis.center);
		toCam.addScaledVector(angleBasis.axisDir, -toCam.dot(angleBasis.axisDir));
		if (toCam.lengthSq() < 1e-8) return 0;
		toCam.normalize();
		const frontTangent = new Vector3().crossVectors(angleBasis.axisDir, toCam).normalize();
		const s0 = projectPoint(angleBasis.center, width, height);
		const s1 = projectPoint(angleBasis.center.clone().addScaledVector(frontTangent, currentRadius3D), width, height);
		if (!s0 || !s1) return 0;
		const tx = s1.x - s0.x;
		const ty = s1.y - s0.y;
		const len = Math.hypot(tx, ty);
		if (len < 1) return 0;
		const projPx = (dx * tx + dy * ty) / len;
		return (projPx / ANGLE_RADIUS_PX) * (180 / Math.PI);
	}

	function applyDraggedAngle(rawAngle: number, disableSnap: boolean, commit: boolean): void {
		if (!state || state.parameters.type !== 'distance_angle' || !angleBasis) return;
		const minDrag = MIN_ANGLE_DEG;
		const maxDrag = Math.max(minDrag, angleBasis.maxAngleDeg - ANGLE_MARGIN_DEG);
		const snapped = snapChamferAngle(rawAngle, minDrag, maxDrag, disableSnap);
		const prev = state.parameters.angle;
		const next: ChamferParameters = { ...state.parameters, angle: snapped.angle };
		const changed = Math.abs(snapped.angle - prev) > 1e-6;
		state.parameters = next;
		sync();
		if (changed || commit) {
			callbacks.onChange(next, commit);
			callbacks.requestRender();
		}
	}

	function cancelAngleDrag(): void {
		if (!angleDrag) return;
		const { target, pointerId } = angleDrag;
		angleDrag = undefined;
		controls.enabled = true;
		if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
	}

	function beginAngleDrag(target: Element, event: PointerEvent, jumpToTrack: boolean): void {
		if (!state || state.parameters.type !== 'distance_angle' || !angleBasis) return;
		const minDrag = MIN_ANGLE_DEG;
		const maxDrag = Math.max(minDrag, angleBasis.maxAngleDeg - ANGLE_MARGIN_DEG);
		const ray = rayAngleOnPlane(event);
		const rawDeg = ray.kind === 'angle' ? ray.deg : undefined;
		let startAccumulated = Number.isFinite(state.parameters.angle) ? state.parameters.angle : 45;
		if (jumpToTrack && rawDeg !== undefined) {
			startAccumulated = clamp(rawDeg, minDrag, maxDrag);
		}
		angleDrag = {
			pointerId: event.pointerId,
			accumulated: startAccumulated,
			lastRawDeg: rawDeg,
			lastClientX: event.clientX,
			lastClientY: event.clientY,
			target,
		};
		controls.enabled = false;
		target.setPointerCapture(event.pointerId);
		applyDraggedAngle(startAccumulated, event.shiftKey, false);
	}

	function moveAngleDrag(event: PointerEvent): void {
		if (!angleDrag || event.pointerId !== angleDrag.pointerId || !state || !angleBasis) return;
		event.stopPropagation();
		const minDrag = MIN_ANGLE_DEG;
		const maxDrag = Math.max(minDrag, angleBasis.maxAngleDeg - ANGLE_MARGIN_DEG);
		const ray = rayAngleOnPlane(event);
		let delta = 0;
		if (ray.kind === 'angle') {
			if (angleDrag.lastRawDeg !== undefined) {
				delta = wrapDeltaDeg(ray.deg - angleDrag.lastRawDeg);
			}
			angleDrag.lastRawDeg = ray.deg;
		} else if (ray.kind === 'grazing') {
			delta = grazingDeltaDeg(event.clientX - angleDrag.lastClientX, event.clientY - angleDrag.lastClientY);
			angleDrag.lastRawDeg = undefined;
		}
		angleDrag.lastClientX = event.clientX;
		angleDrag.lastClientY = event.clientY;
		if (ray.kind === 'center') return;
		angleDrag.accumulated = clamp(angleDrag.accumulated + delta, minDrag, maxDrag);
		applyDraggedAngle(angleDrag.accumulated, event.shiftKey, false);
	}

	function finishAngleDrag(target: Element, event: PointerEvent): void {
		if (!angleDrag || event.pointerId !== angleDrag.pointerId) return;
		event.stopPropagation();
		const { accumulated } = angleDrag;
		if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
		angleDrag = undefined;
		controls.enabled = true;
		applyDraggedAngle(accumulated, event.shiftKey, true);
		sync();
	}

	handleHit.addEventListener('pointerenter', () => {
		angleHovered = true;
		sync();
	});
	handleHit.addEventListener('pointerleave', () => {
		angleHovered = false;
		sync();
	});
	handleHit.addEventListener('pointerdown', event => {
		if (!event.isPrimary || event.button !== 0 || !state) return;
		event.stopPropagation();
		event.preventDefault();
		beginAngleDrag(handleHit, event, false);
	});
	handleHit.addEventListener('pointermove', moveAngleDrag);
	handleHit.addEventListener('pointerup', event => finishAngleDrag(handleHit, event));
	handleHit.addEventListener('pointercancel', event => finishAngleDrag(handleHit, event));
	handleHit.addEventListener('lostpointercapture', () => {
		if (!angleDrag || angleDrag.target !== handleHit) return;
		angleDrag = undefined;
		controls.enabled = true;
		sync();
	});

	trackHit.addEventListener('pointerdown', event => {
		if (!event.isPrimary || event.button !== 0 || !state) return;
		event.stopPropagation();
		event.preventDefault();
		beginAngleDrag(trackHit, event, true);
	});
	trackHit.addEventListener('pointermove', moveAngleDrag);
	trackHit.addEventListener('pointerup', event => finishAngleDrag(trackHit, event));
	trackHit.addEventListener('pointercancel', event => finishAngleDrag(trackHit, event));
	trackHit.addEventListener('lostpointercapture', () => {
		if (!angleDrag || angleDrag.target !== trackHit) return;
		angleDrag = undefined;
		controls.enabled = true;
		sync();
	});

	function setState(next: ChamferGizmoState | undefined): void {
		state = next ? { frame: next.frame, parameters: { ...next.parameters } } : undefined;
		if (state) {
			angleBasis = state.parameters.type === 'distance_angle'
				? computeAngleBasis(state.frame, state.parameters.flip)
				: undefined;
			if (!angleBasis) cancelAngleDrag();
			applyColors();
		} else {
			angleBasis = undefined;
			hoveredArrow = undefined;
			angleHovered = false;
			if (arrowDrag) {
				arrowDrag = undefined;
				controls.enabled = true;
			}
			cancelAngleDrag();
		}
		sync();
	}

	return {
		setState,
		setTheme,
		sync,
		hitArrow,
		setHoveredArrow,
		beginArrowDrag,
		moveArrowDrag,
		endArrowDrag,
		isArrowActive: () => hoveredArrow !== undefined || arrowDrag !== undefined,
		isDragging: () => Boolean(arrowDrag || angleDrag),
	};
}
