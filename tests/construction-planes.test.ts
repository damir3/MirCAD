import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { OrthographicCamera, PerspectiveCamera, Raycaster, Vector2, Vector3, BufferAttribute, BufferGeometry, DoubleSide, Mesh, MeshBasicMaterial, TorusKnotGeometry } from 'three';
import init, { rebuild_part } from '../web/pkg/mircad_kernel.js';
import { constructionDraftPick, planeFromNormal, planeNormal, readConstruction, resolveConstruction, type ConstructionInput, type ConstructionMode, type ConstructionSources } from '../frontend/src/construction';
import { resolveSnap } from '../frontend/src/jointSnaps';
import { datumFrame, sketchPlaneFacingCamera } from '../frontend/src/modelInputs';
import type { ModelCameraState } from '../frontend/src/camera';
import { edgePathCurve, joinPath, sketchPathCurve, smoothChain, type PathCurve } from '../frontend/src/pathCurve';
import { pathDistanceAt, pathSnapAt } from '../frontend/src/pathTrack';
import { createSurfaceProbe } from '../frontend/src/surfaceProbe';
import type { BodySummary, ModelMesh, Point3, RoundSurface, SketchPlane } from '../frontend/src/modelProtocol';

const near = (actual: readonly number[], expected: readonly number[], tolerance = 1e-9) =>
	assert.ok(actual.length === expected.length && actual.every((value, i) => Math.abs(value - expected[i]) < tolerance), `${actual} ≉ ${expected}`);

const face = { feature: 1, role: 'side' };
const roundFace: ConstructionInput = { kind: 'faceAxis', face };
const at = (...point: Point3): ConstructionInput => ({ kind: 'position', point, normal: [0, 0, 1] });
const cylinder: RoundSurface = { origin: [10, 0, 5], direction: [0, 0, 1], radius: 4, slope: 0 };

function plane(mode: ConstructionMode, inputs: ConstructionInput[], values: number[], sources: Partial<ConstructionSources> = {}): SketchPlane | undefined {
	const result = resolveConstruction([], {
		datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined, ...sources,
	}).evaluate({ mode, inputs, values });
	return result?.geometry.kind === 'plane' ? result.geometry.plane : undefined;
}

const normalOf = (frame: SketchPlane) => planeNormal(frame).toArray();

test('a tangent plane touches a cylinder at the angle, offset outward', () => {
	const round = () => cylinder;
	const flat = plane('tangentPlane', [roundFace], [0, 0], { round })!;
	near(flat.origin, [14, 0, 5]);
	near(normalOf(flat), [1, 0, 0]);
	const turned = plane('tangentPlane', [roundFace], [90, 2], { round })!;
	near(turned.origin, [10, 6, 5]);
	near(normalOf(turned), [0, 1, 0]);
	// The angle counts from where the plane is parallel to the reference.
	const fromReference = plane('tangentPlane', [roundFace, { kind: 'datum', axis: 'XZ' }], [0, 0], { round })!;
	near(normalOf(fromReference), normalOf(datumFrame({ axis: 'XZ', offset: 0 })));
	assert.equal(plane('tangentPlane', [roundFace, { kind: 'datum', axis: 'XY' }], [0, 0], { round }), undefined, 'A plane square to the axis gives no angle');
	assert.equal(plane('tangentPlane', [roundFace], [0, 0], { round: () => ({ ...cylinder, tube: 1 }) }), undefined);
});

