import { defaultFeatureName } from './featureName';
import { cellGridHasCorners, cellGridSettingsError, embossSettingsError, maxFlangeAngle, maxHemAngle, maxStitchTolerance, maxTabs, minFlangeAngle, minHemAngle, validExtendDistance, validOffsetDistance, validRuled, validStitchTolerance, validTabCount, validThickness } from './modelProtocol';
import { activeDimensions, dimensionId, validPipe, validShape, type PrimitiveDimension } from './primitives';
import { bodyOwner, computeCircularPatternInstances, computePathPatternInstances, computePatternInstances, defaultBodyName, hasMoveMotion, maxPatternQuantity, maxPatternSpacing, maxScaleFactor, minScaleFactor, resolvedScaleFactors, splitBodyIndex, splitBodyOwner, validChamferParameters, validCircularQuantity, validCircularTotalAngle, validDraftAngle, validExtrudeDistances, validFilletParameters, validMoveVector, validPathPatternQuantity, validPathPatternSpacing, validPathStartDistance, validPathStartFraction, validPatternQuantity, validPatternSpacing, validPullDistance, validScaleFactors, validShellThickness, type Point3 } from './modelProtocol';
import { maxAlignAngle, maxAlignOffset } from './align';
import { errorMessage, isNumericLiteral, numericValue } from './parameters';
import { activeHoleFields, holeError, holeNumericFields } from './holeParameters';
import { minSheetSize, validClearance, validFlangeAngle, validFlangeOffset, validHemAngle, validKFactor, validProtrusion, validSheetSize, withSheetRule } from './sheetRule';
import { threadError } from './threadParameters';
import { cutsTabCorners, relievesSlots, revolutionAngles, sheetSources, type CircularPatternFeature, type Feature, type PathPatternFeature, type Project, type RectangularPatternFeature } from './project';

export interface NumericInput {
	id: string;
	assign: (value: number) => void;
	min?: number;
	max?: number;
}

function scalar<T extends object>(id: string, target: T, key: keyof T, min?: number, max?: number): NumericInput {
	return { id, assign: value => Object.assign(target, { [key]: value }), min, max };
}

