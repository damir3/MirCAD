import { sketchSamplesAt } from '../constructionSnap';
import { holeLocalPoint } from '../holeParameters';
import { faceIndices } from '../modelInputs';
import { readFacePlace, sketchCurves, type DisplayBody, type EdgeKey, type EdgePick, type FaceKey, type FacePick, type FaceProjection, type Point3, type PatternAxis, type CircularAxis, type ProjectionSupport, type SheetPiece, type SketchPlane } from '../modelProtocol';
import type { PlacedSketch } from '../partBuildService';
import { regionReference, tabSlotBodies, type Feature, type MirrorFeature, type CurveRef, type ProfileSourceRef, type Project, type RevolutionFeature, type SweepPathRef, type UnfoldFeature } from '../project';
import { outwardFlip } from '../surfaceCurves';
import type { Coordinates } from '../sketchProtocol';
import type { PartGeometry } from './documentReport';
import { findGeometry } from './geometryQuery';
import type { MeshReader } from './meshReader';
import { Places } from './places';
import { edgeTypes, faceTypes, sectionPlanes, type EdgeName, type FaceName, type GeometryQuery, type GeometryRef, type Triple } from './protocol';
import { regionAt, regionsReport, sketchPointId, sketchPointPlace } from './sketchView';

export type Fields = Record<string, unknown>;
type Kind = 'face' | 'edge';

/** The part as it is before an operation, for the operation to refer to. */
export interface ModelBefore {
	project: Project;
	geometry(): Promise<PartGeometry>;
	sketch(id: number): Promise<PlacedSketch>;
	projectFace(face: ProjectionSupport): Promise<FaceProjection>;
	/** The meshes that the part is drawn after. */
	mesh: MeshReader;
	/** What a Trim or a Boundary Fill in this place could take away or fill. */
	pieces(feature: Feature): Promise<SheetPiece[]>;
	/** The sheets that are unfolded in this place. */
	unfolds(): UnfoldFeature[];
	/** The curves, points and constraints of a sketch that this edit gave a name. */
	sketchNames(id: number): Readonly<Record<string, string>> | undefined;
}

export const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isTriple = (value: unknown): value is Triple => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const listed = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
const globalAxes = ['X', 'Y', 'Z'] as const;
const shownPicks = 8;

/** Refuses fields with no meaning, which are misspelled more often than not. */
export function onlyFields(value: Fields, known: readonly string[], what: string): void {
	const other = Object.keys(value).find(key => !known.includes(key));
	if (other !== undefined) throw new Error(`${what} has no "${other}". It has: ${known.join(', ')}.`);
}

/** `X`, `-Z` or three numbers. */
export function readDirection(value: unknown, what: string): Triple {
	if (isTriple(value) && value.some(entry => entry !== 0)) return value;
	const named = typeof value === 'string' ? /^([+-]?)([XYZ])$/i.exec(value) : null;
	if (!named) throw new Error(`${what} is X, Y or Z, with a minus for the other way, or three numbers.`);
	const at = globalAxes.indexOf(named[2].toUpperCase() as 'X');
	return [0, 1, 2].map(axis => axis === at ? named[1] === '-' ? -1 : 1 : 0) as Triple;
}

const isFaceName = (value: unknown): value is FaceName => isFields(value) && Number.isInteger(value.feature) && typeof value.role === 'string';
const isEdgeName = (value: unknown): value is EdgeName => isFields(value)
	&& (Array.isArray(value.faces) || (isFaceName(value.face) && typeof value.border === 'string') || typeof value.signature === 'string');
const isName = (kind: Kind, value: unknown) => kind === 'face' ? isFaceName(value) : isEdgeName(value);
/** What `{ face: … }` and `{ edge: … }` hold: a filter, or the whole of it is a ref of find_geometry. */
export const refOrFilter = (kind: Kind, value: Fields): unknown => isName(kind, value[kind]) || value[kind] === null ? value : value[kind];

