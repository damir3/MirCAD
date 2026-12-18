import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 } from 'three';
import { strFromU8, unzipSync } from 'three/addons/libs/fflate.module.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import initModel, { encode_import_record, import_step, import_step_native, rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument, isFixedReferenceId } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { SketchLine, SketchPoint } from '../vendor/svg-sketcher/src/model/types.ts';
import type { SketchSnapshot } from '../vendor/svg-sketcher/src/model/history.ts';
import { calculateOffsetGeometry, commitOffsetToSketch, toggleOrExtendChain } from '../vendor/svg-sketcher/src/math/offset.ts';
import {
	CoincidentConstraint,
	DistanceConstraint,
	EqualRadiusConstraint,
	HorizontalConstraint,
	MidpointConstraint,
	PointOnLineConstraint,
	SymmetryConstraint,
	VerticalConstraint,
} from '../vendor/svg-sketcher/src/solver/constraints/index.ts';
import { sketchState } from '../integration/sketcher-bridge.ts';
import {
	projectionGeometry,
	solveLinkedSketch,
} from '../integration/sketcher-projection.ts';
import { profileCentroid2D } from '../frontend/src/extrudeGizmo.ts';
import { parameterGraph } from '../frontend/src/parameters.ts';
import { export3mf, exportStl } from '../frontend/src/printExport.ts';
import { emptyProject, planDeletion, readProject, resolvedRegion, sketchAxis, type PrimitiveFeature, type RegionRef, type ThreadFeature } from '../frontend/src/project.ts';
import { readProjectFile, writeProjectFile } from '../frontend/src/projectFile';
import { sketchPoint, splitBodyId, type BodySummary, type EdgeKey, type FaceProjection, type ModelStep, type ThreadFaceInfo } from '../frontend/src/modelProtocol.ts';
import { bodyPointReference, bodySnapPoints, resolveBodyPoint, sketchSnapPoints } from '../frontend/src/constructionSnap';
import { prepareModelSteps } from '../frontend/src/modelStepPlanner';
import { sameFace } from '../frontend/src/modelInputs';
import { defaultHoleSettings, holeLocalPoint, holeStep, isHoleCenter } from '../frontend/src/holeParameters';
import { threadStep } from '../frontend/src/threadParameters';
import type { ProjectedEdge, Region } from '../frontend/src/sketchProtocol.ts';

const root = process.cwd();
const xyPlane = {
	origin: [0, 0, 0] as [number, number, number],
	x_dir: [1, 0, 0] as [number, number, number],
	y_dir: [0, 1, 0] as [number, number, number],
};

let initialized = false;
async function ensureKernels(): Promise<void> {
	if (initialized) return;
	await initModel({ module_or_path: readFileSync(resolve(root, 'web/pkg/mircad_kernel_bg.wasm')) });
	await initSketcher({ module_or_path: readFileSync(resolve(root, 'dist/sketcher/kernel/sketcher_wasm_bg.wasm')) });
	setGeometryKernel(createWasmGeometryKernel(sketcherBindings as never));
	initialized = true;
}

test('new back and left face sketches keep Z up and preserve the projected box edges', async () => {
	await ensureKernels();
	const box: PrimitiveFeature = {
		kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
		point: [0, 0, 0], shape: { type: 'box', length: 20, width: 16, height: 10 }, operation: 'new', target: null,
	};
	const part = rebuild_part(JSON.stringify([box]));
	try {
		for (const role of ['back', 'left']) {
			const key = { feature: 1, role };
			const legacy: FaceProjection = JSON.parse(part.projection(JSON.stringify(key)));
			const upright: FaceProjection = JSON.parse(part.projection(JSON.stringify({ ...key, z_up: true })));
			assert.equal(legacy.frame.y_dir[2], -1);
			assert.equal(upright.frame.y_dir[2], 1);
			assert.equal(upright.frame.x_dir[role === 'back' ? 0 : 1], -1);
			assert.equal(upright.edges.length, 4);
			for (const edge of upright.edges) {
				const original = legacy.edges.find(item => item.key === edge.key)!;
				assert.deepEqual(edge.vertices.map(v => sketchPoint(upright.frame, v)),
					original.vertices.map(v => sketchPoint(legacy.frame, v)));
			}
		}
	} finally {
		part.free();
	}
});

