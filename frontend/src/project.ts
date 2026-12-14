import { coilSections, coilTypes, gearHands, gearTypes, primitiveNames, validPipe, validShape, type PrimitiveShape } from './primitives';
import type { CellGridCellKey, CellGridSettings, CellGridShape, CircularAxis, CircularDistribution, CircularPatternObject, CircularPatternStep, DatumAxis, MirrorOperation, MirrorPlane, MirrorStep, PathOrientation, PathPatternObject, PathPatternStep, PathStartType, PatternAxis, PatternDirection, PatternObject, PipeStep, PrimitiveStep, RectangularPatternStep, ScaleStep, ScaleType, SketchPlane } from './modelProtocol';
import { cellGridSettingsError, cellGridShapes, defaultCellGridSettings, validCircularQuantity, validCircularTotalAngle, validPathPatternQuantity, validPathPatternSpacing, validPathStartDistance, validPathStartFraction, validPatternQuantity, validPatternSpacing } from './modelProtocol';
import { constructionDependents, constructionModes, pointReferenceInputs, readConstruction, readPointReference, type ConstructionItem, type PointAnchor, type PointReference } from './construction';
import { holeCenterReferences, isHoleCenter, readHoleSettings, type HolePlacement, type HoleSettings } from './holeParameters';
import { readThreadSettings, threadError, type ThreadSettings } from './threadParameters';
import type { StepImportStep, ThreadReference } from './modelProtocol';
import { readSections, type SectionItem } from './section';
import { profileCentroid2D } from './extrudeGizmo';
import { readBodyMaterial, type BodyMaterial } from './materials';
import { bodyOwner, defaultShellThickness, hasMoveMotion, maxShellThickness, resolvedScaleFactors, validScaleFactor, validScaleFactors, validShellThickness, validDraftAngle, validMoveVector, type DraftNeutralPlane, type DraftStep, type MoveObject, type MoveStep, type MoveType, type ShellStep, defaultBodyName, readBodyId, sameEdgePick, sameFacePick, sketchAxisLines, splitBodyOwner, validChamferParameters, validFilletParameters, validPullDistance, type ChamferCornerType, type ChamferParameters, type ChamferStep, type CombineStep, type ProfilePlane, type Point3, type EdgeKey, type EdgePick, type FaceKey, type FacePick, type FilletCornerType, type FilletParameters, type FilletStep, type FaceProjection, type ModelStep, type Operation, type PullStep, type RevolveAxis, type RevolveOperation, type SweepOrientation } from './modelProtocol';
import type { Coordinates, PointLink, Region, SketchState } from './sketchProtocol';
import { featureInputIds } from './featureParameters';
import { mergeParameters, readExpressions, readParameters, type Expressions, type ProjectParameter } from './parameters';
import { sameRemovePick, validExtrudeDistances, type ExtrusionExtents, type RemovePick, type RemoveStep } from './modelProtocol';
import type { ModelCameraState } from './camera';

export interface RegionRef {
	signature: string;
	area: number;
	boundary?: string;
	center?: Coordinates;
	index?: number;
}

export interface SketchFeature {
	id: number;
	name: string;
	support: (FaceKey & { z_up?: true }) | null;
	plane?: ProfilePlane;
	snapshot: unknown;
	links: PointLink[];
	constructionEdges: string[];
}

export type ProfileSourceRef =
	| { kind: 'sketch'; sketch: number; region: RegionRef | null }
	| { kind: 'face'; face: FaceKey };

export interface ExtrusionFeature extends ExtrusionExtents {
	kind: 'extrusion';
	id: number;
	name?: string;
	suppressed?: boolean;
	sketch: number | null;
	face?: FaceKey | null;
	sources?: ProfileSourceRef[];
	operation: Operation;
	target: number | null;
	reverse: boolean;
	region: RegionRef | null;
}

export type AxisRef = Extract<RevolveAxis, { kind: 'face' | 'edge' }> | { kind: 'line'; sketch: number; line: string };
export type ExtentType = 'partial' | 'full';
export type RevolveDirection = 'one' | 'two' | 'symmetric';

export interface RevolutionFeature {
	kind: 'revolution';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	axis: AxisRef;
	extent: ExtentType;
	direction: RevolveDirection;
	angle: number;
	angle2: number;
	operation: RevolveOperation;
	target: number | null;
}

export interface LoftFeature {
	kind: 'loft';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	operation: RevolveOperation;
	target: number | null;
}

export type SweepPathRef =
	| { kind: 'sketch'; sketch: number; curve: string }
	| ({ kind: 'edge' } & EdgePick);

export interface SweepFeature {
	kind: 'sweep';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	path: SweepPathRef[];
	chainSelection: boolean;
	orientation: SweepOrientation;
	twist: number;
	endScale: number;
	operation: Operation;
	target: number | null;
}

export type PrimitiveFeature = PrimitiveStep & { name?: string; suppressed?: boolean; pointReference?: PointReference };
export type PipeFeature = Omit<PipeStep, 'path'> & { path: SweepPathRef[]; name?: string; suppressed?: boolean };

export function revolutionAngles(extent: ExtentType, direction: RevolveDirection, angle: number, angle2: number) {
	if (extent === 'full') return { startAngle: 0, sweepAngle: 360 };
	if (!Number.isFinite(angle)) return;
	if (direction === 'one') {
		const sweepAngle = Math.abs(angle);
		if (sweepAngle < 1e-6 || sweepAngle > 360) return;
		return { startAngle: angle < 0 ? angle : 0, sweepAngle };
	}
	if (direction === 'two') {
		if (!Number.isFinite(angle2) || Math.abs(angle) > 360 || Math.abs(angle2) > 360) return;
		const p1 = angle;
		const p2 = -angle2;
		const sweepAngle = Math.abs(p1 - p2);
		if (sweepAngle < 1e-6) return;
		if (sweepAngle > 360) return { startAngle: 0, sweepAngle: 360 };
		return { startAngle: Math.min(p1, p2), sweepAngle };
	}
	if (angle <= 0) return;
	const sweepAngle = angle * 2;
	if (sweepAngle > 360) return { startAngle: 0, sweepAngle: 360 };
	if (sweepAngle < 1e-6) return;
	return { startAngle: -angle, sweepAngle };
}

export function sketchAxis(state: SketchState | undefined, line: string, projection?: FaceProjection): [Coordinates, Coordinates] | undefined {
	if (state && !state.projectionError) return sketchAxisLines(state.drawing, projection).get(line);
}

export function profileSources(feature: ProfileFeature | CellGridFeature): ProfileSourceRef[] {
	if (feature.kind === 'revolution' || feature.kind === 'loft' || feature.kind === 'sweep' || feature.kind === 'cell_grid') return feature.sources;
	if (feature.sources?.length) return feature.sources;
	if (feature.sketch !== null) return [{ kind: 'sketch', sketch: feature.sketch, region: feature.region }];
	if (feature.face) return [{ kind: 'face', face: feature.face }];
	return [];
}

export interface UnionFeature {
	kind: 'union';
	id: number;
	name?: string;
	suppressed?: boolean;
	target: number;
	source: number;
}

export type FilletFeature = FilletStep & { name?: string; suppressed?: boolean };
export type ChamferFeature = ChamferStep & { name?: string; suppressed?: boolean };
export type DraftFeature = DraftStep & { name?: string; suppressed?: boolean };
export type ShellFeature = ShellStep & { name?: string; suppressed?: boolean };
export interface HoleFeature {
	kind: 'hole';
	id: number;
	name?: string;
	suppressed?: boolean;
	target: number;
	face: FaceKey;
	position: HolePlacement;
	settings: HoleSettings;
}
export interface ThreadFeature {
	kind: 'thread';
	id: number;
	name?: string;
	suppressed?: boolean;
	faces: ThreadReference[];
	settings: ThreadSettings;
}
export type PullFeature = PullStep & { name?: string; suppressed?: boolean };
export type MoveFeature = MoveStep & {
	moveType?: MoveType;
	originPoint?: Point3;
	targetPoint?: Point3;
	pivotAnchor?: PointAnchor;
	originAnchor?: PointAnchor;
	targetAnchor?: PointAnchor;
	name?: string;
	suppressed?: boolean;
};
export type ScaleFeature = ScaleStep & { name?: string; suppressed?: boolean; pointReference?: PointReference };
export type MirrorFeature = MirrorStep & { name?: string; suppressed?: boolean };
export type RectangularPatternFeature = RectangularPatternStep & { name?: string; suppressed?: boolean };
export type CircularPatternFeature = CircularPatternStep & { name?: string; suppressed?: boolean };
export type PathPatternFeature = Omit<PathPatternStep, 'path'> & { path: SweepPathRef[]; name?: string; suppressed?: boolean };

export type ProfileFeature = ExtrusionFeature | RevolutionFeature | LoftFeature | SweepFeature;
/** Cells laid over sketch profiles and cut out of bodies. */
export type CellGridFeature = CellGridSettings & {
	kind: 'cell_grid';
	id: number;
	name?: string;
	suppressed?: boolean;
	sources: ProfileSourceRef[];
	/** Bodies to cut; every body under the grid when empty. */
	targets: number[];
	/** Where the lattice is anchored: a picked point (and the reference that keeps it in step
	 * with the model); the profiles' centroid when absent. */
	anchorPoint?: Point3;
	anchorReference?: PointReference;
	/** Sketch cells: the closed profile of a sketch that every cell repeats. */
	cellSource?: CellGridCellSource;
};
/** The sketch profile a Cell Grid repeats as its cell. */
export type CellGridCellSource = { kind: 'sketch'; sketch: number; region: RegionRef | null };
export type CombineFeature = CombineStep & { name?: string; suppressed?: boolean };
export type SplitBodyFeatureTool =
	| { kind: 'datum'; axis: DatumAxis }
	| { kind: 'construction'; id: number; plane?: SketchPlane; name?: string }
	| { kind: 'frame'; plane: SketchPlane; name?: string }
	| ({ kind: 'face' } & FacePick)
	| { kind: 'sketch'; sketch: number; curve: string };
export interface SplitBodyFeature {
	kind: 'split_body';
	id: number;
	name?: string;
	bodies: number[];
	tool: SplitBodyFeatureTool;
	extendTool: boolean;
	suppressed?: boolean;
}
export type RemoveFeature = RemoveStep & { name?: string; suppressed?: boolean };
export type StepImportFeature = StepImportStep & { name?: string; suppressed?: boolean };
export type Feature = (ProfileFeature | PrimitiveFeature | PipeFeature | UnionFeature | CombineFeature | SplitBodyFeature | FilletFeature | ChamferFeature | PullFeature | ShellFeature | HoleFeature | ThreadFeature | DraftFeature | MoveFeature | ScaleFeature | MirrorFeature | RectangularPatternFeature | CircularPatternFeature | PathPatternFeature | RemoveFeature | StepImportFeature | CellGridFeature) & { expressions?: Expressions };

export function hasSketchInputs(feature: Feature): feature is ProfileFeature | PipeFeature | PathPatternFeature | SplitBodyFeature | HoleFeature | CellGridFeature {
	return feature.kind === 'extrusion' || feature.kind === 'revolution' || feature.kind === 'loft' || feature.kind === 'cell_grid'
		|| feature.kind === 'sweep' || feature.kind === 'pipe' || feature.kind === 'path_pattern'
		|| (feature.kind === 'split_body' && feature.tool.kind === 'sketch')
		|| (feature.kind === 'hole' && holeCenterReferences(feature.position).some(point => point.kind === 'sketchPoint'));
}

export function featureSketchIds(feature: ProfileFeature | PipeFeature | PathPatternFeature | SplitBodyFeature | HoleFeature | CellGridFeature): Set<number> {
	if (feature.kind === 'hole') return new Set(holeCenterReferences(feature.position).flatMap(point => point.kind === 'sketchPoint' ? [point.id] : []));
	if (feature.kind === 'split_body') {
		return new Set(feature.tool.kind === 'sketch' ? [feature.tool.sketch] : []);
	}
	const sources = feature.kind === 'pipe' || feature.kind === 'path_pattern' ? [] : profileSources(feature);
	const ids = new Set(sources.flatMap(source => source.kind === 'sketch' ? [source.sketch] : []));
	if (feature.kind === 'revolution' && feature.axis.kind === 'line') ids.add(feature.axis.sketch);
	if (feature.kind === 'cell_grid' && feature.cellSource) ids.add(feature.cellSource.sketch);
	if (feature.kind === 'sweep' || feature.kind === 'pipe' || feature.kind === 'path_pattern') {
		for (const item of feature.path) {
			if (item.kind === 'sketch') ids.add(item.sketch);
		}
	}
	return ids;
}

export interface Project {
	format: 'mircad';
	version: 5;
	parameters: ProjectParameter[];
	sketches: SketchFeature[];
	features: Feature[];
	construction: ConstructionItem[];
	sections?: SectionItem[];
	timelineOrder?: number[];
	bodyNames?: Record<number, string>;
	bodyMaterials?: Record<number, BodyMaterial>;
}

interface SavedVisibility {
	group: boolean;
	hidden: number[];
}

export interface ProjectScene {
	camera?: ModelCameraState;
	bodies: SavedVisibility;
	sketches: SavedVisibility;
	sections?: SavedVisibility;
	sketchVisibilityOverrides: number[];
	timelineMarkerAfterId?: number | null;
}

export interface ProjectFile extends Project {
	scene?: ProjectScene;
}

export const emptyProject = (): Project => ({ format: 'mircad', version: 5, parameters: [], sketches: [], features: [], construction: [], sections: [] });

export type ProjectItem = { kind: 'body' | 'sketch' | 'feature' | 'construction' | 'section'; id: number };

export interface DeletionPlan {
	sketches: Set<number>;
	features: Set<number>;
	bodies: Set<number>;
	construction: Set<number>;
	sections: Set<number>;
}

