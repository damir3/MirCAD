import type { ConstructionDefinition, ConstructionItem, ConstructionPreview, OwnPoint, SplinePoint, SplineTangent } from './construction';
import type { Point3 } from './modelProtocol';
import type { HistoryDirection } from './projectHistory';

interface DraftState extends Pick<ConstructionDefinition, 'inputs' | 'values' | 'tangents'> {
	points: readonly ConstructionItem[];
	selected: number | undefined;
}

/** A tangent along an edge or to a face, which only its length changes. */
export type BoundTangent = Exclude<SplineTangent, { kind: 'free' }>;
type Unturned<T> = T extends BoundTangent ? Omit<T, 'flip'> : never;

/** A name of the form "Point 3" that no item has. */
export function nextConstructionName(noun: string, items: Iterable<{ name: string }>): string {
	const names = new Set(Array.from(items, ({ name }) => name));
	let suffix = 1;
	while (names.has(`${noun} ${suffix}`)) suffix++;
	return `${noun} ${suffix}`;
}

/** Whether a point of a spline is given by its coordinates, and stands on nothing. */
const isFree = (point: SplinePoint): point is Extract<OwnPoint, { kind: 'position' }> => point.kind === 'position' && !point.plane && !point.offset;

/**
 * A spline while it is drawn or edited. It also changes construction points, which the project gets
 * only with the spline, and takes back its own steps. The definition it is given holds the spline itself.
 */
export class SplineEdit {
	/** Points taken out of the spline, with ids below zero, and moved copies of the project's. */
	private points: readonly ConstructionItem[] = [];
	private nextId = -1;
	/** Whether the last step goes on, as while something is dragged. */
	private going = false;
	private readonly states: Record<HistoryDirection, DraftState[]> = { undo: [], redo: [] };
	/** Which of the spline's points the gizmo moves, and has its handle shown. */
	selected: number | undefined;
	/** Whether the next click binds the tangent of the selected point to an edge or a face. */
	picking = false;

	/** With `adding`, a click puts a point after the last one. */
	constructor(private readonly draft: ConstructionDefinition, public adding: boolean) {}

	/** Which of the spline's points this construction point is. */
	indexOf(id: number): number {
		return this.draft.inputs.findIndex(input => input.kind === 'construction' && input.id === id);
	}

	/** The construction points made or moved with the spline, in its order. */
	changedPoints(): ConstructionItem[] {
		return this.points.filter(({ id }) => this.indexOf(id) >= 0).sort((a, b) => this.indexOf(a.id) - this.indexOf(b.id));
	}

	/** The construction with the points as the spline has them. */
	applied(items: readonly ConstructionItem[]): ConstructionItem[] {
		const changed = this.changedPoints();
		return [...items.map(item => changed.find(({ id }) => id === item.id) ?? item), ...changed.filter(({ id }) => id < 0)];
	}

	select(index: number | undefined): void {
		this.selected = index;
		this.picking = false;
	}

	/** Keeps the spline as it is, for Undo. */
	keep(): void {
		this.going = this.picking = false;
		this.states.undo.push(this.state());
		this.states.redo.length = 0;
	}

	private state(): DraftState {
		const { inputs, values, tangents } = this.draft;
		return { inputs: [...inputs], values: [...values], ...tangents && { tangents: [...tangents] }, points: this.points, selected: this.selected };
	}

	/** Whether there are steps to take back or to do again, in either direction. */
	get changed(): boolean {
		return this.states.undo.length + this.states.redo.length > 0;
	}

	canRestore(direction: HistoryDirection): boolean {
		return this.states[direction].length > 0;
	}

	restore(direction: HistoryDirection): void {
		const state = this.states[direction].pop();
		if (!state) return;
		this.going = this.picking = false;
		this.states[direction === 'undo' ? 'redo' : 'undo'].push(this.state());
		const { inputs, values, tangents, points, selected } = state;
		Object.assign(this.draft, { inputs, values });
		if (tangents) this.draft.tangents = tangents;
		else delete this.draft.tangents;
		this.points = points;
		this.selected = selected;
	}

	/** Takes back the last step for good. */
	discard(): void {
		this.restore('undo');
		this.states.redo.length = 0;
	}

	/** Runs the spline through a point, by default after its last one. */
	addPoint(point: SplinePoint, at = this.draft.inputs.length): void {
		this.keep();
		this.draft.inputs.splice(at, 0, point);
		this.alignTangents(tangents => tangents.splice(at, 0, null));
		this.selected = at;
	}

	/** Makes a point of the spline a construction point, in the same place, for others to use too. */
	extractPoint(index: number, items: readonly ConstructionItem[]): void {
		const input = this.draft.inputs[index] as SplinePoint | undefined;
		if (!input || input.kind === 'construction') return;
		this.keep();
		const { offset, ...anchor } = input;
		const id = this.nextId--;
		const moved = offset || anchor.kind === 'position';
		this.points = [...this.points, { id, name: nextConstructionName('Point', [...items, ...this.changedPoints()]), mode: moved ? 'spacePoint' : 'vertexPoint',
			inputs: [anchor], values: moved ? [...offset ?? [0, 0, 0]] : [0] }];
		this.draft.inputs[index] = { kind: 'construction', id };
	}

