import { Matrix4, Vector3 } from 'three';
import { faceIndex } from '../modelInputs';
import { sameEdge, type DisplayBody, type EdgePick, type FacePick, type Point3 } from '../modelProtocol';
import type { PartBuild } from '../partBuildService';
import { fineMesh, fineTolerance, programTriangles } from './fineMesh';
import { PointNumbers, distance, joinChains, outerBorders, pathOf, reversedPath, startedLeft, type PlanarPath, type PlanarSegment, type Point2 } from './planarPath';
import { setupMatrix, type SetupGeometry } from './setupGeometry';

/** A wall to cut along, with the tool to its left. */
export interface CamWall extends PlanarPath {
	/** How high the edges are that it was made of. */
	level: number;
	/** Where the lowest of it can be reached: the bottom of its shortest wall. */
	floor: number;
	/** How much of it has a wall that goes up from it, from 0 to 1. */
	raised: number;
	/** The chamfer that it is an edge of. */
	slant?: Slant;
}

/** A surface that leans out of the part from top to bottom. */
export interface Slant {
	low: number;
	high: number;
	/** How far it goes out on its way down, for each mm of that. */
	out: number;
}

interface Beside {
	face: number;
	a: Point2;
	out: Point2;
	weight: number;
	floor: number;
	top: number;
	slant?: number;
}

export interface CamHole {
	x: number;
	y: number;
	diameter: number;
	/** Where it starts, with a cone over it, and where its full diameter ends. */
	top: number;
	bottom: number;
	/** The lowest place in its middle: under `bottom` when the hole ends with a point. */
	tip: number;
	through: boolean;
	/** The diameter of the cone at its top. */
	sink?: number;
	body: number;
	/** The faces it is made of. */
	faces: number[];
}

/** The bodies that a setup makes as triangles in the program, for what follows them in three dimensions. */
export interface PartSurface {
	/** The same for surfaces that are the same. */
	key: string;
	/** Nine numbers for each. */
	triangles: Float64Array;
}

interface PlacedBody {
	body: DisplayBody;
	/** x, y, z of every vertex in the program. */
	points: Float64Array;
	/** The triangles of each face. */
	triangles: Map<number, number[]>;
	/** The faces at each edge. */
	edgeFaces: Map<number, number[]>;
}

const level = 1e-3;
const meets = (a: Point3, b: Point3) => a.every((value, axis) => Math.abs(value - b[axis]) < 5e-4);

/** The edges, borders and holes of a part as the tool of a setup sees them, in the coordinates of its program. */
export class PartContours {
	private readonly bodies = new Map<number, PlacedBody>();
	private readonly toProgram: Matrix4;
	private foundHoles: CamHole[] | undefined;
	private foundOutline: CamWall[] | undefined;
	private foundSurface: { surface: PartSurface; ranges: Map<string, [number, number][]> } | undefined;

	constructor(private readonly build: Pick<PartBuild, 'bodies'>, private readonly setup: SetupGeometry) {
		this.toProgram = setupMatrix(setup.axes).setPosition(...setup.origin).invert();
	}

	/** A height along the axis of the tool, from the one of a box of the setup. */
	height(ofBox: number): number {
		const { axes: [, , z], origin } = this.setup;
		return ofBox - (z[0] * origin[0] + z[1] * origin[1] + z[2] * origin[2]);
	}

	/** A place in the program, from one of a box of the setup. */
	place([x, y, z]: Point3): Point3 {
		return new Vector3(x, y, z).applyMatrix4(setupMatrix(this.setup.axes)).applyMatrix4(this.toProgram).toArray();
	}

	private surfaces(): { surface: PartSurface; ranges: Map<string, [number, number][]> } {
		if (this.foundSurface) return this.foundSurface;
		const ranges = new Map<string, [number, number][]>(), bodies = this.build.bodies.filter(({ id, mesh }) => mesh && this.setup.bodies.includes(id));
		let index = 0;
		for (const { id, mesh } of bodies) {
			for (const face of fineMesh(mesh!).faces) {
				const key = `${id}:${face}`, list = ranges.get(key), last = list?.at(-1);
				if (last?.[1] === index) last[1]++;
				else if (list) list.push([index, index + 1]);
				else ranges.set(key, [[index, index + 1]]);
				index++;
			}
		}
		const triangles = programTriangles(bodies, this.setup);
		// Two sums over all numbers: no two parts of one document have both the same.
		const words = new Uint32Array(triangles.buffer);
		let [one, two] = [0x811c9dc5, 0x9e3779b9];
		for (const word of words) {
			one = Math.imul(one ^ word, 0x01000193);
			two = Math.imul(two ^ (word >>> 7) ^ one, 0x85ebca6b) + word | 0;
		}
		return this.foundSurface = { surface: { key: `${words.length}:${one >>> 0}:${two >>> 0}`, triangles }, ranges };
	}