test('drilled STEP solids persist in MirCAD and export to STL and 3MF', async () => {
	await ensureKernels();
	assert.throws(() => import_step('invalid'), /Read STEP/);
	assert.throws(() => import_step_native('invalid'), /Read STEP/);
	const stock: PrimitiveFeature = {
		kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
		point: [0, 0, 0], shape: { type: 'box', length: 20, width: 20, height: 10 }, operation: 'new', target: null,
	};
	const source = rebuild_part(JSON.stringify([stock, { ...stock, id: 2, point: [35, 0, 0] }]));
	let imports: { record: string }[];
	try {
		assert.equal(source.failure(), undefined);
		const step = source.step();
		imports = JSON.parse(import_step(step));
		const native = import_step_native(step);
		try {
			assert.equal(native.length, 2);
			for (const [index, body] of native.entries()) {
				assert.deepEqual(body.take_record(), encode_import_record(imports[index].record));
			}
		} finally {
			for (const body of native) body.free();
		}
	} finally { source.free(); }
	assert.equal(imports.length, 2);

	// A project from before native records: one import per solid, each with its JSON record.
	const project = emptyProject();
	const legacy: unknown[] = imports.map(({ record }, index) => ({ kind: 'step_import', id: index + 1, record }));
	const base = rebuild_part(JSON.stringify(legacy));
	try {
		assert.equal(base.failure(), undefined);
		const [plate]: BodySummary[] = JSON.parse(base.bodies());
		const top = plate.faceAxes.find(axis => axis?.planar && axis.origin[2] === 10 && axis.direction[2] > 0);
		assert.ok(top);
		const { frame }: FaceProjection = JSON.parse(base.projection(JSON.stringify(top.key)));
		legacy.push({
			kind: 'hole', id: 3, target: 1, face: top.key,
			position: { kind: 'face', center: holeLocalPoint(frame, [0, 0, 10]), references: [] },
			settings: { ...defaultHoleSettings, extent: 'through', diameter: 4 },
		});
	} finally { base.free(); }

	const json = new TextEncoder().encode(JSON.stringify({ ...project, features: legacy }));
	const migrated = await readProjectFile(json.buffer, async records => records.map(encode_import_record));
	const saved = await readProjectFile(await writeProjectFile(migrated), async () => assert.fail('Expected binary imported solids'));
	const rebuild = (steps: ModelStep[]) => {
		const records: Uint8Array[] = [];
		const operations = steps.map(step => {
			if (step.kind !== 'step_import') return step;
			const [record] = step.records;
			if (step.records.length !== 1 || !(record instanceof Uint8Array)) assert.fail('Expected one native imported body');
			assert.deepEqual(record, encode_import_record(imports[step.id - 1].record));
			records.push(record);
			return { kind: 'native_import', id: step.id };
		});
		return rebuild_part(JSON.stringify(operations), records);
	};
	const steps: ModelStep[] = [];
	const unexpected = async () => assert.fail('Unexpected geometry query');
	const plan = await prepareModelSteps({
		project: saved, targetFeatures: saved.features, steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [],
	}, {
		parameters: () => new Map(), sketchStates: new Map(), setSketchState: () => {}, isCurrent: () => true,
		preparing: () => {}, solveProjection: unexpected, projectFace: unexpected, pointSource: unexpected,
		bodyIds: async prefix => {
			const part = rebuild(prefix);
			try {
				assert.equal(part.failure(), undefined);
				return Array.from(part.body_ids(), Number);
			} finally { part.free(); }
		},
	});
	assert.equal(plan?.blocked.size, 0);
	assert.deepEqual(steps.map(step => step.kind), ['step_import', 'step_import', 'hole']);
	const restored = rebuild(steps);
	const appended = rebuild(steps.slice(0, 1));
	try {
		const next = steps[1];
		if (next.kind !== 'step_import' || !(next.records[0] instanceof Uint8Array)) assert.fail('Expected native imported body');
		assert.equal(appended.append_native_step(next.id, next.records), undefined);
		assert.deepEqual(Array.from(appended.body_ids(), Number), [1, 2]);
	} finally { appended.free(); }
	// Both solids in one import: the second is the import's extra body, appended or replayed.
	const both = steps.flatMap(step => step.kind === 'step_import' ? step.records : []);
	const joined = rebuild_part(JSON.stringify([{ kind: 'native_import', id: 1, count: 2 }]), both);
	const single = rebuild(steps.slice(0, 1));
	try {
		assert.equal(joined.failure(), undefined);
		assert.deepEqual(Array.from(joined.body_ids(), Number), [1, splitBodyId(1, 1)]);
		assert.equal(single.append_native_step(4, both), undefined);
		assert.deepEqual(Array.from(single.body_ids(), Number), [1, 4, splitBodyId(4, 1)]);
	} finally {
		joined.free();
		single.free();
	}
	try {
		assert.equal(restored.failure(), undefined);
		assert.deepEqual(Array.from(restored.body_ids(), Number), [1, 2]);
		const picks = [{ kind: 'body', body: 1 }, { kind: 'body', body: 2 }];
		const { items } = JSON.parse(restored.measure(JSON.stringify(picks)));
		assert.ok(Math.abs(items[0].volume - (4000 - 40 * Math.PI)) < 1e-6);
		assert.ok(Math.abs(items[1].volume - 4000) < 1e-6);
		assert.match(restored.step(), /CYLINDRICAL_SURFACE/);

		const names = ['Plate & "hole"', 'Second plate'];
		const bodies = Array.from(restored.body_ids(), (id, index) => {
			const mesh = restored.print_mesh(id);
			try { return { name: names[index], positions: mesh.positions(), indices: mesh.indices() }; }
			finally { mesh.free(); }
		});
		const stl = exportStl(bodies);
		const geometry = new STLLoader().parse(stl);
		try {
			geometry.computeBoundingBox();
			assert.deepEqual(geometry.boundingBox?.getSize(new Vector3()).toArray(), [55, 20, 10]);
			const positions = geometry.getAttribute('position');
			assert.equal(positions.count, bodies[0].indices.length + bodies[1].indices.length);
			let volume = 0;
			const a = new Vector3(), b = new Vector3(), c = new Vector3();
			for (let i = 0; i < positions.count; i += 3) {
				a.fromBufferAttribute(positions, i);
				b.fromBufferAttribute(positions, i + 1);
				c.fromBufferAttribute(positions, i + 2);
				volume += a.dot(b.cross(c)) / 6;
			}
			assert.ok(Math.abs(volume - (8000 - 40 * Math.PI)) < 1);
		} finally { geometry.dispose(); }

		const entries = unzipSync(new Uint8Array(export3mf(bodies)));
		assert.deepEqual(Object.keys(entries).sort(), ['3D/3dmodel.model', '[Content_Types].xml', '_rels/.rels']);
		assert.match(strFromU8(entries['_rels/.rels']), /Target="\/3D\/3dmodel\.model"/);
		const model = strFromU8(entries['3D/3dmodel.model']);
		assert.match(model, /unit="millimeter"/);
		assert.match(model, /name="Plate &amp; &quot;hole&quot;"/);
		assert.match(model, /<build><item objectid="1"\/><item objectid="2"\/><\/build>/);
		assert.equal(model.match(/<triangle /g)?.length, (bodies[0].indices.length + bodies[1].indices.length) / 3);
	} finally { restored.free(); }
});

test('Thread applies custom clearance to undersized holes and an oversized shaft in one operation', async () => {
	await ensureKernels();
	const stock: ModelStep[] = [
		{ kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			shape: { type: 'cylinder', diameter: 20, height: 5 }, operation: 'new', target: null },
		{ kind: 'primitive', id: 2, support: null, plane: { axis: 'XY', offset: 0 }, point: [25, 0, 0],
			shape: { type: 'cylinder', diameter: 5, height: 5 }, operation: 'new', target: null },
		{ kind: 'hole', id: 3, target: 1, face: { feature: 1, role: 'end' }, diameter: 2.5, depth: null, tipAngle: null,
			threadDepth: null, seat: { kind: 'simple' }, position: { kind: 'points', sites: [
				{ key: 'left', point: [-4, 0, 5] }, { key: 'right', point: [4, 0, 5] },
			] } },
	];
	const part = rebuild_part(JSON.stringify(stock));
	try {
		assert.equal(part.failure(), undefined);
		const summaries: BodySummary[] = JSON.parse(part.bodies());
		const faces = summaries.flatMap(body => body.faceKeys.flatMap(face => {
			if (!face) return [];
			let support: ThreadFaceInfo;
			try { support = JSON.parse(part.thread_face(JSON.stringify({ body: body.id, face }))); }
			catch { return []; }
			if (support.internal !== (body.id === 1)) return [];
			return [{ body: body.id, face, reverse: false, internal: support.internal }];
		}));
		assert.deepEqual(faces.map(face => face.body), [1, 1, 2]);
		const feature: ThreadFeature = { kind: 'thread', id: 4, faces, settings: {
			catalog: 1, designation: 'iso:M4×0.7', fit: 'custom', diameterOffset: 0.2, modeled: true, left: false, offset: 1, length: 1.6,
		} };
		const step = threadStep(feature);
		assert.ok(step);
		const preview = part.preview_thread(JSON.stringify(step));
		try {
			assert.deepEqual(Array.from(preview.body_ids(), Number), [1, 2]);
			const guides: { body: number; guide: { crestRadius: number } }[] = JSON.parse(preview.guides());
			assert.deepEqual(guides.map(({ body }) => body), [1, 1, 2]);
			assert.deepEqual(guides.map(({ guide }) => guide.crestRadius),
				step.targets.map(({ profile }) => profile.crestDiameter / 2));
			assert.equal(guides[2].guide.crestRadius, 1.9);
			for (const body of preview.body_ids()) {
				const mesh = preview.mesh(body);
				try { assert.ok(mesh.indices().length > 0); } finally { mesh.free(); }
			}
		} finally { preview.free(); }
		assert.equal(part.append_step(JSON.stringify(step)), undefined);
		assert.equal(part.step().match(/MANIFOLD_SOLID_BREP/g)?.length, 2);
		const cosmetic = rebuild_part(JSON.stringify(stock));
		try {
			const cosmeticStep = JSON.stringify({ ...step, modeled: false });
			const preview = cosmetic.preview_thread(cosmeticStep);
			try {
				assert.deepEqual(Array.from(preview.body_ids(), Number), [1, 2]);
			} finally { preview.free(); }
			assert.equal(cosmetic.append_step(cosmeticStep), undefined);
			assert.equal(cosmetic.failure(), undefined);
			const bodies: BodySummary[] = JSON.parse(cosmetic.bodies());
			assert.deepEqual(bodies.map(body => body.threads?.length), [2, 1]);
			const configuredRadii = step.targets.map(({ profile }) => profile.crestDiameter / 2);
			const rounded = (value: number) => Math.round(value * 1e8) / 1e8;
			const guides = bodies.flatMap(body => body.threads ?? []);
			assert.deepEqual(guides.map(guide => rounded(guide.crestRadius)), configuredRadii.map(rounded));
			assert.deepEqual(guides.map(guide => rounded(guide.length)), [1.6, 1.6, 1.6]);
			const smoothWalls = bodies.flatMap(body => body.faceKeys.flatMap(face => {
				if (!face) return [];
				let support: ThreadFaceInfo;
				try { support = JSON.parse(cosmetic.thread_face(JSON.stringify({ body: body.id, face }))); }
				catch { return []; }
				return support.internal === (body.id === 1) ? [support] : [];
			}));
			assert.deepEqual(smoothWalls.map(({ radii }) => rounded(radii[0])), configuredRadii.map(rounded));
			assert.deepEqual(smoothWalls.map(({ ends }) => Math.abs(ends[0][2] - ends[1][2])), [5, 5, 5]);
			const move = { kind: 'move', id: 5, object: 'bodies', bodies: [2], pivot: [0, 0, 0], translation: [0, 0, 8] };
			assert.equal(cosmetic.append_step(JSON.stringify(move)), undefined);
			const [moved]: BodySummary[] = JSON.parse(cosmetic.bodies(2n));
			assert.equal(moved.threads?.length, 1);
			assert.equal(rounded(moved.threads![0].start[2] - guides[2].start[2]), 8);
		} finally { cosmetic.free(); }
	} finally { part.free(); }
});

