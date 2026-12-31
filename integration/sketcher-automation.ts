import { projectionGeometry, solveLinkedSketch } from './mircad-projection';
import type { GeoCurve } from './math/intersection';
import type { SketchSnapshot } from './model/history';
import { allowsDimensionValue } from './model/dimensionValue';
import type { SketchDocument } from './model/sketch';
import type { IConstraint } from './solver/types';
import type {
	Coordinates, Point2, SketchBuildInput, SketchBuildReport, SketchCommands, SketchConstraintCommand, SketchCurveCommand, SketchValue,
} from './mircad-protocol';

/** A dimension's value: its number now, and its expression if it was given as text. */
interface Amount {
	value: number;
	expression?: string;
	/** The expression has parameters in it. */
	follows?: boolean;
}

type Fields = Record<string, unknown>;
type Target = { kind: 'point' | 'line' | 'circle' | 'curve'; id: string };

const near = 1e-6;
const maxPolygonSides = 200;
const curveKinds = ['point', 'line', 'polyline', 'rect', 'circle', 'arc', 'slot', 'polygon', 'ellipse', 'spline'] as const;
type CurveKind = typeof curveKinds[number];
const sides = ['bottom', 'right', 'top', 'left'] as const;
const corners = ['bottomLeft', 'bottomRight', 'topRight', 'topLeft'] as const;

const empty = (): SketchSnapshot => ({ points: [], lines: [], circles: [], arcs: [], ellipses: [], ellipticalArcs: [], splines: [], constraints: [], idCounter: 0 });
const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);
const atOrigin = ({ x, y }: Point2) => Math.abs(x) <= near && Math.abs(y) <= near;
const degrees = (value: number) => value * Math.PI / 180;

/** Draws a sketch from an agent's commands. Every error says which of them is wrong. */
class SketchBuilder {
	readonly names = new Map<string, Target>();
	readonly notes: string[] = [];
	private readonly sketch: SketchDocument;
	/** Points by where they were put: those given at one place are one point. */
	private readonly placed = new Map<string, string>();
	/** What each command made, by the name it reports as. */
	private readonly made: { name: string; ids: string[] }[] = [];
	private readonly constraintNames = new Map<string, string>();

	constructor(sketch: SketchDocument, names: Readonly<Record<string, string>> = {}) {
		this.sketch = sketch;
		for (const [name, id] of Object.entries(names)) {
			if (sketch.constraints.has(id)) this.constraintNames.set(name, id);
			else if (sketch.getPrimitive(id)) this.names.set(name, this.find(id));
		}
		for (const point of sketch.points.values()) {
			if (!sketch.isSplineHandlePoint(point.id)) this.placed.set(this.place(point, this.follows(point.id)), point.id);
		}
	}

	run({ remove = [], set = [], geometry = [], constraints = [] }: SketchCommands): void {
		remove.forEach((id, index) => this.step('remove', index, () => this.remove(id)));
		set.forEach(({ id, expression }, index) => this.step('set', index, () => this.setDimension(id, expression)));
		if (geometry.length) {
			const { sketch } = this;
			const before = new Set(sketch.constraints.keys());
			let expected = new Set<string>();
			// What goes with a curve, such as the level sides of a rectangle, holds as it is drawn: solving once is enough.
			sketch.withDeferredSolve(() => {
				geometry.forEach((command, index) => this.step('geometry', index, () => this.draw(command)));
				expected = new Set(sketch.constraints.keys());
			});
			const lost = [...expected].filter(id => !before.has(id) && !sketch.constraints.has(id));
			if (lost.length) throw new Error('The curves cannot be drawn like this together: their sizes and positions contradict each other.');
			this.checkSolved();
		}
		constraints.forEach((command, index) => this.step('constraints', index, () => this.constrain(command)));
		this.checkSolved();
	}

	report(): SketchBuildReport {
		const { sketch } = this;
		const result = sketch.lastSolverResult;
		const held = result?.constrainedParams ?? new Set<string>();
		const moves = (id: string) => {
			const primitive = sketch.getPrimitive(id);
			if (!primitive) return false;
			const points = primitive.type === 'point' ? [id] : primitive.getPointIds(sketch);
			const parameters = points.flatMap(point => sketch.getPoint(point)?.fixed ? [] : [`${point}.x`, `${point}.y`]);
			if (primitive.type === 'circle' || primitive.type === 'arc') parameters.push(`${id}.r`);
			return parameters.some(parameter => !held.has(parameter));
		};
		const named = new Set(this.made.flatMap(({ ids }) => ids));
		const others = [...sketch.getCurvePrimitives()].filter(({ id }) => !named.has(id) && !sketch.isSplineHandleLine(id));
		return {
			names: Object.fromEntries([...[...this.names].map(([name, { id }]) => [name, id]), ...this.constraintNames]
				.filter(([, id]) => sketch.constraints.has(id) || sketch.getPrimitive(id))),
			degreesOfFreedom: result?.degreesOfFreedom ?? 0,
			free: result?.degreesOfFreedom ? [
				...this.made.filter(({ ids }) => ids.some(moves)).map(({ name }) => name),
				...others.filter(({ id }) => moves(id)).map(({ id }) => id),
			] : [],
			notes: this.notes,
		};
	}