	/** What is made, near enough to its round faces to finish them. */
	surface(): PartSurface {
		return this.surfaces().surface;
	}

	/** Which triangles of the surface a face has, or nothing when it is gone. */
	faceTriangles({ body, face }: FacePick): [number, number][] | undefined {
		const index = this.faceOf({ body, face });
		return index === undefined ? undefined : this.surfaces().ranges.get(`${body}:${index}`);
	}

	/** The number of a face in its body, if it is there. */
	private faceOf({ body, face }: FacePick): number | undefined {
		const placed = this.placed(body), index = placed ? faceIndex(placed.body, face) : -1;
		return index < 0 ? undefined : index;
	}

	private placed(id: number): PlacedBody | undefined {
		const known = this.bodies.get(id);
		if (known) return known;
		const body = this.build.bodies.find(entry => entry.id === id);
		if (!body?.mesh) return;
		const { positions, faces } = body.mesh;
		const points = new Float64Array(positions.length), point = new Vector3();
		for (let index = 0; index < positions.length; index += 3) point.fromArray(positions, index).applyMatrix4(this.toProgram).toArray(points, index);
		const triangles = new Map<number, number[]>();
		faces.forEach((face, triangle) => {
			const list = triangles.get(face);
			if (list) list.push(triangle);
			else triangles.set(face, [triangle]);
		});
		const edgeFaces = new Map<number, number[]>();
		body.faceEdges?.forEach((edges, face) => {
			for (const edge of new Set(edges)) edgeFaces.set(edge, [...edgeFaces.get(edge) ?? [], face]);
		});
		const placed = { body, points, triangles, edgeFaces };
		this.bodies.set(id, placed);
		return placed;
	}

	private corners({ body, points }: PlacedBody, triangle: number): [Point3, Point3, Point3] {
		return [0, 1, 2].map(corner => {
			const at = body.mesh!.indices[triangle * 3 + corner] * 3;
			return [points[at], points[at + 1], points[at + 2]] as const;
		}) as unknown as [Point3, Point3, Point3];
	}

	/** An edge from above, in pieces, with its heights. */
	private edge(placed: PlacedBody, edge: number): { segments: PlanarSegment[]; points: Point3[] } {
		const { edgeOffsets, edgePoints } = placed.body.mesh!;
		const points: Point3[] = [];
		const point = new Vector3();
		for (let index = edgeOffsets[edge]; index < edgeOffsets[edge + 1]; index++) points.push(point.fromArray(edgePoints, index * 3).applyMatrix4(this.toProgram).toArray());
		const line = placed.body.straightEdges[edge];
		if (line) {
			// Its exact ends, in the order of the points.
			const ends = line.map(end => point.set(...end as [number, number, number]).applyMatrix4(this.toProgram).toArray() as Point3);
			if (points.length > 1 && Math.hypot(...[0, 1, 2].map(axis => ends[0][axis] - points[0][axis])) > Math.hypot(...[0, 1, 2].map(axis => ends[1][axis] - points[0][axis]))) ends.reverse();
			points.splice(0, points.length, ...ends);
		}
		const center = placed.body.arcCenters?.[edge], normal = placed.body.arcNormals?.[edge];
		const [, , up] = this.setup.axes;
		let circle: PlanarSegment['circle'];
		if (center && normal && points.length && Math.abs(Math.abs(normal[0] * up[0] + normal[1] * up[1] + normal[2] * up[2]) - 1) < 1e-9) {
			const [x, y] = point.set(...center as [number, number, number]).applyMatrix4(this.toProgram).toArray();
			// The points are rounded, each in its own way.
			const radius = points.reduce((sum, place) => sum + Math.hypot(place[0] - x, place[1] - y), 0) / points.length;
			circle = { x, y, radius: Math.round(radius * 1e5) / 1e5 };
		}
		const segments = points.slice(1).map((to, index): PlanarSegment => ({
			a: [points[index][0], points[index][1]], b: [to[0], to[1]], ...(circle ? { circle } : {}), ...(line ? { straight: true } : {}),
		}));
		return { segments, points };
	}

