import {
	axisDirections, camIsEmpty, copyCam, defaultSetup, emptyCam, findOperation, findProgram, freeToolNumber, lastProgram, nextSetupName, programLimit, programUses, readCam, removeSetup, setPrograms,
	setupNameLimit, stockProblem, toolUses, workOffsets,
	type AxisDirection, type BoxPoint, type CamData, type CamFrame, type CamProgram, type CamSetup, type CamStock,
} from '../cam/camData';
import { controlKinds, machineProblem, readMachine, starterMachines, type CamMachine } from '../cam/camMachine';
import {
	basesOf, hasHoles, hasWalls, heightNames, isFinish, isPocket, isShape, newOperation, nextOperationName, operationProblem, takeTool, toolFits,
	type CamOperation, type CamTabs, type ContourPick, type HeightBase, type HeightName, type HeightRef,
} from '../cam/camOperation';
import { changeToolKind, toolFields, toolKindLabels, toolName, toolNameText, toolProblem, type CamTool, type ToolField } from '../cam/camTool';
import { addProgram, guessTools } from '../cam/gcodePlay';
import type { CamHole, PartContours } from '../cam/partContours';
import { newTool } from '../cam/toolLibrary';
import type { EdgePick, FacePick } from '../modelProtocol';
import type { PartBuild } from '../partBuildService';
import type { AssemblyHost, Built } from './assemblyEdit';
import { setupReport, toolReport } from './camReport';
import type { CamWork, CamWorkers, MadeSetup } from './camWork';
import { checkVersion, GivenNames, inOperation } from './documentEdit';
import { resolveIndex } from './geometryQuery';
import { MeshReader } from './meshReader';
import { AgentError, programUnits, type CamEdit, type CamEditOperation, type CamOperationFields, type CamProgramFields, type CamSetupFields, type CamToolFields, type ItemRef } from './protocol';
import { isFields, onlyFields, References, refOrFilter, type Fields } from './references';

export interface CamHost extends Pick<AssemblyHost, 'blocked' | 'document' | 'part' | 'partBuild' | 'meshes'>, CamWorkers {
	/** What Manufacture has. */
	cam(): Readonly<CamData> | undefined;
	/** Takes it in as one undoable step. False if it could not. */
	changeCam(cam: CamData, label: string): Promise<boolean>;
	/** The machines that can be chosen, the usual one first. */
	machines(): CamMachine[];
}

const travelBases: readonly HeightBase[] = ['stockTop', 'stockBottom', 'modelTop', 'modelBottom', 'face'];
const entries = ['helix', 'ramp', 'plunge'] as const;
const cycles = ['drill', 'peck', 'chip', 'tap', 'sink'] as const;
const listed = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
const has = (value: Fields, key: string) => value[key] !== undefined;

function oneOf<T extends string | number>(value: unknown, options: readonly T[], what: string): T {
	const found = options.find(option => option === value);
	if (found === undefined) throw new Error(`${what} is one of ${options.join(', ')}.`);
	return found;
}

function number(value: unknown, what: string): number {
	if (!Number.isFinite(value)) throw new Error(`${what} is a number.`);
	return value as number;
}

function flag(value: unknown, what: string): boolean {
	if (typeof value !== 'boolean') throw new Error(`${what} is true or false.`);
	return value;
}

/** What each kind of operation has besides what all of them have. */
const kindFields: Record<CamOperation['kind'], { numbers: readonly string[]; flags: readonly string[]; others: readonly string[] }> = {
	face: { numbers: ['stepdown', 'stepover', 'angle'], flags: ['oneWay'], others: [] },
	pocket: { numbers: ['stepdown', 'stepover', 'leave', 'rampAngle'], flags: ['climb'], others: ['geometry', 'entry', 'rest'] },
	adaptive: { numbers: ['stepdown', 'stepover', 'leave', 'rampAngle'], flags: ['climb'], others: ['geometry', 'rest'] },
	contour: { numbers: ['stepdown', 'leave', 'rampAngle', 'lead'], flags: ['climb', 'flip'], others: ['geometry', 'entry', 'tabs'] },
	chamfer: { numbers: ['width', 'tipOffset', 'lead'], flags: ['climb', 'flip'], others: ['geometry'] },
	drill: { numbers: ['peck', 'through'], flags: [], others: ['holes', 'cycle', 'width'] },
	bore: { numbers: ['pitch', 'stepover', 'leave', 'open', 'through'], flags: ['climb'], others: ['holes'] },
	rough: { numbers: ['stepdown', 'stepover', 'leave', 'rampAngle'], flags: ['climb'], others: ['rest'] },
	parallel: { numbers: ['stepover', 'angle', 'slope', 'leave', 'tolerance'], flags: ['oneWay'], others: ['faces', 'scallop', 'rest'] },
	waterline: { numbers: ['stepdown', 'slope', 'leave', 'tolerance'], flags: ['climb'], others: ['faces', 'scallop', 'rest'] },
};
const commonFields = ['tool', 'name', 'suppressed', 'speed', 'feeds', 'heights'];

