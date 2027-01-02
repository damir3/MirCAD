import { setBlocked } from '../blocked';
import { segmented, type SegmentedControl } from '../dom';
import { mircadIcons } from '../icons';
import { stockProblem, workOffsets, type AxisDirection, type BoxPoint, type CamFrame, type CamSetup, type CamStock } from './camData';
import type { CamMachine } from './camMachine';
import type { CamPickMode } from './camView';
import { fillMachines, machineChoices } from './machineDialog';
import { axisLabels, boxSize, sideNames, sizeText, stockText, type SetupGeometry } from './setupGeometry';

export interface SetupPanelContext {
	parts: readonly { id: number; name: string }[];
	/** The solids of the setup's part, in order. */
	bodies: readonly { id: number; name: string }[];
	/** What the setup comes to; absent while the part is built for the first time. */
	geometry?: SetupGeometry;
	/** Why the setup cannot be saved now, besides what is wrong in the fields. */
	blocked?: string;
}

export interface SetupPanelCallbacks {
	changed(setup: CamSetup): void;
	/** A click in the view chooses this, or nothing more. */
	pick(mode: CamPickMode | undefined): void;
	commit(): void;
	cancel(): void;
	/** Open the dialog of the machines. */
	editMachines(machine: CamMachine | undefined): void;
}

const numberField = (name: string, label: string, title = '') => `
	<label class="inspector-param-row" data-row="${name}"${title ? ` title="${title}"` : ''}>
		<span class="inspector-param-label">${label}</span>
		<span class="inspector-value-group mircad-unit-input">
			<input class="mircad-field" data-number="${name}" type="number" step="any" min="0" required>
			<span>mm</span>
		</span>
	</label>`;
const pickField = (name: string, label: string, hint: string) => `
	<div class="inspector-param-row" data-row="${name}">
		<span class="inspector-param-label">${label}</span>
		<span class="mircad-profile-picker">
			<button class="mircad-pick-btn mircad-profile-status empty" data-pick="${name}" type="button" aria-label="${hint}" title="${hint}" aria-pressed="false">Select</button>
		</span>
	</div>`;

const boxPlaces = ([1, 0, -1] as const).flatMap(y => ([-1, 0, 1] as const).map(x => [x, y] as const));

/** The form of a setup: it edits a copy, and tells every change of it. */
export class SetupPanel {
	readonly form = document.createElement('form');
	private setup: CamSetup | undefined;
	private pick: CamPickMode | undefined;
	private readonly rows = new Map<string, HTMLElement>();
	private readonly numbers = new Map<string, HTMLInputElement>();
	private readonly title: HTMLElement;
	private readonly name: HTMLInputElement;
	private readonly part: HTMLSelectElement;
	private readonly bodiesMode: SegmentedControl<'all' | 'chosen'>;
	private readonly bodies: HTMLElement;
	private readonly fixtures: HTMLElement;
	private readonly stock: HTMLSelectElement;
	private readonly stockBody: HTMLSelectElement;
	private readonly up: HTMLSelectElement;
	private readonly flip: HTMLInputElement;
	private readonly turn: HTMLSelectElement;
	private readonly origin: HTMLSelectElement;
	private readonly places: HTMLElement;
	private readonly height: HTMLSelectElement;
	private readonly offset: HTMLSelectElement;
	private readonly machine: HTMLSelectElement;
	private machines: CamMachine[] = [];
	private readonly size: HTMLElement;
	private readonly status: HTMLElement;
	private readonly ok: HTMLButtonElement;
	private context: SetupPanelContext = { parts: [], bodies: [] };

