import { Vector3 } from 'three';
import { alignSnapFrame, fixedSnapFrame, type AlignPointReference, type AlignSide, type AlignSnap } from '../align';
import type { Frame } from '../assembly';
import { constructionModes, type AxisInput, type BodyPointReference, type ConstructionGeometry, type ConstructionInput, type ConstructionItem, type ConstructionKind, type PlaneInput, type PointReference } from '../construction';
import { faceSnaps, resolveSnap } from '../jointSnaps';
import type { DisplayBody, DatumAxis, DraftNeutralPlane, GlobalAxis, SheetPiece } from '../modelProtocol';
import type { Feature, SplitBodyFeatureTool } from '../project';
import { placedDirection, placedPoint } from '../meshReference';
import { planeFromNormal } from '../planes';
import { meshAxisForms, meshPlaneForms, MeshPlaces, meshPointForms } from './meshPlaces';
import { constructionResolver } from './constructionGeometry';
import { distanceToMesh, meshContains, resolveIndex } from './geometryQuery';
import { sectionPlanes, type Triple } from './protocol';
import { isFields, isTriple, onlyFields, type Fields, type ModelBefore, type References } from './references';

export const pointForms = '[x, y, z]; { "snap": [x, y, z] } for the vertex, edge middle or center nearest to it, which then follows the model; { "edge": ref or filter, "at": "start", "end", "midpoint" or "center" }; '
	+ '{ "face": ref or filter } for the middle of a face, or of the axis of a round one; { "sketch": id, "point": "line.end" }; { "construction": id }; ' + meshPointForms;
export const planeForms = `XY, XZ or YZ; { "construction": id }; { "sketch": id }; a planar { "face": ref or filter }; or ${meshPlaneForms}`;
export const axisForms = `X, Y or Z; { "construction": id }; { "sketch": id, "line": name }; a straight { "edge": ref or filter }; or ${meshAxisForms}`;

const globalAxes: readonly GlobalAxis[] = ['X', 'Y', 'Z'];
const edgePlaces = ['start', 'end', 'midpoint', 'center'] as const;
const named = <T extends string>(value: unknown, names: readonly T[]) => typeof value === 'string' ? names.find(name => name === value.toUpperCase()) : undefined;

type Bodies = Parameters<typeof faceSnaps>[0];
export interface BodySnap {
	reference: AlignPointReference;
	frame: Frame;
}

/** The snap of a body nearest to a point. */
export function nearestSnap(bodies: readonly DisplayBody[], point: Triple, body?: number): BodySnap | undefined {
	const build: Bodies = { bodies: bodies as DisplayBody[] };
	let nearest = Infinity;
	let found: BodySnap | undefined;
	for (const { id, faceKeys } of bodies) {
		if (body !== undefined && id !== body) continue;
		for (let face = 0; face < faceKeys.length; face++) {
			for (const { reference, frame } of faceSnaps(build, id, face)) {
				const distance = Math.hypot(...frame.origin.map((value, axis) => value - point[axis]));
				if (distance >= nearest - 1e-9 || reference.kind === 'facePoint') continue;
				nearest = distance;
				found = { reference, frame };
			}
		}
	}
	return found;
}

/** The first of these places on the model that is there. */
function firstSnap(bodies: readonly DisplayBody[], references: readonly BodyPointReference[]): BodySnap | undefined {
	for (const reference of references) {
		const frame = reference.kind === 'facePoint' ? undefined : resolveSnap({ bodies: bodies as DisplayBody[] }, { kind: 'point', reference } as never);
		if (frame) return { reference: reference as AlignPointReference, frame };
	}
}

/** What an agent can say about points, axes and planes that need not belong to a face or an edge. */
export class Places {
	readonly mesh: MeshPlaces;

	constructor(private readonly model: ModelBefore, private readonly refs: References) {
		this.mesh = new MeshPlaces(() => model.project.references ?? [], model.mesh);
	}

