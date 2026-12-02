import './mircad-header.css';
import { createProjectionControls, projectionGeometry, solveLinkedSketch } from './mircad-projection';
import type { SketcherApp } from './app';
import { getTheme, onThemeChange, setTheme } from './theme/themeController';
import { findTheme } from './theme/themes';
import { getGeometryKernel } from './kernel';
import { pointsAtCurveParameters } from './math/curvePath';
import { getAllGeoCurves } from './math/intersection';
import { isQueryableCurve } from './math/queries';
import type { GeoArc, GeoCircle, GeoCurve, GeoSegment } from './math/intersection';
import type { SketchSnapshot } from './model/history';
import { isFixedReferenceId, SketchDocument } from './model/sketch';
import { SKETCH_EXPRESSION_FIELDS, type Coordinates, type EditorEvent, type EditorRequest, type Loop, type NamedSide, type Point2, type ProjectedEdge, type Segment, type SketchDrawing, type SketchState, type SketchViewport } from './mircad-protocol';

const tau = Math.PI * 2;
const coordinates = ({ x, y }: Point2): Coordinates => [x, y];

function reverse(segment: Segment): Segment {
	switch (segment.type) {
		case 'line':
			return { type: 'line', a: segment.b, b: segment.a };
		case 'conic':
			return { ...segment, a: segment.b, b: segment.a };
		case 'arc':
			return { ...segment, start: segment.start + segment.sweep, sweep: -segment.sweep };
		case 'cubic':
			return { type: 'cubic', p0: segment.p3, p1: segment.p2, p2: segment.p1, p3: segment.p0 };
	}
}

function arc(
	a: Point2,
	b: Point2,
	radius: number,
	large: boolean,
	clockwise: boolean,
	circles: readonly (GeoArc | GeoCircle)[],
): Segment {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const chord = Math.hypot(dx, dy);
	if (chord === 0 || radius <= 0 || chord > 2 * radius + 1e-5) throw new Error('Invalid circular boundary');

	// The boundary commands carry SVG sweep flags and Y-up endpoints. Use the flags
	// to identify the original circle and keep its exact center and radius.
	const sign = clockwise === large ? 1 : -1;
	const height = Math.sqrt(Math.max(0, radius * radius - chord * chord / 4));
	const estimate = { x: (a.x + b.x) / 2 - sign * height * dy / chord,
		y: (a.y + b.y) / 2 + sign * height * dx / chord };
	let best = Math.max(1e-4, radius * 1e-6);
	let source: GeoArc | GeoCircle | undefined;
	for (const circle of circles) {
		const error = Math.hypot(circle.center.x - estimate.x, circle.center.y - estimate.y);
		if (Math.abs(circle.radius - radius) <= 1e-8 && error < best) {
			best = error;
			source = circle;
		}
	}
	if (!source) throw new Error('The source circle or arc is ambiguous');
	const { center } = source;
	const start = Math.atan2(a.y - center.y, a.x - center.x);
	const end = Math.atan2(b.y - center.y, b.x - center.x);
	const sweep = clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
	if (sweep === 0) throw new Error('Invalid angle on circular boundary');
	return { type: 'arc', center: coordinates(center), radius: source.radius, start, sweep };
}