	/**
	 * Makes a construction point one of the spline's own, in the same place and on the same geometry. One that
	 * was made with the spline goes, and one of the project stays there. `placed` tells where a point is.
	 */
	embedPoint(index: number, items: readonly ConstructionItem[], placed: (point: SplinePoint) => Point3 | undefined): void {
		const input = this.draft.inputs[index] as SplinePoint | undefined;
		const point = input?.kind === 'construction' && placed(input);
		if (!point) return;
		const all = new Map(this.applied(items).map(item => [item.id, item]));
		// A construction point may stand on another one: the spline takes what the last of them stands on.
		let anchor: SplinePoint | undefined = input;
		while (anchor?.kind === 'construction') anchor = all.get(anchor.id)?.inputs[0] as SplinePoint | undefined;
		const from = anchor && placed(anchor);
		if (!anchor || !from) return;
		this.keep();
		const exact = (value: number) => Math.round(value * 1e6) / 1e6 + 0;
		if (isFree(anchor)) this.draft.inputs[index] = { ...anchor, point: [exact(point[0]), exact(point[1]), exact(point[2])] };
		else {
			const offset: Point3 = [exact(point[0] - from[0]), exact(point[1] - from[1]), exact(point[2] - from[2])];
			this.draft.inputs[index] = offset.some(Boolean) ? { ...anchor, offset } : anchor;
		}
	}

	removePoint(index: number): void {
		this.keep();
		this.draft.inputs.splice(index, 1);
		this.alignTangents(tangents => tangents.splice(index, 1));
		this.selected = this.adding && this.draft.inputs.length ? this.draft.inputs.length - 1 : undefined;
	}

	/** Gives a point another place in the order. */
	reorderPoint(from: number, to: number): void {
		this.keep();
		const { inputs } = this.draft;
		const selected = this.selected === undefined ? undefined : inputs[this.selected];
		inputs.splice(to, 0, ...inputs.splice(from, 1));
		this.alignTangents(tangents => tangents.splice(to, 0, ...tangents.splice(from, 1)));
		this.selected = selected && inputs.indexOf(selected);
	}

	private alignTangents(change: (tangents: NonNullable<ConstructionDefinition['tangents']>) => void): void {
		if (this.draft.tangents) change(this.draft.tangents);
	}

	setClosed(closed: boolean): void {
		if (this.draft.values[0] === Number(closed)) return;
		this.keep();
		this.draft.values = [Number(closed)];
	}

	/**
	 * What a gizmo drags at a point: its coordinates, or how far it is from what it stands on. A
	 * construction point has it only when it is one in space.
	 */
	pointValues(index: number | undefined, items: readonly ConstructionItem[]): Point3 | undefined {
		const input = index === undefined ? undefined : this.draft.inputs[index] as SplinePoint | undefined;
		if (!input) return;
		if (input.kind !== 'construction') return isFree(input) ? input.point : input.offset ?? [0, 0, 0];
		const item = this.applied(items).find(({ id }) => id === input.id);
		return item?.mode === 'spacePoint' ? [item.values[0], item.values[1], item.values[2]] : undefined;
	}

	/** Moves a point to other values. All that comes before `done` is one step. */
	movePoint(index: number, values: Point3, items: readonly ConstructionItem[], done: boolean): void {
		const now = this.pointValues(index, items);
		if (now?.some((value, axis) => value !== values[axis])) {
			this.goOn();
			const { inputs } = this.draft;
			const input = inputs[index] as SplinePoint;
			if (input.kind === 'construction') {
				const item = this.applied(items).find(({ id }) => id === input.id)!;
				this.points = [...this.points.filter(({ id }) => id !== item.id), { ...item, values: [...values] }];
			} else if (isFree(input)) inputs[index] = { ...input, point: [...values] };
			else {
				const { offset: _offset, ...anchor } = input;
				inputs[index] = values.some(Boolean) ? { ...anchor, offset: [...values] } : anchor;
			}
		}
		if (done) this.going = false;
	}

	/** The tangent that a point has of its own. */
	tangent(index: number | undefined): SplineTangent | null {
		return index === undefined ? null : this.draft.tangents?.[index] ?? null;
	}

	/** Gives a point a tangent, or with null leaves it to the spline. All that comes before `done` is one step. */
	setTangent(index: number, tangent: SplineTangent | null, done = true): void {
		if (JSON.stringify(tangent) !== JSON.stringify(this.tangent(index))) {
			this.goOn();
			const tangents = this.draft.inputs.map((_, i) => i === index ? tangent : this.tangent(i));
			if (tangents.some(Boolean)) this.draft.tangents = tangents;
			else delete this.draft.tangents;
		}
		if (done) this.going = false;
	}

	/** Binds the tangent of a point, turned the way the spline would run there by itself, or by its free handle. */
	bindTangent(index: number, tangent: Unturned<BoundTangent>, evaluate: (definition: ConstructionDefinition) => ConstructionPreview | undefined): void {
		const { mode, inputs, values } = this.draft;
		const handleWith = (at: SplineTangent | null) => evaluate({ mode, inputs, values, tangents: inputs.map((_, i) => i === index ? at : null) })?.handles?.[index];
		const now = this.tangent(index), bound: BoundTangent = { ...tangent, flip: false };
		const before = handleWith(now?.kind === 'free' ? now : null), handle = handleWith(bound);
		if (before && handle) {
			const along = before.reduce((sum, value, axis) => sum + value * handle[axis], 0);
			bound.flip = along < -1e-6 * Math.hypot(...before) * Math.hypot(...handle);
		}
		this.setTangent(index, bound);
	}

	/** Starts a step, unless one goes on. */
	private goOn(): void {
		if (!this.going) this.keep();
		this.going = true;
	}
}
