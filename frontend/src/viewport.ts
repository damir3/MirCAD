import {
  Box3, BufferAttribute, BufferGeometry, Color, DirectionalLight, EdgesGeometry, GridHelper, Group,
  HemisphereLight, LineBasicMaterial, LineDashedMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, Points, PointsMaterial,
  DoubleSide, Matrix4, PerspectiveCamera, PlaneGeometry, Raycaster, Scene, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import type { BodyPick, DisplayBody, DisplaySketch, ModelMesh, SketchPlane } from './modelProtocol';
import type { Coordinates } from './sketchProtocol';

function samePlane(a: SketchPlane | undefined, b: SketchPlane | undefined): boolean {
  if (a === b) return true;
  return Boolean(a && b && a.x_dir === b.x_dir && a.y_dir === b.y_dir
    && a.origin.every((value, i) => value === b.origin[i]));
}

export function createViewport(host: HTMLElement, initialTheme: Theme, onSelect: (pick: BodyPick | undefined) => void) {
  let theme = initialTheme;
  let selection: BodyPick | undefined;
  let facePicking = true;
  let selectedSketch: number | undefined;
  let bodiesVisible = true;
  let sketchesVisible = true;
  let hiddenBodies: ReadonlySet<number> = new Set();
  let hiddenSketches: ReadonlySet<number> = new Set();
  const renderer = new WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.domElement.setAttribute('aria-label', '3D model viewport');
  host.append(renderer.domElement);

  const scene = new Scene();
  scene.background = new Color(theme.canvas.background);
  const camera = new PerspectiveCamera(35, 1, 0.01, 10_000);
  camera.up.set(0, 0, 1);
  const controls = new OrbitControls(camera, renderer.domElement);
  const light = new DirectionalLight(0xffffff, 3.2);
  light.position.set(-35, -80, 115);
  scene.add(light, new HemisphereLight(0xf4f9ff, 0x8296aa, 2.15));

  const material = new MeshStandardMaterial({ color: 0x8eb3d4, roughness: 0.62 });
  const edgeMaterial = new LineBasicMaterial({ color: 0x294966, transparent: true, opacity: 0.7 });
  const selectedMaterial = material.clone();
  const selectedEdges = edgeMaterial.clone();
  const models = new Map<number, {
    surface: Mesh<BufferGeometry, MeshStandardMaterial>;
    edges: LineSegments<BufferGeometry, LineBasicMaterial>;
    mesh: ModelMesh;
    faceTriangles: Map<number, number[]>;
  }>();
  const sketches = new Map<number, {
    data: DisplaySketch;
    group: Group;
    lines: LineSegments<BufferGeometry, LineBasicMaterial>;
    construction: LineSegments<BufferGeometry, LineDashedMaterial>;
    points: Points<BufferGeometry, PointsMaterial>;
  }>();
  const sketchLines = new LineBasicMaterial({ transparent: true, opacity: 0.9, depthTest: false, depthWrite: false });
  const sketchConstruction = new LineDashedMaterial({ transparent: true, opacity: 0.65,
    depthTest: false, depthWrite: false, dashSize: 1.6, gapSize: 0.8 });
  const sketchPoints = new PointsMaterial({ size: 4, sizeAttenuation: false,
    transparent: true, depthTest: false, depthWrite: false });
  const highlightedLines = sketchLines.clone();
  const highlightedConstruction = sketchConstruction.clone();
  const highlightedPoints = sketchPoints.clone();
  highlightedLines.opacity = 1;
  highlightedConstruction.opacity = 1;
  highlightedPoints.size = 6;
  let datumPlane: SketchPlane | undefined;
  const datumGeometry = new PlaneGeometry(1, 1);
  const datumFill = new Mesh(datumGeometry, new MeshBasicMaterial({
    side: DoubleSide, transparent: true, opacity: 0.12, depthWrite: false,
  }));
  const datumOutline = new LineSegments(new EdgesGeometry(datumGeometry), new LineBasicMaterial({
    transparent: true, opacity: 0.8, depthWrite: false,
  }));
  const datum = new Group();
  datum.visible = false;
  datum.add(datumFill, datumOutline);
  scene.add(datum);
  const hoverOverlay = makeOverlay(0.44);
  const selectedOverlay = makeOverlay(0.72);
  let hovered: BodyPick | undefined;
  let grid: GridHelper | undefined;
  const raycaster = new Raycaster();
  let pointerStart: { id: number; x: number; y: number } | undefined;
  let hoverPosition: { x: number; y: number } | undefined;
  let hoverFrame = 0;

  function makeOverlay(opacity: number) {
    const material = new MeshBasicMaterial({
      transparent: true, opacity, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const surface = new Mesh(new BufferGeometry(), material);
    surface.visible = false;
    surface.renderOrder = 1;
    scene.add(surface);
    return { surface, pick: undefined as BodyPick | undefined };
  }

  function samePick(a: BodyPick | undefined, b: BodyPick | undefined): boolean {
    return a?.body === b?.body && a?.face === b?.face;
  }

  function pickAt(x: number, y: number): BodyPick | undefined {
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height || x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return;
    const pointer = new Vector2((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
    const surfaces = [...models.values()].map(model => model.surface).filter(surface => surface.visible);
    camera.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(surfaces, false)[0];
    if (!hit) return;
    const body = hit.object.userData.body as number;
    return { body, face: hit.faceIndex == null ? undefined : models.get(body)?.mesh.faces[hit.faceIndex] };
  }

  function paintOverlay(overlay: typeof hoverOverlay, pick: BodyPick | undefined): boolean {
    const model = pick && models.get(pick.body);
    const triangles = pick?.face === undefined || !model?.surface.visible
      ? undefined : model.faceTriangles.get(pick.face);
    const active = triangles ? pick : undefined;
    if (samePick(overlay.pick, active)) return false;
    const { surface } = overlay;
    surface.geometry.dispose();
    surface.geometry = new BufferGeometry();
    surface.visible = Boolean(triangles);
    overlay.pick = active;
    if (triangles && model) {
      // All triangles of the B-rep face, including non-contiguous triangles in the mesh.
      const { indices, positions } = model.mesh;
      const vertices = new Float32Array(triangles.length * 9);
      let offset = 0;
      for (const index of triangles) {
        for (let i = 0; i < 3; i++) {
          const point = indices[index + i] * 3;
          vertices[offset++] = positions[point];
          vertices[offset++] = positions[point + 1];
          vertices[offset++] = positions[point + 2];
        }
      }
      surface.geometry.setAttribute('position', new BufferAttribute(vertices, 3));
    }
    return true;
  }

  function syncFaceHighlights(): boolean {
    const hoverChanged = paintOverlay(hoverOverlay, samePick(hovered, selection) ? undefined : hovered);
    const selectionChanged = paintOverlay(selectedOverlay, selection);
    return hoverChanged || selectionChanged;
  }

  function clearHover(): void {
    hoverPosition = undefined;
    hovered = undefined;
    if (syncFaceHighlights()) render();
  }

  function scheduleHover(): void {
    if (!facePicking || !hoverPosition || hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      if (!facePicking || !hoverPosition) return;
      const { x, y } = hoverPosition;
      hovered = pickAt(x, y);
      if (syncFaceHighlights()) render();
    });
  }

  renderer.domElement.addEventListener('pointerdown', event => {
    if (!event.isPrimary) return;
    clearHover();
    if (event.button === 0) pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  renderer.domElement.addEventListener('pointermove', event => {
    if (!event.isPrimary || event.pointerType === 'touch') return;
    if (event.buttons) {
      clearHover();
      return;
    }
    hoverPosition = { x: event.clientX, y: event.clientY };
    scheduleHover();
  });
  renderer.domElement.addEventListener('pointerleave', clearHover);
  renderer.domElement.addEventListener('pointercancel', () => {
    pointerStart = undefined;
    clearHover();
  });
  renderer.domElement.addEventListener('pointerup', event => {
    const start = pointerStart;
    pointerStart = undefined;
    if (event.pointerType !== 'touch' && !event.buttons) {
      hoverPosition = { x: event.clientX, y: event.clientY };
      scheduleHover();
    }
    if (!facePicking || !start || start.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 4) {
      onSelect(pickAt(event.clientX, event.clientY));
    }
  });

  function render(): void {
    if (host.clientWidth && host.clientHeight) renderer.render(scene, camera);
  }

  function contentBounds(): Box3 {
    const bounds = new Box3();
    for (const { surface } of models.values()) {
      if (surface.visible && surface.geometry.boundingBox) bounds.union(surface.geometry.boundingBox);
    }
    for (const { group, lines, construction, points } of sketches.values()) {
      if (!group.visible) continue;
      for (const primitive of [lines, construction, points]) {
        if (primitive.geometry.boundingBox) bounds.union(primitive.geometry.boundingBox);
      }
    }
    return bounds;
  }

  function syncDatumPlane(): void {
    if (!datumPlane) return;
    const bounds = contentBounds();
    const origin = new Vector3(...datumPlane.origin);
    const u = new Vector3(...datumPlane.x_dir);
    const v = new Vector3(...datumPlane.y_dir);
    const normal = new Vector3().crossVectors(u, v);
    const center = bounds.getCenter(new Vector3()).sub(origin);
    const size = bounds.isEmpty() ? 55 : Math.max(20, 1.1 * bounds.getSize(new Vector3()).length());
    datum.position.copy(origin).addScaledVector(u, center.dot(u)).addScaledVector(v, center.dot(v));
    datum.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(u, v, normal));
    datum.scale.set(size, size, 1);
  }

  function setDatumPlane(plane: SketchPlane | undefined): void {
    if (samePlane(datumPlane, plane)) return;
    datumPlane = plane;
    datum.visible = Boolean(plane);
    syncDatumPlane();
    render();
  }

  function resetGrid(): void {
    if (grid) {
      scene.remove(grid);
      grid.dispose();
    }
    const bounds = contentBounds();
    const center = bounds.getCenter(new Vector3());
    const size = bounds.isEmpty() ? 120 : Math.max(10, bounds.getSize(new Vector3()).length() * 2);
    const step = 10 ** Math.floor(Math.log10(size / 6));
    const divisions = Math.min(40, Math.max(6, Math.ceil(size / step)));
    grid = new GridHelper(step * divisions, divisions, theme.ui['border-strong'], theme.ui['border-color']);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(center.x, center.y, -0.04);
    scene.add(grid);
  }

  function fit(): void {
    const bounds = contentBounds();
    if (datum.visible) bounds.expandByObject(datum);
    const center = bounds.getCenter(new Vector3());
    const extent = bounds.isEmpty() ? 60 : Math.max(1, bounds.getSize(new Vector3()).length());
    const verticalHalfAngle = Math.PI * camera.fov / 360;
    const limitingHalfAngle = Math.atan(Math.tan(verticalHalfAngle) * Math.min(1, camera.aspect));
    const distance = 0.66 * extent / Math.sin(limitingHalfAngle);
    camera.near = Math.max(0.001, extent / 1000);
    camera.far = Math.max(extent * 100, distance * 4);
    camera.updateProjectionMatrix();
    camera.position.copy(center).addScaledVector(new Vector3(1, -1.55, 1.06).normalize(), distance);
    controls.target.copy(center);
    controls.update();
    render();
  }

  controls.addEventListener('change', () => {
    render();
    scheduleHover();
  });
  const observer = new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    render();
    scheduleHover();
  });
  observer.observe(host);
  setTheme(theme);
  fit();

  function releaseModels(): void {
    for (const { surface, edges } of models.values()) {
      scene.remove(surface, edges);
      surface.geometry.dispose();
      edges.geometry.dispose();
    }
    models.clear();
    hovered = undefined;
    syncFaceHighlights();
  }

  function clear(): void {
    releaseModels();
    syncDatumPlane();
    resetGrid();
    render();
  }

  function update(bodies: DisplayBody[], refit: boolean): void {
    releaseModels();
    for (const { id, mesh } of bodies) {
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
      geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
      geometry.setIndex(new BufferAttribute(mesh.indices, 1));
      geometry.computeBoundingBox();
      const surface = new Mesh(geometry, material);
      surface.visible = bodiesVisible && !hiddenBodies.has(id);
      surface.userData.body = id;
      const edges = new LineSegments(new EdgesGeometry(geometry, 24), edgeMaterial);
      edges.visible = surface.visible;
      edges.renderOrder = 2;
      const faceTriangles = new Map<number, number[]>();
      mesh.faces.forEach((face, triangle) => {
        const group = faceTriangles.get(face);
        if (group) group.push(triangle * 3);
        else faceTriangles.set(face, [triangle * 3]);
      });
      models.set(id, { surface, edges, mesh, faceTriangles });
      scene.add(surface, edges);
    }
    syncSelection();
    syncDatumPlane();
    resetGrid();
    if (refit) fit();
    else render();
    scheduleHover();
  }

  function disposeSketch(view: NonNullable<ReturnType<typeof sketches.get>>): void {
    scene.remove(view.group);
    view.lines.geometry.dispose();
    view.construction.geometry.dispose();
    view.points.geometry.dispose();
  }

  function makeSketch(data: DisplaySketch) {
    const { origin, x_dir: x, y_dir: y } = data.plane;
    function append(buffer: number[], [u, v]: Coordinates): void {
      buffer.push(origin[0] + u * x[0] + v * y[0], origin[1] + u * x[1] + v * y[1], origin[2] + u * x[2] + v * y[2]);
    }
    function makeGeometry(positions: number[]): BufferGeometry {
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
      geometry.computeBoundingBox();
      return geometry;
    }
    const linePositions: number[] = [], dashedPositions: number[] = [], pointPositions: number[] = [];
    function addPath(points: Coordinates[], construction: boolean): void {
      const buffer = construction ? dashedPositions : linePositions;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        if (!a.every(Number.isFinite) || !b.every(Number.isFinite)) continue;
        append(buffer, a);
        append(buffer, b);
      }
    }
    for (const path of data.drawing.paths) addPath(path.points, path.construction);
    const constructionEdges = new Set(data.constructionEdges);
    for (const edge of data.projection?.edges ?? []) addPath(edge.points, constructionEdges.has(edge.key));
    for (const point of data.drawing.points) append(pointPositions, point);
    const lines = new LineSegments(makeGeometry(linePositions), sketchLines);
    const construction = new LineSegments(makeGeometry(dashedPositions), sketchConstruction).computeLineDistances();
    const points = new Points(makeGeometry(pointPositions), sketchPoints);
    const group = new Group();
    group.add(lines, construction, points);
    scene.add(group);
    return { data, group, lines, construction, points };
  }

  function updateSketches(drawings: DisplaySketch[]): void {
    const wasEmpty = !models.size && contentBounds().isEmpty();
    const live = new Set(drawings.map(drawing => drawing.id));
    let changed = false;
    for (const [id, view] of sketches) {
      if (live.has(id)) continue;
      disposeSketch(view);
      sketches.delete(id);
      changed = true;
    }
    for (const drawing of drawings) {
      const view = sketches.get(drawing.id);
      if (view?.data.drawing === drawing.drawing && samePlane(view.data.plane, drawing.plane)
        && view.data.projection === drawing.projection && view.data.constructionEdges === drawing.constructionEdges) continue;
      if (view) disposeSketch(view);
      sketches.set(drawing.id, makeSketch(drawing));
      changed = true;
    }
    if (!changed) return;
    syncVisibility();
    syncSelection();
    syncDatumPlane();
    if (wasEmpty && !contentBounds().isEmpty()) {
      resetGrid();
      fit();
    } else {
      render();
    }
  }

  function syncVisibility(): void {
    for (const [id, { surface, edges }] of models) {
      surface.visible = bodiesVisible && !hiddenBodies.has(id);
      edges.visible = surface.visible;
    }
    for (const [id, { group }] of sketches) group.visible = sketchesVisible && !hiddenSketches.has(id);
  }

  function setVisibility(bodies: boolean, sketches: boolean, bodiesHidden: ReadonlySet<number>, sketchesHidden: ReadonlySet<number>): void {
    bodiesVisible = bodies;
    sketchesVisible = sketches;
    hiddenBodies = bodiesHidden;
    hiddenSketches = sketchesHidden;
    syncVisibility();
    syncFaceHighlights();
    syncDatumPlane();
    render();
    scheduleHover();
  }

  function syncSelection(): void {
    for (const [id, { surface, edges }] of models) {
      const bodySelected = id === selection?.body && selection.face === undefined;
      surface.material = bodySelected ? selectedMaterial : material;
      edges.material = bodySelected ? selectedEdges : edgeMaterial;
    }
    syncFaceHighlights();
    for (const [id, { lines, construction, points }] of sketches) {
      const selected = id === selectedSketch;
      lines.material = selected ? highlightedLines : sketchLines;
      construction.material = selected ? highlightedConstruction : sketchConstruction;
      points.material = selected ? highlightedPoints : sketchPoints;
      lines.renderOrder = construction.renderOrder = points.renderOrder = selected ? 4 : 3;
    }
  }

  function setSelection(pick: BodyPick | undefined, sketch: number | undefined, canPick: boolean): void {
    if (samePick(selection, pick) && sketch === selectedSketch && canPick === facePicking) return;
    selection = pick;
    selectedSketch = sketch;
    facePicking = canPick;
    if (!canPick) hovered = undefined;
    syncSelection();
    render();
    scheduleHover();
  }

  function setTheme(value: Theme): void {
    theme = value;
    scene.background = new Color(theme.canvas.background);
    const dark = theme.colorScheme === 'dark';
    material.color.set(dark ? '#557f9e' : '#8eb3d4');
    edgeMaterial.color.set(dark ? '#a5c6df' : '#294966');
    selectedMaterial.color.set(theme.canvas.selected);
    selectedEdges.color.set(theme.canvas.primary);
    hoverOverlay.surface.material.color.set(theme.canvas.selectedHover);
    selectedOverlay.surface.material.color.set(theme.canvas.primary);
    datumFill.material.color.set(theme.canvas.primary);
    datumOutline.material.color.set(theme.canvas.primary);
    for (const paint of [sketchLines, sketchConstruction, sketchPoints]) paint.color.set(theme.canvas.primary);
    for (const paint of [highlightedLines, highlightedConstruction, highlightedPoints]) paint.color.set(theme.canvas.selected);
    resetGrid();
    render();
  }

  return { clear, fit, update, updateSketches, setSelection, setVisibility, setDatumPlane, setTheme };
}
