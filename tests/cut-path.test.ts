import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cutPattern } from '../frontend/src/cutPath';
import type { FlatPattern, OutlineSegment } from '../frontend/src/modelProtocol';
import { outlineArea } from '../frontend/src/nesting';
import { nestProblem } from '../frontend/src/nestSketch';
import { emptyProject, readProject } from '../frontend/src/project';
import { defaultSheetRule, sheetRuleError } from '../frontend/src/sheetRule';
import { setup } from './automationBench';

type XY = [number, number];
type Pattern = Pick<FlatPattern, 'outline' | 'bounds'>;
const near = (actual: number, expected: number, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const nearAll = (actual: number[], expected: number[], tolerance?: number) => {
	assert.equal(actual.length, expected.length);
	actual.forEach((value, index) => near(value, expected[index], tolerance));
};
const lines = (...points: XY[]): OutlineSegment[] => points.map((a, index) => ({ type: 'line', a, b: points[(index + 1) % points.length] }));
const turned = (segments: readonly OutlineSegment[]): OutlineSegment[] => segments.map((segment): OutlineSegment => segment.type === 'line' ? { type: 'line', a: segment.b, b: segment.a }
	: segment.type === 'arc' ? { ...segment, start: segment.start + segment.sweep, sweep: -segment.sweep } : { type: 'cubic', p0: segment.p3, p1: segment.p2, p2: segment.p1, p3: segment.p0 }).reverse();
const pattern = (outer: OutlineSegment[], ...holes: OutlineSegment[][]): Pattern => ({ outline: { outer: { segs: outer }, holes: holes.map(segs => ({ segs })) }, bounds: [[0, 0], [1, 1]] });
const box = (left: number, bottom: number, right: number, top: number) => lines([left, bottom], [right, bottom], [right, top], [left, top]);

function at(segment: OutlineSegment, t: number): XY {
	if (segment.type === 'line') return [segment.a[0] + (segment.b[0] - segment.a[0]) * t, segment.a[1] + (segment.b[1] - segment.a[1]) * t];
	if (segment.type === 'arc') {
		const angle = segment.start + segment.sweep * t;
		return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)];
	}
	const u = 1 - t, { p0, p1, p2, p3 } = segment;
	return [0, 1].map(axis => u ** 3 * p0[axis] + 3 * u * u * t * p1[axis] + 3 * u * t * t * p2[axis] + t ** 3 * p3[axis]) as XY;
}
const away = ([x, y]: XY, a: XY, b: XY) => {
	const [dx, dy] = [b[0] - a[0], b[1] - a[1]], length = dx * dx + dy * dy;
	const t = length ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length)) : 0;
	return Math.hypot(x - a[0] - dx * t, y - a[1] - dy * t);
};

/** The way of the cut is closed, and nowhere closer to the part than half of it, nor farther but round corners. */
function fits(part: Pattern, kerf: number, name = ''): Pattern {
	const cut = cutPattern(part, kerf);
	const loops = ({ outline: { outer, holes } }: Pattern) => [outer, ...holes].map(({ segs }) => segs);
	assert.equal(loops(cut).length, loops(part).length);
	loops(cut).forEach((loop, index) => {
		loop.forEach((segment, at_) => {
			const [x, y] = at(segment, 1), [u, v] = at(loop[(at_ + 1) % loop.length], 0);
			assert.ok(Math.hypot(u - x, v - y) < 1e-4, `${name}: open by ${Math.hypot(u - x, v - y)}`);
		});
		const outline = loops(part)[index].flatMap(segment => {
			const steps = segment.type === 'line' ? 1 : 200;
			return Array.from({ length: steps }, (_, step) => [at(segment, step / steps), at(segment, (step + 1) / steps)]);
		});
		const gaps = loop.flatMap(segment => [0.03, 0.27, 0.5, 0.73, 0.97].map(t => Math.min(...outline.map(([a, b]) => away(at(segment, t), a, b)))));
		assert.ok(Math.min(...gaps) > kerf / 2 - 5e-4, `${name}: ${Math.min(...gaps)} from the part`);
		assert.ok(Math.max(...gaps) < kerf + 5e-4, `${name}: ${Math.max(...gaps)} from the part`);
	});
	assert.ok(outlineArea(cut.outline) > outlineArea(part.outline));
	return cut;
}

test('outlines move out and holes in by half of the cut, whichever way they run', () => {
	const hole = box(10, 10, 20, 14);
	for (const outer of [box(0, 0, 40, 30), turned(box(0, 0, 40, 30))]) for (const inner of [hole, turned(hole)]) {
		const cut = fits(pattern(outer, inner), 0.2);
		near(outlineArea(cut.outline), 40.2 * 30.2 - 9.8 * 3.8);
		assert.deepEqual([cut.outline.outer.segs, cut.outline.holes[0].segs].map(segs => segs.map(({ type }) => type)), [Array(4).fill('line'), Array(4).fill('line')]);
		nearAll(cut.bounds.flat(), [-0.1, -0.1, 40.1, 30.1]);
	}
	const part = pattern(box(0, 0, 40, 30));
	assert.equal(cutPattern(part, 0), part);
});

