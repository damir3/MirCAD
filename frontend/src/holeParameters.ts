import type { EdgeKey, HoleStep, Point3, SketchPlane } from './modelProtocol';
import type { HoleFeature } from './project';
import type { Coordinates } from './sketchProtocol';
import type { SnapPointReference } from './construction';

export type HoleSketchPoint = Extract<SnapPointReference, { kind: 'sketchPoint' }>;
export type HoleCenterReference = HoleSketchPoint | Extract<SnapPointReference, { kind: 'faceCenter' | 'faceAxisCenter' }>
	| (Extract<SnapPointReference, { kind: 'edgePoint' }> & { at: 'center' });

export function isHoleCenter(reference: SnapPointReference | undefined): reference is HoleCenterReference {
	if (!reference || reference.kind === 'facePoint') return false;
	if (reference.kind === 'edgePoint') return reference.at === 'center';
	if (reference.kind !== 'sketchPoint') return true;
	try {
		const sample: unknown = JSON.parse(reference.sample);
		if (!Array.isArray(sample)) return false;
		const [kind, id, at] = sample;
		return kind === 'point' || (kind === 'curve' && (at === 'center'
			|| (typeof id === 'string' && !id.startsWith('projection:') && (at === 'start' || at === 'end'))));
	} catch {
		return false;
	}
}

export function holeCenterKey(point: HoleCenterReference): string {
	// Sketch-based Hole wall and rim names already use this point key in saved projects.
	return point.kind === 'sketchPoint' ? JSON.stringify([point.id, point.sample]) : JSON.stringify(point);
}
export type HoleFit = 'close' | 'normal' | 'loose';
export interface HoleReference {
	edge: EdgeKey;
	normal: Coordinates;
	distance: number;
}

export type HolePlacement =
	| { kind: 'face'; center: Coordinates; references: HoleReference[]; point?: HoleCenterReference }
	| { kind: 'points'; points: HoleCenterReference[] };

export function holeCenterReferences(position: HolePlacement): readonly HoleCenterReference[] {
	return position.kind === 'points' ? position.points : position.point ? [position.point] : [];
}

export interface HoleSettings {
	holeType: 'simple' | 'counterbore' | 'countersink';
	tapType: 'plain' | 'clearance' | 'tapped';
	extent: 'distance' | 'through';
	drillPoint: 'flat' | 'angle';
	diameter: number;
	depth: number;
	tipAngle: number;
	counterboreDiameter: number;
	counterboreDepth: number;
	countersinkDiameter: number;
	countersinkAngle: number;
	size: number;
	fit: HoleFit;
	pitch: number;
	overrideDiameter: boolean;
	fullThreadDepth: boolean;
	threadDepth: number;
}

export const defaultHoleSettings: HoleSettings = {
	holeType: 'simple', tapType: 'plain', extent: 'distance', drillPoint: 'flat',
	diameter: 5, depth: 10, tipAngle: 118, counterboreDiameter: 10, counterboreDepth: 3,
	countersinkDiameter: 10, countersinkAngle: 90, size: 6, fit: 'normal', pitch: 1,
	overrideDiameter: false, fullThreadDepth: true, threadDepth: 6,
};

type MetricSize = {
	size: number;
	clearance: Record<HoleFit, number>;
	threads: readonly (readonly [pitch: number, drill: number])[];
};

// ISO 273 clearance diameters. Cutting tap drills from Gühring and Thürmer Tools.
const metricSizes: readonly [number, number, number, number, MetricSize['threads']][] = [
	[2, 2.2, 2.4, 2.6, [[0.4, 1.6]]],
	[2.5, 2.7, 2.9, 3.1, [[0.45, 2.05]]],
	[3, 3.2, 3.4, 3.6, [[0.5, 2.5], [0.35, 2.65]]],
	[4, 4.3, 4.5, 4.8, [[0.7, 3.3], [0.5, 3.5]]],
	[5, 5.3, 5.5, 5.8, [[0.8, 4.2], [0.5, 4.5]]],
	[6, 6.4, 6.6, 7, [[1, 5], [0.75, 5.25]]],
	[8, 8.4, 9, 10, [[1.25, 6.8], [1, 7], [0.75, 7.25]]],
	[10, 10.5, 11, 12, [[1.5, 8.5], [1.25, 8.75], [1, 9], [0.75, 9.25]]],
	[12, 13, 13.5, 14.5, [[1.75, 10.2], [1.5, 10.5], [1.25, 10.75], [1, 11]]],
	[14, 15, 15.5, 16.5, [[2, 12], [1.5, 12.5], [1, 13]]],
	[16, 17, 17.5, 18.5, [[2, 14], [1.5, 14.5], [1, 15]]],
];

