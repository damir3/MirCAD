import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument } from '../vendor/svg-sketcher/src/model/sketch.ts';
import type { SketchSnapshot } from '../vendor/svg-sketcher/src/model/history.ts';
import { PointOnLineConstraint } from '../vendor/svg-sketcher/src/solver/constraints/index.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import { projectionGeometry, reattachSketchReferences, solveLinkedSketch } from '../integration/sketcher-projection.ts';
import { emptyProject, readProject, type ExtrusionFeature, type PrimitiveFeature, type Project, type SketchFeature } from '../frontend/src/project.ts';
import type { BodySummary, EdgeKey, FaceProjection, ModelStep, Point3, ProjectionSupport } from '../frontend/src/modelProtocol.ts';
import { LOST_SKETCH_FACE } from '../frontend/src/modelProtocol.ts';
import { partRecord } from '../frontend/src/mircadDocument';
import { readDocumentFile, writeDocumentFile } from '../frontend/src/projectFile';
import { prepareModelSteps, type Placement } from '../frontend/src/modelStepPlanner';
import { dependentSketches, inReferenceOrder, isAlreadyProjected, isPlacedBy, projectionSupport, sketchPrecedes, sketchReferences, type SketchReferenceSource } from '../frontend/src/sketchReferences';
import { SketchSession } from '../frontend/src/sketchSession';
import { deriveTimelineOrder, placeAfterReferences } from '../frontend/src/timelineModel';
import type { PointLink, ProjectedEdge, SketchState } from '../frontend/src/sketchProtocol.ts';

let initialized = false;
async function ensureKernels(): Promise<void> {
	if (initialized) return;
	await initModel({ module_or_path: readFileSync(resolve(process.cwd(), 'web/pkg/mircad_kernel_bg.wasm')) });
	await initSketcher({ module_or_path: readFileSync(resolve(process.cwd(), 'dist/sketcher/kernel/sketcher_wasm_bg.wasm')) });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	initialized = true;
}

const box = (length: number): PrimitiveFeature => ({
	kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
	point: [0, 0, 0], shape: { type: 'box', length, width: 16, height: 10 }, operation: 'new', target: null,
});
const extrusion = (id: number, sketch: number): ExtrusionFeature => ({
	kind: 'extrusion', id, sketch, operation: 'new', target: null, depth: 5, reverse: false, region: null,
} as ExtrusionFeature);

function withPart<T>(steps: readonly unknown[], use: (part: ReturnType<typeof rebuild_part>) => T): T {
	const part = rebuild_part(JSON.stringify(steps));
	try { return use(part); } finally { part.free(); }
}
const project = (support: ProjectionSupport, steps: readonly ModelStep[]): FaceProjection =>
	withPart(steps, part => JSON.parse(part.projection(JSON.stringify(support))));

async function solveProjection(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], construction: string[]): Promise<SketchState> {
	const projected = projectionGeometry(edges, construction);
	const state = sketchState(solveLinkedSketch(snapshot as SketchSnapshot, links, edges, projected), projected.curves);
	if (state.projectionError) throw new Error(state.projectionError);
	return state;
}

/** The four edges of the box's face with the role. */
function faceEdges(role: string): EdgeKey[] {
	const [body] = withPart([box(20)], part => JSON.parse(part.bodies()) as BodySummary[]);
	const edges = body.edges.filter((edge): edge is EdgeKey => Boolean(edge && 'faces' in edge && edge.faces.some(face => face.role === role)));
	assert.equal(edges.length, 4);
	return edges;
}

function sketch(id: number, sources: readonly SketchReferenceSource[], draw: (document: SketchDocument) => void = () => {}, plane?: SketchFeature['plane']): SketchFeature {
	const document = new SketchDocument();
	draw(document);
	for (const source of sources) document.addExternalReference(source);
	return { id, name: `Sketch ${id}`, support: null, plane, snapshot: document.takeSnapshot(), links: [], constructionEdges: [] };
}

async function build(source: Project) {
	const steps: ModelStep[] = [];
	const applied = new Map<number, Placement>();
	const states = new Map(source.sketches.map(entry => {
		const document = new SketchDocument();
		document.restoreSnapshot(entry.snapshot as SketchSnapshot);
		return [entry.id, sketchState(document)] as const;
	}));
	const plan = await prepareModelSteps({ project: source, targetFeatures: source.features, steps, splitBodies: new Map(), applied, reusableSteps: [] }, {
		parameters: () => new Map(), sketchStates: states, setSketchState: (id, state) => states.set(id, state), isCurrent: () => true,
		preparing: () => {}, solveProjection, projectFace: async (support, built) => project(support, built),
		pointSource: async () => assert.fail(), bodyIds: async prefix => withPart(prefix, part => Array.from(part.body_ids(), Number)),
	});
	assert.ok(plan);
	const volume = (body: number) => withPart(steps, part => {
		assert.equal(part.failure(), undefined);
		return JSON.parse(part.measure(JSON.stringify([{ kind: 'body', body }]))).items[0].volume as number;
	});
	return { steps, applied, states, plan, volume };
}

