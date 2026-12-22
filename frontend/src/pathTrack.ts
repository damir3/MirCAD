import { Vector2 } from 'three';
import type { Path, PathPoint } from './pathCurve';
import type { Point3 } from './modelProtocol';

type ToScreen = (point: Point3) => Vector2 | undefined;

/** Pixels within which two parts of a path are equally near the pointer, so the one last on wins. */
const TIE_PX = 4;

/** How far along a path, or past its ends, the place under the pointer is. Where the path crosses itself on screen it stays near `last`. */
export function pathDistanceAt(path: Path, pointer: Vector2, last: number, toScreen: ToScreen): number | undefined {
	const outline = path.outline();
	const around = path.closed ? ((last % path.length) + path.length) % path.length : last;
	const apart = (distance: number) => {
		const gap = Math.abs(distance - around);
		return path.closed ? Math.min(gap, path.length - gap) : gap;
	};
	// The nearest place on each piece of the path, in order along it.
	const places: { pixels: number; distance: number }[] = [];
	const consider = (from: PathPoint, to: PathPoint, a: Vector2 | undefined, b: Vector2 | undefined, max: number) => {
		if (!a || !b) return;
		const along = b.clone().sub(a);
		const lengthSquared = along.lengthSq();
		const t = lengthSquared > 1e-9 ? Math.max(0, Math.min(max, pointer.clone().sub(a).dot(along) / lengthSquared)) : 0;
		places.push({ pixels: a.clone().addScaledVector(along, t).distanceTo(pointer), distance: from.distance + (to.distance - from.distance) * t });
	};
	// Past its ends an open path goes on straight.
	const beyond = (end: number, step: number) => {
		if (path.closed) return;
		const [from, to] = [end, end + step].map((distance): PathPoint => ({ distance, point: path.at(distance).point.toArray() }));
		consider(from, to, toScreen(from.point), toScreen(to.point), 1e4);
	};
	const screen = outline.map(entry => toScreen(entry.point));
	beyond(0, -path.length / 100);
	for (let i = 1; i < outline.length; i++) consider(outline[i - 1], outline[i], screen[i - 1], screen[i], 1);
	beyond(path.length, path.length / 100);
	if (!places.length) return;
	const limit = places.reduce((least, place) => Math.min(least, place.pixels), Infinity) + TIE_PX;
	let index = -1;
	for (const [i, { pixels, distance }] of places.entries()) {
		if (pixels <= limit && (index < 0 || apart(distance) < apart(places[index].distance))) index = i;
	}
	// From the part of the path it was on, go to where that part is nearest the pointer.
	for (const step of [-1, 1]) {
		for (let left = places.length; left > 0; left--) {
			const next = path.closed ? (index + step + places.length) % places.length : index + step;
			if (!places[next] || places[next].pixels >= places[index].pixels) break;
			index = next;
		}
	}
	const best = places[index];
	if (!path.closed) return best.distance;
	return last + ((best.distance - around + path.length * 1.5) % path.length) - path.length / 2;
}

/** The snap point of a path within `radius` pixels of the pointer. */
export function pathSnapAt(path: Path, pointer: Vector2, radius: number, toScreen: ToScreen): PathPoint | undefined {
	let nearest = radius, found: PathPoint | undefined;
	for (const snap of path.snaps()) {
		const gap = toScreen(snap.point)?.distanceTo(pointer) ?? Infinity;
		if (gap < nearest) {
			nearest = gap;
			found = snap;
		}
	}
	return found;
}