	private construction(value: unknown, kinds: readonly ConstructionKind[], what: string): number {
		const { construction } = this.model.project;
		const item = construction.find(({ id }) => id === value);
		if (!item) throw new Error(`${what}: there is no construction item ${String(value)}. There ${construction.length ? `are: ${construction.map(({ id, name }) => `${id} (${name})`).join(', ')}` : 'are none: make one with add_construction'}.`);
		const { kind } = constructionModes[item.mode];
		if (!kinds.includes(kind)) throw new Error(`${what} takes ${kinds.map(name => name === 'curve' ? 'a spline' : name).join(' or ')}, and “${item.name}” is ${kind === 'axis' ? 'an axis' : kind === 'curve' ? 'a spline' : `a ${kind}`}.`);
		return item.id;
	}

	/** Where a construction item lies now. */
	async located(id: number): Promise<ConstructionGeometry> {
		const { construction } = this.model.project;
		const geometry = (await constructionResolver(this.model, construction, [{ kind: 'construction', id }])).item(id)?.geometry;
		if (!geometry) throw new Error(`“${construction.find(item => item.id === id)?.name}” has no place in this model.`);
		return geometry;
	}

	constructionPlane(value: unknown, what: string): number {
		return this.construction(value, ['plane'], what);
	}

	constructionSpline(value: unknown, what: string): number {
		return this.construction(value, ['curve'], what);
	}

	isSpline(value: unknown): boolean {
		return this.items.some(({ id, mode }) => id === value && constructionModes[mode].kind === 'curve');
	}

	/** The construction of the part. */
	get items(): readonly ConstructionItem[] {
		return this.model.project.construction;
	}

	/** Places these items on the model. They need not be in the part yet. */
	resolver(items: readonly ConstructionItem[], inputs: readonly ConstructionInput[]) {
		return constructionResolver(this.model, items, inputs);
	}

	async plane(value: unknown, what: string): Promise<PlaneInput> {
		const axis = named<DatumAxis>(value, sectionPlanes);
		if (axis) return { kind: 'datum', axis };
		if (!isFields(value)) throw new Error(`${what} is ${planeForms}.`);
		if (value.construction !== undefined) return { kind: 'construction', id: this.construction(value.construction, ['plane'], what) };
		if (value.sketch !== undefined) return { kind: 'sketch', id: this.refs.sketchId(value.sketch) };
		if (value.reference !== undefined) return this.mesh.plane(value, what);
		return { kind: 'face', face: (await this.refs.face(this.inner('face', value), what)).face };
	}

	async axis(value: unknown, what: string): Promise<AxisInput> {
		const axis = named(value, globalAxes);
		if (axis) return { kind: 'global', axis };
		if (!isFields(value)) throw new Error(`${what} is ${axisForms}.`);
		if (value.construction !== undefined) return { kind: 'construction', id: this.construction(value.construction, ['axis'], what) };
		if (value.sketch !== undefined) {
			const id = this.refs.sketchId(value.sketch);
			return { kind: 'sketchLine', id, line: await this.refs.curve(id, value.line) };
		}
		if (value.reference !== undefined) return this.mesh.axis(value, what);
		if (value.face !== undefined) return { kind: 'faceAxis', face: (await this.refs.face(this.inner('face', value), what)).face };
		return { kind: 'edge', ...await this.refs.edge(this.inner('edge', value), what) };
	}

	/** `{ face: filter }` and a ref, which has `face` too, name one thing. */
	inner(kind: 'face' | 'edge', value: Fields): unknown {
		const { at: _at, ...rest } = value;
		const own = value[kind];
		return isFields(own) && !('role' in own || 'faces' in own || 'border' in own || 'signature' in own) ? own : rest;
	}

	async point(value: unknown, what: string): Promise<PointReference> {
		if (isTriple(value)) return { kind: 'position', point: value, normal: [0, 0, 1] };
		if (!isFields(value)) throw new Error(`${what} is ${pointForms}.`);
		if (value.construction !== undefined) return { kind: 'construction', id: this.construction(value.construction, ['point'], what) };
		if (value.sketch !== undefined) {
			const [point, ...rest] = await this.refs.sketchPoints({ sketch: value.sketch, points: value.point });
			if (rest.length) throw new Error(`${what} is one point: { "sketch": id, "point": "line.end" }.`);
			return point;
		}
		if (value.reference !== undefined) return this.mesh.point(value, what);
		return (await this.bodySnap(value, what)).reference;
	}

