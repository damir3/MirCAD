/**
 * Writes the examples of the Surface workspace into a folder. Dimensions in mm.
 *
 * - vase.mircad: a revolved surface and a flat patch, stitched and thickened into a solid.
 * - mouse.mircad: walls, a crown and the ground plane that enclose a solid.
 * - patched-panel.mircad: one hole three times, patched to touch, tangent and with the curvature.
 *
 *   npx esbuild tests/assets/surfaces.ts --bundle --platform=node --format=esm \
 *     --external:@bokuweb/zstd-wasm --outfile=node_modules/.surfaces.mjs \
 *     && node node_modules/.surfaces.mjs tests/assets
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SketchDocument } from '../../vendor/svg-sketcher/src/model/sketch';
import type { ModelCameraState } from '../../frontend/src/camera';
import type { DocumentMaterial } from '../../frontend/src/materials';
import { partRecord, type MircadDocument } from '../../frontend/src/mircadDocument';
import type { EdgeKey, FaceKey, PatchContinuity } from '../../frontend/src/modelProtocol';
import type { ProjectParameter } from '../../frontend/src/parameters';
import { emptyProject, type Feature, type ProjectScene, type SweepPathRef } from '../../frontend/src/project';
import { readDocumentFile, writeDocumentFile } from '../../frontend/src/projectFile';

type Point = readonly [x: number, y: number];
type Plane = 'XY' | 'XZ' | 'YZ';
/** Distributes over the union, so that each kind keeps its own fields. */
type Draft<T> = T extends unknown ? Omit<T, 'id'> : never;

/** The curves of a sketch by their names. The sketcher numbers each kind from one. */
class Curves {
	readonly document = new SketchDocument();
	readonly names: string[] = [];

	point([x, y]: Point): string { return this.document.addPoint({ x, y }).id; }

	private keep({ id }: { id: string }): string { this.names.push(id); return id; }

	line(a: string, b: string): string { return this.keep(this.document.addLine(a, b)); }

	spline(...points: Point[]): string { return this.keep(this.document.addControlSpline(points.map(point => this.point(point)))); }

	/** Straight lines through the corners and back to the first. */
	loop(corners: readonly Point[]): string[] {
		const points = corners.map(corner => this.point(corner));
		return points.map((point, i) => this.line(point, points[(i + 1) % points.length]));
	}

	/** An arc over a chord at `base`, from -`half` to `half`, that rises to `base + rise`. */
	crest(half: number, base: number, rise: number): string {
		const radius = (half * half + rise * rise) / (2 * rise);
		return this.keep(this.document.addArc(
			this.point([0, base + rise - radius]), this.point([-half, base]), this.point([half, base]), radius, true));
	}

	/** A rectangle about the origin with round corners. */
	plate(halfLength: number, halfWidth: number, radius: number): void {
		const x = halfLength - radius, y = halfWidth - radius;
		// Each corner: its center, and the directions from it to where its arc starts and ends.
		const corners: [Point, Point, Point][] = [
			[[-x, -y], [-1, 0], [0, -1]], [[x, -y], [0, -1], [1, 0]], [[x, y], [1, 0], [0, 1]], [[-x, y], [0, 1], [-1, 0]],
		];
		const ends = corners.map(([center, from, to]) => {
			const at = (direction: Point) => this.point([center[0] + radius * direction[0], center[1] + radius * direction[1]]);
			const start = at(from), end = at(to);
			this.keep(this.document.addArc(this.point(center), start, end, radius, false));
			return [start, end];
		});
		ends.forEach(([, end], i) => this.line(end, ends[(i + 1) % ends.length][0]));
	}
}

/** A part under construction. Sketches and features share the ids of the timeline. */
class Model {
	readonly project = emptyProject();
	private next = 1;

	sketch(name: string, axis: Plane, draw: (curves: Curves) => void, offset = 0) {
		const curves = new Curves();
		curves.document.runSilentDerivedUpdate(() => draw(curves));
		const id = this.next++;
		this.project.sketches.push({
			id, name, support: null, plane: { axis, z_up: true, offset },
			snapshot: curves.document.takeSnapshot(), links: [], constructionEdges: [],
		});
		return { id, names: curves.names, refs: curves.names.map((curve): SweepPathRef => ({ kind: 'sketch', sketch: id, curve })) };
	}

