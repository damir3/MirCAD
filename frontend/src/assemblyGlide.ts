import { isRotation, type Assembly, type DofRef, type Joint, type Pose } from './assembly';
import { solveAssembly, type AssemblySolution, type FrameResolver } from './assemblySolver';

type Values = ReadonlyMap<number, Joint['values']>;

/**
 * Where components stand on the way from joint values shown before to the solution they go to, at
 * `part` of it. The joints move, not each component by itself, so what they hold stays together,
 * and loops close on the way. The joints of `heads` turn all the way back, the others the short
 * way. Undefined where a loop does not close that is closed at the end.
 */
export function glidePoses(
	assembly: Assembly, from: Values, to: Pick<AssemblySolution, 'values' | 'open'>, part: number, heads: readonly DofRef[], frame?: FrameResolver,
): Map<number, Pose> | undefined {
	const whole = new Set(heads.map(({ joint, dof }) => `${joint}:${dof}`));
	const between = new Map<number, Joint['values']>();
	for (const [id, values] of to.values) {
		const start = from.get(id), now = { ...values };
		for (const dof of Object.keys(values) as (keyof typeof values)[]) {
			const end = values[dof] ?? 0;
			let by = end - (start?.[dof] ?? end);
			if (isRotation(dof) && !whole.has(`${id}:${dof}`)) by -= Math.round(by / 360) * 360;
			now[dof] = end - by * (1 - part);
		}
		between.set(id, now);
	}
	const joints = assembly.joints.map(joint => ({ ...joint, values: between.get(joint.id) ?? joint.values }));
	const solution = solveAssembly({ ...assembly, joints }, { frame, guess: between });
	return [...solution.open].some(id => !to.open.has(id)) ? undefined : solution.poses;
}
