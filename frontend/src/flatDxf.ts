import type { FlatPattern, OutlineSegment } from './modelProtocol';

/*
 * A flat pattern as an ASCII DXF of AutoCAD 2000, the oldest version most software reads, in millimeters.
 * What is cut and what is bent are on layers of their own, and lines, arcs and circles stay what they are.
 */

type Tag = [code: number, value: string | number];
type XY = readonly [number, number];
type Cubic = Extract<OutlineSegment, { type: 'cubic' }>;
type Arc = Extract<OutlineSegment, { type: 'arc' }>;

export const flatLayers = { outline: 'OUTLINE', up: 'BEND_UP', down: 'BEND_DOWN' } as const;
/** The sides of a sheet that patterns are laid out on. They are not cut. */
export const sheetLayer = 'SHEET';

export type DrawnPattern = Pick<FlatPattern, 'outline'> & { bends: readonly Pick<FlatPattern['bends'][number], 'ends' | 'up'>[] };

const modelSpace = '1F', paperSpace = '1B';
const firstEntityHandle = 0x100;
const fullTurn = 2 * Math.PI;
/** What two directions may differ by, in radians, on a curve that goes on. */
const smoothTurn = 1e-4;
const samePoint = 1e-6;

/** Group codes that hold real numbers. */
const isReal = (code: number) => (code >= 10 && code <= 59) || (code >= 210 && code <= 239);

function format(code: number, value: string | number): string {
	if (typeof value === 'string' || !isReal(code)) return String(value);
	// Exponents are not accepted by every reader.
	const text = value.toFixed(12).replace(/0+$/, '');
	const real = text.endsWith('.') ? `${text}0` : text;
	return real === '-0.0' ? '0.0' : real;
}

const degrees = (radians: number) => ((radians * 180 / Math.PI) % 360 + 360) % 360;
const between = (a: XY, b: XY) => Math.hypot(b[0] - a[0], b[1] - a[1]);

const continuesArc = (before: Arc, after: Arc) => between(before.center, after.center) < samePoint && Math.abs(before.radius - after.radius) < samePoint
	&& Math.sign(before.sweep) === Math.sign(after.sweep);

/** Whether one cubic goes on as the other without a corner. */
function continuesCubic(before: Cubic, after: Cubic): boolean {
	const from = [before.p2, before.p1, before.p0].find(point => between(point, before.p3) > samePoint);
	const to = [after.p1, after.p2, after.p3].find(point => between(point, after.p0) > samePoint);
	if (!from || !to || between(before.p3, after.p0) > samePoint) return false;
	const a = [before.p3[0] - from[0], before.p3[1] - from[1]], b = [to[0] - after.p0[0], to[1] - after.p0[1]];
	return Math.abs(Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1])) < smoothTurn;
}

const continues = (before: OutlineSegment, after: OutlineSegment) => before.type === 'cubic' && after.type === 'cubic' ? continuesCubic(before, after)
	: before.type === 'arc' && after.type === 'arc' && continuesArc(before, after);

/** The pieces of a closed loop, each of the segments that are one curve. */
export function outlineCurves(loop: readonly OutlineSegment[]): OutlineSegment[][] {
	const runs: OutlineSegment[][] = [];
	for (const segment of loop) {
		const run = runs.at(-1);
		if (run && continues(run.at(-1)!, segment)) run.push(segment);
		else runs.push([segment]);
	}
	// The loop may start in the middle of a curve.
	if (runs.length > 1 && continues(runs.at(-1)!.at(-1)!, runs[0][0])) runs[0].unshift(...runs.pop()!);
	return runs;
}

/** The DXF of a flat pattern, its lower left corner at the origin. */
export function flatPatternDxf(pattern: DrawnPattern & Pick<FlatPattern, 'bounds'>): string {
	return patternsDxf([pattern], pattern.bounds, false);
}

/** The DXF of a sheet with the patterns that lie on it. */
export function sheetDxf(patterns: readonly DrawnPattern[], size: XY): string {
	return patternsDxf(patterns, [[0, 0], size], true);
}

