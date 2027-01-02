import { setBlocked } from '../blocked';
import { contentKey } from '../contentKey';
import { mircadIcons } from '../icons';
import { sameEdge, sameFace, type EdgePick, type FacePick } from '../modelProtocol';
import type { PlannedOperation } from './camPlans';
import {
	basesOf, hasHoles, hasWalls, heightNames, isFinish, isPocket, isShape, operationLabels, operationProblem, takeTool, toolFits, type BoreOperation, type CamOperation, type ChamferOperation, type ContourOperation,
	type ContourPick, type DrillCycle, type HeightBase, type HeightName, type FinishOperation, type OperationKind, type ParallelOperation, type PocketOperation,
	type RoughOperation, type WallOperation, type WaterlineOperation,
} from './camOperation';
import { pathMinutes } from './camPaths';
import { timeText, usualMachine, type MachineSpeeds } from './camTime';
import { toolName, type CamTool } from './camTool';
import type { CamPickMode } from './camView';
import type { CamHole } from './partContours';

export interface OperationPanelContext {
	/** The tools of the document, and those of the library with ids below 0. */
	tools: readonly CamTool[];
	/** All holes of the part that the tool can get into. */
	holes: readonly CamHole[];
	/** The face that stands for a hole. */
	holePick(hole: CamHole): FacePick | undefined;
	/** The operation without what is gone from the part, if something is. */
	mended?: CamOperation;
	/** What the operation comes to; absent while the part is built for the first time. */
	planned?: PlannedOperation;
	/** Of the setup's machine. */
	speeds: MachineSpeeds;
	/** Why the operation cannot be saved now, besides what is wrong with it. */
	blocked?: string;
}

export interface OperationPanelCallbacks {
	changed(operation: CamOperation): void;
	/** A click in the view chooses this, or nothing more. */
	pick(mode: CamPickMode | undefined): void;
	/** Work out a toolpath that waits for it, or give it up. */
	calculate(start: boolean): void;
	commit(): void;
	cancel(): void;
}

/** What is being chosen in the view. */
type Picking = 'faces' | 'edges' | 'holes' | HeightName;

interface NumberField {
	name: string;
	label: string;
	unit: string;
	title?: string;
	/** Absent for the fields that every operation has. */
	kinds?: readonly OperationKind[];
	get(operation: CamOperation): number | undefined;
	set(operation: CamOperation, value: number): void;
}

const size = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false });
const shown = (value: number) => String(Math.round(value * 1e4) / 1e4);

const own = <T extends CamOperation>(kind: T['kind'], name: string, label: string, unit: string, get: (operation: T) => number | undefined, set: (operation: T, value: number) => void, title?: string): NumberField => ({
	name, label, unit, title, kinds: [kind], get: operation => operation.kind === kind ? get(operation as T) : undefined, set: (operation, value) => set(operation as T, value),
});
type Contour = ContourOperation;
type Face = Extract<CamOperation, { kind: 'face' }>;
type Drill = Extract<CamOperation, { kind: 'drill' }>;
type Chamfer = ChamferOperation;
type Bore = BoreOperation;
/** A field of both ways to clear a pocket. */
const clearing = (name: string, label: string, unit: string, get: (operation: PocketOperation) => number | undefined, set: (operation: PocketOperation, value: number) => void, title?: string, kinds: readonly PocketOperation['kind'][] = ['pocket', 'adaptive']): NumberField => ({
	name, label, unit, title, kinds, get: operation => isPocket(operation) ? get(operation) : undefined, set: (operation, value) => { if (isPocket(operation)) set(operation, value); },
});

/** A field of both ways to finish a shape. */
const finishing = (name: string, label: string, unit: string, get: (operation: FinishOperation) => number | undefined, set: (operation: FinishOperation, value: number) => void, title?: string): NumberField => ({
	name, label, unit, title, kinds: ['parallel', 'waterline'], get: operation => isFinish(operation) ? get(operation) : undefined, set: (operation, value) => { if (isFinish(operation)) set(operation, value); },
});