/** Changes a copy of what Manufacture has. */
class CamDraft {
	readonly cam: CamData;
	readonly made: { as?: string; id: number }[] = [];
	readonly deleted: { id: number; name: string }[] = [];
	/** The setups and tools to tell about. */
	readonly touched = new Set<number>();
	readonly chosen: Record<string, unknown>[] = [];
	private readonly names = new GivenNames();
	private readonly builds = new Map<number, { build: PartBuild; references: References }>();

	constructor(private readonly host: CamHost, private readonly work: CamWork, private readonly built: Built, cam: Readonly<CamData> | undefined) {
		this.cam = copyCam(cam ?? emptyCam());
	}

	async apply(operation: CamEditOperation): Promise<void> {
		switch (operation.op) {
			case 'add_tool': {
				const { op: _op, as, ...fields } = operation;
				return this.addTool(as, fields);
			}
			case 'edit_tool': {
				const { op: _op, id, ...fields } = operation;
				const tool = this.tool(id);
				this.cam.tools[this.cam.tools.indexOf(tool)] = this.toolWith(tool, fields);
				this.touched.add(tool.id);
				return;
			}
			case 'add_setup': {
				const { op: _op, as, ...fields } = operation;
				const { part, name } = fields;
				const setup = defaultSetup(this.cam.nextId, name?.trim() || nextSetupName(this.cam.setups), part ?? this.host.document().activePart);
				// Most are made on the machine of the last one.
				const machine = this.cam.setups.findLast(entry => entry.machine)?.machine ?? this.host.machines()[0];
				if (machine) setup.machine = structuredClone(machine);
				const next = await this.setupWith(setup, fields);
				this.cam.nextId++;
				this.cam.setups.push(next);
				return this.created(as, next.id, next.id);
			}
			case 'edit_setup': {
				const { op: _op, id, ...fields } = operation;
				const setup = this.setup(id);
				this.cam.setups[this.cam.setups.indexOf(setup)] = await this.setupWith(structuredClone(setup), fields);
				this.touched.add(setup.id);
				return;
			}
			case 'add_operation': {
				const { op: _op, as, setup: owner, kind, after, ...fields } = operation;
				const setup = this.setup(owner);
				if (fields.tool === undefined) throw new Error(`Say which tool: ${this.knownTools() || 'there is none yet, so make one with add_tool'}.`);
				const next = newOperation(kind, nextOperationName(setup.operations, kind), this.fitting(kind, fields.tool));
				next.id = this.cam.nextId;
				await this.change(setup, next, fields);
				if ((hasWalls(next) && !next.geometry.length) || (hasHoles(next) && !next.holes.length)) {
					throw new Error(hasHoles(next) ? 'Say which holes: "all", { "diameter": 5 }, or faces in them.' : `Say what it goes along with geometry: ${isPocket(next) ? 'the floors of pockets, or edges around them' : '"outline", faces or edges'}.`);
				}
				this.cam.nextId++;
				setup.operations.splice(this.position(setup, after), 0, next);
				return this.created(as, next.id, setup.id);
			}
			case 'edit_operation': {
				const { op: _op, id, ...fields } = operation;
				const { setup, operation: found } = this.operation(id);
				const next = structuredClone(found);
				await this.change(setup, next, fields);
				setup.operations[setup.operations.indexOf(found)] = next;
				this.touched.add(setup.id);
				return;
			}
			case 'add_program': {
				const { op: _op, as, setup, ...fields } = operation, owner = this.setup(setup);
				if (fields.text === undefined) throw new Error('Say which file to read.');
				const id = this.setProgram({ id: 0, setup: owner.id, name: 'Program', text: '', unit: 'mm', tools: [] }, fields);
				return this.created(as, id, owner.id);
			}
			case 'edit_program': {
				const { op: _op, id, ...fields } = operation, program = this.program(id);
				this.setProgram(program, fields);
				this.touched.add(program.setup);
				return;
			}
			case 'move': return this.move(operation.id, operation.after);
			case 'delete': return this.delete(this.names.id(operation.id));
		}
	}

	/** The part as it is built, and how places on it are given. */
	async part(id: number): Promise<{ build: PartBuild; references: References }> {
		const known = this.builds.get(id);
		if (known) return known;
		const source = this.host.part(id);
		if (!source) throw new Error(`There is no part ${id}. Parts: ${this.host.document().parts.map(({ id, name }) => `${id} (${name})`).join(', ')}.`);
		const build = await this.built(this.host.partBuild(source));
		const absent = async () => { throw new Error('Milling does not take sketches.'); };
		const references = new References({
			project: source.project, geometry: async () => ({ bodies: build.bodies, records: absent, failure: build.failure, problems: build.problems }),
			sketch: absent, projectFace: absent, pieces: absent, unfolds: () => [], sketchNames: () => undefined, mesh: new MeshReader(this.host.meshes),
		});
		const made = { build, references };
		this.builds.set(id, made);
		return made;
	}

	private created(as: string | undefined, id: number, touched: number): void {
		this.names.give(as, id);
		this.made.push({ ...(as ? { as } : {}), id });
		this.touched.add(touched);
	}

