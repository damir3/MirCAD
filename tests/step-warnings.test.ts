import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setup } from './automationBench';

// The sphere of the cap is 2 mm off its rim, so its face cannot be read.
const damaged = readFileSync('tests/assets/half-cap.step', 'utf8').replace("SPHERICAL_SURFACE('',#8,5.)", "SPHERICAL_SURFACE('',#8,7.)");
const file = (text: string) => ({ name: 'cap.step', data: Buffer.from(text).toString('base64') });

test('a STEP file with a face that cannot be read opens without it, and the agent is told', async () => {
	for (const use of ['document', 'bodies', 'components']) {
		const { run } = setup();
		const { notes } = await run('openFile', { ...file(damaged), use }) as { notes?: string[] };
		assert.equal(notes?.length, 1, use);
		assert.match(notes![0], /open surface, not a solid: 1 of its \d+ faces could not be read/);
		const whole = await setup().run('openFile', { ...file(readFileSync('tests/assets/half-cap.step', 'utf8')), use }) as { notes?: string[] };
		assert.equal(whole.notes, undefined, use);
	}
});

test('a STEP file with nothing that can be read is refused with the reason', async () => {
	const { run } = setup();
	await assert.rejects(run('openFile', { ...file(damaged.replace(/CLOSED_SHELL\('[^']*',\(/, '$&#99999999,').replace(/(ADVANCED_FACE\('[^']*',\([^)]*\)),#\d+/g, '$1,#99999999')), use: 'document' }),
		/Could not read any STEP body/);
});
