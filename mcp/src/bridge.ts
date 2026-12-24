import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
	agentCloseCodes, AgentError, agentProtocolVersion, maxFileSize, type AgentCommandName, type AgentCommands, type ConnectionCode, type ServerMessage, type TabMessage,
} from '../../frontend/src/automation/protocol';

import type { CommandHost, RequestOptions, TabConnection } from './host';

export interface BridgeOptions extends ConnectionCode {
	/** The origins a MirCAD tab may have. Any page in the browser can reach this port. */
	origins: readonly string[];
	log?(message: string): void;
	/** How long a new connection may take to say hello, and how often to check that tabs are there. */
	helloTimeout?: number;
	pingInterval?: number;
	/** How long a command waits for a tab that was here a moment ago: it connects again by itself. */
	returnTimeout?: number;
}

interface Pending {
	tab: Tab;
	resolve(value: unknown): void;
	reject(error: Error): void;
}

interface Tab {
	socket: WebSocket;
	/** Pings without an answer. */
	missed: number;
}

const loopback = '127.0.0.1';
/** A busy computer may miss one. */
const missedPings = 3;
/** For how long a tab that went away counts as one that will be back. */
const recently = 60_000;
/** A file in base64, and what is said about it. */
const maxMessage = Math.ceil(maxFileSize / 3) * 4 + 1024 ** 2;

function sameToken(a: string, b: string): boolean {
	const digest = (text: string) => createHash('sha256').update(text).digest();
	return timingSafeEqual(digest(a), digest(b));
}

/** Waits for MirCAD tabs on a local port and passes commands to the one used last. */
export class TabBridge implements CommandHost, TabConnection {
	/** The tabs that said hello, the one used last at the end. */
	private readonly tabs: Tab[] = [];
	private readonly pending = new Map<number, Pending>();
	private readonly server: Server;
	private readonly sockets: WebSocketServer;
	private nextId = 1;
	private leftAt = -Infinity;
	private readonly arrivals = new Set<() => void>();
	private pings: ReturnType<typeof setInterval> | undefined;

	private constructor(private readonly options: BridgeOptions) {
		this.sockets = new WebSocketServer({ noServer: true, maxPayload: maxMessage });
		this.server = createServer((_request, response) => {
			response.writeHead(426, { 'Content-Type': 'text/plain' }).end('MirCAD connects here over a WebSocket.\n');
		});
		this.server.on('upgrade', (request, socket, head) => {
			const refusal = this.refusal(request);
			if (refusal) {
				this.log(`Refused a connection: ${refusal}`);
				socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
				return;
			}
			this.sockets.handleUpgrade(request, socket, head, connected => this.greet(connected));
		});
	}

	/** Listens on the given port, or on a free one when it is 0 or another program has it. */
	static async start(options: BridgeOptions): Promise<TabBridge> {
		const bridge = new TabBridge(options);
		try {
			await bridge.listen(options.port);
		} catch (error) {
			if (!options.port || !['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
			bridge.log(`Port ${options.port} is taken; using another one.`);
			await bridge.listen(0);
		}
		return bridge;
	}

	get port(): number { return (this.server.address() as AddressInfo).port; }
	get code(): ConnectionCode { return { port: this.port, token: this.options.token }; }
	get connectedTabs(): number { return this.tabs.length; }

	/** Runs a command in the tab used last. */
	async request<Name extends AgentCommandName>(command: Name, params: AgentCommands[Name]['params'], options: RequestOptions = {}): Promise<AgentCommands[Name]['result']> {
		if (!this.tabs.length && performance.now() - this.leftAt < recently) await this.arrival(options.signal);
		return this.ask(command, params, options);
	}

	/** Waits a little for a tab. */
	private arrival(signal?: AbortSignal): Promise<void> {
		return new Promise(resolve => {
			const done = () => {
				clearTimeout(timer);
				this.arrivals.delete(done);
				signal?.removeEventListener('abort', done);
				resolve();
			};
			const timer = setTimeout(done, this.options.returnTimeout ?? 5000);
			signal?.addEventListener('abort', done, { once: true });
			this.arrivals.add(done);
		});
	}

	private ask<Name extends AgentCommandName>(
		command: Name, params: AgentCommands[Name]['params'], { timeout = 30_000, signal }: RequestOptions,
	): Promise<AgentCommands[Name]['result']> {
		const tab = this.tabs.at(-1);
		if (!tab) return Promise.reject(new AgentError('not_connected', 'No MirCAD tab is connected.'));
		if (signal?.aborted) return Promise.reject(new AgentError('failed', 'Cancelled.'));
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			const finish = () => {
				clearTimeout(timer);
				signal?.removeEventListener('abort', cancel);
				this.pending.delete(id);
			};
			const entry: Pending = {
				tab,
				resolve: value => { finish(); resolve(value as AgentCommands[Name]['result']); },
				reject: error => { finish(); reject(error); },
			};
			const giveUp = (error: AgentError) => {
				entry.reject(error);
				this.send(tab.socket, { type: 'cancel', id });
			};
			const cancel = () => giveUp(new AgentError('failed', 'Cancelled.'));
			const timer = setTimeout(() => giveUp(new AgentError('timeout',
				`MirCAD did not answer within ${timeout / 1000} s. It may be busy with a long build. After an edit, get_status tells by the version whether it was made.`)), timeout);
			signal?.addEventListener('abort', cancel, { once: true });
			this.pending.set(id, entry);
			this.send(tab.socket, { type: 'request', id, command, params });
		});
	}

