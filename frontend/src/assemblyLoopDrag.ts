import { Matrix4, type Ray, Vector3 } from 'three';
import { chainLimits, drivable, frameMatrix, isRotation, jointDofs, linkChain, linkedValues, matrixPose, poseAngles, poseMatrix, type Dof, type DofRef, type Joint } from './assembly';
import type { ComponentDrag, DragInput, DragResult } from './assemblyDrag';
import { addMisfit, blockPlacement, closedBlocks, largest, lengthScale, type LoopEdge, type Unknown } from './assemblyLoops';
import { connections } from './assemblySolver';

/** How much more an open loop weighs than a grabbed point that is not under the pointer, in the choice of a step. */
const loopWeight = 1000;
/** How much a component resists shifting and turning: enough to choose among the ways to follow the pointer. */
const poseWeight = 0.01;
/** How much joints resist moving, such as a rod between two balls that could spin freely. */
const jointWeight = 1e-3;
/** The misfit of closed loops, well within what the solver takes for closed. */
const closed = 1e-5;
/** How far a joint goes in one step, in mm or in radians by `lengthScale`, so that a mechanism does not flip over. */
const longestStep = 25;
/** How far apart the places are that `wayThrough` tells. */
const wayStep = 10;
/** On how many frames a component goes over to a far place on its way. */
const tripFrames = 8;
/** Steps of a joint shorter than this do not show. */
const shortestStep = 1e-3;

const dot = (a: readonly number[], b: readonly number[]) => a.reduce((sum, value, index) => sum + value * b[index], 0);

/** Joints of a loop as numbers: what they may be, and how many mm one counts as, so that a radian weighs as much as what it moves. */
interface Range { bounds: readonly Unknown[]; units: readonly number[] }

const within = (x: readonly number[], { bounds }: Range) => x.map((value, i) => Math.min(bounds[i].max, Math.max(bounds[i].min, value)));

/** How `of` changes with each joint, in units. */
function slopes(of: (x: number[]) => number[], x: readonly number[], r: readonly number[], { units }: Range): number[][] {
	const h = 1e-6;
	return x.map((_, j) => {
		const moved = x.slice();
		moved[j] += h / units[j];
		return of(moved).map((value, i) => (value - r[i]) / h);
	});
}

/** Scalar products of all pairs of columns, `weight` times. */
function products(columns: readonly number[][], weight = 1): number[][] {
	const n = columns.length, out = columns.map(() => new Array<number>(n).fill(0));
	// A joint moves only the loops it is on: skip the zeros.
	const rows = columns.map(column => column.flatMap((value, row) => Math.abs(value) > 1e-12 ? row : []));
	for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
		const [short, a, b] = rows[i].length < rows[j].length ? [rows[i], columns[i], columns[j]] : [rows[j], columns[i], columns[j]];
		let sum = 0;
		for (const row of short) sum += a[row] * b[row];
		out[i][j] = out[j][i] = sum * weight;
	}
	return out;
}

/** x for a · x = b on the rows and columns `of` a symmetric positive matrix, by Cholesky; undefined if it is not one. */
function solveSymmetric(a: readonly number[][], b: readonly number[], of: readonly number[]): number[] | undefined {
	const n = of.length, l = new Float64Array(n * n), x = new Array<number>(n);
	for (let i = 0; i < n; i++) {
		const row = a[of[i]];
		let sum = b[i];
		for (let j = 0; j <= i; j++) {
			let value = row[of[j]];
			for (let k = 0; k < j; k++) value -= l[i * n + k] * l[j * n + k];
			if (j < i) sum -= (l[i * n + j] = value / l[j * n + j]) * x[j];
			else {
				if (!(value > 0)) return;
				l[i * n + i] = Math.sqrt(value);
				x[i] = sum / l[i * n + i];
			}
		}
	}
	for (let i = n - 1; i >= 0; i--) {
		for (let k = i + 1; k < n; k++) x[i] -= l[k * n + i] * x[k];
		x[i] /= l[i * n + i];
	}
	return x;
}

