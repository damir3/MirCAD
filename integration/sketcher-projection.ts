import './mircad-projection.css';
import { Vec2 } from './math/vector';
import type { GeoCurve } from './math/intersection';
import type { Viewport } from './canvas/viewport';
import type { SketchSnapshot } from './model/history';
import { SketchDocument, FIXED_REFERENCE_PREFIX, isFixedReferenceId } from './model/sketch';
import { SketchArc, SketchCircle, SketchLine, SketchPoint, SketchSpline, type ISketchPrimitive } from './model/types';
import type { SnapReferences } from './canvas/snapping';
import type { Coordinates, FaceKey, PointLink, ProjectedEdge, ProjectedLine } from './mircad-protocol';

const svgNamespace = 'http://www.w3.org/2000/svg';
const sameFace = (a: FaceKey, b: FaceKey) => a.feature === b.feature && a.role === b.role;

function findLine(edges: ProjectedEdge[], reference: FaceKey): ProjectedLine | undefined {
	return edges.map(edge => edge.line).find(line => line && sameFace(line.neighbour, reference)) ?? undefined;
}

function edgeFrame(line: ProjectedLine): { length: number; x: number; y: number } {
	const dx = line.b[0] - line.a[0], dy = line.b[1] - line.a[1];
	const length = Math.hypot(dx, dy);
	return { length, x: dx / length, y: dy / length };
}

export function reattachSketchReferences(
	snapshot: SketchSnapshot,
	links: PointLink[],
	edges: ProjectedEdge[],
	projected: ProjectionGeometry,
) {
	const available = new Set(projected.primitives.map(primitive => primitive.id));
	const missingReferences: string[] = [];
	const constraints = snapshot.constraints.filter(constraint => {
		if (!constraint.entityIds.some(id => isFixedReferenceId(id) && !available.has(id))) return true;
		missingReferences.push(`${constraint.name} (${constraint.id})`);
		return false;
	});
	const detachedPoints = new Map<string, boolean>();
	const retainedLinks = links.filter(link => {
		const line = findLine(edges, link.edge);
		if (line && link.along <= edgeFrame(line).length + 1e-6) return true;
		detachedPoints.set(link.point, link.wasFixed);
		missingReferences.push(`Projected edge link (${link.point})`);
		return false;
	});
	const points = snapshot.points.map(point => {
		const fixed = detachedPoints.get(point.id);
		return fixed === undefined ? point : { ...point, fixed };
	});
	return { snapshot: { ...snapshot, constraints, points }, links: retainedLinks, missingReferences };
}

export function solveLinkedSketch(
	snapshot: SketchSnapshot,
	links: PointLink[],
	edges: ProjectedEdge[],
	projected: ProjectionGeometry,
): SketchDocument {
	const positions = new Map<string, Coordinates>();
	for (const link of links) {
		if (!snapshot.points.some(point => point.id === link.point)) throw new Error(`Linked point ${link.point} is missing.`);
		const line = findLine(edges, link.edge);
		if (!line) throw new Error(`Projected edge for ${link.point} from the saved link is missing.`);
		const { length, x, y } = edgeFrame(line);
		if (link.along > length + 1e-6) throw new Error(`Linked point ${link.point} is beyond the projected edge.`);
		positions.set(link.point, [line.a[0] + x * link.along - y * link.offset, line.a[1] + y * link.along + x * link.offset]);
	}
	const document = new SketchDocument();
	document.setFixedReferences(projected.primitives);
	document.restoreSnapshot({ ...snapshot, points: snapshot.points.map(point => {
		const position = positions.get(point.id);
		return position ? { ...point, x: position[0], y: position[1], fixed: true } : point;
	}) });
	const status = document.lastSolverResult?.status;
	if (status === 'OVER_CONSTRAINED' || status === 'MAX_ITERATIONS') {
		throw new Error('The sketch constraints conflict after updating the projected geometry.');
	}
	return document;
}

