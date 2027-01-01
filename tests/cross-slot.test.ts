import assert from 'node:assert/strict';
import test from 'node:test';
import { crossSlotSummary } from '../frontend/src/crossSlotController';
import { defaultFeatureName } from '../frontend/src/featureName';
import { featureInputIds, resolvePartFeature } from '../frontend/src/featureParameters';
import { crossSlotStep } from '../frontend/src/modelInputs';
import type { CrossSlotMade } from '../frontend/src/modelProtocol';
import { emptyProject, FeatureChain, featureToolsets, planDeletion, readProject, type CrossSlotFeature, type Feature } from '../frontend/src/project';
import { defaultSheetRule, ensureSheetRule, followsSheetRule, withSheetRule } from '../frontend/src/sheetRule';

const box = (id: number): Feature => ({
	kind: 'primitive', id, shape: { type: 'box', length: 10, width: 10, height: 10 }, operation: 'new', target: null,
	support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
} as unknown as Feature);
const cross = (changes: Partial<CrossSlotFeature> = {}): CrossSlotFeature => ({
	kind: 'cross_slot', id: 9, bodies: [1, 2], flip: false, clearance: null, slotRelief: { shape: 'none', cutter: 2 }, ...changes,
});
const part = (feature: Feature) => {
	const project = emptyProject();
	project.features.push(box(1), box(2), box(3), feature);
	ensureSheetRule(project);
	return project;
};
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

test('crossing sheets are saved whole, and broken ones are refused', () => {
	const own = cross({ name: 'Grid', bodies: [3, 1, 2], flip: true, clearance: 0.2, slotRelief: { shape: 'rounded', cutter: 1 }, expressions: { 'cross-slot-clearance': '0.1 * 2' } } as Partial<CrossSlotFeature>);
	for (const feature of [cross(), own, cross({ clearance: -0.075 })]) {
		assert.deepEqual(plain(readProject(JSON.stringify(part(feature))).features.at(-1)), plain(feature));
	}
	assert.doesNotThrow(() => readProject(JSON.stringify(part(cross()))));
	for (const changes of [
		{ bodies: [] }, { bodies: [1] }, { bodies: [1, 1] }, { bodies: [1, 77] }, { bodies: null }, { flip: 'yes' }, { clearance: -1e7 }, { clearance: '-1' }, { clearance: undefined },
		{ slotRelief: null }, { slotRelief: { shape: 'square', cutter: 2 } }, { slotRelief: { shape: 'dogbone', cutter: 0 } },
	]) assert.throws(() => readProject(JSON.stringify(part(cross(changes as never)))), undefined, JSON.stringify(changes));
});

test('crossing sheets tell their inputs, name, toolset and rule', () => {
	const feature = cross(), own = cross({ clearance: 0.3, slotRelief: { shape: 'dogbone', cutter: 1 } });
	assert.deepEqual(featureInputIds(feature), []);
	assert.deepEqual(featureInputIds(own), ['cross-slot-clearance', 'cross-slot-cutter']);
	assert.deepEqual([defaultFeatureName(feature, 2), featureToolsets(feature)], ['Cross Slots 3', ['sheet']]);
	assert.ok(followsSheetRule(feature) && !followsSheetRule(own));
	assert.throws(() => crossSlotStep(feature), /rule/);
	const ruled = withSheetRule(feature, { ...defaultSheetRule(), clearance: 0.25 }, new Map()).feature as CrossSlotFeature;
	assert.equal(crossSlotStep(ruled).clearance, 0.25);
	const resolve = (expressions: Record<string, string>) => resolvePartFeature({ sheetRule: defaultSheetRule() }, { ...own, expressions }, new Map([['w', 0.5]]));
	assert.equal((resolve({ 'cross-slot-cutter': 'w * 3' }).feature as CrossSlotFeature).slotRelief.cutter, 1.5);
	assert.equal((resolve({ 'cross-slot-clearance': '-w' }).feature as CrossSlotFeature).clearance, -0.5);
	const made = (...widths: number[]): CrossSlotMade => ({ warnings: [], crossings: widths.map(width => ({ bodies: [1, 2], middle: [0, 0, 0], line: [0, 0, 1], angle: 90, slots: [[2.2, 20], [width, 20]] })) });
	assert.equal(crossSlotSummary(made(2.2)), '1 crossing · slots 2.2 mm wide');
	assert.equal(crossSlotSummary(made(2.2, 3.2)), '2 crossings · slots 2.2–3.2 mm wide');
	const [crossing] = made(3.67).crossings;
	assert.equal(crossSlotSummary({ warnings: [], crossings: [{ ...crossing, slots: [[3.67, 20], [3.67, 20]], angle: 60 }] }), '1 crossing · slots 3.67 mm wide · at\u00a060°');
});

test('crossing sheets go with any of their bodies, and block all of them', () => {
	const project = part(cross());
	for (const id of [1, 2]) assert.ok(planDeletion(project, { kind: 'feature', id }, new Map())!.features.has(9), `without ${id}`);
	assert.ok(!planDeletion(project, { kind: 'feature', id: 3 }, new Map())!.features.has(9));
	const chain = new FeatureChain();
	chain.add(box(1));
	assert.match(chain.missingInput(cross())!, /unavailable/);
	chain.add(box(2));
	assert.equal(chain.missingInput(cross()), undefined);
	chain.block(cross());
	for (const bodies of [[1, 3], [2, 3]]) assert.match(chain.missingInput(cross({ id: 10, bodies }))!, /blocked/);
});
