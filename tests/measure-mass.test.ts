import assert from 'node:assert/strict';
import test from 'node:test';
import { measureMass } from '../frontend/src/measureProtocol';

test('a body\'s mass follows its volume in mm³ and density in g/cm³', () => {
	assert.equal(measureMass(22112, 2.7), '59.702 g');
	assert.equal(measureMass(1000, 1), '1 g');
	assert.equal(measureMass(1_000_000, 7.85), '7.85 kg');
});
