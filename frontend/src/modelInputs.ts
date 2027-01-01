import { Vector3, type Matrix4 } from 'three';
import type { ModelCameraState } from './camera';
import type { PointAnchor, PointReference, SplineGeometry } from './construction';
import { expandSketchTangentChain, maxFlangeAngle, samePlace, sketchCurveWorldEndpoints, sketchCurves, sketchPoint } from './modelProtocol';
import type { BoundaryFillStep, FillStepTool, ProfilePlane, CircularPatternStep, ModelStep, DatumAxis, DatumPlane, DraftStep, EdgePick, FaceKey, FlangeStep, CrossSlotStep, TabSlotStep, FlatPatternStep, FaceProjection, MirrorStep, MoveStep, Point3, RectangularPatternStep, RefoldStep, RemoveStep, ScaleStep, SheetStep, ShellStep, SketchPlane, SplitBodyStepTool, SweepPathStep, TrimStep, WorldCurveCandidate, UnfoldStep } from './modelProtocol';
import { featurePointInputs, featureSketchIds, hasSketchInputs, pathSplines } from './project';
import type { AlignFeature, BoundaryFillFeature, CircularPatternFeature, Project, DraftFeature, FlangeFeature, CrossSlotFeature, TabSlotFeature, FlatPatternFeature, HemFeature, MirrorFeature, MoveFeature, RectangularPatternFeature, RefoldFeature, RemoveFeature, ScaleFeature, SheetFeature, ShellFeature, SketchFeature, SplitBodyFeatureTool, SweepPathRef, TrimFeature, UnfoldFeature } from './project';
import type { Relief } from './sheetRule';
import type { SketchState } from './sketchProtocol';

export const defaultPlane: DatumPlane = { axis: 'XY', offset: 0 };

const datumAxes: Record<DatumAxis, Omit<SketchPlane, 'origin'>> = {
	XY: { x_dir: [1, 0, 0], y_dir: [0, 1, 0] },
	XZ: { x_dir: [1, 0, 0], y_dir: [0, 0, -1] },
	YZ: { x_dir: [0, 1, 0], y_dir: [0, 0, 1] },
};

const xzUpAxes: Omit<SketchPlane, 'origin'> = { x_dir: datumAxes.XZ.x_dir, y_dir: [0, 0, 1] };

export function datumFrame({ axis, offset, z_up }: DatumPlane): SketchPlane {
	const origin: SketchPlane['origin'] = axis === 'XY' ? [0, 0, offset]
		: axis === 'XZ' ? [0, offset, 0] : [offset, 0, 0];
	return { origin, ...(axis === 'XZ' && z_up ? xzUpAxes : datumAxes[axis]) };
}

/** The same plane with X level and Y up, seen from its other side if `reverse`. Where it lies flat, X is
 *  world X. A construction plane's own axes follow what it was built from. */
export function uprightPlane(plane: SketchPlane, reverse = false): SketchPlane {
	const normal = new Vector3(...plane.x_dir).cross(new Vector3(...plane.y_dir)).normalize();
	if (reverse) normal.negate();
	const y = new Vector3(0, 0, 1);
	if (Math.abs(normal.z) > 1 - 1e-8) y.crossVectors(normal, new Vector3(1, 0, 0));
	else y.addScaledVector(normal, -normal.z);
	y.normalize();
	// Adding zero turns -0 into 0.
	const direction = (v: Vector3): Point3 => [v.x + 0, v.y + 0, v.z + 0];
	return { origin: plane.origin, x_dir: direction(y.clone().cross(normal)), y_dir: direction(y) };
}

/** Choose the visible side once, keeping the sketch upright from either side. */
export function sketchPlaneFacingCamera(plane: ProfilePlane, camera?: ModelCameraState): ProfilePlane {
	const frame = 'axis' in plane ? datumFrame(plane) : plane;
	let reverse = false;
	if (camera) {
		const normal = new Vector3(...frame.x_dir).cross(new Vector3(...frame.y_dir));
		const anchor = camera.projection === 'perspective' ? frame.origin : camera.target;
		reverse = normal.dot(new Vector3(...camera.position).sub(new Vector3(...anchor)).normalize()) < -1e-8;
	}
	const upright = uprightPlane(frame, reverse);
	const turned = (['x_dir', 'y_dir'] as const).some(key =>
		new Vector3(...frame[key]).distanceToSquared(new Vector3(...upright[key])) > 1e-16);
	return turned ? upright : plane;
}

