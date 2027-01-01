import { constructionModes, type ConstructionItem, type ConstructionKind } from './construction';
import { alignSnapLabel } from './align';
import { resolvePartFeature } from './featureParameters';
import { holeDiameter } from './holeParameters';
import { threadEntryForWall } from './threadCatalog';
import { defaultPlane } from './modelInputs';
import { embossRaises, type ChamferParameters, type FilletParameters, type LostEdges, type RemovePick } from './modelProtocol';
import type { PrimitiveTool } from './primitives';
import { revolutionAngles, type Feature, type SketchFeature, type SplitBodyFeatureTool } from './project';
import type { SheetRule } from './sheetRule';
import type { SketchState } from './sketchProtocol';

export type TimelineIconName =
	| 'extrude' | 'baseFlange' | 'contourFlange' | 'flange' | 'hem' | 'tabSlot' | 'crossSlot' | 'bend' | 'unfold' | 'refold' | 'flatPattern' | 'nest' | 'revolve' | 'surfaceExtrude' | 'surfaceRevolve' | 'surfaceLoft' | 'surfaceSweep' | 'ruled' | 'patch' | 'stitch' | 'unstitch' | 'reverseNormal' | 'thicken' | 'boundaryFill' | 'offsetSurface' | 'trim' | 'extend' | 'untrim' | 'loft' | 'sweep' | 'new' | 'fillet' | 'chamfer'
	| 'pull' | 'shell' | 'hole' | 'cellGrid' | 'emboss' | 'thread' | 'draft' | 'mirror' | 'splitBody' | 'rectangularPattern'
	| 'circularPattern' | 'pathPattern' | 'move' | 'align' | 'scale' | 'removeFeature' | 'combine' | 'body'
	| ConstructionKind | PrimitiveTool;

export interface TimelineItemPresentation {
	icon: TimelineIconName;
	label: string;
	detail?: string;
	status?: 'Suppressed' | 'Blocked' | 'Incomplete' | 'Hidden' | 'Missing reference' | 'Projection error';
	blockedReason?: string;
	/** Why the feature was built only in part, as a fillet without some of its edges. */
	warning?: string;
}

export interface FeaturePresentationContext {
	/** The rule of the part, whose numbers its sheet metal operations show. */
	sheetRule?: SheetRule;
	parameterValues: ReadonlyMap<string, number>;
	number: Intl.NumberFormat;
	featureName: (feature: Feature, index: number) => string;
	bodyName: (id: number) => string;
	constructionName: (id: number) => string | undefined;
	filletDetail: (parameters: FilletParameters) => string;
	chamferDetail: (parameters: ChamferParameters) => string;
	removeSelectionLabel: (selection: readonly RemovePick[]) => string;
	blockedMessage: (feature: Feature) => string | undefined;
	warningMessage: (feature: Feature) => string | undefined;
}

/** What Split and Trim cut with. */
function toolDetail(tool: SplitBodyFeatureTool, { bodyName, constructionName }: Pick<FeaturePresentationContext, 'bodyName' | 'constructionName'>): string {
	switch (tool.kind) {
		case 'body': return bodyName(tool.body);
		case 'datum': return tool.axis;
		case 'construction': return constructionName(tool.id) ?? tool.name ?? 'Plane';
		case 'frame': return tool.name ?? 'Plane';
		case 'sketch': return 'Sketch curve';
		case 'face': return 'Face';
	}
}

/** What to say of an operation built without some of its edges, which were not found. */
export function lostEdgesMessage(feature: Feature, { missing, total }: LostEdges): string {
	if (feature.kind === 'tab_slot') {
		return `${missing} of ${total} ${total === 1 ? 'edge' : 'edges'} ${missing === 1 ? 'was' : 'were'} left out: the edge or its wall was not found. Edit the operation to select ${missing === 1 ? 'it' : 'them'} again.`;
	}
	const tool = feature.kind === 'chamfer' || feature.kind === 'flange' || feature.kind === 'hem' ? feature.kind : 'fillet';
	const edges = `${missing} of ${total} ${total === 1 ? 'edge' : 'edges'}`;
	return `${edges} ${missing === 1 ? 'was' : 'were'} not found and left out. Edit the ${tool} to select ${missing === 1 ? 'it' : 'them'} again.`;
}