function projectionCurves(edges: readonly ProjectedEdge[], construction: readonly string[]): GeoCurve[] {
	const disabled = new Set(construction);
	const point = ([x, y]: Coordinates) => new Vec2(x, y);
	return edges.flatMap(edge => edge.segments.map((segment, index): GeoCurve => {
		const id = `projection:${edge.key}:${index}`;
		const isConstruction = disabled.has(edge.key);
		switch (segment.type) {
			case 'line':
				return { type: 'segment', id, isConstruction, p1: point(segment.a), p2: point(segment.b) };
			case 'arc': {
				const center = point(segment.center);
				const { radius, start, sweep } = segment;
				const centerId = `${id}:c`;
				if (Math.abs(sweep) >= 2 * Math.PI - 1e-8) {
					return { type: 'circle', id, isConstruction, center, centerId, radius };
				}
				const at = (angle: number) => new Vec2(center.x + radius * Math.cos(angle), center.y + radius * Math.sin(angle));
				return { type: 'arc', id, isConstruction, center, centerId, radius,
					start: at(start), end: at(start + sweep), startPointId: `${id}:a`, endPointId: `${id}:b`, clockwise: sweep < 0 };
			}
			case 'cubic': {
				const control = [segment.p0, segment.p1, segment.p2, segment.p3].map(point);
				return { type: 'spline', id, isConstruction, splineType: 'control',
					points: control, pointIds: control.map((_, i) => `${id}:${i}`),
					bezierSegments: [[control[0], control[1], control[2], control[3]]] };
			}
		}
	}));
}

export interface ProjectionGeometry extends SnapReferences {
	curves: GeoCurve[];
	primitives: ISketchPrimitive[];
	edgeCurves: Map<string, string[]>;
}

export function projectionGeometry(edges: readonly ProjectedEdge[], construction: readonly string[]): ProjectionGeometry {
	const curves = projectionCurves(edges, construction);
	const primitives: ISketchPrimitive[] = [];
	function fixedPoint(id: string, { x, y }: Vec2): SketchPoint {
		const point = Object.freeze(new SketchPoint({ id, x, y, fixed: true }));
		primitives.push(point);
		return point;
	}

	// A vertex keeps its ID when its incident named edges move during a rebuild.
	const joints = new Map<string, { position: Vec2; incidents: Map<string, number> }>();
	for (const edge of edges) {
		const endpoints = edge.line ? [edge.line.a, edge.line.b] : edge.vertices;
		endpoints.forEach(([x, y], index) => {
			const coordinates = `${Math.round(x * 1e8)},${Math.round(y * 1e8)}`;
			let joint = joints.get(coordinates);
			if (!joint) {
				joint = { position: new Vec2(x, y), incidents: new Map() };
				joints.set(coordinates, joint);
			}
			joint.incidents.set(edge.key, index);
		});
	}
	const jointNames = [...joints.values()].map(({ position, incidents }) => {
		const keys = [...incidents.keys()].sort();
		const name = `${FIXED_REFERENCE_PREFIX}vertex:${keys.map(encodeURIComponent).join('|')}`;
		return { name, position, end: incidents.get(keys[0])! };
	});
	const countNames = new Map<string, number>();
	for (const { name } of jointNames) countNames.set(name, (countNames.get(name) ?? 0) + 1);
	const vertices = jointNames.map(({ name, position, end }) =>
		fixedPoint(countNames.get(name) === 1 ? name : `${name}:${end}`, position));

	const edgeCurves = new Map<string, string[]>();
	let curveIndex = 0;
	for (const edge of edges) {
		const ids: string[] = [];
		for (const segment of edge.segments) {
			const curve = curves[curveIndex++];
			const id = curve.id;
			const lineType = curve.isConstruction ? 'construction' : 'solid';
			const pointId = (suffix: string, position: Vec2) => fixedPoint(`${id}:${suffix}`, position).id;
			let primitive: ISketchPrimitive;
			switch (curve.type) {
				case 'segment': {
					const endpoints = edge.line && edge.segments.length === 1
						? edge.line : segment.type === 'line' ? { a: segment.a, b: segment.b } : undefined;
					const p1 = endpoints ? new Vec2(...endpoints.a) : curve.p1;
					const p2 = endpoints ? new Vec2(...endpoints.b) : curve.p2;
					primitive = new SketchLine({ id, p1Id: pointId('a', p1), p2Id: pointId('b', p2), lineType });
					break;
				}
				case 'circle': {
					const centerId = pointId('center', curve.center);
					primitive = new SketchCircle({ id, centerId, radius: curve.radius, lineType });
					break;
				}
				case 'arc': {
					const centerId = pointId('center', curve.center);
					const startPointId = pointId('a', curve.start);
					const endPointId = pointId('b', curve.end);
					primitive = new SketchArc({ id, centerId, startPointId, endPointId,
						radius: curve.radius, clockwise: curve.clockwise, lineType });
					break;
				}
				case 'spline': {
					const pointIds = curve.points.map((point, i) => pointId(String(i), point));
					primitive = new SketchSpline({ id, splineType: 'control', pointIds, isConstruction: curve.isConstruction });
					break;
				}
				default:
					throw new Error('Unsupported projected curve.');
			}
			primitives.push(Object.freeze(primitive));
			ids.push(id);
		}
		edgeCurves.set(edge.key, ids);
	}
	return { vertices, curves, edgeCurves, primitives };
}

