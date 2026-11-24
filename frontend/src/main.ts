import './style.css';
import { cycleTheme, getNextTheme, getTheme, initTheme, onThemeChange, setTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import { findTheme } from '../../vendor/svg-sketcher/src/theme/themes';
import { mircadIcons } from './icons';
import type { EditorEvent, EditorRequest, PointLink, Profile, ProjectedEdge, Region, SketchState } from './sketchProtocol';
import type { BodyPick, BodySummary, DatumAxis, DatumPlane, DisplayRegion, DisplaySketch, FaceKey, FaceProjection, ModelRequest, ModelResult, ModelStep,
  Operation, SketchPlane, SketchSupport } from './modelProtocol';
import { bodyIdsBefore, emptyProject, FeatureChain, readProject, resolvedRegion } from './project';
import type { ExtrusionFeature, Feature, Project, SketchFeature, UnionFeature } from './project';
import { ProjectHistory, type HistoryDirection, type HistoryEntry } from './projectHistory';
import { createViewport, type ExtrudePickTarget, type SketchPickTarget, type ViewportPickMode } from './viewport';

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}
const button = (id: string) => element<HTMLButtonElement>(id);
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);

const frame = element<HTMLIFrameElement>('sketch-frame');
const modelShell = element('model-shell');
const sketchMode = button('sketch-mode');
const depth = input('depth');
const taperAngle = input('taper-angle');
const extrudeHint = element('extrude-hint');
const extrudeParams = element('extrude-params');
const extrudeSource = element('extrude-source');
const operation = select('operation');
const extrusionTarget = select('extrusion-target');
const extrusionTargetRow = element('extrusion-target-row');
const extrude = button('extrude');
const newSketch = button('new');
const newPart = button('new-part');
const sample = button('sample');
const save = button('save');
const exportStep = button('export');
const fileInput = input('file');
const status = element('status');
const volume = element<HTMLOutputElement>('volume');
const fit = button('fit');
const undo = button('undo');
const redo = button('redo');
const notice = element('view-notice');
const themeButton = button('theme');
const extrudeTool = button('extrude-tool');
const selectTool = button('select-tool');
const newSketchSettings = element('new-sketch-settings');
const sketchSettings = element('sketch-settings');
const extrusionSettings = element<HTMLFormElement>('extrusion');
const solidSettings = element('solid-settings');
const edit = button('edit');
const nameField = input('name');
const reattach = button('reattach');
const open = button('open');
const tree = element('tree');
const bodyTree = element('body-tree');
const bodyTreeSection = element('body-tree-section');
const sketchTree = element('sketch-tree');
const sketchTreeSection = element('sketch-tree-section');
const bodyVisibility = button('body-visibility');
const sketchVisibility = button('sketch-visibility');
const unionSettings = element<HTMLFormElement>('union-settings');
const unionTarget = select('union-target');
const unionSource = select('union-source');
const unionButton = button('union');

for (const icon of Array.from(document.querySelectorAll<HTMLElement>('[data-icon]'))) {
  icon.innerHTML = mircadIcons[icon.dataset.icon as keyof typeof mircadIcons];
}

initTheme();

let view: ReturnType<typeof createViewport> | undefined;
try {
  view = createViewport(
    element('viewport'),
    getTheme(),
    selectFace,
    pickSketchTarget,
    pickExtrudeTarget,
    handleExtrudeDistance,
    handleExtrudeTaper,
  );
} catch {
  notice.textContent = 'WebGL 2 is unavailable.';
  notice.hidden = false;
  fit.disabled = true;
}

const worker = new Worker(new URL('./modelWorker.ts', import.meta.url), { type: 'module' });
const workerSend = (message: ModelRequest) => worker.postMessage(message);
const editorSend = (message: EditorRequest) => frame.contentWindow?.postMessage(message, location.origin);
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });

let project = emptyProject();
const states = new Map<number, SketchState>();
let currentId: number | undefined;
let loadedId: number | undefined;
let loadedSnapshot: unknown;
let editorSession = 0;
let editorReady = false;
let requestId = 0;
let opening: {
  request: number;
  project: Project;
  restore?: { direction: HistoryDirection; entry: HistoryEntry; current: HistoryEntry };
} | undefined;
let revision = 0;
let solidRevision: number | undefined;
let lastRequest = '';
let buildSequence = 0;
let builtSteps: ModelStep[] = [];
const projectionRequests = new Map<number, { resolve: (projection: FaceProjection) => void; reject: (error: Error) => void }>();
const projectedStateRequests = new Map<number, { resolve: (state: SketchState) => void; reject: (error: Error) => void }>();
let refit = true;
const history = new ProjectHistory();
let sketchEdit: { id: number; before: HistoryEntry; changed: boolean } | undefined;
let blockedFeatures = new Map<number, string>();
let tool: 'select' | 'extrude' | 'sketch' = 'select';
let pick: BodyPick | undefined;
let bodies: BodySummary[] = [];
const defaultPlane: DatumPlane = { axis: 'XY', offset: 0 };
// Use the same sketch axes and positive normals as Solidcore's named planes.
const datumAxes: Record<DatumAxis, Omit<SketchPlane, 'origin'>> = {
  XY: { x_dir: [1, 0, 0], y_dir: [0, 1, 0] },
  XZ: { x_dir: [1, 0, 0], y_dir: [0, 0, -1] },
  YZ: { x_dir: [0, 1, 0], y_dir: [0, 0, 1] },
};

function datumFrame({ axis, offset }: DatumPlane): SketchPlane {
  const origin: SketchPlane['origin'] = axis === 'XY' ? [0, 0, offset]
    : axis === 'XZ' ? [0, offset, 0] : [offset, 0, 0];
  return { origin, ...datumAxes[axis] };
}

function updatePlanePreview(): void {
  const sketch = currentSketch();
  const visible = sketch && sketch.id === selectedSketch() && visibility.sketches.group
    && !visibility.sketches.hidden.has(sketch.id);
  const datum = visible && !sketch.support ? sketch.plane ?? defaultPlane : undefined;
  view?.setDatumPlane(datum && datumFrame(datum));
}
let placements = new Map<number, { support: FaceKey; projection: FaceProjection }>();
const visibility = {
  bodies: { group: true, hidden: new Set<number>() },
  sketches: { group: true, hidden: new Set<number>() },
};
type VisibilityGroup = keyof typeof visibility;
let currentUnion: UnionFeature | undefined;

type ExtrudeTarget =
  | { kind: 'profile'; sketchId: number; regionIndex: number; plane: SketchPlane; region: Region }
  | { kind: 'face'; face: FaceKey; bodyId: number; pick?: BodyPick; plane: SketchPlane; profile: Profile };

let extrudeFeatureId: number | undefined;
let extrudeTarget: ExtrudeTarget | undefined;
let extrudeSignedDistance = 12;
let extrudeTaperAngle = 0;
let extrudeOperationManual = false;
let extrudeRequestSeq = 0;
const regionCache = new WeakMap<SketchState, DisplayRegion[]>();

const currentSketch = () => project.sketches.find(sketch => sketch.id === currentId);
const currentExtrusion = () => project.features.find((feature): feature is ExtrusionFeature =>
  feature.kind === 'extrusion' && feature.id === extrudeFeatureId);