/** The body an operation leaves its result in, for those that make none of their own. */
function resultBody(feature: Feature | undefined): number | undefined {
	if (!feature) return;
	if ('target' in feature && typeof feature.target === 'number') return feature.target;
	if ('edges' in feature && feature.edges?.length && 'body' in feature.edges[0]) return feature.edges[0].body;
	if ('bodies' in feature && feature.bodies.length === 1) return feature.bodies[0];
	if ('faces' in feature && feature.faces.length && 'body' in feature.faces[0]) return feature.faces[0].body;
	if ('features' in feature && feature.features.length) return feature.features[0];
	if (feature.kind === 'bend' || feature.kind === 'refold') return feature.body;
	if (feature.kind === 'unfold') return feature.face.body;
	if (feature.kind === 'tab_slot') return tabSlotBodies(feature)[0];
	if (feature.kind === 'cross_slot') return feature.bodies[0];
}

function describe(entry: Fields): string {
	const { type, length, approxLength, approxArea, radius, start, end, center, normal } = entry;
	const list = (value: unknown) => `[${(value as number[]).join(', ')}]`;
	return [
		type, radius === undefined ? '' : `radius ${String(radius)}`,
		approxArea === undefined ? `length ${String(length ?? approxLength)}` : `area about ${String(approxArea)}`,
		start && end ? `from ${list(start)} to ${list(end)}` : center ? `at ${list(center)}` : '', normal ? `normal ${list(normal)}` : '',
	].filter(Boolean).join(' ');
}

/**
 * Turns what an agent can say about a part into what operations keep: a body, faces and edges by
 * their names or by a filter, a profile by a point in it, an axis or a plane by its letter.
 */
export class References {
	/** What the filters chose, by the field they were given for. */
	readonly chosen: Record<string, { count: number; list: string[] }> = {};

	readonly places: Places;

	constructor(private readonly model: ModelBefore) {
		this.places = new Places(model, this);
	}

	/** The shape of a body as it is before the operation. */
	async shape(id: number): Promise<DisplayBody> {
		return (await this.bodyList()).find(body => body.id === id)!;
	}

	/** The curves of a sketch: those named, or all that are not for construction. */
	async curves(sketch: number, value: unknown, what: string): Promise<string[]> {
		if (value !== undefined) return Promise.all(listed(value).map(curve => this.curve(sketch, curve)));
		const { state } = await this.model.sketch(sketch);
		const curves = state.drawing.paths.filter(({ construction, id = '' }) => !construction && !id.startsWith('projection:')).flatMap(({ id, lineId }) => id ?? lineId ?? []);
		if (!curves.length) throw new Error(`Sketch ${sketch} has no curves for ${what}.`);
		return curves;
	}

	/** Whether a sheet on the outer side of curves, seen from where they turn to, lies on their right. */
	async outerSide(sketch: number, ids: readonly string[]): Promise<boolean> {
		const { state, projection } = await this.model.sketch(sketch);
		const curves = sketchCurves(state.drawing, projection);
		return outwardFlip(ids.flatMap(id => curves.get(id) ?? []));
	}

	/** The unfold given, or the only one that is not bent back, with its body. */
	unfolded(value?: unknown): { unfold: number; body: number } {
		const open = this.model.unfolds();
		const found = value === undefined || value === null ? open.length === 1 ? open[0] : undefined : open.find(({ id }) => id === value);
		if (found) return { unfold: found.id, body: found.face.body };
		throw new Error(!open.length ? 'There is no unfolded sheet to bend back here. Add an unfold first.' : `Say which with unfold: ${open.map(({ id }) => id).join(', ')}.`);
	}

	private async bodyList(): Promise<readonly DisplayBody[]> {
		return (await this.model.geometry()).bodies;
	}

	private async problems(): Promise<string> {
		const { failure, problems } = await this.model.geometry();
		const [first] = problems?.values() ?? [];
		return failure ?? first ? ` The part does not build in full before this: ${failure ?? first}` : '';
	}