export function planDeletion(project: Project, item: ProjectItem, splitBodiesByFeature: ReadonlyMap<number, number[]>): DeletionPlan | undefined {
	const removedSketches = new Set<number>();
	const removedFeatures = new Set<number>();
	const removedBodies = new Set<number>();
	const removedConstruction = new Set<number>();
	const removedSections = new Set<number>();
	if (item.kind === 'section') {
		if (!(project.sections ?? []).some(entry => entry.id === item.id)) return;
		removedSections.add(item.id);
		return { sketches: removedSketches, features: removedFeatures, bodies: removedBodies, construction: removedConstruction, sections: removedSections };
	}
	if (item.kind === 'construction') {
		if (!project.construction.some(entry => entry.id === item.id)) return;
		removedConstruction.add(item.id);
	}
	if (item.kind === 'sketch') {
		if (!project.sketches.some(sketch => sketch.id === item.id)) return;
		removedSketches.add(item.id);
	}

	constructionDependents(project.construction, removedConstruction, removedSketches);
	// Construction references can change after their consuming features are created.
	let previousSize: number;
	do {
		previousSize = removedFeatures.size;
		for (const feature of project.features) {
			if (removedFeatures.has(feature.id)) continue;
			const usesSketches = hasSketchInputs(feature);
			const createsBody = feature.kind === 'step_import' || cellGridCreatesBody(feature)
				|| (((usesSketches && feature.kind !== 'path_pattern' && feature.kind !== 'split_body' && feature.kind !== 'hole' && feature.kind !== 'cell_grid') || feature.kind === 'primitive') && feature.operation === 'new')
				|| (feature.kind === 'move' && feature.object === 'bodies' && feature.createCopy)
				|| (feature.kind === 'mirror' && feature.operation === 'new')
				|| (feature.kind === 'rectangular_pattern' && feature.object === 'bodies' && feature.operation === 'new')
				|| (feature.kind === 'circular_pattern' && feature.object === 'bodies' && feature.operation === 'new')
				|| (feature.kind === 'path_pattern' && feature.object === 'bodies' && feature.operation === 'new');
			const splitBodies = splitBodiesByFeature.get(feature.id) ?? [];
			const selected = (item.kind === 'feature' && feature.id === item.id)
				|| (item.kind === 'body' && (createsBody && feature.id === item.id || splitBodies.includes(item.id)));
			const missing = (body: number) => removedFeatures.has(bodyOwner(body));
			const missingBody = feature.kind === 'fillet' || feature.kind === 'chamfer'
				? feature.edges.some(edge => missing(edge.body))
				: feature.kind === 'pull' || feature.kind === 'remove' || feature.kind === 'thread'
					? (feature.kind === 'remove' ? feature.selection : feature.faces).some(pick => missing(pick.body))
					: feature.kind === 'move'
						? (feature.object === 'bodies' ? feature.bodies.some(missing) : feature.faces.some(face => missing(face.body)))
							: feature.kind === 'scale'
								? feature.bodies.some(missing)
							: feature.kind === 'split_body'
								? feature.bodies.some(missing)
									|| (feature.tool.kind === 'face' && missing(feature.tool.body))
									|| (feature.tool.kind === 'construction' && removedConstruction.has(feature.tool.id))
							: feature.kind === 'mirror'
							? feature.bodies.some(missing)
								|| (feature.plane.kind === 'face' && missing(feature.plane.body))
								|| (feature.target != null && missing(feature.target))
							: feature.kind === 'rectangular_pattern'
								? (feature.object === 'bodies' ? feature.bodies.some(missing) : feature.faces.some(face => missing(face.body)))
									|| (feature.axis1?.kind === 'edge' && missing(feature.axis1.body))
									|| (feature.axis2?.kind === 'edge' && missing(feature.axis2.body))
									|| (feature.target != null && missing(feature.target))
								: feature.kind === 'circular_pattern'
									? (feature.object === 'bodies'
										? feature.bodies.some(missing)
										: feature.object === 'faces'
											? feature.faces.some(face => missing(face.body))
											: feature.features.some(id => removedFeatures.has(id)))
										|| ((feature.axis.kind === 'edge' || feature.axis.kind === 'face') && missing(feature.axis.body))
										|| (feature.target != null && missing(feature.target))
									: feature.kind === 'path_pattern'
										? (feature.object === 'bodies'
											? feature.bodies.some(missing)
											: feature.object === 'faces'
												? feature.faces.some(face => missing(face.body))
												: feature.features.some(id => removedFeatures.has(id)))
											|| feature.path.some(entry => entry.kind === 'edge' && missing(entry.body))
											|| (feature.target != null && missing(feature.target))
										: feature.kind === 'cell_grid'
											? feature.targets.some(missing)
											: (feature.kind !== 'step_import' && feature.target !== null && missing(feature.target))
							|| (feature.kind === 'draft' && feature.neutralPlane.kind === 'face' && missing(feature.neutralPlane.body))
							|| (feature.kind === 'union' && missing(feature.source))
							|| (feature.kind === 'combine' && feature.tools.some(missing))
							|| ((feature.kind === 'sweep' || feature.kind === 'pipe') && feature.path.some(entry => entry.kind === 'edge' && missing(entry.body)));
			const missingSketch = item.kind === 'sketch' && usesSketches && featureSketchIds(feature).has(item.id);
			const missingSupport = removedFeatures.size > 0
				&& featureSupports(project, feature).some(support => removedFeatures.has(support.feature));
			const missingPoint = featurePointInputs(project, feature).some(input =>
				(input.kind === 'construction' && removedConstruction.has(input.id))
				|| ((input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine') && removedSketches.has(input.id)));
			if (!selected && !missingBody && !missingSketch && !missingSupport && !missingPoint) continue;
			removedFeatures.add(feature.id);
			if (createsBody) removedBodies.add(feature.id);
			for (const id of splitBodies) removedBodies.add(id);
			for (const sketch of project.sketches) {
				if (sketch.support?.feature === feature.id) removedSketches.add(sketch.id);
			}
		}
		constructionDependents(project.construction, removedConstruction, removedSketches, removedFeatures);
	} while (removedFeatures.size > previousSize);
	if (item.kind === 'body' && !removedBodies.has(item.id)) return;
	if (item.kind === 'feature' && !removedFeatures.has(item.id)) return;
	for (const section of project.sections ?? []) {
		const ref = section.plane;
		if ((ref.kind === 'construction' && removedConstruction.has(ref.id))
			|| (ref.kind === 'sketch' && removedSketches.has(ref.id))
			|| (ref.kind === 'face' && removedFeatures.has(ref.face.feature))) {
			removedSections.add(section.id);
		}
	}
	return { sketches: removedSketches, features: removedFeatures, bodies: removedBodies, construction: removedConstruction, sections: removedSections };
}

/** Track the inputs available after each successfully scheduled operation. */
export class FeatureChain {
	readonly bodies = new Set<number>();
	readonly solids = new Set<number>();
	private readonly blockedBodies = new Map<number, number>();

	private inputBodies(feature: Feature): number[] {
		switch (feature.kind) {
			case 'step_import': return [];
			case 'fillet':
			case 'chamfer': return feature.edges.map(pick => pick.body);
			case 'pull':
			case 'thread': return feature.faces.map(pick => pick.body);
			case 'remove': return feature.selection.map(pick => pick.body);
			case 'move': return feature.object === 'bodies' ? feature.bodies : feature.faces.map(pick => pick.body);
			case 'scale': return feature.bodies;
			case 'split_body': return [
				...feature.bodies,
				...(feature.tool.kind === 'face' ? [feature.tool.body] : []),
			];
			case 'mirror': return [
				...feature.bodies,
				...(feature.plane.kind === 'face' ? [feature.plane.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'rectangular_pattern': return [
				...(feature.object === 'bodies' ? feature.bodies : feature.faces.map(pick => pick.body)),
				...(feature.axis1?.kind === 'edge' ? [feature.axis1.body] : []),
				...(feature.axis2?.kind === 'edge' ? [feature.axis2.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'circular_pattern': return [
				...(feature.object === 'bodies' ? feature.bodies : feature.object === 'faces' ? feature.faces.map(pick => pick.body) : []),
				...(feature.axis.kind === 'edge' || feature.axis.kind === 'face' ? [feature.axis.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'path_pattern': return [
				...(feature.object === 'bodies' ? feature.bodies : feature.object === 'faces' ? feature.faces.map(pick => pick.body) : []),
				...feature.path.flatMap(entry => entry.kind === 'edge' ? [entry.body] : []),
				...(feature.target != null ? [feature.target] : []),
			];
			case 'union': return [feature.target, feature.source];
			case 'combine': return [feature.target, ...feature.tools];
			case 'draft': return feature.neutralPlane.kind === 'face' ? [feature.target, feature.neutralPlane.body] : [feature.target];
			case 'revolution': return [...(feature.target === null ? [] : [feature.target]),
				...(feature.axis.kind === 'edge' ? [feature.axis.body] : [])];
			case 'pipe':
			case 'sweep': return [...(feature.target === null ? [] : [feature.target]),
				...feature.path.flatMap(path => path.kind === 'edge' ? [path.body] : [])];
			case 'cell_grid': return feature.targets;
			default: return feature.target === null ? [] : [feature.target];
		}
	}

	block(feature: Feature): void {
		let outputs: number[];
		switch (feature.kind) {
			case 'step_import': outputs = []; break;
			case 'move': outputs = feature.createCopy ? [] : this.inputBodies(feature); break;
			case 'scale': outputs = this.inputBodies(feature); break;
			case 'split_body': outputs = feature.bodies; break;
			case 'mirror': outputs = feature.operation === 'new' ? [] : (feature.target != null ? [feature.target] : feature.bodies); break;
			case 'rectangular_pattern': outputs = feature.object === 'bodies' && feature.operation === 'new' ? [] : (feature.object === 'bodies' ? (feature.target != null ? [feature.target] : feature.bodies) : feature.faces.map(pick => pick.body)); break;
			case 'circular_pattern':
			case 'path_pattern': outputs = feature.object === 'bodies' && feature.operation === 'new' ? [] : (feature.object === 'bodies' ? (feature.target != null ? [feature.target] : feature.bodies) : feature.object === 'faces' ? feature.faces.map(pick => pick.body) : []); break;
			case 'fillet':
			case 'chamfer':
			case 'pull':
			case 'thread':
			case 'remove': outputs = this.inputBodies(feature); break;
			case 'combine': outputs = feature.keepTools ? [feature.target] : this.inputBodies(feature); break;
			case 'union':
			case 'cell_grid': outputs = this.inputBodies(feature); break;
			default: outputs = feature.target === null ? [] : [feature.target];
		}
		for (const body of outputs) {
			if (!this.blockedBodies.has(body)) this.blockedBodies.set(body, feature.id);
		}
	}

	missingInput(feature: Feature, supports?: (FaceKey | null | undefined)[] | FaceKey | null): string | undefined {
		if (feature.kind === 'step_import') return;
		for (const body of this.inputBodies(feature)) {
			const blocked = this.blockedBodies.get(body);
			if (blocked !== undefined) return `Operation #${blocked} on ${defaultBodyName(body)} is blocked.`;
		}
		const list = Array.isArray(supports) ? supports : supports ? [supports] : [];
		for (const support of list) {
			if (support && !this.solids.has(support.feature)) {
				return `Supporting operation #${support.feature} is unavailable.`;
			}
		}
		if (feature.kind === 'fillet' || feature.kind === 'chamfer') {
			const missing = feature.edges.find(({ body }) => !this.bodies.has(body));
			return missing && `Target ${defaultBodyName(missing.body)} is unavailable.`;
		}
		if (feature.kind === 'pull' || feature.kind === 'remove' || feature.kind === 'thread') {
			const missing = (feature.kind === 'remove' ? feature.selection : feature.faces).find(({ body }) => !this.bodies.has(body));
			return missing && `Target ${defaultBodyName(missing.body)} is unavailable.`;
		}
		if (feature.kind === 'move') {
			if (feature.object === 'bodies') {
				const missing = feature.bodies.find(id => !this.bodies.has(id));
				return missing !== undefined ? `Target ${defaultBodyName(missing)} is unavailable.` : undefined;
			}
			const missing = feature.faces.find(({ body }) => !this.bodies.has(body));
			return missing && `Target ${defaultBodyName(missing.body)} is unavailable.`;
		}
		if (feature.kind === 'scale') {
			const missing = feature.bodies.find(id => !this.bodies.has(id));
			return missing !== undefined ? `Target ${defaultBodyName(missing)} is unavailable.` : undefined;
		}
		if (feature.kind === 'split_body') {
			const missing = feature.bodies.find(id => !this.bodies.has(id));
			if (missing !== undefined) return `Target ${defaultBodyName(missing)} is unavailable.`;
			if (feature.tool.kind === 'face' && !this.bodies.has(feature.tool.body)) {
				return `The splitting tool's ${defaultBodyName(feature.tool.body)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'mirror') {
			const missing = feature.bodies.find(id => !this.bodies.has(id));
			if (missing !== undefined) return `Target ${defaultBodyName(missing)} is unavailable.`;
			if (feature.plane.kind === 'face' && !this.bodies.has(feature.plane.body)) {
				return `The mirror plane's ${defaultBodyName(feature.plane.body)} is unavailable.`;
			}
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'rectangular_pattern') {
			if (feature.object === 'bodies') {
				const missing = feature.bodies.find(id => !this.bodies.has(id));
				if (missing !== undefined) return `Target ${defaultBodyName(missing)} is unavailable.`;
			} else {
				const missing = feature.faces.find(({ body }) => !this.bodies.has(body));
				if (missing) return `Target ${defaultBodyName(missing.body)} is unavailable.`;
			}
			if (feature.axis1?.kind === 'edge' && !this.bodies.has(feature.axis1.body)) {
				return `Axis 1 ${defaultBodyName(feature.axis1.body)} is unavailable.`;
			}
			if (feature.axis2?.kind === 'edge' && !this.bodies.has(feature.axis2.body)) {
				return `Axis 2 ${defaultBodyName(feature.axis2.body)} is unavailable.`;
			}
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'circular_pattern') {
			if (feature.object === 'bodies') {
				const missing = feature.bodies.find(id => !this.bodies.has(id));
				if (missing !== undefined) return `Target ${defaultBodyName(missing)} is unavailable.`;
			} else if (feature.object === 'faces') {
				const missing = feature.faces.find(({ body }) => !this.bodies.has(body));
				if (missing) return `Target ${defaultBodyName(missing.body)} is unavailable.`;
			} else {
				const missing = feature.features.find(id => !this.solids.has(id));
				if (missing !== undefined) return `Feature #${missing} is unavailable.`;
			}
			if ((feature.axis.kind === 'edge' || feature.axis.kind === 'face') && !this.bodies.has(feature.axis.body)) {
				return `Axis ${defaultBodyName(feature.axis.body)} is unavailable.`;
			}
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'path_pattern') {
			if (feature.object === 'bodies') {
				const missing = feature.bodies.find(id => !this.bodies.has(id));
				if (missing !== undefined) return `Target ${defaultBodyName(missing)} is unavailable.`;
			} else if (feature.object === 'faces') {
				const missing = feature.faces.find(({ body }) => !this.bodies.has(body));
				if (missing) return `Target ${defaultBodyName(missing.body)} is unavailable.`;
			} else {
				const missing = feature.features.find(id => !this.solids.has(id));
				if (missing !== undefined) return `Feature #${missing} is unavailable.`;
			}
			const missingEdge = feature.path.find((entry): entry is Extract<SweepPathRef, { kind: 'edge' }> =>
				entry.kind === 'edge' && !this.bodies.has(entry.body));
			if (missingEdge) return `Path ${defaultBodyName(missingEdge.body)} is unavailable.`;
			if (feature.target != null && !this.bodies.has(feature.target)) {
				return `Target ${defaultBodyName(feature.target)} is unavailable.`;
			}
			return undefined;
		}
		if (feature.kind === 'cell_grid') {
			const missing = feature.targets.find(body => !this.bodies.has(body));
			return missing === undefined ? undefined : `Target ${defaultBodyName(missing)} is unavailable.`;
		}
		const target = feature.target;
		if (target !== null && !this.bodies.has(target)) return `Target ${defaultBodyName(target)} is unavailable.`;
		if (feature.kind === 'draft' && feature.neutralPlane.kind === 'face' && !this.bodies.has(feature.neutralPlane.body)) {
			return `The neutral plane's ${defaultBodyName(feature.neutralPlane.body)} is unavailable.`;
		}
		if (feature.kind === 'union' && !this.bodies.has(feature.source)) return `${defaultBodyName(feature.source)} is unavailable.`;
		if (feature.kind === 'combine') {
			const missing = feature.tools.find(id => !this.bodies.has(id));
			if (missing !== undefined) return `Tool ${defaultBodyName(missing)} is unavailable.`;
		}
		if (feature.kind === 'revolution' && feature.axis.kind === 'edge' && !this.bodies.has(feature.axis.body)) {
			return `Axis ${defaultBodyName(feature.axis.body)} is unavailable.`;
		}
		if (feature.kind === 'sweep' || feature.kind === 'pipe') {
			const missingEdge = feature.path.find((entry): entry is Extract<SweepPathRef, { kind: 'edge' }> =>
				entry.kind === 'edge' && !this.bodies.has(entry.body));
			if (missingEdge) return `Path ${defaultBodyName(missingEdge.body)} is unavailable.`;
		}
	}

	add(feature: Feature | ModelStep, splitBodies: readonly number[] = []): void {
		this.solids.add(feature.id);
		if (feature.kind === 'union') {
			this.bodies.delete(feature.source);
		} else if (feature.kind === 'combine') {
			if (!feature.keepTools) for (const id of feature.tools) this.bodies.delete(id);
		} else if (feature.kind === 'move') {
			if (feature.object === 'bodies' && feature.createCopy) this.bodies.add(feature.id);
		} else if (feature.kind === 'mirror') {
			if (feature.operation === 'new') this.bodies.add(feature.id);
		} else if (feature.kind === 'rectangular_pattern') {
			if (feature.object === 'bodies' && feature.operation === 'new') this.bodies.add(feature.id);
		} else if (feature.kind === 'circular_pattern' || feature.kind === 'path_pattern') {
			if (feature.object === 'bodies' && feature.operation === 'new') this.bodies.add(feature.id);
		} else if (feature.kind === 'remove') {
			for (const pick of feature.selection) if (pick.kind === 'body') this.bodies.delete(pick.body);
		} else if (feature.kind === 'cell_grid') {
			if (cellGridCreatesBody(feature)) this.bodies.add(feature.id);
		} else if (feature.kind === 'step_import' || ('operation' in feature && feature.operation === 'new')) {
			this.bodies.add(feature.id);
		}
		for (const id of splitBodies) this.bodies.add(id);
	}
}

function edgeSupports(edge: EdgeKey): FaceKey[] {
	return 'faces' in edge ? edge.faces : [{ feature: edge.feature, role: '' }];
}

export function featureSupports(project: Project, feature: Feature): FaceKey[] {
	const keys = featurePointInputs(project, feature).flatMap(input => {
		switch (input.kind) {
			case 'face':
			case 'faceAxis': return [input.face];
			case 'edgePoint': return [input.face, { feature: bodyOwner(input.body), role: '' }, ...edgeSupports(input.edge)];
			case 'facePoint':
			case 'faceAxisCenter':
			case 'faceCenter': return [input.face, { feature: bodyOwner(input.body), role: '' }];
			case 'edge': return [{ feature: bodyOwner(input.body), role: '' }, ...edgeSupports(input.edge)];
			case 'sketchPoint':
			case 'sketchLine':
			case 'sketch': {
				const support = project.sketches.find(sketch => sketch.id === input.id)?.support;
				return support ? [support] : [];
			}
			default: return [];
		}
	});
	return [...keys, ...geometrySupports(project, feature)];
}

function geometrySupports(project: Project, feature: Feature): FaceKey[] {
	if (feature.kind === 'union' || feature.kind === 'combine') return [];
	if (feature.kind === 'fillet' || feature.kind === 'chamfer') {
		return feature.edges.flatMap(({ edge }) => edgeSupports(edge));
	}
	if (feature.kind === 'shell') return feature.faces;
	if (feature.kind === 'thread') return feature.faces.flatMap(({ face, startEdge }) => [face, ...(startEdge ? edgeSupports(startEdge) : [])]);
	if (feature.kind === 'hole') return [feature.face,
		...(feature.position.kind === 'face' ? feature.position.references.flatMap(ref => edgeSupports(ref.edge)) : [])];
	if (feature.kind === 'draft') {
		return feature.neutralPlane.kind === 'face' ? [...feature.faces, feature.neutralPlane.face] : feature.faces;
	}
	if (feature.kind === 'pull') {
		return feature.faces.map(({ face }) => face);
	}
	if (feature.kind === 'remove') {
		return feature.selection.flatMap(pick => pick.kind === 'face' ? [pick.face] : []);
	}
	if (feature.kind === 'move') {
		return feature.object === 'faces' ? feature.faces.map(({ face }) => face) : [];
	}
	if (feature.kind === 'scale') return [];
	if (feature.kind === 'split_body') {
		const tool = feature.tool;
		if (tool.kind === 'face') return [tool.face];
		if (tool.kind === 'sketch') {
			const support = project.sketches.find(sketch => sketch.id === tool.sketch)?.support;
			return support ? [support] : [];
		}
		return [];
	}
	if (feature.kind === 'mirror') {
		return feature.plane.kind === 'face' ? [feature.plane.face] : [];
	}
	if (feature.kind === 'rectangular_pattern') {
		const keys: FaceKey[] = feature.object === 'faces' ? feature.faces.map(({ face }) => face) : [];
		for (const axis of [feature.axis1, feature.axis2]) {
			if (axis?.kind === 'edge') keys.push({ feature: bodyOwner(axis.body), role: '' }, ...edgeSupports(axis.edge));
		}
		return keys;
	}
	if (feature.kind === 'circular_pattern') {
		const keys: FaceKey[] = feature.object === 'faces'
			? feature.faces.map(({ face }) => face)
			: feature.object === 'features'
				? feature.features.map(id => ({ feature: id, role: '' }))
				: [];
		if (feature.axis.kind === 'edge') keys.push({ feature: bodyOwner(feature.axis.body), role: '' }, ...edgeSupports(feature.axis.edge));
		else if (feature.axis.kind === 'face') keys.push({ feature: bodyOwner(feature.axis.body), role: '' }, feature.axis.face);
		return keys;
	}
	if (feature.kind === 'path_pattern') {
		const keys: FaceKey[] = feature.object === 'faces'
			? feature.faces.map(({ face }) => face)
			: feature.object === 'features'
				? feature.features.map(id => ({ feature: id, role: '' }))
				: [];
		for (const item of feature.path) {
			if (item.kind === 'edge') {
				keys.push({ feature: bodyOwner(item.body), role: '' }, ...edgeSupports(item.edge));
			} else {
				const support = project.sketches.find(sketch => sketch.id === item.sketch)?.support;
				if (support) keys.push(support);
			}
		}
		return keys;
	}
	if (feature.kind === 'primitive') return feature.support ? [feature.support] : [];
	if (feature.kind === 'step_import') return [];
	const keys: FaceKey[] = [];
	for (const source of feature.kind === 'pipe' ? [] : profileSources(feature)) {
		if (source.kind === 'face') {
			keys.push(source.face);
		} else {
			const support = project.sketches.find(sketch => sketch.id === source.sketch)?.support;
			if (support) keys.push(support);
		}
	}
	if (feature.kind === 'revolution') {
		const axis = feature.axis;
		if (axis.kind === 'edge') {
			keys.push({ feature: bodyOwner(axis.body), role: '' }, ...edgeSupports(axis.edge));
		} else {
			const support = axis.kind === 'face' ? axis.face : project.sketches.find(sketch => sketch.id === axis.sketch)?.support;
			if (support) keys.push(support);
		}
	}
	if (feature.kind === 'sweep' || feature.kind === 'pipe') {
		for (const item of feature.path) {
			if (item.kind === 'edge') {
				keys.push({ feature: bodyOwner(item.body), role: '' }, ...edgeSupports(item.edge));
			} else {
				const support = project.sketches.find(sketch => sketch.id === item.sketch)?.support;
				if (support) keys.push(support);
			}
		}
	}
	return keys;
}

export function featurePointReferences(feature: Feature): PointReference[] {
	if (feature.kind === 'hole') return [...holeCenterReferences(feature.position)];
	if (feature.kind === 'move') {
		const anchors = feature.moveType === 'point_to_point' ? [feature.originAnchor, feature.targetAnchor]
			: feature.moveType === 'point_to_position' ? [feature.originAnchor] : [feature.pivotAnchor];
		return anchors.flatMap(anchor => anchor ? [anchor.reference] : []);
	}
	if (feature.kind === 'split_body' && feature.tool.kind === 'construction') {
		return [{ kind: 'construction', id: feature.tool.id }];
	}
	if (feature.kind === 'cell_grid') return feature.anchorReference ? [feature.anchorReference] : [];
	return (feature.kind === 'primitive' || feature.kind === 'scale') && feature.pointReference ? [feature.pointReference] : [];
}

export function featurePointInputs(project: Pick<Project, 'construction'>, feature: Feature) {
	return pointReferenceInputs(project.construction, featurePointReferences(feature));
}

/** Raised cells that stand on no body make a body of their own, under the feature's id. */
export function cellGridCreatesBody(feature: Feature | ModelStep): boolean {
	return feature.kind === 'cell_grid' && feature.mode === 'raised' && !feature.targets.length;
}

export function bodyIdsBefore(project: Project, end: number, splitBodiesByFeature: ReadonlyMap<number, number[]>): number[] {
	const chain = new FeatureChain();
	for (const feature of project.features.slice(0, end)) {
		if (feature.suppressed) continue;
		const supports = featureSupports(project, feature);
		if (!chain.missingInput(feature, supports)) chain.add(feature, splitBodiesByFeature.get(feature.id));
	}
	return [...chain.bodies];
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MirCAD document.');
	return value as Record<string, unknown>;
}

function id(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) {
		throw new Error('Invalid feature identifier.');
	}
	return value;
}

function depth(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.001) throw new Error('Invalid extrusion depth.');
	return value;
}

function readTaperAngle(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= 89.9) {
		throw new Error('Invalid extrusion taper angle.');
	}
	return value;
}

function snapshot(value: unknown): unknown {
	const data = object(value);
	if (!Array.isArray(data.points) || !Array.isArray(data.constraints)) throw new Error('Invalid sketch snapshot.');
	return value;
}

function name(value: unknown): string {
	if (value === undefined) return 'Sketch 1';
	if (typeof value !== 'string') throw new Error('Invalid sketch name.');
	return value.trim().slice(0, 120) || 'Sketch 1';
}

function optionalName(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string') throw new Error('Invalid item name.');
	return value.trim().slice(0, 120) || undefined;
}

function point3(value: unknown, message: string): Point3 {
	if (!Array.isArray(value) || value.length !== 3 || !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
		throw new Error(message);
	}
	return [value[0], value[1], value[2]];
}

function readCellGridSettings(feature: Record<string, unknown>): CellGridSettings {
	// Projects saved before triangles, polygons, rounded corners, Free and Snap clipping,
	// suppressed cells and raised cells lack those fields: they read as the defaults.
	const { mode = 'cut', shape, clip, keepOutClip = 'same', direction, throughAll, snapInset = 0, suppressedCells = [], flip = false } = feature;
	const { pitchX = defaultCellGridSettings.pitchX, pitchY = defaultCellGridSettings.pitchY, stagger = 0, cellAngle = 0 } = feature;
	const numbers = ['cellSize', 'web', 'margin', 'angle', 'depth', 'sides', 'cornerRadius', 'seed', 'irregularity'] as const;
	const [cellSize, web, margin, angle, depth, sides = defaultCellGridSettings.sides, cornerRadius = 0,
		seed = defaultCellGridSettings.seed, irregularity = defaultCellGridSettings.irregularity] = numbers.map(key => feature[key]);
	if ((mode !== 'cut' && mode !== 'raised')
		|| (clip !== 'whole' && clip !== 'free' && clip !== 'snap')
		|| (keepOutClip !== 'same' && keepOutClip !== 'whole' && keepOutClip !== 'free' && keepOutClip !== 'snap')
		|| typeof snapInset !== 'number'
		|| !Array.isArray(suppressedCells)
		|| !suppressedCells.every(key => Array.isArray(key) && key.length === 3 && key.every(Number.isSafeInteger))
		|| !cellGridShapes.includes(shape as CellGridShape)
		|| (direction !== 'along' && direction !== 'reverse' && direction !== 'symmetric')
		|| typeof throughAll !== 'boolean'
		|| typeof flip !== 'boolean'
		|| ![pitchX, pitchY, stagger, cellAngle].every(value => typeof value === 'number' && Number.isFinite(value))
		|| ![cellSize, web, margin, angle, depth, sides, cornerRadius, seed, irregularity].every(value => typeof value === 'number' && Number.isFinite(value))) {
		throw new Error('Invalid Cell Grid settings.');
	}
	const settings: CellGridSettings = { mode, shape: shape as CellGridShape, clip, keepOutClip, direction, throughAll,
		snapInset, suppressedCells: suppressedCells.map(key => [...key] as CellGridCellKey),
		sides: sides as number, cornerRadius: cornerRadius as number, seed: seed as number, irregularity: irregularity as number,
		cellSize: cellSize as number, web: web as number, margin: margin as number, angle: angle as number, depth: depth as number,
		pitchX: pitchX as number, pitchY: pitchY as number, stagger: stagger as number, cellAngle: cellAngle as number, flip };
	const error = cellGridSettingsError(settings);
	if (error) throw new Error(error);
	return settings;
}

function region(value: unknown): RegionRef | null {
	if (value === null) return null;
	const data = object(value);
	if (typeof data.signature !== 'string' || typeof data.area !== 'number' || !Number.isFinite(data.area)) {
		throw new Error('Invalid sketch profile reference.');
	}
	const { boundary, center, index } = data;
	if (boundary !== undefined && (typeof boundary !== 'string' || !boundary)) {
		throw new Error('Invalid sketch profile boundary.');
	}
	if (center !== undefined && (!Array.isArray(center) || center.length !== 2
		|| !center.every(value => typeof value === 'number' && Number.isFinite(value)))) {
		throw new Error('Invalid sketch profile center.');
	}
	if (index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)) {
		throw new Error('Invalid sketch profile index.');
	}
	return {
		signature: data.signature, area: data.area,
		...(boundary === undefined ? {} : { boundary }),
		...(center === undefined ? {} : { center: [center[0], center[1]] }),
		...(index === undefined ? {} : { index }),
	};
}

function readDistinctFaces(values: unknown[], readFace: (value: unknown) => FaceKey): FaceKey[] {
	const faces: FaceKey[] = [];
	for (const value of values) {
		const face = readFace(value);
		if (faces.some(other => other.feature === face.feature && other.role === face.role)) {
			throw new Error('A face can only be selected once.');
		}
		faces.push(face);
	}
	return faces;
}

function readPlane(value: unknown): ProfilePlane {
	const data = object(value);
	const { axis, offset } = data;
	if (axis !== undefined) {
		if ((axis !== 'XY' && axis !== 'XZ' && axis !== 'YZ') || typeof offset !== 'number' || !Number.isFinite(offset)) {
			throw new Error('Invalid sketch plane.');
		}
		if (axis === 'XZ' && data.z_up === true) return { axis, offset, z_up: true };
		return { axis, offset };
	}
	const vector = (coordinates: unknown): Point3 => {
		if (!Array.isArray(coordinates) || coordinates.length !== 3
			|| !coordinates.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
			throw new Error('Invalid sketch plane.');
		}
		return [coordinates[0], coordinates[1], coordinates[2]];
	};
	const origin = vector(data.origin), x_dir = vector(data.x_dir), y_dir = vector(data.y_dir);
	const dot = x_dir.reduce((sum, value, index) => sum + value * y_dir[index], 0);
	if (Math.abs(Math.hypot(...x_dir) - 1) > 1e-8 || Math.abs(Math.hypot(...y_dir) - 1) > 1e-8 || Math.abs(dot) > 1e-8) {
		throw new Error('Invalid sketch plane axes.');
	}
	return { origin, x_dir, y_dir };
}

function readLinks(value: unknown): PointLink[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error('Invalid projected edge links.');
	const used = new Set<string>();
	return value.map(entry => {
		const link = object(entry);
		const edge = object(link.edge);
		if (typeof link.point !== 'string' || used.has(link.point) || typeof edge.role !== 'string'
			|| typeof link.along !== 'number' || !Number.isFinite(link.along) || link.along < 0
			|| typeof link.offset !== 'number' || !Number.isFinite(link.offset) || typeof link.wasFixed !== 'boolean') {
			throw new Error('Invalid projected edge link.');
		}
		used.add(link.point);
		return { point: link.point, edge: { feature: id(edge.feature), role: edge.role },
			along: link.along, offset: link.offset, wasFixed: link.wasFixed };
	});
}

function readSceneCamera(value: unknown): ModelCameraState {
	const data = object(value);
	const number = (entry: unknown): number => {
		if (typeof entry !== 'number' || !Number.isFinite(entry)) throw new Error('Invalid saved camera.');
		return entry;
	};
	const vector = (entry: unknown, length: number): number[] => {
		if (!Array.isArray(entry) || entry.length !== length) throw new Error('Invalid saved camera.');
		return entry.map(number);
	};
	const [px, py, pz] = vector(data.position, 3);
	const [tx, ty, tz] = vector(data.target, 3);
	const [cx, cy] = vector(data.center, 2);
	const zoom = number(data.zoom), near = number(data.near), far = number(data.far);
	if (zoom <= 0 || near < 0 || far <= near || Math.hypot(px - tx, py - ty, pz - tz) === 0) {
		throw new Error('Invalid saved camera.');
	}
	const state = {
		position: [px, py, pz] as Point3,
		target: [tx, ty, tz] as Point3,
		center: [cx, cy] as Coordinates,
		zoom, near, far, framingPlaneZ: number(data.framingPlaneZ),
	};
	if (data.projection === 'perspective' && near > 0) return { ...state, projection: 'perspective' };
	if (data.projection === 'orthographic') {
		const halfHeight = number(data.halfHeight);
		if (halfHeight > 0) return { ...state, projection: 'orthographic', halfHeight };
	}
	throw new Error('Invalid saved camera.');
}

function readProjectScene(value: unknown): ProjectScene | undefined {
	if (value === undefined) return undefined;
	const data = object(value);
	const ids = (entry: unknown, readId: (value: unknown) => number): number[] => {
		if (!Array.isArray(entry)) throw new Error('Invalid saved visibility.');
		return [...new Set(entry.map(readId))];
	};
	const layer = (entry: unknown, readId: (value: unknown) => number): SavedVisibility => {
		const { group, hidden } = object(entry);
		if (typeof group !== 'boolean') throw new Error('Invalid saved visibility.');
		return { group, hidden: ids(hidden, readId) };
	};
	const marker = data.timelineMarkerAfterId;
	return {
		camera: data.camera === undefined ? undefined : readSceneCamera(data.camera),
		bodies: layer(data.bodies, readBodyId),
		sketches: layer(data.sketches, id),
		...(data.sections === undefined ? {} : { sections: layer(data.sections, id) }),
		sketchVisibilityOverrides: ids(data.sketchVisibilityOverrides, id),
		timelineMarkerAfterId: marker === null || marker === undefined ? marker : id(marker),
	};
}

function migrateParameters(project: ProjectFile, existing: ProjectParameter[]): ProjectFile {
	const local = project.sketches.map(sketch => {
		const { parameters, ...snapshotWithoutParameters } = object(sketch.snapshot);
		sketch.snapshot = snapshotWithoutParameters;
		return readParameters(parameters);
	});
	project.parameters = mergeParameters(existing, project.parameters, ...local);
	return project;
}

export function readProject(text: string, existingParameters: ProjectParameter[] = []): ProjectFile {
	return readProjectData(JSON.parse(text), existingParameters);
}

export function readProjectData(value: unknown, existingParameters: ProjectParameter[]): ProjectFile {
	const data = object(value);
	if (data.format !== 'mircad') throw new Error('This is not a MirCAD file.');
	if (data.version === 1) {
		const legacy = data.extrusion === null ? null : object(data.extrusion);
		return migrateParameters({
			...emptyProject(),
			sketches: [{ id: 1, name: name(data.sketchName), support: null, snapshot: snapshot(data.sketch), links: [], constructionEdges: [] }],
			features: legacy ? [{ kind: 'extrusion', id: 2, sketch: 1, operation: 'new', target: null, depth: depth(legacy.depth), reverse: false,
				region: region(legacy.region) }] : [],
		}, existingParameters);
	}
	const legacy = data.version === 2;
	const entries = legacy ? data.extrusions : data.features;
	if ((!legacy && data.version !== 3 && data.version !== 4 && data.version !== 5) || !Array.isArray(data.sketches) || !Array.isArray(entries)) {
		throw new Error('Unsupported MirCAD file version.');
	}
	const allIds = new Set<number>();
	function unique(value: unknown): number {
		const candidate = id(value);
		if (allIds.has(candidate)) throw new Error('Duplicate feature identifier.');
		allIds.add(candidate);
		return candidate;
	}
	const sketches: SketchFeature[] = data.sketches.map(value => {
		const sketch = object(value);
		const reference = sketch.support === null ? null : object(sketch.support);
		if (reference && typeof reference.role !== 'string') throw new Error('Invalid supporting face.');
		const plane = sketch.plane === undefined ? undefined : readPlane(sketch.plane);
		if (reference && plane) throw new Error('A face sketch cannot also use a separate plane.');
		const construction = sketch.constructionEdges ?? [];
		if (!Array.isArray(construction) || construction.some(key => typeof key !== 'string')) {
			throw new Error('Invalid projected edge type.');
		}
		return {
			constructionEdges: [...new Set(construction)] as string[],
			id: unique(sketch.id), name: name(sketch.name), snapshot: snapshot(sketch.snapshot), links: readLinks(sketch.links),
			support: reference ? {
				feature: id(reference.feature), role: reference.role as string,
				...(reference.z_up === true ? { z_up: true as const } : {}),
			} : null, plane,
		};
	});
	const construction = readConstruction(data.construction, unique);
	const sections = readSections(data.sections, unique, construction);
	const extruded = new Set<number>();
	const priorFeatures = new Set<number>();
	const priorBodies = new Set<number>();
	const priorSplitFeatures = new Set<number>();
	let legacyBody: number | null = null;
	function body(value: unknown): number {
		const candidate = readBodyId(value);
		const split = splitBodyOwner(candidate);
		if (split === undefined ? !priorBodies.has(candidate) : !priorSplitFeatures.has(split)) {
			throw new Error('An operation refers to an unknown body.');
		}
		return candidate;
	}

	function readSolidOperation(value: unknown): Operation {
		if (value !== 'new' && value !== 'join' && value !== 'cut' && value !== 'intersect') {
			throw new Error('Invalid solid operation.');
		}
		return value;
	}

	function readSolidTarget(operation: Operation, value: unknown): number | null {
		if (operation !== 'new') return body(value);
		if (value !== null) throw new Error('A new solid cannot target an existing body.');
		return null;
	}

	const features = entries.map((value, i): Feature => {
		const feature = object(value);
		const featureId = unique(feature.id);
		const kind = legacy ? 'extrusion' : feature.kind;
		const customName = legacy ? undefined : optionalName(feature.name);
		if (!legacy && feature.suppressed !== undefined && typeof feature.suppressed !== 'boolean') {
			throw new Error('Invalid operation suppression state.');
		}
		const suppressed = !legacy && feature.suppressed === true ? true : undefined;
		if (kind === 'step_import') {
			const record = feature.record;
			if (!(record instanceof Uint8Array || (typeof record === 'string' && record.trim()))) {
				throw new Error('Missing or invalid imported STEP solid.');
			}
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return { kind, id: featureId, record, name: customName, suppressed };
		}
		if (kind === 'union') {
			const target = body(feature.target), source = body(feature.source);
			if (target === source) throw new Error('Union requires two different bodies.');
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), target, source, suppressed };
		}
		if (kind === 'combine') {
			const target = body(feature.target);
			if (!Array.isArray(feature.tools) || !feature.tools.length) throw new Error('Combine requires at least one tool body.');
			const tools = feature.tools.map(body);
			if (tools.includes(target) || new Set(tools).size !== tools.length) throw new Error('Combine requires distinct target and tool bodies.');
			const operation = feature.operation === 'intersection' ? 'intersect' : feature.operation;
			if (operation !== 'join' && operation !== 'cut' && operation !== 'intersect') throw new Error('Invalid Combine operation.');
			const offset = feature.offset ?? 0;
			if (typeof offset !== 'number' || !Number.isFinite(offset)) throw new Error('Invalid Combine offset.');
			const keepTools = feature.keepTools ?? false;
			if (typeof keepTools !== 'boolean') throw new Error('Invalid Keep Tools setting.');
			priorFeatures.add(featureId);
			priorSplitFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}), target, tools, operation,
				offset, keepTools, suppressed,
			};
		}
		if (kind === 'split_body') {
			if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to split.');
			const splitBodies = feature.bodies.map(body);
			if (new Set(splitBodies).size !== splitBodies.length) throw new Error('Duplicate split body.');
			const reference = object(feature.tool);
			let tool: SplitBodyFeatureTool;
			if (reference.kind === 'datum' && (reference.axis === 'XY' || reference.axis === 'XZ' || reference.axis === 'YZ')) {
				tool = { kind: 'datum', axis: reference.axis };
			} else if (reference.kind === 'construction') {
				const constructionId = id(reference.id);
				if (!construction.some(item => item.id === constructionId)) throw new Error('Split Body refers to an unknown construction plane.');
				let plane: SketchPlane | undefined;
				if (reference.plane !== undefined) {
					const parsed = readPlane(reference.plane);
					if ('axis' in parsed) throw new Error('Invalid Split Body plane.');
					plane = parsed;
				}
				tool = { kind: 'construction', id: constructionId, ...(plane ? { plane } : {}), ...(optionalName(reference.name) ? { name: optionalName(reference.name) } : {}) };
			} else if (reference.kind === 'frame') {
				const frame = readPlane(reference.plane);
				if ('axis' in frame) throw new Error('Invalid Split Body plane.');
				tool = { kind: 'frame', plane: frame, ...(optionalName(reference.name) ? { name: optionalName(reference.name) } : {}) };
			} else if (reference.kind === 'face') {
				const faceObj = object(reference.face);
				if (typeof faceObj.role !== 'string') throw new Error('Invalid Split Body face.');
				tool = { kind: 'face', body: body(reference.body), face: { feature: id(faceObj.feature), role: faceObj.role } };
			} else if (reference.kind === 'sketch') {
				const sketchId = id(reference.sketch);
				if (!sketches.some(entry => entry.id === sketchId)) throw new Error('Split Body refers to an unknown sketch.');
				if (typeof reference.curve !== 'string' || !reference.curve) throw new Error('Invalid Split Body sketch curve.');
				tool = { kind: 'sketch', sketch: sketchId, curve: reference.curve };
			} else {
				throw new Error('Invalid Split Body tool.');
			}
			const extendTool = feature.extendTool ?? true;
			if (typeof extendTool !== 'boolean') throw new Error('Invalid Extend Splitting Tool setting.');
			priorFeatures.add(featureId);
			priorSplitFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				bodies: splitBodies, tool, extendTool, suppressed,
			};
		}
		function readFace(value: unknown): FaceKey {
			const face = object(value);
			const feature = id(face.feature);
			if (typeof face.role !== 'string' || !priorFeatures.has(feature)) throw new Error('Invalid face dependency.');
			return { feature, role: face.role };
		}
		function readEdge(value: unknown): EdgeKey {
			const ref = object(value);
			if (Array.isArray(ref.faces) && ref.faces.length === 2) {
				const a = readFace(ref.faces[0]), b = readFace(ref.faces[1]);
				if (a.feature < b.feature || (a.feature === b.feature && a.role < b.role)) return { faces: [a, b] };
			}
			const { index, signature } = ref;
			if (typeof signature === 'string' && /^[0-9a-f]{16}$/.test(signature)
				&& typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index <= 0xffffffff) {
				const feature = id(ref.feature);
				if (priorFeatures.has(feature)) return { feature, signature, index };
			}
			throw new Error(`Invalid ${kind} edge.`);
		}
		function readFeaturePoint(value: unknown): PointReference | undefined {
			if (value === undefined) return;
			const reference = readPointReference(value);
			for (const input of pointReferenceInputs([], [reference])) {
				if (input.kind === 'construction' && !construction.some(entry => entry.id === input.id)) {
					throw new Error('Invalid construction point dependency.');
				}
				if (input.kind === 'face' || input.kind === 'faceAxis' || input.kind === 'edgePoint'
					|| input.kind === 'facePoint' || input.kind === 'faceCenter' || input.kind === 'faceAxisCenter') readFace(input.face);
				if (input.kind === 'edge' || input.kind === 'edgePoint') readEdge(input.edge);
				if ('body' in input) body(input.body);
				if (input.kind === 'sketch' || input.kind === 'sketchPoint' || input.kind === 'sketchLine') {
					const sketch = sketches.find(entry => entry.id === input.id);
					if (!sketch || (sketch.support && !priorFeatures.has(sketch.support.feature))) throw new Error('Invalid point sketch dependency.');
				}
			}
			if (reference.kind === 'construction' && !construction.some(entry => entry.id === reference.id && constructionModes[entry.mode].kind === 'point')) {
				throw new Error('Invalid construction point dependency.');
			}
			return reference;
		}
		if (kind === 'thread') {
			const rawSettings = object(feature.settings);
			const settings = readThreadSettings(rawSettings);
			const rawFaces = feature.faces === undefined ? [{
				body: feature.target, face: feature.face, startEdge: feature.startEdge,
				internal: rawSettings.internal, reverse: rawSettings.reverse,
			}] : feature.faces;
			if (!Array.isArray(rawFaces)) throw new Error('Invalid Thread face selection.');
			const faces: ThreadReference[] = rawFaces.map(value => {
				const pick = object(value);
				const { internal, reverse } = pick;
				if (typeof internal !== 'boolean' || typeof reverse !== 'boolean') throw new Error('Invalid Thread face settings.');
				return { body: body(pick.body), face: readFace(pick.face), internal, reverse,
					startEdge: pick.startEdge === undefined ? undefined : readEdge(pick.startEdge) };
			});
			const keys = new Set(faces.map(pick => JSON.stringify([pick.body, pick.face.feature, pick.face.role])));
			if (keys.size !== faces.length) throw new Error('A thread face can only be selected once.');
			const error = threadError(settings, faces);
			if (error) throw new Error(error);
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), faces, settings, suppressed };
		}
		if (kind === 'hole') {
			const target = body(feature.target);
			const face = readFace(feature.face);
			const placement = object(feature.position);
			const pair = (value: unknown): [number, number] => {
				if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite)) throw new Error('Invalid Hole placement.');
				return [value[0], value[1]];
			};
			let position: HolePlacement;
			const readCenter = (value: unknown) => {
				const ref = readFeaturePoint(value);
				if (!ref || ref.kind === 'construction' || ref.kind === 'position' || !isHoleCenter(ref)) throw new Error('Invalid Hole center.');
				return ref;
			};
			if (placement.kind === 'face' && Array.isArray(placement.references) && placement.references.length <= 2) {
				position = { kind: 'face', center: pair(placement.center), references: placement.references.map(value => {
					const ref = object(value);
					const { distance } = ref;
					const normal = pair(ref.normal);
					if (typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0 || Math.abs(Math.hypot(...normal) - 1) > 1e-5) {
						throw new Error('Invalid Hole reference distance or direction.');
					}
					return { edge: readEdge(ref.edge), normal, distance };
				}), ...(placement.point === undefined ? {} : { point: readCenter(placement.point) }) };
			} else if ((placement.kind === 'points' || placement.kind === 'sketch') && Array.isArray(placement.points) && placement.points.length) {
				position = { kind: 'points', points: placement.points.map(readCenter) };
			} else throw new Error('Invalid Hole placement.');
			const settings = readHoleSettings(object(feature.settings));
			priorFeatures.add(featureId);
			return { kind, id: featureId, target, face, position, settings, suppressed, ...(customName ? { name: customName } : {}) };
		}
		if (kind === 'primitive') {
			const shape = object(feature.shape);
			const type = shape.type;
			if (typeof type !== 'string' || type === 'pipe' || !Object.hasOwn(primitiveNames, type)
				|| (type === 'coil' && (typeof shape.coilType !== 'string' || !Object.hasOwn(coilTypes, shape.coilType)
					|| typeof shape.section !== 'string' || !Object.hasOwn(coilSections, shape.section)
					|| typeof shape.clockwise !== 'boolean' || typeof shape.reverseDirection !== 'boolean'))
				|| (type === 'gear' && (typeof shape.gearType !== 'string' || !Object.hasOwn(gearTypes, shape.gearType)))) {
				throw new Error('Invalid primitive shape.');
			}
			if (type === 'gear') {
				// Gears saved before helical gears were straight and right-handed.
				shape.helix ??= 0;
				shape.hand ??= 'right';
				shape.mateTeeth ??= 30;
				shape.shaftAngle ??= 90;
				shape.starts ??= 1;
				shape.wormDiameter ??= 10;
				shape.boreType ??= 'round';
				shape.keyWidth ??= 2;
				shape.keyDepth ??= 1;
				shape.flatDepth ??= 0.5;
				shape.chamfer ??= 0;
				shape.pitchType ??= 'module';
				shape.diametralPitch ??= 24;
				if (typeof shape.hand !== 'string' || !Object.hasOwn(gearHands, shape.hand)) throw new Error('Invalid gear hand.');
				if (shape.mate !== undefined) {
					const mate = object(shape.mate);
					if (typeof mate.gear !== 'number' || !priorFeatures.has(mate.gear)
						|| typeof mate.position !== 'number' || !Number.isFinite(mate.position)) {
						throw new Error('A gear meshes with a gear that is missing or comes later.');
					}
					shape.mate = { gear: mate.gear, position: mate.position };
				}
			}
			const spec = shape as PrimitiveShape;
			if (!validShape(spec)) throw new Error('Invalid primitive dimensions.');
			const operation = readSolidOperation(feature.operation);
			const target = readSolidTarget(operation, feature.target);
			const support = feature.support === null ? null : readFace(feature.support);
			const plane = feature.plane === undefined ? undefined : readPlane(feature.plane);
			const point = feature.point;
			if (Boolean(support) === Boolean(plane) || !Array.isArray(point) || point.length !== 3
				|| !point.every(coord => typeof coord === 'number' && Number.isFinite(coord))) {
				throw new Error('Invalid primitive placement.');
			}
			const coordinates = feature.planePoint;
			let planePoint: Point3 | undefined;
			if (coordinates !== undefined) {
				if (!Array.isArray(coordinates) || (coordinates.length !== 2 && coordinates.length !== 3)
					|| !coordinates.every(coord => typeof coord === 'number' && Number.isFinite(coord))) {
					throw new Error('Invalid point coordinates on the primitive plane.');
				}
				planePoint = [coordinates[0], coordinates[1], coordinates[2] ?? 0];
			}
			const pointOffset = feature.pointOffset;
			if (pointOffset !== undefined && (planePoint || typeof pointOffset !== 'number' || !Number.isFinite(pointOffset))) {
				throw new Error('Invalid primitive point offset.');
			}
			const pointReference = readFeaturePoint(feature.pointReference);
			if (pointReference && planePoint) throw new Error('Invalid primitive point reference.');
			priorFeatures.add(featureId);
			if (operation === 'new') priorBodies.add(featureId);
			return { kind, id: featureId, name: customName, suppressed, shape: spec, operation, target,
				support, plane, point: [point[0], point[1], point[2]], planePoint, pointOffset,
				...(pointReference ? { pointReference } : {}) };
		}
		if (kind === 'fillet' || kind === 'chamfer') {
			const refs = feature.edges ?? [{ body: feature.target, edge: feature.edge }];
			if (!Array.isArray(refs) || !refs.length) throw new Error(`Select at least one ${kind} edge.`);
			const edges: EdgePick[] = [];
			for (const value of refs) {
				const ref = object(value);
				const pick = { body: body(ref.body), edge: readEdge(ref.edge) };
				if (edges.some(other => sameEdgePick(other, pick))) throw new Error(`Duplicate ${kind} edge.`);
				edges.push(pick);
			}
			if (kind === 'fillet') {
				const spec = feature.parameters === undefined ? { type: 'constant', radius: feature.radius } : object(feature.parameters);
				const { type } = spec;
				let parameters: FilletParameters;
				if (type === 'constant' && typeof spec.radius === 'number') parameters = { type, radius: spec.radius };
				else if (type === 'chord' && typeof spec.length === 'number') parameters = { type, length: spec.length };
				else if (type === 'variable' && typeof spec.startRadius === 'number' && typeof spec.endRadius === 'number') {
					parameters = { type, startRadius: spec.startRadius, endRadius: spec.endRadius };
				} else if (type === 'asymmetric' && typeof spec.offset1 === 'number' && typeof spec.offset2 === 'number'
					&& (spec.flip === undefined || typeof spec.flip === 'boolean')) {
					parameters = { type, offset1: spec.offset1, offset2: spec.offset2, flip: spec.flip ?? false };
				} else throw new Error('Invalid fillet radius type.');
				if (!validFilletParameters(parameters, edges.length)) throw new Error('Invalid fillet dimensions.');
				const tangentChain = feature.tangentChain ?? false;
				if (typeof tangentChain !== 'boolean') throw new Error('Invalid fillet tangent chain setting.');
				const rawCorner = feature.cornerType ?? 'rolling_ball';
				if (rawCorner !== 'rolling_ball' && rawCorner !== 'setback') {
					throw new Error('Invalid fillet corner type.');
				}
				const cornerType: FilletCornerType = rawCorner;
				priorFeatures.add(featureId);
				return { kind, id: featureId, ...(customName ? { name: customName } : {}), edges, parameters, tangentChain, cornerType, suppressed };
			}
			const spec = object(feature.parameters);
			const { type } = spec;
			let parameters: ChamferParameters;
			if (type === 'equal_distance' && typeof spec.distance === 'number') {
				parameters = { type, distance: spec.distance };
			} else if (type === 'two_distances' && typeof spec.distance1 === 'number' && typeof spec.distance2 === 'number') {
				parameters = { type, distance1: spec.distance1, distance2: spec.distance2 };
			} else if (type === 'distance_angle' && typeof spec.distance === 'number' && typeof spec.angle === 'number'
				&& (spec.flip === undefined || typeof spec.flip === 'boolean')) {
				parameters = { type, distance: spec.distance, angle: spec.angle, flip: spec.flip ?? false };
			} else throw new Error('Invalid chamfer type.');
			if (!validChamferParameters(parameters)) throw new Error('Invalid chamfer dimensions.');
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid chamfer tangent chain setting.');
			const rawCorner = feature.cornerType ?? 'miter';
			if (rawCorner !== 'miter' && rawCorner !== 'chamfer' && rawCorner !== 'blend' && rawCorner !== 'smooth_blend') {
				throw new Error('Invalid chamfer corner type.');
			}
			const cornerType: ChamferCornerType = rawCorner;
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), edges, parameters, tangentChain, cornerType, suppressed };
		}
		if (kind === 'draft') {
			const target = body(feature.target);
			if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one draft face.');
			const faces = readDistinctFaces(feature.faces, readFace);
			const reference = object(feature.neutralPlane);
			let neutralPlane: DraftNeutralPlane;
			if (reference.kind === 'face') {
				neutralPlane = { kind: 'face', body: body(reference.body), face: readFace(reference.face) };
			} else if (reference.kind === 'datum' && (reference.axis === 'XY' || reference.axis === 'XZ' || reference.axis === 'YZ')) {
				neutralPlane = { kind: 'datum', axis: reference.axis };
			} else if (reference.kind === 'frame') {
				const plane = readPlane(reference.plane);
				if ('axis' in plane) throw new Error('Invalid neutral plane.');
				neutralPlane = { kind: 'frame', plane, name: optionalName(reference.name) };
			} else throw new Error('Invalid neutral plane.');
			const angle = feature.angle;
			if (typeof angle !== 'number' || !validDraftAngle(angle) || angle === 0) throw new Error('Invalid draft angle.');
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid draft tangent chain setting.');
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), target, faces, neutralPlane,
				angle, tangentChain, suppressed };
		}
		if (kind === 'shell') {
			const target = body(feature.target);
			const rawFaces = feature.faces ?? [];
			if (!Array.isArray(rawFaces)) throw new Error('Invalid shell faces.');
			const faces = readDistinctFaces(rawFaces, readFace);
			const direction = feature.direction ?? 'inside';
			if (direction !== 'inside' && direction !== 'outside' && direction !== 'both') {
				throw new Error('Invalid shell direction.');
			}
			const insideThickness = feature.insideThickness ?? defaultShellThickness;
			const outsideThickness = feature.outsideThickness ?? defaultShellThickness;
			if (typeof insideThickness !== 'number' || !validShellThickness(insideThickness)
				|| typeof outsideThickness !== 'number' || !validShellThickness(outsideThickness)
				|| (direction === 'both' && insideThickness + outsideThickness > maxShellThickness)) {
				throw new Error('Invalid shell thickness.');
			}
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid shell tangent chain setting.');
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), target, faces,
				direction, insideThickness, outsideThickness, tangentChain, suppressed };
		}
		if (kind === 'pull') {
			if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one pull face.');
			const faces: FacePick[] = [];
			for (const value of feature.faces) {
				const ref = object(value);
				const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
				if (faces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate pull face.');
				faces.push(pick);
			}
			if (typeof feature.distance !== 'number' || !validPullDistance(feature.distance)) {
				throw new Error('Invalid pull distance.');
			}
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), faces, distance: feature.distance, suppressed };
		}
		if (kind === 'remove') {
			if (!Array.isArray(feature.selection) || !feature.selection.length) throw new Error('Select faces or bodies to remove.');
			const selection: RemovePick[] = [];
			for (const value of feature.selection) {
				const ref = object(value);
				let pick: RemovePick;
				if (ref.kind === 'body') pick = { kind: 'body', body: body(ref.body) };
				else if (ref.kind === 'face') pick = { kind: 'face', body: body(ref.body), face: readFace(ref.face) };
				else throw new Error('Invalid Remove selection.');
				if (selection.some(other => sameRemovePick(other, pick)
					|| (other.body === pick.body && other.kind !== pick.kind))) {
					throw new Error('Overlapping Remove selection.');
				}
				selection.push(pick);
			}
			priorFeatures.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), selection, suppressed };
		}
		if (kind === 'move') {
			const moveObject = feature.object;
			if (moveObject !== 'bodies' && moveObject !== 'faces') throw new Error('Invalid move object.');
			const readPoint3 = (value: unknown, label: string): Point3 => {
				if (!Array.isArray(value) || value.length !== 3
					|| !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
					throw new Error(`Invalid move ${label}.`);
				}
				return [value[0], value[1], value[2]];
			};
			const pivot = readPoint3(feature.pivot, 'pivot');
			const translation = readPoint3(feature.translation, 'translation');
			const rotation = feature.rotation === undefined ? [0, 0, 0] as Point3 : readPoint3(feature.rotation, 'rotation');
			if (!validMoveVector(translation, 1e6) || !validMoveVector(rotation, 36_000)) {
				throw new Error('Invalid move transform.');
			}
			const createCopy = feature.createCopy ?? false;
			const hasLinkedMotion = feature.originAnchor !== undefined || feature.targetAnchor !== undefined;
			if (typeof createCopy !== 'boolean') throw new Error('Invalid create copy setting.');
			let moveBodies: number[] = [];
			let moveFaces: FacePick[] = [];
			if (moveObject === 'bodies') {
				if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to move.');
				moveBodies = feature.bodies.map(body);
				if (new Set(moveBodies).size !== moveBodies.length) throw new Error('Duplicate move body.');
				if (!createCopy && !hasLinkedMotion && !hasMoveMotion(translation, rotation)) throw new Error('Enter a non-zero move transform.');
			} else {
				if (createCopy) throw new Error('Copy is only supported when moving bodies.');
				if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one face to move.');
				for (const value of feature.faces) {
					const ref = object(value);
					const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
					if (moveFaces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate move face.');
					moveFaces.push(pick);
				}
				if (!hasLinkedMotion && !hasMoveMotion(translation, rotation)) throw new Error('Enter a non-zero move transform.');
			}
			let moveType: MoveType | undefined;
			if (feature.moveType !== undefined) {
				if (feature.moveType !== 'free' && feature.moveType !== 'translate' && feature.moveType !== 'rotate'
					&& feature.moveType !== 'point_to_point' && feature.moveType !== 'point_to_position') {
					throw new Error('Invalid move type.');
				}
				moveType = feature.moveType;
			}
			const originPoint = feature.originPoint === undefined ? undefined : readPoint3(feature.originPoint, 'origin point');
			const targetPoint = feature.targetPoint === undefined ? undefined : readPoint3(feature.targetPoint, 'target point');
			const readAnchor = (value: unknown): PointAnchor | undefined => {
				if (value === undefined) return;
				const anchor = object(value);
				const reference = readFeaturePoint(anchor.reference);
				if (!reference) throw new Error('Invalid move point reference.');
				return { reference, position: readPoint3(anchor.position, 'point reference') };
			};
			const pivotAnchor = readAnchor(feature.pivotAnchor);
			const originAnchor = readAnchor(feature.originAnchor);
			const targetAnchor = readAnchor(feature.targetAnchor);
			priorFeatures.add(featureId);
			if (moveObject === 'bodies' && createCopy) {
				priorBodies.add(featureId);
				priorSplitFeatures.add(featureId);
			}
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				object: moveObject as MoveObject, bodies: moveBodies, faces: moveFaces,
				pivot, translation, rotation, createCopy,
				...(moveType ? { moveType } : {}),
				...(originPoint ? { originPoint } : {}),
				...(targetPoint ? { targetPoint } : {}),
				...(pivotAnchor ? { pivotAnchor } : {}),
				...(originAnchor ? { originAnchor } : {}),
				...(targetAnchor ? { targetAnchor } : {}),
				suppressed,
			};
		}
		if (kind === 'scale') {
			if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to scale.');
			const scaleBodies = feature.bodies.map(body);
			if (new Set(scaleBodies).size !== scaleBodies.length) throw new Error('Duplicate scale body.');
			let point: Point3 | undefined;
			if (feature.point !== undefined) {
				if (!Array.isArray(feature.point) || feature.point.length !== 3
					|| !feature.point.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
					throw new Error('Invalid scale point.');
				}
				point = [feature.point[0], feature.point[1], feature.point[2]];
			}
			const scaleType = feature.scaleType ?? 'uniform';
			if (scaleType !== 'uniform' && scaleType !== 'per_axis') throw new Error('Invalid scale type.');
			const scaleFactor = feature.scaleFactor ?? 1;
			const xScale = feature.xScale ?? 1;
			const yScale = feature.yScale ?? 1;
			const zScale = feature.zScale ?? 1;
			if (typeof scaleFactor !== 'number' || typeof xScale !== 'number' || typeof yScale !== 'number' || typeof zScale !== 'number'
				|| !validScaleFactor(scaleFactor) || !validScaleFactor(xScale) || !validScaleFactor(yScale) || !validScaleFactor(zScale)
				|| !validScaleFactors(resolvedScaleFactors({ scaleType: scaleType as ScaleType, scaleFactor, xScale, yScale, zScale }))) {
				throw new Error('Invalid scale factors.');
			}
			const pointReference = readFeaturePoint(feature.pointReference);
			priorFeatures.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				bodies: scaleBodies, ...(point ? { point } : {}), ...(pointReference ? { pointReference } : {}),
				scaleType: scaleType as ScaleType,
				scaleFactor, xScale, yScale, zScale, suppressed,
			};
		}
		if (kind === 'mirror') {
			if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to mirror.');
			const mirrorBodies = feature.bodies.map(body);
			if (new Set(mirrorBodies).size !== mirrorBodies.length) throw new Error('Duplicate mirror body.');
			const reference = object(feature.plane);
			let plane: MirrorPlane;
			if (reference.kind === 'face') {
				plane = { kind: 'face', body: body(reference.body), face: readFace(reference.face) };
			} else if (reference.kind === 'datum' && (reference.axis === 'XY' || reference.axis === 'XZ' || reference.axis === 'YZ')) {
				plane = { kind: 'datum', axis: reference.axis };
			} else if (reference.kind === 'frame') {
				const frame = readPlane(reference.plane);
				if ('axis' in frame) throw new Error('Invalid mirror plane.');
				plane = { kind: 'frame', plane: frame, name: optionalName(reference.name) };
			} else throw new Error('Invalid mirror plane.');
			const operation = feature.operation;
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') throw new Error('Invalid mirror operation.');
			priorFeatures.add(featureId);
			if (operation === 'new') {
				priorBodies.add(featureId);
				priorSplitFeatures.add(featureId);
			} else if (operation === 'intersect') {
				priorSplitFeatures.add(featureId);
			}
			const target = operation !== 'new' && feature.target != null ? body(feature.target) : null;
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				bodies: mirrorBodies, plane, operation: operation as MirrorOperation,
				...(target !== null ? { target } : {}), suppressed,
			};
		}
		if (kind === 'rectangular_pattern') {
			const patternObject = feature.object;
			if (patternObject !== 'bodies' && patternObject !== 'faces') throw new Error('Invalid pattern object.');
			let patternBodies: number[] = [];
			let patternFaces: FacePick[] = [];
			if (patternObject === 'bodies') {
				if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to pattern.');
				patternBodies = feature.bodies.map(body);
				if (new Set(patternBodies).size !== patternBodies.length) throw new Error('Duplicate pattern body.');
			} else {
				if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one face to pattern.');
				for (const value of feature.faces) {
					const ref = object(value);
					const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
					if (patternFaces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate pattern face.');
					patternFaces.push(pick);
				}
			}
			const readPatternAxis = (raw: unknown): PatternAxis | undefined => {
				if (raw === undefined || raw === null) return undefined;
				const ref = object(raw);
				if (ref.kind === 'global' && (ref.axis === 'X' || ref.axis === 'Y' || ref.axis === 'Z')) {
					return { kind: 'global', axis: ref.axis };
				}
				if (ref.kind === 'edge') {
					return { kind: 'edge', body: body(ref.body), edge: readEdge(ref.edge) };
				}
				if (ref.kind === 'direction' && Array.isArray(ref.direction) && ref.direction.length === 3
					&& ref.direction.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
					const dir: Point3 = [ref.direction[0], ref.direction[1], ref.direction[2]];
					if (Math.hypot(...dir) < 1e-9) throw new Error('Invalid pattern axis direction.');
					return { kind: 'direction', direction: dir, ...(optionalName(ref.name) ? { name: optionalName(ref.name) } : {}) };
				}
				throw new Error('Invalid pattern axis.');
			};
			const axis1 = readPatternAxis(feature.axis1);
			const axis2 = readPatternAxis(feature.axis2);
			const direction1 = feature.direction1 ?? 'one_direction';
			const direction2 = feature.direction2 ?? 'one_direction';
			if ((direction1 !== 'one_direction' && direction1 !== 'symmetric')
				|| (direction2 !== 'one_direction' && direction2 !== 'symmetric')) {
				throw new Error('Invalid pattern direction.');
			}
			const quantity1 = feature.quantity1 ?? 3;
			const quantity2 = feature.quantity2 ?? 3;
			const spacing1 = feature.spacing1 ?? 0;
			const spacing2 = feature.spacing2 ?? 0;
			if (typeof quantity1 !== 'number' || !validPatternQuantity(quantity1)
				|| typeof quantity2 !== 'number' || !validPatternQuantity(quantity2)
				|| typeof spacing1 !== 'number' || !validPatternSpacing(spacing1)
				|| typeof spacing2 !== 'number' || !validPatternSpacing(spacing2)) {
				throw new Error('Invalid pattern quantity or spacing.');
			}
			const suppression = feature.suppression ?? false;
			if (typeof suppression !== 'boolean') throw new Error('Invalid pattern suppression setting.');
			const rawSuppressed = feature.suppressedIndices ?? [];
			if (!Array.isArray(rawSuppressed) || !rawSuppressed.every(v => typeof v === 'number' && Number.isInteger(v) && v >= 0)) {
				throw new Error('Invalid suppressed pattern instances.');
			}
			const suppressedIndices = [...new Set(rawSuppressed)];
			const operation = feature.operation ?? 'new';
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid pattern operation.');
			}
			priorFeatures.add(featureId);
			if (patternObject === 'bodies') {
				if (operation === 'new') {
					priorBodies.add(featureId);
					priorSplitFeatures.add(featureId);
				} else if (operation === 'intersect') {
					priorSplitFeatures.add(featureId);
				}
			}
			const target = patternObject === 'bodies' && operation !== 'new' && feature.target != null ? body(feature.target) : null;
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				object: patternObject as PatternObject, bodies: patternBodies, faces: patternFaces,
				...(axis1 ? { axis1 } : {}),
				...(axis2 ? { axis2 } : {}),
				direction1: direction1 as PatternDirection, quantity1, spacing1,
				direction2: direction2 as PatternDirection, quantity2, spacing2,
				suppression, suppressedIndices, operation,
				...(target !== null ? { target } : {}), suppressed,
			};
		}
		if (kind === 'circular_pattern') {
			const patternObject = feature.object;
			if (patternObject !== 'bodies' && patternObject !== 'faces' && patternObject !== 'features') {
				throw new Error('Invalid circular pattern object.');
			}
			let patternBodies: number[] = [];
			let patternFaces: FacePick[] = [];
			let patternFeatures: number[] = [];
			if (patternObject === 'bodies') {
				if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to pattern.');
				patternBodies = feature.bodies.map(body);
				if (new Set(patternBodies).size !== patternBodies.length) throw new Error('Duplicate pattern body.');
			} else if (patternObject === 'faces') {
				if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one face to pattern.');
				for (const value of feature.faces) {
					const ref = object(value);
					const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
					if (patternFaces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate pattern face.');
					patternFaces.push(pick);
				}
			} else {
				if (!Array.isArray(feature.features) || !feature.features.length) throw new Error('Select at least one feature to pattern.');
				for (const value of feature.features) {
					const fid = id(value);
					if (!priorFeatures.has(fid)) throw new Error('Invalid circular pattern feature dependency.');
					if (patternFeatures.includes(fid)) throw new Error('Duplicate pattern feature.');
					patternFeatures.push(fid);
				}
			}
			const axisRef = object(feature.axis);
			let axis: CircularAxis;
			if (axisRef.kind === 'global' && (axisRef.axis === 'X' || axisRef.axis === 'Y' || axisRef.axis === 'Z')) {
				axis = { kind: 'global', axis: axisRef.axis };
			} else if (axisRef.kind === 'edge') {
				axis = { kind: 'edge', body: body(axisRef.body), edge: readEdge(axisRef.edge) };
			} else if (axisRef.kind === 'face') {
				axis = { kind: 'face', body: body(axisRef.body), face: readFace(axisRef.face) };
			} else if (axisRef.kind === 'line'
				&& Array.isArray(axisRef.origin) && axisRef.origin.length === 3 && axisRef.origin.every(v => typeof v === 'number' && Number.isFinite(v))
				&& Array.isArray(axisRef.direction) && axisRef.direction.length === 3 && axisRef.direction.every(v => typeof v === 'number' && Number.isFinite(v))) {
				const origin: Point3 = [axisRef.origin[0], axisRef.origin[1], axisRef.origin[2]];
				const direction: Point3 = [axisRef.direction[0], axisRef.direction[1], axisRef.direction[2]];
				if (Math.hypot(...direction) < 1e-9) throw new Error('Invalid circular pattern axis direction.');
				axis = { kind: 'line', origin, direction, ...(optionalName(axisRef.name) ? { name: optionalName(axisRef.name) } : {}) };
			} else {
				throw new Error('Invalid circular pattern axis.');
			}
			const distribution = feature.distribution ?? 'full';
			if (distribution !== 'full' && distribution !== 'partial' && distribution !== 'symmetric') {
				throw new Error('Invalid circular pattern distribution.');
			}
			const totalAngle = feature.totalAngle ?? 180;
			const quantity = feature.quantity ?? 3;
			if (typeof quantity !== 'number' || !validCircularQuantity(quantity)
				|| typeof totalAngle !== 'number'
				|| (distribution !== 'full' && !validCircularTotalAngle(totalAngle))) {
				throw new Error('Invalid circular pattern quantity or angle.');
			}
			const suppression = feature.suppression ?? false;
			if (typeof suppression !== 'boolean') throw new Error('Invalid pattern suppression setting.');
			const rawSuppressed = feature.suppressedIndices ?? [];
			if (!Array.isArray(rawSuppressed) || !rawSuppressed.every(v => typeof v === 'number' && Number.isInteger(v) && v >= 1)) {
				throw new Error('Invalid suppressed pattern instances.');
			}
			const suppressedIndices = [...new Set(rawSuppressed)];
			const operation = feature.operation ?? 'new';
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid pattern operation.');
			}
			priorFeatures.add(featureId);
			if (patternObject === 'bodies') {
				if (operation === 'new') {
					priorBodies.add(featureId);
					priorSplitFeatures.add(featureId);
				} else if (operation === 'intersect') {
					priorSplitFeatures.add(featureId);
				}
			} else if (patternObject === 'features') {
				priorSplitFeatures.add(featureId);
			}
			const target = patternObject === 'bodies' && operation !== 'new' && feature.target != null ? body(feature.target) : null;
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				object: patternObject as CircularPatternObject,
				bodies: patternBodies, faces: patternFaces, features: patternFeatures,
				axis, distribution: distribution as CircularDistribution, totalAngle, quantity,
				suppression, suppressedIndices, operation,
				...(target !== null ? { target } : {}), suppressed,
			};
		}
		if (kind === 'path_pattern') {
			const patternObject = feature.object;
			if (patternObject !== 'bodies' && patternObject !== 'faces' && patternObject !== 'features') {
				throw new Error('Invalid pattern on path object.');
			}
			let patternBodies: number[] = [];
			let patternFaces: FacePick[] = [];
			let patternFeatures: number[] = [];
			if (patternObject === 'bodies') {
				if (!Array.isArray(feature.bodies) || !feature.bodies.length) throw new Error('Select at least one body to pattern.');
				patternBodies = feature.bodies.map(body);
				if (new Set(patternBodies).size !== patternBodies.length) throw new Error('Duplicate pattern body.');
			} else if (patternObject === 'faces') {
				if (!Array.isArray(feature.faces) || !feature.faces.length) throw new Error('Select at least one face to pattern.');
				for (const value of feature.faces) {
					const ref = object(value);
					const pick: FacePick = { body: body(ref.body), face: readFace(ref.face) };
					if (patternFaces.some(other => sameFacePick(other, pick))) throw new Error('Duplicate pattern face.');
					patternFaces.push(pick);
				}
			} else {
				if (!Array.isArray(feature.features) || !feature.features.length) throw new Error('Select at least one feature to pattern.');
				for (const value of feature.features) {
					const fid = id(value);
					if (!priorFeatures.has(fid)) throw new Error('Invalid pattern on path feature dependency.');
					if (patternFeatures.includes(fid)) throw new Error('Duplicate pattern feature.');
					patternFeatures.push(fid);
				}
			}
			if (!Array.isArray(feature.path) || !feature.path.length) throw new Error('Choose a path for Pattern on Path.');
			const path: SweepPathRef[] = feature.path.map((entry): SweepPathRef => {
				const item = object(entry);
				if (item.kind === 'sketch' && typeof item.curve === 'string') {
					const sketch = id(item.sketch);
					const found = sketches.find(candidate => candidate.id === sketch);
					if (!found || (found.support && !priorFeatures.has(found.support.feature))) {
						throw new Error('Invalid sketch dependency.');
					}
					return { kind: 'sketch', sketch, curve: item.curve };
				}
				if (item.kind === 'edge') {
					return { kind: 'edge', body: body(item.body), edge: readEdge(item.edge) };
				}
				throw new Error('Invalid pattern path item.');
			});
			const tangentChain = feature.tangentChain ?? true;
			if (typeof tangentChain !== 'boolean') throw new Error('Invalid tangent chain setting.');
			const quantity = feature.quantity ?? 4;
			const spacing = feature.spacing ?? 10;
			const startType = feature.startType ?? 'distance';
			const startDistance = feature.startDistance ?? 0;
			const startFraction = feature.startFraction ?? 0;
			const flipDirection = feature.flipDirection ?? false;
			if (typeof flipDirection !== 'boolean') throw new Error('Invalid flip direction setting.');
			const distribution = feature.distribution ?? 'one_direction';
			const orientation = feature.orientation ?? 'identical';
			if (typeof quantity !== 'number' || !validPathPatternQuantity(quantity)
				|| typeof spacing !== 'number' || !validPathPatternSpacing(spacing)
				|| (startType !== 'distance' && startType !== 'fraction')
				|| typeof startDistance !== 'number' || !validPathStartDistance(startDistance)
				|| typeof startFraction !== 'number' || !validPathStartFraction(startFraction)
				|| (distribution !== 'one_direction' && distribution !== 'symmetric')
				|| (orientation !== 'identical' && orientation !== 'path_direction')) {
				throw new Error('Invalid pattern on path settings.');
			}
			const suppression = feature.suppression ?? false;
			if (typeof suppression !== 'boolean') throw new Error('Invalid pattern suppression setting.');
			const rawSuppressed = feature.suppressedIndices ?? [];
			if (!Array.isArray(rawSuppressed) || !rawSuppressed.every(v => typeof v === 'number' && Number.isInteger(v) && v >= 0)) {
				throw new Error('Invalid suppressed pattern instances.');
			}
			const suppressedIndices = [...new Set(rawSuppressed)];
			const operation = feature.operation ?? 'new';
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid pattern operation.');
			}
			priorFeatures.add(featureId);
			if (patternObject === 'bodies') {
				if (operation === 'new') {
					priorBodies.add(featureId);
					priorSplitFeatures.add(featureId);
				} else if (operation === 'intersect') {
					priorSplitFeatures.add(featureId);
				}
			} else if (patternObject === 'features') {
				priorSplitFeatures.add(featureId);
			}
			const target = patternObject === 'bodies' && operation !== 'new' && feature.target != null ? body(feature.target) : null;
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				object: patternObject as PathPatternObject,
				bodies: patternBodies, faces: patternFaces, features: patternFeatures,
				path, tangentChain, quantity, spacing,
				startType: startType as PathStartType, startDistance, startFraction,
				...(flipDirection ? { flipDirection } : {}),
				distribution: distribution as PatternDirection,
				orientation: orientation as PathOrientation,
				suppression, suppressedIndices, operation,
				...(target !== null ? { target } : {}), suppressed,
			};
		}
		if (kind === 'cell_grid') {
			if (!Array.isArray(feature.sources) || !feature.sources.length) throw new Error('Choose a profile for Cell Grid.');
			const sources = feature.sources.map((entry): ProfileSourceRef => {
				const src = object(entry);
				if (src.kind === 'face') return { kind: 'face', face: readFace(src.face) };
				if (src.kind !== 'sketch') throw new Error('Invalid Cell Grid profile.');
				const sketch = id(src.sketch);
				const owner = sketches.find(candidate => candidate.id === sketch);
				if (!owner || (owner.support && !priorFeatures.has(owner.support.feature))) throw new Error('Invalid sketch dependency.');
				return { kind: 'sketch', sketch, region: region(src.region) };
			});
			const rawTargets = feature.targets ?? [];
			if (!Array.isArray(rawTargets)) throw new Error('Invalid Cell Grid bodies.');
			const targets = rawTargets.map(body);
			if (new Set(targets).size !== targets.length) throw new Error('A body can only be selected once.');
			const settings = readCellGridSettings(feature);
			if (settings.mode === 'raised' && targets.length > 1) throw new Error('Raised cells stand on one body.');
			const anchorReference = readFeaturePoint(feature.anchorReference);
			const anchorPoint = feature.anchorPoint === undefined ? undefined : point3(feature.anchorPoint, 'Invalid Cell Grid anchor.');
			let cellSource: CellGridCellSource | undefined;
			if (feature.cellSource !== undefined) {
				const src = object(feature.cellSource);
				const sketch = id(src.sketch);
				const owner = sketches.find(candidate => candidate.id === sketch);
				if (src.kind !== 'sketch' || !owner || (owner.support && !priorFeatures.has(owner.support.feature))) throw new Error('Invalid Cell Grid cell profile.');
				cellSource = { kind: 'sketch', sketch, region: region(src.region) };
			}
			priorFeatures.add(featureId);
			if (settings.mode === 'raised' && !targets.length) priorBodies.add(featureId);
			return { kind, id: featureId, ...(customName ? { name: customName } : {}), sources, targets, ...settings,
				...(anchorPoint ? { anchorPoint } : {}), ...(anchorReference ? { anchorReference } : {}),
				...(cellSource ? { cellSource } : {}), suppressed };
		}
		if (kind !== 'extrusion' && kind !== 'revolution' && kind !== 'loft' && kind !== 'sweep' && kind !== 'pipe') throw new Error('Invalid operation.');
		function readSketch(value: unknown): number {
			const sketch = id(value);
			const entry = sketches.find(candidate => candidate.id === sketch);
			if (!entry || (entry.support && !priorFeatures.has(entry.support.feature))) {
				throw new Error('Invalid sketch dependency.');
			}
			return sketch;
		}
		let sketchId: number | null = null;
		let face: FaceKey | null | undefined;
		let sources: ProfileSourceRef[] | undefined;
		if (!legacy && Array.isArray(feature.sources) && feature.sources.length) {
			sources = feature.sources.map((entry): ProfileSourceRef => {
				const src = object(entry);
				if (src.kind === 'face') return { kind: 'face', face: readFace(src.face) };
				if (src.kind === 'sketch') return { kind: 'sketch', sketch: readSketch(src.sketch), region: region(src.region) };
				throw new Error('Invalid profile source.');
			});
		}
		if (kind === 'sweep' || kind === 'pipe') {
			const label = kind === 'sweep' ? 'Sweep' : 'Pipe';
			if (!Array.isArray(feature.path) || !feature.path.length) throw new Error(`Choose a path for ${label}.`);
			const path: SweepPathRef[] = feature.path.map((entry): SweepPathRef => {
				const item = object(entry);
				if (item.kind === 'sketch' && typeof item.curve === 'string') {
					return { kind: 'sketch', sketch: readSketch(item.sketch), curve: item.curve };
				}
				if (item.kind === 'edge') {
					return { kind: 'edge', body: body(item.body), edge: readEdge(item.edge) };
				}
				throw new Error(`Invalid ${label} path.`);
			});
			const chainSelection = feature.chainSelection ?? true;
			if (typeof chainSelection !== 'boolean') throw new Error('Invalid Chain Selection setting.');
			if (kind === 'pipe') {
				const operation = readSolidOperation(feature.operation);
				const target = readSolidTarget(operation, feature.target);
				const { diameter, wall } = feature;
				if (typeof diameter !== 'number' || (wall !== null && typeof wall !== 'number') || !validPipe(diameter, wall)) {
					throw new Error('Invalid Pipe dimensions.');
				}
				priorFeatures.add(featureId);
				if (operation === 'new') priorBodies.add(featureId);
				return { kind, id: featureId, name: customName, suppressed, path, chainSelection, diameter, wall, operation, target };
			}
			if (!sources?.length) throw new Error('Choose a profile for Sweep.');
			const orientation = feature.orientation ?? 'parallel';
			const twist = feature.twist ?? 0;
			const endScale = feature.endScale ?? 1;
			const operation = feature.operation;
			if ((orientation !== 'parallel' && orientation !== 'perpendicular')
				|| typeof twist !== 'number' || !Number.isFinite(twist) || Math.abs(twist) > 1440
				|| typeof endScale !== 'number' || !Number.isFinite(endScale) || endScale < 0.01 || endScale > 100
				|| (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect')) {
				throw new Error('Invalid Sweep parameters.');
			}
			if (operation === 'new' && feature.target !== null) throw new Error('A new solid cannot target an existing body.');
			const target = operation === 'new' ? null : body(feature.target);
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				suppressed, sources, path, chainSelection, orientation, twist, endScale, operation, target,
			};
		}
		if (kind === 'loft') {
			if (!sources || sources.length < 2) throw new Error('Choose at least two profiles for Loft.');
			const operation = feature.operation;
			if (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect') {
				throw new Error('Invalid Loft operation.');
			}
			if (operation === 'new' && feature.target !== null) throw new Error('A new solid cannot target an existing body.');
			const target = operation === 'new' ? null : body(feature.target);
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				suppressed, sources, operation, target,
			};
		}
		if (kind === 'revolution') {
			if (!sources?.length) throw new Error('Choose a profile for Revolve.');
			const { extent, direction, angle: savedAngle, angle2, operation } = feature;
			if ((extent !== 'partial' && extent !== 'full')
				|| (direction !== 'one' && direction !== 'two' && direction !== 'symmetric')
				|| typeof savedAngle !== 'number' || !Number.isFinite(savedAngle)
				|| typeof angle2 !== 'number' || !Number.isFinite(angle2)
				|| (operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect')) {
				throw new Error('Invalid Revolve parameters.');
			}
			// Earlier projects stored the full symmetric sweep in the angle field.
			const angle = direction === 'symmetric' && data.version !== 5 ? savedAngle / 2 : savedAngle;
			if (!revolutionAngles(extent, direction, angle, angle2)) throw new Error('Invalid Revolve angles.');
			const ref = object(feature.axis);
			let axis: AxisRef;
			if (ref.kind === 'face' && (ref.intersection === undefined || typeof ref.intersection === 'boolean')
				&& (ref.boundary === undefined || typeof ref.boundary === 'string')) {
				axis = { kind: 'face', face: readFace(ref.face), ...(ref.intersection ? { intersection: true } : {}),
					...(ref.boundary ? { boundary: ref.boundary } : {}) };
			}
			else if (ref.kind === 'line' && typeof ref.line === 'string') {
				axis = { kind: 'line', sketch: readSketch(ref.sketch), line: ref.line };
			} else if (ref.kind === 'edge') {
				axis = { kind: 'edge', body: body(ref.body), edge: readEdge(ref.edge) };
			} else throw new Error('Invalid Revolve axis.');
			if (operation === 'new' && feature.target !== null) throw new Error('A new solid cannot target an existing body.');
			const target = operation === 'new' ? null : body(feature.target);
			priorFeatures.add(featureId);
			priorBodies.add(featureId);
			return {
				kind, id: featureId, ...(customName ? { name: customName } : {}),
				suppressed, sources, axis, extent, direction, angle, angle2, operation, target,
			};
		}
		if (sources) {
			const first = sources[0];
			if (first.kind === 'sketch') {
				sketchId = first.sketch;
			} else {
				face = first.face;
			}
		} else if (feature.sketch === null && !legacy) {
			const faceObj = object(feature.face);
			if (typeof faceObj.role !== 'string') throw new Error('Invalid extruded face.');
			face = { feature: id(faceObj.feature), role: faceObj.role };
			if (!priorFeatures.has(face.feature)) throw new Error('Invalid extrusion face dependency.');
		} else {
			sketchId = id(feature.sketch);
			const sketch = sketches.find(candidate => candidate.id === sketchId);
			if (!sketch || (legacy && extruded.has(sketchId)) || (sketch.support && !priorFeatures.has(sketch.support.feature))) {
				throw new Error('Invalid extrusion order or sketch dependency.');
			}
			extruded.add(sketchId);
		}
		const operation = feature.operation;
		if ((operation !== 'new' && operation !== 'join' && operation !== 'cut' && operation !== 'intersect')
			|| (legacy && (i === 0 ? operation !== 'new' : operation === 'new'))
			|| typeof feature.reverse !== 'boolean') throw new Error('Invalid extrusion operation.');
		let target: number | null = null;
		if (operation !== 'new') target = legacy ? legacyBody : body(feature.target);
		else if (legacy) legacyBody = featureId;
		else if (feature.target !== null) throw new Error('A new solid cannot target an existing body.');
		priorFeatures.add(featureId);
		priorBodies.add(featureId);
		priorSplitFeatures.add(featureId);
		const taperAngle = readTaperAngle(feature.taperAngle);
		const direction = feature.direction;
		if (direction !== undefined && direction !== 'one' && direction !== 'two' && direction !== 'symmetric') {
			throw new Error('Invalid extrusion direction.');
		}
		const distance = feature.depth;
		const distance2 = feature.depth2 === undefined ? 0 : feature.depth2;
		if (typeof distance !== 'number' || distance < 0 || typeof distance2 !== 'number' || !Number.isFinite(distance2)
			|| !validExtrudeDistances(distance, direction === 'two' ? distance2 : 0)) {
			throw new Error('Invalid extrusion depth.');
		}
		const taperAngle2 = readTaperAngle(feature.taperAngle2);
		const offset = feature.offset === undefined ? 0 : feature.offset;
		if (typeof offset !== 'number' || !Number.isFinite(offset)) throw new Error('Invalid extrusion offset.');
		const firstRegion = sources?.[0]?.kind === 'sketch'
			? sources[0].region
			: sketchId === null ? null : region(feature.region);
		return {
			kind, id: featureId,
			...(customName ? { name: customName } : {}),
			sketch: sketchId,
			...(face ? { face } : {}),
			...(sources ? { sources } : {}),
			operation, target, suppressed,
			depth: distance,
			...(taperAngle !== undefined ? { taperAngle } : {}),
			...(direction && direction !== 'one' ? { direction } : {}),
			...(feature.depth2 !== undefined ? { depth2: distance2 } : {}),
			...(taperAngle2 !== undefined ? { taperAngle2 } : {}),
			...(feature.offset !== undefined ? { offset } : {}),
			reverse: feature.reverse,
			region: firstRegion,
		};
	});
	if (sketches.some(sketch => sketch.support && !priorFeatures.has(sketch.support.feature))) {
		throw new Error('A sketch refers to an unknown operation.');
	}
	let bodyNames: Record<number, string> | undefined;
	if (!legacy && data.bodyNames !== undefined) {
		for (const [key, value] of Object.entries(object(data.bodyNames))) {
			const bodyId = readBodyId(Number(key));
			const custom = optionalName(value);
			if (custom && custom !== defaultBodyName(bodyId)) {
				(bodyNames ??= {})[bodyId] = custom;
			}
		}
	}
	let bodyMaterials: Record<number, BodyMaterial> | undefined;
	if (!legacy && data.bodyMaterials !== undefined) {
		for (const [key, value] of Object.entries(object(data.bodyMaterials))) {
			const bodyId = readBodyId(Number(key));
			(bodyMaterials ??= {})[bodyId] = readBodyMaterial(value);
		}
	}
	for (const [index, feature] of features.entries()) {
		const expressions = readExpressions(object(entries[index]).expressions, featureInputIds(feature));
		if (expressions) feature.expressions = expressions;
	}
	let timelineOrder: number[] | undefined;
	if (!legacy && data.timelineOrder !== undefined) {
		if (!Array.isArray(data.timelineOrder)) throw new Error('Invalid timeline order.');
		const timelineIds = new Set<number>([
			...sketches.map(sketch => sketch.id),
			...construction.map(item => item.id),
			...features.map(feature => feature.id),
		]);
		const seen = new Set<number>();
		timelineOrder = [];
		for (const entry of data.timelineOrder) {
			const entryId = id(entry);
			if (!timelineIds.has(entryId) || seen.has(entryId)) throw new Error('Invalid timeline order.');
			seen.add(entryId);
			timelineOrder.push(entryId);
		}
	}
	return migrateParameters({
		...emptyProject(),
		sketches,
		features,
		construction,
		sections,
		parameters: readParameters(data.parameters),
		...(timelineOrder?.length ? { timelineOrder } : {}),
		...(bodyNames ? { bodyNames } : {}),
		...(bodyMaterials ? { bodyMaterials } : {}),
		scene: readProjectScene(data.scene),
	}, data.parameters === undefined ? existingParameters : []);
}

