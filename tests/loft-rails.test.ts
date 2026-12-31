import assert from 'node:assert/strict';
import test from 'node:test';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { featureSketchIds, planDeletion, readProject, type LoftFeature, type SurfaceLoftFeature, type SweepPathRef } from '../frontend/src/project';
import { near, setup } from './automationBench';

type Context = ReturnType<typeof setup>;
interface Body { id: number; volume: number; bounds: { min: number[]; max: number[] } }
interface Report { bodies: { added?: Body[]; changed?: Body[] } }
const edit = async (context: Context, ...ops: unknown[]) => await context.edit(ops as PartOperation[]) as unknown as Report;
const profiles = [
	{ op: 'add_sketch', as: 'low', plane: 'XY', geometry: [{ rect: { from: [-10, -10], to: [10, 10] } }] },
	{ op: 'add_sketch', as: 'high', plane: { axis: 'XY', offset: 20 }, geometry: [{ rect: { from: [-10, -10], to: [10, 10] } }] },
];
const through = (bulge: number) => [[10, 0, 0], [bulge, 0, 10], [10, 0, 20]];
const spline = { op: 'add_construction', as: 'guide', mode: 'fitSpline', points: through(16) };
const loft = { op: 'add_feature', as: 'loft', kind: 'loft', profiles: [{ sketch: '$low' }, { sketch: '$high' }], operation: 'new' };

test('Loft follows a construction rail, persists it, and rebuilds after edits and removal', async () => {
	const context = setup();
	const made = await edit(context, ...profiles, spline, { ...loft, rails: { construction: '$guide' } });
	const { project } = context.documents;
	const feature = project.features.at(-1) as LoftFeature;
	const guide = project.construction.find(item => item.mode === 'fitSpline')!;
	assert.deepEqual(feature.rails, [{ kind: 'construction', id: guide.id }]);
	assert.ok(made.bodies.added![0].volume > 8000 * 1.2);
	const saved = readProject(JSON.stringify(project));
	assert.deepEqual((saved.features[0] as LoftFeature).rails, feature.rails);
	assert.deepEqual([...planDeletion(saved, { kind: 'construction', id: guide.id }, new Map())!.features], [feature.id]);

	const larger = await edit(context, { op: 'edit_construction', id: guide.id, mode: 'fitSpline', points: through(20) });
	assert.ok(larger.bodies.changed![0].volume > made.bodies.added![0].volume);
	const spatial = await edit(context, { op: 'edit_construction', id: guide.id, mode: 'fitSpline', points: [[10, 0, 0], [18, 3, 10], [10, 0, 20]] });
	assert.ok(spatial.bodies.changed![0].volume > 8000);
	const straight = await edit(context, { op: 'edit_feature', id: feature.id, set: { rails: [] } });
	near(straight.bodies.changed![0].volume, 8000, 0.05);
	assert.deepEqual((context.documents.project.features[0] as LoftFeature).rails, []);

	const bad = JSON.parse(JSON.stringify(saved));
	bad.features[0].rails[0].id = 99999;
	assert.throws(() => readProject(JSON.stringify(bad)), /spline dependency/);
	bad.features[0].rails = [...feature.rails!, ...feature.rails!];
	assert.throws(() => readProject(JSON.stringify(bad)), /more than once/);
});

test('Loft reads a sketch rail and tracks its sketch dependency', async () => {
	const context = setup();
	const made = await edit(context, ...profiles,
		{ op: 'add_sketch', as: 'guide', plane: 'XZ', geometry: [{ arc: { from: [10, 0], through: [16, 10], to: [10, 20] } }] },
		{ ...loft, rails: { sketch: '$guide' } });
	assert.ok(made.bodies.added![0].volume > 9000);
	const { project } = context.documents;
	const feature = project.features[0] as LoftFeature;
	const sketch = project.sketches[2];
	assert.ok(featureSketchIds(feature).has(sketch.id));
	assert.deepEqual([...planDeletion(project, { kind: 'sketch', id: sketch.id }, new Map())!.features], [feature.id]);
	assert.deepEqual((readProject(JSON.stringify(project)).features[0] as LoftFeature).rails, feature.rails);
});

test('a surface Loft accepts rails and a missing rail is not silently dropped', async () => {
	const context = setup();
	const made = await edit(context,
		{ op: 'add_sketch', as: 'low', plane: 'XY', geometry: [{ line: { from: [-10, 0], to: [10, 0] } }] },
		{ op: 'add_sketch', as: 'high', plane: { axis: 'XY', offset: 20 }, geometry: [{ line: { from: [-10, 0], to: [10, 0] } }] },
		spline,
		{ op: 'add_feature', kind: 'surface_loft', profiles: loft.profiles, rails: { construction: '$guide' } });
	assert.ok(made.bodies.added![0].bounds.max[0] > 15.9);
	const { project } = context.documents;
	const feature = project.features[0] as SurfaceLoftFeature;
	assert.deepEqual((readProject(JSON.stringify(project)).features[0] as SurfaceLoftFeature).rails, feature.rails);
	assert.deepEqual([...planDeletion(project, { kind: 'construction', id: project.construction[0].id }, new Map())!.features], [feature.id]);

	const broken = setup();
	await edit(broken, ...profiles, { op: 'add_sketch', as: 'guide', plane: 'XZ', geometry: [{ line: { from: [10, 0], to: [10, 20] }, as: 'r' }] }, { ...loft, rails: { sketch: '$guide', curves: ['r'] } });
	const before = JSON.stringify(broken.documents.project);
	await assert.rejects(() => edit(broken, { op: 'edit_feature', id: broken.documents.project.features[0].id, set: { rails: [{ kind: 'sketch', sketch: broken.documents.project.sketches[2].id, curve: 'gone' } satisfies SweepPathRef] } }), /rail is unavailable/);
	assert.equal(JSON.stringify(broken.documents.project), before);
});

test('Loft uses a body edge as a rail and keeps the body dependency', async () => {
	const context = setup();
	const made = await edit(context, ...profiles,
		{ op: 'add_sketch', as: 'guide', plane: 'XZ', geometry: [{ arc: { from: [10, 0], through: [16, 10], to: [10, 20] } }] },
		{ op: 'add_feature', as: 'wall', kind: 'surface_extrusion', sketch: '$guide', depth: 2 },
		{ ...loft, rails: { body: '$wall', near: [16, 0, 10] } });
	assert.ok(made.bodies.added!.find(body => body.volume > 0)!.volume > 9000);
	const { project } = context.documents;
	const feature = project.features.at(-1) as LoftFeature;
	assert.equal(feature.rails![0].kind, 'edge');
	assert.deepEqual((readProject(JSON.stringify(project)).features.at(-1) as LoftFeature).rails, feature.rails);
	assert.ok(planDeletion(project, { kind: 'feature', id: project.features[0].id }, new Map())!.features.has(feature.id));
});
