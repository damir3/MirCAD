import { Box3, Plane, Vector3 } from 'three';
import { planeNormal, readPlaneInput, type ConstructionItem, type PlaneInput } from './construction';
import { type Expressions, numericValue, readExpressions } from './parameters';
import type { Point3, SketchPlane } from './modelProtocol';

export const SECTION_EXPRESSION_FIELDS = ['section-distance', 'section-angle-1', 'section-angle-2'] as const;
export type SectionExpressionField = typeof SECTION_EXPRESSION_FIELDS[number];

export interface SectionDefinition {
	plane: PlaneInput;
	distance: number;
	angle1: number;
	angle2: number;
	flip: boolean;
	showHatch: boolean;
	showPlane: boolean;
	/** Optional offset in the base plane's local (x0, y0, z0) frame so rotating Angle 1/2 pivots in place around origin while Distance always moves along the tilted normal. */
	anchorOffset?: Point3;
	expressions?: Expressions;
}

export interface SectionItem extends SectionDefinition {
	id: number;
	name: string;
}

export interface ResolvedSection {
	id: number;
	name: string;
	pivot: Point3;
	origin: Point3;
	/** Horizontal (yaw-only) plane normal `xDir × +Z`, before pitching by Angle 2. */
	yawNormal: Point3;
	xDir: Point3;
	yDir: Point3;
	normal: Point3;
	cutNormal: Point3;
	distance: number;
	angle1: number;
	angle2: number;
	flip: boolean;
	showHatch: boolean;
	showPlane: boolean;
	selected?: boolean;
	isPreview?: boolean;
	error?: string;
}

export interface SectionPlaneBounds {
	minU: number;
	maxU: number;
	minV: number;
	maxV: number;
	width: number;
	height: number;
	centerU: number;
	centerV: number;
}

/** Wraps an angle in degrees modulo 360 into (-360, 360), rounded to 2 decimals with ±360/-0 normalized to 0. */
export function normalizeSectionAngle(value: number): number {
	const wrapped = Math.round((value % 360) * 100) / 100;
	if (Math.abs(wrapped) >= 360 - 1e-6 || Math.abs(wrapped) < 1e-6) return 0;
	return wrapped;
}

