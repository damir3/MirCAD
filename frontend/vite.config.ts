import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';
import { mircadDev } from '../scripts/dev.mjs';

function appVersion(): string {
	const git = (...args: string[]) => execFileSync('git', args, {
		cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
	try {
		if (git('rev-parse', '--is-shallow-repository') === 'true') return 'dev';
		const days = new Set<string>();
		let commitsSinceBump = 0;
		for (const line of git('log', '--reverse', '--topo-order', '--format=%as %s').split('\n')) {
			const match = /^(\d{4}-\d{2}-\d{2}) feat(?:\([^)]+\))?!?:/.exec(line);
			if (match && !days.has(match[1])) {
				days.add(match[1]);
				commitsSinceBump = 0;
			} else {
				commitsSinceBump++;
			}
		}
		return `v0.${days.size}.${commitsSinceBump}`;
	} catch {
		return 'dev';
	}
}

export default defineConfig({
	base: './',
	plugins: [
		mircadDev(),
		{
			name: 'mircad-version',
			transformIndexHtml(html) {
				return html.replace('%MIRCAD_VERSION%', appVersion());
			},
		},
	],
	optimizeDeps: { exclude: ['@bokuweb/zstd-wasm'] },
	server: { host: '127.0.0.1', port: 5174, strictPort: true },
	worker: { format: 'es' },
});