export function sheetStep(feature: Exclude<SheetFeature, TrimFeature | BoundaryFillFeature>): SheetStep {
	switch (feature.kind) {
		case 'stitch': {
			const { kind, id, bodies, tolerance } = feature;
			return { kind, id, bodies, tolerance };
		}
		case 'unstitch': {
			const { kind, id, bodies, faces } = feature;
			return { kind, id, bodies, faces };
		}
		case 'reverse_normal': {
			const { kind, id, bodies } = feature;
			return { kind, id, bodies };
		}
		case 'thicken': {
			const { kind, id, bodies, faces, thickness, symmetric, operation, target } = feature;
			return { kind, id, bodies, faces, thickness, symmetric, operation, target };
		}
		case 'extend': {
			const { kind, id, edges, mode, distance } = feature;
			return { kind, id, edges, mode, distance };
		}
		case 'untrim': {
			const { kind, id, faces, mode, edges } = feature;
			return { kind, id, faces, mode, edges };
		}
		case 'offset_surface': {
			const { kind, id, bodies, faces, distance, tangentChain } = feature;
			return { kind, id, bodies, faces, distance, tangentChain };
		}
	}
}

/** A body's face names, by face index. */
export interface NamedFaces {
	faceKeys: readonly (FaceKey | null)[];
}

/**
 * The faces `key` names on `body`. A number holds only in the topology it was counted in: once the
 * operation makes another one, the face is the one of its kind where it was, as in the kernel's
 * `find_face`.
 */
export function faceIndices({ faceKeys }: NamedFaces, key: FaceKey): number[] {
	const { place } = key;
	if (place && !faceKeys.some(name => name?.feature === key.feature && name.place?.topology === place.topology)) {
		const there = faceKeys.flatMap((name, index) => name && samePlace(name, key) ? [index] : []);
		if (there.length === 1) return there;
	}
	return faceKeys.flatMap((name, index) => name?.feature === key.feature && name.role === key.role ? [index] : []);
}

/** The one face `key` names on `body`, or -1. */
export function faceIndex(body: NamedFaces, key: FaceKey): number {
	const faces = faceIndices(body, key);
	return faces.length === 1 ? faces[0] : -1;
}

export function removeStep(feature: RemoveFeature): RemoveStep {
	const { kind, id, selection } = feature;
	return { kind, id, selection };
}

export function shellStep(feature: ShellFeature): ShellStep {
	const { kind, id, target, faces, direction, insideThickness, outsideThickness, tangentChain } = feature;
	return { kind, id, target, faces, direction, insideThickness, outsideThickness, tangentChain };
}

export function draftStep(feature: DraftFeature): DraftStep {
	const { kind, id, target, faces, neutralPlane, angle, tangentChain } = feature;
	return { kind, id, target, faces, neutralPlane, angle, tangentChain };
}

export function moveStep(feature: MoveFeature): MoveStep {
	const { kind, id, object, bodies: moveBodies, faces, pivot, translation, rotation, createCopy, sourceNames } = feature;
	return { kind, id, object, bodies: moveBodies, faces, pivot, translation, rotation, createCopy, ...(sourceNames ? { sourceNames } : {}) };
}

/** Align runs as a whole-body move by the matrix its frames resolved to on this rebuild. */
export function alignStep(feature: AlignFeature, matrix: Matrix4): MoveStep {
	return {
		kind: 'move', id: feature.id, object: 'bodies', bodies: feature.bodies, faces: [],
		pivot: [0, 0, 0], translation: [0, 0, 0], rotation: [0, 0, 0], createCopy: feature.createCopy,
		matrix: [...matrix.elements], ...(feature.sourceNames ? { sourceNames: true } : {}),
	};
}

export function movePointDelta(anchor: PointAnchor | undefined, resolve: (reference: PointReference) => Point3 | undefined): Point3 | undefined {
	if (!anchor) return [0, 0, 0];
	const point = resolve(anchor.reference);
	if (point) return [point[0] - anchor.position[0], point[1] - anchor.position[1], point[2] - anchor.position[2]];
}

