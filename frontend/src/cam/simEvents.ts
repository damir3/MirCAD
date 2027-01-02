import type { Point3 } from '../modelProtocol';

const kinds = ['rapid', 'holder', 'shank', 'fixture', 'gouge', 'flutes'] as const;
/** `left` is what the whole program does not take away. */
export type EventKind = typeof kinds[number] | 'left';

/** Something wrong on a length of a program, by places among its moves. */
export interface SimulationEvent {
	kind: EventKind;
	/** The place of the operation in the program. */
	operation: number;
	from: number;
	to: number;
	/** Where it is worst. */
	at: number;
	place: Point3;
	/** In mm³ for rapid moves, else in mm. */
	amount: number;
	/** The part of the surface that has material on it, from 0 to 1. */
	share?: number;
}

/** What breaks a tool, a clamp or the part. The others are worth a look. */
export const isCollision = ({ kind }: Pick<SimulationEvent, 'kind'>): boolean => kind !== 'left' && kind !== 'flutes';

/** What is found with a smaller tolerance is the facets of the part, not the cut. */
export const leastTolerance = 0.02;

/** Less of the surface than this, in mm², is where rays pass beside an edge. */
const smallArea = 1;

/** Events as the milling module gives them. `left` is what it measured at the end of `count` moves. */
export function unpackEvents(packed: Float64Array, left: Float64Array, count: number, operations: number): SimulationEvent[] {
	const events = Array.from({ length: packed.length / 9 }, (_, index): SimulationEvent => {
		const [kind, operation, from, to, at, x, y, z, amount] = packed.subarray(index * 9, index * 9 + 9);
		// At the very start of a move nothing is cut yet, and the place would be that of the move before.
		return { kind: kinds[kind], operation, from, to, at: at > from ? at : Math.min(to, Math.floor(from) + 1), place: [x, y, z], amount };
	}).sort((a, b) => a.from - b.from);
	const [area, whole, thickness, x, y, z] = left;
	if (area > Math.max(smallArea, whole * 0.001)) events.push({ kind: 'left', operation: operations - 1, from: count, to: count, at: count, place: [x, y, z], amount: thickness, share: area / whole });
	return events;
}

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 2, useGrouping: false });
const short = new Intl.NumberFormat('en', { maximumSignificantDigits: 2, useGrouping: false });

export function eventText({ kind, amount, share = 0 }: SimulationEvent): string {
	const mm = `${number.format(amount)} mm`;
	switch (kind) {
		case 'rapid': return `Rapid move through the material, ${short.format(amount)} mm³`;
		case 'holder': return `The holder hits the stock, ${mm} deep`;
		case 'shank': return `The shank hits the stock, ${mm} deep`;
		case 'fixture': return 'The tool hits a fixture';
		case 'gouge': return `Cuts ${mm} into the part`;
		case 'flutes': return `Cuts ${mm} deeper than the flutes reach`;
		case 'left': return `Material is left on ${share < 0.01 ? 'less than 1' : Math.round(share * 100)}% of the part, up to ${mm} thick`;
	}
}
