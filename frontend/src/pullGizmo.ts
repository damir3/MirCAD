import {
	ConeGeometry, CylinderGeometry, Group, Mesh, MeshBasicMaterial,
	Quaternion, Raycaster, Scene, SphereGeometry, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { arrowDragAxis, worldPerPixelAt, type ViewportCamera } from './camera';
import type { PullFrame } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface PullGizmoState {
	frame: PullFrame;
	distance: number;
	frameDistance?: number;
}

export interface PullGizmoCallbacks {
	onChange: (distance: number, commit: boolean) => void;
	requestRender: () => void;
}

interface ArrowDrag {
	pointerId: number;
	anchor: Vector3;
	dir: Vector3;
	startDist: number;
	startT: number;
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

function formatDistance(distance: number): string {
	const rounded = Math.round(distance * 100) / 100;
	const clean = rounded === 0 ? 0 : rounded;
	return `${Number.isInteger(clean) ? clean : Number(clean.toFixed(2))} mm`;
}

export function createPullGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: PullGizmoCallbacks,
	options?: { min: number; max: number },
) {
	let state: PullGizmoState | undefined;
	let hoveredArrow = false;
	let arrowDrag: ArrowDrag | undefined;
	let currentTheme: Theme | undefined;

	const arrowHitMaterial = new MeshBasicMaterial({ visible: false });
	const outlineMaterial = new MeshBasicMaterial({
		depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity, toneMapped: false,
	});
	const arrowMaterial = new MeshBasicMaterial({
		depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity, toneMapped: false,
	});
	const anchorMaterial = new MeshBasicMaterial({
		depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity, toneMapped: false,
	});
	const dotGeo = new SphereGeometry(1, 14, 10);
	const shaftGeo = new CylinderGeometry(1, 1, 1, 10);
	shaftGeo.translate(0, 0.5, 0);
	const coneGeo = new ConeGeometry(1, 1, 16);
	coneGeo.translate(0, 0.5, 0);

	const anchorOutline = new Mesh(dotGeo, outlineMaterial);
	const anchorDot = new Mesh(dotGeo, anchorMaterial);
	const shaftOutline = new Mesh(shaftGeo, outlineMaterial);
	const coneOutline = new Mesh(coneGeo, outlineMaterial);
	const shaft = new Mesh(shaftGeo, arrowMaterial);
	const shaftHit = new Mesh(shaftGeo, arrowHitMaterial);
	const cone = new Mesh(coneGeo, arrowMaterial);
	const coneHit = new Mesh(coneGeo, arrowHitMaterial);
	anchorOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoAnchorOutline;
	anchorDot.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoAnchor;
	shaftOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
	coneOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
	shaft.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoShaft;
	cone.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoCone;

	const arrowRoot = new Group();
	arrowRoot.visible = false;
	arrowRoot.add(shaftOutline, coneOutline, shaft, shaftHit, cone, coneHit, anchorOutline, anchorDot);
	scene.add(arrowRoot);

	const svg = svgEl('svg', { class: 'mircad-pull-gizmo', 'aria-hidden': 'true' });
	const pillGroup = svgEl('g', { class: 'mircad-gizmo-pill' });
	const pillBg = svgEl('rect', { rx: '4', ry: '4' });
	const pillText = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
	pillGroup.append(pillBg, pillText);
	pillGroup.style.display = 'none';
	svg.append(pillGroup);
	svg.style.display = 'none';
	host.append(svg);

	const raycaster = new Raycaster();
	const upAxis = new Vector3(0, 1, 0);
	const tempVec = new Vector3();
	const tempQuat = new Quaternion();
	const tempAnchor = new Vector3();
	const tempDir = new Vector3();
	const tempBase = new Vector3();
	const tempTail = new Vector3();
	const tempConeBase = new Vector3();
	const tempConeOutlineBase = new Vector3();
	const tempTip = new Vector3();

	function applyColors(): void {
		if (!currentTheme) return;
		const base = resolveColor(VIEWPORT_STYLES.gizmos.arrow.color, currentTheme);
		const active = resolveColor(VIEWPORT_STYLES.gizmos.arrow.activeColor, currentTheme);
		outlineMaterial.color.set(resolveColor(VIEWPORT_STYLES.gizmos.arrow.outlineColor, currentTheme));
		anchorMaterial.color.set(resolveColor(VIEWPORT_STYLES.gizmos.svg.handleFill, currentTheme));
		arrowMaterial.color.set(hoveredArrow || arrowDrag ? active : base);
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

	function currentBasis(): { anchor: Vector3; dir: Vector3; distance: number } | undefined {
		if (!state) return undefined;
		tempDir.set(...state.frame.normal);
		if (tempDir.lengthSq() < 1e-12) return undefined;
		tempDir.normalize();
		const distance = Number.isFinite(state.distance) ? state.distance : 0;
		tempAnchor.set(...state.frame.origin).addScaledVector(tempDir, -(state.frameDistance ?? 0));
		return { anchor: tempAnchor, dir: tempDir, distance };
	}

	function sync(): void {
		const basis = currentBasis();
		if (!basis) {
			arrowRoot.visible = false;
			svg.style.display = 'none';
			return;
		}
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return;

		const camera = getCamera();
		camera.updateMatrixWorld();

		const basePos = tempBase.copy(basis.anchor).addScaledVector(basis.dir, basis.distance);
		const wpp = worldPerPixelAt(camera, basePos, height);
		const isActive = hoveredArrow || Boolean(arrowDrag);
		const arrowStyle = VIEWPORT_STYLES.gizmos.arrow;
		const outline = arrowStyle.outlineWidthPx * wpp;
		const anchorRad = arrowStyle.anchorRadiusPx * wpp;
		anchorOutline.position.copy(basePos);
		anchorOutline.scale.setScalar(anchorRad + outline);
		anchorDot.position.copy(basePos);
		anchorDot.scale.setScalar(anchorRad);

		const totalLen = arrowStyle.lengthPx * wpp;
		const coneLen = Math.min(arrowStyle.coneLengthPx * wpp, totalLen);
		const shaftLen = Math.max(0, totalLen - coneLen);
		const coneRad = arrowStyle.coneRadiusPx * wpp;
		const shaftRad = (isActive ? arrowStyle.activeShaftRadiusPx : arrowStyle.shaftRadiusPx) * wpp;

		const coneSlant = Math.hypot(coneRad, coneLen);
		const tipExt = outline > 0 && coneRad > 1e-9 ? outline * coneSlant / coneRad : 0;
		const coneOutlineRad = outline > 0 && coneLen > 1e-9 ? coneRad + outline * (coneSlant + coneRad) / coneLen : coneRad;
		const coneOutlineLen = coneLen + outline + tipExt;

		const visualDir = basis.dir;
		tempQuat.setFromUnitVectors(upAxis, visualDir);
		const tailPos = tempTail.copy(basePos).addScaledVector(visualDir, outline);
		const coneBase = tempConeBase.copy(tailPos).addScaledVector(visualDir, shaftLen);
		const coneOutlineBase = tempConeOutlineBase.copy(coneBase).addScaledVector(visualDir, -outline);
		const tipPos = tempTip.copy(coneBase).addScaledVector(visualDir, coneLen + tipExt);

		shaftOutline.position.copy(basePos);
		shaftOutline.quaternion.copy(tempQuat);
		shaftOutline.scale.set(shaftRad + outline, shaftLen + outline, shaftRad + outline);

		coneOutline.position.copy(coneOutlineBase);
		coneOutline.quaternion.copy(tempQuat);
		coneOutline.scale.set(coneOutlineRad, coneOutlineLen, coneOutlineRad);

		shaft.position.copy(tailPos);
		shaft.quaternion.copy(tempQuat);
		shaft.scale.set(shaftRad, shaftLen, shaftRad);

		shaftHit.position.copy(tailPos);
		shaftHit.quaternion.copy(tempQuat);
		shaftHit.scale.set(11 * wpp, shaftLen, 11 * wpp);

		cone.position.copy(coneBase);
		cone.quaternion.copy(tempQuat);
		cone.scale.set(coneRad, coneLen, coneRad);

		coneHit.position.copy(coneBase);
		coneHit.quaternion.copy(tempQuat);
		coneHit.scale.set(15 * wpp, coneLen * 1.4, 15 * wpp);

		arrowRoot.visible = true;
		arrowRoot.updateMatrixWorld(true);

		const baseScreen = projectPoint(basePos, width, height);
		const tipScreen = projectPoint(tipPos, width, height);
		if (tipScreen) {
			let outX = baseScreen ? tipScreen.x - baseScreen.x : 1;
			let outY = baseScreen ? tipScreen.y - baseScreen.y : 0;
			const outLen = Math.hypot(outX, outY);
			if (outLen > 2) {
				outX /= outLen;
				outY /= outLen;
			} else {
				outX = 1;
				outY = 0;
			}
			const label = formatDistance(basis.distance);
			const { w, h } = pillSize(label);
			const pillX = tipScreen.x + outX * (w * 0.5 + 10);
			const pillY = tipScreen.y + outY * (h * 0.5 + 8);
			pillText.textContent = label;
			pillBg.setAttribute('x', (pillX - w / 2).toFixed(1));
			pillBg.setAttribute('y', (pillY - h / 2).toFixed(1));
			pillBg.setAttribute('width', w.toFixed(1));
			pillBg.setAttribute('height', String(h));
			pillText.setAttribute('x', pillX.toFixed(1));
			pillText.setAttribute('y', pillY.toFixed(1));
			pillGroup.style.display = '';
		} else {
			pillGroup.style.display = 'none';
		}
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

	function isArrowHit(ndc: Vector2): boolean {
		if (!state || !arrowRoot.visible) return false;
		sync();
		raycaster.setFromCamera(ndc, getCamera());
		return raycaster.intersectObjects([coneHit, shaftHit], false).length > 0;
	}

	function setHoveredArrow(hovered: boolean): boolean {
		if (hoveredArrow === hovered) return false;
		hoveredArrow = hovered;
		applyColors();
		sync();
		return true;
	}

	function beginArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!isArrowHit(ndc)) return false;
		const basis = currentBasis();
		if (!basis) return false;
		const dragOrigin = basis.anchor.clone().addScaledVector(basis.dir, basis.distance);
		const dir = basis.dir.clone();
		const startT = projectRayToAxis(ndc, dragOrigin, dir);
		if (startT === undefined) return false;
		arrowDrag = {
			pointerId: event.pointerId,
			anchor: dragOrigin,
			dir,
			startDist: basis.distance,
			startT,
		};
		controls.enabled = false;
		applyColors();
		sync();
		return true;
	}

	function moveArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!arrowDrag || !state || event.pointerId !== arrowDrag.pointerId) return false;
		const t = projectRayToAxis(ndc, arrowDrag.anchor, arrowDrag.dir);
		if (t === undefined) return true;
		const raw = arrowDrag.startDist + (t - arrowDrag.startT);
		const step = event.shiftKey ? 0.1 : 0.5;
		const rounded = Math.round(Math.round(raw / step) * step * 1000) / 1000;
		const distance = rounded === 0 ? 0 : rounded;
		const snapped = options ? Math.max(options.min, Math.min(options.max, distance)) : distance;
		if (snapped === state.distance) return true;
		state.distance = snapped;
		sync();
		callbacks.onChange(snapped, false);
		callbacks.requestRender();
		return true;
	}

	function endArrowDrag(event: PointerEvent): boolean {
		if (!arrowDrag || event.pointerId !== arrowDrag.pointerId) return false;
		arrowDrag = undefined;
		controls.enabled = true;
		applyColors();
		sync();
		if (state) callbacks.onChange(state.distance, true);
		callbacks.requestRender();
		return true;
	}

	function setState(next: PullGizmoState | undefined): void {
		state = next && { ...next };
		if (state) {
			applyColors();
		} else {
			hoveredArrow = false;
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
		isArrowHit,
		setHoveredArrow,
		beginArrowDrag,
		moveArrowDrag,
		endArrowDrag,
		isArrowActive: () => hoveredArrow || arrowDrag !== undefined,
		isDragging: () => Boolean(arrowDrag),
	};
}