export function addPointDelta(point: Point3, delta: Point3): [number, number, number] {
	return [point[0] + delta[0], point[1] + delta[1], point[2] + delta[2]];
}

export function moveReferenceTransform(
	feature: Pick<MoveFeature, 'moveType' | 'pivot' | 'translation' | 'pivotAnchor' | 'originAnchor' | 'targetAnchor'>,
	resolve: (reference: PointReference) => Point3 | undefined,
): { pivot: Point3; translation: [number, number, number] } | undefined {
	const byPoint = feature.moveType === 'point_to_point' || feature.moveType === 'point_to_position';
	const pivotDelta = movePointDelta(byPoint ? feature.originAnchor : feature.pivotAnchor, resolve);
	if (!pivotDelta) return;
	const targetDelta = movePointDelta(feature.moveType === 'point_to_point' ? feature.targetAnchor : undefined, resolve);
	if (!targetDelta) return;
	const [x, y, z] = byPoint ? pivotDelta : [0, 0, 0];
	const translation = addPointDelta(feature.translation, [targetDelta[0] - x, targetDelta[1] - y, targetDelta[2] - z]);
	return { pivot: addPointDelta(feature.pivot, pivotDelta), translation };
}

export function scaleStep(feature: ScaleFeature): ScaleStep {
	const { kind, id, bodies, point, scaleType, scaleFactor, xScale, yScale, zScale } = feature;
	return { kind, id, bodies, ...(point ? { point } : {}), scaleType, scaleFactor, xScale, yScale, zScale };
}

export function mirrorStep(feature: MirrorFeature, plane: MirrorStep['plane']): MirrorStep {
	const { kind, id, object, bodies, faces, features, operation, target, sourceNames } = feature;
	return { kind, id, object, bodies, faces, features, plane, operation, ...(target != null ? { target } : {}), ...(sourceNames ? { sourceNames } : {}) };
}

export function rectangularPatternStep(feature: RectangularPatternFeature): RectangularPatternStep {
	const {
		kind, id, object, bodies, faces, features, axis1, axis2,
		direction1, quantity1, spacing1,
		direction2, quantity2, spacing2,
		suppression, suppressedIndices, operation, target, sourceNames,
	} = feature;
	return {
		kind, id, object, bodies, faces, features,
		...(axis1 ? { axis1 } : {}),
		...(axis2 ? { axis2 } : {}),
		direction1, quantity1, spacing1,
		direction2, quantity2, spacing2,
		suppression, suppressedIndices, operation,
		...(target != null ? { target } : {}),
		...(sourceNames ? { sourceNames } : {}),
	};
}

export function circularPatternStep(feature: CircularPatternFeature): CircularPatternStep {
	const {
		kind, id, object, bodies, faces, features, axis,
		distribution, totalAngle, quantity,
		suppression, suppressedIndices, operation, target, sourceNames,
	} = feature;
	return {
		kind, id, object, bodies, faces, features, axis,
		distribution, totalAngle, quantity,
		suppression, suppressedIndices, operation,
		...(target != null ? { target } : {}),
		...(sourceNames ? { sourceNames } : {}),
	};
}

function collectWorldSketchCurves<Sketch extends Pick<SketchFeature, 'id'>>(
	sketches: readonly Sketch[],
	allowedSketch: (sketch: Sketch) => boolean,
	getState: (sketch: Sketch) => { state: SketchState; plane: SketchPlane; projection?: FaceProjection } | undefined,
): WorldCurveCandidate[] {
	const candidates: WorldCurveCandidate[] = [];
	for (const sketch of sketches) {
		if (!allowedSketch(sketch)) continue;
		const resolved = getState(sketch);
		if (!resolved || resolved.state.projectionError) continue;
		const { state, plane, projection } = resolved;
		for (const entry of sketchCurves(state.drawing, projection).values()) {
			const ends = sketchCurveWorldEndpoints(plane, entry.segments);
			if (!ends) continue;
			candidates.push({
				sketchId: sketch.id,
				curveId: entry.id,
				plane,
				segments: entry.segments,
				points3D: entry.points.map(point => sketchPoint(plane, point)),
				...ends,
			});
		}
	}
	return candidates;
}

