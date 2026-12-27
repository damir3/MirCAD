import { Quaternion, Vector3 } from 'three';
import { anglesRotation } from '../assembly';
import { maxReferenceTolerance, minReferenceOpacity, minReferenceTolerance, movedReference, placedBounds, scaledReference, type MeshPlacement, type MeshReference } from '../meshReference';
import type { Point3 } from '../modelProtocol';
import { placementChange, placeReference, turnsOnPlane, type PlacePicks } from '../referencePlacement';
import type { MeshPlaces } from './meshPlaces';
import type { MeshReader } from './meshReader';
import { sectionPlanes, type ReferenceFields, type ReferencePlace } from './protocol';
import { isFields, isTriple, onlyFields, type Fields } from './references';

const placementFields = ['scale', 'position', 'rotation', 'place', 'move', 'turn', 'pivot'] as const;
const placeFields = ['plane', 'surface', 'along', 'origin', 'flip', 'angle'];

/** How to put a mesh on an origin plane, by places on it where it is now. */
async function placing(item: MeshReference, place: ReferencePlace, places: MeshPlaces): Promise<(start: MeshPlacement) => MeshPlacement> {
	onlyFields(place as Fields, placeFields, 'place');
	const { plane = 'XY', surface, along, origin, flip = false, angle = 0 } = place;
	if (!sectionPlanes.includes(plane)) throw new Error('place: plane is XY, XZ or YZ.');
	if (typeof flip !== 'boolean' || !Number.isFinite(angle)) throw new Error('place: flip is true or false, and angle is a number.');
	const own = (value: unknown, what: string): Fields => {
		if (!isFields(value)) throw new Error(`${what} is a place on the mesh: { "surface": number } or { "near": [x, y, z] }${what === 'place: origin' ? ', or { "snap": [x, y, z] }' : what === 'place: along' ? ', or { "edge": [x, y, z] }' : ''}.`);
		return { ...value, reference: item.id };
	};
	const direction = ({ points: [a, b] }: { points: readonly [Point3, Point3] }): Point3 => new Vector3(...b).sub(new Vector3(...a)).normalize().toArray();
	const picks: PlacePicks = {};
	if (surface !== undefined) {
		const input = await places.planeOrAxis(own(surface, 'place: surface'), 'place: surface');
		picks.surface = input.kind === 'meshPlane' ? { origin: input.origin, direction: input.normal, round: false }
			: { origin: new Vector3(...input.points[0]).lerp(new Vector3(...input.points[1]), 0.5).toArray(), direction: direction(input), round: true };
	}
	if (along !== undefined) {
		const value = own(along, 'place: along');
		const input = value.edge === undefined ? await places.planeOrAxis(value, 'place: along') : await places.axis(value, 'place: along');
		picks.direction = input.kind === 'meshPlane' ? input.normal : direction(input);
		if (!turnsOnPlane(picks, picks.direction)) throw new Error('place: along stands square to the plane once the surface lies on it. Take an edge or an axis that lies in the plane.');
	}
	if (origin !== undefined) picks.origin = (await places.point(own(origin, 'place: origin'), 'place: origin')).point;
	if (!picks.surface && !picks.direction && !picks.origin && !angle) throw new Error('place needs a surface, along or origin.');
	return start => placeReference(start, picks, { plane, flip, angle });
}

/** The reference with other settings. Those of its place are made in one order: scale, pose or plane, move and turn. */
export async function editedReference(item: MeshReference, { op: _op, id: _id, ...fields }: ReferenceFields & Fields, places: (item: MeshReference) => MeshPlaces, reader: MeshReader): Promise<MeshReference> {
	onlyFields(fields, [...placementFields, 'opacity', 'tolerance'], 'edit_reference');
	const { scale, position, rotation, place, move, turn, pivot, opacity, tolerance } = fields as ReferenceFields;
	if (!Object.values(fields).some(value => value !== undefined)) throw new Error(`Nothing to change: give some of ${[...placementFields, 'opacity', 'tolerance'].join(', ')}.`);
	for (const [name, value] of Object.entries({ position, rotation, move, turn, pivot })) if (value !== undefined && !isTriple(value)) throw new Error(`${name} is three numbers.`);
	if (place !== undefined && !isFields(place)) throw new Error('place is { "plane", "surface", "along", "origin", "flip", "angle" }.');
	if (place && (position || rotation)) throw new Error('Give place, or position and rotation.');
	if (pivot && !turn) throw new Error('pivot is for turn.');
	const data = reader.data(item.mesh);
	const middle = (placement: MeshPlacement): Point3 => {
		const { min, max } = placedBounds(data, placement);
		return min.map((value, axis) => (value + max[axis]) / 2) as unknown as Point3;
	};
	let next: MeshReference = structuredClone(item);
	const set = ({ pose, scale: size }: MeshPlacement) => {
		const [x, y, z, w] = new Quaternion(...pose.rotation).normalize().toArray();
		next = { ...next, pose: { position: pose.position, rotation: [x, y, z, w] }, scale: size };
	};
	// First, as what is near enough to be one surface depends on it.
	if (tolerance === null) delete next.tolerance;
	else if (tolerance !== undefined) {
		if (!(tolerance >= minReferenceTolerance && tolerance <= maxReferenceTolerance)) throw new Error(`tolerance is from ${minReferenceTolerance} to ${maxReferenceTolerance} mm, or null.`);
		next.tolerance = tolerance;
	}
	if (opacity !== undefined) {
		if (!(opacity >= minReferenceOpacity && opacity <= 1)) throw new Error(`opacity is from ${minReferenceOpacity} to 1.`);
		next.opacity = opacity;
	}
	// The agent names places as it has read them, before the scale.
	const put = place && await placing(next, place, places(next));
	if (scale !== undefined) {
		if (!(Number.isFinite(scale) && scale > 0)) throw new Error('scale is the millimeters in a unit of the file, more than 0.');
		set(scaledReference(next, scale, middle(next)));
	}
	if (position || rotation) set({ pose: { position: position ?? next.pose.position, rotation: rotation ? anglesRotation(rotation) : next.pose.rotation }, scale: next.scale });
	if (put) set(put(next));
	if (move || turn) set(movedReference(next, placementChange(pivot ?? middle(next), move ?? [0, 0, 0], turn ?? [0, 0, 0])));
	return next;
}