test('The display mesh of a partial M10 thread stays outside the shaft core', async () => {
	await ensureKernels();
	const stock: ModelStep[] = [
		{ kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
			shape: { type: 'box', length: 75, width: 50, height: 10 }, operation: 'new', target: null },
		{ kind: 'primitive', id: 2, support: null, plane: { axis: 'XY', offset: 10 }, point: [15, 20, 10],
			shape: { type: 'cylinder', diameter: 5, height: 10 }, operation: 'join', target: 1 },
	];
	const part = rebuild_part(JSON.stringify(stock));
	try {
		assert.equal(part.failure(), undefined);
		const [body]: BodySummary[] = JSON.parse(part.bodies());
		const [wall] = body.faceKeys.flatMap(face => {
			if (!face) return [];
			try {
				const support: ThreadFaceInfo = JSON.parse(part.thread_face(JSON.stringify({ body: 1, face })));
				return [{ face, support }];
			} catch { return []; }
		});
		assert.ok(wall);
		const feature: ThreadFeature = {
			kind: 'thread', id: 3,
			faces: [{ body: 1, face: wall.face, internal: false, reverse: wall.support.ends[0][2] > wall.support.ends[1][2] }],
			settings: { catalog: 1, designation: 'iso:M10×1.5', fit: 'basic', modeled: true, left: false, offset: 3, length: 6 },
		};
		const step = threadStep(feature);
		assert.ok(step);
		assert.equal(part.append_step(JSON.stringify(step)), undefined);
		const mesh = part.mesh(1n);
		try {
			const positions = mesh.positions();
			const indices = mesh.indices();
			const { crestDiameter, depth } = step.targets[0].profile;
			const rootRadius = crestDiameter / 2 - depth;
			let nearest = Infinity;
			for (let i = 0; i < indices.length; i += 3) {
				const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
				if (![a, b, c].every(vertex => positions[vertex + 2] > 13.05 && positions[vertex + 2] < 18.95)) continue;
				const x = (positions[a] + positions[b] + positions[c]) / 3;
				const y = (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3;
				nearest = Math.min(nearest, Math.hypot(x - 15, y - 20));
			}
			assert.ok(Number.isFinite(nearest) && nearest >= rootRadius - 0.08, `Triangle inside the shaft core at radius ${nearest}`);
		} finally { mesh.free(); }
	} finally { part.free(); }
});

function withParameters(snapshot: SketchSnapshot, values: Map<string, number>): SketchSnapshot {
	return {
		...snapshot,
		parameters: [...values].map(([name, value]) => ({ id: name, name, value, expression: String(value) })),
	};
}

function createParametricBaseSketch(r: number, w: number): { snapshot: SketchSnapshot; axisLineId: string } {
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		const p1 = doc.addPoint({ x: 0, y: 0 });
		const p2 = doc.addPoint({ x: r, y: 0 });
		const p3 = doc.addPoint({ x: r, y: w });
		const p4 = doc.addPoint({ x: 0, y: w });
		doc.addLine(p1.id, p2.id);
		const axisLine = doc.addLine(p2.id, p3.id);
		doc.addLine(p3.id, p4.id);
		doc.addLine(p4.id, p1.id);
		doc.addConstraint(new HorizontalConstraint('c_horiz-1', p1.id, p2.id));
		doc.addConstraint(new VerticalConstraint('c_vert-1', p2.id, p3.id));
		doc.addConstraint(new HorizontalConstraint('c_horiz-2', p4.id, p3.id));
		doc.addConstraint(new VerticalConstraint('c_vert-2', p1.id, p4.id));
		doc.addConstraint(new CoincidentConstraint('c_coinc-1', 'origin', p1.id));
		const dR = new DistanceConstraint('c_dist-1', p3.id, p4.id, r, 1, -8, 'horizontal');
		dR.expression = 'r';
		const dW = new DistanceConstraint('c_dist-2', p4.id, p1.id, w, 1, -10, 'vertical');
		dW.expression = 'w';
		doc.addConstraint(dR);
		doc.addConstraint(dW);
		assert.equal(axisLine.id, 'Line-2');
	});
	doc.solve();
	const snapshot = doc.takeSnapshot();
	delete snapshot.parameters;
	return { snapshot, axisLineId: 'Line-2' };
}

