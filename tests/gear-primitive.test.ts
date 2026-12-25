import assert from 'node:assert/strict';
import test from 'node:test';
import { activeDimensions, beltThickness, bevelCone, canMesh, defaultDimension, primitiveDimensions, toothStandardOf, toothStandards, toothStandardValues, type PrimitiveDimension, gearModule, wormLead, gearDiameters, gearError, gearMesh, primitiveStepShape, resolveGear, toothedFace, validShape, type PrimitiveShape } from '../frontend/src/primitives';
import { emptyProject, readProject } from '../frontend/src/project';
import { resolveFeature } from '../frontend/src/featureParameters';

type GearShape = Extract<PrimitiveShape, { type: 'gear' }>;

const spur: GearShape = { type: 'gear', gearType: 'spur', module: 2, teeth: 20, pressureAngle: 20, shift: 0, addendum: 1,
	clearance: 0.25, rootRadius: 0.38, backlash: 0, width: 10, bore: 8, rim: 30, base: 3, phase: 0, helix: 0, hand: 'right',
	mateTeeth: 30, shaftAngle: 90, starts: 1, wormDiameter: 10,
	boreType: 'round', keyWidth: 2, keyDepth: 1, flatDepth: 0.5, chamfer: 0,
	pitchType: 'module', diametralPitch: 32,
	belt: 'gt2_2m', groovePlay: 0, flanges: 'none', flangeHeight: 1.5, flangeThickness: 1 };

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

test('A belt pulley shows its teeth, bore and flanges, and takes its tooth size from the belt', () => {
	const fields = (options: Parameters<typeof activeDimensions>[5] = {}) => activeDimensions('gear', 'revolution_pitch', 'solid', 'pulley', false, options);
	assert.deepEqual(fields(), ['teeth', 'width', 'groovePlay', 'bore', 'phase']);
	assert.deepEqual(fields({ flanges: 'both', bore: 'd_flat' }), ['teeth', 'width', 'groovePlay', 'flangeHeight', 'flangeThickness', 'bore', 'flatDepth', 'phase']);
	const spurFields = activeDimensions('gear', 'revolution_pitch', 'solid', 'spur', false, { flanges: 'both' });
	assert.ok(!spurFields.includes('groovePlay') && !spurFields.includes('flangeHeight'));
	const pulley: GearShape = { ...spur, gearType: 'pulley', belt: 'gt2_2m', teeth: 20, bore: 5 };
	assert.ok(validShape(pulley));
	// The common GT2 pulley of 20 teeth: 40 mm of belt a turn, 12.22 mm across.
	assert.ok(Math.abs(gearDiameters(pulley).pitch * Math.PI - 40) < 1e-9);
	assert.ok(Math.abs(gearDiameters(pulley).tip - 12.22) < 0.01);
	// The backlash goes around the belt's tooth: the grooves are deeper by half of it, and the outside stays.
	const loose = gearDiameters({ ...pulley, groovePlay: 0.2 });
	assert.equal(loose.tip, gearDiameters(pulley).tip);
	assert.ok(Math.abs(gearDiameters(pulley).root - loose.root - 0.2) < 1e-9);
	assert.equal(defaultDimension('gear', 'groovePlay'), 0);
	assert.match(gearError({ ...pulley, groovePlay: -0.1 }) ?? '', /Only a belt/);
	// The spur gear's fields that it does not show change nothing.
	assert.deepEqual(gearDiameters({ ...pulley, module: 9, addendum: 3 }), gearDiameters(pulley));
	assert.match(gearError({ ...pulley, teeth: 9 }) ?? '', /at least 10 teeth/);
	assert.match(gearError({ ...pulley, bore: 9.5 }) ?? '', /under the grooves/);
	assert.ok(!validShape({ ...pulley, groovePlay: -0.1 }));
	assert.ok(!validShape({ ...pulley, belt: 'gt9' as GearShape['belt'] }));
	assert.ok(!validShape({ ...pulley, flanges: 'left' as GearShape['flanges'] }));
	// The kernel gets the groove; other gears go as they are.
	const step = primitiveStepShape(pulley);
	assert.equal('groove' in step && step.groove?.pitch, 2);
	assert.equal(primitiveStepShape(spur), spur);
	// The outline of the teeth is on the end without a flange.
	assert.deepEqual((['none', 'start', 'end', 'both'] as const).map(flanges => toothedFace({ ...pulley, flanges })), ['start', 'end', 'start', undefined]);
	assert.equal(toothedFace({ ...spur, flanges: 'both' }), 'start');
});