export const holeMetricCatalog: readonly MetricSize[] = metricSizes.map(([size, close, normal, loose, threads]) => ({
	size, clearance: { close, normal, loose }, threads,
}));

export function readHoleSettings(raw: Record<string, unknown>): HoleSettings {
	const enumValue = <T extends string>(value: unknown, choices: readonly T[]): T => {
		const choice = choices.find(candidate => candidate === value);
		if (!choice) throw new Error('Invalid Hole setting.');
		return choice;
	};
	const number = (value: unknown): number => {
		if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid Hole dimension.');
		return value;
	};
	const bool = (value: unknown): boolean => {
		if (typeof value !== 'boolean') throw new Error('Invalid Hole setting.');
		return value;
	};
	return {
		holeType: enumValue(raw.holeType, ['simple', 'counterbore', 'countersink']),
		tapType: enumValue(raw.tapType, ['plain', 'clearance', 'tapped']),
		extent: enumValue(raw.extent, ['distance', 'through']),
		drillPoint: enumValue(raw.drillPoint, ['flat', 'angle']),
		diameter: number(raw.diameter), depth: number(raw.depth), tipAngle: number(raw.tipAngle),
		counterboreDiameter: number(raw.counterboreDiameter), counterboreDepth: number(raw.counterboreDepth),
		countersinkDiameter: number(raw.countersinkDiameter), countersinkAngle: number(raw.countersinkAngle),
		size: number(raw.size), pitch: number(raw.pitch), fit: enumValue(raw.fit, ['close', 'normal', 'loose']),
		overrideDiameter: bool(raw.overrideDiameter), fullThreadDepth: bool(raw.fullThreadDepth), threadDepth: number(raw.threadDepth),
	};
}

export function holeDiameter(settings: HoleSettings): number {
	const metric = holeMetricCatalog.find(entry => entry.size === settings.size);
	if (settings.tapType === 'plain' || (settings.tapType === 'clearance' && settings.overrideDiameter)) return settings.diameter;
	if (settings.tapType === 'clearance') return metric?.clearance[settings.fit] ?? NaN;
	return metric?.threads.find(([pitch]) => pitch === settings.pitch)?.[1] ?? NaN;
}

export const holeNumericFields = {
	diameter: 'hole-diameter', depth: 'hole-depth', tipAngle: 'hole-tip-angle',
	counterboreDiameter: 'hole-counterbore-diameter', counterboreDepth: 'hole-counterbore-depth',
	countersinkDiameter: 'hole-countersink-diameter', countersinkAngle: 'hole-countersink-angle',
	threadDepth: 'hole-thread-depth',
} as const;

export type HoleNumericField = keyof typeof holeNumericFields;

export function activeHoleFields(settings: HoleSettings): HoleNumericField[] {
	const { holeType, tapType, extent, drillPoint, overrideDiameter, fullThreadDepth } = settings;
	return [
		...(tapType === 'plain' || (tapType === 'clearance' && overrideDiameter) ? ['diameter'] as const : []),
		...(extent === 'distance' ? ['depth'] as const : []),
		...(extent === 'distance' && drillPoint === 'angle' ? ['tipAngle'] as const : []),
		...(holeType === 'counterbore' ? ['counterboreDiameter', 'counterboreDepth'] as const : []),
		...(holeType === 'countersink' ? ['countersinkDiameter', 'countersinkAngle'] as const : []),
		...(tapType === 'tapped' && !fullThreadDepth ? ['threadDepth'] as const : []),
	];
}

export function holeSeatDepth(settings: HoleSettings): number {
	if (settings.holeType === 'counterbore') return settings.counterboreDepth;
	if (settings.holeType === 'countersink') {
		return (settings.countersinkDiameter - holeDiameter(settings)) / (2 * Math.tan(settings.countersinkAngle * Math.PI / 360));
	}
	return 0;
}