const speedFields: NumberField[] = [
	{ name: 'speed', label: 'Spindle Speed', unit: 'rpm', get: ({ speed }) => speed, set: (operation, value) => { operation.speed = value; } },
	{ name: 'cut', label: 'Cutting Feed', unit: 'mm/min', kinds: ['face', 'pocket', 'adaptive', 'contour', 'chamfer', 'bore', 'rough', 'parallel', 'waterline'], get: ({ feeds }) => feeds.cut, set: ({ feeds }, value) => { feeds.cut = value; } },
	{ name: 'ramp', label: 'Ramp Feed', unit: 'mm/min', kinds: ['pocket', 'adaptive', 'contour', 'bore', 'rough'], title: 'On the way down along the contour or a helix', get: ({ feeds }) => feeds.ramp, set: ({ feeds }, value) => { feeds.ramp = value; } },
	{ name: 'plunge', label: 'Plunge Feed', unit: 'mm/min', kinds: ['face', 'pocket', 'adaptive', 'contour', 'chamfer', 'drill', 'rough', 'parallel', 'waterline'], title: 'Straight down', get: ({ feeds }) => feeds.plunge, set: ({ feeds }, value) => { feeds.plunge = value; } },
];
const passFields: NumberField[] = [
	own<Face>('face', 'faceStepover', 'Stepover', 'mm', ({ stepover }) => stepover, (operation, value) => { operation.stepover = value; }, 'How far the passes are from each other'),
	own<Face>('face', 'faceStepdown', 'Stepdown', 'mm', ({ stepdown }) => stepdown, (operation, value) => { operation.stepdown = value; }, 'The deepest that one pass goes'),
	own<Face>('face', 'angle', 'Angle', '°', ({ angle }) => angle, (operation, value) => { operation.angle = value; }, 'The direction of the passes, from X'),
	clearing('pocketStepover', 'Stepover', 'mm', ({ stepover }) => stepover, (operation, value) => { operation.stepover = value; }, 'How far the ways along the walls are from each other, up to half of the tool', ['pocket']),
	clearing('load', 'Load', 'mm', ({ stepover }) => stepover, (operation, value) => { operation.stepover = value; }, 'The thickest layer that the side of the tool takes. In corners it takes less, so that the tool never works harder', ['adaptive']),
	clearing('pocketStepdown', 'Stepdown', 'mm', ({ stepdown }) => stepdown, (operation, value) => { operation.stepdown = value; }, 'The deepest that one pass goes'),
	clearing('pocketLeave', 'Stock to Leave', 'mm', ({ leave }) => leave, (operation, value) => { operation.leave = value; }, 'What stays on the walls for another operation'),
	own<RoughOperation>('rough', 'roughLoad', 'Load', 'mm', ({ stepover }) => stepover, (operation, value) => { operation.stepover = value; }, 'The thickest layer that the side of the tool takes. In corners it takes less, so that the tool never works harder'),
	own<RoughOperation>('rough', 'roughStepdown', 'Stepdown', 'mm', ({ stepdown }) => stepdown, (operation, value) => { operation.stepdown = value; }, 'How far the levels are from each other. Level faces of the part get one of their own'),
	own<RoughOperation>('rough', 'roughLeave', 'Stock to Leave', 'mm', ({ leave }) => leave, (operation, value) => { operation.leave = value; }, 'What stays on the part everywhere, for finishing'),
	finishing('scallop', 'Scallop Height', 'mm', ({ scallop }) => scallop, (operation, value) => { operation.scallop = value; }, 'The highest ridge between two passes of the ball'),
	own<ParallelOperation>('parallel', 'parallelStepover', 'Stepover', 'mm', ({ stepover, scallop }) => scallop === undefined ? stepover : undefined, (operation, value) => { operation.stepover = value; }, 'How far the passes are from each other, seen from above'),
	own<WaterlineOperation>('waterline', 'waterlineStepdown', 'Stepdown', 'mm', ({ stepdown, scallop }) => scallop === undefined ? stepdown : undefined, (operation, value) => { operation.stepdown = value; }, 'How far down each pass is from the one before'),
	own<ParallelOperation>('parallel', 'parallelAngle', 'Angle', '°', ({ angle }) => angle, (operation, value) => { operation.angle = value; }, 'The direction of the passes, from X'),
	own<ParallelOperation>('parallel', 'slopeTo', 'Slopes up to', '°', ({ slope }) => slope, (operation, value) => { operation.slope = value; }, 'Where the part is steeper, Waterline is better. 90 takes all of it'),
	own<WaterlineOperation>('waterline', 'slopeFrom', 'Slopes from', '°', ({ slope }) => slope, (operation, value) => { operation.slope = value; }, 'Where the part is flatter, Parallel is better. Upright walls have 90'),
	finishing('finishLeave', 'Stock to Leave', 'mm', ({ leave }) => leave, (operation, value) => { operation.leave = value; }, 'What stays on the part for another operation'),
	finishing('tolerance', 'Tolerance', 'mm', ({ tolerance }) => tolerance, (operation, value) => { operation.tolerance = value; }, 'How far the lines of the toolpath may be from the part'),
	own<Chamfer>('chamfer', 'chamferWidth', 'Width', 'mm', ({ width }) => width, (operation, value) => { operation.width = value; }, 'Of sharp edges, seen from above. A chamfer that the part has keeps its own'),
	own<Chamfer>('chamfer', 'tipOffset', 'Tip Offset', 'mm', ({ tipOffset }) => tipOffset, (operation, value) => { operation.tipOffset = value; }, 'How far the tip goes below the chamfer, so that the side of the tool cuts'),
	own<Bore>('bore', 'pitch', 'Pitch', 'mm', ({ pitch }) => pitch, (operation, value) => { operation.pitch = value; }, 'How far down each turn goes'),
	own<Bore>('bore', 'boreStepover', 'Stepover', 'mm', ({ stepover }) => stepover, (operation, value) => { operation.stepover = value; }, 'How much wider each way down is than the one before, on each side'),
	own<Bore>('bore', 'open', 'Drilled Before', 'mm', ({ open }) => open, (operation, value) => { operation.open = value; }, 'The diameter that is open already. 0 in full material'),
	own<Bore>('bore', 'boreLeave', 'Stock to Leave', 'mm', ({ leave }) => leave, (operation, value) => { operation.leave = value; }, 'What stays on the walls for another operation'),
	own<Bore>('bore', 'boreThrough', 'Break Through', 'mm', ({ through }) => through, (operation, value) => { operation.through = value; }, 'How far the tool goes out of holes that go through'),
	own<Contour>('contour', 'stepdown', 'Stepdown', 'mm', ({ stepdown }) => stepdown, (operation, value) => { operation.stepdown = value; }, 'The deepest that one pass goes'),
	own<Contour>('contour', 'leave', 'Stock to Leave', 'mm', ({ leave }) => leave, (operation, value) => { operation.leave = value; }, 'What stays on the walls for another operation'),
	own<Drill>('drill', 'peck', 'Peck Depth', 'mm', ({ peck }) => peck, (operation, value) => { operation.peck = value; }),
	own<Drill>('drill', 'through', 'Break Through', 'mm', ({ through }) => through, (operation, value) => { operation.through = value; }, 'How far the full diameter goes out of holes that go through'),
	own<Drill>('drill', 'width', 'Diameter', 'mm', ({ width }) => width, (operation, value) => { operation.width = value; }, 'How wide the countersink is. Without a number, as wide as the one in the part'),
];
const linkFields: NumberField[] = [
	own<Contour>('contour', 'rampAngle', 'Ramp Angle', '°', ({ rampAngle }) => rampAngle, (operation, value) => { operation.rampAngle = value; }, 'The steepest way down'),
	clearing('pocketRamp', 'Ramp Angle', '°', ({ rampAngle }) => rampAngle, (operation, value) => { operation.rampAngle = value; }, 'The steepest way down'),
	own<RoughOperation>('rough', 'roughRamp', 'Ramp Angle', '°', ({ rampAngle }) => rampAngle, (operation, value) => { operation.rampAngle = value; }, 'The steepest way down'),
	own<Chamfer>('chamfer', 'chamferLead', 'Lead Radius', 'mm', ({ lead }) => lead, (operation, value) => { operation.lead = value; }, 'The arcs to the edge and away from it. 0 for none'),
	own<Contour>('contour', 'lead', 'Lead Radius', 'mm', ({ lead }) => lead, (operation, value) => { operation.lead = value; }, 'The arcs to the wall and away from it. 0 for none'),
];
const restFields: NumberField[] = [
	clearing('restLeave', 'Left on Walls', 'mm', ({ rest }) => rest?.leave, ({ rest }, value) => { if (rest) rest.leave = value; }, 'The stock that the earlier tool left on the walls'),
];
const tabFields: NumberField[] = [
	own<Contour>('contour', 'tabCount', 'Count', '', ({ tabs }) => tabs?.count, ({ tabs }, value) => {
		if (!tabs) return;
		tabs.count = value;
		// Those that were moved are not as many any more.
		delete tabs.places;
	}, 'How many on each closed contour'),
	own<Contour>('contour', 'tabWidth', 'Width', 'mm', ({ tabs }) => tabs?.width, ({ tabs }, value) => { if (tabs) tabs.width = value; }),
	own<Contour>('contour', 'tabHeight', 'Height', 'mm', ({ tabs }) => tabs?.height, ({ tabs }, value) => { if (tabs) tabs.height = value; }, 'From the bottom of the cut'),
];
const heightFields: NumberField[] = heightNames.map(name => ({
	name: `${name}Offset`, label: '', unit: 'mm', get: ({ heights }) => heights[name].offset, set: ({ heights }, value) => { heights[name].offset = value; },
}));
const allFields = [...speedFields, ...heightFields, ...passFields, ...linkFields, ...restFields, ...tabFields];