test('a tangent plane has Y up, whichever way the axis of the face points', () => {
	const tangent = (direction: Point3, angle: number, slope = 0) =>
		plane('tangentPlane', [roundFace, { kind: 'datum', axis: direction[1] ? 'XZ' : 'YZ' }], [angle, 0], { round: () => ({ ...cylinder, direction, slope }) })
		?? plane('tangentPlane', [roundFace], [angle, 0], { round: () => ({ ...cylinder, direction, slope }) })!;
	for (const direction of [[0, 0, 1], [0, 0, -1]] as Point3[]) {
		for (let angle = 0; angle < 360; angle += 45) {
			const frame = tangent(direction, angle);
			near(frame.y_dir, [0, 0, 1]);
			assert.ok(Math.abs(frame.x_dir[2]) < 1e-9);
			assert.ok(tangent(direction, angle, 0.3).y_dir[2] > 0.9, 'and up the side of a cone');
		}
	}
	for (const direction of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]] as Point3[]) {
		for (let angle = 0; angle < 360; angle += 15) {
			const frame = tangent(direction, angle);
			const flat = Math.abs(normalOf(frame)[2]) > 1 - 1e-9;
			if (flat) near(frame.y_dir, [0, 1, 0]);
			else assert.ok(frame.y_dir[2] > 0.2, `${direction} at ${angle}: ${frame.y_dir}`);
			const out = new Vector3(...frame.origin).sub(new Vector3(...cylinder.origin)).normalize();
			near(normalOf(frame), out.toArray());
		}
	}
});

test('a sketch on any construction plane has X level and Y up, from either side', () => {
	type Case = [label: string, mode: ConstructionMode, inputs: ConstructionInput[], values: number[], direction?: Point3];
	const edge = (a: Point3, b: Point3) => ({ kind: 'edge', a, b } as unknown as ConstructionInput);
	const facing = (origin: Point3, normal: Point3) => ({ kind: 'face', face: planeFromNormal(origin, normal) } as unknown as ConstructionInput);
	const ends = (input: unknown) => input as { a: Point3; b: Point3 };
	const sources = (direction: Point3): Partial<ConstructionSources> => ({
		face: key => key as unknown as SketchPlane, round: () => ({ ...cylinder, direction }),
		axis: input => [ends(input).a, ends(input).b], curve: input => line(ends(input).a, ends(input).b),
	});
	const ways: Point3[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1], [0.6, 0.8, 0], [0.8, 0, 0.6], [0, -0.6, -0.8]];
	const cases: Case[] = [
		['upright edges', 'planeThroughEdges', [edge([0, 0, 0], [0, 0, 9]), edge([9, 0, 0], [9, 0, 9])], []],
		['edges along Y', 'planeThroughEdges', [edge([0, 0, 0], [0, 9, 0]), edge([9, 0, 0], [9, 9, 0])], []],
		['points up first', 'planeThroughPoints', [at(0, 0, 0), at(0, 0, 9), at(9, 0, 9)], []],
		['points on a diagonal', 'planeThroughPoints', [at(0, 0, 0), at(9, 0, 9), at(9, 0, 0)], []],
	];
	for (const axis of ['XY', 'XZ', 'YZ'] as const) {
		const datum: ConstructionInput = { kind: 'datum', axis };
		cases.push([axis, 'offsetPlane', [datum], [5]]);
		for (const across of [0, 1]) cases.push([`${axis} ${across}`, 'perpendicularPlane', [datum], [across, 0]]);
	}
	for (const axis of ['X', 'Y', 'Z'] as const) {
		for (const angle of [0, 30, 90, 135, 180, 270]) cases.push([`${axis} at ${angle}`, 'angledPlane', [{ kind: 'global', axis }], [angle, 2]]);
	}
	for (const way of ways) {
		const far = way.map(value => value * 8) as Point3;
		cases.push([`face ${way}`, 'offsetPlane', [facing([1, 2, 3], way)], [5]]);
		cases.push([`faces ${way}`, 'midplane', [facing([0, 0, 0], way), facing(far, way)], []]);
		cases.push([`along ${way}`, 'planeAlongPath', [edge([0, 0, 0], far)], [0, 0.5, 0, 0]]);
		for (const angle of [0, 45, 200]) cases.push([`round ${way} at ${angle}`, 'tangentPlane', [roundFace], [angle, 0], way]);
		for (const across of [0, 1]) cases.push([`round ${way} ${across}`, 'perpendicularPlane', [roundFace], [across, 0], way]);
	}
	for (const [label, mode, inputs, values, direction] of cases) {
		const name = `${mode} ${label}`;
		const built = plane(mode, inputs, values, sources(direction ?? [0, 0, 1]));
		assert.ok(built, name);
		const normal = planeNormal(built);
		const level = Math.hypot(normal.x, normal.y);
		for (const side of [1, -1]) {
			const position = new Vector3(...built.origin).addScaledVector(normal, side * 50).toArray();
			const camera = { projection: 'perspective', position, target: built.origin } as unknown as ModelCameraState;
			const placed = sketchPlaneFacingCamera(built, camera) as SketchPlane;
			near(placed.origin, built.origin);
			near(normalOf(placed), normal.clone().multiplyScalar(side).toArray());
			assert.ok(Math.abs(placed.x_dir[2]) < 1e-9, `${name}: X ${placed.x_dir}`);
			if (level < 1e-9) near(placed.x_dir, [1, 0, 0]);
			else assert.ok(Math.abs(placed.y_dir[2] - level) < 1e-9, `${name}: Y ${placed.y_dir}`);
		}
	}
});