function ellipticalArc(
	a: Point2, b: Point2, rx: number, ry: number, rotation: number, large: boolean, clockwise: boolean,
): Segment[] {
	// The rotation and sweep flags use SVG's Y-down convention. The points are Y-up.
	const phi = -rotation * Math.PI / 180;
	const cos = Math.cos(phi), sin = Math.sin(phi);
	const dx = b.x - a.x, dy = b.y - a.y;
	const u = (cos * dx + sin * dy) / rx, v = (-sin * dx + cos * dy) / ry;
	const chord = Math.hypot(u, v);
	if (rx <= 0 || ry <= 0 || chord <= 1e-10 || chord > 2 + 1e-6) throw new Error('Invalid elliptical boundary');
	const sign = clockwise === large ? 1 : -1;
	const height = Math.sqrt(Math.max(0, 1 - chord * chord / 4));
	const cu = -sign * height * v / chord, cv = sign * height * u / chord;
	const cx = (a.x + b.x) / 2 + cos * rx * cu - sin * ry * cv;
	const cy = (a.y + b.y) / 2 + sin * rx * cu + cos * ry * cv;
	const start = Math.atan2(-v / 2 - cv, -u / 2 - cu);
	const end = Math.atan2(v / 2 - cv, u / 2 - cu);
	const sweep = clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
	const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-8));
	const at = (parameter: number, scale = 1): Coordinates => {
		const x = scale * rx * Math.cos(parameter), y = scale * ry * Math.sin(parameter);
		return [cx + cos * x - sin * y, cy + sin * x + cos * y];
	};
	return Array.from({ length: count }, (_, i): Segment => {
		const t1 = start + sweep * i / count;
		const t2 = start + sweep * (i + 1) / count;
		const w = Math.cos((t2 - t1) / 2);
		return { type: 'conic', a: i === 0 ? coordinates(a) : at(t1),
			apex: at((t1 + t2) / 2, 1 / w), b: i === count - 1 ? coordinates(b) : at(t2), w };
	});
}

function combineArcs(a: Segment, b: Segment): Segment | undefined {
	if (a.type !== 'arc' || b.type !== 'arc') return undefined;
	if (!Number.isFinite(a.sweep) || !Number.isFinite(b.sweep) || a.sweep === 0 || b.sweep === 0) return undefined;
	if ((a.sweep > 0) !== (b.sweep > 0)) return undefined;
	const tol = Math.max(1e-6, Math.max(a.radius, b.radius) * 1e-6);
	if (Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) > tol) return undefined;
	if (Math.abs(a.radius - b.radius) > tol) return undefined;
	const diff = (((a.start + a.sweep - b.start) % tau) + tau) % tau;
	if (Math.min(diff, tau - diff) > 1e-5) return undefined;
	let sweep = a.sweep + b.sweep;
	if (Math.abs(sweep) > tau + 1e-5) return undefined;
	if (Math.abs(Math.abs(sweep) - tau) <= 1e-5) sweep = sweep > 0 ? tau : -tau;
	return { type: 'arc', center: a.center, radius: a.radius, start: a.start, sweep };
}

function mergeCircularArcs(segs: Segment[]): Segment[] {
	const merged: Segment[] = [];
	for (const seg of segs) {
		const prev = merged[merged.length - 1];
		const combined = prev ? combineArcs(prev, seg) : undefined;
		if (combined) merged[merged.length - 1] = combined;
		else merged.push(seg);
	}
	while (merged.length > 1) {
		const combined = combineArcs(merged[merged.length - 1], merged[0]);
		if (!combined) break;
		merged[0] = combined;
		merged.pop();
	}
	return merged;
}

function readLoop(
	commands: Float64Array,
	points: readonly Point2[],
	outer: boolean,
	circles: readonly (GeoArc | GeoCircle)[],
): Loop {
	let offset = 1;
	const point = () => ({ x: commands[offset++], y: commands[offset++] });
	let from = point();
	const segs: Segment[] = [];
	while (offset < commands.length) {
		const tag = commands[offset++];
		if (tag === 4) break;
		if (tag === 1) {
			const to = point();
			segs.push({ type: 'line', a: coordinates(from), b: coordinates(to) });
			from = to;
		} else if (tag === 2) {
			const p1 = point();
			const p2 = point();
			const p3 = point();
			segs.push({ type: 'cubic', p0: coordinates(from), p1: coordinates(p1),
				p2: coordinates(p2), p3: coordinates(p3) });
			from = p3;
		} else if (tag === 3) {
			const rx = commands[offset++];
			const ry = commands[offset++];
			const rotation = commands[offset++];
			const large = commands[offset++] === 1;
			const clockwise = commands[offset++] === 1;
			const to = point();
			if (Math.abs(rx - ry) > 1e-8) {
				segs.push(...ellipticalArc(from, to, rx, ry, rotation, large, clockwise));
			} else {
				segs.push(arc(from, to, rx, large, clockwise, circles));
			}
			from = to;
		} else {
			throw new Error('Unknown boundary command');
		}
	}
	const signedArea = points.reduce((area, a, i) => {
		const b = points[(i + 1) % points.length];
		return area + a.x * b.y - a.y * b.x;
	}, 0);
	const oriented = (signedArea > 0) === outer ? segs : segs.reverse().map(reverse);
	return { segs: mergeCircularArcs(oriented) };
}