const heightLabels: Record<HeightName, [label: string, title: string]> = {
	clearance: ['Clearance', 'Where the tool moves between places far apart'], retract: ['Retract', 'Where the tool goes up to between cuts'],
	top: ['Top', 'Where the cut starts'], bottom: ['Bottom', 'Where the cut ends'],
};
const travelBases: readonly HeightBase[] = ['stockTop', 'stockBottom', 'modelTop', 'modelBottom', 'face'];
const baseLabel = (base: HeightBase, kind: OperationKind, name: HeightName): string => ({
	stockTop: 'Stock Top', stockBottom: 'Stock Bottom', modelTop: 'Part Top', modelBottom: 'Part Bottom', walls: kind === 'pocket' || kind === 'adaptive' ? 'Pocket Floor' : 'End of Walls', face: 'Face…',
	chosen: kind === 'drill' || kind === 'bore' ? name === 'top' ? 'Hole Top' : 'Hole Bottom' : kind === 'contour' ? 'Contour' : 'Chosen Edges',
} satisfies Record<HeightBase, string>)[base];
const cycleLabels: Record<DrillCycle, [label: string, title: string]> = {
	drill: ['Drill', 'Down in one go'], peck: ['Peck', 'Out of the hole after each peck, for deep holes'], chip: ['Break Chips', 'A little up after each peck'],
	tap: ['Tap', 'In and out at the pitch of the tap'], sink: ['Countersink', 'As deep as its diameter needs'],
};

const numberRow = ({ name, label, unit, title }: NumberField) => `
	<label class="inspector-param-row" data-row="${name}"${title ? ` title="${title}"` : ''}>
		<span class="inspector-param-label">${label}</span>
		<span class="inspector-value-group mircad-unit-input"><input class="mircad-field" data-number="${name}" type="number" step="any" required>${unit ? `<span>${unit}</span>` : ''}</span>
	</label>`;
const pickRow = (name: Picking, label: string, title: string) => `
	<div class="inspector-param-row" data-row="${name}" title="${title}">
		<span class="inspector-param-label">${label}</span>
		<span class="mircad-profile-picker">
			<button class="mircad-pick-btn mircad-profile-status empty" data-pick="${name}" type="button" aria-pressed="false">Select</button>
			<button class="cam-clear" data-clear="${name}" type="button" title="Clear" aria-label="Clear ${label}">×</button>
		</span>
	</div>`;
const option = (value: string, label: string, title = '') => `<option value="${value}"${title ? ` title="${title}"` : ''}>${label}</option>`;

/** Other contours than before: tabs are kept by the number of their contour, so those that were moved mean nothing now. */
function dropPicks(operation: WallOperation, left: ContourPick[]): void {
	operation.geometry = left;
	if (operation.kind === 'contour') delete operation.tabs?.places;
}

const samePick = (a: FacePick, b: FacePick) => a.body === b.body && sameFace(a.face, b.face);
const isHeight = (picking: Picking | undefined): picking is HeightName => heightNames.includes(picking as HeightName);

/** The form of an operation: it edits a copy, and tells every change of it. */
export class OperationPanel {
	readonly form = document.createElement('form');
	private operation: CamOperation | undefined;
	private picking: Picking | undefined;
	/** The user chose the tool, so that the holes do not. */
	private ownTool = false;
	private readonly rows = new Map<string, HTMLElement>();
	private readonly numbers = new Map<string, { field: NumberField; input: HTMLInputElement }>();
	private readonly icon: HTMLElement;
	private readonly title: HTMLElement;
	private readonly name: HTMLInputElement;
	private readonly tool: HTMLSelectElement;
	private readonly outline: HTMLInputElement;
	private readonly flip: HTMLInputElement;
	private readonly groups: HTMLElement;
	private readonly bases = new Map<HeightName, HTMLSelectElement>();
	private readonly oneWay: HTMLInputElement;
	private readonly direction: HTMLSelectElement;
	private readonly cycle: HTMLSelectElement;
	private readonly entry: HTMLSelectElement;
	private readonly tabs: HTMLInputElement;
	private readonly rest: HTMLSelectElement;
	private readonly spacing: HTMLSelectElement;
	private readonly calculate: HTMLButtonElement;
	private readonly resetTabs: HTMLButtonElement;
	private readonly result: HTMLElement;
	private readonly status: HTMLElement;
	private readonly ok: HTMLButtonElement;
	private context: OperationPanelContext = { tools: [], holes: [], holePick: () => undefined, speeds: usualMachine };
	private toolOptions = '';

