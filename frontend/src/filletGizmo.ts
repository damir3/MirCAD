import {
	ConeGeometry, CylinderGeometry, Group, Mesh, MeshBasicMaterial,
	Quaternion, Raycaster, Scene, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { arrowDragAxis, cameraFacingAxis, worldPerPixelAt, type ViewportCamera } from './camera';
import type { ChamferFrame, FilletParameters } from './modelProtocol';
import { resolveColor, VIEWPORT_STYLES } from './styles';

const MIN_POSITIVE_VALUE = 0.1;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface FilletGizmoState {
	frame: ChamferFrame;
	parameters: FilletParameters;
}

export interface FilletGizmoCallbacks {
	onChange: (parameters: FilletParameters, commit: boolean) => void;
	requestRender: () => void;
}

interface ArrowSpec {
	anchor: Vector3;
	dir: Vector3;
	tipOffset: number;
	dragScale: number;
	value: number;
	minValue: number;
	label: string;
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
	startValue: number;
	minValue: number;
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

function filletBisectorScale(wedge: number): number {
	const half = clampedHalfWedge(wedge);
	return Math.max(0, 1 / Math.sin(half) - 1);
}

function chordBisectorScale(wedge: number): number {
	const half = clampedHalfWedge(wedge);
	return Math.max(0, (1 / Math.sin(half) - 1) / (2 * Math.cos(half)));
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
	return `${Number.isInteger(rounded) ? rounded : Number(rounded.toFixed(2))} mm`;
}

export function createFilletGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: FilletGizmoCallbacks,
) {
	let state: FilletGizmoState | undefined;
	let hoveredArrow: 1 | 2 | undefined;
	let arrowDrag: ArrowDrag | undefined;
	let currentTheme: Theme | undefined;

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
		shaftHit.userData.filletArrowSide = side;
		coneHit.userData.filletArrowSide = side;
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

	const svg = svgEl('svg', { class: 'mircad-fillet-gizmo', 'aria-hidden': 'true' });

	function makePill(): PillElements {
		const group = svgEl('g', { class: 'mircad-gizmo-pill' });
		const bg = svgEl('rect', { rx: '4', ry: '4' });
		const text = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
		group.append(bg, text);
		group.style.display = 'none';
		return { group, bg, text };
	}

	const pills: Record<1 | 2, PillElements> = { 1: makePill(), 2: makePill() };
	svg.append(pills[2].group, pills[1].group);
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

	function arrowSpec(side: 1 | 2): ArrowSpec | undefined {
		if (!state) return undefined;
		const { frame, parameters } = state;
		if (parameters.type === 'constant') {
			if (side !== 1) return undefined;
			const value = Number.isFinite(parameters.radius) && parameters.radius > 0 ? parameters.radius : 0;
			const scale = filletBisectorScale(frame.wedge);
			return {
				anchor: new Vector3(...frame.origin),
				dir: computeBisector(frame),
				tipOffset: value * scale,
				dragScale: Math.max(scale, 0.1),
				value,
				minValue: MIN_POSITIVE_VALUE,
				label: `R ${formatDistance(value)}`,
			};
		}
		if (parameters.type === 'chord') {
			if (side !== 1) return undefined;
			const value = Number.isFinite(parameters.length) && parameters.length > 0 ? parameters.length : 0;
			const scale = chordBisectorScale(frame.wedge);
			return {
				anchor: new Vector3(...frame.origin),
				dir: computeBisector(frame),
				tipOffset: value * scale,
				dragScale: Math.max(scale, 0.1),
				value,
				minValue: MIN_POSITIVE_VALUE,
				label: formatDistance(value),
			};
		}
		if (parameters.type === 'asymmetric') {
			const raw = side === 1 ? parameters.offset1 : parameters.offset2;
			const value = Number.isFinite(raw) && raw > 0 ? raw : 0;
			const useFirst = (side === 1) !== parameters.flip;
			const dir = new Vector3(...(useFirst ? frame.dir1 : frame.dir2)).normalize();
			return {
				anchor: new Vector3(...frame.origin),
				dir,
				tipOffset: value,
				dragScale: 1,
				value,
				minValue: MIN_POSITIVE_VALUE,
				label: `O${side} ${formatDistance(value)}`,
			};
		}
		// variable
		const raw = side === 1 ? parameters.startRadius : parameters.endRadius;
		const other = side === 1 ? parameters.endRadius : parameters.startRadius;
		const value = Number.isFinite(raw) && raw >= 0 ? raw : 0;
		const minValue = Number.isFinite(other) && other > 0 ? 0 : MIN_POSITIVE_VALUE;
		const anchor = new Vector3(...(side === 1 ? frame.startPoint : frame.endPoint));
		const scale = filletBisectorScale(frame.wedge);
		return {
			anchor,
			dir: computeBisector(frame),
			tipOffset: value * scale,
			dragScale: Math.max(scale, 0.1),
			value,
			minValue,
			label: `R${side} ${formatDistance(value)}`,
		};
	}

	function syncArrow(side: 1 | 2, width: number, height: number): PillBox {
		const mesh = arrows[side];
		const pill = pills[side];
		const spec = arrowSpec(side);
		if (!spec) {
			mesh.group.visible = false;
			pill.group.style.display = 'none';
			return { x: 0, y: 0, w: 0, h: 0, label: '', visible: false };
		}

		const tipPos = tempTip.copy(spec.anchor).addScaledVector(spec.dir, spec.tipOffset);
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

		getCamera().updateMatrixWorld();
		const pill1 = syncArrow(1, width, height);
		const pill2 = syncArrow(2, width, height);
		arrowRoot.visible = true;
		arrowRoot.updateMatrixWorld(true);

		separatePills(pill1, pill2, pills[2]);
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
		return hit?.object.userData.filletArrowSide as 1 | 2 | undefined;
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
		const dragOrigin = spec.anchor.clone().addScaledVector(spec.dir, spec.tipOffset);
		const startT = projectRayToAxis(ndc, dragOrigin, spec.dir);
		if (startT === undefined) return false;
		arrowDrag = {
			side,
			pointerId: event.pointerId,
			anchor: dragOrigin,
			dir: spec.dir.clone(),
			dragScale: spec.dragScale,
			startValue: spec.value,
			minValue: spec.minValue,
			startT,
		};
		controls.enabled = false;
		applyColors();
		sync();
		return true;
	}

	function updatedParametersForArrow(side: 1 | 2, value: number): FilletParameters | undefined {
		if (!state) return undefined;
		const p = state.parameters;
		if (p.type === 'constant') return { type: 'constant', radius: value };
		if (p.type === 'chord') return { type: 'chord', length: value };
		if (p.type === 'asymmetric') {
			return side === 1
				? { type: 'asymmetric', offset1: value, offset2: p.offset2, flip: p.flip }
				: { type: 'asymmetric', offset1: p.offset1, offset2: value, flip: p.flip };
		}
		return side === 1
			? { type: 'variable', startRadius: value, endRadius: p.endRadius }
			: { type: 'variable', startRadius: p.startRadius, endRadius: value };
	}

	function moveArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!arrowDrag || !state || event.pointerId !== arrowDrag.pointerId) return false;
		const t = projectRayToAxis(ndc, arrowDrag.anchor, arrowDrag.dir);
		if (t === undefined) return true;
		const raw = arrowDrag.startValue + (t - arrowDrag.startT) / arrowDrag.dragScale;
		const step = event.shiftKey ? 0.1 : 0.5;
		const snapped = Math.max(arrowDrag.minValue, Math.round(Math.round(raw / step) * step * 1000) / 1000);
		const next = updatedParametersForArrow(arrowDrag.side, snapped);
		if (!next) return true;
		if (JSON.stringify(state.parameters) === JSON.stringify(next)) return true;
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

	function setState(next: FilletGizmoState | undefined): void {
		state = next ? { frame: next.frame, parameters: { ...next.parameters } } : undefined;
		if (state) {
			applyColors();
		} else {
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
		isDragging: () => Boolean(arrowDrag),
	};
}
