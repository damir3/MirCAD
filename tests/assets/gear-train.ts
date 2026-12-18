/**
 * Writes gear-train.mircad: three spur gears in mesh on pins of a base plate, and a rack beside the
 * first. Motion links turn them together: animate "Drive" and the others follow.
 *
 *   npx esbuild tests/assets/gear-train.ts --bundle --platform=node --format=esm \
 *     --external:@bokuweb/zstd-wasm --outfile=node_modules/.gear-train.mjs \
 *     && node node_modules/.gear-train.mjs tests/assets/gear-train.mircad
 */
import { writeFileSync } from 'node:fs';
import { addOccurrence, emptyAssembly, identityFrame, type Joint, type JointOrigin, type Pose } from '../../frontend/src/assembly';
import { gearRatio } from '../../frontend/src/assemblyMotion';
import { solveAssembly } from '../../frontend/src/assemblySolver';
import type { DocumentMaterial } from '../../frontend/src/materials';
import { partRecord, type MircadDocument } from '../../frontend/src/mircadDocument';
import type { GearShape, PrimitiveShape } from '../../frontend/src/primitives';
import { emptyProject, type Feature, type Project } from '../../frontend/src/project';
import { readDocumentFile, writeDocumentFile } from '../../frontend/src/projectFile';

type Vec3 = [number, number, number];

// Sizes in mm. The plate stands on XY, centred on the origin; the gears turn about Z on its pins.
const module = 2, gearWidth = 10, bore = 10;
const plateHeight = 8, gap = 2, pin = bore - 0.4;
/** Where the gears' lower faces sit. */
const gearZ = plateHeight + gap;
const teeth = { drive: 20, idler: 30, output: 12 };
const rackTeeth = 20;
/** The gears' axes along X: each pair in mesh stands its pitch radii apart. */
const pitch = (z: number) => module * z / 2;
const driveX = -55;
const idlerX = driveX + pitch(teeth.drive) + pitch(teeth.idler);
const outputX = idlerX + pitch(teeth.idler) + pitch(teeth.output);
/** The rack runs along Y on the drive gear's −X side, its pitch line on the gear's pitch circle. */
const rackX = driveX - pitch(teeth.drive);

const primitive = (id: number, point: Vec3, shape: PrimitiveShape, join = id > 1): Feature => ({
	kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point,
	shape: shape as never, operation: join ? 'join' : 'new', target: join ? 1 : null,
});

// Teeth with play, as for printing, so gears in mesh do not overlap.
const gear = (fields: Partial<GearShape>): GearShape => ({
	type: 'gear', gearType: 'spur', module, teeth: 20, pressureAngle: 20, shift: 0, addendum: 1, clearance: 0.3,
	rootRadius: 0.38, backlash: 0.15, width: gearWidth, bore, rim: 5, base: 6, phase: 0, helix: 0, hand: 'right',
	mateTeeth: 30, shaftAngle: 90, starts: 1, wormDiameter: 10, boreType: 'round', keyWidth: 2, keyDepth: 1,
	flatDepth: 0.5, chamfer: 0.3, pitchType: 'module', diametralPitch: 32, ...fields,
});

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
	bodyMaterials: { 1: materialFor(name, color, 0.2, 0.45) },
});

// Each gear's origin is on its axis at its lower face. At phase 0 a gear has a tooth on +X; a
// gear meshing on its −X side needs a space there: half a tooth's turn when the other has a tooth
// facing it. The drive gear (20) has a tooth on +X, so the idler (30) turns half a tooth; the
// idler then has a space on +X, so the output (12) keeps its tooth on −X.
const halfTooth = (z: number) => 180 / z;
const parts = [
	part('Base', '#4b5563', [
		primitive(1, [-10, 0, 0], { type: 'box', length: 200, width: 140, height: plateHeight }),
		...[driveX, idlerX, outputX].map((x, index) =>
			primitive(index + 2, [x, 0, plateHeight], { type: 'cylinder', diameter: pin, height: gap + gearWidth + 4 })),
		// A rail along the rack's back.
		primitive(5, [rackX - 12, 0, plateHeight], { type: 'box', length: 4, width: 140, height: gap + gearWidth }),
	]),
	part('Drive gear', '#d97706', [
		primitive(1, [0, 0, 0], gear({ teeth: teeth.drive })),
		// A crank pin, so its turn shows.
		primitive(2, [pitch(teeth.drive) - 7, 0, gearWidth], { type: 'cylinder', diameter: 5, height: 8 }),
	]),
	part('Idler gear', '#2563eb', [primitive(1, [0, 0, 0], gear({ teeth: teeth.idler, phase: halfTooth(teeth.idler) }))]),
	part('Output gear', '#16a34a', [primitive(1, [0, 0, 0], gear({ teeth: teeth.output }))]),
	// The rack's origin is on its pitch line at its middle; its teeth face its +Y. An even number of
	// teeth leaves a space at the middle, for the drive gear's tooth on −X.
	part('Rack', '#9ca3af', [primitive(1, [0, 0, 0], gear({ gearType: 'rack', teeth: rackTeeth, base: 6 }))]),
].map((project, index) => partRecord(index + 1, project.bodyNames![1], project));
const gearOf = (index: number) => (parts[index].project.features[0] as Extract<Feature, { kind: 'primitive' }>).shape as GearShape;

const at = (position: Vec3): Pose => ({ position, rotation: [0, 0, 0, 1] });
const assembly = emptyAssembly();
const base = addOccurrence(assembly, 1, at([0, 0, 0]));
base.grounded = true;
const drive = addOccurrence(assembly, 2, at([driveX, 0, gearZ]));
const idler = addOccurrence(assembly, 3, at([idlerX, 0, gearZ]));
const output = addOccurrence(assembly, 4, at([outputX, 0, gearZ]));
const rack = addOccurrence(assembly, 5, at([rackX, 0, gearZ]));

