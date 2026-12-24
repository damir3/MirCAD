import { Box3, Matrix4, Vector3 } from 'three';
import type { MeasurePlacement, MeasureReport, PlacedMeasurePick } from '../measureProtocol';
import type { DisplayBody, ModelMesh } from '../modelProtocol';
import { faceShapes, type FaceShape } from './geometryQuery';

type Point2 = [number, number];

/** A body with a mesh, and where it stands. */
export interface ContactBody {
	body: DisplayBody & { mesh: ModelMesh };
	record: Uint8Array;
	matrix: Matrix4;
}

/** A place where two bodies touch. */
export interface Contact {
	/** Faces that lie on each other, or bodies that meet along a line or at a point. */
	type: 'plane' | 'cylinder' | 'line or point';
	/** The face of each body, by its place in it. */
	faces: [number, number];
	/** Of what the two faces share. */
	area?: number;
	/** The middle of what they share; for cylinders, on their axis. */
	center: Vector3;
	bounds?: Box3;
}

/** Of planes and radii, in mm, and of directions, as a sine. Meshes hold no more digits than this. */
const same = 1e-4;
/** In mm². Less is the edge of two faces side by side. */
const smallest = 1e-3;
/** How far a mesh may cut the corners of a round face, in mm. */
const sag = 0.1;

interface Face extends FaceShape {
	corners: Vector3[][];
	box: Box3;
}

/** The faces of a body where it stands. */
function placedFaces({ body, matrix }: ContactBody): Face[] {
	const { mesh } = body;
	const faces = faceShapes(body).map((shape): Face => ({
		...shape, corners: [], box: new Box3(), center: shape.center.applyMatrix4(matrix),
		...(shape.normal ? { normal: shape.normal.transformDirection(matrix) } : {}),
		...(shape.axis ? { axis: { origin: shape.axis.origin.applyMatrix4(matrix), direction: shape.axis.direction.transformDirection(matrix) } } : {}),
	}));
	mesh.faces.forEach((index, triangle) => {
		const face = faces[index];
		if (!face) return;
		const corners = [0, 1, 2].map(corner => new Vector3().fromArray(mesh.positions, mesh.indices[triangle * 3 + corner] * 3).applyMatrix4(matrix));
		face.corners.push(corners);
		for (const corner of corners) face.box.expandByPoint(corner);
	});
	return faces;
}

const cross = ([ax, ay]: Point2, [bx, by]: Point2, [cx, cy]: Point2) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
const counterclockwise = (triangle: Point2[]) => cross(triangle[0], triangle[1], triangle[2]) < 0 ? [...triangle].reverse() : triangle;

/** What two counterclockwise triangles share. */
function shared(a: readonly Point2[], b: readonly Point2[]): Point2[] {
	let polygon = [...a];
	for (let side = 0; side < 3 && polygon.length; side++) {
		const [from, to] = [b[side], b[(side + 1) % 3]];
		const before = polygon;
		polygon = [];
		before.forEach((point, index) => {
			const next = before[(index + 1) % before.length];
			const [here, there] = [cross(from, to, point), cross(from, to, next)];
			if (here >= 0) polygon.push(point);
			if (here >= 0 !== there >= 0) {
				const t = here / (here - there);
				polygon.push([point[0] + (next[0] - point[0]) * t, point[1] + (next[1] - point[1]) * t]);
			}
		});
	}
	return polygon;
}

/** Lays a surface flat, and brings its points back. */
interface Chart {
	flat(corners: readonly Vector3[]): Point2[];
	back(point: Point2): Vector3;
	/** How far round it is until the surface meets itself. */
	turn?: number;
}

function across(direction: Vector3): [Vector3, Vector3] {
	const x = (Math.abs(direction.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)).cross(direction).normalize();
	return [x, direction.clone().cross(x)];
}

function planeChart(origin: Vector3, normal: Vector3): Chart {
	const [x, y] = across(normal);
	return {
		flat: corners => corners.map(corner => {
			const offset = corner.clone().sub(origin);
			return [offset.dot(x), offset.dot(y)];
		}),
		back: ([u, v]) => origin.clone().addScaledVector(x, u).addScaledVector(y, v),
	};
}

function cylinderChart({ origin, direction }: { origin: Vector3; direction: Vector3 }, radius: number): Chart {
	const [x, y] = across(direction);
	const turn = 2 * Math.PI * radius;
	return {
		turn,
		flat: corners => {
			const points = corners.map((corner): Point2 => {
				const offset = corner.clone().sub(origin);
				return [Math.atan2(offset.dot(y), offset.dot(x)) * radius, offset.dot(direction)];
			});
			// A triangle over the place where the angle starts anew stays in one piece.
			return points.map(([u, v]) => [u - turn * Math.round((u - points[0][0]) / turn), v]);
		},
		back: ([u, v]) => origin.clone().addScaledVector(direction, v).addScaledVector(x, radius * Math.cos(u / radius)).addScaledVector(y, radius * Math.sin(u / radius)),
	};
}