	/** Which way is out of the walls beside an edge, and where the lowest of each is. */
	private walls(placed: PlacedBody, edge: number, points: readonly Point3[]): Beside[] {
		const middle = Math.floor((points.length - 1) / 2);
		const ends = [points[middle], points[middle + 1]];
		const found: Beside[] = [];
		for (const face of placed.edgeFaces.get(edge) ?? []) {
			const triangles = placed.triangles.get(face) ?? [];
			let floor = Infinity, top = -Infinity, out: Point2 | undefined, slant: number | undefined;
			for (const triangle of triangles) {
				const corners = this.corners(placed, triangle);
				for (const corner of corners) [floor, top] = [Math.min(floor, corner[2]), Math.max(top, corner[2])];
				if (out) continue;
				if (!ends.every(end => corners.some(corner => meets(corner, end)))) continue;
				const [a, b, c] = corners.map(corner => new Vector3(...corner as [number, number, number]));
				const normal = b.sub(a).cross(c.sub(a)).normalize();
				// A level face is no wall.
				const level = Math.hypot(normal.x, normal.y);
				if (level <= 0.02) continue;
				out = [normal.x, normal.y];
				if (normal.z > 0.02) slant = normal.z / level;
			}
			if (out) found.push({ face, a: [points[middle][0], points[middle][1]], out, weight: Math.hypot(...out), floor, top, slant });
		}
		return found;
	}

	/** The walls along edges, each turned so that the tool goes where they are open. */
	private along(edges: readonly { body: number; edge: number }[]): { walls: CamWall[]; slanted: boolean } {
		const chains: { segments: PlanarSegment[]; level: number; floor: number; length: number; raised: boolean; slant?: Slant; votes: { a: Point2; out: Point2; way: Point2; weight: number }[] }[] = [];
		let slanted = false;
		for (const { body, edge } of edges) {
			const placed = this.placed(body);
			if (!placed) continue;
			const { segments, points } = this.edge(placed, edge);
			if (!segments.length) continue;
			const heights = points.map(point => point[2]);
			if (Math.max(...heights) - Math.min(...heights) > 0.01) {
				slanted = true;
				continue;
			}
			const beside = this.walls(placed, edge, points);
			const middle = segments[Math.floor((points.length - 1) / 2)] ?? segments[0];
			const length = segments.reduce((sum, { a, b }) => sum + distance(a, b), 0);
			const [height] = heights, leaning = beside.find(({ slant }) => slant !== undefined);
			chains.push({
				length, raised: beside.some(({ top }) => top > height + 0.01),
				...(leaning ? { slant: { low: leaning.floor, high: leaning.top, out: leaning.slant! } } : {}),
				segments, level: heights[0], floor: Math.min(heights[0], ...beside.map(({ floor }) => floor)),
				votes: beside.map(({ a, out, weight }) => ({ a, out, way: [middle.b[0] - middle.a[0], middle.b[1] - middle.a[1]], weight: weight * length })),
			});
		}
		// Edges over each other are not joined.
		const levels: (typeof chains)[] = [];
		for (const chain of chains) {
			const there = levels.find(([first]) => Math.abs(first.level - chain.level) < 0.01);
			if (there) there.push(chain);
			else levels.push([chain]);
		}
		const walls = levels.flatMap(group => joinChains(group.map(({ segments }) => segments)).map(({ segments, closed }): CamWall => {
			const places = new Map(segments.map(segment => [`${segment.a}`, segment] as const));
			let left = 0, floor = -Infinity, length = 0, raised = 0;
			const slants: (Slant | undefined)[] = [];
			for (const chain of group) {
				const [first] = chain.segments, here = places.get(`${first.a}`), there = places.get(`${first.b}`);
				const forward = here !== undefined && `${here.b}` === `${first.b}`, backward = there !== undefined && `${there.b}` === `${first.a}`;
				if (!forward && !backward) continue;
				floor = Math.max(floor, chain.floor);
				length += chain.length;
				if (chain.raised) raised += chain.length;
				slants.push(chain.slant);
				// To the left of the way the path goes.
				for (const { out, way, weight } of chain.votes) left += Math.sign(way[0] * out[1] - way[1] * out[0]) * weight * (forward ? 1 : -1);
			}
			const path = startedLeft(pathOf(segments, closed));
			const [slant] = slants, near = (a: number, b: number) => Math.abs(a - b) < 0.01;
			// A chamfer goes all along it.
			const even = slant && slants.every(other => other && near(other.low, slant.low) && near(other.high, slant.high) && near(other.out, slant.out));
			return { ...(left < 0 ? reversedPath(path) : path), level: group[0].level, floor, raised: length ? raised / length : 0, ...(even ? { slant } : {}) };
		}));
		return { walls, slanted };
	}

