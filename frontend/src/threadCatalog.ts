export const threadCatalogVersion = 1;

export const threadSeries = {
	iso_coarse: 'ISO Metric Coarse',
	iso_fine: 'ISO Metric Fine',
	unc: 'UNC',
	unf: 'UNF',
	unef: 'UNEF',
	bspp: 'BSPP (G)',
	bspt: 'BSPT (R / Rc / Rp)',
	npt: 'NPT',
	nptf: 'NPTF',
	npsm: 'NPSM',
	tr: 'ISO Trapezoidal',
	lead_screw: 'Lead Screw (multi-start Tr)',
	acme: 'ACME',
	buttress: 'Buttress (DIN 513)',
	knuckle: 'Knuckle (DIN 405)',
	ball_screw: 'Ball Screw (SFU)',
	pco: 'PET Bottle (PCO)',
	spi: 'Plastic Bottle and Jar (SPI)',
	gl: 'Glass Bottle (GL, DIN 168)',
} as const;

export type ThreadSeries = keyof typeof threadSeries;

export const threadSeriesGroups: readonly (readonly [string, readonly ThreadSeries[]])[] = [
	['Fasteners', ['iso_coarse', 'iso_fine', 'unc', 'unf', 'unef']],
	['Pipes', ['bspp', 'bspt', 'npt', 'nptf', 'npsm']],
	['Power and Motion', ['tr', 'lead_screw', 'acme', 'buttress', 'knuckle', 'ball_screw']],
	['Bottles and Jars', ['pco', 'spi', 'gl']],
];
type SingleThreadFit = 'basic' | 'custom' | '6g' | '6h' | '6G' | '6H' | '2A' | '3A' | '2B' | '3B';
export type ThreadFit = SingleThreadFit | `${'6H' | '6G'}/${'6g' | '6h'}` | `${'2B' | '3B'}/${'2A' | '3A'}`;

export interface ThreadProfile {
	/** From one ridge to the next. The lead is this times the starts. */
	pitch: number;
	starts?: number;
	depth: number;
	/** Slopes of a ridge's sides from the radial direction: the one that faces the start, then the other. */
	flanks: readonly [number, number];
	rootFlat?: number;
	rootRound?: number;
	/** Makes a ball groove of two arcs of rootRound, with centers this far beyond its middle. */
	archOffset?: number;
	/** Width of a raised ridge's crest between its unrounded corners. */
	crestFlat?: number;
	crestRound?: number;
	/** Adds a ridge to the wall instead of cutting a groove. */
	raised?: boolean;
	/** Of the wall: the crests, or the roots of a raised thread. */
	crestDiameter: number;
	blankDiameter: number;
	taper: number;
	gaugeOffset: number;
}

export interface ThreadEntry {
	id: string;
	label: string;
	series: ThreadSeries;
	internal: boolean;
	profile: ThreadProfile;
	/** Where the thread usually goes when it takes only a part of the wall. */
	extent?: { offset: number; length: number };
}

// ISO 261 size/pitch pairs, with the coarse pitch listed first for each size.
// The second value in each pair is the existing Hole tap drill.
export const metricThreadSizes: readonly (readonly [number, readonly (readonly [number, number?])[]])[] = [
	[2, [[0.4, 1.6]]], [2.5, [[0.45, 2.05]]], [3, [[0.5, 2.5], [0.35, 2.65]]],
	[4, [[0.7, 3.3], [0.5, 3.5]]], [5, [[0.8, 4.2], [0.5, 4.5]]],
	[6, [[1, 5], [0.75, 5.25]]], [8, [[1.25, 6.8], [1, 7], [0.75, 7.25]]],
	[10, [[1.5, 8.5], [1.25, 8.75], [1, 9], [0.75, 9.25]]],
	[12, [[1.75, 10.2], [1.5, 10.5], [1.25, 10.75], [1, 11]]],
	[14, [[2, 12], [1.5, 12.5], [1, 13]]], [16, [[2, 14], [1.5, 14.5], [1, 15]]],
	[18, [[2.5], [2], [1.5]]], [20, [[2.5], [2], [1.5]]], [22, [[2.5], [2], [1.5]]],
	[24, [[3], [2], [1.5]]], [27, [[3], [2], [1.5]]], [30, [[3.5], [3], [2]]],
	[33, [[3.5], [3], [2]]], [36, [[4], [3], [2]]], [42, [[4.5], [4], [3], [2]]],
	[48, [[5], [4], [3], [2]]], [56, [[5.5], [4], [3], [2]]], [64, [[6], [4], [3], [2]]],
];