function findSides(loops: Loop[], lines: GeoSegment[]): NamedSide[] {
	const sides = new Map<string, NamedSide>();
	for (const { segs } of loops) {
		for (const segment of segs) {
			if (segment.type !== 'line') continue;
			const matches = lines.filter(({ p1, p2 }) => {
				const dx = p2.x - p1.x, dy = p2.y - p1.y;
				const length = Math.hypot(dx, dy);
				if (length === 0) return false;
				const near = ([x, y]: Coordinates) => {
					const along = ((x - p1.x) * dx + (y - p1.y) * dy) / length;
					return along >= -1e-5 && along <= length + 1e-5
						&& Math.abs((x - p1.x) * dy - (y - p1.y) * dx) / length <= 1e-5;
				};
				return near(segment.a) && near(segment.b);
			});
			if (matches.length === 1) {
				const { id, p1, p2 } = matches[0];
				sides.set(id, { id, a: coordinates(p1), b: coordinates(p2) });
			}
		}
	}
	return [...sides.values()];
}

function geoCurveToSegments(curve: GeoCurve): Segment[] {
	switch (curve.type) {
		case 'segment':
			return [{ type: 'line', a: coordinates(curve.p1), b: coordinates(curve.p2) }];
		case 'circle':
			return [{ type: 'arc', center: coordinates(curve.center), radius: curve.radius, start: 0, sweep: tau }];
		case 'arc': {
			const start = Math.atan2(curve.start.y - curve.center.y, curve.start.x - curve.center.x);
			const end = Math.atan2(curve.end.y - curve.center.y, curve.end.x - curve.center.x);
			let sweep = curve.clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
			if (Math.abs(sweep) < 1e-12) sweep = curve.clockwise ? -tau : tau;
			return [{ type: 'arc', center: coordinates(curve.center), radius: curve.radius, start, sweep }];
		}
		case 'ellipse':
		case 'elliptical_arc': {
			const cx = curve.center.x, cy = curve.center.y;
			const ux = curve.majorAxisPoint.x - cx, uy = curve.majorAxisPoint.y - cy;
			const vx = curve.minorAxisPoint.x - cx, vy = curve.minorAxisPoint.y - cy;
			const rx = Math.hypot(ux, uy), ry = Math.hypot(vx, vy);
			if (rx <= 1e-10 || ry <= 1e-10) return [];
			const ax = ux / rx, ay = uy / rx;
			const bx = vx / ry, by = vy / ry;
			const at = (t: number, scale = 1): Coordinates => {
				const c = scale * rx * Math.cos(t), s = scale * ry * Math.sin(t);
				return [cx + ax * c + bx * s, cy + ay * c + by * s];
			};
			let start = 0, sweep = tau;
			if (curve.type === 'elliptical_arc') {
				const param = (p: Point2) => {
					const dx = p.x - cx, dy = p.y - cy;
					return Math.atan2((dx * bx + dy * by) / ry, (dx * ax + dy * ay) / rx);
				};
				start = param(curve.start);
				const end = param(curve.end);
				sweep = curve.clockwise ? -((start - end + tau) % tau) : (end - start + tau) % tau;
				if (Math.abs(sweep) < 1e-12) sweep = curve.clockwise ? -tau : tau;
			}
			const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-8));
			return Array.from({ length: count }, (_, i): Segment => {
				const t1 = start + sweep * i / count;
				const t2 = start + sweep * (i + 1) / count;
				const w = Math.cos((t2 - t1) / 2);
				const a = curve.type === 'elliptical_arc' && i === 0 ? coordinates(curve.start) : at(t1);
				const b = curve.type === 'elliptical_arc' && i === count - 1 ? coordinates(curve.end) : at(t2);
				return { type: 'conic', a, apex: at((t1 + t2) / 2, 1 / w), b, w };
			});
		}
		case 'spline':
			return curve.bezierSegments.map(([p0, p1, p2, p3]): Segment => ({
				type: 'cubic',
				p0: coordinates(p0),
				p1: coordinates(p1),
				p2: coordinates(p2),
				p3: coordinates(p3),
			}));
	}
}