	constructor(private readonly callbacks: OperationPanelCallbacks) {
		this.form.className = 'inspector-card manufacture-only cam-setup cam-operation';
		this.form.hidden = true;
		this.form.noValidate = true;
		this.form.innerHTML = `
			<h2 class="inspector-card-title"><span class="mircad-icon" data-icon></span><span data-title></span></h2>
			<label class="inspector-param-row"><span class="inspector-param-label">Name</span>
				<input class="mircad-field" data-name type="text" maxlength="80" autocomplete="off" spellcheck="false"></label>
			<label class="inspector-param-row"><span class="inspector-param-label">Tool</span><select class="mircad-field" data-tool-select></select></label>
			${speedFields.map(numberRow).join('')}
			<section data-row="geometry">
				<h3 class="assembly-subtitle">Geometry</h3>
				<label class="inspector-param-row" data-row="outline" title="What the whole part covers, seen from above"><span class="inspector-param-label">Part Outline</span><input data-outline type="checkbox"></label>
				${pickRow('faces', 'Faces', 'Flat faces: the floors of pockets, or what to go around')}
				${pickRow('edges', 'Edges', 'A click takes the whole loop, with Shift only one edge')}
				<label class="inspector-param-row" data-row="flip" title="Cut on the other side of the contour"><span class="inspector-param-label">Flip Side</span><input data-flip type="checkbox"></label>
				${pickRow('holes', 'Holes', 'Click holes in the view, or choose them by size')}
				<div class="inspector-param-row" data-row="missing"><span class="inspector-param-label">Missing</span>
					<button class="btn-header" type="button" data-drop title="Leave out what is gone from the part">Drop Missing</button></div>
				<div class="cam-bodies" data-row="groups"></div>
			</section>
			<h3 class="assembly-subtitle">Heights</h3>
			${heightNames.map((name, index) => `
			<div class="inspector-param-row cam-height" data-row="${name}" title="${heightLabels[name][1]}"><span class="inspector-param-label">${heightLabels[name][0]}</span>
				<select class="mircad-field" data-base="${name}" aria-label="${heightLabels[name][0]} from"></select>
				<span class="inspector-value-group mircad-unit-input"><input class="mircad-field" data-number="${heightFields[index].name}" type="number" step="any" required aria-label="${heightLabels[name][0]} offset"><span>mm</span></span>
			</div>`).join('')}
			<section>
				<h3 class="assembly-subtitle">Passes</h3>
				<label class="inspector-param-row" data-row="cycle"><span class="inspector-param-label">Cycle</span><select class="mircad-field" data-cycle>
					${Object.entries(cycleLabels).map(([value, [label, title]]) => option(value, label, title)).join('')}</select></label>
				<label class="inspector-param-row" data-row="spacing" title="What says how far the passes are from each other"><span class="inspector-param-label">Spacing by</span><select class="mircad-field" data-spacing>
					${option('scallop', 'Scallop Height')}${option('distance', 'Distance')}</select></label>
				${passFields.map(numberRow).join('')}
				<label class="inspector-param-row" data-row="oneWay" title="Cut every pass in the same direction"><span class="inspector-param-label">One Way</span><input data-one-way type="checkbox"></label>
				<label class="inspector-param-row" data-row="direction"><span class="inspector-param-label">Direction</span><select class="mircad-field" data-direction>
					${option('climb', 'Climb')}${option('conventional', 'Conventional')}</select></label>
			</section>
			<section data-row="rest">
				<h3 class="assembly-subtitle">Rest</h3>
				<label class="inspector-param-row" title="Cut only what this tool of the document could not reach before"><span class="inspector-param-label">After Tool</span><select class="mircad-field" data-rest></select></label>
				${restFields.map(numberRow).join('')}
			</section>
			<section data-row="linking">
				<h3 class="assembly-subtitle">Entry and Leads</h3>
				<label class="inspector-param-row" data-row="entry"><span class="inspector-param-label">Entry</span><select class="mircad-field" data-entry>
					${option('helix', 'Helix')}${option('ramp', 'Ramp along Walls')}${option('plunge', 'Plunge')}</select></label>
				${linkFields.map(numberRow).join('')}
			</section>
			<section data-row="tabs">
				<h3 class="assembly-subtitle">Tabs</h3>
				<label class="inspector-param-row" title="Bridges that hold the part in the stock"><span class="inspector-param-label">Leave Tabs</span><input data-tabs type="checkbox"></label>
				${tabFields.map(numberRow).join('')}
				<div class="inspector-param-row" data-row="tabPlaces"><span class="inspector-param-label">Places</span><button class="btn-header" type="button" data-reset-tabs>Spread Evenly</button></div>
			</section>
			<p class="mircad-hint" data-result></p>
			<button class="btn-header cam-calculate" type="button" data-calculate></button>
			<p class="mircad-hint cam-problem" data-status role="status"></p>
			<div class="mircad-inspector-actions">
				<button class="btn-header primary" type="submit">OK</button>
				<button class="btn-header" type="button" data-tool-cancel>Cancel</button>
			</div>`;
		const find = <T extends HTMLElement>(selector: string) => this.form.querySelector<T>(selector)!;
		this.icon = find('[data-icon]');
		this.title = find('[data-title]');
		this.name = find('[data-name]');
		this.tool = find('[data-tool-select]');
		this.outline = find('[data-outline]');
		this.flip = find('[data-flip]');
		this.groups = find('[data-row="groups"]');
		this.oneWay = find('[data-one-way]');
		this.direction = find('[data-direction]');
		this.cycle = find('[data-cycle]');
		this.entry = find('[data-entry]');
		this.tabs = find('[data-tabs]');
		this.rest = find('[data-rest]');
		this.spacing = find('[data-spacing]');
		this.calculate = find('[data-calculate]');
		this.resetTabs = find('[data-reset-tabs]');
		this.result = find('[data-result]');
		this.status = find('[data-status]');
		this.ok = find('[type="submit"]');
		for (const row of Array.from(this.form.querySelectorAll<HTMLElement>('[data-row]'))) this.rows.set(row.dataset.row!, row);
		for (const field of allFields) {
			const input = find<HTMLInputElement>(`[data-number="${field.name}"]`);
			this.numbers.set(field.name, { field, input });
			const read = () => this.change(operation => {
				if (input.value !== '' && Number.isFinite(input.valueAsNumber)) field.set(operation, input.valueAsNumber);
				// Only the diameter of a countersink may be left to the part.
				else if (operation.kind === 'drill' && field.name === 'width' && !input.validity.badInput) delete operation.width;
			});
			input.addEventListener('input', read);
			input.addEventListener('change', read);
		}
		const contour = (change: (operation: ContourOperation) => void) => this.change(operation => { if (operation.kind === 'contour') change(operation); });
		this.name.oninput = () => this.change(operation => { operation.name = this.name.value; });
		this.tool.onchange = () => {
			this.ownTool = true;
			const tool = this.context.tools.find(({ id }) => id === Number(this.tool.value));
			if (tool) this.change(operation => takeTool(operation, tool));
		};
		const walls = (change: (operation: WallOperation) => void) => this.change(operation => { if (hasWalls(operation)) change(operation); });
		this.rest.onchange = () => this.change(operation => {
			if (!isPocket(operation) && !isShape(operation)) return;
			if (!this.rest.value) delete operation.rest;
			else if (isPocket(operation)) operation.rest = { tool: Number(this.rest.value), leave: operation.rest?.leave ?? 0 };
			else operation.rest = { tool: Number(this.rest.value) };
		});
		this.spacing.onchange = () => this.change(operation => {
			if (!isFinish(operation)) return;
			if (this.spacing.value === 'scallop') operation.scallop = 0.01;
			else delete operation.scallop;
		});
		this.calculate.onclick = () => this.callbacks.calculate(this.context.planned?.path?.state !== 'making');
		this.outline.onchange = () => walls(operation => {
			if (this.outline.checked) operation.geometry.push({ kind: 'outline' });
			else dropPicks(operation, operation.geometry.filter(({ kind }) => kind !== 'outline'));
		});
		this.flip.onchange = () => this.change(operation => { if ('flip' in operation) operation.flip = this.flip.checked; });
		for (const name of heightNames) {
			const select = find<HTMLSelectElement>(`[data-base="${name}"]`);
			this.bases.set(name, select);
			select.onchange = () => {
				const from = select.value as HeightBase;
				if (from === 'face') return this.setPicking(name);
				this.change(({ heights }) => { heights[name] = { from, offset: heights[name].offset }; });
				if (this.picking === name) this.stopPicking();
			};
		}
		this.oneWay.onchange = () => this.change(operation => { if ('oneWay' in operation) operation.oneWay = this.oneWay.checked; });
		this.direction.onchange = () => this.change(operation => { if ('climb' in operation) operation.climb = this.direction.value === 'climb'; });
		this.cycle.onchange = () => this.change(operation => { if (operation.kind === 'drill') operation.cycle = this.cycle.value as DrillCycle; });
		this.entry.onchange = () => this.change(operation => { if ('entry' in operation) operation.entry = this.entry.value as ContourOperation['entry']; });
		this.tabs.onchange = () => contour(operation => {
			const diameter = this.context.tools.find(({ id }) => id === operation.tool)?.diameter ?? 6;
			if (this.tabs.checked) operation.tabs = { count: 4, width: Math.max(2, Math.round(diameter)), height: 2 };
			else delete operation.tabs;
		});
		find<HTMLButtonElement>('[data-drop]').onclick = () => {
			const { mended } = this.context;
			if (mended) this.callbacks.changed(mended);
		};
		this.resetTabs.onclick = () => contour(operation => { delete operation.tabs?.places; });
		for (const button of Array.from(this.form.querySelectorAll<HTMLButtonElement>('[data-pick]'))) {
			const picking = button.dataset.pick as Picking;
			button.onclick = () => this.setPicking(this.picking === picking ? undefined : picking);
		}
		for (const button of Array.from(this.form.querySelectorAll<HTMLButtonElement>('[data-clear]'))) {
			button.onclick = () => this.change(operation => {
				if (hasHoles(operation)) operation.holes = [];
				if (isFinish(operation)) operation.faces = [];
				if (!hasWalls(operation)) return;
				const kind = button.dataset.clear === 'faces' ? 'face' : 'edges';
				dropPicks(operation, operation.geometry.filter(pick => pick.kind !== kind));
			});
		}
		this.form.onsubmit = event => {
			event.preventDefault();
			if (!this.ok.disabled) this.callbacks.commit();
		};
		find<HTMLButtonElement>('[data-tool-cancel]').onclick = () => this.callbacks.cancel();
	}