// Nominal diameter (inches) and Unified pitch series (TPI), ASME B1.1.
const unifiedSizes: readonly (readonly [string, number, number, number, number?])[] = [
	['#2', .086, 56, 64], ['#4', .112, 40, 48], ['#6', .138, 32, 40], ['#8', .164, 32, 36],
	['#10', .190, 24, 32], ['#12', .216, 24, 28, 32],
	['1/4', .25, 20, 28, 32], ['5/16', .3125, 18, 24, 32], ['3/8', .375, 16, 24, 32],
	['7/16', .4375, 14, 20, 28], ['1/2', .5, 13, 20, 28], ['9/16', .5625, 12, 18, 24],
	['5/8', .625, 11, 18, 24], ['3/4', .75, 10, 16, 20], ['7/8', .875, 9, 14, 20],
	['1', 1, 8, 12, 20], ['1 1/8', 1.125, 7, 12, 18], ['1 1/4', 1.25, 7, 12, 18],
	['1 3/8', 1.375, 6, 12, 18], ['1 1/2', 1.5, 6, 12, 18],
];

// ISO 7-1 Table 1 / ISO 228-1. Nominal size, TPI, gauge major diameter, R gauge distance (mm).
const britishPipeSizes: readonly (readonly [string, number, number, number])[] = [
	['1/16', 28, 7.723, 4], ['1/8', 28, 9.728, 4], ['1/4', 19, 13.157, 6],
	['3/8', 19, 16.662, 6.4], ['1/2', 14, 20.955, 8.2], ['3/4', 14, 26.441, 9.5],
	['1', 11, 33.249, 10.4], ['1 1/4', 11, 41.910, 12.7], ['1 1/2', 11, 47.803, 12.7],
	['2', 11, 59.614, 15.9], ['2 1/2', 11, 75.184, 17.5], ['3', 11, 87.884, 20.6],
	['4', 11, 113.030, 25.4], ['5', 11, 138.430, 28.6], ['6', 11, 163.830, 28.6],
];

// ASME B1.20.1 Tables 2 and 6. Size, stock OD, TPI, L1 and external NPSM allowance (inches).
const americanPipeSizes: readonly (readonly [string, number, number, number, number?])[] = [
	['1/16', .3125, 27, .1600], ['1/8', .405, 27, .1615, .0011], ['1/4', .540, 18, .2278, .0013],
	['3/8', .675, 18, .2400, .0014], ['1/2', .840, 14, .3200, .0015], ['3/4', 1.050, 14, .3390, .0016],
	['1', 1.315, 11.5, .4000, .0017], ['1 1/4', 1.660, 11.5, .4200, .0018], ['1 1/2', 1.900, 11.5, .4200, .0018],
	['2', 2.375, 11.5, .4360, .0019], ['2 1/2', 2.875, 8, .6820, .0022], ['3', 3.500, 8, .7660, .0023],
	['3 1/2', 4, 8, .8210, .0023], ['4', 4.500, 8, .8440, .0023], ['5', 5.563, 8, .9370, .0024], ['6', 6.625, 8, .9585, .0024],
];

// ASME B1.20.3 Figure 2. Midpoints of the crest and root truncation limits, in inches.
const drysealTruncation: Readonly<Record<number, readonly [number, number]>> = {
	27: [.0026, .00435], 18: [.00345, .0052], 14: [.00345, .0052], 11.5: [.00435, .0065], 8: [.00605, .0082],
};

// Nominal diameter and pitch of ISO 2904 trapezoidal and DIN 513 buttress threads.
const powerSizes: readonly (readonly [number, number])[] = [
	[10, 2], [12, 3], [14, 3], [16, 4], [18, 4], [20, 4], [22, 5], [24, 5], [26, 5], [28, 5],
	[30, 6], [32, 6], [36, 6], [40, 7], [44, 7], [48, 8], [52, 8], [60, 9],
];