export function describeFeature(
	saved: Feature,
	index: number,
	context: FeaturePresentationContext,
): TimelineItemPresentation {
	const feature = resolvePartFeature(context, saved, context.parameterValues).feature;
	const label = context.featureName(saved, index);
	const blockedReason = context.blockedMessage(feature);
	const warning = saved.suppressed || blockedReason ? undefined : context.warningMessage(feature);
	const status = saved.suppressed ? 'Suppressed' : blockedReason ? 'Blocked' : warning ? 'Incomplete' : undefined;

	let icon: TimelineIconName;
	let detail: string | undefined;

	if (feature.kind === 'step_import') {
		icon = 'body';
		detail = feature.records.length > 1 ? `${feature.records.length} bodies` : context.bodyName(feature.id);
	} else if (feature.kind === 'union' || feature.kind === 'combine') {
		icon = 'combine';
		detail = context.bodyName(feature.target);
	} else if (feature.kind === 'split_body') {
		icon = 'splitBody';
		detail = toolDetail(feature.tool, context);
	} else if (feature.kind === 'fillet') {
		icon = 'fillet';
		detail = context.filletDetail(feature.parameters);
	} else if (feature.kind === 'chamfer') {
		icon = 'chamfer';
		detail = context.chamferDetail(feature.parameters);
	} else if (feature.kind === 'draft') {
		icon = 'draft';
		detail = `${context.number.format(feature.angle)}°`;
	} else if (feature.kind === 'mirror') {
		icon = 'mirror';
		const planeLabel = feature.plane.kind === 'datum' ? feature.plane.axis
			: feature.plane.kind === 'construction' ? (context.constructionName(feature.plane.id) ?? 'Construction Plane')
			: feature.plane.kind === 'frame' ? (feature.plane.name ?? 'Plane')
			: 'Face';
		const opLabel = feature.object === 'features' ? 'Features' : feature.object === 'faces' ? 'Faces'
			: feature.operation === 'join' ? 'Join'
			: feature.operation === 'cut' ? 'Cut'
			: feature.operation === 'intersect' ? 'Intersect'
			: 'New Body';
		detail = `${planeLabel} · ${opLabel}`;
	} else if (feature.kind === 'rectangular_pattern') {
		icon = 'rectangularPattern';
		const q1 = Math.abs(feature.spacing1) < 1e-9 ? 1 : feature.quantity1;
		const q2 = Math.abs(feature.spacing2) < 1e-9 ? 1 : feature.quantity2;
		detail = q2 > 1 ? `${q1}×${q2}` : `${q1}`;
	} else if (feature.kind === 'circular_pattern') {
		icon = 'circularPattern';
		const dist = feature.distribution === 'full' ? '360°'
			: `${context.number.format(feature.totalAngle)}°`;
		detail = `${feature.quantity}× · ${dist}`;
	} else if (feature.kind === 'path_pattern') {
		icon = 'pathPattern';
		detail = `${feature.quantity}× · ${context.number.format(feature.spacing)} mm`;
	} else if (feature.kind === 'move') {
		icon = 'move';
		const dist = Math.hypot(...feature.translation);
		const maxRot = Math.max(...feature.rotation.map(Math.abs));
		const parts: string[] = [];
		if (dist >= 1e-6) parts.push(`${context.number.format(dist)} mm`);
		if (maxRot >= 1e-6) parts.push(`${context.number.format(maxRot)}°`);
		if (feature.createCopy) parts.push('Copy');
		detail = parts.join(' · ') || undefined;
	} else if (feature.kind === 'align') {
		icon = 'align';
		const parts = [alignSnapLabel(feature.from.snap), alignSnapLabel(feature.to.snap)].join(' → ');
		detail = feature.createCopy ? `${parts} · Copy` : parts;
	} else if (feature.kind === 'scale') {
		icon = 'scale';
		detail = feature.scaleType === 'per_axis'
			? `${context.number.format(feature.xScale)} × ${context.number.format(feature.yScale)} × ${context.number.format(feature.zScale)}`
			: `${context.number.format(feature.scaleFactor)}×`;
	} else if (feature.kind === 'remove') {
		icon = 'removeFeature';
		detail = context.removeSelectionLabel(feature.selection);
	} else if (feature.kind === 'shell') {
		icon = 'shell';
		const thickness = (feature.direction === 'outside' ? 0 : feature.insideThickness)
			+ (feature.direction === 'inside' ? 0 : feature.outsideThickness);
		detail = `${context.number.format(thickness)} mm`;
	} else if (feature.kind === 'thread') {
		icon = 'thread';
		const { designation, fit, left, diameterOffset } = feature.settings;
		const labels = new Set(feature.faces.map(face => threadEntryForWall(designation, face.internal)?.label ?? designation));
		const fitLabel = fit === 'basic' || fit === 'custom' ? '' : `–${fit.replace('/', ' / ')}`;
		const offsetLabel = fit === 'custom' && diameterOffset !== undefined ? ` · Offset ${context.number.format(diameterOffset)} mm` : '';
		detail = `${[...labels].join(' / ')}${fitLabel}${left ? ' LH' : ''}${offsetLabel}`;
	} else if (feature.kind === 'hole') {
		icon = 'hole';
		const { tapType, size, pitch } = feature.settings;
		const diameter = context.number.format(holeDiameter(feature.settings));
		detail = tapType === 'tapped' ? `M${size} × ${pitch}` : `Ø${diameter} mm`;
	} else if (feature.kind === 'cell_grid') {
		icon = 'cellGrid';
		const shape = feature.shape === 'polygon'
			? `${context.number.format(feature.sides)}-gon`
			: feature.shape === 'voronoi' ? `Voronoi #${feature.seed}`
			: feature.shape[0].toUpperCase() + feature.shape.slice(1);
		detail = `${feature.mode === 'raised' ? 'Raised ' : ''}${shape} ${context.number.format(feature.cellSize)} mm · Web ${context.number.format(feature.web)} mm`;
	} else if (feature.kind === 'emboss') {
		icon = 'emboss';
		detail = `${embossRaises(feature) ? 'Emboss' : 'Deboss'} ${context.number.format(Math.abs(feature.depth))} mm`;
	} else if (feature.kind === 'pull') {
		icon = 'pull';
		detail = `${context.number.format(feature.distance)} mm`;
	} else if (feature.kind === 'revolution' || feature.kind === 'surface_revolution') {
		icon = feature.kind === 'revolution' ? 'revolve' : 'surfaceRevolve';
		const sweep = revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2)?.sweepAngle;
		detail = sweep === undefined ? undefined : `${context.number.format(sweep)}°`;
	} else if (feature.kind === 'loft') {
		icon = 'loft';
		detail = `${feature.sources.length} profiles`;
	} else if (feature.kind === 'primitive' || feature.kind === 'pipe') {
		icon = feature.kind === 'pipe' ? 'pipe' : feature.shape.type;
	} else if (feature.kind === 'sweep') {
		icon = 'sweep';
	} else if (feature.kind === 'flange') {
		icon = 'flange';
		detail = `${context.number.format(feature.length)} mm · ${context.number.format(feature.angle)}°`;
	} else if (feature.kind === 'hem') {
		icon = 'hem';
		detail = `${feature.type[0].toUpperCase()}${feature.type.slice(1)} · ${feature.type === 'rolled' ? `${context.number.format(feature.angle)}°` : `${context.number.format(feature.length)} mm`}`;
	} else if (feature.kind === 'tab_slot') {
		icon = 'tabSlot';
		const made = { both: '', tabs: 'Tabs', slots: 'Slots' }[feature.make];
		detail = [made, feature.layout === 'fingers' ? 'Fingers' : '', feature.joints.length === 1 ? '1 edge' : `${feature.joints.length} edges`].filter(Boolean).join(' · ');
	} else if (feature.kind === 'cross_slot') {
		icon = 'crossSlot';
		detail = `${feature.bodies.length} sheets`;
	} else if (feature.kind === 'bend') {
		icon = 'bend';
		detail = `${context.number.format(feature.angle)}°`;
	} else if (feature.kind === 'unfold') {
		icon = 'unfold';
		detail = !feature.bends ? 'All bends' : feature.bends.length === 1 ? '1 bend' : `${feature.bends.length} bends`;
	} else if (feature.kind === 'refold') {
		icon = 'refold';
	} else if (feature.kind === 'flat_pattern') {
		icon = 'flatPattern';
		detail = `K ${context.number.format(feature.kFactor ?? 0)}`;
	} else if (feature.kind === 'contour_flange') {
		icon = 'contourFlange';
		detail = `${context.number.format(feature.length)} mm`;
	} else if (feature.kind === 'surface_extrusion') {
		icon = 'surfaceExtrude';
		detail = `${context.number.format(feature.depth)} mm`;
	} else if (feature.kind === 'patch') {
		icon = 'patch';
	} else if (feature.kind === 'ruled') {
		icon = 'ruled';
		detail = `${context.number.format(feature.distance)} mm`;
	} else if (feature.kind === 'surface_loft') {
		icon = 'surfaceLoft';
		detail = `${feature.profiles.length} profiles`;
	} else if (feature.kind === 'surface_sweep') {
		icon = 'surfaceSweep';
	} else if (feature.kind === 'stitch') {
		icon = 'stitch';
		detail = `${feature.bodies.length} surfaces`;
	} else if (feature.kind === 'unstitch') {
		icon = 'unstitch';
		detail = context.removeSelectionLabel([
			...feature.bodies.map(body => ({ kind: 'body' as const, body })), ...feature.faces.map(pick => ({ kind: 'face' as const, ...pick })),
		]);
	} else if (feature.kind === 'reverse_normal') {
		icon = 'reverseNormal';
		detail = feature.bodies.length === 1 ? context.bodyName(feature.bodies[0]) : `${feature.bodies.length} surfaces`;
	} else if (feature.kind === 'thicken') {
		icon = 'thicken';
		detail = `${context.number.format(feature.thickness)} mm`;
	} else if (feature.kind === 'boundary_fill') {
		icon = 'boundaryFill';
		detail = `${feature.cells.length} ${feature.cells.length === 1 ? 'cell' : 'cells'}`;
	} else if (feature.kind === 'trim') {
		icon = 'trim';
		detail = toolDetail(feature.tool, context);
	} else if (feature.kind === 'extend' || feature.kind === 'offset_surface') {
		icon = feature.kind === 'extend' ? 'extend' : 'offsetSurface';
		detail = `${context.number.format(feature.distance)} mm`;
	} else if (feature.kind === 'untrim') {
		icon = 'untrim';
		detail = feature.mode === 'manual' ? `${feature.edges.length} edges` : `${feature.faces.length} faces`;
	} else {
		icon = feature.sheet ? 'baseFlange' : 'extrude';
		detail = feature.taperAngle
			? `${context.number.format(feature.depth)} mm · ${context.number.format(feature.taperAngle)}°`
			: `${context.number.format(feature.depth)} mm`;
	}

	return {
		icon,
		label,
		detail,
		status,
		blockedReason,
		warning,
	};
}