	/** What a click in the view chooses now, in words. */
	get prompt(): string | undefined {
		const { picking } = this;
		if (isHeight(picking)) return `Pick the level face that the ${picking} height is measured from.`;
		return picking && { faces: this.operation && isFinish(this.operation) ? 'Click the faces to finish. Without any, the whole part is finished.' : this.operation && isPocket(this.operation) ? 'Click the floors of pockets. For a window, choose its edges.' : 'Click level faces to cut along their borders.', edges: 'Click edges to cut along. Shift takes one edge, not the whole loop.', holes: 'Click the holes.' }[picking];
	}

	/** A single choice is made in the view, which Escape gives up. */
	get choosingHeight(): boolean {
		return isHeight(this.picking);
	}

	open(operation: CamOperation, title: string, icon: string, editing: boolean): void {
		this.operation = operation;
		this.ownTool = editing;
		this.title.textContent = title;
		this.icon.innerHTML = icon;
		this.toolOptions = '';
		this.form.hidden = false;
		for (const { field, input } of this.numbers.values()) {
			input.value = '';
			const row = this.rows.get(field.name);
			if (row) row.hidden = field.kinds !== undefined && !field.kinds.includes(operation.kind);
		}
		const walls: readonly OperationKind[] = ['pocket', 'adaptive', 'contour', 'chamfer'], pockets: readonly OperationKind[] = ['pocket', 'adaptive'], finishes: readonly OperationKind[] = ['parallel', 'waterline'];
		for (const [row, kinds] of [['outline', ['contour', 'chamfer']], ['faces', [...walls, ...finishes]], ['edges', walls], ['flip', ['contour', 'chamfer']], ['linking', [...walls, 'rough']], ['tabs', ['contour']],
			['entry', ['pocket', 'contour']], ['rest', [...pockets, 'rough', ...finishes]], ['direction', [...walls, 'bore', 'rough', 'waterline']], ['holes', ['drill', 'bore']], ['groups', ['drill', 'bore']], ['cycle', ['drill']],
			['oneWay', ['face', 'parallel']], ['spacing', finishes]] as const) this.rows.get(row)!.hidden = !(kinds as readonly OperationKind[]).includes(operation.kind);
		// How deep a chamfer goes is in its width.
		this.rows.get('bottom')!.hidden = operation.kind === 'chamfer';
		// A finished part starts at its own top.
		this.rows.get('top')!.hidden = isFinish(operation);
		this.rows.get('geometry')!.hidden = operation.kind === 'face' || operation.kind === 'rough';
		this.rows.get('faces')!.title = isFinish(operation) ? 'Finish only these faces. Without any, the whole part' : 'Flat faces: the floors of pockets, or what to go around';
		for (const [name, select] of this.bases) {
			const bases = name === 'clearance' || name === 'retract' ? travelBases : basesOf[operation.kind].filter(base => base !== 'walls' || name === 'bottom');
			select.innerHTML = bases.map(base => option(base, baseLabel(base, operation.kind, name))).join('');
		}
		this.setPicking(this.usualPicking());
	}