/**
 * The step, in units, to the least of a sum of squares with each joint within its bounds. It goes
 * from bound to bound: joints stop one by one as they are reached, and go free again when the
 * others would pull them back, so that a mechanism slides along its limits and does not stick.
 */
function boundedStep(normal: number[][], gradient: readonly number[], x: readonly number[], { bounds, units }: Range): number[] {
	const step = new Array<number>(x.length).fill(0);
	const all = x.map((_, i) => i);
	const lows = all.map(i => Math.min(0, (bounds[i].min - x[i]) * units[i])), highs = all.map(i => Math.max(0, (bounds[i].max - x[i]) * units[i]));
	/** Which way each joint is stopped: at its least value, at its largest, or not. */
	const stopped = all.map(i => lows[i] > -1e-9 && gradient[i] < 0 ? -1 : highs[i] < 1e-9 && gradient[i] > 0 ? 1 : 0);
	for (let round = 0; round < 4 * x.length; round++) {
		const free = all.filter(i => !stopped[i]);
		const left = all.map(i => gradient[i] - dot(normal[i], step));
		const change = free.length ? solveSymmetric(normal, free.map(i => left[i]), free) : [];
		if (!change) break;
		let part = 1, stop = -1;
		free.forEach((i, index) => {
			const by = change[index], room = by < 0 ? lows[i] - step[i] : highs[i] - step[i];
			if (Math.abs(by) > 1e-12 && room / by < part) [part, stop] = [Math.max(0, room / by), index];
		});
		free.forEach((i, index) => step[i] += part * change[index]);
		if (stop >= 0) {
			const i = free[stop];
			stopped[i] = change[stop] < 0 ? -1 : 1;
			step[i] = change[stop] < 0 ? lows[i] : highs[i];
			continue;
		}
		let most = 1e-7, back = -1;
		for (const i of all) if (stopped[i]) {
			const pull = -stopped[i] * (gradient[i] - dot(normal[i], step));
			if (pull > most) [most, back] = [pull, i];
		}
		if (back < 0) break;
		stopped[back] = 0;
	}
	return step;
}

/**
 * The nearest values that close the loops, if there are any nearby. With slopes from close by it is
 * quick, and gives up where they no longer lead there.
 */
function closeNear(misfit: (x: number[]) => number[], x: number[], range: Range, near?: readonly number[][], held?: number[][]): number[] | undefined {
	let r = misfit(x), damping = 1e-9;
	for (let iteration = 0; iteration < 8 && largest(r) > closed; iteration++) {
		const columns = near ?? slopes(misfit, x, r, range);
		const normal = held ?? products(columns);
		if (!held) normal.forEach((row, i) => row[i] += damping);
		const step = boundedStep(normal, columns.map(a => -dot(a, r)), x, range);
		const next = within(x.map((value, i) => value + step[i] / range.units[i]), range), nextR = misfit(next);
		const was = dot(r, r), is = dot(nextR, nextR);
		if (near ? !(is < 0.25 * was) : !(is < was)) {
			if (near) return;
			damping = Math.max(1e-6, damping * 1000);
			continue;
		}
		x = next;
		r = nextR;
	}
	return largest(r) <= closed ? x : undefined;
}

/**
 * Values near `x`, which closes the loops, with the least sum of squares of `goal` among those that
 * close them. Each step goes along what the loops allow, and then they are closed again. It ends
 * once a step brings the goal less than `enough` nearer, or before that when `pause` says so.
 */
