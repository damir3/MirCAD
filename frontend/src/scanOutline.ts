import { fitCircle, solveLinear, type Vec2 } from './meshFit';

/** A line or arc between two points of an outline, by their numbers. */
export type OutlinePiece =
	| { kind: 'line'; from: number; to: number }
	| { kind: 'arc'; center: Vec2; radius: number; from: number; to: number; whole: boolean; weak: boolean };

interface Line {
	kind: 'line';
	at: Vec2;
	along: Vec2;
}
type Curve = Line | { kind: 'arc'; center: Vec2; radius: number };

/** Places where pieces may meet. More of them take longer and hardly change the result. */
const maxPlaces = 320;
/** What one more line or arc costs, next to one for a point that strays as far as is usual. Points beside each other stray together, so this is a lot. */
const cost = { line: 60, arc: 80 };

const apart = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const distance = (curve: Curve, [x, y]: Vec2) => curve.kind === 'arc' ? Math.hypot(x - curve.center[0], y - curve.center[1]) - curve.radius
	: (x - curve.at[0]) * curve.along[1] - (y - curve.at[1]) * curve.along[0];

function fitLine(points: readonly Vec2[]): Line | undefined {
	let x = 0, y = 0;
	for (const point of points) {
		x += point[0] / points.length;
		y += point[1] / points.length;
	}
	let xx = 0, xy = 0, yy = 0;
	for (const point of points) {
		const dx = point[0] - x, dy = point[1] - y;
		xx += dx * dx;
		xy += dx * dy;
		yy += dy * dy;
	}
	if (!(xx + yy > 0)) return undefined;
	const angle = Math.atan2(2 * xy, xx - yy) / 2;
	return { kind: 'line', at: [x, y], along: [Math.cos(angle), Math.sin(angle)] };
}

/** The line or circle through most of the points: those farther than the tolerance do not count. */
function fitMost(kind: Curve['kind'], points: readonly Vec2[], tolerance: number): Curve | undefined {
	const fit = (some: readonly Vec2[]): Curve | undefined => {
		if (kind === 'line') return fitLine(some);
		const circle = fitCircle(some);
		return circle && { kind: 'arc', center: circle.center, radius: circle.radius };
	};
	let curve = fit(points);
	for (let pass = 0; pass < 6 && curve; pass++) {
		const strays = points.map(point => Math.abs(distance(curve!, point)));
		// The first fit may be off because of a few far points, so the limit comes down to the tolerance.
		const middle = [...strays].sort((a, b) => a - b)[strays.length >> 1];
		const limit = Math.max(tolerance, middle * 2.5);
		const near = points.filter((_, index) => strays[index] <= limit);
		if (near.length < 3 || near.length < points.length / 2) return curve;
		curve = fit(near) ?? curve;
		if (limit === tolerance && near.length === points.length) break;
	}
	return curve;
}

/** Points without those that jump away from the ones beside them. */
function withoutSpikes(points: readonly Vec2[], closed: boolean, tolerance: number): Vec2[] {
	const count = points.length;
	if (count < 9) return [...points];
	return points.filter((point, index) => {
		if (!closed && (index < 3 || index >= count - 3)) return true;
		const around = [-3, -2, -1, 1, 2, 3].map(step => points[(index + step + count) % count]);
		const x = around.map(entry => entry[0]).sort((a, b) => a - b), y = around.map(entry => entry[1]).sort((a, b) => a - b);
		const reach = Math.max(...around.slice(1).map((entry, at) => at === 2 ? 0 : apart(entry, around[at])));
		return apart(point, [(x[2] + x[3]) / 2, (y[2] + y[3]) / 2]) <= 2 * tolerance + 3 * reach;
	});
}

