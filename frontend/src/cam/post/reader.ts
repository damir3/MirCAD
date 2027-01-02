import type { Point3 } from '../../modelProtocol';
import { arcSweep, moveLength } from '../pathMath';
import type { ToolMove } from '../toolpath';

/** A move that a program makes, and the line that it is from. */
export type ReadMove = ToolMove & {
	line: number;
	/** The tool in the spindle, if the program says so. */
	tool?: number;
	/** The speed of the spindle in rpm: 0 while it stands still. */
	speed: number;
	/** Where the tool was before is not known: it was changed, or went to a place of the machine. */
	fresh?: true;
};

export interface ReadProblem {
	line: number;
	text: string;
	/** It was passed over, and changes nothing in where the tool goes. */
	harmless?: true;
}

export interface ReadComment {
	line: number;
	text: string;
	/** There is nothing else in its line. */
	alone: boolean;
}

export interface ReadProgram {
	/** In the coordinates of the work offset, in mm. */
	moves: ReadMove[];
	/** What could not be read, or would do something else than it says. */
	problems: ReadProblem[];
	/** The work offsets that are used. */
	offsets: number[];
	program?: number;
	/** Whether it ends with M2 or M30. */
	ended: boolean;
	comments: ReadComment[];
	/** The unit that the program says it is in, if it does. */
	unit?: 'mm' | 'inch';
	/** Whether it says what the centers of its arcs are measured from. */
	saysCenters: boolean;
}

export interface ReadOptions {
	/** How far over the last depth a peck starts again, and how far up a chip is broken. It is a setting of the control. */
	pecking?: number;
	/**
	 * The program is from elsewhere. What is wrong with it is told, and the rest of it is read as well as it can be.
	 * Without this nothing is made up, so that a program written here passes only if it says all that it has to.
	 */
	foreign?: boolean;
	/** Until the program says otherwise. */
	unit?: 'mm' | 'inch';
	centers?: 'relative' | 'absolute';
}

/** More moves than this are not kept. */
export const mostMoves = 2_000_000;
/** How deep subprograms may call each other, and how many lines are gone through, so that one that calls itself ends. */
const deepest = 10, mostLines = 5_000_000;
/** A feed for cuts that have none, in mm/min. */
const spareFeed = 100;
/** How far the lines that stand for an arc may be from it, in mm. */
const chord = 0.002;

type FeedMode = 'minute' | 'inverse' | 'turn';

interface Word { letter: string; value: number; text: string }

/** Codes that are read past: they change nothing in the moves of a program in mm with one tool at a time. */
const quiet = new Set(['G17', 'G40', 'G49', 'G54.1', 'G61', 'G64', 'G80', 'G94', 'G98', 'G99', 'G91.1']);
/** These too, in programs from elsewhere: modes that are off anyway, and how hard the control tries to keep to the path. */
const quietElsewhere = new Set(['G9', 'G15', 'G50', 'G61.1', 'G69', 'G97']);
/** Settings of a control, whose words are no places. */
const settings = new Set([5.1, 8, 187]);
const cycles = new Set([73, 81, 82, 83, 84, 85, 89]), cyclesElsewhere = new Set([...cycles, 74, 76, 86]);
/** What a cycle does on the way up: in the others it is a rapid move. */
const feedsUp = new Set([74, 84, 85, 89]);