	constructor(private readonly callbacks: SetupPanelCallbacks) {
		this.form.className = 'inspector-card manufacture-only cam-setup';
		this.form.hidden = true;
		this.form.noValidate = true;
		this.form.innerHTML = `
			<h2 class="inspector-card-title"><span class="mircad-icon">${mircadIcons.camSetup}</span><span data-title></span></h2>
			<label class="inspector-param-row"><span class="inspector-param-label">Name</span>
				<input class="mircad-field" data-name type="text" maxlength="80" autocomplete="off" spellcheck="false"></label>
			<label class="inspector-param-row" data-row="part"><span class="inspector-param-label">Part</span><select class="mircad-field" data-part></select></label>
			<div class="inspector-param-row"><span class="inspector-param-label">Bodies</span>
				<div class="mircad-segmented" data-bodies-mode role="group" aria-label="Bodies">
					<button class="mircad-seg-btn active" type="button" data-value="all" title="All solids of the part, also those added later">All Solids</button>
					<button class="mircad-seg-btn" type="button" data-value="chosen" title="Choose them in the list or in the view">Selected</button>
				</div></div>
			<div class="cam-bodies" data-row="bodies"></div>
			<h3 class="assembly-subtitle">Stock</h3>
			<label class="inspector-param-row"><span class="inspector-param-label">Shape</span>
				<select class="mircad-field" data-stock>
					<option value="box">Box around Part</option><option value="block">Block by Size</option>
					<option value="cylinder">Cylinder</option><option value="body">Body of Part</option>
				</select></label>
			${numberField('side', 'Sides', 'How much stock is left around the part')}
			${numberField('x', 'Size X')}${numberField('y', 'Size Y')}${numberField('z', 'Size Z')}
			${numberField('diameter', 'Diameter')}${numberField('height', 'Height')}
			${numberField('top', 'Above Part', 'How much stock is over the part')}
			${numberField('bottom', 'Below Part', 'How much stock is under the part')}
			<label class="inspector-param-row" data-row="stockBody"><span class="inspector-param-label">Body</span><select class="mircad-field" data-stock-body></select></label>
			<div data-row="fixtures">
				<h3 class="assembly-subtitle" title="Bodies that stand around the part, such as the jaws of a vise. The simulation finds where the tool hits them.">Fixtures</h3>
				<div class="cam-bodies" data-fixtures></div>
			</div>
			<h3 class="assembly-subtitle">Orientation</h3>
			<label class="inspector-param-row"><span class="inspector-param-label">Tool Axis</span><select class="mircad-field" data-up>
				${Object.entries(axisLabels).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}<option value="face">Out of Face</option></select></label>
			${pickField('face', 'Face', 'Choose the flat face that looks at the spindle')}
			<label class="inspector-param-row" data-row="flip"><span class="inspector-param-label">Flip</span><input data-flip type="checkbox"></label>
			<label class="inspector-param-row"><span class="inspector-param-label">Turn X and Y</span><select class="mircad-field" data-turn>
				<option value="0">0°</option><option value="90">90°</option><option value="180">180°</option><option value="270">270°</option></select></label>
			<h3 class="assembly-subtitle">Program Zero</h3>
			<label class="inspector-param-row"><span class="inspector-param-label">Origin</span><select class="mircad-field" data-origin>
				<option value="stock">Stock Box</option><option value="model">Part Box</option><option value="point">Point on Part</option></select></label>
			<div class="inspector-param-row cam-places-row" data-row="places"><span class="inspector-param-label">Position</span>
				<div class="cam-places" role="group" aria-label="Position in the box, seen from above">${boxPlaces.map(([x, y]) => `
					<button type="button" data-place="${x},${y}" title="${sideNames.y[y]} ${sideNames.x[x]}" aria-label="${sideNames.y[y]} ${sideNames.x[x]}" aria-pressed="false"></button>`).join('')}
				</div></div>
			<label class="inspector-param-row" data-row="level"><span class="inspector-param-label">Z Level</span><select class="mircad-field" data-height>
				<option value="1">Top</option><option value="0">Middle</option><option value="-1">Bottom</option></select></label>
			${pickField('point', 'Point', 'Choose a corner, a center or a middle on the part')}
			<label class="inspector-param-row"><span class="inspector-param-label">Work Offset</span><select class="mircad-field" data-offset>
				${workOffsets.map(code => `<option value="${code}">G${code}</option>`).join('')}</select></label>
			<h3 class="assembly-subtitle">Machine</h3>
			<div class="inspector-param-row"><span class="inspector-param-label">Machine</span>
				<span class="cam-machine-choice"><select class="mircad-field" data-machine aria-label="Machine"></select>
					<button class="btn-param-action" type="button" data-edit-machine title="Edit the machines of this browser">Edit…</button></span></div>
			<p class="mircad-hint" data-size></p>
			<p class="mircad-hint cam-problem" data-status role="status"></p>
			<div class="mircad-inspector-actions">
				<button class="btn-header primary" type="submit">OK</button>
				<button class="btn-header" type="button" data-tool-cancel>Cancel</button>
			</div>`;
		const find = <T extends HTMLElement>(selector: string) => this.form.querySelector<T>(selector)!;
		this.title = find('[data-title]');
		this.name = find('[data-name]');
		this.part = find('[data-part]');
		this.bodiesMode = segmented<'all' | 'chosen'>(find('[data-bodies-mode]'));
		this.bodies = find('[data-row="bodies"]');
		this.fixtures = find('[data-fixtures]');
		this.stock = find('[data-stock]');
		this.stockBody = find('[data-stock-body]');
		this.up = find('[data-up]');
		this.flip = find('[data-flip]');
		this.turn = find('[data-turn]');
		this.origin = find('[data-origin]');
		this.places = find('.cam-places');
		this.height = find('[data-height]');
		this.offset = find('[data-offset]');
		this.machine = find('[data-machine]');
		this.size = find('[data-size]');
		this.status = find('[data-status]');
		this.ok = find('[type="submit"]');
		for (const row of Array.from(this.form.querySelectorAll<HTMLElement>('[data-row]'))) this.rows.set(row.dataset.row!, row);
		for (const field of Array.from(this.form.querySelectorAll<HTMLInputElement>('[data-number]'))) {
			this.numbers.set(field.dataset.number!, field);
			field.addEventListener('input', () => this.readNumbers());
			field.addEventListener('change', () => this.readNumbers());
		}
		this.name.oninput = () => this.change(setup => { setup.name = this.name.value; });
		this.part.onchange = () => this.change(setup => {
			setup.part = Number(this.part.value);
			// What was chosen on the other part means nothing here.
			setup.bodies = 'all';
			setup.fixtures = [];
			if (setup.stock.kind === 'body') setup.stock = { kind: 'box', side: 1, top: 1, bottom: 0 };
			if (setup.frame.up.kind === 'face') setup.frame.up = { kind: 'axis', axis: '+z' };
			delete setup.frame.flip;
			if (setup.frame.origin.kind === 'point') setup.frame.origin = { kind: 'box', of: 'stock', at: [-1, -1, 1] };
			this.setPick(undefined);
		});
		this.bodiesMode.onchange = () => {
			this.change(setup => {
				setup.bodies = this.bodiesMode.value === 'all' ? 'all' : this.context.geometry?.bodies.slice() ?? this.context.bodies.map(({ id }) => id);
			});
			this.setPick(this.bodiesMode.value === 'chosen' ? 'body' : undefined);
		};
		this.stock.onchange = () => this.change(setup => { setup.stock = this.startingStock(this.stock.value as CamStock['kind']); });
		this.stockBody.onchange = () => this.change(setup => { setup.stock = { kind: 'body', body: Number(this.stockBody.value) }; });
		this.up.onchange = () => {
			if (this.up.value === 'face') return this.setPick('face');
			this.change(({ frame }) => {
				frame.up = { kind: 'axis', axis: this.up.value as AxisDirection };
				delete frame.flip;
			});
			if (this.pick === 'face') this.setPick(undefined);
		};
		this.flip.onchange = () => this.change(({ frame }) => {
			if (this.flip.checked) frame.flip = true;
			else delete frame.flip;
		});
		this.turn.onchange = () => this.change(({ frame }) => { frame.turn = Number(this.turn.value) as CamFrame['turn']; });
		this.origin.onchange = () => {
			const { value } = this.origin;
			if (value === 'point') return this.setPick('point');
			this.change(({ frame }) => {
				frame.origin = { kind: 'box', of: value as 'stock' | 'model', at: frame.origin.kind === 'box' ? frame.origin.at : [-1, -1, 1] };
			});
			if (this.pick === 'point') this.setPick(undefined);
		};
		const moveOrigin = (change: (at: BoxPoint) => void) => this.change(({ frame: { origin } }) => { if (origin.kind === 'box') change(origin.at); });
		for (const button of Array.from(this.places.querySelectorAll<HTMLButtonElement>('button'))) {
			const [x, y] = button.dataset.place!.split(',').map(Number) as [BoxPoint[0], BoxPoint[1]];
			button.onclick = () => moveOrigin(at => { [at[0], at[1]] = [x, y]; });
		}
		this.height.onchange = () => moveOrigin(at => { at[2] = Number(this.height.value) as BoxPoint[2]; });
		this.offset.onchange = () => this.change(setup => { setup.offset = Number(this.offset.value); });
		this.machine.onchange = () => this.change(setup => { setup.machine = structuredClone(this.machines[Number(this.machine.value)]); });
		find<HTMLButtonElement>('[data-edit-machine]').onclick = () => this.callbacks.editMachines(this.setup?.machine);
		for (const button of Array.from(this.form.querySelectorAll<HTMLButtonElement>('[data-pick]'))) {
			const mode = button.dataset.pick as CamPickMode;
			button.onclick = () => this.setPick(this.pick === mode ? undefined : mode);
		}
		this.form.onsubmit = event => {
			event.preventDefault();
			if (!this.ok.disabled) this.callbacks.commit();
		};
		find<HTMLButtonElement>('[data-tool-cancel]').onclick = () => this.callbacks.cancel();
	}

