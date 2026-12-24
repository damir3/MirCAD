import {
	BufferGeometry, ConeGeometry, CylinderGeometry, DoubleSide, EdgesGeometry, Group,
	Line, LineBasicMaterial, LineSegments, MathUtils, Matrix4, Mesh, MeshBasicMaterial, Plane,
	PlaneGeometry, Quaternion, Raycaster, Scene, SphereGeometry, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { createAngleGizmo, formatAngle, type AngleDial, type AngleGizmo } from './angleGizmo';
import { arrowDragAxis, worldPerPixelAt, type ViewportCamera } from './camera';
import { createGizmoPill, pillSize, projectPoint, svgEl } from './gizmoSvg';
import type { Point3 } from './modelProtocol';
import type { Path } from './pathCurve';
import { pathDistanceAt, pathSnapAt } from './pathTrack';
import { resolveColor, VIEWPORT_STYLES, type ThemedColor } from './styles';

export type TransformAxis = 'x' | 'y' | 'z';
export type TransformPlane = 'xy' | 'yz' | 'xz';
export type TransformTarget =
	| { kind: 'axis'; axis: TransformAxis }
	| { kind: 'plane'; plane: TransformPlane };

export interface TransformGizmoState {
	placePopup?: (host: HTMLElement, origin: Vector2 | undefined) => void;
	/** 3D world center where the gizmo sits. */
	origin: Point3;
	/** Optional orthonormal frame axes (defaults to world X, Y, Z). */
	axes?: { x: Point3; y: Point3; z: Point3 };
	/** Optional per-axis rotation ring basis overrides (each must be right-handed: u × v = axis). */
	rotateRingBases?: Partial<Record<TransformAxis, { axis: Point3; u: Point3; v: Point3 }>>;
	/** Where the angle of a ring is 0, square to its axis: the handle then stands at the current
	 *  angle, out past the arrows, not in the middle of the quadrant between two of them. */
	rotateFrom?: Partial<Record<TransformAxis, Point3>>;
	/** Current translation values [x, y, z] in mm. */
	translation: [number, number, number];
	/** Current rotation values [x, y, z] in degrees. */
	rotation: [number, number, number];
	/** Translation axis arrows to display (default: ['x', 'y', 'z']). */
	translateAxes?: readonly TransformAxis[];
	/** Plane drag squares to display (default: ['xy', 'yz', 'xz']). */
	translatePlanes?: readonly TransformPlane[];
	/** Rotation arcs to display (default: ['x', 'y', 'z']). */
	rotateAxes?: readonly TransformAxis[];
	/** Optional display labels for translation pills (default: ['X', 'Y', 'Z']). */
	axisLabels?: readonly [string, string, string];
	/** Optional display labels for rotation pills (default: ['X', 'Y', 'Z']). */
	rotateLabels?: readonly [string, string, string];
	/** Optional per-axis color overrides. */
	axisColors?: Partial<Record<TransformAxis, ThemedColor>>;
	/** Flip an arrow visually to -axis when its current translation value is negative: every arrow, or those listed. */
	flipNegativeAxes?: boolean | readonly TransformAxis[];
	/** Attach arrows by tip at 80px with a stem ('tip', default) or directly by tail in 3D ('tail'). */
	arrowAnchor?: 'tip' | 'tail';
	/** A path the arrows follow under the pointer, and how far along it the gizmo is. */
	track?: { path: Path; distance: number };
	/** Arrows move freely, not in whole steps. */
	stepless?: boolean;
	/** The step each arrow moves in, mm (default: 1); a tenth of it with Shift. */
	steps?: readonly [number, number, number];
}

export interface TransformGizmoCallbacks {
	onChange: (
		next: { translation: [number, number, number]; rotation: [number, number, number] },
		commit: boolean,
	) => void;
	requestRender: () => void;
}

const AXES: readonly TransformAxis[] = ['x', 'y', 'z'];
const PLANES: readonly TransformPlane[] = ['xy', 'yz', 'xz'];
const AXIS_INDEX: Record<TransformAxis, 0 | 1 | 2> = { x: 0, y: 1, z: 2 };
// Right-handed (u × v = normal) bases so makeBasis(u, v, normal) is a proper rotation (det = +1).
const PLANE_SPEC: Record<TransformPlane, { u: TransformAxis; v: TransformAxis; normal: TransformAxis }> = {
	xy: { u: 'x', v: 'y', normal: 'z' },
	yz: { u: 'y', v: 'z', normal: 'x' },
	xz: { u: 'z', v: 'x', normal: 'y' },
};
// Right-handed (u × v = axis) bases for each rotation ring in the positive octant.
const ROTATE_SPEC: Record<TransformAxis, { u: TransformAxis; v: TransformAxis }> = {
	x: { u: 'y', v: 'z' },
	y: { u: 'z', v: 'x' },
	z: { u: 'x', v: 'y' },
};

const TRACK_SNAP_RADIUS_PX = 10;
/** A ring's handle rests in the middle of the quadrant between two arrows. */
const ROTATE_REST_DEG = 45;
const ROTATE_REST_SPAN_DEG = 28;

function cleanZero(value: number): number {
	return Object.is(value, -0) || Math.abs(value) < 1e-9 ? 0 : value;
}

function formatNumber(value: number, decimals = 2): string {
	const factor = 10 ** decimals;
	const rounded = cleanZero(Math.round(value * factor) / factor);
	return Number.isInteger(rounded) ? String(rounded) : String(Number(rounded.toFixed(decimals)));
}

function sameTarget(a: TransformTarget | undefined, b: TransformTarget | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.kind !== b.kind) return false;
	return a.kind === 'axis' && b.kind === 'axis' ? a.axis === b.axis
		: a.kind === 'plane' && b.kind === 'plane' ? a.plane === b.plane : false;
}

