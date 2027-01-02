import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';
import { integration, integrationImport, sketcher } from './integration.mjs';
import { noticesFile, thirdPartyNotices } from './third-party-notices.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const modelKernel = resolve(root, 'web/pkg');
const sketcherKernel = resolve(root, 'build/dev/sketcher-kernel');
const sketcherHtml = resolve(sketcher, 'index.html');
const sketcherPublic = resolve(sketcher, 'public');
const examples = resolve(root, 'tests/assets');
const menu = normalizePath(resolve(root, 'frontend/src/main.ts'));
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

// Puts a new example in the menu from the next load of the page on. Vite itself would reload the page at once, and an open document would be lost.
function watchExamples(server) {
	const watcher = watch(examples, () => {
		const { moduleGraph } = server.environments.client;
		for (const module of moduleGraph.getModulesByFile(menu) ?? []) moduleGraph.invalidateModule(module);
	});
	server.httpServer?.once('close', () => watcher.close());
}

export function mircadDev() {
	return {
		name: 'mircad-dev',
		apply: (_config, env) => env.command === 'serve' && !env.isPreview,
		enforce: 'pre',
		config: () => ({ optimizeDeps: { include: ['opentype.js', 'three/addons/libs/fflate.module.js'] } }),
		resolveId(source, importer, options) {
			if (!importer?.startsWith(integration + sep) || !source.startsWith('./') || source.endsWith('.css')) return;
			const file = integrationImport(source);
			return this.resolve(file, importer, { ...options, skipSelf: true });
		},
		async configureServer(server) {
			const buildModel = () => run('scripts/build-probe.sh');
			const buildSketcher = () => run('scripts/build-sketcher-kernel.sh', [
				sketcher, sketcherKernel, resolve(root, 'build/sketcher-target'),
			]);
			const buildCam = () => run('scripts/build-cam.sh');
			await Promise.all([buildModel(), buildCam(), buildSketcher()]);
			watchKernel(server, kernelSources(root, 'src'), buildModel);
			watchKernel(server, kernelSources(resolve(root, 'cam'), 'src'), buildCam);
			watchKernel(server, kernelSources(sketcher, 'crates'), buildSketcher);
			server.watcher.add([sketcherHtml, sketcherPublic]);
			watchExamples(server);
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
				if (pathname === '/' + noticesFile) {
					try {
						const text = thirdPartyNotices({ pictures: true });
						response.setHeader('Content-Type', 'text/plain; charset=utf-8');
						response.end(text);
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
			if ([modelKernel, sketcherKernel, examples].some(path => file.startsWith(path + sep))) return [];
			if (file === sketcherHtml || file.startsWith(sketcherPublic + sep)) {
				server.ws.send({ type: 'full-reload', path: '*' });
				return [];
			}
		},
	};
}