	/** Runs a command, and says in its error which it was. */
	private step(list: keyof SketchCommands, index: number, run: () => void): void {
		try {
			run();
		} catch (error) {
			throw new Error(`${list}[${index}]: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private checkSolved(): void {
		const status = this.sketch.lastSolverResult?.status;
		if (status === 'OVER_CONSTRAINED' || status === 'MAX_ITERATIONS') throw new Error('The constraints of the sketch contradict each other.');
	}

	/** The place of a point, as a key. One that only expressions bring to the origin now is not the one that is held there. */
	private place({ x, y }: Point2, moves = false): string {
		return `${Math.round(x / near)},${Math.round(y / near)}${moves && atOrigin({ x, y }) ? ',moves' : ''}`;
	}

	/** Whether an expression holds the point at a distance from an axis. */
	private follows(id: string): boolean {
		return (['x', 'y'] as const).some(axis => Boolean(this.sketch.getPointToAxisConstraint(id, axis)?.expression));
	}

	private amount(value: unknown, what: string): Amount {
		if (typeof value === 'number' && Number.isFinite(value)) return { value };
		if (typeof value !== 'string') throw new Error(`${what} is a number, or an expression as text.`);
		const text = value.trim();
		const result = this.sketch.evaluateExpression(text);
		if (!result.isValid || result.value === undefined || !Number.isFinite(result.value)) throw new Error(`${what}: ${result.error ?? 'the expression has no value'} in "${text}".`);
		return { value: result.value, expression: text, ...(result.referencedVars.length ? { follows: true } : {}) };
	}

	private size(value: unknown, what: string): Amount {
		const amount = this.amount(value, what);
		if (!(amount.value > near)) throw new Error(`${what} is more than zero, not ${amount.value}.`);
		return amount;
	}

	private number(value: unknown, what: string): number {
		if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${what} is a number.`);
		return value;
	}

	private flag(value: unknown, what: string): boolean {
		if (value !== undefined && typeof value !== 'boolean') throw new Error(`${what} is true or false.`);
		return value === true;
	}

	private only(value: Fields, known: readonly string[], what: string): void {
		const other = Object.keys(value).find(key => !known.includes(key));
		if (other !== undefined) throw new Error(`${what} has no "${other}". It has: ${known.join(', ')}.`);
	}

	/** The point or curve a name or an ID stands for, or the start, end or center of that curve. */
	private find(ref: unknown): Target {
		if (typeof ref !== 'string' || !ref) throw new Error('Refer to points and curves by name, such as "base.start".');
		if (ref === 'origin') return { kind: 'point', id: 'origin' };
		if (ref === 'x' || ref === 'y') return { kind: 'line', id: `axis_${ref}` };
		const named = this.names.get(ref);
		if (named) return named;
		const { sketch } = this;
		const primitive = sketch.getPrimitive(ref);
		if (primitive) {
			const { type } = primitive;
			return { kind: type === 'point' || type === 'line' ? type : type === 'circle' || type === 'arc' ? 'circle' : 'curve', id: ref };
		}
		const dot = ref.lastIndexOf('.');
		const end = ref.slice(dot + 1);
		if (dot > 0 && (end === 'start' || end === 'end' || end === 'center')) {
			const { id } = this.find(ref.slice(0, dot));
			const point = this.pointOf(id, end);
			if (point) return { kind: 'point', id: point };
			throw new Error(`"${ref.slice(0, dot)}" has no ${end}.`);
		}
		const parts = [...this.names.keys()].filter(name => name.startsWith(`${ref}.`));
		if (parts.length) throw new Error(`"${ref}" is several curves. Name one of them: ${parts.slice(0, 12).join(', ')}.`);
		throw new Error(`There is no "${ref}" in the sketch. Names from an earlier edit are not kept: use the IDs from its answer, or from get_document with items.`);
	}

	private pointOf(id: string, end: 'start' | 'end' | 'center'): string | undefined {
		const { sketch } = this;
		const line = sketch.getLine(id);
		if (line) return end === 'start' ? line.p1Id : end === 'end' ? line.p2Id : undefined;
		const arc = sketch.arcs.get(id) ?? sketch.ellipticalArcs.get(id);
		if (arc) return end === 'start' ? arc.startPointId : end === 'end' ? arc.endPointId : arc.centerId;
		const spline = sketch.splines.get(id);
		if (spline) return end === 'start' ? spline.pointIds[0] : end === 'end' ? spline.pointIds[spline.pointIds.length - 1] : undefined;
		return end === 'center' ? (sketch.circles.get(id) ?? sketch.ellipses.get(id))?.centerId : undefined;
	}

	private name(name: string | undefined, target: Target): void {
		if (name === undefined) return;
		if (this.names.has(name) || this.constraintNames.has(name) || this.sketch.getPrimitive(name)) throw new Error(`There is a "${name}" already.`);
		this.names.set(name, target);
	}

	private readName(value: unknown): string | undefined {
		if (value === undefined) return;
		if (typeof value !== 'string' || !/^[A-Za-z_]\w*$/.test(value)) throw new Error('as is a name of letters, digits and _.');
		if (['origin', 'x', 'y'].includes(value)) throw new Error(`"${value}" is the sketch's own. Choose another name.`);
		return value;
	}

	/** A point where the curve is drawn. Expressions keep it at their distance from the axes, and 0,0 on the origin. */
	private point(value: unknown, what: string): string {
		if (typeof value === 'string') {
			const { kind, id } = this.find(value);
			if (kind !== 'point') throw new Error(`${what}: "${value}" is a curve. Name one of its points, such as "${value}.start".`);
			// The origin is not a point that curves can hold on to.
			return id === 'origin' ? this.pointAt(0, 0) : id;
		}
		if (!Array.isArray(value) || value.length !== 2) throw new Error(`${what} is [x, y], or the name of a point.`);
		const [x, y] = [this.amount(value[0], `${what}, x`), this.amount(value[1], `${what}, y`)];
		const id = this.pointAt(x.value, y.value, Boolean(x.follows || y.follows));
		this.followAxis(id, 'horizontal', x);
		this.followAxis(id, 'vertical', y);
		return id;
	}

	private followAxis(id: string, orientation: 'horizontal' | 'vertical', { value, expression, follows }: Amount): void {
		if (expression === undefined || !follows && Math.abs(value) <= near) return;
		// A dimension that is there already may have the point on the other side of its axis now.
		const held = this.sketch.getDistanceConstraint('origin', id, orientation);
		const side = held?.side ?? (value < 0 ? -1 : 1);
		const dimension = held ?? this.sketch.addOriginDistanceConstraint(id, Math.abs(value), orientation);
		if (dimension) this.write(dimension, side < 0 ? `-(${expression})` : expression);
	}

	private pointAt(x: number, y: number, moves = false): string {
		const { sketch } = this;
		const key = this.place({ x, y }, moves);
		const existing = this.placed.get(key);
		if (existing !== undefined && sketch.points.has(existing)) return existing;
		const { id } = sketch.addPoint({ x, y });
		this.placed.set(key, id);
		if (atOrigin({ x, y }) && !moves) sketch.addOriginCoincidentConstraint(id);
		return id;
	}

	private at(id: string): Point2 {
		return this.sketch.getPoint(id)!;
	}

	private line(from: string, to: string, construction: boolean): string {
		if (from === to) throw new Error('A line needs two different points.');
		return this.sketch.addLine(from, to, construction ? 'construction' : 'solid').id;
	}

	private draw(command: SketchCurveCommand): void {
		if (!isFields(command)) throw new Error(`A curve is an object with one of: ${curveKinds.join(', ')}.`);
		const fields = command as Fields;
		this.only(fields, ['as', 'construction', ...curveKinds], 'A curve');
		const kinds = curveKinds.filter(kind => kind in fields);
		if (kinds.length !== 1) throw new Error(`Give one of: ${curveKinds.join(', ')}.`);
		const [kind] = kinds;
		const as = this.readName(fields.as);
		const construction = this.flag(fields.construction, 'construction');
		const shape = fields[kind];
		if (kind !== 'point' && !isFields(shape)) throw new Error(`${kind} is an object.`);
		const parts = this.drawShape(kind, shape as Fields, construction);
		const single = parts.length === 1 && parts[0][0] === '';
		for (const [part, target] of parts) this.name(as && (single ? as : `${as}.${part}`), target);
		this.made.push({ name: as ?? parts[0][1].id, ids: parts.map(([, { id }]) => id) });
	}

	/** Draws a shape. Gives its parts by their names in it; a shape of one curve has the name to itself. */
	private drawShape(kind: CurveKind, shape: Fields, construction: boolean): [string, Target][] {
		const { sketch } = this;
		const type = construction ? 'construction' as const : 'solid' as const;
		const line = (id: string): Target => ({ kind: 'line', id });
		const circle = (id: string): Target => ({ kind: 'circle', id });
		switch (kind) {
			case 'point': return [['', { kind: 'point', id: this.point(shape, 'point') }]];
			case 'line': {
				this.only(shape, ['from', 'to'], 'A line');
				return [['', line(this.line(this.point(shape.from, 'from'), this.point(shape.to, 'to'), construction))]];
			}
			case 'polyline': {
				this.only(shape, ['points', 'closed'], 'A polyline');
				const points = this.points(shape.points);
				if (this.flag(shape.closed, 'closed') && points[0] !== points[points.length - 1]) points.push(points[0]);
				return points.slice(1).map((point, index) => [String(index + 1), line(this.line(points[index], point, construction))]);
			}
			case 'rect': return this.rect(shape, construction);
			case 'circle': {
				this.only(shape, ['center', 'radius', 'diameter'], 'A circle');
				const across = 'diameter' in shape;
				if (across === ('radius' in shape)) throw new Error('A circle has a radius or a diameter.');
				const { value, expression } = across ? this.size(shape.diameter, 'diameter') : this.size(shape.radius, 'radius');
				const radius = across ? value / 2 : value;
				const { id } = sketch.addCircle(this.point(shape.center, 'center'), radius, type);
				if (expression !== undefined) this.follow(sketch.addRadiusConstraint(id, radius, across ? 'diameter' : 'radius'), expression);
				return [['', circle(id)]];
			}
			case 'arc': return [['', circle(this.arc(shape, construction))]];
			case 'slot': return this.slot(shape, construction);
			case 'polygon': {
				this.only(shape, ['center', 'radius', 'sides', 'angle', 'to'], 'A polygon');
				const count = this.number(shape.sides, 'sides');
				if (!Number.isInteger(count) || count < 3 || count > maxPolygonSides) throw new Error(`sides is a whole number from 3 to ${maxPolygonSides}.`);
				const { to = 'vertex' } = shape;
				if (to !== 'vertex' && to !== 'side') throw new Error('to is vertex or side: where the radius reaches.');
				const { value, expression } = this.size(shape.radius, 'radius');
				const polygon = sketch.addPolygon(this.point(shape.center, 'center'), value, count, degrees(this.number(shape.angle ?? 0, 'angle')), construction,
					expression !== undefined, { radiusToVertex: to === 'vertex', radiusExpression: expression });
				if (!polygon) throw new Error('The polygon cannot be drawn.');
				for (const vertex of polygon.vertices) this.placed.set(this.place(vertex), vertex.id);
				return [...polygon.lines.map(({ id }, index): [string, Target] => [String(index + 1), line(id)]), ['center', { kind: 'point', id: polygon.centerPoint.id }]];
			}
			case 'ellipse': {
				this.only(shape, ['center', 'radii', 'angle'], 'An ellipse');
				if (!Array.isArray(shape.radii) || shape.radii.length !== 2) throw new Error('radii is two numbers.');
				const radii = shape.radii.map((value, index) => this.size(value, `radii[${index}]`));
				const center = this.point(shape.center, 'center');
				const { x, y } = this.at(center);
				const turn = degrees(this.number(shape.angle ?? 0, 'angle'));
				const ends = radii.map(({ value, expression }, index) => {
					const angle = turn + index * Math.PI / 2;
					const { id } = sketch.addPoint({ x: x + value * Math.cos(angle), y: y + value * Math.sin(angle) });
					return { id, value, expression };
				});
				const { id } = sketch.addEllipse(center, ends[0].id, ends[1].id, construction);
				for (const end of ends) if (end.expression !== undefined) this.follow(sketch.addDistanceConstraint(center, end.id, end.value), end.expression);
				return [['', { kind: 'curve', id }]];
			}
			case 'spline': {
				this.only(shape, ['points', 'closed'], 'A spline');
				const points = this.points(shape.points);
				const closed = this.flag(shape.closed, 'closed');
				if (closed && points[0] === points[points.length - 1]) points.pop();
				if (closed && points.length < 3) throw new Error('A closed spline needs three points or more.');
				return [['', { kind: 'curve', id: sketch.addFitSpline(points, undefined, construction, undefined, closed).id }]];
			}
		}
	}

	private points(value: unknown): string[] {
		if (!Array.isArray(value) || value.length < 2) throw new Error('points is a list of two or more.');
		return value.map((place, index) => this.point(place, `points[${index}]`));
	}

	private follow(dimension: IConstraint | null, expression: string): void {
		if (!dimension) throw new Error(`"${expression}" cannot be made a dimension here.`);
		this.write(dimension, expression);
	}

	/** A number alone is the value itself, as when a dimension is typed in. */
	private write(dimension: IConstraint, expression: string | undefined): void {
		if (expression === undefined || Number.isFinite(Number(expression))) delete dimension.expression;
		else dimension.expression = expression;
	}

	private rect(shape: Fields, construction: boolean): [string, Target][] {
		const { sketch } = this;
		const centered = 'center' in shape;
		this.only(shape, centered ? ['center', 'width', 'height'] : ['from', 'to'], 'A rect with a ' + (centered ? 'center' : 'from'));
		let given: string[];
		let low: Point2, high: Point2;
		const center = centered ? this.point(shape.center, 'center') : undefined;
		const across = centered ? [this.size(shape.width, 'width'), this.size(shape.height, 'height')] : undefined;
		if (center !== undefined && across) {
			const { x, y } = this.at(center);
			const [w, h] = across.map(({ value }) => value / 2);
			[low, high, given] = [{ x: x - w, y: y - h }, { x: x + w, y: y + h }, []];
		} else {
			given = [this.point(shape.from, 'from'), this.point(shape.to, 'to')];
			const [a, b] = given.map(id => this.at(id));
			low = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) };
			high = { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y) };
		}
		if (high.x - low.x <= near || high.y - low.y <= near) throw new Error('The corners of a rect differ both in x and in y.');
		const places: Coordinates[] = [[low.x, low.y], [high.x, low.y], [high.x, high.y], [low.x, high.y]];
		const points = places.map(([x, y]) => given.find(id => this.place(this.at(id)) === this.place({ x, y })) ?? this.pointAt(x, y));
		const lines = points.map((point, index) => this.line(point, points[(index + 1) % 4], construction));
		sketch.addHorizontalConstraint(points[0], points[1]);
		sketch.addVerticalConstraint(points[1], points[2]);
		sketch.addHorizontalConstraint(points[3], points[2]);
		sketch.addVerticalConstraint(points[0], points[3]);
		if (center !== undefined && across) {
			sketch.addMidpointConstraint(center, points[0], points[2]);
			const [width, height] = across;
			if (width.expression !== undefined) this.follow(sketch.addDistanceConstraint(points[0], points[1], width.value), width.expression);
			if (height.expression !== undefined) this.follow(sketch.addDistanceConstraint(points[1], points[2], height.value), height.expression);
		}
		return [
			...lines.map((id, index): [string, Target] => [sides[index], { kind: 'line', id }]),
			...points.map((id, index): [string, Target] => [corners[index], { kind: 'point', id }]),
			...(center === undefined ? [] : [['center', { kind: 'point', id: center }] as [string, Target]]),
		];
	}

	private arc(shape: Fields, construction: boolean): string {
		const through = 'through' in shape;
		this.only(shape, through ? ['from', 'through', 'to'] : ['center', 'from', 'to', 'clockwise'], `An arc with a ${through ? 'through' : 'center'}`);
		const [from, to] = [this.point(shape.from, 'from'), this.point(shape.to, 'to')];
		const [a, b] = [this.at(from), this.at(to)];
		let center: string;
		let clockwise: boolean;
		if (through) {
			const value = shape.through;
			if (!Array.isArray(value) || value.length !== 2) throw new Error('through is [x, y].');
			const [x, y] = value.map(entry => this.amount(entry, 'through').value);
			const [bx, by, cx, cy] = [x - a.x, y - a.y, b.x - a.x, b.y - a.y];
			const cross = 2 * (bx * cy - by * cx);
			if (Math.abs(cross) < 1e-9 * Math.max(1, Math.hypot(bx, by) * Math.hypot(cx, cy))) throw new Error('The three points of the arc are on one line.');
			const [bb, cc] = [bx * bx + by * by, cx * cx + cy * cy];
			center = this.pointAt(a.x + (cy * bb - by * cc) / cross, a.y + (bx * cc - cx * bb) / cross);
			clockwise = cross < 0;
		} else {
			center = this.point(shape.center, 'center');
			clockwise = this.flag(shape.clockwise, 'clockwise');
		}
		const middle = this.at(center);
		const [first, second] = [a, b].map(({ x, y }) => Math.hypot(x - middle.x, y - middle.y));
		if (first <= near || from === to) throw new Error('An arc needs a center and two other points. For a whole turn, draw a circle.');
		if (Math.abs(first - second) > 1e-4 * Math.max(1, first)) throw new Error(`Both ends of the arc are as far from its center: from is ${first.toFixed(4)} away, and to ${second.toFixed(4)}.`);
		return this.sketch.addArc(center, from, to, first, clockwise, construction ? 'construction' : 'solid').id;
	}

	/** As the Slot tool draws it: two sides, two round ends, and the line between their centers. */
	private slot(shape: Fields, construction: boolean): [string, Target][] {
		const { sketch } = this;
		this.only(shape, ['from', 'to', 'width'], 'A slot');
		const [from, to] = [this.point(shape.from, 'from'), this.point(shape.to, 'to')];
		const [a, b] = [this.at(from), this.at(to)];
		const length = Math.hypot(b.x - a.x, b.y - a.y);
		if (length <= near) throw new Error('from and to are the centers of the round ends, at different places.');
		const { value, expression } = this.size(shape.width, 'width');
		const radius = value / 2;
		const [nx, ny] = [-(b.y - a.y) / length * radius, (b.x - a.x) / length * radius];
		const [p1, p2, p3, p4] = [{ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny }, { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny }]
			.map(({ x, y }) => this.pointAt(x, y));
		const type = construction ? 'construction' : 'solid';
		const axis = sketch.addLine(from, to, 'construction').id;
		const [side1, side2] = [this.line(p1, p2, construction), this.line(p3, p4, construction)];
		const [end1, end2] = [sketch.addArc(from, p1, p4, radius, false, type).id, sketch.addArc(to, p3, p2, radius, false, type).id];
		for (const side of [side1, side2]) for (const end of [end1, end2]) sketch.addTangentConstraint(side, end);
		sketch.addEqualRadiusConstraint(end1, end2);
		if (expression !== undefined) this.follow(sketch.addRadiusConstraint(end1, radius, 'diameter'), expression);
		return [['axis', axis, 'line'], ['side1', side1, 'line'], ['side2', side2, 'line'], ['end1', end1, 'circle'], ['end2', end2, 'circle']]
			.map(([part, id, kind]): [string, Target] => [part, { kind: kind as Target['kind'], id }]);
	}

	/** The ID of what a name stands for; an ID stands for itself. */
	private known(ref: unknown): string {
		if (typeof ref !== 'string') throw new Error('Give the name or the ID of a curve, a point or a constraint.');
		return this.constraintNames.get(ref) ?? this.names.get(ref)?.id ?? ref;
	}

	private remove(ref: unknown): void {
		const { sketch } = this;
		const id = this.known(ref);
		if (sketch.constraints.has(id)) {
			sketch.removeConstraint(id);
			if (sketch.constraints.has(id)) throw new Error(`${id} belongs to its curve and goes with it.`);
		} else if (sketch.hasOwnPrimitive(id) || sketch.getExternalReference(id)) sketch.removeEntity(id);
		else throw new Error(`There is no ${id} in the sketch.`);
	}

	private setDimension(ref: unknown, expression: unknown): void {
		const { sketch } = this;
		const constraint = sketch.constraints.get(this.known(ref));
		if (!constraint) throw new Error(`There is no constraint ${String(ref)} in the sketch.`);
		if (!constraint.isDimensional) throw new Error(`${constraint.id} (${constraint.type}) has no value.`);
		if (constraint.isReference) throw new Error(`${constraint.id} only measures: other constraints set it.`);
		const { value } = this.dimensionValue(constraint, expression);
		const { rejected } = this.attempt(() => sketch.updateDimensionalConstraint(constraint.id, expression as SketchValue) ? constraint : null);
		const kept = sketch.constraints.get(constraint.id);
		if (rejected || !kept || kept.isReference || Math.abs((this.measure(kept) ?? value) - value) > near) throw new Error(`${constraint.id} cannot be ${String(expression)}: the other constraints do not allow it.`);
	}

	/** What a dimension is to be. Parameters may take a coordinate to zero, or across its axis. */
	private dimensionValue(constraint: IConstraint, expression: unknown): Amount {
		const amount = this.amount(expression, 'expression');
		return amount.follows && allowsDimensionValue(constraint, amount.value, amount.expression) ? amount : this.size(expression, 'expression');
	}

	/** What a dimension reads. One that shows a diameter keeps the radius. */
	private measure(constraint: IConstraint): number | undefined {
		const { value } = constraint;
		return value !== undefined && 'displayMode' in constraint && constraint.displayMode === 'diameter' ? value * 2 : value;
	}

	private attempt(add: () => IConstraint | null): { constraint: IConstraint | null; rejected: boolean } {
		let rejected = false;
		const stop = this.sketch.solverCoordinator.onConstraintRejected(() => { rejected = true; });
		try {
			return { constraint: add(), rejected };
		} finally {
			stop();
		}
	}

	private constrain(command: SketchConstraintCommand): void {
		if (!isFields(command)) throw new Error('A constraint is an object.');
		const as = this.readName(command.as);
		const types = Object.keys(command).filter(key => key !== 'as' && key !== 'expression');
		const [type] = types;
		if (types.length !== 1 || !Object.hasOwn(this.relations, type)) throw new Error(`A constraint has one of: ${Object.keys(this.relations).join(', ')}; and expression, as.`);
		const list = command[type];
		const refs = Array.isArray(list) ? list : [list];
		if (!refs.length) throw new Error(`${type} lists what it holds between.`);
		const targets = refs.map(ref => this.find(ref));
		const dimension = this.dimensions.has(type);
		if (dimension !== (command.expression !== undefined)) throw new Error(dimension ? `${type} needs an expression: its value.` : `${type} has no value.`);
		const amount = dimension ? this.size(command.expression, 'expression') : undefined;
		const what = `${type} of ${refs.join(', ')}`;
		const add = this.relations[type](targets, amount?.value ?? 0);
		if (!add) throw new Error(`${type} does not go with ${targets.map(({ kind }) => kind).join(' and ')}. ${this.usage[type]}`);
		const { sketch } = this;
		for (const each of add) {
			const { constraint, rejected } = this.attempt(each);
			if (rejected) throw new Error(`${what} contradicts the other constraints.`);
			if (!constraint) {
				this.notes.push(`${what}: it holds already.`);
				continue;
			}
			if (constraint.isReference) {
				// The others set this size: a second dimension would only measure it.
				const measured = this.measure(constraint) ?? NaN;
				sketch.removeConstraint(constraint.id);
				if (Math.abs(measured - amount!.value) > 1e-4) throw new Error(`${what} is ${Number(measured.toFixed(4))} already by the other constraints, and cannot be ${amount!.value}.`);
				if (amount!.follows) throw new Error(`${what} is set by the other constraints already, so "${amount!.expression}" would not change it.`);
				this.notes.push(`${what}: the other constraints set it already.`);
				continue;
			}
			if (amount) this.write(constraint, amount.expression);
			if (as !== undefined && !this.constraintNames.has(as)) {
				if (this.names.has(as)) throw new Error(`There is a "${as}" already.`);
				this.constraintNames.set(as, constraint.id);
			}
		}
	}

	private readonly dimensions: ReadonlySet<string> = new Set(['distance', 'horizontal_distance', 'vertical_distance', 'radius', 'diameter', 'angle']);

	private readonly usage: Record<string, string> = {
		coincident: 'It joins two points, or puts a point on a curve.',
		fixed: 'It holds points and curves where they are.',
		horizontal: 'It takes a line or two points.',
		vertical: 'It takes a line or two points.',
		distance: 'It takes a line, two points, a point and a line, two parallel lines, a circle and a line, or two circles.',
		horizontal_distance: 'It takes a line, two points, or a point: then from the origin.',
		vertical_distance: 'It takes a line, two points, or a point: then from the origin.',
		radius: 'It takes one circle or arc.',
		diameter: 'It takes one circle or arc.',
		angle: 'It takes two lines.',
		parallel: 'It takes two lines or more.',
		perpendicular: 'It takes two lines.',
		collinear: 'It takes two lines or more.',
		equal: 'It takes lines, or circles and arcs.',
		tangent: 'It takes a line and a circle or arc, or two of those.',
		concentric: 'It takes circles and arcs.',
		midpoint: 'It takes a point and a line, or a point and two points.',
		symmetric: 'It takes two points or two lines, and then the line between them.',
	};

	/** How each relation is added; undefined when it does not go with what it was given. */
	private readonly relations: Record<string, (targets: Target[], value: number) => (() => IConstraint | null)[] | undefined> = {
		coincident: ([a, b, ...rest]) => {
			if (!b || rest.length) return;
			if (a.kind !== 'point') [a, b] = [b, a];
			if (a.kind !== 'point') return;
			return [() => this.joined(a.id, b)];
		},
		fixed: targets => targets.flatMap(({ kind, id }) => (kind === 'point' ? [id] : this.sketch.getPrimitivePointIds(id)).map(point => () => this.sketch.addFixedConstraint(point))),
		horizontal: targets => this.along(targets, 'x'),
		vertical: targets => this.along(targets, 'y'),
		distance: (targets, value) => this.distance(targets, value),
		horizontal_distance: (targets, value) => this.apart(targets, value, 'horizontal'),
		vertical_distance: (targets, value) => this.apart(targets, value, 'vertical'),
		radius: ([a, ...rest], value) => a.kind === 'circle' && !rest.length ? [() => this.sketch.addRadiusConstraint(a.id, value, 'radius')] : undefined,
		diameter: ([a, ...rest], value) => a.kind === 'circle' && !rest.length ? [() => this.sketch.addRadiusConstraint(a.id, value / 2, 'diameter')] : undefined,
		angle: (targets, value) => this.all(targets, 'line', 2) && targets.length === 2 ? [() => this.sketch.addAngleConstraint(targets[0].id, targets[1].id, value)] : undefined,
		parallel: targets => this.chain(targets, 'line', (a, b) => this.isAxis(a) || this.isAxis(b) ? this.alongAxis(a, b, true) : this.sketch.addParallelConstraint(a, b)),
		perpendicular: targets => targets.length === 2 ? this.chain(targets, 'line', (a, b) => this.isAxis(a) || this.isAxis(b) ? this.alongAxis(a, b, false) : this.sketch.addPerpendicularConstraint(a, b)) : undefined,
		collinear: targets => this.chain(targets, 'line', (a, b) => this.sketch.addCollinearConstraint(a, b)),
		equal: targets => this.chain(targets, 'line', (a, b) => this.sketch.addEqualLengthConstraint(a, b)) ?? this.chain(targets, 'circle', (a, b) => this.sketch.addEqualRadiusConstraint(a, b)),
		tangent: ([a, b, ...rest]) => b && !rest.length && [a, b].every(({ kind }) => kind === 'line' || kind === 'circle') && [a, b].some(({ kind }) => kind === 'circle')
			? [() => this.sketch.addTangentConstraint(a.id, b.id)] : undefined,
		concentric: targets => this.chain(targets, 'circle', (a, b) => this.sketch.addConcentricConstraint(a, b)),
		midpoint: ([a, b, c, ...rest]) => {
			if (a.kind !== 'point' || !b || rest.length) return;
			if (!c) return b.kind === 'line' ? [() => this.sketch.addMidpointConstraint(a.id, b.id)] : undefined;
			return b.kind === 'point' && c.kind === 'point' ? [() => this.sketch.addMidpointConstraint(a.id, b.id, c.id)] : undefined;
		},
		symmetric: ([a, b, axis, ...rest]) => {
			if (!axis || rest.length || (axis.kind !== 'line' && axis.id !== 'origin')) return;
			if (this.all([a, b], 'point', 2)) return [() => this.sketch.addSymmetryConstraint(a.id, b.id, axis.id)];
			if (this.all([a, b], 'line', 2)) return [() => this.sketch.addLineSymmetryConstraints(a.id, b.id, axis.id)[0] ?? null];
		},
	};

	private isAxis(id: string): boolean {
		return id === 'axis_x' || id === 'axis_y';
	}

	private all(targets: readonly Target[], kind: Target['kind'], least: number): boolean {
		return targets.length >= least && targets.every(target => target.kind === kind);
	}

	/** Relates each of the targets to the first. */
	private chain(targets: Target[], kind: Target['kind'], add: (a: string, b: string) => IConstraint | null): (() => IConstraint | null)[] | undefined {
		return this.all(targets, kind, 2) ? targets.slice(1).map(({ id }) => () => add(targets[0].id, id)) : undefined;
	}

	/** Puts a point where the other is, or on the curve. */
	private joined(point: string, { kind, id }: Target): IConstraint | null {
		const { sketch } = this;
		if (kind === 'point') {
			if (id === 'origin') return sketch.addOriginCoincidentConstraint(point);
			return point === 'origin' ? sketch.addOriginCoincidentConstraint(id) : sketch.addCoincidentConstraint(point, id);
		}
		if (this.isAxis(id)) return sketch.addPointOnAxisConstraint(point, id === 'axis_x' ? 'x' : 'y');
		if (kind === 'line') return sketch.addPointOnLineConstraint(point, id);
		if (kind === 'circle') return sketch.addPointOnCircleConstraint(point, id);
		return sketch.splines.has(id) ? sketch.addPointOnSplineConstraint(point, id) : sketch.addPointOnEllipseConstraint(point, id);
	}

	private ends(targets: Target[]): [string, string] | undefined {
		const [a, b, ...rest] = targets;
		if (rest.length) return;
		if (!b) {
			const line = a.kind === 'line' && !this.isAxis(a.id) ? this.sketch.getLine(a.id) : undefined;
			return line && [line.p1Id, line.p2Id];
		}
		return a.kind === 'point' && b.kind === 'point' ? [a.id, b.id] : undefined;
	}

	private along(targets: Target[], axis: 'x' | 'y'): (() => IConstraint | null)[] | undefined {
		const { sketch } = this;
		const lines = this.all(targets, 'line', 1);
		const pairs = lines ? targets.map(target => this.ends([target])) : [this.ends(targets)];
		if (pairs.some(pair => !pair)) return;
		return pairs.map(pair => () => {
			const other = pair!.find(id => id !== 'origin')!;
			// Level with the origin is on the axis.
			if (pair!.includes('origin')) return sketch.addPointOnAxisConstraint(other, axis);
			return axis === 'x' ? sketch.addHorizontalConstraint(...pair!) : sketch.addVerticalConstraint(...pair!);
		});
	}

	private alongAxis(a: string, b: string, parallel: boolean): IConstraint | null {
		const [axis, other] = this.isAxis(a) ? [a, b] : [b, a];
		const line = this.sketch.lines.get(other);
		if (!line) return null;
		return (axis === 'axis_x') === parallel ? this.sketch.addHorizontalConstraint(line.p1Id, line.p2Id) : this.sketch.addVerticalConstraint(line.p1Id, line.p2Id);
	}

	private apart(targets: Target[], value: number, orientation: 'horizontal' | 'vertical'): (() => IConstraint | null)[] | undefined {
		const { sketch } = this;
		const pair = targets.length === 1 && targets[0].kind === 'point' ? [targets[0].id, 'origin'] as const : this.ends(targets);
		if (!pair) return;
		const other = pair.find(id => id !== 'origin');
		if (!other) return;
		return [() => pair.includes('origin') ? sketch.addOriginDistanceConstraint(other, value, orientation)
			: sketch.addDistanceConstraint(pair[0], pair[1], value, undefined, orientation)];
	}

	private distance(targets: Target[], value: number): (() => IConstraint | null)[] | undefined {
		const { sketch } = this;
		const pair = this.ends(targets);
		if (pair) {
			const other = pair.find(id => id !== 'origin');
			if (!other) return;
			return [() => pair.includes('origin') ? sketch.addOriginDistanceConstraint(other, value) : sketch.addDistanceConstraint(...pair, value)];
		}
		let [a, b, ...rest] = targets;
		if (!b || rest.length) return;
		// The line last, and the axis after a line.
		if (a.kind === 'line' && (b.kind !== 'line' || this.isAxis(a.id))) [a, b] = [b, a];
		if (a.kind === 'circle' && b.kind === 'circle') return [() => sketch.addCircleDistanceConstraint(a.id, b.id, value, 'center')];
		if (b.kind !== 'line' || a.kind === 'curve' || this.isAxis(a.id)) return;
		const axis = b.id === 'axis_x' ? 'x' : 'y';
		if (a.kind === 'circle') return [() => sketch.addCircleToLineDistanceConstraint(a.id, b.id, value)];
		if (a.kind === 'point') return [() => this.isAxis(b.id) ? sketch.addPointToAxisDistanceConstraint(a.id, axis, value) : sketch.addPointToLineDistanceConstraint(a.id, b.id, value)];
		if (this.isAxis(b.id)) return [() => sketch.addLineToAxisDistanceConstraint(a.id, axis, value)];
		if (!sketch.canAddLineToLineDistanceConstraint(a.id, b.id)) throw new Error('A distance between lines needs them parallel. Measure from an end of one of them instead.');
		return [() => sketch.addLineToLineDistanceConstraint(b.id, a.id, value)];
	}
}

/** Draws a sketch, or goes on with one, from commands. The document stays the caller's to report on. */
export function buildSketch({ snapshot, links, edges, constructionEdges, commands, names, parameters }: SketchBuildInput): { sketch: SketchDocument; projected: GeoCurve[]; report: SketchBuildReport } {
	const projection = projectionGeometry(edges, constructionEdges);
	const start = { ...empty(), ...(snapshot as Partial<SketchSnapshot> | undefined), parameters: [...parameters].map(([name, value]) => ({ id: name, name, value, expression: String(value) })) };
	const sketch = solveLinkedSketch(start, links, edges, projection);
	const builder = new SketchBuilder(sketch, names);
	builder.run(commands);
	const kept = edges.filter(({ reference, key }) => !reference || sketch.externalReferences.has(key));
	const { curves, primitives } = kept.length < edges.length ? projectionGeometry(kept, constructionEdges) : projection;
	if (curves !== projection.curves) sketch.setFixedReferences(primitives);
	return { sketch, projected: curves, report: builder.report() };
}

