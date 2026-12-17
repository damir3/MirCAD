import type { AlignSnap } from './align';
import type { Frame } from './assembly';
import { faceSnaps, type SnapBodies } from './jointSnaps';
import type { Point3 } from './modelProtocol';

/** A snap Align can take, with the frame it stands for now. */
export interface AlignCandidate {
	snap: AlignSnap;
	frame: Frame;
}

export interface ScreenPoint {
	x: number;
	y: number;
}

/** Where a world point lands on screen, in pixels, or undefined behind the camera. */
export type ToScreen = (point: Point3) => ScreenPoint | undefined;

function screenDistance(point: Point3, toScreen: ToScreen, cursor: ScreenPoint): number {
	const screen = toScreen(point);
	return screen ? Math.hypot(screen.x - cursor.x, screen.y - cursor.y) : Infinity;
}

/** The candidate whose origin is nearest the pointer on screen, within `radius` pixels. */
export function nearestCandidate(
	candidates: readonly AlignCandidate[], toScreen: ToScreen, cursor: ScreenPoint, radius = Infinity,
): AlignCandidate | undefined {
	let best: AlignCandidate | undefined;
	let nearest = radius;
	for (const candidate of candidates) {
		const distance = screenDistance(candidate.frame.origin, toScreen, cursor);
		if (distance < nearest) {
			nearest = distance;
			best = candidate;
		}
	}
	return best;
}

/**
 * The snap on a face nearest the pointer: its centre, its axis, its edges' ends, middles and
 * centres, with frames built the way joints build them.
 */
export function faceCandidate(
	bodies: SnapBodies, body: number, face: number, toScreen: ToScreen, cursor: ScreenPoint,
): AlignCandidate | undefined {
	const candidates = faceSnaps(bodies, body, face).map((snap): AlignCandidate => ({
		snap: { kind: 'point', reference: snap.reference as Extract<AlignSnap, { kind: 'point' }>['reference'] }, frame: snap.frame,
	}));
	return nearestCandidate(candidates, toScreen, cursor);
}

/** Whether a snap stands on one of these bodies, so it moves with them. */
export function snapOnBodies(snap: AlignSnap, bodies: readonly number[]): boolean {
	return snap.kind === 'point' && bodies.includes(snap.reference.body);
}
