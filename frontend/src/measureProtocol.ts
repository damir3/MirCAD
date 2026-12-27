import type { MeshPointInput } from './meshInputs';
import type { EdgeKey, EdgePick, FacePick, Point3 } from './modelProtocol';

export type MeasurePick =
	| ({ kind: 'vertex'; end: boolean } & EdgePick)
	| ({ kind: 'edge' } & EdgePick)
	| ({ kind: 'face' } & FacePick)
	| { kind: 'point'; point: Point3 }
	| { kind: 'body'; body: number };

export type MeasureTarget = Exclude<MeasurePick, { kind: 'point' }>
	| { kind: 'construction'; id: number }
	| MeshPointInput
	| { kind: 'center'; body: number; index: number; key: EdgeKey | null };

/** A body of an assembly placed where its component stands: a body record's index, and 16 numbers of a column-major matrix. */
export interface MeasurePlacement {
	body: number;
	pose: number[];
}

/** Points use assembly coordinates. Faces and edges use indices in the placed body's record. */
export type PlacedMeasurePick =
	| { kind: 'point'; point: Point3 }
	| { kind: 'body'; body: number }
	| { kind: 'face'; body: number; face: number }
	| { kind: 'edge'; body: number; edge: number }
	| { kind: 'vertex'; body: number; edge: number; end: boolean };

export type MeasureFilter = 'auto' | 'center' | 'vertex' | 'edge' | 'face' | 'body';

export interface MeasureItem {
	position: Point3 | null;
	length: number | null;
	area: number | null;
	outerPerimeter: MeasurePerimeter | null;
	innerPerimeters: MeasurePerimeter[];
	radius: number | null;
	arcAngle: MeasureAngle | null;
	volume: number | null;
	/** Of a body filled evenly. */
	centerOfMass: Point3 | null;
	anchor: Point3 | null;
	span: [Point3, Point3] | null;
	radial: [Point3, Point3] | null;
}

export interface MeasurePerimeter {
	length: number;
	anchor: Point3 | null;
}

export interface MeasureDistance {
	value: number;
	from: Point3;
	to: Point3;
}

export interface MeasureAngle {
	value: number;
	origin: Point3;
	directions: [Point3, Point3];
	middle: Point3 | null;
}

export interface MeasureReport {
	items: MeasureItem[];
	minimum: MeasureDistance | null;
	centerDistance: MeasureDistance | null;
	centerKind: 'centers' | 'axes' | 'axisCenter' | null;
	angle: MeasureAngle | null;
}

export interface MeasureAnnotation {
	label: string;
	point?: Point3;
	line?: readonly [Point3, Point3];
	angle?: MeasureAngle;
	axes?: readonly [Point3, Point3];
}

const dimensions = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false });
const angles = new Intl.NumberFormat('en', { maximumFractionDigits: 2, useGrouping: false });

export type MeasureUnit = 'mm' | 'cm²' | 'cm³' | '°';

export function measureValue(value: number, unit: MeasureUnit = 'mm'): string {
	const angular = unit === '°';
	const rounded = Math.abs(value) < (angular ? 0.005 : 0.0005) ? 0 : value;
	const label = (angular ? angles : dimensions).format(rounded);
	return unit === '°' ? label + unit : label + ' ' + unit;
}

/** The mass in g, or in kg from a kilogram up, of a volume in mm³ and a density in g/cm³. */
export function measureMass(volume: number, density: number): string {
	const grams = volume * density / 1000;
	return grams >= 1000 ? `${dimensions.format(grams / 1000)} kg` : `${dimensions.format(grams)} g`;
}
