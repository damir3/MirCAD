import assert from 'node:assert/strict';
import test from 'node:test';
import { activeDimensions, gearDiameters, gearError, validShape, type PrimitiveShape } from '../frontend/src/primitives';
import { emptyProject, readProject } from '../frontend/src/project';
import { resolveFeature } from '../frontend/src/featureParameters';

type GearShape = Extract<PrimitiveShape, { type: 'gear' }>;

const spur: GearShape = { type: 'gear', gearType: 'spur', module: 2, teeth: 20, pressureAngle: 20, shift: 0, addendum: 1,
	clearance: 0.25, rootRadius: 0.38, backlash: 0, width: 10, bore: 8, rim: 30, base: 3, phase: 0 };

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
	assert.ok(!validShape({ ...spur, gearType: 'helical' as GearShape['gearType'] }));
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