// Trapezoidal lead screws as they are sold: nominal diameter, pitch, and starts.
const leadScrewSizes: readonly (readonly [number, number, readonly number[]])[] = [
	[8, 2, [1, 2, 4]], [10, 2, [2, 4]], [12, 3, [2, 4]], [14, 3, [2]], [16, 4, [2, 4]], [20, 4, [2, 4]],
	[24, 5, [2]], [30, 6, [2]], [36, 6, [2]], [40, 7, [2]],
];

// DIN 405-1. Threads per inch, with the nominal diameters that have them.
const knuckleSizes: readonly (readonly [number, readonly number[]])[] = [
	[10, [8, 9, 10, 11, 12]], [8, [14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38]],
	[6, [40, 42, 44, 46, 48, 50, 52, 55, 58, 60, 62, 65, 68, 70, 72, 75, 78, 80, 85, 90, 95, 100]],
];

// SFU (DIN 69051) shafts: nominal diameter, lead, and ball diameter.
const ballScrewSizes: readonly (readonly [number, number, number])[] = [
	[12, 4, 2.5], [16, 4, 2.381], [16, 5, 3.175], [16, 10, 3.175], [20, 4, 2.381], [20, 5, 3.175], [20, 10, 3.175],
	[25, 4, 2.381], [25, 5, 3.175], [25, 10, 4.762], [32, 4, 2.381], [32, 5, 3.175], [32, 10, 6.35],
	[40, 5, 3.175], [40, 10, 6.35], [50, 10, 6.35], [63, 10, 6.35], [63, 20, 9.525], [80, 10, 6.35], [80, 20, 9.525],
];

// How far the circle of the ball centers is over the shaft diameter, by the ball. From makers' tables.
const ballCircleAllowance: Readonly<Record<number, number>> = { 2.381: 0.5, 2.5: 0.5, 3.175: 0.75, 4.762: 1, 6.35: 1.75, 9.525: 2.7 };

// SPI neck finishes: thread diameter T (mm), start of the thread S (mm), and TPI.
const spiSizes: Readonly<Record<number, readonly (readonly [number, number, number, number])[]>> = {
	400: [
		[18, 17.68, .94, 8], [20, 19.69, .94, 8], [22, 21.69, .94, 8], [24, 23.67, 1.17, 8], [28, 27.38, 1.17, 6],
		[30, 28.37, 1.17, 6], [33, 31.83, 1.17, 6], [35, 34.34, 1.17, 6], [38, 37.19, 1.17, 6], [40, 39.75, 1.17, 6],
		[43, 41.63, 1.17, 6], [45, 43.82, 1.17, 6], [48, 47.12, 1.17, 6], [51, 49.56, 1.17, 6], [53, 52.07, 1.17, 6],
		[58, 56.06, 1.17, 6], [60, 59.06, 1.17, 6], [63, 62.08, 1.17, 6], [66, 65.07, 1.17, 6], [70, 69.06, 1.17, 6],
		[75, 73.56, 1.17, 6], [77, 76.66, 1.52, 6], [83, 82.58, 1.52, 5], [89, 88.75, 1.52, 5], [100, 99.57, 1.52, 5],
		[110, 109.58, 1.52, 5], [120, 119.56, 1.52, 5],
	],
	410: [[18, 17.68, .94, 8], [20, 19.69, .94, 8], [22, 21.69, .94, 8], [24, 23.67, 1.17, 8], [28, 27.38, 1.17, 6]],
	415: [
		[13, 12.90, .94, 12], [15, 14.61, .94, 12], [18, 17.68, .94, 8], [20, 19.69, .94, 8], [22, 21.69, .94, 8],
		[24, 23.67, 1.17, 8], [28, 27.38, 1.17, 6], [33, 31.83, 1.17, 6],
	],
};
const spiTurns: Readonly<Record<number, number>> = { 400: 1, 410: 1.5, 415: 2 };
// Width of the ridge at its foot, by TPI. Its height is half of that.
const spiRidgeWidth: Readonly<Record<number, number>> = { 5: 3.05, 6: 2.39, 8: 2.13, 12: 1.14 };

