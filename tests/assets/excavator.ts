/**
 * Excavator linkage in its raised, extended position. Dimensions in mm.
 *
 *   npx esbuild tests/assets/excavator.ts --bundle --platform=node --format=esm \
 *     --external:@bokuweb/zstd-wasm --outfile=node_modules/.excavator.mjs \
 *     && node node_modules/.excavator.mjs tests/assets/excavator.mircad
 */
import { writeFileSync } from 'node:fs';
import { Matrix4, Vector2, Vector3 } from 'three';
import { SketchDocument } from '../../vendor/svg-sketcher/src/model/sketch';
import { addOccurrence, emptyAssembly, matrixPose, poseMatrix, type Frame, type Joint, type Occurrence } from '../../frontend/src/assembly';
import { cylinderPath } from '../../frontend/src/assemblyLinkage';
import { solveAssembly } from '../../frontend/src/assemblySolver';
import type { ModelCameraState } from '../../frontend/src/camera';
import type { DocumentMaterial } from '../../frontend/src/materials';
import { partRecord, type PartRecord } from '../../frontend/src/mircadDocument';
import type { PrimitiveShape } from '../../frontend/src/primitives';
import { emptyProject } from '../../frontend/src/project';
import { readDocumentFile, writeDocumentFile } from '../../frontend/src/projectFile';

type Point = [x: number, z: number];
type Corner = [x: number, z: number, radius?: number];
type Bore = [center: Point, radius: number];

const materials: DocumentMaterial[] = [];
function finish(name: string, color: string, metalness = 0.12, roughness = 0.48) {
	const id = materials.length + 1;
	materials.push({ id, name, color, opacity: 1, metalness, roughness });
	return id;
}
const green = finish('Sage enamel', '#78b690');
const baseGreen = finish('Green enamel', '#258233');
const graphite = finish('Graphite', '#383e4c', 0.32);
const steel = finish('Steel', '#989da1', 0.52);
const chrome = finish('Chrome', '#d2d6d9', 0.68, 0.26);
const dark = finish('Gunmetal', '#71817d', 0.44);

// Draw the side elevation in XZ. Each rounded corner has two tangent points and a circular arc.
function profile(corners: Corner[], holes: Bore[], [ox, oz]: Point) {
	const sketch = new SketchDocument();
	sketch.runSilentDerivedUpdate(() => {
		const point = (p: Vector2) => sketch.addPoint({ x: p.x - ox, y: p.y - oz }).id;
		const vertices = corners.map(([x, z]) => new Vector2(x, z));
		const ends = vertices.map((p, i) => {
			const r = corners[i][2];
			if (!r) {
				const id = point(p);
				return [id, id];
			}
			const n = vertices.length;
			const a = vertices[(i + n - 1) % n].clone().sub(p).normalize();
			const b = vertices[(i + 1) % n].clone().sub(p).normalize();
			const halfAngle = Math.acos(a.dot(b)) / 2;
			const distance = r / Math.tan(halfAngle);
			const start = point(p.clone().addScaledVector(a, distance));
			const end = point(p.clone().addScaledVector(b, distance));
			const center = point(p.clone().addScaledVector(a.clone().add(b).normalize(), r / Math.sin(halfAngle)));
			sketch.addArc(center, start, end, r, a.cross(b) > 0);
			return [start, end];
		});
		ends.forEach(([, end], i) => sketch.addLine(end, ends[(i + 1) % ends.length][0]));
		for (const [center, radius] of holes) sketch.addCircle(point(new Vector2(...center)), radius);
	});
	return sketch.takeSnapshot();
}

// Sketches and features share the timeline's id space. Each new body starts at its first feature.
class Solid {
	project = emptyProject();
	private next = 1;
	private body: number | null = null;
	constructor(readonly origin: Point = [0, 0]) {}

	private operation(cut: boolean) {
		const target = this.body;
		this.body ??= this.next;
		const operation = cut ? 'cut' : target ? 'join' : 'new';
		return { id: this.next++, operation, target, support: null } as const;
	}

	newBody(name: string, material: number, build: () => void) {
		this.body = null;
		const first = this.project.features.length;
		build();
		const id = this.project.features[first].id;
		(this.project.bodyNames ??= {})[id] = name;
		(this.project.bodyMaterials ??= {})[id] = material;
	}