test('a tangent plane gives the angle it draws from its reference', () => {
	const { geometry, handle } = resolveConstruction([], {
		datum: axis => datumFrame({ axis, offset: 0 }), sketch: () => undefined, face: () => undefined, axis: () => undefined, center: () => undefined, round: () => cylinder,
	}).evaluate({ mode: 'tangentPlane', inputs: [roundFace, { kind: 'datum', axis: 'YZ' }], values: [90, 0] })!;
	assert.equal(handle?.angle, 90);
	assert.ok(geometry.kind === 'plane');
	const from = new Vector3(...handle.from);
	const radial = new Vector3(...geometry.plane.origin).sub(new Vector3(...handle.origin)).normalize();
	assert.ok(Math.abs(from.dot(radial)) < 1e-9);
	near(from.cross(radial).toArray(), handle.direction);
});

test('a tangent plane holds a line of a cone and passes through its apex', () => {
	const slope = -0.5;
	const frame = plane('tangentPlane', [roundFace], [30, 0], { round: () => ({ ...cylinder, slope }) })!;
	const normal = planeNormal(frame);
	const apex = new Vector3(10, 0, 5 + 4 / 0.5);
	assert.ok(Math.abs(apex.sub(new Vector3(...frame.origin)).dot(normal)) < 1e-9);
	assert.ok(normal.z > 0, 'It leans the way the cone narrows');
	assert.ok(Math.abs(normal.dot(new Vector3(0, 0, 1)) - 0.5 / Math.hypot(1, 0.5)) < 1e-9);
});

test('a perpendicular plane stands on a plane at the picked place, a point or another plane', () => {
	const base: ConstructionInput = { kind: 'datum', axis: 'XY' };
	const u = plane('perpendicularPlane', [base, at(3, 4, 9)], [0, 0])!;
	near(u.origin, [3, 4, 0]);
	near(u.x_dir, [1, 0, 0]);
	near(u.y_dir, [0, 0, 1]);
	const v = plane('perpendicularPlane', [base, at(3, 4, 0)], [1, 2])!;
	near(v.x_dir, [0, 1, 0]);
	near(new Vector3(...v.origin).sub(new Vector3(3, 4, 0)).toArray(), new Vector3(...normalOf(v)).multiplyScalar(2).toArray());
	// On the line where a tilted plane x + z = 6 crosses the base.
	const tilted: SketchPlane = { origin: [6, 0, 0], x_dir: [0, 1, 0], y_dir: [-Math.SQRT1_2, 0, Math.SQRT1_2] };
	const crossing = plane('perpendicularPlane', [base, { kind: 'face', face }], [0, 0], { face: () => ({ ...tilted, origin: [2, 7, 4] }) })!;
	assert.ok(Math.abs(crossing.origin[0] - 6) < 1e-9 && Math.abs(crossing.origin[2]) < 1e-9);
	near(normalOf(crossing).map(Math.abs), [1, 0, 0]);
	assert.equal(plane('perpendicularPlane', [base, { kind: 'datum', axis: 'XY' }], [0, 0]), undefined);
});