	close(): void {
		this.operation = undefined;
		this.form.hidden = true;
		this.setPicking(undefined);
	}

	pickFace(face: FacePick): void {
		const { picking } = this;
		if (isHeight(picking)) {
			this.change(({ heights }) => { heights[picking] = { from: 'face', offset: heights[picking].from === 'face' ? heights[picking].offset : 0, ...face }; });
			this.stopPicking();
			return;
		}
		this.change(operation => {
			if (isFinish(operation)) {
				const there = operation.faces.findIndex(pick => samePick(pick, face));
				if (there >= 0) operation.faces.splice(there, 1);
				else operation.faces.push(face);
			}
			if (!hasWalls(operation)) return;
			const there = operation.geometry.findIndex(pick => pick.kind === 'face' && samePick(pick, face));
			if (there >= 0) dropPicks(operation, operation.geometry.toSpliced(there, 1));
			else operation.geometry.push({ kind: 'face', ...face });
		});
	}

	/** Take edges, or leave them out if all of them are taken. */
	pickEdges(edges: EdgePick[]): void {
		const same = (a: EdgePick, b: EdgePick) => a.body === b.body && sameEdge(a.edge, b.edge);
		this.change(operation => {
			if (!hasWalls(operation)) return;
			const taken = operation.geometry.flatMap(pick => pick.kind === 'edges' ? pick.edges : []);
			const known = edges.every(edge => taken.some(other => same(edge, other)));
			const left = operation.geometry.flatMap((pick): ContourPick[] => {
				if (pick.kind !== 'edges') return [pick];
				const rest = pick.edges.filter(edge => !edges.some(other => same(edge, other)));
				return rest.length ? [{ ...pick, edges: rest }] : [];
			});
			const last = left.at(-1);
			if (!known && !taken.some(edge => edges.some(other => same(edge, other))) && edges.length > 1) operation.geometry.push({ kind: 'edges', edges });
			else {
				// Single edges that go on from each other are one contour.
				if (!known && edges.length === 1 && last?.kind === 'edges') last.edges = [...last.edges, ...edges];
				else if (!known) left.push({ kind: 'edges', edges });
				dropPicks(operation, left);
			}
		});
	}

	pickHole(hole: CamHole): void {
		this.takeHoles([hole], undefined);
	}

	moveTab(wall: number, tab: number, at: number): void {
		const path = this.context.planned?.path, walls = this.context.planned?.planned.walls.length ?? 0;
		this.change(operation => {
			if (operation.kind !== 'contour' || !operation.tabs || wall >= walls) return;
			const places = Array.from({ length: walls }, (_, index) => operation.tabs!.places?.[index] ?? null);
			// The first one that moves fixes the others of its contour where they are.
			const own = places[wall] ?? (path?.state === 'ready' ? path.path.tabs.filter(other => other.wall === wall).map(other => operation.flip ? 1 - other.at : other.at) : []);
			if (tab >= own.length) return;
			places[wall] = own.map((place, index) => index === tab ? Math.round(at * 1e6) / 1e6 : place);
			operation.tabs.places = places;
		});
	}

	/** Give up choosing a height; what was chosen before stays. */
	stopPicking(): void {
		this.setPicking(this.operation && this.usualPicking());
	}

	private usualPicking(): Picking | undefined {
		const { operation } = this;
		if (!operation) return undefined;
		if (hasHoles(operation)) return 'holes';
		if (!hasWalls(operation)) return undefined;
		// A pocket is known by its floor, most other walls by their edges.
		const has = (wanted: ContourPick['kind']) => operation.geometry.some(({ kind }) => kind === wanted);
		return has('face') || (isPocket(operation) && !has('edges')) ? 'faces' : 'edges';
	}

	private setPicking(picking: Picking | undefined): void {
		this.picking = picking;
		this.callbacks.pick(picking === undefined ? undefined : picking === 'edges' ? 'edge' : picking === 'holes' ? 'hole' : picking === 'faces' && this.operation && isFinish(this.operation) ? 'anyFace' : 'level');
		if (this.operation) this.sync(this.operation, this.context);
	}

