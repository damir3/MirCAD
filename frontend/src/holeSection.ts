import { defaultHoleSettings, holeDiameter, holeSeatDepth, holeTipHeight, type HoleNumericField, type HoleSettings } from './holeParameters';

type Point = readonly [number, number];
type Dimension = { measure: string; guides: string; anchor: Point };

const svgNamespace = 'http://www.w3.org/2000/svg';
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const positive = (value: number, fallback: number) => Number.isFinite(value) && value > 0 ? value : fallback;
const polyline = (points: readonly Point[]) => points.map(([x, y]) => `${x} ${y}`).join('L');

function horizontal(left: number, right: number, y: number, sourceY: number): Dimension {
	return {
		measure: `M${left} ${y}H${right}`,
		guides: `M${left} ${sourceY}V${y}M${right} ${sourceY}V${y}`,
		anchor: [right + 3, y],
	};
}

function vertical(x: number, from: number, to: number, startX: number, endX: number, anchor: Point): Dimension {
	return { measure: `M${x} ${from}V${to}`, guides: `M${startX} ${from}H${x}M${endX} ${to}H${x}`, anchor };
}

function angle(center: number, apexY: number, halfWidth: number, rise: number, radius: number): Dimension {
	const length = Math.hypot(halfWidth, rise);
	const point = (side: number, distance: number): Point => [center + side * halfWidth * distance / length, apexY - rise * distance / length];
	const [left, right] = [point(-1, radius), point(1, radius)];
	return {
		measure: `M${left.join(' ')}A${radius} ${radius} 0 0 1 ${right.join(' ')}`,
		guides: `M${polyline([point(-1, radius - 5), point(-1, radius + 5)])}M${polyline([point(1, radius - 5), point(1, radius + 5)])}`,
		anchor: [right[0] + 4, right[1]],
	};
}

export class HoleSection {
	private readonly panel = document.querySelector<HTMLElement>('.hole-dimensions')!;
	private readonly svg = this.panel.querySelector<SVGSVGElement>('.hole-section')!;
	private readonly annotations = this.svg.querySelector('.hole-section-annotations')!;
	private readonly rows = Array.from(this.panel.querySelectorAll<HTMLElement>('[data-dimension]'));
	private settings?: HoleSettings;
	private frame?: number;

	constructor() {
		new ResizeObserver(() => this.schedule()).observe(this.panel);
	}

	render(settings: HoleSettings, error: string | undefined): void {
		this.settings = settings;
		this.panel.toggleAttribute('data-invalid', Boolean(error));
		this.schedule();
	}

