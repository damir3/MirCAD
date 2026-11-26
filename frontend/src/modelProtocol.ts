import { Vector3 } from 'three';
import type { Coordinates, FaceKey, NamedSide, Profile, ProjectedEdge, SketchDrawing } from './sketchProtocol';

export type { FaceKey } from './sketchProtocol';

export type Operation = 'new' | 'join' | 'cut';
export type RevolveOperation = Operation | 'intersect';

export type EdgeKey =
	| { faces: [FaceKey, FaceKey] }
	| { feature: number; signature: string; index: number };

export interface EdgePick {
	body: number;
	edge: EdgeKey;
}

export function sameEdge(a: EdgeKey, b: EdgeKey): boolean {
	if ('faces' in a) {
		return 'faces' in b && a.faces.every((face, i) => face.feature === b.faces[i].feature && face.role === b.faces[i].role);
	}
	return 'feature' in b && a.feature === b.feature && a.signature === b.signature && a.index === b.index;
}

export function sameEdgePick(a: EdgePick, b: EdgePick): boolean {
	return a.body === b.body && sameEdge(a.edge, b.edge);
}

export type FilletParameters =
	| { type: 'constant'; radius: number }
	| { type: 'chord'; length: number }
	| { type: 'variable'; startRadius: number; endRadius: number }
	| { type: 'asymmetric'; offset1: number; offset2: number; flip: boolean };

export function validFilletParameters(parameters: FilletParameters, picks: number): boolean {
	const positive = (value: number) => Number.isFinite(value) && value > 0;
	switch (parameters.type) {
		case 'constant': return positive(parameters.radius);
		case 'chord': return positive(parameters.length);
		case 'variable':
			return picks === 1 && Number.isFinite(parameters.startRadius) && parameters.startRadius >= 0
				&& Number.isFinite(parameters.endRadius) && parameters.endRadius >= 0
				&& (parameters.startRadius > 0 || parameters.endRadius > 0);
		case 'asymmetric': return positive(parameters.offset1) && positive(parameters.offset2);
	}
}

export type FilletStep = {
	kind: 'fillet';
	id: number;
	edges: EdgePick[];
	parameters: FilletParameters;
	tangentChain: boolean;
};
export type Point3 = readonly [number, number, number];
export type RevolveAxis =
	| { kind: 'line'; a: Point3; b: Point3 }
	| { kind: 'face'; face: FaceKey; intersection?: boolean; boundary?: string };

export interface FaceAxis {
	key: FaceKey;
	origin: Point3;
	direction: Point3;
	planar: boolean;
	boundary: { key: string; a: Point3; b: Point3 }[];
}

export type DatumAxis = 'XY' | 'XZ' | 'YZ';

export interface DatumPlane {
	axis: DatumAxis;
	offset: number;
}

interface ProfileInputs {
	id: number;
	support: FaceKey | null;
	plane?: DatumPlane;
	faces?: FaceKey[];
	profiles?: Profile[];
	target: number | null;
}

export type RevolutionStep = ProfileInputs & {
	kind: 'revolution';
	faces: FaceKey[];
	profiles: Profile[];
	axis: RevolveAxis;
	startAngle: number;
	sweepAngle: number;
	profileSides?: NamedSide[][];
	operation: RevolveOperation;
};

export type ModelStep =
	| (ProfileInputs & {
			kind: 'extrusion';
			profile: Profile | null;
			depth: number;
			taperAngle?: number;
			operation: Operation;
			reverse: boolean;
			sides: NamedSide[];
		})
	| RevolutionStep
	| FilletStep
	| { kind: 'union'; id: number; target: number; source: number };

export interface ModelMesh {
	positions: Float32Array;
	normals: Float32Array;
	indices: Uint32Array;
	faces: Uint32Array;
	edgeOffsets: Uint32Array;
	edgePoints: Float32Array;
}

export interface BodySummary {
	id: number;
	faces: ({ key: FaceKey } | null)[];
	faceAxes: (FaceAxis | null)[];
	edges: (EdgeKey | null)[];
}

export interface DisplayBody extends BodySummary {
	/** Omitted when this body can reuse its existing viewport mesh. */
	mesh?: ModelMesh;
}

export interface BodyPick {
	body: number;
	face?: number;
}

export interface SketchPlane {
	origin: readonly [number, number, number];
	x_dir: readonly [number, number, number];
	y_dir: readonly [number, number, number];
}