function buildHalfRevolution(sketch1Snapshot: SketchSnapshot, axisLineId: string, r: number, w: number) {
	const values = parameterGraph([{ name: 'r', expression: String(r) }, { name: 'w', expression: String(w) }]).values;
	const doc1 = new SketchDocument();
	doc1.restoreSnapshot(withParameters(sketch1Snapshot, values));
	const state1 = sketchState(doc1);
	const reg1 = resolvedRegion(state1, { signature: 'line,line,line,line', area: r * w, center: [r / 2, w / 2], index: 0 });
	assert.ok(reg1, `Sketch 1 region missing for r=${r}, w=${w}`);
	const axis = sketchAxis(state1, axisLineId);
	assert.ok(axis, `Sketch 1 axis missing for r=${r}, w=${w}`);
	const revStep = {
		kind: 'revolution',
		id: 2,
		support: null,
		plane: xyPlane,
		profiles: [reg1.profile],
		faces: [],
		axis: { kind: 'line', a: sketchPoint(xyPlane, axis[0]), b: sketchPoint(xyPlane, axis[1]) },
		startAngle: 0,
		sweepAngle: 180,
		profileSides: [reg1.sides.map(({ id, a, b }) => ({ id: `1:${id}`, a, b }))],
		operation: 'new',
		target: null,
	};
	const part = rebuild_part(JSON.stringify([revStep]));
	assert.equal(part.failure(), undefined, `Revolution failed for r=${r}, w=${w}: ${part.failure()}`);
	const projection = JSON.parse(part.projection(JSON.stringify({ feature: 2, role: 'start' }))) as FaceProjection;
	part.free();
	return { sketch1Snapshot: state1.snapshot as SketchSnapshot, revStep, projection, values };
}

function createProjectedFaceSketch(edges: readonly ProjectedEdge[], r: number, w: number): {
	snapshot: SketchSnapshot;
	rimRef: RegionRef;
	circleRefs: [RegionRef, RegionRef];
} {
	const projected = projectionGeometry(edges, []);
	const doc = new SketchDocument();
	doc.setFixedReferences(projected.primitives);

	const linePrimitives = projected.primitives.filter((p): p is SketchLine => p instanceof SketchLine);
	const pointOf = (id: string) => projected.primitives.find((p): p is SketchPoint => p instanceof SketchPoint && p.id === id)!;
	const lineByCenter = (cx: number, cy: number) => {
		const match = linePrimitives.find(line => {
			const a = pointOf(line.p1Id);
			const b = pointOf(line.p2Id);
			return Math.hypot((a.x + b.x) / 2 - cx, (a.y + b.y) / 2 - cy) < 1e-3;
		});
		assert.ok(match, `Expected projected line near (${cx}, ${cy})`);
		return match;
	};
	const topEdge = lineByCenter(r, 0);
	const bottomEdge = lineByCenter(r, -w);
	const topRightVertex = projected.vertices.find(v => Math.hypot(v.x - 2 * r, v.y) < 1e-3);
	assert.ok(topRightVertex, 'Expected projected top-right vertex');

	const pCenterRight = doc.addPoint({ x: 1.5 * r, y: -0.5 * w });
	const pTopMid = doc.addPoint({ x: r, y: 0 });
	const pBotMid = doc.addPoint({ x: r, y: -w });
	const pCenterLeft = doc.addPoint({ x: 0.5 * r, y: -0.5 * w });
	const midLine = doc.addLine(pTopMid.id, pBotMid.id, 'construction');
	const c1 = doc.addCircle(pCenterRight.id, 4.5);
	const c2 = doc.addCircle(pCenterLeft.id, 4.5);

	assert.ok(doc.addConstraint(new PointOnLineConstraint('c_ptline-1', pTopMid.id, topEdge.p1Id, topEdge.p2Id)));
	assert.ok(doc.addConstraint(new PointOnLineConstraint('c_ptline-2', pBotMid.id, bottomEdge.p1Id, bottomEdge.p2Id)));
	assert.ok(doc.addConstraint(new VerticalConstraint('c_vert-1', pTopMid.id, pBotMid.id)));
	assert.ok(doc.addConstraint(new MidpointConstraint('c_mid-1', pTopMid.id, 'origin', topRightVertex.id)));
	assert.ok(doc.addConstraint(new MidpointConstraint('c_mid-2', pCenterRight.id, pBotMid.id, topRightVertex.id)));
	assert.ok(doc.addConstraint(new SymmetryConstraint('c_symm-1', pCenterRight.id, pCenterLeft.id, pTopMid.id, pBotMid.id, 1, midLine.id, true)));
	assert.ok(doc.addConstraint(new EqualRadiusConstraint('c_eqrad-1', c1.id, c2.id)));

	const chain = toggleOrExtendChain(doc, null, linePrimitives[0].id, 'line', true);
	assert.ok(chain && chain.items.length === 4 && chain.isClosed, 'Expected closed 4-edge projected chain');
	// Choose inward side (whose offset points lie inside (0, 2r) x (-w, 0)).
	let flip = false;
	let geom = calculateOffsetGeometry(doc, chain, 'one_side', 1, 1, flip);
	const inside = (g: typeof geom) => g.isValid && g.sides[0]?.primitives.every(prim =>
		prim.p1 && prim.p1.x > 0 && prim.p1.x < 2 * r && prim.p1.y < 0 && prim.p1.y > -w);
	if (!inside(geom)) {
		flip = true;
		geom = calculateOffsetGeometry(doc, chain, 'one_side', 1, 1, flip);
	}
	assert.ok(inside(geom), 'Expected inward 1mm offset geometry');
	assert.ok(commitOffsetToSketch(doc, chain, geom, 'one_side', 1, 1, flip));

	doc.solve();
	const state = sketchState(doc, projected.curves);
	const rim = state.regions.find(region => region.signature === 'line,line,line,line|line,line,line,line');
	assert.ok(rim, 'Expected 1mm rim region in Sketch 2');
	const circleRegions = state.regions.filter(region => region.signature === 'arc,arc' || region.signature === 'arc');
	assert.equal(circleRegions.length, 2, 'Expected 2 circular regions in Sketch 2');
	const toRef = (region: Region): RegionRef => ({
		signature: region.signature,
		area: region.area,
		...(region.boundary ? { boundary: region.boundary } : {}),
		center: profileCentroid2D(region.profile),
		index: state.regions.indexOf(region),
	});
	return {
		snapshot: state.snapshot as SketchSnapshot,
		rimRef: toRef(rim),
		circleRefs: [toRef(circleRegions[0]), toRef(circleRegions[1])],
	};
}