/** Sums over the points before each one, which give the best line and circle of any run at once. */
function prepareCosts(points: readonly Vec2[], deviation: number) {
	const [middleX, middleY] = [0, 1].map(axis => points.reduce((sum, point) => sum + point[axis], 0) / points.length);
	const sums = [new Float64Array(9)];
	for (const point of points) {
		const x = point[0] - middleX, y = point[1] - middleY, z = x * x + y * y;
		const next = Float64Array.from(sums[sums.length - 1]);
		[1, x, y, x * x, x * y, y * y, x * z, y * z, z * z].forEach((value, index) => { next[index] += value; });
		sums.push(next);
	}
	return (from: number, to: number): { kind: Curve['kind']; cost: number } => {
		const [n, sx, sy, xx, xy, yy, xz, yz, zz] = sums[to + 1].map((value, index) => value - sums[from][index]);
		const a = xx - sx * sx / n, b = xy - sx * sy / n, c = yy - sy * sy / n;
		const line = Math.max(0, (a + c - Math.hypot(a - c, 2 * b)) / 2);
		const best = { kind: 'line' as Curve['kind'], cost: line / deviation ** 2 + cost.line };
		if (n < 5) return best;
		const found = solveLinear([[xx, xy, sx], [xy, yy, sy], [sx, sy, n]], [xz, yz, xx + yy]);
		if (!found) return best;
		const [u, v, w] = found, squared = w + (u * u + v * v) / 4;
		// An arc that hardly leaves its chord is a line.
		const chord = apart(points[from], points[to]), radius = Math.sqrt(squared);
		if (!(squared > 0) || (n * chord > 0 && chord < radius && chord * chord / 8 / radius < 3 * deviation)) return best;
		const arc = Math.max(0, zz - u * xz - v * yz - w * (xx + yy)) / (4 * squared);
		const total = arc / deviation ** 2 + cost.arc;
		return total < best.cost ? { kind: 'arc', cost: total } : best;
	};
}

/**
 * Divide points into the lines and arcs that cost the least together. When there are too many
 * points to try them all, `corners` are where a division before this one found that pieces meet.
 */
function divide(points: readonly Vec2[], deviation: number, corners: readonly number[] = []): { kind: Curve['kind']; from: number; to: number }[] {
	const last = points.length - 1, coarse = Math.min(corners.length ? maxPlaces / 2 : maxPlaces, last);
	const chosen = new Set(Array.from({ length: coarse + 1 }, (_, index) => Math.round(index * last / coarse)));
	const step = Math.ceil(last / maxPlaces), fine = Math.max(1, Math.ceil(corners.length * step * 2 / maxPlaces));
	for (const corner of corners) for (let place = corner - step; place <= corner + step; place += fine) if (place > 0 && place < last) chosen.add(place);
	const places = [...chosen].sort((a, b) => a - b), count = places.length - 1;
	const costOf = prepareCosts(points, deviation);
	const best: { cost: number; from: number; kind: Curve['kind'] }[] = [{ cost: 0, from: 0, kind: 'line' }];
	for (let to = 1; to <= count; to++) {
		let next = { cost: Infinity, from: 0, kind: 'line' as Curve['kind'] };
		for (let from = 0; from < to; from++) {
			const run = costOf(places[from], places[to]);
			if (best[from].cost + run.cost < next.cost) next = { cost: best[from].cost + run.cost, from, kind: run.kind };
		}
		best.push(next);
	}
	const pieces: { kind: Curve['kind']; from: number; to: number }[] = [];
	for (let to = count; to > 0; to = best[to].from) pieces.unshift({ kind: best[to].kind, from: places[best[to].from], to: places[to] });
	return pieces;
}

function nearestOn(curve: Curve, [x, y]: Vec2): Vec2 {
	if (curve.kind === 'line') {
		const along = (x - curve.at[0]) * curve.along[0] + (y - curve.at[1]) * curve.along[1];
		return [curve.at[0] + curve.along[0] * along, curve.at[1] + curve.along[1] * along];
	}
	const dx = x - curve.center[0], dy = y - curve.center[1], length = Math.hypot(dx, dy) || 1;
	return [curve.center[0] + dx * curve.radius / length, curve.center[1] + dy * curve.radius / length];
}