function patternsDxf(patterns: readonly DrawnPattern[], bounds: readonly [XY, XY], sheet: boolean): string {
	const entities: Tag[] = [];
	let handle = firstEntityHandle;
	const point = ([x, y]: XY, code = 10): Tag[] => [[code, x - bounds[0][0]], [code + 10, y - bounds[0][1]], [code + 20, 0]];
	const add = (type: string, subclass: string, layer: string, tags: Tag[]) => {
		entities.push([0, type], [5, (handle++).toString(16).toUpperCase()], [330, modelSpace], [100, 'AcDbEntity'], [8, layer], [100, subclass], ...tags);
	};
	const line = (a: XY, b: XY, layer: string) => add('LINE', 'AcDbLine', layer, [...point(a), ...point(b, 11)]);
	const arc = (run: readonly Arc[]) => {
		const { center, radius, start } = run[0];
		const sweep = run.reduce((sum, segment) => sum + segment.sweep, 0);
		if (Math.abs(sweep) > fullTurn - 1e-6) return add('CIRCLE', 'AcDbCircle', flatLayers.outline, [...point(center), [40, radius]]);
		// Arcs of a DXF run counterclockwise.
		const [from, to] = sweep < 0 ? [start + sweep, start] : [start, start + sweep];
		add('ARC', 'AcDbCircle', flatLayers.outline, [...point(center), [40, radius], [100, 'AcDbArc'], [50, degrees(from)], [51, degrees(to)]]);
	};
	/** The cubics of a curve as one spline, with a triple knot where two of them meet. */
	const spline = (run: readonly Cubic[]) => {
		const closed = between(run[0].p0, run.at(-1)!.p3) < samePoint;
		const points = [run[0].p0, ...run.flatMap(({ p1, p2, p3 }) => [p1, p2, p3])];
		const knots = [0, ...Array.from({ length: run.length + 1 }, (_, index) => [index, index, index]).flat(), run.length];
		add('SPLINE', 'AcDbSpline', flatLayers.outline, [[210, 0], [220, 0], [230, 1], [70, closed ? 9 : 8], [71, 3], [72, knots.length], [73, points.length], [74, 0],
			...knots.map((knot): Tag => [40, knot]), ...points.flatMap(p => point(p))]);
	};

	if (sheet) {
		const [[left, bottom], [right, top]] = bounds;
		const corners: XY[] = [[left, bottom], [right, bottom], [right, top], [left, top]];
		corners.forEach((corner, index) => line(corner, corners[(index + 1) % 4], sheetLayer));
	}
	for (const { segs } of patterns.flatMap(({ outline }) => [outline.outer, ...outline.holes])) {
		for (const run of outlineCurves(segs)) {
			const [first] = run;
			if (first.type === 'line') line(first.a, first.b, flatLayers.outline);
			else if (first.type === 'arc') arc(run as Arc[]);
			else spline(run as Cubic[]);
		}
	}
	for (const { ends, up } of patterns.flatMap(({ bends }) => bends)) line(...ends, up ? flatLayers.up : flatLayers.down);

	return [
		...section('HEADER', [
			[9, '$ACADVER'], [1, 'AC1015'], [9, '$DWGCODEPAGE'], [3, 'ANSI_1252'],
			[9, '$HANDSEED'], [5, handle.toString(16).toUpperCase()],
			[9, '$INSUNITS'], [70, 4], [9, '$MEASUREMENT'], [70, 1],
			[9, '$EXTMIN'], ...point(bounds[0]), [9, '$EXTMAX'], ...point(bounds[1]),
		]),
		...section('CLASSES', []),
		...section('TABLES', tables(sheet)),
		...section('BLOCKS', [...spaceBlock('*Model_Space', modelSpace, '20', '21', false), ...spaceBlock('*Paper_Space', paperSpace, '1C', '1D', true)]),
		...section('ENTITIES', entities),
		...section('OBJECTS', [
			[0, 'DICTIONARY'], [5, 'C'], [330, '0'], [100, 'AcDbDictionary'], [281, 1], [3, 'ACAD_GROUP'], [350, 'D'],
			[0, 'DICTIONARY'], [5, 'D'], [330, 'C'], [100, 'AcDbDictionary'], [281, 1],
		]),
		[0, 'EOF'] as Tag,
	].map(([code, value]) => `${code}\r\n${format(code, value)}\r\n`).join('');
}

