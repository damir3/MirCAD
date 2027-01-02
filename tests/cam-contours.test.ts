import assert from 'node:assert/strict';
import test from 'node:test';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { defaultSetup, type CamSetup } from '../frontend/src/cam/camData';
import { PartContours, type CamWall } from '../frontend/src/cam/partContours';
import { joinChains, outerBorders, pathOf, reversedPath, signedArea, type PlanarPath, type PlanarSegment, type Point2 } from '../frontend/src/cam/planarPath';
import { setupGeometry } from '../frontend/src/cam/setupGeometry';
import { planarFace } from '../frontend/src/jointSnaps';
import type { PartBuild } from '../frontend/src/partBuildService';
import { setup as bench } from './automationBench';

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≉ ${expected}`);

/** The area inside of a path, its arcs counted exactly; positive when it goes counterclockwise. */
function area({ vertices }: PlanarPath): number {
	return vertices.reduce((sum, [x, y, bulge], index) => {
		const [nx, ny] = vertices[(index + 1) % vertices.length];
		const sweep = 4 * Math.atan(bulge), chord = Math.hypot(nx - x, ny - y);
		const radius = bulge ? chord * (1 + bulge * bulge) / (4 * Math.abs(bulge)) : 0;
		return sum + (x * ny - nx * y) / 2 + Math.sign(bulge) * radius * radius * (Math.abs(sweep) - Math.sin(Math.abs(sweep))) / 2;
	}, 0);
}

async function part(operations: object[]): Promise<PartBuild> {
	const context = bench();
	await context.edit(operations as PartOperation[]);
	const { documents } = context;
	return context.partBuild({ id: documents.activePartId, name: 'Part', project: documents.project, marker: undefined } as never);
}

/** With the program zero in the origin of the part. */
function contours(build: PartBuild, change: (setup: CamSetup) => void = () => {}) {
	const setup = defaultSetup(1, 'Setup 1', 1);
	change(setup);
	return new PartContours(build, { ...setupGeometry(setup, build), origin: [0, 0, 0] });
}

const extrusion = (sketch: string, at: number[], depth: number, more: object = {}) =>
	({ op: 'add_feature', kind: 'extrusion', profile: { sketch, at }, depth, operation: 'new', ...more });

/** A 60 × 40 × 10 plate with round corners, a stepped hole through it, a blind one and a pocket of 3 mm with a round island. */
let plate: Promise<PartBuild> | undefined;
const thePlate = () => plate ??= part([
	{ op: 'add_sketch', as: 'base', geometry: [{ rect: { center: [0, 0], width: 60, height: 40 } }] },
	{ ...extrusion('$base', [0, 0], 10), as: 'plate' },
	{ op: 'add_feature', kind: 'fillet', radius: 5, edges: { body: '$plate', parallelTo: 'Z' } },
	{ op: 'add_feature', kind: 'hole', face: { body: '$plate', normal: 'Z' }, at: [-20, 10, 10], diameter: 6 },
	{ op: 'add_feature', kind: 'hole', face: { body: '$plate', normal: 'Z' }, at: [-20, -10, 10], diameter: 5, depth: 4 },
	{ op: 'add_sketch', as: 'pocket', plane: { axis: 'XY', offset: 10 }, geometry: [{ rect: { from: [0, -15], to: [25, 15] } }, { circle: { center: [12, 0], diameter: 8 } }] },
	extrusion('$pocket', [2, 0, 10], 3, { operation: 'cut' }),
]);

const faceAt = (build: PartBuild, height: number, up = 1) => {
	for (const body of build.bodies) for (let face = 0; face < body.faceKeys.length; face++) {
		const plane = planarFace(build, body.id, face), key = body.faceKeys[face];
		if (key && plane && plane.axis.direction[2] * up > 0.99 && Math.abs(plane.center[2] - height) < 1e-3) return { body: body.id, face: key };
	}
	assert.fail(`There is no face at ${height}.`);
};
const sizes = (walls: readonly CamWall[]) => walls.map(wall => Math.round(area(wall) * 1e3) / 1e3).sort((a, b) => a - b);

test('the outline of a part has exact lines and arcs', async () => {
	const [outline, ...others] = contours(await thePlate()).outline();
	assert.equal(others.length, 0);
	assert.equal(outline.vertices.length, 8);
	// Clockwise: the tool to the left is outside.
	near(area(outline), -(2400 - (4 - Math.PI) * 25), 1e-3);
	near(outline.level, 10);
	near(outline.floor, 0);
	assert.equal(outline.vertices.filter(([, , bulge]) => bulge).length, 4);
	for (const [, , bulge] of outline.vertices) if (bulge) near(bulge, -Math.tan(Math.PI / 8), 1e-5);
});

test('the borders of a face leave the tool where the walls are open', async () => {
	const build = await thePlate(), part = contours(build);
	const pocket = part.faceWalls(faceAt(build, 7))!;
	// Inside of the pocket, and outside of its island.
	assert.deepEqual(sizes(pocket), [Math.round(-Math.PI * 16e3) / 1e3, 750]);
	for (const wall of pocket) {
		assert.ok(wall.closed);
		near(wall.level, 7);
		near(wall.floor, 7);
	}
	const top = part.faceWalls(faceAt(build, 10))!;
	const outer = 2400 - (4 - Math.PI) * 25;
	assert.equal(top.length, 4 + (build.bodies[0].faceKeys.length ? 0 : 1));
	near(sizes(top)[0], -outer);
	near(sizes(top).at(-1)!, 750);
	// The walls go down as far as each of them does.
	assert.deepEqual(top.map(({ floor }) => Math.round(floor * 1e3) / 1e3).sort((a, b) => a - b), [0, 0, 6, 7]);
});

test('holes are found with their depth, whichever way they end', async () => {
	const holes = contours(await thePlate()).holes().sort((a, b) => a.y - b.y);
	assert.equal(holes.length, 2);
	assert.deepEqual(holes.map(({ through }) => through), [false, true]);
	near(holes[0].bottom, 6);
	near(holes[1].bottom, 0);
	for (const [index, diameter] of [5, 6].entries()) {
		near(holes[index].diameter, diameter);
		near(holes[index].top, 10);
		near(holes[index].x, -20);
	}
	// From below, the blind hole is closed.
	const below = contours(await thePlate(), setup => { setup.frame.up = { kind: 'axis', axis: '-z' }; }).holes();
	assert.deepEqual(below.map(({ diameter }) => Math.round(diameter)), [6]);
});

test('an outline goes around what sticks out at any height', async () => {
	// A plate beveled from above and from below is widest in its middle, and a bar lies across it.
	const build = await part([
		{ op: 'add_sketch', as: 'base', geometry: [{ circle: { center: [0, 0], diameter: 40 } }] },
		{ ...extrusion('$base', [0, 0], 10), as: 'disc' },
		{ op: 'add_feature', kind: 'chamfer', distance: 2, edges: { body: '$disc', type: 'circle' } },
		{ op: 'add_sketch', as: 'bar', plane: { axis: 'YZ', offset: -30 }, geometry: [{ rect: { from: [-4, 3], to: [4, 7] } }] },
		extrusion('$bar', [-30, 0, 5], 60),
	]);
	const outline = contours(build).outline();
	assert.equal(outline.length, 1);
	// Two ends of the bar over the circle.
	const half = Math.asin(4 / 20), beyond = 2 * (8 * 30 - (20 * Math.cos(half) * 8 / 2 + 400 * half) );
	near(area(outline[0]), -(Math.PI * 400 + beyond), 0.02);
	assert.equal(outline[0].vertices.filter(([, , bulge]) => bulge).length, 2);
	assert.equal(outline[0].vertices.length, 8);
});

const polygon = (points: Point2[]): PlanarSegment[] => points.map((a, index) => ({ a, b: points[(index + 1) % points.length], straight: true }));

test('borders of overlapping areas become one, and holes and slivers no border', () => {
	const square = (x: number, y: number, size: number) => polygon([[x, y], [x + size, y], [x + size, y + size], [x, y + size]]);
	const areas = (...shapes: PlanarSegment[][]) => outerBorders(shapes.flat()).map(border => Math.round(signedArea(border) * 5e3) / 1e4).sort((a, b) => a - b);
	assert.deepEqual(areas(square(0, 0, 10), square(5, 5, 10)), [175]);
	assert.deepEqual(areas(square(0, 0, 10), square(10, 0, 10)), [200]);
	assert.deepEqual(areas(square(0, 0, 10), square(2, 2, 3)), [100]);
	assert.deepEqual(areas(square(0, 0, 10), square(20, 0, 5)), [25, 100]);
	assert.deepEqual(areas(square(0, 0, 10), square(0, 0, 10), square(3, 0, 4)), [100]);
});

test('paths are turned around and joined with their arcs', () => {
	const path: PlanarPath = { closed: true, vertices: [[0, 0, 0], [10, 0, 1], [10, 6, 0], [0, 6, 0.2]] };
	near(area(reversedPath(path)), -area(path), 1e-9);
	assert.deepEqual(reversedPath(reversedPath(path)), path);
	const open: PlanarPath = { closed: false, vertices: [[0, 0, 0.5], [10, 0, 0], [10, 6, 0]] };
	assert.deepEqual(reversedPath(open).vertices, [[10, 6, 0], [10, 0, -0.5], [0, 0, 0]]);
	const [a, b, c, d] = polygon([[0, 0], [4, 0], [4, 3], [0, 3]]);
	const [joined] = joinChains([[a], [{ ...c, a: c.b, b: c.a }], [d], [b]]);
	assert.ok(joined.closed);
	near(Math.abs(signedArea(joined.segments)), 24, 1e-9);
	assert.equal(joinChains([[a], [c]]).length, 2);
});

test('a curve through points becomes few arcs, and a polygon keeps its corners', () => {
	const curve = Array.from({ length: 201 }, (_, index): Point2 => [30 * Math.cos(index / 200 * 2 * Math.PI), 12 * Math.sin(index / 200 * 2 * Math.PI)]);
	const segments = curve.slice(1).map((b, index): PlanarSegment => ({ a: curve[index], b }));
	const ellipse = pathOf(segments, true);
	assert.ok(ellipse.vertices.length < 80, String(ellipse.vertices.length));
	near(area(ellipse), Math.PI * 360, 0.15);
	const hexagon = Array.from({ length: 6 }, (_, index): Point2 => [5 * Math.cos(index * Math.PI / 3), 5 * Math.sin(index * Math.PI / 3)]);
	const plain = pathOf(hexagon.map((a, index) => ({ a, b: hexagon[(index + 1) % 6] })), true);
	assert.deepEqual(plain.vertices.map(([, , bulge]) => bulge), [0, 0, 0, 0, 0, 0]);
});
