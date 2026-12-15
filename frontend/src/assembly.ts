import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { PartRecord } from './mircadDocument';

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

/** Where a part sits in the assembly: a rotation about the part's origin, then a translation. */
export interface Pose {
	position: Vec3;
	/** A unit quaternion, x y z w. */
	rotation: Quat;
}

/** One placed copy of a part. */
export interface Occurrence {
	id: number;
	part: number;
	/** The number in its default name, "Part:2". It stays the same when other copies go. */
	index: number;
	name?: string;
	pose: Pose;
	grounded?: boolean;
	hidden?: boolean;
}

export interface Assembly {
	occurrences: Occurrence[];
	nextId: number;
}

export type WorkspaceMode = 'model' | 'assembly';

export const occurrenceNameLimit = 120;
export const identityPose = (): Pose => ({ position: [0, 0, 0], rotation: [0, 0, 0, 1] });
export const emptyAssembly = (): Assembly => ({ occurrences: [], nextId: 1 });

export function occurrenceName(occurrence: Occurrence, parts: readonly Pick<PartRecord, 'id' | 'name'>[]): string {
	if (occurrence.name) return occurrence.name;
	const part = parts.find(entry => entry.id === occurrence.part);
	return `${part?.name ?? 'Missing part'}:${occurrence.index}`;
}

/** Place a new copy of `part`. The first copy in an assembly is grounded. */
export function addOccurrence(assembly: Assembly, part: number, pose: Pose = identityPose()): Occurrence {
	const index = assembly.occurrences.reduce((max, entry) => entry.part === part ? Math.max(max, entry.index) : max, 0) + 1;
	const occurrence: Occurrence = { id: assembly.nextId++, part, index, pose: structuredClone(pose) };
	if (!assembly.occurrences.length) occurrence.grounded = true;
	assembly.occurrences.push(occurrence);
	return occurrence;
}

export function poseMatrix(pose: Pose, target = new Matrix4()): Matrix4 {
	return target.compose(new Vector3(...pose.position), new Quaternion(...pose.rotation), new Vector3(1, 1, 1));
}

export function matrixPose(matrix: Matrix4): Pose {
	const position = new Vector3();
	const rotation = new Quaternion();
	matrix.decompose(position, rotation, new Vector3());
	rotation.normalize();
	return { position: clean(position.toArray()), rotation: clean(rotation.toArray()) as Quat };
}

/** Rotation in degrees about X, Y and Z, applied Z first, as the Move tool shows it. */
export function poseAngles(pose: Pose): Vec3 {
	const euler = new Euler().setFromQuaternion(new Quaternion(...pose.rotation), 'ZYX');
	return clean([euler.x, euler.y, euler.z].map(value => value * 180 / Math.PI) as Vec3, 1e-7);
}

export function anglesRotation(angles: Vec3): Quat {
	const [x, y, z] = angles.map(value => value * Math.PI / 180);
	return clean(new Quaternion().setFromEuler(new Euler(x, y, z, 'ZYX')).toArray()) as Quat;
}

/** Turn `pose` about `pivot` by `angles`, then move it by `translation`, all in assembly coordinates. */
export function movePose(pose: Pose, pivot: Vec3, translation: Vec3, angles: Vec3): Pose {
	const rotation = new Matrix4().makeRotationFromQuaternion(new Quaternion(...anglesRotation(angles)));
	const move = new Matrix4().makeTranslation(pivot[0] + translation[0], pivot[1] + translation[1], pivot[2] + translation[2])
		.multiply(rotation)
		.multiply(new Matrix4().makeTranslation(-pivot[0], -pivot[1], -pivot[2]));
	return matrixPose(move.multiply(poseMatrix(pose)));
}

function clean<T extends number[]>(values: T, tolerance = 1e-12): T {
	return values.map(value => Math.abs(value) < tolerance ? 0 : value) as T;
}

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid assembly.');
	return value as Record<string, unknown>;
}

function identifier(value: unknown): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) throw new Error('Invalid assembly.');
	return value;
}

function finiteTuple(value: unknown, length: number): number[] {
	if (!Array.isArray(value) || value.length !== length || !value.every(entry => typeof entry === 'number' && Number.isFinite(entry))) {
		throw new Error('Invalid component position.');
	}
	return value as number[];
}

function readPose(value: unknown): Pose {
	const data = object(value);
	const position = finiteTuple(data.position, 3) as Vec3;
	const rotation = finiteTuple(data.rotation, 4) as Quat;
	const length = Math.hypot(...rotation);
	if (length < 1e-9) throw new Error('Invalid component position.');
	return { position: [...position], rotation: rotation.map(entry => entry / length) as Quat };
}

/** Validate saved assembly data against the document's part identifiers. */
export function readAssembly(value: unknown, parts: ReadonlySet<number>): Assembly {
	const data = object(value);
	if (!Array.isArray(data.occurrences)) throw new Error('Invalid assembly.');
	const ids = new Set<number>();
	const occurrences = data.occurrences.map((value): Occurrence => {
		const entry = object(value);
		const id = identifier(entry.id);
		if (ids.has(id)) throw new Error('Duplicate component identifier.');
		ids.add(id);
		const part = identifier(entry.part);
		if (!parts.has(part)) throw new Error('A component refers to a missing part.');
		const occurrence: Occurrence = { id, part, index: identifier(entry.index), pose: readPose(entry.pose) };
		if (entry.name !== undefined) {
			if (typeof entry.name !== 'string') throw new Error('Invalid component name.');
			const name = entry.name.trim().slice(0, occurrenceNameLimit);
			if (name) occurrence.name = name;
		}
		if (entry.grounded === true) occurrence.grounded = true;
		if (entry.hidden === true) occurrence.hidden = true;
		return occurrence;
	});
	const nextId = identifier(data.nextId);
	if (occurrences.some(occurrence => occurrence.id >= nextId)) throw new Error('Invalid assembly.');
	return { occurrences, nextId };
}