function canonicalRegionSignature(signature: string): string {
	const [outer, ...holes] = signature.split('|').map(loop => loop === 'arc,arc' ? 'arc' : loop);
	return [outer, ...holes.sort()].join('|');
}

function disambiguateRegions(state: SketchState, candidates: Region[], ref: RegionRef): Region | undefined {
	let matching = candidates;
	if (ref.center && matching.length > 1) {
		// Regions with the same boundary types and area can still be far apart.
		const [x, y] = ref.center;
		const scored = matching.map(region => {
			const [cx, cy] = profileCentroid2D(region.profile);
			return { region, distance: Math.hypot(x - cx, y - cy) };
		});
		const closest = Math.min(...scored.map(candidate => candidate.distance));
		matching = scored.filter(candidate => candidate.distance - closest < 1e-6).map(candidate => candidate.region);
		if (matching.length === 1) return matching[0];
	}
	// Prefer an exact saved area before considering approximate matches.
	const exact = matching.filter(region => region.area === ref.area);
	const best = exact.length ? exact : matching.filter(region => Math.abs(region.area - ref.area) < 1e-6);
	if (best.length === 1) return best[0];
	const indexed = ref.index === undefined ? undefined : state.regions[ref.index];
	return indexed && best.includes(indexed) ? indexed : undefined;
}

