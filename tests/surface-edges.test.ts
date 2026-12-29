import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import init, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import { readAlignSnap } from '../frontend/src/align';
import { addOccurrence, emptyAssembly, readAssembly } from '../frontend/src/assembly';
import { constructionDependents, readConstruction } from '../frontend/src/construction';
import { faceIndices } from '../frontend/src/modelInputs';
import { edgeFeatures, sameEdge, sameFace, type BodySummary, type EdgeKey, type FaceKey } from '../frontend/src/modelProtocol';
import { emptyProject, readProject, type Feature } from '../frontend/src/project';
import { referenceDependencies, sketchReferences } from '../frontend/src/sketchReferences';

const open: EdgeKey = { face: { feature: 3, role: 'side:Line-1' }, border: 'start' };
/** Named by a topology, with where its middle was. */
const placed: EdgeKey = { feature: 3, signature: '0123456789abcdef', index: 2, middle: [1, 2.5, -3] };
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

test('an edge named by a topology is the same one in another topology where its middle was', () => {
	const edge: EdgeKey = { feature: 3, signature: '0123456789abcdef', index: 2, middle: [1, 2, 3] };
	const other = { ...edge, signature: 'fedcba9876543210', index: 7 };
	const same = (a: EdgeKey, b: EdgeKey) => {
		assert.equal(sameEdge(a, b), sameEdge(b, a));
		return sameEdge(a, b);
	};
	assert.ok(same(edge, { ...other, middle: [1, 2, 3.0005] }));
	assert.ok(!same(edge, { ...other, middle: [1, 2, 3.01] }));
	assert.ok(!same(edge, { ...other, middle: undefined }));
	assert.ok(!same(edge, { ...other, feature: 4 }));
	// Within one topology the place says nothing.
	assert.ok(!same(edge, { ...edge, index: 7 }));
	assert.ok(same(edge, { ...edge, middle: [9, 9, 9] }));
	assert.ok(same(edge, { ...edge, middle: undefined }));
});

test('a face named by its number is found where it was once its topology is no longer made', () => {
	const old = '0123456789abcdef', now = 'fedcba9876543210';
	const face = (role: string, topology?: string, middle: [number, number, number] = [0, 0, 0]): FaceKey =>
		({ feature: 3, role, ...(topology ? { place: { topology, middle } } : {}) });
	const body = { faceKeys: [face('end'), null, face('axis:plane:7', now, [1, 0, 0]), face('axis:plane:8', now, [2, 0, 0]),
		face('axis:cylinder:9', now, [3, 0, 0]), face('axis:cone:10', now, [4, 0, 0]), face('axis:cone:11', now, [4, 0, 0])] };
	const at = (key: FaceKey) => faceIndices(body, key);
	assert.deepEqual(at(face('axis:plane:7', now, [2, 0, 0])), [2], 'The number holds in its topology');
	assert.deepEqual(at(face('axis:plane:7', old, [2, 0, 0])), [3], 'The place does in another');
	assert.deepEqual(at(face('axis:plane:7', old, [2, 0, 0.01])), [2], 'No face is there');
	assert.deepEqual(at(face('axis:plane:99', old, [3, 0, 0])), [], 'A face of another kind is there');
	assert.deepEqual(at(face('axis:cone:99', old, [4, 0, 0])), [], 'Two faces are there');
	assert.deepEqual(at(face('axis:plane:8')), [3], 'An older file has no place');
	assert.deepEqual(at(face('end')), [0]);
	assert.ok(sameFace(face('axis:plane:1', old, [2, 0, 0]), face('axis:plane:8', now, [2, 0, 0])));
	assert.ok(!sameFace(face('axis:plane:1', now, [2, 0, 0]), face('axis:plane:8', now, [2, 0, 0])));
	assert.ok(sameFace(face(`face:${old}:1`, old, [5, 0, 0]), face(`face:${now}:2`, now, [5, 0, 0])));
	assert.ok(!sameFace(null, face('end')));
});

