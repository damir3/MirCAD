import type { EditorRequest, SketchState } from './sketchProtocol';

type ResolveRequest = Extract<EditorRequest, { type: 'mircad:resolve' }>;
export type ResolvedSketch = { id: number; state: SketchState };

/** Solves the sketches of a part that is not open, through the sketch editor. */
export class SketchResolver {
	private readonly pending = new Map<number, { resolve(value: ResolvedSketch[]): void; reject(error: Error): void }>();

	constructor(private readonly send: (request: ResolveRequest) => void, private readonly nextRequest: () => number) {}

	resolve(sketches: ResolveRequest['sketches'], parameters: Map<string, number>): Promise<ResolvedSketch[]> {
		if (!sketches.length) return Promise.resolve([]);
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.pending.set(request, { resolve, reject });
			this.send({ type: 'mircad:resolve', request, sketches, parameters });
		});
	}

	/** Returns whether the answer was for this resolver. */
	receive(request: number, sketches: readonly ResolvedSketch[]): boolean {
		const pending = this.pending.get(request);
		if (!pending) return false;
		this.pending.delete(request);
		pending.resolve([...sketches]);
		return true;
	}

	fail(request: number, message: string): boolean {
		const pending = this.pending.get(request);
		if (!pending) return false;
		this.pending.delete(request);
		pending.reject(new Error(message));
		return true;
	}
}
