import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import init, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import { resolveConstruction } from '../frontend/src/construction';
import { datumFrame } from '../frontend/src/modelInputs';
import type { BodySummary, ModelStep } from '../frontend/src/modelProtocol';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { createTransformedConstructionItem, reflectionMatrix } from '../frontend/src/patternConstruction';
import { patternableFeatureIds, resolveFeatureFaces } from '../frontend/src/patternFeatures';
import { readProjectFile, writeProjectFile } from '../frontend/src/projectFile';
import { emptyProject, planDeletion, readProject, withCopyNames, type Project } from '../frontend/src/project';

const box = { kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [20, 0, 0],
	operation: 'new', target: null, shape: { type: 'box', length: 6, width: 6, height: 6 } };
const plane = { id: 2, name: 'Offset', mode: 'offsetPlane', inputs: [{ kind: 'datum', axis: 'YZ' }], values: [5] };
const mirror = { kind: 'mirror', id: 3, object: 'features', features: [1], operation: 'new', plane: { kind: 'construction', id: 2 } };
const pattern = { kind: 'rectangular_pattern', id: 4, object: 'features', features: [3],
	direction1: 'one_direction', quantity1: 3, spacing1: 50, direction2: 'one_direction', quantity2: 1, spacing2: 0,
	suppression: false, suppressedIndices: [], operation: 'new' };

function load(...features: unknown[]) {
	return readProject(JSON.stringify({ ...emptyProject(), construction: [plane], features: [box, ...features] }));
}

async function plan(project: Project) {
	const steps: ModelStep[] = [];
	const splitBodies = new Map<number, number[]>();
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const result = await prepareModelSteps({
		project, targetFeatures: project.features, steps, splitBodies, applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: new Map(), setSketchState: unexpected,
		isCurrent: () => true, preparing: () => {}, pointSource: unexpected, solveProjection: unexpected, projectFace: unexpected,
		bodyIds: async input => {
			const part = rebuild_part(JSON.stringify(input));
			try {
				assert.equal(part.failure(), undefined);
				return Array.from(part.body_ids(), Number);
			} finally { part.free(); }
		},
	});
	assert.equal(result?.incomplete, undefined);
	return { steps, splitBodies, blocked: result!.blocked };
}

test('mirror resolves the current construction plane and passes its primary body to a dependent feature pattern', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const project = load(mirror, pattern);
	const before = await plan(project);
	assert.deepEqual(before.splitBodies.get(3), [3]);
	assert.deepEqual(before.splitBodies.get(4), [4, 2 ** 32 + 4 * 2 ** 20]);
	assert.equal(before.blocked.size, 0);
	const x = (steps: ModelStep[]) => {
		const part = rebuild_part(JSON.stringify(steps));
		const mesh = part.mesh(3n);
		try { return Math.min(...mesh.positions().filter((_, i) => i % 3 === 0)); }
		finally { mesh.free(); part.free(); }
	};
	project.construction[0].values[0] += 7;
	const reopened = await readProjectFile(await writeProjectFile(project));
	const after = await plan(reopened);
	assert.ok(Math.abs(x(after.steps) - x(before.steps) - 14) < 1e-5);
	assert.equal(project.features[1].kind === 'mirror' && project.features[1].plane.kind, 'construction');
	const deletion = planDeletion(project, { kind: 'construction', id: 2 }, before.splitBodies);
	assert.deepEqual([...deletion!.features], [3, 4]);
	assert.ok(deletion!.bodies.has(3) && deletion!.bodies.has(4));
	reopened.features[0].suppressed = true;
	const suppressed = await plan(reopened);
	assert.ok(suppressed.blocked.has(3) && suppressed.blocked.has(4));
	project.construction.length = 0;
	const broken = await plan(project);
	assert.match(broken.blocked.get(3)!, /mirror construction plane/i);
	assert.ok(broken.blocked.has(4));
});

