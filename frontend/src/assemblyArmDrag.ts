import { Plane, type Ray, Vector2, Vector3 } from 'three';
import { clampDof, frameMatrix, poseMatrix, type Dof, type DofRef, type Joint } from './assembly';
import type { ComponentDrag, DragInput } from './assemblyDrag';
import { findCylinders, type Cylinder } from './assemblyCylinders';

const radians = Math.PI / 180;
const origin = new Vector2();
const wrap = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));
interface Range { min: number; max: number }
const bound = (angle: number, range: Range) => Math.max(range.min, Math.min(range.max, angle));

/**
 * Planar inverse kinematics in the pose at mouse-down. A grab on the stick defines the
 * second link directly. For a bucket grab, combine the stick and the rotated grab offset.
 * At a stop also try the nearest point on the arc swept by the remaining free joint.
 */
function reach(boom: number, linkAt: (turn: number) => Vector2, goal: Vector2, [lift, crowd, curl]: Range[]) {
	const heading = Math.atan2(goal.y, goal.x);
	// A grab right on the elbow has no lever arm for turning the stick.
	if (!curl && linkAt(0).lengthSq() < 1e-12) return [bound(heading, lift), 0, 0];
	const distanceSq = goal.lengthSq();
	let best = Infinity;
	let angles = [0, 0, 0];
	function tryCurl(c: number) {
		let closest = Infinity;
		const link = linkAt(c);
		const length = link.length();
		const start = Math.atan2(link.y, link.x);
		const consider = (a: number, b: number) => {
			const end = link.clone().rotateAround(origin, b);
			end.x += boom;
			end.rotateAround(origin, a);
			// Favour small turns on the stick, or preserve world tilt when holding the bucket.
			const preference = curl ? (a + b + c) ** 2 + 1e-6 * (a * a + b * b + c * c) : a * a + b * b;
			const score = end.distanceToSquared(goal) + 1e-8 * preference;
			closest = Math.min(closest, score);
			if (score < best) {
				best = score;
				angles = [a, b, c];
			}
		};
		const cosine = (distanceSq - boom * boom - length * length) / (2 * boom * length);
		const bend = Math.acos(Math.max(-1, Math.min(1, cosine)));
		for (const b of [wrap(bend - start), wrap(-bend - start), crowd.min, crowd.max]) {
			if (b < crowd.min || b > crowd.max) continue;
			const direction = Math.atan2(length * Math.sin(start + b), boom + length * Math.cos(start + b));
			consider(bound(wrap(heading - direction), lift), b);
		}
		for (const a of [lift.min, lift.max]) {
			const point = goal.clone().rotateAround(origin, -a);
			consider(a, bound(wrap(Math.atan2(point.y, point.x - boom) - start), crowd));
		}
		return closest;
	}

	if (curl) searchAngle(curl, tryCurl);
	else tryCurl(0);
	return angles;
}

/** Refine each local minimum. Two different bends can put the same grab under
 * the pointer, so comparing coarse samples alone can flip between bends. */
function searchAngle(range: Range, consider: (angle: number) => number) {
	consider(bound(0, range));
	if (range.max === range.min) return;
	const samples = 48;
	const step = (range.max - range.min) / samples;
	const scores = Array.from({ length: samples + 1 }, (_, i) => consider(range.min + i * step));
	for (let i = 0; i <= samples; i++) {
		let score = scores[i];
		if ((i > 0 && score >= scores[i - 1]) || (i < samples && score > scores[i + 1])) continue;
		let angle = range.min + i * step;
		for (let h = step / 2; h > 1e-10; h /= 2) {
			const left = bound(angle - h, range), right = bound(angle + h, range);
			const a = consider(left), b = consider(right);
			if (Math.min(a, b) < score) {
				angle = a < b ? left : right;
				score = Math.min(a, b);
			}
		}
	}
}

/** Preserve bucket tilt by sharing the counter-rotation between the two free pivots.
 * If either hits a stop, give the remainder to the other. */
function levelBucket(turn: number, [lift, crowd, curl]: Range[]) {
	const angle = bound(turn, lift);
	const stick = bound(-angle / 2, crowd);
	const bucket = bound(-angle - stick, curl);
	return [angle, bound(-angle - bucket, crowd), bucket];
}

/**
 * How a cylinder's far pin moves as its arm turns, in the arm's plane, and whether the cylinder and
 * its rocker can follow. Turns are in radians from the pose at mouse-down.
 */
