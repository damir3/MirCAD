import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentConnection, type AgentConnectionState } from '../frontend/src/automation/agentConnection';
import { createCommands, type AutomationHost } from '../frontend/src/automation/commands';
import { agentCloseCodes, AgentError, connectionCode, connectionLink, readConnectionCode, type AgentStatus, type ServerMessage, type TabMessage } from '../frontend/src/automation/protocol';

const code = { port: 5190, token: 'abcdefghijklmnop-_12' };

class FakeSocket {
	readyState = 0;
	readonly sent: TabMessage[] = [];
	onopen: WebSocket['onopen'] = null;
	onmessage: WebSocket['onmessage'] = null;
	onclose: WebSocket['onclose'] = null;

	constructor(readonly url: string) {}

	send(data: unknown): void { this.sent.push(JSON.parse(String(data)) as TabMessage); }
	close(): void { this.readyState = 3; }

	accept(): void {
		this.readyState = 1;
		this.onopen?.call(this as never, {} as Event);
	}
	message(message: ServerMessage): void { this.onmessage?.call(this as never, { data: JSON.stringify(message) } as MessageEvent); }
	drop(reason = 1006): void {
		this.readyState = 3;
		this.onclose?.call(this as never, { code: reason } as CloseEvent);
	}
}

function setup(execute: (command: string, params: unknown, signal: AbortSignal) => Promise<unknown> = async () => 'done', saved?: string) {
	const sockets: FakeSocket[] = [];
	const states: AgentConnectionState[] = [];
	const refused: string[] = [];
	const retries: { run: () => void; delay: number; cancelled: boolean }[] = [];
	const store = new Map<string, string>(saved ? [['mircad-agent', saved]] : []);
	const connection = new AgentConnection({
		execute,
		changed: state => states.push(state),
		refused: message => refused.push(message),
		storage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: key => { store.delete(key); } },
		open: url => {
			const socket = new FakeSocket(url);
			sockets.push(socket);
			return socket as never;
		},
		schedule: (run, delay) => {
			const entry = { run, delay, cancelled: false };
			retries.push(entry);
			return () => { entry.cancelled = true; };
		},
	});
	return { connection, sockets, states, refused, retries, store };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a connection code is read on its own and from the link', () => {
	const link = connectionLink('http://127.0.0.1:5174/', code);
	assert.equal(link, 'http://127.0.0.1:5174/#mcp=5190:abcdefghijklmnop-_12');
	assert.deepEqual(readConnectionCode(link), code);
	assert.deepEqual(readConnectionCode(`  ${connectionCode(code)}\n`), code);
	assert.deepEqual(readConnectionCode('#mcp=5190:abcdefghijklmnop-_12'), code);
	for (const text of ['', '5190', '5190:short', '0:abcdefghijklmnop', '70000:abcdefghijklmnop', 'evil.example:5190:abcdefghijklmnop', '5190:abcdefghijklmnop/../x']) {
		assert.equal(readConnectionCode(text), undefined, text);
	}
});

test('nothing connects without a code', () => {
	const { connection, sockets } = setup();
	connection.resume();
	connection.focus();
	assert.equal(connection.state, 'off');
	assert.equal(sockets.length, 0);
});

test('the tab says hello, then answers requests', async () => {
	const { connection, sockets, states } = setup(async (command, params) => ({ command, params }));
	connection.connect(code);
	const [socket] = sockets;
	assert.equal(socket.url, 'ws://127.0.0.1:5190/');
	socket.accept();
	assert.deepEqual(socket.sent, [{ type: 'hello', protocol: 1, token: code.token }]);
	socket.message({ type: 'request', id: 1, command: 'early' });
	await settle();
	assert.equal(socket.sent.length, 1, 'Nothing is answered before the welcome');
	socket.message({ type: 'welcome' });
	socket.message({ type: 'request', id: 2, command: 'status', params: { a: 1 } });
	await settle();
	assert.deepEqual(socket.sent[1], { type: 'result', id: 2, result: { command: 'status', params: { a: 1 } } });
	assert.deepEqual(states, ['connecting', 'connected']);
});

test('an error goes back with its code', async () => {
	const { connection, sockets } = setup(async command => { throw command === 'known' ? new AgentError('busy', 'Wait.') : new Error('Broken'); });
	connection.connect(code);
	sockets[0].accept();
	sockets[0].message({ type: 'welcome' });
	sockets[0].message({ type: 'request', id: 1, command: 'known' });
	sockets[0].message({ type: 'request', id: 2, command: 'other' });
	await settle();
	assert.deepEqual(sockets[0].sent.slice(1), [
		{ type: 'error', id: 1, code: 'busy', message: 'Wait.' },
		{ type: 'error', id: 2, code: 'failed', message: 'Broken' },
	]);
});

