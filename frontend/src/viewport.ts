import {
  Box3, BufferAttribute, BufferGeometry, CanvasTexture, Color, DirectionalLight, EdgesGeometry, GridHelper, Group,
  HemisphereLight, LineBasicMaterial, LineDashedMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, Points, PointsMaterial,
  DoubleSide, Matrix4, PerspectiveCamera, PlaneGeometry, Raycaster, Scene, Sprite, SpriteMaterial, SRGBColorSpace, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import { coplanarPlanes, createExtrudeGizmo, profileToWorldGeometry, type ExtrudeGizmoState } from './extrudeGizmo';
import type { BodyPick, DatumAxis, DisplayBody, DisplaySketch, ModelMesh, SketchPlane } from './modelProtocol';
import type { Coordinates } from './sketchProtocol';

export type { ExtrudeGizmoState } from './extrudeGizmo';
export type ViewportPickMode = 'none' | 'select' | 'sketch' | 'extrude';
export type SketchPickTarget =
  | { kind: 'plane'; axis: DatumAxis }
  | { kind: 'face'; pick: BodyPick };
export type ExtrudePickTarget =
  | { kind: 'profile'; sketchId: number; regionIndex: number }
  | { kind: 'face'; pick: BodyPick };

const ORIGIN_PLANE_PX = 100;
const ORIGIN_AXES: readonly DatumAxis[] = ['XY', 'XZ', 'YZ'];

function samePlane(a: SketchPlane | undefined, b: SketchPlane | undefined): boolean {
  if (a === b) return true;
  return Boolean(a && b && a.x_dir === b.x_dir && a.y_dir === b.y_dir
    && a.origin.every((value, i) => value === b.origin[i]));
}

export function createViewport(
  host: HTMLElement,
  initialTheme: Theme,
  onSelect: (pick: BodyPick | undefined) => void,
  onSketchPick: (target: SketchPickTarget) => void,
  onExtrudePick: (target: ExtrudePickTarget) => void,
  onExtrudeDistance: (signedDistance: number, commit: boolean) => void,
  onExtrudeTaper: (taperAngle: number, commit: boolean) => void,
) {
  let theme = initialTheme;
  let selection: BodyPick | undefined;
  let pickMode: ViewportPickMode = 'select';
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
    sketchableFaces: ReadonlySet<number>;
  }>();
  const sketches = new Map<number, {
    data: DisplaySketch;
    group: Group;
    lines: LineSegments<BufferGeometry, LineBasicMaterial>;
    construction: LineSegments<BufferGeometry, LineDashedMaterial>;
    points: Points<BufferGeometry, PointsMaterial>;
    profiles: Mesh<BufferGeometry, MeshBasicMaterial>[];
  }>();
  const profileIdleMaterial = new MeshBasicMaterial({
    side: DoubleSide, transparent: true, opacity: 0.16, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  const profileHoverMaterial = new MeshBasicMaterial({
    side: DoubleSide, transparent: true, opacity: 0.44, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const profileSelectedMaterial = new MeshBasicMaterial({
    side: DoubleSide, transparent: true, opacity: 0.34, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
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
  const originPlaneGeometry = new PlaneGeometry(1, 1);
  const originOutlineGeometry = new EdgesGeometry(originPlaneGeometry);
  const originPlanes = new Group();
  originPlanes.visible = false;
  scene.add(originPlanes);
  const originPlaneViews = ORIGIN_AXES.map(axis => {
    const fill = new Mesh(originPlaneGeometry, new MeshBasicMaterial({
      side: DoubleSide, transparent: true, opacity: 0.15, depthTest: false, depthWrite: false,
    }));
    fill.userData.axis = axis;
    const outline = new LineSegments(originOutlineGeometry, new LineBasicMaterial({
      transparent: true, opacity: 0.78, depthTest: false, depthWrite: false,
    }));
    if (axis === 'XZ') fill.rotation.x = outline.rotation.x = Math.PI / 2;
    else if (axis === 'YZ') fill.rotation.y = outline.rotation.y = -Math.PI / 2;
    const labelMaterial = new SpriteMaterial({
      transparent: true, opacity: 0.85, depthTest: false, depthWrite: false,
    });
    const label = new Sprite(labelMaterial);
    label.scale.set(0.28, 0.175, 1);
    originPlanes.add(fill, outline, label);
    return { axis, fill, outline, label, labelMaterial };
  });
  const originPlaneMeshes = originPlaneViews.map(view => view.fill);
  const originSigns = { x: 1, y: -1, z: 1 };
  const viewDirection = new Vector3();
  const hoverOverlay = makeOverlay(0.44);
  const selectedOverlay = makeOverlay(0.72);
  let hovered: BodyPick | undefined;
  let hoveredPlane: DatumAxis | undefined;
  let hoveredProfile: { sketchId: number; regionIndex: number } | undefined;
  let grid: GridHelper | undefined;
  const raycaster = new Raycaster();
  let pointerStart: { id: number; x: number; y: number } | undefined;
  let hoverPosition: { x: number; y: number } | undefined;
  let hoverFrame = 0;

  const extrudeGizmo = createExtrudeGizmo(host, scene, camera, controls, {
    onDistanceChange: onExtrudeDistance,
    onTaperChange: onExtrudeTaper,
    requestRender: render,
  });

  function makePlaneLabelTexture(axis: DatumAxis, color: string, halo: string): CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 80;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.font = '700 44px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 10;
      ctx.strokeStyle = halo;
      ctx.strokeText(axis, canvas.width / 2, canvas.height / 2 + 2);
      ctx.fillStyle = color;
      ctx.fillText(axis, canvas.width / 2, canvas.height / 2 + 2);
    }
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    texture.needsUpdate = true;
    return texture;
  }

  function alignOriginPlanes(): void {
    if (camera.position.x !== 0) originSigns.x = camera.position.x > 0 ? 1 : -1;
    if (camera.position.y !== 0) originSigns.y = camera.position.y > 0 ? 1 : -1;
    if (camera.position.z !== 0) originSigns.z = camera.position.z > 0 ? 1 : -1;
    for (const view of originPlaneViews) {
      if (view.axis === 'XY') {
        view.fill.position.set(0.5 * originSigns.x, 0.5 * originSigns.y, 0);
        view.label.position.set(0.76 * originSigns.x, 0.76 * originSigns.y, 0);
      } else if (view.axis === 'XZ') {
        view.fill.position.set(0.5 * originSigns.x, 0, 0.5 * originSigns.z);
        view.label.position.set(0.76 * originSigns.x, 0, 0.76 * originSigns.z);
      } else {
        view.fill.position.set(0, 0.5 * originSigns.y, 0.5 * originSigns.z);
        view.label.position.set(0, 0.76 * originSigns.y, 0.76 * originSigns.z);
      }
      view.outline.position.copy(view.fill.position);
    }
  }

  function syncOriginPlanes(): void {
    if (!originPlanes.visible) return;
    const height = host.clientHeight;
    if (!height) return;
    camera.updateMatrixWorld();
    alignOriginPlanes();
    camera.getWorldDirection(viewDirection);
    const depth = -camera.position.dot(viewDirection);
    const effectiveDepth = depth > camera.near ? depth : Math.max(camera.near * 10, camera.position.length());
    const worldHeight = 2 * effectiveDepth * Math.tan(Math.PI * camera.fov / 360);
    const size = ORIGIN_PLANE_PX * worldHeight / height;
    originPlanes.scale.setScalar(size);
    originPlanes.updateMatrixWorld(true);
  }

  function syncOriginPlaneStyles(): void {
    const idleFillOpacity = theme.colorScheme === 'dark' ? 0.2 : 0.15;
    const hoverFillOpacity = theme.colorScheme === 'dark' ? 0.42 : 0.36;
    for (const view of originPlaneViews) {
      const active = pickMode === 'sketch' && hoveredPlane === view.axis;
      view.fill.material.opacity = active ? hoverFillOpacity : idleFillOpacity;
      view.outline.material.opacity = active ? 1 : 0.78;
      view.labelMaterial.opacity = active ? 1 : 0.85;
      view.fill.renderOrder = active ? 12 : 10;
      view.outline.renderOrder = active ? 13 : 11;
      view.label.renderOrder = active ? 15 : 14;
    }
  }

  function syncCursor(): void {
    if (extrudeGizmo.isDragging()) {
      renderer.domElement.style.cursor = 'grabbing';
      return;
    }
    if (extrudeGizmo.isArrowActive()) {
      renderer.domElement.style.cursor = 'grab';
      return;
    }
    const interactive = (pickMode === 'sketch' && (hoveredPlane !== undefined || hovered !== undefined))
      || (pickMode === 'extrude' && (hoveredProfile !== undefined || hovered !== undefined));
    renderer.domElement.style.cursor = interactive ? 'pointer' : '';
  }

  function sameProfilePick(
    a: { sketchId: number; regionIndex: number } | undefined,
    b: { sketchId: number; regionIndex: number } | undefined,
  ): boolean {
    return a?.sketchId === b?.sketchId && a?.regionIndex === b?.regionIndex;
  }

  function syncProfileHighlights(): boolean {
    const showProfiles = pickMode === 'extrude';
    const selected = extrudeGizmo.getState()?.selectedProfiles ?? [];
    let changed = false;
    for (const view of sketches.values()) {
      for (const mesh of view.profiles) {
        if (mesh.visible !== showProfiles) {
          mesh.visible = showProfiles;
          changed = true;
        }
        const ref = { sketchId: mesh.userData.sketchId as number, regionIndex: mesh.userData.regionIndex as number };
        const isSel = showProfiles && selected.some(entry => sameProfilePick(entry, ref));
        const isHov = showProfiles && !isSel && sameProfilePick(hoveredProfile, ref);
        const targetMat = isSel ? profileSelectedMaterial : isHov ? profileHoverMaterial : profileIdleMaterial;
        const targetOrder = isSel || isHov ? 5 : 2;
        if (mesh.material !== targetMat || mesh.renderOrder !== targetOrder) {
          mesh.material = targetMat;
          mesh.renderOrder = targetOrder;
          changed = true;
        }
      }
    }
    return changed;
  }

  function faceCoplanarWithPlane(pick: BodyPick, plane: SketchPlane): boolean {
    const model = models.get(pick.body);
    if (!model || pick.face === undefined) return false;
    const triangles = model.faceTriangles.get(pick.face);
    if (!triangles?.length) return false;
    const { indices, positions } = model.mesh;
    const tri = triangles[0];
    const i0 = indices[tri] * 3, i1 = indices[tri + 1] * 3, i2 = indices[tri + 2] * 3;
    const a = new Vector3(positions[i0], positions[i0 + 1], positions[i0 + 2]);
    const b = new Vector3(positions[i1], positions[i1 + 1], positions[i1 + 2]);
    const c = new Vector3(positions[i2], positions[i2 + 1], positions[i2 + 2]);
    const faceNormal = b.sub(a).cross(c.sub(a));
    if (faceNormal.lengthSq() < 1e-12) return false;
    faceNormal.normalize();
    const planeNormal = new Vector3(...plane.x_dir).cross(new Vector3(...plane.y_dir)).normalize();
    if (Math.abs(faceNormal.dot(planeNormal)) < 1 - 1e-4) return false;
    const dist = Math.abs(
      (a.x - plane.origin[0]) * planeNormal.x
      + (a.y - plane.origin[1]) * planeNormal.y
      + (a.z - plane.origin[2]) * planeNormal.z,
    );
    return dist <= 1e-2;
  }

  function isTargetCompatibleWithExtrudePlane(target: ExtrudePickTarget): boolean {
    const activePlane = extrudeGizmo.getState()?.plane;
    if (!activePlane) return true;
    if (target.kind === 'profile') {
      const view = sketches.get(target.sketchId);
      return Boolean(view && coplanarPlanes(view.data.plane, activePlane));
    }
    return isSketchableFace(target.pick) && faceCoplanarWithPlane(target.pick, activePlane);
  }

  function pickExtrudeTargetAt(x: number, y: number): ExtrudePickTarget | undefined {
    const pointer = pointerNdc(x, y);
    if (!pointer) return;
    camera.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);

    const profileMeshes: Mesh[] = [];
    for (const view of sketches.values()) {
      if (!view.group.visible) continue;
      for (const mesh of view.profiles) {
        if (mesh.visible) profileMeshes.push(mesh);
      }
    }
    const profileHit = profileMeshes.length ? raycaster.intersectObjects(profileMeshes, false)[0] : undefined;

    const surfaces = [...models.values()].map(model => model.surface).filter(surface => surface.visible);
    const bodyHit = surfaces.length ? raycaster.intersectObjects(surfaces, false)[0] : undefined;

    if (profileHit && (!bodyHit || profileHit.distance <= bodyHit.distance + 1e-2)) {
      return {
        kind: 'profile',
        sketchId: profileHit.object.userData.sketchId as number,
        regionIndex: profileHit.object.userData.regionIndex as number,
      };
    }
    if (bodyHit) {
      const body = bodyHit.object.userData.body as number;
      return {
        kind: 'face',
        pick: { body, face: bodyHit.faceIndex == null ? undefined : models.get(body)?.mesh.faces[bodyHit.faceIndex] },
      };
    }
    return undefined;
  }

  function makeOverlay(opacity: number) {
    const material = new MeshBasicMaterial({
      transparent: true, opacity, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const surface = new Mesh(new BufferGeometry(), material);
    surface.visible = false;
    surface.renderOrder = 1;
    scene.add(surface);
    return { surface, signature: '' };
  }

  function samePick(a: BodyPick | undefined, b: BodyPick | undefined): boolean {
    return a?.body === b?.body && a?.face === b?.face;
  }

  function pointerNdc(x: number, y: number): Vector2 | undefined {
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height || x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return;
    return new Vector2((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
  }

  function pickOriginPlaneAt(x: number, y: number): DatumAxis | undefined {
    if (!originPlanes.visible) return;
    const pointer = pointerNdc(x, y);
    if (!pointer) return;
    syncOriginPlanes();
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(originPlaneMeshes, false)[0];
    return hit?.object.userData.axis as DatumAxis | undefined;
  }

  function pickAt(x: number, y: number): BodyPick | undefined {
    const pointer = pointerNdc(x, y);
    if (!pointer) return;
    const surfaces = [...models.values()].map(model => model.surface).filter(surface => surface.visible);
    camera.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(surfaces, false)[0];
    if (!hit) return;
    const body = hit.object.userData.body as number;
    return { body, face: hit.faceIndex == null ? undefined : models.get(body)?.mesh.faces[hit.faceIndex] };
  }

  function isSketchableFace(pick: BodyPick | undefined): boolean {
    return pick?.face !== undefined && Boolean(models.get(pick.body)?.sketchableFaces.has(pick.face));
  }

  function paintOverlays(overlay: typeof hoverOverlay, picks: readonly BodyPick[]): boolean {
    const groups: { model: NonNullable<ReturnType<typeof models.get>>; triangles: number[]; key: string }[] = [];
    for (const pick of picks) {
      const model = models.get(pick.body);
      if (pick.face === undefined || !model?.surface.visible) continue;
      const triangles = model.faceTriangles.get(pick.face);
      if (triangles?.length) groups.push({ model, triangles, key: `${pick.body}:${pick.face}` });
    }
    const signature = groups.map(g => g.key).join(',');
    if (overlay.signature === signature) return false;
    const { surface } = overlay;
    surface.geometry.dispose();
    surface.geometry = new BufferGeometry();
    surface.visible = groups.length > 0;
    overlay.signature = signature;
    if (groups.length) {
      const totalTriangles = groups.reduce((sum, g) => sum + g.triangles.length, 0);
      const vertices = new Float32Array(totalTriangles * 9);
      let offset = 0;
      for (const { model, triangles } of groups) {
        const { indices, positions } = model.mesh;
        for (const index of triangles) {
          for (let i = 0; i < 3; i++) {
            const point = indices[index + i] * 3;
            vertices[offset++] = positions[point];
            vertices[offset++] = positions[point + 1];
            vertices[offset++] = positions[point + 2];
          }
        }
      }
      surface.geometry.setAttribute('position', new BufferAttribute(vertices, 3));
    }
    return true;
  }

  function syncFaceHighlights(): boolean {
    const activeSelections: readonly BodyPick[] = pickMode === 'extrude'
      ? (extrudeGizmo.getState()?.selectedFaces ?? [])
      : selection ? [selection] : [];
    const hoverActive = hovered && !activeSelections.some(entry => samePick(hovered, entry)) ? [hovered] : [];
    const hoverChanged = paintOverlays(hoverOverlay, hoverActive);
    const selectionChanged = paintOverlays(selectedOverlay, activeSelections);
    return hoverChanged || selectionChanged;
  }

  function clearHover(): void {
    hoverPosition = undefined;
    const planeChanged = hoveredPlane !== undefined;
    const profileChanged = hoveredProfile !== undefined;
    const arrowChanged = extrudeGizmo.setArrowHovered(false);
    hoveredPlane = undefined;
    hoveredProfile = undefined;
    hovered = undefined;
    if (planeChanged) syncOriginPlaneStyles();
    const profSync = syncProfileHighlights();
    syncCursor();
    if (syncFaceHighlights() || planeChanged || profileChanged || profSync || arrowChanged) render();
  }

  function scheduleHover(): void {
    if (pickMode === 'none' || extrudeGizmo.isDragging() || !hoverPosition || hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      if (pickMode === 'none' || extrudeGizmo.isDragging() || !hoverPosition) return;
      const { x, y } = hoverPosition;
      const previousPlane = hoveredPlane;
      const previousProfile = hoveredProfile;
      let arrowChanged = false;
      if (pickMode === 'sketch') {
        arrowChanged = extrudeGizmo.setArrowHovered(false);
        hoveredProfile = undefined;
        hoveredPlane = pickOriginPlaneAt(x, y);
        if (hoveredPlane) {
          hovered = undefined;
        } else {
          const candidate = pickAt(x, y);
          hovered = isSketchableFace(candidate) ? candidate : undefined;
        }
      } else if (pickMode === 'extrude') {
        hoveredPlane = undefined;
        const ndc = pointerNdc(x, y);
        if (ndc && extrudeGizmo.isArrowHit(ndc)) {
          arrowChanged = extrudeGizmo.setArrowHovered(true);
          hoveredProfile = undefined;
          hovered = undefined;
        } else {
          arrowChanged = extrudeGizmo.setArrowHovered(false);
          const target = pickExtrudeTargetAt(x, y);
          if (target && isTargetCompatibleWithExtrudePlane(target)) {
            if (target.kind === 'profile') {
              hoveredProfile = { sketchId: target.sketchId, regionIndex: target.regionIndex };
              hovered = undefined;
            } else {
              hoveredProfile = undefined;
              hovered = target.pick;
            }
          } else {
            hoveredProfile = undefined;
            hovered = undefined;
          }
        }
      } else {
        arrowChanged = extrudeGizmo.setArrowHovered(false);
        hoveredPlane = undefined;
        hoveredProfile = undefined;
        hovered = pickAt(x, y);
      }
      const planeChanged = hoveredPlane !== previousPlane;
      const profileChanged = !sameProfilePick(hoveredProfile, previousProfile);
      if (planeChanged) syncOriginPlaneStyles();
      const profSync = syncProfileHighlights();
      syncCursor();
      if (syncFaceHighlights() || planeChanged || profileChanged || profSync || arrowChanged) render();
    });
  }

  host.addEventListener('pointerdown', event => {
    if (!event.isPrimary || pickMode !== 'extrude' || event.button !== 0 || event.target !== renderer.domElement) return;
    const ndc = pointerNdc(event.clientX, event.clientY);
    if (ndc && extrudeGizmo.beginArrowDrag(event, ndc)) {
      event.stopPropagation();
      event.preventDefault();
      renderer.domElement.setPointerCapture(event.pointerId);
      pointerStart = undefined;
      hovered = undefined;
      hoveredProfile = undefined;
      syncProfileHighlights();
      syncFaceHighlights();
      syncCursor();
      render();
    }
  }, { capture: true });

  renderer.domElement.addEventListener('pointerdown', event => {
    if (!event.isPrimary) return;
    clearHover();
    if (event.button === 0) pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  renderer.domElement.addEventListener('pointermove', event => {
    if (!event.isPrimary) return;
    if (extrudeGizmo.isDragging()) {
      const ndc = pointerNdc(event.clientX, event.clientY);
      if (ndc) extrudeGizmo.moveArrowDrag(event, ndc);
      return;
    }
    if (event.pointerType === 'touch') return;
    if (event.buttons) {
      clearHover();
      return;
    }
    hoverPosition = { x: event.clientX, y: event.clientY };
    scheduleHover();
  });
  renderer.domElement.addEventListener('pointerleave', () => {
    if (!extrudeGizmo.isDragging()) clearHover();
  });
  renderer.domElement.addEventListener('pointercancel', event => {
    if (extrudeGizmo.endArrowDrag(event)) {
      if (renderer.domElement.hasPointerCapture(event.pointerId)) {
        renderer.domElement.releasePointerCapture(event.pointerId);
      }
      syncCursor();
      return;
    }
    pointerStart = undefined;
    clearHover();
  });
  renderer.domElement.addEventListener('pointerup', event => {
    if (extrudeGizmo.endArrowDrag(event)) {
      if (renderer.domElement.hasPointerCapture(event.pointerId)) {
        renderer.domElement.releasePointerCapture(event.pointerId);
      }
      if (event.pointerType !== 'touch' && !event.buttons) {
        hoverPosition = { x: event.clientX, y: event.clientY };
        scheduleHover();
      }
      syncCursor();
      return;
    }
    const start = pointerStart;
    pointerStart = undefined;
    if (event.pointerType !== 'touch' && !event.buttons) {
      hoverPosition = { x: event.clientX, y: event.clientY };
      scheduleHover();
    }
    if (pickMode === 'none' || !start || start.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 4) {
      if (pickMode === 'sketch') {
        const axis = pickOriginPlaneAt(event.clientX, event.clientY);
        if (axis) {
          onSketchPick({ kind: 'plane', axis });
          return;
        }
        const bodyPick = pickAt(event.clientX, event.clientY);
        if (bodyPick) onSketchPick({ kind: 'face', pick: bodyPick });
      } else if (pickMode === 'extrude') {
        const target = pickExtrudeTargetAt(event.clientX, event.clientY);
        if (target) onExtrudePick(target);
      } else {
        onSelect(pickAt(event.clientX, event.clientY));
      }
    }
  });

  function render(): void {
    if (!host.clientWidth || !host.clientHeight) return;
    syncOriginPlanes();
    extrudeGizmo.sync();
    renderer.render(scene, camera);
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
    for (const { id, mesh, faces } of bodies) {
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
      const sketchableFaces = new Set<number>();
      faces.forEach((face, index) => {
        if (face) sketchableFaces.add(index);
      });
      models.set(id, { surface, edges, mesh, faceTriangles, sketchableFaces });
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
    for (const mesh of view.profiles) mesh.geometry.dispose();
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
    const profiles: Mesh<BufferGeometry, MeshBasicMaterial>[] = [];
    for (const region of data.regions ?? []) {
      const geom = profileToWorldGeometry(data.plane, region.profile);
      if (!geom) continue;
      const mesh = new Mesh(geom, profileIdleMaterial);
      mesh.userData = { sketchId: data.id, regionIndex: region.index };
      mesh.visible = pickMode === 'extrude';
      mesh.renderOrder = 2;
      profiles.push(mesh);
    }
    const group = new Group();
    group.add(lines, construction, points, ...profiles);
    scene.add(group);
    return { data, group, lines, construction, points, profiles };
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
        && view.data.projection === drawing.projection && view.data.constructionEdges === drawing.constructionEdges
        && view.data.regions === drawing.regions) continue;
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
      const bodySelected = pickMode !== 'extrude' && id === selection?.body && selection.face === undefined;
      surface.material = bodySelected ? selectedMaterial : material;
      edges.material = bodySelected ? selectedEdges : edgeMaterial;
    }
    syncFaceHighlights();
    syncProfileHighlights();
    for (const [id, { lines, construction, points }] of sketches) {
      const selected = id === selectedSketch;
      lines.material = selected ? highlightedLines : sketchLines;
      construction.material = selected ? highlightedConstruction : sketchConstruction;
      points.material = selected ? highlightedPoints : sketchPoints;
      lines.renderOrder = construction.renderOrder = points.renderOrder = selected ? 4 : 3;
    }
  }

  function setSelection(pick: BodyPick | undefined, sketch: number | undefined, mode: ViewportPickMode): void {
    if (samePick(selection, pick) && sketch === selectedSketch && mode === pickMode) return;
    selection = pick;
    selectedSketch = sketch;
    pickMode = mode;
    originPlanes.visible = mode === 'sketch';
    if (mode !== 'sketch') hoveredPlane = undefined;
    if (mode !== 'extrude') {
      hoveredProfile = undefined;
      extrudeGizmo.setArrowHovered(false);
    }
    if (mode === 'none') hovered = undefined;
    if ((mode === 'sketch' || mode === 'extrude') && !isSketchableFace(hovered)) hovered = undefined;
    syncOriginPlaneStyles();
    syncSelection();
    syncCursor();
    render();
    scheduleHover();
  }

  function setExtrudeGizmo(state: ExtrudeGizmoState | undefined): void {
    extrudeGizmo.setState(state);
    syncSelection();
    syncCursor();
    render();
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
    profileIdleMaterial.color.set(theme.canvas.primary);
    profileHoverMaterial.color.set(theme.canvas.selectedHover);
    profileSelectedMaterial.color.set(theme.canvas.selected);
    datumFill.material.color.set(theme.canvas.primary);
    datumOutline.material.color.set(theme.canvas.primary);
    const planeColors: Record<DatumAxis, string> = {
      XY: theme.ui['cad-blue'],
      XZ: theme.ui['cad-green'],
      YZ: theme.ui['cad-red'],
    };
    for (const view of originPlaneViews) {
      const color = planeColors[view.axis];
      view.fill.material.color.set(color);
      view.outline.material.color.set(color);
      view.labelMaterial.map?.dispose();
      view.labelMaterial.map = makePlaneLabelTexture(view.axis, color, theme.canvas.background);
      view.labelMaterial.needsUpdate = true;
    }
    syncOriginPlaneStyles();
    extrudeGizmo.setTheme(theme);
    for (const paint of [sketchLines, sketchConstruction, sketchPoints]) paint.color.set(theme.canvas.primary);
    for (const paint of [highlightedLines, highlightedConstruction, highlightedPoints]) paint.color.set(theme.canvas.selected);
    resetGrid();
    render();
  }

  return { clear, fit, update, updateSketches, setSelection, setExtrudeGizmo, setVisibility, setDatumPlane, setTheme };
}
