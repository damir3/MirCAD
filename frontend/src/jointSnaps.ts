import { Vector3 } from 'three';
import { identityFrame, type Frame, type JointSnap } from './assembly';
import { edgePathCurve } from './pathCurve';
import { planeFromNormal, resolveConstruction, type BodyPointReference, type ConstructionSources } from './construction';
import { bodySnapPoints, resolveBodyPoint, triangleCenter } from './constructionSnap';
import { datumFrame, faceIndices } from './modelInputs';
import { sameEdge, type DisplayBody, type FaceKey, type SketchPlane } from './modelProtocol';
import type { PartBuild } from './partBuildService';
import { constructionFrame, facets, snapFrame, type MeshBody } from './snapFrames';

/** The bodies snaps are found on: a part's build, or the model as it shows. */
export type SnapBodies = Pick<PartBuild, 'bodies'>;

/** The part's origin or one of its construction items, which a joint can attach to. */
export interface PartSnap {
	plane?: SketchPlane;
	snap: Extract<JointSnap, { kind: 'origin' | 'construction' }>;
	label: string;
	frame: Frame;
}

/** A place a joint can attach to, in part coordinates. */
export interface SnapCandidate {
	reference: BodyPointReference;
	frame: Frame;
}

interface BodyIndex {
	body: MeshBody;
	/** Triangle offsets into the index buffer, by face. */
	faces: Map<number, number[]>;
	snaps: Map<number, SnapCandidate[]>;
	/** Where the snaps of the faces before `next` are, each place once. */
	places: { next: number; seen: Set<string>; positions: number[] };
}

const indexes = new WeakMap<readonly DisplayBody[], Map<number, BodyIndex>>();
const partSnapCache = new WeakMap<PartBuild, PartSnap[]>();

function bodyIndex(build: SnapBodies, id: number): BodyIndex | undefined {
	let bodies = indexes.get(build.bodies);
	if (!bodies) {
		bodies = new Map();
		for (const body of build.bodies) {
			if (!body.mesh) continue;
			const faces = new Map<number, number[]>();
			body.mesh.faces.forEach((face, triangle) => {
				const list = faces.get(face);
				if (list) list.push(triangle * 3);
				else faces.set(face, [triangle * 3]);
			});
			bodies.set(body.id, { body: body as BodyIndex['body'], faces, snaps: new Map(), places: { next: 0, seen: new Set(), positions: [] } });
		}
		indexes.set(build.bodies, bodies);
	}
	return bodies.get(id);
}

/** The places on one face a joint can attach to: its centre, its axis, its edges' ends, middles and centres. */
export function faceSnaps(build: SnapBodies, bodyId: number, face: number): SnapCandidate[] {
	const index = bodyIndex(build, bodyId);
	const key = index?.body.faceKeys[face];
	if (!index || !key) return [];
	const cached = index.snaps.get(face);
	if (cached) return cached;
	const { body } = index;
	const samples = bodySnapPoints(body.mesh, index.faces.get(face) ?? [], body.faceEdges?.[face] ?? [], body.arcCenters, {
		body: bodyId, face: key, edges: body.edges, axis: body.faceAxes[face], center: body.roundCenters?.[face],
	});
	const snaps = samples.flatMap((sample): SnapCandidate[] => {
		const { reference } = sample;
		if (!reference || reference.kind === 'sketchPoint' || reference.kind === 'facePoint') return [];
		return [{ reference, frame: snapFrame(body, face, index.faces.get(face) ?? [], reference, sample.point, sample.normal) }];
	});
	index.snaps.set(face, snaps);
	return snaps;
}

/**
 * Where the snaps on all of a body's faces are, as x, y, z triples in part coordinates. Faces are
 * read until `stop` says so; `done` is false while some are left for the next call.
 */
export function bodySnapPositions(build: SnapBodies, bodyId: number, stop: () => boolean = () => false): { positions: readonly number[]; done: boolean } {
	const index = bodyIndex(build, bodyId);
	if (!index) return { positions: [], done: true };
	const { places, body } = index;
	while (places.next < body.faceKeys.length && !stop()) {
		for (const { frame } of faceSnaps(build, bodyId, places.next++)) {
			// Faces that meet share their edges' snaps.
			const key = frame.origin.map(value => Math.round(value * 1e5)).join();
			if (places.seen.has(key)) continue;
			places.seen.add(key);
			places.positions.push(...frame.origin);
		}
	}
	return { positions: places.positions, done: places.next >= body.faceKeys.length };
}

/** The face of the build with this name, when exactly one body has it. */
function findFace(build: SnapBodies, key: FaceKey): { index: BodyIndex; face: number } | undefined {
	let found: { index: BodyIndex; face: number } | undefined;
	for (const body of build.bodies) {
		const index = bodyIndex(build, body.id);
		if (!index) continue;
		for (const face of faceIndices(body, key)) {
			if (found) return;
			found = { index, face };
		}
	}
	return found;
}

