import { Matrix4, Quaternion, Vector3 } from 'three';
import { isRotation, jointDofs, linkChain, linkedValues, type Dof, type Joint, type MotionLink } from './assembly';

export const positionTolerance = 1e-3;
export const angleTolerance = 1e-4;

export type Values = ReadonlyMap<number, Joint['values']>;

/** A joint, or a rigid group's tie, between two components. */
export interface LoopEdge {
	from: number;
	to: number;
	joint?: Joint;
	/** to = from · result, with the joint at `values`. */
	place(values: Joint['values'] | undefined): Matrix4;
}

export interface LoopInput {
	joints: readonly Joint[];
	motionLinks: readonly MotionLink[];
	edges: readonly LoopEdge[];
	/** Where the grounded components stand: loops close through the ground too. */
	grounded: ReadonlyMap<number, Matrix4>;
	/** Joint values with motion links applied. */
	values: Map<number, Joint['values']>;
	/** Joints whose values stay as given. */
	held: ReadonlySet<number>;
	/** Values to start from in place of `values`: those shown last. */
	guess?: Values;
}

export interface LoopResult {
	values: Map<number, Joint['values']>;
	/** Joints whose values were free to change to close their loops. */
	solved: Set<number>;
	/** Joints on loops that do not close. */
	open: Set<number>;
}

/** A degree of freedom a loop moves, in the solver's units (radians or mm), and where it may go. */
export interface Unknown {
	joint: number;
	dof: Dof;
	/** Solver units per degree or mm. */
	scale: number;
	min: number;
	max: number;
}

/** How many mm a radian of misfit counts as, so turns and shifts weigh alike. */
export const lengthScale = 100;
/** Misfit below this needs no solving, so saved values stay as they are; solving goes on to a tighter one. */
const closedEnough = 1e-6;
const closedTight = 1e-9;
/** The largest change of a held value followed in one go, in degrees or mm, once a direct try fails. */
const stepSize = 5;
const ground = Number.MIN_SAFE_INTEGER;

/**
 * Edges that share loops, as groups of indices: the graph's biconnected blocks of two edges or
 * more. Loops that only meet at one component, such as the ground, do not depend on each other.
 */
function loopBlocks(edges: readonly { from: number; to: number }[]): number[][] {
	const adjacent = new Map<number, { to: number; edge: number }[]>();
	const add = (from: number, to: number, edge: number) => {
		const list = adjacent.get(from);
		if (list) list.push({ to, edge });
		else adjacent.set(from, [{ to, edge }]);
	};
	edges.forEach(({ from, to }, edge) => {
		add(from, to, edge);
		add(to, from, edge);
	});
	const order = new Map<number, number>(), low = new Map<number, number>();
	const blocks: number[][] = [];
	const pending: number[] = [];
	for (const start of adjacent.keys()) {
		if (order.has(start)) continue;
		order.set(start, order.size);
		low.set(start, order.get(start)!);
		const stack = [{ node: start, via: -1, next: 0 }];
		while (stack.length) {
			const top = stack[stack.length - 1];
			const step = adjacent.get(top.node)![top.next++];
			if (step) {
				if (step.edge === top.via) continue;
				const seen = order.get(step.to);
				if (seen === undefined) {
					pending.push(step.edge);
					order.set(step.to, order.size);
					low.set(step.to, order.get(step.to)!);
					stack.push({ node: step.to, via: step.edge, next: 0 });
				} else if (seen < order.get(top.node)!) {
					pending.push(step.edge);
					low.set(top.node, Math.min(low.get(top.node)!, seen));
				}
				continue;
			}
			stack.pop();
			const parent = stack[stack.length - 1];
			if (!parent) continue;
			low.set(parent.node, Math.min(low.get(parent.node)!, low.get(top.node)!));
			if (low.get(top.node)! < order.get(parent.node)!) continue;
			const block = pending.splice(pending.indexOf(top.via));
			if (block.length > 1) blocks.push(block);
		}
	}
	return blocks;
}

/** x for a · x = b, by elimination with pivoting; undefined when a is singular. */
function solveLinear(a: number[][], b: number[]): number[] | undefined {
	const n = b.length;
	const m = a.map((row, index) => [...row, b[index]]);
	for (let column = 0; column < n; column++) {
		let pivot = column;
		for (let row = column + 1; row < n; row++) if (Math.abs(m[row][column]) > Math.abs(m[pivot][column])) pivot = row;
		if (Math.abs(m[pivot][column]) < 1e-300) return;
		[m[column], m[pivot]] = [m[pivot], m[column]];
		for (let row = column + 1; row < n; row++) {
			const factor = m[row][column] / m[column][column];
			if (factor === 0) continue;
			for (let k = column; k <= n; k++) m[row][k] -= factor * m[column][k];
		}
	}
	const x = new Array<number>(n).fill(0);
	for (let row = n - 1; row >= 0; row--) {
		let sum = m[row][n];
		for (let k = row + 1; k < n; k++) sum -= m[row][k] * x[k];
		x[row] = sum / m[row][row];
	}
	return x;
}