function sketchDrawing(sketch: SketchDocument, curves: GeoCurve[]): SketchDrawing {
	const used = new Set([...sketch.getCurvePrimitives()].flatMap(primitive => primitive.getPointIds(sketch)));
	const points = [...sketch.points.values()]
		.filter(point => !used.has(point.id) && Number.isFinite(point.x) && Number.isFinite(point.y))
		.map(coordinates);
	const paths = curves.flatMap(curve => {
		if (!isQueryableCurve(curve)) return [];
		const construction = Boolean(curve.isConstruction);
		const segments = geoCurveToSegments(curve);
		if (curve.type === 'segment') {
			return [{ id: curve.id, lineId: curve.id, construction, segments, points: [coordinates(curve.p1), coordinates(curve.p2)] }];
		}
		const range = curve.type === 'circle' || curve.type === 'ellipse' ? tau : 1;
		const count = curve.type === 'spline' ? 20 * curve.bezierSegments.length : 64;
		if (!count) return [];
		const parameters = Array.from({ length: count + 1 }, (_, i) => i * range / count);
		return [{ id: curve.id, construction, segments, points: pointsAtCurveParameters(curve, parameters).map(coordinates) }];
	});
	return { paths, points };
}

function withParameters(snapshot: SketchSnapshot, values: Map<string, number>): SketchSnapshot {
	return { ...snapshot, parameters: [...values].map(([name, value]) => ({
		id: name, name, value, expression: String(value),
	})) };
}

function sketchState(sketch: SketchDocument, projected: GeoCurve[] = []): SketchState {
	const authored = getAllGeoCurves(sketch);
	const local = authored.filter(curve => !curve.isConstruction);
	const solid = projected.filter(curve => !curve.isConstruction);
	const curves = [...local, ...solid];
	const lines = curves.filter(curve => curve.type === 'segment');
	const circles = curves.filter(curve => curve.type === 'circle' || curve.type === 'arc');
	const regions: SketchState['regions'] = [];
	let skippedRegions = 0;
	for (const region of getGeometryKernel().findRegions(curves)) {
		try {
			const [outer, ...holes] = region.rings.map(({ commands, points }, i) =>
				readLoop(commands, points, i === 0, circles));
			const types = (loop: Loop) => loop.segs.map(segment => segment.type).sort().join(',');
			const signature = [types(outer), ...holes.map(types).sort()].join('|');
			regions.push({ profile: { outer, holes }, area: region.area, signature, sides: findSides([outer, ...holes], lines) });
		} catch {
			skippedRegions++;
		}
	}
	const drawn = solid.length && local.length ? getGeometryKernel().findRegions(local).map(region => region.area) : [];
	const priority = (area: number) => Number(drawn.some(value => Math.abs(value - area) < 1e-5));
	regions.sort((a, b) => priority(b.area) - priority(a.area) || b.area - a.area);
	const hasProjectionConstraints = [...sketch.constraints.values()].some(c =>
		c.entityIds.some(isFixedReferenceId));
	const snapshot = sketch.takeSnapshot();
	delete snapshot.parameters;
	const hasExpressions = snapshot.constraints.some(constraint =>
		SKETCH_EXPRESSION_FIELDS.some(key => typeof (constraint as unknown as Record<string, unknown>)[key] === 'string'));
	const status = sketch.lastSolverResult?.status;
	const parameterSolveError = hasExpressions && !hasProjectionConstraints && (status === 'OVER_CONSTRAINED' || status === 'MAX_ITERATIONS')
		? 'The sketch constraints conflict after evaluating the parameter expressions.' : undefined;
	return { snapshot, drawing: sketchDrawing(sketch, authored), regions, skippedRegions,
		hasProjectionConstraints, parameterSolveError, projectionError: projectionConstraintError(sketch) };
}