	plate(name: string, y: number, width: number, corners: Corner[], holes: Bore[] = []) {
		this.extrude(name, 'XZ', y + width / 2, width, corners, holes, false);
	}

	deck(name: string, z: number, thickness: number, corners: Corner[], holes: Bore[] = []) {
		this.extrude(name, 'XY', z, thickness, corners, holes, false);
	}

	private extrude(name: string, axis: 'XY' | 'XZ', offset: number, depth: number, corners: Corner[], holes: Bore[], cut: boolean) {
		const sketch = this.next++;
		this.project.sketches.push({
			id: sketch, name: name + ' profile', support: null, plane: { axis, z_up: true, offset },
			snapshot: profile(corners, holes, this.origin), links: [], constructionEdges: [],
		});
		this.project.features.push({ ...this.operation(cut), kind: 'extrusion', name, sketch, region: null, depth, reverse: false });
	}

	trimXY(name: string, z: number, depth: number, corners: Corner[]) {
		this.extrude(name, 'XY', z, depth, corners, [], true);
	}

	primitive(axis: 'XY' | 'XZ' | 'YZ', point: [number, number, number], shape: PrimitiveShape, cut = false) {
		this.project.features.push({ ...this.operation(cut), kind: 'primitive', plane: { axis, offset: 0 }, point, shape });
	}

	cylinder(axis: 'XY' | 'XZ' | 'YZ', point: [number, number, number], diameter: number, height: number, cut = false) {
		this.primitive(axis, point, { type: 'cylinder', diameter, height }, cut);
	}
}

const parts: PartRecord[] = [];
const assembly = emptyAssembly();
function part(name: string, material: number, solid: Solid) {
	const { project } = solid;
	const body = project.features[0].id;
	project.bodyNames = { [body]: name, ...project.bodyNames };
	project.bodyMaterials = { [body]: material, ...project.bodyMaterials };
	const id = parts.length + 1;
	parts.push(partRecord(id, name, project));
	return (y = 0, angle = 0, [x, z] = solid.origin) =>
		addOccurrence(assembly, id, matrixPose(new Matrix4().makeRotationY(angle).setPosition(x, y, z)));
}

// Joint frames are measured from the same pin centres as the bores, in the saved pose.
function joint(name: string, parent: Occurrence, child: Occurrence, [x, z]: Point, type: Joint['type'] = 'revolute',
	options: Pick<Joint, 'passive' | 'limits'> = {}) {
	const axis = type === 'slider' ? 'x' : 'y';
	const direction = new Vector3(1, 0, 0);
	if (type === 'slider') direction.transformDirection(poseMatrix(parent.pose));
	const y = child.pose.position[1];
	const end = (component: Occurrence) => {
		const local = poseMatrix(component.pose).invert();
		const frame: Frame = {
			origin: new Vector3(x, y, z).applyMatrix4(local).toArray(),
			x: direction.clone().transformDirection(local).toArray(),
			z: direction.clone().cross(new Vector3(0, 1, 0)).transformDirection(local).toArray(),
		};
		return { occurrence: component.id, snap: { kind: 'fixed' as const }, frame };
	};
	assembly.joints.push({
		id: assembly.nextId++, index: assembly.joints.length + 1, name, type, axis, asBuilt: true,
		parent: end(parent), child: end(child), offset: [0, 0, 0], angle: 0, values: {}, ...options,
	});
}

const foot: Point = [0, 24], elbow: Point = [-295, 587], wrist: Point = [-745, 657];
const liftBase: Point = [54, 162], liftEnd: Point = [-95, 409];
const crowdBase: Point = [-119, 235], crowdEnd: Point = [-214, 573];
const curlBase: Point = [-300, 644], rockerPivot: Point = [-682, 647];
const knuckle: Point = [-647, 744], lug: Point = [-723, 721];