function verifySketch2AndJoin2(
	sketch2Snapshot: SketchSnapshot,
	revStep: unknown,
	projection: FaceProjection,
	values: Map<string, number>,
	rimRef: RegionRef,
	r: number,
	w: number,
): SketchSnapshot {
	const projected = projectionGeometry(projection.edges, []);
	const doc2 = solveLinkedSketch(withParameters(sketch2Snapshot, values), [], projection.edges, projected);
	const missing = [...doc2.constraints.values()].filter(c => c.entityIds.some(isFixedReferenceId) && doc2.hasMissingFixedReference(c));
	assert.deepEqual(missing.map(c => c.id), [], `Missing fixed references for r=${r}, w=${w}`);
	assert.ok((doc2.lastSolverResult?.finalError ?? Infinity) < 1e-6, `Solver residual too high for r=${r}, w=${w}`);

	// Verify points updated to the new (r, w) dimensions.
	const pts = [...doc2.points.values()];
	const hasPoint = (x: number, y: number) => pts.some(p => Math.hypot(p.x - x, p.y - y) < 1e-3);
	assert.ok(hasPoint(r, 0), `Expected top midpoint (${r}, 0)`);
	assert.ok(hasPoint(r, -w), `Expected bottom midpoint (${r}, ${-w})`);
	assert.ok(hasPoint(1.5 * r, -0.5 * w), `Expected right circle center (${1.5 * r}, ${-0.5 * w})`);
	assert.ok(hasPoint(0.5 * r, -0.5 * w), `Expected left circle center (${0.5 * r}, ${-0.5 * w})`);
	assert.ok(hasPoint(1, -1), 'Expected inner corner (1, -1)');
	assert.ok(hasPoint(2 * r - 1, -1), `Expected inner corner (${2 * r - 1}, -1)`);
	assert.ok(hasPoint(1, -w + 1), `Expected inner corner (1, ${-w + 1})`);
	assert.ok(hasPoint(2 * r - 1, -w + 1), `Expected inner corner (${2 * r - 1}, ${-w + 1})`);

	const state2 = sketchState(doc2, projected.curves);
	const rim = resolvedRegion(state2, rimRef);
	assert.ok(rim, `Join 2 rim region missing for r=${r}, w=${w}`);
	const expectedRimArea = 2 * r * w - (2 * r - 2) * (w - 2);
	assert.ok(Math.abs(rim.area - expectedRimArea) < 1e-2, `Rim area mismatch: ${rim.area} vs ${expectedRimArea}`);

	const extStep = {
		kind: 'extrusion',
		id: 4,
		support: null,
		plane: projection.frame,
		profile: null,
		profiles: [rim.profile],
		faces: [],
		depth: 1,
		taperAngle: 0,
		operation: 'join',
		target: 2,
		reverse: false,
		sides: [],
	};
	const joined = rebuild_part(JSON.stringify([revStep, extStep]));
	assert.equal(joined.failure(), undefined, `Join 2 failed for r=${r}, w=${w}: ${joined.failure()}`);
	joined.free();
	return state2.snapshot as SketchSnapshot;
}

test('half-revolution face sketch and join survive r and w parameter changes', async () => {
	await ensureKernels();
	const base = createParametricBaseSketch(25, 25);
	let sketch1 = base.snapshot;
	const initial = buildHalfRevolution(sketch1, base.axisLineId, 25, 25);
	sketch1 = initial.sketch1Snapshot;
	const { snapshot: initialSketch2, rimRef } = createProjectedFaceSketch(initial.projection.edges, 25, 25);
	let sketch2 = verifySketch2AndJoin2(initialSketch2, initial.revStep, initial.projection, initial.values, rimRef, 25, 25);

	for (const [r, w] of [[35, 25], [25, 40], [18, 18], [50, 14], [20, 30]]) {
		const next = buildHalfRevolution(sketch1, base.axisLineId, r, w);
		sketch1 = next.sketch1Snapshot;
		sketch2 = verifySketch2AndJoin2(sketch2, next.revStep, next.projection, next.values, rimRef, r, w);
	}
});

test('multi-circle cut retains both holes when r jumps from 25 to 40 and 60', async () => {
	await ensureKernels();
	const base = createParametricBaseSketch(25, 25);
	let sketch1 = base.snapshot;
	const initial = buildHalfRevolution(sketch1, base.axisLineId, 25, 25);
	sketch1 = initial.sketch1Snapshot;
	const { snapshot: initialSketch2, rimRef, circleRefs } = createProjectedFaceSketch(initial.projection.edges, 25, 25);
	assert.equal(circleRefs[0].boundary !== circleRefs[1].boundary, true, 'Expected distinct boundary IDs for the two circles');

	// Verify both fresh boundary-bearing refs and hydrated refs (saved without boundary, hydrated at r=25).
	const hydratedRefs: RegionRef[] = circleRefs.map(({ boundary: _omitted, ...rest }) => ({ ...rest }));
	const runStep = (
		snapshot: SketchSnapshot,
		revStep: unknown,
		projection: FaceProjection,
		values: Map<string, number>,
		refs: RegionRef[],
		r: number,
		w: number,
	): SketchSnapshot => {
		const projected = projectionGeometry(projection.edges, []);
		const doc2 = solveLinkedSketch(withParameters(snapshot, values), [], projection.edges, projected);
		const state2 = sketchState(doc2, projected.curves);
		const rim = resolvedRegion(state2, rimRef);
		assert.ok(rim, `Rim missing for r=${r}, w=${w}`);
		const cutRegions = refs.map(ref => {
			const region = resolvedRegion(state2, ref);
			assert.ok(region, `Circle region missing for r=${r}, w=${w}`);
			if (!ref.boundary && region.boundary) ref.boundary = region.boundary;
			return region;
		});
		assert.notEqual(cutRegions[0], cutRegions[1], `Both cut refs collapsed to the same circle at r=${r}, w=${w}`);
		const centers = cutRegions.map(region => profileCentroid2D(region.profile)[0]).sort((a, b) => a - b);
		assert.ok(Math.abs(centers[0] - 0.5 * r) < 1e-2, `Expected left cut at x=${0.5 * r}, got ${centers[0]}`);
		assert.ok(Math.abs(centers[1] - 1.5 * r) < 1e-2, `Expected right cut at x=${1.5 * r}, got ${centers[1]}`);

		const joinStep = {
			kind: 'extrusion',
			id: 4,
			support: null,
			plane: projection.frame,
			profile: null,
			profiles: [rim.profile],
			faces: [],
			depth: 1,
			taperAngle: 0,
			operation: 'join',
			target: 2,
			reverse: false,
			sides: [],
		};
		const cutStep = {
			kind: 'extrusion',
			id: 5,
			support: null,
			plane: projection.frame,
			profile: null,
			profiles: cutRegions.map(region => region.profile),
			faces: [],
			depth: 31,
			taperAngle: 0,
			operation: 'cut',
			target: 2,
			reverse: false,
			sides: [],
			circularSides: cutRegions.flatMap(region => region.circularSides ?? []),
		};
		const part = rebuild_part(JSON.stringify([revStep, joinStep, cutStep]));
		assert.equal(part.failure(), undefined, `Cut 3 failed for r=${r}, w=${w}: ${part.failure()}`);
		const bodies = JSON.parse(part.bodies()) as Array<{
			faceAxes: Array<{ origin: [number, number, number]; direction: [number, number, number]; planar: boolean } | null>;
			edges: Array<EdgeKey | null>;
		}>;
		const holeAxes = bodies[0].faceAxes.filter(axis => axis && !axis.planar && Math.abs(axis.direction[2]) > 0.99);
		assert.equal(holeAxes.length, 2, `Expected 2 cylindrical cut walls at r=${r}, w=${w}, found ${holeAxes.length}`);
		const holeXs = holeAxes.map(axis => axis!.origin[0]).sort((a, b) => a - b);
		assert.ok(Math.abs(holeXs[0] - 0.5 * r) < 1e-2 && Math.abs(holeXs[1] - 1.5 * r) < 1e-2, `Unexpected hole X coords at r=${r}: ${holeXs}`);
		const cutWallRoles = new Set(
			bodies[0].edges.flatMap(edge => (edge && 'faces' in edge ? edge.faces : []))
				.filter(face => face.feature === 5 && face.role.startsWith('side:'))
				.map(face => face.role),
		);
		assert.deepEqual([...cutWallRoles].sort(), ['side:Circle-1', 'side:Circle-2']);
		part.free();
		return state2.snapshot as SketchSnapshot;
	};

	let sketch2A = runStep(initialSketch2, initial.revStep, initial.projection, initial.values, circleRefs, 25, 25);
	let sketch2B = runStep(initialSketch2, initial.revStep, initial.projection, initial.values, hydratedRefs, 25, 25);
	for (const [r, w] of [[40, 25], [60, 25], [18, 25]]) {
		const next = buildHalfRevolution(sketch1, base.axisLineId, r, w);
		sketch1 = next.sketch1Snapshot;
		sketch2A = runStep(sketch2A, next.revStep, next.projection, next.values, circleRefs, r, w);
		sketch2B = runStep(sketch2B, next.revStep, next.projection, next.values, hydratedRefs, r, w);
	}
});

