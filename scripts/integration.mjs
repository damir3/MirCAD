/** Where the files of integration/ find what they import: the build of the embedded sketcher copies them in among its sources. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const integration = resolve(root, 'integration');
export const sketcher = resolve(root, 'vendor/svg-sketcher');

const copies = new Map([
	['./mircad-embed', resolve(integration, 'sketcher-bridge.ts')],
	['./mircad-automation', resolve(integration, 'sketcher-automation.ts')],
	['./mircad-projection', resolve(integration, 'sketcher-projection.ts')],
	['./mircad-protocol', resolve(root, 'frontend/src/sketchProtocol.ts')],
]);

/** The file that an import of integration/ means, without its extension if it is one of the sketcher's. */
export function integrationImport(path) {
	return copies.get(path) ?? resolve(sketcher, 'src', path);
}

/** Lets esbuild bundle integration/ for Node: without styles, and with drawings as text. */
export const integrationPlugin = {
	name: 'mircad-integration',
	setup(plugin) {
		plugin.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'empty-css' }));
		plugin.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }));
		plugin.onResolve({ filter: /\.svg\?raw$/ }, args => ({ path: resolve(dirname(args.importer), args.path.replace(/\?raw$/, '')), namespace: 'raw-svg' }));
		plugin.onLoad({ filter: /.*/, namespace: 'raw-svg' }, args => ({ contents: readFileSync(args.path, 'utf8'), loader: 'text' }));
		plugin.onResolve({ filter: /^\.\// }, args => {
			if (!args.importer.startsWith(integration + sep)) return null;
			const base = integrationImport(args.path);
			return { path: [base, `${base}.ts`].find(path => path.endsWith('.ts') && existsSync(path)) ?? resolve(base, 'index.ts') };
		});
	},
};