function cylinderPlane({ solution, frame }: DragInput, { slider, base, rod, pivot, rocker, near }: Cylinder, body: (id: number) => number,
	local: (v: Vector3) => Vector2, project: (v: Vector3) => Vector2) {
	const place = (joint: Joint) => poseMatrix(solution.poses.get(joint.parent.occurrence)!).multiply(frameMatrix(frame(joint.parent).frame));
	const pin = (joint: Joint) => local(new Vector3().setFromMatrixPosition(place(joint)));
	const from = pin(base), eye = pin(rod), center = pin(pivot);
	let rodAt = (turn: number) => eye.clone().rotateAround(center, turn);
	let bends = (_turn: number) => true;
	if (rocker) {
		// The arm moves the lug. Intersect the rocker and tie circles on the original
		// side of the linkage to locate the rod eye for each trial angle.
		const hinge = pin(rocker.pin), knuckle = pin(rocker.knuckle), lug = pin(rocker.lug);
		const lever = knuckle.clone().sub(hinge), tieSq = knuckle.distanceToSquared(lug);
		const side = Math.sign(lug.clone().sub(hinge).cross(lever)) || 1;
		const bend = (turn: number) => {
			const span = lug.clone().rotateAround(center, turn).sub(hinge);
			return { span, cosine: (span.lengthSq() + lever.lengthSq() - tieSq) / (2 * span.length() * lever.length()) };
		};
		bends = turn => Math.abs(bend(turn).cosine) <= 1;
		rodAt = turn => {
			const { span, cosine } = bend(turn);
			const angle = Math.atan2(lever.cross(span), lever.dot(span)) + side * Math.acos(Math.max(-1, Math.min(1, cosine)));
			return eye.clone().rotateAround(hinge, angle);
		};
	}
	const dof: Dof = `t${slider.axis}`;
	const axis = project(new Vector3().setFromMatrixColumn(place(slider), 'xyz'.indexOf(slider.axis)).normalize());
	const planar = Math.abs(axis.length() - 1) < 1e-6;
	const span = eye.clone().sub(from), along = span.dot(axis), asideSq = span.lengthSq() - along * along;
	const outward = body(slider.parent.occurrence) === near ? 1 : -1;
	const stroke = solution.values.get(slider.id)?.[dof] ?? 0;
	const { min = -Infinity, max = Infinity } = slider.limits?.[dof] ?? {};
	return {
		from, eye, rodAt,
		/** Whether the stroke stays within its limits and the rocker within its reach. */
		follows(turn: number) {
			if (!planar) return true;
			if (!bends(turn)) return false;
			const alongSq = rodAt(turn).distanceToSquared(from) - asideSq;
			if (alongSq < 0) return false;
			const value = stroke + outward * ((Math.sign(along) || 1) * Math.sqrt(alongSq) - along);
			return value >= min - 1e-6 && value <= max + 1e-6;
		},
	};
}

/** How far an arm turns from 0 towards `end` before a cylinder stops it. */
function stopBefore(end: number, follows: (turn: number) => boolean): number {
	const count = Math.ceil(Math.abs(end) / radians);
	for (let i = 1, free = 0; i <= count; i++) {
		let blocked = end * i / count;
		if (follows(blocked)) {
			free = blocked;
			continue;
		}
		for (let k = 0; k < 40; k++) {
			const middle = (free + blocked) / 2;
			if (follows(middle)) free = middle;
			else blocked = middle;
		}
		return free;
	}
	return end;
}

