import assert from 'node:assert/strict';
import type { PartOperation } from '../frontend/src/automation/protocol';
import { defaultSetup, type CamSetup } from '../frontend/src/cam/camData';
import { earlierWork, operationJob, type PlannedJob } from '../frontend/src/cam/camJob';
import { newOperation, type CamOperation, type ContourOperation, type ContourPick, type DrillOperation, type FaceOperation, type PocketOperation } from '../frontend/src/cam/camOperation';
import { joinPaths, type OperationPath } from '../frontend/src/cam/camPaths';
import type { CamTool } from '../frontend/src/cam/camTool';
import { packedPath } from '../frontend/src/cam/packedPath';
import { PartContours } from '../frontend/src/cam/partContours';
import { setupGeometry } from '../frontend/src/cam/setupGeometry';
import { newTool } from '../frontend/src/cam/toolLibrary';
import { planarFace } from '../frontend/src/jointSnaps';
import type { EdgePick, FacePick } from '../frontend/src/modelProtocol';
import type { PartBuild } from '../frontend/src/partBuildService';
import { plan_operation } from '../web/pkg/mircad_cam.js';
import { setup as bench } from './automationBench';

export const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≉ ${expected}`);
export const tools: CamTool[] = [
	newTool(1, 1, 'flat', 6), newTool(2, 2, 'drill', 6), newTool(3, 3, 'drill', 5), newTool(4, 4, 'countersink', 12), newTool(5, 5, 'tap', 6), newTool(6, 6, 'flat', 20), newTool(7, 7, 'flat', 10),
	newTool(8, 8, 'ball', 6), { ...newTool(9, 9, 'bull', 10), corner: 2 },
];
export const tool = (id: number) => tools.find(entry => entry.id === id)!;

export const extrusion = (sketch: string, at: number[], depth: number, more: object = {}) =>
	({ op: 'add_feature', kind: 'extrusion', profile: { sketch, at }, depth, operation: 'new', ...more });
export const hole = (x: number, y: number, diameter: number, more: object = {}) =>
	({ op: 'add_feature', kind: 'hole', face: { body: '$plate', normal: 'Z' }, at: [x, y, 10], diameter, ...more });

/** A plate of 60 × 40 × 10 with round corners, a window of 20 × 20, three holes through it, one of them countersunk, and a blind one. */
export const plateOperations = [
	{ op: 'set_parameter', name: 'width', expression: '60' },
	{
		op: 'add_sketch', as: 'base', geometry: [{ rect: { from: [0, 0], to: [60, 40] }, as: 'r' }, { rect: { from: [30, 10], to: [50, 30] } }],
		constraints: [{ distance: ['r.bottom.start', 'r.bottom.end'], expression: 'width' }],
	},
	{ ...extrusion('$base', [2, 20], 10), as: 'plate' },
	{ op: 'add_feature', kind: 'fillet', radius: 5, edges: { body: '$plate', parallelTo: 'Z', near: [0, 0, 5] } },
	hole(10, 8, 6), hole(10, 32, 6), hole(20, 32, 6, { countersinkDiameter: 10, countersinkAngle: 90 }), hole(10, 20, 5, { depth: 6 }),
];

export interface Workshop {
	build: PartBuild;
	setup: CamSetup;
	part: PartContours;
	/** With all that comes before it in the program, when that matters. */
	plan(operation: CamOperation, before?: readonly CamOperation[]): PlannedJob;
	path(operation: CamOperation, before?: readonly CamOperation[]): OperationPath;
}

export function workshop(build: PartBuild, change: (setup: CamSetup) => void = () => {}): Workshop {
	const setup = defaultSetup(1, 'Setup 1', 1);
	change(setup);
	const geometry = setupGeometry(setup, build), part = new PartContours(build, geometry);
	const plan = (operation: CamOperation, before: readonly CamOperation[] = []) => operationJob(operation, tools, geometry, part, earlierWork({ ...operation, id: -1 }, before));
	return {
		build, setup, part, plan,
		path: (operation, before) => {
			const planned = plan(operation, before);
			assert.deepEqual(planned.problems, []);
			return joinPaths(planned, planned.jobs.map(({ job }) => packedPath(plan_operation(JSON.stringify(job), planned.surface?.triangles))));
		},
	};
}

export async function partBench(operations: object[]) {
	const context = bench();
	await context.edit(operations as PartOperation[]);
	const { documents } = context;
	const build = () => context.partBuild({ id: documents.activePartId, name: 'Part', project: documents.project, marker: undefined } as never);
	return { ...context, build };
}

let plateBuild: Promise<PartBuild> | undefined;
export const plate = async (change?: (setup: CamSetup) => void) => workshop(await (plateBuild ??= partBench(plateOperations).then(({ build }) => build())), change);

export const operation = <T extends CamOperation>(kind: T['kind'], id: number, change: (operation: T) => void = () => {}): T => {
	const made = newOperation(kind, 'Test', tool(id)) as T;
	change(made);
	return made;
};
export const face = (change?: (operation: FaceOperation) => void) => operation<FaceOperation>('face', 6, change);
export const contour = (change?: (operation: ContourOperation) => void) => operation<ContourOperation>('contour', 1, made => {
	made.geometry = [{ kind: 'outline' }];
	change?.(made);
});
export const pocket = (kind: PocketOperation['kind'], id: number, geometry: ContourPick[], change?: (operation: PocketOperation) => void) => operation<PocketOperation>(kind, id, made => {
	made.geometry = geometry;
	change?.(made);
});
export const drill = (id: number, holes: FacePick[], change?: (operation: DrillOperation) => void) => operation<DrillOperation>('drill', id, made => {
	made.holes = holes;
	change?.(made);
});

/** So that nothing but the groove along a wall is cut. */
export const straightIn = { entry: 'plunge', lead: 0 };

/** Picks of the holes of a diameter. */
export const holePicks = ({ build, part }: Workshop, diameter: number): FacePick[] => part.holes().filter(found => Math.abs(found.diameter - diameter) < 0.01)
	.map(({ body, faces }) => ({ body, face: build.bodies.find(({ id }) => id === body)!.faceKeys[faces[0]]! }));

export const levelFace = ({ build }: Workshop, height: number, up: 1 | -1): FacePick => {
	for (const { id, faceKeys } of build.bodies) for (const [index, key] of faceKeys.entries()) {
		const plane = planarFace(build, id, index);
		if (key && plane && plane.axis.direction[2] * up > 0.99 && Math.abs(plane.center[2] - height) < 1e-3) return { body: id, face: key };
	}
	assert.fail(`There is no face at ${height}.`);
};

/** The edges in a box seen from above, at a height. */
export const edgesIn = ({ build }: Workshop, [x0, y0, x1, y1]: readonly number[], height: number): EdgePick[] => build.bodies.flatMap(({ id, edges, mesh }) => edges.flatMap((edge, index) => {
	const { edgeOffsets, edgePoints } = mesh!;
	const points = Array.from({ length: edgeOffsets[index + 1] - edgeOffsets[index] }, (_, point) => Array.from(edgePoints.subarray((edgeOffsets[index] + point) * 3, (edgeOffsets[index] + point) * 3 + 3)));
	return edge && points.every(([x, y, z]) => x > x0 && x < x1 && y > y0 && y < y1 && Math.abs(z - height) < 1e-3) ? [{ body: id, edge }] : [];
}));

/** The edges of the window in the plate, at its top. */
export const windowEdges = ({ build }: Workshop): EdgePick[] => build.bodies.flatMap(({ id, edges, straightEdges }) => straightEdges.flatMap((line, index) =>
	line && edges[index] && line.every(([x, y, z]) => x > 29.9 && x < 50.1 && y > 9.9 && y < 30.1 && Math.abs(z - 10) < 1e-3) ? [{ body: id, edge: edges[index]! }] : []));
