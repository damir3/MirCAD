import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initModel, { AssemblyBodies, rebuild_part } from '../web/pkg/mircad_kernel.js';
import { beltDistance, beltGroove, beltGroups, beltLength, beltProfile, beltProfiles, beltTooth, type BeltGroove, type BeltId } from '../frontend/src/beltCatalog';
import type { ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { defaultDimension, dimensionKeys, gearDiameters, primitiveStepShape, pulleyLength, validShape, type GearShape } from '../frontend/src/primitives';
import { emptyProject, type PrimitiveFeature } from '../frontend/src/project';

const belts = Object.keys(beltProfiles) as BeltId[];

function pulley(belt: BeltId, teeth: number, more: Partial<GearShape> = {}): GearShape {
	return { type: 'gear', ...Object.fromEntries(dimensionKeys('gear').map(key => [key, defaultDimension('gear', key)])),
		gearType: 'pulley', hand: 'right', boreType: 'round', pitchType: 'module', flanges: 'none', bore: 0, belt, teeth, ...more } as GearShape;
}

function near(value: number, expected: number, tolerance: number, message: string): void {
	assert.ok(Math.abs(value - expected) <= tolerance, `${message}: ${value}, not ${expected}`);
}

test('every belt is in one group of the list', () => {
	assert.deepEqual(beltGroups.flatMap(([, ids]) => ids).sort(), [...belts].sort());
	assert.equal(new Set(belts.map(id => beltProfile(id).label)).size, belts.length);
});

test('pulleys have the diameters of their standards', () => {
	// ISO 5294:1989, table 5: the pitch and outside diameters with 18 and with 40 teeth.
	const inch: Partial<Record<BeltId, [number, number, number, number]>> = {
		mxl: [11.64, 11.13, 25.87, 25.36], xxl: [18.19, 17.68, 40.43, 39.92], xl: [29.11, 28.6, 64.68, 64.17], l: [54.57, 53.81, 121.28, 120.51],
		h: [72.77, 71.39, 161.7, 160.33], xh: [127.34, 124.55, 282.98, 280.18], xxh: [181.91, 178.87, 404.25, 401.21],
	};
	for (const [belt, [pitch18, outside18, pitch40, outside40]] of Object.entries(inch) as [BeltId, [number, number, number, number]][]) {
		for (const [teeth, pitch, outside] of [[18, pitch18, outside18], [40, pitch40, outside40]]) {
			const sizes = gearDiameters(pulley(belt, teeth));
			near(sizes.pitch, pitch, 0.011, `${belt} ${teeth} pitch`);
			near(sizes.tip, outside, 0.011, `${belt} ${teeth} outside`);
		}
	}
	// The outside diameters of stock T pulleys with 12, 20 and 40 teeth, which makers round to 0.05 mm.
	const metric: Partial<Record<BeltId, number[]>> = { t2_5: [9, 15.4, 31.3], t5: [18.25, 31, 62.85], t10: [36.35, 61.8, 125.45] };
	for (const [belt, outsides] of Object.entries(metric) as [BeltId, number[]][]) {
		for (const [index, teeth] of [12, 20, 40].entries()) near(gearDiameters(pulley(belt, teeth)).tip, outsides[index], 0.051, `${belt} ${teeth}`);
	}
	// Stock 1.5GT pulleys (Wolfer and Misumi).
	for (const [teeth, pitch, outside] of [[10, 4.77, 4.31], [18, 8.59, 8.13], [36, 17.19, 16.73], [105, 50.13, 49.67]]) {
		const sizes = gearDiameters(pulley('gt2_1_5m', teeth));
		near(sizes.pitch, pitch, 0.006, `1.5GT ${teeth} pitch`);
		near(sizes.tip, outside, 0.006, `1.5GT ${teeth} outside`);
	}
	// A turn of a pulley moves its belt by a pitch for each tooth.
	for (const belt of belts) near(Math.PI * gearDiameters(pulley(belt, 23)).pitch, 23 * beltProfile(belt).pitch, 1e-9, belt);
});

test('T pulleys of up to 20 teeth have the tighter groove', () => {
	assert.equal(beltGroove('t5', 20).depth, 1.25);
	assert.equal(beltGroove('t5', 21).depth, 1.95);
	assert.deepEqual(beltGroove('gt2_2m', 10), beltGroove('gt2_2m', 60));
});

/** Builds the pulley alone and gives its volume, or what the kernel has against it. */
function built(shape: GearShape): { volume: number } | { failure: string } {
	const step: ModelStep = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], shape: primitiveStepShape(shape), operation: 'new', target: null };
	const part = rebuild_part(JSON.stringify([step]));
	const bodies = new AssemblyBodies();
	try {
		const failure = part.failure();
		if (failure) return { failure };
		assert.deepEqual(Array.from(part.body_ids(), Number), [1]);
		bodies.add(part.body_record(1n));
		return { volume: bodies.volume(0) };
	} finally {
		bodies.free();
		part.free();
	}
}

