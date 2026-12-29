import { Vector3 } from 'three';
import type { Point3 } from './modelProtocol';
import type { PathCurve } from './pathCurve';

/** Fit points nearer than this are one point: a path's curves join within it. */
export const splinePointGap = 1e-3;

/** What a fit point's handle is without a tangent of its own: half of it, from the point the way the spline runs. */
export interface NaturalHandle {
	/** Of unit length, or zero where the spline turns straight back. */
	direction: Vector3;
	length: number;
	/** How long the segments before and after the point are; the one that an open end lacks is as long as the other. */
	chords: [number, number];
}

/** How much of each half of a handle a spline follows: the one before the point, and the one after it. */
export type HandleReach = [before: number, after: number];

/**
 * The reach of a handle of this length that is not to run past its neighbours: beyond two thirds of a segment the
 * spline folds. No natural handle is longer than that between segments of the same length.
 */
export function heldReach(length: number, chords: NaturalHandle['chords']): HandleReach {
	const share = (chord: number) => Math.min(1, 2 * chord / (3 * length));
	return [share(chords[0]), share(chords[1])];
}

/** The handles that the sketcher gives a fit point spline, in space. */
export function naturalHandles(points: readonly Vector3[], closed: boolean): NaturalHandle[] {
	const last = points.length - 1;
	return points.map((point, i) => {
		if (!closed && (i === 0 || i === last)) {
			const chord = i ? point.clone().sub(points[i - 1]) : points[1].clone().sub(point);
			const length = chord.length();
			return { length: length / 3, direction: chord.normalize(), chords: [length, length] };
		}
		const before = points[i ? i - 1 : last], after = points[i < last ? i + 1 : 0];
		const incoming = point.clone().sub(before), outgoing = after.clone().sub(point);
		const [from, to] = [incoming.length(), outgoing.length()];
		const cosine = Math.max(-0.999, Math.min(1, incoming.dot(outgoing) / (from * to)));
		const direction = after.clone().sub(before);
		return {
			length: (from + to) / (3 * (1 + Math.sqrt((1 + cosine) / 2))),
			direction: direction.length() > 1e-6 ? direction.normalize() : new Vector3(),
			chords: [from, to],
		};
	});
}

/** The spline through `points` with a handle at each: half of it, from the point the way the spline runs. */
export function splineCurve(points: readonly Vector3[], handles: readonly Vector3[], reaches: readonly HandleReach[], closed: boolean): PathCurve {
	return points.slice(closed ? 0 : 1).map((_, index) => {
		const from = index, to = (index + 1) % points.length;
		return {
			type: 'cubic', p0: points[from].toArray(), p1: points[from].clone().addScaledVector(handles[from], reaches[from][1]).toArray(),
			p2: points[to].clone().addScaledVector(handles[to], -reaches[to][0]).toArray(), p3: points[to].toArray(),
		};
	});
}

/** A place on a spline, and which of its segments it is on. */
export interface SplinePlace {
	segment: number;
	point: Point3;
}

/** The point of one segment of a spline at `t`, from 0 to 1. */
export function splinePoint(curve: PathCurve, segment: number, t: number): Point3 {
	const cubic = curve[segment];
	if (cubic?.type !== 'cubic') throw new Error('A spline is made of cubics.');
	const { p0, p1, p2, p3 } = cubic, s = 1 - t;
	const at = (axis: 0 | 1 | 2) => s ** 3 * p0[axis] + 3 * s * s * t * p1[axis] + 3 * s * t * t * p2[axis] + t ** 3 * p3[axis];
	return [at(0), at(1), at(2)];
}

/** The radius of a spline where it bends the most: the widest round pipe along it is thinner than twice this. */
export function leastBendRadius(curve: PathCurve): number {
	let least = Infinity;
	for (const segment of curve) {
		if (segment.type !== 'cubic') continue;
		const vector = (point: Point3) => new Vector3(point[0], point[1], point[2]);
		const [p0, p1, p2, p3] = [segment.p0, segment.p1, segment.p2, segment.p3].map(vector);
		const [d0, d1, d2] = [p1.clone().sub(p0), p2.clone().sub(p1), p3.clone().sub(p2)];
		const [e0, e1] = [d1.clone().sub(d0), d2.clone().sub(d1)];
		const size = Math.max(d0.length(), d1.length(), d2.length());
		const radius = (t: number) => {
			const first = d0.clone().multiplyScalar(3 * (1 - t) ** 2).addScaledVector(d1, 6 * t * (1 - t)).addScaledVector(d2, 3 * t * t);
			const second = e0.clone().multiplyScalar(6 * (1 - t)).addScaledVector(e1, 6 * t);
			const speed = first.length();
			if (speed < 1e-9 * size) return 0;
			const turn = first.cross(second).length();
			return turn > 1e-12 * size * size ? speed ** 3 / turn : Infinity;
		};
		const steps = 32;
		let at = 0;
		for (let i = 1; i <= steps; i++) if (radius(i / steps) < radius(at / steps)) at = i;
		let low = Math.max(0, at - 1) / steps, high = Math.min(steps, at + 1) / steps;
		for (let i = 0; i < 40; i++) {
			const third = (high - low) / 3;
			if (radius(low + third) < radius(high - third)) high -= third;
			else low += third;
		}
		least = Math.min(least, radius(at / steps), radius((low + high) / 2));
	}
	return least;
}
