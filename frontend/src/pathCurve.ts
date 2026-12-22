import { Vector3 } from 'three';
import { meshEdgePoints } from './constructionSnap';
import { sketchPoint, type BodySummary, type ModelMesh, type Point3, type SketchPlane } from './modelProtocol';
import type { Segment } from './sketchProtocol';

/** A piece of a curve in space. An arc turns `sweep` radians about `normal` from `start`. */
export type PathSegment =
	| { type: 'line'; a: Point3; b: Point3 }
	| { type: 'arc'; center: Point3; start: Point3; normal: Point3; sweep: number }
	| { type: 'conic'; a: Point3; apex: Point3; b: Point3; w: number }
	| { type: 'cubic'; p0: Point3; p1: Point3; p2: Point3; p3: Point3 }
	/** Points on a curve that has no simpler form. */
	| { type: 'points'; points: Point3[] };

/** One picked curve: segments joined end to end. */
export type PathCurve = PathSegment[];

export interface PathPosition {
	point: Vector3;
	tangent: Vector3;
}

/** A place on a path, by how far along it is. */
export interface PathPoint {
	distance: number;
	point: Point3;
}

export interface Path {
	length: number;
	closed: boolean;
	/** The position this far along the path. An open path goes on straight past its ends. */
	at(distance: number): PathPosition;
	/** How far along the path, or past its ends, the point nearest `target` is. */
	closest(target: Vector3): number;
	/** Points along the path, for drawing it. */
	outline(): readonly PathPoint[];
	/** The ends and middles of the path's curves, and the quarters of a full circle. */
	snaps(): readonly PathPoint[];
}

interface Piece {
	length: number;
	at(distance: number): PathPosition;
	/** Enough steps to follow the piece's shape. */
	steps: number;
}

const JOIN_TOLERANCE = 1e-3;
const SMOOTH_COSINE = Math.cos(0.02);

const vector = (point: Readonly<Point3>) => new Vector3(point[0], point[1], point[2]);

/** A sketch curve's segments in space. */
export function sketchPathCurve(plane: SketchPlane, segments: readonly Segment[]): PathCurve {
	const world = (point: readonly [number, number]) => sketchPoint(plane, [point[0], point[1]]);
	const normal = vector(plane.x_dir).cross(vector(plane.y_dir)).normalize().toArray();
	return segments.map((segment): PathSegment => {
		switch (segment.type) {
			case 'line': return { type: 'line', a: world(segment.a), b: world(segment.b) };
			case 'arc': {
				const { center, radius, start, sweep } = segment;
				return { type: 'arc', center: world(center), normal, sweep,
					start: world([center[0] + radius * Math.cos(start), center[1] + radius * Math.sin(start)]) };
			}
			case 'conic': return { type: 'conic', a: world(segment.a), apex: world(segment.apex), b: world(segment.b), w: segment.w };
			case 'cubic': return { type: 'cubic', p0: world(segment.p0), p1: world(segment.p1), p2: world(segment.p2), p3: world(segment.p3) };
		}
	});
}

/** A body edge as a curve: exact for lines and circles, through its mesh points otherwise. */
export function edgePathCurve(mesh: ModelMesh, edge: number, body: Pick<BodySummary, 'straightEdges' | 'arcCenters' | 'arcNormals'>): PathCurve | undefined {
	const line = body.straightEdges[edge];
	if (line) return [{ type: 'line', a: line[0], b: line[1] }];
	const points = meshEdgePoints(mesh, edge);
	if (points.length < 2) return;
	const center = body.arcCenters?.[edge], normal = body.arcNormals?.[edge];
	if (center && normal) {
		const middle = vector(center), axis = vector(normal);
		const radials = points.map(point => point.clone().sub(middle));
		let sweep = 0;
		for (let i = 1; i < radials.length; i++) {
			sweep += Math.atan2(axis.dot(radials[i - 1].clone().cross(radials[i])), radials[i - 1].dot(radials[i]));
		}
		if (points.length > 2 && points[0].distanceTo(points[points.length - 1]) < JOIN_TOLERANCE) sweep = Math.sign(sweep) * 2 * Math.PI;
		const start = radials[0].addScaledVector(axis, -radials[0].dot(axis)).add(middle);
		return [{ type: 'arc', center, start: start.toArray(), normal, sweep }];
	}
	return [{ type: 'points', points: points.map(point => point.toArray()) }];
}

