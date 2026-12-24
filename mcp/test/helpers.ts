import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { agentProtocolVersion, type ConnectionCode, type ServerMessage, type TabMessage } from '../../frontend/src/automation/protocol';

/** The bundled server, which build.mjs puts next to the bundled tests. */
export const program = fileURLToPath(new URL('./mircad-mcp.mjs', import.meta.url));

export const origin = 'http://127.0.0.1:5174';

/** A stand-in for a MirCAD tab. */
export class FakeTab {
	readonly received: ServerMessage[] = [];
	private readonly waiting: (() => void)[] = [];
	readonly closed: Promise<number>;

	private constructor(readonly socket: WebSocket, private readonly answer: (command: string, params: unknown) => TabMessage | undefined | unknown) {
		this.closed = new Promise(resolve => socket.once('close', resolve));
		socket.on('message', data => {
			const message = JSON.parse(data.toString()) as ServerMessage;
			this.received.push(message);
			for (const wake of this.waiting.splice(0)) wake();
			if (message.type !== 'request') return;
			const result = this.answer(message.command, message.params);
			if (result !== undefined) this.send({ type: 'result', id: message.id, result });
		});
	}

	static async open({ port, token }: ConnectionCode, answer: (command: string, params: unknown) => unknown = () => undefined, protocol = agentProtocolVersion): Promise<FakeTab> {
		const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { origin });
		const tab = new FakeTab(socket, answer);
		await new Promise<void>((resolve, reject) => {
			socket.once('open', () => resolve());
			socket.once('error', reject);
		});
		tab.send({ type: 'hello', protocol, token });
		return tab;
	}

	send(message: TabMessage): void { this.socket.send(JSON.stringify(message)); }

	async until(done: () => boolean): Promise<void> {
		while (!done()) await new Promise<void>(resolve => this.waiting.push(resolve));
	}

	welcomed(): Promise<void> { return this.until(() => this.received.some(({ type }) => type === 'welcome')); }
}

/** How a raw connection attempt ends: `open`, or the HTTP status that refused it. */
export function attempt(url: string, options: { origin?: string; headers?: Record<string, string> }): Promise<string> {
	return new Promise(resolve => {
		const socket = new WebSocket(url, options);
		socket.once('open', () => { socket.close(); resolve('open'); });
		socket.once('unexpected-response', (request, response) => { request.destroy(); resolve(String(response.statusCode)); });
		socket.once('error', error => resolve(error.message));
	});
}

/** A client with the server running for it. */
export async function launch(context: TestContext, args: string[], cwd?: string) {
	const client = new Client({ name: 'test', version: '1.0.0' });
	await client.connect(new StdioClientTransport({ command: process.execPath, args: [program, ...args], cwd, stderr: 'ignore' }));
	context.after(() => client.close());
	const call = async (name: string, input: Record<string, unknown> = {}) => {
		const { content, isError } = await client.callTool({ name, arguments: input });
		const text = content.find(part => part.type === 'text');
		const image = content.find(part => part.type === 'image');
		return { isError: Boolean(isError), image, value: JSON.parse(text?.type === 'text' ? text.text : 'null') as Record<string, unknown> };
	};
	return { client, call };
}

export function pairingFile(context: TestContext): string {
	const folder = mkdtempSync(join(tmpdir(), 'mircad-server-'));
	context.after(() => rmSync(folder, { recursive: true, force: true }));
	return join(folder, 'mcp.json');
}
