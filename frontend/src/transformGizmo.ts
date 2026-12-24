import {
	BufferGeometry, DoubleSide, EdgesGeometry, Group, Line, LineBasicMaterial, LineSegments, MathUtils, Matrix4,
	Mesh, MeshBasicMaterial, Plane, PlaneGeometry, Raycaster, Scene, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { createAngleGizmo, formatAngle, type AngleDial, type AngleGizmo } from './angleGizmo';
import {
	createArrow, createArrowDot, formatDistance, pickMesh, placePillPast, pointerOnAxis, snapDistance, type Arrow, type ArrowControl,
} from './arrowGizmo';
import { worldPerPixelAt, type ViewportCamera } from './camera';
import { createGizmoPill, projectPoint, svgEl } from './gizmoSvg';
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

function sameTarget(a: TransformTarget | undefined, b: TransformTarget | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.kind !== b.kind) return false;
	return a.kind === 'axis' && b.kind === 'axis' ? a.axis === b.axis
		: a.kind === 'plane' && b.kind === 'plane' ? a.plane === b.plane : false;
}

interface AxisArrow {
	arrow: Arrow;
	/** From the middle of the gizmo to the arrow. */
	stem: Line;
	stemMaterial: LineBasicMaterial;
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
): ArrowControl<TransformTarget> & { setState: (next: TransformGizmoState | undefined) => void } {
	let state: TransformGizmoState | undefined;
	let currentTheme: Theme | undefined;
	let hovered3D: TransformTarget | undefined;
	let drag3D: AxisDrag | PlaneDrag | undefined;

	const hitMaterial = new MeshBasicMaterial({ visible: false, side: DoubleSide });
	const stemAxis = new Vector3(0, 1, 0);
	const stemGeo = new BufferGeometry().setFromPoints([new Vector3(0, 0, 0), new Vector3(0, 1, 0)]);
	const squareGeo = new PlaneGeometry(1, 1);
	squareGeo.translate(0.5, 0.5, 0);
	const squareOutlineGeo = new EdgesGeometry(squareGeo);

	const root3D = new Group();
	root3D.visible = false;
	scene.add(root3D);

	function makeArrow(axis: TransformAxis): AxisArrow {
		const stemMaterial = new LineBasicMaterial({
			depthTest: false, depthWrite: false, transparent: true, opacity: VIEWPORT_STYLES.gizmos.transform.stemOpacity, toneMapped: false,
		});
		const stem = new Line(stemGeo, stemMaterial);
		stem.renderOrder = VIEWPORT_STYLES.renderOrder.gizmoOutline;
		const arrow = createArrow(root3D);
		arrow.group.add(stem);
		for (const hit of arrow.hits) hit.userData.transformTarget = { kind: 'axis', axis } satisfies TransformTarget;
		return { arrow, stem, stemMaterial };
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

	const planes: Record<TransformPlane, PlaneMeshes> = {
		xy: makePlane('xy'),
		yz: makePlane('yz'),
		xz: makePlane('xz'),
	};
	root3D.add(planes.xy.group, planes.yz.group, planes.xz.group);
	const arrows: Record<TransformAxis, AxisArrow> = { x: makeArrow('x'), y: makeArrow('y'), z: makeArrow('z') };
	const dot = createArrowDot(root3D);

	const svg = svgEl('svg', { class: 'mircad-transform-gizmo', 'aria-hidden': 'true' });
	const rings: Record<TransformAxis, AngleGizmo> = { x: makeRing('x'), y: makeRing('y'), z: makeRing('z') };
	const pill = createGizmoPill();
	svg.append(pill.group);
	svg.style.display = 'none';
	host.append(svg);

	const raycaster = new Raycaster();
	const tempMat = new Matrix4();
	const tempOrigin = new Vector3();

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

	function targetActive(target: TransformTarget): boolean {
		return sameTarget(hovered3D, target)
			|| (drag3D?.kind === 'axis' && target.kind === 'axis' && drag3D.axis === target.axis)
			|| (drag3D?.kind === 'plane' && target.kind === 'plane' && drag3D.plane === target.plane);
	}

	function applyColors(): void {
		const style = VIEWPORT_STYLES.gizmos.transform;
		const outlineColor = currentTheme ? resolveColor(VIEWPORT_STYLES.gizmos.arrow.outlineColor, currentTheme) : '#000000';

		for (const axis of AXES) {
			const color = axisColor(axis);
			const active = targetActive({ kind: 'axis', axis });
			const { arrow, stemMaterial } = arrows[axis];
			arrow.setColor(color, outlineColor, active);
			stemMaterial.color.set(color);
			stemMaterial.opacity = active ? 1 : style.stemOpacity;
			rings[axis].group.style.color = color;
		}
		for (const plane of PLANES) {
			const color = axisColor(PLANE_SPEC[plane].normal);
			const active = targetActive({ kind: 'plane', plane });
			planes[plane].fillMaterial.color.set(color);
			planes[plane].fillMaterial.opacity = active ? style.planeActiveOpacity : style.planeIdleOpacity;
			planes[plane].outlineMaterial.color.set(color);
			planes[plane].outlineMaterial.opacity = active ? style.planeOutlineActiveOpacity : style.planeOutlineIdleOpacity;
		}
	}

	function setTheme(theme: Theme): void {
		currentTheme = theme;
		dot.setTheme(theme);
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
		const tStyle = VIEWPORT_STYLES.gizmos.transform;

		const enabledTranslate = state.translateAxes ?? AXES;
		const enabledPlanes = state.translatePlanes ?? PLANES;
		const enabledRotate = state.rotateAxes ?? AXES;
		const axisLabels = state.axisLabels ?? ['X', 'Y', 'Z'];
		const anchor = state.arrowAnchor ?? 'tip';

		dot.place(tempOrigin, wpp);

		let pillShown = false;

		for (const axis of AXES) {
			const { arrow, stem } = arrows[axis];
			const dir = basisVectors[axis];
			arrow.group.visible = enabledTranslate.includes(axis) && !ringDragging();
			if (!arrow.group.visible) continue;
			const idx = AXIS_INDEX[axis];
			const flips = Array.isArray(state.flipNegativeAxes) ? state.flipNegativeAxes.includes(axis) : state.flipNegativeAxes;
			const visualDir = flips && state.translation[idx] < 0
				? dir.clone().negate()
				: dir;
			const isActive = targetActive({ kind: 'axis', axis });
			// The tip stands off the origin, with a stem up to the arrow, or the tail is right at it.
			const at = anchor === 'tail' ? tempOrigin : tempOrigin.clone().addScaledVector(visualDir, tStyle.arrowTipDistancePx * wpp);
			const { tip, tail } = arrow.place(at, visualDir, anchor, wpp, isActive);
			stem.visible = anchor === 'tip';
			stem.position.copy(tempOrigin);
			stem.quaternion.setFromUnitVectors(stemAxis, visualDir);
			stem.scale.set(1, tail.distanceTo(tempOrigin), 1);

			if (isActive && !pillShown) {
				const tipScreen = projectPoint(camera, tip, width, height);
				if (tipScreen) {
					const prefix = axisLabels[idx] ? `${axisLabels[idx]} ` : '';
					placePillPast(pill, `${prefix}${formatDistance(state.translation[idx])} mm`, originScreen, tipScreen, [28, 26], true);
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
			const isActive = targetActive({ kind: 'plane', plane });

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
					const label = `${axisLabels[first]} ${formatDistance(state.translation[first])}, ${axisLabels[second]} ${formatDistance(state.translation[second])} mm`;
					pill.show(label, centerScreen.x, centerScreen.y - 48, true);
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
		const meshes = [
			...AXES.flatMap(axis => arrows[axis].arrow.group.visible ? arrows[axis].arrow.hits : []),
			...PLANES.flatMap(plane => planes[plane].group.visible ? planes[plane].hit : []),
		];
		return pickMesh(getCamera(), ndc, meshes)?.userData.transformTarget as TransformTarget | undefined;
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
			const startT = pointerOnAxis(getCamera(), ndc, anchor, dir);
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
		const { stepless, steps } = state;
		const inSteps = (raw: number, axis: 0 | 1 | 2) => snapDistance(raw, steps?.[axis], event.shiftKey);
		const toStep = (raw: number, axis: 0 | 1 | 2) => stepless ? raw || 0 : inSteps(raw, axis);
		const nextTrans: [number, number, number] = [...drag3D.startTranslation];
		if (drag3D.kind === 'axis') {
			const idx = AXIS_INDEX[drag3D.axis];
			if (drag3D.track) {
				const distance = moveTrack(event, drag3D.track);
				if (distance === undefined) return true;
				nextTrans[idx] = toStep(drag3D.startTranslation[idx] + distance - drag3D.track.start, idx);
				return finishMove(nextTrans);
			}
			const t = pointerOnAxis(getCamera(), ndc, drag3D.anchor, drag3D.dir);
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