	async close(): Promise<void> {
		clearInterval(this.pings);
		for (const done of this.arrivals) done();
		for (const { reject } of [...this.pending.values()]) reject(new AgentError('not_connected', 'The server is closing.'));
		for (const socket of this.sockets.clients) socket.terminate();
		await new Promise<void>(resolve => {
			this.server.close(() => resolve());
			this.server.closeAllConnections();
		});
	}

	private listen(port: number): Promise<void> {
		return new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(port, loopback, () => {
				this.server.off('error', reject);
				this.pings = setInterval(() => this.checkTabs(), this.options.pingInterval ?? 30_000);
				this.pings.unref();
				resolve();
			});
		});
	}

	/** Why a connection is not from a MirCAD tab. Checking the host stops a site whose name was pointed at this computer. */
	private refusal({ headers }: IncomingMessage): string | undefined {
		if (headers.host !== `${loopback}:${this.port}`) return `host ${headers.host}`;
		if (!headers.origin || !this.options.origins.includes(headers.origin)) return `origin ${headers.origin}`;
	}

	private greet(socket: WebSocket): void {
		const timer = setTimeout(() => socket.close(agentCloseCodes.badToken, 'No hello'), this.options.helloTimeout ?? 10_000);
		socket.on('error', error => this.log(`Connection error: ${error.message}`));
		socket.once('close', () => clearTimeout(timer));
		socket.once('message', data => {
			clearTimeout(timer);
			const hello = this.read(data);
			if (hello?.type !== 'hello' || typeof hello.token !== 'string' || !sameToken(hello.token, this.options.token)) {
				this.log('Refused a connection: wrong token');
				socket.close(agentCloseCodes.badToken, 'Wrong connection code');
				return;
			}
			if (hello.protocol !== agentProtocolVersion) {
				this.log(`Refused a connection: protocol ${hello.protocol}, not ${agentProtocolVersion}`);
				socket.close(agentCloseCodes.badProtocol, 'Other version');
				return;
			}
			this.accept(socket);
		});
	}

	private accept(socket: WebSocket): void {
		const tab: Tab = { socket, missed: 0 };
		this.tabs.push(tab);
		this.log(`A tab connected (${this.tabs.length} now).`);
		socket.on('pong', () => { tab.missed = 0; });
		socket.on('message', data => this.receive(tab, this.read(data)));
		socket.on('close', () => {
			this.tabs.splice(this.tabs.indexOf(tab), 1);
			this.leftAt = performance.now();
			this.log(`A tab disconnected (${this.tabs.length} left).`);
			for (const entry of [...this.pending.values()]) {
				if (entry.tab === tab) entry.reject(new AgentError('not_connected', 'The MirCAD tab closed or disconnected before it answered.'));
			}
		});
		this.send(socket, { type: 'welcome' });
		for (const done of this.arrivals) done();
	}

	private receive(tab: Tab, message: TabMessage | undefined): void {
		if (message?.type === 'focus') {
			this.tabs.splice(this.tabs.indexOf(tab), 1);
			this.tabs.push(tab);
			return;
		}
		if (message?.type !== 'result' && message?.type !== 'error') return;
		const entry = this.pending.get(message.id);
		if (entry?.tab !== tab) return;
		if (message.type === 'result') entry.resolve(message.result);
		else entry.reject(new AgentError(message.code, message.message, message.details));
	}

	private read(data: RawData): TabMessage | undefined {
		try {
			const message = JSON.parse(data.toString()) as unknown;
			return message && typeof message === 'object' ? message as TabMessage : undefined;
		} catch {
			return undefined;
		}
	}

	private checkTabs(): void {
		for (const { socket, missed } of this.tabs) if (missed >= missedPings) socket.terminate();
		for (const tab of this.tabs) {
			tab.missed++;
			tab.socket.ping();
		}
	}

	private send(socket: WebSocket, message: ServerMessage): void {
		socket.send(JSON.stringify(message));
	}

	/** Never logs a token. */
	private log(message: string): void {
		this.options.log?.(message);
	}
}