	open(setup: CamSetup, title: string): void {
		this.setup = setup;
		this.title.textContent = title;
		this.form.hidden = false;
		for (const field of this.numbers.values()) field.value = '';
		this.setPick(setup.bodies === 'all' ? undefined : 'body');
	}

	close(): void {
		this.setup = undefined;
		this.form.hidden = true;
		this.setPick(undefined);
	}

	/** A click in the view chose something; the next one chooses nothing, unless it is of bodies. */
	picked(change: (setup: CamSetup) => void): void {
		const mode = this.pick;
		this.change(change);
		if (mode !== 'body') this.stopPicking();
	}

	/** Give up choosing a face or a point; what was chosen before stays. */
	stopPicking(): void {
		this.setPick(this.setup && this.setup.bodies !== 'all' ? 'body' : undefined);
	}

	private setPick(mode: CamPickMode | undefined): void {
		this.pick = mode;
		this.callbacks.pick(mode);
		if (this.setup) this.sync(this.setup, this.context);
	}

	private change(change: (setup: CamSetup) => void): void {
		if (!this.setup) return;
		const next = structuredClone(this.setup);
		change(next);
		this.setup = next;
		this.callbacks.changed(next);
	}

	/** A stock of another shape, as large as the one that was there needs to be. */
	private startingStock(kind: CamStock['kind']): CamStock {
		const size = this.context.geometry?.model ? boxSize(this.context.geometry.model) : [10, 10, 10] as const;
		const round = (value: number) => Math.ceil(value - 1e-6);
		switch (kind) {
			case 'box': return { kind, side: 1, top: 1, bottom: 0 };
			case 'block': return { kind, x: round(size[0] + 2), y: round(size[1] + 2), z: round(size[2] + 1), top: 1 };
			case 'cylinder': return { kind, diameter: round(Math.hypot(size[0], size[1]) + 2), height: round(size[2] + 1), top: 1 };
			case 'body': {
				const made = this.setup?.bodies;
				const free = this.context.bodies.find(({ id }) => made !== 'all' && !made?.includes(id)) ?? this.context.bodies.at(-1);
				return free ? { kind, body: free.id } : { kind: 'box', side: 1, top: 1, bottom: 0 };
			}
		}
	}