test('A pulley meshes with no gear', () => {
	const pulley: GearShape = { ...spur, gearType: 'pulley' };
	const belt: GearShape = { ...spur, gearType: 'belt', teeth: 90, mate: { gear: 2, position: 0 } };
	assert.ok('error' in resolveGear({ ...belt, mate: { gear: 1, position: 0 } }, id => id === 1 ? spur : undefined));
	assert.ok('error' in resolveGear({ ...spur, mate: { gear: 1, position: 0 } }, id => id === 1 ? belt : pulley));
	for (const [own, partner] of [[pulley, spur], [spur, pulley], [pulley, pulley]]) {
		const result = resolveGear({ ...own, mate: { gear: 1, position: 0 } }, id => id === 1 ? partner : undefined);
		assert.ok('error' in result && /does not mesh/.test(result.error));
	}
});

test('A timing belt goes around a pulley, and its second pulley takes its place and teeth from the belt', () => {
	const fields = (type: GearShape['gearType'], mated = true) => activeDimensions('gear', 'revolution_pitch', 'solid', type, mated, { flanges: 'none' });
	assert.deepEqual(fields('belt'), ['teeth', 'width', 'mateTeeth', 'groovePlay', 'matePosition']);
	assert.deepEqual(fields('pulley'), ['width', 'groovePlay', 'bore']);
	assert.ok(fields('spur', false).includes('width'));
	assert.deepEqual([canMesh('belt', 'pulley'), canMesh('pulley', 'belt'), canMesh('belt', 'belt'), canMesh('pulley', 'pulley'), canMesh('belt', 'spur'), canMesh('spur', 'belt'), canMesh('spur', 'rack')],
		[true, true, false, false, false, false, true]);

	const first: GearShape = { ...spur, gearType: 'pulley', belt: 'htd_5m', teeth: 20, width: 10, flanges: 'both' };
	const belt: GearShape = { ...spur, gearType: 'belt', teeth: 80, width: 9, mateTeeth: 40, mate: { gear: 1, position: 90 } };
	const second: GearShape = { ...spur, gearType: 'pulley', teeth: 17, width: 10, mate: { gear: 2, position: 0 } };
	const gears = (more: Record<number, GearShape> = {}) => (id: number) => ({ 1: first, 2: belt, ...more })[id];
	const loop = resolveGear(belt, gears());
	assert.ok(!('error' in loop) && loop.partner);
	assert.equal(loop.shape.belt, 'htd_5m');
	assert.equal(gearError(loop.shape), undefined);
	// Backlash makes the belt's teeth smaller; a negative one the whole belt larger, which a slot for it is cut with.
	for (const [groovePlay, thickness] of [[0, 3.8], [0.2, 3.7], [-0.2, 4]]) {
		const shape = { ...loop.shape, groovePlay };
		assert.ok(validShape(shape), String(groovePlay));
		assert.ok(Math.abs(beltThickness(shape) - thickness) < 1e-9, String(groovePlay));
	}
	const { distance, ratio } = gearMesh(loop.shape, loop.partner);
	assert.equal(ratio, 2);
	assert.ok(Math.abs(distance - 123.98) < 0.01, String(distance));
	const end = resolveGear(second, gears());
	assert.ok(!('error' in end));
	assert.deepEqual([end.shape.belt, end.shape.teeth], ['htd_5m', 40]);

	// The kernel gets the first pulley's profile for all three.
	const steps = [belt, second].map(shape => primitiveStepShape(shape, gears()));
	assert.equal(steps[0].beltTooth?.pitch, 5);
	assert.equal(steps[0].beltThickness, 3.8);
	assert.deepEqual(steps[1].groove, primitiveStepShape(first).groove);

	// Also where the belt does not fit, so that the kernel tells that, and not that the profiles differ.
	const tight = { 2: { ...belt, teeth: 20 } };
	assert.equal(primitiveStepShape(tight[2], gears(tight)).beltTooth?.pitch, 5);
	assert.deepEqual(primitiveStepShape(second, gears(tight)).groove, steps[1].groove);

	const problem = (shape: GearShape, more?: Record<number, GearShape>) => {
		const result = resolveGear(shape, gears(more));
		return 'error' in result ? result.error : gearError(result.shape) ?? '';
	};
	assert.match(problem({ ...belt, teeth: 40 }), /too short.*at least 51 teeth/);
	assert.match(problem({ ...belt, mateTeeth: 6 }), /second pulley needs at least 10 teeth/);
	assert.match(problem({ ...belt, width: 11 }), /wider than its pulley, 10 mm/);
	assert.equal(problem({ ...belt, width: 11 }, { 1: { ...first, flanges: 'none' } }), '');
	assert.match(problem({ ...second, width: 8, flanges: 'start' }), /narrower than its belt, 9 mm/);
	assert.match(problem({ ...second, bore: 60 }), /under the grooves/);
	const { mate: _mate, ...alone } = belt;
	assert.match(gearError(alone) ?? '', /Choose the pulley/);
	assert.ok(validShape(belt) && !validShape(alone));

	// It is saved as it is, without the kernel's sizes.
	const base = { kind: 'primitive', support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], operation: 'new', target: null };
	const features = [first, belt, second].map((shape, index) => ({ ...base, id: index + 1, shape }));
	const read = readProject(JSON.stringify({ ...emptyProject(), features }));
	assert.deepEqual(read.features.map(feature => feature.kind === 'primitive' && feature.shape), [first, belt, second]);
	assert.throws(() => readProject(JSON.stringify({ ...emptyProject(), features: [{ ...base, id: 1, shape: alone }] })), /Choose the pulley/);
});

