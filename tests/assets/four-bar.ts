/**
 * Writes four-bar.mircad: a crank-rocker four-bar linkage, a closed loop of four revolute joints.
 * Animate "Drive" and the crank turns all the way round while the rocker swings; drag the rocker
 * and it stops where the crank can follow no further.
 *
 *   npx esbuild tests/assets/four-bar.ts --bundle --platform=node --format=esm \
 *     --external:@bokuweb/zstd-wasm --outfile=node_modules/.four-bar.mjs \
 *     && node node_modules/.four-bar.mjs tests/assets/four-bar.mircad
 */
import { writeFileSync } from 'node:fs';
import { Vector3 } from 'three';
import { addOccurrence, emptyAssembly, poseMatrix, type Joint, type JointOrigin, type Pose } from '../../frontend/src/assembly';
import { settleAssembly, solveAssembly } from '../../frontend/src/assemblySolver';
import type { DocumentMaterial } from '../../frontend/src/materials';
import { partRecord, type MircadDocument } from '../../frontend/src/mircadDocument';
import type { PrimitiveShape } from '../../frontend/src/primitives';
import { emptyProject, type Feature, type Project } from '../../frontend/src/project';
import { readDocumentFile, writeDocumentFile } from '../../frontend/src/projectFile';

type Vec3 = [number, number, number];

// Sizes in mm. The crank is the shortest link and the shortest and longest together are shorter
// than the other two (40 + 120 < 100 + 80), so the crank turns all the way round.
const length = { crank: 40, coupler: 120, rocker: 80, ground: 100 };
const plateHeight = 8, thickness = 6, width = 12, gap = 2;
/** Where the crank's and the rocker's lower faces sit; the coupler rides a layer above them. */
const linkZ = plateHeight + gap;

const primitive = (id: number, point: Vec3, shape: PrimitiveShape, join = id > 1): Feature => ({
	kind: 'primitive', id, support: null, plane: { axis: 'XY', offset: 0 }, point,
	shape: shape as never, operation: join ? 'join' : 'new', target: join ? 1 : null,
});

/** A link along X from its pivot at the origin: a bar with round ends, and a spacer boss on top at the far end. */
const bar = (span: number, boss: boolean): Feature[] => [
	primitive(1, [span / 2, 0, 0], { type: 'box', length: span, width, height: thickness }),
	primitive(2, [0, 0, 0], { type: 'cylinder', diameter: width, height: thickness }),
	primitive(3, [span, 0, 0], { type: 'cylinder', diameter: width, height: thickness }),
	...boss ? [primitive(4, [span, 0, thickness], { type: 'cylinder', diameter: 8, height: gap })] : [],
];

/** The document's materials: one for each part. */
const materials: DocumentMaterial[] = [];
const materialFor = (name: string, color: string): number =>
	materials.push({ id: materials.length + 1, name, color, opacity: 1, metalness: 0.2, roughness: 0.45 });

const part = (name: string, color: string, features: Feature[]): Project => ({
	...emptyProject(),
	features,
	bodyNames: { 1: name },
	bodyMaterials: { 1: materialFor(name, color) },
});

const parts = [
	part('Base', '#4b5563', [
		primitive(1, [length.ground / 2, 20, 0], { type: 'box', length: length.ground + 140, width: 260, height: plateHeight }),
		// Spacer bosses the crank and the rocker turn on.
		primitive(2, [0, 0, plateHeight], { type: 'cylinder', diameter: 10, height: gap }),
		primitive(3, [length.ground, 0, plateHeight], { type: 'cylinder', diameter: 10, height: gap }),
	]),
	part('Crank', '#d97706', bar(length.crank, true)),
	part('Coupler', '#2563eb', bar(length.coupler, false)),
	part('Rocker', '#16a34a', bar(length.rocker, true)),
].map((project, index) => partRecord(index + 1, project.bodyNames![1], project));

const assembly = emptyAssembly();
const at = (position: Vec3): Pose => ({ position, rotation: [0, 0, 0, 1] });
const base = addOccurrence(assembly, 1, at([0, 0, 0]));
base.grounded = true;
const crank = addOccurrence(assembly, 2, at([0, 0, linkZ]));
const coupler = addOccurrence(assembly, 3, at([0, 0, linkZ + thickness + gap]));
const rocker = addOccurrence(assembly, 4, at([length.ground, 0, linkZ]));

/** A frame at `origin` in a component's part, axes along the part's. */
const on = (occurrence: number, origin: Vec3): JointOrigin => ({ occurrence, snap: { kind: 'fixed' }, frame: { origin, x: [1, 0, 0], z: [0, 0, 1] } });
let index = 0;
const joint = (name: string, parent: JointOrigin, child: JointOrigin, rz: number): Joint => {
	const result: Joint = { id: assembly.nextId++, index: ++index, name, type: 'revolute', axis: 'z', angle: 0, offset: [0, 0, 0], asBuilt: true, values: { rz }, parent, child };
	assembly.joints.push(result);
	return result;
};
const drive = joint('Drive', on(base.id, [0, 0, linkZ]), on(crank.id, [0, 0, 0]), 60);
// Rough values: the loop closes them when it is solved.
joint('Crank pin', on(crank.id, [length.crank, 0, thickness + gap]), on(coupler.id, [0, 0, 0]), -40);
joint('Rocker pivot', on(base.id, [length.ground, 0, linkZ]), on(rocker.id, [0, 0, 0]), 80);
const pin = joint('Rocker pin', on(rocker.id, [length.rocker, 0, thickness + gap]), on(coupler.id, [length.coupler, 0, 0]), 0);

// Close the loop and save where it puts everything, so the file opens as it stands.
const solution = solveAssembly(assembly, { pinned: [drive.id] });
const unsolved = [...solution.joints].filter(([, status]) => status !== 'ok');
if (solution.open.size || unsolved.length) throw new Error(`The loop does not close: ${JSON.stringify(unsolved)}`);
settleAssembly(assembly, solution);
for (const occurrence of assembly.occurrences) occurrence.pose = structuredClone(solution.poses.get(occurrence.id)!);

// The crank turns all the way round with the loop closed, the coupler on both pins.
const tip = (pose: Pose, x: number, z = 0) => new Vector3(x, 0, z).applyMatrix4(poseMatrix(pose));
let last = solveAssembly(assembly);
for (let angle = 60; angle <= 420; angle += 5) {
	const turned = solveAssembly(assembly, { values: new Map([[drive.id, { rz: angle }]]), guess: last.values });
	const gapAt = tip(turned.poses.get(coupler.id)!, length.coupler).distanceTo(tip(turned.poses.get(rocker.id)!, length.rocker, thickness + gap));
	if (turned.open.size || turned.joints.get(pin.id) !== 'ok' || gapAt > 1e-3) throw new Error(`The loop opens with the crank at ${angle}°`);
	last = turned;
}

const document: MircadDocument = { parameters: [], materials, parts, activePart: 1, assembly, mode: 'assembly' };
const bytes = new Uint8Array(await writeDocumentFile(document));
const back = await readDocumentFile(bytes.buffer);
if (back.parts.length !== 4 || back.assembly?.joints.length !== 4 || back.mode !== 'assembly') throw new Error('Did not read the scene back.');
writeFileSync(process.argv[2], bytes);
console.log(`${process.argv[2]}: ${parts.length} parts, ${assembly.occurrences.length} components, ${assembly.joints.length} joints, ${bytes.length} bytes`);
