/** The groove a timing belt's tooth sits in, mm and degrees, as the kernel takes it (src/gear/pulley.rs). */
export interface BeltGroove {
	pitch: number;
	/** How far the belt's pitch line runs outside the pulley's outside circle. */
	pitchLine: number;
	/** From the outside circle to the groove's bottom. */
	depth: number;
	tipRadius: number;
	sides:
		/** Straight sides, each at an angle from the groove's middle line, over a flat bottom. */
		| { type: 'straight'; angle: number; width: number; widthAt: 'top' | 'bottom'; rootRadius: number }
		/** Straight sides that touch a round bottom and meet the outside circle this wide apart. */
		| { type: 'round'; radius: number; width: number }
		/** Arcs centered on the outside circle, this far past the groove's middle, over a round bottom. */
		| { type: 'arcs'; radius: number; offset: number };
}

type GrooveShape = Omit<BeltGroove, 'pitch' | 'pitchLine'>;

interface BeltProfile {
	label: string;
	pitch: number;
	pitchLine: number;
	groove: GrooveShape;
	/** A tighter groove for pulleys of up to 20 teeth. */
	smallGroove?: GrooveShape;
	/** The belt's tooth, as the groove it would fill in a straight rack: here the tip radius rounds the tooth's root. */
	tooth: GrooveShape;
	/** From the teeth's tips to the belt's back. */
	thickness: number;
	/** The fewest teeth of a standard pulley, where that is more than 10. */
	minTeeth?: number;
}

/** ISO 5294:1989, table 2: the width is that of the bottom. */
const inch = (width: number, depth: number, angle: number, rootRadius: number, tipRadius: number): GrooveShape =>
	({ depth, tipRadius, sides: { type: 'straight', angle, width, widthAt: 'bottom', rootRadius } });
/** DIN 7721-2: the width is that at the outside circle. */
const metric = (width: number, depth: number, rootRadius: number, tipRadius: number): GrooveShape =>
	({ depth, tipRadius, sides: { type: 'straight', angle: 25, width, widthAt: 'top', rootRadius } });
/** JB/T 7512.2-1994. */
const htd = (depth: number, radius: number, width: number, tipRadius: number): GrooveShape =>
	({ depth, tipRadius, sides: { type: 'round', radius, width } });
/** The belt tooth of the Gates Unitta catalog. The real groove is an involute of the same depth, whose sizes Gates does not
 * publish: here it is the tooth's own shape, with no play but 0.01 mm under the tip of GT2 2 mm. */
const gt = (depth: number, radius: number, offset: number, tipRadius: number): GrooveShape =>
	({ depth, tipRadius, sides: { type: 'arcs', radius, offset } });

/** A straight-sided tooth: its width at the root, its height, and the radii of its tip and of its root. */
const flat = (angle: number, width: number, height: number, tip: number, root: number): GrooveShape =>
	({ depth: height, tipRadius: root, sides: { type: 'straight', angle, width, widthAt: 'top', rootRadius: tip } });

/**
 * Timing belts. The pitch lines of the inch, HTD and GT belts are those of ISO 5294, JB/T 7512.2 and SDP/SI. The T
 * pulleys of all makers are slightly larger than their belts' nominal pitch line gives, and the values here make
 * the outside diameters of the makers' tables.
 *
 * The teeth of the inch belts are those of ISO 5296:2012, of the HTD belts those of JB/T 7512.1-1994 (their sides meet the
 * root as wide apart as there and touch the round tip), and of the T belts those of the Optibelt and HPC catalogs, which
 * leave out the radii: these are the ones of the pulleys' grooves. The thicknesses are from the same sources and from the
 * tables of Gates and Pfeifer; those of rubber belts differ by a few tenths between makers.
 */