/** Collect the driven hinges up to the grab, extending to the bucket for coordinated drives. */
function armChain(input: DragInput, tip: Joint, wholeArm: boolean, half?: Cylinder) {
	const { assembly, solution } = input;
	const { list, body } = findCylinders(assembly, solution, input.frame);
	const driven = new Map(list.map(({ pivot, carrier, arm }) => [pivot.id, { joint: pivot, carrier, arm }]));
	const grabbed = driven.get(tip.id);
	// Only a rigid attachment shares the tip's grab offset. A tie has its own motion.
	if (!grabbed || (!half && body(input.occurrence) !== grabbed.arm)) return;
	const hinges = [grabbed];
	while (hinges.length < 3) {
		const parent = [...driven.values()].find(entry => entry.arm === hinges[0].carrier);
		if (!parent || hinges.includes(parent)) break;
		hinges.unshift(parent);
	}
	const driver = hinges.length - 1;
	while ((wholeArm || driver === 0) && hinges.length < 3) {
		// A fork or missing drive keeps single-joint dragging.
		const children = [...driven.values()].filter(entry => entry.carrier === hinges.at(-1)!.arm);
		if (children.length !== 1) return;
		hinges.push(children[0]);
	}
	const pivots = hinges.map(entry => entry.joint);
	const cylinders = pivots.map(joint => list.filter(entry => entry.pivot === joint));
	const linked = (joint: Joint) => assembly.motionLinks.some(link => link.driven.joint === joint.id);
	if (pivots.some(joint => solution.joints.get(joint.id) !== 'ok' || solution.open.has(joint.id) || linked(joint))) return;
	// A stroke that is set elsewhere holds its arm.
	if (cylinders.flat().some(({ slider }) => linked(slider) || (!slider.passive && slider.expressions?.[`t${slider.axis}`] !== undefined))) return;

	const frames = pivots.map(j => poseMatrix(solution.poses.get(j.parent.occurrence)!).multiply(frameMatrix(input.frame(j.parent).frame)));
	const axes = frames.map((frame, i) => new Vector3().setFromMatrixColumn(frame, 'xyz'.indexOf(pivots[i].axis)).normalize());
	const normal = axes[0];
	if (axes.some(axis => Math.abs(axis.dot(normal)) < 1 - 1e-8)) return;
	const heads: DofRef[] = pivots.map(j => ({ joint: j.id, dof: `r${j.axis}` }));
	const initial = heads.map(({ joint, dof }) => solution.values.get(joint)?.[dof] ?? 0);
	// A joint picked on its arm first turns the carrier, so its angle grows the other way.
	const signs = axes.map((axis, i) => Math.sign(axis.dot(normal)) * (body(pivots[i].parent.occurrence) === hinges[i].carrier ? 1 : -1));
	const delta = (i: number, value: number) => (value - initial[i]) * signs[i] * radians;
	const limits = pivots.map((joint, i) => {
		const limit = joint.limits?.[heads[i].dof];
		const low = delta(i, limit?.min ?? initial[i] - 180), high = delta(i, limit?.max ?? initial[i] + 180);
		return { min: Math.min(low, high), max: Math.max(low, high) };
	});
	const result = (angles: number[]) => {
		const values = new Map<number, Joint['values']>();
		for (const [i, { joint, dof }] of heads.entries()) {
			const angle = initial[i] + signs[i] * angles[i] / radians;
			values.set(joint, { [dof]: clampDof(pivots[i], dof, angle) });
		}
		return { chain: { heads, values } };
	};
	const [foot, elbow, wrist] = frames.map(frame => new Vector3().setFromMatrixPosition(frame));
	const x = elbow.clone().sub(foot).projectOnPlane(normal);
	const length = x.length();
	if (length < 1e-6) return;
	x.normalize();
	const y = normal.clone().cross(x);
	const project = (v: Vector3) => new Vector2(v.dot(x), v.dot(y));
	const local = (v: Vector3) => project(v.clone().sub(foot));
	const planes = new Map(cylinders.flat().map(entry => [entry.slider.id, cylinderPlane(input, entry, body, local, project)]));
	for (const [i, range] of limits.entries()) for (const { slider } of cylinders[i]) {
		const { follows } = planes.get(slider.id)!;
		if (!follows(0)) continue;
		range.min = stopBefore(range.min, follows);
		range.max = stopBefore(range.max, follows);
	}
	const grab = new Vector3(...input.grab);
	const start = local(grab);
	// From edge-on, use the visible component of a screen-plane drag.
	const view = new Vector3(...input.viewDirection);
	const plane = new Plane().setFromNormalAndCoplanarPoint(Math.abs(view.dot(normal)) < 0.05 ? view : normal, grab);
	// Near a dead centre even a small drag can switch bends. Keep every pivot
	// close to the last solution and reserve enough travel to return to the grab.
	function track(scale: number, solve: (goal: Vector2, ranges: Range[], ray: Ray) => number[] | undefined): ComponentDrag['update'] {
		const gain = 5 / scale;
		let previous = start, last = [0, 0, 0];
		return ray => {
			const point = ray.intersectPlane(plane, new Vector3());
			if (!point) return {};
			const goal = local(point);
			if (goal.distanceToSquared(start) < 1e-12) {
				previous = start;
				last = [0, 0, 0];
				return result(last);
			}
			if (goal.distanceToSquared(previous) < 1e-12) return result(last);
			const step = goal.distanceTo(previous) * gain, travel = goal.distanceTo(start) * gain;
			const ranges = limits.map(({ min, max }, i) => {
				const low = Math.max(min, last[i] - step, -travel);
				// Keep the interval nonempty when the bounds meet on the return stroke.
				return { min: low, max: Math.max(low, Math.min(max, last[i] + step, travel)) };
			});
			const angles = solve(goal, ranges, ray);
			if (!angles) return {};
			previous = goal;
			last = angles;
			return result(angles);
		};
	}
	return { driver, length, wrist: wrist && local(wrist), project, start, track, plane: half && planes.get(half.slider.id), near: half && body(input.occurrence) === half.near };
}