test('an empty sketch on a gear end face retains the entire projected tooth profile', async () => {
	await ensureKernels();
	const gear: PrimitiveFeature = {
		kind: 'primitive', id: 1, operation: 'new', target: null, support: null,
		plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], planePoint: [0, 0, 0],
		shape: { type: 'gear', gearType: 'spur', module: 1, teeth: 20, pressureAngle: 20, helix: 0,
			shift: 0, addendum: 1, clearance: 0.3, rootRadius: 0.38, backlash: 0.15,
			width: 10, bore: 0, rim: 30, base: 3, phase: 0, hand: 'right' },
	};
	const part = rebuild_part(JSON.stringify([gear]));
	assert.equal(part.failure(), undefined);
	const projection = JSON.parse(part.projection(JSON.stringify({ feature: gear.id, role: 'end' }))) as FaceProjection;
	part.free();
	const projected = projectionGeometry(projection.edges, []);
	const state = sketchState(new SketchDocument(), projected.curves);
	assert.equal(state.skippedRegions, 0);
	assert.equal(state.regions.length, 1);
	const [region] = state.regions;
	assert.equal(region.profile.holes.length, 0);
	assert.equal(region.profile.outer.segs.length, projection.region?.outer.segs.length);
	assert.ok(Math.abs(region.area - 301.5835) < 0.001);
});

test('sketchState derives exact boundary and circularSides from kernel curveIds including split splines', async () => {
	await ensureKernels();
	const doc = new SketchDocument();
	let splineId = '';
	let lineId = '';
	let circleId = '';
	doc.withDeferredSolve(() => {
		// Spline arch closed by a horizontal chord, split vertically by a line, plus an interior circle.
		const p0 = doc.addPoint({ x: 0, y: 0 });
		const p1 = doc.addPoint({ x: 10, y: 12 });
		const p2 = doc.addPoint({ x: 20, y: 0 });
		const spline = doc.addFitSpline([p0.id, p1.id, p2.id]);
		splineId = spline.id;
		const baseLine = doc.addLine(p0.id, p2.id);
		const pMidBot = doc.addPoint({ x: 10, y: -2 });
		const pMidTop = doc.addPoint({ x: 10, y: 16 });
		const splitter = doc.addLine(pMidBot.id, pMidTop.id);
		lineId = splitter.id;
		const pc = doc.addPoint({ x: 5, y: 3 });
		const circle = doc.addCircle(pc.id, 1.5);
		circleId = circle.id;
		assert.ok(baseLine.id);
	});
	doc.solve();
	const state = sketchState(doc);
	const circleRegion = state.regions.find(region => region.boundary === circleId);
	assert.ok(circleRegion, `Expected circle region with boundary=${circleId}`);
	assert.equal(circleRegion.circularSides?.length, 1);
	assert.equal(circleRegion.circularSides?.[0].id, circleId);
	const splitSplineRegions = state.regions.filter(region =>
		region.boundary?.includes(splineId) && region.boundary.includes(lineId));
	assert.equal(splitSplineRegions.length, 2, 'Expected both halves of split spline arch to carry exact spline & splitter curve IDs');
});


function firstBodyData(steps: ModelStep[], bodyId = 1n) {
	const part = rebuild_part(JSON.stringify(steps));
	try {
		assert.equal(part.failure(), undefined);
		const [body] = JSON.parse(part.bodies(bodyId)) as BodySummary[];
		const display = part.mesh(bodyId);
		try {
			const mesh = {
				positions: display.positions(), normals: display.normals(), indices: display.indices(),
				faces: display.triangle_faces(), edgeOffsets: display.edge_offsets(), edgePoints: display.edge_points(),
			};
			return { body, mesh };
		} finally {
			display.free();
		}
	} finally {
		part.free();
	}
}

function faceTriangles(faces: Uint32Array, index: number): number[] {
	return Array.from(faces).flatMap((face, triangle) => face === index ? [triangle * 3] : []);
}

test('a saved off-center face point follows the body after a rotation and translation', async () => {
	await ensureKernels();
	const box: PrimitiveFeature = {
		kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
		point: [0, 0, 0], shape: { type: 'box', length: 8, width: 4, height: 3 },
		operation: 'new', target: null,
	};
	const { body, mesh } = firstBodyData([box]);
	const faceIndex = body.faceKeys.findIndex(key => key?.role === 'end');
	const face = body.faceKeys[faceIndex];
	assert.ok(face);
	const triangles = faceTriangles(mesh.faces, faceIndex);
	const offset = triangles[1];
	assert.ok(offset > 0);
	const vertex = (corner: number) => new Vector3().fromArray(mesh.positions, mesh.indices[offset + corner] * 3);
	const picked = vertex(0).multiplyScalar(0.2).addScaledVector(vertex(1), 0.3).addScaledVector(vertex(2), 0.5);
	const reference = bodyPointReference(1, face, mesh, triangles, offset / 3, picked);
	assert.ok(reference);

	const project = readProject(JSON.stringify({
		...emptyProject(),
		features: [box, {
			kind: 'move', id: 2, bodies: [1], faces: [], object: 'bodies', createCopy: false,
			pivot: [0, 0, 0], rotation: [0, 0, 90], translation: [9, 5, -8],
		}],
		construction: [{ id: 3, name: 'Face point', mode: 'spacePoint', inputs: [reference], values: [0, 0, 0] }],
	}));
	const saved = project.construction[0].inputs[0];
	assert.ok(saved.kind === 'facePoint');
	const [base, move] = project.features;
	assert.ok(base.kind === 'primitive' && move.kind === 'move');
	const moved = firstBodyData([base, move]);
	const movedFaceIndex = moved.body.faceKeys.findIndex(key => sameFace(key, saved.face));
	const movedTriangles = faceTriangles(moved.mesh.faces, movedFaceIndex);
	const sample = resolveBodyPoint(saved, moved.mesh, movedTriangles, moved.body);
	assert.ok(sample);
	const expected = new Vector3(9 - picked.y, 5 + picked.x, picked.z - 8);
	assert.ok(new Vector3(...sample.point).distanceTo(expected) < 1e-6);
	assert.equal(resolveBodyPoint(saved, moved.mesh, movedTriangles.slice(0, 1), moved.body), undefined);
});