	/** The borders of a flat face that lies level. */
	faceWalls({ body, face }: FacePick): CamWall[] | undefined {
		const placed = this.placed(body), index = placed ? faceIndex(placed.body, face) : -1;
		if (!placed || index < 0) return;
		return this.along([...new Set(placed.body.faceEdges?.[index] ?? [])].map(edge => ({ body, edge }))).walls;
	}

	/** Walls along chosen edges. `lost` are those that are gone. */
	edgeWalls(picks: readonly EdgePick[]): { walls: CamWall[]; lost: number; slanted: boolean } {
		const edges = picks.flatMap(({ body, edge }) => {
			const index = this.placed(body)?.body.edges.findIndex(name => name !== null && sameEdge(name, edge)) ?? -1;
			return index < 0 ? [] : [{ body, edge: index }];
		});
		return { ...this.along(edges), lost: picks.length - edges.length };
	}

	/** The lower edges of chamfers in place of their upper ones: around a corner only these are as far from the tool as the wall. */
	underChamfers(picks: readonly EdgePick[]): EdgePick[] {
		const result = new Map<string, EdgePick>();
		for (const pick of picks) {
			const placed = this.placed(pick.body), index = placed?.body.edges.findIndex(name => name !== null && sameEdge(name, pick.edge)) ?? -1;
			let found = [pick];
			if (placed && index >= 0) {
				const height = this.edge(placed, index).points[0]?.[2];
				for (const face of placed.edgeFaces.get(index) ?? []) {
					const edges = [...new Set(placed.body.faceEdges![face])].map(edge => ({ edge, ...this.edge(placed, edge) })).filter(({ points }) => points.length > 1);
					const slant = this.walls(placed, index, this.edge(placed, index).points).find(beside => beside.slant !== undefined && Math.abs(beside.top - height) < 0.01 && beside.face === face);
					if (!slant) continue;
					const low = edges.filter(({ points }) => points.every(([, , z]) => Math.abs(z - slant.floor) < 0.01)).flatMap(({ edge }) => placed.body.edges[edge] ? [{ body: pick.body, edge: placed.body.edges[edge]! }] : []);
					if (low.length) found = low;
				}
			}
			for (const edge of found) result.set(JSON.stringify(edge), edge);
		}
		return [...result.values()];
	}

	/** The edges of a level face. */
	faceEdges({ body, face }: FacePick): EdgePick[] {
		const placed = this.placed(body), index = placed ? faceIndex(placed.body, face) : -1;
		return placed && index >= 0 ? [...new Set(placed.body.faceEdges?.[index] ?? [])].flatMap(edge => placed.body.edges[edge] ? [{ body, edge: placed.body.edges[edge]! }] : []) : [];
	}

	/** Whether an edge lies across the axis of the tool. */
	isLevel(body: number, edge: number): boolean {
		const placed = this.placed(body);
		if (!placed) return false;
		const heights = this.edge(placed, edge).points.map(point => point[2]);
		return Math.max(...heights) - Math.min(...heights) <= 0.01;
	}