export function holeTipHeight(settings: HoleSettings): number {
	return settings.extent === 'distance' && settings.drillPoint === 'angle'
		? holeDiameter(settings) / (2 * Math.tan(settings.tipAngle * Math.PI / 360)) : 0;
}

export function holeError(settings: HoleSettings): string | undefined {
	const size = (value: number) => Number.isFinite(value) && value >= 1e-6 && value <= 1e6;
	const angle = (value: number) => value > 0 && value < 180;
	const diameter = holeDiameter(settings);
	if (!size(diameter)) return 'Enter a positive diameter or select a valid metric size.';
	if (settings.extent === 'distance' && !size(settings.depth)) return 'Enter a positive Hole depth.';
	if (settings.extent === 'distance' && settings.drillPoint === 'angle'
		&& (!angle(settings.tipAngle) || !size(holeTipHeight(settings)))) return 'Enter a Tip Angle between 0° and 180° that produces a valid drill point.';
	const seatDepth = holeSeatDepth(settings);
	if (settings.holeType === 'countersink' && (!size(settings.countersinkDiameter) || !angle(settings.countersinkAngle))) {
		return 'Enter a positive countersink diameter and an angle between 0° and 180°.';
	}
	if (settings.holeType === 'counterbore' && (!size(settings.counterboreDiameter) || settings.counterboreDiameter <= diameter)) {
		return 'Counterbore diameter must be larger than the Hole diameter.';
	}
	if (settings.holeType !== 'simple' && (!size(seatDepth) || (settings.extent === 'distance' && seatDepth >= settings.depth))) {
		return 'The entry seat must have a positive depth and fit within the Hole.';
	}
	if (settings.tapType === 'tapped' && !settings.fullThreadDepth
		&& (!size(settings.threadDepth) || (settings.extent === 'distance' && settings.threadDepth > settings.depth - seatDepth))) {
		return 'Thread depth must fit within the full-diameter portion of the Hole.';
	}
}

export function holeStep(feature: HoleFeature, resolve: (point: HoleCenterReference) => Point3 | undefined): HoleStep | undefined {
	const { kind, id, target, face, settings } = feature;
	let position: HoleStep['position'];
	if (feature.position.kind === 'face') {
		const { center, references, point } = feature.position;
		const anchor = point && resolve(point);
		if (point && !anchor) return;
		position = { kind: 'face', center, references, ...(anchor ? { anchor } : {}) };
	} else {
		const sites = [];
		for (const reference of feature.position.points) {
			const point = resolve(reference);
			if (!point) return;
			sites.push({ key: holeCenterKey(reference), point });
		}
		position = { kind: 'points', sites };
	}
	const seat: HoleStep['seat'] = settings.holeType === 'counterbore'
		? { kind: 'counterbore', diameter: settings.counterboreDiameter, depth: settings.counterboreDepth }
		: settings.holeType === 'countersink'
			? { kind: 'countersink', diameter: settings.countersinkDiameter, angle: settings.countersinkAngle }
			: { kind: 'simple' };
	return { kind, id, target, face, position, seat, diameter: holeDiameter(settings),
		depth: settings.extent === 'distance' ? settings.depth : null,
		tipAngle: settings.extent === 'distance' && settings.drillPoint === 'angle' ? settings.tipAngle : null,
		threadDepth: settings.tapType === 'tapped' && !settings.fullThreadDepth ? settings.threadDepth : null };
}

export function holeLocalPoint(frame: SketchPlane, point: Point3): Coordinates {
	const [x, y, z] = point.map((value, index) => value - frame.origin[index]);
	const project = (axis: Point3) => x * axis[0] + y * axis[1] + z * axis[2];
	return [project(frame.x_dir), project(frame.y_dir)];
}

export function holeReferenceNormal(a: Coordinates, b: Coordinates, toward: Coordinates): Coordinates {
	const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
	const x = (a[1] - b[1]) / length, y = (b[0] - a[0]) / length;
	return x * toward[0] + y * toward[1] < 0 ? [-x, -y] : [x, y];
}