export const beltProfiles = {
	gt2_1_5m: { label: 'GT2 1.5 mm', pitch: 1.5, pitchLine: 0.23, groove: gt(0.56, 0.76, 0.31, 0.12),
		tooth: gt(0.56, 0.76, 0.31, 0.12), thickness: 1 },
	gt2_2m: { label: 'GT2 2 mm', pitch: 2, pitchLine: 0.254, groove: gt(0.76, 1, 0.4, 0.15),
		tooth: gt(0.75, 1, 0.4, 0.15), thickness: 1.38 },
	gt2_3m: { label: 'GT2 3 mm', pitch: 3, pitchLine: 0.381, groove: gt(1.14, 1.52, 0.61, 0.25),
		tooth: gt(1.14, 1.52, 0.61, 0.25), thickness: 2.41 },
	gt2_5m: { label: 'GT2 5 mm', pitch: 5, pitchLine: 0.5715, groove: gt(1.93, 2.54, 1.03, 0.51),
		tooth: gt(1.93, 2.54, 1.03, 0.51), thickness: 3.81 },
	htd_3m: { label: 'HTD 3M', pitch: 3, pitchLine: 0.381, groove: htd(1.28, 0.91, 1.9, 0.3),
		tooth: htd(1.22, 0.87, 1.78, 0.27), thickness: 2.4 },
	htd_5m: { label: 'HTD 5M', pitch: 5, pitchLine: 0.572, groove: htd(2.16, 1.56, 3.25, 0.5),
		tooth: htd(2.06, 1.49, 3.05, 0.42), thickness: 3.8 },
	htd_8m: { label: 'HTD 8M', pitch: 8, pitchLine: 0.686, groove: htd(3.54, 2.57, 5.35, 0.8),
		tooth: htd(3.38, 2.46, 5.15, 0.7), thickness: 6 },
	htd_14m: { label: 'HTD 14M', pitch: 14, pitchLine: 1.397, groove: htd(6.2, 4.65, 9.8, 1.4),
		tooth: htd(6.02, 4.5, 9.4, 1.28), thickness: 10 },
	t2_5: { label: 'T2.5', pitch: 2.5, pitchLine: 0.26, groove: metric(1.83, 1, 0.2, 0.3), smallGroove: metric(1.75, 0.75, 0.2, 0.3),
		tooth: flat(20, 1.5, 0.7, 0.2, 0.2), thickness: 1.3 },
	t5: { label: 'T5', pitch: 5, pitchLine: 0.42, groove: metric(3.32, 1.95, 0.4, 0.6), smallGroove: metric(2.96, 1.25, 0.4, 0.6),
		tooth: flat(20, 2.65, 1.2, 0.4, 0.4), thickness: 2.2 },
	t10: { label: 'T10', pitch: 10, pitchLine: 0.93, groove: metric(6.57, 3.4, 0.6, 0.8), smallGroove: metric(6.02, 2.6, 0.6, 0.8),
		tooth: flat(20, 5.3, 2.5, 0.6, 0.6), thickness: 4.5 },
	mxl: { label: 'MXL', pitch: 2.032, pitchLine: 0.254, groove: inch(0.84, 0.69, 20, 0.25, 0.13),
		tooth: flat(20, 1.14, 0.51, 0.13, 0.13), thickness: 1.14 },
	xxl: { label: 'XXL', pitch: 3.175, pitchLine: 0.254, groove: inch(0.96, 0.84, 25, 0.35, 0.3),
		tooth: flat(25, 1.73, 0.76, 0.3, 0.2), thickness: 1.52 },
	xl: { label: 'XL', pitch: 5.08, pitchLine: 0.254, groove: inch(1.32, 1.65, 25, 0.41, 0.64),
		tooth: flat(25, 2.57, 1.27, 0.38, 0.38), thickness: 2.3 },
	l: { label: 'L', pitch: 9.525, pitchLine: 0.381, groove: inch(3.05, 2.67, 20, 1.19, 1.17),
		tooth: flat(20, 4.65, 1.91, 0.51, 0.51), thickness: 3.6 },
	h: { label: 'H', pitch: 12.7, pitchLine: 0.686, groove: inch(4.19, 3.05, 20, 1.6, 1.6),
		tooth: flat(20, 6.12, 2.29, 1.02, 1.02), thickness: 4.3, minTeeth: 14 },
	xh: { label: 'XH', pitch: 22.225, pitchLine: 1.397, groove: inch(7.9, 7.14, 20, 1.98, 2.39),
		tooth: flat(20, 12.57, 6.35, 1.19, 1.57), thickness: 11.2, minTeeth: 18 },
	xxh: { label: 'XXH', pitch: 31.75, pitchLine: 1.524, groove: inch(12.17, 10.31, 20, 3.96, 3.18),
		tooth: flat(20, 19.05, 9.53, 1.52, 2.29), thickness: 15.7, minTeeth: 18 },
} satisfies Record<string, BeltProfile>;

export type BeltId = keyof typeof beltProfiles;

export const beltGroups: readonly (readonly [string, readonly BeltId[]])[] = [
	['GT', ['gt2_1_5m', 'gt2_2m', 'gt2_3m', 'gt2_5m']],
	['HTD', ['htd_3m', 'htd_5m', 'htd_8m', 'htd_14m']],
	['Metric T', ['t2_5', 't5', 't10']],
	['Inch (ISO 5294)', ['mxl', 'xxl', 'xl', 'l', 'h', 'xh', 'xxh']],
];

export function beltProfile(id: BeltId): BeltProfile {
	return beltProfiles[id];
}

export function beltGroove(id: BeltId, teeth: number): BeltGroove {
	const { pitch, pitchLine, groove, smallGroove } = beltProfile(id);
	return { pitch, pitchLine, ...(smallGroove && teeth <= 20 ? smallGroove : groove) };
}

/** The belt's tooth and thickness, as the kernel takes them (src/gear/belt.rs). */
export function beltTooth(id: BeltId): { beltTooth: BeltGroove; beltThickness: number } {
	const { pitch, pitchLine, tooth, thickness } = beltProfile(id);
	return { beltTooth: { pitch, pitchLine, ...tooth }, beltThickness: thickness };
}

/** How long a belt around two pulleys is, mm: from their pitch radii and the distance between their axes. */
export function beltLength(r1: number, r2: number, distance: number): number {
	const step = r2 - r1;
	return 2 * Math.sqrt(distance ** 2 - step ** 2) + Math.PI * (r1 + r2) + 2 * step * Math.asin(step / distance);
}

/** The distance between the axes of two pulleys, given by their teeth, in a belt of `teeth` teeth; or the fewest teeth
 * of a belt that goes around them without the pulleys touching. */
export function beltDistance(id: BeltId, teeth: number, pulleys: readonly [number, number]): { distance: number } | { least: number } {
	const { pitch } = beltProfile(id);
	const [r1, r2] = pulleys.map(count => count * pitch / (2 * Math.PI));
	const least = Math.ceil(beltLength(r1, r2, r1 + r2) / pitch);
	if (!(teeth >= least)) return { least };
	let low = r1 + r2, high = teeth * pitch / 2;
	for (let i = 0; i < 100; i++) {
		const middle = (low + high) / 2;
		if (beltLength(r1, r2, middle) < teeth * pitch) low = middle;
		else high = middle;
	}
	return { distance: (low + high) / 2 };
}