	/** The level edges that go on from one: around a level face beside it, or else as far as just one goes on, as below a chamfer. */
	loop(body: number, edge: number): EdgePick[] {
		const placed = this.placed(body);
		if (!placed) return [];
		const named = (edges: readonly number[]) => edges.flatMap(index => {
			const name = placed.body.edges[index];
			return name ? [{ body, edge: name }] : [];
		});
		for (const face of placed.edgeFaces.get(edge) ?? []) {
			if (this.levelOf(placed, face) === undefined) continue;
			const edges = [...new Set(placed.body.faceEdges![face])];
			const chains = edges.map(index => this.edge(placed, index).segments);
			const own = chains[edges.indexOf(edge)];
			const border = joinChains(chains).find(({ segments }) => segments.some(({ a, b }) => (a === own[0]?.a && b === own[0].b) || (a === own[0]?.b && b === own[0].a)));
			if (border) return named(edges.filter((_, index) => chains[index].some(({ a, b }) => border.segments.some(other => (other.a === a && other.b === b) || (other.a === b && other.b === a)))));
		}
		const ends = (index: number) => {
			const { points } = this.edge(placed, index);
			return [points[0], points.at(-1)!];
		};
		const height = ends(edge)[0][2];
		if (!this.isLevel(body, edge)) return named([edge]);
		const level = placed.body.edges.flatMap((name, index) => name && this.isLevel(body, index) && Math.abs(ends(index)[0][2] - height) < 0.01 ? [index] : []);
		const found = new Set([edge]);
		for (let place of ends(edge)) for (let last = edge; ;) {
			const next = level.filter(index => index !== last && ends(index).some(end => meets(end, place)));
			if (next.length !== 1 || found.has(next[0])) break;
			found.add(last = next[0]);
			place = ends(last).find(end => !meets(end, place)) ?? place;
		}
		return named([...found]);
	}

	hasEdge({ body, edge }: EdgePick): boolean {
		return this.placed(body)?.body.edges.some(name => name !== null && sameEdge(name, edge)) ?? false;
	}

	/** The height of a level face, if it is there. */
	faceHeight({ body, face }: FacePick): number | undefined {
		const placed = this.placed(body), index = placed ? faceIndex(placed.body, face) : -1;
		return placed && index >= 0 ? this.levelOf(placed, index) : undefined;
	}

	private levelOf(placed: PlacedBody, face: number): number | undefined {
		let low = Infinity, high = -Infinity;
		for (const triangle of placed.triangles.get(face) ?? []) for (const corner of this.corners(placed, triangle)) {
			low = Math.min(low, corner[2]);
			high = Math.max(high, corner[2]);
		}
		return high - low < level ? (low + high) / 2 : undefined;
	}

	/** The faces that go straight along the axis of the tool everywhere. */
	private uprightFaces({ body: { mesh } }: PlacedBody): Set<number> {
		const { normals, indices, faces } = mesh!, [, , up] = this.setup.axes, result = new Set(faces);
		faces.forEach((face, triangle) => {
			for (const index of indices.subarray(triangle * 3, triangle * 3 + 3)) {
				if (Math.abs(normals[index * 3] * up[0] + normals[index * 3 + 1] * up[1] + normals[index * 3 + 2] * up[2]) > 1e-5) result.delete(face);
			}
		});
		return result;
	}

