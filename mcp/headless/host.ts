import { headlessSketcher } from 'mircad:sketcher';
import startKernel, * as bindings from 'mircad:sketcher-kernel';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Worker as Thread } from 'node:worker_threads';
import { HeadlessDocument } from '../../frontend/src/automation/headless';
import { AgentError, type AgentCommandName, type AgentCommands } from '../../frontend/src/automation/protocol';
import { ModelWorkerClient } from '../../frontend/src/modelWorkerClient';
import type { CommandHost, RequestOptions } from '../src/host';

/** A thread of Node as the page's worker. */
function asWorker(thread: Thread): Worker {
	const worker = {
		onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
		onerror: undefined as ((event: { message: string; preventDefault(): void }) => void) | undefined,
		postMessage: (message: unknown, transfer?: ArrayBuffer[]) => thread.postMessage(message, transfer),
		terminate: () => void thread.terminate(),
	};
	thread.on('message', data => worker.onmessage?.({ data }));
	thread.on('error', error => worker.onerror?.({ message: error instanceof Error ? error.message : String(error), preventDefault() {} }));
	return worker as unknown as Worker;
}

/** MirCAD without a browser: the document is in this process, and the kernel on a thread of its own. */
export function startHeadless(log: (message: string) => void): CommandHost {
	const thread = new Thread(new URL('./modelWorker.mjs', import.meta.url));
	let requests = 0;
	const kernel = new ModelWorkerClient(asWorker(thread), () => ++requests);
	kernel.connect(() => {}, () => {});
	const sketcher = headlessSketcher(async () => {
		await startKernel({ module_or_path: await readFile(new URL('./sketcher.wasm', import.meta.url)) });
		return bindings;
	});
	/** They do not keep the server running, and a thread of one that nobody listens to any more ends with it. */
	const milling = (file: string) => () => {
		const thread = new Thread(new URL(file, import.meta.url));
		thread.unref();
		return asWorker(thread);
	};
	const document = new HeadlessDocument({
		cam: { startPaths: milling('./camWorker.mjs'), startSimulation: milling('./simWorker.mjs') }, kernel, sketcher, run: randomBytes(3).toString('hex'),
	});

	let stopped: AgentError | undefined;
	const waiting = new Set<(error: AgentError) => void>();
	const stop = (reason: string) => {
		if (stopped) return;
		stopped = new AgentError('unavailable', reason);
		log(reason);
		for (const reject of waiting) reject(stopped);
	};
	thread.once('error', error => stop(`The modeling kernel stopped, and the changes that are in no file are lost. Start this server again. ${error instanceof Error ? error.message : String(error)}`));

	return {
		request<Name extends AgentCommandName>(command: Name, params: AgentCommands[Name]['params'], { timeout = 30_000, signal }: RequestOptions = {}): Promise<AgentCommands[Name]['result']> {
			if (stopped) return Promise.reject(stopped);
			if (signal?.aborted) return Promise.reject(new AgentError('failed', 'Cancelled.'));
			return new Promise((resolve, reject) => {
				const work = new AbortController();
				const finish = () => {
					clearTimeout(timer);
					signal?.removeEventListener('abort', cancel);
					waiting.delete(fail);
				};
				const fail = (error: Error) => {
					finish();
					reject(error);
					work.abort();
				};
				const cancel = () => fail(new AgentError('failed', 'Cancelled.'));
				const timer = setTimeout(() => fail(new AgentError('timeout', `MirCAD did not finish within ${timeout / 1000} s. After an edit, get_status tells by the version whether it was made.`)), timeout);
				signal?.addEventListener('abort', cancel, { once: true });
				waiting.add(fail);
				document.run(command, params, work.signal).then(result => {
					finish();
					resolve(result as AgentCommands[Name]['result']);
				}, fail);
			});
		},
		saved: version => document.saved(version),
		async close() {
			if (document.documents.history.dirty) log('The document had changes that were in no file.');
			stop('The server is closing.');
			await thread.terminate();
		},
	};
}
