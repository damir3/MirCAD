import { Vector3 } from 'three';
import { frameMatrix, jointSuppressed, poseMatrix, type Assembly, type Joint, type JointOrigin } from './assembly';
import type { AssemblySolution, FrameResolver } from './assemblySolver';

/**
 * A slider between two components pinned at their far ends, such as a hydraulic cylinder: its
 * stroke turns an arm about a pivot. Bodies are components held together rigidly, by the id `body`
 * gives them.
 */
export interface Cylinder {
	slider: Joint;
	/** The pins that hold its near half to the carrier, and its far half to the arm or the rocker. */
	base: Joint;
	rod: Joint;
	/** The hinge of the arm it turns on the carrier. */
	pivot: Joint;
	/** The halves, as bodies: the one on the carrier, and the one on the arm. */
	near: number;
	far: number;
	carrier: number;
	arm: number;
	/** It turns a rocker, which a tie connects to the arm. */
	rocker?: { pin: Joint; knuckle: Joint; lug: Joint };
}

export interface Cylinders {
	list: Cylinder[];
	/** The body a component belongs to. */
	body(occurrence: number): number;
}

const pinTypes = new Set<Joint['type']>(['revolute', 'cylindrical', 'ball']);
const strokeTypes = new Set<Joint['type']>(['slider', 'cylindrical']);

/**
 * The cylinders of an assembly, found by how its joints connect, whichever component each joint
 * was picked on first. The carrier is the side nearer the ground, or the root of a free group, so
 * the piston of a crank mechanism, whose cylinder block is what stands still, is not one.
 */
export function findCylinders(
	assembly: Pick<Assembly, 'occurrences' | 'joints' | 'rigidGroups'>, solution: Pick<AssemblySolution, 'poses' | 'roots'>,
	resolve: FrameResolver = (origin: JointOrigin) => ({ frame: origin.frame }),
): Cylinders {
	const { occurrences, rigidGroups } = assembly;
	const placed = occurrences.filter(entry => !entry.suppressed);
	const parents = new Map(placed.map(entry => [entry.id, entry.id]));
	const body = (id: number): number => {
		let at = id;
		for (let next = parents.get(at); next !== undefined && next !== at; next = parents.get(at)) at = next;
		return at;
	};
	const join = (ids: readonly number[]) => {
		const [first, ...rest] = ids.filter(id => parents.has(id));
		for (const id of rest) if (body(id) !== body(first)) parents.set(body(id), body(first));
	};
	const joints = assembly.joints.filter(joint => !jointSuppressed(joint, occurrences)
		&& parents.has(joint.parent.occurrence) && parents.has(joint.child.occurrence));
	join(placed.filter(entry => entry.grounded).map(entry => entry.id));
	for (const joint of joints) if (joint.type === 'rigid') join([joint.parent.occurrence, joint.child.occurrence]);
	for (const group of rigidGroups) join(group.members.map(member => member.occurrence));

	const at = new Map<number, { joint: Joint; to: number }[]>();
	for (const joint of joints) {
		const from = body(joint.parent.occurrence), to = body(joint.child.occurrence);
		if (from === to) continue;
		at.set(from, [...at.get(from) ?? [], { joint, to }]);
		at.set(to, [...at.get(to) ?? [], { joint, to: from }]);
	}
	const list: Cylinder[] = [];
	const strokes = joints.filter(joint => strokeTypes.has(joint.type) && body(joint.parent.occurrence) !== body(joint.child.occurrence));
	if (!strokes.length) return { list, body };

	// How many joints away from what stands still each body is.
	const queue = [...new Set([...solution.roots.values()].map(body))];
	const depth = new Map(queue.map(id => [id, 0]));
	for (const from of queue) for (const { to } of at.get(from) ?? []) {
		if (depth.has(to)) continue;
		depth.set(to, depth.get(from)! + 1);
		queue.push(to);
	}
	const outwards = (from: number, to: number) => (depth.get(to) ?? 0) > (depth.get(from) ?? 0);
	const pins = (id: number, slider: Joint) => (at.get(id) ?? []).filter(({ joint }) => joint !== slider && pinTypes.has(joint.type));
	const hinge = (carrier: number, arm: number) => !outwards(carrier, arm) ? undefined
		: at.get(carrier)?.find(({ joint, to }) => to === arm && joint.type === 'revolute')?.joint;
	const line = ({ parent, axis }: Joint) => {
		const matrix = poseMatrix(solution.poses.get(parent.occurrence)!).multiply(frameMatrix(resolve(parent).frame));
		return { origin: new Vector3().setFromMatrixPosition(matrix), axis: new Vector3().setFromMatrixColumn(matrix, 'xyz'.indexOf(axis)).normalize() };
	};
	const coaxial = (one: Joint, other: Joint) => {
		const a = line(one), b = line(other);
		return a.axis.clone().cross(b.axis).length() < 1e-4 && b.origin.sub(a.origin).cross(a.axis).length() < 1e-3;
	};

	/** A tie from the lever, or from the pin the cylinder turns it by, to another arm on the same carrier. */
	const rocked = (found: Cylinder): Cylinder => {
		const { slider, rod, pivot: pin, near, far, carrier, arm: lever } = found;
		const ends = [...pins(lever, slider), ...pins(far, slider).filter(({ joint }) => joint !== rod && coaxial(joint, rod))];
		for (const { joint: knuckle, to: tie } of ends) {
			if ([carrier, lever, near, far].includes(tie)) continue;
			for (const { joint: lug, to: arm } of pins(tie, slider)) {
				if ([carrier, lever, near, far].includes(arm)) continue;
				const pivot = hinge(carrier, arm);
				if (!pivot || pivot.passive) continue;
				// A lever with more hanging on it is the arm itself, and the tie only guides something along.
				const carries = !pin.passive && at.get(lever)!.some(({ joint, to }) => to !== carrier && to !== far && to !== tie
					&& !at.get(to)!.some(other => other.to === arm || strokeTypes.has(other.joint.type)) && !strokeTypes.has(joint.type));
				if (!carries) return { ...found, pivot, arm, rocker: { pin, knuckle, lug } };
			}
		}
		return found;
	};

	for (const slider of strokes) {
		const ends = [body(slider.parent.occurrence), body(slider.child.occurrence)];
		const found = [ends, [...ends].reverse()].flatMap(([near, far]) => pins(near, slider).flatMap(({ joint: base, to: carrier }) => {
			if (carrier === far || !outwards(carrier, near)) return [];
			return pins(far, slider).flatMap(({ joint: rod, to: arm }): Cylinder[] => {
				const pivot = arm === near || arm === carrier ? undefined : hinge(carrier, arm);
				return pivot ? [{ slider, base, rod, pivot, near, far, carrier, arm }] : [];
			});
		}));
		if (found.length) list.push(rocked(found[0]));
	}
	return { list, body };
}