export function featureInputs(feature: Feature): NumericInput[] {
	switch (feature.kind) {
		case 'hole': return [
			...activeHoleFields(feature.settings).map(key => scalar(holeNumericFields[key], feature.settings, key)),
			...(feature.position.kind === 'face' ? feature.position.references.map((ref, index) =>
				scalar(`hole-reference-distance-${index + 1}`, ref, 'distance', 0)) : []),
		];
		case 'thread': return [
			...(feature.settings.length === null ? [] : [
				scalar('thread-offset', feature.settings, 'offset', 0),
				scalar('thread-length', feature.settings, 'length', 1e-7),
			]),
			...(feature.settings.fit === 'custom' ? [scalar('thread-diameter-offset', feature.settings, 'diameterOffset', 0)] : []),
		];
		case 'extrusion':
			// A Base Flange has one number, its thickness, unless that is the rule's.
			if (feature.sheet) return feature.sheet === 'own' ? [scalar('depth', feature, 'depth', minSheetSize)] : [];
			return [
				{ id: 'depth', assign: value => {
					feature.depth = Math.abs(value);
					feature.reverse = (value < 0) !== (feature.operation === 'cut');
				} },
				scalar('taper-angle', feature, 'taperAngle', -89, 89),
				scalar('extrude-offset', feature, 'offset'),
				...(feature.direction === 'two' ? [
					scalar('extrude-distance-2', feature, 'depth2', 0),
					scalar('extrude-taper-2', feature, 'taperAngle2', -89, 89),
				] : []),
			];
		case 'contour_flange':
			return [
				{ id: 'contour-flange-length', assign: value => {
					feature.length = Math.abs(value);
					feature.reverse = value < 0;
				} },
				...(feature.thickness === null ? [] : [scalar('contour-flange-thickness', feature, 'thickness', minSheetSize)]),
				...(feature.radius === null ? [] : [scalar('contour-flange-radius', feature, 'radius', minSheetSize)]),
			];
		case 'flange':
			return [
				scalar('flange-length', feature, 'length', minSheetSize),
				scalar('flange-angle', feature, 'angle', minFlangeAngle, maxFlangeAngle),
				...(feature.radius === null ? [] : [scalar('flange-radius', feature, 'radius', minSheetSize)]),
				...(['flange-offset-start', 'flange-offset-end'] as const).map((id, end): NumericInput => ({ id, min: 0, assign: value => { feature.offsets[end] = value; } })),
				...(feature.gap === null ? [] : [scalar('flange-gap', feature, 'gap', 0)]),
				...(feature.cornerRelief ? [scalar('flange-corner-relief-size', feature.cornerRelief, 'size', minSheetSize)] : []),
				...(feature.bendRelief ? [scalar('flange-bend-relief-size', feature.bendRelief, 'size', minSheetSize)] : []),
			];
		case 'hem':
			return [
				...(feature.type === 'rolled' ? [scalar('flange-angle', feature, 'angle', minHemAngle, maxHemAngle)] : [scalar('flange-length', feature, 'length', minSheetSize)]),
				...(feature.radius === null || feature.type === 'flat' ? [] : [scalar('flange-radius', feature, 'radius', minSheetSize)]),
				...(['flange-offset-start', 'flange-offset-end'] as const).map((id, end): NumericInput => ({ id, min: 0, assign: value => { feature.offsets[end] = value; } })),
				...(feature.gap === null ? [] : [scalar('flange-gap', feature, 'gap', 0)]),
			];
		case 'tab_slot':
			return [
				...(feature.count === null ? [] : [{ id: 'tab-slot-count', min: 1, max: maxTabs, assign: (value: number) => { feature.count = Math.round(value); } }]),
				...(feature.width === null || feature.layout === 'fingers' ? [] : [scalar('tab-slot-width', feature, 'width', minSheetSize)]),
				...(['tab-slot-offset-start', 'tab-slot-offset-end'] as const).map((id, end): NumericInput => ({ id, min: 0, assign: value => { feature.offsets[end] = value; } })),
				scalar('tab-slot-protrusion', feature, 'protrusion'),
				...(feature.clearance === null ? [] : [scalar('tab-slot-clearance', feature, 'clearance')]),
				...(cutsTabCorners(feature) ? [scalar('tab-slot-corner-size', feature.tabCorners, 'size', minSheetSize)] : []),
				...(relievesSlots(feature) ? [scalar('tab-slot-cutter', feature.slotRelief, 'cutter', minSheetSize)] : []),
			];
		case 'cross_slot':
			return [
				...(feature.clearance === null ? [] : [scalar('cross-slot-clearance', feature, 'clearance')]),
				...(feature.slotRelief.shape === 'none' ? [] : [scalar('cross-slot-cutter', feature.slotRelief, 'cutter', minSheetSize)]),
			];
		case 'bend':
			return [
				scalar('bend-angle', feature, 'angle', minFlangeAngle, maxFlangeAngle),
				...(feature.radius === null ? [] : [scalar('bend-radius', feature, 'radius', minSheetSize)]),
				...(feature.kFactor === null ? [] : [scalar('bend-k-factor', feature, 'kFactor', 0, 1)]),
			];
		case 'unfold': return feature.kFactor === null ? [] : [scalar('unfold-k-factor', feature, 'kFactor', 0, 1)];
		case 'flat_pattern':
			return [
				...(feature.kFactor === null ? [] : [scalar('flat-pattern-k-factor', feature, 'kFactor', 0, 1)]),
				...(['flat-pattern-offset-x', 'flat-pattern-offset-y'] as const).map((id, axis): NumericInput => ({ id, assign: value => { feature.offset[axis] = value; } })),
			];
		case 'surface_extrusion':
			return [
				{ id: 'surface-extrude-distance', assign: value => {
					feature.depth = Math.abs(value);
					feature.reverse = value < 0;
				} },
				scalar('surface-extrude-offset', feature, 'offset'),
				...(feature.direction === 'two' ? [scalar('surface-extrude-distance-2', feature, 'depth2', 0)] : []),
			];
		case 'surface_revolution':
			return feature.extent === 'full' ? [] : [
				scalar('surface-revolve-angle', feature, 'angle', feature.direction === 'symmetric' ? 0 : -360, feature.direction === 'symmetric' ? undefined : 360),
				...(feature.direction === 'two' ? [scalar('surface-revolve-angle-2', feature, 'angle2', -360, 360)] : []),
			];
		case 'surface_sweep':
			return [scalar('surface-sweep-twist', feature, 'twist', -1440, 1440), scalar('surface-sweep-end-scale', feature, 'endScale', 0.01, 100)];
		case 'ruled':
			return [scalar('ruled-distance', feature, 'distance'), scalar('ruled-angle', feature, 'angle', -180, 180)];
		case 'revolution':
			return feature.extent === 'full' ? [] : [
				scalar('revolve-angle', feature, 'angle', feature.direction === 'symmetric' ? 0 : -360, feature.direction === 'symmetric' ? undefined : 360),
				...(feature.direction === 'two' ? [scalar('revolve-angle-2', feature, 'angle2', -360, 360)] : []),
			];
		case 'primitive': {
			const shape = feature.shape;
			const mate = shape.type === 'gear' ? shape.mate : undefined;
			const active = activeDimensions(shape.type, shape.type === 'coil' ? shape.coilType : 'revolution_pitch', 'solid',
				shape.type === 'gear' ? shape.gearType : 'spur', mate !== undefined, { bore: shape.type === 'gear' ? shape.boreType : 'round', pitch: shape.type === 'gear' ? shape.pitchType : 'module', flanges: shape.type === 'gear' ? shape.flanges : 'none' });
			const dimensions = active.filter(key => key !== 'matePosition')
				.map(key => scalar(dimensionId(key), shape as typeof shape & Record<PrimitiveDimension, number>, key));
			if (mate && active.includes('matePosition')) dimensions.push(scalar(dimensionId('matePosition'), mate, 'position'));
			if (feature.planePoint) {
				dimensions.push(
					scalar('primitive-point-x', feature.planePoint, 0),
					scalar('primitive-point-y', feature.planePoint, 1),
					scalar('primitive-point-z', feature.planePoint, 2),
				);
			} else {
				dimensions.push(scalar('primitive-point-offset', feature, 'pointOffset'));
			}
			return dimensions;
		}
		case 'pipe':
			return [scalar(dimensionId('diameter'), feature, 'diameter'),
				...(feature.wall === null ? [] : [scalar(dimensionId('wall'), feature, 'wall')])];
		case 'sweep':
			return [scalar('sweep-twist', feature, 'twist', -1440, 1440), scalar('sweep-end-scale', feature, 'endScale', 0.01, 100)];
		case 'combine':
			return feature.operation === 'cut' ? [scalar('combine-offset', feature, 'offset')] : [];
		case 'fillet': {
			const spec = feature.parameters;
			switch (spec.type) {
				case 'constant': return [scalar('fillet-radius', spec, 'radius')];
				case 'chord': return [scalar('fillet-chord', spec, 'length')];
				case 'variable': return [scalar('fillet-start-radius', spec, 'startRadius'), scalar('fillet-end-radius', spec, 'endRadius')];
				case 'asymmetric': return [scalar('fillet-offset-1', spec, 'offset1'), scalar('fillet-offset-2', spec, 'offset2')];
			}
		}
		case 'chamfer': {
			const spec = feature.parameters;
			switch (spec.type) {
				case 'equal_distance': return [scalar('chamfer-distance', spec, 'distance')];
				case 'two_distances': return [scalar('chamfer-distance-1', spec, 'distance1'), scalar('chamfer-distance-2', spec, 'distance2')];
				case 'distance_angle': return [scalar('chamfer-angle-distance', spec, 'distance'), scalar('chamfer-angle', spec, 'angle')];
			}
		}
		case 'draft': return [scalar('draft-angle', feature, 'angle')];
		case 'cell_grid': return [
			...(feature.shape === 'polygon' ? [scalar('cell-grid-sides', feature, 'sides', 3)] : []),
			...(feature.shape === 'voronoi' ? [scalar('cell-grid-seed', feature, 'seed', 0), scalar('cell-grid-irregularity', feature, 'irregularity', 0, 1)] : []),
			...(cellGridHasCorners(feature.shape) ? [scalar('cell-grid-corner', feature, 'cornerRadius', 0)] : []),
			...(feature.shape === 'sketch' ? [
				scalar('cell-grid-pitch-x', feature, 'pitchX'), scalar('cell-grid-pitch-y', feature, 'pitchY'),
				scalar('cell-grid-stagger', feature, 'stagger', -1e6, 1e6), scalar('cell-grid-cell-angle', feature, 'cellAngle', -1e6, 1e6),
			] : [scalar('cell-grid-size', feature, 'cellSize')]),
			scalar('cell-grid-web', feature, 'web'),
			scalar('cell-grid-margin', feature, 'margin', 0),
			scalar('cell-grid-angle', feature, 'angle'),
			...(feature.throughAll ? [] : [scalar('cell-grid-depth', feature, 'depth')]),
		];
		case 'emboss': return [
			scalar('emboss-depth', feature, 'depth'),
			scalar('emboss-horizontal', feature, 'horizontal'),
			scalar('emboss-vertical', feature, 'vertical'),
			scalar('emboss-angle', feature, 'angle'),
		];
		case 'rectangular_pattern': return [
			{ id: 'pattern-quantity-1', assign: value => { feature.quantity1 = Math.round(value); }, min: 1, max: maxPatternQuantity },
			scalar('pattern-spacing-1', feature, 'spacing1', -maxPatternSpacing, maxPatternSpacing),
			{ id: 'pattern-quantity-2', assign: value => { feature.quantity2 = Math.round(value); }, min: 1, max: maxPatternQuantity },
			scalar('pattern-spacing-2', feature, 'spacing2', -maxPatternSpacing, maxPatternSpacing),
		];
		case 'circular_pattern': return [
			{ id: 'circular-pattern-quantity', assign: value => { feature.quantity = Math.round(value); }, min: 2, max: maxPatternQuantity },
			...(feature.distribution !== 'full' ? [scalar('circular-pattern-angle', feature, 'totalAngle', -360, 360)] : []),
		];
		case 'path_pattern': return [
			{ id: 'path-pattern-quantity', assign: value => { feature.quantity = Math.round(value); }, min: 2, max: maxPatternQuantity },
			scalar('path-pattern-spacing', feature, 'spacing', -maxPatternSpacing, maxPatternSpacing),
			...(feature.startType === 'fraction'
				? [scalar('path-pattern-start-fraction', feature, 'startFraction', 0, 1)]
				: [scalar('path-pattern-start-distance', feature, 'startDistance', -maxPatternSpacing, maxPatternSpacing)]),
		];
		case 'stitch': return [scalar('stitch-tolerance', feature, 'tolerance', 0, maxStitchTolerance)];
		case 'thicken': return [scalar('thicken-thickness', feature, 'thickness')];
		case 'extend': return [scalar('extend-distance', feature, 'distance')];
		case 'offset_surface': return [scalar('offset-surface-distance', feature, 'distance')];
		case 'pull': return [scalar('pull-distance', feature, 'distance')];
		case 'shell': return [
			...(feature.direction !== 'outside' ? [scalar('shell-inside-thickness', feature, 'insideThickness')] : []),
			...(feature.direction !== 'inside' ? [scalar('shell-outside-thickness', feature, 'outsideThickness')] : []),
		];
		case 'move': {
			const move = feature;
			const type = move.moveType ?? 'free';
			const axes = ['x', 'y', 'z'] as const;
			function vector(key: 'translation' | 'rotation', prefix: string, origin?: Point3): NumericInput[] {
				return axes.map((axis, index) => ({
					id: `move-${prefix}${axis}`,
					assign: value => {
						const result = [...move[key]] as [number, number, number];
						result[index] = origin ? Math.round((value - origin[index]) * 1000) / 1000 : value;
						move[key] = result;
					},
				}));
			}
			return [
				...(type === 'point_to_position' ? vector('translation', 'p', feature.originPoint ?? feature.pivot)
					: type === 'rotate' ? [] : vector('translation', 'd')),
				...(type === 'free' || type === 'rotate' ? vector('rotation', 'r') : []),
			];
		}
		case 'align': {
			const align = feature;
			return [
				scalar('align-angle', align, 'angle', -maxAlignAngle, maxAlignAngle),
				...(['x', 'y', 'z'] as const).map((axis, index): NumericInput => ({
					id: `align-o${axis}`,
					assign: value => {
						const offset: [number, number, number] = [...align.offset];
						offset[index] = value;
						align.offset = offset;
					},
					min: -maxAlignOffset,
					max: maxAlignOffset,
				})),
			];
		}
		case 'scale':
			return feature.scaleType === 'per_axis'
				? [
					scalar('scale-x', feature, 'xScale', minScaleFactor, maxScaleFactor),
					scalar('scale-y', feature, 'yScale', minScaleFactor, maxScaleFactor),
					scalar('scale-z', feature, 'zScale', minScaleFactor, maxScaleFactor),
				]
				: [scalar('scale-factor', feature, 'scaleFactor', minScaleFactor, maxScaleFactor)];
		default: return [];
	}
}

