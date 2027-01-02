import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('npx runs the packed server in a clean folder without network access', async context => {
	const cwd = mkdtempSync(join(tmpdir(), 'mircad-package-'));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	const cache = join(cwd, 'cache');
	const pack = execFileSync('npm', ['pack', '--cache', cache, '--json', '--pack-destination', cwd], { encoding: 'utf8' });
	const [{ filename, files }] = JSON.parse(pack);
	const paths = files.map(file => file.path);
	assert.ok(paths.includes('dist/skills/mircad/SKILL.md'));
	assert.ok(paths.includes('dist/headless/fonts/Liberation-OFL.txt'));
	assert.equal(paths.filter(path => path.endsWith('.ttf')).length, 12);
	assert.ok(paths.filter(path => path.endsWith('.ttf')).every(path => path.includes('/Liberation')));
	const archive = join(cwd, filename);
	const packed = path => execFileSync('tar', ['-xOzf', archive, `package/${path}`], { encoding: 'utf8' });
	const manifest = JSON.parse(packed('package.json'));
	const license = readFileSync(new URL('../LICENSE', import.meta.url), 'utf8');
	assert.equal(manifest.license, 'SEE LICENSE IN LICENSE');
	assert.equal(packed('LICENSE'), license);
	assert.equal(packed('dist/skills/mircad/LICENSE'), license);
	assert.equal(packed('dist/LICENSE-APACHE-2.0'), readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8'));
	const notices = packed('dist/THIRD-PARTY-NOTICES.txt');
	for (const name of ['solidcore', 'cavalier_contours', 'static_aabb2d_index', 'three', 'fflate']) assert.ok(notices.toLowerCase().includes(name), `${name} has its notice`);
	const client = new Client({ name: 'package-test', version: '1.0.0' });
	await client.connect(new StdioClientTransport({
		command: 'npx',
		args: ['--offline', '--yes', '--cache', cache, `file:${archive}`, '--headless'],
		cwd,
	}));
	context.after(() => client.close());
	assert.equal(client.getServerVersion()?.version, manifest.version);
	const call = async (name, args = {}) => {
		const result = await client.callTool({ name, arguments: args });
		assert.ok(!result.isError, result.content[0].text);
		return JSON.parse(result.content[0].text);
	};
	const edit = async operations => {
		const { document } = await call('get_status');
		return call('edit_part', { expectedVersion: document.version, label: 'Plate', operations });
	};
	const skill = packed('dist/skills/mircad/SKILL.md');
	assert.match(skill, /^license: MATL-1\.0 \(see LICENSE\)$/m);
	const example = JSON.parse(skill.split('```json')[1].split('```')[0]);
	const volume = width => (width * 40 - Math.PI * 36) * 5;
	const made = await edit(example);
	assert.ok(Math.abs(made.bodies.added[0].volume - volume(60)) < 0.001);
	await edit([{ op: 'set_parameter', name: 'width', expression: 80 }]);
	await call('save_copy', { path: 'plate.mircad' });
	await call('open_file', { path: 'plate.mircad' });
	const { faces: [hole] } = await call('find_geometry', { kind: 'face', side: 'inside' });
	const { items: [wall] } = await call('measure', { targets: [hole.ref] });
	assert.deepEqual([wall.diameter, wall.center], [12, [40, 20, 2.5]]);
	for (const path of ['plate.step', 'plate.stl', 'plate.3mf']) {
		await call('export_model', { path });
		assert.ok(readFileSync(join(cwd, path)).length > 0);
	}
	await call('open_file', { path: 'plate.step' });
	const { items: [body] } = await call('measure', { targets: [{ body: 1 }] });
	assert.ok(Math.abs(body.volume - volume(80)) < 0.01);
	if (process.env.MCP_PACKAGE_OUTPUT) copyFileSync(archive, process.env.MCP_PACKAGE_OUTPUT);
});