function section(name: string, content: Tag[]): Tag[] {
	return [[0, 'SECTION'], [2, name], ...content, [0, 'ENDSEC']];
}

/** What every reader expects to find, with the layers and line types used here. */
function tables(sheet: boolean): Tag[] {
	const table = (name: string, handle: string, records: Tag[][], extra: Tag[] = []): Tag[] => [
		[0, 'TABLE'], [2, name], [5, handle], [330, '0'], [100, 'AcDbSymbolTable'], [70, records.length], ...extra, ...records.flat(), [0, 'ENDTAB'],
	];
	const record = (type: string, handle: string, owner: string, subclass: string, name: string, tags: Tag[]): Tag[] => [
		[0, type], [type === 'DIMSTYLE' ? 105 : 5, handle], [330, owner], [100, 'AcDbSymbolTableRecord'], [100, subclass], [2, name], ...tags,
	];
	/** Lengths of a dash and the space after it, in turn. */
	const linetype = (handle: string, name: string, dash: readonly number[] = []) => record('LTYPE', handle, '5', 'AcDbLinetypeTableRecord', name, [
		[70, 0], [3, ''], [72, 65], [73, dash.length], [40, dash.reduce((sum, length) => sum + length, 0)],
		...dash.flatMap((length, index): Tag[] => [[49, index % 2 ? -length : length], [74, 0]]),
	]);
	const layer = (handle: string, name: string, line = 'Continuous', color = 7) => record('LAYER', handle, '2', 'AcDbLayerTableRecord', name, [[70, 0], [62, color], [6, line]]);
	return [
		...table('VPORT', '8', []),
		...table('LTYPE', '5', [
			linetype('14', 'ByBlock'), linetype('15', 'ByLayer'), linetype('16', 'Continuous'),
			linetype('40', 'CENTER', [6, 1.5, 1.5, 1.5]), linetype('41', 'DASHED', [3, 1.5]),
		]),
		...table('LAYER', '2', [layer('10', '0'), layer('50', flatLayers.outline), layer('51', flatLayers.up, 'CENTER', 5), layer('52', flatLayers.down, 'DASHED', 1),
			...(sheet ? [layer('53', sheetLayer, 'Continuous', 8)] : [])]),
		...table('STYLE', '3', [record('STYLE', '12', '3', 'AcDbTextStyleTableRecord', 'Standard', [[70, 0], [40, 0], [41, 1], [50, 0], [71, 0], [42, 2.5], [3, 'txt'], [4, '']])]),
		...table('VIEW', '6', []),
		...table('UCS', '7', []),
		...table('APPID', '9', [record('APPID', '13', '9', 'AcDbRegAppTableRecord', 'ACAD', [[70, 0]])]),
		...table('DIMSTYLE', 'A', [record('DIMSTYLE', '27', 'A', 'AcDbDimStyleTableRecord', 'Standard', [[70, 0]])], [[100, 'AcDbDimStyleTable']]),
		...table('BLOCK_RECORD', '1', [
			record('BLOCK_RECORD', modelSpace, '1', 'AcDbBlockTableRecord', '*Model_Space', [[340, '0']]),
			record('BLOCK_RECORD', paperSpace, '1', 'AcDbBlockTableRecord', '*Paper_Space', [[340, '0']]),
		]),
	];
}

function spaceBlock(name: string, owner: string, begin: string, end: string, paper: boolean): Tag[] {
	const common = (type: string, handle: string, subclass: string): Tag[] => [
		[0, type], [5, handle], [330, owner], [100, 'AcDbEntity'], ...(paper ? [[67, 1] as Tag] : []), [8, '0'], [100, subclass],
	];
	return [
		...common('BLOCK', begin, 'AcDbBlockBegin'), [2, name], [70, 0], [10, 0], [20, 0], [30, 0], [3, name], [1, ''],
		...common('ENDBLK', end, 'AcDbBlockEnd'),
	];
}