test('the kernel takes every belt, from the smallest pulley up, with the volume of its profile', async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	// With fewer teeth the grooves of these are wider than the pitch at the outside circle.
	const smallest: Partial<Record<BeltId, number>> = { htd_14m: 12, t2_5: 11 };
	for (const belt of belts) {
		const { pitch } = beltProfile(belt);
		const flanged = { flanges: 'both', groovePlay: pitch * 0.03, flangeHeight: pitch / 2 } as const;
		// The backlash of a printed pulley leaves teeth between its grooves too, from 12 teeth up for T2.5.
		for (const [teeth, more] of [[smallest[belt] ?? 10, {}], [belt === 't2_5' ? 12 : smallest[belt] ?? 10, { groovePlay: 0.2 }], [20, flanged], [30, {}]] as const) {
			const shape = pulley(belt, teeth, { width: 2 * pitch, ...more });
			const name = `${belt} ${teeth}`;
			assert.ok(validShape(shape), name);
			const result = built(shape);
			assert.ok('volume' in result, `${name}: ${'failure' in result && result.failure}`);
			// The toothed rim is between the root and outside circles.
			const { tip, root } = gearDiameters(shape);
			const disc = (diameter: number) => Math.PI * diameter ** 2 / 4;
			const rim = result.volume - (pulleyLength(shape) - shape.width) * disc(tip + 2 * shape.flangeHeight);
			assert.ok(rim > disc(root) * shape.width && rim < disc(tip) * shape.width, `${name}: ${rim}`);
		}
	}
	for (const [belt, teeth] of Object.entries(smallest) as [BeltId, number][]) {
		const result = built(pulley(belt, teeth - 1));
		assert.ok('failure' in result && /use more teeth/.test(result.failure), belt);
	}
});

/** How wide a belt's tooth, or a groove in a straight rack, is at `depth`: from its sides, without the rounded edges. */
function widthAt({ depth: full, sides }: Pick<BeltGroove, 'depth' | 'sides'>, depth: number): number {
	if (sides.type === 'arcs') return 2 * (Math.sqrt(sides.radius ** 2 - depth ** 2) - sides.offset);
	if (sides.type === 'round') return 2 * Math.sqrt(sides.radius ** 2 - Math.max(depth - (full - sides.radius), 0) ** 2);
	const from = sides.widthAt === 'top' ? 0 : full;
	return sides.width - 2 * (depth - from) * Math.tan(sides.angle * Math.PI / 180);
}

test('every belt tooth fits the grooves of its pulleys', () => {
	for (const belt of belts) {
		const { beltTooth: tooth, beltThickness } = beltTooth(belt);
		assert.ok(beltThickness > tooth.depth + tooth.pitchLine, `${belt}: the pitch line is inside the belt`);
		for (const teeth of [12, 60]) {
			const groove = beltGroove(belt, teeth);
			assert.equal(tooth.pitch, groove.pitch);
			assert.equal(tooth.pitchLine, groove.pitchLine);
			assert.ok(tooth.depth <= groove.depth, `${belt} ${teeth}: height`);
			// The arcs of the GT tooth are the groove's; below the rounded edges every other tooth is the narrower one.
			for (const at of [0.5, 0.8]) {
				const [own, room] = [tooth, groove].map(shape => widthAt(shape, at * tooth.depth));
				assert.ok(own <= room + 1e-9 && own > 0.8 * room, `${belt} ${teeth} at ${at}: ${own} in ${room}`);
			}
		}
	}
	// T10: 5.3 mm at the root and 3.5 mm at the tip, as the makers give them.
	near(widthAt(beltTooth('t10').beltTooth, 2.5), 3.5, 0.03, 'T10 tip');
	near(widthAt(beltTooth('t5').beltTooth, 1.2), 1.8, 0.03, 'T5 tip');
	near(widthAt(beltTooth('t2_5').beltTooth, 0.7), 1, 0.03, 'T2.5 tip');
});

test('GT teeth end in the round tip of the maker\'s drawing', () => {
	assert.deepEqual([beltTooth('gt2_2m').beltThickness, beltTooth('gt2_2m').beltTooth.depth], [1.38, 0.75]);
	const tips: Partial<Record<BeltId, number>> = { gt2_1_5m: 0.42, gt2_2m: 0.555, gt2_3m: 0.85, gt2_5m: 1.37 };
	for (const [belt, radius] of Object.entries(tips) as [BeltId, number][]) {
		const { depth, sides } = beltTooth(belt).beltTooth;
		assert.ok(sides.type === 'arcs');
		// The circle that touches both sides from within and ends at the tooth's height.
		near((sides.radius ** 2 - sides.offset ** 2 - depth ** 2) / (2 * (sides.radius - depth)), radius, 0.012, belt);
	}
});