export const largest = (values: readonly number[]) => values.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((sum, value, index) => sum + value * b[index], 0);

/**
 * Values near `start` that bring `misfit` to zero, by damped least squares: the damping keeps each
 * step small, so a mechanism that can move moves as little as it must.
 */
function leastSquares(misfit: (x: number[]) => number[], start: number[], bounds: readonly Unknown[]): { x: number[]; r: number[] } {
	const clamp = (x: number[]) => x.map((value, index) => Math.min(bounds[index].max, Math.max(bounds[index].min, value)));
	let x = clamp(start);
	let r = misfit(x);
	if (!x.length || largest(r) <= closedEnough) return { x, r };
	let cost = dot(r, r);
	let damping = 1e-3;
	const h = 1e-7;
	for (let iteration = 0; iteration < 40 && largest(r) > closedTight; iteration++) {
		const columns = x.map((_, j) => {
			const moved = x.slice();
			moved[j] += h;
			return misfit(moved).map((value, i) => (value - r[i]) / h);
		});
		const normal = columns.map(a => columns.map(b => dot(a, b)));
		const gradient = columns.map(a => -dot(a, r));
		const scale = Math.max(1e-12, ...normal.map((row, index) => row[index]));
		let improved = false;
		for (; damping < 1e10; damping *= 4) {
			const step = solveLinear(normal.map((row, i) => row.map((value, j) => i === j ? value + damping * scale : value)), gradient);
			if (!step) continue;
			const next = clamp(x.map((value, index) => value + step[index]));
			const nextR = misfit(next);
			const nextCost = dot(nextR, nextR);
			if (nextCost >= cost) continue;
			x = next;
			r = nextR;
			cost = nextCost;
			damping = Math.max(1e-12, damping / 3);
			improved = true;
			break;
		}
		if (!improved) break;
	}
	return { x, r };
}

/** Add how far `placed` is from `target`: the shift in mm, then the turn as a rotation vector weighed by `lengthScale`. */
export function addMisfit(target: Matrix4, placed: Matrix4, out: number[]): void {
	const pa = new Vector3(), pb = new Vector3(), qa = new Quaternion(), qb = new Quaternion(), scale = new Vector3();
	target.decompose(pa, qa, scale);
	placed.decompose(pb, qb, scale);
	const turn = qa.invert().multiply(qb);
	if (turn.w < 0) turn.set(-turn.x, -turn.y, -turn.z, -turn.w);
	const sine = Math.hypot(turn.x, turn.y, turn.z);
	const factor = lengthScale * (sine > 1e-12 ? 2 * Math.atan2(sine, turn.w) / sine : 2);
	out.push(pb.x - pa.x, pb.y - pa.y, pb.z - pa.z, turn.x * factor, turn.y * factor, turn.z * factor);
}

/** Whether every misfit is within the tolerances. */
function fits(r: readonly number[]): boolean {
	for (let index = 0; index < r.length; index += 6) {
		if (Math.hypot(r[index], r[index + 1], r[index + 2]) > positionTolerance) return false;
		if (Math.hypot(r[index + 3], r[index + 4], r[index + 5]) / lengthScale > angleTolerance) return false;
	}
	return true;
}

/** Where a block's components stand at given joint values, and the misfit of its loops: spanning trees from its grounded components, and what closes them. */
export function blockPlacement(edges: readonly LoopEdge[], grounded: ReadonlyMap<number, Matrix4>): (values: Values) => { poses: Map<number, Matrix4>; misfit: number[] } {
	interface Step { edge: number; from: number; to: number; forward: boolean }
	const adjacent = new Map<number, Step[]>();
	edges.forEach(({ from, to }, edge) => {
		adjacent.set(from, [...adjacent.get(from) ?? [], { edge, from, to, forward: true }]);
		adjacent.set(to, [...adjacent.get(to) ?? [], { edge, from: to, to: from, forward: false }]);
	});
	const starts = [...adjacent.keys()].filter(id => grounded.has(id));
	const placed = new Set(starts), followed = new Set<number>(), queue = [...starts];
	const tree: Step[] = [], closing: Step[] = [];
	const spread = () => {
		for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
			for (const step of adjacent.get(node)!) {
				if (followed.has(step.edge)) continue;
				followed.add(step.edge);
				if (placed.has(step.to)) closing.push(step);
				else {
					placed.add(step.to);
					tree.push(step);
					queue.push(step.to);
				}
			}
		}
	};
	spread();
	// Loops held by nothing close the same way wherever they stand.
	for (const id of adjacent.keys()) {
		if (placed.has(id)) continue;
		starts.push(id);
		placed.add(id);
		queue.push(id);
		spread();
	}
	return values => {
		const poses = new Map(starts.map(id => [id, grounded.get(id) ?? new Matrix4()]));
		const follow = ({ edge, from, forward }: Step) => {
			const matrix = edges[edge].place(values.get(edges[edge].joint?.id ?? NaN));
			return poses.get(from)!.clone().multiply(forward ? matrix : matrix.invert());
		};
		for (const step of tree) poses.set(step.to, follow(step));
		const r: number[] = [];
		for (const step of closing) addMisfit(poses.get(step.to)!, follow(step), r);
		return { poses, misfit: r };
	};
}

