import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4, Vector3 } from 'three';
import type { MeshTopology } from '../frontend/src/meshRegion';
import { sectionMesh, type MeshFrame, type SectionCurve, type SectionLoop } from '../frontend/src/meshSection';
import { prepareMesh } from '../frontend/src/meshShape';
import type { Point3 } from '../frontend/src/modelProtocol';
import type { Coordinates } from '../frontend/src/sketchProtocol';
import { boxTriangles, circleOutline, extrude, meshOf, plateWithHole, revolve, turned, type Triangle } from './meshFixtures';

function topology(triangles: readonly Triangle[]): MeshTopology {
	const data = meshOf(triangles);
	const { neighbors, info } = prepareMesh(data);
	return { data, neighbors, size: Math.max(...info.max.map((value, axis) => value - info.min[axis])) };
}

const level = (z: number): MeshFrame => ({ origin: [0, 0, z], x: [1, 0, 0], y: [0, 1, 0] });
const cut = (triangles: readonly Triangle[], frame: MeshFrame) => sectionMesh(topology(triangles), frame);

const kind = (curve: SectionCurve) => curve[0].type !== 'arc' ? curve[0].type : Math.abs(curve[0].sweep) > 6.283 ? 'circle' : 'arc';
const kinds = ({ curves }: SectionLoop) => curves.map(kind).sort().join(' ');
const arc = (curve: SectionCurve) => {
	assert.equal(curve[0].type, 'arc');
	return curve[0] as Extract<SectionCurve[number], { type: 'arc' }>;
};
const near = (actual: number, expected: number, tolerance = 1e-4) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);

function ends(curve: SectionCurve): [Coordinates, Coordinates] {
	const side = (segment: SectionCurve[number], last: boolean): Coordinates => {
		if (segment.type === 'line') return last ? segment.b : segment.a;
		if (segment.type === 'cubic') return last ? segment.p3 : segment.p0;
		const angle = segment.start + (last ? segment.sweep : 0);
		return [segment.center[0] + segment.radius * Math.cos(angle), segment.center[1] + segment.radius * Math.sin(angle)];
	};
	return [side(curve[0], false), side(curve.at(-1)!, true)];
}

/** Every curve of an outline starts where the one before it ends. */
function assertJoined({ closed, curves }: SectionLoop, tolerance = 1e-4): void {
	curves.forEach((curve, index) => {
		if (!closed && !index) return;
		const [a, b] = [ends(curves[(index + curves.length - 1) % curves.length])[1], ends(curve)[0]];
		assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) <= tolerance, `a gap of ${Math.hypot(a[0] - b[0], a[1] - b[1])}`);
	});
}

function roundedRectangle(width: number, height: number, radius: number, steps: number): [number, number][] {
	return [[1, 1], [-1, 1], [-1, -1], [1, -1]].flatMap(([x, y], corner) => Array.from({ length: steps + 1 }, (_, index): [number, number] => {
		const angle = Math.PI / 2 * (corner + index / steps);
		return [x * (width / 2 - radius) + radius * Math.cos(angle), y * (height / 2 - radius) + radius * Math.sin(angle)];
	}));
}

test('a plate with a hole is four lines and a circle, inside it and on its faces', () => {
	const plate = plateWithHole(20, 5, 3, 24);
	for (const z of [2.3, 0, 5]) {
		const loops = cut(plate, level(z));
		assert.deepEqual(loops.map(kinds).sort(), ['circle', 'line line line line'], `at ${z}`);
		const circle = arc(loops.find(({ curves }) => curves.length === 1)!.curves[0]);
		near(circle.radius, 3);
		near(Math.hypot(...circle.center), 0);
		loops.forEach(loop => assertJoined(loop));
	}
});

test('a wall whose triangles are out of step still gives the radius of the hole', () => {
	// The top ring is turned by half a side: cuts between are on chords, away from the circle.
	const sides = 16, ring = (z: number, turn: number): Point3[] => Array.from({ length: sides }, (_, index) => {
		const angle = 2 * Math.PI * (index + turn) / sides;
		return [4 * Math.cos(angle), 4 * Math.sin(angle), z];
	});
	const low = ring(0, 0), high = ring(6, 0.5);
	const wall = low.flatMap((point, index): Triangle[] => {
		const next = (index + 1) % sides;
		return [[point, low[next], high[index]], [low[next], high[next], high[index]]];
	});
	const [loop] = cut(wall, level(2));
	assert.equal(kinds(loop), 'circle');
	near(arc(loop.curves[0]).radius, 4);
});

test('a hexagon stays a hexagon', () => {
	const [loop] = cut(extrude(circleOutline(5, 6), 0, 4), level(1));
	assert.equal(kinds(loop), 'line line line line line line');
	assertJoined(loop, 1e-9);
});