	private schedule(): void {
		if (this.frame !== undefined) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = undefined;
			if (this.settings) this.draw(this.settings);
		});
	}

	private draw(settings: HoleSettings): void {
		const bounds = this.svg.getBoundingClientRect();
		const { width, height } = bounds;
		if (width === 0 || height === 0) return;
		const fields = this.rows.filter(row => !row.hidden).map(row => ({
			key: row.dataset.dimension as HoleNumericField,
			y: row.getBoundingClientRect().top - bounds.top + row.offsetHeight / 2,
		}));
		this.svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

		const through = settings.extent === 'through';
		const counterbore = settings.holeType === 'counterbore';
		const countersink = settings.holeType === 'countersink';
		const hasSeat = counterbore || countersink;
		const diameter = positive(holeDiameter(settings), defaultHoleSettings.diameter);
		const entryDiameter = counterbore ? settings.counterboreDiameter : settings.countersinkDiameter;
		const seatDepth = hasSeat ? positive(holeSeatDepth(settings), diameter / 2) : 0;
		const depth = through ? Math.max(1.6 * diameter, seatDepth + diameter) : positive(settings.depth, defaultHoleSettings.depth);

		// Keep the cone, shoulder and cylindrical wall legible at different part proportions.
		const center = width * 0.47;
		const top = 37;
		const availableDepth = Math.max(36, height - top - 25);
		const maxRadius = Math.min(53, width * 0.29);
		const maxBore = hasSeat ? maxRadius - 8 : maxRadius;
		const bore = clamp(diameter * availableDepth / (2 * depth), 10, maxBore);
		const mouth = hasSeat ? clamp(bore * positive(entryDiameter, diameter * 1.6) / diameter, bore + 8, maxRadius) : bore;
		const tipHeight = !through && settings.drillPoint === 'angle'
			? clamp(2 * bore * positive(holeTipHeight(settings) / diameter, 0.3), 6, availableDepth * 0.35) : 0;
		const drilled = availableDepth - tipHeight;
		const seatHeight = hasSeat ? clamp(drilled * seatDepth / depth, 9, drilled * 0.64) : 0;
		const shoulderY = top + seatHeight;
		const depthY = top + drilled;
		const tipY = depthY + tipHeight;
		const base = through ? depthY : tipY + 8;
		const left = center - bore, right = center + bore;
		const outerLeft = center - mouth, outerRight = center + mouth;
		const stockLeft = 10, stockRight = width - 14;
		const wall = (side: number): Point[] => {
			const wallAt = (radius: number, y: number): Point => [center + side * radius, y];
			const points = [wallAt(mouth, top)];
			if (counterbore) points.push(wallAt(mouth, shoulderY));
			if (hasSeat) points.push(wallAt(bore, shoulderY));
			points.push(wallAt(bore, depthY));
			return points;
		};
		const leftWall = polyline(wall(-1)), rightWall = polyline(wall(1));
		const profile = `M${stockLeft} ${top}L${leftWall}${tipHeight ? `L${center} ${tipY}` : ''}L${polyline(wall(1).reverse())}H${stockRight}`;
		const openLeft = `M${stockLeft} ${top}L${leftWall}H${stockLeft}`;
		const openRight = `M${stockRight} ${top}L${rightWall}H${stockRight}`;
		const path = (name: string, d: string) => this.svg.querySelector(`.hole-section-${name}`)!.setAttribute('d', d);
		path('material', through ? `${openLeft}Z${openRight}Z` : `${profile}V${base}H${stockLeft}Z`);
		path('wall', through ? openLeft + openRight : profile);
		path('axis', `M${center} ${top - 3}V${tipY + 6}`);
		const threadHeight = (depthY - shoulderY) * (settings.fullThreadDepth ? 1
			: clamp(positive(settings.threadDepth, depth) / Math.max(depth - seatDepth, depth * 0.1), 0.15, 1));
		const threadY = shoulderY + threadHeight;
		path('thread', settings.tapType === 'tapped' ? `M${left - 3} ${shoulderY}V${threadY}M${right + 3} ${shoulderY}V${threadY}` : '');

		const seatDepthX = outerRight + 7;
		const threadDepthX = right + 12;
		const sinkRise = seatHeight * mouth / Math.max(1, mouth - bore);
		const sinkRadius = Math.hypot(bore, sinkRise - seatHeight) + 6;
		const dimensions: Record<HoleNumericField, Dimension> = {
			depth: vertical(7, top, depthY, outerLeft - 1, left, [7, top - 24]),
			counterboreDiameter: horizontal(outerLeft, outerRight, top - 12, top - 4),
			countersinkDiameter: horizontal(outerLeft, outerRight, top - 12, top - 4),
			counterboreDepth: vertical(seatDepthX, top, shoulderY, outerRight + 1, outerRight + 1, [seatDepthX + 3, shoulderY - 2]),
			countersinkAngle: angle(center, top + sinkRise, mouth, sinkRise, sinkRadius),
			threadDepth: vertical(threadDepthX, shoulderY, threadY, right + 3, right + 3, [threadDepthX + 3, (shoulderY + threadY) / 2]),
			tipAngle: angle(center, tipY, bore, tipHeight, Math.min(19, Math.hypot(bore, tipHeight) * 0.76)),
			diameter: horizontal(left, right, tipY + 15, depthY + 2),
		};
		this.annotations.replaceChildren(...fields.map(({ key, y }) => {
			const { guides, measure, anchor: [x, anchorY] } = dimensions[key];
			const group = document.createElementNS(svgNamespace, 'g');
			group.setAttribute('data-dimension-drawing', key);
			const addPath = (name: string, d: string) => {
				const line = document.createElementNS(svgNamespace, 'path');
				line.setAttribute('class', `hole-dimension-${name}`);
				line.setAttribute('d', d);
				group.append(line);
			};
			const elbowX = width - 8;
			const leader = key === 'depth' ? `M7 ${top - 2}V${anchorY}H${elbowX}` : `M${x} ${anchorY}H${elbowX}`;
			addPath('leader', `${leader}L${width - 2} ${y}H${width}`);
			addPath('guides', guides);
			addPath('measure', measure);
			return group;
		}));
	}
}