	private knownTools(): string {
		return this.cam.tools.map(tool => `${tool.id} (T${tool.number} ${toolName(tool)})`).join(', ');
	}

	private tool(ref: unknown): CamTool {
		const id = this.names.id(ref as ItemRef);
		const found = this.cam.tools.find(tool => tool.id === id);
		if (!found) throw new Error(`There is no tool ${id}. ${this.cam.tools.length ? `Tools: ${this.knownTools()}.` : 'Make one with add_tool.'}`);
		return found;
	}

	private fitting(kind: CamOperation['kind'], ref: unknown): CamTool {
		const tool = this.tool(ref);
		if (!toolFits[kind].includes(tool.kind)) throw new Error(`A ${kind} operation is made with one of these kinds of tools: ${toolFits[kind].join(', ')}. ${toolName(tool)} is a ${tool.kind}.`);
		return tool;
	}

	private setup(ref: ItemRef): CamSetup {
		const id = this.names.id(ref);
		const found = this.cam.setups.find(setup => setup.id === id);
		if (!found) throw new Error(`There is no setup ${id}. ${this.cam.setups.length ? `Setups: ${this.cam.setups.map(({ id, name }) => `${id} (${name})`).join(', ')}.` : 'Make one with add_setup.'}`);
		return found;
	}

	private operation(ref: ItemRef): { setup: CamSetup; operation: CamOperation } {
		const id = this.names.id(ref), found = findOperation(this.cam, id);
		if (found) return found;
		const all = this.cam.setups.flatMap(({ operations }) => operations);
		throw new Error(`There is no milling operation ${id}. ${all.length ? `Operations: ${all.map(({ id, name }) => `${id} (${name})`).join(', ')}.` : 'Make one with add_operation.'}`);
	}

	private program(ref: ItemRef): CamProgram {
		const id = this.names.id(ref), found = findProgram(this.cam, id), all = this.cam.programs ?? [];
		if (!found) throw new Error(`There is no program ${id}. ${all.length ? `Programs: ${all.map(({ id, name }) => `${id} (${name})`).join(', ')}.` : 'Open one with add_program.'}`);
		return found;
	}

	/** Takes a program from a file in, or changes it. What its comments tell of tools makes those that are missing. */
	private setProgram(now: CamProgram, { name, text, unit, tools }: CamProgramFields): number {
		const { cam } = this, next: CamProgram = { ...now };
		if (name !== undefined) {
			if (!name.trim() || name.trim().length > setupNameLimit) throw new Error(`name has 1 to ${setupNameLimit} letters.`);
			next.name = name.trim();
		}
		if (unit !== undefined) next.unit = oneOf(unit, programUnits, 'unit');
		if (text !== undefined) {
			if (text.length > programLimit) throw new Error(`A program can have up to ${programLimit / 1024 ** 2} MB.`);
			next.text = text;
		}
		const file = this.work.files.get(next);
		if (!file.moves.length) throw new Error(`The file has no G-code that MirCAD can read.${file.problems.length ? ` ${file.problems[0].text}` : ''}`);
		const given = (tools ?? []).map(({ number, tool }) => ({ number, tool: this.tool(tool).id }));
		const other = given.find(({ number }, index) => !file.tools.some(tool => tool.number === number) || given.findIndex(entry => entry.number === number) !== index);
		if (other) throw new Error(`tools has each number of the program once. The program uses ${file.tools.map(({ number }) => number ? `T${number}` : '0, as it names no tool').join(', ')}.`);
		const guess = guessTools(file, cam.tools, [...given, ...now.tools.filter(({ number }) => !given.some(entry => entry.number === number))]), before = new Set(cam.tools.map(({ id }) => id));
		const id = addProgram(cam, { ...next, tools: guess.chosen }, guess.tools);
		for (const tool of cam.tools) if (!before.has(tool.id)) this.touched.add(tool.id);
		return id;
	}

	private addTool(as: string | undefined, fields: CamToolFields): void {
		const { kind, diameter, number: wanted } = fields;
		if (!kind || diameter === undefined) throw new Error('A tool needs a kind and a diameter.');
		const tool = this.toolWith(newTool(this.cam.nextId, wanted ?? freeToolNumber(this.cam.tools, this.cam.tools.length + 1), kind, diameter), fields);
		this.cam.nextId++;
		this.cam.tools.push(tool);
		this.created(as, tool.id, tool.id);
	}

	private toolWith(tool: CamTool, { kind = tool.kind, name, holder, ...sizes }: CamToolFields): CamTool {
		for (const field of ['corner', 'angle', 'tip', 'pitch'] satisfies ToolField[]) {
			if (sizes[field] !== undefined && !toolFields[kind].includes(field)) throw new Error(`A ${toolKindLabels[kind].toLowerCase()} has no ${field}.`);
		}
		const next: CamTool = { ...kind === tool.kind ? tool : changeToolKind(tool, kind), ...Object.fromEntries(Object.entries(sizes).filter(([, value]) => value !== undefined)), holder: { ...tool.holder, ...holder } };
		// Longer flutes stand out farther.
		if (sizes.cutLength !== undefined && sizes.stickout === undefined) next.stickout = Math.max(next.stickout, next.cutLength);
		if (name !== undefined) {
			const text = toolNameText(name);
			if (text) next.name = text;
			else delete next.name;
		}
		const problem = toolProblem(next);
		if (problem) throw new Error(problem);
		const same = this.cam.tools.find(other => other.id !== next.id && other.number === next.number);
		if (same) throw new Error(`T${next.number} is ${toolName(same)} already.`);
		return next;
	}

