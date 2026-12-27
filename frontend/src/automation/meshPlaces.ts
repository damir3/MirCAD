import { Vector3 } from 'three';
import { regionAxis, regionPlane, type MeshAxisInput, type MeshPlaneInput, type MeshPointInput } from '../meshInputs';
import { meshDirection, meshPoint, type MeshReference } from '../meshReference';
import type { MeshSurfaceDetail } from '../meshSurfaces';
import type { Point3 } from '../modelProtocol';
import type { MeshReader } from './meshReader';
import { isTriple, onlyFields, type Fields } from './references';

const surfaceForms = '"surface": number of read_reference or "near": [x, y, z]';
export const meshPlaneForms = `a flat surface of a mesh: { "reference": id, ${surfaceForms} }`;
export const meshAxisForms = `the axis of a round surface of a mesh: { "reference": id, ${surfaceForms} }, or its straight edge nearest to a point: { "reference": id, "edge": [x, y, z] }`;
export const meshPointForms = '{ "reference": id, "snap": [x, y, z] } for the corner of a mesh, or the center of a hole or a ball of it, nearest to that; or { "reference": id, "surface": number } for the middle of a surface, or of its axis';

const asRegion = ({ region }: MeshSurfaceDetail) => ({ ...region, triangles: [] });
const nearest = <T>(list: readonly T[], point: Point3, distance: (entry: T, point: Vector3) => number): T | undefined => {
	const at = new Vector3(...point);
	return list.map(entry => ({ entry, away: distance(entry, at) })).sort((a, b) => a.away - b.away)[0]?.entry;
};

function segmentDistance([a, b]: readonly [Point3, Point3], point: Vector3): number {
	const from = new Vector3(...a), along = new Vector3(...b).sub(from), size = along.lengthSq();
	const t = size ? Math.min(1, Math.max(0, point.clone().sub(from).dot(along) / size)) : 0;
	return point.distanceTo(from.addScaledVector(along, t));
}

/** Finds the places on meshes that an agent names, as inputs that move with the mesh. */
export class MeshPlaces {
	constructor(private readonly items: () => readonly MeshReference[], private readonly reader: MeshReader) {}

	item(id: unknown, what: string): MeshReference {
		const items = this.items();
		const item = items.find(entry => entry.id === id);
		if (!item) throw new Error(`${what}: there is no reference ${String(id)}. There ${items.length ? `are: ${items.map(entry => `${entry.id} (${entry.name})`).join(', ')}` : 'are none: open_file adds an STL or 3MF file as one'}.`);
		return item;
	}

	private async surface(value: Fields, what: string): Promise<{ item: MeshReference; found: MeshSurfaceDetail }> {
		const item = this.item(value.reference, what);
		const { surface, near } = value;
		if ((surface === undefined) === (near === undefined)) throw new Error(`${what}: give ${surfaceForms}.`);
		if (surface !== undefined && !Number.isInteger(surface)) throw new Error(`${what}: surface is a number that read_reference gives.`);
		if (near !== undefined && !isTriple(near)) throw new Error(`${what}: near is a point, three numbers.`);
		return { item, found: await this.reader.surface(item, (surface ?? near) as number | Point3) };
	}

	/** A flat surface, or the axis of a round one. */
	async planeOrAxis(value: Fields, what: string): Promise<MeshPlaneInput | MeshAxisInput> {
		onlyFields(value, ['reference', 'surface', 'near'], what);
		const { item, found } = await this.surface(value, what);
		const input = regionPlane(item.id, asRegion(found)) ?? regionAxis(item.id, asRegion(found));
		if (!input) throw new Error(`${what}: this surface of “${item.name}” is a ${found.shape.kind}. Take a flat one, a cylinder or a cone.`);
		return input;
	}

	async plane(value: Fields, what: string): Promise<MeshPlaneInput> {
		const input = await this.planeOrAxis(value, what);
		if (input.kind !== 'meshPlane') throw new Error(`${what}: this surface of the mesh is round. Take a flat one: read_reference finds them with type "plane".`);
		return input;
	}

	async axis(value: Fields, what: string): Promise<MeshAxisInput> {
		if (value.edge !== undefined) {
			onlyFields(value, ['reference', 'edge'], what);
			if (!isTriple(value.edge)) throw new Error(`${what}: edge is a point near the edge, three numbers.`);
			const item = this.item(value.reference, what);
			const edge = nearest((await this.reader.surface(item, value.edge)).edges, value.edge, segmentDistance);
			if (!edge) throw new Error(`${what}: there is no straight edge of “${item.name}” near this point. A scan has none: take the line where two planes meet, or the axis of a round surface.`);
			return { kind: 'meshAxis', reference: item.id, points: [meshPoint(edge[0], item), meshPoint(edge[1], item)] };
		}
		const input = await this.planeOrAxis(value, what);
		if (input.kind !== 'meshAxis') throw new Error(`${what}: this surface of the mesh is flat, and has no axis. read_reference finds round ones with type "cylinder".`);
		return input;
	}

	async point(value: Fields, what: string): Promise<MeshPointInput> {
		const input = (item: MeshReference, point: Point3, normal: Point3): MeshPointInput =>
			({ kind: 'meshPoint', reference: item.id, point: meshPoint(point, item), normal: meshDirection(normal, item) });
		if (value.snap !== undefined) {
			onlyFields(value, ['reference', 'snap'], what);
			if (!isTriple(value.snap)) throw new Error(`${what}: snap is a point, three numbers.`);
			const item = this.item(value.reference, what);
			const { shape, corners, circles } = await this.reader.surface(item, value.snap);
			const way = 'direction' in shape ? shape.direction : undefined;
			const samples = [
				...circles.map(({ center, normal }) => ({ point: center, normal: way ?? normal })), ...corners.map(point => ({ point, normal: way ?? [0, 0, 1] as Point3 })),
				...(shape.kind === 'sphere' ? [{ point: shape.origin, normal: [0, 0, 1] as Point3 }] : []),
			];
			const found = nearest(samples, value.snap, ({ point }, at) => at.distanceTo(new Vector3(...point)));
			if (!found) throw new Error(`${what}: the surface of “${item.name}” there has no corner and no center. Give { "surface" } for its middle, or a point as [x, y, z].`);
			return input(item, found.point, found.normal);
		}
		onlyFields(value, ['reference', 'snap', 'surface', 'near'], what);
		const { item, found: { shape, ends } } = await this.surface(value, what);
		const middle = ends ? new Vector3(...ends[0]).lerp(new Vector3(...ends[1]), 0.5).toArray() : shape.origin;
		return input(item, middle, 'direction' in shape ? shape.direction : [0, 0, 1]);
	}
}
