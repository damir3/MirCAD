import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { integrationPlugin } from './integration.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const testsDir = resolve(root, 'tests');
const entries = readdirSync(testsDir)
	.filter(name => name.endsWith('.test.ts'))
	.map(name => resolve(testsDir, name));

if (!entries.length) {
	console.error('No test files found in tests/.');
	process.exit(1);
}

const outdir = mkdtempSync(join(tmpdir(), 'mircad-tests-'));
try {
	await build({
		entryPoints: entries,
		bundle: true,
		platform: 'node',
		format: 'esm',
		outdir,
		outExtension: { '.js': '.mjs' },
		plugins: [{
			name: 'mircad-test-packages',
			setup(plugin) {
				plugin.onResolve({ filter: /^@bokuweb\/zstd-wasm$/ }, () => ({ path: require.resolve('@bokuweb/zstd-wasm'), external: true }));
			},
		}, integrationPlugin],
	});
	const built = readdirSync(outdir).filter(name => name.endsWith('.mjs')).map(name => join(outdir, name));
	const result = spawnSync(process.execPath, ['--test', ...built], { cwd: root, stdio: 'inherit' });
	process.exit(result.status ?? 1);
} finally {
	rmSync(outdir, { recursive: true, force: true });
}