function reversed(segment: PathSegment): PathSegment {
	switch (segment.type) {
		case 'line': return { type: 'line', a: segment.b, b: segment.a };
		case 'arc': {
			const center = vector(segment.center);
			const end = vector(segment.start).sub(center).applyAxisAngle(vector(segment.normal), segment.sweep).add(center);
			return { ...segment, start: end.toArray(), sweep: -segment.sweep };
		}
		case 'conic': return { ...segment, a: segment.b, b: segment.a };
		case 'cubic': return { type: 'cubic', p0: segment.p3, p1: segment.p2, p2: segment.p1, p3: segment.p0 };
		case 'points': return { type: 'points', points: [...segment.points].reverse() };
	}
}

/** A piece given by a parameter in [0, 1], measured by integrating its speed. */
function parametricPiece(point: (t: number) => Vector3, derivative: (t: number) => Vector3): Piece {
	const count = 32;
	const node = Math.sqrt(0.6);
	const measure = (from: number, to: number) => {
		const middle = (from + to) / 2, half = (to - from) / 2;
		return half * (5 * derivative(middle - half * node).length() + 8 * derivative(middle).length() + 5 * derivative(middle + half * node).length()) / 9;
	};
	const lengths = [0];
	for (let i = 0; i < count; i++) lengths.push(lengths[i] + measure(i / count, (i + 1) / count));
	const length = lengths[count];
	return {
		length, steps: count,
		at: distance => {
			let index = 0;
			while (index < count - 1 && lengths[index + 1] < distance) index++;
			const from = index / count;
			const span = lengths[index + 1] - lengths[index];
			let t = from + (span > 0 ? (distance - lengths[index]) / span / count : 0);
			for (let i = 0; i < 6; i++) {
				const speed = derivative(t).length();
				if (speed < 1e-12) break;
				t = Math.max(0, Math.min(1, t - (lengths[index] + measure(from, t) - distance) / speed));
			}
			let tangent = derivative(t);
			// A handle of no length gives no direction at that end.
			if (tangent.length() < 1e-9 * Math.max(length, 1)) tangent = derivative(t < 0.5 ? t + 1e-4 : t - 1e-4);
			return { point: point(t), tangent: tangent.normalize() };
		},
	};
}

/** Points on a smooth curve, joined by curves along the circle through each three neighbours. */
function pointPieces(source: readonly Point3[]): Piece[] {
	const points = source.map(vector).filter((point, i, all) => i === 0 || point.distanceTo(all[i - 1]) > 1e-9);
	const last = points.length - 1;
	if (last < 1) return [];
	if (last === 1) return pieces({ type: 'line', a: points[0].toArray(), b: points[1].toArray() });
	const circleTangent = (before: Vector3, at: Vector3, after: Vector3) => {
		const a = at.clone().sub(before), b = after.clone().sub(at);
		return a.divideScalar(a.lengthSq()).add(b.divideScalar(b.lengthSq())).normalize();
	};
	const tangents = points.map((point, i) => i > 0 && i < last ? circleTangent(points[i - 1], point, points[i + 1]) : new Vector3());
	// An open end has its neighbour's tangent mirrored in the chord between them, as on a circle.
	const mirrored = (tangent: Vector3, chord: Vector3) => {
		const along = chord.normalize();
		return along.multiplyScalar(2 * along.dot(tangent)).sub(tangent).normalize();
	};
	tangents[0] = mirrored(tangents[1], points[1].clone().sub(points[0]));
	tangents[last] = mirrored(tangents[last - 1], points[last].clone().sub(points[last - 1]));
	if (points[0].distanceTo(points[last]) < JOIN_TOLERANCE && tangents[0].dot(tangents[last]) > SMOOTH_COSINE) {
		tangents[0] = circleTangent(points[last - 1], points[0], points[1]);
		tangents[last] = tangents[0].clone();
	}
	return points.slice(1).map((b, i): Piece => {
		const a = points[i];
		const half = tangents[i].angleTo(tangents[i + 1]) / 2;
		const length = a.distanceTo(b) * (half > 1e-6 ? half / Math.sin(half) : 1);
		const from = tangents[i].clone().multiplyScalar(length), to = tangents[i + 1].clone().multiplyScalar(length);
		return {
			length, steps: 1,
			at: distance => {
				const t = distance / length, u = 1 - t;
				return {
					point: a.clone().multiplyScalar((1 + 2 * t) * u * u).addScaledVector(from, t * u * u)
						.addScaledVector(b, t * t * (3 - 2 * t)).addScaledVector(to, -t * t * u),
					tangent: b.clone().sub(a).multiplyScalar(6 * t * u).addScaledVector(from, u * (1 - 3 * t))
						.addScaledVector(to, t * (3 * t - 2)).normalize(),
				};
			},
		};
	});
}

