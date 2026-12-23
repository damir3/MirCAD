import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import init, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import { readAlignSnap } from '../frontend/src/align';
import { addOccurrence, emptyAssembly, readAssembly } from '../frontend/src/assembly';
import { constructionDependents, readConstruction } from '../frontend/src/construction';
import { edgeFeatures, sameEdge, type BodySummary, type EdgeKey } from '../frontend/src/modelProtocol';
import { emptyProject, readProject, type Feature } from '../frontend/src/project';
import { referenceDependencies, sketchReferences } from '../frontend/src/sketchReferences';

const open: EdgeKey = { face: { feature: 3, role: 'side:Line-1' }, border: 'start' };
const invalid = [
	{ face: { feature: 3, role: 'side:Line-1' } },
	{ face: { feature: 3, role: 'side:Line-1' }, border: '' },
	{ face: { feature: 3 }, border: 'start' },
	{ border: 'start' },
];

test('an open edge is the same edge only by its face and its place on it', () => {
	assert.ok(sameEdge(open, structuredClone(open)));
	assert.ok(!sameEdge(open, { ...open, border: 'end' }));
	assert.ok(!sameEdge(open, { ...open, face: { feature: 3, role: 'side:Line-2' } }));
	assert.ok(!sameEdge(open, { ...open, face: { feature: 4, role: 'side:Line-1' } }));
	const others: EdgeKey[] = [
		{ faces: [open.face, { feature: 3, role: 'side:Line-2' }] },
		{ feature: 3, signature: '0123456789abcdef', index: 0 },
	];
	for (const other of others) {
		assert.ok(!sameEdge(open, other) && !sameEdge(other, open));
		assert.ok(sameEdge(other, structuredClone(other)));
	}
	assert.deepEqual([open, ...others].map(edgeFeatures), [[3], [3, 3], [3]]);
});

test('a project file keeps references to open edges', () => {
	const base = { kind: 'primitive', id: 3, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: { type: 'box', length: 10, width: 8, height: 6 } } as unknown as Feature;
	const saved = (edge: unknown) => {
		const fillet = { kind: 'fillet', id: 4, edges: [{ body: 3, edge }], parameters: { type: 'constant', radius: 1 }, tangentChain: true, cornerType: 'rolling_ball' };
		return JSON.stringify({ ...emptyProject(), features: [base, fillet] });
	};
	const edges = (text: string) => {
		const feature = readProject(text).features[1];
		assert.ok(feature.kind === 'fillet');
		return feature.edges;
	};
	assert.deepEqual(edges(saved(open)), [{ body: 3, edge: open }]);
	const byTopology = { feature: 3, signature: '0123456789abcdef', index: 2 };
	assert.deepEqual(edges(saved(byTopology)), [{ body: 3, edge: byTopology }]);
	for (const edge of invalid) assert.throws(() => edges(saved(edge)), JSON.stringify(edge));
	assert.throws(() => edges(saved({ ...open, face: { feature: 9, role: 'side:Line-1' } })), 'A face of an unknown feature');
});

test('construction, sketches, Align and joints keep references to open edges', () => {
	const axis = (edge: unknown) => [{ id: 5, name: 'Axis', mode: 'edgeAxis', inputs: [{ kind: 'edge', body: 1, edge }], values: [] }];
	const [item] = readConstruction(axis(open), id => id as number);
	assert.deepEqual(item.inputs, [{ kind: 'edge', body: 1, edge: open }]);
	assert.deepEqual([...constructionDependents([item], new Set(), new Set(), new Set([3]))], [5]);
	assert.deepEqual([...constructionDependents([item], new Set(), new Set(), new Set([4]))], []);

	const sketch = (edge: unknown) => ({ snapshot: { externalReferences: [{ id: 'r1', source: { kind: 'edge', body: 1, edge } }] } });
	assert.deepEqual(sketchReferences(sketch(open)), [{ id: 'r1', source: { kind: 'edge', body: 1, edge: open } }]);
	assert.deepEqual(referenceDependencies(sketch(open)), [1, 3]);

	const reference = (edge: unknown) => ({ kind: 'edgePoint', body: 1, face: open.face, edge, at: 'start' });
	const snap = { kind: 'point', reference: reference(open) };
	assert.deepEqual(readAlignSnap(structuredClone(snap)), snap);

	const assembly = emptyAssembly();
	const ids = [addOccurrence(assembly, 1).id, addOccurrence(assembly, 1).id];
	const frame = { origin: [0, 0, 0], x: [1, 0, 0], z: [0, 0, 1] };
	const joined = (edge: unknown) => ({ ...assembly, nextId: 20, joints: [{ id: 10, index: 1, type: 'rigid', axis: 'z', angle: 0, offset: [0, 0, 0], values: {},
		child: { occurrence: ids[0], snap: { kind: 'point', reference: reference(edge) }, frame },
		parent: { occurrence: ids[1], snap: { kind: 'origin' }, frame } }] });
	const parts = new Set([1]);
	assert.deepEqual(readAssembly(structuredClone(joined(open)), parts).joints[0].child.snap, snap);

	for (const edge of invalid) {
		assert.throws(() => readConstruction(axis(edge), id => id as number), JSON.stringify(edge));
		assert.deepEqual(sketchReferences(sketch(edge)), [], JSON.stringify(edge));
		assert.throws(() => readAlignSnap({ kind: 'point', reference: reference(edge) }), JSON.stringify(edge));
		assert.throws(() => readAssembly(joined(edge), parts), JSON.stringify(edge));
	}
});

test('the kernel reports solids as solids without open edges', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const shapes = [
		{ type: 'box', length: 10, width: 8, height: 6 },
		{ type: 'cylinder', diameter: 8, height: 20 },
		{ type: 'sphere', radius: 5 },
	];
	const part = rebuild_part(JSON.stringify(shapes.map((shape, index) => ({ kind: 'primitive', id: index + 1, support: null,
		plane: { axis: 'XY', offset: 0 }, point: [40 * index, 0, 0], operation: 'new', target: null, shape }))));
	try {
		assert.equal(part.failure(), undefined);
		const bodies = JSON.parse(part.bodies()) as BodySummary[];
		assert.deepEqual(bodies.map(({ kind, openEdges }) => ({ kind, openEdges })), shapes.map(() => ({ kind: 'solid', openEdges: [] })));
	} finally { part.free(); }
});
