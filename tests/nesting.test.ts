import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlatPattern, OutlineSegment } from '../frontend/src/modelProtocol';
import { nest, nestSegment, outlineArea, type NestInput, type NestLayout } from '../frontend/src/nesting';

type XY = [number, number];
type Outline = FlatPattern['outline'];

const near = (actual: number, expected: number, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
const lines = (points: XY[]): OutlineSegment[] => points.map((a, i) => ({ type: 'line', a, b: points[(i + 1) % points.length] }));
const part = (points: XY[], ...holes: OutlineSegment[][]): Outline => ({ outer: { segs: lines(points) }, holes: holes.map(segs => ({ segs })) });
const box = (width: number, height: number, x = 0, y = 0): Outline => part([[x, y], [x + width, y], [x + width, y + height], [x, y + height]]);
const circle = (x: number, y: number, radius: number, sweep = 2 * Math.PI): OutlineSegment[] => [{ type: 'arc', center: [x, y], radius, start: 0, sweep }];
/** The flat pattern of a tray: a cross. */
const cross = (width: number, height: number, notch: number): Outline => part([[notch, 0], [width - notch, 0], [width - notch, notch], [width, notch], [width, height - notch],
	[width - notch, height - notch], [width - notch, height], [notch, height], [notch, height - notch], [0, height - notch], [0, notch], [notch, notch]]);

function points(segment: OutlineSegment): XY[] {
	if (segment.type === 'line') return [segment.a, segment.b] as XY[];
	return Array.from({ length: 65 }, (_, i): XY => {
		const t = i / 64, s = 1 - t;
		if (segment.type === 'arc') {
			const angle = segment.start + segment.sweep * t;
			return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)];
		}
		return [0, 1].map(axis => s ** 3 * segment.p0[axis] + 3 * s * s * t * segment.p1[axis] + 3 * s * t * t * segment.p2[axis] + t ** 3 * segment.p3[axis]) as XY;
	});
}

type Side = [XY, XY];
const apart = ([p, q]: Side, [r, s]: Side): number => {
	const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
	if (cross(p, q, r) * cross(p, q, s) < -1e-6 && cross(r, s, p) * cross(r, s, q) < -1e-6) return -1;
	const to = (a: XY, [b, c]: Side) => {
		const [u, v] = [c[0] - b[0], c[1] - b[1]], length = u * u + v * v;
		const t = length ? Math.max(0, Math.min(1, ((a[0] - b[0]) * u + (a[1] - b[1]) * v) / length)) : 0;
		return Math.hypot(a[0] - b[0] - t * u, a[1] - b[1] - t * v);
	};
	return Math.min(to(p, [r, s]), to(q, [r, s]), to(r, [p, q]), to(s, [p, q]));
};
const inside = ([x, y]: XY, sides: Side[]) => sides.filter(([a, b]) => (a[1] > y) !== (b[1] > y) && x < a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])).length % 2 === 1;