const extrusionIndex = (sketch: number | undefined) => project.features.findIndex(feature =>
  feature.kind === 'extrusion' && feature.sketch === sketch);
const featureIndexById = (id: number | undefined) => id === undefined ? -1 : project.features.findIndex(feature => feature.id === id);
const selectedBody = () => bodies.find(body => body.id === pick?.body);
const pickedFace = () => pick?.face === undefined ? undefined : selectedBody()?.faces[pick.face]?.key;
const newId = () => Math.max(0, ...project.sketches.map(sketch => sketch.id), ...project.features.map(feature => feature.id)) + 1;
const bodyName = (id: number) => `Body ${id}`;
const displayVolume = (value: number) => `${number.format(value)} mm³`;

function sketchPlaneFrame(sketch: SketchFeature): SketchPlane | undefined {
  if (!sketch.support) return datumFrame(sketch.plane ?? defaultPlane);
  const placement = placements.get(sketch.id);
  return placement && sameFace(sketch.support, placement.support) ? placement.projection.frame : undefined;
}

function displayRegions(state: SketchState): DisplayRegion[] {
  let cached = regionCache.get(state);
  if (!cached) {
    cached = state.projectionError ? [] : state.regions.map((region, index) => ({
      index, profile: region.profile, area: region.area, signature: region.signature,
    }));
    regionCache.set(state, cached);
  }
  return cached;
}

function sameFace(a: FaceKey | null, b: FaceKey): boolean {
  return a?.feature === b.feature && a.role === b.role;
}

function selectedSketch(): number | undefined {
  return tool === 'select' && !pick && !currentUnion ? currentId : undefined;
}

function updateSketchViewport(): void {
  if (!view) return;
  const drawings = project.sketches.flatMap((sketch): DisplaySketch[] => {
    const state = states.get(sketch.id);
    const placement = placements.get(sketch.id);
    const projection = placement && sameFace(sketch.support, placement.support) ? placement.projection : undefined;
    const plane = sketch.support ? projection?.frame : datumFrame(sketch.plane ?? defaultPlane);
    return state && plane ? [{
      id: sketch.id, plane, drawing: state.drawing, regions: displayRegions(state), projection, constructionEdges: sketch.constructionEdges,
    }] : [];
  });
  view.updateSketches(drawings);
}

function updateVisibility(): void {
  if (pick && (!visibility.bodies.group || visibility.bodies.hidden.has(pick.body))) {
    pick = { body: pick.body };
  }
  view?.setVisibility(visibility.bodies.group, visibility.sketches.group, visibility.bodies.hidden, visibility.sketches.hidden);
  updateInspector();
}

function resetVisibility(): void {
  for (const layer of Object.values(visibility)) {
    layer.group = true;
    layer.hidden.clear();
  }
  view?.setVisibility(true, true, visibility.bodies.hidden, visibility.sketches.hidden);
}

function checkpoint(): HistoryEntry {
  return history.checkpoint(project, currentId);
}

function updateHistoryButtons(): void {
  const locked = Boolean(opening || sketchEdit) || project.sketches.some(sketch => sketch.snapshot === undefined);
  undo.disabled = locked || !history.peek('undo');
  redo.disabled = locked || !history.peek('redo');
}

function beginOpen(next: Project, restore?: NonNullable<typeof opening>['restore']): void {
  opening = { request: ++requestId, project: next, restore };
  updateInspector();
  show(restore ? (restore.direction === 'undo' ? 'Undoing change…' : 'Redoing change…') : 'Opening part…');
  editorSend({ type: 'mircad:resolve', request: opening.request, sketches: next.sketches });
}

function restoreHistory(direction: HistoryDirection): void {
  if (!frame.hidden || (direction === 'undo' ? undo.disabled : redo.disabled)) return;
  const entry = history.peek(direction);
  if (entry) beginOpen(structuredClone(entry.project), { direction, entry, current: checkpoint() });
}

function finishSketchEdit(): void {
  const edit = sketchEdit;
  sketchEdit = undefined;
  if (!edit?.changed) return;
  const previous = edit.before.project.sketches.find(sketch => sketch.id === edit.id);
  const current = project.sketches.find(sketch => sketch.id === edit.id);
  if (current && (JSON.stringify(previous?.snapshot) !== JSON.stringify(current.snapshot)
    || JSON.stringify(previous?.constructionEdges) !== JSON.stringify(current.constructionEdges))) {
    history.record(edit.before);
  }
}

function show(message: string, error = false): void {
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}

function updateTheme(): void {
  const theme = getTheme();
  const next = getNextTheme();
  themeButton.innerHTML = next.id === 'dark' ? mircadIcons.themeDark : mircadIcons.themeLight;
  const label = `Switch to ${next.label} Theme`;
  themeButton.title = label;
  themeButton.setAttribute('aria-label', label);
  view?.setTheme(theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.ui['bg-surface']);
}

function faceName(key: FaceKey): string {
  const i = project.features.findIndex(feature => feature.id === key.feature);
  const role = key.role === 'start' ? 'Start cap' : key.role === 'end' ? 'End cap' : key.role.replace('side:', '');
  return `${i + 1} · ${role}`;
}

function mode(value: 'model' | 'sketch'): void {
  const editing = value === 'sketch';
  frame.hidden = !editing;
  modelShell.hidden = editing;
  if (editing) requestAnimationFrame(() => {
    frame.focus();
    editorSend({ type: 'mircad:fit' });
  });
}

function askProjection(support: FaceKey, steps: ModelStep[]): Promise<FaceProjection> {
  return new Promise((resolve, reject) => {
    const request = ++requestId;
    projectionRequests.set(request, { resolve, reject });
    workerSend({ type: 'projection', request, support, steps });
  });
}

function askProjectedState(snapshot: unknown, links: PointLink[], edges: ProjectedEdge[], constructionEdges: string[]): Promise<SketchState> {
  return new Promise((resolve, reject) => {
    const request = ++requestId;
    projectedStateRequests.set(request, { resolve, reject });
    editorSend({ type: 'mircad:resolve-projection', request, snapshot, links, edges, constructionEdges });
  });
}

async function showProjection(sketch: SketchFeature): Promise<void> {
  const session = editorSession;
  const selected = () => session === editorSession && sketch.id === loadedId && !frame.hidden;
  const featureIndex = extrusionIndex(sketch.id);
  const earlier = featureIndex < 0 ? null : new Set(project.features.slice(0, featureIndex).map(feature => feature.id));
  const steps = earlier ? builtSteps.filter(step => earlier.has(step.id)) : builtSteps;
  if (!sketch.support) {
    editorSend({ type: 'mircad:projection', session, supported: false, constructionEdges: [], edges: [] });
    return;
  }
  let edges: ProjectedEdge[] = [];
  let failure: string | undefined;
  let positioned = false;
  try {
    const support = sketch.support;
    const projected = await askProjection(support, steps);
    if (!selected() || !sameFace(sketch.support, support)) return;
    edges = projected.edges;
    placements.set(sketch.id, { support, projection: projected });
    positioned = true;
    updateSketchViewport();
    if (featureIndex < 0 && sketch.links.length) {
      const state = await askProjectedState(sketch.snapshot, sketch.links, edges, sketch.constructionEdges);
      if (!selected()) return;
      if (JSON.stringify(sketch.snapshot) !== JSON.stringify(state.snapshot)) {
        sketch.snapshot = state.snapshot;
        states.set(sketch.id, state);
        editorSend({ type: 'mircad:restore', session: ++editorSession, snapshot: sketch.snapshot });
        return;
      }
    }
  } catch (error) {
    if (!selected()) return;
    if (!positioned) placements.delete(sketch.id);
    updateSketchViewport();
    failure = error instanceof Error ? error.message : String(error);
  }
  if (selected()) editorSend({ type: 'mircad:projection', session, supported: true, constructionEdges: sketch.constructionEdges, edges, error: failure });
}