export function sketchPoint(plane: SketchPlane, [u, v]: Coordinates): Point3 {
	const { origin: o, x_dir: x, y_dir: y } = plane;
	return [o[0] + u * x[0] + v * y[0], o[1] + u * x[1] + v * y[1], o[2] + u * x[2] + v * y[2]];
}

export interface FaceProjection {
	frame: SketchPlane;
	edges: ProjectedEdge[];
	region?: Profile | null;
}

export function sketchAxisLines(drawing: SketchDrawing, projection?: FaceProjection): Map<string, [Coordinates, Coordinates]> {
	const lines = new Map<string, [Coordinates, Coordinates]>();
	function add(id: string, a: Coordinates, b: Coordinates): void {
		if (a.every(Number.isFinite) && b.every(Number.isFinite) && Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-8) {
			lines.set(id, [a, b]);
		}
	}
	for (const path of drawing.paths) {
		if (path.lineId && path.points.length === 2) add(path.lineId, path.points[0], path.points[1]);
	}
	for (const edge of projection?.edges ?? []) {
		const segment = !edge.approximate && edge.segments.length === 1 ? edge.segments[0] : undefined;
		const line = edge.line ?? (segment?.type === 'line' ? segment : undefined);
		if (line) add(`projection:${edge.key}`, line.a, line.b);
	}
	return lines;
}

export function faceAxisSegment(axis: FaceAxis, length: number, profilePlane?: SketchPlane, boundary?: string): [Point3, Point3] {
	const origin = new Vector3(...axis.origin);
	const direction = new Vector3(...axis.direction);
	if (axis.planar && profilePlane) {
		const profileOrigin = new Vector3(...profilePlane.origin);
		const normal = new Vector3(...profilePlane.x_dir).cross(new Vector3(...profilePlane.y_dir));
		const intersection = normal.clone().cross(direction);
		const across = intersection.clone().cross(normal);
		const scale = across.dot(direction);
		if (scale >= 1e-12) {
			const offset = origin.sub(profileOrigin).dot(direction) / scale;
			origin.copy(profileOrigin).addScaledVector(across, offset);
			direction.copy(intersection).normalize();
		} else {
			const edge = axis.boundary.find(edge => edge.key === boundary);
			if (edge) {
				const project = (point: Point3) => {
					const delta = new Vector3(...point).sub(profileOrigin);
					return delta.addScaledVector(normal, -delta.dot(normal)).add(profileOrigin).toArray();
				};
				return [project(edge.a), project(edge.b)];
			}
		}
	}
	return [origin.clone().addScaledVector(direction, -length).toArray(), origin.addScaledVector(direction, length).toArray()];
}

export interface SketchSupport {
	id: number;
	support: FaceKey;
}

export interface SketchPlacement extends SketchSupport {
	projection: FaceProjection | null;
}

export interface DisplayRegion {
	index: number;
	profile: Profile;
	area: number;
	signature: string;
}

export interface DisplaySketch {
	id: number;
	plane: SketchPlane;
	drawing: SketchDrawing;
	projectionError?: string;
	regions?: readonly DisplayRegion[];
	projection?: FaceProjection;
	constructionEdges: readonly string[];
}

export type ModelRequest =
	| { type: 'projection'; request: number; support: FaceKey; steps: ModelStep[] }
	| { type: 'rebuild'; revision: number; baseRevision?: number; steps: ModelStep[]; drafts: SketchSupport[]; incomplete?: string }
	| { type: 'fillet-preview'; request: number; steps: ModelStep[]; step: FilletStep }
	| { type: 'revolve-preview'; request: number; steps: ModelStep[]; step: RevolutionStep }
	| { type: 'export'; revision: number }
	| { type: 'clear' };

export type ModelResult =
	| { type: 'projection'; request: number; projection: FaceProjection }
	| { type: 'projection-error'; request: number; message: string }
	| { type: 'fillet-preview'; request: number; bodies?: { id: number; mesh: ModelMesh }[]; chain?: { body: number; indices: number[] }[]; failure?: string }
	| { type: 'revolve-preview'; request: number; mesh?: ModelMesh; failure?: string }
	| { type: 'mesh'; revision: number; bodies: DisplayBody[]; placements: SketchPlacement[]; blockedFillets: number[]; failure?: string }
	| { type: 'step'; revision: number; contents: string }
	| { type: 'error'; revision: number; operation: 'rebuild' | 'export'; message: string };