function pieces(segment: PathSegment): Piece[] {
	switch (segment.type) {
		case 'line': {
			const a = vector(segment.a);
			const tangent = vector(segment.b).sub(a);
			const length = tangent.length();
			tangent.normalize();
			return [{ length, steps: 1, at: distance => ({ point: a.clone().addScaledVector(tangent, distance), tangent: tangent.clone() }) }];
		}
		case 'arc': {
			const center = vector(segment.center), normal = vector(segment.normal);
			const radial = vector(segment.start).sub(center);
			const radius = radial.length(), length = radius * Math.abs(segment.sweep);
			return [{
				length, steps: Math.max(2, Math.ceil(Math.abs(segment.sweep) / (Math.PI / 32))),
				at: distance => {
					const outward = radial.clone().applyAxisAngle(normal, segment.sweep * distance / length);
					return { tangent: normal.clone().cross(outward).multiplyScalar(Math.sign(segment.sweep)).normalize(), point: outward.add(center) };
				},
			}];
		}
		case 'cubic': {
			const [p0, p1, p2, p3] = [segment.p0, segment.p1, segment.p2, segment.p3].map(vector);
			const [d0, d1, d2] = [p1.clone().sub(p0), p2.clone().sub(p1), p3.clone().sub(p2)];
			return [parametricPiece(
				t => p0.clone().multiplyScalar((1 - t) ** 3).addScaledVector(p1, 3 * t * (1 - t) ** 2)
					.addScaledVector(p2, 3 * t * t * (1 - t)).addScaledVector(p3, t ** 3),
				t => d0.clone().multiplyScalar(3 * (1 - t) ** 2).addScaledVector(d1, 6 * t * (1 - t)).addScaledVector(d2, 3 * t * t),
			)];
		}
		case 'conic': {
			const [a, apex, b] = [segment.a, segment.apex, segment.b].map(vector);
			const { w } = segment;
			const weight = (t: number) => (1 - t) ** 2 + 2 * w * t * (1 - t) + t * t;
			const point = (t: number) => a.clone().multiplyScalar((1 - t) ** 2).addScaledVector(apex, 2 * w * t * (1 - t))
				.addScaledVector(b, t * t).divideScalar(weight(t));
			return [parametricPiece(point, t => a.clone().multiplyScalar(-2 * (1 - t)).addScaledVector(apex, 2 * w * (1 - 2 * t))
				.addScaledVector(b, 2 * t).addScaledVector(point(t), 2 * (1 - t) - 2 * w * (1 - 2 * t) - 2 * t).divideScalar(weight(t)))];
		}
		case 'points': return pointPieces(segment.points);
	}
}

const curvePieces = (curve: PathCurve) => curve.flatMap(pieces).filter(piece => piece.length > 1e-9);

/** A curve's two ends, each with the direction that leaves the curve. */
function curveEnds(curve: PathCurve): [PathPosition, PathPosition] | undefined {
	const parts = curvePieces(curve);
	if (!parts.length) return;
	const last = parts[parts.length - 1];
	const start = parts[0].at(0);
	start.tangent.negate();
	return [start, last.at(last.length)];
}