function bodyPoint(build: SnapBodies, reference: BodyPointReference) {
	const index = bodyIndex(build, reference.body);
	if (!index) return;
	const { body } = index;
	const faces = faceIndices(body, reference.face);
	if (faces.length !== 1) return;
	const [face] = faces;
	const sample = resolveBodyPoint(reference, body.mesh, index.faces.get(face) ?? [], {
		edges: body.edges, arcCenters: body.arcCenters, axis: body.faceAxes[face], center: body.roundCenters?.[face],
	});
	return sample && { index, face, sample };
}

export function planarFace(build: SnapBodies, body: number, face: number) {
	const index = bodyIndex(build, body);
	const axis = index?.body.faceAxes[face];
	if (!index || !axis?.planar) return;
	const center = triangleCenter(facets(index.body.mesh, index.faces.get(face) ?? []));
	return { axis, center: center?.toArray() ?? axis.origin };
}

/** Construction inputs from the build's bodies; sketch lines and points and faces' sketches are not available here. */
export function bodySources(build: Pick<PartBuild, 'bodies' | 'sketchPlanes' | 'meshes' | 'parameters'>): ConstructionSources {
	return {
		parameters: build.parameters,
		mesh: id => build.meshes?.get(id),
		datum: axis => datumFrame({ axis, offset: 0 }),
		sketch: id => build.sketchPlanes?.[id],
		face: key => {
			const found = findFace(build, key);
			const face = found && planarFace(build, found.index.body.id, found.face);
			return face && planeFromNormal(face.axis.origin, face.axis.direction);
		},
		axis: input => {
			if (input.kind === 'edge') {
				const index = bodyIndex(build, input.body);
				const edge = index?.body.edges.findIndex(key => key !== null && sameEdge(key, input.edge)) ?? -1;
				return edge >= 0 ? index!.body.straightEdges[edge] ?? undefined : undefined;
			}
			if (input.kind !== 'faceAxis') return;
			const found = findFace(build, input.face);
			const axis = found?.index.body.faceAxes[found.face];
			if (!found || !axis || axis.planar) return;
			const direction = new Vector3(...axis.direction).normalize();
			const origin = new Vector3(...axis.origin);
			let start = Infinity, end = -Infinity;
			for (const { a, b, c } of facets(found.index.body.mesh, found.index.faces.get(found.face) ?? [])) {
				for (const vertex of [a, b, c]) {
					const along = vertex.clone().sub(origin).dot(direction);
					start = Math.min(start, along);
					end = Math.max(end, along);
				}
			}
			if (!(end > start)) return;
			return [origin.clone().addScaledVector(direction, start).toArray(), origin.clone().addScaledVector(direction, end).toArray()];
		},
		center: input => {
			const found = input.kind === 'face' ? findFace(build, input.face) : undefined;
			return found && planarFace(build, found.index.body.id, found.face)?.center;
		},
		round: key => {
			const found = findFace(build, key);
			return found?.index.body.roundSurfaces?.[found.face] ?? undefined;
		},
		curve: input => {
			if (input.kind !== 'edge') return;
			const body = bodyIndex(build, input.body)?.body;
			const edge = body?.edges.findIndex(key => key !== null && sameEdge(key, input.edge)) ?? -1;
			return body && edge >= 0 ? edgePathCurve(body.mesh, edge, body) : undefined;
		},
		point: reference => reference.kind === 'sketchPoint' ? undefined : bodyPoint(build, reference)?.sample,
	};
}

/** The part's origin and its construction points, axes and planes, as joint frames. */
export function partSnaps(build: PartBuild): PartSnap[] {
	const cached = partSnapCache.get(build);
	if (cached) return cached;
	const snaps: PartSnap[] = [{ snap: { kind: 'origin' }, label: 'Origin', frame: identityFrame() }];
	const items = build.construction ?? [];
	if (items.length) {
		const resolved = resolveConstruction(items, bodySources(build));
		for (const item of items) {
			const geometry = resolved.item(item.id)?.geometry;
			const frame = geometry && constructionFrame(geometry);
			if (!frame) continue;
			snaps.push({ snap: { kind: 'construction', id: item.id }, label: item.name, frame, plane: geometry?.kind === 'plane' ? geometry.plane : undefined });
		}
	}
	partSnapCache.set(build, snaps);
	return snaps;
}

/** A snap's frame in this build of its part, or undefined when the picked geometry is gone. */
export function resolveSnap(build: PartBuild, snap: JointSnap): Frame | undefined {
	if (snap.kind === 'origin') return identityFrame();
	if (snap.kind === 'fixed') return;
	if (snap.kind === 'construction') return partSnaps(build).find(entry => entry.snap.kind === 'construction' && entry.snap.id === snap.id)?.frame;
	const found = bodyPoint(build, snap.reference);
	return found && snapFrame(found.index.body, found.face, found.index.faces.get(found.face) ?? [], snap.reference, found.sample.point, found.sample.normal);
}