test('files keep where a numbered face was', () => {
	const face = { feature: 3, role: 'axis:plane:7', place: { topology: '0123456789abcdef', middle: [1, 2.5, -3] } };
	const plain = { feature: 3, role: 'axis:plane:7' };
	const base = { kind: 'primitive', id: 3, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		operation: 'new', target: null, shape: { type: 'box', length: 10, width: 8, height: 6 } } as unknown as Feature;
	const read = (value: unknown) => {
		const project = readProject(JSON.stringify({ ...emptyProject(),
			features: [base, { kind: 'pull', id: 4, faces: [{ body: 3, face: value }], distance: 1 }],
			sketches: [{ id: 5, name: 'Sketch', snapshot: { points: [], constraints: [] }, links: [], support: value }] }));
		const pull = project.features[1];
		assert.ok(pull.kind === 'pull');
		return [pull.faces[0].face, project.sketches[0].support];
	};
	assert.deepEqual(read(face), [face, face]);
	for (const place of [null, {}, { ...face.place, topology: 'x' }, { ...face.place, middle: [1, 2] }]) {
		assert.deepEqual(read({ ...plain, place }), [plain, plain], JSON.stringify(place));
	}
	const [item] = readConstruction([{ id: 5, name: 'Plane', mode: 'offsetPlane', inputs: [{ kind: 'face', face }], values: [1] }], id => id as number);
	assert.deepEqual(item.inputs, [{ kind: 'face', face }]);
	const snap = { kind: 'point', reference: { kind: 'edgePoint', body: 1, face, edge: open, at: 'start' } };
	assert.deepEqual(readAlignSnap(structuredClone(snap)), snap);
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
	assert.deepEqual(edges(saved(placed)), [{ body: 3, edge: placed }]);
	for (const middle of [null, [1, 2], [1, 2, 'x']]) assert.deepEqual(edges(saved({ ...byTopology, middle })), [{ body: 3, edge: byTopology }]);
	for (const edge of invalid) assert.throws(() => edges(saved(edge)), JSON.stringify(edge));
	assert.throws(() => edges(saved({ ...open, face: { feature: 9, role: 'side:Line-1' } })), 'A face of an unknown feature');
});

test('construction, sketches, Align and joints keep references to open edges', () => {
	const axis = (edge: unknown) => [{ id: 5, name: 'Axis', mode: 'edgeAxis', inputs: [{ kind: 'edge', body: 1, edge }], values: [] }];
	const [item] = readConstruction(axis(open), id => id as number);
	assert.deepEqual(item.inputs, [{ kind: 'edge', body: 1, edge: open }]);
	assert.deepEqual(readConstruction(axis(placed), id => id as number)[0].inputs, [{ kind: 'edge', body: 1, edge: placed }]);
	assert.deepEqual([...constructionDependents([item], new Set(), new Set(), new Set([3]))], [5]);
	assert.deepEqual([...constructionDependents([item], new Set(), new Set(), new Set([4]))], []);

	const sketch = (edge: unknown) => ({ snapshot: { externalReferences: [{ id: 'r1', source: { kind: 'edge', body: 1, edge } }] } });
	assert.deepEqual(sketchReferences(sketch(open)), [{ id: 'r1', source: { kind: 'edge', body: 1, edge: open } }]);
	assert.deepEqual(sketchReferences(sketch(placed)), [{ id: 'r1', source: { kind: 'edge', body: 1, edge: placed } }]);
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

	const held = { kind: 'point', reference: reference(placed) };
	assert.deepEqual(readAssembly(structuredClone(joined(placed)), parts).joints[0].child.snap, held);
	assert.deepEqual(readAlignSnap(structuredClone(held)), held);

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

test('the kernel gives numbered faces their place and finds them by it', async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const box = (id: number, x: number) => ({ kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [x, 0, 0],
		operation: 'new', target: null, shape: { type: 'box', length: 20, width: 10, height: 6 } });
	const build = (steps: unknown[]) => {
		const part = rebuild_part(JSON.stringify(steps));
		try {
			return { failure: part.failure(), bodies: JSON.parse(part.bodies()) as BodySummary[] };
		} finally { part.free(); }
	};
	// Only numbers name the faces of a copy.
	const steps = [box(1, 0), { kind: 'move', id: 2, object: 'bodies', bodies: [1], faces: [], pivot: [0, 0, 0],
		translation: [50, 0, 0], rotation: [0, 0, 0], createCopy: true }];
	const [source, body] = build(steps).bodies;
	assert.ok(source.faceKeys.every(key => key && !key.place), 'A name from a sketch or a source needs no place');
	const faces = body.faceKeys.map((key, index) => ({ key: key!, index }));
	for (const { key, index } of faces) {
		assert.ok(key.place, key.role);
		assert.deepEqual(body.faceAxes[index]?.key, key);
		assert.deepEqual(body.faces[index]?.key, key);
	}
	const [{ key: first }, { key: second }] = faces;
	const pulled = (face: FaceKey) => {
		const { failure, bodies } = build([...steps, { kind: 'pull', id: 3, faces: [{ body: body.id, face }], distance: 0.25 }]);
		assert.equal(failure, undefined);
		return bodies[1].straightEdges;
	};
	const renumbered = { ...first, role: second.role, place: { ...first.place!, topology: '0123456789abcdef' } };
	assert.deepEqual(faceIndices(body, renumbered), [faces[0].index]);
	assert.deepEqual(pulled(renumbered), pulled(first));
	assert.notDeepEqual(pulled(first), pulled(second));
});