export function resolveSectionValues(
	section: Pick<SectionDefinition, 'distance' | 'angle1' | 'angle2' | 'expressions'>,
	parameterValues: ReadonlyMap<string, number>,
): { distance: number; angle1: number; angle2: number; error?: string } {
	let distance = section.distance;
	let angle1 = normalizeSectionAngle(section.angle1);
	let angle2 = normalizeSectionAngle(section.angle2);
	if (!section.expressions) return { distance, angle1, angle2 };
	try {
		if (section.expressions['section-distance'] !== undefined) {
			distance = numericValue(section.expressions['section-distance'], parameterValues);
		}
		if (section.expressions['section-angle-1'] !== undefined) {
			angle1 = normalizeSectionAngle(numericValue(section.expressions['section-angle-1'], parameterValues));
		}
		if (section.expressions['section-angle-2'] !== undefined) {
			angle2 = normalizeSectionAngle(numericValue(section.expressions['section-angle-2'], parameterValues));
		}
		return { distance, angle1, angle2 };
	} catch (error) {
		return {
			distance,
			angle1,
			angle2,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Extracts the base plane's world `(yaw0, pitch0)` in radians so that:
 * - `xDir(yaw) = (cos(yaw), sin(yaw), 0)` is strictly horizontal (`xDir.z === 0`) for ALL planes and ALL angles.
 * - `yawNormal(yaw) = (sin(yaw), -cos(yaw), 0) = xDir × WORLD_Z` is horizontal.
 * - `yDir(yaw, pitch) = cos(pitch) * WORLD_Z + sin(pitch) * yawNormal`
 * - `normal(yaw, pitch) = -sin(pitch) * WORLD_Z + cos(pitch) * yawNormal` matches the base plane's normal at `(angle1 = 0, angle2 = 0)`.
 */
function basePlaneYawPitch(
	planeKind: PlaneInput['kind'],
	basePlane: SketchPlane,
): { yaw0: number; pitch0: number; x0: Vector3; y0: Vector3; z0: Vector3 } {
	const rawX = new Vector3(...basePlane.x_dir).normalize();
	const rawY = new Vector3(...basePlane.y_dir).normalize();
	// For a solid planar face, orient the default section direction inward into the body
	// so the body stays visible at distance = 0 and positive distance slices into it.
	const xIn = planeKind === 'face' ? rawX.clone().negate() : rawX.clone();
	const n0 = xIn.clone().cross(rawY).normalize();

	const pitch0 = -Math.asin(Math.max(-1, Math.min(1, n0.z)));
	const horiz = Math.hypot(n0.x, n0.y);
	const yaw0 = horiz > 1e-6
		? Math.atan2(n0.x, -n0.y)
		: Math.atan2(xIn.y, xIn.x);

	const { xDir: x0, yDir: y0, normal: z0 } = evalYawPitchFrame(yaw0, pitch0);
	return { yaw0, pitch0, x0, y0, z0 };
}

function evalYawPitchFrame(
	yawRad: number,
	pitchRad: number,
): { xDir: Vector3; yDir: Vector3; normal: Vector3; yawNormal: Vector3 } {
	const cy = Math.cos(yawRad);
	const sy = Math.sin(yawRad);
	const cp = Math.cos(pitchRad);
	const sp = Math.sin(pitchRad);

	// Horizontal axis stays strictly in the world XY plane (z === 0) for every (yaw, pitch).
	const xDir = new Vector3(cy, sy, 0);
	const yawNormal = new Vector3(sy, -cy, 0);
	const yDir = new Vector3(sp * sy, -sp * cy, cp);
	const normal = new Vector3(cp * sy, -cp * cy, -sp);
	return { xDir, yDir, normal, yawNormal };
}

export interface SectionGizmoFrame {
	axes: { x: Point3; y: Point3; z: Point3 };
	rotateRingBases: {
		x: { axis: Point3; u: Point3; v: Point3 };
		y: { axis: Point3; u: Point3; v: Point3 };
	};
	translation: [number, number, number];
	rotation: [number, number, number];
}

/**
 * Builds the 3D gizmo frame attached to the resolved section plane:
 * - `Angle 1` (`yaw`, green `y`-ring): rotates around world vertical `+Z`, rotated +45° so its idle handle (45°) lies strictly on the plane along `±xDir`.
 * - `Angle 2` (`pitch`, red `x`-ring): rotates around horizontal side `±xDir`, rotated -45° so its idle handle (45°) lies strictly on the plane along `yDir`.
 * - `Distance` (blue `z`-arrow): points along `-cutNormal` (outward from the cut face).
 */
export function sectionGizmoFrame(
	section: Pick<ResolvedSection, 'yawNormal' | 'xDir' | 'yDir' | 'cutNormal' | 'flip' | 'distance' | 'angle1' | 'angle2'>,
): SectionGizmoFrame {
	const flipped = section.flip;
	const sign = flipped ? -1 : 1;
	const xVec = new Vector3(...section.xDir).normalize();
	if (flipped) xVec.negate();
	const yVec = new Vector3(...section.yDir).normalize();
	const cutVec = new Vector3(...section.cutNormal).normalize();
	const arrowVec = cutVec.clone().negate();
	const yawCutVec = new Vector3(...section.yawNormal).normalize();
	if (flipped) yawCutVec.negate();

	// Rotate red (x) ring basis by -45° around xAxis so 45° handle = (u + v) / sqrt(2) = yVec (on the plane)
	const xRingU = yVec.clone().sub(cutVec).normalize();
	const xRingV = yVec.clone().add(cutVec).normalize();
	// Rotate green (y) ring basis by +45° around +Z so 45° handle = (u + v) / sqrt(2) = xVec (on the plane)
	const yRingU = yawCutVec.clone().add(xVec).normalize();
	const yRingV = xVec.clone().sub(yawCutVec).normalize();

	const xAxis = xVec.toArray();
	const yAxis = yVec.toArray();
	const arrowAxis = arrowVec.toArray();
	return {
		axes: { x: xAxis, y: yAxis, z: arrowAxis },
		rotateRingBases: {
			x: { axis: xAxis, u: xRingU.toArray(), v: xRingV.toArray() },
			y: { axis: [0, 0, 1], u: yRingU.toArray(), v: yRingV.toArray() },
		},
		translation: [0, 0, section.distance],
		rotation: [section.angle2 * sign, section.angle1, 0],
	};
}

/** Maps gizmo `{ translation, rotation }` back to section `{ distance, angle1 (yaw), angle2 (pitch) }`. */
export function gizmoToSectionValues(
	next: { translation: Point3; rotation: Point3 },
	flip: boolean,
): { distance: number; angle1: number; angle2: number } {
	const sign = flip ? -1 : 1;
	return {
		distance: next.translation[2],
		angle1: normalizeSectionAngle(next.rotation[1]),
		angle2: normalizeSectionAngle(next.rotation[0] * sign),
	};
}

export function resolveSectionPlane(
	section: SectionDefinition & { id: number; name: string },
	basePlane: SketchPlane,
	pivotPoint: Point3 | undefined,
	parameterValues: ReadonlyMap<string, number> = new Map(),
): ResolvedSection {
	const { distance, angle1, angle2, error } = resolveSectionValues(section, parameterValues);
	const rawNormal = planeNormal(basePlane);

	// Project pivot onto base plane; for origin/construction planes pivotPoint is omitted and basePlane.origin is used.
	const baseOrigin = new Vector3(...basePlane.origin);
	let pivot = baseOrigin.clone();
	if (pivotPoint) {
		const delta = new Vector3(...pivotPoint).sub(baseOrigin);
		pivot = baseOrigin.clone().add(delta.addScaledVector(rawNormal, -delta.dot(rawNormal)));
	}

	const { yaw0, pitch0, x0, y0, z0 } = basePlaneYawPitch(section.plane.kind, basePlane);
	const yawRad = yaw0 + (angle1 * Math.PI) / 180;
	const pitchRad = pitch0 + (angle2 * Math.PI) / 180;
	const { xDir, yDir, normal, yawNormal } = evalYawPitchFrame(yawRad, pitchRad);

	const anchor = section.anchorOffset;
	const origin = pivot.clone();
	if (anchor) {
		origin
			.addScaledVector(x0, anchor[0])
			.addScaledVector(y0, anchor[1])
			.addScaledVector(z0, anchor[2]);
	}
	const cutNormal = section.flip ? normal.clone().negate() : normal.clone();
	origin.addScaledVector(cutNormal, -distance);

	return {
		id: section.id,
		name: section.name,
		pivot: pivot.toArray(),
		origin: origin.toArray(),
		yawNormal: yawNormal.toArray(),
		xDir: xDir.toArray(),
		yDir: yDir.toArray(),
		normal: normal.toArray(),
		cutNormal: cutNormal.toArray(),
		distance,
		angle1,
		angle2,
		flip: section.flip,
		showHatch: section.showHatch,
		showPlane: section.showPlane,
		...(error ? { error } : {}),
	};
}

/**
 * Adjusts `anchorOffset` when changing `(angle1, angle2)` so that the section plane's
 * 3D origin (gizmo pivot dot) stays strictly stationary during rotation.
 */
export function adjustAnchorOffsetForAngles(
	section: Pick<SectionDefinition, 'plane' | 'anchorOffset' | 'distance' | 'flip' | 'angle1' | 'angle2'>,
	basePlane: SketchPlane,
	nextAngle1: number,
	nextAngle2: number,
): Point3 | undefined {
	if (Math.abs(section.distance) < 1e-9) return section.anchorOffset;
	const { yaw0, pitch0, x0, y0, z0 } = basePlaneYawPitch(section.plane.kind, basePlane);

	const oldNormal = evalYawPitchFrame(yaw0 + (section.angle1 * Math.PI) / 180, pitch0 + (section.angle2 * Math.PI) / 180).normal;
	const newNormal = evalYawPitchFrame(yaw0 + (nextAngle1 * Math.PI) / 180, pitch0 + (nextAngle2 * Math.PI) / 180).normal;

	const delta = newNormal.sub(oldNormal).multiplyScalar(section.flip ? -section.distance : section.distance);
	const base = section.anchorOffset ?? [0, 0, 0];
	const next: Point3 = [
		base[0] + delta.dot(x0),
		base[1] + delta.dot(y0),
		base[2] + delta.dot(z0),
	];
	return Math.hypot(next[0], next[1], next[2]) < 1e-6 ? undefined : next;
}

export function sectionClipPlane(section: Pick<ResolvedSection, 'origin' | 'cutNormal'>, target = new Plane()): Plane {
	const normal = new Vector3(...section.cutNormal).normalize();
	const origin = new Vector3(...section.origin);
	return target.setFromNormalAndCoplanarPoint(normal, origin);
}

/** Keep coplanar faces on the retained side despite float32 rounding in the
 * view-space clip test. The solid and its stencil must use the same tolerance. */
export function sectionViewClipPlane(section: Pick<ResolvedSection, 'origin' | 'cutNormal'>): Plane {
	const plane = sectionClipPlane(section);
	plane.constant += 1e-4;
	return plane;
}

/**
 * Computes the 2D extents (in the section plane's local xDir/yDir frame relative to section.origin)
 * needed to cover the bounding box of all visible bodies at the section plane's current orientation.
 */
export function computeSectionPlaneBounds(
	section: Pick<ResolvedSection, 'origin' | 'xDir' | 'yDir'>,
	visibleBodyBounds: Box3 | undefined,
	options?: { marginRatio?: number; minMargin?: number; fallbackHalfSize?: number; includeOrigin?: boolean },
): SectionPlaneBounds {
	const marginRatio = options?.marginRatio ?? 0.14;
	const minMargin = options?.minMargin ?? 8;
	const fallbackHalfSize = options?.fallbackHalfSize ?? 35;
	const includeOrigin = options?.includeOrigin ?? true;

	if (!visibleBodyBounds || visibleBodyBounds.isEmpty()) {
		return {
			minU: -fallbackHalfSize,
			maxU: fallbackHalfSize,
			minV: -fallbackHalfSize,
			maxV: fallbackHalfSize,
			width: fallbackHalfSize * 2,
			height: fallbackHalfSize * 2,
			centerU: 0,
			centerV: 0,
		};
	}

	const origin = new Vector3(...section.origin);
	const xDir = new Vector3(...section.xDir);
	const yDir = new Vector3(...section.yDir);
	const { min, max } = visibleBodyBounds;
	const xs = [min.x, max.x];
	const ys = [min.y, max.y];
	const zs = [min.z, max.z];

	let minU = Infinity;
	let maxU = -Infinity;
	let minV = Infinity;
	let maxV = -Infinity;
	const corner = new Vector3();

	for (const x of xs) {
		for (const y of ys) {
			for (const z of zs) {
				corner.set(x - origin.x, y - origin.y, z - origin.z);
				const u = corner.dot(xDir);
				const v = corner.dot(yDir);
				if (u < minU) minU = u;
				if (u > maxU) maxU = u;
				if (v < minV) minV = v;
				if (v > maxV) maxV = v;
			}
		}
	}

	const spanU = maxU - minU;
	const spanV = maxV - minV;
	const span = Math.max(spanU, spanV, 1);
	const padU = Math.max(minMargin, span * marginRatio);
	const padV = Math.max(minMargin, span * marginRatio);
	minU -= padU;
	maxU += padU;
	minV -= padV;
	maxV += padV;

	if (includeOrigin) {
		minU = Math.min(minU, -minMargin);
		maxU = Math.max(maxU, minMargin);
		minV = Math.min(minV, -minMargin);
		maxV = Math.max(maxV, minMargin);
	}

	return {
		minU,
		maxU,
		minV,
		maxV,
		width: maxU - minU,
		height: maxV - minV,
		centerU: (minU + maxU) * 0.5,
		centerV: (minV + maxV) * 0.5,
	};
}

export function readSections(
	value: unknown,
	unique: (id: unknown) => number,
	construction: readonly ConstructionItem[],
): SectionItem[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error('Invalid sections list.');
	const constructionById = new Map(construction.map(item => [item.id, item]));
	return value.map(raw => {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid section definition.');
		const item = raw as Record<string, unknown>;
		if (typeof item.name !== 'string' || !item.name.trim()) throw new Error('Invalid section name.');
		const plane = readPlaneInput(item.plane);
		if (plane.kind === 'construction' && !constructionById.has(plane.id)) {
			throw new Error('Invalid section construction reference.');
		}
		const { distance, angle1, angle2, flip, showHatch, showPlane } = item;
		if (typeof distance !== 'number' || !Number.isFinite(distance)
			|| typeof angle1 !== 'number' || !Number.isFinite(angle1)
			|| typeof angle2 !== 'number' || !Number.isFinite(angle2)
			|| typeof flip !== 'boolean'
			|| typeof showHatch !== 'boolean'
			|| typeof showPlane !== 'boolean') {
			throw new Error('Invalid section parameters.');
		}
		const expressions = readExpressions(item.expressions, SECTION_EXPRESSION_FIELDS);
		let anchorOffset: Point3 | undefined;
		if (item.anchorOffset !== undefined) {
			if (!Array.isArray(item.anchorOffset) || item.anchorOffset.length !== 3
				|| !item.anchorOffset.every(v => typeof v === 'number' && Number.isFinite(v))) {
				throw new Error('Invalid section anchor offset.');
			}
			anchorOffset = [item.anchorOffset[0], item.anchorOffset[1], item.anchorOffset[2]];
		}
		return {
			id: unique(item.id),
			name: item.name.trim().slice(0, 120),
			plane,
			distance,
			angle1,
			angle2,
			flip,
			showHatch,
			showPlane,
			...(anchorOffset ? { anchorOffset } : {}),
			...(expressions ? { expressions } : {}),
		};
	});
}