test('picked solid and sketch points follow upstream edits after a project round-trip', async () => {
	await ensureKernels();
	const box: PrimitiveFeature = {
		kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
		point: [0, 0, 0], shape: { type: 'box', length: 4, width: 2, height: 3 },
		operation: 'new', target: null,
	};
	const { body, mesh } = firstBodyData([box]);
	const faceIndex = body.faceKeys.findIndex(key => key?.role === 'end');
	assert.ok(faceIndex >= 0);
	const face = body.faceKeys[faceIndex]!;
	const snaps = bodySnapPoints(mesh, faceTriangles(mesh.faces, faceIndex), body.faceEdges![faceIndex], body.arcCenters,
		{ body: 1, face, edges: body.edges });
	const vertex = snaps.find(sample => sample.reference?.kind === 'edgePoint'
		&& (sample.reference.at === 'start' || sample.reference.at === 'end') && sample.point[0] > 1.9);
	assert.ok(vertex?.reference);

	const sketch = new SketchDocument();
	const sketchPointId = sketch.addPoint({ x: 6, y: 7 }).id;
	const state = sketchState(sketch);
	const sketchPointRef = sketchSnapPoints({ id: 2, plane: xyPlane, drawing: state.drawing })[0]?.reference;
	assert.equal(sketchPointRef?.kind, 'sketchPoint');

	const project = emptyProject();
	project.sketches.push({ id: 2, name: 'Sketch', snapshot: state.snapshot, support: null, links: [], constructionEdges: [] });
	project.construction.push({ id: 3, name: 'Vertex', mode: 'vertexPoint', inputs: [vertex.reference], values: [0] });
	project.features.push(box, {
		...box, id: 4, point: vertex.point, pointReference: { kind: 'construction', id: 3 }, pointOffset: 2,
	}, {
		kind: 'scale', id: 5, bodies: [1], point: [6, 7, 0], pointReference: sketchPointRef,
		scaleType: 'uniform', scaleFactor: 2, xScale: 1, yScale: 1, zScale: 1,
	}, {
		kind: 'move', id: 6, bodies: [4], faces: [], object: 'bodies', createCopy: false, moveType: 'point_to_point',
		pivot: [6, 7, 0], originPoint: [6, 7, 0], targetPoint: [9, 7, 0],
		originAnchor: { reference: sketchPointRef!, position: [6, 7, 0] },
		translation: [3, 0, 0], rotation: [0, 0, 0],
	});

	const opened = readProject(JSON.stringify(project));
	assert.deepEqual([...planDeletion(opened, { kind: 'construction', id: 3 }, new Map())!.features], [4, 6]);
	assert.deepEqual([...planDeletion(opened, { kind: 'sketch', id: 2 }, new Map())!.features], [5, 6]);
	const base = opened.features[0];
	assert.ok(base.kind === 'primitive' && base.shape.type === 'box');
	base.shape.length = 10;
	const edited = new SketchDocument();
	const snapshot = state.snapshot as SketchSnapshot;
	edited.restoreSnapshot({ ...snapshot, points: snapshot.points.map(point =>
		point.id === sketchPointId ? { ...point, x: 8, y: 9 } : point) });
	const states = new Map([[2, sketchState(edited)]]);
	async function plan() {
		const steps: ModelStep[] = [];
		const result = await prepareModelSteps({
			project: opened, targetFeatures: opened.features, steps, splitBodies: new Map(),
			applied: new Map(), reusableSteps: [],
		}, {
			parameters: () => new Map(), sketchStates: states, setSketchState: (id, value) => states.set(id, value),
			solveProjection: async () => { throw new Error('Unexpected projection solve'); },
			projectFace: async () => { throw new Error('Unexpected projection'); },
			bodyIds: async () => { throw new Error('Unexpected body query'); },
			pointSource: async (source, prefix) => {
				assert.equal(source.kind, 'edgePoint');
				assert.deepEqual(prefix.map(step => step.id), [1]);
				const { body, mesh } = firstBodyData(prefix);
				const face = body.faceKeys.findIndex(key => sameFace(key, source.face));
				return { sample: resolveBodyPoint(source, mesh, faceTriangles(mesh.faces, face), body) };
			},
			isCurrent: () => true, preparing: () => {},
		});
		return { steps, result };
	}

	const { steps, result } = await plan();
	assert.equal(result?.blocked.size, 0);
	const [, primitive, scale, move] = steps;
	assert.ok(primitive.kind === 'primitive');
	assert.deepEqual(primitive.point, [5, vertex.point[1], vertex.point[2]]);
	assert.equal(primitive.pointOffset, 2);
	assert.ok(scale.kind === 'scale');
	assert.deepEqual(scale.point, [8, 9, 0]);
	assert.ok(move.kind === 'move');
	assert.deepEqual(move.pivot, [8, 9, 0]);
	assert.deepEqual(move.translation, [1, -2, 0]);

	states.set(2, sketchState(new SketchDocument()));
	const missing = await plan();
	assert.match(missing.result!.blocked.get(5)!, /selected point is unavailable/i);
	assert.ok(missing.steps.every(step => step.id !== 5 && step.id !== 6));
});

test('Hole rebuilds from saved sketch points and expression-driven tip and thread depths', async () => {
	await ensureKernels();
	const project = emptyProject();
	const face = { feature: 1, role: 'end' };
	const sketch = new SketchDocument();
	const center = sketch.addPoint({ x: -5, y: 0 });
	const other = sketch.addPoint({ x: 5, y: 0 });
	const state = sketchState(sketch);
	project.sketches.push({ id: 2, name: 'Hole centers', support: null, plane: { axis: 'XY', offset: 12 },
		snapshot: state.snapshot, links: [], constructionEdges: [] });
	project.features.push({ kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 },
		point: [0, 0, 0], shape: { type: 'box', length: 24, width: 20, height: 12 }, operation: 'new', target: null }, {
		kind: 'hole', id: 3, face, target: 1, position: { kind: 'points', points: [center, other].map(point => ({
			kind: 'sketchPoint', id: 2, sample: JSON.stringify(['point', point.id]),
		})) },
		settings: { ...defaultHoleSettings, tapType: 'tapped', drillPoint: 'angle', fullThreadDepth: false },
		expressions: { 'hole-tip-angle': 'angle', 'hole-thread-depth': 'depth / 2' },
	});
	// Older projects used the sketch placement tag for a list of centers.
	const saved = readProject(JSON.stringify(project).replace('"kind":"points"', '"kind":"sketch"'));
	assert.deepEqual([...planDeletion(saved, { kind: 'sketch', id: 2 }, new Map())!.features], [3]);
	const states = new Map([[2, state]]);
	const edited = new SketchDocument();
	const snapshot = state.snapshot as SketchSnapshot;
	edited.restoreSnapshot({ ...snapshot, points: snapshot.points.map(point => point.id === center.id ? { ...point, x: -7 } : point) });
	states.set(2, sketchState(edited));
	async function plan() {
		const steps: ModelStep[] = [];
		const result = await prepareModelSteps({ project: saved, targetFeatures: saved.features,
			steps, splitBodies: new Map(), applied: new Map(), reusableSteps: [] }, {
			parameters: () => new Map([['angle', 135], ['depth', 8]]), sketchStates: states,
			setSketchState: (id, value) => states.set(id, value), isCurrent: () => true, preparing: () => {},
			solveProjection: async () => { throw new Error('Unexpected projection solve'); },
			projectFace: async () => { throw new Error('Unexpected face projection'); },
			pointSource: async () => { throw new Error('Unexpected body point query'); },
			bodyIds: async prefix => {
				const part = rebuild_part(JSON.stringify(prefix));
				try {
					assert.equal(part.failure(), undefined);
					return Array.from(part.body_ids(), Number);
				} finally { part.free(); }
			},
		});
		return { steps, result };
	}
	const { steps, result } = await plan();
	assert.equal(result?.blocked.size, 0);
	const [, hole] = steps;
	assert.ok(hole.kind === 'hole' && hole.position.kind === 'points');
	assert.equal(hole.tipAngle, 135);
	assert.equal(hole.threadDepth, 4);
	assert.equal(hole.diameter, 5);
	assert.deepEqual(hole.position.sites.map(site => site.point), [[-7, 0, 12], [5, 0, 12]]);
	assert.equal(firstBodyData(steps).body.faceKeys.filter(key => key?.role.startsWith('hole:') && key.role.endsWith(':tip')).length, 2);
	states.set(2, sketchState(new SketchDocument()));
	const missing = await plan();
	assert.match(missing.result!.blocked.get(3)!, /Hole point is unavailable/);
	assert.deepEqual(missing.steps.map(step => step.id), [1]);
});