test('the teeth of a belt set the distance between its pulleys', () => {
	assert.deepEqual(beltDistance('gt2_2m', 32, [20, 20]), { least: 33 });
	const equal = beltDistance('gt2_2m', 100, [20, 20]);
	near('distance' in equal ? equal.distance : NaN, 80, 1e-9, 'equal pulleys');
	const other = beltDistance('t5', 90, [15, 40]);
	assert.ok('distance' in other);
	near(beltLength(15 * 5 / 2 / Math.PI, 40 * 5 / 2 / Math.PI, other.distance), 450, 1e-9, 'length');
});

test('the kernel puts every belt on its two pulleys', async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const step = (id: number, shape: GearShape, gears: GearShape[]): ModelStep => ({ kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		shape: primitiveStepShape(shape, gear => gears[gear - 1]), operation: 'new', target: null });
	const still = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
	for (const belt of belts) {
		const { pitch, thickness, tooth, minTeeth = 14 } = beltProfile(belt);
		const width = 2 * pitch;
		// The belt and the second pulley keep another profile of their own: they take it from the first pulley.
		// The first pulley has the exact grooves, the second the backlash of a printed one.
		const gears = [pulley(belt, minTeeth, { width, phase: 11 }),
			pulley('gt2_2m', 3 * minTeeth, { gearType: 'belt', width, mateTeeth: minTeeth + 9, mate: { gear: 1, position: 30 } }),
			pulley('t5', 20, { width, groovePlay: 0.2, mate: { gear: 2, position: 0 } })];
		const part = rebuild_part(JSON.stringify(gears.map((shape, index) => step(index + 1, shape, gears))));
		const bodies = new AssemblyBodies();
		try {
			assert.equal(part.failure(), undefined, belt);
			for (const id of part.body_ids()) bodies.add(part.body_record(id));
			const [first, loop, second] = [0, 1, 2].map(index => bodies.volume(index));
			const band = 3 * minTeeth * pitch * (thickness - tooth.depth) * width;
			assert.ok(loop > 1.1 * band && loop < 2.2 * band, `${belt}: ${loop}, band ${band}`);
			assert.ok(second > first, belt);
			// One belt of each kind of tooth: the shapes of the others are compared with their grooves above.
			for (const index of ['gt2_2m', 'htd_5m', 't5'].includes(belt) ? [0, 2] : []) {
				const shared = bodies.overlap(1, still, index, still);
				// Only the teeth that are just coming onto a pulley touch it, where a real belt gives.
				const volume = shared?.volume() ?? 0;
				shared?.free();
				assert.ok(volume < (index ? 0.002 : 0.004) * loop, `${belt} ${index}: ${volume} of ${loop}`);
			}
		} finally {
			bodies.free();
			part.free();
		}
	}
});

test('a belt added to a built model takes its profile from the pulley, as in a full build', async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const feature = (id: number, shape: GearShape): PrimitiveFeature => ({ kind: 'primitive', id, shape, operation: 'new', target: null, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0] });
	// The belt and the second pulley keep the default profile in their own fields.
	const features = [feature(1, pulley('gt2_1_5m', 20)), feature(2, pulley('gt2_2m', 60, { gearType: 'belt', mateTeeth: 24, mate: { gear: 1, position: 0 } })),
		feature(3, pulley('gt2_2m', 20, { mate: { gear: 2, position: 0 } }))];
	const project = { ...emptyProject(), features };
	const plan = async (targetFeatures: PrimitiveFeature[], steps: ModelStep[]) => {
		const result = await prepareModelSteps({ project, targetFeatures, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [] }, {
			parameters: () => new Map(), sketchStates: new Map(), setSketchState: () => {}, isCurrent: () => true, preparing: () => {},
			solveProjection: () => assert.fail(), pointSource: () => assert.fail(), projectFace: () => assert.fail(), bodyIds: async () => [],
		});
		assert.equal(result?.incomplete, undefined);
		assert.equal(result?.blocked.size, 0);
		return steps;
	};
	const full = await plan(features, []);
	let added: ModelStep[] = [];
	for (const next of features) added = await plan([next], [...added]);
	assert.deepEqual(added, full);
	const part = rebuild_part(JSON.stringify(added));
	try {
		assert.equal(part.failure(), undefined);
		assert.deepEqual(Array.from(part.body_ids(), Number), [1, 2, 3]);
	} finally {
		part.free();
	}
});