test('arcs stay arcs, and curves keep their distance', () => {
	const circle: OutlineSegment[] = [{ type: 'arc', center: [20, 15], radius: 3, start: 0, sweep: -2 * Math.PI }];
	const quarter = (x: number, y: number, start: number): OutlineSegment => ({ type: 'arc', center: [x, y], radius: 5, start: start * Math.PI / 2, sweep: Math.PI / 2 });
	const round: OutlineSegment[] = [
		{ type: 'line', a: [5, 0], b: [35, 0] }, quarter(35, 5, 3), { type: 'line', a: [40, 5], b: [40, 25] }, quarter(35, 25, 0),
		{ type: 'line', a: [35, 30], b: [5, 30] }, quarter(5, 25, 1), { type: 'line', a: [0, 25], b: [0, 5] }, quarter(5, 5, 2),
	];
	const { outline } = fits(pattern(round, circle), 0.3);
	assert.deepEqual(outline.outer.segs.flatMap(segment => segment.type === 'arc' ? [Number(segment.radius.toFixed(9))] : []), Array(4).fill(5.15));
	assert.equal(outline.outer.segs.length, 8);
	near((outline.holes[0].segs[0] as { radius: number }).radius, 2.85);

	const wave: OutlineSegment[] = [
		{ type: 'line', a: [0, 0], b: [40, 0] }, { type: 'line', a: [40, 0], b: [40, 20] },
		{ type: 'cubic', p0: [40, 20], p1: [30, 30], p2: [25, 5], p3: [20, 20] }, { type: 'cubic', p0: [20, 20], p1: [15, 35], p2: [0, 20], p3: [0, 20] }, { type: 'line', a: [0, 20], b: [0, 0] },
	];
	for (const kerf of [0.05, 0.15, 1]) for (const way of [wave, turned(wave)]) fits(pattern(way), kerf);
	// As a hole.
	fits(pattern(box(-10, -10, 60, 50), wave), 0.15);
});

test('corners are made anew, and what is too small for the cut is left out', () => {
	// A notch with a round corner that no laser can make, next to a sharp one, and a step lower than the cut.
	const radius = 0.05;
	const notched: OutlineSegment[] = [
		{ type: 'line', a: [0, 0], b: [20, 0] }, { type: 'line', a: [20, 0], b: [20, 10] }, { type: 'line', a: [20, 10], b: [12, 10] }, { type: 'line', a: [12, 10], b: [12, 6] },
		{ type: 'line', a: [12, 6], b: [8 + radius, 6] }, { type: 'arc', center: [8 + radius, 6 + radius], radius, start: -Math.PI / 2, sweep: -Math.PI / 2 }, { type: 'line', a: [8, 6 + radius], b: [8, 10] },
		{ type: 'line', a: [8, 10], b: [4, 10] }, { type: 'line', a: [4, 10], b: [4, 9.97] }, { type: 'line', a: [4, 9.97], b: [0, 9.97] }, { type: 'line', a: [0, 9.97], b: [0, 0] },
	];
	const cut = fits(pattern(notched), 0.2);
	// Only where the step was does the way go round a corner.
	assert.deepEqual(cut.outline.outer.segs.map(({ type }) => type).filter(type => type !== 'line'), ['arc']);
	// Round a point that would otherwise be far off.
	const spike = fits(pattern(lines([0, 0], [30, 0], [0, 3])), 0.2);
	assert.deepEqual(spike.outline.outer.segs.map(({ type }) => type).sort(), ['arc', 'line', 'line', 'line']);
	// A slot with round ends, and one that is open.
	const slot: OutlineSegment[] = [
		{ type: 'line', a: [5, 4], b: [15, 4] }, { type: 'arc', center: [15, 5], radius: 1, start: -Math.PI / 2, sweep: Math.PI }, { type: 'line', a: [15, 6], b: [5, 6] }, { type: 'arc', center: [5, 5], radius: 1, start: Math.PI / 2, sweep: Math.PI },
	];
	fits(pattern(box(0, 0, 20, 10), slot), 0.15);
	// A corner between a line and an arc, on either side of the material.
	const bite: OutlineSegment[] = [{ type: 'line', a: [0, 0], b: [8, 0] }, { type: 'arc', center: [10, 0], radius: 2, start: Math.PI, sweep: -Math.PI }, { type: 'line', a: [12, 0], b: [20, 0] }, { type: 'line', a: [20, 0], b: [20, 10] }, { type: 'line', a: [20, 10], b: [0, 10] }, { type: 'line', a: [0, 10], b: [0, 0] }];
	const bump = bite.map(segment => segment.type === 'arc' ? { ...segment, sweep: Math.PI } : segment);
	for (const part of [bite, bump]) for (const way of [part, turned(part)]) fits(pattern(way), 0.15);
});

