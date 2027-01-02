import type { Point3 } from '../modelProtocol';
import type { ToolMove } from './toolpath';

/** How long a move is, with the place it starts from. */
export function moveLength(from: Point3, move: ToolMove): number {
	const rise = move.z - from[2];
	if (move.kind !== 'arc') return Math.hypot(move.x - from[0], move.y - from[1], rise);
	const [cx, cy] = move.center;
	return Math.hypot(arcSweep(from, move) * Math.hypot(from[0] - cx, from[1] - cy), rise);
}

/** The angle an arc turns by, positive counterclockwise. One that ends where it starts is a full circle. */
export function arcSweep(from: Point3, { x, y, center: [cx, cy], clockwise }: Extract<ToolMove, { kind: 'arc' }>): number {
	const sweep = Math.atan2(y - cy, x - cx) - Math.atan2(from[1] - cy, from[0] - cx);
	const turn = 2 * Math.PI;
	const positive = ((sweep % turn) + turn) % turn;
	if (Math.hypot(x - from[0], y - from[1]) < 1e-6) return clockwise ? -turn : turn;
	return clockwise ? positive - turn : positive;
}

/** Where the tool is on a move, from 0 at its start to 1 at its end. */
export function placeOnMove(from: Point3, move: ToolMove, share: number): Point3 {
	if (share >= 1) return [move.x, move.y, move.z];
	const z = from[2] + (move.z - from[2]) * share;
	if (move.kind !== 'arc') return [from[0] + (move.x - from[0]) * share, from[1] + (move.y - from[1]) * share, z];
	const [cx, cy] = move.center, angle = Math.atan2(from[1] - cy, from[0] - cx) + arcSweep(from, move) * share;
	const radius = Math.hypot(from[0] - cx, from[1] - cy);
	return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle), z];
}