export function describeSketch(
	sketch: SketchFeature,
	number: Intl.NumberFormat,
	state: SketchState | undefined,
	hidden: boolean,
	lostFace = false,
	outdated = false,
): TimelineItemPresentation {
	const plane = sketch.plane ?? defaultPlane;
	const detail = sketch.support ? 'Face'
		: 'axis' in plane
			? plane.offset ? `${plane.axis} · ${number.format(plane.offset)} mm` : plane.axis
			: 'Plane';
	// Its projected geometry is missing too, but only because the face is.
	const blockedReason = lostFace ? 'The face this sketch is on is missing. Double-click to choose a face again.'
		: state?.projectionError;
	const status = lostFace ? 'Missing reference' : blockedReason ? 'Projection error' : hidden ? 'Hidden' : undefined;
	return {
		icon: sketch.nest ? 'nest' : 'new',
		label: sketch.name,
		detail,
		status,
		blockedReason,
		warning: outdated ? 'The part has changed since it was laid out. Double-click to lay it out again.' : undefined,
	};
}

export function describeConstruction(
	item: ConstructionItem,
	resolved: boolean,
	hidden: boolean,
	rolledBack: boolean,
): TimelineItemPresentation {
	const spec = constructionModes[item.mode];
	const missing = !rolledBack && !resolved;
	return {
		icon: spec.kind,
		label: item.name,
		detail: spec.label,
		status: missing ? 'Missing reference' : hidden ? 'Hidden' : undefined,
		blockedReason: missing ? 'Missing reference' : undefined,
	};
}
