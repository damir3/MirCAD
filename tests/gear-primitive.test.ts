import assert from 'node:assert/strict';
import test from 'node:test';
import { activeDimensions, bevelCone, defaultDimension, primitiveDimensions, toothStandardOf, toothStandards, toothStandardValues, type PrimitiveDimension, gearModule, wormLead, gearDiameters, gearError, gearMesh, resolveGear, validShape, type PrimitiveShape } from '../frontend/src/primitives';
import { emptyProject, readProject } from '../frontend/src/project';
import { resolveFeature } from '../frontend/src/featureParameters';

type GearShape = Extract<PrimitiveShape, { type: 'gear' }>;

const spur: GearShape = { type: 'gear', gearType: 'spur', module: 2, teeth: 20, pressureAngle: 20, shift: 0, addendum: 1,
	clearance: 0.25, rootRadius: 0.38, backlash: 0, width: 10, bore: 8, rim: 30, base: 3, phase: 0, helix: 0, hand: 'right',
	mateTeeth: 30, shaftAngle: 90, starts: 1, wormDiameter: 10,
	boreType: 'round', keyWidth: 2, keyDepth: 1, flatDepth: 0.5, chamfer: 0,
	pitchType: 'module', diametralPitch: 32 };

test('Gear shows only the fields of its type', () => {
	const fields = (type: GearShape['gearType']) => activeDimensions('gear', 'revolution_pitch', 'solid', type);
	assert.ok(fields('spur').includes('bore') && !fields('spur').includes('rim') && !fields('spur').includes('base'));
	assert.ok(fields('internal').includes('rim') && !fields('internal').includes('bore'));
	assert.ok(fields('rack').includes('base') && !fields('rack').includes('rim'));
});

test('Gear diameters follow ISO 21771 for external and internal gears', () => {
	assert.deepEqual(gearDiameters(spur), { pitch: 40, tip: 44, root: 35 });
	const shifted = gearDiameters({ ...spur, shift: 0.5 });
	assert.equal(shifted.tip, 46);
	assert.equal(shifted.root, 37);
	const ring = gearDiameters({ ...spur, gearType: 'internal' });
	assert.deepEqual(ring, { pitch: 40, tip: 36, root: 45 });
});

test('Gear validation rejects shapes the kernel cannot build', () => {
	assert.ok(validShape(spur));
	assert.ok(!validShape({ ...spur, teeth: 20.5 }));
	assert.ok(!validShape({ ...spur, pressureAngle: 50 }));
	assert.match(gearError({ ...spur, teeth: 3 }) ?? '', /at least 4 teeth/);
	assert.match(gearError({ ...spur, bore: 40 }) ?? '', /bore/);
	assert.match(gearError({ ...spur, gearType: 'internal', rim: 46 }) ?? '', /at least 49 mm/);
	assert.equal(gearError({ ...spur, gearType: 'internal', rim: 50 }), undefined);
	assert.ok(validShape({ ...spur, gearType: 'rack', teeth: 1 }));
	assert.ok(!validShape({ ...spur, gearType: 'worm' as GearShape['gearType'] }));
	assert.ok(!validShape({ ...spur, gearType: 'helical', helix: 50 }));
	assert.ok(!validShape({ ...spur, hand: 'up' as GearShape['hand'] }));
	assert.match(gearError({ ...spur, gearType: 'herringbone', helix: 0 }) ?? '', /helix angle/);
});

test('Gear features round-trip through a project and resolve expressions', () => {
	const project = emptyProject();
	const feature = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: spur, expressions: { 'primitive-teeth': 'z' } };
	const loaded = readProject(JSON.stringify({ ...project, features: [feature] }));
	const read = loaded.features[0];
	assert.equal(read.kind, 'primitive');
	assert.deepEqual(read.kind === 'primitive' && read.shape, spur);
	const resolved = resolveFeature(read, new Map([['z', 30]]));
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind === 'primitive' && resolved.feature.shape.type === 'gear' && resolved.feature.shape.teeth, 30);
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [{ ...feature, shape: { ...spur, gearType: 'worm' } }] })));
});

test('Helical gears show a helix angle, and a meshing gear takes its partner\'s', () => {
	const fields = (type: GearShape['gearType'], mated = false) => activeDimensions('gear', 'revolution_pitch', 'solid', type, mated);
	assert.ok(!fields('spur').includes('helix'));
	for (const type of ['helical', 'herringbone', 'internal', 'rack'] as const) assert.ok(fields(type).includes('helix'), type);
	const mated = fields('helical', true);
	for (const key of ['module', 'pressureAngle', 'helix', 'phase'] as const) assert.ok(!mated.includes(key), key);
	assert.ok(mated.includes('matePosition') && mated.includes('teeth') && mated.includes('bore'));
	assert.ok(!fields('helical').includes('matePosition'));
});