test('a perpendicular plane stands on a round face along or across its axis', () => {
	const round = () => cylinder;
	const along = plane('perpendicularPlane', [roundFace, at(10, 9, 7)], [0, 0], { round })!;
	near(along.origin, [10, 4, 7]);
	near(along.x_dir, [0, 0, 1]);
	near(along.y_dir, [0, 1, 0]);
	const across = plane('perpendicularPlane', [roundFace, at(10, 9, 7)], [1, 0], { round })!;
	near(across.origin, [10, 4, 7]);
	near(normalOf(across).map(Math.abs), [0, 0, 1]);
	const torus = plane('perpendicularPlane', [roundFace, at(20, 0, 12)], [0, 0], { round: () => ({ ...cylinder, radius: 10, tube: 3 }) })!;
	near(torus.origin, [20, 0, 8]);
	near(torus.y_dir, [0, 0, 1]);
	assert.equal(plane('perpendicularPlane', [roundFace, at(10, 0, 7)], [0, 0], { round }), undefined, 'A point on the axis gives no direction');
});

const line = (a: Point3, b: Point3): PathCurve => [{ type: 'line', a, b }];
const edge = (index: number): ConstructionInput => ({ kind: 'edge', body: 1, edge: { feature: 1, signature: '0123456789abcdef', index } });

test('a plane along a path takes a proportion, a distance or a point, and goes on past the ends', () => {
	const curves = [line([0, 0, 0], [10, 0, 0]), line([10, 30, 0], [10, 0, 0])];
	const curve: ConstructionSources['curve'] = input => 'index' in (input as any).edge ? curves[(input as any).edge.index] : undefined;
	const path = [edge(0), edge(1)];
	const half = plane('planeAlongPath', path, [0, 0.5, 0, 0], { curve })!;
	near(half.origin, [10, 10, 0]);
	near(normalOf(half), [0, 1, 0]);
	near(plane('planeAlongPath', path, [1, 0, 45, 0], { curve })!.origin, [10, 35, 0]);
	near(plane('planeAlongPath', path, [1, 0, -5, 0], { curve })!.origin, [-5, 0, 0]);
	near(plane('planeAlongPath', [...path, at(12, 20, 3)], [2, 0, 0, 1], { curve })!.origin, [10, 21, 0]);
	near(plane('planeAlongPath', [...path, at(12, 50, 3)], [2, 0, 0, 0], { curve })!.origin, [10, 50, 0]);
	assert.equal(plane('planeAlongPath', path, [2, 0, 0, 0], { curve }), undefined, 'To Object needs its point');
	curves[1] = line([11, 0, 0], [20, 0, 0]);
	assert.equal(plane('planeAlongPath', path, [0, 0.5, 0, 0], { curve }), undefined, 'The curves must meet');
	near(plane('planeAlongPath', [{ kind: 'global', axis: 'Y' }], [1, 0, 7, 0])!.origin, [0, 7, 0]);
	assert.equal(plane('planeAlongPath', [{ kind: 'global', axis: 'Y' }], [0, 0.5, 0, 0]), undefined, 'An axis has no length');
});

