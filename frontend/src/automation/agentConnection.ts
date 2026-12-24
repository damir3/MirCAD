import {
	agentCloseCodes, AgentError, agentProtocolVersion, connectionCode, readConnectionCode,
	type AgentErrorCode, type ConnectionCode, type ServerMessage, type TabMessage,
} from './protocol';

/** `waiting` is after the connection was lost, until it is back or the user disconnects. */
export type AgentConnectionState = 'off' | 'connecting' | 'connected' | 'waiting';

type Socket = Pick<WebSocket, 'send' | 'close' | 'readyState' | 'onopen' | 'onmessage' | 'onclose'>;

interface ConnectionOptions {
	/** `signal` aborts when nobody waits for the answer, or the user disconnects the agent. */
	execute(command: string, params: unknown, signal: AbortSignal): Promise<unknown>;
	changed(state: AgentConnectionState): void;
	/** The process turned the tab away: trying again with this code is no use. */
	refused(message: string): void;
	/** Keeps the code while the tab is open, so that it connects again after a reload. */
	storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
	open?(url: string): Socket;
	schedule?(run: () => void, delay: number): () => void;
}

const storageKey = 'mircad-agent';
const socketOpen = 1;
const firstRetry = 1000;
const slowestRetry = 30_000;

const refusals: Record<number, string> = {
	[agentCloseCodes.badToken]: 'The agent refused the connection code. Ask it for a new one.',
	[agentCloseCodes.badProtocol]: 'The agent’s MirCAD server is of another version. Update or rebuild it.',
};

/** The tab's side of the connection to an agent. It connects only with a code that the user accepted. */
export class AgentConnection {
	private current: AgentConnectionState = 'off';
	private code: ConnectionCode | undefined;
	private socket: Socket | undefined;
	private retry = firstRetry;
	private cancelRetry: (() => void) | undefined;
	private readonly running = new Map<number, AbortController>();

	constructor(private readonly options: ConnectionOptions) {}

	get state(): AgentConnectionState { return this.current; }

	/** Connect again as before the page was reloaded. */
	resume(): void {
		const code = readConnectionCode(this.options.storage?.getItem(storageKey) ?? '');
		if (code) this.connect(code);
	}

	connect(code: ConnectionCode): void {
		this.drop();
		this.code = code;
		this.retry = firstRetry;
		this.options.storage?.setItem(storageKey, connectionCode(code));
		this.open('connecting');
	}

	disconnect(): void {
		this.drop();
		this.code = undefined;
		this.options.storage?.removeItem(storageKey);
		this.set('off');
	}

	/** The user turned to this tab. */
	focus(): void {
		if (this.current === 'connected') this.send({ type: 'focus' });
		else if (this.current === 'waiting') this.open('waiting');
	}

	private set(state: AgentConnectionState): void {
		if (state === this.current) return;
		this.current = state;
		this.options.changed(state);
	}

	private drop(): void {
		this.cancelRetry?.();
		this.cancelRetry = undefined;
		const { socket } = this;
		this.socket = undefined;
		this.abortAll();
		socket?.close();
	}

	private abortAll(): void {
		for (const controller of this.running.values()) controller.abort();
		this.running.clear();
	}

	private open(state: 'connecting' | 'waiting'): void {
		const { code } = this;
		if (!code) return;
		this.drop();
		this.set(state);
		let socket: Socket;
		try {
			socket = (this.options.open ?? (url => new WebSocket(url)))(`ws://127.0.0.1:${code.port}/`);
		} catch {
			this.later();
			return;
		}
		this.socket = socket;
		socket.onopen = () => {
			if (this.socket === socket) this.send({ type: 'hello', protocol: agentProtocolVersion, token: code.token });
		};
		socket.onmessage = ({ data }: MessageEvent) => {
			if (this.socket === socket) this.receive(socket, data);
		};
		socket.onclose = ({ code: reason }: CloseEvent) => {
			if (this.socket !== socket) return;
			this.socket = undefined;
			this.abortAll();
			const refusal = refusals[reason];
			if (refusal) {
				this.disconnect();
				this.options.refused(refusal);
			} else {
				this.later();
			}
		};
	}

	private later(): void {
		this.set('waiting');
		const schedule = this.options.schedule ?? ((run, delay) => {
			const timer = setTimeout(run, delay);
			return () => clearTimeout(timer);
		});
		this.cancelRetry = schedule(() => this.open('waiting'), this.retry);
		this.retry = Math.min(this.retry * 2, slowestRetry);
	}

	private receive(socket: Socket, data: unknown): void {
		let message: ServerMessage;
		try {
			message = JSON.parse(String(data)) as ServerMessage;
		} catch {
			return;
		}
		if (message?.type === 'welcome') {
			this.retry = firstRetry;
			this.set('connected');
		} else if (message?.type === 'request' && this.current === 'connected') {
			void this.answer(socket, message.id, message.command, message.params);
		} else if (message?.type === 'cancel') {
			this.running.get(message.id)?.abort();
		}
	}

	private async answer(socket: Socket, id: number, command: string, params: unknown): Promise<void> {
		let reply: TabMessage;
		const controller = new AbortController();
		this.running.set(id, controller);
		try {
			reply = { type: 'result', id, result: await this.options.execute(command, params, controller.signal) };
		} catch (error) {
			const code: AgentErrorCode = error instanceof AgentError ? error.code : 'failed';
			reply = { type: 'error', id, code, message: error instanceof Error ? error.message : String(error),
				...(error instanceof AgentError && error.details ? { details: error.details } : {}) };
		}
		if (this.running.get(id) === controller) this.running.delete(id);
		// The answer belongs to the connection that asked.
		if (this.socket === socket) this.send(reply);
	}

	private send(message: TabMessage): void {
		if (this.socket?.readyState === socketOpen) this.socket.send(JSON.stringify(message));
	}
}
