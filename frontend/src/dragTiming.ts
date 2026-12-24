type Part = 'solve' | 'move';

const summary = (values: number[]) => {
	const sorted = values.slice().sort((a, b) => a - b);
	const at = (part: number) => (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] ?? 0).toFixed(1);
	return `median ${at(0.5)}, 95% ${at(0.95)}, longest ${at(1)} ms`;
};

/**
 * Where the time of a component drag goes, told in the console of a development build when it ends:
 * between frames, in solving, and in moving altogether, which is solving, the panels and drawing.
 * Frames far longer than moving wait for the graphics card.
 */
class DragTiming {
	private readonly on = Boolean(import.meta.env?.DEV);
	private times: Record<Part | 'frame', number[]> = { frame: [], solve: [], move: [] };
	private frame = 0;

	begin(): void {
		if (!this.on || this.frame) return;
		this.times = { frame: [], solve: [], move: [] };
		let last: number | undefined;
		const tick = (now: number) => {
			if (last !== undefined) this.times.frame.push(now - last);
			last = now;
			this.frame = requestAnimationFrame(tick);
		};
		this.frame = requestAnimationFrame(tick);
	}

	time<T>(part: Part, run: () => T): T {
		if (!this.frame) return run();
		const start = performance.now();
		try {
			return run();
		} finally {
			this.times[part].push(performance.now() - start);
		}
	}

	end(): void {
		if (!this.frame) return;
		cancelAnimationFrame(this.frame);
		this.frame = 0;
		const { frame, solve, move } = this.times;
		if (move.length) console.info(`Drag, ${move.length} moves\n  frames: ${summary(frame)}\n  solving: ${summary(solve)}\n  moving altogether: ${summary(move)}`);
	}
}

export const dragTiming = new DragTiming();
