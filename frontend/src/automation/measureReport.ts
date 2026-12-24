import { Matrix4, Vector3 } from 'three';
import type { MeasureItem, MeasurePlacement, MeasureReport, PlacedMeasurePick } from '../measureProtocol';
import type { DisplayBody } from '../modelProtocol';
import { bodyBounds, boundsReport, faceShapes, hasMesh, resolveIndex, triple } from './geometryQuery';
import { AgentError, type GeometryRef, type MeasureTargetRef, type Triple } from './protocol';

export interface MeasureSource {
	bodies: readonly DisplayBody[];
	records(ids: readonly number[]): Promise<(Uint8Array | undefined)[]>;
	matrix?: Matrix4;
	density(body: number): number | undefined;
}

type Measure = (records: Uint8Array[], placements: MeasurePlacement[], picks: PlacedMeasurePick[]) => Promise<MeasureReport>;

const round = (value: number) => Math.round(value * 1e4) / 1e4 || 0;
const point = (value: readonly number[]): Triple => triple(new Vector3(value[0], value[1], value[2]));

function itemReport(item: MeasureItem): Record<string, unknown> {
	const { position, length, area, outerPerimeter, innerPerimeters, radius, radial, arcAngle, volume, centerOfMass } = item;
	return {
		...(position ? { position: point(position) } : {}),
		...(volume === null ? {} : { volume: round(volume) }),
		...(area === null ? {} : { area: round(area) }),
		...(length === null ? {} : { length: round(length) }),
		...(radius === null ? {} : { radius: round(radius), diameter: round(2 * radius) }),
		...(radius !== null && radial ? { center: point(radial[0]) } : {}),
		...(arcAngle ? { arcAngle: round(arcAngle.value) } : {}),
		...(outerPerimeter ? { perimeter: round(outerPerimeter.length) } : {}),
		...(innerPerimeters.length ? { innerPerimeters: innerPerimeters.map(inner => round(inner.length)) } : {}),
		...(centerOfMass ? { centerOfMass: point(centerOfMass) } : {}),
	};
}

/** What the kernel leaves out of a round face: its center, half way along the axis, and the radii of a torus. */
function roundFace(body: DisplayBody, face: number, matrix = new Matrix4()): Record<string, unknown> {
	if (!hasMesh(body)) return {};
	const { type, axis, center, radius, bendRadius } = faceShapes(body)[face];
	if (!axis) return {};
	const { origin, direction } = axis;
	const middle = type === 'torus' ? origin.clone() : origin.clone().addScaledVector(direction, center.clone().sub(origin).dot(direction));
	return { center: triple(middle.applyMatrix4(matrix)), ...(type === 'torus' ? { radius: round(radius!), bendRadius: round(bendRadius!) } : {}) };
}

/** Measures one or two bodies, faces, edges, edge ends or points: each on its own, and between them. */
export async function measureTargets(targets: readonly MeasureTargetRef[], source: (ref: GeometryRef) => Promise<MeasureSource>, measure: Measure): Promise<Record<string, unknown>> {
	const records: Uint8Array[] = [];
	const placements: MeasurePlacement[] = [];
	const picks: PlacedMeasurePick[] = [];
	const extras: Record<string, unknown>[] = [];
	const densities: (number | undefined)[] = [];
	for (const target of targets) {
		if ('point' in target) {
			picks.push({ kind: 'point', point: target.point });
			extras.push({});
			densities.push(undefined);
			continue;
		}
		const { bodies, records: read, matrix, density } = await source(target);
		const body = bodies.find(({ id }) => id === target.body);
		if (!body) throw new AgentError('not_found', `There is no body ${target.body}. Bodies: ${bodies.map(({ id }) => id).join(', ') || 'none'}.`);
		const whole = target.face === undefined && target.edge === undefined;
		const index = whole ? -1 : resolveIndex(body, target);
		const [record] = await read([body.id]);
		if (!record) throw new AgentError('unavailable', `Body ${body.id} cannot be measured.`);
		const placement = placements.push({ body: records.push(record) - 1, pose: (matrix ?? new Matrix4()).elements.slice() }) - 1;
		picks.push(whole ? { kind: 'body', body: placement }
			: target.face !== undefined ? { kind: 'face', body: placement, face: index }
				: 'end' in target ? { kind: 'vertex', body: placement, edge: index, end: target.end === 'end' }
					: { kind: 'edge', body: placement, edge: index });
		extras.push(whole ? { bounds: boundsReport(bodyBounds(body, matrix)) } : target.face !== undefined ? roundFace(body, index, matrix) : {});
		densities.push(whole ? density(body.id) : undefined);
	}
	const { items, minimum, centerDistance, centerKind, angle } = await measure(records, placements, picks);
	const between = {
		...(minimum ? { minimumDistance: { value: round(minimum.value), from: point(minimum.from), to: point(minimum.to) } } : {}),
		...(centerDistance ? { centerDistance: { value: round(centerDistance.value), between: centerKind } } : {}),
		...(angle ? { angle: round(angle.value) } : {}),
	};
	return {
		items: items.map((item, index) => {
			const density = densities[index];
			return {
				...itemReport(item), ...extras[index],
				// mm³ and g/cm³.
				...(density && item.volume !== null ? { mass: round(item.volume * density / 1000) } : {}),
			};
		}),
		...(items.length === 2 ? { between: Object.keys(between).length ? between : 'No distance between these two: that takes faces, edges or points. For bodies, measure their faces, or use check to see whether they collide.' } : {}),
	};
}
