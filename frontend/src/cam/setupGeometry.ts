import { Matrix4, Vector3 } from 'three';
import { planarFace, resolveSnap } from '../jointSnaps';
import { sameFace, type DisplayBody, type Point3 } from '../modelProtocol';
import type { PartBuild } from '../partBuildService';
import type { AxisDirection, CamFrame, CamSetup } from './camData';

/** A box along the axes of a setup, in the coordinates of the part's origin turned to them. */
export interface SetupBox {
	min: Point3;
	max: Point3;
}

export type StockShape =
	| ({ kind: 'box' } & SetupBox)
	| ({ kind: 'cylinder'; radius: number } & SetupBox)
	| ({ kind: 'body'; body: number } & SetupBox);

/** What a setup comes to on a built part. */
export interface SetupGeometry {
	/** The directions of the program's X, Y and Z in the part. */
	axes: readonly [Point3, Point3, Point3];
	/** The program's zero in the part. */
	origin: Point3;
	bodies: readonly number[];
	/** The bodies around them that the tool must not hit. */
	fixtures: readonly number[];
	/** The box of those bodies, if there are any. */
	model?: SetupBox;
	stock?: StockShape;
	/** What has to be chosen again, or does not fit. The first is the most important. */
	problems: string[];
}

const axisVectors: Record<AxisDirection, Point3> = {
	'+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1],
};
const millimeters = new Intl.NumberFormat('en', { maximumFractionDigits: 2, useGrouping: false });

/** The axes of a program whose Z is `up`: its X is as near to that of the part as it can be, then turned around Z. */
export function setupAxes(up: Point3, turn = 0): [Point3, Point3, Point3] {
	const z = new Vector3(...up).normalize();
	const near = Math.abs(z.x) > 0.9 ? new Vector3(0, Math.sign(z.x), 0) : new Vector3(1, 0, 0);
	const x = near.addScaledVector(z, -near.dot(z)).normalize();
	const y = new Vector3().crossVectors(z, x);
	const [cos, sin] = [[1, 0], [0, 1], [-1, 0], [0, -1]][turn / 90];
	const turned = new Vector3().addScaledVector(x, cos).addScaledVector(y, sin);
	// Adding 0 makes no side of an axis a negative zero.
	return [turned, new Vector3().crossVectors(z, turned), z].map(axis => axis.toArray().map(value => value + 0) as unknown as Point3) as [Point3, Point3, Point3];
}

/** From the axes of a setup, with the part's origin in them, to the part. */
export const setupMatrix = ([x, y, z]: SetupGeometry['axes']) => new Matrix4().makeBasis(new Vector3(...x), new Vector3(...y), new Vector3(...z));

const along = (axis: Point3, x: number, y: number, z: number) => axis[0] * x + axis[1] * y + axis[2] * z;

/** A box of the setup, seen from the program's zero. */
export function fromZero({ min, max }: SetupBox, { axes, origin }: Pick<SetupGeometry, 'axes' | 'origin'>): SetupBox {
	const zero = axes.map(axis => along(axis, ...origin));
	return { min: min.map((value, axis) => value - zero[axis]) as unknown as Point3, max: max.map((value, axis) => value - zero[axis]) as unknown as Point3 };
}

export function bodiesBox(bodies: readonly DisplayBody[], axes: SetupGeometry['axes']): SetupBox | undefined {
	const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
	for (const { mesh } of bodies) {
		for (let index = 0; index < (mesh?.positions.length ?? 0); index += 3) {
			const { positions } = mesh!;
			for (let axis = 0; axis < 3; axis++) {
				const value = along(axes[axis], positions[index], positions[index + 1], positions[index + 2]);
				if (value < min[axis]) min[axis] = value;
				if (value > max[axis]) max[axis] = value;
			}
		}
	}
	return min[0] <= max[0] ? { min: min as unknown as Point3, max: max as unknown as Point3 } : undefined;
}

/** How far the bodies reach from the vertical line through a place. */
function reach(bodies: readonly DisplayBody[], axes: SetupGeometry['axes'], x: number, y: number): number {
	let farthest = 0;
	for (const { mesh } of bodies) {
		for (let index = 0; index < (mesh?.positions.length ?? 0); index += 3) {
			const place = [0, 1].map(axis => along(axes[axis], mesh!.positions[index], mesh!.positions[index + 1], mesh!.positions[index + 2]));
			farthest = Math.max(farthest, Math.hypot(place[0] - x, place[1] - y));
		}
	}
	return farthest;
}

export const boxSize = ({ min, max }: SetupBox): Point3 => [max[0] - min[0], max[1] - min[1], max[2] - min[2]];

function stockShape({ stock }: CamSetup, model: SetupBox, bodies: readonly DisplayBody[], axes: SetupGeometry['axes']): StockShape | undefined {
	const middle = (axis: 0 | 1) => (model.min[axis] + model.max[axis]) / 2;
	switch (stock.kind) {
		case 'box': return {
			kind: 'box',
			min: [model.min[0] - stock.side, model.min[1] - stock.side, model.min[2] - stock.bottom],
			max: [model.max[0] + stock.side, model.max[1] + stock.side, model.max[2] + stock.top],
		};
		case 'block': {
			const top = model.max[2] + stock.top;
			return {
				kind: 'box', min: [middle(0) - stock.x / 2, middle(1) - stock.y / 2, top - stock.z],
				max: [middle(0) + stock.x / 2, middle(1) + stock.y / 2, top],
			};
		}
		case 'cylinder': {
			const top = model.max[2] + stock.top, radius = stock.diameter / 2;
			return {
				kind: 'cylinder', radius, min: [middle(0) - radius, middle(1) - radius, top - stock.height], max: [middle(0) + radius, middle(1) + radius, top],
			};
		}
		case 'body': {
			const box = bodiesBox(bodies.filter(({ id }) => id === stock.body), axes);
			return box && { kind: 'body', body: stock.body, ...box };
		}
	}
}