// DIN 168-1. Nominal sizes, pitch, thread depth, crest radius, and what a cap adds to the diameter.
const glassSizes: readonly (readonly [readonly number[], number, number, number, number])[] = [
	[[8, 10, 12], 2, .7, .51, .1], [[14, 16], 2.5, .84, .62, .1], [[18, 20, 22], 3, 1.01, .74, .1], [[25], 3.5, 1.18, .86, .1],
	[[28], 3, 1.01, .74, .1], [[32, 36, 40, 45], 4, 1.35, .99, .15], [[50, 56], 4, 1.35, .99, .3],
	[[63, 70, 80, 90, 100, 112, 125], 5, 1.5, 1.1, .4],
];

const mmPerInch = 25.4;
const sides = [false, true] as const;

function entry(series: ThreadSeries, label: string, internal: boolean, profile: ThreadProfile): ThreadEntry {
	// Saved projects identify ISO threads by size and pitch under a single prefix.
	const prefix = series === 'iso_coarse' || series === 'iso_fine' ? 'iso' : series;
	return { id: `${prefix}:${label}`, label, series, internal, profile };
}

function parallelV(major: number, pitch: number, drill: number, internal: boolean, iso: boolean): ThreadProfile {
	const basicDepth = 5 * Math.sqrt(3) / 16 * pitch;
	return {
		pitch, flanks: [30, 30], taper: 0, gaugeOffset: 0,
		depth: !internal && iso ? 17 * Math.sqrt(3) / 48 * pitch : basicDepth,
		rootFlat: pitch * (internal ? 1 / 8 : iso ? 1 / 6 : 1 / 4),
		rootRound: !internal && iso ? pitch / (4 * Math.sqrt(3)) : undefined,
		crestDiameter: internal ? major - 2 * basicDepth : major,
		blankDiameter: internal ? drill : major,
	};
}

function britishPipe(series: 'bspp' | 'bspt', label: string, tpi: number, major: number, gauge: number, internal: boolean): ThreadEntry {
	const pitch = mmPerInch / tpi;
	const depth = 0.640327 * pitch;
	const rounding = 0.137329 * pitch;
	const crestDiameter = internal ? major - 2 * depth : major;
	const taper = series === 'bspt' && !label.startsWith('Rp') ? 1 / 16 : 0;
	return entry(series, label, internal, { pitch, depth, flanks: [27.5, 27.5], rootRound: rounding, crestRound: rounding,
		crestDiameter, blankDiameter: crestDiameter, taper, gaugeOffset: internal ? 0 : gauge });
}

function americanPipe(series: 'npt' | 'nptf' | 'npsm', size: string, od: number, tpi: number, l1: number, internal: boolean, allowance = 0): ThreadEntry {
	const pitch = mmPerInch / tpi;
	const gauge = l1 * mmPerInch;
	const pitchDiameter = (od - allowance) * mmPerInch - (0.05 * od + 1.1) * pitch + gauge / 16;
	const taper = series === 'npsm' ? 0 : 1 / 16;
	const sharp = pitch * Math.sqrt(3) / 2;
	let crestHeight = pitch * 0.4, rootHeight = crestHeight;
	if (series === 'npsm') {
		crestHeight = sharp * (internal ? 1 / 4 : 3 / 8);
		rootHeight = sharp * 3 / 8;
	} else if (series === 'nptf') {
		const [crest, root] = drysealTruncation[tpi];
		crestHeight = sharp / 2 - crest * mmPerInch;
		rootHeight = sharp / 2 - root * mmPerInch;
	}
	const depth = crestHeight + rootHeight;
	const crestDiameter = pitchDiameter + (internal ? -2 : 2) * crestHeight;
	const rootFlat = pitch / 2 - 2 * rootHeight / Math.sqrt(3);
	return entry(series, `${size}-${tpi} ${series.toUpperCase()}`, internal, { pitch, depth, flanks: [30, 30],
		rootFlat, crestDiameter, blankDiameter: internal ? crestDiameter : od * mmPerInch,
		taper, gaugeOffset: taper && !internal ? gauge : 0 });
}

const radians = (angle: number) => angle * Math.PI / 180;

function powerThread(series: 'tr' | 'lead_screw' | 'acme', label: string, major: number, pitch: number, internal: boolean, starts?: number): ThreadEntry {
	const flank = series === 'acme' ? 14.5 : 15;
	const depth = pitch / 2;
	const crestDiameter = internal ? major - pitch : major;
	return entry(series, label, internal, { pitch, starts, depth, flanks: [flank, flank], rootFlat: pitch / 2 - depth * Math.tan(radians(flank)),
		crestDiameter, blankDiameter: crestDiameter, taper: 0, gaugeOffset: 0 });
}