/** A path as the kernel takes it. Sketch curves that are gone are left out, but without one of its splines a path has no steps. */
export function resolveSweepPath<Sketch extends Pick<SketchFeature, 'id'>>(
	sketches: readonly Sketch[],
	path: readonly SweepPathRef[], chainSelection: boolean,
	allowedSketch: Parameters<typeof collectWorldSketchCurves<Sketch>>[1],
	getState: Parameters<typeof collectWorldSketchCurves<Sketch>>[2],
	getSpline: (id: number) => SplineGeometry | undefined,
) {
	const seeds = path.flatMap(entry => entry.kind === 'sketch' ? [{ sketchId: entry.sketch, curveId: entry.curve }] : []);
	const edgePicks = path.flatMap((entry): EdgePick[] => entry.kind === 'edge' ? [{ body: entry.body, edge: entry.edge }] : []);
	const candidates = seeds.length ? collectWorldSketchCurves(sketches, allowedSketch, getState) : [];
	const curves = chainSelection ? expandSketchTangentChain(candidates, seeds) : seeds.flatMap(seed => {
		const match = candidates.find(candidate => candidate.sketchId === seed.sketchId && candidate.curveId === seed.curveId);
		return match ? [match] : [];
	});
	const splineRefs = pathSplines(path);
	const splines = splineRefs.flatMap(({ id }) => {
		const geometry = getSpline(id);
		return geometry ? [{ id, points3D: splinePoints(geometry), step: splineStep(geometry) }] : [];
	});
	const pathSteps: SweepPathStep[] = splines.length < splineRefs.length ? [] : [
		...curves.map(({ plane, segments }): SweepPathStep => ({ kind: 'sketch', support: null, plane, segments })),
		...splines.map(({ step }) => step),
		...edgePicks.map(({ body, edge }): SweepPathStep => ({ kind: 'edge', body, edge })),
	];
	/** The sketch curves and splines, to show as selected. */
	const polylines = [...curves, ...splines].map(({ points3D }) => points3D);
	return { curves, edgePicks, splines, polylines, pathSteps };
}

/** Points along a spline, for drawing it. */
export function splinePoints({ path }: SplineGeometry): Point3[] {
	return path.outline().map(({ point }) => point);
}

export function splineStep({ curve }: SplineGeometry): Extract<SweepPathStep, { kind: 'space' }> {
	return { kind: 'space', segments: curve.flatMap(segment => segment.type === 'cubic' ? [[segment.p0, segment.p1, segment.p2, segment.p3]] : []) };
}

export function resolveSplitBodyTool(
	tool: SplitBodyFeatureTool,
	resolveConstructionPlane: (id: number) => SketchPlane | undefined,
	resolveSketchCurve: (sketchId: number, curveId: string) => { plane: SketchPlane; segments: import('./sketchProtocol').Segment[] } | undefined,
): SplitBodyStepTool | undefined {
	if (tool.kind === 'body' || tool.kind === 'datum' || tool.kind === 'face' || tool.kind === 'frame') return tool;
	if (tool.kind === 'construction') {
		const plane = resolveConstructionPlane(tool.id) ?? tool.plane;
		return plane ? { kind: 'frame', plane, ...(tool.name ? { name: tool.name } : {}) } : undefined;
	}
	const resolved = resolveSketchCurve(tool.sketch, tool.curve);
	return resolved ? { kind: 'sketch', support: null, plane: resolved.plane, segments: resolved.segments } : undefined;
}

/** A Trim with its tool found, which `tool` is. */
export function trimStep({ id, target, extendTool, remove }: Pick<TrimFeature, 'id' | 'target' | 'extendTool' | 'remove'>, tool: TrimStep['tool']): TrimStep {
	return { kind: 'trim', id, target, tool, extendTool, remove };
}

/** A Boundary Fill as the kernel takes it, unless one of its planes is not known. */
export function boundaryFillStep({ kind, id, tools, cells, operation, target, removeTools }: BoundaryFillFeature,
	constructionPlane?: (id: number) => SketchPlane | undefined): BoundaryFillStep | undefined {
	const resolved: FillStepTool[] = [];
	for (const tool of tools) {
		if (tool.kind !== 'construction') {
			resolved.push(tool);
			continue;
		}
		const plane = constructionPlane?.(tool.id) ?? tool.plane;
		if (!plane) return;
		resolved.push({ kind: 'frame', plane, ...(tool.name ? { name: tool.name } : {}) });
	}
	return { kind, id, tools: resolved, cells, operation, target, removeTools };
}

