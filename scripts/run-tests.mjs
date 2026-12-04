import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const testsDir = resolve(root, 'tests');
const sketcher = resolve(root, 'vendor/svg-sketcher/src');
const integration = resolve(root, 'integration');
const integrationImports = new Map([
	['./mircad-embed', resolve(integration, 'sketcher-bridge.ts')],
	['./mircad-projection', resolve(integration, 'sketcher-projection.ts')],
	['./mircad-protocol', resolve(root, 'frontend/src/sketchProtocol.ts')],
]);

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
			name: 'mircad-test-integration',
			setup(plugin) {
				plugin.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'empty-css' }));
				plugin.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }));
				plugin.onResolve({ filter: /^\.\// }, args => {
					if (!args.importer.startsWith(integration + sep)) return null;
					const target = integrationImports.get(args.path) ?? resolve(sketcher, `${args.path}.ts`);
					return { path: target };
				});
			},
		}],
	});
	const built = readdirSync(outdir).filter(name => name.endsWith('.mjs')).map(name => join(outdir, name));
	const result = spawnSync(process.execPath, ['--test', ...built], { cwd: root, stdio: 'inherit' });
	process.exit(result.status ?? 1);
} finally {
	rmSync(outdir, { recursive: true, force: true });
}