/** Joins curves picked in any order into one path that runs the way the first one does. */
export function joinPath(curves: readonly PathCurve[]): Path | undefined {
	if (!curves.length) return;
	const near = (a: Vector3, b: Vector3) => a.distanceTo(b) <= JOIN_TOLERANCE;
	const ends = curves.map(curveEnds);
	if (!ends.every(entry => entry !== undefined)) return;
	const ordered: PathCurve[] = [curves[0]];
	let [start, end] = ends[0].map(position => position.point);
	const left = new Set(curves.keys());
	left.delete(0);
	while (left.size) {
		if (near(start, end)) return;
		const meets = (target: Vector3) => [...left].flatMap(index =>
			ends[index].flatMap(({ point }, side) => near(point, target) ? [{ index, side }] : []));
		const after = meets(end), before = meets(start);
		// A branch gives no single way to go on. Two curves between the same points close a loop.
		if (after.length > 1 || before.length > 1 || (!after.length && !before.length)) return;
		const [{ index, side }] = after.length ? after : before;
		const flip = after.length ? side === 1 : side === 0;
		const curve = flip ? curves[index].map(reversed).reverse() : curves[index];
		if (after.length) {
			ordered.push(curve);
			end = ends[index][1 - side].point;
		} else {
			ordered.unshift(curve);
			start = ends[index][1 - side].point;
		}
		left.delete(index);
	}
	const orderedPieces = ordered.map(curvePieces);
	const parts = orderedPieces.flat();
	const starts = [0];
	for (const part of parts) starts.push(starts[starts.length - 1] + part.length);
	const length = starts[parts.length];
	const closed = near(start, end);
	const first = parts[0].at(0), final = parts[parts.length - 1].at(parts[parts.length - 1].length);

	function at(distance: number): PathPosition {
		if (closed && (distance < 0 || distance > length)) distance = ((distance % length) + length) % length;
		if (distance < 0) return { point: first.point.clone().addScaledVector(first.tangent, distance), tangent: first.tangent.clone() };
		if (distance > length) return { point: final.point.clone().addScaledVector(final.tangent, distance - length), tangent: final.tangent.clone() };
		let index = 0;
		while (index < parts.length - 1 && starts[index + 1] < distance) index++;
		return parts[index].at(Math.min(parts[index].length, distance - starts[index]));
	}

	function closest(target: Vector3): number {
		let best = 0, nearest = Infinity;
		const consider = (distance: number, point: Vector3) => {
			const gap = point.distanceTo(target);
			if (gap < nearest - 1e-9) { nearest = gap; best = distance; }
		};
		for (const [index, part] of parts.entries()) {
			const count = part.steps * 2;
			const samples = Array.from({ length: count + 1 }, (_, i) => part.length * i / count);
			const offset = (s: number) => {
				const { point, tangent } = part.at(s);
				return target.clone().sub(point).dot(tangent);
			};
			for (const s of [0, part.length]) consider(starts[index] + s, part.at(s).point);
			for (let i = 0; i < count; i++) {
				let low = samples[i], high = samples[i + 1];
				// The distance is least where the way to the target turns from ahead to behind.
				if (!(offset(low) >= 0 && offset(high) <= 0)) continue;
				for (let step = 0; step < 48 && high - low > 1e-12 * Math.max(1, part.length); step++) {
					const middle = (low + high) / 2;
					if (offset(middle) >= 0) low = middle;
					else high = middle;
				}
				const s = (low + high) / 2;
				consider(starts[index] + s, part.at(s).point);
			}
		}
		if (!closed) {
			const ahead = target.clone().sub(final.point).dot(final.tangent);
			const behind = target.clone().sub(first.point).dot(first.tangent);
			if (ahead > 0) consider(length + ahead, at(length + ahead).point);
			if (behind < 0) consider(behind, at(behind).point);
		}
		return best;
	}

	const place = (distance: number): PathPoint => ({ distance, point: at(distance).point.toArray() });

	function findSnaps(): PathPoint[] {
		const [only] = ordered;
		if (ordered.length === 1 && closed && only.length === 1 && only[0].type === 'arc') return [0, 1, 2, 3].map(quarter => place(length * quarter / 4));
		const distances = [0];
		let start = 0;
		for (const pieces of orderedPieces) {
			const size = pieces.reduce((sum, piece) => sum + piece.length, 0);
			distances.push(start + size / 2, start += size);
		}
		// A closed path ends where it starts.
		if (closed) distances.pop();
		return distances.map(place);
	}

	let outline: PathPoint[] | undefined, snaps: PathPoint[] | undefined;
	return {
		length, closed, at, closest,
		outline: () => outline ??= parts.flatMap((part, index) => Array.from({ length: part.steps + (index ? 0 : 1) }, (_, i) => {
			const distance = part.length * (index ? i + 1 : i) / part.steps;
			return { distance: starts[index] + distance, point: part.at(distance).point.toArray() };
		})),
		snaps: () => snaps ??= findSnaps(),
	};
}

/** The curves that carry on smoothly from `seed`, itself included, up to the first corner or branch. */
export function smoothChain<K>(curves: ReadonlyMap<K, PathCurve>, seed: K): K[] {
	const ends = new Map<K, [PathPosition, PathPosition]>();
	for (const [key, curve] of curves) {
		const found = curveEnds(curve);
		if (found && found[0].point.distanceTo(found[1].point) > JOIN_TOLERANCE) ends.set(key, found);
	}
	const chain = [seed];
	const from = ends.get(seed);
	if (!from) return chain;
	const used = new Set([seed]);
	for (let end of from) {
		for (;;) {
			const next = [...ends].flatMap(([key, sides]) => used.has(key) ? [] : sides.flatMap((side, i) =>
				side.point.distanceTo(end.point) <= JOIN_TOLERANCE && side.tangent.dot(end.tangent) <= -SMOOTH_COSINE ? [{ key, far: sides[1 - i] }] : []));
			if (next.length !== 1) break;
			used.add(next[0].key);
			chain.push(next[0].key);
			end = next[0].far;
		}
	}
	return chain;
}