test('mixed Mirror preview updates a boss and creates a separate body, matching the committed geometry', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const base = { ...box, point: [0, 0, 0], shape: { type: 'box', length: 90, width: 50, height: 6 } };
	const boss = { ...box, id: 2, operation: 'join', target: 1, shape: { type: 'cylinder', diameter: 8, height: 14 } };
	const pin = { ...box, id: 3, point: [55, 0, 0] };
	const step = { ...mirror, id: 4, features: [2, 3], plane: { kind: 'datum', axis: 'YZ' } };
	const inputs = [base, boss, pin];
	const source = rebuild_part(JSON.stringify(inputs));
	const preview = source.preview_mirror(JSON.stringify(step));
	const committed = rebuild_part(JSON.stringify([...inputs, step]));
	try {
		assert.equal(committed.failure(), undefined);
		assert.deepEqual(Array.from(preview.body_ids(), Number), [1, 4]);
		assert.deepEqual(Array.from(committed.body_ids(), Number), [1, 3, 4]);
		for (const body of [1n, 4n]) {
			const expected = preview.mesh(body);
			const actual = committed.mesh(body);
			try {
				assert.deepEqual(actual.positions(), expected.positions());
				assert.deepEqual(actual.indices(), expected.indices());
			} finally {
				expected.free();
				actual.free();
			}
		}
		const [plate] = JSON.parse(committed.bodies(1n));
		assert.ok(plate.faceKeys.some((key: { feature: number } | null) => key?.feature === 4));
	} finally {
		committed.free();
		preview.free();
		source.free();
	}
});

test('old Mirror and rectangular steps load as bodies, invalid feature references fail on open', () => {
	const old = { kind: 'mirror', id: 3, bodies: [1], operation: 'new', plane: { kind: 'datum', axis: 'YZ' } };
	const project = load(old, { ...pattern, object: 'bodies', bodies: [3], features: undefined });
	for (const item of project.features.slice(1)) {
		assert.ok(item.kind === 'mirror' || item.kind === 'rectangular_pattern');
		assert.equal(item.object, 'bodies');
		assert.deepEqual(item.features, []);
	}
	for (const item of [mirror, pattern]) {
		for (const features of [[], [1, 1], [item.id], [999]]) assert.throws(() => load({ ...item, features }));
	}
	assert.throws(() => load({ ...mirror, plane: { kind: 'construction', id: 99 } }));
	const face = { body: 1, face: { feature: 1, role: 'end' } };
	const faces = load({ ...mirror, object: 'faces', faces: [face] });
	assert.ok(planDeletion(faces, { kind: 'feature', id: 1 }, new Map())!.features.has(3));
});

test('features and construction on an edge of a later body copy survive saving', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const cylinder = { ...box, point: [0, 0, 0], shape: { type: 'cylinder', diameter: 6, height: 6 } };
	const copies = { ...pattern, id: 2, object: 'bodies', bodies: [1], features: undefined, spacing1: 20 };
	const source = readProject(JSON.stringify({ ...emptyProject(), features: [cylinder, copies] }));
	const { steps, splitBodies } = await plan(source);
	const [second] = splitBodies.get(2)!;
	const part = rebuild_part(JSON.stringify(steps));
	const bodies = JSON.parse(part.bodies(undefined)) as BodySummary[];
	part.free();
	const edges = (id: number) => bodies.find(body => body.id === id)!.edges.filter(edge => edge && 'signature' in edge);
	const [edge] = edges(second);
	assert.ok(edge && 'signature' in edge);
	assert.match(edge.signature, /^[0-9a-f]{16}:1$/);

	const file = (signature: string) => ({ ...source,
		features: [...source.features, { kind: 'fillet', id: 3, edges: [{ body: second, edge: { ...edge, signature } }], parameters: { type: 'constant', radius: 0.5 } }],
		construction: [{ id: 4, name: 'Axis', mode: 'edgeAxis', inputs: [{ kind: 'edge', body: second, edge: { ...edge, signature } }], values: [] }] });
	const project = readProject(JSON.stringify(file(edge.signature)));
	const fillet = project.features[2];
	assert.ok(fillet.kind === 'fillet');
	assert.deepEqual(fillet.edges, [{ body: second, edge }]);
	assert.deepEqual(project.construction[0].inputs, [{ kind: 'edge', body: second, edge }]);
	const built = rebuild_part(JSON.stringify((await plan(project)).steps));
	try { assert.equal(built.failure(), undefined); }
	finally { built.free(); }

	const hash = edge.signature.slice(0, 16);
	for (const signature of ['', hash.slice(1), `${hash}0`, hash.toUpperCase(), `${hash}:`, `${hash}:0`, `${hash}:01`, `${hash}:-1`, `${hash}:x`, `${hash}:1:2`, `${hash}:1\n`]) {
		const { features, construction } = file(signature);
		assert.throws(() => readProject(JSON.stringify({ ...source, features })), /Invalid fillet edge/, signature);
		assert.throws(() => readProject(JSON.stringify({ ...source, construction })), /Invalid construction axis/, signature);
	}
});