export function featureInputIds(feature: Feature): string[] {
	return featureInputs(feature).map(field => field.id);
}

/** The bodies Split, Trim or Unstitch takes apart. */
function splitBodies(feature: Feature): readonly number[] {
	return feature.kind === 'split_body' ? feature.bodies : feature.kind === 'unstitch' || feature.kind === 'trim' ? sheetSources(feature) : [];
}

function invalidDimensions(feature: Feature): string | undefined {
	switch (feature.kind) {
		case 'hole': return holeError(feature.settings);
		case 'thread': return threadError(feature.settings, feature.faces);
		case 'primitive': return validShape(feature.shape) ? undefined : 'Invalid primitive dimensions.';
		case 'pipe': return validPipe(feature.diameter, feature.wall) ? undefined : 'Invalid Pipe dimensions.';
		case 'cell_grid': return cellGridSettingsError(feature);
		case 'emboss': return embossSettingsError(feature);
		case 'ruled': return validRuled(feature.distance, feature.angle) ? undefined : 'Invalid Ruled dimensions.';
		case 'stitch': return validStitchTolerance(feature.tolerance) ? undefined : 'Invalid Stitch tolerance.';
		case 'thicken': return validThickness(feature.thickness) ? undefined : 'The thickness must not be zero.';
		case 'extend': return validExtendDistance(feature.distance, feature.mode) ? undefined
			: feature.mode === 'perpendicular' ? 'The distance must not be zero.' : 'The distance must be more than zero.';
		case 'offset_surface': return validOffsetDistance(feature.distance) ? undefined : 'Invalid Offset distance.';
		case 'contour_flange': return validSheetSize(feature.length) && (feature.thickness === null || validSheetSize(feature.thickness))
			&& (feature.radius === null || validSheetSize(feature.radius)) ? undefined : 'Invalid Contour Flange dimensions.';
		case 'unfold': return feature.kFactor === null || validKFactor(feature.kFactor) ? undefined : 'Invalid Unfold parameters.';
		case 'flat_pattern': return (feature.kFactor === null || validKFactor(feature.kFactor)) && feature.offset.every(Number.isFinite)
			? undefined : 'Invalid Flat Pattern parameters.';
		case 'hem': return validSheetSize(feature.length) && validHemAngle(feature.angle) && feature.offsets.every(validFlangeOffset)
			&& (feature.radius === null || validSheetSize(feature.radius)) && (feature.gap === null || validFlangeOffset(feature.gap)) ? undefined : 'Invalid Hem dimensions.';
		case 'tab_slot': return (feature.count === null || validTabCount(feature.count)) && (feature.width === null || validSheetSize(feature.width))
			&& feature.offsets.every(validFlangeOffset) && validProtrusion(feature.protrusion)
			&& (feature.clearance === null || validClearance(feature.clearance))
			&& validSheetSize(feature.tabCorners.size) && validSheetSize(feature.slotRelief.cutter) ? undefined : 'Invalid Tab & Slot dimensions.';
		case 'cross_slot': return (feature.clearance === null || validClearance(feature.clearance)) && validSheetSize(feature.slotRelief.cutter) ? undefined : 'Invalid Cross Slots dimensions.';
		case 'bend': return validFlangeAngle(feature.angle) && (feature.radius === null || validSheetSize(feature.radius))
			&& (feature.kFactor === null || validKFactor(feature.kFactor)) ? undefined : 'Invalid Bend dimensions.';
		case 'flange': return validSheetSize(feature.length) && validFlangeAngle(feature.angle) && feature.offsets.every(validFlangeOffset)
			&& (feature.radius === null || validSheetSize(feature.radius)) && (feature.gap === null || validFlangeOffset(feature.gap))
			&& [feature.cornerRelief, feature.bendRelief].every(relief => !relief || validSheetSize(relief.size)) ? undefined : 'Invalid Flange dimensions.';
		case 'extrusion':
		case 'surface_extrusion':
			if (!validExtrudeDistances(feature.depth, feature.direction === 'two' ? feature.depth2 ?? 0 : 0)) return 'Invalid extrusion distances.';
			break;
		case 'revolution':
		case 'surface_revolution':
			if (!revolutionAngles(feature.extent, feature.direction, feature.angle, feature.angle2)) return 'Invalid revolution angles.';
			break;
		case 'fillet':
			if (!validFilletParameters(feature.parameters, feature.edges.length)) return 'Invalid fillet dimensions.';
			break;
		case 'chamfer':
			if (!validChamferParameters(feature.parameters)) return 'Invalid chamfer dimensions.';
			break;
		case 'draft':
			if (!validDraftAngle(feature.angle) || feature.angle === 0) return 'Invalid draft angle.';
			break;
		case 'pull':
			if (!validPullDistance(feature.distance)) return 'Invalid pull distance.';
			break;
		case 'shell':
			if (!validShellThickness(feature.insideThickness) || !validShellThickness(feature.outsideThickness)) return 'Invalid shell thickness.';
			break;
		case 'move':
			if (!validMoveVector(feature.translation, 1e6) || !validMoveVector(feature.rotation, 36_000)
				|| !hasMoveMotion(feature.translation, feature.rotation)) return 'Invalid move transform.';
			break;
		case 'scale':
			if (!validScaleFactors(resolvedScaleFactors(feature))) return 'Invalid scale factors.';
			break;
		case 'rectangular_pattern':
			if (!validPatternQuantity(feature.quantity1) || !validPatternQuantity(feature.quantity2)
				|| !validPatternSpacing(feature.spacing1) || !validPatternSpacing(feature.spacing2)) {
				return 'Invalid pattern quantity or spacing.';
			}
			break;
		case 'circular_pattern':
			if (!validCircularQuantity(feature.quantity)
				|| (feature.distribution !== 'full' && !validCircularTotalAngle(feature.totalAngle))) {
				return 'Invalid circular pattern quantity or angle.';
			}
			break;
		case 'path_pattern':
			if (!validPathPatternQuantity(feature.quantity)
				|| !validPathPatternSpacing(feature.spacing)
				|| (feature.startType === 'fraction' ? !validPathStartFraction(feature.startFraction) : !validPathStartDistance(feature.startDistance))) {
				return 'Invalid pattern on path parameters.';
			}
			break;
	}
}

