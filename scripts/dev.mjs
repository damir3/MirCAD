import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const sketcher = resolve(root, 'vendor/svg-sketcher');
const integration = resolve(root, 'integration');
const modelKernel = resolve(root, 'web/pkg');
const sketcherKernel = resolve(root, 'build/dev/sketcher-kernel');
const sketcherHtml = resolve(sketcher, 'index.html');
const sketcherPublic = resolve(sketcher, 'public');
const fromFile = file => '/@fs/' + normalizePath(file);
const kernelSources = (directory, source) => ['Cargo.toml', 'Cargo.lock', '.cargo', source].map(path => resolve(directory, path));

function run(script, args = []) {
	return new Promise((done, fail) => {
		const child = spawn('sh', [script, ...args], { cwd: root, stdio: 'inherit' });
		child.once('error', fail);
		child.once('close', (code, signal) => {
			if (code === 0) done();
			else fail(new Error(`${script} failed (${signal ?? `exit ${code}`})`));
		});
	});
}

function watchKernel(server, files, build) {
	let timer;
	let pending = Promise.resolve();
	server.watcher.add(files);
	server.watcher.on('all', (event, file) => {
		if (!['add', 'change', 'unlink'].includes(event)) return;
		if (!files.some(path => file === path || file.startsWith(path + sep))) return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			pending = pending.then(build).then(() => {
				server.moduleGraph.invalidateAll();
				server.ws.send({ type: 'full-reload', path: '*' });
			}).catch(error => server.config.logger.error(error.message));
		}, 150);
	});
	server.httpServer?.once('close', () => clearTimeout(timer));
}

export function mircadDev() {
	const integrationImports = new Map([
		['./mircad-embed', resolve(integration, 'sketcher-bridge.ts')],
		['./mircad-projection', resolve(integration, 'sketcher-projection.ts')],
		['./mircad-protocol', resolve(root, 'frontend/src/sketchProtocol.ts')],
	]);
	return {
		name: 'mircad-dev',
		apply: (_config, env) => env.command === 'serve' && !env.isPreview,
		enforce: 'pre',
		config: () => ({ optimizeDeps: { include: ['opentype.js', 'three/addons/libs/fflate.module.js'] } }),
		resolveId(source, importer, options) {
			if (!importer?.startsWith(integration + sep) || !source.startsWith('./') || source.endsWith('.css')) return;
			const file = integrationImports.get(source) ?? resolve(sketcher, 'src', source);
			return this.resolve(file, importer, { ...options, skipSelf: true });
		},
		async configureServer(server) {
			const buildModel = () => run('scripts/build-probe.sh');
			const buildSketcher = () => run('scripts/build-sketcher-kernel.sh', [
				sketcher, sketcherKernel, resolve(root, 'build/sketcher-target'),
			]);
			await Promise.all([buildModel(), buildSketcher()]);
			watchKernel(server, kernelSources(root, 'src'), buildModel);
			watchKernel(server, kernelSources(sketcher, 'crates'), buildSketcher);
			server.watcher.add([sketcherHtml, sketcherPublic]);
			server.middlewares.use(async (request, response, next) => {
				const url = new URL(request.url, 'http://localhost');
				const { pathname } = url;
				if (pathname === '/sketcher/' || pathname === '/sketcher/index.html') {
					try {
						const html = (await readFile(sketcherHtml, 'utf8'))
							.replace('/src/main.ts', fromFile(resolve(integration, 'sketcher-entry.ts')))
							.replace('/src/style.css', fromFile(resolve(sketcher, 'src/style.css')))
							.replace('/src/assets/favicon.svg', fromFile(resolve(sketcher, 'src/assets/favicon.svg')));
						response.setHeader('Content-Type', 'text/html; charset=utf-8');
						response.end(await server.transformIndexHtml(pathname, html));
					} catch (error) {
						next(error);
					}
					return;
				}
				if (pathname === '/mircad.svg') request.url = '/favicon.svg' + url.search;
				if (/^\/fonts\/[\w.-]+\.ttf$/.test(pathname)) request.url = fromFile(sketcherPublic + pathname) + url.search;
				if (/^\/kernel\/sketcher_wasm(?:\.js|_bg\.wasm)$/.test(pathname)) {
					request.url = fromFile(resolve(sketcherKernel, pathname.slice('/kernel/'.length))) + url.search;
				}
				next();
			});
		},
		handleHotUpdate({ file, server }) {
			if (file.startsWith(modelKernel + sep) || file.startsWith(sketcherKernel + sep)) return [];
			if (file === sketcherHtml || file.startsWith(sketcherPublic + sep)) {
				server.ws.send({ type: 'full-reload', path: '*' });
				return [];
			}
		},
	};
}