	/** A body by its ID, or by that of an operation that changed it. */
	async body(value: unknown): Promise<number> {
		if (!Number.isInteger(value)) throw new Error('A body is given by its id, or by $name of the operation that made it.');
		const bodies = await this.bodyList();
		const seen = new Set<number>();
		for (let id = value as number | undefined; id !== undefined && !seen.has(id);) {
			if (bodies.some(body => body.id === id)) return id;
			seen.add(id);
			const from = id;
			id = resultBody(this.model.project.features.find(feature => feature.id === from));
		}
		throw new Error(`There is no body ${String(value)} here. Bodies: ${bodies.map(({ id }) => id).join(', ') || 'none'}.${await this.problems()}`);
	}

	async bodies(value: unknown): Promise<number[]> {
		const ids: number[] = [];
		for (const entry of listed(value)) ids.push(await this.body(entry));
		return [...new Set(ids)];
	}

	/** The body to change: the one given, or the only one there is. */
	async target(value?: unknown): Promise<number> {
		if (value !== undefined && value !== null) return this.body(value);
		const bodies = await this.bodyList();
		if (bodies.length === 1) return bodies[0].id;
		throw new Error(bodies.length ? `Say which body with target: ${bodies.map(({ id }) => id).join(', ')}.` : `There is no body to change yet.${await this.problems()}`);
	}