// DIN 513-1. The steep side takes the load of a screw that is pulled away from its start.
function buttress(major: number, pitch: number, internal: boolean): ThreadEntry {
	const crestDiameter = internal ? major - 1.5 * pitch : major;
	return entry('buttress', `S ${major}×${pitch}`, internal, { pitch, flanks: [30, 3],
		...(internal ? { depth: 0.75 * pitch, rootFlat: 0.26384 * pitch } : { depth: 0.86777 * pitch, rootRound: 0.12427 * pitch }),
		crestDiameter, blankDiameter: crestDiameter, taper: 0, gaugeOffset: 0 });
}

// DIN 405-1. The roundings of the roots and the crests meet the flanks and fill the pitch.
function knuckle(major: number, tpi: number, internal: boolean): ThreadEntry {
	const pitch = mmPerInch / tpi;
	const flank = radians(15);
	const both = (0.5 - 0.5 * Math.tan(flank)) / (Math.cos(flank) - Math.tan(flank) * (1 - Math.sin(flank))) * pitch;
	const rootRound = internal ? 0.25597 * pitch : both / 2;
	const crestDiameter = major - (internal ? 0.9 * pitch : 0);
	return entry('knuckle', `Rd ${major}×1/${tpi}`, internal, { pitch, depth: pitch / 2, flanks: [15, 15], rootRound, crestRound: both - rootRound,
		crestDiameter, blankDiameter: crestDiameter, taper: 0, gaugeOffset: 0 });
}

// A gothic arch that touches the ball at 45 degrees, with arcs of 0.54 of its diameter.
function ballScrew(diameter: number, lead: number, ball: number, internal: boolean): ThreadEntry {
	const rootRound = 0.54 * ball;
	const archOffset = (rootRound - ball / 2) * Math.SQRT1_2;
	const allowance = ballCircleAllowance[ball];
	const depth = Math.sqrt(rootRound ** 2 - archOffset ** 2) - archOffset - allowance / 2;
	const crestDiameter = diameter + (internal ? 2 * allowance : 0);
	return entry('ball_screw', `SFU ${diameter}${String(lead).padStart(2, '0')}`, internal, { pitch: lead, depth, flanks: [0, 0], rootRound, archOffset,
		crestDiameter, blankDiameter: crestDiameter, taper: 0, gaugeOffset: 0 });
}

type RidgeShape = Required<Pick<ThreadProfile, 'pitch' | 'depth' | 'flanks' | 'crestFlat'>> & Pick<ThreadProfile, 'crestRound'>;

function bottleThread(series: 'pco' | 'spi' | 'gl', label: string, internal: boolean, wall: number, shape: RidgeShape, offset: number, turns: number): ThreadEntry {
	const foot = shape.crestFlat + shape.depth * (Math.tan(radians(shape.flanks[0])) + Math.tan(radians(shape.flanks[1])));
	return { ...entry(series, label, internal, { ...shape, raised: true, crestDiameter: wall, blankDiameter: wall, taper: 0, gaugeOffset: 0 }),
		extent: { offset, length: Number((turns * shape.pitch + foot).toFixed(2)) } };
}

// ISBT neck finishes for 28 mm PET bottles, and the caps that go on them.
const petBottles = [
	bottleThread('pco', 'PCO 1881', false, 24.2, { pitch: 2.7, depth: 1.6, flanks: [20, 10], crestFlat: 0.8, crestRound: 0.4 }, 1.7, 650 / 360),
	bottleThread('pco', 'PCO 1881', true, 27.66, { pitch: 2.7, depth: 1.08, flanks: [20, 10], crestFlat: 1.08, crestRound: 0.4 }, 1.7, 650 / 360),
	bottleThread('pco', 'PCO 1810', false, 24.51, { pitch: 3.18, depth: 1.46, flanks: [20, 20], crestFlat: 1.04, crestRound: 0.64 }, 1.7, 2),
	bottleThread('pco', 'PCO 1810', true, 27.69, { pitch: 3.18, depth: 1.18, flanks: [20, 20], crestFlat: 1.08, crestRound: 0.64 }, 1.7, 2),
];