function follow(
	{ goal, misfit }: { goal(x: number[]): number[]; misfit(x: number[]): number[] },
	x: number[], rest: readonly number[], range: Range, iterations: number, resist: number, enough: number,
	pause?: (x: number[]) => boolean,
): { x: number[]; paused: boolean } {
	const { units } = range;
	const pull = (at: readonly number[]) => at.map((value, i) => resist * (value - rest[i]) * units[i]);
	const costOf = (r: readonly number[], at: readonly number[]) => dot(r, r) + pull(at).reduce((sum, value) => sum + value * value, 0);
	let r = goal(x), cost = costOf(r, x);
	for (let iteration = 0; iteration < iterations; iteration++) {
		const both = (at: number[]) => [...goal(at), ...misfit(at)];
		const all = slopes(both, x, both(x), range);
		const columns = all.map(column => column.slice(0, r.length)), loops = all.map(column => column.slice(r.length));
		const back = pull(x);
		const held = products(loops), normal = products(columns);
		normal.forEach((row, i) => {
			for (let j = 0; j < row.length; j++) row[j] += loopWeight ** 2 * held[i][j];
			row[i] += resist ** 2;
			held[i][i] += 1e-9;
		});
		const step = boundedStep(normal, columns.map((a, i) => -dot(a, r) - resist * back[i]), x, range);
		let part = Math.min(1, longestStep / largest(step)), improved = false;
		for (; part * largest(step) > shortestStep; part /= 3) {
			const next = closeNear(misfit, within(x.map((value, i) => value + part * step[i] / units[i]), range), range, loops, held);
			if (!next) continue;
			const nextR = goal(next), nextCost = costOf(nextR, next);
			if (!(nextCost < cost)) continue;
			improved = Math.sqrt(cost) - Math.sqrt(nextCost) > enough;
			x = next;
			r = nextR;
			cost = nextCost;
			break;
		}
		if (!improved) break;
		if (pause?.(x)) return { x, paused: true };
	}
	return { x, paused: false };
}

/** What is left of a step when the loops with these slopes hold. */
function allowed(loops: number[][]): (step: number[]) => number[] | undefined {
	const held = products(loops, loopWeight ** 2), all = held.map((_, i) => i);
	held.forEach((row, i) => row[i]++);
	return step => solveSymmetric(held, step, all);
}

/** The way joints move together if the loops leave them only one; undefined for loops that are free in more ways, or in none. */
function onlyWay(misfit: (x: number[]) => number[], x: number[], range: Range): number[] | undefined {
	const left = allowed(slopes(misfit, x, misfit(x), range));
	const ways = x.map((_, i) => left(x.map((_, j) => i === j ? 1 : 0)));
	if (ways.some(way => !way) || Math.round(ways.reduce((sum, way, i) => sum + way![i], 0) * 10) !== 10) return;
	return ways.reduce((most, way) => largest(way!) > largest(most!) ? way : most);
}

/** How far apart joints stand, in units, where whole turns do not count. */
function apart(a: readonly number[], b: readonly number[], { units, bounds }: Range): number {
	return largest(a.map((value, i) => {
		const off = value - b[i];
		return (bounds[i].scale === 1 ? off : off - Math.round(off / (2 * Math.PI)) * 2 * Math.PI) * units[i];
	}));
}

/** All that loops with one way to move go through, in order, from `start` both ways until they come round or stop. */
function wayThrough(misfit: (x: number[]) => number[], start: number[], ahead: readonly number[], range: Range): { places: number[][]; round: boolean } {
	const { units } = range;
	const found = [start];
	for (const direction of [1, -1]) {
		let x = start, way: number[] | undefined = ahead.map(value => value * direction);
		for (let count = 1; count <= 200; count++) {
			const loops: number[][] = slopes(misfit, x, misfit(x), range);
			way = allowed(loops)(way!);
			const most = way && largest(way);
			if (!way || !most || most < 1e-9) break;
			way = way.map(value => value / most);
			const next = closeNear(misfit, within(x.map((value, i) => value + way![i] * wayStep / units[i]), range), range, loops);
			if (!next || largest(next.map((value, i) => (value - x[i]) * units[i])) < wayStep / 4) break;
			x = next;
			if (count > 2 && apart(x, start, range) < wayStep * 0.75) return { places: found, round: true };
			if (direction > 0) found.push(x);
			else found.unshift(x);
		}
	}
	return { places: found, round: false };
}