const mount = new Solid();
const cheek: Corner[] = [[-37, 0, 25], [29, 137, 10], [124, 137], [124, 10], [72, 0, 4]];
const cheekBores: Bore[] = [[foot, 10], [[56, 77], 20]];
mount.plate('Left cheek', -52, 14, cheek, cheekBores);
mount.primitive('XY', [103, 0, 0], { type: 'box', length: 44, width: 104, height: 137 });
mount.plate('Right cheek', 52, 14, cheek, cheekBores);
mount.deck('Mounting flange', 0, 14, [
	[68, -65, 9], [153, -65, 9], [153, 65, 9], [68, 65, 9],
], [[[139, -44], 6], [[139, 44], 6]]);
mount.deck('Cylinder saddle', 133, 9, [
	[41, -65, 10], [139, -65, 10], [139, 65, 10], [41, 65, 10],
]);
for (const y of [-24, 24]) {
	mount.plate('Lift lug', y, 10, [[43, 140], [30, 181, 18], [71, 181, 17], [84, 140]], [[liftBase, 9]]);
}
// A common vertical bore runs through the boss, rear web and mounting foot.
mount.cylinder('XY', [104, 0, 140], 42, 9);
mount.cylinder('XY', [104, 0, 147], 34, 18);
mount.cylinder('XY', [104, 0, -1], 26, 168, true);
mount.newBody('Flanged bushing', steel, () => mount.cylinder('XY', [104, 0, 141], 25.9, 25));
mount.cylinder('XY', [104, 0, 165], 37, 4);
mount.cylinder('XY', [104, 0, 140], 19, 30, true);

// Keep the fasteners inside the bracket part, out of the assembly tree.
for (const x of [55, 114]) for (const y of [-51, 51]) {
	mount.newBody('Saddle bolt', dark, () => mount.cylinder('XY', [x, y, 142], 19, 2));
	const hex: Corner[] = Array.from({ length: 6 }, (_, i) =>
		[x + 8 * Math.cos(i * Math.PI / 3), y + 8 * Math.sin(i * Math.PI / 3)]);
	mount.deck('Hex head', 143, 7, hex);
}
const base = part('Mounting bracket', baseGreen, mount)();

const boomBody = new Solid(foot);
const boomOutline: Corner[] = [
	[-20, 0, 12], [-244, 345, 15], [-349, 664, 29], [-100, 456], [-58, 437, 26],
	[-84, 350, 14], [34, 0, 19],
];
const boomBores: Bore[] = [[foot, 10], [elbow, 10], [liftEnd, 9], [crowdBase, 9]];
boomBody.plate('Left boom plate', -36, 12, boomOutline, boomBores);
boomBody.plate('Lower web', 0, 64, [[-30, 29], [-181, 263], [-157, 249], [-16, 34]]);
boomBody.plate('Right boom plate', 36, 12, boomOutline, boomBores);
const boom = part('Boom', green, boomBody)();
joint('Boom pivot', base, boom, foot, 'revolute', { limits: { ry: { min: -24, max: 25 } } });

const dipper = new Solid(elbow);
const stickOutline: Corner[] = [
	[-772, 633, 17], [-154, 539, 21], [-298, 683, 19], [-474, 653, 14], [-769, 685, 15],
];
const stickBores: Bore[] = [[elbow, 10], [wrist, 9], [rockerPivot, 7], [crowdEnd, 9], [curlBase, 7]];
dipper.plate('Left stick plate', -19, 10, stickOutline, stickBores);
dipper.plate('Spine', 0, 32, [[-663, 622], [-362, 578], [-365, 603], [-663, 645]]);
dipper.plate('Right stick plate', 19, 10, stickOutline, stickBores);
const stick = part('Dipper arm', green, dipper)();
joint('Dipper pivot', boom, stick, elbow, 'revolute', { limits: { ry: { min: -45, max: 30 } } });

