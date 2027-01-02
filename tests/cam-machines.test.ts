import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { controlKinds, loadMachines, machineProblem, machineSpeeds, machinesStorageKey, readMachine, sameMachine, starterMachines, storeMachines, toolChangesOf, type CamMachine } from '../frontend/src/cam/camMachine';
import { usualMachine } from '../frontend/src/cam/camTime';
import { machineChoices } from '../frontend/src/cam/machineDialog';
import { ProgramCheck, type CheckState } from '../frontend/src/cam/programCheck';
import { fromZero, setupGeometry } from '../frontend/src/cam/setupGeometry';
import { setupSheetPage, type SetupSheet } from '../frontend/src/cam/setupSheet';
import { SimulationPlayer, startSimulation } from '../frontend/src/cam/simPlayer';
import type { SimulationQuestion } from '../frontend/src/cam/simulation';
import init, { Simulation } from '../web/pkg/mircad_cam.js';
import { contour, face, plate, tool } from './camBench';

before(async () => {
	await init({ module_or_path: readFileSync('web/pkg/mircad_cam_bg.wasm') });
});

test('there is a sound machine for every control, and broken ones are refused', () => {
	const machines = starterMachines();
	assert.deepEqual(machines.map(({ control }) => control).sort(), [...controlKinds].sort());
	for (const machine of machines) {
		assert.equal(machineProblem(machine), undefined, machine.name);
		assert.ok(toolChangesOf(machine.control).includes(machine.toolChange));
		assert.deepEqual(readMachine(JSON.parse(JSON.stringify(machine))), machine);
	}
	assert.ok(!toolChangesOf('grbl').includes('code'), 'GRBL stops at M6');
	const [machine] = machines;
	for (const broken of [
		{ name: ' ' }, { control: 'other' }, { control: 'grbl', toolChange: 'code' }, { maxFeed: 0 }, { minSpeed: -1 }, { minSpeed: 9000, maxSpeed: 8000 },
		{ travel: { x: 300, y: 0, z: 80 } }, { travel: undefined }, { coolant: 'oil' }, { rapid: NaN }, { acceleration: '300' },
	]) assert.throws(() => readMachine({ ...machine, ...broken }), undefined, JSON.stringify(broken));
});

test('the machines stay in the browser, and one that only a document has is offered first', () => {
	const kept = new Map<string, string>();
	const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
	assert.deepEqual(loadMachines(storage), starterMachines());
	const own: CamMachine = { ...starterMachines()[0], name: 'Own', travel: { x: 900, y: 600, z: 100 } };
	assert.ok(storeMachines([own], storage));
	assert.deepEqual(loadMachines(storage), [own]);
	assert.ok(storeMachines([], storage));
	assert.deepEqual(loadMachines(storage), [], 'An emptied list stays empty');
	kept.set(machinesStorageKey, '{"format":"later"}');
	assert.deepEqual(loadMachines(storage), starterMachines());
	assert.equal(kept.get(`${machinesStorageKey}-unreadable`), '{"format":"later"}');
	assert.equal(storeMachines([own], { setItem: () => { throw new Error('full'); } }), false);

	const library = starterMachines();
	assert.ok(sameMachine(own, structuredClone(own)) && !sameMachine(own, { ...own, spinUp: 9 }));
	assert.deepEqual(machineChoices(own, library).map(({ name }) => name), ['Own', ...library.map(({ name }) => name)]);
	assert.equal(machineChoices(structuredClone(library[2]), library).length, library.length);
	assert.equal(machineChoices(undefined, library).length, library.length);
});

/** A check whose worker is the same page. */
function checker() {
	let settle = () => {}, state: CheckState = { state: 'waiting' }, started = 0;
	const check = new ProgramCheck(() => {
		started++;
		const worker = {
			onmessage: null as ((event: MessageEvent) => void) | null, onerror: null, terminate: () => {},
			postMessage: (question: SimulationQuestion) => queueMicrotask(() => player.ask(question)),
		};
		const player = new SimulationPlayer(job => startSimulation(Simulation, job), answer => worker.onmessage?.({ data: answer } as MessageEvent), () => new Promise(resolve => setImmediate(resolve)));
		return worker as unknown as Worker;
	}, () => {
		state = check.state;
		if (state.state === 'ready' || state.state === 'failed') settle();
	});
	return { check, get started() { return started; }, result: () => new Promise<CheckState>(resolve => { settle = () => resolve(state); }) };
}