const origin = (occurrence: number): JointOrigin => ({ occurrence, snap: { kind: 'origin' }, frame: identityFrame() });
/** A frame on the plate where a component's axis stands: the joint turns and slides about it. */
const onBase = (at: Vec3): JointOrigin => ({ occurrence: base.id, snap: { kind: 'fixed' }, frame: { origin: at, x: [1, 0, 0], z: [0, 0, 1] } });
let index = 0;
const joint = (fields: Omit<Joint, 'id' | 'index' | 'angle' | 'values' | 'asBuilt' | 'offset'> & Partial<Joint>): Joint => {
	const result: Joint = { id: assembly.nextId++, index: ++index, angle: 0, values: {}, asBuilt: true, offset: [0, 0, 0], ...fields };
	assembly.joints.push(result);
	return result;
};
const driveJoint = joint({ name: 'Drive', type: 'revolute', axis: 'z', child: origin(drive.id), parent: onBase([driveX, 0, gearZ]), limits: { rz: { min: -120, max: 120 } } });
const idlerJoint = joint({ name: 'Idler', type: 'revolute', axis: 'z', child: origin(idler.id), parent: onBase([idlerX, 0, gearZ]) });
const outputJoint = joint({ name: 'Output', type: 'revolute', axis: 'z', child: origin(output.id), parent: onBase([outputX, 0, gearZ]) });
// Turned a quarter, the rack's teeth face +X, towards the drive gear, and it slides along Y.
const rackJoint = joint({ name: 'Rack', type: 'slider', axis: 'y', child: origin(rack.id), parent: onBase([rackX, 0, gearZ]), angle: -90 });

// The ratios Motion Link offers for gears in mesh, `sense` −1 where the driven one's axis runs
// against the way the teeth move it.
const link = (name: string, driver: Joint, driverGear: number, driverDof: 'rz', driven: Joint, drivenGear: number, drivenDof: 'rz' | 'ty', sense = 1) => {
	const mesh = gearRatio({ gear: gearOf(driverGear), dof: driverDof }, { gear: gearOf(drivenGear), dof: drivenDof });
	if (mesh === undefined) throw new Error(`No gear ratio for ${name}`);
	const ratio = sense * mesh;
	assembly.motionLinks.push({ id: assembly.nextId++, index: assembly.motionLinks.length + 1, name, driver: { joint: driver.id, dof: driverDof }, driven: { joint: driven.id, dof: drivenDof }, ratio, offset: 0 });
};
link('Drive → Idler', driveJoint, 1, 'rz', idlerJoint, 2, 'rz');
link('Idler → Output', idlerJoint, 2, 'rz', outputJoint, 3, 'rz');
// Turning +Z, the drive gear's teeth on its −X side move −Y.
link('Drive → Rack', driveJoint, 1, 'rz', rackJoint, 4, 'ty', -1);

// Save the poses the joints solve to, so the file opens as it stands.
const solution = solveAssembly(assembly);
const unsolved = [...solution.joints].filter(([, status]) => status !== 'ok');
if (unsolved.length) throw new Error(`Joints not solved: ${JSON.stringify(unsolved)}`);
for (const occurrence of assembly.occurrences) occurrence.pose = structuredClone(solution.poses.get(occurrence.id)!);

// Turning the drive gear turns the chain: the output by 20/12 the same way, the rack along.
driveJoint.values = { rz: 36 };
const turned = solveAssembly(assembly);
const angle = (id: number) => {
	const [, , z, w] = turned.poses.get(id)!.rotation;
	return 2 * Math.atan2(z, w) * 180 / Math.PI;
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
// Each gear turns on its own axis.
for (const [occurrence, x] of [[drive, driveX], [idler, idlerX], [output, outputX]] as const) {
	const [px, py, pz] = turned.poses.get(occurrence.id)!.position;
	if (!near(px, x) || !near(py, 0) || !near(pz, gearZ)) throw new Error(`A gear left its axis: ${[px, py, pz]}`);
}
const rackMoved = turned.poses.get(rack.id)!.position[1];
if (!near(turned.poses.get(rack.id)!.position[0], rackX)) throw new Error('The rack left its rail.');
if (!near(angle(rack.id), -90) || !near(angle(idler.id), -36 * teeth.drive / teeth.idler) || !near(angle(output.id), 36 * teeth.drive / teeth.output) || !near(rackMoved, -Math.PI * module * teeth.drive / 10)) {
	throw new Error(`The chain does not follow: idler ${angle(idler.id)}, output ${angle(output.id)}, rack ${angle(rack.id)}° ${rackMoved}`);
}
driveJoint.values = {};

const document: MircadDocument = { parameters: [], materials, parts, activePart: 1, assembly, mode: 'assembly' };
const bytes = new Uint8Array(await writeDocumentFile(document));
// A file this new holds no legacy records to encode.
const back = await readDocumentFile(bytes.buffer, async () => { throw new Error('No legacy records.'); });
if (back.parts.length !== 5 || back.assembly?.motionLinks.length !== 3 || back.mode !== 'assembly') throw new Error('Did not read the scene back.');
writeFileSync(process.argv[2], bytes);
console.log(`${process.argv[2]}: ${parts.length} parts, ${assembly.occurrences.length} components, ${assembly.joints.length} joints, ${assembly.motionLinks.length} links, ${bytes.length} bytes`);