test('paths follow arcs, splines and conics', () => {
	const xy = datumFrame({ axis: 'XY', offset: 0 });
	const arc = joinPath([sketchPathCurve(xy, [{ type: 'arc', center: [0, 0], radius: 5, start: 0, sweep: -Math.PI }])])!;
	assert.ok(Math.abs(arc.length - 5 * Math.PI) < 1e-12);
	near(arc.at(arc.length / 2).point.toArray(), [0, -5, 0]);
	near(arc.at(arc.length / 2).tangent.toArray(), [-1, 0, 0]);
	assert.ok(Math.abs(arc.closest(new Vector3(0, -9, 0)) - arc.length / 2) < 1e-9);
	// A quarter circle as a rational curve, which its own parameter does not measure.
	const conic = joinPath([sketchPathCurve(xy, [{ type: 'conic', a: [5, 0], apex: [5, 5], b: [0, 5], w: Math.SQRT1_2 }])])!;
	assert.ok(Math.abs(conic.length - 2.5 * Math.PI) < 1e-9);
	const third = conic.at(conic.length / 3);
	near(third.point.toArray(), [5 * Math.cos(Math.PI / 6), 2.5, 0], 1e-8);
	near(third.tangent.toArray(), [-0.5, Math.cos(Math.PI / 6), 0], 1e-8);
	// A straight cubic with uneven speed.
	const cubic = joinPath([sketchPathCurve(xy, [{ type: 'cubic', p0: [0, 0], p1: [0, 0], p2: [1, 0], p3: [9, 0] }])])!;
	near(cubic.at(3).point.toArray(), [3, 0, 0], 1e-7);
	near(cubic.at(0).tangent.toArray(), [1, 0, 0]);
	// Points on a circle keep its tangents and length.
	const points = Array.from({ length: 13 }, (_, i): Point3 => [5 * Math.cos(i * Math.PI / 12), 5 * Math.sin(i * Math.PI / 12), 0]);
	const traced = joinPath([[{ type: 'points', points }]])!;
	assert.ok(Math.abs(traced.length - 5 * Math.PI) < 1e-9);
	near(traced.at(0).tangent.toArray(), [0, 1, 0]);
	near(traced.at(traced.length * 0.3).tangent.toArray(), [-Math.sin(0.3 * Math.PI), Math.cos(0.3 * Math.PI), 0], 1e-4);
});

test('a path joins curves picked in any order, closes loops and refuses branches', () => {
	const square: Point3[] = [[0, 0, 0], [4, 0, 0], [4, 4, 0], [0, 4, 0]];
	const sides = square.map((point, i) => line(point, square[(i + 1) % 4]));
	const open = joinPath([sides[1], sides[2], sides[0]])!;
	near(open.at(0).point.toArray(), [0, 0, 0]);
	assert.ok(!open.closed && Math.abs(open.length - 12) < 1e-12);
	const loop = joinPath([sides[0], sides[2], sides[1], sides[3]])!;
	assert.ok(loop.closed);
	near(loop.at(18).point.toArray(), [2, 0, 0]);
	assert.equal(joinPath([sides[0], line([4, 0, 0], [8, 0, 0]), sides[1]]), undefined);
});

test('a path offers snaps at the ends and middles of its curves, and the quarters of a circle', () => {
	const open = joinPath([line([0, 0, 0], [10, 0, 0]), line([10, 0, 0], [10, 30, 0])])!;
	assert.deepEqual(open.snaps().map(snap => snap.distance), [0, 5, 10, 25, 40]);
	near(open.snaps()[3].point, [10, 15, 0]);
	const rim = joinPath([[{ type: 'arc', center: [0, 0, 0], start: [2, 0, 0], normal: [0, 0, 1], sweep: 2 * Math.PI }]])!;
	assert.equal(rim.snaps().length, 4);
	near(rim.snaps()[1].point, [0, 2, 0]);
	const square: Point3[] = [[0, 0, 0], [4, 0, 0], [4, 4, 0], [0, 4, 0]];
	assert.equal(joinPath(square.map((point, i) => line(point, square[(i + 1) % 4])))!.snaps().length, 8, 'A closed path has its start once');
});