function editSketch(): void {
  const sketch = currentSketch();
  if (!editorReady || !sketch || sketch.snapshot === undefined || opening || sketchEdit) return;
  sketchEdit = { id: sketch.id, before: checkpoint(), changed: false };
  updateHistoryButtons();
  const restore = loadedId !== sketch.id || loadedSnapshot !== sketch.snapshot;
  if (restore) {
    loadedId = sketch.id;
    editorSend({ type: 'mircad:restore', session: ++editorSession, snapshot: sketch.snapshot });
  }
  editorSend({ type: 'mircad:name', name: sketch.name });
  mode('sketch');
  if (!restore) void showProjection(sketch);
}

function treeItem(label: string, icon: 'extrude' | 'sketch', meta: string, active: boolean): HTMLButtonElement {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'tree-item';
  item.classList.toggle('selected', active);
  const info = document.createElement('span');
  info.className = 'tree-item-info';
  const graphic = document.createElement('span');
  graphic.className = 'tree-icon';
  graphic.innerHTML = mircadIcons[icon];
  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = label;
  info.append(graphic, name);
  const detail = document.createElement('span');
  detail.className = 'tree-meta';
  detail.textContent = meta;
  item.append(info, detail);
  return item;
}

function setEye(control: HTMLButtonElement, name: string, visible: boolean): void {
  const state = String(visible);
  if (control.getAttribute('aria-pressed') !== state || !control.firstElementChild) {
    control.innerHTML = visible ? mircadIcons.eye : mircadIcons.eyeOff;
  }
  control.setAttribute('aria-label', `Show ${name}`);
  control.setAttribute('aria-pressed', state);
  control.title = `${visible ? 'Hide' : 'Show'} ${name}`;
}

function visibleTreeRow(row: HTMLButtonElement, kind: VisibilityGroup, id: number, name: string): HTMLElement {
  const layer = visibility[kind];
  const wrapper = document.createElement('div');
  wrapper.className = 'mircad-tree-row';
  wrapper.toggleAttribute('data-hidden', !layer.group || layer.hidden.has(id));
  const eye = document.createElement('button');
  eye.type = 'button';
  eye.className = 'tree-eye';
  eye.id = `${kind}-visibility-${id}`;
  setEye(eye, name, !layer.hidden.has(id));
  eye.onclick = () => {
    if (layer.hidden.has(id)) layer.hidden.delete(id);
    else layer.hidden.add(id);
    updateVisibility();
  };
  wrapper.append(row, eye);
  return wrapper;
}

function featureTreeRow(row: HTMLButtonElement, feature: Feature, name: string): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'mircad-tree-row';
  wrapper.toggleAttribute('data-suppressed', feature.suppressed === true);
  wrapper.toggleAttribute('data-blocked', blockedFeatures.has(feature.id));
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'tree-eye';
  control.id = `suppress-feature-${feature.id}`;
  control.innerHTML = feature.suppressed ? mircadIcons.resume : mircadIcons.pause;
  control.title = `${feature.suppressed ? 'Enable' : 'Suppress'} ${name}`;
  control.setAttribute('aria-label', control.title);
  control.setAttribute('aria-pressed', String(feature.suppressed === true));
  control.disabled = Boolean(opening);
  control.onclick = () => {
    if (opening) return;
    const before = checkpoint();
    feature.suppressed = feature.suppressed ? undefined : true;
    blockedFeatures.delete(feature.id);
    history.record(before);
    if (tool === 'extrude') {
      const target = extrusionTarget.value ? Number(extrusionTarget.value) : currentExtrusion()?.target;
      setExtrusionTargets(extrusionTargets(), target);
    }
    updateUnion();
    updateInspector();
    void rebuild();
  };
  wrapper.append(row, control);
  return wrapper;
}

function updateTree(): void {
  const focus = document.activeElement?.id;
  bodyTreeSection.hidden = !bodies.length;
  sketchTreeSection.hidden = !project.sketches.length;
  setEye(bodyVisibility, 'bodies', visibility.bodies.group);
  setEye(sketchVisibility, 'sketches', visibility.sketches.group);
  bodyTree.replaceChildren(...bodies.map(body => {
    const name = bodyName(body.id);
    const row = treeItem(name, 'extrude', displayVolume(body.volume), body.id === pick?.body);
    row.dataset.body = String(body.id);
    row.onclick = () => {
      tool = 'select';
      selectFace({ body: body.id });
    };
    return visibleTreeRow(row, 'bodies', body.id, name);
  }));
  sketchTree.replaceChildren(...project.sketches.map(sketch => {
    const { axis, offset } = sketch.plane ?? defaultPlane;
    const placement = sketch.support ? 'Face' : offset ? `${axis} · ${number.format(offset)} mm` : axis;
    const row = treeItem(sketch.name, 'sketch', placement, sketch.id === selectedSketch());
    row.dataset.sketch = String(sketch.id);
    row.onclick = () => chooseSketch(sketch.id, 'select');
    row.ondblclick = editSketch;
    return visibleTreeRow(row, 'sketches', sketch.id, sketch.name);
  }));
  const rows: HTMLElement[] = [];
  project.features.forEach((feature, index) => {
    let row: HTMLButtonElement;
    let label: string;
    const blocked = blockedFeatures.get(feature.id);
    const status = feature.suppressed ? 'Suppressed' : blocked ? 'Blocked' : undefined;
    if (feature.kind === 'union') {
      label = `Union ${index + 1}`;
      row = treeItem(label, 'extrude', status ?? bodyName(feature.target), currentUnion === feature);
      row.onclick = () => {
        currentUnion = feature;
        currentId = undefined;
        tool = 'select';
        pick = undefined;
        updateUnion();
        updateInspector();
      };
    } else {
      const opLabel = feature.operation === 'join' ? 'Join' : feature.operation === 'cut' ? 'Cut' : 'Extrude';
      label = `${opLabel} ${index + 1}`;
      const detail = feature.taperAngle ? `${number.format(feature.depth)} mm · ${number.format(feature.taperAngle)}°` : `${number.format(feature.depth)} mm`;
      row = treeItem(label, 'extrude', status ?? detail,
        tool === 'extrude' && extrudeFeatureId === feature.id);
      row.onclick = () => void editExtrusionFeature(feature);
    }
    row.dataset.feature = String(feature.id);
    if (blocked) row.title = blocked;
    rows.push(featureTreeRow(row, feature, label));
  });
  tree.replaceChildren(...rows);
  if (focus?.startsWith('bodies-visibility-') || focus?.startsWith('sketches-visibility-')
    || focus?.startsWith('suppress-feature-')) {
    document.getElementById(focus)?.focus({ preventScroll: true });
  }
}

