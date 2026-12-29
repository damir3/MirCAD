import { Matrix4, Vector3 } from 'three';
import { planeNormal, type ConstructionGeometry, type ConstructionItem, type ConstructionPreview } from './construction';
import type { Point3, SketchPlane } from './modelProtocol';

/** What a pattern or a mirror copies: a spline follows its points, and has no copy without them. */
export type CopiedGeometry = Exclude<ConstructionGeometry, { kind: 'curve' }>;

export function copiedGeometry(preview: ConstructionPreview | undefined): CopiedGeometry | undefined {
	return preview && preview.geometry.kind !== 'curve' ? preview.geometry : undefined;
}

export function reflectionMatrix(plane: SketchPlane): Matrix4 {
	const normal = planeNormal(plane).normalize();
	const { x, y, z } = normal;
	const d = 2 * normal.dot(new Vector3(...plane.origin));
	return new Matrix4().set(
		1 - 2 * x * x, -2 * x * y, -2 * x * z, d * x,
		-2 * y * x, 1 - 2 * y * y, -2 * y * z, d * y,
		-2 * z * x, -2 * z * y, 1 - 2 * z * z, d * z,
		0, 0, 0, 1,
	);
}

export function applyPointMatrix(p: readonly [number, number, number], m: Matrix4): Point3 {
	return new Vector3(p[0], p[1], p[2]).applyMatrix4(m).toArray();
}

function applyDirectionMatrix(d: readonly [number, number, number], m: Matrix4): Point3 {
	return new Vector3(d[0], d[1], d[2]).transformDirection(m).toArray();
}

export function transformConstructionGeometry(geometry: CopiedGeometry, m: Matrix4): CopiedGeometry {
	if (geometry.kind === 'point') return { kind: 'point', point: applyPointMatrix(geometry.point, m) };
	if (geometry.kind === 'axis') {
		return {
			kind: 'axis',
			points: [applyPointMatrix(geometry.points[0], m), applyPointMatrix(geometry.points[1], m)],
		};
	}
	return {
		kind: 'plane',
		plane: {
			origin: applyPointMatrix(geometry.plane.origin, m),
			x_dir: applyDirectionMatrix(geometry.plane.x_dir, m),
			y_dir: applyDirectionMatrix(geometry.plane.y_dir, m),
		},
	};
}

export function constructionGeometryCenter(geometry: CopiedGeometry): Point3 {
	if (geometry.kind === 'point') return geometry.point;
	if (geometry.kind === 'axis') {
		const [a, b] = geometry.points;
		return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
	}
	return [...geometry.plane.origin];
}

export function createTransformedConstructionItem(
	id: number,
	name: string,
	geometry: CopiedGeometry,
	matrix: Matrix4,
): ConstructionItem {
	return constructionItemFromGeometry(id, name, transformConstructionGeometry(geometry, matrix));
}

export function constructionItemFromGeometry(id: number, name: string, transformed: CopiedGeometry): ConstructionItem {
	if (transformed.kind === 'point') {
		return {
			id,
			name,
			mode: 'spacePoint',
			inputs: [{ kind: 'position', point: transformed.point, normal: [0, 0, 1] }],
			values: [0, 0, 0],
		};
	}
	if (transformed.kind === 'axis') {
		return {
			id,
			name,
			mode: 'twoPoints',
			inputs: [
				{ kind: 'position', point: transformed.points[0], normal: [0, 0, 1] },
				{ kind: 'position', point: transformed.points[1], normal: [0, 0, 1] },
			],
			values: [],
		};
	}
	const { origin, x_dir: x, y_dir: y } = transformed.plane;
	const normal = planeNormal(transformed.plane).toArray();
	const p: Point3 = [
		origin[0] - (x[0] + y[0]) / 3,
		origin[1] - (x[1] + y[1]) / 3,
		origin[2] - (x[2] + y[2]) / 3,
	];
	const q: Point3 = [p[0] + x[0], p[1] + x[1], p[2] + x[2]];
	const r: Point3 = [p[0] + y[0], p[1] + y[1], p[2] + y[2]];
	return {
		id,
		name,
		mode: 'planeThroughPoints',
		inputs: [
			{ kind: 'position', point: p, normal },
			{ kind: 'position', point: q, normal },
			{ kind: 'position', point: r, normal },
		],
		values: [],
	};
}
