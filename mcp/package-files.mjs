// Additional files needed by the self-contained npm archive, after both kernels are built.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./', import.meta.url));
const app = join(root, '..');
const dist = join(root, 'dist');
cpSync(join(app, 'LICENSE'), join(dist, 'LICENSE-APACHE-2.0'));
for (const file of ['skills/mircad/SKILL.md', 'skills/mircad/LICENSE']) cpSync(join(app, file), join(dist, file));
const fonts = join(root, 'node_modules/@pages-js/fonts/fonts');
for (const file of readdirSync(fonts)) {
	if (file.startsWith('Liberation')) cpSync(join(fonts, file), join(dist, 'headless/fonts', file));
}

const notices = [];
function include(name, file) {
	notices.push(name + '\n' + readFileSync(file, 'utf8').trim());
}
for (const name of ['@modelcontextprotocol/core', '@modelcontextprotocol/server', '@opentelemetry/api', 'ws', 'zod']) {
	include(name, join(root, 'node_modules', name, 'LICENSE'));
}
for (const name of ['@msgpack/msgpack', 'fflate', 'opentype.js', 'three', 'three-mesh-bvh']) {
	include(name, join(app, 'node_modules', name, 'LICENSE'));
}
include('SVG Sketcher', join(app, 'vendor/svg-sketcher/LICENSE'));
include('meshoptimizer', join(app, 'node_modules/meshoptimizer/LICENSE.md'));
include('@bokuweb/zstd-wasm (MIT, bokuweb) includes Zstandard', join(root, 'ZSTD-LICENSE.txt'));

// Read the same dependency revisions Cargo used for the WASM build, including SolidCore's upstream notices.
const metadata = execFileSync('cargo', [
	'metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', 'wasm32-unknown-unknown',
], { cwd: app, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
const { packages } = JSON.parse(metadata);
const solidcore = packages.find(pkg => pkg.name === 'solidcore');
const source = join(dirname(solidcore.manifest_path), '../..');
for (const file of ['LICENSE', 'NOTICE', 'ATTRIBUTION.md']) include('SolidCore ' + file, join(source, file));
for (const pkg of packages.filter(pkg => pkg.source?.startsWith('registry+'))) {
	const folder = dirname(pkg.manifest_path);
	const licenses = ['LICENSE-MIT', 'LICENSE-UNICODE', 'LICENSE', 'LICENSE.txt'].filter(file => existsSync(join(folder, file)));
	if (!licenses.length) throw new Error('Missing license for ' + pkg.name);
	for (const file of licenses) include(pkg.name + ' ' + pkg.version, join(folder, file));
}
writeFileSync(join(dist, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n') + '\n');