function validateNumber(value: number, min?: number, max?: number, integer?: boolean): number {
	if (integer && !Number.isSafeInteger(value)) throw new Error('The result must be an integer.');
	if (min !== undefined && value < min) throw new Error(`The result must be at least ${min}.`);
	if (max !== undefined && value > max) throw new Error(`The result must be at most ${max}.`);
	return value;
}

export function resolveFeature(feature: Feature, values: ReadonlyMap<string, number>): { feature: Feature; error?: string } {
	if (!feature.expressions) return { feature };
	const resolved = structuredClone(feature);
	for (const field of featureInputs(resolved)) {
		const expression = feature.expressions[field.id];
		if (expression === undefined) continue;
		try {
			field.assign(validateNumber(numericValue(expression, values), field.min, field.max));
		} catch (error) {
			const label = (typeof document !== 'undefined'
				? document.getElementById(field.id)?.closest('.inspector-param-row')?.querySelector('.inspector-param-label')?.textContent
				: undefined) ?? field.id;
			return { feature, error: `${label} (${expression}): ${errorMessage(error)}` };
		}
	}
	const error = invalidDimensions(resolved);
	return error ? { feature, error } : { feature: resolved };
}

/** An operation with its expressions worked out and the numbers it leaves to the part's sheet metal rule. */
export function resolvePartFeature(project: Pick<Project, 'sheetRule'>, feature: Feature, values: ReadonlyMap<string, number>): { feature: Feature; error?: string } {
	const resolved = resolveFeature(feature, values);
	return resolved.error ? resolved : withSheetRule(resolved.feature, project.sheetRule, values);
}