test('dragging follows a path on screen, past its ends, round a loop and where it crosses itself', () => {
	const flat = ([x, y]: Point3) => new Vector2(x * 10, y * 10);
	const open = joinPath([line([0, 0, 0], [10, 0, 0]), line([10, 0, 0], [10, 30, 0])])!;
	const drag = (path: typeof open, x: number, y: number, last: number) => pathDistanceAt(path, new Vector2(x, y), last, flat)!;
	near([drag(open, 60, 3, 5), drag(open, 101, 200, 25), drag(open, -40, 2, 0), drag(open, 100, 350, 40)], [6, 30, -4, 45], 1e-6);
	const rim = joinPath([[{ type: 'arc', center: [0, 0, 0], start: [2, 0, 0], normal: [0, 0, 1], sweep: 2 * Math.PI }]])!;
	near([drag(rim, 30, 0, rim.length * 0.97), drag(rim, 0, -30, 0.1)], [rim.length, -rim.length / 4], 1e-2);
	// Two passes over the same place on screen, one behind the other.
	const crossed = joinPath([line([0, 0, 0], [10, 0, 0]), line([10, 0, 0], [10, 0, 5]), line([10, 0, 5], [0, 0, 5])])!;
	near([drag(crossed, 40, 0, 5), drag(crossed, 40, 0, 20)], [4, 21], 1e-6);
	assert.equal(pathSnapAt(open, new Vector2(52, 3), 10, flat)?.distance, 5);
	assert.equal(pathSnapAt(open, new Vector2(70, 3), 10, flat), undefined);
});

test('the surface probe finds the depths a ray through the whole mesh does', () => {
	const knot = new TorusKnotGeometry(10, 3, 120, 16);
	const positions = new Float32Array(knot.attributes.position.array), indices = new Uint32Array(knot.index!.array);
	const mesh = new Mesh(new BufferGeometry().setAttribute('position', new BufferAttribute(positions, 3)).setIndex(new BufferAttribute(indices, 1)),
		new MeshBasicMaterial({ side: DoubleSide }));
	const cameras = [new PerspectiveCamera(45, 1.5, 0.1, 1000), new OrthographicCamera(-30, 30, 20, -20, 0.1, 1000)];
	// Inside the knot part of it is behind the camera.
	for (const [camera, eye] of [[cameras[0], [20, 25, 40]], [cameras[1], [20, 25, 40]], [cameras[0], [9, 2, 4]]] as const) {
		camera.position.set(...(eye as [number, number, number]));
		camera.lookAt(0, 0, 0);
		camera.updateMatrixWorld();
		let hits = 0;
		for (let x = 20; x < 600; x += 45) for (let y = 20; y < 400; y += 45) {
			const probe = createSurfaceProbe([{ positions, indices }], camera, { x, y, radius: 10, width: 600, height: 400 }, () => false);
			for (const [dx, dy] of [[0, 0], [7, -7], [-10, 0]]) {
				const raycaster = new Raycaster();
				raycaster.setFromCamera(new Vector2((x + dx) / 300 - 1, 1 - (y + dy) / 200), camera);
				const hit = raycaster.intersectObject(mesh)[0]?.point.applyMatrix4(camera.matrixWorldInverse).z;
				const depth = probe(x + dx, y + dy);
				if (hit !== undefined && -hit >= camera.near) {
					hits++;
					assert.ok(depth !== undefined && Math.abs(depth + hit) < 1e-6, `${depth} at ${x + dx},${y + dy}, not ${-hit}`);
				} else assert.equal(depth, undefined);
			}
		}
		assert.ok(hits > 50);
	}
});

test('a smooth chain runs through tangent curves and stops at corners', () => {
	const curves = new Map<string, PathCurve>([
		['a', line([-5, 0, 0], [0, 0, 0])],
		['b', [{ type: 'arc', center: [0, 5, 0], start: [0, 0, 0], normal: [0, 0, 1], sweep: Math.PI / 2 }]],
		['c', line([5, 10, 0], [5, 5, 0])],
		['corner', line([5, 10, 0], [9, 10, 0])],
	]);
	assert.deepEqual(smoothChain(curves, 'b').sort(), ['a', 'b', 'c']);
	assert.deepEqual(smoothChain(curves, 'corner'), ['corner']);
});