	private readNumbers(): void {
		this.change(({ stock }) => {
			for (const key of Object.keys(stock)) {
				const field = this.numbers.get(key);
				if (field && field.value !== '' && Number.isFinite(field.valueAsNumber)) (stock as unknown as Record<string, number>)[key] = field.valueAsNumber;
			}
		});
	}

	/** Show a setup and what it comes to. A field that is typed in keeps what it has. */
	sync(setup: CamSetup, context: SetupPanelContext): void {
		this.setup = setup;
		this.context = context;
		const { stock, frame } = setup;
		const options = (items: readonly { id: number; name: string }[]) => items.map(({ id, name }) => {
			const option = document.createElement('option');
			option.value = String(id);
			option.textContent = name;
			return option;
		});
		if (document.activeElement !== this.name) this.name.value = setup.name;
		this.part.replaceChildren(...options(context.parts));
		this.part.value = String(setup.part);
		this.rows.get('part')!.hidden = context.parts.length < 2;
		this.bodiesMode.value = setup.bodies === 'all' ? 'all' : 'chosen';
		this.syncBodies(setup);
		this.stock.value = stock.kind;
		for (const [name, field] of this.numbers) {
			const value = (stock as unknown as Record<string, number | undefined>)[name];
			this.rows.get(name)!.hidden = value === undefined;
			if (value !== undefined && document.activeElement !== field) field.value = String(Math.round(value * 1e4) / 1e4);
		}
		this.rows.get('stockBody')!.hidden = stock.kind !== 'body';
		this.stockBody.replaceChildren(...options(context.bodies));
		if (stock.kind === 'body') this.stockBody.value = String(stock.body);
		const byFace = frame.up.kind === 'face' || this.pick === 'face';
		this.up.value = byFace ? 'face' : frame.up.kind === 'axis' ? frame.up.axis : 'face';
		this.rows.get('face')!.hidden = !byFace;
		this.rows.get('flip')!.hidden = frame.up.kind !== 'face';
		this.flip.checked = frame.flip === true;
		this.turn.value = String(frame.turn);
		const byPoint = frame.origin.kind === 'point' || this.pick === 'point';
		this.origin.value = byPoint ? 'point' : frame.origin.kind === 'box' ? frame.origin.of : 'point';
		this.rows.get('point')!.hidden = !byPoint;
		this.rows.get('places')!.hidden = this.rows.get('level')!.hidden = byPoint;
		if (frame.origin.kind === 'box') {
			const { at } = frame.origin;
			for (const button of Array.from(this.places.querySelectorAll<HTMLButtonElement>('button'))) {
				button.setAttribute('aria-pressed', String(button.dataset.place === `${at[0]},${at[1]}`));
			}
			this.height.value = String(at[2]);
		}
		this.syncPick('face', frame.up.kind === 'face' ? '1 face' : undefined, 'Pick a face');
		this.syncPick('point', frame.origin.kind === 'point' ? '1 point' : undefined, 'Pick a point');
		this.offset.value = String(setup.offset);
		this.machines = machineChoices(setup.machine);
		fillMachines(this.machine, setup.machine, this.machines);
		this.syncStatus();
	}