	add(feature: Draft<Feature>): number {
		const id = this.next++;
		this.project.features.push({ ...feature, id } as Feature);
		return id;
	}

	finish(body: number, name: string): void {
		(this.project.bodyNames ??= {})[body] = name;
		(this.project.bodyMaterials ??= {})[body] = 1;
	}
}

const side = (feature: number, curve: string): FaceKey => ({ feature, role: `side:${curve}` });
const openEdge = (face: FaceKey, border: string): EdgeKey => ({ face, border });

function vase(): Model {
	const model = new Model();
	const profile = model.sketch('Side', 'XZ', curves => curves.spline([28, 0], [52, 38], [14, 78], [34, 120]));
	const axis = model.sketch('Axis', 'XZ', curves => curves.line(curves.point([0, 0]), curves.point([0, 120])));
	const wall = model.add({
		kind: 'surface_revolution', sketch: profile.id, curves: profile.names,
		axis: { kind: 'line', sketch: axis.id, line: axis.names[0] }, extent: 'full', direction: 'one', angle: 360, angle2: 0,
	});
	const curve = profile.names[0];
	const foot = model.add({ kind: 'patch', name: 'Foot', boundary: [{ kind: 'edge', body: wall, edge: openEdge(side(wall, curve), 'from') }] });
	model.add({ kind: 'stitch', bodies: [wall, foot], tolerance: 0.01 });
	// Inwards, so that the profile stays the outside of the vase.
	const solid = model.add({
		kind: 'thicken', bodies: [wall], faces: [], thickness: -2, symmetric: false, operation: 'new', target: null,
		expressions: { 'thicken-thickness': '-wall' },
	});
	const face = (role: string): FaceKey => ({ feature: solid, role });
	const outside = `sheet:${wall}:side:${curve}`, inside = `offset:${wall}:side:${curve}`, rim = `edge:${wall}:side:${curve}:to`;
	model.add({
		kind: 'fillet', name: 'Rim', edges: [inside, outside].map(wall => ({ body: solid, edge: { faces: [face(rim), face(wall)] } })),
		parameters: { type: 'constant', radius: 0.8 }, tangentChain: true,
	});
	model.finish(solid, 'Vase');
	return model;
}

function mouse(): Model {
	const model = new Model();
	const outline = model.sketch('Outline', 'XY', curves => curves.plate(55, 31, 26));
	const across = model.sketch('Crown', 'YZ', curves => curves.crest(45, 0, 14), -70);
	const along = model.sketch('Spine', 'XZ', curves => curves.crest(70, 14, 26));
	const walls = model.add({ kind: 'surface_extrusion', name: 'Walls', sketch: outline.id, curves: outline.names, depth: 50, reverse: false });
	const crown = model.add({
		kind: 'surface_sweep', name: 'Crown surface', sketch: across.id, curves: across.names, path: along.refs,
		chainSelection: true, orientation: 'parallel', twist: 0, endScale: 1,
	});
	const top = `${crown}:side:${across.names[0]}`;
	const round = outline.names.map(name => `${walls}:side:${name}`);
	// The faces round a cell are kept in order.
	const solid = model.add({
		kind: 'boundary_fill', tools: [{ kind: 'body', body: walls }, { kind: 'body', body: crown }, { kind: 'datum', axis: 'XY' }],
		cells: [{ faces: [...round, top, 'plane:2'].sort(), point: [0, 0, 12] }],
		operation: 'new', target: null, removeTools: true,
	});
	model.add({
		kind: 'fillet', name: 'Top edge',
		edges: [{ body: solid, edge: { faces: [{ feature: solid, role: `fill:0:${round[0]}` }, { feature: solid, role: `fill:0:${top}` }] } }],
		parameters: { type: 'constant', radius: 8 }, tangentChain: true, expressions: { 'fillet-radius': 'edge_radius' },
	});
	model.finish(solid, 'Mouse');
	return model;
}