function syncExtrudeGizmo(): void {
  if (!view) return;
  if (tool !== 'extrude' || !extrudeTarget || opening) {
    view.setExtrudeGizmo(undefined);
    return;
  }
  const profile = extrudeTarget.kind === 'profile' ? extrudeTarget.region.profile : extrudeTarget.profile;
  view.setExtrudeGizmo({
    plane: extrudeTarget.plane,
    profile,
    signedDistance: extrudeSignedDistance,
    taperAngle: extrudeTaperAngle,
    isCut: operation.value === 'cut',
    selectedProfile: extrudeTarget.kind === 'profile'
      ? { sketchId: extrudeTarget.sketchId, regionIndex: extrudeTarget.regionIndex }
      : undefined,
    selectedFace: extrudeTarget.kind === 'face' ? extrudeTarget.pick : undefined,
  });
}

function updateInspector(): void {
  const sketch = currentSketch();
  const body = selectedBody();
  for (const control of [newSketch, newPart, sample, open]) control.disabled = !editorReady || Boolean(opening);
  extrudeTool.disabled = !editorReady || Boolean(opening);
  const extruding = tool === 'extrude';
  const creating = tool === 'sketch';
  newSketchSettings.hidden = !creating;
  sketchSettings.hidden = tool !== 'select' || !!body || !sketch;
  extrusionSettings.hidden = !extruding;
  extrudeHint.hidden = !extruding || Boolean(extrudeTarget);
  extrudeParams.hidden = !extruding || !extrudeTarget;
  if (extrudeTarget) {
    if (extrudeTarget.kind === 'profile') {
      const { sketchId, region } = extrudeTarget;
      const targetSketch = project.sketches.find(s => s.id === sketchId);
      extrudeSource.textContent = `${targetSketch?.name ?? 'Sketch'} · ${number.format(region.area)} mm²`;
    } else {
      extrudeSource.textContent = `${bodyName(extrudeTarget.bodyId)} · ${faceName(extrudeTarget.face)}`;
    }
  }
  extrude.textContent = currentExtrusion() ? 'Update' : 'Extrude';
  solidSettings.hidden = !body;
  unionSettings.hidden = !currentUnion && !(body && bodies.length > 1 && solidRevision === revision);
  sketchMode.disabled = creating || !sketch || sketch.snapshot === undefined || Boolean(opening);
  save.disabled = Boolean(opening) || !project.sketches.length || project.sketches.some(sketch => sketch.snapshot === undefined);
  const key = pickedFace();
  reattach.disabled = Boolean(opening);
  const index = extrusionIndex(currentId);
  const owner = key ? project.features.findIndex(feature => feature.id === key.feature) : -1;
  reattach.hidden = !key || !sketch?.support || owner < 0 || (index >= 0 && owner >= index);
  element('face-info').hidden = pick?.face === undefined;
  element('selected-face').textContent = key ? faceName(key) : 'Unavailable for sketching';
  element('selected-body').textContent = body ? bodyName(body.id) : '';
  element('solid-volume').textContent = body ? displayVolume(body.volume) : '';
  updateUnionButton();
  updateExtrudeButton();
  updateHistoryButtons();
  for (const [control, pressed] of [[selectTool, tool === 'select'], [extrudeTool, extruding], [newSketch, creating]] as const) {
    control.classList.toggle('active', pressed);
    control.setAttribute('aria-pressed', String(pressed));
  }
  const pickMode: ViewportPickMode = opening ? 'none' : creating ? 'sketch' : extruding ? 'extrude' : tool === 'select' ? 'select' : 'none';
  view?.setSelection(pick, selectedSketch(), pickMode);
  updateSketchViewport();
  updatePlanePreview();
  syncExtrudeGizmo();
  updateTree();
}

function selectFace(next: BodyPick | undefined): void {
  if (tool !== 'select' && next) return;
  pick = next;
  currentUnion = undefined;
  extrudeFeatureId = undefined;
  extrudeTarget = undefined;
  updateUnion();
  updateInspector();
}

function pickSketchTarget(target: SketchPickTarget): void {
  if (tool !== 'sketch' || !editorReady || opening) return;
  if (target.kind === 'plane') {
    addSketch(null, { axis: target.axis, offset: 0 });
    return;
  }
  const body = bodies.find(entry => entry.id === target.pick.body);
  const key = target.pick.face === undefined ? undefined : body?.faces[target.pick.face]?.key;
  if (key) addSketch(key);
  else show('Select an origin plane or a planar face.', true);
}

async function pickExtrudeTarget(target: ExtrudePickTarget): Promise<void> {
  if (tool !== 'extrude' || !editorReady || opening) return;
  const seq = ++extrudeRequestSeq;
  if (target.kind === 'profile') {
    const sketch = project.sketches.find(entry => entry.id === target.sketchId);
    const state = states.get(target.sketchId);
    const region = state?.regions[target.regionIndex];
    const plane = sketch ? sketchPlaneFrame(sketch) : undefined;
    if (!sketch || !region || !plane) return;
    currentId = sketch.id;
    extrudeTarget = { kind: 'profile', sketchId: sketch.id, regionIndex: target.regionIndex, plane, region };
    if (extrudeFeatureId === undefined) {
      const candidates = extrusionTargets();
      const support = sketch.support;
      const owner = support && bodies.find(body => body.faces.some(face =>
        face?.key.feature === support.feature && face.key.role === support.role));
      operation.value = candidates.length ? 'join' : 'new';
      setExtrusionTargets(candidates, owner?.id ?? (candidates.length === 1 ? candidates[0] : undefined));
      extrudeSignedDistance = 12;
      extrudeTaperAngle = 0;
      extrudeOperationManual = false;
      depth.value = '12';
      taperAngle.value = '0';
    }
    updateInspector();
    show('Drag the 3D arrow for distance or the semicircle handle for taper angle.');
    return;
  }

  const body = bodies.find(entry => entry.id === target.pick.body);
  const key = target.pick.face === undefined ? undefined : body?.faces[target.pick.face]?.key;
  if (!body || !key) {
    show('Select a sketch profile or a planar face.', true);
    return;
  }
  const featureIdx = featureIndexById(extrudeFeatureId);
  const steps = featureIdx < 0 ? builtSteps : builtSteps.filter(step =>
    project.features.slice(0, featureIdx).some(f => f.id === step.id));
  try {
    const projected = await askProjection(key, steps);
    if (seq !== extrudeRequestSeq || tool !== 'extrude' || opening) return;
    if (!projected.region) {
      show('Could not read the boundary of this face.', true);
      return;
    }
    extrudeTarget = {
      kind: 'face',
      face: key,
      bodyId: body.id,
      pick: target.pick,
      plane: projected.frame,
      profile: projected.region,
    };
    if (extrudeFeatureId === undefined) {
      const candidates = extrusionTargets();
      operation.value = candidates.length ? 'join' : 'new';
      setExtrusionTargets(candidates, body.id);
      extrudeSignedDistance = 12;
      extrudeTaperAngle = 0;
      extrudeOperationManual = false;
      depth.value = '12';
      taperAngle.value = '0';
    }
    updateInspector();
    show('Drag the 3D arrow for distance or the semicircle handle for taper angle.');
  } catch (error) {
    if (seq !== extrudeRequestSeq) return;
    show(error instanceof Error ? error.message : String(error), true);
  }
}

