import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setup } from './automationBench';

// Apart from the other examples, as these take the longest: files of tests run side by side.
for (const name of ['motor-plate.mircad', 'bearing-housing.mircad', 'mouse.mircad']) test(`the milling of ${name} hits nothing and leaves what it should`, async () => {
	const { documents, run } = setup();
	await run('openFile', { name, data: readFileSync(`tests/assets/${name}`).toString('base64'), use: 'document' });
	for (const { id, name: title } of documents.cam!.setups) {
		const played = await run('simulate', { setup: id, tolerance: 0.3 }) as unknown as { collisions: { text: string }[]; leftOut?: unknown; left: { thickness: number } };
		assert.deepEqual(played.collisions.map(({ text }) => text), [], title);
		assert.equal(played.leftOut, undefined, title);
		// Under the first side of the housing and of the mouse there is what the vise holds, and the tabs of the plate reach over its border.
		assert.ok(played.left.thickness < 8.01, `${title}: ${played.left.thickness} mm`);
	}
});