/** The bodies that a setup makes: the chosen ones, or all solids, but not its stock and its fixtures. */
export function setupBodies(setup: Pick<CamSetup, 'bodies' | 'stock' | 'fixtures'>, build: Pick<PartBuild, 'bodies'>): number[] {
	const stock = setup.stock.kind === 'body' ? setup.stock.body : undefined;
	return build.bodies.filter(({ id, kind }) => kind === 'solid' && id !== stock && !setup.fixtures.includes(id) && (setup.bodies === 'all' || setup.bodies.includes(id))).map(({ id }) => id);
}

/** How far the part sticks out of the stock, in mm. */
function excess(stock: StockShape, model: SetupBox, bodies: readonly DisplayBody[], axes: SetupGeometry['axes']): number {
	const up = Math.max(stock.min[2] - model.min[2], model.max[2] - stock.max[2]);
	if (stock.kind === 'cylinder') return Math.max(up, reach(bodies, axes, (stock.min[0] + stock.max[0]) / 2, (stock.min[1] + stock.max[1]) / 2) - stock.radius);
	return Math.max(up, ...[0, 1].flatMap(axis => [stock.min[axis] - model.min[axis], model.max[axis] - stock.max[axis]]));
}

export function setupGeometry(setup: CamSetup, build: PartBuild): SetupGeometry {
	const problems: string[] = [];
	const { frame } = setup;
	let up: Point3 = [0, 0, 1];
	if (frame.up.kind === 'axis') up = axisVectors[frame.up.axis];
	else {
		const { body, face } = frame.up;
		const index = build.bodies.find(({ id }) => id === body)?.faceKeys.findIndex(key => key !== null && sameFace(key, face)) ?? -1;
		const found = index >= 0 ? planarFace(build, body, index) : undefined;
		if (found) up = found.axis.direction;
		else problems.push('The face that Z goes out of is gone. Choose the orientation again.');
		if (frame.flip) up = up.map(value => -value) as unknown as Point3;
	}
	const axes = setupAxes(up, frame.turn);
	const bodies = setupBodies(setup, build);
	const made = build.bodies.filter(({ id }) => bodies.includes(id));
	const model = bodiesBox(made, axes);
	if (!model) problems.push('There is no solid to make. Choose the bodies.');
	else if (setup.bodies !== 'all' && bodies.length < setup.bodies.length) problems.push('Some of the chosen bodies are gone.');
	const stockBody = setup.stock.kind === 'body' ? setup.stock.body : undefined;
	const fixtures = setup.fixtures.filter(fixture => fixture !== stockBody && build.bodies.some(({ id, kind }) => id === fixture && kind === 'solid'));
	if (fixtures.length < setup.fixtures.length) problems.push('Some of the fixtures are gone. Choose them again.');
	const stock = model && stockShape(setup, model, build.bodies, axes);
	if (model && !stock) problems.push('The body of the stock is gone. Choose the stock again.');
	if (model && stock) {
		const out = excess(stock, model, made, axes);
		if (out > 0.005) problems.push(`The part sticks out of the stock by ${millimeters.format(out)} mm.`);
	}
	let origin: Point3 = [0, 0, 0];
	if (frame.origin.kind === 'point') {
		const found = resolveSnap(build, { kind: 'point', reference: frame.origin.point });
		if (found) origin = found.origin;
		else problems.push('The point of the origin is gone. Choose it again.');
	} else {
		const { of, at } = frame.origin;
		const box = of === 'stock' ? stock ?? model : model;
		if (box) {
			const place = at.map((side, axis) => box.min[axis] + (box.max[axis] - box.min[axis]) * (side + 1) / 2);
			origin = new Vector3(...place as [number, number, number]).applyMatrix4(setupMatrix(axes)).toArray();
		}
	}
	return { axes, origin, bodies, fixtures, ...(model ? { model } : {}), ...(stock ? { stock } : {}), problems };
}

/** A size such as "102 × 82 × 21 mm". */
export const sizeText = (size: readonly number[]) => `${size.map(value => millimeters.format(value)).join(' × ')} mm`;

export function stockText(stock: StockShape): string {
	const size = boxSize(stock);
	return stock.kind === 'cylinder' ? `Ø${millimeters.format(stock.radius * 2)} × ${millimeters.format(size[2])} mm` : sizeText(size);
}

export const axisLabels: Record<AxisDirection, string> = {
	'+z': 'Z up', '-z': 'Z down', '+y': '+Y up', '-y': '−Y up', '+x': '+X up', '-x': '−X up',
};

export const sideNames = { x: { [-1]: 'left', 0: 'center', 1: 'right' }, y: { [-1]: 'front', 0: 'middle', 1: 'back' } } as const;

/** Where a program has its zero, in words. */
export const originText = (origin: CamFrame['origin']): string => origin.kind === 'point' ? 'The chosen point of the part'
	: `${origin.of === 'stock' ? 'Stock' : 'Part'} box: ${sideNames.x[origin.at[0]]}, ${sideNames.y[origin.at[1]]}, ${origin.at[2] > 0 ? 'top' : origin.at[2] < 0 ? 'bottom' : 'middle'}`;