function handleExtrudeDistance(signedDistance: number, commit: boolean): void {
  if (tool !== 'extrude' || !extrudeTarget) return;
  extrudeSignedDistance = signedDistance;
  depth.value = String(Math.round(signedDistance * 1000) / 1000);
  if (extrudeFeatureId === undefined && !extrudeOperationManual && extrusionTarget.value !== '') {
    const autoOp: Operation = signedDistance < 0 ? 'cut' : 'join';
    if (operation.value !== autoOp) {
      operation.value = autoOp;
      syncExtrudeGizmo();
    }
  }
  updateExtrudeButton();
  if (commit && extrudeFeatureId !== undefined && Math.abs(signedDistance) >= 0.001) applyExtrusion();
}

function handleExtrudeTaper(angle: number, commit: boolean): void {
  if (tool !== 'extrude' || !extrudeTarget) return;
  extrudeTaperAngle = angle;
  taperAngle.value = String(angle);
  updateExtrudeButton();
  if (commit && extrudeFeatureId !== undefined) applyExtrusion();
}

function bodyOptions(control: HTMLSelectElement, ids: number[], selected: number | null | undefined, prompt: string): void {
  control.replaceChildren(new Option(prompt, ''), ...ids.map(id => new Option(bodyName(id), String(id))));
  control.value = selected !== undefined && selected !== null && ids.includes(selected) ? String(selected) : '';
}

function unionBodies(): number[] {
  const feature = currentUnion;
  if (!feature) return bodies.map(body => body.id);
  return bodyIdsBefore(project, project.features.indexOf(feature));
}

function updateUnion(): void {
  const ids = unionBodies();
  const target = currentUnion?.target ?? pick?.body;
  bodyOptions(unionTarget, ids, target, 'Choose a target');
  const candidates = ids.filter(id => id !== target);
  bodyOptions(unionSource, candidates, currentUnion?.source ?? candidates[0], 'Choose a body to merge');
  unionButton.textContent = currentUnion ? 'Update Union' : 'Union';
  updateUnionButton();
}

function updateUnionButton(): void {
  unionButton.disabled = Boolean(opening) || (!currentUnion && solidRevision !== revision)
    || unionTarget.value === '' || unionSource.value === '' || unionTarget.value === unionSource.value;
}

function updateExtrudeButton(): void {
  const needsTarget = operation.value !== 'new';
  extrusionTargetRow.hidden = !needsTarget;
  const dist = depth.valueAsNumber;
  const taper = taperAngle.valueAsNumber;
  extrude.disabled = Boolean(opening) || !extrudeTarget
    || !Number.isFinite(dist) || Math.abs(dist) < 0.001
    || !Number.isFinite(taper) || Math.abs(taper) >= 89.9
    || (needsTarget && extrusionTarget.value === '');
}

function extrusionTargets(): number[] {
  const index = featureIndexById(extrudeFeatureId);
  return bodyIdsBefore(project, index < 0 ? project.features.length : index);
}

function setExtrusionTargets(candidates: number[], target: number | null | undefined): void {
  for (const option of Array.from(operation.options)) option.disabled = option.value !== 'new' && !candidates.length;
  bodyOptions(extrusionTarget, candidates, target, 'Choose a target');
}

function beginNewExtrude(): void {
  if (!editorReady || opening) return;
  extrudeRequestSeq++;
  tool = 'extrude';
  pick = undefined;
  currentUnion = undefined;
  extrudeFeatureId = undefined;
  extrudeTarget = undefined;
  extrudeSignedDistance = 12;
  extrudeTaperAngle = 0;
  extrudeOperationManual = false;
  depth.value = '12';
  taperAngle.value = '0';
  const candidates = extrusionTargets();
  operation.value = candidates.length ? 'join' : 'new';
  setExtrusionTargets(candidates, candidates.length === 1 ? candidates[0] : undefined);
  updateInspector();
  show('Select a sketch profile or a planar body face to extrude.');
}

async function editExtrusionFeature(feature: ExtrusionFeature): Promise<void> {
  const seq = ++extrudeRequestSeq;
  tool = 'extrude';
  pick = undefined;
  currentUnion = undefined;
  extrudeFeatureId = feature.id;
  extrudeTarget = undefined;
  extrudeOperationManual = true;
  const isNegative = (feature.operation === 'cut') !== feature.reverse;
  extrudeSignedDistance = isNegative ? -feature.depth : feature.depth;
  extrudeTaperAngle = feature.taperAngle ?? 0;
  depth.value = String(extrudeSignedDistance);
  taperAngle.value = String(extrudeTaperAngle);
  const candidates = extrusionTargets();
  operation.value = feature.operation;
  setExtrusionTargets(candidates, feature.target);

  if (feature.sketch !== null) {
    currentId = feature.sketch;
    const sketch = project.sketches.find(entry => entry.id === feature.sketch);
    const state = states.get(feature.sketch);
    const region = resolvedRegion(state, feature.region);
    const plane = sketch ? sketchPlaneFrame(sketch) : undefined;
    if (sketch && state && region && plane) {
      extrudeTarget = {
        kind: 'profile',
        sketchId: sketch.id,
        regionIndex: state.regions.indexOf(region),
        plane,
        region,
      };
    }
    updateInspector();
    return;
  }

  currentId = undefined;
  updateInspector();
  if (feature.face) {
    const idx = featureIndexById(feature.id);
    const earlierIds = new Set(project.features.slice(0, idx < 0 ? 0 : idx).map(f => f.id));
    const steps = builtSteps.filter(step => earlierIds.has(step.id));
    try {
      const projected = await askProjection(feature.face, steps);
      if (seq !== extrudeRequestSeq || tool !== 'extrude' || extrudeFeatureId !== feature.id || opening) return;
      if (projected.region) {
        extrudeTarget = {
          kind: 'face',
          face: feature.face,
          bodyId: feature.target ?? feature.face.feature,
          plane: projected.frame,
          profile: projected.region,
        };
        updateInspector();
      }
    } catch (error) {
      if (seq !== extrudeRequestSeq) return;
      show(error instanceof Error ? error.message : String(error), true);
    }
  }
}

function chooseSketch(id: number | undefined, mode: 'select' | 'extrude'): void {
  if (mode === 'extrude') {
    beginNewExtrude();
    return;
  }
  extrudeRequestSeq++;
  currentId = id;
  currentUnion = undefined;
  extrudeFeatureId = undefined;
  extrudeTarget = undefined;
  tool = 'select';
  pick = undefined;
  const sketch = currentSketch();
  nameField.value = sketch?.name ?? '';
  nameField.disabled = !sketch;
  edit.disabled = !sketch || sketch.snapshot === undefined;
  updateInspector();
}

