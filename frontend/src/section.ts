import { Box3, Plane, Quaternion, Vector3 } from 'three';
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

export function defaultSectionDefinition(plane: PlaneInput): SectionDefinition {
	return {
		plane,
		distance: 0,
		angle1: 0,
		angle2: 0,
		flip: false,
		showHatch: true,
		showPlane: true,
	};
}

export function resolveSectionValues(
	section: Pick<SectionDefinition, 'distance' | 'angle1' | 'angle2' | 'expressions'>,
	parameterValues: ReadonlyMap<string, number>,
): { distance: number; angle1: number; angle2: number; error?: string } {
	let distance = section.distance;
	let angle1 = section.angle1;
	let angle2 = section.angle2;
	if (!section.expressions) return { distance, angle1, angle2 };
	try {
		if (section.expressions['section-distance'] !== undefined) {
			distance = numericValue(section.expressions['section-distance'], parameterValues);
		}
		if (section.expressions['section-angle-1'] !== undefined) {
			angle1 = numericValue(section.expressions['section-angle-1'], parameterValues);
		}
		if (section.expressions['section-angle-2'] !== undefined) {
			angle2 = numericValue(section.expressions['section-angle-2'], parameterValues);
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

export function resolveSectionPlane(
	section: SectionDefinition & { id: number; name: string },
	basePlane: SketchPlane,
	pivotPoint: Point3 | undefined,
	parameterValues: ReadonlyMap<string, number> = new Map(),
): ResolvedSection {
	const { distance, angle1, angle2, error } = resolveSectionValues(section, parameterValues);
	const rawX = new Vector3(...basePlane.x_dir).normalize();
	const rawY = new Vector3(...basePlane.y_dir).normalize();
	const rawNormal = planeNormal(basePlane);

	// Project pivot onto base plane; for origin/construction planes pivotPoint is omitted and basePlane.origin is used.
	const baseOrigin = new Vector3(...basePlane.origin);
	let pivot = baseOrigin.clone();
	if (pivotPoint) {
		const delta = new Vector3(...pivotPoint).sub(baseOrigin);
		pivot = baseOrigin.clone().add(delta.addScaledVector(rawNormal, -delta.dot(rawNormal)));
	}

	// For a solid planar face, orient the default section direction inward into the body
	// so the body stays visible at distance = 0 and positive distance slices into it.
	// Negating X preserves a right-handed basis (X × Y = -rawNormal).
	const x0 = section.plane.kind === 'face' ? rawX.clone().negate() : rawX.clone();
	const y0 = rawY.clone();
	const z0 = x0.clone().cross(y0).normalize();

	const rad1 = (angle1 * Math.PI) / 180;
	const rad2 = (angle2 * Math.PI) / 180;
	const q1 = new Quaternion().setFromAxisAngle(x0, rad1);
	const y1 = y0.clone().applyQuaternion(q1).normalize();
	const q2 = new Quaternion().setFromAxisAngle(y1, rad2);
	const q = q2.multiply(q1);

	const xDir = x0.clone().applyQuaternion(q).normalize();
	const yDir = y1.clone().normalize();
	const normal = xDir.clone().cross(yDir).normalize();
	const anchor = section.anchorOffset;
	const origin = pivot.clone();
	if (anchor) {
		origin
			.addScaledVector(x0, anchor[0])
			.addScaledVector(y0, anchor[1])
			.addScaledVector(z0, anchor[2]);
	}
	origin.addScaledVector(normal, distance);
	const cutNormal = section.flip ? normal.clone().negate() : normal.clone();

	return {
		id: section.id,
		name: section.name,
		pivot: pivot.toArray(),
		origin: origin.toArray(),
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
	planeKind: PlaneInput['kind'],
	basePlane: SketchPlane,
	currentAnchor: Point3 | undefined,
	distance: number,
	oldAngle1: number,
	oldAngle2: number,
	newAngle1: number,
	newAngle2: number,
): Point3 | undefined {
	if (Math.abs(distance) < 1e-9) return currentAnchor;
	const rawX = new Vector3(...basePlane.x_dir).normalize();
	const rawY = new Vector3(...basePlane.y_dir).normalize();
	const x0 = planeKind === 'face' ? rawX.clone().negate() : rawX.clone();
	const y0 = rawY.clone();
	const z0 = x0.clone().cross(y0).normalize();

	const normalFor = (a1: number, a2: number): Vector3 => {
		const q1 = new Quaternion().setFromAxisAngle(x0, (a1 * Math.PI) / 180);
		const y1 = y0.clone().applyQuaternion(q1).normalize();
		const q2 = new Quaternion().setFromAxisAngle(y1, (a2 * Math.PI) / 180);
		const q = q2.multiply(q1);
		const x = x0.clone().applyQuaternion(q).normalize();
		return x.cross(y1).normalize();
	};

	const delta = normalFor(oldAngle1, oldAngle2).sub(normalFor(newAngle1, newAngle2)).multiplyScalar(distance);
	const base = currentAnchor ?? [0, 0, 0];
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
		const distance = item.distance === undefined ? 0 : item.distance;
		const angle1 = item.angle1 === undefined ? 0 : item.angle1;
		const angle2 = item.angle2 === undefined ? 0 : item.angle2;
		const flip = item.flip === undefined ? false : item.flip;
		const showHatch = item.showHatch === undefined ? true : item.showHatch;
		const showPlane = item.showPlane === undefined ? true : item.showPlane;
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
