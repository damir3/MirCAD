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
import type { Coordinates, EditorEvent, EditorRequest, Loop, NamedSide, Point2, ProjectedEdge, Segment, SketchDrawing, SketchState } from './mircad-protocol';

const tau = Math.PI * 2;
const coordinates = ({ x, y }: Point2): Coordinates => [x, y];

function reverse(segment: Segment): Segment {
  switch (segment.type) {
    case 'line':
      return { type: 'line', a: segment.b, b: segment.a };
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
      offset++; // SVG rotation is immaterial for a circle.
      const large = commands[offset++] === 1;
      const clockwise = commands[offset++] === 1;
      const to = point();
      if (Math.abs(rx - ry) > 1e-8) throw new Error('Elliptical boundaries are not supported');
      segs.push(arc(from, to, rx, large, clockwise, circles));
      from = to;
    } else {
      throw new Error('Unknown boundary command');
    }
  }
  const signedArea = points.reduce((area, a, i) => {
    const b = points[(i + 1) % points.length];
    return area + a.x * b.y - a.y * b.x;
  }, 0);
  return { segs: (signedArea > 0) === outer ? segs : segs.reverse().map(reverse) };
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

function sketchDrawing(sketch: SketchDocument, curves: GeoCurve[]): SketchDrawing {
  const used = new Set([...sketch.getCurvePrimitives()].flatMap(primitive => primitive.getPointIds(sketch)));
  const points = [...sketch.points.values()]
    .filter(point => !used.has(point.id) && Number.isFinite(point.x) && Number.isFinite(point.y))
    .map(coordinates);
  const paths = curves.flatMap(curve => {
    if (!isQueryableCurve(curve)) return [];
    const construction = Boolean(curve.isConstruction);
    if (curve.type === 'segment') {
      return [{ construction, points: [coordinates(curve.p1), coordinates(curve.p2)] }];
    }
    const range = curve.type === 'circle' || curve.type === 'ellipse' ? tau : 1;
    const segments = curve.type === 'spline' ? 20 * curve.bezierSegments.length : 64;
    if (!segments) return [];
    const parameters = Array.from({ length: segments + 1 }, (_, i) => i * range / segments);
    return [{ construction, points: pointsAtCurveParameters(curve, parameters).map(coordinates) }];
  });
  return { paths, points };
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
  return { snapshot: sketch.takeSnapshot(), drawing: sketchDrawing(sketch, authored), regions, skippedRegions,
    hasProjectionConstraints, projectionError: projectionConstraintError(sketch) };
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

export function connectMirCAD({
  sketch, fit, setSketchName, canvas: svg, viewport, redraw, setReferenceGeometry, getHoveredId,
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
  const modes = document.createElement('nav');
  modes.className = 'mircad-mode-switch';
  modes.setAttribute('aria-label', 'Workspace');
  modes.innerHTML = `
    <button id="return-to-model" class="btn-header" type="button" aria-pressed="false">Model</button>
    <button class="btn-header active" type="button" aria-pressed="true">Sketch</button>
  `;
  modes.querySelector('button')!.onclick = () => {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
      publish(false, true);
    }
    send({ type: 'sketcher:show-model' });
  };
  const brand = document.querySelector('.brand')!;
  const headerStart = document.createElement('div');
  headerStart.className = 'mircad-header-start';
  brand.replaceWith(headerStart);
  headerStart.append(brand, modes);
  const github = headerActions.querySelector<HTMLAnchorElement>('a[aria-label="GitHub"]')!;
  github.href = 'https://github.com/damir3/MirCAD';
  onThemeChange(theme => send({ type: 'sketcher:theme', themeId: theme.id }));
  let timer = 0;
  let restoring = false;
  let session: number | undefined;
  let boundary: ProjectedEdge[] = [];
  let geometry = projectionGeometry([], []);
  let boundaryError: string | undefined;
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
  const projection = createProjectionControls(sketch, svg, viewport, redraw, constructionEdges => {
    if (session === undefined) return;
    setTypes(constructionEdges);
    const state = sketchState(sketch, geometry.curves);
    projection.updateStatus(boundaryError ?? state.projectionError);
    send({ type: 'sketcher:projection-types', session, constructionEdges, state });
  }, getHoveredId);

  function publish(replaced: boolean, edited = false): void {
    if (session === undefined) return;
    try {
      const state = sketchState(sketch, geometry.curves);
      projection.updateStatus(boundaryError ?? state.projectionError);
      send({ type: 'sketcher:state', session, state, replaced, edited });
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
        boundaryError = request.error;
        projection.show(request.supported, boundary, request.constructionEdges, request.error);
        setTypes(request.constructionEdges);
        publish(false, edited);
      }
      return;
    }
    if (request?.type === 'mircad:resolve-projection') {
      try {
        if (request.constructionEdges.some(key => !request.edges.some(edge => edge.key === key))) {
          throw new Error('A Construction edge is missing. Clear its type in Projected Edges.');
        }
        const projected = projectionGeometry(request.edges, request.constructionEdges);
        const solved = solveLinkedSketch(request.snapshot as SketchSnapshot, request.links, request.edges, projected);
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
          document.restoreSnapshot(snapshot as SketchSnapshot);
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
    if (request?.type === 'mircad:fit') {
      requestAnimationFrame(fit);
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
        sketch.restoreSnapshot(request.snapshot as SketchSnapshot);
      } else {
        sketch.restoreSnapshot({ points: [], lines: [], circles: [], arcs: [],
          ellipses: [], ellipticalArcs: [], constraints: [], idCounter: 0 });
        if (request.example) addExample(sketch);
      }
      sketch.clearHistory();
      session = request.session;
      boundary = [];
      boundaryError = undefined;
      projection.show(false, [], []);
      setTypes([]);
      publish(true);
      requestAnimationFrame(fit);
    } catch (error) {
      sketch.setFixedReferences(geometry.primitives);
      sketch.restoreSnapshot(previous);
      session = previousSession;
      send({ type: 'sketcher:error', message: String(error) });
    } finally {
      restoring = false;
    }
  });
  send({ type: 'sketcher:ready' });
}