test('the new planes read back from a project, and bad references are refused', () => {
	const read = (items: unknown[]) => readConstruction(items, id => Number(id));
	const items = [
		{ id: 2, name: 'Tangent', mode: 'tangentPlane', inputs: [roundFace, { kind: 'datum', axis: 'XZ' }], values: [30, 1] },
		{ id: 3, name: 'Perpendicular', mode: 'perpendicularPlane', values: [1, 0],
			inputs: [{ kind: 'construction', id: 2 }, { kind: 'position', point: [1, 2, 0], normal: [0, 0, 1], plane: { kind: 'construction', id: 2 } }] },
		{ id: 4, name: 'Axis', mode: 'surfaceAxis', inputs: [roundFace], values: [] },
		{ id: 5, name: 'Point', mode: 'spacePoint', inputs: [at(0, 0, 3)], values: [0, 0, 0] },
		{ id: 6, name: 'Along axis', mode: 'planeAlongPath', inputs: [{ kind: 'construction', id: 4 }, { kind: 'construction', id: 5 }], values: [2, 0, 0, 0] },
		{ id: 7, name: 'Along edges', mode: 'planeAlongPath', inputs: [edge(0), { kind: 'sketchLine', id: 9, line: 'curve' }], values: [0, 0.5, 0, 0] },
		{ id: 8, name: 'On a round face', mode: 'perpendicularPlane', inputs: [roundFace, at(1, 0, 0)], values: [0, 0] },
	];
	assert.deepEqual(read(items), items);
	const [, , axis, point] = items;
	assert.throws(() => read([axis, point, { ...items[4], inputs: [{ kind: 'construction', id: 5 }], values: [1, 0, 0, 0] }]), /reference/);
	assert.throws(() => read([{ ...items[0], inputs: [{ kind: 'datum', axis: 'XY' }] }]), /face/);
	assert.throws(() => read([{ ...items[5], values: [3, 0, 0, 0] }]), /definition/);
	assert.equal(constructionDraftPick({ mode: 'planeAlongPath', inputs: [edge(0)], values: [0, 0, 0, 0] }), 'path');
	assert.equal(constructionDraftPick({ mode: 'planeAlongPath', inputs: [edge(0)], values: [2, 0, 0, 0] }), 'scenePoint');
});

type Body = BodySummary & { mesh: ModelMesh };

async function build(step: object): Promise<Body> {
	await init({ module_or_path: readFileSync('web/pkg/mircad_kernel_bg.wasm') });
	const part = rebuild_part(JSON.stringify([step]));
	try {
		assert.equal(part.failure(), undefined);
		const [body] = JSON.parse(part.bodies(undefined)) as BodySummary[];
		const result = part.mesh(BigInt(body.id));
		try {
			return { ...body, mesh: {
				positions: result.positions(), normals: result.normals(), indices: result.indices(),
				faces: result.triangle_faces(), edgeOffsets: result.edge_offsets(), edgePoints: result.edge_points(),
			} };
		} finally { result.free(); }
	} finally { part.free(); }
}

const primitive = (shape: object) => ({ kind: 'primitive', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0], operation: 'new', target: null, shape });
const circle = { outer: { segs: [{ type: 'arc', center: [20, 0], radius: 3, start: 0, sweep: 2 * Math.PI }] }, holes: [] };

