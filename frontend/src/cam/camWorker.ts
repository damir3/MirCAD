import { plan_operation } from '../../../web/pkg/mircad_cam.js';
import { loadCam } from './camLoader';
import type { PathAnswer, PathQuestion } from './camPaths';
import { packedPath } from './packedPath';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const ready = loadCam();

scope.onmessage = async ({ data: { id, jobs, part } }: MessageEvent<PathQuestion>) => {
	let answer: PathAnswer;
	try {
		await ready;
		answer = { id, paths: jobs.map(job => packedPath(plan_operation(JSON.stringify(job), part))) };
	} catch (error) {
		answer = { id, problem: error instanceof Error ? error.message : String(error) };
	}
	scope.postMessage(answer, 'paths' in answer ? answer.paths.flatMap(({ moves, cycles, tabs }) => [moves.buffer, cycles.buffer, tabs.buffer]) : []);
};