	/** A place on a body: of a face, of an edge, or the nearest to a point. */
	async bodySnap(value: Fields, what: string): Promise<BodySnap> {
		const { bodies } = await this.model.geometry();
		let found: BodySnap | undefined;
		if (value.snap !== undefined) {
			onlyFields(value, ['snap', 'body'], what);
			if (!isTriple(value.snap)) throw new Error(`${what}: snap is a point, three numbers.`);
			found = nearestSnap(bodies, value.snap, value.body === undefined ? undefined : await this.refs.body(value.body));
		} else if (value.edge !== undefined) {
			const { at = 'midpoint' } = value;
			if (!edgePlaces.includes(at as never)) throw new Error(`${what}: at is one of ${edgePlaces.join(', ')}.`);
			const pick = await this.refs.edge(this.inner('edge', value), what);
			const body = bodies.find(({ id }) => id === pick.body);
			const index = body && resolveIndex(body, pick);
			const faces = body?.faceEdges?.flatMap((edges, face) => edges.includes(index!) && body.faceKeys[face] ? [body.faceKeys[face]!] : []) ?? [];
			found = firstSnap(bodies, faces.map(face => ({ kind: 'edgePoint', ...pick, face, at: at as 'start' })));
		} else if (value.face !== undefined) {
			const pick = await this.refs.face(this.inner('face', value), what);
			found = firstSnap(bodies, [{ kind: 'faceAxisCenter', ...pick }, { kind: 'faceCenter', ...pick }]);
		} else throw new Error(`${what} is ${pointForms}.`);
		if (!found) throw new Error(`${what}: this place is not on the model.`);
		return found;
	}

	/** One end of an Align, with the frame it has now. */
	async alignSide(value: unknown, what: string): Promise<AlignSide> {
		let snap: AlignSnap;
		let body: Frame | undefined;
		const [axis, datum] = [named(value, globalAxes), named<DatumAxis>(value, sectionPlanes)];
		if (value === 'origin') snap = { kind: 'origin' };
		else if (axis) snap = { kind: 'globalAxis', axis };
		else if (datum) snap = { kind: 'datum', axis: datum };
		else if (isFields(value) && value.construction !== undefined) snap = { kind: 'construction', id: this.construction(value.construction, ['point', 'axis', 'plane'], what) };
		else if (isFields(value) && value.sketch !== undefined) snap = await this.point(value, what) as Extract<AlignSnap, { kind: 'sketchPoint' }>;
		else if (isFields(value) && value.reference !== undefined) snap = await this.mesh.point(value, what);
		else if (isFields(value)) {
			const found = await this.bodySnap(value, what);
			snap = { kind: 'point', reference: found.reference };
			body = found.frame;
		} else throw new Error(`${what} is origin, X, Y, Z, XY, XZ, YZ, or a place on the model: { "face": … }, { "edge": …, "at": "center" }, { "snap": [x, y, z] }, { "sketch", "point" }, { "construction": id } or ${meshPointForms}.`);
		const geometry = snap.kind === 'construction' ? await this.located(snap.id) : undefined;
		const sketch = snap.kind === 'sketchPoint' ? { plane: (await this.model.sketch(snap.id)).plane, point: await this.where(snap) } : undefined;
		const frame = fixedSnapFrame(snap) ?? alignSnapFrame(snap, { body: () => body, construction: () => geometry, sketchPoint: () => sketch, mesh: id => this.model.project.references?.find(item => item.id === id) });
		if (!frame) throw new Error(`${what}: this place is not on the model.`);
		return { snap, frame };
	}

	/** Where a point is now. */
	async where(reference: PointReference): Promise<Triple> {
		const point = (await constructionResolver(this.model, this.model.project.construction, [reference as ConstructionInput])).resolvePoint(reference)?.point;
		if (!point) throw new Error('This point is not there now.');
		return point.toArray();
	}