test('a rounded rectangle is four lines and four arcs', () => {
	const loops = cut(extrude(roundedRectangle(40, 20, 4, 6), 0, 5), level(2));
	assert.equal(loops.length, 1);
	assert.equal(kinds(loops[0]), 'arc arc arc arc line line line line');
	for (const curve of loops[0].curves) if (kind(curve) === 'arc') {
		near(arc(curve).radius, 4);
		near(Math.abs(arc(curve).sweep), Math.PI / 2, 1e-3);
	}
	assertJoined(loops[0]);
});

test('the floor of a pocket shows the outline of the pocket', () => {
	const block = [
		...extrude([[-10, -10], [10, -10], [10, 10], [-10, 10]], 0, 10, []).filter(triangle => !triangle.every(([, , z]) => z === 10)),
		// The top with an opening, the walls of the pocket and its floor.
		...extrude([[-10, -10], [10, -10], [10, 10], [-10, 10]], 4, 10, [circleOutline(5, 32, [0, 0], true)])
			.filter(triangle => triangle.every(([, , z]) => z === 10) || triangle.every(([x, y]) => Math.abs(Math.hypot(x, y) - 5) < 1e-9)),
		...extrude(circleOutline(5, 32), 0, 4).filter(triangle => triangle.every(([, , z]) => z === 4)),
	];
	const loops = cut(block, level(4));
	assert.deepEqual(loops.map(kinds).sort(), ['circle', 'line line line line']);
});

test('a sphere, a cone and a leaning cylinder give their own curves, not chords', () => {
	const rows = 16;
	const ball = revolve(Array.from({ length: rows + 1 }, (_, row): [number, number] => {
		const angle = Math.PI * row / rows - Math.PI / 2;
		return [row === 0 || row === rows ? 0 : 10 * Math.cos(angle), 10 * Math.sin(angle)];
	}), 32);
	const [sphere] = cut(ball, level(3.3));
	assert.equal(kinds(sphere), 'circle');
	near(arc(sphere.curves[0]).radius, Math.sqrt(100 - 3.3 ** 2), 1e-3);

	const [cone] = cut(revolve([[0, 0], [10, 0], [4, 12], [0, 12]], 40), level(5));
	assert.equal(kinds(cone), 'circle');
	near(arc(cone.curves[0]).radius, 7.5, 1e-3);

	const lean = Math.PI / 6;
	const loops = cut(turned(revolve([[0, -30], [5, -30], [5, 30], [0, 30]], 48), new Matrix4().makeRotationX(lean)), level(0));
	assert.equal(loops.length, 1);
	assert.equal(kinds(loops[0]), 'cubic');
	for (const segment of loops[0].curves[0]) {
		assert.equal(segment.type, 'cubic');
		if (segment.type !== 'cubic') continue;
		for (let step = 0; step <= 8; step++) {
			const t = step / 8, s = 1 - t;
			const [x, y] = [0, 1].map(axis => s ** 3 * segment.p0[axis] + 3 * s * s * t * segment.p1[axis] + 3 * s * t * t * segment.p2[axis] + t ** 3 * segment.p3[axis]);
			near(Math.hypot(x / 5, y * Math.cos(lean) / 5), 1, 2e-3);
		}
	}
	assert.ok(loops[0].curves[0].length <= 12, `${loops[0].curves[0].length} pieces`);
});

test('a plane that only touches a point or misses the mesh gives nothing', () => {
	const cone = revolve([[0, 0], [5, 0], [0, 8]], 24);
	assert.deepEqual(cut(cone, level(8)), []);
	assert.deepEqual(cut(cone, level(20)), []);
});

test('an open mesh gives an open outline', () => {
	const open = extrude(roundedRectangle(40, 20, 4, 6), 0, 5).filter(triangle => !triangle.every(([x]) => x > 19.9));
	const [loop, ...rest] = cut(open, level(2));
	assert.equal(rest.length, 0);
	assert.equal(loop.closed, false);
	assert.equal(kinds(loop), 'arc arc arc arc line line line');
	assertJoined(loop);
});

test('the section is in millimeters and in the coordinates of the sketch', () => {
	// The mesh is in inches and lies on its side; the sketch looks at it from the front.
	const inch = 25.4;
	const box = turned(boxTriangles([0, 0, 0], [2, 1, 3]), new Matrix4().makeRotationZ(0.3));
	const axis = (x: number, y: number, z: number) => new Vector3(x, y, z).applyMatrix4(new Matrix4().makeRotationZ(0.3)).divideScalar(inch).toArray();
	const origin = new Vector3(1, 0.5, 1).applyMatrix4(new Matrix4().makeRotationZ(0.3)).toArray();
	const [loop] = cut(box, { origin, x: axis(1, 0, 0), y: axis(0, 0, 1) });
	const points = loop.curves.map(curve => ends(curve)[0]);
	near(Math.max(...points.map(([x]) => x)), inch, 1e-3);
	near(Math.min(...points.map(([, y]) => y)), -inch, 1e-3);
	near(Math.max(...points.map(([, y]) => y)), 2 * inch, 1e-3);
});
