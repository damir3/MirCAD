/** The end of a tool. Lengths are in mm, angles in degrees. Above its end every tool is a cylinder. */
export type ToolShape =
	| { kind: 'flat'; diameter: number }
	| { kind: 'ball'; diameter: number }
	| { kind: 'bull'; diameter: number; corner: number }
	/** V-bits, chamfer mills and drills: `angle` is that of the whole point, and `tip` the diameter of its flat end. */
	| { kind: 'cone'; diameter: number; angle: number; tip: number };

type Place = { x: number; y: number; z: number };

/**
 * A move of the tip of the tool, from where the last one ended, in the coordinates of the program.
 * An arc turns around a vertical axis and may change its height evenly, as a helix. One that ends
 * where it starts is a full turn.
 */
export type ToolMove = Place & { operation: number } & (
	| { kind: 'rapid' }
	| { kind: 'line'; feed: number }
	| { kind: 'arc'; feed: number; center: readonly [number, number]; clockwise: boolean }
);

/** What the viewer, the simulation and the posts share. */
export interface Toolpath {
	/** The tool of each operation: `operation` of a move is an index here. */
	tools: readonly ToolShape[];
	moves: readonly ToolMove[];
}

/** A hole that a control can make as one block. The moves from `first` on stand for it. */
export interface DrillCycleMoves {
	kind: 'drill' | 'peck' | 'chip' | 'tap';
	x: number;
	y: number;
	/** The bottom, and where the feed down starts. */
	z: number;
	from: number;
	peck: number;
	feed: number;
	first: number;
	count: number;
}

const toolKinds: readonly ToolShape['kind'][] = ['flat', 'ball', 'bull', 'cone'];

/** A tool as `cam/src/toolpath.rs` reads it. */
export const packTool = (tool: ToolShape): [number, number, number, number] => [
	toolKinds.indexOf(tool.kind), tool.diameter,
	tool.kind === 'bull' ? tool.corner : tool.kind === 'cone' ? tool.angle : 0,
	tool.kind === 'cone' ? tool.tip : 0,
];

/** A toolpath as `cam/src/toolpath.rs` reads it. */
export function packToolpath({ tools, moves }: Toolpath): { tools: Float64Array; moves: Float64Array } {
	return {
		tools: Float64Array.from(tools.flatMap(packTool)),
		moves: Float64Array.from(moves.flatMap(move => {
			const { x, y, z, operation } = move;
			if (move.kind === 'rapid') return [0, x, y, z, 0, 0, 0, operation];
			if (move.kind === 'line') return [1, x, y, z, 0, 0, move.feed, operation];
			return [move.clockwise ? 2 : 3, x, y, z, ...move.center, move.feed, operation];
		})),
	};
}

/** Moves as the milling module gives them. */
export function unpackMoves(packed: Float64Array, operation = 0): ToolMove[] {
	return Array.from({ length: packed.length / 8 }, (_, index): ToolMove => {
		const [kind, x, y, z, centerX, centerY, feed] = packed.subarray(index * 8, index * 8 + 8);
		if (kind === 0) return { kind: 'rapid', x, y, z, operation };
		if (kind === 1) return { kind: 'line', x, y, z, feed, operation };
		return { kind: 'arc', x, y, z, feed, center: [centerX, centerY], clockwise: kind === 2, operation };
	});
}

const cycleKinds: readonly DrillCycleMoves['kind'][] = ['drill', 'peck', 'chip', 'tap'];

export function unpackCycles(packed: Float64Array): DrillCycleMoves[] {
	return Array.from({ length: packed.length / 9 }, (_, index) => {
		const [kind, x, y, z, from, peck, feed, first, count] = packed.subarray(index * 9, index * 9 + 9);
		return { kind: cycleKinds[kind], x, y, z, from, peck, feed, first, count };
	});
}