test('edges projected into a plane sketch bound a profile that follows the body', async () => {
	await ensureKernels();
	const sources = faceEdges('end').map((edge): SketchReferenceSource => ({ kind: 'edge', body: 1, edge }));
	const make = (length: number): Project => ({ ...emptyProject(), sketches: [sketch(2, sources, undefined, { axis: 'XY', offset: 30 })], features: [box(length), extrusion(3, 2)] });
	const first = await build(make(20));
	assert.equal(first.plan.incomplete, undefined);
	assert.ok(Math.abs(first.volume(3) - 20 * 16 * 5) < 1e-6);
	assert.deepEqual(first.applied.get(2)?.projection.frame.origin, [0, 0, 30]);
	assert.ok(Math.abs((await build(make(32))).volume(3) - 32 * 16 * 5) < 1e-6);

	// The saved file keeps the references.
	const saved = readProject(JSON.stringify({ ...make(20) }));
	assert.deepEqual(sketchReferences(saved.sketches[0]).map(({ source }) => source), sources);
	const document = { parameters: [], parts: [partRecord(1, 'Part 1', make(20))], activePart: 1 };
	const reopened = await readDocumentFile(await writeDocumentFile(document));
	assert.deepEqual(sketchReferences(reopened.parts[0].project.sketches[0]).map(({ source }) => source), sources);
});

test('a lost reference stops the features that use the sketch with its reason', async () => {
	await ensureKernels();
	const [edge] = faceEdges('end');
	const { plan, steps } = await build({ ...emptyProject(),
		sketches: [sketch(2, [{ kind: 'edge', body: 9, edge }])], features: [box(20), extrusion(3, 2)] });
	assert.match(plan.incomplete ?? '', /^Sketch 2: Projected geometry is missing from the model \(Ref-1\)/);
	assert.equal(steps.length, 1);
});

test('a sketch whose face is gone is named so its face can be chosen again', async () => {
	await ensureKernels();
	const onFace = (role: string): SketchFeature => ({ ...sketch(2, []), support: { feature: 1, role, z_up: true } });
	const lost = await build({ ...emptyProject(), sketches: [onFace('gone')], features: [box(20), extrusion(3, 2)] });
	assert.equal(lost.plan.incomplete, `Sketch 2: ${LOST_SKETCH_FACE}`);
	assert.deepEqual([...lost.plan.lostFaces], [2]);
	assert.equal(lost.steps.length, 1);

	const kept = await build({ ...emptyProject(), sketches: [onFace('end')], features: [box(20), extrusion(3, 2)] });
	assert.equal(kept.plan.lostFaces.size, 0);
});

test('a sketch takes curves and points of another sketch that itself follows the body', async () => {
	await ensureKernels();
	const [edge] = faceEdges('end');
	const end = project({ plane: { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] }, references: [{ id: 'v', kind: 'vertex', body: 1, edge, end: false }] }, [box(20) as ModelStep]);
	assert.equal(end.edges[0].segments.length, 0);
	let circle = '';
	const source = sketch(2, [{ kind: 'vertex', body: 1, edge, end: false }], document => {
		circle = document.addCircle(document.addPoint({ x: 3, y: 4 }).id, 2).id;
	}, { axis: 'XY', offset: 30 });
	const target = sketch(4, [{ kind: 'sketchCurve', sketch: 2, curve: circle },
		{ kind: 'sketchPoint', sketch: 2, sample: JSON.stringify(['curve', circle, 'center', 0]) }], undefined, { axis: 'XY', offset: 50 });
	const { plan, volume, applied, states } = await build({ ...emptyProject(), sketches: [target, source], features: [box(20), extrusion(5, 4)] });
	assert.equal(plan.incomplete, undefined);
	assert.ok(Math.abs(volume(5) - Math.PI * 4 * 5) < 1e-4);
	assert.deepEqual([...applied.keys()].sort(), [2, 4]);
	assert.equal(states.get(4)?.projectionError, undefined);
	const [curve, point] = applied.get(4)!.projection.edges;
	assert.equal(curve.key, 'Ref-1');
	assert.deepEqual(point.vertices[0], [3, 4]);
});