// Draw the open bowl square to its cutting edge, then tip the whole profile
// around the existing wrist. Both mounting holes stay on the linkage pins.
const pitch = 13 * Math.PI / 180;
const lugInBucket = new Vector2(lug[0] - wrist[0], lug[1] - wrist[1]).rotateAround(new Vector2(), pitch);
const scoop = new Solid();
// Concentric bends keep the rolled back and floor 8 mm thick.
scoop.plate('Rolled shell', 0, 184, [
	[-142, -209], [28, -209, 88], [28, -76, 40], [-80, -76],
	[-80, -84], [20, -84, 32], [20, -201, 80], [-142, -201],
]);
const side: Corner[] = [
	[-146, -211, 3], [31, -211, 91], [31, -71, 43], [-76, -71, 9],
	[-93, -132, 112], [-137, -191, 18],
];
for (const y of [-94, 94]) {
	scoop.plate(y < 0 ? 'Left cheek' : 'Right cheek', y, 10, side, [
		[[-99, -163], 2.5], [[-115, -184], 2.5],
	]);
}
scoop.plate('Top crossmember', 0, 178, [[-78, -78], [3, -78], [3, -66], [-78, -66]]);
for (const y of [-31, 31]) {
	scoop.plate('Bucket ear', y, 10, [
		[-72, -68], [-33, -14, 23], [-14, 84, 17], [25, 84, 17], [19, 0, 36], [1, -68],
	], [[[0, 0], 9], [lugInBucket.toArray(), 7]]);
}
scoop.plate('Cutting edge', 0, 178, [
	[-148, -211], [-117, -211], [-113, -209], [-113, -201], [-122, -198], [-148, -201],
]);
const toothStations = [-72, -36, 0, 36, 72];
for (const y of toothStations) {
	scoop.plate('Tooth adapter', y, 22, [
		[-157, -214], [-119, -214, 4], [-99, -202], [-109, -195, 4], [-157, -193, 3],
	]);
}

// Separate bodies keep the yellow finish without adding occurrences or rigid joints.
const yellow = finish('Wear steel yellow', '#efb731', 0.26);
for (const [i, y] of toothStations.entries()) {
	const name = 'Tooth ' + (i + 1);
	scoop.newBody(name, yellow, () => scoop.plate(name, y, 24, [
		[-194, -216], [-157, -214], [-157, -194], [-166, -194, 4], [-193, -211],
	]));
	for (const side of [-1, 1]) {
		scoop.trimXY(side < 0 ? 'Left taper' : 'Right taper', -189, 30, [
			[-197, y + 6 * side], [-159, y + 13 * side], [-159, y + 16 * side], [-197, y + 16 * side],
		]);
	}
}
const bucket = part('Bucket', graphite, scoop)(0, pitch, wrist);
joint('Bucket pivot', stick, bucket, wrist, 'revolute', { limits: { ry: { min: -60, max: 30 } } });

const lever = new Solid(rockerPivot);
lever.plate('Rocker', 0, 9, [[-702, 650, 10], [-651, 705, 45], [-660, 759, 13], [-630, 754, 10],
	[-627, 699, 33], [-680, 628, 12]], [[rockerPivot, 7], [knuckle, 7]]);
const rocker = part('Bucket rocker', steel, lever);
const dogbone = new Solid(lug);
dogbone.plate('Tie', 0, 8, [[-740, 703, 13], [-632, 735, 12], [-632, 763, 12], [-740, 731, 12]], [[lug, 7], [knuckle, 7]]);
const link = part('Bucket link', steel, dogbone);

const left = rocker(-33), right = rocker(33);
for (const [side, arm, tie] of [['Left', left, link(-17)], ['Right', right, link(17)]] as const) {
	joint(side + ' rocker', stick, arm, rockerPivot, 'revolute', { passive: true });
	joint(side + ' knuckle', arm, tie, knuckle, 'revolute', { passive: true });
	joint(side + ' bucket link', bucket, tie, lug, 'revolute', { passive: true });
}

