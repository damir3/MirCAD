import { getGeometryKernel } from './kernel';
import { getAllGeoCurves } from './math/intersection';
import type { GeoArc, GeoCircle } from './math/intersection';
import type { SketchSnapshot } from './model/history';
import type { SketchDocument } from './model/sketch';
import type { Coordinates, EditorEvent, EditorRequest, Loop, Point2, Segment, SketchState } from './mircad-protocol';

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

function sketchState(sketch: SketchDocument): SketchState {
  const curves = getAllGeoCurves(sketch).filter(curve => !curve.isConstruction);
  const circles = curves.filter(curve => curve.type === 'circle' || curve.type === 'arc');
  const regions: SketchState['regions'] = [];
  let skippedRegions = 0;
  for (const region of getGeometryKernel().findRegions(curves)) {
    try {
      const [outer, ...holes] = region.rings.map(({ commands, points }, i) =>
        readLoop(commands, points, i === 0, circles));
      const types = (loop: Loop) => loop.segs.map(segment => segment.type).sort().join(',');
      const signature = [types(outer), ...holes.map(types).sort()].join('|');
      regions.push({ profile: { outer, holes }, area: region.area, signature });
    } catch {
      skippedRegions++;
    }
  }
  return { snapshot: sketch.takeSnapshot(), regions: regions.sort((a, b) => b.area - a.area), skippedRegions };
}

function addExample(sketch: SketchDocument): void {
  const points = [[0, 0], [60, 0], [60, 40], [0, 40]].map(([x, y]) => sketch.addPoint({ x, y }, true));
  points.forEach((p, i) => sketch.addLine(p.id, points[(i + 1) % points.length].id));
  const centre = sketch.addPoint({ x: 18, y: 20 }, true);
  const circle = sketch.addCircle(centre.id, 5);
  sketch.addRadiusConstraint(circle.id, 5, 'diameter');
}

export function connectMirCAD(sketch: SketchDocument, fit: () => void): void {
  if (parent === window) return;
  const send = (data: EditorEvent) => parent.postMessage(data, location.origin);
  let timer = 0;
  let restoring = false;
  function publish(replaced: boolean): void {
    try {
      send({ type: 'sketcher:state', state: sketchState(sketch), replaced });
    } catch (error) {
      send({ type: 'sketcher:error', message: String(error) });
    }
  }
  sketch.onChange(() => {
    if (restoring) return;
    clearTimeout(timer);
    timer = window.setTimeout(() => publish(false), 130);
  });
  window.addEventListener('message', (event: MessageEvent<EditorRequest>) => {
    if (event.origin !== location.origin || event.source !== parent) return;
    const request = event.data;
    if (request?.type === 'mircad:fit') {
      requestAnimationFrame(fit);
      return;
    }
    if (request?.type !== 'mircad:restore' && request?.type !== 'mircad:reset') return;
    const previous = sketch.takeSnapshot();
    clearTimeout(timer);
    restoring = true;
    try {
      if (request.type === 'mircad:restore') {
        sketch.restoreSnapshot(request.snapshot as SketchSnapshot);
      } else {
        sketch.restoreSnapshot({ points: [], lines: [], circles: [], arcs: [],
          ellipses: [], ellipticalArcs: [], constraints: [], idCounter: 0 });
        if (request.example) addExample(sketch);
      }
      sketch.clearHistory();
      publish(true);
      requestAnimationFrame(fit);
    } catch (error) {
      sketch.restoreSnapshot(previous);
      send({ type: 'sketcher:error', message: String(error) });
    } finally {
      restoring = false;
    }
  });
  send({ type: 'sketcher:ready' });
}
