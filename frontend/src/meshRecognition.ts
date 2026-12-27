import type { MeshReference } from './meshReference';
import { exactTolerance, MeshRegions, type MeshRegion, type MeshTopology, type RegionFeatures } from './meshRegion';
import { ScanRegions } from './meshScan';

/** Finds the surfaces that a mesh stands for. `scale` is the millimeters in a unit of the mesh. */
export interface RegionFinder {
	/** The surface that a triangle is on. */
	at(triangle: number, scale?: number): MeshRegion;
	/** What a surface has to offer besides itself, in the coordinates of the mesh. */
	features(region: MeshRegion, scale?: number): RegionFeatures;
}

/** How near a mesh is to what it stands for. */
export interface MeshAccuracy {
	/** What is this near to a surface or curve is on it, in millimeters. */
	tolerance: number;
	/** How far vertices stray, in units of the mesh; 0 when they are where they should be. */
	noise: number;
}

/** A tolerance that takes in nearly all of the noise. */
const deviations = 4;
/** Above this, in millimeters, a mesh is not exact, whatever it looks like. */
const maxExactTolerance = 0.04;

/** The tolerance for a mesh with this much noise, both in millimeters. */
export function defaultTolerance(noise: number): number {
	if (!(noise > 0)) return exactTolerance;
	const digit = 10 ** (Math.floor(Math.log10(noise * deviations)) - 1);
	return Math.max(exactTolerance, Number((Math.ceil(noise * deviations / digit) * digit).toPrecision(2)));
}

/** How to read a mesh: by the noise that was found in it, unless the user has set another tolerance. */
export function meshAccuracy(noise: number, scale: number, tolerance?: number): MeshAccuracy {
	if (tolerance === undefined) return { tolerance: defaultTolerance(noise * scale), noise };
	// A tolerance below the noise says that what looks like noise is shape.
	const scan = tolerance > (noise ? noise * scale : maxExactTolerance);
	return { tolerance, noise: scan ? noise || tolerance / deviations / scale : 0 };
}

export const referenceAccuracy = ({ scale, tolerance }: Pick<MeshReference, 'scale' | 'tolerance'>, noise: number) => meshAccuracy(noise, scale, tolerance);

export function findRegions(mesh: MeshTopology, { tolerance, noise }: MeshAccuracy): RegionFinder {
	return noise ? new ScanRegions(mesh, noise, tolerance) : new MeshRegions(mesh, tolerance);
}
