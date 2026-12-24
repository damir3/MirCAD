import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyProject, readProject } from '../frontend/src/project';
import { activeDimensions, coilFollower, coilReach, coilRise, validDimension, type PrimitiveShape } from '../frontend/src/primitives';

type Coil = Extract<PrimitiveShape, { type: 'coil' }>;

const spring: Coil = {
	type: 'coil', coilType: 'revolution_pitch', diameter: 20, revolutions: 4, pitch: 6, height: 15, coilAngle: 12,
	sectionSize: 3, section: 'circular', startAngle: 0, clockwise: false, reverseDirection: false,
};

function reopened(shape: object): Coil {
	const feature = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape };
	const [read] = readProject(JSON.stringify({ ...emptyProject(), nextId: 2, features: [feature] })).features;
	assert.ok(read.kind === 'primitive' && read.shape.type === 'coil');
	return read.shape;
}

test('a file keeps the angle of a coil, and coils from before it are straight', () => {
	assert.deepEqual(reopened(spring), spring);
	const { coilAngle: _, ...old } = spring;
	assert.equal(reopened(old).coilAngle, 0);
	assert.throws(() => reopened({ ...spring, coilAngle: 90 }));
});

test('the type of a coil hides what follows from the rest', () => {
	const shown = (type: Coil['coilType']) => activeDimensions('coil', type, 'solid');
	assert.deepEqual(shown('revolution_pitch'), ['diameter', 'revolutions', 'pitch', 'coilAngle', 'sectionSize', 'startAngle']);
	assert.deepEqual(shown('revolution_height'), ['diameter', 'revolutions', 'height', 'coilAngle', 'sectionSize', 'startAngle']);
	assert.deepEqual(shown('height_pitch'), ['diameter', 'pitch', 'height', 'coilAngle', 'sectionSize', 'startAngle']);
	assert.deepEqual(shown('spiral'), ['diameter', 'revolutions', 'pitch', 'sectionSize', 'startAngle']);
});

test('the hidden value of a coil follows the others, and the pitch follows the height arrow', () => {
	const values = { revolutions: 4, pitch: 5, height: 24 };
	const follow = (type: Coil['coilType'], edited?: string) => {
		const next = coilFollower(type, values, edited);
		return next && [next.key, next.value];
	};
	assert.deepEqual(follow('revolution_pitch'), ['height', 20]);
	assert.deepEqual(follow('revolution_pitch', 'height'), ['pitch', 6]);
	for (const edited of [undefined, 'height']) {
		assert.deepEqual(follow('revolution_height', edited), ['pitch', 6]);
		assert.deepEqual(follow('height_pitch', edited), ['revolutions', 4.8]);
		assert.equal(follow('spiral', edited), undefined);
	}
	assert.equal(coilFollower('revolution_height', { ...values, height: NaN }), undefined);
	// Going there and back leaves a round height round.
	const { value: pitch } = coilFollower('revolution_pitch', { revolutions: 3, pitch: 5, height: 20 }, 'height')!;
	assert.equal(coilFollower('revolution_pitch', { revolutions: 3, pitch, height: 20 })?.value, 20);
});

test('the angle of a coil stays under 90° either way', () => {
	assert.deepEqual([-90, -89, 0, 89, 90].map(value => validDimension('coilAngle', value)), [false, true, true, true, false]);
});

test('a coil goes as far as its turns or its height say', () => {
	assert.equal(coilRise(spring), 24);
	assert.equal(coilRise({ ...spring, coilType: 'revolution_height' }), 15);
	assert.equal(coilRise({ ...spring, coilType: 'spiral' }), undefined);
	assert.equal(coilReach(spring), 1.5);
	assert.ok(coilReach({ ...spring, section: 'triangular_external' }) < coilReach({ ...spring, section: 'triangular_internal' }));
});