test('a cut that does not fit is refused, and the place is told', () => {
	const gap = (width: number) => pattern(lines([0, 0], [20, 0], [20, 10], [10 + width, 10], [10 + width, 4], [10, 4], [10, 10], [0, 10]));
	fits(gap(0.2), 0.15);
	assert.throws(() => cutPattern(gap(0.1), 0.15), /0\.15 mm wide does not fit into the outline at X 10(\.\d+)?, Y \d+(\.\d+)? from/);
	const round = (radius: number): OutlineSegment[] => [{ type: 'arc', center: [5, 5], radius, start: 0, sweep: 2 * Math.PI }];
	fits(pattern(box(0, 0, 10, 10), round(0.1)), 0.15);
	assert.throws(() => cutPattern(pattern(box(0, 0, 10, 10), round(0.07)), 0.15, 'Side'), /does not fit into Side at X 5/);
	assert.throws(() => cutPattern(pattern(box(0, 0, 10, 10), box(2, 2, 8, 2.1)), 0.15), /does not fit/);
	assert.throws(() => cutPattern(pattern(box(0, 0, 10, 10), lines([2, 2], [2.1, 2], [2, 2.1])), 0.15), /does not fit/);
	// Two arms that meet at their ends only.
	assert.throws(() => cutPattern(pattern(lines([0, 0], [20, 0], [20, 10], [10.05, 10], [14, 4], [6, 4], [9.95, 10], [0, 10])), 0.15), /does not fit/);
});

test('the rule has a cut width, none in older files, and a nest leaves room for it', () => {
	const project = emptyProject();
	project.sheetRule = { ...defaultSheetRule(), kerf: 0.15 };
	const saved = () => JSON.stringify(project);
	assert.equal(readProject(saved()).sheetRule!.kerf, 0.15);
	project.sheetRule.kerf = -0.1;
	assert.throws(() => readProject(saved()), /rule/);
	delete (project.sheetRule as Partial<typeof project.sheetRule>).kerf;
	assert.equal(readProject(saved()).sheetRule!.kerf, 0);
	assert.match(sheetRuleError({ ...defaultSheetRule(), kerf: -1 })!, /Cut Width/);

	const problem = (gap: number, kerf?: number) => nestProblem({ parts: [{ pattern: 1, quantity: 1 }], size: [100, 100], gap, margin: 1, turns: 'quarter' }, () => ({ thickness: 1 }) as FlatPattern, String, kerf);
	assert.equal(problem(0), undefined);
	assert.equal(problem(0.15, 0.15), undefined);
	assert.match(problem(0.1, 0.15)!, /at least 0\.15 mm/);
});

/** The lines of a DXF on the layer of the outline: how many there are, and how far they go. */
function drawn(contents: string) {
	const tags = contents.split('\r\n'), places: number[][] = [];
	for (let index = 0; index < tags.length - 1; index += 2) if (tags[index] === '0' && tags[index + 1] === 'LINE') {
		const values = new Map<string, string>();
		for (let at = index + 2; tags[at] !== '0'; at += 2) values.set(tags[at], tags[at + 1]);
		if (values.get('8') === 'OUTLINE') places.push(['10', '20', '11', '21'].map(code => Number(values.get(code))));
	}
	const [xs, ys] = [places.flatMap(([a, , b]) => [a, b]), places.flatMap(([, a, , b]) => [a, b])];
	return { count: places.length, size: [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)], least: [Math.min(...xs), Math.min(...ys)] };
}

test('the files of the wine rack are for the cut, and its model stays as it is', async () => {
	const { run, edit, documents, part, partBuild } = setup();
	await run('openFile', { name: 'plywood-wine-rack.mircad', data: readFileSync('tests/assets/plywood-wine-rack.mircad').toString('base64'), use: 'document' });
	const file = async (item: number) => {
		const { data, ...report } = await run('exportModel', { format: 'dxf', item }) as { data: string; kerf?: number; flatPattern?: { size: XY } };
		return { ...report, ...drawn(Buffer.from(data, 'base64').toString('utf8')) };
	};
	assert.equal((await file(28)).kerf, 0.15);
	await edit([{ op: 'set_sheet_rule', kerf: 0 }]);
	const before = await file(28);
	assert.equal(before.kerf, undefined);
	const { flats } = await partBuild(part(documents.parts[0].id)!) as unknown as { flats?: Map<number, FlatPattern> };
	assert.equal(flats?.size, 6);
	for (const [id, flat] of flats!) fits(flat, 0.15, String(id));
	await edit([{ op: 'set_sheet_rule', kerf: 0.15 }]);
	const after = await file(28);
	assert.equal(after.kerf, 0.15);
	assert.deepEqual(after.flatPattern!.size, before.flatPattern!.size);
	nearAll(after.size, before.size.map(side => side + 0.15), 1e-4);
	nearAll(after.least, [0, 0], 1e-4);
	const nest = await file(34);
	assert.ok(nest.count > 500);
	// Parts as close as that would be cut into.
	await edit([{ op: 'set_sheet_rule', kerf: 6 }]);
	await assert.rejects(file(34), /gap of at least 6 mm/);
	// The slots of this one are 6.83 mm wide, as the sheets go through at 45 degrees.
	assert.equal((await file(28)).kerf, 6);
	await edit([{ op: 'set_sheet_rule', kerf: 7 }]);
	await assert.rejects(file(28), /A cut 7 mm wide does not fit/);
});