	private syncPick(name: 'face' | 'point', chosen: string | undefined, hint: string): void {
		const button = this.form.querySelector<HTMLButtonElement>(`[data-pick="${name}"]`)!;
		const picking = this.pick === name;
		button.setAttribute('aria-pressed', String(picking));
		button.classList.toggle('empty', !chosen);
		button.textContent = picking ? `${hint}…` : chosen ?? 'Select';
	}

	private syncBodies(setup: CamSetup): void {
		const stock = setup.stock.kind === 'body' ? setup.stock.body : undefined;
		this.bodies.hidden = setup.bodies === 'all';
		this.bodyList(this.bodies, this.context.bodies, setup.bodies === 'all' ? [] : setup.bodies, (next, ids, added) => {
			next.bodies = ids;
			next.fixtures = next.fixtures.filter(id => id !== added);
		});
		// With one body there is nothing to hold it.
		const others = this.context.bodies.filter(({ id }) => id !== stock);
		this.rows.get('fixtures')!.hidden = others.length < 2 && !setup.fixtures.length;
		this.bodyList(this.fixtures, others, setup.fixtures, (next, ids, added) => {
			next.fixtures = ids;
			if (next.bodies !== 'all') next.bodies = next.bodies.filter(id => id !== added);
		});
	}

	/** Checkboxes of bodies. `change` gets what is chosen after a click, and what came with it. */
	private bodyList(list: HTMLElement, bodies: SetupPanelContext['bodies'], chosen: readonly number[], change: (setup: CamSetup, ids: number[], added: number | undefined) => void): void {
		const active = document.activeElement as HTMLElement | null;
		const focused = list.contains(active) ? active?.dataset.body : undefined;
		list.replaceChildren(...bodies.map(({ id, name }) => {
			const row = document.createElement('label');
			row.className = 'inspector-param-row';
			const label = document.createElement('span');
			label.className = 'inspector-param-label';
			label.textContent = name;
			const box = document.createElement('input');
			box.type = 'checkbox';
			box.checked = chosen.includes(id);
			box.dataset.body = String(id);
			box.onchange = () => this.change(next => change(next, box.checked ? [...chosen, id] : chosen.filter(other => other !== id), box.checked ? id : undefined));
			row.append(label, box);
			return row;
		}));
		if (focused) list.querySelector<HTMLInputElement>(`[data-body="${focused}"]`)?.focus();
	}

	private syncStatus(): void {
		const { setup, context: { geometry, blocked } } = this;
		if (!setup) return;
		const typed = Object.keys(setup.stock).some(key => {
			const field = this.numbers.get(key);
			return field !== undefined && (field.value === '' || field.validity.badInput);
		});
		// The list says face or point, but the setup still has what was there before.
		const unpicked = this.pick === 'face' && setup.frame.up.kind !== 'face' ? 'Pick the face, or choose another tool axis.'
			: this.pick === 'point' && setup.frame.origin.kind !== 'point' ? 'Pick the point, or choose another origin.' : undefined;
		const wrong = !setup.name.trim() ? 'Name the setup.' : typed ? 'Enter the sizes of the stock.' : stockProblem(setup.stock) ?? unpicked;
		// A part that does not fit its stock is the user's to judge; without a part or a stock there is no setup.
		const lacking = geometry && !geometry.stock ? geometry.problems[0] : undefined;
		// The status line already asks for the face or the point.
		this.status.textContent = (wrong === unpicked ? undefined : wrong) ?? geometry?.problems.join(' ') ?? blocked ?? '';
		this.size.textContent = geometry?.stock && geometry.model ? `Part ${sizeText(boxSize(geometry.model))}. Stock ${stockText(geometry.stock)}.` : '';
		setBlocked(this.ok, wrong ?? blocked ?? lacking);
	}
}