/** Smooth only the display of the coordinated drag. The document can commit the
 * exact target immediately. Interpolate the independent angles together so the
 * solver can close every linkage on every frame, including at the stops. */
export function armFollower(heads: DofRef[], initial: ReadonlyMap<number, Joint['values']>) {
	const current = heads.map(({ joint, dof }) => initial.get(joint)?.[dof] ?? 0);
	const lead = current.slice();
	return (target: Map<number, Joint['values']>, elapsedMs: number) => {
		const goal = heads.map(({ joint, dof }) => target.get(joint)![dof]!);
		const gap = (angles: number[]) => Math.max(...angles.map((v, i) => Math.abs(goal[i] - v)));
		if (Math.max(gap(current), gap(lead)) < 0.001) return target;
		// Two short low-pass stages ease changes of direction. Limit the leading
		// stage to 150 degrees/s and ignore long pauses between browser frames.
		const dt = Math.max(0, Math.min(elapsedMs, 25));
		const blend = 1 - Math.exp(-dt / 14);
		const follow = Math.min(blend, 0.15 * dt / Math.max(gap(lead), 0.001));
		const values = new Map<number, Joint['values']>();
		for (const [i, { joint, dof }] of heads.entries()) {
			lead[i] += (goal[i] - lead[i]) * follow;
			current[i] += (lead[i] - current[i]) * blend;
			values.set(joint, { [dof]: current[i] });
		}
		return values;
	};
}

/** Track a material point on the barrel or rod. The two halves rotate together,
 * but each keeps its offset from its own eye as the cylinder changes length. */
export function beginCylinderDrag(input: DragInput, cylinder: Cylinder): ComponentDrag | undefined {
	const { slider } = cylinder;
	const arm = armChain(input, cylinder.pivot, true, cylinder);
	if (!arm?.plane) return;
	const { driver, length, start, project, track, near, plane: { from: base, eye: rod, rodAt } } = arm;
	const offset = start.clone().sub(near ? base : rod);
	const axis = rod.clone().sub(base);
	const elbow = new Vector2(length, 0);
	const pointAt = (turn: number) => {
		const end = rodAt(turn);
		const span = end.clone().sub(base);
		const rotation = Math.atan2(axis.cross(span), axis.dot(span));
		return offset.clone().rotateAround(origin, rotation).add(near ? base : end);
	};
	return {
		mode: 'slide', joint: slider.id, dofs: [`t${slider.axis}`],
		update: track(axis.length(), (goal, ranges, ray) => {
			// With two upstream pivots, the cylinder grab replaces the bucket tip
			// as the end of the second link in the planar reach calculation.
			if (driver === 2) return reach(length, turn => pointAt(turn).sub(elbow), goal, ranges);

			// The lift barrel can only swing about its fixed pin. For the stick
			// cylinder the boom can also swing the entire grab around its foot.
			const view = project(ray.direction);
			let best = Infinity, angles = [0, 0, 0];
			searchAngle(ranges[driver], turn => {
				const point = pointAt(turn);
				const lift = driver === 0 ? turn : bound(Math.atan2(point.cross(goal), point.dot(goal)), ranges[0]);
				if (driver === 1) point.rotateAround(origin, lift);
				const error = point.sub(goal);
				const score = error.lengthSq() - error.dot(view) ** 2 + 1e-8 * (turn * turn + lift * lift);
				if (score < best) {
					best = score;
					angles = driver === 0 ? levelBucket(lift, ranges) : [lift, turn, bound(-lift - turn, ranges[2])];
				}
				return score;
			});
			return angles;
		}),
	};
}

/** Follow the cylinder-driven hinges of a boom, stick or bucket. */
export function beginArmDrag(input: DragInput, tip: Joint): ComponentDrag | undefined {
	const arm = armChain(input, tip, false);
	if (!arm) return;
	const { length, wrist, driver, start, track } = arm;
	const lifting = driver === 0;
	const forearm = (wrist ?? start).clone().sub(new Vector2(length, 0));
	const offset = wrist && !lifting ? start.clone().sub(wrist) : origin;
	if (wrist && forearm.length() <= offset.length() + 1e-6) return;
	const linkAt = (turn: number) => offset.clone().rotateAround(origin, turn).add(forearm);
	if (lifting && start.lengthSq() < 1e-12) return;
	return {
		mode: 'reach', dofs: [],
		update: track(length, (goal, ranges) => {
			if (!lifting) return reach(length, linkAt, goal, ranges);
			if (goal.lengthSq() < 1e-12) return;
			return levelBucket(Math.atan2(start.cross(goal), start.dot(goal)), ranges);
		}),
	};
}
