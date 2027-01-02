import { Simulation } from '../../../web/pkg/mircad_cam.js';
import { loadCam } from './camLoader';
import { SimulationPlayer, startSimulation } from './simPlayer';
import type { SimulationQuestion } from './simulation';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const ready = loadCam();

// Timers are held back after a few, and messages are not.
const channel = new MessageChannel();
let go: (() => void) | undefined;
channel.port1.onmessage = () => go?.();
const pause = () => new Promise<void>(resolve => {
	go = resolve;
	channel.port2.postMessage(undefined);
});

const player = new SimulationPlayer(job => startSimulation(Simulation, job), (answer, transfer) => scope.postMessage(answer, transfer), pause);

scope.onmessage = async ({ data }: MessageEvent<SimulationQuestion>) => {
	try {
		await ready;
	} catch (error) {
		scope.postMessage({ kind: 'failed', run: data.run, problem: error instanceof Error ? error.message : String(error) });
		return;
	}
	player.ask(data);
};
