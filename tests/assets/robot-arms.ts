/**
 * Writes robot-arms.mircad: an assembly scene to measure Assembly with, 10 parts and 50 components.
 * Seven arms stand on a base plate. Each has a column, a turntable gear, an upper arm, a forearm, a
 * wrist and two fingers: 7 components and 7 joints, with the fingers linked to close together.
 *
 *   npx esbuild tests/assets/robot-arms.ts --bundle --platform=node --format=esm \
 *     --external:@bokuweb/zstd-wasm --outfile=node_modules/.robot-arms.mjs \
 *     && node node_modules/.robot-arms.mjs tests/assets/robot-arms.mircad
 */
import { writeFileSync } from 'node:fs';
import { Matrix4, Vector3 } from 'three';
import {
	addOccurrence, emptyAssembly, matrixPose, type Dof, type DofLimit, type Frame, type Joint, type JointAxis,
	type JointType, type Occurrence,
} from '../../frontend/src/assembly';
import { solveAssembly } from '../../frontend/src/assemblySolver';
import type { DocumentMaterial } from '../../frontend/src/materials';
import { partRecord } from '../../frontend/src/mircadDocument';
import { emptyProject, type Feature, type Project } from '../../frontend/src/project';
import { readDocumentFile, writeDocumentFile } from '../../frontend/src/projectFile';
import type { PrimitiveShape } from '../../frontend/src/primitives';

type Vec3 = [number, number, number];
type Plane = 'XY' | 'XZ' | 'YZ';

const primitive = (id: number, plane: Plane, point: Vec3, shape: PrimitiveShape, join = id > 1): Feature => ({
	kind: 'primitive', id, support: null, plane: { axis: plane, offset: 0 }, point,
	shape: shape as never, operation: join ? 'join' : 'new', target: join ? 1 : null,
});
const box = (length: number, width: number, height: number): PrimitiveShape => ({ type: 'box', length, width, height });
const cylinder = (diameter: number, height: number): PrimitiveShape => ({ type: 'cylinder', diameter, height });
const gear: PrimitiveShape = {
	type: 'gear', gearType: 'spur', module: 2, teeth: 24, pressureAngle: 20, shift: 0, addendum: 1, clearance: 0.25,
	rootRadius: 0.38, backlash: 0, width: 12, bore: 10, rim: 30, base: 3, phase: 0, helix: 0, hand: 'right',
	mateTeeth: 30, shaftAngle: 90, starts: 1, wormDiameter: 10, boreType: 'round', keyWidth: 2, keyDepth: 1,
	flatDepth: 0.5, chamfer: 0, pitchType: 'module', diametralPitch: 32,
};

/** The document's materials: one per colour, named after the first part that uses it. */
const materials: DocumentMaterial[] = [];
const materialFor = (name: string, color: string, metalness: number, roughness: number): number => {
	const existing = materials.find(material => material.color === color);
	if (existing) return existing.id;
	materials.push({ id: materials.length + 1, name, color, opacity: 1, metalness, roughness });
	return materials.length;
};

const part = (name: string, color: string, features: Feature[]): Project => ({
	...emptyProject(),
	features,
	bodyNames: { 1: name },
	bodyMaterials: { 1: materialFor(name, color, 0.1, 0.5) },
});

// Each part's origin is where it joins its parent; arms reach along +X.
const columnHeights = [60, 90, 120];
const gearWidth = 12;
const upperLength = 100, foreLength = 80, wristLength = 24;
/** The shoulder sits this far above the turntable. */
const shoulderLift = 14;
const fingerGap = 8;

const parts = [
	part('Base', '#6b7280', [primitive(1, 'XY', [0, 0, 0], box(420, 300, 10))]),
	...columnHeights.map((height, index) => part(`Column ${['S', 'M', 'L'][index]}`, '#94a3b8', [
		primitive(1, 'XY', [0, 0, 0], box(50, 50, 6)),
		primitive(2, 'XY', [0, 0, 6], cylinder(30, height - 6)),
	])),
	part('Turntable', '#c0a062', [
		primitive(1, 'XY', [0, 0, 0], gear),
		// A fork the shoulder turns in.
		primitive(2, 'XY', [0, 14, gearWidth], box(20, 6, shoulderLift + 10)),
		primitive(3, 'XY', [0, -14, gearWidth], box(20, 6, shoulderLift + 10)),
	]),
	part('Upper arm', '#e07a3a', [
		primitive(1, 'XY', [upperLength / 2, 0, -8], box(upperLength, 16, 16)),
		primitive(2, 'XZ', [0, -11, 0], cylinder(22, 22)),
		primitive(3, 'XZ', [upperLength, -11, 0], cylinder(22, 22)),
	]),
	part('Forearm', '#e8a03a', [
		primitive(1, 'XY', [foreLength / 2, 0, -6], box(foreLength, 12, 12)),
		primitive(2, 'XZ', [foreLength, -9, 0], cylinder(18, 18)),
	]),
	part('Wrist', '#5b7fa6', [
		primitive(1, 'YZ', [0, 0, 0], cylinder(18, wristLength)),
		primitive(2, 'XY', [wristLength + 3, 0, -5], box(6, 40, 10)),
	]),
	part('Finger L', '#3f5f80', [
		primitive(1, 'XY', [6, 0, -4], box(12, 4, 8)),
		primitive(2, 'XY', [16, -1, -3], box(10, 2, 6)),
	]),
	part('Finger R', '#3f5f80', [
		primitive(1, 'XY', [6, 0, -4], box(12, 4, 8)),
		primitive(2, 'XY', [16, 1, -3], box(10, 2, 6)),
	]),
].map((project, index) => partRecord(index + 1, project.bodyNames![1], project));
const partId = (name: string) => parts.find(entry => entry.name === name)!.id;