interface ArrowMeshes {
	axis: TransformAxis;
	material: MeshBasicMaterial;
	stemMaterial: LineBasicMaterial;
	group: Group;
	stem: Line;
	shaftOutline: Mesh;
	coneOutline: Mesh;
	shaft: Mesh;
	shaftHit: Mesh;
	cone: Mesh;
	coneHit: Mesh;
}

interface PlaneMeshes {
	plane: TransformPlane;
	fillMaterial: MeshBasicMaterial;
	outlineMaterial: LineBasicMaterial;
	group: Group;
	fill: Mesh;
	outline: LineSegments;
	hit: Mesh;
}

interface AxisDrag {
	kind: 'axis';
	axis: TransformAxis;
	pointerId: number;
	anchor: Vector3;
	dir: Vector3;
	startTranslation: [number, number, number];
	startT: number;
	/** Following a path: where on it the drag began, where it is, and how far off the pointer took the arrow. */
	track?: { path: Path; start: number; last: number; grab: number };
}

interface PlaneDrag {
	kind: 'plane';
	plane: TransformPlane;
	pointerId: number;
	dragPlane: Plane;
	uDir: Vector3;
	vDir: Vector3;
	startHit: Vector3;
	startTranslation: [number, number, number];
}

export function createTransformGizmo(
	host: HTMLElement,
	scene: Scene,
	getCamera: () => ViewportCamera,
	controls: OrbitControls,
	callbacks: TransformGizmoCallbacks,
) {
	let state: TransformGizmoState | undefined;
	let currentTheme: Theme | undefined;
	let hovered3D: TransformTarget | undefined;
	let drag3D: AxisDrag | PlaneDrag | undefined;

	const hitMaterial = new MeshBasicMaterial({ visible: false, side: DoubleSide });
	const outlineMaterial = new MeshBasicMaterial({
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
	const stemGeo = new BufferGeometry().setFromPoints([new Vector3(0, 0, 0), new Vector3(0, 1, 0)]);
	const squareGeo = new PlaneGeometry(1, 1);
	squareGeo.translate(0.5, 0.5, 0);
	const squareOutlineGeo = new EdgesGeometry(squareGeo);

	const anchorOutline = new Mesh(dotGeo, outlineMaterial);
	const anchorDot = new Mesh(dotGeo, anchorMaterial);
	anchorOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoAnchorOutline;
	anchorDot.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoAnchor;

	function makeArrow(axis: TransformAxis): ArrowMeshes {
		const material = new MeshBasicMaterial({
			depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.arrow.opacity, toneMapped: false,
		});
		const stemMaterial = new LineBasicMaterial({
			depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.transform.stemOpacity, toneMapped: false,
		});
		const stem = new Line(stemGeo, stemMaterial);
		const shaftOutline = new Mesh(shaftGeo, outlineMaterial);
		const coneOutline = new Mesh(coneGeo, outlineMaterial);
		const shaft = new Mesh(shaftGeo, material);
		const shaftHit = new Mesh(shaftGeo, hitMaterial);
		const cone = new Mesh(coneGeo, material);
		const coneHit = new Mesh(coneGeo, hitMaterial);
		stem.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
		shaftOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
		coneOutline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
		shaft.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoShaft;
		cone.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoCone;
		const target: TransformTarget = { kind: 'axis', axis };
		shaftHit.userData.transformTarget = target;
		coneHit.userData.transformTarget = target;
		const group = new Group();
		group.visible = false;
		group.add(stem, shaftOutline, coneOutline, shaft, shaftHit, cone, coneHit);
		return { axis, material, stemMaterial, group, stem, shaftOutline, coneOutline, shaft, shaftHit, cone, coneHit };
	}

	function makePlane(plane: TransformPlane): PlaneMeshes {
		const fillMaterial = new MeshBasicMaterial({
			side: DoubleSide, depthTest: false, depthWrite: false, transparent: true, toneMapped: false,
			opacity: VIEWPORT_STYLES.gizmos.transform.planeIdleOpacity,
		});
		const outlineMaterialPlane = new LineBasicMaterial({
			depthTest: false, depthWrite: false, transparent: true, toneMapped: false,
			opacity: VIEWPORT_STYLES.gizmos.transform.planeOutlineIdleOpacity,
		});
		const fill = new Mesh(squareGeo, fillMaterial);
		const outline = new LineSegments(squareOutlineGeo, outlineMaterialPlane);
		const hit = new Mesh(squareGeo, hitMaterial);
		fill.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoPlane;
		outline.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoPlane;
		hit.userData.transformTarget = { kind: 'plane', plane } satisfies TransformTarget;
		const group = new Group();
		group.visible = false;
		group.add(fill, outline, hit);
		return { plane, fillMaterial, outlineMaterial: outlineMaterialPlane, group, fill, outline, hit };
	}

	const arrows: Record<TransformAxis, ArrowMeshes> = {
		x: makeArrow('x'),
		y: makeArrow('y'),
		z: makeArrow('z'),
	};
	const planes: Record<TransformPlane, PlaneMeshes> = {
		xy: makePlane('xy'),
		yz: makePlane('yz'),
		xz: makePlane('xz'),
	};

	const root3D = new Group();
	root3D.visible = false;
	root3D.add(
		planes.xy.group, planes.yz.group, planes.xz.group,
		arrows.x.group, arrows.y.group, arrows.z.group,
		anchorOutline, anchorDot,
	);
	scene.add(root3D);

	const svg = svgEl('svg', { class: 'mircad-transform-gizmo', 'aria-hidden': 'true' });
	const rings: Record<TransformAxis, AngleGizmo> = { x: makeRing('x'), y: makeRing('y'), z: makeRing('z') };
	const pill = createGizmoPill();
	svg.append(pill.group);
	svg.style.display = 'none';
	host.append(svg);

	const raycaster = new Raycaster();
	const upAxis = new Vector3(0, 1, 0);
	const tempQuat = new Quaternion();
	const tempMat = new Matrix4();
	const tempOrigin = new Vector3();
	const tempTip = new Vector3();
	const tempFillTip = new Vector3();
	const tempTail = new Vector3();
	const tempConeBase = new Vector3();
	const tempShaftOutlinePos = new Vector3();
	const tempConeOutlineBase = new Vector3();

	const basisVectors: Record<TransformAxis, Vector3> = {
		x: new Vector3(1, 0, 0),
		y: new Vector3(0, 1, 0),
		z: new Vector3(0, 0, 1),
	};

	function readBasis(): void {
		if (!state) return;
		tempOrigin.set(...state.origin);
		if (state.axes) {
			basisVectors.x.set(...state.axes.x).normalize();
			basisVectors.y.set(...state.axes.y).normalize();
			basisVectors.z.set(...state.axes.z).normalize();
		} else {
			basisVectors.x.set(1, 0, 0);
			basisVectors.y.set(0, 1, 0);
			basisVectors.z.set(0, 0, 1);
		}
	}

	function axisColor(axis: TransformAxis): string {
		const spec = state?.axisColors?.[axis] ?? VIEWPORT_STYLES.gizmos.transform.axes[axis];
		if (!currentTheme) {
			if (typeof spec === 'string') return spec;
			return axis === 'x' ? '#dc2626' : axis === 'y' ? '#16a34a' : '#0284c7';
		}
		return resolveColor(spec, currentTheme);
	}

	function applyColors(): void {
		const style = VIEWPORT_STYLES.gizmos.transform;
		const outlineColor = currentTheme ? resolveColor(VIEWPORT_STYLES.gizmos.arrow.outlineColor, currentTheme) : '#000000';
		const anchorColor = currentTheme ? resolveColor(VIEWPORT_STYLES.gizmos.svg.handleFill, currentTheme) : '#ffffff';
		outlineMaterial.color.set(outlineColor);
		anchorMaterial.color.set(anchorColor);

		for (const axis of AXES) {
			const color = axisColor(axis);
			const active = (hovered3D?.kind === 'axis' && hovered3D.axis === axis)
				|| (drag3D?.kind === 'axis' && drag3D.axis === axis);
			arrows[axis].material.color.set(color);
			arrows[axis].stemMaterial.color.set(color);
			arrows[axis].stemMaterial.opacity = active ? 1 : style.stemOpacity;
			rings[axis].group.style.color = color;
		}
		for (const plane of PLANES) {
			const color = axisColor(PLANE_SPEC[plane].normal);
			const active = (hovered3D?.kind === 'plane' && hovered3D.plane === plane)
				|| (drag3D?.kind === 'plane' && drag3D.plane === plane);
			planes[plane].fillMaterial.color.set(color);
			planes[plane].fillMaterial.opacity = active ? style.planeActiveOpacity : style.planeIdleOpacity;
			planes[plane].outlineMaterial.color.set(color);
			planes[plane].outlineMaterial.opacity = active ? style.planeOutlineActiveOpacity : style.planeOutlineIdleOpacity;
		}
	}

	function setTheme(theme: Theme): void {
		currentTheme = theme;
		applyColors();
	}

	function makeRing(axis: TransformAxis): AngleGizmo {
		return createAngleGizmo(svg, host, getCamera, controls, {
			onChange: (angle, commit) => {
				if (!state) return;
				state.rotation[AXIS_INDEX[axis]] = angle;
				sync();
				emitChange(commit);
				callbacks.requestRender();
			},
			onStateChange: () => {
				sync();
				callbacks.requestRender();
			},
			// Arrows stand in front of the rings.
			intercept: (event, press) => {
				if (drag3D) return true;
				const ndc = clientNdc(event);
				const target = ndc && hitTarget(ndc);
				const arrow = target?.kind === 'axis' ? target : undefined;
				if (press) {
					if (!arrow || !beginDrag(event, ndc!)) return false;
					controls.domElement?.setPointerCapture(event.pointerId);
					callbacks.requestRender();
					return true;
				}
				if ((arrow || hovered3D?.kind === 'axis') && setHoveredTarget(arrow)) callbacks.requestRender();
				return arrow !== undefined;
			},
		});
	}

	function emitChange(commit: boolean): void {
		if (state) callbacks.onChange({ translation: [...state.translation], rotation: [...state.rotation] }, commit);
	}

	function ringDial(axis: TransformAxis): AngleDial {
		const { rotation, rotateFrom, rotateRingBases, rotateLabels } = state!;
		const value = rotation[AXIS_INDEX[axis]];
		const label = rotateLabels ? rotateLabels[AXIS_INDEX[axis]] : axis.toUpperCase();
		const override = rotateRingBases?.[axis];
		const axisDir = override ? new Vector3(...override.axis).normalize() : basisVectors[axis].clone();
		const from = rotateFrom?.[axis];
		const zero = new Vector3();
		if (from) {
			zero.set(...from);
		} else {
			// The handle stays where it rests, so 0 is as far back from there as the angle.
			const spec = ROTATE_SPEC[axis];
			zero.copy(override ? new Vector3(...override.u) : basisVectors[spec.u])
				.applyAxisAngle(axisDir, MathUtils.degToRad(ROTATE_REST_DEG - value));
		}
		zero.normalize();
		return {
			center: tempOrigin.clone(),
			zero,
			quarter: axisDir.cross(zero).normalize(),
			radiusPx: from ? VIEWPORT_STYLES.gizmos.transform.rotateOuterRadiusPx : undefined,
			restSpan: ROTATE_REST_SPAN_DEG,
			handles: [{ value, label: label ? `${label} ${formatAngle(value)}` : undefined }],
		};
	}

	function hideRings(): void {
		for (const axis of AXES) rings[axis].update(undefined);
	}

	function sync(): void {
		if (!state) {
			root3D.visible = false;
			svg.style.display = 'none';
			hideRings();
			return;
		}
		const width = host.clientWidth;
		const height = host.clientHeight;
		if (!width || !height) return;

		const camera = getCamera();
		camera.updateMatrixWorld();
		readBasis();

		const originScreen = projectPoint(camera, tempOrigin, width, height);
		state.placePopup?.(host, originScreen);
		if (!originScreen) {
			root3D.visible = false;
			svg.style.display = 'none';
			return;
		}

		const wpp = worldPerPixelAt(camera, tempOrigin, height);
		const arrowStyle = VIEWPORT_STYLES.gizmos.arrow;
		const tStyle = VIEWPORT_STYLES.gizmos.transform;
		const outline = arrowStyle.outlineWidthPx * wpp;

		const enabledTranslate = state.translateAxes ?? AXES;
		const enabledPlanes = state.translatePlanes ?? PLANES;
		const enabledRotate = state.rotateAxes ?? AXES;
		const axisLabels = state.axisLabels ?? ['X', 'Y', 'Z'];
		const attachTail = state.arrowAnchor === 'tail';

		// Anchor dot at pivot
		const anchorRad = arrowStyle.anchorRadiusPx * wpp;
		anchorOutline.visible = true;
		anchorDot.visible = true;
		anchorOutline.position.copy(tempOrigin);
		anchorOutline.scale.setScalar(anchorRad + outline);
		anchorDot.position.copy(tempOrigin);
		anchorDot.scale.setScalar(anchorRad);

		// 3D arrows: either tip at arrowTipDistancePx with a stem, or tail directly at origin
		const tipDist = tStyle.arrowTipDistancePx * wpp;
		const totalLen = arrowStyle.lengthPx * wpp;
		const coneLen = Math.min(arrowStyle.coneLengthPx * wpp, totalLen);
		const shaftLen = Math.max(0, totalLen - coneLen);
		const coneRad = arrowStyle.coneRadiusPx * wpp;
		const coneSlant = Math.hypot(coneRad, coneLen);
		const tipExt = outline > 0 && coneRad > 1e-9 ? outline * coneSlant / coneRad : 0;
		const coneOutlineRad = outline > 0 && coneLen > 1e-9 ? coneRad + outline * (coneSlant + coneRad) / coneLen : coneRad;
		const coneOutlineLen = coneLen + outline + tipExt;

		let pillShown = false;

		for (const axis of AXES) {
			const mesh = arrows[axis];
			const dir = basisVectors[axis];
			const enabled = enabledTranslate.includes(axis);
			const hiddenByRotate = ringDragging();
			if (!enabled || hiddenByRotate) {
				mesh.group.visible = false;
				continue;
			}
			const idx = AXIS_INDEX[axis];
			const flips = Array.isArray(state.flipNegativeAxes) ? state.flipNegativeAxes.includes(axis) : state.flipNegativeAxes;
			const visualDir = flips && state.translation[idx] < 0
				? dir.clone().negate()
				: dir;
			const isActive = (hovered3D?.kind === 'axis' && hovered3D.axis === axis)
				|| (drag3D?.kind === 'axis' && drag3D.axis === axis);
			const shaftRad = (isActive ? arrowStyle.activeShaftRadiusPx : arrowStyle.shaftRadiusPx) * wpp;

			tempQuat.setFromUnitVectors(upAxis, visualDir);
			let tipPos: Vector3;
			let tailPos: Vector3;
			let coneBase: Vector3;
			let shaftOutlinePos: Vector3;
			let coneOutlineBase: Vector3;
			if (attachTail) {
				shaftOutlinePos = tempShaftOutlinePos.copy(tempOrigin);
				tailPos = tempTail.copy(tempOrigin).addScaledVector(visualDir, outline);
				coneBase = tempConeBase.copy(tailPos).addScaledVector(visualDir, shaftLen);
				coneOutlineBase = tempConeOutlineBase.copy(coneBase).addScaledVector(visualDir, -outline);
				tipPos = tempTip.copy(coneBase).addScaledVector(visualDir, coneLen + tipExt);
				mesh.stem.visible = false;
			} else {
				tipPos = tempTip.copy(tempOrigin).addScaledVector(visualDir, tipDist);
				const fillTip = tempFillTip.copy(tipPos).addScaledVector(visualDir, -tipExt);
				tailPos = tempTail.copy(fillTip).addScaledVector(visualDir, -totalLen);
				coneBase = tempConeBase.copy(fillTip).addScaledVector(visualDir, -coneLen);
				shaftOutlinePos = tempShaftOutlinePos.copy(tailPos).addScaledVector(visualDir, -outline);
				coneOutlineBase = tempConeOutlineBase.copy(coneBase).addScaledVector(visualDir, -outline);
				const stemLen = Math.max(0, tipDist - totalLen - tipExt - outline);
				mesh.stem.visible = true;
				mesh.stem.position.copy(tempOrigin);
				mesh.stem.quaternion.copy(tempQuat);
				mesh.stem.scale.set(1, stemLen, 1);
			}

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

			if (isActive && !pillShown) {
				const tipScreen = projectPoint(camera, tipPos, width, height);
				if (tipScreen) {
					const prefix = axisLabels[idx] ? `${axisLabels[idx]} ` : '';
					const label = `${prefix}${formatNumber(state.translation[idx])} mm`;
					let outX = tipScreen.x - originScreen.x;
					let outY = tipScreen.y - originScreen.y;
					const outLen = Math.hypot(outX, outY);
					if (outLen > 2) {
						outX /= outLen;
						outY /= outLen;
					} else {
						outX = 0;
						outY = -1;
					}
					const { w, h } = pillSize(label);
					pill.show(label, tipScreen.x + outX * (w * 0.5 + 28), tipScreen.y + outY * (h * 0.5 + 26));
					pillShown = true;
				}
			}
		}

		// 3 plane squares 32x32px for XY, YZ, XZ
		const planeSize = tStyle.planeSquareSizePx * wpp;
		const planeOffset = tStyle.planeSquareOffsetPx * wpp;
		for (const plane of PLANES) {
			const mesh = planes[plane];
			const spec = PLANE_SPEC[plane];
			const uDir = basisVectors[spec.u];
			const vDir = basisVectors[spec.v];
			const nDir = basisVectors[spec.normal];
			const enabled = enabledPlanes.includes(plane);
			const hiddenByRotate = ringDragging();
			if (!enabled || hiddenByRotate) {
				mesh.group.visible = false;
				continue;
			}
			const isActive = (hovered3D?.kind === 'plane' && hovered3D.plane === plane)
				|| (drag3D?.kind === 'plane' && drag3D.plane === plane);

			tempMat.makeBasis(uDir, vDir, nDir);
			mesh.group.position.copy(tempOrigin)
				.addScaledVector(uDir, planeOffset)
				.addScaledVector(vDir, planeOffset);
			mesh.group.quaternion.setFromRotationMatrix(tempMat);
			mesh.group.scale.set(planeSize, planeSize, 1);
			mesh.group.visible = true;

			if (isActive && !pillShown) {
				const center3D = mesh.group.position.clone()
					.addScaledVector(uDir, planeSize * 0.5)
					.addScaledVector(vDir, planeSize * 0.5);
				const centerScreen = projectPoint(camera, center3D, width, height);
				if (centerScreen) {
					const ui = AXIS_INDEX[spec.u];
					const vi = AXIS_INDEX[spec.v];
					const [first, second] = ui < vi ? [ui, vi] : [vi, ui];
					const label = `${axisLabels[first]} ${formatNumber(state.translation[first])}, ${axisLabels[second]} ${formatNumber(state.translation[second])} mm`;
					pill.show(label, centerScreen.x, centerScreen.y - 48);
					pillShown = true;
				}
			}
		}

		root3D.visible = true;
		root3D.updateMatrixWorld(true);

		const activeRing = AXES.find(axis => rings[axis].isActive());
		for (const axis of AXES) {
			const shown = enabledRotate.includes(axis) && !drag3D;
			rings[axis].update(shown ? ringDial(axis) : undefined);
			rings[axis].group.classList.toggle('dimmed', activeRing !== undefined && activeRing !== axis);
		}

		if (!pillShown) pill.hide();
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

	function intersectRayPlane(ndc: Vector2, plane: Plane): Vector3 | undefined {
		const camera = getCamera();
		camera.updateMatrixWorld();
		raycaster.setFromCamera(ndc, camera);
		if (Math.abs(raycaster.ray.direction.dot(plane.normal)) < 1e-4) return undefined;
		const out = new Vector3();
		return raycaster.ray.intersectPlane(plane, out) ? out : undefined;
	}

	function hitTarget(ndc: Vector2): TransformTarget | undefined {
		if (!state || !root3D.visible || ringDragging()) return undefined;
		sync();
		const hitMeshes: Mesh[] = [];
		// Prioritize arrows over plane squares when overlapping
		for (const axis of AXES) {
			if (arrows[axis].group.visible) hitMeshes.push(arrows[axis].coneHit, arrows[axis].shaftHit);
		}
		for (const plane of PLANES) {
			if (planes[plane].group.visible) hitMeshes.push(planes[plane].hit);
		}
		if (!hitMeshes.length) return undefined;
		raycaster.setFromCamera(ndc, getCamera());
		const hit = raycaster.intersectObjects(hitMeshes, false)[0];
		return hit?.object.userData.transformTarget as TransformTarget | undefined;
	}

	function setHoveredTarget(target: TransformTarget | undefined): boolean {
		if (sameTarget(hovered3D, target)) return false;
		hovered3D = target;
		applyColors();
		sync();
		return true;
	}

	/** The pointer and points in the host's pixels, as a path is followed on screen. */
	function trackScreen(event: PointerEvent) {
		const rect = host.getBoundingClientRect();
		getCamera().updateMatrixWorld();
		return {
			pointer: new Vector2(event.clientX - rect.left, event.clientY - rect.top),
			toScreen: (point: Point3) => projectPoint(getCamera(), new Vector3(...point), rect.width, rect.height),
		};
	}

	function beginTrack(event: PointerEvent): AxisDrag['track'] {
		if (!state?.track) return;
		const { path, distance } = state.track;
		const { pointer, toScreen } = trackScreen(event);
		const at = pathDistanceAt(path, pointer, distance, toScreen);
		return { path, start: distance, last: distance, grab: at === undefined ? 0 : distance - at };
	}

	function moveTrack(event: PointerEvent, track: NonNullable<AxisDrag['track']>): number | undefined {
		const { path } = track;
		const { pointer, toScreen } = trackScreen(event);
		const at = pathDistanceAt(path, pointer, track.last - track.grab, toScreen);
		if (at === undefined) return;
		track.last = at + track.grab;
		if (!event.shiftKey) {
			// The pointer holds the arrow some way off its place on the path, so either can reach a snap.
			const place = toScreen(path.at(track.last).point.toArray());
			const snap = (place && pathSnapAt(path, place, TRACK_SNAP_RADIUS_PX, toScreen))
				?? pathSnapAt(path, pointer, TRACK_SNAP_RADIUS_PX, toScreen);
			if (snap) {
				const turns = path.closed ? Math.round((track.last - snap.distance) / path.length) * path.length : 0;
				return snap.distance + turns;
			}
		}
		return track.last;
	}

	function beginDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!state || ringDragging()) return false;
		const target = hitTarget(ndc);
		if (!target) return false;
		readBasis();
		if (target.kind === 'axis') {
			const dir = basisVectors[target.axis].clone();
			const anchor = tempOrigin.clone();
			const startT = projectRayToAxis(ndc, anchor, dir);
			if (startT === undefined) return false;
			drag3D = {
				kind: 'axis',
				axis: target.axis,
				pointerId: event.pointerId,
				anchor,
				dir,
				startTranslation: [...state.translation],
				startT,
				track: beginTrack(event),
			};
		} else {
			const spec = PLANE_SPEC[target.plane];
			const uDir = basisVectors[spec.u].clone();
			const vDir = basisVectors[spec.v].clone();
			const nDir = basisVectors[spec.normal].clone();
			const dragPlane = new Plane().setFromNormalAndCoplanarPoint(nDir, tempOrigin);
			const startHit = intersectRayPlane(ndc, dragPlane);
			if (!startHit) return false;
			drag3D = {
				kind: 'plane',
				plane: target.plane,
				pointerId: event.pointerId,
				dragPlane,
				uDir,
				vDir,
				startHit,
				startTranslation: [...state.translation],
			};
		}
		hovered3D = target;
		controls.enabled = false;
		applyColors();
		sync();
		return true;
	}

	function moveDrag(event: PointerEvent, ndc: Vector2): boolean {
		if (!drag3D || !state || event.pointerId !== drag3D.pointerId) return false;
		const { stepless, steps = [1, 1, 1] } = state;
		const inSteps = (raw: number, axis: 0 | 1 | 2) => {
			const step = steps[axis] * (event.shiftKey ? 0.1 : 1);
			return cleanZero(Math.round(Math.round(raw / step) * step * 1000) / 1000);
		};
		const toStep = (raw: number, axis: 0 | 1 | 2) => stepless ? cleanZero(raw) : inSteps(raw, axis);
		const nextTrans: [number, number, number] = [...drag3D.startTranslation];
		if (drag3D.kind === 'axis') {
			const idx = AXIS_INDEX[drag3D.axis];
			if (drag3D.track) {
				const distance = moveTrack(event, drag3D.track);
				if (distance === undefined) return true;
				nextTrans[idx] = toStep(drag3D.startTranslation[idx] + distance - drag3D.track.start, idx);
				return finishMove(nextTrans);
			}
			const t = projectRayToAxis(ndc, drag3D.anchor, drag3D.dir);
			if (t === undefined) return true;
			const raw = drag3D.startTranslation[idx] + (t - drag3D.startT);
			nextTrans[idx] = toStep(raw, idx);
		} else {
			const hit = intersectRayPlane(ndc, drag3D.dragPlane);
			if (!hit) return true;
			const delta = hit.sub(drag3D.startHit);
			const spec = PLANE_SPEC[drag3D.plane];
			const ui = AXIS_INDEX[spec.u];
			const vi = AXIS_INDEX[spec.v];
			const rawU = drag3D.startTranslation[ui] + delta.dot(drag3D.uDir);
			const rawV = drag3D.startTranslation[vi] + delta.dot(drag3D.vDir);
			nextTrans[ui] = inSteps(rawU, ui);
			nextTrans[vi] = inSteps(rawV, vi);
		}
		return finishMove(nextTrans);
	}

	function finishMove(nextTrans: [number, number, number]): boolean {
		if (!state || nextTrans.every((v, i) => v === state!.translation[i])) return true;
		state.translation = nextTrans;
		sync();
		emitChange(false);
		callbacks.requestRender();
		return true;
	}

	function endDrag(event: PointerEvent): boolean {
		if (!drag3D || event.pointerId !== drag3D.pointerId) return false;
		drag3D = undefined;
		controls.enabled = true;
		applyColors();
		sync();
		emitChange(true);
		callbacks.requestRender();
		return true;
	}

	function clientNdc(event: PointerEvent): Vector2 | undefined {
		const rect = host.getBoundingClientRect();
		if (!rect.width || !rect.height) return undefined;
		return new Vector2(
			(event.clientX - rect.left) / rect.width * 2 - 1,
			1 - (event.clientY - rect.top) / rect.height * 2,
		);
	}

	function ringDragging(): boolean {
		return AXES.some(axis => rings[axis].isDragging());
	}

	function setState(next: TransformGizmoState | undefined): void {
		state = next ? {
			...next,
			origin: [...next.origin],
			translation: [...next.translation],
			rotation: [...next.rotation],
		} : undefined;
		if (state) {
			applyColors();
		} else {
			hovered3D = undefined;
			if (drag3D) {
				drag3D = undefined;
				controls.enabled = true;
			}
		}
		sync();
	}

	return {
		setState,
		setTheme,
		sync,
		hitTarget,
		setHoveredTarget,
		beginDrag,
		moveDrag,
		endDrag,
		isActive: () => hovered3D !== undefined || drag3D !== undefined || AXES.some(axis => rings[axis].isActive()),
		isDragging: () => drag3D !== undefined || ringDragging(),
	};
}