async function updateDraftProjection(): Promise<void> {
  if (!frame.hidden || opening) return;
  const sequence = buildSequence;
  for (const sketch of project.sketches) {
    if (!sketch.support || sketch.snapshot === undefined || extrusionIndex(sketch.id) >= 0) continue;
    if (!builtSteps.some(step => step.id === sketch.support!.feature)) continue;
    try {
      const projected = await askProjection(sketch.support, builtSteps);
      if (sequence !== buildSequence || opening) return;
      placements.set(sketch.id, { support: sketch.support, projection: projected });
      const state = await askProjectedState(sketch.snapshot, sketch.links, projected.edges, sketch.constructionEdges);
      if (sequence !== buildSequence || opening) return;
      states.set(sketch.id, state);
      updateSketchViewport();
    } catch {
      if (sequence !== buildSequence) return;
    }
  }
}

function invalidate(): void {
  revision++;
  solidRevision = undefined;
  exportStep.disabled = true;
  volume.hidden = true;
  delete volume.dataset.value;
  bodies = [];
  pick = undefined;
  updateInspector();
}

function clearModel(): void {
  buildSequence++;
  builtSteps = [];
  placements.clear();
  invalidate();
  view?.clear();
  workerSend({ type: 'clear' });
  lastRequest = '';
  refit = true;
}

async function rebuild(): Promise<void> {
  const sequence = ++buildSequence;
  if (!project.features.length) {
    clearModel();
    return;
  }
  const steps: ModelStep[] = [];
  const applied = new Map<number, { support: FaceKey; projection: FaceProjection }>();
  const chain = new FeatureChain();
  const blocked = new Map<number, string>();
  const hasSuppression = project.features.some(feature => feature.suppressed);
  let incomplete: string | undefined;
  let resolvingProjection = false;
  const priorStatus = status.textContent ?? '';
  const priorError = status.hasAttribute('data-error');
  for (const feature of project.features) {
    const sketch = feature.kind === 'extrusion' && feature.sketch !== null
      ? project.sketches.find(entry => entry.id === feature.sketch) : undefined;
    const supportKey = feature.kind === 'extrusion' ? (feature.face ?? sketch?.support) : undefined;
    const missing = chain.missingInput(feature, supportKey);
    if (feature.suppressed) {
      // A suppressed feature can still have a visible sketch on its original support.
      if (sketch?.support && chain.extrusions.has(sketch.support.feature)) {
        try {
          const support = sketch.support;
          const projection = await askProjection(support, steps);
          if (sequence !== buildSequence) return;
          applied.set(sketch.id, { support, projection });
        } catch {
          if (sequence !== buildSequence) return;
        }
      }
      continue;
    }
    if (missing) {
      blocked.set(feature.id, missing);
      continue;
    }
    if (feature.kind === 'union') {
      const { kind, id, target, source } = feature;
      steps.push({ kind, id, target, source });
      chain.add(feature);
      continue;
    }
    if (feature.sketch === null) {
      if (!feature.face) {
        incomplete = `Operation ${feature.id}: Missing extruded face.`;
        break;
      }
      steps.push({
        kind: 'extrusion', id: feature.id, support: feature.face, plane: undefined,
        operation: feature.operation, depth: feature.depth, taperAngle: feature.taperAngle ?? 0,
        target: feature.target, reverse: feature.reverse, profile: null, sides: [],
      });
      chain.add(feature);
      continue;
    }
    if (!sketch) return;
    let state = states.get(sketch.id);
    if (!state) return;
    if (sketch.support || sketch.links.length) {
      if (!resolvingProjection) {
        resolvingProjection = true;
        exportStep.disabled = true;
        show('Updating projected edges…');
      }
      const support = sketch.support;
      if (!support) {
        incomplete = `${sketch.name}: Restore the linked sketch to a supported face.`;
        break;
      }
      let projected: FaceProjection;
      try {
        projected = await askProjection(support, steps);
        if (sequence !== buildSequence) return;
      } catch (error) {
        if (sequence !== buildSequence) return;
        const message = error instanceof Error ? error.message : String(error);
        if (hasSuppression && message.includes('supporting face is missing or ambiguous')) {
          blocked.set(feature.id, message);
          continue;
        }
        incomplete = `${sketch.name}: ${message}`;
        break;
      }
      applied.set(sketch.id, { support, projection: projected });
      try {
        state = await askProjectedState(sketch.snapshot, sketch.links, projected.edges, sketch.constructionEdges);
        if (sequence !== buildSequence) return;
        if (JSON.stringify(states.get(sketch.id)) !== JSON.stringify(state)) {
          states.set(sketch.id, state);
          sketch.snapshot = state.snapshot;
        }
      } catch (error) {
        if (sequence !== buildSequence) return;
        incomplete = `${sketch.name}: ${error instanceof Error ? error.message : String(error)}`;
        break;
      }
    }
    if (state.projectionError) {
      incomplete = `${sketch.name}: ${state.projectionError}`;
      break;
    }
    const region = resolvedRegion(state, feature.region);
    if (!region) {
      incomplete = `Choose a closed profile for ${sketch.name}.`;
      break;
    }
    steps.push({
      kind: 'extrusion', id: feature.id, support: sketch.support, plane: sketch.plane,
      operation: feature.operation, depth: feature.depth, taperAngle: feature.taperAngle ?? 0,
      target: feature.target, reverse: feature.reverse, profile: region.profile, sides: region.sides,
    });
    chain.add(feature);
  }
  blockedFeatures = blocked;
  if (!incomplete && blocked.size) {
    const [id, message] = blocked.entries().next().value!;
    incomplete = `Operation ${id} is blocked: ${message}`;
  }
  if (!steps.length) {
    clearModel();
    void updateDraftProjection();
    if (project.features.every(feature => feature.suppressed)) show('All operations are suppressed.');
    else show(incomplete ?? 'Choose a closed profile first.', true);
    return;
  }
  const drafts = project.sketches.flatMap((sketch): SketchSupport[] =>
    sketch.support && extrusionIndex(sketch.id) < 0 ? [{ id: sketch.id, support: sketch.support }] : []);
  for (const draft of drafts) {
    const placement = placements.get(draft.id);
    if (placement && sameFace(draft.support, placement.support)) applied.set(draft.id, placement);
  }
  placements = applied;
  builtSteps = steps;
  void updateDraftProjection();
  const next = JSON.stringify([steps, incomplete, drafts]);
  if (next === lastRequest) {
    if (resolvingProjection) {
      exportStep.disabled = solidRevision === undefined;
      show(priorStatus, priorError);
    }
    updateInspector();
    return;
  }
  invalidate();
  lastRequest = next;
  show('Rebuilding part…');
  workerSend({ type: 'rebuild', revision, steps, drafts, incomplete });
}

