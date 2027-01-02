import { contentKey } from '../contentKey';
import type { MachineSpeeds } from './camTime';

export const controlKinds = ['grbl', 'fluidnc', 'linuxcnc', 'mach3', 'fanuc', 'haas'] as const;
export type ControlKind = typeof controlKinds[number];

export const controlLabels: Record<ControlKind, string> = {
	grbl: 'GRBL', fluidnc: 'FluidNC', linuxcnc: 'LinuxCNC', mach3: 'Mach3', fanuc: 'Fanuc', haas: 'Haas',
};

/** What a program does where the next tool is not that of the last operation. */
export const toolChanges = ['files', 'pause', 'code'] as const;
export type ToolChange = typeof toolChanges[number];

export const toolChangeLabels: Record<ToolChange, string> = {
	files: 'File for Each Tool', pause: 'Pause (M0)', code: 'Tool Change (M6)',
};

export const coolants = ['off', 'mist', 'flood'] as const;
export type Coolant = typeof coolants[number];

/** A milling machine: how its control reads a program, and what it can do. Lengths are in mm. */
export interface CamMachine {
	name: string;
	control: ControlKind;
	toolChange: ToolChange;
	/** Where the tool goes before it is changed and at the end: up to the machine's own zero, or to the clearance height. */
	retract: 'home' | 'clearance';
	coolant: Coolant;
	/** How long the program waits for the spindle, in seconds. */
	spinUp: number;
	/** How far each axis goes. */
	travel: { x: number; y: number; z: number };
	/** In rpm. */
	minSpeed: number;
	maxSpeed: number;
	/** The fastest cut, and the speed between cuts, in mm/min. */
	maxFeed: number;
	rapid: number;
	/** In mm/s². */
	acceleration: number;
	/** How long a change of the tool takes, in seconds. */
	changeTime: number;
}

export const machineSpeeds = ({ rapid, acceleration, changeTime }: CamMachine): MachineSpeeds => ({ rapid, acceleration, toolChange: changeTime });

/** Plain GRBL has no M6: a file with it stops with an error. */
export const toolChangesOf = (control: ControlKind): readonly ToolChange[] => control === 'grbl' ? ['files', 'pause'] : toolChanges;

const hobby = { toolChange: 'files', retract: 'clearance', coolant: 'off', spinUp: 3, minSpeed: 0, changeTime: 30 } as const;
const mill = { toolChange: 'code', retract: 'home', coolant: 'flood', spinUp: 0, minSpeed: 50, changeTime: 6 } as const;

/** What a browser starts with: usual values for a machine of the kind, not those of a model. */
export const starterMachines = (): CamMachine[] => [
	{ ...hobby, name: 'GRBL Router', control: 'grbl', travel: { x: 300, y: 300, z: 80 }, maxSpeed: 12000, maxFeed: 2000, rapid: 3000, acceleration: 300 },
	{ ...hobby, name: 'FluidNC Router', control: 'fluidnc', travel: { x: 800, y: 800, z: 100 }, maxSpeed: 24000, maxFeed: 5000, rapid: 8000, acceleration: 500 },
	{ ...mill, name: 'LinuxCNC Mill', control: 'linuxcnc', travel: { x: 400, y: 250, z: 300 }, spinUp: 2, maxSpeed: 6000, maxFeed: 3000, rapid: 5000, acceleration: 500, changeTime: 30 },
	{ ...mill, name: 'Mach3 Mill', control: 'mach3', travel: { x: 400, y: 250, z: 300 }, maxSpeed: 6000, maxFeed: 3000, rapid: 4000, acceleration: 300, changeTime: 30 },
	{ ...mill, name: 'Fanuc Machining Center', control: 'fanuc', travel: { x: 800, y: 500, z: 500 }, maxSpeed: 10000, maxFeed: 10000, rapid: 30000, acceleration: 3000 },
	{ ...mill, name: 'Haas Machining Center', control: 'haas', travel: { x: 750, y: 400, z: 500 }, maxSpeed: 8000, maxFeed: 10000, rapid: 25000, acceleration: 2500 },
];

