import { Box3, Matrix4, Vector3 } from 'three';
import { poseMatrix, type Occurrence, type Pose } from './assembly';
import type { InterferencePair, InterferenceResult, ModelMesh } from './modelProtocol';

/** A body of a placed component, as the check sees it. */
export interface PlacedBody {
	occurrence: number;
	body: number;
	/** Native record of the body, in its part's coordinates. */
	record: Uint8Array;
	/** Mesh positions in part coordinates, for the broad phase. */
	positions: ArrayLike<number>;
	pose: Pose;
}

/** Overlaps smaller than this, in mm³, are contact: faces that touch. */
export const touchVolume = 1e-3;

export interface Interference {
	a: { occurrence: number; body: number };
	b: { occurrence: number; body: number };
	/** Shared volume in mm³; 0 for a failed check. */
	volume: number;
	mesh?: ModelMesh;
	failure?: string;
}

function placedBounds(entry: PlacedBody): Box3 {
	const bounds = new Box3();
	const matrix = poseMatrix(entry.pose);
	const point = new Vector3();
	for (let index = 0; index + 2 < entry.positions.length; index += 3) {
		bounds.expandByPoint(point.set(entry.positions[index], entry.positions[index + 1], entry.positions[index + 2]).applyMatrix4(matrix));
	}
	return bounds;
}

/**
 * Pairs of bodies of different components whose bounding boxes meet, so they may share
 * material. Bodies of one component are never checked against each other. `margin` widens the
 * boxes in mm, so faces that only touch are still paired.
 */
export function candidatePairs(bodies: readonly PlacedBody[], margin = 1e-4): [number, number][] {
	const boxes = bodies.map(entry => placedBounds(entry).expandByScalar(margin));
	const pairs: [number, number][] = [];
	for (let a = 0; a < bodies.length; a++) {
		if (boxes[a].isEmpty()) continue;
		for (let b = a + 1; b < bodies.length; b++) {
			if (bodies[a].occurrence === bodies[b].occurrence || boxes[b].isEmpty()) continue;
			if (boxes[a].intersectsBox(boxes[b])) pairs.push([a, b]);
		}
	}
	return pairs;
}

const elements = (pose: Pose) => Array.from(poseMatrix(pose, new Matrix4()).elements);

/** The worker request for candidate pairs: each record once, each pair placed by its components' poses. */
export function interferenceRequest(bodies: readonly PlacedBody[], pairs: readonly [number, number][]): { records: Uint8Array[]; pairs: InterferencePair[] } {
	const indices = new Map<Uint8Array, number>();
	const records: Uint8Array[] = [];
	const index = (body: number) => {
		const { record } = bodies[body];
		let known = indices.get(record);
		if (known === undefined) {
			known = records.push(record) - 1;
			indices.set(record, known);
		}
		return known;
	};
	return {
		records,
		pairs: pairs.map(([a, b]) => ({ a: index(a), b: index(b), poseA: elements(bodies[a].pose), poseB: elements(bodies[b].pose) })),
	};
}

/** The checked pairs that share material, largest first; contact too when `touching`. */
export function interferences(
	bodies: readonly PlacedBody[], pairs: readonly [number, number][], results: readonly InterferenceResult[], touching = false,
): Interference[] {
	const found: Interference[] = [];
	pairs.forEach(([a, b], index) => {
		const result = results[index];
		if (!result) return;
		const ids = { a: { occurrence: bodies[a].occurrence, body: bodies[a].body }, b: { occurrence: bodies[b].occurrence, body: bodies[b].body } };
		if ('failure' in result) found.push({ ...ids, volume: 0, failure: result.failure });
		else if (touching || result.volume >= touchVolume) found.push({ ...ids, volume: result.volume, mesh: result.mesh });
	});
	return found.sort((x, y) => y.volume - x.volume);
}

/** What the results depend on: the components' parts and poses. A change makes them out of date. */
export function interferenceKey(occurrences: readonly Pick<Occurrence, 'id' | 'part'>[], poses: ReadonlyMap<number, Pose>, partKeys: ReadonlyMap<number, string>): string {
	return JSON.stringify(occurrences.map(entry => [entry.id, partKeys.get(entry.part) ?? '', poses.get(entry.id) ?? null]));
}