function boundaryContains(saved: string, candidate: string): boolean {
	const savedRings = saved.split('|').map(ring => ring.split(',').filter(Boolean));
	const candRings = candidate.split('|').map(ring => new Set(ring.split(',').filter(Boolean)));
	if (savedRings.length !== candRings.length) return false;
	if (!savedRings[0].every(id => candRings[0].has(id))) return false;
	const used = new Set<number>();
	for (let i = 1; i < savedRings.length; i++) {
		const match = candRings.findIndex((set, idx) => idx > 0 && !used.has(idx) && savedRings[i].every(id => set.has(id)));
		if (match < 0) return false;
		used.add(match);
	}
	return true;
}

export function resolvedRegion(state: SketchState | undefined, ref: RegionRef | null): Region | undefined {
	if (!state) return undefined;
	if (ref === null) return state.regions[0];
	if (ref.boundary) {
		const byBoundary = state.regions.filter(region => region.boundary === ref.boundary);
		if (byBoundary.length === 1) return byBoundary[0];
		if (byBoundary.length > 1) return disambiguateRegions(state, byBoundary, ref);
	}
	let matching = state.regions.filter(region => region.signature === ref.signature);
	if (!matching.length) {
		const canonical = canonicalRegionSignature(ref.signature);
		matching = state.regions.filter(region => region.signature === canonical);
	}
	if (matching.length === 1) return matching[0];
	if (matching.length > 1) return disambiguateRegions(state, matching, ref);
	if (ref.boundary && ref.center) {
		const [x, y] = ref.center;
		const areaTol = Math.max(1e-4, Math.abs(ref.area) * 0.01);
		const compatible = state.regions.filter(region => {
			if (!region.boundary || !boundaryContains(ref.boundary!, region.boundary)) return false;
			if (Math.abs(region.area - ref.area) > areaTol) return false;
			const [cx, cy] = profileCentroid2D(region.profile);
			return Math.hypot(x - cx, y - cy) < 1e-2;
		});
		if (compatible.length === 1) return compatible[0];
		if (compatible.length > 1) return disambiguateRegions(state, compatible, ref);
	}
	return undefined;
}