	private async filter(kind: Kind, value: Fields, what: string): Promise<GeometryQuery> {
		onlyFields(value, ['body', 'type', 'parallelTo', 'radius', 'feature', 'near', 'limit', ...(kind === 'face' ? ['normal', 'side'] : ['face'])], `${what}, as a filter,`);
		const { type, parallelTo, normal, radius, side, feature, near, limit } = value;
		if (!Object.values(value).some(entry => entry !== undefined)) throw new Error(`${what} is empty. Give refs of find_geometry, or a filter: { "body": 1 } takes all of its ${kind}s.`);
		const types: readonly string[] = kind === 'face' ? faceTypes : edgeTypes;
		if (type !== undefined && !types.includes(type as string)) throw new Error(`${what}: type is one of ${types.join(', ')}.`);
		if (side !== undefined && side !== 'inside' && side !== 'outside') throw new Error(`${what}: side is inside or outside.`);
		if (near !== undefined && !isTriple(near)) throw new Error(`${what}: near is a point, three numbers.`);
		if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) > 0)) throw new Error(`${what}: limit is a whole number from 1.`);
		if (feature !== undefined && !Number.isInteger(feature)) throw new Error(`${what}: feature is the id of an operation.`);
		const range = typeof radius === 'number' ? { min: radius, max: radius } : radius as GeometryQuery['radius'];
		if (range !== undefined && !(Number.isFinite(range?.min) && Number.isFinite(range?.max))) throw new Error(`${what}: radius is a number, or has a min and a max.`);
		const around = value.face === undefined ? undefined : await this.face(isFaceName(value.face) ? { body: value.body, face: value.face } : value.face, `${what}: face`);
		return {
			kind, type: type as GeometryQuery['type'], side: side as GeometryQuery['side'], radius: range, feature: feature as number | undefined, near: near as Triple | undefined,
			body: value.body === undefined ? around?.body : await this.body(value.body),
			...(parallelTo === undefined ? {} : { parallelTo: readDirection(parallelTo, `${what}: parallelTo`) }),
			...(normal === undefined ? {} : { normal: readDirection(normal, `${what}: normal`) }),
			...(around ? { face: around } : {}),
			// What is nearest to a point is one thing.
			limit: limit as number | undefined ?? (near === undefined ? Infinity : 1),
		};
	}

	/** Refs, filters, or a list of them, each chosen once. */
	private async pick(kind: Kind, value: unknown, what: string): Promise<GeometryRef[]> {
		const picks: GeometryRef[] = [];
		const found: string[] = [];
		for (const entry of listed(value)) {
			if (!isFields(entry)) throw new Error(`${what} takes refs of find_geometry, or a filter such as { "parallelTo": "Z" }.`);
			const name = entry[kind];
			if (entry.component !== undefined) throw new Error(`${what}: this ref is on a component of the assembly. Find it again in the part.`);
			if (name === null) throw new Error(`${what}: this ${kind} has no name that an operation could keep. Choose another one.`);
			if (isName(kind, name)) {
				if (!Number.isInteger(entry.body)) throw new Error(`${what}: a ref needs its body.`);
				picks.push({ body: entry.body as number, [kind]: name });
				continue;
			}
			// A face the way some operations keep it, without its body.
			if (kind === 'face' && isFaceName(entry)) {
				const name: FaceKey = { feature: entry.feature, role: entry.role, ...readFacePlace(entry.place) };
				const owner = (await this.bodyList()).find(({ faceKeys }) => faceIndices({ faceKeys }, name).length);
				if (!owner) throw new Error(`${what}: there is no such face now. Find it again with find_geometry.`);
				picks.push({ body: owner.id, face: name });
				continue;
			}
			const query = await this.filter(kind, entry, what);
			const { [`${kind}s`]: list } = findGeometry({ bodies: await this.bodyList(), owner: {} }, query);
			const reports = list as (Fields & { ref: GeometryRef })[];
			if (!reports.length) throw new Error(`${what}: no ${kind} fits this filter: ${JSON.stringify(entry)}. Look with find_geometry.${await this.problems()}`);
			for (const report of reports) {
				if (!report.ref[kind]) throw new Error(`${what}: a ${kind} that fits has no name that an operation could keep (${describe(report)}). Narrow the filter.`);
				picks.push({ body: report.ref.body, [kind]: report.ref[kind] });
				found.push(describe(report));
			}
		}
		if (!picks.length) throw new Error(`${what} is empty.`);
		if (found.length) {
			const [field] = what.split(':');
			this.chosen[field] = { count: found.length, list: [...found.slice(0, shownPicks), ...(found.length > shownPicks ? [`and ${found.length - shownPicks} more`] : [])] };
		}
		return [...new Map(picks.map(pick => [JSON.stringify(pick), pick])).values()];
	}

	async edges(value: unknown, what = 'edges'): Promise<EdgePick[]> {
		return (await this.pick('edge', value, what)).map(({ body, edge }) => ({ body, edge: edge as EdgeKey }));
	}

	async faces(value: unknown, what = 'faces'): Promise<FacePick[]> {
		return (await this.pick('face', value, what)).map(({ body, face }) => ({ body, face: face as FaceKey }));
	}

	async face(value: unknown, what = 'face'): Promise<FacePick> {
		const [first, ...rest] = await this.faces(value, what);
		if (rest.length) throw this.several('face', what);
		return first;
	}

	private several(kind: Kind, what: string): Error {
		const { count, list } = this.chosen[what.split(':')[0]] ?? { count: 'several', list: [] };
		return new Error(`${what} is one ${kind}, and ${count} fit${list.length ? ` (${list.join('; ')})` : ''}. Narrow the filter, or take the nearest to a point with near.`);
	}

	async edge(value: unknown, what: string): Promise<EdgePick> {
		const [first, ...rest] = await this.edges(value, what);
		if (rest.length) throw this.several('edge', what);
		return first;
	}

	/** A point of the part in the coordinates that a face keeps its holes in. */
	async onFace(face: FaceKey, point: unknown): Promise<Coordinates> {
		if (!isTriple(point)) throw new Error('at is a point of the part: [x, y, z], in numbers.');
		return holeLocalPoint((await this.model.projectFace(face)).frame, point);
	}

	/** The face a sketch lies on, with its body. */
	async sketchFace(id: number): Promise<FacePick | undefined> {
		const support = this.model.project.sketches.find(sketch => sketch.id === id)?.support;
		return support ? this.face({ feature: support.feature, role: support.role, ...(support.place ? { place: support.place } : {}) }) : undefined;
	}

	featureIds(value: unknown): number[] {
		return [...new Set(listed(value).map(id => {
			if (this.model.project.features.some(feature => feature.id === id)) return id as number;
			throw new Error(`There is no operation ${String(id)} before this one.`);
		}))];
	}

	sketchId(value: unknown): number {
		if (this.model.project.sketches.some(({ id }) => id === value)) return value as number;
		throw new Error(`There is no sketch ${String(value)}. Sketches: ${this.model.project.sketches.map(({ id, name }) => `${id} (${name})`).join(', ') || 'none'}.`);
	}

	/** A curve of a sketch by its ID, or by the name this edit gave it. */
	async curve(sketch: number, value: unknown): Promise<string> {
		const names = this.model.sketchNames(sketch) ?? {};
		const id = typeof value === 'string' ? Object.hasOwn(names, value) ? names[value] : value : undefined;
		const { state } = await this.model.sketch(sketch);
		const ids = state.drawing.paths.flatMap(path => path.id ?? path.lineId ?? []);
		if (id !== undefined && ids.includes(id)) return id;
		const known = [...Object.keys(names).filter(name => ids.includes(names[name])), ...ids];
		throw new Error(`Sketch ${sketch} has no curve ${JSON.stringify(value)}. It has: ${known.slice(0, 30).join(', ')}.`);
	}

	/** The points of a sketch as snap references: names or IDs, or every one that stands alone. */
	async sketchPoints(value: unknown): Promise<{ kind: 'sketchPoint'; id: number; sample: string }[]> {
		if (!isFields(value) || value.sketch === undefined) throw new Error('points is { "sketch": id, "points": ["hole1.center", …] }.');
		onlyFields(value, ['sketch', 'points'], 'points');
		const id = this.sketchId(value.sketch);
		const { state: { snapshot, drawing }, plane, projection } = await this.model.sketch(id);
		const names = this.model.sketchNames(id) ?? {};
		const find = (ref: unknown): string => {
			if (typeof ref !== 'string') throw new Error('Points of a sketch are given by name or ID.');
			const dot = ref.lastIndexOf('.');
			const given = names[ref] ?? (dot > 0 && names[ref.slice(0, dot)] ? names[ref.slice(0, dot)] + ref.slice(dot) : ref);
			const point = sketchPointId(snapshot, given);
			if (!point) throw new Error(`Sketch ${id} has no point "${ref}". Points are named as "hole.center" or "line.start", or by ID.`);
			return point;
		};
		const alone = () => {
			const lists = isFields(snapshot) ? Object.entries(snapshot).filter(([key]) => key !== 'points' && key !== 'constraints') : [];
			const used = JSON.stringify(lists);
			return (drawing.pointIds ?? []).filter(point => !used.includes(`"${point}"`));
		};
		const points = [...new Set(value.points === undefined ? alone() : listed(value.points).map(find))];
		if (!points.length) throw new Error(`Sketch ${id} has no points apart from its curves. Name them: { "points": ["hole1.center"] }.`);
		return points.map(point => {
			// A point that holds a curve is known by the curve.
			const place = drawing.pointIds?.includes(point) ? undefined : sketchPointPlace(snapshot, point);
			const sample = place ? sketchSamplesAt({ id, plane, drawing, projection }, place)[0] : JSON.stringify(['point', point]);
			if (!sample) throw new Error(`Nothing can be put on point ${point} of sketch ${id}. Take an end of a curve, the center of a circle or an arc, or a point of its own.`);
			return { kind: 'sketchPoint', id, sample };
		});
	}

	/** The closed areas that an operation takes: of sketches by number or by a point in them, and planar faces. */
	async profile(value: unknown): Promise<ProfileSourceRef[]> {
		const sources: ProfileSourceRef[] = [];
		for (const entry of listed(value)) {
			if (Number.isInteger(entry)) sources.push(...await this.regions({ sketch: entry }));
			else if (!isFields(entry)) throw new Error('profile is { "sketch": id, "at": [x, y] }, or { "face": … }.');
			else if (entry.sketch !== undefined) sources.push(...await this.regions(entry));
			else sources.push(...(await this.faces(isName('face', entry.face) || !isFields(entry.face) ? entry : entry.face, 'profile')).map(({ face }) => ({ kind: 'face' as const, face })));
		}
		if (!sources.length) throw new Error('profile is empty.');
		return [...new Map(sources.map(source => [JSON.stringify(source), source])).values()];
	}

	private async regions(value: Fields): Promise<ProfileSourceRef[]> {
		onlyFields(value, ['sketch', 'at', 'region', 'all'], 'profile');
		const id = this.sketchId(value.sketch);
		const { state, plane } = await this.model.sketch(id);
		const { regions } = state;
		const problem = state.parameterSolveError ?? state.projectionError;
		if (problem) throw new Error(`Sketch ${id}: ${problem}`);
		if (!regions.length) throw new Error(`Sketch ${id} has no closed area. ${state.missingFonts
			? `It has text whose font is not available: ${state.missingFonts.join(', ')}. The user can choose another one in the sketch.` : 'Join the ends of its curves.'}`);
		const list = () => `Its closed areas: ${JSON.stringify(regionsReport(state, 12))}.`;
		const indices: number[] = [];
		if (value.all === true) indices.push(...regions.keys());
		else if (value.region !== undefined) {
			for (const number of listed(value.region)) {
				if (!Number.isInteger(number) || !regions[(number as number) - 1]) throw new Error(`Sketch ${id} has no area ${String(number)}. ${list()}`);
				indices.push((number as number) - 1);
			}
		} else if (value.at !== undefined) {
			const points = Array.isArray(value.at) && Array.isArray(value.at[0]) ? value.at : [value.at];
			for (const point of points) {
				const place = this.onPlane(plane, point);
				const index = regionAt(state, place);
				if (index === undefined) throw new Error(`No closed area of sketch ${id} has the point [${place.join(', ')}] in it. ${list()}`);
				indices.push(index);
			}
		} else if (regions.length === 1) indices.push(0);
		else throw new Error(`Sketch ${id} has ${regions.length} closed areas. Say which with at, region or all. ${list()}`);
		return [...new Set(indices)].map(index => ({ kind: 'sketch', sketch: id, region: regionReference(regions[index], index) }));
	}

	private onPlane(plane: SketchPlane, value: unknown): Coordinates {
		if (isTriple(value)) return holeLocalPoint(plane, value);
		if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) return value as unknown as Coordinates;
		throw new Error('at is [x, y] in the sketch, or [x, y, z] in the part.');
	}

	async revolveAxis(value: unknown): Promise<RevolutionFeature['axis']> {
		if (typeof value === 'string') {
			const axis = globalAxes.find(name => name === value.toUpperCase());
			if (axis) return { kind: 'global', axis };
		}
		if (!isFields(value)) throw new Error('axis is X, Y or Z, { "sketch": id, "line": name }, or an edge or a round face.');
		if (value.kind !== undefined) return value as unknown as RevolutionFeature['axis'];
		if (value.sketch !== undefined) {
			onlyFields(value, ['sketch', 'line'], 'axis');
			const sketch = this.sketchId(value.sketch);
			return { kind: 'line', sketch, line: await this.curve(sketch, value.line) };
		}
		const picked = await this.edgeOrFace(value, 'axis');
		return picked.kind === 'edge' ? picked : { kind: 'face', face: picked.face };
	}

	/** One edge or face: a ref, or `{ edge: filter }` and `{ face: filter }`. */
	private async edgeOrFace(value: Fields, what: string): Promise<({ kind: 'edge' } & EdgePick) | ({ kind: 'face' } & FacePick)> {
		if (value.edge !== undefined) return { kind: 'edge', ...await this.edge(isName('edge', value.edge) ? value : value.edge, what) };
		if (value.face !== undefined) return { kind: 'face', ...await this.face(isName('face', value.face) ? value : value.face, what) };
		throw new Error(`${what} takes { "edge": … } or { "face": … }: a ref of find_geometry, or a filter.`);
	}

	async patternDirection(value: unknown, what: string): Promise<PatternAxis> {
		if (isFields(value)) {
			if (value.kind !== undefined) return value as unknown as PatternAxis;
			if (value.edge === undefined) throw new Error(`${what} is X, Y or Z, three numbers, or a straight edge.`);
			return { kind: 'edge', ...await this.edge(isName('edge', value.edge) ? value : value.edge, what) };
		}
		const axis = globalAxes.find(name => name === value);
		return axis ? { kind: 'global', axis } : { kind: 'direction', direction: readDirection(value, what) as Point3 };
	}

	async turnAxis(value: unknown): Promise<CircularAxis> {
		if (typeof value === 'string') {
			const axis = globalAxes.find(name => name === value.toUpperCase());
			if (axis) return { kind: 'global', axis };
		}
		if (!isFields(value)) throw new Error('axis is X, Y or Z, { "through": [x, y, z], "direction": "Z" }, or an edge or a round face.');
		if (value.kind !== undefined) return value as unknown as CircularAxis;
		if (value.through !== undefined) {
			onlyFields(value, ['through', 'direction'], 'axis');
			if (!isTriple(value.through)) throw new Error('axis: through is a point, three numbers.');
			return { kind: 'line', origin: value.through, direction: readDirection(value.direction, 'axis: direction') };
		}
		return this.edgeOrFace(value, 'axis');
	}

	async mirrorPlane(value: unknown): Promise<MirrorFeature['plane']> {
		if (typeof value === 'string') {
			const axis = sectionPlanes.find(name => name === value.toUpperCase());
			if (axis) return { kind: 'datum', axis };
		}
		if (!isFields(value)) throw new Error('plane is XY, XZ or YZ, { "construction": id }, or a planar face.');
		if (value.kind !== undefined) return value as unknown as MirrorFeature['plane'];
		if (value.construction !== undefined) return { kind: 'construction', id: this.places.constructionPlane(value.construction, 'plane') };
		return { kind: 'face', ...await this.face(isName('face', value.face) || !isFields(value.face) ? value : value.face, 'plane') };
	}

	/** What an operation goes along: curves, and splines of the construction. */
	async path(value: unknown): Promise<SweepPathRef[]> {
		const path: SweepPathRef[] = [];
		for (const entry of listed(value)) {
			if (isFields(entry) && entry.construction !== undefined && entry.kind === undefined) {
				onlyFields(entry, ['construction'], 'path');
				path.push({ kind: 'construction', id: this.places.constructionSpline(entry.construction, 'path') });
			} else path.push(...await this.pathCurves(entry));
		}
		return path;
	}

	/** Curves of sketches and edges of bodies. */
	private async pathCurves(value: unknown): Promise<CurveRef[]> {
		const path: CurveRef[] = [];
		for (const entry of listed(value)) {
			if (isFields(entry) && entry.kind !== undefined) path.push(entry as unknown as CurveRef);
			else if (isFields(entry) && entry.sketch !== undefined) {
				onlyFields(entry, ['sketch', 'curves'], 'path');
				const sketch = this.sketchId(entry.sketch);
				const curves = await this.curves(sketch, entry.curves, 'a path');
				path.push(...curves.map(curve => ({ kind: 'sketch' as const, sketch, curve })));
			} else path.push(...(await this.edges(entry, 'path')).map(pick => ({ kind: 'edge' as const, ...pick })));
		}
		return path;
	}
}
