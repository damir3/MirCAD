import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { agentCloseCodes, type AgentError } from '../../frontend/src/automation/protocol';
import { TabBridge, type BridgeOptions } from '../src/bridge';
import { newToken, readPairing, savePairing } from '../src/pairing';
import { attempt, FakeTab, origin } from './helpers';

async function start(context: TestContext, options: Partial<BridgeOptions> = {}): Promise<{ bridge: TabBridge; log: string[] }> {
	const log: string[] = [];
	const bridge = await TabBridge.start({ port: 0, token: newToken(), origins: [origin], log: message => log.push(message), ...options });
	context.after(() => bridge.close());
	return { bridge, log };
}

const failsWith = (code: string) => (error: AgentError) => error.code === code;
const later = (time: number) => new Promise(resolve => setTimeout(resolve, time));

test('only MirCAD pages on this computer get through', async context => {
	const { bridge } = await start(context);
	const url = `ws://127.0.0.1:${bridge.port}/`;
	assert.equal(await attempt(url, { origin }), 'open');
	assert.equal(await attempt(url, { origin: 'https://evil.example' }), '403');
	assert.equal(await attempt(url, { origin: 'null' }), '403');
	assert.equal(await attempt(url, {}), '403', 'A program that names no origin');
	assert.equal(await attempt(url, { origin, headers: { Host: `evil.example:${bridge.port}` } }), '403', 'A name pointed at this computer');
	assert.equal((await fetch(`http://127.0.0.1:${bridge.port}/`)).status, 426);
	assert.equal(bridge.connectedTabs, 0);
});

test('a tab needs the token and the same protocol', async context => {
	const { bridge, log } = await start(context);
	const wrong = await FakeTab.open({ port: bridge.port, token: newToken() });
	assert.equal(await wrong.closed, agentCloseCodes.badToken);
	const old = await FakeTab.open(bridge.code, undefined, 99);
	assert.equal(await old.closed, agentCloseCodes.badProtocol);
	const silent = new WebSocket(`ws://127.0.0.1:${bridge.port}/`, { origin });
	const closed = new Promise(resolve => silent.once('close', resolve));
	await new Promise(resolve => silent.once('open', resolve));
	silent.send('not JSON');
	assert.equal(await closed, agentCloseCodes.badToken);
	assert.equal(bridge.connectedTabs, 0);
	assert.ok(!log.join('\n').includes(bridge.code.token));
});

test('a connection that says nothing is closed', async context => {
	const { bridge } = await start(context, { helloTimeout: 30 });
	const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}/`, { origin });
	assert.equal(await new Promise(resolve => socket.once('close', resolve)), agentCloseCodes.badToken);
});

test('a command runs in the tab used last', async context => {
	const { bridge } = await start(context);
	await assert.rejects(bridge.request('status', undefined), failsWith('not_connected'));
	const first = await FakeTab.open(bridge.code, () => 'first');
	await first.welcomed();
	const second = await FakeTab.open(bridge.code, () => 'second');
	await second.welcomed();
	assert.equal(bridge.connectedTabs, 2);
	assert.equal(await bridge.request('status', undefined), 'second');
	first.send({ type: 'focus' });
	await later(30);
	assert.equal(await bridge.request('status', undefined), 'first');
	first.socket.close();
	await first.closed;
	await later(30);
	assert.equal(await bridge.request('status', undefined), 'second');
});

test('a command does not wait for a tab that cannot answer', async context => {
	const { bridge } = await start(context);
	const tab = await FakeTab.open(bridge.code);
	await tab.welcomed();
	await assert.rejects(bridge.request('status', undefined, { timeout: 30 }), failsWith('timeout'));
	const stop = new AbortController();
	const cancelled = bridge.request('status', undefined, { signal: stop.signal });
	stop.abort();
	await assert.rejects(cancelled, /Cancelled/);
	const lost = bridge.request('status', undefined);
	await tab.until(() => tab.received.filter(({ type }) => type === 'request').length === 3);
	assert.deepEqual(tab.received.flatMap(message => message.type === 'cancel' ? [message.id] : []), [1, 2], 'The tab is told to stop');
	tab.socket.terminate();
	await assert.rejects(lost, failsWith('not_connected'));
});

test('one tab cannot answer for another', async context => {
	const { bridge } = await start(context);
	const other = await FakeTab.open(bridge.code);
	await other.welcomed();
	const asked = await FakeTab.open(bridge.code);
	await asked.welcomed();
	const answer = bridge.request('status', undefined);
	await asked.until(() => asked.received.length === 2);
	const request = asked.received[1];
	assert.equal(request.type, 'request');
	const id = request.type === 'request' ? request.id : 0;
	other.send({ type: 'result', id, result: 'other' });
	await later(30);
	asked.send({ type: 'error', id, code: 'busy', message: 'Wait.' });
	await assert.rejects(answer, failsWith('busy'));
});

test('a tab that stops responding is dropped', async context => {
	const { bridge } = await start(context, { pingInterval: 40 });
	const tab = await FakeTab.open(bridge.code);
	await tab.welcomed();
	await later(150);
	assert.equal(bridge.connectedTabs, 1, 'It answers pings');
	tab.socket.pause();
	await later(60);
	assert.equal(bridge.connectedTabs, 1, 'One missed ping is not the end');
	await later(300);
	assert.equal(bridge.connectedTabs, 0);
});

test('a command waits a little for a tab that has just left', async context => {
	const { bridge } = await start(context, { returnTimeout: 300 });
	const tab = await FakeTab.open(bridge.code);
	await tab.welcomed();
	tab.socket.close();
	while (bridge.connectedTabs) await later(5);
	const asked = bridge.request('status', undefined);
	const back = await FakeTab.open(bridge.code);
	await back.until(() => back.received.some(({ type }) => type === 'request'));
	const request = back.received.find(({ type }) => type === 'request') as { id: number };
	back.send({ type: 'result', id: request.id, result: 'here' } as never);
	assert.equal(await asked as unknown, 'here');

	back.socket.close();
	while (bridge.connectedTabs) await later(5);
	const started = performance.now();
	await assert.rejects(bridge.request('status', undefined), { code: 'not_connected' });
	assert.ok(performance.now() - started >= 290);
});

test('a taken port is replaced by a free one', async context => {
	const { bridge } = await start(context);
	const { bridge: next, log } = await start(context, { port: bridge.port });
	assert.notEqual(next.port, bridge.port);
	assert.match(log.join('\n'), /is taken/);
});

test('the port and token are kept for the user alone', context => {
	const folder = mkdtempSync(join(tmpdir(), 'mircad-pairing-'));
	context.after(() => rmSync(folder, { recursive: true }));
	const file = join(folder, 'nested', 'mcp.json');
	assert.equal(readPairing(file), undefined);
	const code = { port: 5190, token: newToken() };
	savePairing(file, code);
	assert.deepEqual(readPairing(file), code);
	if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
	for (const text of ['', '{}', '{"port":5190}', '{"port":0,"token":"abcdefghijklmnopqrst"}', '{"port":5190,"token":"x"}']) {
		writeFileSync(file, text);
		assert.equal(readPairing(file), undefined, text);
	}
});
