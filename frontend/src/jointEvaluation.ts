import { clampDof, type Assembly, type Dof, type Joint, type JointExpressionKey, type JointOrigin } from './assembly';
import { settleAssembly, solveAssembly, type AssemblySolution, type FrameResolution, type SolveOptions } from './assemblySolver';
import { resolveSnap } from './jointSnaps';
import { numericValue } from './parameters';
import type { PartBuild } from './partBuildService';

const offsetKeys = ['ox', 'oy', 'oz'] as const;

/**
 * A joint with the values its expressions give with the document's parameters, kept within its
 * limits. Expressions that do not evaluate keep the saved values.
 */
export function evaluatedJoint(joint: Joint, parameters: ReadonlyMap<string, number>): Joint {
	const { expressions } = joint;
	if (!expressions) return joint;
	const next: Joint = { ...joint, values: { ...joint.values }, offset: [...joint.offset] };
	for (const [key, text] of Object.entries(expressions) as [JointExpressionKey, string][]) {
		let value: number;
		try {
			value = numericValue(text, parameters);
		} catch {
			continue;
		}
		const offset = offsetKeys.indexOf(key as typeof offsetKeys[number]);
		if (offset >= 0) next.offset[offset] = value;
		else if (key === 'angle') next.angle = value;
		else next.values[key as Dof] = clampDof(joint, key as Dof, value);
	}
	return next;
}

/** A joint origin's frame in a build of its part: the saved one while there is no build, or when the picked geometry is gone. */
export function originFrame({ snap, frame }: JointOrigin, build: PartBuild | undefined): FrameResolution {
	if (!build || snap.kind === 'fixed') return { frame };
	const resolved = resolveSnap(build, snap);
	return resolved ? { frame: resolved } : { frame, lost: !build.failure };
}

/** The values joints were saved with, where their loops closed last. Expressions may give others since. */
export const savedValues = (joints: readonly Joint[]): NonNullable<SolveOptions['guess']> => new Map(joints.map(({ id, values }) => [id, { ...values }]));

export type SettledAssembly = Pick<AssemblySolution, 'poses' | 'values'>;

/**
 * Where the joints place the components in the newest builds of the parts, and the values they then
 * have. The saved ones are of the last time the assembly showed.
 */
export async function settledAssembly(
	assembly: Readonly<Assembly>, parameters: ReadonlyMap<string, number>, build: (part: number) => Promise<PartBuild | undefined>,
): Promise<SettledAssembly> {
	const { occurrences, joints } = assembly;
	if (!joints.length) return { poses: new Map(occurrences.map(({ id, pose }) => [id, pose])), values: new Map() };
	const parts = new Map(occurrences.map(({ id, part }) => [id, part]));
	const builds = new Map<number, PartBuild | undefined>();
	for (const part of new Set(parts.values())) builds.set(part, await build(part));
	return solveAssembly({ ...assembly, joints: joints.map(joint => evaluatedJoint(joint, parameters)) }, {
		frame: origin => originFrame(origin, builds.get(parts.get(origin.occurrence) ?? NaN)), guess: savedValues(joints),
	});
}

/** Changes an assembly in place, and saves the components where its joints then put them. */
export function changeAssembly(assembly: Assembly, change: (assembly: Assembly) => void, { parameters, frame, guess }: {
	parameters: ReadonlyMap<string, number>;
	frame(origin: JointOrigin, assembly: Assembly): FrameResolution;
	guess?: SolveOptions['guess'];
}): AssemblySolution {
	const before = new Map(assembly.joints.map(joint => [joint.id, JSON.stringify(joint.values)]));
	const saved = savedValues(assembly.joints);
	change(assembly);
	assembly.joints = assembly.joints.map(joint => evaluatedJoint(joint, parameters));
	// Loops close around the joints this changed, from where they show.
	const pinned = assembly.joints.filter(joint => before.get(joint.id) !== JSON.stringify(joint.values)).map(joint => joint.id);
	const solution = solveAssembly(assembly, { frame: origin => frame(origin, assembly), pinned, guess: guess ?? saved });
	settleAssembly(assembly, solution);
	for (const joint of assembly.joints) {
		for (const origin of [joint.child, joint.parent]) {
			const resolved = frame(origin, assembly);
			if (!resolved.lost) origin.frame = resolved.frame;
		}
	}
	return solution;
}
