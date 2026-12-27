import { Vector3 } from 'three';
import type { RegionFinder } from './meshRecognition';
import { placedCircle, placedPoint, placedShape, referenceMatrix, type MeshPlacement } from './meshReference';
import { outwardAt, squareTo, type MeshCircle, type MeshRegion, type MeshTopology } from './meshRegion';
import { triangleNormal } from './meshShape';
import type { Point3 } from './modelProtocol';

/** A surface that a mesh stands for, where the mesh stands in the part. */
export interface MeshSurface {
	/** A triangle on it, which finds it again. */
	triangle: number;
	/** Without its triangles, in the coordinates of the mesh. */
	region: Omit<MeshRegion, 'triangles'>;
	shape: MeshRegion['shape'];
	/** The ends of a cylinder or a cone, on its axis. */
	ends?: [Point3, Point3];
	/** Of a cone, at its ends. */
	radii?: [number, number];
	/** Round surfaces: of a hole, or of a shaft. */
	side?: 'inside' | 'outside';
	/** How far a cylinder or a cone goes around its axis, in degrees. */
	turn?: number;
	area: number;
	min: Point3;
	max: Point3;
}

export interface MeshSurfaces {
	/** The largest first. */
	surfaces: MeshSurface[];
	/** Of the whole mesh. */
	area: number;
	/** False when the mesh has so many surfaces that small ones were not looked at. */
	complete: boolean;
}

/** A surface with what it has to offer besides itself. */
export interface MeshSurfaceDetail extends MeshSurface {
	corners: Point3[];
	/** Straight edges. */
	edges: [Point3, Point3][];
	circles: MeshCircle[];
}

/** Recognizing takes time, more of it on a scan, whose surfaces are few. */
const most = { exact: 4000, scan: 300 };
/** What a scan has fewer triangles of is noise. */
const leastOfScan = 24;
/** After this many places in a row without a surface, a scan has only its rounded edges left. */
const fruitless = 50;

/** Which degrees around the axis of a round surface its triangles cover. */
function turnOf({ data: { positions, indices } }: MeshTopology, { shape, triangles }: MeshRegion): number | undefined {
	if (shape.kind !== 'cylinder' && shape.kind !== 'cone') return undefined;
	const origin = new Vector3(...shape.origin), axis = new Vector3(...shape.direction), point = new Vector3();
	const [u, v] = squareTo(axis);
	const covered = new Uint8Array(360), full = 2 * Math.PI;
	for (const triangle of triangles) {
		const angles: number[] = [];
		for (let corner = 0; corner < 3; corner++) {
			point.fromArray(positions, indices[triangle * 3 + corner] * 3).sub(origin);
			const x = point.dot(u), y = point.dot(v);
			// The apex of a cone is at no angle.
			if (Math.hypot(x, y) > 1e-9) angles.push(Math.atan2(y, x));
		}
		if (angles.length < 2) continue;
		const from = angles[0];
		const turns = angles.map(angle => angle - from - full * Math.round((angle - from) / full));
		const low = from + Math.min(...turns), high = from + Math.max(...turns);
		for (let degree = Math.round(low * 180 / Math.PI); degree < Math.round(high * 180 / Math.PI); degree++) covered[(degree % 360 + 360) % 360] = 1;
	}
	const turn = covered.reduce((sum, value) => sum + value, 0);
	return turn > 350 ? 360 : turn;
}