function projectionConstraintError(sketch: SketchDocument): string | undefined {
	const constraints = [...sketch.constraints.values()]
		.filter(c => c.entityIds.some(isFixedReferenceId));
	const missing = constraints.filter(c => sketch.hasMissingFixedReference(c));
	if (missing.length) {
		return `Projected targets are missing. Remove or replace the affected constraints (${missing.map(c => c.id).join(', ')}).`;
	}
	const status = sketch.lastSolverResult?.status;
	if (constraints.length && (status === 'OVER_CONSTRAINED' || status === 'MAX_ITERATIONS')) {
		return 'The sketch constraints conflict after updating the projected geometry.';
	}
}

function addExample(sketch: SketchDocument): void {
	const points = [[0, 0], [60, 0], [60, 40], [0, 40]].map(([x, y]) => sketch.addPoint({ x, y }, true));
	points.forEach((p, i) => sketch.addLine(p.id, points[(i + 1) % points.length].id));
	const centre = sketch.addPoint({ x: 18, y: 20 }, true);
	const circle = sketch.addCircle(centre.id, 5);
	sketch.addRadiusConstraint(circle.id, 5, 'diameter');
}

export function reportGridVisibility(visible: boolean): void {
	if (parent === window) return;
	const event: EditorEvent = { type: 'sketcher:grid', visible };
	parent.postMessage(event, location.origin);
}