	private async setupWith(setup: CamSetup, { name, part, bodies, fixtures, stock, up, flip, turn, origin, offset, machine, program }: CamSetupFields): Promise<CamSetup> {
		if (name !== undefined) {
			if (!name.trim()) throw new Error('A setup needs a name.');
			setup.name = name.trim().slice(0, setupNameLimit);
		}
		if (part !== undefined && part !== setup.part) {
			if (setup.operations.length) throw new Error('The operations of this setup are for its part. Make a new setup for another one.');
			Object.assign(setup, { part, bodies: 'all', fixtures: [] });
		}
		const { build, references } = await this.part(setup.part);
		const solids = async (value: unknown, what: string) => {
			const ids = await references.bodies(value);
			const other = ids.find(id => build.bodies.find(body => body.id === id)?.kind !== 'solid');
			if (other !== undefined) throw new Error(`${what}: body ${other} is no solid.`);
			return ids;
		};
		if (bodies !== undefined) setup.bodies = bodies === 'all' ? bodies : await solids(bodies, 'bodies');
		if (fixtures !== undefined) setup.fixtures = fixtures.length ? await solids(fixtures, 'fixtures') : [];
		if (stock !== undefined) setup.stock = await this.stock(setup.stock, stock, references);
		const { frame } = setup;
		if (typeof up === 'string') frame.up = { kind: 'axis', axis: direction(up) };
		else if (up !== undefined) {
			if (!isFields(up) || !has(up, 'face')) throw new Error('up is Z, -Z, X, -X, Y or -Y of the part, or a flat face that looks at the spindle: { "face": ref or filter }.');
			frame.up = { kind: 'face', ...await references.face(refOrFilter('face', up), 'up') };
		}
		if (up !== undefined && frame.up.kind === 'axis') delete frame.flip;
		if (flip !== undefined) {
			if (flip && frame.up.kind === 'axis') throw new Error('flip is for a setup whose up is a face. For an axis, give the other direction.');
			if (flip) frame.flip = true;
			else delete frame.flip;
		}
		if (turn !== undefined) frame.turn = oneOf(turn, [0, 90, 180, 270] as const, 'turn');
		if (origin !== undefined) frame.origin = await readOrigin(origin, references);
		if (offset !== undefined) setup.offset = oneOf(offset, workOffsets, 'offset');
		if (machine !== undefined) setup.machine = this.machine(machine, setup.machine);
		if (program !== undefined) {
			if (!Number.isInteger(program) || program < 1 || program > lastProgram) throw new Error(`program is a whole number from 1 to ${lastProgram}.`);
			setup.program = program;
		}
		return setup;
	}

	private async stock(now: CamStock, value: Fields, references: References): Promise<CamStock> {
		const kind = oneOf(value.kind ?? now.kind, ['box', 'block', 'cylinder', 'body'] as const, 'The kind of a stock');
		const before = now.kind === kind ? now as unknown as Fields : {};
		const size = (key: string, usual?: number) => {
			const given = value[key] ?? before[key] ?? usual;
			if (given === undefined) throw new Error(`A ${kind} stock needs ${key}.`);
			return number(given, `${key} of the stock`);
		};
		const known = { box: ['side', 'top', 'bottom'], block: ['x', 'y', 'z', 'top'], cylinder: ['diameter', 'height', 'top'], body: ['body'] }[kind];
		onlyFields(value, ['kind', ...known], `A ${kind} stock`);
		const stock: CamStock = kind === 'box' ? { kind, side: size('side', 1), top: size('top', 1), bottom: size('bottom', 0) }
			: kind === 'block' ? { kind, x: size('x'), y: size('y'), z: size('z'), top: size('top', 1) }
			: kind === 'cylinder' ? { kind, diameter: size('diameter'), height: size('height'), top: size('top', 1) }
			: { kind, body: await references.body(value.body ?? before.body) };
		const problem = stockProblem(stock);
		if (problem) throw new Error(problem);
		return stock;
	}

