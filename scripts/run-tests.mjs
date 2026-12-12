import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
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
				plugin.onResolve({ filter: /^@bokuweb\/zstd-wasm$/ }, () => ({ path: require.resolve('@bokuweb/zstd-wasm'), external: true }));
				plugin.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'empty-css' }));
				plugin.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }));
				plugin.onResolve({ filter: /\.svg\?raw$/ }, args => ({
					path: resolve(dirname(args.importer), args.path.replace(/\?raw$/, '')),
					namespace: 'raw-svg',
				}));
				plugin.onLoad({ filter: /.*/, namespace: 'raw-svg' }, args => ({
					contents: readFileSync(args.path, 'utf8'),
					loader: 'text',
				}));
				plugin.onResolve({ filter: /^\.\// }, args => {
					if (!args.importer.startsWith(integration + sep)) return null;
					const mapped = integrationImports.get(args.path);
					if (mapped) return { path: mapped };
					const base = resolve(sketcher, args.path);
					const target = existsSync(`${base}.ts`) ? `${base}.ts` : resolve(base, 'index.ts');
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
