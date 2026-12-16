import { Box3, Vector3 } from 'three';
import type { Vec3 } from './assembly';

export interface ExplodeInput {
	/** The components to move. */
	ids: readonly number[];
	/** Each component's bounds where it is assembled. */
	bounds: ReadonlyMap<number, Box3>;
	/** How many joints and rigid groups lie between a component and its root: deeper ones move first. */
	depth: ReadonlyMap<number, number>;
	/** The bounds of the whole assembly. */
	whole: Box3;
	/** The bounds of the components that stay, if any: the others move away from their centre, not the whole's. */
	base?: Box3;
}

/** How far a component moves for each mm it stands from the centre. */
const spread = 0.6;
/** How much of its own size it moves besides, so it comes out of what it sits in. */
const clearance = 0.5;
/** And of the whole assembly's size, so touching components show a gap. */
const gap = 0.02;

/**
 * Moves for Auto Explode: each component away from the centre of what stays (or of the whole
 * assembly), by part of how far it is from there plus half its own size, so components side by side
 * part and nested ones come out. A component at the centre moves up. One step per depth, the deepest first.
 */
export function autoExplode({ ids, bounds, depth, whole, base }: ExplodeInput): { occurrence: number; translation: Vec3 }[][] {
	if (whole.isEmpty()) return [];
	const centre = (base && !base.isEmpty() ? base : whole).getCenter(new Vector3());
	const size = whole.getSize(new Vector3()).length();
	const levels = new Map<number, { occurrence: number; translation: Vec3 }[]>();
	for (const id of ids) {
		const box = bounds.get(id);
		if (!box || box.isEmpty()) continue;
		const offset = box.getCenter(new Vector3()).sub(centre);
		const own = box.getSize(new Vector3()).length();
		const along = offset.length();
		const direction = along > size * 1e-3 ? offset.clone().divideScalar(along) : new Vector3(0, 0, 1);
		const distance = along * spread + own * clearance + size * gap;
		const level = depth.get(id) ?? 0;
		if (!levels.has(level)) levels.set(level, []);
		levels.get(level)!.push({ occurrence: id, translation: direction.multiplyScalar(distance).toArray() as Vec3 });
	}
	return [...levels].sort(([a], [b]) => b - a).map(([, moves]) => moves);
}