function patchedPanel(): Model {
	const model = new Model();
	const width = 30, length = 70, bow = 14, arch = 40;
	const across = model.sketch('Section', 'YZ', curves => curves.crest(width, 0, bow), -length);
	const along = model.sketch('Path', 'XZ', curves => curves.crest(length, bow, arch));
	const panel = model.add({
		kind: 'surface_sweep', name: 'Panel', sketch: across.id, curves: across.names, path: along.refs,
		chainSelection: true, orientation: 'parallel', twist: 0, endScale: 1,
	});
	// The height of an arc over its chord, `at` from its middle.
	const height = (half: number, rise: number, at: number) => {
		const radius = (half * half + rise * rise) / (2 * rise);
		return Math.sqrt(radius * radius - at * at) - radius + rise;
	};
	const centers = [-42, 0, 42];
	const loops: string[][] = [];
	const holes = model.sketch('Holes', 'XY', curves => {
		for (const x of centers) loops.push(curves.loop([[x - 16, -13], [x + 16, -13], [x + 7, 13], [x - 7, 13]]));
	});
	const cutters = loops.map((curves, i) => model.add({ kind: 'surface_extrusion', name: `Cutter ${i + 1}`, sketch: holes.id, curves, depth: 80, reverse: false }));
	const face = side(panel, across.names[0]);
	const cuts = cutters.map((cutter, i) => model.add({
		kind: 'trim', target: panel, tool: { kind: 'body', body: cutter }, extendTool: false,
		remove: [{ faces: [face], borders: [], point: [centers[i], 0, height(length, arch, centers[i]) + bow] }],
	}));
	model.add({ kind: 'remove', name: 'Remove cutters', selection: cutters.map(body => ({ kind: 'body', body })) });
	const patch = (name: string, hole: number, sides: PatchContinuity[]) => model.add({
		kind: 'patch', name,
		boundary: loops[hole].map((curve, i) => ({
			kind: 'edge', body: panel, edge: openEdge(face, `cut:${cuts[hole]}:${cutters[hole]}:side:${curve}`), continuity: sides[i % sides.length], weight: 1,
		})),
	});
	// The curvature can go on across two opposite sides only.
	const patches = [patch('Touch', 0, ['g0']), patch('Tangent', 1, ['g1']), patch('Curvature', 2, ['g0', 'g2'])];
	model.add({ kind: 'stitch', bodies: [panel, ...patches], tolerance: 0.01 });
	model.finish(panel, 'Panel');
	return model;
}

type Look = [center: [number, number, number], halfHeight: number];

/** From the front right corner and above, with the sketches out of the way. */
function scene({ project }: Model, [center, halfHeight]: Look): ProjectScene {
	const [x, y, z] = center;
	const camera: ModelCameraState = {
		position: [x + 180, y - 240, z + 200], target: center, zoom: 1, near: 0.1, far: 1000,
		framingPlaneZ: 0, center: [0, 0], projection: 'orthographic', halfHeight,
	};
	const sketches = project.sketches.map(({ id }) => id);
	// The surface under what Thicken made, as the app hides it.
	const covered = project.features.flatMap(feature => feature.kind === 'thicken' ? feature.bodies : []);
	return { camera, bodies: { group: true, hidden: covered }, sketches: { group: true, hidden: sketches }, sketchVisibilityOverrides: sketches };
}

const examples: [string, string, Model, Look, Omit<DocumentMaterial, 'id' | 'opacity'>, ProjectParameter[]][] = [
	['vase', 'Vase', vase(), [[0, 0, 60], 85], { name: 'Glazed ceramic', color: '#5b8fa8', metalness: 0, roughness: 0.25 }, [{ name: 'wall', expression: '2' }]],
	['mouse', 'Mouse', mouse(), [[0, 0, 15], 75], { name: 'Graphite plastic', color: '#4a505c', metalness: 0, roughness: 0.55 }, [{ name: 'edge_radius', expression: '8' }]],
	['patched-panel', 'Panel', patchedPanel(), [[0, 0, 27], 85], { name: 'Painted steel', color: '#b8bec6', metalness: 0.4, roughness: 0.35 }, []],
];
for (const [file, name, model, look, finish, parameters] of examples) {
	const document: MircadDocument = {
		parameters, materials: [{ id: 1, opacity: 1, ...finish }],
		parts: [partRecord(1, name, model.project, scene(model, look))], activePart: 1, toolset: 'surface',
	};
	const bytes = new Uint8Array(await writeDocumentFile(document));
	const back = await readDocumentFile(bytes.buffer);
	if (back.toolset !== 'surface' || back.parts[0].project.features.length !== model.project.features.length) throw new Error(`${file} did not read back`);
	const path = join(process.argv[2], `${file}.mircad`);
	writeFileSync(path, bytes);
	console.log(`${path}: ${bytes.length} bytes`);
}
