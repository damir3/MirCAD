import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { packToolpath, type Toolpath } from '../frontend/src/cam/toolpath';
import init, { Simulation } from '../web/pkg/mircad_cam.js';

before(async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') });
});

const block = new Float64Array([-20, -15, -10, 40, 30, 10]);
const allWork = 0xffffffff;

/** A bore milled as a helix with a full turn at its floor, then a groove of a V-bit beside it. */
const path: Toolpath = {
	tools: [{ kind: 'flat', diameter: 6 }, { kind: 'cone', diameter: 6, angle: 90, tip: 0 }],
	moves: [
		{ kind: 'rapid', x: 2, y: 0, z: 2, operation: 0 },
		{ kind: 'line', x: 2, y: 0, z: 0, feed: 300, operation: 0 },
		...[-2, -4, -6, -6].map(z => ({ kind: 'arc' as const, x: 2, y: 0, z, feed: 600, center: [0, 0] as const, clockwise: z === -4, operation: 0 })),
		{ kind: 'rapid', x: 2, y: 0, z: 2, operation: 0 },
		{ kind: 'rapid', x: -10, y: 10, z: 2, operation: 1 },
		{ kind: 'line', x: -10, y: 10, z: -2, feed: 300, operation: 1 },
		{ kind: 'line', x: 10, y: 10, z: -2, feed: 600, operation: 1 },
	],
};

function simulate(toolpath: Toolpath, step = 0.2): Simulation {
	const { tools, moves } = packToolpath(toolpath);
	return new Simulation(block, new Float64Array(), step, tools, moves);
}

test('the milling module cuts what the packed toolpath says', () => {
	const simulation = simulate(path);
	assert.equal(simulation.tip(), undefined);
	assert.ok(Math.abs(simulation.volume() - 12000) < 0.01);
	assert.ok(simulation.seek(7, allWork));
	const bore = Math.PI * 5 ** 2 * 6;
	assert.ok(Math.abs(12000 - simulation.volume() - bore) < bore * 0.005, `${12000 - simulation.volume()} for ${bore}`);
	assert.ok(simulation.seek(path.moves.length, allWork));
	const groove = 2 * 2 * 20 + Math.PI * 2 ** 3 / 3;
	assert.ok(Math.abs(12000 - simulation.volume() - bore - groove) < 2, `${12000 - simulation.volume()} for ${bore + groove}`);
	assert.deepEqual([...simulation.tip()!], [10, 10, -2]);
	simulation.free();
});

test('the surface comes in chunks, and names the operation that left it', () => {
	const simulation = simulate(path);
	const all = simulation.changed();
	assert.ok(all.length > 1);
	assert.equal(simulation.changed().length, 0);
	simulation.seek(path.moves.length, allWork);
	const operations = new Set<number>();
	for (const chunk of simulation.changed()) {
		const surface = simulation.surface(chunk);
		const positions = surface.positions(), indices = surface.indices(), marks = surface.operations();
		assert.equal(positions.length, marks.length * 3);
		assert.ok(indices.length % 3 === 0 && indices.every(index => index < marks.length));
		for (const mark of marks) operations.add(mark);
		surface.free();
	}
	assert.deepEqual([...operations].sort(), [0, 1, 2]);
	simulation.seek(3, allWork);
	const deeper = simulation.volume();
	simulation.seek(1.5, allWork);
	assert.equal(simulation.position(), 1.5);
	assert.ok(simulation.volume() > deeper);
	assert.ok(simulation.changed().length > 0);
	assert.throws(() => simulation.surface(999), /no such chunk/);
	simulation.free();
});

test('the milling module chooses a distance between rays, and refuses broken input', () => {
	const simulation = simulate(path, 0);
	simulation.seek(path.moves.length, allWork);
	assert.ok(simulation.volume() < 12000);
	simulation.free();
	assert.throws(() => simulate({ tools: [{ kind: 'flat', diameter: 0 }], moves: [] }), /diameter/);
	assert.throws(() => simulate({ ...path, moves: [{ kind: 'line', x: 0, y: 0, z: 0, feed: 0, operation: 0 }] }), /Move 1 needs a feed/);
	assert.throws(() => simulate({ ...path, moves: [{ kind: 'rapid', x: 0, y: 0, z: 0, operation: 5 }] }), /belongs to no operation/);
	assert.throws(() => new Simulation(new Float64Array(3), new Float64Array(), 0.2, new Float64Array(), new Float64Array()), /corner and a size/);
});