function plasticBottle(finish: number, size: number, major: number, start: number, tpi: number, internal: boolean): ThreadEntry {
	const width = spiRidgeWidth[tpi];
	return bottleThread('spi', `${size}-${finish}`, internal, internal ? major : major - width,
		{ pitch: mmPerInch / tpi, depth: width / 2, flanks: [30, 30], crestFlat: width * (1 - 1 / Math.sqrt(3)) }, start, spiTurns[finish]);
}

function glassBottle(label: string, major: number, pitch: number, depth: number, crestRound: number, allowance: number, internal: boolean): ThreadEntry {
	const flank = internal ? 15 : 30;
	// The rounding of the crest meets both flanks and leaves no flat.
	const crestFlat = 2 * crestRound * Math.tan(radians((90 - flank) / 2));
	return bottleThread('gl', label, internal, internal ? major + allowance : major - 2 * depth,
		{ pitch, depth, flanks: [flank, flank], crestFlat, crestRound }, 1, 1.5);
}

const catalog: readonly ThreadEntry[] = [
	...metricThreadSizes.flatMap(([major, pitches]) => pitches.flatMap(([pitch, drill], index) => {
		const series = index === 0 ? 'iso_coarse' : 'iso_fine';
		return sides.map(internal => entry(series, `M${major}×${pitch}`, internal,
			parallelV(major, pitch, drill ?? major - pitch, internal, true)));
	})),
	...unifiedSizes.flatMap(([size, diameter, coarse, fine, extraFine]) =>
		([['unc', coarse], ['unf', fine], ['unef', extraFine]] as const).flatMap(([series, tpi]) => {
			if (tpi === undefined) return [];
			const major = diameter * mmPerInch, pitch = mmPerInch / tpi;
			return sides.map(internal => entry(series, `${size}-${tpi} ${series.toUpperCase()}`, internal,
				parallelV(major, pitch, major - pitch, internal, false)));
		})),
	...britishPipeSizes.flatMap(([size, tpi, major, gauge]) => [
		...sides.map(internal => britishPipe('bspp', `G ${size}`, tpi, major, 0, internal)),
		britishPipe('bspt', `R ${size}`, tpi, major, gauge, false),
		britishPipe('bspt', `Rc ${size}`, tpi, major, gauge, true),
		britishPipe('bspt', `Rp ${size}`, tpi, major, 0, true),
	]),
	...americanPipeSizes.flatMap(([size, od, tpi, l1, allowance]) => sides.flatMap(internal => [
		americanPipe('npt', size, od, tpi, l1, internal),
		...(od <= 3.5 ? [americanPipe('nptf', size, od, tpi, l1, internal)] : []),
		...(allowance === undefined ? [] : [americanPipe('npsm', size, od, tpi, l1, internal, internal ? 0 : allowance)]),
	])),
	...[[8, 1.5] as const, ...powerSizes].flatMap(([major, pitch]) =>
		sides.map(internal => powerThread('tr', `Tr ${major}×${pitch}`, major, pitch, internal))),
	...leadScrewSizes.flatMap(([major, pitch, counts]) => counts.flatMap(starts => sides.map(internal =>
		powerThread('lead_screw', `Tr ${major}×${pitch * starts}${starts > 1 ? ` P${pitch}` : ''}`, major, pitch, internal, starts)))),
	...([['1/4', .25, 16], ['5/16', .3125, 14], ['3/8', .375, 12], ['1/2', .5, 10], ['5/8', .625, 8],
		['3/4', .75, 6], ['7/8', .875, 6], ['1', 1, 5], ['1 1/4', 1.25, 5], ['1 1/2', 1.5, 4], ['2', 2, 4]] as const)
		.flatMap(([size, major, tpi]) => sides.map(internal =>
			powerThread('acme', `${size}-${tpi} ACME`, major * mmPerInch, mmPerInch / tpi, internal))),
	...powerSizes.flatMap(([major, pitch]) => sides.map(internal => buttress(major, pitch, internal))),
	...knuckleSizes.flatMap(([tpi, sizes]) => sizes.flatMap(major => sides.map(internal => knuckle(major, tpi, internal)))),
	...ballScrewSizes.flatMap(([diameter, lead, ball]) => sides.map(internal => ballScrew(diameter, lead, ball, internal))),
	...petBottles,
	...Object.entries(spiSizes).flatMap(([finish, sizes]) => sizes.flatMap(([size, major, start, tpi]) =>
		sides.map(internal => plasticBottle(Number(finish), size, major, start, tpi, internal)))),
	...glassSizes.flatMap(([sizes, pitch, depth, crestRound, allowance]) => sizes.flatMap(size =>
		sides.map(internal => glassBottle(`GL ${size}`, size, pitch, depth, crestRound, allowance, internal)))),
];