	private change(change: (operation: CamOperation) => void): void {
		if (!this.operation) return;
		const next = structuredClone(this.operation);
		change(next);
		this.operation = next;
		this.callbacks.changed(next);
	}

	/** Take holes or leave them; without `taken`, turn each around. */
	private takeHoles(holes: readonly CamHole[], taken: boolean | undefined): void {
		this.change(operation => {
			if (!hasHoles(operation)) return;
			const first = !operation.holes.length;
			for (const hole of holes) {
				const pick = this.context.holePick(hole);
				if (!pick) continue;
				const there = operation.holes.filter(other => this.holeOf(other) === hole);
				if (taken ?? !there.length) {
					if (!there.length) operation.holes.push(pick);
				} else operation.holes = operation.holes.filter(other => !there.includes(other));
			}
			if (!first || this.ownTool || !operation.holes.length) return;
			// Start with the drill of the first holes, or the largest one that fits them.
			const diameter = holes[0].diameter;
			if (operation.kind === 'bore') {
				const now = this.context.tools.find(({ id }) => id === operation.tool);
				if (now && now.diameter < diameter * 0.9) return;
				const mill = this.context.tools.filter(({ kind, diameter: own }) => kind === 'flat' && own < diameter * 0.9).sort((a, b) => b.diameter - a.diameter || b.id - a.id)[0];
				if (mill) takeTool(operation, mill);
				return;
			}
			const drill = this.context.tools.filter(({ kind, diameter: own }) => kind === 'drill' && own <= diameter + 0.01).sort((a, b) => b.diameter - a.diameter || b.id - a.id)[0];
			if (drill && drill.id !== operation.tool) takeTool(operation, drill);
			const deepest = Math.max(...holes.map(({ top, tip }) => top - tip));
			if (operation.cycle === 'drill' && deepest > 3 * diameter) operation.cycle = 'peck';
		});
	}

	private holeOf(pick: FacePick): CamHole | undefined {
		return this.context.holes.find(hole => {
			const own = this.context.holePick(hole);
			return own !== undefined && samePick(own, pick);
		});
	}

	/** Show an operation and what it comes to. A field that is typed in keeps what it has. */
	sync(operation: CamOperation, context: OperationPanelContext): void {
		this.operation = operation;
		this.context = context;
		if (document.activeElement !== this.name) this.name.value = operation.name;
		this.syncTools(operation);
		this.rows.get('missing')!.hidden = !context.mended;
		for (const { field, input } of this.numbers.values()) {
			const value = field.get(operation);
			if (document.activeElement !== input) input.value = value === undefined ? '' : shown(value);
		}
		for (const [name, select] of this.bases) select.value = this.picking === name ? 'face' : operation.heights[name].from;
		if ('oneWay' in operation) this.oneWay.checked = operation.oneWay;
		if ('climb' in operation) this.direction.value = operation.climb ? 'climb' : 'conventional';
		if ('entry' in operation) this.entry.value = operation.entry;
		if (hasWalls(operation)) {
			const faces = operation.geometry.filter(({ kind }) => kind === 'face').length;
			const edges = operation.geometry.reduce((sum, pick) => sum + (pick.kind === 'edges' ? pick.edges.length : 0), 0);
			this.outline.checked = operation.geometry.some(({ kind }) => kind === 'outline');
			this.flip.checked = 'flip' in operation && operation.flip;
			this.syncPick('faces', faces, 'face');
			this.syncPick('edges', edges, 'edge');
		}
		if (isPocket(operation)) {
			const plunges = operation.kind === 'pocket' && operation.entry === 'plunge';
			this.rows.get('pocketRamp')!.hidden = plunges;
			this.rows.get('ramp')!.hidden = plunges;
			this.syncRest(operation);
			this.rows.get('restLeave')!.hidden = !operation.rest;
		}
		if (isShape(operation)) this.syncRest(operation);
		if (isFinish(operation)) {
			const even = operation.scallop === undefined;
			this.syncPick('faces', operation.faces.length, 'face', 'Whole Part');
			// Only a ball leaves the same ridges on every slope.
			this.rows.get('spacing')!.hidden = even && context.tools.find(({ id }) => id === operation.tool)?.kind !== 'ball';
			this.spacing.value = even ? 'distance' : 'scallop';
			this.rows.get('scallop')!.hidden = even;
			this.rows.get(operation.kind === 'parallel' ? 'parallelStepover' : 'waterlineStepdown')!.hidden = !even;
		}
		if (operation.kind === 'contour') {
			this.rows.get('rampAngle')!.hidden = operation.entry === 'plunge';
			this.rows.get('ramp')!.hidden = operation.entry === 'plunge';
			this.tabs.checked = operation.tabs !== undefined;
			for (const { name } of tabFields) this.rows.get(name)!.hidden = !operation.tabs;
			this.rows.get('tabPlaces')!.hidden = !operation.tabs?.places?.some(Boolean);
		}
		if (hasHoles(operation)) {
			this.syncPick('holes', operation.holes.length, 'hole');
			this.syncGroups();
		}
		if (operation.kind === 'drill') {
			const { cycle } = operation;
			this.cycle.value = cycle;
			this.rows.get('peck')!.hidden = cycle !== 'peck' && cycle !== 'chip';
			this.rows.get('through')!.hidden = cycle === 'sink';
			this.rows.get('width')!.hidden = cycle !== 'sink';
			this.numbers.get('width')!.input.placeholder = 'As in part';
			this.numbers.get('width')!.input.required = false;
			// The pitch and the speed of a tap make its feed.
			this.rows.get('plunge')!.hidden = cycle === 'tap';
		}
		this.syncStatus();
	}