	/** A machine that the user has, one of the starter ones, or one that is described. */
	private machine(value: string | Fields, now: CamMachine | undefined): CamMachine {
		const own = this.host.machines(), all = [...own, ...starterMachines()];
		const find = (text: unknown) => typeof text !== 'string' ? undefined : all.find(({ name }) => name.toLowerCase() === text.trim().toLowerCase());
		const byControl = (text: unknown) => typeof text !== 'string' ? undefined : all.find(({ control }) => control === text.trim().toLowerCase());
		if (typeof value === 'string') {
			const found = find(value) ?? byControl(value);
			if (!found) throw new Error(`There is no machine "${value}". These are: ${[...new Set(all.map(({ name }) => name))].join(', ')}. Or give a control (${controlKinds.join(', ')}), or an object with the values to change.`);
			return structuredClone(found);
		}
		const base = find(value.name) ?? byControl(value.control) ?? now;
		if (!base) throw new Error('machine needs a control.');
		onlyFields(value, Object.keys(base), 'machine');
		if (has(value, 'control')) oneOf(value.control, controlKinds, 'The control of a machine');
		const next = { ...base, ...value, travel: { ...base.travel, ...isFields(value.travel) ? value.travel : {} } } as CamMachine;
		const problem = typeof next.name === 'string' ? machineProblem(next) : 'The name of a machine is text.';
		if (problem) throw new Error(problem);
		try {
			return readMachine(next);
		} catch {
			throw new Error('A machine has the values that get_document gives for it: toolChange is files, pause or code, retract is home or clearance, coolant is off, mist or flood, and the others are numbers.');
		}
	}

	/** Changes a milling operation in place. */
	private async change(setup: CamSetup, operation: CamOperation, fields: CamOperationFields): Promise<void> {
		const { numbers, flags, others } = kindFields[operation.kind];
		onlyFields(fields, [...commonFields, ...numbers, ...flags, ...others], `A ${operation.kind} operation`);
		const { build, references } = await this.part(setup.part);
		const { part, geometry: { bodies } } = this.work.setup(setup, build);
		const { tool, name, suppressed, speed, feeds, heights } = fields;
		if (tool !== undefined) {
			const next = this.fitting(operation.kind, tool);
			// Its speeds and passes come with it. What is given beside it wins.
			if (next.id !== operation.tool) takeTool(operation, next);
		}
		if (name !== undefined) {
			if (!name.trim()) throw new Error('A milling operation needs a name.');
			operation.name = name.trim().slice(0, setupNameLimit);
		}
		if (suppressed) operation.suppressed = true;
		else if (suppressed === false) delete operation.suppressed;
		if (speed !== undefined) operation.speed = number(speed, 'speed');
		if (feeds !== undefined) {
			onlyFields(feeds as Fields, ['cut', 'plunge', 'ramp'], 'feeds');
			for (const key of ['cut', 'plunge', 'ramp'] as const) if (feeds[key] !== undefined) operation.feeds[key] = number(feeds[key], `feeds.${key}`);
		}
		const target = operation as unknown as Fields;
		for (const key of numbers) if (has(fields, key)) target[key] = number(fields[key], key);
		for (const key of flags) if (has(fields, key)) target[key] = flag(fields[key], key);
		if (hasWalls(operation) && has(fields, 'geometry')) {
			operation.geometry = await this.picks(fields.geometry, references, build, part);
			if (isPocket(operation) && operation.geometry.some(({ kind }) => kind === 'outline')) throw new Error('A pocket is given by its floor or the edges around it. For the outline of the part, take a contour.');
			// They were along other contours.
			if (operation.kind === 'contour' && operation.tabs) delete operation.tabs.places;
			this.tell(operation, references, 'geometry');
		}
		if (hasHoles(operation) && has(fields, 'holes')) {
			operation.holes = await this.holes(fields.holes, references, build, part);
			this.tell(operation, references, 'holes');
		}
		if (isFinish(operation)) {
			if (has(fields, 'faces')) {
				operation.faces = [];
				if (fields.faces !== 'all') await this.each(fields.faces, references, 'faces', async entry => {
					if (!isFields(entry)) throw new Error('faces is "all", { "face": ref or filter }, or a list of these.');
					// A filter also finds faces of bodies that stand around, or are the blank.
					const own = (await references.faces(has(entry, 'face') ? refOrFilter('face', entry) : entry, 'faces')).filter(({ body }) => bodies.includes(body));
					if (!own.length) throw new Error(`The faces that were chosen are not on a body that the setup makes: ${bodies.join(', ')}.`);
					operation.faces.push(...own);
				});
				operation.faces = [...new Map(operation.faces.map(pick => [JSON.stringify(pick), pick])).values()];
				this.tell(operation, references, 'faces');
			}
			// A distance that is given takes the place of a height of the ridges.
			if (fields.scallop === null || (!has(fields, 'scallop') && has(fields, operation.kind === 'parallel' ? 'stepover' : 'stepdown'))) delete operation.scallop;
			else if (has(fields, 'scallop')) operation.scallop = number(fields.scallop, 'scallop');
		}
		if (isShape(operation) && has(fields, 'rest')) {
			if (fields.rest === null) delete operation.rest;
			else {
				if (!isFields(fields.rest) || !has(fields.rest, 'tool')) throw new Error('rest is { "tool": the larger one that was there before }, or null.');
				onlyFields(fields.rest, ['tool'], 'rest');
				operation.rest = { tool: this.tool(fields.rest.tool).id };
			}
		}
		if (has(fields, 'entry') && 'entry' in operation) operation.entry = oneOf(fields.entry, entries, 'entry');
		if (operation.kind === 'drill') {
			if (has(fields, 'cycle')) operation.cycle = oneOf(fields.cycle, cycles, 'cycle');
			if (fields.width === null) delete operation.width;
			else if (has(fields, 'width')) operation.width = number(fields.width, 'width');
		}
		if (operation.kind === 'contour' && has(fields, 'tabs')) {
			if (fields.tabs === null) delete operation.tabs;
			else operation.tabs = tabs(fields.tabs, operation.tabs, this.tool(operation.tool).diameter);
		}
		if (isPocket(operation) && has(fields, 'rest')) {
			if (fields.rest === null) delete operation.rest;
			else {
				if (!isFields(fields.rest) || !has(fields.rest, 'tool')) throw new Error('rest is { "tool": the one that cleared it before, "leave": what that left on the walls }, or null.');
				onlyFields(fields.rest, ['tool', 'leave'], 'rest');
				operation.rest = { tool: this.tool(fields.rest.tool).id, leave: number(fields.rest.leave ?? 0, 'rest.leave') };
			}
		}
		if (heights !== undefined) {
			onlyFields(heights as Fields, heightNames, 'heights');
			for (const key of heightNames) if (heights[key] !== undefined) operation.heights[key] = await this.height(operation, key, heights[key], references);
		}
		const problem = operationProblem(operation);
		if (problem) throw new Error(problem);
	}