// Local X follows the cylinder. The polished rod slides inside a bored barrel.
function actuator(name: string, parent: Occurrence, child: Occurrence, a: Point, b: Point, radius: number) {
	const dx = b[0] - a[0], dz = b[1] - a[1];
	const angle = -Math.atan2(dz, dx);
	const length = Math.hypot(dx, dz);
	const end = Math.round(length * 0.68);
	const diameter = 3 * radius;
	const eye = (body: Solid) => {
		body.cylinder('XZ', [0, -diameter / 2, 0], 4 * radius, diameter);
		body.cylinder('XZ', [0, -diameter, 0], 2 * radius, 2 * diameter, true);
	};
	const barrel = new Solid();
	eye(barrel);
	barrel.cylinder('YZ', [radius + 2, 0, 0], diameter, end - radius - 2);
	barrel.cylinder('YZ', [end - 10, 0, 0], diameter + 4, 10);
	barrel.cylinder('YZ', [30, 0, 0], 1.8 * radius + 0.5, end - 29, true);
	const tube = part(name + ' cylinder', steel, barrel)(0, angle, a);
	const piston = new Solid();
	eye(piston);
	piston.cylinder('YZ', [-end + 22, 0, 0], 1.8 * radius, end - 24 - radius);
	const rod = part(name + ' piston', chrome, piston)(0, angle, b);
	joint(name + ' trunnion', parent, tube, a, 'revolute', { passive: true });
	// Keep the tip inside the bore, clear of both the bottom and the end cap.
	const insertion = 2 * end - 22 - length;
	joint(name + ' stroke', tube, rod, b, 'slider', {
		passive: true, limits: { tx: { min: insertion - end + 31, max: insertion - 10 } },
	});
	joint(name + ' rod end', child, rod, b, 'revolute', { passive: true });
}
actuator('Lift', base, boom, liftBase, liftEnd, 9);
actuator('Crowd', boom, stick, crowdBase, crowdEnd, 9);
actuator('Curl', stick, left, curlBase, knuckle, 7);

// Each cylinder moves monotonically between the two pivot stops. Use that travel for
// dragging and animation, checking that both stops fit inside the physical bore.
for (const slider of assembly.joints.filter(entry => entry.type === 'slider')) {
	const { pivot } = cylinderPath(assembly, slider)!;
	const { min, max } = pivot.limits!.ry!;
	const travel = [min, max].map(ry => {
		const solution = solveAssembly(assembly, { values: new Map([[pivot.id, { ry }]]) });
		if (solution.joints.get(slider.id) !== 'ok') throw new Error('Insufficient travel for ' + slider.name);
		return solution.values.get(slider.id)!.tx!;
	});
	slider.limits = { tx: { min: Math.min(...travel), max: Math.max(...travel) } };
}

function pin(radius: number, length: number) {
	const axle = new Solid();
	axle.cylinder('XZ', [0, -length / 2, 0], radius * 2 - 0.4, length);
	for (const y of [-length / 2, length / 2 - 3]) axle.cylinder('XZ', [0, y, 0], radius * 2 + 5, 3);
	axle.cylinder('XZ', [0, -length / 2 - 1, 0], radius * 1.35, length + 2, true);
	const place = part('Pin Ø' + 2 * radius + ' × ' + length, dark, axle);
	return (name: string, parent: Occurrence, at: Point) => joint(name + ' pin', parent, place(0, 0, at), at, 'rigid');
}
pin(10, 126)('Foot', base, foot);
pin(10, 92)('Elbow', boom, elbow);
const boomPin = pin(9, 92);
boomPin('Lift', boom, liftEnd);
boomPin('Crowd', boom, crowdBase);
pin(9, 66)('Trunnion', base, liftBase);
pin(9, 56)('Stick', stick, crowdEnd);
pin(9, 80)('Bucket', bucket, wrist);
pin(7, 56)('Curl', stick, curlBase);
const linkPin = pin(7, 84);
linkPin('Rocker', stick, rockerPivot);
linkPin('Knuckle', left, knuckle);
linkPin('Link', bucket, lug);

const assemblyCamera: ModelCameraState = {
	projection: 'orthographic', target: [-404, 0, 380], position: [-1694, -1680, 1210],
	center: [0, 0], zoom: 1, halfHeight: 418, near: 1, far: 5000, framingPlaneZ: 0,
};
const bytes = new Uint8Array(await writeDocumentFile({
	parameters: [], materials, parts, activePart: 1, assembly, assemblyCamera, mode: 'assembly',
}));
const back = await readDocumentFile(bytes.buffer, async () => { throw new Error('Unexpected legacy geometry'); });
if (back.mode !== 'assembly' || back.parts.length !== parts.length || back.assembly?.occurrences.length !== assembly.occurrences.length
	|| back.assembly.joints.length !== assembly.joints.length) throw new Error('Incomplete assembly');
for (const [id, status] of solveAssembly(back.assembly).joints) {
	if (status !== 'ok') throw new Error('Joint ' + id + ': ' + status);
}
writeFileSync(process.argv[2], bytes);
console.log(process.argv[2], parts.length, 'parts,', assembly.occurrences.length, 'components,', assembly.joints.length, 'joints');
