import type { Point3 } from '../modelProtocol';
import { arcSweep, moveLength } from './pathMath';
import type { ToolMove } from './toolpath';

/** What the time of a program depends on besides its moves. */
export interface MachineSpeeds {
	/** How fast it moves between cuts, in mm/min. */
	rapid: number;
	/** In mm/s². */
	acceleration: number;
	/** How long a change of the tool takes, in seconds. */
	toolChange: number;
}

/** About what a hobby machine does, for setups without a machine of their own. */
export const usualMachine: MachineSpeeds = { rapid: 3000, acceleration: 300, toolChange: 30 };

/** How far from a corner the tool may pass when it does not stop there, in mm, as controls have it. */
const cornerDeviation = 0.02;

type Direction = Point3;

/** The directions that a move starts and ends in. */
function directions(from: Point3, move: ToolMove, length: number): [Direction, Direction] {
	const rise = (move.z - from[2]) / length;
	if (move.kind !== 'arc') {
		const way: Direction = [(move.x - from[0]) / length, (move.y - from[1]) / length, rise];
		return [way, way];
	}
	const [cx, cy] = move.center, turn = Math.sign(arcSweep(from, move)) || 1;
	const along = (x: number, y: number): Direction => {
		const radius = Math.hypot(x - cx, y - cy) || 1, level = Math.sqrt(Math.max(0, 1 - rise * rise));
		return [-(y - cy) / radius * turn * level, (x - cx) / radius * turn * level, rise];
	};
	return [along(from[0], from[1]), along(move.x, move.y)];
}

/** How fast the tool may pass from one direction into another, in mm/s. */
function cornerSpeed(a: Direction, b: Direction, acceleration: number): number {
	const straight = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	if (straight > 0.99999) return Infinity;
	if (straight < -0.99999) return 0;
	const half = Math.sqrt((1 + straight) / 2);
	return Math.sqrt(acceleration * cornerDeviation * half / (1 - half));
}

/** How long a move of a length takes that starts and ends at some speeds and has a greatest one. */
function moveTime(length: number, start: number, end: number, top: number, acceleration: number): number {
	const peak = Math.min(top, Math.sqrt((2 * acceleration * length + start * start + end * end) / 2));
	const ramps = (2 * peak * peak - start * start - end * end) / (2 * acceleration);
	return (2 * peak - start - end) / acceleration + Math.max(0, length - ramps) / peak;
}

/**
 * How long each move takes, in seconds. The machine speeds up and slows down evenly, and passes corners as
 * fast as they allow. A move that `starts` says nothing for begins nowhere, and takes no time.
 */
export function moveTimes(moves: readonly ToolMove[], { rapid, acceleration }: MachineSpeeds = usualMachine, starts = (index: number): boolean => index > 0): Float64Array {
	const times = new Float64Array(moves.length);
	const lengths = new Float64Array(moves.length), tops = new Float64Array(moves.length);
	/** The greatest speed at the start of each move, and of one more where everything stands still. */
	const speeds = new Float64Array(moves.length + 1);
	let last: Direction | undefined, lastTop = 0;
	moves.forEach((move, index) => {
		const before = moves[index - 1];
		if (!before || !starts(index)) {
			last = undefined;
			return;
		}
		const from: Point3 = [before.x, before.y, before.z], length = lengths[index] = moveLength(from, move);
		if (length < 1e-9) {
			// The speed at a move without a length is that of the next.
			speeds[index] = last ? lastTop : 0;
			tops[index] = lastTop;
			return;
		}
		const [start, end] = directions(from, move, length);
		let top = (move.kind === 'rapid' ? rapid : Math.min(move.feed, rapid)) / 60;
		if (move.kind === 'arc') top = Math.min(top, Math.sqrt(acceleration * Math.hypot(from[0] - move.center[0], from[1] - move.center[1])));
		tops[index] = top;
		speeds[index] = last ? Math.min(top, lastTop, cornerSpeed(last, start, acceleration)) : 0;
		[last, lastTop] = [end, top];
	});
	const reach = (speed: number, index: number) => Math.sqrt(speed * speed + 2 * acceleration * lengths[index]);
	for (let index = moves.length - 1; index >= 0; index--) speeds[index] = Math.min(speeds[index], reach(speeds[index + 1], index));
	for (let index = 0; index < moves.length; index++) speeds[index + 1] = Math.min(speeds[index + 1], reach(speeds[index], index));
	for (let index = 0; index < moves.length; index++) {
		if (lengths[index] >= 1e-9) times[index] = moveTime(lengths[index], speeds[index], speeds[index + 1], tops[index], acceleration);
	}
	return times;
}

/** A length of time such as "25 s", "4 min" or "1 h 20 min". */
export function timeText(seconds: number): string {
	if (seconds < 59.5) return `${Math.max(seconds > 0 ? 1 : 0, Math.round(seconds))} s`;
	const minutes = Math.round(seconds / 60);
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** A place in time such as "4:05" or "1:20:00". */
export function clockText(seconds: number): string {
	const whole = Math.floor(seconds + 1e-6), two = (value: number) => String(value).padStart(2, '0');
	const [hours, minutes] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60];
	return hours ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`;
}