test('a program is checked for collisions without showing it', async () => {
	const shop = await plate(), geometry = setupGeometry(shop.setup, shop.build), operation = contour();
	const step = (change: object = {}) => [{ id: 1, name: 'Outline', tool: { ...tool(1), ...change }, path: shop.path(operation) }];
	const bench = checker();
	let result = bench.result();
	bench.check.start('a', geometry, shop.build, step(), 0.1, usualMachine);
	assert.equal(bench.check.state.state, 'checking');
	let state = await result;
	assert.ok(state.state === 'ready');
	assert.deepEqual(state.collisions, []);
	assert.match(state.notes.join(), /^Material is left on \d+% of the part/);
	bench.check.start('a', geometry, shop.build, step(), 0.1, usualMachine);
	assert.equal(bench.check.state, state, 'The same program is not checked again');

	result = bench.result();
	bench.check.start('b', geometry, shop.build, step({ cutLength: 8, stickout: 8 }), 0.1, usualMachine);
	state = await result;
	assert.ok(state.state === 'ready');
	assert.match(state.collisions.join(), /^Outline: The holder hits the stock, 3 mm deep\.$/);
	assert.equal(bench.started, 2);
	bench.check.stop();
	assert.equal(bench.check.state.state, 'waiting');
	assert.equal(bench.check.program, undefined);
	bench.check.start('c', { ...geometry, stock: undefined, problems: ['Choose the stock again.'] }, shop.build, step(), 0.1, usualMachine);
	assert.deepEqual(bench.check.state, { state: 'failed', problem: 'Choose the stock again.' });
});

test('a faster machine needs less time', async () => {
	const shop = await plate(), geometry = setupGeometry(shop.setup, shop.build), bench = checker();
	const time = (machine: CamMachine) => {
		bench.check.start(machine.name, geometry, shop.build, [{ id: 1, name: 'Face', tool: tool(6), path: shop.path(face()) }], 0.1, machineSpeeds(machine));
		return bench.check.program!.totals.all;
	};
	const machines = starterMachines();
	assert.ok(time(machines.find(({ control }) => control === 'haas')!) < time(machines.find(({ control }) => control === 'grbl')!));
	bench.check.stop();
});

test('a setup sheet has what the machine is set up by, and nothing of a name becomes a part of the page', async () => {
	const shop = await plate(), geometry = setupGeometry(shop.setup, shop.build), box = fromZero(geometry.stock!, geometry);
	assert.equal(box.max[2], 0, 'The program starts from the top of the stock');
	const sheet: SetupSheet = {
		document: '<script>alert(1)</script>', setup: 'A & "B"', part: 'Plate', date: 'January 2, 2027', machine: starterMachines()[4], offset: 55, stock: '80 × 50 × 11 mm',
		zero: 'Stock box: left, front, top', axis: 'Z up', box, fixtures: ['Clamp'], files: [{ name: 'a.nc', program: 12, tools: [1, 6] }],
		operations: [
			{ name: 'Face <1>', kind: 'Face', tool: tool(6), speed: 2700, feed: 390, low: -1, time: 65 },
			{ name: 'Outline', kind: 'Contour', tool: tool(1), speed: 5300, feed: 380, low: -11.25, time: 130 },
			{ name: 'Outline 2', kind: 'Contour', tool: tool(1), speed: 5300, feed: 380, low: -3, time: 10 },
		],
		total: 205, changes: 1, warnings: ['Outline: The holder hits the stock.'], picture: 'data:image/png;base64,AAAA',
	};
	const page = setupSheetPage(sheet);
	assert.ok(!page.includes('<script') && page.includes('&lt;script&gt;') && page.includes('A &amp; &quot;B&quot;') && page.includes('Face &lt;1&gt;'));
	for (const text of ['G55', 'O12', 'T1, T6', 'Fanuc', '3:25 with 1 tool change', '-11.25', '1:05', 'Clamp', 'The holder hits the stock.', 'src="data:image/png;base64,AAAA"']) assert.ok(page.includes(text), text);
	assert.equal(page.split('<h2>Tools</h2>')[1].split('</table>')[0].match(/<tr>/g)!.length, 3, 'Each tool once');
	assert.ok(!/(?:src|href)="(?!data:)/.test(page), 'The page needs nothing besides itself');
	assert.ok(!setupSheetPage({ ...sheet, picture: 'https://example.com/a.png' }).includes('<img'));
});
