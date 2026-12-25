import { drivable, isRotation, jointDofs, type Dof, type Joint, type MotionLink } from './assembly';
import type { GearShape } from './primitives';
import type { Project } from './project';

/** The one gear a part is made of, if it has exactly one. */
export function partGear(project: Pick<Project, 'features'>): GearShape | undefined {
	const gears = project.features.flatMap(feature =>
		feature.kind === 'primitive' && !feature.suppressed && feature.shape.type === 'gear' && feature.shape.gearType !== 'belt' ? [feature.shape] : []);
	return gears.length === 1 ? gears[0] : undefined;
}

/**
 * The ratio for gears in mesh: a gear driving another turns it the other way by the tooth ratio
 * (an internal gear the same way, and so do two pulleys of one belt); a pinion moves a rack by its pitch circle, π·m·z a turn.
 */
export function gearRatio(driver: { gear: GearShape; dof: Dof }, driven: { gear: GearShape; dof: Dof }): number | undefined {
	const a = driver.gear, b = driven.gear;
	if (a.teeth <= 0 || b.teeth <= 0) return;
	const turns = isRotation(driver.dof), follows = isRotation(driven.dof);
	if (a.gearType === 'pulley' || b.gearType === 'pulley') return turns && follows && a.gearType === b.gearType && a.belt === b.belt ? a.teeth / b.teeth : undefined;
	if (a.module !== b.module) return;
	if (turns && follows) {
		if (a.gearType === 'rack' || b.gearType === 'rack') return;
		const sign = a.gearType === 'internal' || b.gearType === 'internal' ? 1 : -1;
		return sign * a.teeth / b.teeth;
	}
	// mm of rack travel per degree of the pinion, and back.
	if (turns && b.gearType === 'rack' && a.gearType !== 'rack') return Math.PI * a.module * a.teeth / 360;
	if (follows && a.gearType === 'rack' && b.gearType !== 'rack') return 360 / (Math.PI * b.module * b.teeth);
}

export type AnimateMode = 'pingPong' | 'loop';

/** The range an animation sweeps: the limits, or a turn or 20 mm from the value it starts at. */
export function animationRange(joint: Pick<Joint, 'limits'>, dof: Dof, start: number): { from: number; to: number } {
	const limit = joint.limits?.[dof];
	if (limit?.min !== undefined && limit.max !== undefined && limit.max > limit.min) return { from: limit.min, to: limit.max };
	const span = isRotation(dof) ? 360 : 20;
	if (limit?.min !== undefined) return { from: limit.min, to: limit.min + span };
	if (limit?.max !== undefined) return { from: limit.max - span, to: limit.max };
	return { from: start, to: start + span };
}

/** Where an animation is after `seconds`: units per second along the range, bouncing or wrapping at its ends. */
export function animationValue(range: { from: number; to: number }, mode: AnimateMode, speed: number, seconds: number): number {
	const length = range.to - range.from;
	if (length <= 0) return range.from;
	const travelled = Math.max(0, speed * seconds);
	if (mode === 'loop') return range.from + (travelled % length);
	const phase = travelled % (2 * length);
	return range.from + (phase <= length ? phase : 2 * length - phase);
}

/** Units per second at 1×: 90° a second, or the range in two seconds. */
export function animationSpeed(dof: Dof, range: { from: number; to: number }): number {
	return isRotation(dof) ? 90 : Math.max(1, (range.to - range.from) / 2);
}

/**
 * A joint's degrees of freedom that can be moved: those motion links do not drive, and those that
 * move what drives them back through the links.
 */
export function freeDofs(joint: Pick<Joint, 'id' | 'type' | 'axis' | 'suppressed' | 'passive'>, links: readonly MotionLink[]): Dof[] {
	if (joint.suppressed || joint.passive) return [];
	return jointDofs(joint.type, joint.axis).filter(dof => drivable(links, { joint: joint.id, dof }));
}