test('a lost connection is tried again, more and more rarely', () => {
	const { connection, sockets, states, retries } = setup();
	connection.connect(code);
	sockets[0].accept();
	sockets[0].message({ type: 'welcome' });
	for (let i = 0; i < 7; i++) {
		sockets.at(-1)!.drop();
		retries.at(-1)!.run();
	}
	assert.deepEqual(retries.map(({ delay }) => delay), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
	assert.deepEqual(states, ['connecting', 'connected', 'waiting']);
	sockets.at(-1)!.accept();
	sockets.at(-1)!.message({ type: 'welcome' });
	sockets.at(-1)!.drop();
	assert.equal(retries.at(-1)!.delay, 1000, 'A connection that worked starts over');
});

test('turning to the tab tells the server, or tries again at once', () => {
	const { connection, sockets, retries } = setup();
	connection.connect(code);
	sockets[0].accept();
	sockets[0].message({ type: 'welcome' });
	connection.focus();
	assert.deepEqual(sockets[0].sent.at(-1), { type: 'focus' });
	sockets[0].drop();
	connection.focus();
	assert.equal(sockets.length, 2);
	assert.equal(retries[0].cancelled, true, 'The planned attempt is not needed any more');
});

test('a wrong code is not tried again', () => {
	const { connection, sockets, refused, retries, store } = setup();
	connection.connect(code);
	sockets[0].accept();
	sockets[0].drop(agentCloseCodes.badToken);
	assert.equal(connection.state, 'off');
	assert.equal(refused.length, 1);
	assert.equal(retries.length, 0);
	assert.equal(store.size, 0);
});

test('a reload connects again, until the user disconnects', () => {
	const { connection, sockets, store } = setup(undefined, connectionCode(code));
	connection.resume();
	assert.equal(sockets.length, 1);
	sockets[0].accept();
	sockets[0].message({ type: 'welcome' });
	connection.disconnect();
	assert.equal(connection.state, 'off');
	assert.equal(sockets[0].readyState, 3);
	assert.equal(store.size, 0);
	sockets[0].drop();
	assert.equal(connection.state, 'off', 'The closed socket does not start another attempt');
});

test('an answer does not go to a later connection', async () => {
	let finish = (_value: unknown) => {};
	const { connection, sockets } = setup(() => new Promise(resolve => { finish = resolve; }));
	connection.connect(code);
	sockets[0].accept();
	sockets[0].message({ type: 'welcome' });
	sockets[0].message({ type: 'request', id: 1, command: 'slow' });
	connection.connect(code);
	sockets[1].accept();
	sockets[1].message({ type: 'welcome' });
	finish('late');
	await settle();
	assert.equal(sockets[1].sent.length, 1);
});

test('a command is told when nobody waits for it, and an error keeps its details', async () => {
	const signals: AbortSignal[] = [];
	const { connection, sockets } = setup((command, _params, signal) => {
		signals.push(signal);
		return command === 'fail' ? Promise.reject(new AgentError('build_failed', 'No.', { problems: [4] })) : new Promise(() => {});
	});
	connection.connect(code);
	const [socket] = sockets;
	socket.accept();
	socket.message({ type: 'welcome' });
	for (const id of [1, 2]) socket.message({ type: 'request', id, command: 'wait' });
	socket.message({ type: 'cancel', id: 1 });
	assert.deepEqual(signals.map(({ aborted }) => aborted), [true, false]);
	socket.message({ type: 'request', id: 3, command: 'fail' });
	await settle();
	assert.deepEqual(socket.sent.at(-1), { type: 'error', id: 3, code: 'build_failed', message: 'No.', details: { problems: [4] } });
	connection.disconnect();
	assert.deepEqual(signals.map(({ aborted }) => aborted), [true, true, false]);
});

test('only known commands with sound parameters run', async () => {
	const status = { document: { name: 'Box' } } as AgentStatus;
	const asked: unknown[] = [];
	const run = createCommands({ status: () => status, whenShown: async () => {}, screenshot: options => { asked.push(options); return undefined; } } as AutomationHost);
	assert.equal(await run('status', undefined), status);
	const rejects = (command: string, params: unknown, expected: string) => assert.rejects(run(command, params), (error: AgentError) => error.code === expected);
	await rejects('eval', 'alert(1)', 'invalid_request');
	await rejects('toString', undefined, 'invalid_request');
	await rejects('screenshot', { view: 'inside' }, 'invalid_request');
	await rejects('screenshot', { maxSize: 1e6 }, 'invalid_request');
	await rejects('screenshot', { workspace: 'surface' }, 'invalid_request');
	assert.equal(asked.length, 0);
	await rejects('screenshot', undefined, 'unavailable');
	assert.deepEqual(asked, [{ view: 'current', fit: false, maxSize: 1024 }]);
});
