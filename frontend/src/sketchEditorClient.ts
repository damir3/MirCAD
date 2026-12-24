import type { EditorEvent, EditorRequest, ProjectionResolution, SketchBuildInput, SketchBuildReport, SketchState, SketchViewport } from './sketchProtocol';

type Reply = Extract<EditorEvent, { type: 'sketcher:projection-solved' | 'sketcher:projection-error' | 'sketcher:sketch-built' | 'sketcher:build-error' }>;
export type SketchEditorEvent = Exclude<EditorEvent, Reply>;
/** A sketch drawn from commands, with what became of them. */
export interface BuiltSketch {
	state: SketchState;
	report: SketchBuildReport;
}
export type ProjectionInput = Omit<Extract<EditorRequest, { type: 'mircad:resolve-projection' }>, 'type' | 'request'>;

export class SketchEditorClient {
	private readonly projections = new Map<number, { resolve(value: ProjectionResolution): void; reject(error: Error): void }>();
	private readonly builds = new Map<number, { resolve(value: BuiltSketch): void; reject(error: Error): void }>();

	constructor(
		private readonly frame: HTMLIFrameElement,
		private readonly nextRequest: () => number,
		private readonly host: Pick<Window, 'addEventListener' | 'location'> = window,
	) {}

	connect(onEvent: (data: SketchEditorEvent) => void, onViewport: (viewport: SketchViewport) => void): void {
		this.frame.addEventListener('sketcher:view', event => onViewport((event as CustomEvent<SketchViewport>).detail));
		this.host.addEventListener('message', ({ origin, source, data }: MessageEvent<EditorEvent>) => {
			if (origin !== this.host.location.origin || source !== this.frame.contentWindow || !data) return;
			if (data.type === 'sketcher:projection-solved' || data.type === 'sketcher:projection-error') {
				const pending = this.projections.get(data.request);
				this.projections.delete(data.request);
				if (data.type === 'sketcher:projection-solved') pending?.resolve(data);
				else pending?.reject(new Error(data.message));
				return;
			}
			if (data.type === 'sketcher:sketch-built' || data.type === 'sketcher:build-error') {
				const pending = this.builds.get(data.request);
				this.builds.delete(data.request);
				if (data.type === 'sketcher:sketch-built') pending?.resolve(data);
				else pending?.reject(new Error(data.message));
				return;
			}
			onEvent(data);
		});
	}

	send(message: Exclude<EditorRequest, { type: 'mircad:resolve-projection' | 'mircad:build-sketch' }>): void {
		this.frame.contentWindow?.postMessage(message, this.host.location.origin);
	}

	resolveProjection(input: ProjectionInput): Promise<ProjectionResolution> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			const message = { type: 'mircad:resolve-projection', request, ...input } satisfies EditorRequest;
			this.frame.contentWindow?.postMessage(message, this.host.location.origin);
			this.projections.set(request, { resolve, reject });
		});
	}

	/** Draws a sketch apart from the one on screen. */
	buildSketch(input: SketchBuildInput): Promise<BuiltSketch> {
		return new Promise((resolve, reject) => {
			const request = this.nextRequest();
			this.builds.set(request, { resolve, reject });
			this.frame.contentWindow?.postMessage({ type: 'mircad:build-sketch', request, ...input } satisfies EditorRequest, this.host.location.origin);
		});
	}

	load(): void {
		this.frame.src = './sketcher/';
	}
}