/** For codes that change where the tool goes in a way that is not followed. */
const missing: Record<string, string> = {
	G5: 'G5 cuts along a spline, which MirCAD does not read.',
	G10: 'G10 changes the offsets of the control. MirCAD does not follow that.',
	G12: 'G12 mills a round pocket by a cycle of the control, which MirCAD does not read.',
	G13: 'G13 mills a round pocket by a cycle of the control, which MirCAD does not read.',
	G16: 'G16 gives places by an angle and a radius, which MirCAD does not read.',
	G31: 'G31 moves until a probe touches, and MirCAD cannot tell where that is.',
	G33: 'G33 cuts a thread with the spindle, which MirCAD does not read.',
	'G38.2': 'G38 moves until a probe touches, and MirCAD cannot tell where that is.',
	'G38.3': 'G38 moves until a probe touches, and MirCAD cannot tell where that is.',
	G41: 'G41 shifts the path by the radius that is set in the control. MirCAD shows the path without it.',
	G42: 'G42 shifts the path by the radius that is set in the control. MirCAD shows the path without it.',
	G51: 'G51 scales or mirrors the program, which MirCAD does not do.',
	G65: 'G65 calls a macro, which MirCAD does not read.',
	G66: 'G66 calls a macro, which MirCAD does not read.',
	G68: 'G68 turns the program, which MirCAD does not do.',
	G87: 'G87 bores from below, which MirCAD does not read.',
	G88: 'G88 waits for the operator in a hole, which MirCAD does not read.',
};

/** The words of a block without its comments, or what is wrong with it. */
function words(line: string): Word[] | string {
	const text = line.replace(/\([^()]*\)/g, ' ').replace(/;.*$/, '').replace(/\s+/g, '').toUpperCase();
	if (/[()]/.test(text)) return 'A comment is not closed.';
	const found: Word[] = [];
	let at = 0;
	for (const match of text.matchAll(/([A-Z])([+-]?(?:\d+\.?\d*|\.\d+))/g)) {
		if (match.index !== at) break;
		at += match[0].length;
		found.push({ letter: match[1], value: Number(match[2]), text: match[0] });
	}
	return at === text.length ? found : `“${text.slice(at, at + 20)}” is not G-code that MirCAD reads.`;
}