/** Checks a layout against the curves themselves, and returns the smallest distance between two parts. */
function check(input: NestInput, layout: NestLayout): number {
	const laid = layout.places.map(place => {
		const { outer, holes } = input.parts[place.part].outline;
		const sides = [outer, ...holes].flatMap(({ segs }) => segs.flatMap((segment): Side[] => {
			const along = points(nestSegment(segment, place));
			return along.slice(1).map((point, i) => [along[i], point]);
		}));
		const [xs, ys] = [0, 1].map(axis => sides.map(([a]) => a[axis]));
		return { sides, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
	});
	const { size, margin, gap } = input;
	let closest = Infinity;
	laid.forEach(({ sides, box: [left, bottom, right, top] }, i) => {
		assert.ok(left >= margin - 1e-5 && bottom >= margin - 1e-5 && right <= size[0] - margin + 1e-5 && top <= size[1] - margin + 1e-5, `part ${i} is off the sheet`);
		for (const other of laid.slice(i + 1)) {
			const [l, b, r, t] = other.box;
			if (l > right + gap + 1 || r < left - gap - 1 || b > top + gap + 1 || t < bottom - gap - 1) continue;
			for (const p of sides) for (const q of other.sides) closest = Math.min(closest, apart(p, q));
			// Neither may lie on the material of the other.
			const middle = (all: Side[]): XY => {
				const [a, c] = all[0], length = Math.hypot(c[0] - a[0], c[1] - a[1]);
				const side = (sign: number): XY => [(a[0] + c[0]) / 2 - sign * 1e-3 * (c[1] - a[1]) / length, (a[1] + c[1]) / 2 + sign * 1e-3 * (c[0] - a[0]) / length];
				return inside(side(1), all) ? side(1) : side(-1);
			};
			assert.ok(!inside(middle(sides), other.sides) && !inside(middle(other.sides), sides), `part ${i} lies on another`);
		}
	});
	assert.ok(closest >= gap - 2e-3, `parts are ${closest} apart, not ${gap}`);
	input.parts.forEach(({ quantity }, index) => assert.equal(layout.places.filter(place => place.part === index).length + layout.left[index], quantity));
	return closest;
}

const sheet = (size: XY, changes: Partial<NestInput> = {}): Omit<NestInput, 'parts'> => ({ size, gap: 0, margin: 0, turns: 'quarter', ...changes });

function laid(input: NestInput): NestLayout {
	const layout = nest(input);
	check(input, layout);
	return layout;
}

test('the area of a part is that of its curves, without the holes', () => {
	near(outlineArea(box(30, 20)), 600);
	near(outlineArea(part([[0, 0], [30, 0], [30, 20], [0, 20]], circle(10, 10, 5), circle(20, 10, 2, -2 * Math.PI))), 600 - 29 * Math.PI);
	// Half a circle, and a cubic that is a straight line.
	near(outlineArea({ outer: { segs: [{ type: 'arc', center: [5, 5], radius: 5, start: 0, sweep: Math.PI }, { type: 'cubic', p0: [0, 5], p1: [3, 5], p2: [6, 5], p3: [10, 5] }] }, holes: [] }), 12.5 * Math.PI);
	// A quarter under a parabola: y = x² from 0 to 1 as a cubic.
	near(outlineArea({ outer: { segs: [{ type: 'line', a: [1, 1], b: [0, 0] }, { type: 'cubic', p0: [0, 0], p1: [1 / 3, 0], p2: [2 / 3, 1 / 3], p3: [1, 1] }] }, holes: [] }), 1 / 6);
});

test('boxes fill a sheet without a gap, and to the gap where there is one', () => {
	const full = laid({ ...sheet([100, 60]), parts: [{ outline: box(20, 30, -7, 4), quantity: 10 }] });
	assert.equal(full.places.length, 10);
	near(full.used, 1);
	const input: NestInput = { ...sheet([104, 63], { gap: 1, margin: 1 }), parts: [{ outline: box(20, 30), quantity: 12 }] };
	const layout = nest(input);
	// Five times 20 with gaps and margins would be 106 wide.
	assert.deepEqual([layout.places.length, layout.left], [8, [4]]);
	near(check(input, layout), 1);
	assert.deepEqual(layout.oversize, []);
});

test('four patterns of a tray lie on a sheet that takes them only as a pinwheel', () => {
	const outline = cross(143.048, 103.048, 21.524);
	const input: NestInput = { ...sheet([250, 250], { gap: 1 }), parts: [{ outline, quantity: 4 }] };
	const layout = laid(input);
	assert.deepEqual([layout.places.length, layout.left], [4, [0]]);
	near(layout.used, 4 * outlineArea(outline) / 62500);
	const still = laid({ ...input, turns: 'half' });
	assert.deepEqual([still.places.length, still.left], [2, [2]]);
	assert.ok(still.places.every(({ turn }) => turn % 2 === 0));
});

test('parts go into notches and holes of others', () => {
	const corner = part([[0, 0], [60, 0], [60, 20], [20, 20], [20, 60], [0, 60]]);
	assert.equal(laid({ ...sheet([80, 80]), parts: [{ outline: corner, quantity: 2 }] }).places.length, 2);
	assert.equal(laid({ ...sheet([60, 60], { gap: 1 }), parts: [{ outline: corner, quantity: 1 }, { outline: box(39, 39), quantity: 1 }] }).places.length, 2);
	const ring = part([[0, 0], [60, 0], [60, 60], [0, 60]], circle(30, 30, 25));
	const inside = laid({ ...sheet([60, 60], { gap: 2 }), parts: [{ outline: ring, quantity: 1 }, { outline: box(30, 30), quantity: 1 }, { outline: box(40, 40), quantity: 1 }] });
	assert.deepEqual(inside.left, [0, 0, 1]);
	// The holes themselves are not made larger.
	assert.deepEqual(laid({ ...sheet([60, 60], { gap: 2 }), parts: [{ outline: ring, quantity: 1 }, { outline: box(34, 34), quantity: 1 }] }).left, [0, 1]);
});

test('slanted and curved parts keep their distance', () => {
	const triangle = part([[0, 0], [40, 0], [0, 30]]);
	assert.equal(laid({ ...sheet([40, 30]), parts: [{ outline: triangle, quantity: 2 }] }).places.length, 2);
	const disc: Outline = { outer: { segs: circle(3, 4, 10) }, holes: [] };
	for (const gap of [0, 1.5]) {
		const input: NestInput = { ...sheet([100, 80], { gap, margin: 2 }), parts: [{ outline: disc, quantity: 30 }, { outline: triangle, quantity: 3 }] };
		const layout = nest(input);
		assert.ok(check(input, layout) < gap + 0.2);
		assert.ok(layout.used > 0.6, String(layout.used));
	}
	const wave: Outline = { outer: { segs: [{ type: 'cubic', p0: [0, 0], p1: [10, -12], p2: [20, 12], p3: [30, 0] }, { type: 'arc', center: [30, 7.5], radius: 7.5, start: -Math.PI / 2, sweep: -Math.PI },
		{ type: 'arc', center: [15, 15], radius: 15, start: 0, sweep: Math.PI }, { type: 'line', a: [0, 15], b: [0, 0] }] }, holes: [] };
	laid({ ...sheet([120, 90], { gap: 1 }), parts: [{ outline: wave, quantity: 20 }] });
});

test('a part larger than the sheet is told apart from one that found no room', () => {
	const layout = laid({ ...sheet([50, 50]), parts: [{ outline: box(60, 10), quantity: 2 }, { outline: box(50, 30), quantity: 2 }, { outline: box(5, 5), quantity: 0 }] });
	assert.deepEqual([layout.left, layout.oversize], [[2, 1, 0], [0]]);
	assert.deepEqual(laid({ ...sheet([70, 5]), parts: [{ outline: box(60, 10), quantity: 1 }] }).places, []);
	// It lies the other way only when it may be turned.
	const tall = { parts: [{ outline: box(10, 60), quantity: 1 }] };
	assert.deepEqual([laid({ ...sheet([70, 20]), ...tall }).places.length, laid({ ...sheet([70, 20], { turns: 'none' }), ...tall }).places.length], [1, 0]);
});

test('the same parts always give the same layout, and many of them do not take long', () => {
	const input: NestInput = { ...sheet([1500, 1000], { gap: 3, margin: 10 }), parts: [
		{ outline: cross(143, 103, 21.5), quantity: 40 }, { outline: { outer: { segs: circle(0, 0, 22) }, holes: [{ segs: circle(0, 0, 8) }] }, quantity: 120 }, { outline: box(33, 14), quantity: 100 },
	] };
	const start = process.cpuUsage();
	const layout = nest(input);
	// Of the processor: other programs may keep the clock running.
	const took = process.cpuUsage(start).user / 1000;
	check(input, layout);
	assert.ok(took < 15000, `${took} ms`);
	assert.deepEqual(layout.left, [0, 0, 0]);
	assert.deepEqual(nest(input), layout);
});
