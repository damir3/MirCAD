/**
 * Writes hinged-box.mircad: an open box whose lid turns on two hinges on its back wall.
 *
 *   npx esbuild tests/assets/hinged-box.ts --bundle --platform=node --format=esm \
 *     --external:@bokuweb/zstd-wasm --outfile=node_modules/.hinged-box.mjs \
 *     && node node_modules/.hinged-box.mjs tests/assets/hinged-box.mircad
 */
import { writeFileSync } from 'node:fs';
import { addOccurrence, emptyAssembly, identityFrame, type Joint, type JointOrigin, type Pose } from '../../frontend/src/assembly';
import type { DocumentMaterial } from '../../frontend/src/materials';
import { partRecord, type MircadDocument } from '../../frontend/src/mircadDocument';
import { emptyProject, type Feature, type Project } from '../../frontend/src/project';
import { solveAssembly } from '../../frontend/src/assemblySolver';
import { readDocumentFile, writeDocumentFile } from '../../frontend/src/projectFile';
import type { PrimitiveShape } from '../../frontend/src/primitives';

type Vec3 = [number, number, number];

// Sizes in mm. The box stands on XY, centred on the origin; the hinges sit on its back (+Y) wall.
const length = 80, width = 50, height = 30, wall = 2, lidThickness = 4;
const barrel = 6, knuckle = 16, leafHeight = 12, leafThickness = 1.5;
/** The hinge axis in box coordinates: behind the back wall, at the rim. */
const axisY = width / 2 + barrel / 2, axisZ = height;
const hingeX = 25;

const primitive = (id: number, plane: 'XY' | 'YZ', point: Vec3, shape: PrimitiveShape, target: number | null = null): Feature => ({
	kind: 'primitive', id, support: null, plane: { axis: plane, offset: 0 }, point,
	shape: shape as never, operation: target === null ? 'new' : 'join', target,
});
const box = (length: number, width: number, height: number): PrimitiveShape => ({ type: 'box', length, width, height });

/** The document's materials: one per colour, named after the first part that uses it. */
const materials: DocumentMaterial[] = [];
const materialFor = (name: string, color: string, metalness: number, roughness: number): number => {
	const existing = materials.find(material => material.color === color);
	if (existing) return existing.id;
	materials.push({ id: materials.length + 1, name, color, opacity: 1, metalness, roughness });
	return materials.length;
};

const project = (features: Feature[], name: string, color: string): Project => ({
	...emptyProject(),
	features,
	bodyNames: { 1: name },
	bodyMaterials: { 1: materialFor(name, color, 0, 0.5) },
});

// An open box: a solid block shelled from its top face.
const boxPart = project([
	primitive(1, 'XY', [0, 0, 0], box(length, width, height)),
	{ kind: 'shell', id: 2, target: 1, faces: [{ feature: 1, role: 'end' }], direction: 'inside', insideThickness: wall, outsideThickness: wall, tangentChain: true },
], 'Box', '#c8a165');

// The lid, with its origin on the hinge axis, so it turns about it.
const lidPart = project([
	primitive(1, 'XY', [0, -axisY, 0], box(length, width, lidThickness)),
	// A small knob at the front.
	primitive(2, 'XY', [0, -axisY - width / 2 + 6, lidThickness], { type: 'cylinder', diameter: 8, height: 4 }, 1),
], 'Lid', '#a07c48');

// A hinge: a knuckle along X about its origin, and a leaf down the box's back wall.
const hingePart = project([
	primitive(1, 'YZ', [-knuckle / 2, 0, 0], { type: 'cylinder', diameter: barrel, height: knuckle }),
	primitive(2, 'XY', [0, -barrel / 2 + leafThickness / 2, -leafHeight], box(knuckle, leafThickness, leafHeight), 1),
], 'Hinge', '#9aa3ad');

const parts = [partRecord(1, 'Box', boxPart), partRecord(2, 'Lid', lidPart), partRecord(3, 'Hinge', hingePart)];

const at = (position: Vec3): Pose => ({ position, rotation: [0, 0, 0, 1] });
const assembly = emptyAssembly();
const boxOccurrence = addOccurrence(assembly, 1, at([0, 0, 0]));
const left = addOccurrence(assembly, 3, at([-hingeX, axisY, axisZ]));
const right = addOccurrence(assembly, 3, at([hingeX, axisY, axisZ]));
const lid = addOccurrence(assembly, 2, at([0, axisY, axisZ]));

const origin = (occurrence: number): JointOrigin => ({ occurrence, snap: { kind: 'origin' }, frame: identityFrame() });
let index = 0;
const joint = (fields: Omit<Joint, 'id' | 'index' | 'angle' | 'values' | 'asBuilt'> & Partial<Joint>): Joint =>
	({ id: assembly.nextId++, index: ++index, angle: 0, values: {}, asBuilt: true, ...fields });
assembly.joints.push(
	joint({ name: 'Left hinge', type: 'rigid', axis: 'z', child: origin(left.id), parent: origin(boxOccurrence.id), offset: [-hingeX, axisY, axisZ] }),
	joint({ name: 'Right hinge', type: 'rigid', axis: 'z', child: origin(right.id), parent: origin(boxOccurrence.id), offset: [hingeX, axisY, axisZ] }),
	// Opening turns the lid back about −X: from closed (0°) to 110° open. The lid is centred on the
	// box, so its origin sits along the axis from the left hinge's, by the offset.
	joint({ name: 'Lid hinge', type: 'revolute', axis: 'x', child: origin(lid.id), parent: origin(left.id), offset: [hingeX, 0, 0], values: { rx: -35 }, limits: { rx: { min: -110, max: 0, rest: 0 } } }),
);
// Save the poses the joints solve to, so the file opens as it stands.
const solution = solveAssembly(assembly);
const unsolved = [...solution.joints].filter(([, status]) => status !== 'ok');
if (unsolved.length) throw new Error(`Joints not solved: ${JSON.stringify(unsolved)}`);
for (const occurrence of assembly.occurrences) occurrence.pose = structuredClone(solution.poses.get(occurrence.id)!);
const lidAt = lid.pose.position;
if (Math.abs(lidAt[0]) > 1e-9) throw new Error(`The lid is off centre: ${lidAt}`);

const document: MircadDocument = {
	parameters: [], materials, parts, activePart: 1, assembly, mode: 'assembly',
};
const bytes = new Uint8Array(await writeDocumentFile(document));
const back = await readDocumentFile(bytes.buffer);
if (back.parts.length !== 3 || back.assembly?.joints.length !== 3 || back.mode !== 'assembly') throw new Error('Did not read back');
writeFileSync(process.argv[2], bytes);
console.log(`${process.argv[2]}: ${bytes.length} bytes`);
