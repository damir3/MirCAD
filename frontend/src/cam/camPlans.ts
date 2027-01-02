import { contentKey } from '../contentKey';
import type { PartBuild } from '../partBuildService';
import type { CamSetup } from './camData';
import { earlierWork, operationJob, type PlannedJob } from './camJob';
import { isShape, toolsOf, type CamOperation } from './camOperation';
import type { CamPaths, PathState } from './camPaths';
import type { CamTool } from './camTool';
import { PartContours } from './partContours';
import { setupGeometry, type SetupGeometry } from './setupGeometry';

/** A setup on a built part. */
export interface PlannedSetup {
	geometry: SetupGeometry;
	part: PartContours;
	operations: Map<string, PlannedJob>;
}

export interface PlannedOperation {
	planned: PlannedJob;
	/** Absent when something is wrong with the operation. */
	path?: PathState;
}

/** How many setups of a part are kept: more than are usually changed back and forth. */
const keptSetups = 12, keptOperations = 300;

/** Setups and operations worked out on built parts, each once for as long as nothing changes. */
export class CamPlans {
	private readonly builds = new WeakMap<PartBuild, Map<string, PlannedSetup>>();

	constructor(private readonly paths: Pick<CamPaths, 'get'>) {}

	setup(setup: CamSetup, build: PartBuild): PlannedSetup {
		let setups = this.builds.get(build);
		if (!setups) this.builds.set(build, setups = new Map());
		const { frame, stock, bodies, fixtures } = setup;
		const key = contentKey({ frame, stock, bodies, fixtures });
		let known = setups.get(key);
		if (!known) {
			const geometry = setupGeometry(setup, build);
			known = { geometry, part: new PartContours(build, geometry), operations: new Map() };
			if (setups.size >= keptSetups) setups.delete(setups.keys().next().value!);
		}
		setups.delete(key);
		setups.set(key, known);
		return known;
	}

	/** What follows a part in three dimensions waits for its toolpath to be asked for, if `ask` is false. */
	operation(setup: CamSetup, operation: CamOperation, tools: readonly CamTool[], build: PartBuild, ask = true): PlannedOperation {
		const { geometry, part, operations } = this.setup(setup, build);
		const earlier = earlierWork(operation, setup.operations);
		const key = contentKey([{ ...operation, id: 0, name: '', suppressed: false }, toolsOf(operation).map(tool => tools.find(({ id }) => id === tool) ?? null), earlier]);
		let planned = operations.get(key);
		if (!planned) {
			planned = operationJob(operation, tools, geometry, part, earlier);
			if (operations.size >= keptOperations) operations.delete(operations.keys().next().value!);
			operations.set(key, planned);
		}
		return planned.problems.length ? { planned } : { planned, path: this.paths.get(planned, ask || !isShape(operation)) };
	}
}