test('the kernel measures round faces and circular edges exactly', async () => {
	const rounds = (body: Body) => body.roundSurfaces!.filter(round => round !== null);
	const [side] = rounds(await build(primitive({ type: 'cylinder', diameter: 7, height: 20 })));
	assert.equal(side.radius, 3.5);
	assert.equal(side.slope, 0);
	const cone = await build(primitive({ type: 'cone', diameter: 12, topDiameter: 4, height: 10 }));
	const [wall] = rounds(cone);
	assert.ok(Math.abs(wall.radius - 4) < 1e-9 && Math.abs(Math.abs(wall.slope) - 0.4) < 1e-9);
	// The radius grows towards the wide end.
	const wide = cone.arcCenters!.map((center, i) => ({ center, size: Math.max(...edgePoints(cone, i).map(point => Math.hypot(point[0], point[1]))) }))
		.filter(entry => entry.center).sort((a, b) => b.size - a.size)[0].center!;
	assert.ok((wide[2] - wall.origin[2]) * wall.direction[2] * wall.slope > 0);
	const [torus] = rounds(await build(primitive({ type: 'torus', majorRadius: 10, minorRadius: 2 })));
	assert.deepEqual([torus.radius, torus.tube], [10, 2]);
	const extruded = await build({ kind: 'extrusion', id: 1, support: null, plane: { axis: 'XY', offset: 0 }, faces: [], profiles: [circle], depth: 10, reverse: false, direction: 'one', operation: 'new', target: null });
	const pin = rounds(extruded)[0];
	assert.ok(Math.abs(pin.radius - 3) < 1e-9, `${pin.radius}`);
	near([pin.origin[0], pin.origin[1]], [20, 0], 1e-9);

	const rim = extruded.arcCenters!.findIndex((center, i) => center && extruded.arcNormals![i]);
	assert.ok(rim >= 0);
	const path = joinPath([edgePathCurve(extruded.mesh, rim, extruded)!])!;
	assert.ok(path.closed && Math.abs(path.length - 6 * Math.PI) < 1e-5, `${path.length}`);
	const quarter = path.at(path.length / 4);
	assert.ok(Math.abs(quarter.tangent.dot(quarter.point.clone().sub(new Vector3(...extruded.arcCenters![rim]!)))) < 1e-9);
});

function edgePoints(body: Body, edge: number): Point3[] {
	const { edgeOffsets, edgePoints: points } = body.mesh;
	return Array.from({ length: edgeOffsets[edge + 1] - edgeOffsets[edge] }, (_, i) => Array.from(points.subarray((edgeOffsets[edge] + i) * 3, (edgeOffsets[edge] + i) * 3 + 3)) as Point3);
}

test('joints see tangent, perpendicular and path planes of a built part', async () => {
	const body = await build(primitive({ type: 'cylinder', diameter: 8, height: 20 }));
	const index = body.faceAxes.findIndex(axis => axis && !axis.planar);
	const key = body.faceKeys[index] ?? body.faceAxes[index]!.key;
	const top = body.faceAxes.find(axis => axis?.planar && axis.direction[2] > 0.9)!.key;
	const rim = body.arcNormals!.findIndex(Boolean);
	const construction = readConstruction([
		{ id: 2, name: 'Tangent', mode: 'tangentPlane', inputs: [{ kind: 'faceAxis', face: key }], values: [90, 1] },
		{ id: 3, name: 'Perpendicular', mode: 'perpendicularPlane', values: [0, 0],
			inputs: [{ kind: 'face', face: top }, { kind: 'position', point: [1, 0, 0], normal: [0, 0, 1], plane: { kind: 'face', face: top } }] },
		{ id: 4, name: 'Along rim', mode: 'planeAlongPath', inputs: [{ kind: 'edge', body: 1, edge: body.edges[rim] }], values: [0, 0.25, 0, 0] },
	], id => Number(id));
	const frame = (id: number) => resolveSnap({ bodies: [body], construction }, { kind: 'construction', id });
	assert.ok(Math.abs(Math.hypot(frame(2)!.origin[0], frame(2)!.origin[1]) - 5) < 1e-9);
	const axis = body.faceAxes.find(entry => entry?.key.role === top.role)!;
	assert.ok(Math.abs(Math.abs(frame(3)!.z[2])) < 1e-9);
	assert.ok(Math.abs(new Vector3(...frame(3)!.origin).distanceTo(new Vector3(...axis.origin)) - 1) < 1e-9);
	assert.ok(Math.abs(Math.hypot(frame(4)!.origin[0], frame(4)!.origin[1]) - 4) < 1e-5);
	assert.ok(Math.abs(frame(4)!.z[2]) < 1e-9);
});