test('Hole and construction snaps share round centers and keep associative Single placement', async () => {
	await ensureKernels();
	const box: PrimitiveFeature = {
		kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		shape: { type: 'box', length: 30, width: 20, height: 10 }, operation: 'new', target: null,
	};
	const source: PrimitiveFeature = { ...box, id: 2, point: [4, -3, 20],
		shape: { type: 'cone', diameter: 8, topDiameter: 3, height: 6 } };
	const { body, mesh } = firstBodyData([source], 2n);
	const faceIndex = body.faceAxes.findIndex(axis => axis && !axis.planar);
	assert.ok(faceIndex >= 0);
	const face = body.faceKeys[faceIndex]!;
	const triangles = faceTriangles(mesh.faces, faceIndex);
	const geometry = { ...body, axis: body.faceAxes[faceIndex], center: body.roundCenters?.[faceIndex] };
	const snaps = bodySnapPoints(mesh, triangles, body.faceEdges![faceIndex], body.arcCenters,
		{ ...geometry, body: body.id, face }, isHoleCenter);
	const axis = snaps.find(sample => sample.reference?.kind === 'faceAxisCenter');
	assert.ok(axis && axis.reference?.kind === 'faceAxisCenter');
	assert.ok(snaps.some(sample => sample.reference?.kind === 'edgePoint' && sample.reference.at === 'center'));
	assert.ok(snaps.every(sample => isHoleCenter(sample.reference)));
	assert.deepEqual(resolveBodyPoint(axis.reference, mesh, triangles, geometry)?.point, axis.point);
	assert.ok(Math.hypot(axis.point[0] - 4, axis.point[1] + 3) < 1e-7);
	assert.ok(axis.point[2] > 10);

	const sphere = firstBodyData([{ ...source, shape: { type: 'sphere', radius: 3 } }], 2n);
	const centerIndex = sphere.body.roundCenters?.findIndex(Boolean) ?? -1;
	assert.ok(centerIndex >= 0);
	assert.deepEqual(sphere.body.roundCenters![centerIndex], source.point);

	const project = emptyProject();
	project.features.push(box, source, { kind: 'hole', id: 3, target: 1, face: { feature: 1, role: 'end' },
		position: { kind: 'face', center: [0, 0], references: [], point: axis.reference },
		settings: { ...defaultHoleSettings, extent: 'through' } });
	const saved = readProject(JSON.stringify(project));
	assert.deepEqual([...planDeletion(saved, { kind: 'body', id: 2 }, new Map())!.features], [2, 3]);
	const feature = saved.features[2];
	assert.ok(feature.kind === 'hole');
	const step = holeStep(feature, point => {
		assert.deepEqual(point, axis.reference);
		return axis.point;
	});
	assert.ok(step?.position.kind === 'face');
	const target = firstBodyData([box, source, step]).body;
	const wall = target.faceAxes.find(axis => axis?.key.role === 'hole:center:wall');
	assert.ok(wall && Math.hypot(wall.origin[0] - 4, wall.origin[1] + 3) < 1e-7);
});

test('spline cusp crossing a line preserves both regions and extrudes zero-handle cubics', async () => {
	await ensureKernels();
	const doc = new SketchDocument();
	doc.withDeferredSolve(() => {
		const a = doc.addPoint({ x: 10, y: -1 });
		const b = doc.addPoint({ x: 10, y: 2 });
		const c = doc.addPoint({ x: 0, y: 0 });
		const d = doc.addPoint({ x: 0, y: 1 });
		doc.addLine(a.id, b.id);
		doc.addLine(c.id, d.id);
		const fitPts = [];
		for (let i = 0; i <= 9; i++) fitPts.push(doc.addPoint({ x: i, y: 0 }));
		fitPts.push(doc.addPoint({ x: 10.03, y: 0 }));
		for (let i = 0; i <= 10; i++) fitPts.push(doc.addPoint({ x: 9 - i * 0.9, y: 1 }));
		const spline = doc.addFitSpline(fitPts.map(pt => pt.id));
		for (let i = 0; i < spline.tangentLineIds.length; i++) {
			const line = doc.lines.get(spline.tangentLineIds[i]);
			const pt = fitPts[i];
			if (!line) continue;
			line.isAutomaticSplineHandle = false;
			const p1 = doc.points.get(line.p1Id);
			const p2 = doc.points.get(line.p2Id);
			if (p1) { p1.x = pt.x; p1.y = pt.y; }
			if (p2) { p2.x = pt.x; p2.y = pt.y; }
		}
	});
	const state = sketchState(doc);
	assert.equal(state.regions.length, 2);
	const [main, sliver] = state.regions;
	assert.ok(main.boundary?.includes('Line-1'), `expected main boundary to include Line-1, got ${main.boundary}`);
	assert.ok(sliver.boundary?.includes('Line-1'), `expected sliver boundary to include Line-1, got ${sliver.boundary}`);

	// Verify saved refs missing the newly-recovered Line-1 boundary still resolve via superset fallback.
	const staleRef: RegionRef = {
		signature: 'line,cubic',
		area: main.area,
		boundary: main.boundary!.split(',').filter(id => id !== 'Line-1').join(','),
		center: profileCentroid2D(main.profile),
		index: 0,
	};
	assert.equal(resolvedRegion(state, staleRef), main);

	const step = {
		kind: 'extrusion',
		id: 1,
		support: null,
		plane: xyPlane,
		profile: null,
		profiles: [main.profile, sliver.profile],
		faces: [],
		depth: 5,
		taperAngle: 0,
		operation: 'new',
		target: null,
		reverse: false,
		sides: [...main.sides, ...sliver.sides],
		circularSides: [],
	};
	const part = rebuild_part(JSON.stringify([step]));
	assert.equal(part.failure(), undefined, `extrude failed: ${part.failure()}`);
	const bodies = JSON.parse(part.bodies()) as Array<{ id: number }>;
	assert.equal(bodies.length, 1);
	const mesh = part.mesh(BigInt(bodies[0].id));
	assert.ok(mesh.indices().length > 0);
	mesh.free();
	part.free();
});