export interface BodyNameContext {
	activeFeatureIds?: ReadonlySet<number>;
	bodies?: readonly { id: number; sourceBody?: number }[];
}

export function projectDefaultBodyName(
	project: Project,
	id: number,
	parameterValues: ReadonlyMap<string, number> = new Map(),
	seen = new Set<number>(),
	context?: BodyNameContext,
	beforeFeatureId?: number,
): string {
	if (seen.has(id)) return defaultBodyName(id);
	seen.add(id);

	const limit = beforeFeatureId === undefined
		? project.features.length
		: (() => {
			const idx = project.features.findIndex(feature => feature.id === beforeFeatureId);
			return idx >= 0 ? idx : project.features.length;
		})();
	const isActiveSplit = (feature: Feature): boolean =>
		(feature.kind === 'split_body' || feature.kind === 'unstitch')
		&& !feature.suppressed
		&& (!context?.activeFeatureIds || context.activeFeatureIds.has(feature.id));

	const ownerId = bodyOwner(id);
	const ownerIndex = project.features.findIndex(feature => feature.id === ownerId);
	const ownerFeature = ownerIndex >= 0 ? project.features[ownerIndex] : undefined;

	let baseName: string;
	const splitSources = ownerFeature ? splitBodies(ownerFeature) : [];
	if (splitSources.length && splitBodyOwner(id) === ownerId) {
		const sourceId = context?.bodies?.find(body => body.id === id)?.sourceBody ?? splitSources[0];
		let pieceNumber = splitBodyIndex(id) + 1;
		if (context?.bodies) {
			const siblings = context.bodies
				.filter(body => splitBodyOwner(body.id) === ownerId && body.sourceBody === sourceId)
				.map(body => body.id)
				.sort((a, b) => a - b);
			const siblingIdx = siblings.indexOf(id);
			if (siblingIdx >= 0) pieceNumber = siblingIdx + 2;
		}
		const sourceBase = projectDefaultBodyName(project, sourceId, parameterValues, new Set(seen), context, ownerId);
		baseName = `${sourceBase}-${pieceNumber}`;
	} else if (ownerFeature && (ownerFeature.kind === 'rectangular_pattern' || ownerFeature.kind === 'circular_pattern' || ownerFeature.kind === 'path_pattern')) {
		baseName = patternBodyName(project, ownerFeature, id, parameterValues, seen, context);
	} else if (ownerFeature?.kind === 'flat_pattern') {
		baseName = ownerFeature.name ?? defaultFeatureName(ownerFeature, ownerIndex);
	} else {
		baseName = defaultBodyName(id);
	}

	const startIndex = ownerIndex >= 0 ? ownerIndex + 1 : 0;
	for (let i = startIndex; i < limit; i++) {
		const feature = project.features[i];
		if (isActiveSplit(feature) && splitBodies(feature).includes(id)) {
			baseName = `${baseName}-1`;
		}
	}
	return baseName;
}