test('reference geometry is fixed, keeps its names, and draws a curve of several spans as one spline', async () => {
	await ensureKernels();
	const line: ProjectedEdge = { key: 'Ref-1', reference: true, approximate: false, line: null,
		segments: [{ type: 'line', a: [0, 0], b: [10, 0] }], vertices: [[0, 0], [10, 0]], points: [[0, 0], [10, 0]] };
	const spline: ProjectedEdge = { key: 'Ref-2', reference: true, construction: true, approximate: false, line: null,
		segments: [{ type: 'cubic', p0: [0, 0], p1: [1, 2], p2: [3, 2], p3: [4, 0] }, { type: 'cubic', p0: [4, 0], p1: [5, -2], p2: [7, -2], p3: [8, 0] }],
		vertices: [[0, 0], [8, 0]], points: [[0, 0], [4, 0], [8, 0]] };
	const face: ProjectedEdge = { ...line, key: 'side', reference: undefined };
	const geometry = projectionGeometry([face, line, spline], ['side']);
	assert.deepEqual(geometry.curves.map(curve => [curve.id, Boolean(curve.isConstruction)]),
		[['projection:side:0', true], ['projection:Ref-1:0', false], ['projection:Ref-2:0', true]]);
	// The references do not rename the corners of the face they meet, and add no second snap target there.
	const alone = projectionGeometry([face], ['side']).vertices.map(point => point.id);
	assert.deepEqual(geometry.vertices.slice(0, 2).map(point => point.id), alone);
	assert.deepEqual(geometry.vertices.slice(2).map(point => point.id), ['projection:Ref-2:end']);

	const document = new SketchDocument();
	document.setFixedReferences(geometry.primitives);
	const drawn = document.toGeoCurve('projection:Ref-2:0');
	assert.ok(drawn?.type === 'spline');
	assert.equal(drawn.bezierSegments.length, 2);
	spline.segments.forEach((segment, i) => {
		assert.ok(segment.type === 'cubic');
		[segment.p0, segment.p1, segment.p2, segment.p3].forEach(([x, y], k) =>
			assert.ok(Math.hypot(drawn.bezierSegments[i][k].x - x, drawn.bezierSegments[i][k].y - y) < 1e-9));
	});
});

test('constraints hold to a reference and go with it when its source is lost', async () => {
	await ensureKernels();
	const document = new SketchDocument();
	const edge = (y: number): ProjectedEdge => ({ key: 'Ref-1', reference: true, approximate: false, line: null,
		segments: [{ type: 'line', a: [0, y], b: [10, y] }], vertices: [[0, y], [10, y]], points: [[0, y], [10, y]] });
	document.addExternalReference({ kind: 'edge' });
	document.setFixedReferences(projectionGeometry([edge(0)], []).primitives);
	const point = document.addPoint({ x: 5, y: 1 });
	document.addConstraint(new PointOnLineConstraint('on', point.id, 'projection:Ref-1:0:a', 'projection:Ref-1:0:b'));
	const snapshot = document.takeSnapshot();
	const moved = projectionGeometry([edge(7)], []);
	const solved = solveLinkedSketch(snapshot, [], [edge(7)], moved);
	assert.ok(Math.abs(solved.getPoint(point.id)!.y - 7) < 1e-6);
	assert.equal(sketchState(solved, moved.curves).projectionError, undefined);

	const left = reattachSketchReferences(snapshot, [], [], projectionGeometry([], []));
	assert.deepEqual(left.snapshot.externalReferences, []);
	assert.equal(left.snapshot.constraints.length, 0);
	assert.equal(left.missingReferences.length, 2);
});