test('Pulleys round-trip through a project, and gears saved before them load as they were', () => {
	const project = emptyProject();
	const base = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], operation: 'new', target: null };
	const read = (shape: object, more: object = {}) => {
		const [feature] = readProject(JSON.stringify({ ...project, features: [{ ...base, shape, ...more }] })).features;
		assert.equal(feature.kind, 'primitive');
		return feature;
	};
	const shapeOf = (feature: ReturnType<typeof read>) => feature.kind === 'primitive' ? feature.shape : undefined;
	const pulley: GearShape = { ...spur, gearType: 'pulley', belt: 'htd_5m', teeth: 24, groovePlay: 0.1, flanges: 'both', flangeHeight: 2, flangeThickness: 1.2 };
	assert.deepEqual(shapeOf(read(pulley)), pulley);
	const { belt: _belt, groovePlay: _play, flanges: _flanges, flangeHeight: _height, flangeThickness: _thickness, ...legacy } = spur;
	assert.deepEqual(shapeOf(read(legacy)), spur);
	assert.throws(() => read({ ...pulley, belt: 'gt9' }), /Unknown belt.*gt2_2m/);
	assert.throws(() => read({ ...pulley, flanges: 'left' }), /none, both, start, end/);
	assert.throws(() => read({ ...pulley, teeth: 6 }), /at least 10 teeth/);
	// The fields of a pulley take expressions, those of its flanges too.
	const resolved = resolveFeature(read(pulley, { expressions: { 'primitive-teeth': 'z', 'primitive-flange-height': 'h' } }), new Map([['z', 30], ['h', 3]]));
	assert.equal(resolved.error, undefined);
	const shape = resolved.feature.kind === 'primitive' ? resolved.feature.shape : undefined;
	assert.ok(shape?.type === 'gear' && shape.teeth === 30 && shape.flangeHeight === 3);
});