	/** Goes through the entries of a list, and keeps what each of them chose together. */
	private async each(value: unknown, { chosen }: References, field: string, take: (entry: unknown) => void | Promise<void>): Promise<void> {
		const all = { count: 0, list: [] as string[] };
		for (const entry of listed(value)) {
			delete chosen[field];
			await take(entry);
			all.count += chosen[field]?.count ?? 0;
			all.list.push(...chosen[field]?.list ?? []);
		}
		delete chosen[field];
		if (all.count) chosen[field] = all;
	}

	/** What the filters of this operation chose. */
	private tell(operation: CamOperation, { chosen }: References, field: string): void {
		if (chosen[field]) this.chosen.push({ operation: operation.id, field, ...chosen[field] });
		delete chosen[field];
	}

	private async height({ kind, heights }: CamOperation, name: HeightName, value: unknown, references: References): Promise<HeightRef> {
		// A number keeps what it is measured from.
		if (typeof value === 'number') return { ...heights[name], offset: number(value, `heights.${name}`) };
		if (!isFields(value)) throw new Error(`heights.${name} is { "from": "stockTop", "offset": 2 }, { "face": ref or filter, "offset": 0 }, or a number for the offset.`);
		const bases = name === 'clearance' || name === 'retract' ? travelBases : basesOf[kind].filter(base => base !== 'walls' || name === 'bottom');
		const offset = number(value.offset ?? 0, `heights.${name}.offset`);
		if (has(value, 'face')) {
			if (!bases.includes('face')) throw new Error(`heights.${name} cannot be measured from a face here.`);
			const { offset: _offset, from: _from, ...pick } = value;
			return { from: 'face', offset, ...await references.face(refOrFilter('face', pick), `heights.${name}`) };
		}
		onlyFields(value, ['from', 'offset', 'face'], `heights.${name}`);
		return { from: oneOf(value.from, bases.filter((base): base is Exclude<HeightBase, 'face'> => base !== 'face'), `heights.${name}.from`), offset };
	}

	/** What an operation goes along. */
	private async picks(value: unknown, references: References, build: PartBuild, part: PartContours): Promise<ContourPick[]> {
		const picks: ContourPick[] = [];
		await this.each(value, references, 'geometry', async entry => {
			if (entry === 'outline') picks.push({ kind: 'outline' });
			else if (!isFields(entry)) throw new Error('geometry is "outline", { "face": … }, { "edges": … }, { "loop": an edge of it }, or a list of these.');
			else if (has(entry, 'edges')) {
				onlyFields(entry, ['edges'], 'geometry with edges');
				picks.push({ kind: 'edges', edges: await references.edges(entry.edges, 'geometry') });
			} else if (has(entry, 'loop')) {
				onlyFields(entry, ['loop'], 'geometry with loop');
				const start = await references.edge(entry.loop, 'geometry'), body = build.bodies.find(({ id }) => id === start.body)!;
				const edges: EdgePick[] = part.loop(start.body, resolveIndex(body, start));
				if (!edges.length) throw new Error('No level edges go around from there.');
				picks.push({ kind: 'edges', edges });
			} else if (has(entry, 'edge')) picks.push({ kind: 'edges', edges: await references.edges(refOrFilter('edge', entry), 'geometry') });
			else if (has(entry, 'face')) {
				for (const face of await references.faces(refOrFilter('face', entry), 'geometry')) {
					if (part.faceHeight(face) === undefined) throw new Error('A face that is milled along lies level, square to the tool. This one does not.');
					picks.push({ kind: 'face', ...face });
				}
			} else throw new Error('geometry is "outline", { "face": … }, { "edges": … }, { "loop": an edge of it }, or a list of these.');
		});
		return [...new Map(picks.map(pick => [JSON.stringify(pick), pick])).values()];
	}

