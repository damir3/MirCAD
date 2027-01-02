import type { Point3 } from '../modelProtocol';
import { arcSweep } from './pathMath';
import type { CamWall } from './partContours';
import type { PlanarPath, Point2 } from './planarPath';
import type { ToolMove } from './toolpath';

export type MoveTone = 'rapid' | 'down' | 'cut';

/** How far a chord may be from its arc on screen lines, in mm, and the widest step of one. */
const chordError = 0.01, widestStep = Math.PI / 12;
const stepsOf = (radius: number, sweep: number) =>
	Math.max(1, Math.ceil(Math.abs(sweep) / Math.min(widestStep, 2 * Math.acos(Math.max(0, 1 - chordError / Math.max(radius, 1e-6))) || widestStep)));

/** Moves as pairs of points, by what the tool does: through the air, down into the material, or along it. */
export function pathLines(moves: readonly ToolMove[]): Record<MoveTone, number[]> {
	const lines: Record<MoveTone, number[]> = { rapid: [], down: [], cut: [] };
	let from: Point3 | undefined;
	for (const move of moves) {
		const to: Point3 = [move.x, move.y, move.z];
		if (from) {
			const tone = move.kind === 'rapid' ? 'rapid' : move.z < from[2] - 1e-6 ? 'down' : 'cut';
			if (move.kind === 'arc') {
				const [cx, cy] = move.center, radius = Math.hypot(from[0] - cx, from[1] - cy);
				const sweep = arcSweep(from, move), start = Math.atan2(from[1] - cy, from[0] - cx), steps = stepsOf(radius, sweep);
				let last: Point3 = from;
				for (let step = 1; step <= steps; step++) {
					const angle = start + sweep * step / steps;
					const next: Point3 = step === steps ? to : [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle), from[2] + (to[2] - from[2]) * step / steps];
					lines[tone].push(...last, ...next);
					last = next;
				}
			} else lines[tone].push(...from, ...to);
		}
		from = to;
	}
	return lines;
}

/** The points of a path, its arcs in steps. */
export function pathPoints({ vertices, closed }: PlanarPath): Point2[] {
	const points: Point2[] = [];
	vertices.forEach(([x, y, bulge], index) => {
		points.push([x, y]);
		const next = vertices[index + 1] ?? (closed ? vertices[0] : undefined);
		if (!next || !bulge) return;
		// The center is beside the middle of the chord.
		const [dx, dy] = [next[0] - x, next[1] - y], off = (1 - bulge * bulge) / (4 * bulge);
		const [cx, cy] = [(x + next[0]) / 2 - dy * off, (y + next[1]) / 2 + dx * off];
		const sweep = 4 * Math.atan(bulge), radius = Math.hypot(x - cx, y - cy), start = Math.atan2(y - cy, x - cx), steps = stepsOf(radius, sweep);
		for (let step = 1; step < steps; step++) points.push([cx + radius * Math.cos(start + sweep * step / steps), cy + radius * Math.sin(start + sweep * step / steps)]);
	});
	if (closed && vertices.length) points.push([vertices[0][0], vertices[0][1]]);
	return points;
}

/** A wall as pairs of points. */
export function wallLines(wall: CamWall): number[] {
	const points = pathPoints(wall);
	return points.slice(1).flatMap(([x, y], index) => [points[index][0], points[index][1], wall.level, x, y, wall.level]);
}

export function circleLines(x: number, y: number, z: number, radius: number): number[] {
	const steps = 64;
	return Array.from({ length: steps }, (_, index) => [index, index + 1].flatMap(step => {
		const angle = step / steps * 2 * Math.PI;
		return [x + radius * Math.cos(angle), y + radius * Math.sin(angle), z];
	})).flat();
}

/** The place on a path nearest to a point, from 0 at its start to 1 at its end. */
export function nearestShare(path: PlanarPath, [x, y]: Point2): number {
	const points = pathPoints(path);
	let length = 0, best = Infinity, at = 0;
	for (let index = 1; index < points.length; index++) {
		const [a, b] = [points[index - 1], points[index]], size = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (!size) continue;
		const along = Math.min(size, Math.max(0, ((x - a[0]) * (b[0] - a[0]) + (y - a[1]) * (b[1] - a[1])) / size));
		const off = Math.hypot(a[0] + (b[0] - a[0]) * along / size - x, a[1] + (b[1] - a[1]) * along / size - y);
		if (off < best) [best, at] = [off, length + along];
		length += size;
	}
	return length ? at / length : 0;
}
