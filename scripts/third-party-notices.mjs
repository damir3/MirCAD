/**
 * The licenses of what the web app and the MCP server are built with. Run as a program, writes them next to the built app,
 * which has to be complete by then: cargo is asked offline, about the crates that the builds of the kernels have fetched.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const noticesFile = 'THIRD-PARTY-NOTICES.txt';
/** The folders with a lock file of their own: the modeling kernel, the milling module and the kernel of the sketcher. */
const crates = [root, join(root, 'cam'), join(root, 'vendor/svg-sketcher')];
/** Packages published without the text of their license. */
const keptHere = new Map([['@bokuweb/zstd-wasm', ['@bokuweb/zstd-wasm (MIT, bokuweb) includes Zstandard', join(root, 'mcp/ZSTD-LICENSE.txt')]]]);
const apacheOnly = ['cavalier_contours'];

const licensesIn = (folder, names) => names.map(name => join(folder, name)).filter(existsSync);

function packagesOf(folder) {
	return JSON.parse(execFileSync('cargo', [
		'metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', 'wasm32-unknown-unknown',
	], { cwd: folder, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })).packages;
}

/**
 * The notices of the code that the app and the MCP server share. The server adds the packages that only it has, by their names and
 * the folder they are installed in, and the app the pictures of its materials and of the sky.
 */
export function thirdPartyNotices({ packages: more = [], folder = root, pictures = false } = {}) {
	/** The names of the components under each text, as many crates share one. */
	const notices = new Map();
	const add = (name, text) => notices.set(text, [...notices.get(text) ?? [], name]);
	const include = (name, file) => add(name, readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim());
	const includePackage = (name, folder) => {
		if (keptHere.has(name)) return include(...keptHere.get(name));
		const [file] = licensesIn(join(folder, 'node_modules', name), ['LICENSE', 'LICENSE.md', 'LICENSE.txt']);
		if (!file) throw new Error('Missing license for ' + name);
		include(name, file);
	};

	for (const name of more) includePackage(name, folder);
	if (pictures) include('Sky and material textures', join(root, 'frontend/src/assets/SOURCES.txt'));
	const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	// Three.js has the simplifier of meshoptimizer among its addons.
	for (const name of [...Object.keys(dependencies), 'meshoptimizer']) includePackage(name, root);
	include('SVG Sketcher', join(root, 'vendor/svg-sketcher/LICENSE'));
	include('Liberation fonts', join(root, 'vendor/svg-sketcher/public/fonts/Liberation-OFL.txt'));

	// The same revisions that Cargo used for the WASM builds, including SolidCore's upstream notices.
	const packages = [...new Map(crates.flatMap(packagesOf).map(pkg => [pkg.id, pkg])).values()];
	const solidcore = join(dirname(packages.find(pkg => pkg.name === 'solidcore').manifest_path), '../..');
	for (const file of ['LICENSE', 'NOTICE', 'ATTRIBUTION.md']) include('SolidCore ' + file, join(solidcore, file));
	for (const pkg of packages.filter(pkg => pkg.source?.startsWith('registry+'))) {
		const name = pkg.name + ' ' + pkg.version;
		const files = licensesIn(dirname(pkg.manifest_path), ['LICENSE-MIT', 'LICENSE-UNICODE', 'LICENSE', 'LICENSE.txt']);
		if (files.length) for (const file of files) include(name, file);
		else if (apacheOnly.includes(pkg.name) && pkg.license.includes('Apache-2.0')) {
			add(name, `By ${pkg.authors.join(', ')}. ${pkg.repository}\nLicensed under ${pkg.license}. Used here under the Apache License 2.0, which is printed above for SVG Sketcher.`);
		} else throw new Error('Missing license for ' + pkg.name);
	}
	const line = '='.repeat(80);
	return 'MirCAD is built with the components below. Each keeps its own license.\n\n'
		+ [...notices].map(([text, names]) => `${line}\n${names.join('\n')}\n${line}\n\n${text}\n`).join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) writeFileSync(join(root, 'dist', noticesFile), thirdPartyNotices({ pictures: true }));