/** A Flange as the kernel builds it: `withSheetRule` has filled in what the part's rule gives it. */
export function flangeStep(feature: FlangeFeature): FlangeStep {
	const { kind, id, edges, length, measure, angle, radius, position, flip, offsets, gap, corner, cornerRelief, bendRelief } = feature;
	if (radius === null || gap === null || !corner || !cornerRelief || !bendRelief) throw new Error('A Flange without its sheet metal rule.');
	return { kind, id, edges, length, measure, angle, radius, position, flip, offsets, gap, corner, cornerRelief, bendRelief };
}

/** A Hem as the kernel builds it: a Flange folded over the sheet. */
export function hemStep({ id, edges, type, length, angle, radius, position, flip, offsets, gap }: HemFeature): FlangeStep {
	if (radius === null || gap === null) throw new Error('A Hem without its sheet metal rule.');
	const none: Relief = { shape: 'none', size: 1 };
	return {
		kind: 'flange', id, edges, length, measure: 'wall', angle: type === 'rolled' ? angle : maxFlangeAngle, radius, position, flip, offsets, gap,
		corner: 'miter', cornerRelief: none, bendRelief: none, hem: type,
	};
}

/** A Tab & Slot as the kernel builds it: `withSheetRule` has filled in the clearance of the part's rule. */
export function tabSlotStep({ kind, id, joints, make, layout, ends, count, width, offsets, protrusion, clearance, tabCorners, slotRelief }: TabSlotFeature): TabSlotStep {
	if (clearance === null) throw new Error('A Tab & Slot without its sheet metal rule.');
	return { kind, id, joints, make, layout, ends, count, width, offsets, protrusion, clearance, tabCorners, slotRelief };
}

/** Cross Slots as the kernel builds them, with the clearance as `tabSlotStep` takes it. */
export function crossSlotStep({ kind, id, bodies, flip, clearance, slotRelief }: CrossSlotFeature): CrossSlotStep {
	if (clearance === null) throw new Error('Cross Slots without their sheet metal rule.');
	return { kind, id, bodies, flip, clearance, slotRelief };
}

/** An Unfold as the kernel builds it: `withSheetRule` has filled in the K factor of the part's rule. */
export function unfoldStep({ kind, id, face, bends, kFactor }: UnfoldFeature): UnfoldStep {
	if (kFactor === null) throw new Error('An Unfold without its sheet metal rule.');
	return { kind, id, face, bends, kFactor };
}

export function refoldStep({ kind, id, unfold }: RefoldFeature): RefoldStep {
	return { kind, id, unfold };
}

/** A Flat Pattern as the kernel builds it: `withSheetRule` has filled in the K factor of the part's rule. */
export function flatPatternStep({ kind, id, face, kFactor, offset }: FlatPatternFeature): FlatPatternStep {
	if (kFactor === null) throw new Error('A Flat Pattern without its sheet metal rule.');
	return { kind, id, face, kFactor, offset };
}

export function sketchFeatureIndex(project: Project, sketch: number | undefined): number {
	return sketch === undefined ? -1 : project.features.findIndex(feature =>
		(hasSketchInputs(feature) && featureSketchIds(feature).has(sketch))
		|| featurePointInputs(project, feature).some(input => 'id' in input && input.id === sketch
			&& (input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine')));
}

export function sketchProjectionSteps(project: Project, sketchId: number, steps: ModelStep[]): ModelStep[] {
	const firstUse = sketchFeatureIndex(project, sketchId);
	if (firstUse < 0) return steps;
	// The first consuming feature marks the sketch's position in the timeline.
	const earlier = new Set(project.features.slice(0, firstUse).map(feature => feature.id));
	return steps.filter(step => earlier.has(step.id));
}

export function roundCoord(value: number): number {
	const rounded = Math.round(value * 1000) / 1000;
	return Object.is(rounded, -0) || Math.abs(rounded) < 1e-9 ? 0 : rounded;
}