	/** What the part covers, seen from above. */
	outline(): CamWall[] {
		if (this.foundOutline) return this.foundOutline;
		const open: PlanarSegment[] = [];
		let low = Infinity, high = -Infinity;
		for (const id of this.setup.bodies) {
			const placed = this.placed(id);
			if (!placed) continue;
			// What each piece of an edge is part of.
			const known = new Map<string, PlanarSegment>(), round = new Map<string, { circle: NonNullable<PlanarSegment['circle']>; pieces: PlanarSegment[] }>(), numbers = new PointNumbers(1e-4), flat = new PointNumbers(2e-4);
			const plane = ([x, y]: Point2) => flat.of([x, y]);
			for (let edge = 0; edge < placed.body.edges.length; edge++) for (const segment of this.edge(placed, edge).segments) {
				if (segment.circle || segment.straight) {
					known.set(`${plane(segment.a)} ${plane(segment.b)}`, segment);
					known.set(`${plane(segment.b)} ${plane(segment.a)}`, segment);
				}
				if (!segment.circle) continue;
				const { x, y, radius } = segment.circle, key = [x, y, radius].map(value => Math.round(value * 1e3)).join(), there = round.get(key);
				if (there) there.pieces.push(segment);
				else round.set(key, { circle: segment.circle, pieces: [segment] });
			}
			/** The round edge that a side goes along. The edges of other faces are not divided at the same places. */
			const roundEdge = (a: Point2, b: Point2) => {
				const middle: Point2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
				for (const { circle, pieces } of round.values()) {
					if (![a, b, middle].every(([x, y]) => Math.abs(Math.hypot(x - circle.x, y - circle.y) - circle.radius) < 2 * fineTolerance)) continue;
					const turn = ([x, y]: Point2, from: Point2) => Math.abs(Math.atan2((x - circle.x) * (from[1] - circle.y) - (y - circle.y) * (from[0] - circle.x), (x - circle.x) * (from[0] - circle.x) + (y - circle.y) * (from[1] - circle.y)));
					if (pieces.some(({ a: start, b: end }) => turn(middle, start) + turn(middle, end) < turn(start, end) + 1e-6)) return circle;
				}
			};
			// The borders of what looks up: sides of its triangles that no other one shares.
			const sides = new Map<string, { a: Point2; b: Point2; count: number }>();
			// The flat triangles that show are too far inside of round walls.
			const triangles = programTriangles([placed.body], this.setup), { faces } = fineMesh(placed.body.mesh!), upright = this.uprightFaces(placed);
			for (let at = 0; at < triangles.length; at += 9) {
				const [a, b, c] = [at, at + 3, at + 6].map((from): Point3 => [triangles[from], triangles[from + 1], triangles[from + 2]]);
				for (const [, , z] of [a, b, c]) [low, high] = [Math.min(low, z), Math.max(high, z)];
				// Seen from above they cover nothing, and the slivers of round ones only tangle the border.
				if (upright.has(faces[at / 9])) continue;
				const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
				const longest = Math.max(distance(a as never, b as never), distance(b as never, c as never), distance(c as never, a as never));
				// Thinner than the rounding of its corners: a wall.
				if (area <= longest * 2e-5) continue;
				for (const [from, to] of [[a, b], [b, c], [c, a]]) {
					const [start, end] = [numbers.of(from), numbers.of(to)];
					const back = sides.get(`${end} ${start}`);
					if (back) back.count--;
					else {
						const side = sides.get(`${start} ${end}`);
						if (side) side.count++;
						else sides.set(`${start} ${end}`, { a: [from[0], from[1]], b: [to[0], to[1]], count: 1 });
					}
				}
			}
			for (const { a, b, count } of sides.values()) {
				if (!count) continue;
				const named = known.get(`${plane(a)} ${plane(b)}`), circle = named?.circle ?? (named?.straight ? undefined : roundEdge(a, b));
				open.push({ a, b, ...(circle ? { circle } : {}), ...(named?.straight ? { straight: true } : {}) });
			}
		}
		// The tool goes outside, which is to the left when they go clockwise.
		this.foundOutline = outerBorders(open).map(border => ({ ...reversedPath(startedLeft(pathOf(border, true))), level: high, floor: low, raised: 0 }));
		return this.foundOutline;
	}

	/** The round holes along the axis of the tool that are open from above. */
	holes(): CamHole[] {
		return this.foundHoles ??= this.setup.bodies.flatMap(id => {
			const placed = this.placed(id);
			return placed ? this.holesOf(placed) : [];
		});
	}