/** How to lay flat the surface that two faces share, if they lie on each other and look at each other. */
function commonSurface(a: Face, b: Face): Chart | undefined {
	if (a.type === 'plane' && b.type === 'plane') {
		if (a.normal!.dot(b.normal!) > 0 || a.normal!.clone().cross(b.normal!).length() > same) return;
		return Math.abs(b.center.clone().sub(a.center).dot(a.normal!)) <= same ? planeChart(a.center, a.normal!) : undefined;
	}
	if (a.type !== 'cylinder' || b.type !== 'cylinder' || a.side === b.side || Math.abs(a.radius! - b.radius!) > same) return;
	const { origin, direction } = a.axis!;
	if (direction.clone().cross(b.axis!.direction).length() > same) return;
	return b.axis!.origin.clone().sub(origin).cross(direction).length() <= same ? cylinderChart(a.axis!, a.radius!) : undefined;
}

/** What two faces share on a surface that both lie on. */
function sharedArea(a: Face, b: Face, { flat, back, turn }: Chart): Pick<Contact, 'area' | 'center' | 'bounds'> | undefined {
	const region = a.box.clone().expandByScalar(sag).intersect(b.box.clone().expandByScalar(sag));
	const triangles = (face: Face, turns: readonly number[]) => face.corners.filter(corners => new Box3().setFromPoints(corners).intersectsBox(region)).flatMap(corners => {
		const points = counterclockwise(flat(corners));
		return turns.map(by => {
			const moved = points.map(([u, v]): Point2 => [u + by, v]);
			return { points: moved, from: Math.min(...moved.map(([u]) => u)), to: Math.max(...moved.map(([u]) => u)) };
		});
	}).sort((first, second) => first.from - second.from);
	const others = triangles(b, turn ? [-turn, 0, turn] : [0]);
	const bounds = new Box3();
	let [area, u, v] = [0, 0, 0];
	for (const one of triangles(a, [0])) {
		for (const other of others) {
			if (other.from > one.to) break;
			if (other.to < one.from) continue;
			const polygon = shared(one.points, other.points);
			for (let corner = 2; corner < polygon.length; corner++) {
				const [p, q, r] = [polygon[0], polygon[corner - 1], polygon[corner]];
				const size = cross(p, q, r) / 2;
				area += size;
				u += size * (p[0] + q[0] + r[0]) / 3;
				v += size * (p[1] + q[1] + r[1]) / 3;
			}
			for (const point of polygon) bounds.expandByPoint(back(point));
		}
	}
	if (area < smallest) return;
	const center = turn ? a.axis!.origin.clone().addScaledVector(a.axis!.direction, v / area) : back([u / area, v / area]);
	return { area, center, bounds };
}

/** Counts the measurements that a check may still ask the kernel for. */
export interface ContactBudget {
	left: number;
}

/**
 * Where two bodies that touch do so: the surfaces they share, the largest first. Without any, they
 * meet along a line or at a point: the kernel then finds one point of it. Undefined if it finds none.
 */
export async function contacts(
	a: ContactBody, b: ContactBody, measure: (records: Uint8Array[], placements: MeasurePlacement[], picks: PlacedMeasurePick[]) => Promise<MeasureReport>, budget: ContactBudget,
): Promise<Contact[] | undefined> {
	const near: { faces: [number, number]; size: number }[] = [];
	const found: Contact[] = [];
	const others = placedFaces(b);
	for (const one of placedFaces(a)) {
		if (one.box.isEmpty()) continue;
		const box = one.box.clone().expandByScalar(sag);
		for (const other of others) {
			if (other.box.isEmpty() || !box.intersectsBox(other.box)) continue;
			const faces: [number, number] = [one.index, other.index];
			near.push({ faces, size: box.clone().intersect(other.box).getSize(new Vector3()).length() });
			const chart = commonSurface(one, other);
			const common = chart && sharedArea(one, other, chart);
			if (common) found.push({ type: one.type as 'plane' | 'cylinder', faces, ...common });
		}
	}
	if (found.length) return found.sort((first, second) => second.area! - first.area!);
	const placements = [a, b].map(({ matrix }, body) => ({ body, pose: matrix.elements.slice() }));
	// The smaller the place that two faces have in common, the likelier it is the one.
	for (const { faces } of near.sort((first, second) => first.size - second.size)) {
		if (budget.left-- <= 0) return;
		const { minimum } = await measure([a.record, b.record], placements, [{ kind: 'face', body: 0, face: faces[0] }, { kind: 'face', body: 1, face: faces[1] }]);
		if (minimum && minimum.value <= same) return [{ type: 'line or point', faces, center: new Vector3(...minimum.from) }];
	}
}