/** Where two curves meet near a point, or come nearest to each other. */
function meeting(one: Curve, two: Curve, start: Vec2, reach: number): Vec2 {
	let point = start;
	if (one.kind === 'line' && two.kind === 'line') {
		const across = one.along[0] * two.along[1] - one.along[1] * two.along[0];
		if (Math.abs(across) > 1e-3) {
			const along = ((two.at[0] - one.at[0]) * two.along[1] - (two.at[1] - one.at[1]) * two.along[0]) / across;
			point = [one.at[0] + one.along[0] * along, one.at[1] + one.along[1] * along];
		}
	} else {
		for (let step = 0; step < 200; step++) {
			const next = nearestOn(two, nearestOn(one, point));
			const settled = apart(next, point) < 1e-9;
			point = next;
			if (settled) break;
		}
	}
	if (apart(point, start) <= reach) return point;
	const a = nearestOn(one, start), b = nearestOn(two, start);
	return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

/**
 * Tell the lines and arcs of an outline whose points stray from it. Pieces meet where their curves
 * do, and `points` has those places instead of the points that were there.
 */
export function recognizeScan({ closed, points: raw }: { closed: boolean; points: readonly Vec2[] }, tolerance: number): { points: Vec2[]; pieces: OutlinePiece[] } {
	// The usual stray is a quarter of what is allowed.
	const deviation = tolerance / 4;
	let points = withoutSpikes(raw, closed, tolerance);
	if (points.length < (closed ? 6 : 3)) return { points, pieces: [] };
	if (closed) {
		const circle = fitMost('arc', points, tolerance);
		if (circle?.kind === 'arc' && circle.radius > 2 * tolerance) {
			const strays = points.map(point => distance(circle, point));
			const near = strays.filter(stray => Math.abs(stray) <= tolerance);
			const spread = Math.sqrt(near.reduce((sum, stray) => sum + stray * stray, 0) / (near.length || 1));
			if (near.length >= points.length * 0.95 && spread <= tolerance * 0.45) {
				const around = [...points, points[0]];
				return { points: around, pieces: [{ kind: 'arc', center: circle.center, radius: circle.radius, from: 0, to: points.length, whole: true, weak: false }] };
			}
		}
	}
	let runs = divide(closed ? [...points, points[0]] : points, deviation);
	if (closed) {
		// The first division starts anywhere. The next one starts where two pieces meet, and with many
		// points one more starts at exactly that place.
		points = [...points, points[0]];
		for (let pass = points.length > maxPlaces ? 2 : 1; pass > 0; pass--) {
			const start = runs[runs.length >> 1].from, count = points.length - 1;
			points = [...points.slice(start, -1), ...points.slice(0, start + 1)];
			runs = divide(points, deviation, runs.map(({ from }) => (from - start + count) % count));
		}
	} else if (points.length > maxPlaces) {
		runs = divide(points, deviation, runs.slice(1).map(({ from }) => from));
	}
	let curves = runs.map(({ kind, from, to }): Curve => {
		// The points at the ends may be on the other side of a corner.
		const trim = to - from > 12 ? Math.max(1, Math.floor((to - from) * 0.04)) : to - from > 5 ? 1 : 0;
		const own = points.slice(from + trim, to + 1 - trim);
		const curve = fitMost(kind, own, tolerance) ?? fitLine(own);
		return curve ?? { kind: 'line', at: points[from], along: [1, 0] };
	});
	// Triangles cut a sharp corner off. What is left of it is a short piece beside the place where its neighbors meet.
	const spacing = points.slice(1).map((point, index) => apart(points[index], point)).sort((a, b) => a - b);
	const blunt = Math.max(1.2 * tolerance, spacing[Math.floor(spacing.length * 0.9)]);
	for (let index = 0; index < runs.length && runs.length > (closed ? 3 : 2);) {
		const { from, to } = runs[index], count = runs.length;
		const before = (index + count - 1) % count, after = (index + 1) % count;
		const inner = closed || (index > 0 && index < count - 1);
		if (inner && apart(points[from], points[to]) < 6 * blunt) {
			const middle = points[(from + to) >> 1];
			const corner = meeting(curves[before], curves[after], middle, 6 * blunt);
			const meets = Math.abs(distance(curves[before], corner)) + Math.abs(distance(curves[after], corner)) < tolerance / 2;
			if (meets && points.slice(from, to + 1).some(point => apart(point, corner) <= blunt)) {
				if (index === 0) {
					points = [...points.slice(to, -1), ...points.slice(0, to + 1)];
					runs = runs.slice(1).map(run => ({ ...run, from: run.from - to, to: run.to - to }));
					runs[runs.length - 1].to = points.length - 1;
				} else {
					// The neighbors meet in the middle of it, or at the seam of a closed outline.
					const place = index === count - 1 ? to : (from + to) >> 1;
					runs[before].to = place;
					if (index < count - 1) runs[after].from = place;
					runs = runs.filter((_, at) => at !== index);
				}
				curves = curves.filter((_, at) => at !== index);
				continue;
			}
		}
		index++;
	}
	const reach = (index: number) => Math.max(6 * tolerance, 4 * apart(points[index], points[Math.max(0, index - 1)]));
	const placed = [...points];
	runs.forEach(({ from }, index) => {
		const before = curves[index ? index - 1 : closed ? curves.length - 1 : 0];
		placed[from] = before === curves[index] ? nearestOn(before, points[from]) : meeting(before, curves[index], points[from], reach(from || points.length - 1));
	});
	const last = points.length - 1;
	placed[last] = closed ? placed[0] : nearestOn(curves[curves.length - 1], points[last]);
	return {
		points: placed,
		pieces: runs.map(({ from, to }, index) => {
			const curve = curves[index];
			return curve.kind === 'line' ? { kind: 'line', from, to } : { kind: 'arc', center: curve.center, radius: curve.radius, from, to, whole: false, weak: false };
		}),
	};
}
