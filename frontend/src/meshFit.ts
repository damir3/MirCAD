/** Least-squares fitting of the curves and surfaces that a mesh approximates. */

export type Vec2 = readonly [number, number];

export interface CircleFit {
	center: Vec2;
	radius: number;
	/** How far the farthest point is from the circle. */
	error: number;
}

/** Solve a small system of equations, or return undefined when it has no single solution. */
export function solveLinear(matrix: readonly (readonly number[])[], right: readonly number[]): number[] | undefined {
	const n = right.length;
	const rows = matrix.map((row, index) => [...row, right[index]]);
	for (let column = 0; column < n; column++) {
		let pivot = column;
		for (let row = column + 1; row < n; row++) if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
		if (!(Math.abs(rows[pivot][column]) > 1e-14)) return undefined;
		[rows[column], rows[pivot]] = [rows[pivot], rows[column]];
		for (let row = 0; row < n; row++) {
			if (row === column) continue;
			const factor = rows[row][column] / rows[column][column];
			if (factor) for (let index = column; index <= n; index++) rows[row][index] -= factor * rows[column][index];
		}
	}
	return rows.map((row, index) => row[n] / row[index]);
}

/**
 * Move the parameters to where the sum of the squared residuals is least. `residuals` gives one
 * number a point. Undefined when it leads nowhere.
 */
export function refine(start: readonly number[], residuals: (parameters: readonly number[]) => number[] | undefined, steps = 20): number[] | undefined {
	let parameters = [...start];
	let current = residuals(parameters);
	if (!current) return undefined;
	const sum = (values: readonly number[]) => values.reduce((total, value) => total + value * value, 0);
	let error = sum(current);
	let damping = 1e-6;
	for (let step = 0; step < steps && error > 0; step++) {
		const columns: number[][] = [];
		for (let index = 0; index < parameters.length; index++) {
			const size = Math.max(1e-6, Math.abs(parameters[index]) * 1e-6);
			const moved = [...parameters];
			moved[index] += size;
			const next = residuals(moved);
			if (!next) return undefined;
			columns.push(next.map((value, at) => (value - current![at]) / size));
		}
		const normal = columns.map(a => columns.map(b => a.reduce((total, value, at) => total + value * b[at], 0)));
		const gradient = columns.map(a => -a.reduce((total, value, at) => total + value * current![at], 0));
		let better = false;
		for (let attempt = 0; attempt < 8 && !better; attempt++) {
			const change = solveLinear(normal.map((row, index) => row.map((value, at) => index === at ? value * (1 + damping) + 1e-15 : value)), gradient);
			const candidate = change && parameters.map((value, index) => value + change[index]);
			const next = candidate && residuals(candidate);
			const nextError = next ? sum(next) : Infinity;
			if (candidate && next && nextError < error) {
				better = true;
				const settled = error - nextError < error * 1e-10;
				[parameters, current, error] = [candidate, next, nextError];
				damping = Math.max(1e-12, damping / 10);
				if (settled) return parameters;
			} else {
				damping *= 10;
			}
		}
		if (!better) break;
	}
	return parameters;
}

/** The circle nearest to points in a plane, or undefined when they are on a line. */
export function fitCircle(points: readonly Vec2[]): CircleFit | undefined {
	const count = points.length;
	if (count < 3) return undefined;
	let middleX = 0, middleY = 0;
	for (const [x, y] of points) {
		middleX += x / count;
		middleY += y / count;
	}
	let xx = 0, xy = 0, yy = 0, xz = 0, yz = 0;
	for (const point of points) {
		const x = point[0] - middleX, y = point[1] - middleY, z = x * x + y * y;
		xx += x * x;
		xy += x * y;
		yy += y * y;
		xz += x * z;
		yz += y * z;
	}
	const determinant = 2 * (xx * yy - xy * xy);
	if (!(Math.abs(determinant) > 1e-12 * (xx + yy) ** 2)) return undefined;
	let x = (xz * yy - yz * xy) / determinant, y = (yz * xx - xz * xy) / determinant;
	const distance = (point: Vec2) => Math.hypot(point[0] - middleX - x, point[1] - middleY - y);
	let radius = points.reduce((total, point) => total + distance(point), 0) / count;
	// The first guess weighs points by their distance; a few steps make it the nearest circle.
	for (let step = 0; step < 4; step++) {
		const normal = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], gradient = [0, 0, 0];
		for (const point of points) {
			const dx = point[0] - middleX - x, dy = point[1] - middleY - y, length = Math.hypot(dx, dy) || 1e-12;
			const slope = [-dx / length, -dy / length, -1];
			for (let row = 0; row < 3; row++) {
				gradient[row] -= slope[row] * (length - radius);
				for (let column = 0; column < 3; column++) normal[row][column] += slope[row] * slope[column];
			}
		}
		const change = solveLinear(normal, gradient);
		if (!change) break;
		x += change[0];
		y += change[1];
		radius += change[2];
	}
	return { center: [middleX + x, middleY + y], radius, error: points.reduce((most, point) => Math.max(most, Math.abs(distance(point) - radius)), 0) };
}