	private syncTools(operation: CamOperation): void {
		const fits = this.context.tools.filter(({ kind, id }) => toolFits[operation.kind].includes(kind) || id === operation.tool);
		const key = contentKey([fits, operation.tool]);
		if (key !== this.toolOptions) {
			this.toolOptions = key;
			const group = (label: string, tools: readonly CamTool[], number: boolean) => {
				const options = document.createElement('optgroup');
				options.label = label;
				options.append(...tools.map(tool => {
					const entry = document.createElement('option');
					entry.value = String(tool.id);
					entry.textContent = number ? `T${tool.number} ${toolName(tool)}` : toolName(tool);
					return entry;
				}));
				return tools.length ? [options] : [];
			};
			this.tool.replaceChildren(...group('Document', fits.filter(({ id }) => id > 0), true), ...group('Library', fits.filter(({ id }) => id < 0), false));
		}
		this.tool.value = String(operation.tool);
	}

	/** The tools of the document that a smaller one can come after. */
	private syncRest({ kind: operation, tool, rest }: PocketOperation | RoughOperation | FinishOperation): void {
		const { tools } = this.context, own = tools.find(({ id }) => id === tool), finish = operation === 'parallel' || operation === 'waterline';
		const wider = tools.filter(({ id, kind, diameter }) => id === rest?.tool || (id > 0 && (kind === 'flat' || kind === 'bull' || (kind === 'ball' && finish)) && diameter > (own?.diameter ?? 0)));
		this.rest.replaceChildren(...[undefined, ...wider].map(entry => {
			const made = document.createElement('option');
			made.value = entry ? String(entry.id) : '';
			made.textContent = entry ? `T${entry.number} ${toolName(entry)}` : finish ? 'None: finish everything' : 'None: clear everything';
			return made;
		}));
		this.rest.value = rest ? String(rest.tool) : '';
	}

	private syncPick(name: Picking, count: number, noun: string, none = 'Select'): void {
		const button = this.form.querySelector<HTMLButtonElement>(`[data-pick="${name}"]`)!;
		button.setAttribute('aria-pressed', String(this.picking === name));
		button.classList.toggle('empty', !count);
		button.textContent = count ? `${count} ${noun}${count === 1 ? '' : 's'}` : this.picking === name ? `Pick ${noun}s…` : none;
		this.form.querySelector<HTMLButtonElement>(`[data-clear="${name}"]`)!.hidden = !count;
	}

	/** The holes of the part by size, to take all that are alike at once. */
	private syncGroups(): void {
		const { operation } = this;
		if (!operation || !hasHoles(operation)) return;
		const chosen = new Set(operation.holes.map(pick => this.holeOf(pick)));
		const groups = new Map<string, CamHole[]>();
		for (const hole of [...this.context.holes].sort((a, b) => a.diameter - b.diameter)) {
			const depth = hole.through ? 'through' : `${size.format(Math.round((hole.top - hole.tip) * 100) / 100)} mm deep`;
			const label = `Ø${size.format(Math.round(hole.diameter * 100) / 100)} ${depth}${hole.sink ? ', countersunk' : ''}`;
			groups.set(label, [...groups.get(label) ?? [], hole]);
		}
		const focused = (document.activeElement as HTMLElement | null)?.dataset?.group;
		this.groups.hidden = !groups.size;
		this.groups.replaceChildren(...[...groups].map(([label, holes]) => {
			const row = document.createElement('label');
			row.className = 'inspector-param-row';
			const text = document.createElement('span');
			text.className = 'inspector-param-label';
			text.textContent = `${label} (${holes.length})`;
			const box = document.createElement('input');
			box.type = 'checkbox';
			box.dataset.group = label;
			const count = holes.filter(hole => chosen.has(hole)).length;
			box.checked = count === holes.length;
			box.indeterminate = count > 0 && count < holes.length;
			box.onchange = () => this.takeHoles(holes, box.checked);
			row.append(text, box);
			return row;
		}));
		if (focused) Array.from(this.groups.querySelectorAll<HTMLInputElement>('[data-group]')).find(box => box.dataset.group === focused)?.focus();
	}

	private syncStatus(): void {
		const { operation, context: { planned, blocked } } = this;
		if (!operation) return;
		const empty = [...this.numbers.values()].some(({ field, input }) => {
			const row = this.rows.get(field.name);
			return !row?.closest('[hidden]') && field.get(operation) !== undefined && (input.value === '' || input.validity.badInput);
		});
		const unpicked = isHeight(this.picking) && operation.heights[this.picking].from !== 'face' ? 'Pick the face, or choose another height.' : undefined;
		const wrong = !operation.name.trim() ? 'Name the operation.' : empty ? 'Enter all numbers.' : operationProblem(operation);
		const path = planned?.path;
		const problem = wrong ?? planned?.planned.problems[0] ?? (path?.state === 'failed' ? path.problem : undefined);
		const notes = [...planned?.planned.notes ?? [], ...path?.state === 'ready' ? path.path.notes : []];
		this.status.textContent = problem ?? (notes.join(' ') || blocked || '');
		this.status.classList.toggle('cam-note', problem === undefined);
		this.result.textContent = problem ? '' : path?.state === 'ready' ? pathText(path.path.length, pathMinutes(path.path, this.context.speeds)) : path?.state === 'waiting' ? 'No toolpath yet.' : path ? 'Making the toolpath…' : '';
		this.calculate.hidden = !isShape(operation) || problem !== undefined || !path || path.state === 'ready';
		this.calculate.textContent = path?.state === 'making' ? 'Stop Calculating' : 'Calculate Toolpath';
		setBlocked(this.ok, problem ?? unpicked ?? blocked);
	}
}

/** Such as "1240 mm of cutting, about 3 min." */
export function pathText(length: number, minutes: number): string {
	return `${Math.round(length)} mm of cutting, about ${timeText(minutes * 60)}.`;
}

export const newOperationTitle = (kind: OperationKind) => `New ${operationLabels[kind]}`;
export const operationIcon = (kind: OperationKind): string => ({
	face: mircadIcons.camFace, pocket: mircadIcons.camPocket, adaptive: mircadIcons.camAdaptive, contour: mircadIcons.camContour, chamfer: mircadIcons.camChamfer,
	drill: mircadIcons.camDrill, bore: mircadIcons.camBore, rough: mircadIcons.camRough, parallel: mircadIcons.camParallel, waterline: mircadIcons.camWaterline,
})[kind];
