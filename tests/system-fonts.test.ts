import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConfirmDialogOptions } from '../frontend/src/confirmDialog';
import { SystemFontAccess } from '../frontend/src/systemFonts';

function access({ state = 'prompt' as PermissionState, answer = 'allow', decision = 'granted' as PermissionState, supported = true } = {}) {
	const log: string[] = [];
	let permission = state;
	const fonts = new SystemFontAccess({
		permission: async () => permission,
		queryLocalFonts: supported ? async () => {
			log.push('query');
			permission = decision;
			if (decision === 'denied') throw new Error('NotAllowedError');
		} : undefined,
	}, {
		open: false,
		ask: async <T extends string>(options: ConfirmDialogOptions<T>) => {
			log.push(`ask ${options.details?.items.join(', ')}`);
			return answer as T;
		},
	}, () => log.push('granted'), () => log.push('refused'));
	return { fonts, log };
}

test('missing fonts are asked for once, then loaded', async () => {
	const { fonts, log } = access();
	await fonts.request([]);
	assert.deepEqual(log, [], 'Nothing is missing');
	await fonts.request(['Comic Sans MS', 'Comic Sans MS', 'Papyrus Bold']);
	assert.deepEqual(log, ['ask Comic Sans MS, Papyrus Bold', 'query', 'granted']);
	await fonts.request(['Missing Sans']);
	assert.equal(log.length, 3, 'With access given a font that is still missing is not on the computer');
});

test('a declined request comes back only for another font or another file', async () => {
	const { fonts, log } = access({ answer: 'cancel' });
	await fonts.request(['Papyrus']);
	await fonts.request(['Papyrus']);
	assert.deepEqual(log, ['ask Papyrus'], 'The browser is not asked');
	await fonts.request(['Papyrus', 'Futura']);
	assert.deepEqual(log.splice(0), ['ask Papyrus', 'ask Futura']);
	fonts.forget();
	await fonts.request(['Papyrus']);
	assert.deepEqual(log, ['ask Papyrus']);
});

test('nothing is asked where the browser gives no fonts, and a refusal is told', async () => {
	for (const options of [{ supported: false }, { state: 'denied' as const }, { state: 'granted' as const }]) {
		const { fonts, log } = access(options);
		await fonts.request(['Papyrus']);
		assert.deepEqual(log, []);
	}
	const { fonts, log } = access({ decision: 'denied' });
	await fonts.request(['Papyrus']);
	assert.deepEqual(log, ['ask Papyrus', 'query', 'refused']);
});