test('a belt with backlash has smaller teeth, and does not touch the sides of exact grooves', async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const still = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
	const made = (belt: BeltId, groovePlay: number) => {
		const gears = [pulley(belt, 20, { width: 6 }), pulley(belt, 60, { gearType: 'belt', width: 6, mateTeeth: 20, groovePlay, mate: { gear: 1, position: 0 } })];
		const steps = gears.map((shape, index): ModelStep => ({ kind: 'primitive', id: index + 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			shape: primitiveStepShape(shape, gear => gears[gear - 1]), operation: 'new', target: null }));
		const part = rebuild_part(JSON.stringify(steps));
		const bodies = new AssemblyBodies();
		try {
			const failure = part.failure();
			if (failure) return { failure };
			for (const id of part.body_ids()) bodies.add(part.body_record(id));
			const shared = bodies.overlap(1, still, 0, still);
			const overlap = shared?.volume() ?? 0;
			shared?.free();
			return { volume: bodies.volume(1), overlap };
		} finally {
			bodies.free();
			part.free();
		}
	};
	for (const belt of ['gt2_1_5m', 'gt2_2m', 'htd_3m', 't2_5', 'mxl'] as const) {
		const [exact, loose] = [made(belt, 0), made(belt, 0.2)];
		assert.ok('volume' in exact && 'volume' in loose, `${belt}: ${JSON.stringify([exact, loose])}`);
		assert.ok(loose.volume! < exact.volume! && loose.volume! > 0.6 * exact.volume!, `${belt}: ${loose.volume} of ${exact.volume}`);
		assert.ok(loose.overlap! < 1e-3 * loose.volume!, `${belt}: ${loose.overlap}`);
	}
	const none = made('gt2_1_5m', 1);
	assert.match(none.failure ?? '', /leaves no teeth on the belt/);
});

test('a belt with negative backlash cuts a slot that the belt fits in', async () => {
	await initModel({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const still = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
	const place = { kind: 'primitive', support: null, plane: { axis: 'XY', offset: 0 }, operation: 'new', target: null } as const;
	for (const belt of ['gt2_1_5m', 'gt2_2m', 'htd_3m', 't2_5', 'mxl'] as const) {
		const { pitch } = beltProfile(belt);
		const loop = pulley(belt, 60, { gearType: 'belt', width: 6, mateTeeth: 20, mate: { gear: 1, position: 0 } });
		const gears = [pulley(belt, 20, { width: 6 }), { ...loop, groovePlay: -0.2 }, loop];
		const gear = (shape: GearShape) => primitiveStepShape(shape, id => gears[id - 1]);
		// A clamp on a straight run of the belt: 5 pitches long, between the pulleys, with a floor of 2 mm that holds its halves together.
		const steps: ModelStep[] = [{ ...place, id: 1, point: [0, 0, 0], shape: gear(gears[0]) },
			{ ...place, id: 4, point: [10 * pitch, 10 * pitch / Math.PI, -2], shape: { type: 'box', length: 5 * pitch, width: 4 * pitch, height: 8 } },
			{ ...place, id: 2, point: [0, 0, 0], shape: gear(gears[1]), operation: 'cut', target: 4 }, { ...place, id: 3, point: [0, 0, 0], shape: gear(loop) }];
		const part = rebuild_part(JSON.stringify(steps));
		const bodies = new AssemblyBodies();
		try {
			assert.equal(part.failure(), undefined, belt);
			const ids = Array.from(part.body_ids(), Number);
			for (const id of ids) bodies.add(part.body_record(BigInt(id)));
			const [clamp, fitted] = [ids.findIndex(id => id !== 1 && id !== 3), ids.indexOf(3)];
			const shared = bodies.overlap(fitted, still, clamp, still);
			assert.ok((shared?.volume() ?? 0) < 1e-6, `${belt}: ${shared?.volume()}`);
			shared?.free();
			// The slot is a little larger than the belt in it.
			const exact = rebuild_part(JSON.stringify(steps.map(step => step.id === 2 ? { ...step, shape: gear(loop) } : step).filter(step => step.id !== 3)));
			const tight = new AssemblyBodies();
			for (const id of exact.body_ids()) if (id !== 1n) tight.add(exact.body_record(id));
			const sum = (from: AssemblyBodies, indices: number[]) => indices.reduce((total, index) => total + from.volume(index), 0);
			const loose = sum(bodies, ids.flatMap((id, index) => id === 1 || id === 3 ? [] : [index]));
			const close = sum(tight, Array.from(exact.body_ids()).filter(id => id !== 1n).map((_, index) => index));
			assert.ok(loose < close && loose > 0.8 * close, `${belt}: ${loose} of ${close}`);
			tight.free();
			exact.free();
		} finally {
			bodies.free();
			part.free();
		}
	}
});
