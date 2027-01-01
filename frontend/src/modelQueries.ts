import type { Model } from '../../web/pkg/mircad_kernel.js';
import { planeFromNormal } from './construction';
import { resolveBodyPoint } from './constructionSnap';
import { faceIndices } from './modelInputs';
import { sameEdge, type BodySummary, type FillCell, type ModelStep, type PointSource, type PointSourceResult, type SeamReport, type SheetPiece, type SheetPieceStep, type CrossSlotMade, type TabSlotMade, type TabSlotStep, type TrimPiece } from './modelProtocol';
import { edgePathCurve } from './pathCurve';
import { readMesh } from './readMesh';
import { snapFrame } from './snapFrames';

/** Where an operation finds a point, an axis or a plane on a model. */
export function pointSource(part: Model, source: PointSource): PointSourceResult {
	if (source.kind === 'edge') {
		const [body] = JSON.parse(part.bodies(BigInt(source.body))) as BodySummary[];
		const matches = body?.edges.flatMap((key, i) => key && sameEdge(key, source.edge) ? [i] : []);
		if (matches?.length !== 1) return {};
		const axis = body.straightEdges[matches[0]];
		return axis ? { axis } : { curve: edgePathCurve(readMesh(part, source.body, []), matches[0], body) };
	}
	if (source.kind === 'faceAxis') {
		const bodies = JSON.parse(part.bodies(undefined)) as BodySummary[];
		const matches = bodies.flatMap(body => faceIndices(body, source.face).flatMap(index => {
			const axis = body.faceAxes[index];
			return axis ? [{ axis, round: body.roundSurfaces?.[index] ?? undefined }] : [];
		}));
		if (matches.length !== 1) return {};
		const [{ axis, round }] = matches;
		if (source.boundary) {
			const edge = axis.boundary.find(edge => edge.key === source.boundary);
			return { axis: edge && [edge.a, edge.b] };
		}
		const [x, y, z] = axis.origin;
		const [a, b, c] = axis.direction;
		return { axis: [axis.origin, [x + a, y + b, z + c]], round };
	}
	if (source.kind === 'face') {
		const bodies = JSON.parse(part.bodies(undefined)) as BodySummary[];
		const matches = bodies.flatMap(body => faceIndices(body, source.face).flatMap(index => {
			const axis = body.faceAxes[index];
			return axis?.planar ? [{ body, index, axis }] : [];
		}));
		if (matches.length !== 1) return {};
		const [{ body, index, axis }] = matches;
		const frame = planeFromNormal(axis.origin, axis.direction);
		if (!source.includeCenter) return { frame };
		const mesh = readMesh(part, body.id, []);
		const triangles = Array.from(mesh.faces).flatMap((face, i) => face === index ? [i * 3] : []);
		const sample = resolveBodyPoint({ kind: 'faceCenter', body: body.id, face: source.face }, mesh, triangles, { ...body, axis });
		return { frame, sample };
	}
	const [body] = JSON.parse(part.bodies(BigInt(source.body))) as BodySummary[];
	if (!body) return {};
	const faces = faceIndices(body, source.face);
	if (faces.length !== 1) return {};
	const mesh = readMesh(part, source.body, []);
	const triangles = Array.from(mesh.faces).flatMap((index, triangle) => index === faces[0] ? [triangle * 3] : []);
	const sample = resolveBodyPoint(source, mesh, triangles, { ...body, axis: body.faceAxes[faces[0]], center: body.roundCenters?.[faces[0]] });
	if (!source.snapFrame || !sample) return { sample };
	return { sample, snap: snapFrame({ ...body, mesh }, faces[0], triangles, source, sample.point, sample.normal) };
}

/** How the faces of these bodies meet along their edges. */
export function bodySeams(part: Model, bodies: readonly number[]): SeamReport {
	return JSON.parse(part.seams(BigUint64Array.from(bodies, BigInt))) as SeamReport;
}

/** What a Trim could take away, or a Boundary Fill could fill: each piece or cell with its shape. */
export function sheetPieces(part: Model, step: SheetPieceStep, transfer: Transferable[] = []): SheetPiece[] {
	const preview = part.preview_sheets(JSON.stringify(step));
	try {
		const bodies = JSON.parse(preview.bodies(undefined)) as BodySummary[];
		const picks = JSON.parse(step.kind === 'trim' ? preview.trim_pieces() : preview.fill_cells()) as (TrimPiece | FillCell)[];
		return bodies.map(({ id }, index) => ({ pick: picks[index].pick, mesh: readMesh(preview, id, transfer) }));
	} finally {
		preview.free();
	}
}

/** What a Tab & Slot would make: the walls it finds, its sizes and its warnings. */
export function tabSlotMade(part: Model, step: TabSlotStep): TabSlotMade {
	const preview = part.preview_sheets(JSON.stringify(step));
	try {
		const made = JSON.parse(preview.tab_slot(step.id)) as TabSlotMade | null;
		if (made?.joints.length !== step.joints.length) throw new Error('The edges or their walls were not found.');
		return made;
	} finally {
		preview.free();
	}
}

/** What each Tab & Slot of a model made, by id. */
export function readTabSlots(part: Model, steps: readonly ModelStep[]): [number, TabSlotMade][] {
	return steps.flatMap(({ kind, id }): [number, TabSlotMade][] => {
		const made = kind === 'tab_slot' ? JSON.parse(part.tab_slot(id)) as TabSlotMade | null : null;
		return made ? [[id, made]] : [];
	});
}

/** What each Cross Slots of a model made, by id. */
export function readCrossSlots(part: Model, steps: readonly ModelStep[]): [number, CrossSlotMade][] {
	return steps.flatMap(({ kind, id }): [number, CrossSlotMade][] => {
		const made = kind === 'cross_slot' ? JSON.parse(part.cross_slot(id)) as CrossSlotMade | null : null;
		return made ? [[id, made]] : [];
	});
}