/** The edges that share loops, together with those of loops that motion links make close with them. */
export function closedBlocks({ edges, grounded, motionLinks }: Pick<LoopInput, 'edges' | 'grounded' | 'motionLinks'>): LoopEdge[][] {
	const ties = [...grounded.keys()].map(to => ({ from: ground, to }));
	let blocks = loopBlocks([...edges, ...ties]).map(block => block.filter(index => index < edges.length).map(index => edges[index]));

	// A motion link between two loops makes them close together.
	for (const link of motionLinks) {
		const head = linkChain(motionLinks, link.driven).at(-1)!.ref.joint;
		const [first, ...rest] = blocks.filter(block => block.some(edge => edge.joint && (edge.joint.id === head || edge.joint.id === link.driven.joint)));
		if (rest.length) blocks = [...blocks.filter(block => block !== first && !rest.includes(block)), [first, ...rest].flat()];
	}
	return blocks;
}

/**
 * Close the loops joints make: the free degrees of freedom of the joints on each loop move, as
 * little as they must, until it closes. Held joints, values expressions set and values motion
 * links drive stay as given. A loop that cannot close keeps the values it starts from.
 */
export function closeLoops(input: LoopInput): LoopResult {
	const { joints, motionLinks, grounded, held, guess } = input;
	const result: LoopResult = { values: input.values, solved: new Set(), open: new Set() };
	const blocks = closedBlocks(input);
	if (!blocks.length) return result;

	const driven = new Set(motionLinks.map(link => `${link.driven.joint}:${link.driven.dof}`));
	for (const block of blocks) {
		const onLoop = block.flatMap(edge => edge.joint ?? []);
		const unknowns = onLoop.filter(joint => !held.has(joint.id)).flatMap(joint => jointDofs(joint.type, joint.axis)
			.filter(dof => joint.expressions?.[dof] === undefined && !driven.has(`${joint.id}:${dof}`))
			.map((dof): Unknown => {
				const scale = isRotation(dof) ? Math.PI / 180 : 1;
				const limit = joint.limits?.[dof];
				return { joint: joint.id, dof, scale, min: (limit?.min ?? -Infinity) * scale, max: (limit?.max ?? Infinity) * scale };
			}));
		const base = result.values;
		const place = blockPlacement(block, grounded);
		const initial = unknowns.map(({ joint, dof }) => guess?.get(joint)?.[dof] ?? base.get(joint)?.[dof] ?? 0);
		const start = unknowns.map(({ scale }, index) => initial[index] * scale);
		// What did not move keeps its value to the last digit, not turned to radians and back.
		const valuesAt = (x: readonly number[], from: Values) => {
			const next = new Map(from);
			for (const id of new Set(unknowns.map(unknown => unknown.joint))) next.set(id, { ...from.get(id) });
			unknowns.forEach((unknown, index) => next.get(unknown.joint)![unknown.dof] = x[index] === start[index] ? initial[index] : x[index] / unknown.scale);
			return motionLinks.length ? linkedValues(joints, motionLinks, next) : next;
		};
		const close = (x: number[], from: Values) => leastSquares(at => place(valuesAt(at, from)).misfit, x, unknowns);
		let { x, r } = close(start, base);

		if (!fits(r) && guess && unknowns.length) {
			// What is given on the loop, or drives it through motion links, may have moved far since the guess: follow it there in steps.
			const free = new Set(unknowns.map(({ joint, dof }) => `${joint}:${dof}`));
			const moved = new Map<string, { id: number; dof: Dof; from: number; by: number; most: number }>();
			for (const joint of onLoop) for (const own of jointDofs(joint.type, joint.axis)) {
				const { ref: { joint: id, dof }, scale } = linkChain(motionLinks, { joint: joint.id, dof: own }).at(-1)!;
				const then = guess.get(id), now = base.get(id), key = `${id}:${dof}`;
				if (free.has(key) || !then || !now) continue;
				const by = (now[dof] ?? 0) - (then[dof] ?? 0);
				moved.set(key, { id, dof, from: then[dof] ?? 0, by, most: Math.max(moved.get(key)?.most ?? 0, Math.abs(by * scale)) });
			}
			const count = Math.min(72, Math.ceil(largest([...moved.values()].map(entry => entry.most)) / stepSize));
			let at = start;
			for (let step = 1; count > 1 && step <= count; step++) {
				const between = new Map(base);
				for (const { id, dof, from, by } of moved.values()) between.set(id, { ...between.get(id), [dof]: from + by * step / count });
				const next = close(at, between);
				if (!fits(next.r)) break;
				at = next.x;
				if (step === count) ({ x, r } = next);
			}
		}
		for (const { joint } of unknowns) result.solved.add(joint);
		const closed = fits(r);
		if (!closed) for (const joint of onLoop) result.open.add(joint.id);
		if (unknowns.length) result.values = valuesAt(closed ? x : start, base);
	}
	return result;
}
