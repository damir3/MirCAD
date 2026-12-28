import type { NestInput, NestLayout } from './nesting';

/** Lays parts out in a worker of its own. Only the last question gets an answer. */
export class NestRunner {
	private worker: Worker | undefined;
	private asked: { resolve(layout: NestLayout | undefined): void } | undefined;

	/** The worker starts with the first question: most documents have no nests. */
	constructor(private readonly start: () => Worker) {}

	/** The layout, or nothing when another question came before the answer. */
	run(input: NestInput): Promise<NestLayout | undefined> {
		this.cancel();
		return new Promise((resolve, reject) => {
			this.asked = { resolve };
			this.worker ??= this.start();
			this.worker.onmessage = ({ data }: MessageEvent<NestLayout>) => {
				this.asked = undefined;
				resolve(data);
			};
			this.worker.onerror = event => {
				event.preventDefault();
				this.asked = undefined;
				this.stop();
				reject(new Error('The parts could not be laid out.'));
			};
			this.worker.postMessage(input);
		});
	}

	/** Gives up the layout being made, which may take seconds. */
	cancel(): void {
		if (!this.asked) return;
		this.stop();
		this.asked.resolve(undefined);
		this.asked = undefined;
	}

	private stop(): void {
		this.worker?.terminate();
		this.worker = undefined;
	}
}