test('Helical gear diameters use the transverse module', () => {
	const helical = gearDiameters({ ...spur, gearType: 'helical', helix: 20 });
	const pitch = 40 / Math.cos(20 * Math.PI / 180);
	assert.ok(Math.abs(helical.pitch - pitch) < 1e-12);
	assert.ok(Math.abs(helical.tip - (pitch + 4)) < 1e-12);
	assert.ok(Math.abs(helical.root - (pitch - 5)) < 1e-12);
	// A spur gear ignores a stored helix angle.
	assert.deepEqual(gearDiameters({ ...spur, helix: 20 }), gearDiameters(spur));
});

test('A meshing gear takes the module, pressure angle and opposite hand of its partner', () => {
	const pinion: GearShape = { ...spur, gearType: 'helical', module: 1.5, pressureAngle: 20, helix: 20, hand: 'right', teeth: 13 };
	const wheel: GearShape = { ...spur, gearType: 'spur', module: 9, helix: 0, teeth: 29, mate: { gear: 1, position: 30 } };
	const ring: GearShape = { ...spur, gearType: 'internal', teeth: 45, rim: 90, mate: { gear: 1, position: 0 } };
	const rack: GearShape = { ...spur, gearType: 'rack', teeth: 9, mate: { gear: 2, position: 0 } };
	const gears = new Map<number, GearShape>([[1, pinion], [2, wheel], [3, ring], [4, rack]]);
	const lookup = (id: number) => gears.get(id);
	const resolved = resolveGear(wheel, lookup);
	assert.ok(!('error' in resolved));
	assert.equal(resolved.shape.gearType, 'helical');
	assert.equal(resolved.shape.module, 1.5);
	assert.equal(resolved.shape.helix, 20);
	assert.equal(resolved.shape.hand, 'left');
	const inner = resolveGear(ring, lookup);
	assert.ok(!('error' in inner) && inner.shape.hand === 'right' && inner.shape.gearType === 'internal');
	// Through a chain: the rack meshes with the left-hand wheel and so is right-handed.
	const chained = resolveGear(rack, lookup);
	assert.ok(!('error' in chained) && chained.shape.hand === 'right' && chained.shape.module === 1.5);
	assert.match(('error' in resolveGear({ ...rack, mate: { gear: 4, position: 0 } }, lookup) && resolveGear({ ...rack, mate: { gear: 4, position: 0 } }, lookup).error) || '', /cannot mesh/);
	const missing = resolveGear({ ...wheel, mate: { gear: 9, position: 0 } }, lookup);
	assert.ok('error' in missing && /missing/.test(missing.error));
	const small = resolveGear({ ...ring, teeth: 10 }, lookup);
	assert.ok('error' in small && /more teeth/.test(small.error));
	const loop = resolveGear({ ...wheel, mate: { gear: 5, position: 0 } }, id => id === 5 ? { ...wheel, mate: { gear: 5, position: 0 } } : undefined);
	assert.ok('error' in loop);
	assert.ok(validShape(wheel));
});

test('Gear mesh reports the ISO centre distance and contact ratio', () => {
	const a: GearShape = { ...spur, module: 3, teeth: 12, shift: 0.6 };
	const b: GearShape = { ...spur, module: 3, teeth: 24, shift: 0.36 };
	assert.ok(Math.abs(gearMesh(a, b).distance - 56.4999) < 1e-3);
	const same: GearShape = { ...spur, module: 1, teeth: 20 };
	const mesh = gearMesh(same, same);
	assert.ok(Math.abs(mesh.distance - 20) < 1e-12);
	assert.ok(Math.abs((mesh.transverse ?? 0) - 1.557) < 1e-3);
	assert.equal(mesh.overlap, undefined);
	const helical: GearShape = { ...same, gearType: 'helical', helix: 20, width: 10 };
	const twisted = gearMesh(helical, { ...helical, hand: 'left' });
	assert.ok(Math.abs(twisted.distance - 20 / Math.cos(20 * Math.PI / 180)) < 1e-9);
	assert.ok(Math.abs((twisted.overlap ?? 0) - 10 * Math.sin(20 * Math.PI / 180) / Math.PI) < 1e-12);
	const ring = gearMesh({ ...same, gearType: 'internal', teeth: 40 }, same);
	assert.ok(Math.abs(ring.distance - 10) < 1e-9);
	assert.ok(Math.abs(gearMesh({ ...same, gearType: 'rack' }, { ...same, shift: 0.5 }).distance - 10.5) < 1e-12);
});

