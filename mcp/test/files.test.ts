import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentError } from '../../frontend/src/automation/protocol';
import { FileAccess, workingFolder } from '../src/files';

const steps = ['.step', '.stp'];

/** A folder that is allowed, with one beside it that is not. */
async function folders(context: TestContext) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'mircad-files-')));
	context.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, 'models'), other = join(base, 'models-private');
	mkdirSync(root);
	mkdirSync(other);
	writeFileSync(join(root, 'a.step'), 'inside');
	writeFileSync(join(other, 'b.step'), 'outside');
	return { base, root, other, files: await FileAccess.to([root]) };
}

const fails = (promise: Promise<unknown>, code: string, message = /./) =>
	assert.rejects(promise, (error: AgentError) => {
		assert.deepEqual([error.code, message.test(error.message)], [code, true], error.message);
		return true;
	});

test('a file is read by any path to it in an allowed folder', async context => {
	const { base, root, files } = await folders(context);
	mkdirSync(join(root, 'sub'));
	symlinkSync(join(root, 'a.step'), join(root, 'link.step'));
	symlinkSync(root, join(base, 'alias'));
	for (const path of ['a.step', './sub/../a.step', join(root, 'a.step'), 'link.step', join(base, 'alias', 'a.step')]) {
		const { data, path: real } = await files.read(path, steps);
		assert.deepEqual([data.toString(), real], ['inside', join(root, 'a.step')], path);
	}
	// A folder may be allowed by a link to it, and is known by its real path.
	assert.deepEqual((await FileAccess.to([join(base, 'alias'), root])).folders, [root]);
});

test('nothing outside the allowed folders is read, whether it is there or not', async context => {
	const { base, root, other, files } = await folders(context);
	symlinkSync(join(other, 'b.step'), join(root, 'out.step'));
	symlinkSync(other, join(root, 'folder'));
	for (const path of ['../models-private/b.step', join(other, 'b.step'), join(other, 'none.step'), 'out.step', 'folder/b.step', 'folder/none.step', '~/none.step', '/none.step', join(base, 'b.step')]) {
		await fails(files.read(path, steps), 'not_allowed', /--root/);
	}
});

test('only model files are read', async context => {
	const { root, files } = await folders(context);
	writeFileSync(join(root, '.env'), 'KEY=1');
	symlinkSync(join(root, '.env'), join(root, 'env.step'));
	mkdirSync(join(root, 'folder.step'));
	await fails(files.read('.env', steps), 'invalid_request', /\.step or \.stp/);
	await fails(files.read('env.step', steps), 'invalid_request');
	await fails(files.read('folder.step', steps), 'invalid_request', /not a file/);
	await fails(files.read('a.step/b.step', steps), 'not_found');
	await fails(new FileAccess([root], 3).read('a.step', steps), 'failed', /limit/);
	await assert.rejects(files.read('none.step', steps), (error: AgentError) => error.code === 'not_found' && assert.deepEqual(error.details?.filesThere, ['a.step', 'env.step', 'folder.step']) === undefined);
	if (process.platform !== 'win32') {
		execFileSync('mkfifo', [join(root, 'pipe.step')]);
		await fails(files.read('pipe.step', steps), 'invalid_request', /not a file/);
	}
});

test('a file is written whole, and replaces another only when asked', async context => {
	const { root, files } = await folders(context);
	const write = async (path: string, text: string, overwrite = false) => files.write(await files.target(path, steps, overwrite), Buffer.from(text), overwrite);
	await write('new.step', 'one');
	await fails(write('new.step', 'two'), 'file_exists', /overwrite: true/);
	assert.equal(readFileSync(join(root, 'new.step'), 'utf8'), 'one');
	chmodSync(join(root, 'new.step'), 0o600);
	linkSync(join(root, 'new.step'), join(root, 'kept.step'));
	await write('new.step', 'two', true);
	assert.equal(readFileSync(join(root, 'new.step'), 'utf8'), 'two');
	assert.equal(statSync(join(root, 'new.step')).mode & 0o777, 0o600);
	// The old contents were not written over.
	assert.equal(readFileSync(join(root, 'kept.step'), 'utf8'), 'one');
	await write('fresh.step', 'three', true);
	// Something came there after the target was checked.
	const target = await files.target('late.step', steps, false);
	writeFileSync(target, 'theirs');
	await fails(files.write(target, Buffer.from('mine'), false), 'file_exists');
	assert.equal(readFileSync(target, 'utf8'), 'theirs');
	assert.deepEqual(readdirSync(root).sort(), ['a.step', 'fresh.step', 'kept.step', 'late.step', 'new.step']);
});

test('nothing is written outside the allowed folders or through a link', async context => {
	const { root, other, files } = await folders(context);
	symlinkSync(join(other, 'b.step'), join(root, 'out.step'));
	symlinkSync(join(other, 'none.step'), join(root, 'dangling.step'));
	symlinkSync(other, join(root, 'folder'));
	mkdirSync(join(root, 'folder.step'));
	for (const path of ['../c.step', '../models-private/c.step', join(other, 'b.step'), 'folder/c.step', 'out.step', 'dangling.step', 'folder.step']) {
		await fails(files.target(path, steps, true), 'not_allowed');
	}
	await fails(files.target('none/c.step', steps, true), 'not_found', /no folder/);
	await fails(files.target('c.sh', steps, true), 'invalid_request');
	assert.deepEqual(readdirSync(other), ['b.step']);
	assert.equal(readFileSync(join(other, 'b.step'), 'utf8'), 'outside');
});

test('the folder of the server is allowed only if it is not the home folder or above', async context => {
	const { root, base } = await folders(context);
	assert.deepEqual(await workingFolder(root), [root]);
	assert.deepEqual(await workingFolder(base, root), []);
	for (const folder of ['/', homedir(), join(homedir(), '..')]) assert.deepEqual(await workingFolder(folder), []);
	await fails(new FileAccess([]).read('a.step', steps), 'not_allowed', /--root/);
	await assert.rejects(FileAccess.to([join(root, 'none')]));
});
