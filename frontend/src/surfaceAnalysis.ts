import type { CurvedMesh, Seam } from './modelProtocol';

export type CurvatureMeasure = 'gaussian' | 'mean' | 'maximum' | 'minimum';

/** How smoothly two faces meet: apart, at an angle, tangent, or with one curvature. */
export type SeamClass = 'gap' | 'g0' | 'g1' | 'g2';
export const seamClasses: readonly SeamClass[] = ['gap', 'g0', 'g1', 'g2'];

/** What still counts as none: mm, degrees and 1/mm. */
export interface SeamTolerances {
	gap: number;
	angle: number;
	curvature: number;
}

export function seamClass(seam: Pick<Seam, 'gap' | 'angle' | 'curvature'>, tolerances: SeamTolerances): SeamClass {
	if (seam.gap.value > tolerances.gap) return 'gap';
	if (seam.angle.value > tolerances.angle) return 'g0';
	return seam.curvature.value > tolerances.curvature ? 'g1' : 'g2';
}

/** The measure that keeps a seam from being smoother. */
export function seamFlaw(seam: Seam, grade: SeamClass): Seam['gap'] {
	return grade === 'gap' ? seam.gap : grade === 'g0' ? seam.angle : seam.curvature;
}

export const seamKey = (seam: Seam): string => `${seam.bodies.join()}:${seam.edges.join()}`;

export interface GradedSeam {
	seam: Seam;
	key: string;
	grade: SeamClass;
}

/** The seams with their classes, the roughest first. */
export function gradeSeams(seams: readonly Seam[], tolerances: SeamTolerances): GradedSeam[] {
	return seams
		.map(seam => ({ seam, key: seamKey(seam), grade: seamClass(seam, tolerances) }))
		.sort((a, b) => seamClasses.indexOf(a.grade) - seamClasses.indexOf(b.grade)
			|| seamFlaw(b.seam, b.grade).value - seamFlaw(a.seam, a.grade).value);
}

/** One measure of curvature from the two principal ones, the larger first. */
export function curvatureValue(measure: CurvatureMeasure, larger: number, smaller: number): number {
	switch (measure) {
		case 'gaussian': return larger * smaller;
		case 'mean': return (larger + smaller) / 2;
		case 'maximum': return larger;
		case 'minimum': return smaller;
	}
}

/** Below this a curvature is that of a flat face with noise. */
const flat = 1e-7;

/**
 * The value that gets the full color: most of the curved places stay below it, so that one sharp
 * spot does not wash out the rest. Zero when nothing is curved.
 */
export function curvatureRange(meshes: readonly Pick<CurvedMesh, 'curvatures'>[], measure: CurvatureMeasure): number {
	const values: number[] = [];
	for (const { curvatures } of meshes) {
		for (let index = 0; index < curvatures.length; index += 2) {
			const value = Math.abs(curvatureValue(measure, curvatures[index], curvatures[index + 1]));
			// The kernel marks a curvature it cannot tell with a huge number.
			if (value > flat && value < 1e9) values.push(value);
		}
	}
	if (!values.length) return 0;
	const sorted = Float64Array.from(values).sort();
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))];
}