test('Old gears load as straight right-hand gears, and meshes round-trip', () => {
	const project = emptyProject();
	const { helix: _helix, hand: _hand, ...legacy } = spur;
	const base = { kind: 'primitive', support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], operation: 'new', target: null };
	const loaded = readProject(JSON.stringify({ ...project, features: [{ ...base, id: 1, shape: legacy }] }));
	const first = loaded.features[0];
	assert.ok(first.kind === 'primitive' && first.shape.type === 'gear' && first.shape.helix === 0 && first.shape.hand === 'right');
	const mated = { ...spur, mate: { gear: 1, position: 45 } };
	const pair = readProject(JSON.stringify({ ...project, features: [{ ...base, id: 1, shape: spur },
		{ ...base, id: 2, shape: mated, expressions: { 'primitive-mate-position': 'angle' } }] }));
	const second = pair.features[1];
	assert.deepEqual(second.kind === 'primitive' && second.shape, mated);
	const resolved = resolveFeature(second, new Map([['angle', 60]]));
	assert.equal(resolved.error, undefined);
	assert.equal(resolved.feature.kind === 'primitive' && resolved.feature.shape.type === 'gear' && resolved.feature.shape.mate?.position, 60);
	// A mesh with a gear that comes later is refused.
	assert.throws(() => readProject(JSON.stringify({ ...project, features: [{ ...base, id: 2, shape: mated }, { ...base, id: 1, shape: spur }] })));
});

test('Bevel gears show their mate and shaft angle, and mesh only with a bevel gear made for them', () => {
	const fields = activeDimensions('gear', 'revolution_pitch', 'solid', 'bevel');
	assert.ok(fields.includes('mateTeeth') && fields.includes('shaftAngle') && fields.includes('bore'));
	assert.ok(!fields.includes('helix') && !activeDimensions('gear', 'revolution_pitch', 'solid', 'spur').includes('mateTeeth'));
	const mated = activeDimensions('gear', 'revolution_pitch', 'solid', 'bevel', true);
	assert.ok(!mated.includes('mateTeeth') && !mated.includes('shaftAngle') && mated.includes('matePosition'));
	const pinion: GearShape = { ...spur, gearType: 'bevel', module: 2, teeth: 20, mateTeeth: 30, shaftAngle: 90, width: 10, bore: 6 };
	const cone = bevelCone(pinion);
	assert.ok(Math.abs(cone.angle - Math.atan(20 / 30)) < 1e-12);
	assert.ok(Math.abs(cone.distance - Math.hypot(20, 30)) < 1e-9);
	const heel = gearDiameters(pinion);
	assert.equal(heel.pitch, 40);
	assert.ok(Math.abs(heel.tip - (40 + 4 * Math.cos(cone.angle))) < 1e-12);
	assert.equal(gearError(pinion), undefined);
	assert.match(gearError({ ...pinion, width: 20 }) ?? '', /half the cone distance/);
	assert.match(gearError({ ...pinion, shaftAngle: 5 }) ?? '', /shaft angle/);
	assert.ok(!validShape({ ...pinion, mateTeeth: 2.5 }));
	const wheel: GearShape = { ...spur, gearType: 'bevel', teeth: 7, mateTeeth: 3, shaftAngle: 45, module: 7, mate: { gear: 1, position: 0 } };
	const lookup = (id: number) => id === 1 ? pinion : undefined;
	const resolved = resolveGear(wheel, lookup);
	assert.ok(!('error' in resolved));
	assert.equal(resolved.shape.mateTeeth, 20);
	assert.equal(resolved.shape.shaftAngle, 90);
	assert.equal(resolved.shape.module, 2);
	// It has the teeth the pinion was made for, and shows no tooth count of its own.
	assert.equal(resolved.shape.teeth, 30);
	assert.ok(!mated.includes('teeth') && activeDimensions('gear', 'revolution_pitch', 'solid', 'spur', true).includes('teeth'));
	const spurMate = resolveGear({ ...spur, mate: { gear: 1, position: 0 } }, lookup);
	assert.ok('error' in spurMate && /bevel/.test(spurMate.error));
});