function addSketch(support: FaceKey | null, plane?: DatumPlane, example = false): void {
  const id = newId();
  if (!example) sketchEdit = { id, before: checkpoint(), changed: true };
  const sketch: SketchFeature = {
    id, name: `Sketch ${project.sketches.length + 1}`, support, plane,
    snapshot: undefined, links: [], constructionEdges: [],
  };
  project.sketches.push(sketch);
  if (example) project.features.push({
    kind: 'extrusion', id: newId(), sketch: sketch.id, operation: 'new', target: null,
    depth: 12, reverse: false, region: null,
  });
  chooseSketch(sketch.id, 'select');
  loadedId = sketch.id;
  editorSend({ type: 'mircad:reset', session: ++editorSession, example });
  editorSend({ type: 'mircad:name', name: sketch.name });
  if (!example) mode('sketch');
}

function beginNewSketch(): void {
  if (!editorReady || opening) return;
  extrudeRequestSeq++;
  tool = 'sketch';
  pick = undefined;
  currentUnion = undefined;
  extrudeFeatureId = undefined;
  extrudeTarget = undefined;
  updateInspector();
  show('Select an origin plane (XY, YZ, XZ) or a planar face.');
}

function replacePart(example: boolean, ask = true): void {
  if (ask && history.dirty && !confirm('Discard unsaved changes?')) return;
  project = emptyProject();
  history.reset();
  sketchEdit = undefined;
  blockedFeatures.clear();
  resetVisibility();
  states.clear();
  loadedId = undefined;
  currentId = undefined;
  currentUnion = undefined;
  opening = undefined;
  clearModel();
  if (example) addSketch(null, undefined, true);
  else {
    view?.fit();
    beginNewSketch();
  }
}

window.addEventListener('message', ({ origin, source, data }: MessageEvent<EditorEvent>) => {
  if (origin !== location.origin || source !== frame.contentWindow) return;
  switch (data?.type) {
    case 'sketcher:ready':
      editorReady = true;
      for (const control of [newSketch, newPart, sample, open]) control.disabled = false;
      editorSend({ type: 'mircad:theme', themeId: getTheme().id });
      replacePart(true, false);
      break;
    case 'sketcher:show-model':
      finishSketchEdit();
      chooseSketch(currentId, 'select');
      mode('model');
      updateHistoryButtons();
      sketchMode.focus();
      break;
    case 'sketcher:theme': {
      const theme = findTheme(data.themeId);
      if (theme && theme !== getTheme()) setTheme(theme, false);
      break;
    }
    case 'sketcher:projection-solved':
    case 'sketcher:projection-error': {
      const pending = projectedStateRequests.get(data.request);
      projectedStateRequests.delete(data.request);
      if (data.type === 'sketcher:projection-solved') pending?.resolve(data.state);
      else pending?.reject(new Error(data.message));
      break;
    }
    case 'sketcher:state': {
      if (data.session !== editorSession) break;
      const sketch = project.sketches.find(entry => entry.id === loadedId);
      if (!sketch) break;
      const replaced = data.replaced;
      const snapshotChanged = JSON.stringify(data.state.snapshot) !== JSON.stringify(sketch.snapshot);
      if (!replaced && JSON.stringify(data.state) === JSON.stringify(states.get(sketch.id))) break;
      sketch.snapshot = data.state.snapshot;
      loadedSnapshot = sketch.snapshot;
      states.set(sketch.id, data.state);
      updateSketchViewport();
      if (sketchEdit?.id === sketch.id && !replaced && data.edited && snapshotChanged) {
        sketchEdit.changed = true;
      }
      if (replaced && !frame.hidden) void showProjection(sketch);
      if (sketch.id === currentId) {
        edit.disabled = false;
        updateInspector();
      }
      if (extrusionIndex(sketch.id) >= 0) rebuild();
      else if (data.state.projectionError) show(data.state.projectionError, true);
      else show(data.state.regions.length ? 'Choose a profile and extrude it.'
        : data.state.skippedRegions ? 'No supported closed profile. Try lines, circles or arcs.'
          : 'Draw a closed profile in the sketch.');
      break;
    }
    case 'sketcher:resolved': {
      if (opening?.request !== data.request) break;
      const restore = opening.restore;
      project = opening.project;
      opening = undefined;
      sketchEdit = undefined;
      blockedFeatures.clear();
      if (restore) history.restore(restore.direction, restore.current);
      else {
        history.reset();
        resetVisibility();
      }
      loadedId = undefined;
      editorSession++;
      states.clear();
      for (const sketch of data.sketches) states.set(sketch.id, sketch.state);
      clearModel();
      const candidate = restore?.entry.sketch;
      const restoredSketch = project.sketches.some(sketch => sketch.id === candidate) ? candidate : project.sketches.at(-1)?.id;
      chooseSketch(restoredSketch, 'select');
      mode('model');
      if (project.features.length) rebuild();
      else {
        view?.fit();
        show('Part opened.');
      }
      break;
    }
    case 'sketcher:resolve-error':
      if (opening?.request !== data.request) break;
      opening = undefined;
      updateInspector();
      show(data.message, true);
      break;
    case 'sketcher:error':
      show(data.message, true);
      break;
  }
});

worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
  if (data.type === 'projection' || data.type === 'projection-error') {
    const pending = projectionRequests.get(data.request);
    projectionRequests.delete(data.request);
    if (data.type === 'projection') pending?.resolve(data.projection);
    else pending?.reject(new Error(data.message));
    return;
  }
  if (data.revision !== revision) return;
  if (data.type === 'error') {
    if (data.operation === 'rebuild') {
      lastRequest = '';
      refit = true;
      view?.clear();
    } else {
      exportStep.disabled = false;
    }
    show(data.message, true);
  } else if (data.type === 'mesh') {
    solidRevision = data.failure ? undefined : data.revision;
    bodies = data.bodies.map(({ id, volume, faces }) => ({ id, volume, faces }));
    for (const placed of data.placements) {
      const sketch = project.sketches.find(candidate => candidate.id === placed.id);
      if (!sketch || extrusionIndex(placed.id) >= 0 || !sameFace(sketch.support, placed.support)) continue;
      if (placed.projection) placements.set(placed.id, { support: placed.support, projection: placed.projection });
      else placements.delete(placed.id);
    }
    exportStep.disabled = Boolean(data.failure);
    const total = bodies.reduce((sum, body) => sum + body.volume, 0);
    volume.value = `${data.failure ? 'Partial volume' : 'Volume'} ${displayVolume(total)}`;
    volume.dataset.value = String(total);
    volume.hidden = false;
    updateInspector();
    view?.update(data.bodies, refit);
    refit = false;
    show(data.failure ?? 'Part built.', Boolean(data.failure));
  } else {
    exportStep.disabled = false;
    download(data.contents, 'part.step', 'model/step');
  }
};

worker.onerror = () => {
  for (const pending of projectionRequests.values()) pending.reject(new Error('The modelling worker could not load.'));
  projectionRequests.clear();
  clearModel();
  show('The modelling worker could not load.', true);
};

