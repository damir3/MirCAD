import { activeDimensions, dimensionId, validPipe, validShape, type PrimitiveDimension } from './primitives';
import { hasMoveMotion, validChamferParameters, validDraftAngle, validExtrudeDistances, validFilletParameters, validMoveVector, validPullDistance, validShellThickness, type Point3 } from './modelProtocol';
import { errorMessage, isNumericLiteral, numericValue } from './parameters';
import { revolutionAngles, type Feature } from './project';

interface NumericInput {
	id: string;
	assign: (value: number) => void;
	min?: number;
	max?: number;
}

function scalar<T extends object>(id: string, target: T, key: keyof T, min?: number, max?: number): NumericInput {
	return { id, assign: value => Object.assign(target, { [key]: value }), min, max };
}

function featureInputs(feature: Feature): NumericInput[] {
	switch (feature.kind) {
		case 'extrusion':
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
		case 'revolution':
			return feature.extent === 'full' ? [] : [
				scalar('revolve-angle', feature, 'angle', feature.direction === 'symmetric' ? 0 : -360, feature.direction === 'symmetric' ? undefined : 360),
				...(feature.direction === 'two' ? [scalar('revolve-angle-2', feature, 'angle2', -360, 360)] : []),
			];
		case 'primitive': {
			const shape = feature.shape;
			const dimensions = activeDimensions(shape.type, shape.type === 'coil' ? shape.coilType : 'revolution_pitch', 'solid')
				.map(key => scalar(dimensionId(key), shape as typeof shape & Record<PrimitiveDimension, number>, key));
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
		default: return [];
	}
}

export function featureInputIds(feature: Feature): string[] {
	return featureInputs(feature).map(field => field.id);
}

function invalidDimensions(feature: Feature): string | undefined {
	switch (feature.kind) {
		case 'primitive': return validShape(feature.shape) ? undefined : 'Invalid primitive dimensions.';
		case 'pipe': return validPipe(feature.diameter, feature.wall) ? undefined : 'Invalid Pipe dimensions.';
		case 'extrusion':
			if (!validExtrudeDistances(feature.depth, feature.direction === 'two' ? feature.depth2 ?? 0 : 0)) return 'Invalid extrusion distances.';
			break;
		case 'revolution':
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
			const label = document.getElementById(field.id)?.closest('.inspector-param-row')?.querySelector('.inspector-param-label')?.textContent ?? field.id;
			return { feature, error: `${label} (${expression}): ${errorMessage(error)}` };
		}
	}
	const error = invalidDimensions(resolved);
	return error ? { feature, error } : { feature: resolved };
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