test('A worm and its wheel show their own fields and share the worm\'s', () => {
	const worm = activeDimensions('gear', 'revolution_pitch', 'solid', 'worm');
	assert.ok(worm.includes('starts') && worm.includes('wormDiameter') && worm.includes('bore'));
	assert.ok(!worm.includes('teeth') && !worm.includes('helix') && !worm.includes('shift') && !worm.includes('rootRadius'));
	const wheel = activeDimensions('gear', 'revolution_pitch', 'solid', 'worm_wheel');
	assert.ok(wheel.includes('teeth') && wheel.includes('starts') && wheel.includes('wormDiameter') && !wheel.includes('helix'));
	assert.ok(!activeDimensions('gear', 'revolution_pitch', 'solid', 'spur').includes('starts'));
	const matedWheel = activeDimensions('gear', 'revolution_pitch', 'solid', 'worm_wheel', true);
	assert.ok(matedWheel.includes('teeth') && !matedWheel.includes('starts') && !matedWheel.includes('wormDiameter'));
	const screw: GearShape = { ...spur, gearType: 'worm', module: 1, starts: 2, wormDiameter: 12, width: 20, bore: 0, hand: 'left',
		backlash: 0.15, clearance: 0.3 };
	assert.equal(gearError(screw), undefined);
	assert.ok(Math.abs(wormLead(screw) - Math.atan(2 / 12)) < 1e-12);
	assert.deepEqual(gearDiameters(screw), { pitch: 12, tip: 14, root: 12 - 2.6 });
	assert.match(gearError({ ...screw, wormDiameter: 4 }) ?? '', /worm diameter must be more than 4.6 mm/);
	assert.match(gearError({ ...screw, starts: 9 }) ?? '', /1 to 8 starts/);
	assert.match(gearError({ ...screw, starts: 8, wormDiameter: 6 }) ?? '', /lead angle/);
	assert.match(gearError({ ...screw, addendum: 2.5, wormDiameter: 30 }) ?? '', /point/);
	assert.ok(!validShape({ ...screw, starts: 1.5 }));
	// A wheel meshing with the worm takes its starts, diameter and hand.
	const gear: GearShape = { ...spur, gearType: 'worm_wheel', module: 3, teeth: 30, mate: { gear: 1, position: 0 } };
	const lookup = (id: number) => id === 1 ? screw : undefined;
	const resolved = resolveGear(gear, lookup);
	assert.ok(!('error' in resolved));
	assert.equal(resolved.shape.starts, 2);
	assert.equal(resolved.shape.wormDiameter, 12);
	assert.equal(resolved.shape.hand, 'left');
	assert.equal(resolved.shape.module, 1);
	assert.equal(gearDiameters(resolved.shape).pitch, 30);
	const mesh = gearMesh(resolved.shape, screw);
	assert.equal(mesh.distance, 21);
	assert.equal(mesh.ratio, 15);
	assert.match(gearError({ ...resolved.shape, teeth: 8 }) ?? '', /at least 10 teeth/);
	// Neither meshes with anything else.
	for (const [own, partner] of [[{ ...spur, mate: { gear: 1, position: 0 } }, screw], [{ ...screw, mate: { gear: 1, position: 0 } }, spur],
		[{ ...screw, mate: { gear: 1, position: 0 } }, screw]] as const) {
		const result = resolveGear(own, (id: number) => id === 1 ? partner : undefined);
		assert.ok('error' in result && /worm/.test(result.error), JSON.stringify(result));
	}
});

