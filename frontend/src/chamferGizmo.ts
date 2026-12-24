import {
	ConeGeometry, CylinderGeometry, Group, Mesh, MeshBasicMaterial,
	Quaternion, Raycaster, Scene, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { createAngleGizmo } from './angleGizmo';
import { arrowDragAxis, worldPerPixelAt, type ViewportCamera } from './camera';
import { createGizmoPill, pillSize, projectPoint, svgEl, type GizmoPill } from './gizmoSvg';
import type { ChamferFrame, ChamferParameters } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

const MIN_DISTANCE = 0.1;
const MIN_ANGLE_DEG = 1;
const ANGLE_MARGIN_DEG = 1;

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

interface ArrowDrag {
	side: 1 | 2;
	pointerId: number;
	anchor: Vector3;
	dir: Vector3;
	dragScale: number;
	startDist: number;
	startT: number;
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

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function formatDistance(distance: number): string {
	const rounded = Math.round(distance * 100) / 100;
	return `${Number.isInteger(rounded) ? rounded : Number(rounded.toFixed(2))} mm`;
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

	const wedgeDeg = frame.wedge * 180 / Math.PI;
	const maxAngleDeg = clamp(180 - wedgeDeg, MIN_ANGLE_DEG + ANGLE_MARGIN_DEG + 1, 179);
	return { center, uDir, vDir, maxAngleDeg };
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
	let arrowDrag: ArrowDrag | undefined;
	let currentTheme: Theme | undefined;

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

	const svg = svgEl('svg', { class: 'mircad-chamfer-gizmo', 'aria-hidden': 'true' });
	const dial = createAngleGizmo(svg, host, getCamera, controls, {
		onChange: (angle, commit) => {
			if (state?.parameters.type !== 'distance_angle') return;
			state.parameters = { ...state.parameters, angle };
			sync();
			callbacks.onChange(state.parameters, commit);
			callbacks.requestRender();
		},
		onStateChange: sync,
	});
	const distPills: Record<1 | 2, GizmoPill> = { 1: createGizmoPill(), 2: createGizmoPill() };
	svg.append(distPills[2].group, distPills[1].group);
	svg.style.display = 'none';
	host.append(svg);

	const raycaster = new Raycaster();
	const upAxis = new Vector3(0, 1, 0);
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

	function syncArrow(side: 1 | 2, width: number, height: number): void {
		const mesh = arrows[side];
		const pill = distPills[side];
		const spec = arrowSpec(side);
		if (!spec) {
			mesh.group.visible = false;
			pill.hide();
			return;
		}

		const tipPos = tempTip.copy(originVec).addScaledVector(spec.dir, spec.tipOffset);
		const wpp = worldPerPixelAt(getCamera(), tipPos, height);
		const isActive = hoveredArrow === side || arrowDrag?.side === side;
		const arrowStyle = VIEWPORT_STYLES.gizmos.arrow;
		const outline = arrowStyle.outlineWidthPx * wpp;
		const totalLen = arrowStyle.shortLengthPx * wpp;
		const coneLen = Math.min(arrowStyle.coneLengthPx * wpp, totalLen);
		const shaftLen = Math.max(0, totalLen - coneLen);
		const coneRad = arrowStyle.coneRadiusPx * wpp;
		const shaftRad = (isActive ? arrowStyle.activeShaftRadiusPx : arrowStyle.shaftRadiusPx) * wpp;

		const coneSlant = Math.hypot(coneRad, coneLen);
		const tipExt = outline > 0 && coneRad > 1e-9 ? outline * coneSlant / coneRad : 0;
		const coneOutlineRad = outline > 0 && coneLen > 1e-9 ? coneRad + outline * (coneSlant + coneRad) / coneLen : coneRad;
		const coneOutlineLen = coneLen + outline + tipExt;

		const visualDir = spec.dir;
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

		const tipScreen = projectPoint(getCamera(), tipPos, width, height);
		const tailScreen = projectPoint(getCamera(), shaftOutlinePos, width, height);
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
			pill.show(spec.label, pillX, pillY);
		} else {
			pill.hide();
		}
	}

	function sync(): void {
		if (!state) {
			arrowRoot.visible = false;
			svg.style.display = 'none';
			dial.update(undefined);
			return;
		}
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return;

		const camera = getCamera();
		camera.updateMatrixWorld();
		originVec.set(...state.frame.origin);
		syncArrow(1, width, height);
		syncArrow(2, width, height);
		arrowRoot.visible = true;
		arrowRoot.updateMatrixWorld(true);

		const { parameters } = state;
		if (parameters.type === 'distance_angle' && angleBasis) {
			const { center, uDir, vDir, maxAngleDeg } = angleBasis;
			dial.update({
				center,
				zero: uDir,
				quarter: vDir,
				range: [0, maxAngleDeg],
				handles: [{
					value: Number.isFinite(parameters.angle) ? clamp(parameters.angle, 0, maxAngleDeg) : 45,
					min: MIN_ANGLE_DEG,
					max: maxAngleDeg - ANGLE_MARGIN_DEG,
				}],
			});
			dial.pill()?.keepOff(distPills[1]);
		} else {
			dial.update(undefined);
		}
		distPills[2].keepOff(distPills[1]);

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

	function setState(next: ChamferGizmoState | undefined): void {
		state = next ? { frame: next.frame, parameters: { ...next.parameters } } : undefined;
		if (state) {
			angleBasis = state.parameters.type === 'distance_angle'
				? computeAngleBasis(state.frame, state.parameters.flip)
				: undefined;
			applyColors();
		} else {
			angleBasis = undefined;
			hoveredArrow = undefined;
			if (arrowDrag) {
				arrowDrag = undefined;
				controls.enabled = true;
			}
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
		isDragging: () => arrowDrag !== undefined || dial.isDragging(),
	};
}
