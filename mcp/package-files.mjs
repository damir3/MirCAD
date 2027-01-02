// Additional files needed by the self-contained npm archive, after both kernels are built.
import { cpSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noticesFile, thirdPartyNotices } from '../scripts/third-party-notices.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const app = join(root, '..');
const dist = join(root, 'dist');
cpSync(join(app, 'LICENSE'), join(dist, 'LICENSE-APACHE-2.0'));
for (const file of ['skills/mircad/SKILL.md', 'skills/mircad/LICENSE']) cpSync(join(app, file), join(dist, file));
const fonts = join(root, 'node_modules/@pages-js/fonts/fonts');
for (const file of readdirSync(fonts)) {
	if (file.startsWith('Liberation')) cpSync(join(fonts, file), join(dist, 'headless/fonts', file));
}

writeFileSync(join(dist, noticesFile), thirdPartyNotices({
	packages: ['@modelcontextprotocol/core', '@modelcontextprotocol/server', '@opentelemetry/api', 'ws', 'zod'], folder: root,
}));