test('A bore takes a keyway or a flat, and a meshing gear a ratio', () => {
	const fields = (bore: GearShape['boreType'], type: GearShape['gearType'] = 'spur') =>
		activeDimensions('gear', 'revolution_pitch', 'solid', type, false, { bore });
	assert.ok(!fields('round').includes('keyWidth') && !fields('round').includes('flatDepth'));
	assert.ok(fields('keyway').includes('keyWidth') && fields('keyway').includes('keyDepth') && !fields('keyway').includes('flatDepth'));
	assert.ok(fields('d_flat').includes('flatDepth') && fields('d_flat', 'worm').includes('flatDepth'));
	assert.ok(!fields('keyway', 'internal').includes('keyWidth') && !fields('keyway', 'rack').includes('keyWidth'));
	const keyed: GearShape = { ...spur, bore: 8, boreType: 'keyway', keyWidth: 3, keyDepth: 1.5 };
	assert.equal(gearError(keyed), undefined);
	assert.match(gearError({ ...keyed, keyWidth: 8 }) ?? '', /narrower than the bore/);
	assert.match(gearError({ ...keyed, keyDepth: 25 }) ?? '', /one module of material/);
	assert.match(gearError({ ...keyed, boreType: 'd_flat', flatDepth: 4 }) ?? '', /flat's depth/);
	assert.equal(gearError({ ...keyed, boreType: 'd_flat', flatDepth: 0.5 }), undefined);
	assert.ok(!validShape({ ...keyed, boreType: 'square' as GearShape['boreType'] }));
	// The ratio shows only on a meshing gear whose teeth it can set.
	const mated = (type: GearShape['gearType'], partner?: GearShape['gearType']) =>
		activeDimensions('gear', 'revolution_pitch', 'solid', type, true, { partner }).includes('gearRatio');
	assert.ok(mated('spur', 'spur') && mated('internal', 'helical') && mated('worm_wheel', 'worm'));
	assert.ok(!mated('spur') && !mated('rack', 'spur') && !mated('spur', 'rack') && !mated('bevel', 'bevel') && !mated('worm', 'worm_wheel'));
	assert.ok(!activeDimensions('gear', 'revolution_pitch', 'solid', 'spur').includes('gearRatio'));
});

test('Gear teeth take a tip chamfer that fits the addendum and the face', () => {
	const fields = (type: GearShape['gearType']) => activeDimensions('gear', 'revolution_pitch', 'solid', type);
	assert.ok(fields('spur').includes('chamfer') && fields('internal').includes('chamfer') && fields('worm').includes('chamfer'));
	assert.ok(!fields('bevel').includes('chamfer') && !fields('rack').includes('chamfer'));
	assert.equal(gearError({ ...spur, chamfer: 1 }), undefined);
	assert.match(gearError({ ...spur, chamfer: 2.5 }) ?? '', /at most the addendum, 2 mm/);
	assert.match(gearError({ ...spur, chamfer: 1.5, width: 3 }) ?? '', /face width/);
	assert.ok(!validShape({ ...spur, chamfer: -1 }));
});

test('An inch gear takes its module from its diametral pitch, and its mate takes both', () => {
	const fields = activeDimensions('gear', 'revolution_pitch', 'solid', 'spur', false, { pitch: 'diametral_pitch' });
	assert.ok(fields.includes('diametralPitch') && !fields.includes('module'));
	assert.ok(!activeDimensions('gear', 'revolution_pitch', 'solid', 'spur').includes('diametralPitch'));
	assert.ok(!activeDimensions('gear', 'revolution_pitch', 'solid', 'spur', true, { pitch: 'diametral_pitch' }).includes('diametralPitch'));
	const inch: GearShape = { ...spur, pitchType: 'diametral_pitch', diametralPitch: 32, module: 7, teeth: 32, bore: 0 };
	assert.equal(gearModule(inch), 25.4 / 32);
	const own = resolveGear(inch, () => undefined);
	assert.ok(!('error' in own));
	// 32 teeth at 32 DP: a pitch diameter of an inch.
	assert.ok(Math.abs(gearDiameters(own.shape).pitch - 25.4) < 1e-12);
	const mate: GearShape = { ...spur, teeth: 64, bore: 0, mate: { gear: 1, position: 0 } };
	const resolved = resolveGear(mate, (id: number) => id === 1 ? inch : undefined);
	assert.ok(!('error' in resolved));
	assert.equal(resolved.shape.module, 25.4 / 32);
	assert.equal(resolved.shape.pitchType, 'diametral_pitch');
	assert.ok(Math.abs(gearMesh(resolved.shape, resolved.partner!).distance - 1.5 * 25.4) < 1e-9);
	assert.ok(!validShape({ ...inch, pitchType: 'circular' as GearShape['pitchType'] }));
});

test('the tooth standards: the default is the printing one, and each is recognised from its fields', () => {
	const active = activeDimensions('gear', 'revolution_pitch', 'solid', 'spur', false);
	const defaults = Object.fromEntries((Object.keys(primitiveDimensions) as PrimitiveDimension[]).map(key => [key, defaultDimension('gear', key)]));
	assert.equal(toothStandardOf(defaults, active), 'print');
	for (const id of Object.keys(toothStandards) as (keyof typeof toothStandards)[]) {
		const values = { ...defaults, ...toothStandardValues(id, active) };
		assert.equal(toothStandardOf(values, active), id, id);
		assert.equal(validShape({ ...spur, ...toothStandardValues(id, active) }), true, id);
		assert.equal(gearError({ ...spur, ...toothStandardValues(id, active) }), undefined, id);
	}
	assert.equal(toothStandardOf({ ...defaults, clearance: 0.27 }, active), undefined);
	// A worm has no root radius: a standard sets and matches only the fields it shows.
	const worm = activeDimensions('gear', 'revolution_pitch', 'solid', 'worm', false);
	assert.equal('rootRadius' in toothStandardValues('iso_b', worm), false);
	assert.equal(toothStandardOf({ ...defaults, ...toothStandardValues('iso_b', worm) }, worm), 'iso_a');
});