export function connectMirCAD({
	sketch, fit, setSketchName, canvas: svg, viewport, redraw, setGridVisible, setReferenceGeometry, getHoveredId,
}: SketcherApp): void {
	if (parent === window) return;
	const send = (data: EditorEvent) => parent.postMessage(data, location.origin);
	document.documentElement.classList.add('mircad-sketcher');
	document.title = 'MirCAD';
	document.querySelector('.brand-title')!.textContent = 'MirCAD';
	const brandIcon = document.querySelector('.brand-icon')!;
	brandIcon.classList.add('mircad-brand-icon');
	const logo = document.createElement('img');
	logo.src = new URL(`${import.meta.env.BASE_URL}mircad.svg`, document.baseURI).href;
	logo.alt = '';
	brandIcon.replaceChildren(logo);

	const headerActions = document.querySelector('.header-actions')!;
	const finishSketch = () => {
		if (timer) {
			clearTimeout(timer);
			timer = 0;
			publish(false, true);
		}
		const wasRestoring = restoring;
		restoring = true;
		try {
			sketch.clearSelection();
		} finally {
			restoring = wasRestoring;
		}
		redraw();
		send({ type: 'sketcher:show-model' });
	};
	const finishDivider = document.createElement('div');
	finishDivider.className = 'header-divider';
	const finishButton = document.createElement('button');
	finishButton.id = 'finish-sketch';
	finishButton.className = 'btn-header primary mircad-finish-btn';
	finishButton.type = 'button';
	finishButton.title = 'Finish sketch and return to Model';
	finishButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Finish Sketch';
	finishButton.onclick = finishSketch;
	document.getElementById('btn-redo')!.after(finishDivider, finishButton);
	const github = headerActions.querySelector<HTMLAnchorElement>('a[aria-label="GitHub"]')!;
	github.href = 'https://github.com/damir3/MirCAD';
	onThemeChange(theme => send({ type: 'sketcher:theme', themeId: theme.id }));
	let timer = 0;
	let restoring = false;
	let session: number | undefined;
	function showParameters(event: Event): void {
		event.preventDefault();
		event.stopImmediatePropagation();
		if (session === undefined) return;
		if (timer) {
			clearTimeout(timer);
			timer = 0;
			publish(false, true);
		}
		send({ type: 'sketcher:show-parameters', session });
	}
	document.getElementById('btn-parameters')!.addEventListener('click', showParameters, { capture: true });
	window.addEventListener('keydown', event => {
		if (event.code === 'KeyP' && (event.metaKey || event.ctrlKey)) showParameters(event);
	}, { capture: true });
	let lastView: SketchViewport | undefined;
	let fitFrame = 0;
	function scheduleFit(): void {
		cancelAnimationFrame(fitFrame);
		fitFrame = requestAnimationFrame(() => {
			fitFrame = 0;
			fit();
		});
	}
	function publishView(): void {
		const { x, y, width, height } = svg.getBoundingClientRect();
		if (session === undefined || !width || !height) {
			lastView = undefined;
			return;
		}
		const { panX, panY, zoom } = viewport;
		const rect = { x, y, width, height };
		const viewBox = { x: -panX / zoom, y: -panY / zoom, width: width / zoom, height: height / zoom };
		if (lastView?.session === session && x === lastView.rect.x && y === lastView.rect.y
			&& width === lastView.rect.width && height === lastView.rect.height
			&& viewBox.x === lastView.viewBox.x && viewBox.y === lastView.viewBox.y
			&& viewBox.width === lastView.viewBox.width && viewBox.height === lastView.viewBox.height) return;
		lastView = { session, rect, viewBox };
		// Notify the underlay before the browser paints the new SVG frame.
		window.frameElement?.dispatchEvent(new CustomEvent<SketchViewport>('sketcher:view', { detail: lastView }));
	}
	// The sketcher redraws its origin axes whenever its pixel-space viewport changes.
	new MutationObserver(publishView).observe(svg.querySelector('.origin-axis-layer')!, { childList: true });
	new ResizeObserver(publishView).observe(svg);
	window.addEventListener('resize', publishView);
	let boundary: ProjectedEdge[] = [];
	let geometry = projectionGeometry([], []);
	function setTypes(types: string[]): void {
		geometry = projectionGeometry(boundary, types);
		sketch.setFixedReferences(geometry.primitives);
		setReferenceGeometry(geometry);
		projection.setGeometry(geometry);
		const wasRestoring = restoring;
		restoring = true;
		try {
			sketch.solve();
		} finally {
			restoring = wasRestoring;
		}
		redraw();
	}
	const projection = createProjectionControls(sketch, svg, viewport, getHoveredId);

	function publish(replaced: boolean, edited = false, parametersApplied = false): void {
		if (session === undefined) return;
		try {
			const state = sketchState(sketch, geometry.curves);
			send({ type: 'sketcher:state', session, state, replaced, edited, parametersApplied });
		} catch (error) {
			send({ type: 'sketcher:error', message: String(error) });
		}
	}
	sketch.onChange(() => {
		if (restoring) return;
		clearTimeout(timer);
		timer = window.setTimeout(() => { timer = 0; publish(false, true); }, 130);
	});
	window.addEventListener('message', (event: MessageEvent<EditorRequest>) => {
		if (event.origin !== location.origin || event.source !== parent) return;
		const request = event.data;
		if (request?.type === 'mircad:projection') {
			if (session === request.session) {
				const edited = Boolean(timer);
				clearTimeout(timer);
				timer = 0;
				boundary = request.edges;
				projection.show(request.supported, boundary, request.constructionEdges);
				setTypes(request.constructionEdges);
				if (boundary.length) scheduleFit();
				publish(false, edited);
				if (request.error) send({ type: 'sketcher:error', message: request.error });
			}
			return;
		}
		if (request?.type === 'mircad:resolve-projection') {
			try {
				const projected = projectionGeometry(request.edges, request.constructionEdges);
				const solved = solveLinkedSketch(withParameters(request.snapshot as SketchSnapshot, request.parameters), request.links, request.edges, projected);
				const state = sketchState(solved, projected.curves);
				if (state.projectionError) throw new Error(state.projectionError);
				send({ type: 'sketcher:projection-solved', request: request.request, state });
			} catch (error) {
				send({ type: 'sketcher:projection-error', request: request.request,
					message: error instanceof Error ? error.message : String(error) });
			}
			return;
		}
		if (request?.type === 'mircad:resolve') {
			try {
				const sketches = request.sketches.map(({ id, snapshot }) => {
					const document = new SketchDocument();
					document.restoreSnapshot(withParameters(snapshot as SketchSnapshot, request.parameters));
					return { id, state: sketchState(document) };
				});
				send({ type: 'sketcher:resolved', request: request.request, sketches });
			} catch (error) {
				send({ type: 'sketcher:resolve-error', request: request.request, message: String(error) });
			}
			return;
		}
		if (request?.type === 'mircad:name') {
			setSketchName(request.name);
			return;
		}
		if (request?.type === 'mircad:theme') {
			const theme = findTheme(request.themeId);
			if (theme && theme !== getTheme()) setTheme(theme, false);
			return;
		}
		if (request?.type === 'mircad:grid') {
			setGridVisible(request.visible);
			return;
		}
		if (request?.type === 'mircad:fit') {
			cancelAnimationFrame(fitFrame);
			fitFrame = 0;
			const targetSession = request.session;
			const targetRequest = request.request;
			const runFit = (remainingAttempts: number) => {
				if (targetSession !== undefined && targetSession !== session) return;
				const rect = svg.getBoundingClientRect();
				if ((!rect.width || !rect.height) && remainingAttempts > 0) {
					fitFrame = requestAnimationFrame(() => {
						fitFrame = 0;
						runFit(remainingAttempts - 1);
					});
					return;
				}
				if (rect.width > 0 && rect.height > 0) viewport.resize(rect.width, rect.height);
				fit();
				lastView = undefined;
				publishView();
				if (targetRequest !== undefined && session !== undefined) {
					send({ type: 'sketcher:fitted', request: targetRequest, session, viewport: lastView });
				}
			};
			runFit(2);
			return;
		}
		if (request?.type === 'mircad:parameters') {
			if (session !== request.session) return;
			clearTimeout(timer);
			timer = 0;
			restoring = true;
			try {
				sketch.restoreSnapshot(withParameters(request.snapshot as SketchSnapshot, request.parameters));
				sketch.clearHistory();
				redraw();
				publish(false, false, true);
			} catch (error) {
				send({ type: 'sketcher:error', message: String(error) });
			} finally {
				restoring = false;
			}
			return;
		}
		if (request?.type !== 'mircad:restore' && request?.type !== 'mircad:reset') return;
		const previous = sketch.takeSnapshot();
		const previousSession = session;
		clearTimeout(timer);
		timer = 0;
		restoring = true;
		try {
			sketch.setFixedReferences([]);
			if (request.type === 'mircad:restore') {
				sketch.restoreSnapshot(withParameters(request.snapshot as SketchSnapshot, request.parameters));
			} else {
				sketch.restoreSnapshot(withParameters({ points: [], lines: [], circles: [], arcs: [],
					ellipses: [], ellipticalArcs: [], splines: [], constraints: [], idCounter: 0 }, request.parameters));
				if (request.example) addExample(sketch);
			}
			sketch.clearHistory();
			session = request.session;
			boundary = [];
			projection.show(false, [], []);
			setTypes([]);
			publish(true);
			scheduleFit();
		} catch (error) {
			sketch.setFixedReferences(geometry.primitives);
			sketch.restoreSnapshot(previous);
			session = previousSession;
			send({ type: 'sketcher:error', message: String(error) });
		} finally {
			restoring = false;
		}
	});
	send({ type: 'sketcher:ready', curves: true });
}