test('selection respects rollback, suppression, editing and partial loss of a multi-feature selection', () => {
	const { features } = load(mirror, pattern);
	const bodies = [{ id: 1, faceKeys: [{ feature: 1, role: 'top' }, { feature: 3, role: 'end' }] }];
	assert.deepEqual([...patternableFeatureIds(features, 1, bodies)], [1]);
	assert.deepEqual([...patternableFeatureIds(features, 3, bodies)], [1, 3]);
	features[0].suppressed = true;
	assert.deepEqual([...patternableFeatureIds(features, 3, bodies, features[2])], [3]);
	const result = resolveFeatureFaces([{ id: 5, faceKeys: [{ feature: 3, role: 'top' }, null] }], [3, 4]);
	assert.deepEqual(result.faces, [{ body: 5, face: 0 }]);
	assert.deepEqual([...result.missing], [4]);
});

test('mirrored construction points, axes and planes survive project round-trip without bodies', () => {
	const matrix = reflectionMatrix(datumFrame({ axis: 'YZ', offset: 5 }));
	const point = createTransformedConstructionItem(1, 'Point', { kind: 'point', point: [3, 1, 2] }, matrix);
	const axis = createTransformedConstructionItem(2, 'Axis', { kind: 'axis', points: [[0, 0, 0], [1, 0, 0]] }, matrix);
	const mirrored = createTransformedConstructionItem(3, 'Plane', { kind: 'plane', plane: datumFrame({ axis: 'YZ', offset: 2 }) }, matrix);
	const project = readProject(JSON.stringify({ ...emptyProject(), construction: [point, axis, mirrored] }));
	const resolver = resolveConstruction(project.construction, { datum: axis => datumFrame({ axis, offset: 0 }),
		axis: () => undefined, center: () => undefined, face: () => undefined, sketch: () => undefined });
	assert.deepEqual(resolver.item(1)?.geometry, { kind: 'point', point: [7, 1, 2] });
	assert.deepEqual(resolver.item(2)?.geometry, { kind: 'axis', points: [[10, 0, 0], [9, 0, 0]] });
	const geom = resolver.item(3)?.geometry;
	assert.ok(geom?.kind === 'plane' && Math.abs(geom.plane.origin[0] - 8) < 1e-8);
});

test('copies are named after their sources only in operations made so, and keep their way when changed', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const bodies = { object: 'bodies', bodies: [1], faces: [], features: [] };
	const moved = { kind: 'move', id: 5, object: 'bodies', moveType: 'free', bodies: [1], faces: [], pivot: [0, 0, 0], translation: [0, 90, 0], rotation: [0, 0, 0], createCopy: true };
	const older = load({ ...mirror, ...bodies }, { ...pattern, ...bodies }, moved);
	const marks = (items: readonly object[]) => items.map(item => 'sourceNames' in item && item.sourceNames);
	assert.deepEqual(marks(older.features), [false, false, false, false]);
	assert.deepEqual(marks((await plan(older)).steps), [false, false, false, false]);
	assert.deepEqual(marks(older.features.map(feature => withCopyNames(feature, feature))), [false, false, false, false]);

	const made = { ...older, features: older.features.map(feature => withCopyNames(feature)) };
	assert.deepEqual(marks(made.features), [false, true, true, true]);
	const reopened = await readProjectFile(await writeProjectFile(made));
	assert.deepEqual(marks(reopened.features), [false, true, true, true]);
	assert.deepEqual(marks((await plan(reopened)).steps), [false, true, true, true]);
	assert.deepEqual(marks(reopened.features.map(feature => withCopyNames(feature, feature))), [false, true, true, true]);

	// A move that starts to make a copy has no names of it in later operations yet.
	const move = { ...older.features[3], createCopy: false };
	assert.deepEqual(marks([withCopyNames(move), withCopyNames({ ...move, createCopy: true }, move)]), [false, true]);
});