function download(contents: string, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

bodyVisibility.onclick = () => {
  visibility.bodies.group = !visibility.bodies.group;
  updateVisibility();
};
sketchVisibility.onclick = () => {
  visibility.sketches.group = !visibility.sketches.group;
  updateVisibility();
};
button('model-mode').onclick = () => mode('model');
undo.onclick = () => restoreHistory('undo');
redo.onclick = () => restoreHistory('redo');
sketchMode.onclick = edit.onclick = editSketch;
extrudeTool.onclick = beginNewExtrude;
selectTool.onclick = () => chooseSketch(currentId, 'select');
nameField.onchange = () => {
  const sketch = currentSketch();
  if (!sketch || opening) return;
  const name = nameField.value.trim() || sketch.name;
  nameField.value = name;
  if (name === sketch.name) return;
  const before = checkpoint();
  sketch.name = name;
  history.record(before);
  updateHistoryButtons();
  if (loadedId === sketch.id) editorSend({ type: 'mircad:name', name });
  updateTree();
};
fit.onclick = () => view?.fit();
themeButton.onclick = () => editorSend({ type: 'mircad:theme', themeId: cycleTheme().id });
onThemeChange(updateTheme);
updateTheme();
window.addEventListener('keydown', event => {
  if (modelShell.hidden || event.altKey) return;
  if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable]')) return;
  if (event.ctrlKey || event.metaKey) {
    if (event.code === 'KeyZ' || (event.ctrlKey && event.code === 'KeyY')) {
      event.preventDefault();
      restoreHistory(event.shiftKey || event.code === 'KeyY' ? 'redo' : 'undo');
    }
    return;
  }
  if (event.code === 'KeyZ') view?.fit();
  if (event.key === 'Escape') chooseSketch(currentId, 'select');
  if (event.key === 'Enter' && tool === 'extrude' && extrudeTarget && !extrude.disabled) {
    event.preventDefault();
    applyExtrusion();
  }
});
newSketch.onclick = () => {
  if (!editorReady || opening) return;
  const key = pickedFace();
  if (key) addSketch(key);
  else beginNewSketch();
};
button('cancel-sketch').onclick = () => {
  chooseSketch(currentId, 'select');
  if (!project.sketches.length) show('New part.');
};
button('cancel-extrude').onclick = () => chooseSketch(currentId, 'select');
reattach.onclick = () => {
  const sketch = currentSketch(), key = pickedFace();
  if (!sketch || !key || opening || sameFace(sketch.support, key)) return;
  const before = checkpoint();
  sketch.support = key;
  history.record(before);
  chooseSketch(sketch.id, 'select');
  rebuild();
};
newPart.onclick = () => replacePart(false);
sample.onclick = () => replacePart(true);

function applyExtrusion(): void {
  if (!extrudeTarget || extrude.disabled) return;
  const op = operation.value as Operation;
  const dist = depth.valueAsNumber;
  const taper = taperAngle.valueAsNumber;
  if (!Number.isFinite(dist) || Math.abs(dist) < 0.001 || !Number.isFinite(taper) || Math.abs(taper) >= 89.9) return;
  const absDepth = Math.abs(dist);
  const reverseDir = (dist < 0) !== (op === 'cut');
  const cleanTaper = Math.abs(taper) < 1e-6 ? undefined : taper;
  const target = op === 'new' ? null : Number(extrusionTarget.value);
  const feature = currentExtrusion();
  const sourceFields = extrudeTarget.kind === 'profile'
    ? {
        sketch: extrudeTarget.sketchId,
        face: undefined as FaceKey | undefined,
        region: { signature: extrudeTarget.region.signature, area: extrudeTarget.region.area },
      }
    : {
        sketch: null as number | null,
        face: extrudeTarget.face,
        region: null,
      };
  if (feature && feature.operation === op && feature.target === target
    && feature.depth === absDepth && feature.reverse === reverseDir
    && (feature.taperAngle ?? 0) === (cleanTaper ?? 0)
    && feature.sketch === sourceFields.sketch
    && (feature.face?.feature === sourceFields.face?.feature && feature.face?.role === sourceFields.face?.role)
    && feature.region?.signature === sourceFields.region?.signature && feature.region?.area === sourceFields.region?.area) return;
  const before = checkpoint();
  if (feature) {
    Object.assign(feature, {
      ...sourceFields,
      operation: op,
      target,
      depth: absDepth,
      taperAngle: cleanTaper,
      reverse: reverseDir,
    });
  } else {
    const id = newId();
    project.features.push({
      kind: 'extrusion',
      id,
      ...sourceFields,
      operation: op,
      target,
      depth: absDepth,
      ...(cleanTaper !== undefined ? { taperAngle: cleanTaper } : {}),
      reverse: reverseDir,
    });
    tool = 'select';
    extrudeFeatureId = undefined;
    extrudeTarget = undefined;
  }
  history.record(before);
  updateInspector();
  void rebuild();
}

depth.oninput = () => {
  if (Number.isFinite(depth.valueAsNumber)) {
    extrudeSignedDistance = depth.valueAsNumber;
    syncExtrudeGizmo();
  }
  updateExtrudeButton();
};
taperAngle.oninput = () => {
  if (Number.isFinite(taperAngle.valueAsNumber)) {
    extrudeTaperAngle = Math.max(-89, Math.min(89, taperAngle.valueAsNumber));
    syncExtrudeGizmo();
  }
  updateExtrudeButton();
};
operation.onchange = () => {
  extrudeOperationManual = true;
  updateExtrudeButton();
  syncExtrudeGizmo();
  if (currentExtrusion()) applyExtrusion();
};
for (const control of [depth, taperAngle, extrusionTarget]) control.onchange = () => {
  updateExtrudeButton();
  syncExtrudeGizmo();
  if (currentExtrusion()) applyExtrusion();
};
extrusionSettings.onsubmit = event => { event.preventDefault(); applyExtrusion(); };

unionTarget.onchange = () => {
  const selected = unionSource.value ? Number(unionSource.value) : undefined;
  bodyOptions(unionSource, unionBodies().filter(id => String(id) !== unionTarget.value), selected, 'Choose a body to merge');
  updateUnionButton();
};
unionSource.onchange = updateUnionButton;
unionSettings.onsubmit = event => {
  event.preventDefault();
  if (unionButton.disabled) return;
  const target = Number(unionTarget.value), source = Number(unionSource.value);
  if (currentUnion?.target === target && currentUnion.source === source) return;
  const before = checkpoint();
  if (currentUnion) Object.assign(currentUnion, { target, source });
  else {
    currentUnion = { kind: 'union', id: newId(), target, source };
    project.features.push(currentUnion);
  }
  history.record(before);
  currentId = undefined;
  pick = undefined;
  updateUnion();
  updateInspector();
  void rebuild();
};
open.onclick = () => fileInput.click();
fileInput.onchange = async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (!editorReady || !file) return;
  try {
    const next = readProject(await file.text());
    if (opening || (history.dirty && !confirm('Discard unsaved changes?'))) return;
    beginOpen(next);
  } catch (error) {
    show(error instanceof Error ? error.message : String(error), true);
  }
};
save.onclick = () => {
  if (save.disabled) return;
  download(JSON.stringify(project), 'part.mircad', 'application/json');
  history.save();
};
exportStep.onclick = () => {
  if (solidRevision === undefined) return;
  exportStep.disabled = true;
  workerSend({ type: 'export', revision: solidRevision });
};
frame.src = './sketcher/';

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => { element('offline-status').hidden = false; })
    .catch(error => console.warn('Offline cache could not be installed.', error));
}