test('sketches that refer to each other are ordered, and cycles are refused', () => {
	const refer = (id: number, ...sources: number[]): SketchFeature => ({ id, name: `Sketch ${id}`, support: null, links: [], constructionEdges: [],
		snapshot: { externalReferences: sources.map((source, i) => ({ id: `Ref-${i + 1}`, source: { kind: 'sketchCurve', sketch: source, curve: 'Line-1' } })) } });
	const sketches = [refer(3, 2), refer(2, 1), refer(1)];
	assert.deepEqual(inReferenceOrder(sketches).map(({ id }) => id), [1, 2, 3]);
	assert.deepEqual(dependentSketches(sketches, 1).map(({ id }) => id), [3, 2]);
	assert.equal(sketchPrecedes({ sketches }, sketches[0], 1, new Set()), false);
	assert.equal(sketchPrecedes({ sketches }, sketches[2], 3, new Set()), true);

	const edge: EdgeKey = { faces: [{ feature: 5, role: 'end' }, { feature: 5, role: 'side' }] };
	const late: SketchFeature = { ...refer(1), snapshot: { externalReferences: [{ id: 'Ref-1', source: { kind: 'edge', body: 5, edge } }] } };
	const project = { ...emptyProject(), sketches: [late], features: [{ ...box(20), id: 5 }], timelineOrder: [1, 5] };
	placeAfterReferences(project, late);
	assert.deepEqual(project.timelineOrder, [5, 1]);
	assert.deepEqual(deriveTimelineOrder({ ...project, timelineOrder: undefined }), [5, 1]);

	// Unreadable references are left to the editor, which shows them as missing.
	assert.deepEqual(sketchReferences({ snapshot: { externalReferences: [{ id: 'Ref-1', source: { kind: 'edge' } }, null] } }), []);
	const copyEdge = (signature: string) => sketchReferences({ snapshot: { externalReferences: [{ id: 'Ref-1',
		source: { kind: 'edge', body: 5, edge: { feature: 5, signature, index: 1 } } }] } });
	assert.equal(copyEdge('0123456789abcdef:1').length, 1);
	assert.equal(copyEdge('0123456789abcdef:').length, 0);
	const support = projectionSupport(late, () => undefined)!;
	assert.equal(isPlacedBy(late, support), true);
	assert.equal(isPlacedBy(refer(1), support), false);
});

test('a picked edge is projected before it is added, and the boundary of the face is not added twice', async () => {
	await ensureKernels();
	const [edge] = faceEdges('end');
	const source: SketchReferenceSource = { kind: 'edge', body: 1, edge };
	const run = async (support: SketchFeature['support']) => {
		const picked: SketchFeature = { ...sketch(2, []), support };
		const sent: { type: string; message?: string; references?: { edge: ProjectedEdge }[] }[] = [];
		const noop = () => {};
		const classList = { add: noop, remove: noop };
		const asked: [number, number][] = [];
		const view = { setSketchView: noop, pickSketchReference: (x: number, y: number) => { asked.push([x, y]); return { source, points: [[0, 0], [1, 0]] }; } };
		const session = new SketchSession(...[
			{ send: (message: typeof sent[number]) => sent.push(message) },
			{ projectFace: async (wanted: ProjectionSupport, steps: ModelStep[]) => project(wanted, steps) },
			{ builtSteps: [box(20)], placements: new Map(), setPlacement: noop, removePlacement: noop },
			{ project: { ...emptyProject(), sketches: [picked] }, parameterValues: new Map() },
			{ frame: { classList, setAttribute: noop, removeAttribute: noop, before: noop, focus: noop, getBoundingClientRect: () => ({ left: 100, top: 50 }) },
				modelShell: {}, viewportHost: { classList, style: {} }, modelCanvas: {} },
			() => view, () => 1,
			{ currentSketch: () => picked, checkpoint: () => ({}), finishRename: noop, historyChanged: noop, planeFrame: noop,
				sketchFeatureIndex: () => -1, projectionSteps: (_: number, steps: ModelStep[]) => steps, refreshSketches: noop },
		] as unknown as ConstructorParameters<typeof SketchSession>);
		session.ready(true);
		session.editSelected();
		session.receiveState({ type: 'sketcher:state', session: 1, replaced: true, edited: false, state: { snapshot: picked.snapshot } as SketchState });
		await new Promise(resolve => setTimeout(resolve));
		session.fitted({ type: 'sketcher:fitted', session: 1, request: 1, viewport: { session: 1, rect: { x: 0, y: 0, width: 9, height: 9 }, viewBox: { x: 0, y: 0, width: 9, height: 9 } } });
		sent.length = 0;
		session.hoverReference([3, 4]);
		session.hoverReference(null);
		session.hoverReference(null);
		assert.deepEqual(asked, [[103, 54]]);
		assert.deepEqual(sent.map(({ type }) => type), ['mircad:reference-hover', 'mircad:reference-hover']);
		sent.length = 0;
		await session.pickReference([3, 4], false);
		return sent;
	};
	const [added] = await run(null);
	assert.equal(added.type, 'mircad:add-references');
	assert.equal(added.references?.[0].edge.segments[0].type, 'line');
	const [refused] = await run({ feature: 1, role: 'end', z_up: true });
	assert.deepEqual([refused.type, refused.message], ['mircad:reference-rejected', 'Already projected.']);
	assert.equal(isAlreadyProjected([], added.references![0].edge), false);
});