	private holesOf(placed: PlacedBody): CamHole[] {
		const { body } = placed;
		const [, , up] = this.setup.axes;
		interface Round { x: number; y: number; radius: number; faces: number[]; low: number; high: number; angles: number[] }
		const cylinders: Round[] = [], cones: Round[] = [];
		const origin = new Vector3();
		body.roundSurfaces?.forEach((surface, face) => {
			if (!surface || surface.tube !== undefined) return;
			const { direction, slope } = surface;
			if (Math.abs(Math.abs(direction[0] * up[0] + direction[1] * up[1] + direction[2] * up[2]) - 1) > 1e-6) return;
			const [x, y] = origin.set(...surface.origin as [number, number, number]).applyMatrix4(this.toProgram).toArray();
			const own: Round = { x, y, radius: 0, faces: [face], low: Infinity, high: -Infinity, angles: [] };
			let inward = 0;
			for (const triangle of placed.triangles.get(face) ?? []) {
				const corners = this.corners(placed, triangle);
				const [a, b, c] = corners.map(corner => new Vector3(...corner as [number, number, number]));
				const normal = b.clone().sub(a).cross(c.clone().sub(a));
				inward -= normal.x * (a.x + b.x + c.x - 3 * x) + normal.y * (a.y + b.y + c.y - 3 * y);
				for (const [px, py, pz] of corners) {
					own.low = Math.min(own.low, pz);
					own.high = Math.max(own.high, pz);
					own.radius = Math.max(own.radius, Math.hypot(px - x, py - y));
					if (Math.hypot(px - x, py - y) > 1e-4) own.angles.push(Math.atan2(py - y, px - x));
				}
			}
			if (inward <= 0 || !own.angles.length) return;
			if (!slope) own.radius = surface.radius;
			const list = slope ? cones : cylinders;
			const there = list.find(other => Math.hypot(other.x - x, other.y - y) < level && Math.abs(other.radius - own.radius) < level
				&& (!slope || Math.abs(other.high - own.high) < level));
			if (!there) return void list.push(own);
			there.faces.push(face);
			there.low = Math.min(there.low, own.low);
			there.high = Math.max(there.high, own.high);
			there.angles.push(...own.angles);
		});
		const full = ({ angles }: Round) => {
			angles.sort((a, b) => a - b);
			return angles.every((angle, index) => (index ? angle - angles[index - 1] : angle + 2 * Math.PI - angles.at(-1)!) < 0.9);
		};
		return cylinders.filter(full).flatMap((hole): CamHole[] => {
			const { x, y, radius, low, high } = hole;
			const near = radius * 0.05 + level, rim: Point2 = [x + radius * 0.97, y + radius * 0.013];
			const surfaces = (point: Point2) => this.heightsAt(placed, point);
			const over = surfaces(rim).filter(({ up: looksUp, z }) => !looksUp && Math.abs(z - high) < near);
			if (over.length) return [];
			const under = surfaces(rim).filter(({ up: looksUp, z }) => looksUp && z < low + level && z > low - near);
			const through = !under.length;
			const point = through ? [] : surfaces([x, y + radius * 1e-3]).filter(({ up: looksUp, z }) => looksUp && z < low - level && z > low - radius * 2.5).map(({ z }) => z);
			const sink = cones.filter(full).find(cone => Math.hypot(cone.x - x, cone.y - y) < level && Math.abs(cone.low - high) < 0.01 && cone.radius > radius + level);
			const end = cones.find(cone => Math.hypot(cone.x - x, cone.y - y) < level && Math.abs(cone.high - low) < 0.01);
			return [{
				x, y, diameter: radius * 2, top: sink?.high ?? high, bottom: low, tip: point.length ? Math.max(...point) : low, through,
				...(sink ? { sink: sink.radius * 2 } : {}), body: body.id, faces: [...hole.faces, ...sink?.faces ?? [], ...end?.faces ?? []],
			}];
		});
	}

	/** Where a vertical line goes through the surface of a body. */
	private heightsAt(placed: PlacedBody, [x, y]: Point2): { z: number; up: boolean }[] {
		const result: { z: number; up: boolean }[] = [];
		for (let triangle = 0; triangle < placed.body.mesh!.indices.length / 3; triangle++) {
			const [a, b, c] = this.corners(placed, triangle);
			if ((a[0] > x && b[0] > x && c[0] > x) || (a[0] < x && b[0] < x && c[0] < x) || (a[1] > y && b[1] > y && c[1] > y) || (a[1] < y && b[1] < y && c[1] < y)) continue;
			const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
			if (Math.abs(area) < 1e-9) continue;
			const u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / area, v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / area;
			if (u >= 0 && v >= 0 && u + v <= 1) result.push({ z: a[2] + (b[2] - a[2]) * u + (c[2] - a[2]) * v, up: area > 0 });
		}
		return result;
	}

	/** The hole that a picked face belongs to. */
	holeOf({ body, face }: FacePick): CamHole | undefined {
		const placed = this.placed(body), index = placed ? faceIndex(placed.body, face) : -1;
		return index < 0 ? undefined : this.holeAt(body, index);
	}

	holeAt(body: number, face: number): CamHole | undefined {
		return this.holes().find(hole => hole.body === body && hole.faces.includes(face));
	}
}