export function describeSurface(mesh: MeshTopology, triangle: number, region: MeshRegion, placement: MeshPlacement): MeshSurface {
	const { data } = mesh, { positions, indices } = data;
	const { triangles, ...rest } = region;
	const { shape, extent } = region;
	const matrix = referenceMatrix(placement);
	const low = new Vector3(Infinity, Infinity, Infinity), high = low.clone().negate();
	const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()], middle = new Vector3(), normal = new Vector3();
	let area = 0, out = 0;
	for (const member of triangles) {
		[a, b, c].forEach((corner, index) => corner.fromArray(positions, indices[member * 3 + index] * 3));
		middle.copy(a).add(b).add(c).divideScalar(3);
		triangleNormal(data, member, normal);
		for (const corner of [a, b, c]) {
			const placed = corner.clone().applyMatrix4(matrix);
			low.min(placed);
			high.max(placed);
		}
		const size = b.sub(a).cross(c.sub(a)).length() / 2;
		area += size;
		if (shape.kind !== 'plane') out += size * normal.dot(outwardAt(shape, middle));
	}
	const { scale } = placement;
	const at = (distance: number) => placedPoint(new Vector3(...shape.origin).addScaledVector(new Vector3(...(shape as { direction: Point3 }).direction), distance).toArray(), placement);
	const turn = turnOf(mesh, region);
	return {
		triangle, region: rest, shape: placedShape(shape, placement),
		...(extent ? { ends: [at(extent[0]), at(extent[1])] } : {}),
		...(shape.kind === 'cone' && extent ? { radii: extent.map(distance => Math.abs(distance) * Math.tan(shape.angle) * scale) as [number, number] } : {}),
		...(shape.kind === 'plane' ? {} : { side: out < 0 ? 'inside' as const : 'outside' as const }), ...(turn === undefined ? {} : { turn }),
		area: area * scale ** 2, min: low.toArray(), max: high.toArray(),
	};
}

/** The surfaces of a mesh. Those with large triangles are looked for first. */
export function listSurfaces(mesh: MeshTopology, regions: RegionFinder, isScan: boolean, placement: MeshPlacement): MeshSurfaces {
	const { positions, indices } = mesh.data;
	const count = indices.length / 3, areas = new Float32Array(count);
	const a = new Vector3(), b = new Vector3(), c = new Vector3();
	let total = 0;
	for (let triangle = 0; triangle < count; triangle++) {
		a.fromArray(positions, indices[triangle * 3] * 3);
		areas[triangle] = b.fromArray(positions, indices[triangle * 3 + 1] * 3).sub(a).cross(c.fromArray(positions, indices[triangle * 3 + 2] * 3).sub(a)).length() / 2;
		total += areas[triangle];
	}
	const order = Uint32Array.from({ length: count }, (_, index) => index).sort((one, two) => areas[two] - areas[one] || one - two);
	const seen = new Uint8Array(count);
	const surfaces: MeshSurface[] = [];
	const limit = isScan ? most.scan : most.exact;
	let looked = 0, missed = 0, complete = true;
	for (const triangle of order) {
		if (seen[triangle] || !areas[triangle]) continue;
		if (looked++ === limit) {
			complete = false;
			break;
		}
		const region = regions.at(triangle, placement.scale);
		const known = region.triangles.reduce((sum, member) => sum + seen[member], 0);
		seen[triangle] = 1;
		for (const member of region.triangles) seen[member] = 1;
		// Triangles that strayed from a surface lead to it once more.
		if (isScan && (region.triangles.length < leastOfScan || known > region.triangles.length / 2)) {
			if (++missed === fruitless) break;
			continue;
		}
		missed = 0;
		surfaces.push(describeSurface(mesh, triangle, region, placement));
	}
	return { surfaces: surfaces.sort((one, two) => two.area - one.area), area: total * placement.scale ** 2, complete };
}

export function detailSurface(mesh: MeshTopology, regions: RegionFinder, triangle: number, placement: MeshPlacement): MeshSurfaceDetail {
	const region = regions.at(triangle, placement.scale);
	const { corners, edges, circles } = regions.features(region, placement.scale);
	const place = (point: Point3) => placedPoint(point, placement);
	return {
		...describeSurface(mesh, triangle, region, placement), corners: corners.map(place),
		edges: edges.map(([from, to]) => [place(from), place(to)]), circles: circles.map(circle => placedCircle(circle, placement)),
	};
}