export function createProjectionControls(
	sketch: SketchDocument,
	svg: SVGSVGElement,
	viewport: Viewport,
	getHoveredId: () => string | null,
) {
	const layer = document.createElementNS(svgNamespace, 'svg');
	layer.classList.add('mircad-projection-outline');
	layer.setAttribute('aria-hidden', 'true');
	svg.parentElement!.append(layer);

	let visible = false;
	let edges: ProjectedEdge[] = [];
	let construction = new Set<string>();
	let geometry: ProjectionGeometry | undefined;

	function render(): void {
		if (!visible && !layer.childElementCount) return;
		layer.replaceChildren();
		if (!visible) return;
		const hovered = getHoveredId();
		const { lineIds, arcIds, circleIds, splineIds, pointIds } = sketch.selection;
		for (const edge of edges) {
			if (edge.points.length < 2) continue;
			const points = edge.points.map(([x, y]) => viewport.worldToScreen({ x, y }));
			const path = document.createElementNS(svgNamespace, 'polyline');
			path.setAttribute('points', points.map(({ x, y }) => `${x},${y}`).join(' '));
			path.classList.add('mircad-projected-edge');
			path.classList.toggle('construction', construction.has(edge.key));
			const selected = geometry?.edgeCurves.get(edge.key)?.some(id =>
				id === hovered || lineIds.has(id) || arcIds.has(id) || circleIds.has(id) || splineIds.has(id));
			path.classList.toggle('highlighted', Boolean(selected));
			path.dataset.edge = edge.key;
			layer.append(path);
		}
		for (const vertex of geometry?.vertices ?? []) {
			const { x, y } = viewport.worldToScreen(vertex);
			const dot = document.createElementNS(svgNamespace, 'circle');
			dot.classList.add('mircad-projected-vertex');
			dot.classList.toggle('highlighted', pointIds.has(vertex.id) || vertex.id === hovered);
			dot.setAttribute('cx', String(x));
			dot.setAttribute('cy', String(y));
			dot.setAttribute('r', '2.5');
			layer.append(dot);
		}
	}

	let frame = 0;
	function scheduleRender(): void {
		if (!frame) frame = requestAnimationFrame(() => { frame = 0; render(); });
	}
	new MutationObserver(scheduleRender).observe(svg, { childList: true, subtree: true, attributes: true });
	svg.addEventListener('mousemove', scheduleRender);
	svg.addEventListener('mouseleave', scheduleRender);

	function show(supported: boolean, projection: ProjectedEdge[], types: string[]): void {
		visible = supported;
		edges = projection;
		construction = new Set(types);
		render();
	}

	function setGeometry(next: ProjectionGeometry): void {
		geometry = next;
		render();
	}

	return { show, setGeometry };
}
