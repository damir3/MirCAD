import { Plane, type Ray, Vector2, Vector3 } from 'three';
import { clampDof, frameMatrix, poseMatrix, type DofRef, type Joint } from './assembly';
import type { ComponentDrag, DragInput } from './assemblyDrag';
import { cylinderPath } from './assemblyLinkage';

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

/** Collect the driven hinges up to the grab, extending to the bucket for coordinated drives. */
function armChain(input: DragInput, tip: Joint, wholeArm: boolean) {
	const { assembly, solution } = input;
	const upstream = (joint: Joint) => {
		const step = solution.via.get(joint.parent.occurrence);
		return step?.forward ? assembly.joints.find(entry => entry.id === step.joint) : undefined;
	};
	const driven = new Set(assembly.joints.filter(j => j.type === 'slider').map(j => cylinderPath(assembly, j)?.pivot.id));
	const pivots = [tip];
	while (pivots.length < 3) {
		const parent = upstream(pivots[0]);
		if (!parent || !driven.has(parent.id)) break;
		pivots.unshift(parent);
	}
	const driver = pivots.length - 1;
	while ((wholeArm || driver === 0) && pivots.length < 3) {
		// A fork or missing drive keeps single-joint dragging.
		const children = assembly.joints.filter(j => driven.has(j.id) && upstream(j) === pivots.at(-1));
		if (children.length !== 1) return;
		pivots.push(children[0]);
	}
	if (pivots.some(j => !driven.has(j.id) || solution.joints.get(j.id) !== 'ok'
		|| assembly.motionLinks.some(link => link.driven.joint === j.id))) return;

	const frames = pivots.map(j => poseMatrix(solution.poses.get(j.parent.occurrence)!).multiply(frameMatrix(input.frame(j.parent).frame)));
	const axes = frames.map((frame, i) => new Vector3().setFromMatrixColumn(frame, 'xyz'.indexOf(pivots[i].axis)).normalize());
	const normal = axes[0];
	if (axes.some(axis => Math.abs(axis.dot(normal)) < 1 - 1e-8)) return;
	const heads: DofRef[] = pivots.map(j => ({ joint: j.id, dof: `r${j.axis}` }));
	const initial = heads.map(({ joint, dof }) => solution.values.get(joint)?.[dof] ?? 0);
	const signs = axes.map(axis => Math.sign(axis.dot(normal)));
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
	return { driver, length, wrist: wrist && local(wrist), local, project, start, track };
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
export function beginCylinderDrag(input: DragInput, slider: Joint): ComponentDrag | undefined {
	const path = cylinderPath(input.assembly, slider);
	if (!path) return;
	const arm = armChain(input, path.pivot, true);
	if (!arm) return;
	const { driver, length, start, local, project, track } = arm;
	const pin = (joint: Joint) => {
		const parent = poseMatrix(input.solution.poses.get(joint.parent.occurrence)!);
		return local(new Vector3(...input.frame(joint.parent).frame.origin).applyMatrix4(parent));
	};
	const base = pin(path.base), rod = pin(path.rod), pivot = pin(path.pivot);
	const barrel = input.occurrence === slider.parent.occurrence;
	const offset = start.clone().sub(barrel ? base : rod);
	const axis = rod.clone().sub(base);
	const elbow = new Vector2(length, 0);
	let rodAt = (turn: number) => rod.clone().rotateAround(pivot, turn);
	if (path.rocker) {
		// The bucket moves the lug. Intersect the rocker and tie circles on the
		// original side of the linkage to locate the rod eye for each trial angle.
		const hinge = pin(path.rocker.pin), knuckle = pin(path.rocker.knuckle), lug = pin(path.rocker.lug);
		const lever = knuckle.clone().sub(hinge), tieSq = knuckle.distanceToSquared(lug);
		const side = Math.sign(lug.clone().sub(hinge).cross(lever)) || 1;
		rodAt = turn => {
			const span = lug.clone().rotateAround(pivot, turn).sub(hinge);
			const cosine = (span.lengthSq() + lever.lengthSq() - tieSq) / (2 * span.length() * lever.length());
			const angle = Math.atan2(lever.cross(span), lever.dot(span)) + side * Math.acos(Math.max(-1, Math.min(1, cosine)));
			return rod.clone().rotateAround(hinge, angle);
		};
	}
	const pointAt = (turn: number) => {
		const end = rodAt(turn);
		const span = end.clone().sub(base);
		const rotation = Math.atan2(axis.cross(span), axis.dot(span));
		return offset.clone().rotateAround(origin, rotation).add(barrel ? base : end);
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
	// Only a rigid attachment shares the tip's grab offset. A passive tie has its own motion.
	let id = input.occurrence;
	while (id !== tip.child.occurrence) {
		const step = input.solution.via.get(id);
		if (!step || (step.joint !== undefined && input.assembly.joints.find(j => j.id === step.joint)?.type !== 'rigid')) return;
		id = step.from;
	}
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