	private async holes(value: unknown, references: References, build: PartBuild, part: PartContours): Promise<FacePick[]> {
		const all = part.holes(), found = new Set<CamHole>();
		const sizes = () => all.length ? `Holes along the tool: ${[...new Set(all.map(({ diameter }) => `Ø${Math.round(diameter * 1e3) / 1e3}`))].join(', ')}.` : 'The part has no holes along the tool of this setup.';
		await this.each(value, references, 'holes', async entry => {
			if (entry === 'all') for (const hole of all) found.add(hole);
			else if (isFields(entry) && has(entry, 'diameter')) {
				onlyFields(entry, ['diameter', 'through', 'body'], 'holes with a diameter');
				const { diameter } = entry;
				const range = isFields(diameter) ? { min: number(diameter.min, 'diameter.min'), max: number(diameter.max, 'diameter.max') } : { min: number(diameter, 'diameter'), max: number(diameter, 'diameter') };
				const fit = all.filter(hole => hole.diameter > range.min - 0.005 && hole.diameter < range.max + 0.005 && (entry.through === undefined || hole.through === entry.through) && (entry.body === undefined || hole.body === entry.body));
				if (!fit.length) throw new Error(`No hole fits ${JSON.stringify(entry)}. ${sizes()}`);
				for (const hole of fit) found.add(hole);
			} else if (isFields(entry)) {
				for (const face of await references.faces(has(entry, 'face') ? refOrFilter('face', entry) : entry, 'holes')) {
					const hole = part.holeOf(face);
					if (!hole) throw new Error(`A face that was chosen is in no round hole that the tool can go into. ${sizes()}`);
					found.add(hole);
				}
			} else throw new Error('holes is "all", { "diameter": 5 }, { "face": … }, or a list of these.');
		});
		if (!found.size) throw new Error(sizes());
		return [...found].map(({ body, faces }) => {
			const face = build.bodies.find(({ id }) => id === body)?.faceKeys[faces[0]];
			if (!face) throw new Error('A hole has no name that an operation could keep.');
			return { body, face };
		});
	}

	/** Where something goes that comes after another one: to the end when that is left out. */
	private position({ operations }: CamSetup, after: ItemRef | null | undefined): number {
		if (after === undefined) return operations.length;
		if (after === null) return 0;
		const id = this.names.id(after), index = operations.findIndex(operation => operation.id === id);
		if (index < 0) throw new Error(`This setup has no operation ${id} to come after. ${operations.length ? `It has: ${operations.map(({ id, name }) => `${id} (${name})`).join(', ')}.` : 'It has none.'}`);
		return index + 1;
	}

	private move(ref: ItemRef, after: ItemRef | null): void {
		const id = this.names.id(ref);
		if (after !== null && this.names.id(after) === id) throw new Error('Nothing comes after itself.');
		const { setups } = this.cam, setup = setups.find(entry => entry.id === id);
		if (setup) {
			const place = after === null ? undefined : this.setup(after);
			setups.splice(setups.indexOf(setup), 1);
			setups.splice(place ? setups.indexOf(place) + 1 : 0, 0, setup);
			this.touched.add(id);
			return;
		}
		if (findProgram(this.cam, id)) throw new Error('Programs from files have no order: each is played on its own.');
		const { setup: owner, operation } = this.operation(ref);
		owner.operations = owner.operations.filter(entry => entry !== operation);
		owner.operations.splice(this.position(owner, after), 0, operation);
		this.touched.add(owner.id);
	}

	private delete(id: number): void {
		const { cam } = this;
		const tool = cam.tools.find(entry => entry.id === id), setup = cam.setups.find(entry => entry.id === id), found = findOperation(cam, id), program = findProgram(cam, id);
		if (tool) {
			const uses = [...toolUses(cam, id), ...programUses(cam, id)];
			if (uses.length) throw new Error(`${toolName(tool)} is used by ${uses.map(({ id, name }) => `${name} (${id})`).join(', ')}. Give these another tool or delete them first.`);
			cam.tools = cam.tools.filter(entry => entry !== tool);
			this.deleted.push({ id, name: toolName(tool) });
		} else if (setup) {
			removeSetup(cam, id);
			this.deleted.push({ id, name: setup.name });
		} else if (found) {
			found.setup.operations = found.setup.operations.filter(entry => entry !== found.operation);
			this.deleted.push({ id, name: found.operation.name });
			this.touched.add(found.setup.id);
		} else if (program) {
			setPrograms(cam, cam.programs!.filter(entry => entry !== program));
			this.deleted.push({ id, name: program.name });
			this.touched.add(program.setup);
		} else throw new Error(`Manufacture has no setup, operation, program or tool ${id}.`);
	}
}

function direction(value: string): AxisDirection {
	const text = value.trim().toLowerCase().replace('−', '-');
	const found = axisDirections.find(axis => axis === (/^[xyz]$/.test(text) ? `+${text}` : text));
	if (!found) throw new Error('up is Z, -Z, X, -X, Y or -Y of the part: where the spindle is.');
	return found;
}