function patternBodyName(
	project: Project,
	saved: RectangularPatternFeature | CircularPatternFeature | PathPatternFeature,
	id: number,
	parameterValues: ReadonlyMap<string, number>,
	seen: Set<number>,
	context?: BodyNameContext,
): string {
	const resolved = resolveFeature(saved, parameterValues).feature;
	if (resolved.kind === 'circular_pattern' || resolved.kind === 'path_pattern') {
		if (resolved.object !== 'bodies' || resolved.operation !== 'new' || !resolved.bodies.length) {
			return defaultBodyName(id);
		}
		const flatIndex = splitBodyIndex(id);
		const instanceIndex = Math.floor(flatIndex / resolved.bodies.length);
		const bodyIndex = flatIndex % resolved.bodies.length;
		const sourceId = resolved.bodies[bodyIndex];
		const base = project.bodyNames?.[sourceId] ?? projectDefaultBodyName(project, sourceId, parameterValues, new Set(seen), context, saved.id);
		if (resolved.kind === 'circular_pattern') {
			const activeInstances = computeCircularPatternInstances({
				distribution: resolved.distribution,
				totalAngle: resolved.totalAngle,
				quantity: resolved.quantity,
				suppression: resolved.suppression,
				suppressedIndices: resolved.suppressedIndices,
			}).filter(item => !item.suppressed);
			const instance = activeInstances[instanceIndex];
			return instance ? `${base}-${instance.copyIndex}` : defaultBodyName(id);
		}
		const activeInstances = computePathPatternInstances({
			quantity: resolved.quantity,
			spacing: resolved.spacing,
			startDistance: 0,
			distribution: resolved.distribution,
			suppression: resolved.suppression,
			suppressedIndices: resolved.suppressedIndices,
		}).filter(item => !item.suppressed);
		const instance = activeInstances[instanceIndex];
		return instance ? `${base}-${instance.copyIndex}` : defaultBodyName(id);
	}
	if (resolved.kind !== 'rectangular_pattern' || resolved.object !== 'bodies'
		|| resolved.operation !== 'new' || !resolved.bodies.length) {
		return defaultBodyName(id);
	}
	const flatIndex = splitBodyIndex(id);
	const instanceIndex = Math.floor(flatIndex / resolved.bodies.length);
	const bodyIndex = flatIndex % resolved.bodies.length;
	const sourceId = resolved.bodies[bodyIndex];
	const q1 = Math.abs(resolved.spacing1) < 1e-9 ? 1 : Math.round(resolved.quantity1);
	const q2 = Math.abs(resolved.spacing2) < 1e-9 ? 1 : Math.round(resolved.quantity2);
	const activeInstances = computePatternInstances([1, 0, 0], [0, 1, 0], {
		direction1: resolved.direction1,
		quantity1: resolved.quantity1,
		spacing1: resolved.spacing1,
		direction2: resolved.direction2,
		quantity2: resolved.quantity2,
		spacing2: resolved.spacing2,
		suppression: resolved.suppression,
		suppressedIndices: resolved.suppressedIndices,
	}).filter(item => !item.suppressed);
	const instance = activeInstances[instanceIndex];
	if (!instance) return defaultBodyName(id);
	const base = project.bodyNames?.[sourceId] ?? projectDefaultBodyName(project, sourceId, parameterValues, new Set(seen), context, saved.id);
	const suffix = q1 > 1 && q2 > 1 ? `-${instance.i}-${instance.j}`
		: q1 > 1 ? `-${instance.i}`
		: `-${instance.j}`;
	return `${base}${suffix}`;
}

export function projectBodyName(
	project: Project,
	id: number,
	parameterValues: ReadonlyMap<string, number> = new Map(),
	context?: BodyNameContext,
): string {
	return project.bodyNames?.[id] ?? projectDefaultBodyName(project, id, parameterValues, new Set(), context);
}

export function numericFieldValue(field: HTMLInputElement, values: ReadonlyMap<string, number>): number {
	return validateNumber(numericValue(field.value, values),
		field.min ? Number(field.min) : undefined, field.max ? Number(field.max) : undefined,
		field.dataset.numericStep === '1');
}

export function controlExpression(field: HTMLInputElement): string | undefined {
	const text = field.value.trim();
	return text && !isNumericLiteral(text) ? text : undefined;
}
