/**
 * Bundles the server into one file that runs without node_modules, and next to it, once MirCAD itself is built,
 * what works without a browser. With --test, bundles and runs the tests instead.
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { integrationPlugin } from '../scripts/integration.mjs';

const packing = process.argv.includes('--pack');
const root = fileURLToPath(new URL('./', import.meta.url));
const options = {
	absWorkingDir: root,
	bundle: true,
	platform: 'node',
	target: 'node20',
	format: 'esm',
	outExtension: { '.js': '.mjs' },
	// Bundled CommonJS packages still ask for Node's modules with require().
	banner: { js: [
		"import { createRequire as mircadRequire } from 'node:module';", "import { fileURLToPath as mircadPath } from 'node:url';",
		'const require = mircadRequire(import.meta.url);', "const __dirname = mircadPath(new URL('.', import.meta.url));",
	].join('\n') },
};
const program = { entryPoints: { 'mircad-mcp': 'src/main.ts' } };

const app = join(root, '..');
/** The files that the parts without a browser read, by the names they have next to them. */
const assets = {
	'kernel.wasm.gz': join(app, 'web/pkg/mircad_kernel_bg.wasm.gz'),
	'sketcher.wasm': join(app, 'dist/sketcher/kernel/sketcher_wasm_bg.wasm'),
	'cam.wasm': join(app, 'web/pkg/mircad_cam_bg.wasm'),
	'zstd.wasm': join(app, 'node_modules/@bokuweb/zstd-wasm/dist/common/zstd.wasm'),
};
const headlessPlugin = {
	name: 'mircad-headless',
	setup(plugin) {
		plugin.onResolve({ filter: /^mircad:sketcher$/ }, () => ({ path: join(app, 'integration/sketcher-headless.ts') }));
		plugin.onResolve({ filter: /^mircad:sketcher-kernel$/ }, () => ({ path: join(app, 'dist/sketcher/kernel/sketcher_wasm.js') }));
		plugin.onResolve({ filter: /\/canvas\/fonts$/ }, () => ({ path: join(root, 'headless/fonts.ts') }));
		plugin.onResolve({ filter: /\/mircad_kernel_bg\.wasm\.gz\?url$/ }, () => ({ path: './kernel.wasm.gz', namespace: 'beside' }));
		plugin.onResolve({ filter: /\/mircad_cam_bg\.wasm\?url$/ }, () => ({ path: './cam.wasm', namespace: 'beside' }));
		plugin.onLoad({ filter: /.*/, namespace: 'beside' }, ({ path }) => ({ contents: `export default new URL('${path}', import.meta.url).href;` }));
	},
};

/** False when MirCAD is not built yet: the server then works with a tab only. */
async function buildHeadless(folder) {
	const missing = Object.values(assets).filter(path => !existsSync(path));
	if (missing.length) {
		if (packing) throw new Error('The npm package needs both geometry kernels. Run "npm run build" at the repository root first.');
		console.warn(`Built without --headless: ${missing.join(', ')} not found. Run "npm run build" in the MirCAD folder first.`);
		return false;
	}
	const outdir = join(folder, 'headless');
	mkdirSync(outdir, { recursive: true });
	await build({ ...options, entryPoints: ['headless/host.ts', 'headless/modelWorker.ts', 'headless/camWorker.ts', 'headless/simWorker.ts'], outdir, plugins: [headlessPlugin, integrationPlugin] });
	for (const [name, path] of Object.entries(assets)) copyFileSync(path, join(outdir, name));
	const fonts = join(root, 'node_modules/@pages-js/fonts/fonts');
	rmSync(join(outdir, 'fonts'), { recursive: true, force: true });
	for (const file of readdirSync(fonts)) {
		if (file.startsWith('Liberation')) cpSync(join(fonts, file), join(outdir, 'fonts', file));
	}
	return true;
}

if (process.argv.includes('--test')) {
	const outdir = mkdtempSync(join(tmpdir(), 'mircad-mcp-tests-'));
	try {
		const entryPoints = readdirSync(join(root, 'test')).filter(name => name.endsWith('.test.ts')).map(name => join('test', name));
		await build({ ...options, entryPoints, outdir, entryNames: '[name]' });
		const built = readdirSync(outdir).map(name => join(outdir, name));
		await build({ ...options, ...program, outdir });
		// The tests write files of MirCAD too.
		if (await buildHeadless(outdir)) copyFileSync(assets['zstd.wasm'], join(outdir, 'zstd.wasm'));
		process.exitCode = spawnSync(process.execPath, ['--test', ...built], { cwd: root, stdio: 'inherit' }).status ?? 1;
	} finally {
		rmSync(outdir, { recursive: true, force: true });
	}
} else {
	await build({ ...options, ...program, outdir: 'dist' });
	await buildHeadless(join(root, 'dist'));
	if (packing) await import('./package-files.mjs');
}
