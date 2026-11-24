import {
  BufferAttribute, BufferGeometry, ConeGeometry, CylinderGeometry, DoubleSide, EdgesGeometry, Group,
  LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, Path, PerspectiveCamera,
  Quaternion, Raycaster, Scene, Shape, ShapeGeometry, SphereGeometry, Vector2, Vector3,
} from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import type { BodyPick, SketchPlane } from './modelProtocol';
import type { Coordinates, Loop, Profile } from './sketchProtocol';

export const TAPER_SNAP_ANGLES = [-75, -60, -45, -30, -22.5, -15, 0, 15, 22.5, 30, 45, 60, 75] as const;
const TAPER_RADIUS_PX = 100;
const TAPER_SNAP_THRESHOLD_DEG = 3.5;
const TAPER_MAX_DEG = 89;
const MIN_ARROW_PX = 42;
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ExtrudeGizmoState {
  plane: SketchPlane;
  profile: Profile;
  signedDistance: number;
  taperAngle: number;
  isCut: boolean;
  selectedProfile?: { sketchId: number; regionIndex: number };
  selectedFace?: BodyPick;
}

export interface ExtrudeGizmoCallbacks {
  onDistanceChange: (signedDistance: number, commit: boolean) => void;
  onTaperChange: (taperAngle: number, commit: boolean) => void;
  requestRender: () => void;
}

function segStart(seg: Loop['segs'][number]): Coordinates {
  if (seg.type === 'line') return seg.a;
  if (seg.type === 'cubic') return seg.p0;
  return [seg.center[0] + seg.radius * Math.cos(seg.start), seg.center[1] + seg.radius * Math.sin(seg.start)];
}

export function loopToPoints2D(loop: Loop): [number, number][] {
  if (!loop.segs.length) return [];
  const raw: [number, number][] = [segStart(loop.segs[0])];
  for (const seg of loop.segs) {
    if (seg.type === 'line') {
      raw.push([seg.b[0], seg.b[1]]);
    } else if (seg.type === 'arc') {
      const steps = Math.max(4, Math.ceil(Math.abs(seg.sweep) / (Math.PI / 24)));
      for (let i = 1; i <= steps; i++) {
        const angle = seg.start + seg.sweep * (i / steps);
        raw.push([seg.center[0] + seg.radius * Math.cos(angle), seg.center[1] + seg.radius * Math.sin(angle)]);
      }
    } else {
      const steps = 16;
      const [p0, p1, p2, p3] = [seg.p0, seg.p1, seg.p2, seg.p3];
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, mt = 1 - t;
        const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
        raw.push([
          a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
          a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
        ]);
      }
    }
  }
  const clean: [number, number][] = [];
  for (const pt of raw) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-5) clean.push(pt);
  }
  while (clean.length > 2) {
    const first = clean[0], last = clean[clean.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5) clean.pop();
    else break;
  }
  return clean;
}

function signedArea2D(pts: readonly [number, number][]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return 0.5 * area;
}

function orientRing(pts: [number, number][], ccw: boolean): [number, number][] {
  const area = signedArea2D(pts);
  if ((area >= 0) === ccw) return pts;
  return [...pts].reverse();
}

export function profileCentroid2D(profile: Profile): [number, number] {
  const pts = loopToPoints2D(profile.outer);
  if (!pts.length) return [0, 0];
  let area2 = 0, cx = 0, cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const cross = a[0] * b[1] - b[0] * a[1];
    area2 += cross;
    cx += (a[0] + b[0]) * cross;
    cy += (a[1] + b[1]) * cross;
  }
  if (Math.abs(area2) > 1e-9) return [cx / (3 * area2), cy / (3 * area2)];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [(minX + maxX) / 2, (minY + maxY) / 2];
}

function ringsToShapeGeometry(outer: readonly [number, number][], holes: readonly (readonly [number, number][])[]): ShapeGeometry | undefined {
  if (outer.length < 3) return undefined;
  const shape = new Shape(outer.map(([x, y]) => new Vector2(x, y)));
  for (const hole of holes) {
    if (hole.length >= 3) shape.holes.push(new Path(hole.map(([x, y]) => new Vector2(x, y))));
  }
  return new ShapeGeometry(shape);
}