const assembly = emptyAssembly();
/** Every component's pose with its joints at zero, arms straight out along +X. */
const home = new Map<number, Matrix4>();
const place = (name: string, position: Vec3): Occurrence => {
	const occurrence = addOccurrence(assembly, partId(name));
	home.set(occurrence.id, new Matrix4().makeTranslation(...position));
	return occurrence;
};

/** A frame in a component's part, from a world point and the world axes at home. */
const frameIn = (occurrence: Occurrence, at: Vec3): Frame => {
	const local = new Vector3(...at).applyMatrix4(home.get(occurrence.id)!.clone().invert());
	return { origin: local.toArray() as Vec3, x: [1, 0, 0], z: [0, 0, 1] };
};
let index = 0;
const join = (type: JointType, axis: JointAxis, child: Occurrence, parent: Occurrence, at: Vec3,
	values: Partial<Record<Dof, number>> = {}, limits?: Partial<Record<Dof, DofLimit>>): Joint => {
	const joint: Joint = {
		id: assembly.nextId++, index: ++index, type, axis, offset: [0, 0, 0], angle: 0, asBuilt: true, values,
		child: { occurrence: child.id, snap: { kind: 'fixed' }, frame: frameIn(child, at) },
		parent: { occurrence: parent.id, snap: { kind: 'fixed' }, frame: frameIn(parent, at) },
		...limits ? { limits } : {},
	};
	assembly.joints.push(joint);
	return joint;
};

const base = place('Base', [0, 0, 0]);
const spots: [number, number][] = [[-150, -80], [-50, -80], [50, -80], [150, -80], [-100, 80], [0, 80], [100, 80]];
spots.forEach(([x, y], arm) => {
	const height = columnHeights[arm % 3];
	const top = 10 + height;
	const shoulder = top + gearWidth + shoulderLift;
	const column = place(`Column ${['S', 'M', 'L'][arm % 3]}`, [x, y, 10]);
	const turntable = place('Turntable', [x, y, top]);
	const upper = place('Upper arm', [x, y, shoulder]);
	const fore = place('Forearm', [x + upperLength, y, shoulder]);
	const wrist = place('Wrist', [x + upperLength + foreLength, y, shoulder]);
	const fingerAt = x + upperLength + foreLength + wristLength + 6;
	const left = place('Finger L', [fingerAt, y + fingerGap, shoulder]);
	const right = place('Finger R', [fingerAt, y - fingerGap, shoulder]);

	join('rigid', 'z', column, base, [x, y, 10]).name = `Column ${arm + 1}`;
	join('revolute', 'z', turntable, column, [x, y, top], { rz: arm * 45 - 120 }).name = `Turn ${arm + 1}`;
	join('revolute', 'y', upper, turntable, [x, y, shoulder], { ry: -25 - arm * 5 }, { ry: { min: -90, max: 30 } }).name = `Shoulder ${arm + 1}`;
	join('revolute', 'y', fore, upper, [x + upperLength, y, shoulder], { ry: 40 + arm * 5 }, { ry: { min: -10, max: 140 } }).name = `Elbow ${arm + 1}`;
	join('revolute', 'x', wrist, fore, [x + upperLength + foreLength, y, shoulder], { rx: arm * 25 }).name = `Wrist ${arm + 1}`;
	const grip = join('slider', 'y', left, wrist, [fingerAt, y + fingerGap, shoulder], { ty: -3 }, { ty: { min: -fingerGap + 2, max: 6 } });
	grip.name = `Grip ${arm + 1}`;
	const follow = join('slider', 'y', right, wrist, [fingerAt, y - fingerGap, shoulder], { ty: 3 }, { ty: { min: -6, max: fingerGap - 2 } });
	follow.name = `Grip ${arm + 1} follower`;
	assembly.motionLinks.push({
		id: assembly.nextId++, index: arm + 1, name: `Fingers ${arm + 1}`,
		driver: { joint: grip.id, dof: 'ty' }, driven: { joint: follow.id, dof: 'ty' }, ratio: -1, offset: 0,
	});
});

// Save the poses the joints solve to, so the file opens as it stands.
for (const occurrence of assembly.occurrences) occurrence.pose = matrixPose(home.get(occurrence.id)!);
const solution = solveAssembly(assembly);
for (const occurrence of assembly.occurrences) {
	const pose = solution.poses.get(occurrence.id);
	if (pose) occurrence.pose = structuredClone(pose);
}
const unsolved = [...solution.joints].filter(([, status]) => status !== 'ok');
if (unsolved.length) throw new Error(`Joints not solved: ${JSON.stringify(unsolved)}`);

const document = { parameters: [], materials, parts, activePart: 1, assembly, mode: 'assembly' as const };
const bytes = new Uint8Array(await writeDocumentFile(document));
const back = await readDocumentFile(bytes.buffer);
if (back.parts.length !== 10 || back.assembly?.occurrences.length !== 50) throw new Error('Did not read the scene back.');
writeFileSync(process.argv[2], bytes);
console.log(`${process.argv[2]}: ${parts.length} parts, ${assembly.occurrences.length} components, ${assembly.joints.length} joints, ${bytes.length} bytes`);
