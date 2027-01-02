import assert from 'node:assert/strict';
import test from 'node:test';
import { fineMesh } from '../frontend/src/cam/fineMesh';
import type { PartBuild } from '../frontend/src/partBuildService';
import { extrusion, near, partBench } from './camBench';

const solid = async (operations: object[]): Promise<PartBuild> => (await partBench(operations)).build();

/** What closed triangles hold, in mm³, and how many of their sides have no other one. */
function held(triangles: Float64Array): { volume: number; open: number } {
	let volume = 0;
	const sides = new Map<string, number>();
	for (let at = 0; at < triangles.length; at += 9) {
		const [a, b, c] = [0, 3, 6].map(corner => Array.from(triangles.subarray(at + corner, at + corner + 3)));
		volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
		for (const [from, to] of [[a, b], [b, c], [c, a]].map(pair => pair.map(String))) {
			const back = sides.get(`${to}|${from}`) ?? 0;
			if (back > 1) sides.set(`${to}|${from}`, back - 1);
			else if (back) sides.delete(`${to}|${from}`);
			else sides.set(`${from}|${to}`, (sides.get(`${from}|${to}`) ?? 0) + 1);
		}
	}
	return { volume, open: sides.size };
}

test('a fine mesh follows round faces much nearer than the display mesh', async () => {
	const { bodies: [{ mesh }] } = await solid([
		{ op: 'add_sketch', as: 'base', geometry: [{ circle: { center: [0, 0], diameter: 40 } }] },
		{ ...extrusion('$base', [0, 0], 10), as: 'disc' },
		{ op: 'add_feature', kind: 'fillet', radius: 4, edges: { body: '$disc', near: [20, 0, 10] } },
	]);
	const coarse = Float64Array.from(mesh!.indices, index => mesh!.positions[index]);
	assert.ok(coarse.length);
	const { triangles, faces } = fineMesh(mesh!);
	assert.equal(triangles.length, faces.length * 9);
	// Everything above 6 mm is on the fillet or on the flat top.
	let worst = 0;
	const check = ([x, y, z]: number[]) => {
		const out = Math.hypot(x, y);
		const off = z <= 6 ? (z > 1e-3 && z < 5.9 ? out - 20 : 0) : out <= 16 ? z - 10 : Math.hypot(out - 16, z - 6) - 4;
		if (z > 1e-3 && !(z > 9.999 && out < 16)) worst = Math.max(worst, Math.abs(off));
	};
	for (let at = 0; at < triangles.length; at += 9) {
		const corners = [0, 3, 6].map(corner => Array.from(triangles.subarray(at + corner, at + corner + 3)));
		// A triangle across the flat top or the side has nothing to follow in its middle.
		if (corners.some(([, , z]) => z < 6) || corners.every(([, , z]) => z > 9.999)) continue;
		check([0, 1, 2].map(axis => corners.reduce((sum, corner) => sum + corner[axis] / 3, 0)));
		corners.forEach(check);
	}
	assert.ok(worst < 0.006, String(worst));
	const { volume, open } = held(triangles);
	assert.equal(open, 0);
	// Pappus: what a quarter of a round corner takes off a disc.
	const taken = 2 * Math.PI * (16 * (16 - 4 * Math.PI) + 8 * 4 - 64 / 3);
	near(volume, 4000 * Math.PI - taken, 3);
});

test('a fine mesh of flat faces is the mesh itself', async () => {
	const { bodies: [{ mesh }] } = await solid([
		{ op: 'add_sketch', as: 'base', geometry: [{ rect: { from: [0, 0], to: [30, 20] } }] }, extrusion('$base', [1, 1], 10),
	]);
	assert.equal(fineMesh(mesh!).faces.length, mesh!.faces.length);
});

test('a fine mesh stays closed where round faces meet at an angle', async () => {
	const { bodies: [{ mesh }] } = await solid([
		{ op: 'add_sketch', as: 'base', geometry: [{ rect: { from: [-20, -20], to: [20, 20] } }] }, { ...extrusion('$base', [0, 0], 20), as: 'block' },
		{ op: 'add_feature', kind: 'primitive', shape: { type: 'sphere', radius: 15 }, at: [0, 0, 20], operation: 'cut', target: '$block' },
		{ op: 'add_feature', kind: 'primitive', shape: { type: 'cylinder', diameter: 8, height: 60 }, at: [12, 0, -10], operation: 'cut', target: '$block' },
	]);
	const { volume, open } = held(fineMesh(mesh!).triangles);
	assert.equal(open, 0);
	assert.ok(volume > 20_000 && volume < 32_000 - 2 * Math.PI * 15 ** 3 / 3, String(volume));
});