	/** The plane a draft turns its faces about. It keeps no link to a construction plane or a sketch. */
	async neutralPlane(value: unknown, what: string): Promise<DraftNeutralPlane> {
		if (isFields(value) && value.kind !== undefined) return value as unknown as DraftNeutralPlane;
		const input = await this.plane(value, what);
		if (input.kind === 'datum') return input;
		if (input.kind === 'face') return { kind: 'face', ...await this.refs.face(this.inner('face', value as Fields), what) };
		if (input.kind === 'sketch') return { kind: 'frame', plane: (await this.model.sketch(input.id)).plane };
		if (input.kind === 'meshPlane') {
			const placement = this.model.project.references?.find(entry => entry.id === input.reference);
			if (!placement) throw new Error('This mesh is not there now.');
			return { kind: 'frame', plane: planeFromNormal(placedPoint(input.origin, placement), placedDirection(input.normal, placement)) };
		}
		const geometry = await this.located(input.id);
		if (geometry.kind !== 'plane') throw new Error(`${what} is a plane.`);
		return { kind: 'frame', plane: geometry.plane };
	}

	/** What cuts a body or a surface, or bounds a fill: a body, a plane, a face or a curve of a sketch. */
	async tool(value: unknown, what: string, faces = true): Promise<SplitBodyFeatureTool> {
		const datum = named<DatumAxis>(value, sectionPlanes);
		if (datum) return { kind: 'datum', axis: datum };
		if (Number.isInteger(value)) return { kind: 'body', body: await this.refs.body(value) };
		const forms = `XY, XZ or YZ, { "body": id }, { "construction": id }${faces ? ', { "face": ref or filter } or { "sketch": id, "curve": name }' : ''}`;
		if (!isFields(value)) throw new Error(`${what} is ${forms}.`);
		if (value.kind !== undefined) return value as unknown as SplitBodyFeatureTool;
		if (value.construction !== undefined) return { kind: 'construction', id: this.construction(value.construction, ['plane'], what) };
		if (value.sketch !== undefined && faces) {
			const sketch = this.refs.sketchId(value.sketch);
			return { kind: 'sketch', sketch, curve: await this.refs.curve(sketch, value.curve) };
		}
		if (value.face !== undefined && faces) return { kind: 'face', ...await this.refs.face(this.inner('face', value), what) };
		if (value.body === undefined || Object.keys(value).length > 1) throw new Error(`${what} is ${forms}.`);
		return { kind: 'body', body: await this.refs.body(value.body) };
	}

	/** The pieces that a Trim cuts off, or the cells that a fill finds, at points on or in them. */
	async pieces(feature: Fields, points: unknown, what: string): Promise<SheetPiece['pick'][]> {
		const list = isTriple(points) ? [points] : points;
		if (!Array.isArray(list) || !list.length || !list.every(isTriple)) throw new Error(`${what} lists points of the part, one in each: [[x, y, z], …].`);
		const pieces = await this.model.pieces(feature as unknown as Feature);
		const shown = pieces.map(({ pick }) => `[${pick.point.map(entry => Math.round(entry * 100) / 100 || 0).join(', ')}]`).join(', ');
		const cells = feature.kind === 'boundary_fill';
		if (!pieces.length) throw new Error(cells ? 'These tools enclose no space together.' : 'The tool does not cut the surface.');
		const picks = list.map(point => {
			const at = new Vector3(...point);
			if (cells) {
				const inside = pieces.find(({ mesh }) => meshContains(mesh, at));
				if (inside) return inside.pick;
				throw new Error(`${what}: [${point.join(', ')}] is in no space that the tools enclose. There is one around each of: ${shown}.`);
			}
			const [nearest] = pieces.map(piece => ({ piece, distance: distanceToMesh(piece.mesh, at) })).sort((a, b) => a.distance - b.distance);
			return nearest.piece.pick;
		});
		const chosen = [...new Set(picks)];
		if (!cells && chosen.length === pieces.length) throw new Error(`${what} would take every piece away. There is one at each of: ${shown}.`);
		return chosen;
	}
}