export function profileToWorldGeometry(plane: SketchPlane, profile: Profile): BufferGeometry | undefined {
  const outer = orientRing(loopToPoints2D(profile.outer), true);
  const holes = profile.holes.map(hole => orientRing(loopToPoints2D(hole), false)).filter(h => h.length >= 3);
  const geom = ringsToShapeGeometry(outer, holes);
  if (!geom) return undefined;
  const u = new Vector3(...plane.x_dir);
  const v = new Vector3(...plane.y_dir);
  const n = new Vector3().crossVectors(u, v).normalize();
  const basis = new Matrix4().makeBasis(u, v, n).setPosition(plane.origin[0], plane.origin[1], plane.origin[2]);
  geom.applyMatrix4(basis);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

function offsetRing2D(pts: readonly [number, number][], offset: number): [number, number][] {
  if (Math.abs(offset) < 1e-9 || pts.length < 3) return pts.map(([x, y]) => [x, y]);
  const n = pts.length;
  const edges = pts.map((a, i) => {
    const b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const tx = dx / len, ty = dy / len;
    return { tx, ty, nx: ty, ny: -tx };
  });
  const miterLimit = Math.abs(offset) * 4;
  return pts.map((p, i) => {
    const prev = edges[(i + n - 1) % n];
    const curr = edges[i];
    const det = prev.tx * curr.ty - prev.ty * curr.tx;
    if (Math.abs(det) > 1e-4) {
      const rx = offset * (curr.nx - prev.nx);
      const ry = offset * (curr.ny - prev.ny);
      const s = (rx * curr.ty - ry * curr.tx) / det;
      const dx = offset * prev.nx + s * prev.tx;
      const dy = offset * prev.ny + s * prev.ty;
      const mag = Math.hypot(dx, dy);
      if (mag <= miterLimit) return [p[0] + dx, p[1] + dy];
      const scale = miterLimit / mag;
      return [p[0] + dx * scale, p[1] + dy * scale];
    }
    const nx = prev.nx + curr.nx, ny = prev.ny + curr.ny;
    const nlen = Math.hypot(nx, ny) || 1;
    return [p[0] + offset * nx / nlen, p[1] + offset * ny / nlen];
  });
}

function buildExtrudePreviewGeometry(
  plane: SketchPlane,
  profile: Profile,
  signedDistance: number,
  taperAngleDeg: number,
): BufferGeometry | undefined {
  const absDist = Math.abs(signedDistance);
  if (absDist < 1e-4) return undefined;
  const outer = orientRing(loopToPoints2D(profile.outer), true);
  if (outer.length < 3) return undefined;
  const holes = profile.holes.map(hole => orientRing(loopToPoints2D(hole), false)).filter(h => h.length >= 3);
  const clampedAngle = Math.max(-TAPER_MAX_DEG, Math.min(TAPER_MAX_DEG, taperAngleDeg));
  const offset = absDist * Math.tan(clampedAngle * Math.PI / 180);
  const outerTop = offsetRing2D(outer, offset);
  const holesTop = holes.map(hole => offsetRing2D(hole, offset));

  const ox = plane.origin[0], oy = plane.origin[1], oz = plane.origin[2];
  const ux = plane.x_dir[0], uy = plane.x_dir[1], uz = plane.x_dir[2];
  const vx = plane.y_dir[0], vy = plane.y_dir[1], vz = plane.y_dir[2];
  const normal = new Vector3(ux, uy, uz).cross(new Vector3(vx, vy, vz)).normalize();
  const nx = normal.x, ny = normal.y, nz = normal.z;

  const positions: number[] = [];
  const push3D = (u: number, v: number, h: number) => {
    positions.push(ox + u * ux + v * vx + h * nx, oy + u * uy + v * vy + h * ny, oz + u * uz + v * vz + h * nz);
  };
  const appendCap = (geom: ShapeGeometry | undefined, h: number, flip: boolean) => {
    if (!geom) return;
    const pos = geom.getAttribute('position');
    const idx = geom.getIndex();
    if (!idx) return;
    const arr = idx.array;
    for (let i = 0; i < arr.length; i += 3) {
      const a = arr[i], b = flip ? arr[i + 2] : arr[i + 1], c = flip ? arr[i + 1] : arr[i + 2];
      push3D(pos.getX(a), pos.getY(a), h);
      push3D(pos.getX(b), pos.getY(b), h);
      push3D(pos.getX(c), pos.getY(c), h);
    }
    geom.dispose();
  };

  const flipBase = signedDistance > 0;
  appendCap(ringsToShapeGeometry(outer, holes), 0, flipBase);
  appendCap(ringsToShapeGeometry(outerTop, holesTop), signedDistance, !flipBase);

  const ringPairs: [readonly [number, number][], readonly [number, number][]][] = [
    [outer, outerTop],
    ...holes.map((h, i): [readonly [number, number][], readonly [number, number][]] => [h, holesTop[i]]),
  ];
  for (const [baseRing, topRing] of ringPairs) {
    const count = baseRing.length;
    for (let i = 0; i < count; i++) {
      const next = (i + 1) % count;
      const b0 = baseRing[i], b1 = baseRing[next];
      const t0 = topRing[i], t1 = topRing[next];
      if (signedDistance > 0) {
        push3D(b0[0], b0[1], 0);
        push3D(b1[0], b1[1], 0);
        push3D(t1[0], t1[1], signedDistance);
        push3D(b0[0], b0[1], 0);
        push3D(t1[0], t1[1], signedDistance);
        push3D(t0[0], t0[1], signedDistance);
      } else {
        push3D(b0[0], b0[1], 0);
        push3D(t1[0], t1[1], signedDistance);
        push3D(b1[0], b1[1], 0);
        push3D(b0[0], b0[1], 0);
        push3D(t0[0], t0[1], signedDistance);
        push3D(t1[0], t1[1], signedDistance);
      }
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geometry.computeVertexNormals();
  return geometry;
}

function snapTaperAngle(rawDeg: number, disableSnap: boolean): { angle: number; snapped: boolean } {
  const clamped = Math.max(-TAPER_MAX_DEG, Math.min(TAPER_MAX_DEG, rawDeg));
  if (!disableSnap) {
    let best: number | undefined;
    let bestDist = Infinity;
    for (const candidate of TAPER_SNAP_ANGLES) {
      const dist = Math.abs(clamped - candidate);
      if (dist <= TAPER_SNAP_THRESHOLD_DEG && dist < bestDist) {
        best = candidate;
        bestDist = dist;
      }
    }
    if (best !== undefined) return { angle: best, snapped: true };
  }
  return { angle: Math.round(clamped * 2) / 2, snapped: false };
}

function formatAngle(angle: number): string {
  const abs = Math.abs(angle);
  const text = Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
  if (angle > 0) return `+${text}°`;
  if (angle < 0) return `-${text}°`;
  return '0°';
}

function formatDistance(distance: number): string {
  const rounded = Math.round(distance * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} mm`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  }
  return el;
}

export function createExtrudeGizmo(
  host: HTMLElement,
  scene: Scene,
  camera: PerspectiveCamera,
  controls: OrbitControls,
  callbacks: ExtrudeGizmoCallbacks,
) {
  let state: ExtrudeGizmoState | undefined;
  let anchor3D = new Vector3();
  let normal3D = new Vector3(0, 0, 1);
  let arrowHovered = false;
  let arrowDrag: { pointerId: number; startDist: number; startT: number } | undefined;
  let taperDrag: { pointerId: number } | undefined;
  let taperHovered = false;
  let snappedAngle = true;

  // 3D Preview mesh
  const previewFillMaterial = new MeshBasicMaterial({
    transparent: true, opacity: 0.28, depthWrite: false, side: DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  const previewEdgeMaterial = new LineBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false });
  const previewMesh = new Mesh(new BufferGeometry(), previewFillMaterial);
  const previewEdges = new LineSegments(new BufferGeometry(), previewEdgeMaterial);
  previewMesh.renderOrder = 6;
  previewEdges.renderOrder = 7;
  const previewGroup = new Group();
  previewGroup.visible = false;
  previewGroup.add(previewMesh, previewEdges);
  scene.add(previewGroup);

  // 3D Distance Arrow gizmo
  const arrowMaterial = new MeshBasicMaterial({ depthTest: false, depthWrite: false, transparent: true, opacity: 0.95 });
  const arrowHitMaterial = new MeshBasicMaterial({ visible: false });
  const anchorDot = new Mesh(new SphereGeometry(1, 14, 10), arrowMaterial);
  const shaftGeo = new CylinderGeometry(1, 1, 1, 10);
  shaftGeo.translate(0, 0.5, 0);
  const shaftMesh = new Mesh(shaftGeo, arrowMaterial);
  const shaftHitMesh = new Mesh(shaftGeo, arrowHitMaterial);
  const coneGeo = new ConeGeometry(1, 1, 16);
  coneGeo.translate(0, 0.5, 0);
  const coneMesh = new Mesh(coneGeo, arrowMaterial);
  const coneHitMesh = new Mesh(coneGeo, arrowHitMaterial);
  anchorDot.renderOrder = 20;
  shaftMesh.renderOrder = 21;
  coneMesh.renderOrder = 22;
  const arrowGroup = new Group();
  arrowGroup.visible = false;
  arrowGroup.add(anchorDot, shaftMesh, shaftHitMesh, coneMesh, coneHitMesh);
  scene.add(arrowGroup);
  const arrowHitMeshes = [coneHitMesh, shaftHitMesh];

  // 2D Taper Angle Semicircle SVG Overlay
  const svg = svgEl('svg', { class: 'mircad-extrude-gizmo', 'aria-hidden': 'true' });
  const gizmoRoot = svgEl('g');
  const trackArc = svgEl('path', { class: 'mircad-taper-track' });
  const trackHit = svgEl('path', { class: 'mircad-taper-hit' });
  const sweepArc = svgEl('path', { class: 'mircad-taper-sweep' });
  const radialLine = svgEl('line', { class: 'mircad-taper-radial' });
  const ticksGroup = svgEl('g');
  const tickLines = TAPER_SNAP_ANGLES.map(angle => {
    const major = angle === 0 || Math.abs(angle) === 45;
    const line = svgEl('line', { class: major ? 'mircad-taper-tick major' : 'mircad-taper-tick' });
    ticksGroup.append(line);
    return { angle, line };
  });
  const handleHit = svgEl('circle', { class: 'mircad-taper-handle-hit', r: '16' });
  const handleDot = svgEl('circle', { class: 'mircad-taper-handle', r: '7' });
  const anglePillGroup = svgEl('g', { class: 'mircad-gizmo-pill' });
  const anglePillBg = svgEl('rect', { rx: '4', ry: '4' });
  const anglePillText = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
  anglePillGroup.append(anglePillBg, anglePillText);

  const distPillGroup = svgEl('g', { class: 'mircad-gizmo-pill' });
  const distPillBg = svgEl('rect', { rx: '4', ry: '4' });
  const distPillText = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
  distPillGroup.append(distPillBg, distPillText);

  gizmoRoot.append(trackArc, sweepArc, radialLine, ticksGroup, trackHit, handleHit, handleDot, anglePillGroup, distPillGroup);
  svg.append(gizmoRoot);
  svg.style.display = 'none';
  host.append(svg);

  const raycaster = new Raycaster();
  const upAxis = new Vector3(0, 1, 0);
  const viewDir = new Vector3();
  const tempQuat = new Quaternion();
  const tempDir = new Vector3();
  const tempTip = new Vector3();
  const projectedAnchor = new Vector3();
  const projectedTip = new Vector3();
  let lastCenter = { x: 0, y: 0 };
  let previewSignature = '';

  function worldPerPixelAt(point: Vector3): number {
    const height = host.clientHeight;
    if (!height) return 0.1;
    camera.updateMatrixWorld();
    camera.getWorldDirection(viewDir);
    const depth = point.clone().sub(camera.position).dot(viewDir);
    const effective = depth > camera.near ? depth : Math.max(camera.near * 10, camera.position.distanceTo(point));
    return 2 * effective * Math.tan(Math.PI * camera.fov / 360) / height;
  }

  function rebuildPreview(): void {
    if (!state) {
      previewGroup.visible = false;
      previewSignature = '';
      return;
    }
    const sig = `${state.signedDistance.toFixed(4)}|${state.taperAngle.toFixed(3)}|${state.isCut}|${state.plane.origin.join(',')}`;
    if (sig === previewSignature && previewMesh.geometry.getAttribute('position')) return;
    previewSignature = sig;
    previewMesh.geometry.dispose();
    previewEdges.geometry.dispose();
    const geom = buildExtrudePreviewGeometry(state.plane, state.profile, state.signedDistance, state.taperAngle);
    if (!geom) {
      previewMesh.geometry = new BufferGeometry();
      previewEdges.geometry = new BufferGeometry();
      previewGroup.visible = false;
      return;
    }
    previewMesh.geometry = geom;
    previewEdges.geometry = new EdgesGeometry(geom, 24);
    previewGroup.visible = true;
  }

  function applyPreviewColors(theme: Theme): void {
    const color = state?.isCut ? theme.ui['cad-red'] : theme.canvas.primary;
    previewFillMaterial.color.set(color);
    previewEdgeMaterial.color.set(color);
    arrowMaterial.color.set(arrowHovered || arrowDrag ? theme.canvas.selected : color);
  }

  let currentTheme: Theme | undefined;

  function setTheme(theme: Theme): void {
    currentTheme = theme;
    applyPreviewColors(theme);
  }

  function updatePill(group: SVGGElement, bg: SVGRectElement, text: SVGTextElement, label: string, x: number, y: number): void {
    text.textContent = label;
    const width = Math.max(38, label.length * 7.2 + 12);
    const height = 22;
    bg.setAttribute('x', String(x - width / 2));
    bg.setAttribute('y', String(y - height / 2));
    bg.setAttribute('width', String(width));
    bg.setAttribute('height', String(height));
    text.setAttribute('x', String(x));
    text.setAttribute('y', String(y));
    group.style.display = '';
  }

  function sync(): void {
    if (!state) {
      arrowGroup.visible = false;
      previewGroup.visible = false;
      svg.style.display = 'none';
      return;
    }
    const width = host.clientWidth, height = host.clientHeight;
    if (!width || !height) return;

    camera.updateMatrixWorld();
    const wpp = worldPerPixelAt(anchor3D);
    const sign = state.signedDistance < 0 ? -1 : 1;
    tempDir.copy(normal3D).multiplyScalar(sign);
    const absDist = Math.abs(state.signedDistance);
    const minLen = MIN_ARROW_PX * wpp;
    const shaftLen = Math.max(absDist, minLen);
    const coneLen = 18 * wpp;
    const coneRad = 6.5 * wpp;
    const shaftRad = (arrowHovered || arrowDrag ? 2.4 : 1.7) * wpp;

    tempQuat.setFromUnitVectors(upAxis, tempDir);
    anchorDot.position.copy(anchor3D);
    anchorDot.scale.setScalar(3.5 * wpp);

    shaftMesh.position.copy(anchor3D);
    shaftMesh.quaternion.copy(tempQuat);
    shaftMesh.scale.set(shaftRad, shaftLen, shaftRad);

    shaftHitMesh.position.copy(anchor3D);
    shaftHitMesh.quaternion.copy(tempQuat);
    shaftHitMesh.scale.set(11 * wpp, shaftLen, 11 * wpp);

    tempTip.copy(anchor3D).addScaledVector(tempDir, shaftLen);
    coneMesh.position.copy(tempTip);
    coneMesh.quaternion.copy(tempQuat);
    coneMesh.scale.set(coneRad, coneLen, coneRad);

    coneHitMesh.position.copy(tempTip);
    coneHitMesh.quaternion.copy(tempQuat);
    coneHitMesh.scale.set(15 * wpp, coneLen * 1.4, 15 * wpp);

    arrowGroup.visible = true;
    arrowGroup.updateMatrixWorld(true);

    // Project anchor3D to 2D screen for the 100px upward semicircle
    projectedAnchor.copy(anchor3D).project(camera);
    if (projectedAnchor.z > 1 || projectedAnchor.z < -1) {
      svg.style.display = 'none';
      return;
    }
    const cx = (projectedAnchor.x * 0.5 + 0.5) * width;
    const cy = (-projectedAnchor.y * 0.5 + 0.5) * height;
    lastCenter = { x: cx, y: cy };

    const R = TAPER_RADIUS_PX;
    const arcD = `M ${(cx - R).toFixed(1)} ${cy.toFixed(1)} A ${R} ${R} 0 0 1 ${(cx + R).toFixed(1)} ${cy.toFixed(1)}`;
    trackArc.setAttribute('d', arcD);
    trackHit.setAttribute('d', arcD);

    const rad = state.taperAngle * Math.PI / 180;
    const hx = cx + R * Math.sin(rad);
    const hy = cy - R * Math.cos(rad);

    if (Math.abs(state.taperAngle) > 0.05) {
      const topX = cx, topY = cy - R;
      const sweepFlag = state.taperAngle > 0 ? 1 : 0;
      sweepArc.setAttribute('d', `M ${topX.toFixed(1)} ${topY.toFixed(1)} A ${R} ${R} 0 0 ${sweepFlag} ${hx.toFixed(1)} ${hy.toFixed(1)}`);
      sweepArc.style.display = '';
    } else {
      sweepArc.style.display = 'none';
    }

    radialLine.setAttribute('x1', cx.toFixed(1));
    radialLine.setAttribute('y1', cy.toFixed(1));
    radialLine.setAttribute('x2', hx.toFixed(1));
    radialLine.setAttribute('y2', hy.toFixed(1));

    for (const { angle, line } of tickLines) {
      const a = angle * Math.PI / 180;
      const sin = Math.sin(a), cos = Math.cos(a);
      const isMajor = angle === 0 || Math.abs(angle) === 45;
      const isActive = Math.abs(state.taperAngle - angle) < 0.05;
      const inner = R - (isMajor ? 7 : 4.5);
      const outer = R + (isMajor ? 7 : 4.5);
      line.setAttribute('x1', (cx + inner * sin).toFixed(1));
      line.setAttribute('y1', (cy - inner * cos).toFixed(1));
      line.setAttribute('x2', (cx + outer * sin).toFixed(1));
      line.setAttribute('y2', (cy - outer * cos).toFixed(1));
      line.classList.toggle('active', isActive);
    }

    handleHit.setAttribute('cx', hx.toFixed(1));
    handleHit.setAttribute('cy', hy.toFixed(1));
    handleDot.setAttribute('cx', hx.toFixed(1));
    handleDot.setAttribute('cy', hy.toFixed(1));
    handleDot.setAttribute('r', taperDrag || taperHovered ? '8.5' : '7');
    handleDot.classList.toggle('active', Boolean(taperDrag || taperHovered));
    handleDot.classList.toggle('snapped', snappedAngle);

    const pillR = R + 24;
    const px = cx + pillR * Math.sin(rad);
    const py = cy - pillR * Math.cos(rad);
    updatePill(anglePillGroup, anglePillBg, anglePillText, formatAngle(state.taperAngle), px, py);

    // Distance pill near the 3D arrow tip
    projectedTip.copy(tempTip).addScaledVector(tempDir, coneLen * 0.5).project(camera);
    if (projectedTip.z >= -1 && projectedTip.z <= 1) {
      const tx = (projectedTip.x * 0.5 + 0.5) * width;
      const ty = (-projectedTip.y * 0.5 + 0.5) * height;
      updatePill(distPillGroup, distPillBg, distPillText, formatDistance(state.signedDistance), tx + 42, ty);
    } else {
      distPillGroup.style.display = 'none';
    }

    svg.classList.toggle('is-cut', state.isCut);
    svg.style.display = '';
  }

  function setState(next: ExtrudeGizmoState | undefined): void {
    const profileChanged = !state || !next || state.profile !== next.profile || state.plane !== next.plane;
    state = next ? { ...next } : undefined;
    if (state) {
      if (profileChanged) {
        const [cu, cv] = profileCentroid2D(state.profile);
        const { origin, x_dir: x, y_dir: y } = state.plane;
        anchor3D.set(
          origin[0] + cu * x[0] + cv * y[0],
          origin[1] + cu * x[1] + cv * y[1],
          origin[2] + cu * x[2] + cv * y[2],
        );
        normal3D.set(x[0], x[1], x[2]).cross(new Vector3(y[0], y[1], y[2])).normalize();
        previewSignature = '';
      }
      snappedAngle = TAPER_SNAP_ANGLES.some(a => Math.abs(state!.taperAngle - a) < 0.05);
      rebuildPreview();
      if (currentTheme) applyPreviewColors(currentTheme);
    } else {
      arrowHovered = false;
      taperHovered = false;
      if (arrowDrag || taperDrag) {
        arrowDrag = undefined;
        taperDrag = undefined;
        controls.enabled = true;
      }
      previewGroup.visible = false;
      previewSignature = '';
    }
    sync();
  }

  function projectRayToAxis(ndc: Vector2): number | undefined {
    camera.updateMatrixWorld();
    raycaster.setFromCamera(ndc, camera);
    const ro = raycaster.ray.origin;
    const rd = raycaster.ray.direction;
    const w = anchor3D.clone().sub(ro);
    const b = normal3D.dot(rd);
    const denom = 1 - b * b;
    if (denom < 1e-4) return undefined;
    const d = normal3D.dot(w);
    const e = rd.dot(w);
    return (b * e - d) / denom;
  }

  function isArrowHit(ndc: Vector2): boolean {
    if (!state || !arrowGroup.visible) return false;
    sync();
    raycaster.setFromCamera(ndc, camera);
    return raycaster.intersectObjects(arrowHitMeshes, false).length > 0;
  }

  function setArrowHovered(hovered: boolean): boolean {
    if (arrowHovered === hovered) return false;
    arrowHovered = hovered;
    if (currentTheme) applyPreviewColors(currentTheme);
    sync();
    return true;
  }

  function beginArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
    if (!state || !isArrowHit(ndc)) return false;
    const startT = projectRayToAxis(ndc);
    if (startT === undefined) return false;
    arrowDrag = { pointerId: event.pointerId, startDist: state.signedDistance, startT };
    controls.enabled = false;
    if (currentTheme) applyPreviewColors(currentTheme);
    sync();
    return true;
  }

  function moveArrowDrag(event: PointerEvent, ndc: Vector2): boolean {
    if (!arrowDrag || !state || event.pointerId !== arrowDrag.pointerId) return false;
    const t = projectRayToAxis(ndc);
    if (t === undefined) return true;
    const raw = arrowDrag.startDist + (t - arrowDrag.startT);
    const step = event.shiftKey ? 0.1 : 0.5;
    const snapped = Math.round(raw / step) * step;
    if (Math.abs(snapped - state.signedDistance) < 1e-6) return true;
    state.signedDistance = snapped;
    rebuildPreview();
    sync();
    callbacks.onDistanceChange(snapped, false);
    callbacks.requestRender();
    return true;
  }

  function endArrowDrag(event: PointerEvent): boolean {
    if (!arrowDrag || event.pointerId !== arrowDrag.pointerId) return false;
    arrowDrag = undefined;
    controls.enabled = true;
    if (currentTheme) applyPreviewColors(currentTheme);
    sync();
    if (state) callbacks.onDistanceChange(state.signedDistance, true);
    callbacks.requestRender();
    return true;
  }

  // 2D Taper semicircle pointer events
  function updateTaperFromEvent(event: PointerEvent, commit: boolean): void {
    if (!state) return;
    const rect = host.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    const dx = px - lastCenter.x;
    const dy = lastCenter.y - py;
    let rawDeg: number;
    if (dy < 0 && Math.abs(dx) > 4) {
      rawDeg = dx < 0 ? -TAPER_MAX_DEG : TAPER_MAX_DEG;
    } else {
      rawDeg = Math.atan2(dx, Math.max(0, dy)) * 180 / Math.PI;
    }
    const result = snapTaperAngle(rawDeg, event.shiftKey);
    snappedAngle = result.snapped;
    const changed = Math.abs(result.angle - state.taperAngle) > 1e-6;
    state.taperAngle = result.angle;
    if (changed) {
      rebuildPreview();
      sync();
      callbacks.onTaperChange(result.angle, commit);
      callbacks.requestRender();
    } else if (commit) {
      callbacks.onTaperChange(result.angle, true);
    }
  }

  for (const target of [handleHit, trackHit]) {
    target.addEventListener('pointerenter', () => {
      taperHovered = true;
      sync();
    });
    target.addEventListener('pointerleave', () => {
      taperHovered = false;
      sync();
    });
    target.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || !state) return;
      event.stopPropagation();
      event.preventDefault();
      taperDrag = { pointerId: event.pointerId };
      controls.enabled = false;
      target.setPointerCapture(event.pointerId);
      updateTaperFromEvent(event, false);
    });
    target.addEventListener('pointermove', event => {
      if (!taperDrag || event.pointerId !== taperDrag.pointerId) return;
      event.stopPropagation();
      updateTaperFromEvent(event, false);
    });
    const finishTaper = (event: PointerEvent) => {
      if (!taperDrag || event.pointerId !== taperDrag.pointerId) return;
      event.stopPropagation();
      taperDrag = undefined;
      controls.enabled = true;
      updateTaperFromEvent(event, true);
      sync();
    };
    target.addEventListener('pointerup', finishTaper);
    target.addEventListener('pointercancel', finishTaper);
  }

  return {
    setState,
    setTheme,
    sync,
    isArrowHit,
    setArrowHovered,
    beginArrowDrag,
    moveArrowDrag,
    endArrowDrag,
    isDragging: () => Boolean(arrowDrag || taperDrag),
    isArrowActive: () => Boolean(arrowHovered || arrowDrag),
    getState: () => state,
  };
}
