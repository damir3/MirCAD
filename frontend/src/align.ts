import { Matrix4, Vector3 } from 'three';
import { frameMatrix, identityFrame, readFrame, type Frame, type Joint } from './assembly';
import { jointAlignment } from './assemblySolver';
import { readPointReference, type BodyPointReference } from './construction';
import { datumFrame } from './modelInputs';
import { globalAxisDirection, type DatumAxis, type GlobalAxis } from './modelProtocol';
import { perpendicular, planeFrame } from './snapFrames';

/** A body snap Align can use: a face's centre, a round face's axis, or a point on an edge. */
export type AlignPointReference = Extract<BodyPointReference, { kind: 'faceCenter' | 'faceAxisCenter' | 'edgePoint' }>;

/** Where an Align frame comes from. */
export type AlignSnap =
	| { kind: 'origin' }
	| { kind: 'globalAxis'; axis: GlobalAxis }
	| { kind: 'datum'; axis: DatumAxis }
	/** A construction point, axis or plane. */
	| { kind: 'construction'; id: number }
	| { kind: 'point'; reference: AlignPointReference }
	| { kind: 'sketchPoint'; id: number; sample: string };

/** One end of an alignment: the snap, and the frame it resolved to when it was last placed. */
export interface AlignSide {
	snap: AlignSnap;
	frame: Frame;
}

/** How the From frame sits on the To frame, as a joint's child frame sits on its parent's. */
export type Alignment = Pick<Joint, 'offset' | 'angle' | 'flip'>;

/** The fields Align takes as expressions of the document's parameters. */
export type AlignExpressionKey = 'angle' | 'ox' | 'oy' | 'oz';

export const maxAlignOffset = 1e6;
export const maxAlignAngle = 36_000;

/**
 * The motion that takes the From frame onto the To frame: their Z axes point at each other, so
 * picked faces meet, unless flipped; then the offset along To's axes and the angle about Z.
 */
export function alignMatrix(from: Frame, to: Frame, alignment: Alignment): Matrix4 {
	return frameMatrix(to).multiply(jointAlignment(alignment)).multiply(frameMatrix(from).invert());
}

/** The frame of a snap that needs no geometry: the origin, its axes and its planes. */
export function fixedSnapFrame(snap: AlignSnap): Frame | undefined {
	if (snap.kind === 'origin') return identityFrame();
	if (snap.kind === 'datum') return planeFrame(datumFrame({ axis: snap.axis, offset: 0 }));
	if (snap.kind !== 'globalAxis') return;
	const z = new Vector3(...globalAxisDirection(snap.axis));
	return { origin: [0, 0, 0], x: perpendicular(z).toArray(), z: z.toArray() };
}

export interface AlignSnapNames {
	construction?(id: number): string | undefined;
	sketch?(id: number): string | undefined;
}

/** What a snap is, for the inspector and the status line. */
export function alignSnapLabel(snap: AlignSnap, names: AlignSnapNames = {}): string {
	switch (snap.kind) {
		case 'origin': return 'Origin';
		case 'globalAxis': return `${snap.axis} axis`;
		case 'datum': return `${snap.axis} plane`;
		case 'construction': return names.construction?.(snap.id) ?? 'Construction';
		case 'sketchPoint': {
			const sketch = names.sketch?.(snap.id);
			return sketch ? `${sketch} point` : 'Sketch point';
		}
	}
	const { reference } = snap;
	if (reference.kind === 'faceCenter') return 'Face center';
	if (reference.kind === 'faceAxisCenter') return 'Axis center';
	return reference.at === 'center' ? 'Circle center' : reference.at === 'midpoint' ? 'Edge midpoint' : 'Vertex';
}

function object(value: unknown, message: string): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
	return value as Record<string, unknown>;
}

function identifier(value: unknown, message: string): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(message);
	return value;
}

/** Validate a saved Align snap. */
export function readAlignSnap(value: unknown): AlignSnap {
	const message = 'Invalid Align reference.';
	const data = object(value, message);
	switch (data.kind) {
		case 'origin':
			return { kind: 'origin' };
		case 'globalAxis':
			if (data.axis !== 'X' && data.axis !== 'Y' && data.axis !== 'Z') throw new Error(message);
			return { kind: 'globalAxis', axis: data.axis };
		case 'datum':
			if (data.axis !== 'XY' && data.axis !== 'XZ' && data.axis !== 'YZ') throw new Error(message);
			return { kind: 'datum', axis: data.axis };
		case 'construction':
			return { kind: 'construction', id: identifier(data.id, message) };
		case 'sketchPoint':
			if (typeof data.sample !== 'string' || !data.sample) throw new Error(message);
			return { kind: 'sketchPoint', id: identifier(data.id, message), sample: data.sample };
		case 'point': {
			let reference;
			try {
				reference = readPointReference(data.reference, false);
			} catch {
				throw new Error(message);
			}
			if (reference.kind !== 'faceCenter' && reference.kind !== 'faceAxisCenter' && reference.kind !== 'edgePoint') throw new Error(message);
			return { kind: 'point', reference };
		}
	}
	throw new Error(message);
}

/** Validate a saved Align side: its snap and last frame. */
export function readAlignSide(value: unknown): AlignSide {
	const data = object(value, 'Invalid Align reference.');
	const snap = readAlignSnap(data.snap);
	try {
		return { snap, frame: readFrame(data.frame) };
	} catch {
		throw new Error('Invalid Align frame.');
	}
}

/** Validate a saved offset, angle and flip. */
export function readAlignment(value: unknown): Alignment {
	const data = object(value, 'Invalid Align settings.');
	const { offset, angle, flip } = data;
	if (!Array.isArray(offset) || offset.length !== 3
		|| !offset.every(entry => typeof entry === 'number' && Number.isFinite(entry) && Math.abs(entry) <= maxAlignOffset)) {
		throw new Error('Invalid Align offset.');
	}
	if (typeof angle !== 'number' || !Number.isFinite(angle) || Math.abs(angle) > maxAlignAngle) throw new Error('Invalid Align angle.');
	if (flip !== undefined && typeof flip !== 'boolean') throw new Error('Invalid Align flip.');
	return { offset: [offset[0], offset[1], offset[2]], angle, ...flip ? { flip } : {} };
}