/** What is wrong with a line that has no words, in the same words for all lines of a kind. */
function unreadable(line: string, text: string): string {
	if (/[#[\]]|^\s*(?:N\d+\s*)?(?:IF|WHILE|GOTO|DO\s*\d|END\s*\d|O\s*[\d<][^\s]*\s*(?:SUB|ENDSUB|CALL|IF|ELSE|ENDIF|WHILE|ENDWHILE|DO|REPEAT|ENDREPEAT|RETURN))\b/i.test(line)) return 'Variables, conditions and calculations are not read.';
	return line.trim().startsWith('$') ? 'Commands of GRBL that start with $ are not read.' : text;
}

/** The comments of a line. */
function commentsOf(line: string, number: number): ReadComment[] {
	if (!line.includes('(') && !line.includes(';')) return [];
	const found: string[] = [];
	const rest = line.replace(/\(([^()]*)\)|;(.*)$/g, (_all, round: string | undefined, after: string | undefined) => {
		const text = (round ?? after ?? '').trim();
		if (text) found.push(text);
		return ' ';
	}).replace(/^\s*(?:N\d+\s*)?/i, '');
	return found.map(text => ({ line: number, text, alone: !rest.trim() }));
}

/** The axes of an arc's plane and the one across it. G2 turns from the second to the first, as it is seen from above the third. */
const planes: Record<number, readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2]> = { 17: [0, 1, 2], 18: [2, 0, 1], 19: [1, 2, 0] };

/**
 * Reads a program back to the moves it makes. It knows nothing of how programs are written here, so that it can tell
 * when one is written wrong.
 */
export function readProgram(text: string, { pecking = 0.5, foreign = false, unit = 'mm', centers: usualCenters = 'relative' }: ReadOptions = {}): ReadProgram {
	const moves: ReadMove[] = [], problems: ReadProblem[] = [], offsets = new Set<number>(), comments: ReadComment[] = [];
	const place: [number, number, number] = [0, 0, 0], known = [false, false, false];
	let program: number | undefined, ended = false, line = 0, said: 'mm' | 'inch' | undefined, saysCenters = false;
	let motion: number | undefined, absolute = true, units = unit === 'inch' ? 25.4 : 1, centers = usualCenters, toTop = true, plane = 17;
	let feed = 0, feeds: FeedMode = 'minute', speed = 0, turning = 0, next: number | undefined, tool: number | undefined, operation = 0;
	/** What a cycle keeps from one hole to the next. */
	let cycle: { z?: number; r?: number; q?: number; level: number } | undefined;
	/** The code for moves before the cycles, which Fanuc goes on with after them. */
	let usual: number | undefined;
	/** The next move starts from nowhere known. */
	let fresh = true;
	/** How far the zero of the program is moved by G92, and by G52. */
	const moved: [number, number, number] = [0, 0, 0], local: [number, number, number] = [0, 0, 0];
	const zero = (axis: number) => moved[axis] + local[axis];
	/** As high as the tool has been. */
	let highest = 0;
	const canned = foreign ? cyclesElsewhere : cycles;
	/** Without M6, as on many routers, T alone says which tool it is. */
	const changes = !foreign || /M0?6(?!\d)/i.test(text);

	const problem = (text: string, harmless = false) => { if (problems.length < 200 || foreign) problems.push({ line, text, ...(harmless ? { harmless } : {}) }); };
	const lose = (axes: readonly number[]) => {
		for (const axis of axes) known[axis] = false;
		fresh = true;
	};
	const push = (move: ToolMove) => {
		moves.push({ ...move, line, speed: turning ? speed : 0, ...(tool === undefined ? {} : { tool }), ...(fresh ? { fresh } : {}) });
		fresh = false;
		[place[0], place[1], place[2]] = [move.x, move.y, move.z];
		highest = Math.max(highest, move.z);
	};
	const rapid = (x: number, y: number, z: number) => push({ kind: 'rapid', x, y, z, operation });
	const cut = (x: number, y: number, z: number) => push({ kind: 'line', x, y, z, feed: feedFor(() => moveLength(place, { kind: 'rapid', x, y, z, operation })), operation });
	/** In mm/min, whatever the program gives it in. */
	const feedFor = (length: () => number): number => {
		const perMinute = feeds === 'inverse' ? feed * length() : feeds === 'turn' ? feed * speed : feed;
		return perMinute > 0 || !foreign ? perMinute : spareFeed;
	};
	const needsFeed = () => { if (!feed) problem(foreign ? `There is no feed. ${spareFeed} mm/min is taken.` : 'There is no feed.'); };
	/** Whether the tool is somewhere to start a cut from. In a program from elsewhere it is where it was last, or above that. */
	const starts = (text: string): boolean => {
		if (known.every(Boolean)) return true;
		if (!foreign) {
			problem(text);
			return false;
		}
		problem('It does not say where the tool is when a cut starts. It is taken to be above the place where it was last.');
		const [x, y, z] = [place[0], place[1], known[2] ? place[2] : Math.max(place[2], highest)];
		known.fill(true);
		rapid(x, y, z);
		return true;
	};

	const drill = (code: number, x: number, y: number, { z, r, q, level }: { z: number; r: number; q?: number; level: number }) => {
		const back = toTop ? Math.max(level, r) : r;
		if (place[2] < r) rapid(place[0], place[1], r);
		rapid(x, y, place[2]);
		rapid(x, y, r);
		if (code === 73 || code === 83) {
			if (!q || q <= 0) {
				problem(`G${code} needs the depth of a peck, Q.`);
				if (!foreign) return;
			} else {
				const gap = Math.min(pecking, q / 2);
				for (let depth = r - q; depth > z + 1e-6 && moves.length < mostMoves; depth -= q) {
					cut(x, y, depth);
					if (code === 83) rapid(x, y, r);
					rapid(x, y, depth + gap);
				}
			}
		}
		cut(x, y, z);
		if (feedsUp.has(code)) cut(x, y, r);
		rapid(x, y, back);
	};

	/** An arc as lines: for one that stands upright, or whose ends are not as far from its center. */
	const chopped = (to: Point3, center: readonly [number, number], clockwise: boolean, [u, v, w]: readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2], along: number) => {
		const from: Point3 = [...place], [cu, cv] = center;
		const flat = { kind: 'arc', x: to[u], y: to[v], z: to[w], feed: 1, center, clockwise, operation: 0 } as const;
		const sweep = arcSweep([from[u], from[v], from[w]], flat), start = Math.atan2(from[v] - cv, from[u] - cu);
		const [first, last] = [Math.hypot(from[u] - cu, from[v] - cv), Math.hypot(to[u] - cu, to[v] - cv)];
		const steps = Math.max(1, Math.ceil(Math.abs(sweep) / (2 * Math.acos(Math.max(0, 1 - chord / Math.max(first, last, chord))))));
		for (let step = 1; step <= steps; step++) {
			const share = step / steps, angle = start + sweep * share, radius = first + (last - first) * share, at: [number, number, number] = [0, 0, 0];
			at[u] = cu + radius * Math.cos(angle);
			at[v] = cv + radius * Math.sin(angle);
			at[w] = from[w] + (to[w] - from[w]) * share;
			const [x, y, z] = step === steps ? to : at;
			push({ kind: 'line', x, y, z, feed: along, operation });
		}
	};

	const lines = text.split(/\r\n|\r|\n/);
	/** Where subprograms start, by O and by N. Looked for when the first one is called. */
	let places: { programs: Map<number, number>; labels: Map<number, number> } | undefined;
	const calls: { back: number; start: number; left: number }[] = [];
	const call = (order: number, value: Map<string, number>, at: number): number | undefined => {
		if (!places) {
			places = { programs: new Map(), labels: new Map() };
			for (const [index, raw] of lines.entries()) {
				const program = /^\s*[O:]\s*(\d+)/i.exec(raw), label = /^\s*N\s*(\d+)/i.exec(raw);
				if (program) places.programs.set(Number(program[1]), index);
				if (label && !places.labels.has(Number(label[1]))) places.labels.set(Number(label[1]), index);
			}
		}
		let wanted = value.get('P'), count = value.get('L') ?? 1;
		if (wanted === undefined) return void problem(`M${order} does not say what it calls.`);
		const among = order === 97 ? places.labels : places.programs;
		// Older controls have the count before the last four digits.
		if (order === 98 && !among.has(wanted) && wanted > 9999 && !value.has('L')) [wanted, count] = [wanted % 10000, Math.floor(wanted / 10000)];
		const start = among.get(wanted);
		if (start === undefined) return void problem(`It calls ${order === 97 ? 'N' : 'O'}${wanted}, which is not in the file.`);
		if (calls.length >= deepest) return void problem('The subprograms call each other too deep.');
		if (count < 1) return undefined;
		calls.push({ back: at, start: start + 1, left: count - 1 });
		return start + 1;
	};
	let counted = 0;

	for (let at = 0; at < lines.length;) {
		const raw = lines[at++];
		line = at;
		if (foreign && (moves.length >= mostMoves || counted++ >= mostLines)) {
			problem('The program is too long. The rest of it is left out.');
			break;
		}
		const trimmed = raw.trim();
		// The program is over at the second percent sign.
		if (trimmed.startsWith('%')) {
			if (moves.length || ended) break;
			continue;
		}
		if (!trimmed) continue;
		if (!calls.length && !ended) for (const comment of commentsOf(trimmed, line)) comments.push(comment);
		let block = words(trimmed.replace(/^\//, ''));
		if (foreign && typeof block === 'string') {
			// A number of a program may have a colon, and a line a sum to check it by.
			const other = words(trimmed.replace(/^\//, '').replace(/^:(?=\d)/, 'O').replace(/\*\d+\s*$/, ''));
			block = typeof other === 'string' ? unreadable(trimmed.replace(/\([^()]*\)/g, ' ').replace(/;.*$/, ''), other) : other;
		}
		if (typeof block === 'string') {
			problem(block);
			continue;
		}
		if (!block.length) continue;
		const named = block.find(({ letter }) => letter === 'O')?.value;
		if (ended) {
			if (foreign && (places || named !== undefined)) break;
			problem('There is more after the end of the program.');
			break;
		}
		if (foreign && named !== undefined && program !== undefined && !calls.length) {
			if (!places) problem('There are several programs in the file. Only the first is played.');
			break;
		}
		const value = new Map<string, number>(), codes: number[] = [], orders: number[] = [];
		for (const { letter, value: number, text: word } of block) {
			if (letter === 'G') codes.push(number);
			else if (letter === 'M') orders.push(number);
			else if (letter === 'N') continue;
			else if (letter === 'O') program ??= number;
			else if (foreign && 'ABC'.includes(letter)) problem(`The rotary axis ${letter} is not followed.`);
			else if (!'XYZIJKRQPFSTHLD'.includes(letter)) { if (!codes.some(code => settings.has(code))) problem(foreign ? `${letter} is not known.` : `${word} is not known.`); }
			else if (value.has(letter)) problem(`${letter} is there twice.`);
			else value.set(letter, number);
		}
		let machine = false, home = false, dwell = false, setting = false, shift: 'G52' | 'G92' | undefined;
		const chosen: number[] = [];
		for (const code of codes) {
			if (code === 0 || code === 1 || code === 2 || code === 3 || canned.has(code)) chosen.push(code);
			else if (code === 20 || code === 21) {
				units = code === 20 ? 25.4 : 1;
				said ??= code === 20 ? 'inch' : 'mm';
			} else if (code === 90 || code === 91) absolute = code === 90;
			else if (code === 90.1 || code === 91.1) {
				centers = code === 90.1 ? 'absolute' : 'relative';
				saysCenters = true;
			} else if (code === 98 || code === 99) toTop = code === 98;
			else if (code === 53) machine = true;
			else if (code === 28 || code === 30) home = true;
			else if (code === 4) dwell = true;
			else if (code === 43) setting = true;
			else if (code === 80) [motion, cycle] = [foreign ? usual : undefined, undefined];
			else if (Number.isInteger(code) && code >= 54 && code <= 59) {
				// The same place has other coordinates now.
				if (!offsets.has(code) && offsets.size) lose([0, 1, 2]);
				offsets.add(code);
			} else if (foreign && (code === 17 || code === 18 || code === 19)) plane = code;
			else if (foreign && (code === 93 || code === 94 || code === 95)) {
				// A feed in another unit is another feed.
				const other: FeedMode = code === 93 ? 'inverse' : code === 94 ? 'minute' : 'turn';
				if (other !== feeds) feed = 0;
				feeds = other;
			} else if (foreign && (code === 52 || code === 92)) shift = `G${code}`;
			else if (foreign && (code === 92.1 || code === 92.2)) moved.fill(0);
			else if (foreign && code === 43.1) setting = dwell = true;
			else if (foreign && settings.has(code)) dwell = true;
			else if (foreign && quietElsewhere.has(`G${code}`)) continue;
			else if (foreign && missing[`G${code}`]) {
				problem(missing[`G${code}`]);
				// What else is in the block is no place to go to.
				if (code !== 41 && code !== 42 && code !== 16) dwell = true;
			} else if (!quiet.has(`G${code}`)) problem(`G${code} is not known.`);
		}
		if (chosen.length > 1) problem(`${chosen.map(code => `G${code}`).join(' and ')} cannot be in one block.`);
		if (chosen.length) {
			motion = chosen[0];
			if (!canned.has(motion)) [cycle, usual] = [undefined, motion];
		}
		// Per turn and per minute it is a length, and of a whole block a number of times in a minute.
		if (value.has('F')) feed = value.get('F')! * (feeds === 'inverse' ? 1 : units);
		else if (feeds === 'inverse' && motion !== 0) feed = 0;
		if (value.has('S')) speed = value.get('S')!;
		if (value.has('T')) {
			next = value.get('T');
			if (!changes) tool = next;
		}
		let stop = false, jump: number | undefined;
		for (const order of orders) {
			if (order === 3 || order === 4) {
				turning = order;
				if (order === 4) problem('M4 turns the spindle backwards.', true);
			} else if (order === 5) turning = 0;
			else if (order === 6) {
				if (next === undefined) problem('M6 has no tool to change to.');
				tool = next;
				turning = 0;
				stop = true;
			} else if (order === 0 || order === 1) fresh = true;
			else if (order === 2 || order === 30) ended = true;
			else if (foreign && (order === 97 || order === 98)) jump = call(order, value, at);
			else if (foreign && order === 99) {
				const last = calls.at(-1);
				if (!last) ended = true;
				else if (last.left > 0) {
					last.left--;
					jump = last.start;
				} else jump = calls.pop()!.back;
			} else if (order !== 7 && order !== 8 && order !== 9 && order !== 29) problem(foreign ? `M${order} is not known. It was passed over.` : `M${order} is not known.`, true);
		}
		if (jump !== undefined) at = jump;
		if (stop) lose([0, 1, 2]);
		if (setting && dwell) lose([2]);
		if (dwell || orders.includes(98) || orders.includes(97)) continue;
		const axes = ['X', 'Y', 'Z'].map(letter => value.get(letter));
		const namedAxes = [0, 1, 2].filter(axis => axes[axis] !== undefined);
		if (shift) {
			for (const axis of namedAxes) {
				const given = axes[axis]! * units;
				if (shift === 'G52') local[axis] = given;
				else if (known[axis]) moved[axis] = place[axis] - local[axis] - given;
				else {
					// The operator has put the tool there, so this is where the zero of the setup is.
					[moved[axis], place[axis], known[axis]] = [0, given + local[axis], true];
					problem('G92 puts the zero where the tool stands. It is taken as the zero of the setup.', true);
				}
			}
			continue;
		}
		if (home) {
			lose(namedAxes.length ? namedAxes : [0, 1, 2]);
			continue;
		}
		if (machine) {
			if (motion !== 0 && motion !== 1) problem('G53 needs G0 or G1.');
			lose(namedAxes);
			continue;
		}
		if (setting && !namedAxes.length) lose([2]);
		const centered = value.has('I') || value.has('J') || value.has('R') || (foreign && value.has('K'));
		if (!namedAxes.length && !(centered && (motion === 2 || motion === 3))) continue;
		if (motion === undefined) {
			problem('There are coordinates, but no code for a move.');
			continue;
		}
		const to = place.map((from, axis) => axes[axis] === undefined ? from : axes[axis]! * units + (absolute ? zero(axis) : from)) as [number, number, number];
		if (canned.has(motion)) {
			if (!starts('The cycle starts from a place that is not known.')) continue;
			if (foreign && plane !== 17) {
				problem('Cycles are read in the XY plane only.');
				continue;
			}
			if (!absolute && !foreign) {
				problem('Cycles in G91 are not read.');
				continue;
			}
			cycle ??= { level: place[2] };
			// In G91, R counts from where the cycle starts, and Z from R.
			if (value.has('R')) cycle.r = value.get('R')! * units + (absolute ? zero(2) : cycle.level);
			if (value.has('Z')) cycle.z = absolute ? to[2] : (cycle.r ?? cycle.level) + axes[2]! * units;
			if (value.has('Q')) cycle.q = value.get('Q')! * units;
			if (cycle.z === undefined || cycle.r === undefined) problem('The cycle needs Z and R.');
			else if (cycle.z > cycle.r) problem('The cycle ends over its start.');
			else {
				if (!feed) {
					needsFeed();
					if (!foreign) continue;
				}
				const count = absolute ? 1 : Math.min(1000, value.get('L') ?? value.get('K') ?? 1);
				const [stepX, stepY] = [to[0] - place[0], to[1] - place[1]];
				for (let hole = 0; hole < count; hole++) drill(motion, absolute ? to[0] : place[0] + stepX, absolute ? to[1] : place[1] + stepY, { ...cycle, z: cycle.z, r: cycle.r });
			}
			continue;
		}
		if (motion === 0) {
			for (const axis of namedAxes) {
				if (!absolute && !known[axis]) problem('G91 starts from a place that is not known.');
				known[axis] = true;
			}
			if (known.every(Boolean)) rapid(...to);
			else for (const axis of namedAxes) place[axis] = to[axis];
			continue;
		}
		const before: Point3 = [...place];
		if (!starts('A cut starts from a place that is not known.')) continue;
		// Axes that the block does not name stay where the tool was taken to be.
		for (const axis of [0, 1, 2] as const) if (axes[axis] === undefined) to[axis] = place[axis];
			else if (!absolute) to[axis] += place[axis] - before[axis];
		needsFeed();
		if (motion === 1) {
			cut(...to);
			continue;
		}
		const [u, v, w] = planes[plane], names = ['I', 'J', 'K'] as const;
		if (value.has(names[w])) problem(foreign ? `An arc has ${names[w]}, which is not in its plane. It was passed over.` : 'Arcs are read in the XY plane only.');
		const clockwise = motion === 2;
		/** Why there is no such arc. The tool still gets to its end, so that the rest is in its place. */
		const wrong = (text: string) => {
			problem(foreign ? `${text} A straight line is shown.` : text);
			if (foreign) cut(...to);
		};
		let center: [number, number];
		if (value.has('R')) {
			const radius = value.get('R')! * units, [dx, dy] = [to[u] - place[u], to[v] - place[v]], length = Math.hypot(dx, dy);
			if (length < 1e-9 || length > 2 * Math.abs(radius) + 0.002) {
				wrong('No arc of this radius goes there.');
				continue;
			}
			const high = Math.sqrt(Math.max(0, radius * radius - length * length / 4)) * (clockwise === radius > 0 ? -1 : 1);
			center = [place[u] + dx / 2 - dy / length * high, place[v] + dy / 2 + dx / length * high];
		} else {
			center = [u, v].map(axis => {
				const given = value.get(names[axis]);
				return given === undefined ? place[axis] : given * units + (centers === 'absolute' ? zero(axis) : place[axis]);
			}) as [number, number];
		}
		const start = Math.hypot(place[u] - center[0], place[v] - center[1]), end = Math.hypot(to[u] - center[0], to[v] - center[1]);
		// As GRBL and LinuxCNC have it.
		if (start < 1e-9 || (Math.abs(start - end) > 0.005 && Math.abs(start - end) > start * 0.001)) {
			wrong('The arc does not end on its circle.');
			continue;
		}
		const more = value.has('P') ? Math.round(value.get('P')!) - 1 : 0;
		if (more > 0 && !foreign) problem('Arcs of several turns are not read.');
		const turns = foreign ? Math.min(1000, Math.max(0, more)) : 0, from: Point3 = [...place];
		const arc = { kind: 'arc', x: to[u], y: to[v], z: to[w], feed: 1, center, clockwise, operation } as const, flat: Point3 = [from[u], from[v], from[w]];
		const sweep = Math.abs(arcSweep(flat, arc)), whole = sweep + turns * 2 * Math.PI;
		const along = feedFor(() => Math.hypot(whole * start, to[w] - from[w]));
		const upright = plane !== 17 || Math.abs(start - end) > 0.005;
		for (let turn = 1; turn <= turns + 1; turn++) {
			// Whole turns come back to where the arc starts, each a part of the way up or down.
			const last = turn > turns, goal: [number, number, number] = [...last ? to : from];
			if (!last) goal[w] = from[w] + (to[w] - from[w]) * turn * 2 * Math.PI / whole;
			if (upright) chopped(goal, center, clockwise, [u, v, w], along);
			else push({ kind: 'arc', x: goal[0], y: goal[1], z: goal[2], feed: along, center, clockwise, operation });
		}
	}
	return { moves, problems, offsets: [...offsets], ...(program === undefined ? {} : { program }), ended, comments, ...(said ? { unit: said } : {}), saysCenters };
}
