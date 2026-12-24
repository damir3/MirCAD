import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import initModel, { rebuild_part, type Part } from '../web/pkg/mircad_kernel.js';
import type { BodySummary, ModelStep, ThreadFaceInfo, ThreadReference } from '../frontend/src/modelProtocol';
import { nearestThreadEntry, threadEntries, threadEntry, threadMajorDiameter, threadSeries, threadSeriesGroups, type ThreadEntry, type ThreadSeries } from '../frontend/src/threadCatalog';
import { threadError, threadStep, type ThreadSettings } from '../frontend/src/threadParameters';

const round = (value: number) => Math.round(value * 1000) / 1000;
const added: ThreadSeries[] = ['lead_screw', 'buttress', 'knuckle', 'ball_screw', 'pco', 'spi', 'gl'];

function entry(id: string, internal: boolean): ThreadEntry {
	const found = threadEntry(id, internal);
	assert.ok(found, `${id} ${internal}`);
	return found;
}

function settings(designation: string, more: Partial<ThreadSettings> = {}): ThreadSettings {
	return { catalog: 1, designation, fit: 'basic', modeled: true, left: false, offset: 0, length: null, ...more };
}

/** A shaft, or a block with a bore through it, whose round wall has the diameter that the thread needs. */
function stock({ internal, profile: { crestDiameter, depth } }: ThreadEntry, height: number): { part: Part; wall: ThreadReference } {
	const cylinder = (id: number, diameter: number, cut: boolean): ModelStep => ({
		kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point: [0, 0, 0],
		shape: { type: 'cylinder', diameter, height }, operation: cut ? 'cut' : 'new', target: cut ? 1 : null,
	});
	const part = rebuild_part(JSON.stringify(internal
		? [cylinder(1, crestDiameter + 6 * depth, false), cylinder(2, crestDiameter, true)] : [cylinder(1, crestDiameter, false)]));
	assert.equal(part.failure(), undefined);
	const [body]: BodySummary[] = JSON.parse(part.bodies());
	for (const face of body.faceKeys) {
		if (!face) continue;
		let support: ThreadFaceInfo;
		try { support = JSON.parse(part.thread_face(JSON.stringify({ body: 1, face }))); } catch { continue; }
		if (support.internal === internal) return { part, wall: { body: 1, face, internal, reverse: false } };
	}
	throw new Error('The stock has no round wall.');
}

function thread(size: ThreadEntry, height: number, more: Partial<ThreadSettings> = {}): void {
	const { part, wall } = stock(size, height);
	const name = `${size.id} ${size.internal ? 'internal' : 'external'}`;
	try {
		const step = threadStep({ kind: 'thread', id: 3, faces: [wall], settings: settings(size.id, more) });
		assert.ok(step, name);
		assert.equal(part.append_step(JSON.stringify(step)), undefined, name);
		assert.equal(part.failure(), undefined, name);
	} finally { part.free(); }
}

test('every series is in one group of the list', () => {
	const grouped = threadSeriesGroups.flatMap(([, series]) => series);
	assert.deepEqual([...grouped].sort(), Object.keys(threadSeries).sort());
	const ids = grouped.flatMap(series => [false, true].flatMap(internal => threadEntries(series, internal).map(({ id }) => `${id} ${internal}`)));
	assert.equal(new Set(ids).size, ids.length);
});

test('screws and nuts have the diameters of their standards', () => {
	const diameters = (id: string, internal: boolean) => {
		const size = entry(id, internal);
		const { crestDiameter, depth } = size.profile;
		return [threadMajorDiameter(size), crestDiameter - (internal ? 0 : 2 * depth)].map(round);
	};
	// DIN 513: d3 = d - 1.73554 P, D1 = d - 1.5 P. DIN 405: Rd 20x1/8 nut 20.318 / 17.142, bolt core 16.825.
	assert.deepEqual(diameters('buttress:S 20×4', false), [20, 13.058]);
	assert.deepEqual(diameters('buttress:S 20×4', true), [20, 14]);
	assert.deepEqual(diameters('knuckle:Rd 20×1/8', false), [20, 16.825]);
	assert.deepEqual(diameters('knuckle:Rd 20×1/8', true), [20.318, 17.143]);
	assert.deepEqual(diameters('lead_screw:Tr 8×8 P2', false), [8, 6]);
	const lead = entry('lead_screw:Tr 8×8 P2', false).profile;
	assert.deepEqual([lead.pitch, lead.starts], [2, 4]);
	assert.equal(nearestThreadEntry(threadEntries('ball_screw', false), 20)?.label, 'SFU 2004');
});

test('necks and caps of bottles have their ridge on the right side of the wall', () => {
	const diameters = (id: string, internal: boolean) => {
		const size = entry(id, internal);
		assert.equal(size.profile.raised, true);
		return [threadMajorDiameter(size), size.profile.crestDiameter].map(round);
	};
	assert.deepEqual(diameters('pco:PCO 1881', false), [27.4, 24.2]);
	assert.deepEqual(diameters('pco:PCO 1881', true), [27.66, 27.66]);
	assert.deepEqual(diameters('spi:28-400', false), [27.38, 24.99]);
	assert.deepEqual(diameters('gl:GL 45', false), [45, 42.3]);
	assert.deepEqual(diameters('gl:GL 45', true), [45.15, 45.15]);
	// The tooth of GL 45 is 0.675 of the pitch wide where it meets the neck.
	const { flanks, crestFlat, depth } = entry('gl:GL 45', false).profile;
	assert.equal(Math.round((crestFlat! + 2 * depth * Math.tan(flanks[0] * Math.PI / 180)) * 100) / 100, 2.7);
	// A gap may be nearly as large as the neck itself, as its ridge is over the wall.
	const face = { body: 1, face: { feature: 1, role: 'side' }, internal: false, reverse: false };
	assert.equal(threadError(settings('pco:PCO 1881', { fit: 'custom', diameterOffset: 23 }), [face]), undefined);
	assert.match(threadError(settings('pco:PCO 1881', { fit: 'custom', diameterOffset: 25 }), [face]) ?? '', /too large/);
});

test('the kernel takes every added size', async () => {
	await initModel({ module_or_path: readFileSync(resolve(process.cwd(), 'web/pkg/mircad_kernel_bg.wasm')) });
	for (const series of added) for (const internal of [false, true]) {
		const sizes = threadEntries(series, internal);
		assert.ok(sizes.length);
		for (const size of sizes) thread(size, 40, { modeled: false, offset: size.extent?.offset ?? 0, length: size.extent?.length ?? null });
	}
	// The real shapes: a bottle on the part of the neck that is suggested for it, and screws along the whole wall.
	thread(entry('pco:PCO 1881', false), 12, entry('pco:PCO 1881', false).extent);
	thread(entry('ball_screw:SFU 1204', false), 10);
	thread(entry('lead_screw:Tr 8×4 P2', true), 6);
});