export function threadEntries(series: ThreadSeries, internal: boolean): readonly ThreadEntry[] {
	return catalog.filter(entry => entry.series === series && entry.internal === internal);
}

export function threadMajorDiameter({ profile, internal }: ThreadEntry): number {
	// The wall is at the major diameter except in a tapped hole and on the neck of a bottle.
	return profile.crestDiameter + (internal !== Boolean(profile.raised) ? 2 * profile.depth : 0);
}

export function nearestThreadEntry(entries: readonly ThreadEntry[], diameter: number, match: 'stock' | 'major' = 'stock'): ThreadEntry | undefined {
	const distance = (entry: ThreadEntry) => {
		const major = Math.abs(threadMajorDiameter(entry) - diameter);
		return match === 'stock' && !entry.internal ? Math.min(major, Math.abs(entry.profile.blankDiameter - diameter)) : major;
	};
	return entries.reduce<ThreadEntry | undefined>((best, entry) =>
		!best || distance(entry) + 1e-8 < distance(best) ? entry : best, undefined);
}

export function threadEntry(id: string, internal: boolean): ThreadEntry | undefined {
	return catalog.find(entry => entry.id === id && entry.internal === internal);
}

export function threadEntryForWall(id: string, internal: boolean): ThreadEntry | undefined {
	const exact = threadEntry(id, internal);
	if (exact || !id.startsWith('bspt:')) return exact;
	const paired = internal ? id.replace(/^bspt:R /, 'bspt:Rc ') : id.replace(/^bspt:R[cp] /, 'bspt:R ');
	return threadEntry(paired, internal);
}

export function threadFits(series: ThreadSeries, internal: boolean, mixed = false): readonly ThreadFit[] {
	if (series === 'iso_coarse' || series === 'iso_fine') {
		if (mixed) return ['basic', '6H/6g', '6H/6h', '6G/6g', '6G/6h', 'custom'];
		return internal ? ['basic', '6H', '6G', 'custom'] : ['basic', '6g', '6h', 'custom'];
	}
	if (series === 'unc' || series === 'unf' || series === 'unef') {
		if (mixed) return ['basic', '2B/2A', '2B/3A', '3B/2A', '3B/3A', 'custom'];
		return internal ? ['basic', '2B', '3B', 'custom'] : ['basic', '2A', '3A', 'custom'];
	}
	return ['basic', 'custom'];
}

export function threadFitForWall(fit: ThreadFit, internal: boolean): SingleThreadFit {
	const [inside, outside] = fit.split('/') as [SingleThreadFit, SingleThreadFit?];
	return internal ? inside : outside ?? inside;
}

export function profileForFit(entry: ThreadEntry, selectedFit: ThreadFit, diameterOffset = 0): ThreadProfile {
	const profile = entry.profile;
	const fit = threadFitForWall(selectedFit, entry.internal);
	let shift = 0;
	if (fit === 'custom') {
		shift = entry.internal ? diameterOffset : -diameterOffset;
	} else if (fit === '6g' || fit === '6G') {
		// ISO 965-1 fundamental deviation at maximum material.
		shift = (fit === '6G' ? 1 : -1) * Math.round(15 + 11 * profile.pitch) / 1000;
	} else if (fit === '2A') {
		// ASME B1.1 pitch allowance at the normal length of engagement for each series.
		const diameter = profile.crestDiameter / mmPerInch;
		const pitch = profile.pitch / mmPerInch;
		const engagement = entry.series === 'unc' ? diameter : 9 * pitch;
		const allowance = 0.3 * (0.0015 * Math.cbrt(diameter) + 0.0015 * Math.sqrt(engagement) + 0.015 * pitch ** (2 / 3));
		shift = -Math.round(allowance * 10000) * mmPerInch / 10000;
	}
	return shift ? { ...profile, crestDiameter: profile.crestDiameter + shift } : profile;
}