async function readOrigin(value: Fields, references: References): Promise<CamFrame['origin']> {
	if (has(value, 'of') || has(value, 'at') && !has(value, 'edge') && !has(value, 'face')) {
		onlyFields(value, ['of', 'at'], 'origin');
		const of = oneOf(value.of, ['stock', 'part'] as const, 'of');
		const { at } = value;
		if (!Array.isArray(at) || at.length !== 3 || !at.every(side => side === -1 || side === 0 || side === 1)) {
			throw new Error('at is a place of the box, [x, y, z]: -1 for its low side, 0 for its middle and 1 for its high side along each axis of the program. [-1, -1, 1] is the front left corner of the top.');
		}
		return { kind: 'box', of: of === 'part' ? 'model' : of, at: [...at] as BoxPoint };
	}
	return { kind: 'point', point: (await references.places.bodySnap(value, 'origin')).reference };
}

function tabs(value: unknown, now: CamTabs | undefined, diameter: number): CamTabs {
	if (!isFields(value)) throw new Error('tabs is { "count": 4, "width": 6, "height": 2 }, or null.');
	onlyFields(value, ['count', 'width', 'height', 'places'], 'tabs');
	const before = now ?? { count: 4, width: Math.max(2, Math.round(diameter)), height: 2 };
	const { places = value.count === undefined ? now?.places : undefined } = value;
	const share = (at: unknown) => Number.isFinite(at) && (at as number) >= 0 && (at as number) <= 1;
	if (places !== undefined && !(Array.isArray(places) && places.every(entry => entry === null || (Array.isArray(entry) && entry.every(share))))) {
		throw new Error('places has a list for each contour, of numbers from 0 to 1 along it, or null for tabs at even distances.');
	}
	return {
		count: number(value.count ?? before.count, 'tabs.count'), width: number(value.width ?? before.width, 'tabs.width'), height: number(value.height ?? before.height, 'tabs.height'),
		...(places === undefined ? {} : { places: places as CamTabs['places'] }),
	};
}

/** What is wrong with a setup and its operations, each by what it is of. */
const problemsOf = ({ setup, geometry, build, made }: MadeSetup) => [
	...(build.failure ? [build.failure] : []), ...geometry.problems].map(problem => ({ id: setup.id, name: setup.name, problem }))
	.concat(made.flatMap(({ operation, problems }) => problems.map(problem => ({ id: operation.id, name: operation.name, problem }))));

/** Edits setups, tools and milling operations on a copy, which the document takes over as one undoable step if the toolpaths can be made. */
export async function editCam(host: CamHost, work: CamWork, { expectedVersion, label, operations, dryRun = false, allowBroken = false }: CamEdit, built: Built, signal?: AbortSignal): Promise<Record<string, unknown>> {
	checkVersion(host, expectedVersion, signal);
	const before = host.cam();
	const draft = new CamDraft(host, work, built, before);
	for (const [index, operation] of operations.entries()) {
		checkVersion(host, expectedVersion, signal);
		await inOperation(index, operation.op, () => draft.apply(operation));
	}
	const { cam } = draft;
	const next = readCam(cam, new Set(host.document().parts.map(({ id }) => id)));
	// A changed tool changes the operations that use it.
	for (const id of [...draft.touched]) {
		for (const { id: use } of toolUses(next, id)) draft.touched.add(findOperation(next, use)!.setup.id);
		for (const { setup } of programUses(next, id)) draft.touched.add(setup);
	}
	const made: MadeSetup[] = [];
	for (const setup of next.setups) {
		if (!draft.touched.has(setup.id)) continue;
		const { build } = await draft.part(setup.part);
		made.push(await built(work.made(setup, next.tools, build)));
	}
	const known = new Set<string>();
	for (const { setup: { id }, build } of made) {
		const old = before?.setups.find(setup => setup.id === id);
		if (old && old.part === next.setups.find(setup => setup.id === id)!.part) {
			for (const { id: of, problem } of problemsOf(await built(work.made(structuredClone(old) as CamSetup, before!.tools as CamTool[], build)))) known.add(`${of} ${problem}`);
		}
	}
	const broken = made.flatMap(problemsOf).filter(({ id, problem }) => !known.has(`${id} ${problem}`));
	if (broken.length && !allowBroken) {
		throw new AgentError('build_failed', `Not all toolpaths can be made. ${broken.map(({ name, problem }) => `“${name}”: ${problem}`).join(' ')} Nothing was changed. Correct the edit, or make it anyway with allowBroken: true.`, { problems: broken });
	}
	if (!dryRun) {
		checkVersion(host, expectedVersion, signal);
		if (!await host.changeCam(camIsEmpty(next) ? emptyCam() : next, label)) throw new AgentError('busy', 'MirCAD could not take the change now. Nothing was changed. Try again.');
	}
	const tools = next.tools.filter(({ id }) => draft.touched.has(id));
	const created = draft.made.filter(({ id }) => !draft.deleted.some(entry => entry.id === id));
	return {
		applied: !dryRun, version: host.document().version,
		...(created.length ? { created } : {}), ...(draft.deleted.length ? { deleted: draft.deleted } : {}), ...(draft.chosen.length ? { chosen: draft.chosen } : {}),
		...(tools.length ? { tools: tools.map(toolReport) } : {}), ...(made.length ? { setups: made.map(setup => setupReport(setup, next, work.files)) } : {}),
		...(broken.length ? { problems: broken } : {}),
	};
}
