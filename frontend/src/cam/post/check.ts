import type { Point3 } from '../../modelProtocol';
import { arcSweep, moveLength, placeOnMove } from '../pathMath';
import type { ToolMove } from '../toolpath';
import type { ReadMove, ReadProgram } from './reader';
import { squareRapid, type PostOperation } from './writer';

/** How far a program may pass from the toolpath it was written from, in mm. */
export const postTolerance = 0.002;
const tiny = 3 * postTolerance;

export interface ExpectedOperation extends Pick<PostOperation, 'name' | 'speed' | 'moves'> {
	/** The number of its tool, when the program changes tools by number. */
	tool?: number;
	/** Another tool was there before, so how the tool comes to its first place does not matter. */
	fresh: boolean;
}

const placeOf = ({ x, y, z }: ToolMove): Point3 => [x, y, z];
const apart = (a: Point3, b: Point3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Put rapid moves that go on in the same direction together, and leave out those that go nowhere. */
function joined<T extends ToolMove>(moves: readonly T[], start?: Point3): T[] {
	const out: T[] = [];
	let from = start, before = start;
	for (const move of moves) {
		const to = placeOf(move);
		if (from && move.kind !== 'arc' && apart(from, to) < 1e-9 && !('fresh' in move)) continue;
		const last = out.at(-1);
		if (from && before && last?.kind === 'rapid' && move.kind === 'rapid' && !('fresh' in move)) {
			const [a, b] = [apart(before, from), apart(from, to)];
			if (a > 0 && Math.abs(a + b - apart(before, to)) < 1e-7) {
				out[out.length - 1] = { ...move, ...('fresh' in last ? { fresh: true } : {}) };
				from = to;
				continue;
			}
		}
		[before, from] = [from, to];
		out.push(move);
	}
	return out;
}

/** How far a place is from a move. `about` is how much of the move is done there, which tells the laps of an arc apart. */
function offMove(start: Point3, move: ToolMove, place: Point3, about: number): number {
	const clamped = (share: number) => apart(place, placeOnMove(start, move, Math.min(1, Math.max(0, share))));
	if (move.kind !== 'arc') {
		const way = [move.x - start[0], move.y - start[1], move.z - start[2]], square = way[0] ** 2 + way[1] ** 2 + way[2] ** 2;
		return clamped(square > 0 ? (way[0] * (place[0] - start[0]) + way[1] * (place[1] - start[1]) + way[2] * (place[2] - start[2])) / square : 1);
	}
	const sweep = arcSweep(start, move), [cx, cy] = move.center, turn = 2 * Math.PI;
	const angle = (Math.atan2(place[1] - cy, place[0] - cx) - Math.atan2(start[1] - cy, start[0] - cx)) * Math.sign(sweep), whole = Math.abs(sweep);
	const share = (angle + Math.round((about * whole - angle) / turn) * turn) / whole;
	// On a steep helix the height tells more of the place than the angle.
	const rise = move.z - start[2], flat = (Math.hypot(start[0] - cx, start[1] - cy) * whole) ** 2;
	return clamped((flat * share + rise * (place[2] - start[2])) / (flat + rise * rise));
}

/** The moves of an operation as they are written: up before over, and over before down. */
function written(moves: readonly ToolMove[], from: Point3 | undefined): ToolMove[] {
	let last = from;
	return moves.flatMap(move => {
		const to = placeOf(move), steps = last && move.kind === 'rapid' ? squareRapid(last, to) : [to];
		last = to;
		return steps.map(([x, y, z]) => ({ ...move, x, y, z }));
	});
}

/** How far a program is from its toolpaths, at most, or the first thing that it does otherwise. */
export type Comparison = { off: number } | { problem: string };

/**
 * Compare what a program does with the toolpaths it was made from: every move, its feed, the speed of the spindle and
 * the tool.
 */
export function compareProgram(operations: readonly ExpectedOperation[], { moves, problems, ended, offsets }: ReadProgram, offset: number): Comparison {
	if (problems.length) return { problem: `Line ${problems[0].line}: ${problems[0].text}` };
	if (!ended) return { problem: 'The program has no end.' };
	if (offsets.length !== 1 || offsets[0] !== offset) return { problem: `The program is not in G${offset}.` };
	const read = joined(moves);
	/** The next move of the program, where that starts, and where the toolpath is. */
	let at = 0, from: Point3 = [0, 0, 0], place: Point3 | undefined, worst = 0;
	for (const { name, speed, tool, moves: own, fresh } of operations) {
		const wrong = (text: string): Comparison => ({ problem: `${name}${read[at] ? `, line ${read[at].line}` : ''}: ${text}` });
		const wrongTool = () => tool !== undefined && read[at].tool !== tool ? wrong(`the tool is T${read[at].tool ?? '?'} instead of T${tool}.`) : undefined;
		const list = joined(written(own, fresh ? undefined : place), fresh ? undefined : place);
		if (fresh) {
			place = undefined;
			const first = list.shift();
			if (!first) continue;
			// After a change of the tool it may come to its first place in steps, over the work.
			place = placeOf(first);
			while (read[at]?.kind === 'rapid' && apart(placeOf(read[at]), place) > postTolerance) at++;
			if (read[at]?.kind !== 'rapid') return wrong('the tool does not go to where it starts.');
			const other = wrongTool();
			if (other) return other;
			from = placeOf(read[at++]);
		}
		for (const move of list) {
			const start = place!, to = placeOf(move), length = moveLength(start, move);
			place = to;
			/** Shorter than a few of the last digits, a move may be missing, and another may come before its turn. */
			const missing = () => length < tiny && apart(from, to) <= postTolerance;
			if (length < postTolerance && missing() && !(read[at] && apart(placeOf(read[at]), to) < apart(from, to))) continue;
			let done = 0;
			do {
				const made: ReadMove | undefined = read[at];
				if (!made) {
					if (missing()) break;
					return wrong('the program ends too early.');
				}
				if (made.fresh) return wrong('the program stops in the middle.');
				const part = moveLength(from, made);
				const other = (made.kind === 'rapid') !== (move.kind === 'rapid') ? made.kind === 'rapid' ? 'a cut is a rapid move.' : 'a rapid move is a cut.'
					: made.kind !== 'rapid' && move.kind !== 'rapid' && Math.abs(made.feed - move.feed) > 0.001 ? `the feed is ${made.feed} instead of ${move.feed}.` : undefined;
				if (other) {
					if (missing()) break;
					if (part > tiny || apart(placeOf(made), start) > tiny) return wrong(other);
					// The rest of the move before.
					from = placeOf(made);
					at++;
					continue;
				}
				if (Math.round(speed) !== made.speed) return wrong(made.speed ? `the spindle turns at ${made.speed} instead of ${Math.round(speed)} rpm.` : 'the spindle stands still.');
				const changed = wrongTool();
				if (changed) return changed;
				for (const share of [0.25, 0.5, 0.75, 1]) {
					const off = offMove(start, move, placeOnMove(from, made, share), length > 0 ? (done + part * share) / length : 1);
					worst = Math.max(worst, off);
					if (off > postTolerance) return wrong(`the tool passes ${off.toFixed(3)} mm beside the toolpath.`);
				}
				done += part;
				from = placeOf(made);
				at++;
				// A full turn is also at its end where it starts.
			} while (apart(from, to) > postTolerance || done < length * 0.75 - postTolerance);
		}
	}
	const rest = read.slice(at).find(move => move.kind !== 'rapid' && apart(placeOf(move), from) > tiny);
	return rest ? { problem: `Line ${rest.line}: there is a cut that no operation has.` } : { off: worst };
}
