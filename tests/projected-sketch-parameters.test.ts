import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import initModel, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import initSketcher, * as sketcherBindings from '../dist/sketcher/kernel/sketcher_wasm.js';
import { getGeometryKernel, setGeometryKernel } from '../vendor/svg-sketcher/src/kernel/index.ts';
import { createWasmGeometryKernel } from '../vendor/svg-sketcher/src/kernel/wasm.ts';
import { SketchDocument, isFixedReferenceId } from '../vendor/svg-sketcher/src/model/sketch.ts';
import { SketchLine, SketchPoint } from '../vendor/svg-sketcher/src/model/types.ts';
import type { SketchSnapshot } from '../vendor/svg-sketcher/src/model/history.ts';
import { getAllGeoCurves, type GeoCurve } from '../vendor/svg-sketcher/src/math/intersection.ts';
import { calculateOffsetGeometry, commitOffsetToSketch, toggleOrExtendChain, type OffsetChain } from '../vendor/svg-sketcher/src/math/offset.ts';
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
import {
	projectionGeometry,
	solveLinkedSketch,
} from '../integration/sketcher-projection.ts';
import { parameterGraph } from '../frontend/src/parameters.ts';
import { resolvedRegion, sketchAxis, type RegionRef } from '../frontend/src/project.ts';
import { sketchPoint, type FaceProjection } from '../frontend/src/modelProtocol.ts';
import type { Coordinates, Loop, ProjectedEdge, Region, Segment, SketchState } from '../frontend/src/sketchProtocol.ts';

const root = process.cwd();
const tau = Math.PI * 2;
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

const coords = ({ x, y }: { x: number; y: number }): Coordinates => [x, y];

function reverseSegment(segment: Segment): Segment {
	switch (segment.type) {
		case 'line':
			return { type: 'line', a: segment.b, b: segment.a };
		case 'arc':
			return { ...segment, start: segment.start + segment.sweep, sweep: -segment.sweep };
		case 'conic':
			return { ...segment, a: segment.b, b: segment.a };
		case 'cubic':
			return { type: 'cubic', p0: segment.p3, p1: segment.p2, p2: segment.p1, p3: segment.p0 };
	}
}

function readLoop(commands: Float64Array, points: readonly { x: number; y: number }[], outer: boolean, circles: readonly GeoCurve[]): Loop {
	let offset = 1;
	const nextPoint = () => ({ x: commands[offset++], y: commands[offset++] });
	let from = nextPoint();
	const segs: Segment[] = [];
	while (offset < commands.length) {
		const tag = commands[offset++];
		if (tag === 4) break;
		if (tag === 1) {
			const to = nextPoint();
			segs.push({ type: 'line', a: coords(from), b: coords(to) });
			from = to;
		} else if (tag === 3) {
			const rx = commands[offset++];
			offset += 2; // ry, rotation
			const large = commands[offset++] === 1;
			const clockwise = commands[offset++] === 1;
			const to = nextPoint();
			const dx = to.x - from.x;
			const dy = to.y - from.y;
			const chord = Math.hypot(dx, dy);
			const sign = clockwise === large ? 1 : -1;
			const height = Math.sqrt(Math.max(0, rx * rx - chord * chord / 4));
			const estimate = {
				x: (from.x + to.x) / 2 - sign * height * dy / chord,
				y: (from.y + to.y) / 2 + sign * height * dx / chord,
			};
			const source = circles.find(c =>
				(c.type === 'circle' || c.type === 'arc')
				&& Math.abs(c.radius - rx) <= 1e-6
				&& Math.hypot(c.center.x - estimate.x, c.center.y - estimate.y) < 1e-3);
			assert.ok(source && (source.type === 'circle' || source.type === 'arc'));
			const start = Math.atan2(from.y - source.center.y, from.x - source.center.x);
			const end = Math.atan2(to.y - source.center.y, to.x - source.center.x);
			const sweep = clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
			segs.push({ type: 'arc', center: coords(source.center), radius: source.radius, start, sweep });
			from = to;
		}
	}
	const signedArea = points.reduce((area, a, i) => {
		const b = points[(i + 1) % points.length];
		return area + a.x * b.y - a.y * b.x;
	}, 0);
	const oriented = (signedArea > 0) === outer ? segs : segs.reverse().map(reverseSegment);
	return { segs: oriented };
}

function buildSketchState(sketch: SketchDocument, projected: readonly GeoCurve[] = []): SketchState {
	const authored = getAllGeoCurves(sketch);
	const local = authored.filter(curve => !curve.isConstruction);
	const solid = projected.filter(curve => !curve.isConstruction);
	const curves = [...local, ...solid];
	const lines = curves.filter(curve => curve.type === 'segment');
	const circles = curves.filter(curve => curve.type === 'circle' || curve.type === 'arc');
	const regions: Region[] = [];
	for (const region of getGeometryKernel().findRegions(curves)) {
		const [outer, ...holes] = region.rings.map(({ commands, points }, i) => readLoop(commands, points, i === 0, circles));
		const types = (loop: Loop) => loop.segs.map(seg => seg.type).sort().join(',');
		const signature = [types(outer), ...holes.map(types).sort()].join('|');
		const sides = lines
			.filter(line => [outer, ...holes].some(loop => loop.segs.some(seg => {
				if (seg.type !== 'line') return false;
				const dx = line.p2.x - line.p1.x;
				const dy = line.p2.y - line.p1.y;
				const len = Math.hypot(dx, dy);
				if (!len) return false;
				const near = ([x, y]: Coordinates) => {
					const along = ((x - line.p1.x) * dx + (y - line.p1.y) * dy) / len;
					return along >= -1e-5 && along <= len + 1e-5
						&& Math.abs((x - line.p1.x) * dy - (y - line.p1.y) * dx) / len <= 1e-5;
				};
				return near(seg.a) && near(seg.b);
			})))
			.map(line => ({ id: line.id, a: coords(line.p1), b: coords(line.p2) }));
		regions.push({ profile: { outer, holes }, area: region.area, signature, sides });
	}
	const drawn = solid.length && local.length ? getGeometryKernel().findRegions(local).map(r => r.area) : [];
	const priority = (area: number) => Number(drawn.some(value => Math.abs(value - area) < 1e-5));
	regions.sort((a, b) => priority(b.area) - priority(a.area) || b.area - a.area);
	const snapshot = sketch.takeSnapshot();
	delete snapshot.parameters;
	const drawing = {
		paths: authored.flatMap(curve => curve.type === 'segment'
			? [{ id: curve.id, lineId: curve.id, construction: Boolean(curve.isConstruction), points: [coords(curve.p1), coords(curve.p2)] }]
			: []),
		points: [],
	};
	return { snapshot, drawing, regions, skippedRegions: 0, hasProjectionConstraints: projected.length > 0 };
}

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
	const state1 = buildSketchState(doc1);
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

function createProjectedFaceSketch(edges: readonly ProjectedEdge[], r: number, w: number): { snapshot: SketchSnapshot; rimRef: RegionRef } {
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
	const state = buildSketchState(doc, projected.curves);
	const rim = state.regions.find(region => region.signature === 'line,line,line,line|line,line,line,line');
	assert.ok(rim, 'Expected 1mm rim region in Sketch 2');
	return {
		snapshot: state.snapshot as SketchSnapshot,
		rimRef: { signature: rim.signature, area: rim.area, center: [r, -w / 2], index: state.regions.indexOf(rim) },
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

	const state2 = buildSketchState(doc2, projected.curves);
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