/** What a setup without a machine of its own is made on. */
export const usualProfile: CamMachine = starterMachines()[0];

const nameLimit = 80;

/** Why a machine cannot be as it is, or undefined when it can. */
export function machineProblem(machine: CamMachine): string | undefined {
	if (!machine.name.trim()) return 'Name the machine.';
	const positive: [number, string][] = [
		[machine.travel.x, 'The travel in X'], [machine.travel.y, 'The travel in Y'], [machine.travel.z, 'The travel in Z'],
		[machine.maxSpeed, 'The highest spindle speed'], [machine.maxFeed, 'The highest feed'], [machine.rapid, 'The rapid speed'], [machine.acceleration, 'The acceleration'],
	];
	for (const [value, label] of positive) if (!(value > 0 && value <= 1e6)) return `${label} must be above 0.`;
	const some: [number, string][] = [[machine.minSpeed, 'The lowest spindle speed'], [machine.changeTime, 'The time of a tool change'], [machine.spinUp, 'The wait for the spindle']];
	for (const [value, label] of some) if (!(value >= 0 && value <= 1e5)) return `${label} must be 0 or more.`;
	if (machine.minSpeed > machine.maxSpeed) return 'The lowest spindle speed must not be above the highest.';
	if (!toolChangesOf(machine.control).includes(machine.toolChange)) return `${controlLabels[machine.control]} cannot change tools with M6.`;
	return undefined;
}

const invalid = () => new Error('Invalid machine.');

/** Check a machine from a file. */
export function readMachine(value: unknown): CamMachine {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
	const data = value as Record<string, unknown>, travel = data.travel as Record<string, unknown> | null | undefined;
	const number = (entry: unknown): number => {
		if (typeof entry !== 'number' || !Number.isFinite(entry)) throw invalid();
		return entry;
	};
	const oneOf = <T>(entry: unknown, options: readonly T[]): T => {
		const found = options.find(option => option === entry);
		if (found === undefined) throw invalid();
		return found;
	};
	if (typeof data.name !== 'string' || !travel || typeof travel !== 'object') throw invalid();
	const machine: CamMachine = {
		name: data.name.trim().slice(0, nameLimit), control: oneOf(data.control, controlKinds), toolChange: oneOf(data.toolChange, toolChanges),
		retract: oneOf(data.retract, ['home', 'clearance'] as const), coolant: oneOf(data.coolant, coolants), spinUp: number(data.spinUp),
		travel: { x: number(travel.x), y: number(travel.y), z: number(travel.z) }, minSpeed: number(data.minSpeed), maxSpeed: number(data.maxSpeed),
		maxFeed: number(data.maxFeed), rapid: number(data.rapid), acceleration: number(data.acceleration), changeTime: number(data.changeTime),
	};
	const problem = machineProblem(machine);
	if (problem) throw new Error(`Invalid machine. ${problem}`);
	return machine;
}

export const sameMachine = (a: CamMachine | undefined, b: CamMachine | undefined): boolean => contentKey(a ?? null) === contentKey(b ?? null);

export const machinesStorageKey = 'mircad-machines';
const fileFormat = 'mircad-machines';

/** The machines of this browser; the starter ones before they are first changed, or when they cannot be read. */
export function loadMachines(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = globalThis.localStorage): CamMachine[] {
	let saved: string | null | undefined;
	try {
		saved = storage?.getItem(machinesStorageKey);
		if (typeof saved === 'string') {
			const { format, machines } = JSON.parse(saved) as Record<string, unknown>;
			if (format === fileFormat && Array.isArray(machines)) return machines.map(readMachine);
			throw invalid();
		}
	} catch {
		// The next change writes over it, and it may be one of a later version.
		if (saved) try { storage?.setItem(`${machinesStorageKey}-unreadable`, saved); } catch { /* There is no room for a copy. */ }
	}
	return starterMachines();
}

/** Returns whether the browser kept them. */
export function storeMachines(machines: readonly CamMachine[], storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): boolean {
	try {
		storage?.setItem(machinesStorageKey, JSON.stringify({ format: fileFormat, version: 1, machines }));
		return Boolean(storage);
	} catch {
		return false;
	}
}