/** An edge that keeps where it was placed at the last few values: trying one joint leaves the others as they were. */
function remembered(edge: LoopEdge): LoopEdge {
	const { joint } = edge;
	if (!joint) return edge;
	const dofs = jointDofs(joint.type, joint.axis);
	const known: { at: (number | undefined)[]; matrix: Matrix4 }[] = [];
	return {
		...edge,
		place: values => {
			let index = known.findIndex(({ at }) => dofs.every((dof, i) => at[i] === values?.[dof]));
			if (index < 0) {
				if (known.length > 2) known.pop();
				known.push({ at: dofs.map(dof => values?.[dof]), matrix: edge.place(values) });
				index = known.length - 1;
			}
			// The latest first, so that the values all others are tried from stay.
			const [found] = known.splice(index, 1);
			known.unshift(found);
			return found.matrix.clone();
		},
	};
}

/**
 * Drag a component that closed loops carry, such as the platform of a hexapod: all joints of its
 * loops move together, so that the grabbed point follows the pointer as far as they let it. Of
 * the ways to do that it takes the one that shifts and turns the component least from where the
 * drag began, so pulling at its middle shifts it and pulling at its rim tilts it.
 */
export function beginLoopDrag(input: DragInput, joint: Joint, dofs: Dof[], strut: boolean): ComponentDrag | undefined {
	const { assembly, solution } = input;
	const { joints, motionLinks } = assembly;
	const { edges } = connections(assembly, input.frame);
	const fixed = new Map(assembly.occurrences.filter(entry => entry.grounded && !entry.suppressed).map(entry => [entry.id, poseMatrix(solution.poses.get(entry.id)!)]));
	const block = closedBlocks({ edges, grounded: fixed, motionLinks }).find(entry => entry.some(edge => edge.joint?.id === joint.id));
	if (!block || block.some(edge => edge.joint && solution.open.has(edge.joint.id))) return;
	const onLoop = new Set(block.flatMap(edge => edge.joint?.id ?? []));
	const members = new Set(block.flatMap(({ from, to }) => [from, to]));

	const moving = new Set(block.flatMap(({ joint: own }) => own && jointDofs(own.type, own.axis).length ? own.id : []));
	/** The component on the loop that the given one is, or is held by, and whether the loop also moves what carries that. */
	const standing = (occurrence: number) => {
		let id = occurrence, step = solution.via.get(id);
		for (; step && !members.has(id); step = solution.via.get(id)) id = step.from;
		if (!step || !members.has(id)) return;
		let carried = false;
		for (let next = solution.via.get(step.from); next; next = solution.via.get(next.from)) carried ||= next.joint !== undefined && moving.has(next.joint);
		return { id, carried };
	};
	const grip = standing(input.occurrence);
	if (!grip) return;
	const held = grip.id;
	// A lever on a pivot that stands still, or a slide on such a rail, follows the pointer by itself, also round and round.
	if (!grip.carried && joint.type !== 'ball' && joint.type !== 'planar') return;
	// Either half of a strut that stands on such a pivot moves its stroke.
	if (strut && ![joint.parent, joint.child].every(side => standing(side.occurrence)?.carried)) return;

	// What drives a joint of the loop through motion links moves in its place.
	const unknowns: Unknown[] = [], heads: DofRef[] = [];
	for (const id of onLoop) {
		const own = joints.find(entry => entry.id === id)!;
		for (const dof of jointDofs(own.type, own.axis)) {
			if (!drivable(motionLinks, { joint: id, dof })) continue;
			const { ref } = linkChain(motionLinks, { joint: id, dof }).at(-1)!;
			const head = joints.find(entry => entry.id === ref.joint);
			if (!head || head.expressions?.[ref.dof] !== undefined || heads.some(entry => entry.joint === ref.joint && entry.dof === ref.dof)) continue;
			const scale = isRotation(ref.dof) ? Math.PI / 180 : 1;
			const limit = chainLimits(joints, motionLinks, ref);
			heads.push(ref);
			unknowns.push({ joint: ref.joint, dof: ref.dof, scale, min: (limit.min ?? -Infinity) * scale, max: (limit.max ?? Infinity) * scale });
		}
	}
	if (!unknowns.length) return;
	const initial = heads.map(({ joint: id, dof }) => solution.values.get(id)?.[dof] ?? 0);
	const start = initial.map((value, i) => Math.min(unknowns[i].max, Math.max(unknowns[i].min, value * unknowns[i].scale)));
	const units = heads.map(({ dof }) => isRotation(dof) ? lengthScale : 1);
	const valuesAt = (x: readonly number[]) => {
		const next = new Map(solution.values);
		for (const { joint: id } of heads) next.set(id, { ...next.get(id) });
		heads.forEach(({ joint: id, dof }, i) => next.get(id)![dof] = x[i] === start[i] ? initial[i] : x[i] / unknowns[i].scale);
		return motionLinks.length ? linkedValues(joints, motionLinks, next) : next;
	};

	// A loop that is not grounded itself stands on the component through which the others reach it.
	const anchors = new Map([...members].filter(id => fixed.has(id)).map(id => [id, fixed.get(id)!]));
	if (!anchors.size) {
		const entry = [...members].find(id => !members.has(solution.via.get(id)?.from ?? NaN));
		if (entry === undefined) return;
		anchors.set(entry, poseMatrix(solution.poses.get(entry)!));
	}
	const placement = blockPlacement(block.map(remembered), anchors);

	// How the component stands is told at the middle of its joints, and a turn by how far it moves them.
	const pose = poseMatrix(solution.poses.get(held)!);
	const grab = new Vector3(...input.grab);
	const pins = block.flatMap(edge => [edge.joint?.parent, edge.joint?.child].flatMap(side => side?.occurrence === held
		? [new Vector3().setFromMatrixPosition(pose.clone().multiply(frameMatrix(input.frame(side).frame)))] : []));
	const middle = pins.reduce((sum, pin) => sum.add(pin), new Vector3()).divideScalar(Math.max(1, pins.length));
	const size = Math.sqrt(pins.reduce((sum, pin) => sum + pin.distanceToSquared(middle), 0) / Math.max(1, pins.length)) || grab.distanceTo(middle) || 1;
	const inverse = pose.clone().invert();
	const center = new Matrix4().setPosition(middle.clone().applyMatrix4(inverse)), grabbed = grab.clone().applyMatrix4(inverse);
	const home = pose.clone().multiply(center);

	// Where the pointer pulls and whether the loops close are asked of the same values in turn.
	let latest: { x: readonly number[]; result: ReturnType<typeof placement> } | undefined;
	const placed = (x: readonly number[]) => {
		if (latest?.x !== x) latest = { x, result: placement(valuesAt(x)) };
		return latest.result;
	};
	const range = { bounds: unknowns, units };
	const misfit = (at: number[]) => placed(at).misfit;
	const begin = closeNear(misfit, start, range);
	if (!begin) return;
	// With one way to move there is nothing to choose, and the point goes all the way to the pointer.
	const ahead = onlyWay(misfit, begin, range);
	const goalFrom = (origin: Vector3, direction: Vector3) => {
		const right = new Vector3(...Math.abs(direction.z) < 0.9 ? [0, 0, 1] as const : [1, 0, 0] as const).cross(direction).normalize();
		const up = direction.clone().cross(right);
		return (x: number[]) => {
			const now = placed(x).poses.get(held)!;
			const off = grabbed.clone().applyMatrix4(now).sub(origin);
			if (ahead) return [off.dot(right), off.dot(up)];
			const moved: number[] = [];
			addMisfit(home, now.clone().multiply(center), moved);
			return [off.dot(right), off.dot(up),
				...moved.map((value, i) => value * poseWeight * (i < 3 ? 1 : size / 2 / lengthScale))];
		};
	};
	// Values of other joints would hold them, and move what passive strokes drive.
	const own = new Set([...onLoop, ...heads.map(entry => entry.joint)]);
	const result = (x: number[]): DragResult => {
		const values = valuesAt(x);
		const now = placement(values).poses.get(held)!;
		return {
			loop: {
				values: new Map([...values].filter(([id]) => own.has(id))), heads,
				moved: grabbed.clone().applyMatrix4(now).sub(grab).toArray(),
				turned: poseAngles(matrixPose(now.multiply(inverse))),
			},
		};
	};
	/** Where a ray passes the grabbed point's depth. */
	const goalOf = (ray: Ray) => ray.closestPointToPoint(grab, new Vector3());
	const pointAt = (at: readonly number[]) => grabbed.clone().applyMatrix4(placed(at).poses.get(held)!);
	const pulled = (to: Vector3, { direction }: Ray, from: number[], iterations: number, pause?: (x: number[]) => boolean) =>
		follow({ goal: goalFrom(to, direction), misfit }, from, start, range, iterations, ahead ? 1e-6 : jointWeight, ahead ? 0 : 0.01, pause);
	let x = begin, previous = grab, aimed = grab;
	/** Where the held point can go at all, once the pointer leaves it behind. */
	let way: { places: { x: number[]; at: Vector3 }[]; round: boolean } | undefined;
	/** Along the way to a place on it, and how many places it goes on a frame. */
	let trip: { at: number; pace: number } | undefined;
	/** With one way to go, the point may be stuck on one side of its path while the pointer is at the other: a place much nearer. */
	const nearer = (ray: Ray, miss: number): number | undefined => {
		if (!ahead || miss < size / 50) return;
		if (!way) {
			const { places, round } = wayThrough(misfit, begin, ahead, range);
			way = { places: places.map(at => ({ x: at, at: pointAt(at) })), round };
		}
		let best: number | undefined, least = Math.min(miss * 0.6, miss - size / 50);
		way.places.forEach(({ at }, index) => {
			const distance = ray.distanceToPoint(at);
			if (distance < least) [best, least] = [index, distance];
		});
		return best;
	};
	/** How many places on the way lie from one to another, back if negative, the short way if it comes round. */
	const between = (from: number, to: number) => {
		const count = way!.places.length, by = to - from;
		return way!.round && Math.abs(by) > count / 2 ? by - Math.sign(by) * count : by;
	};
	/** Go on along the way to the place nearest the pointer. Whether it is not there yet. */
	const travel = (ray: Ray): boolean => {
		const { places } = way!, count = places.length;
		const to = nearer(ray, Infinity)!, left = between(trip!.at, to);
		const by = Math.sign(left) * Math.min(Math.abs(left), trip!.pace);
		trip!.at = (trip!.at + by + count) % count;
		x = places[trip!.at].x;
		if (by !== left) return true;
		trip = undefined;
		return false;
	};
	return {
		mode: 'reach', joint: joint.id, dofs,
		update: (ray, _view, budget) => {
			const goal = goalOf(ray), began = performance.now(), here = pointAt(x);
			// As far as the pointer went, and some more to catch up, but no leap.
			const longest = Math.max(size / 5, 2 * goal.distanceTo(aimed));
			const pause = budget === undefined ? undefined : (at: number[]) =>
				performance.now() - began > budget || pointAt(at).distanceTo(here) > longest;
			aimed = goal;
			if (goal.distanceTo(grab) < 1e-6 && !(pause && here.distanceTo(grab) > longest)) {
				x = begin;
				previous = grab;
				trip = undefined;
				return result(start);
			}
			if (trip) {
				if (!pause) trip.pace = Infinity;
				if (travel(ray)) return { ...result(x), more: true };
				previous = goal;
			}
			// Follow a fast pointer in steps, so that the mechanism does not flip over.
			const from = previous;
			const count = Math.min(ahead ? 12 : 5, Math.max(1, Math.ceil(goal.distanceTo(from) / (size / (ahead ? 4 : 2)))));
			for (let step = 1; step <= count; step++) {
				const at = from.clone().lerp(goal, step / count);
				const next = pulled(at, ray, x, step < count ? 3 : 25, pause);
				x = next.x;
				if (next.paused) return { ...result(x), more: true };
				previous = at;
			}
			const other = nearer(ray, ray.distanceToPoint(pointAt(x)));
			if (other === undefined) return result(x);
			if (!pause) x = way!.places[other].x;
			else {
				const near = way!.places.reduce((best, place, index) => apart(place.x, x, range) < apart(way!.places[best].x, x, range) ? index : best, 0);
				trip = { at: near, pace: Math.max(1, Math.ceil(Math.abs(between(near, other)) / tripFrames)) };
				if (travel(ray)) return { ...result(x), more: true };
			}
			x = pulled(goal, ray, x, 25).x;
			return result(x);
		},
	};
}
