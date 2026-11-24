import './style.css';
import { cycleTheme, getNextTheme, getTheme, initTheme, onThemeChange, setTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import { findTheme } from '../../vendor/svg-sketcher/src/theme/themes';
import { mircadIcons } from './icons';
import type { EditorEvent, EditorRequest, PointLink, ProjectedEdge, SketchState } from './sketchProtocol';
import type { BodyPick, BodySummary, DisplaySketch, FaceKey, FaceProjection, ModelRequest, ModelResult, ModelStep,
  Operation, SketchPlane, SketchSupport } from './modelProtocol';
import { bodyIdsBefore, emptyProject, readProject, resolvedRegion } from './project';
import type { ExtrusionFeature, Project, SketchFeature, UnionFeature } from './project';
import { createViewport } from './viewport';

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
const reverse = input('reverse');
const profile = select('profile');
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
const notice = element('view-notice');
const themeButton = button('theme');
const extrudeTool = button('extrude-tool');
const selectTool = button('select-tool');
const sketchSettings = element('sketch-settings');
const extrusionSettings = element<HTMLFormElement>('extrusion');
const solidSettings = element('solid-settings');
const edit = button('edit');
const nameField = input('name');
const useXy = button('use-xy');
const faceSketch = button('face-sketch');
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
  view = createViewport(element('viewport'), getTheme(), selectFace);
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
let opening: { request: number; project: Project } | undefined;
let revision = 0;
let solidRevision: number | undefined;
let lastRequest = '';
let buildSequence = 0;
let builtSteps: ModelStep[] = [];
const projectionRequests = new Map<number, { resolve: (projection: FaceProjection) => void; reject: (error: Error) => void }>();
const projectedStateRequests = new Map<number, { resolve: (state: SketchState) => void; reject: (error: Error) => void }>();
let refit = true;
let dirty = false;
let tool: 'select' | 'extrude' = 'select';
let pick: BodyPick | undefined;
let bodies: BodySummary[] = [];
const xyPlane: SketchPlane = { origin: [0, 0, 0], x_dir: [1, 0, 0], y_dir: [0, 1, 0] };
let placements = new Map<number, { support: FaceKey; projection: FaceProjection }>();
const visibility = {
  bodies: { group: true, hidden: new Set<number>() },
  sketches: { group: true, hidden: new Set<number>() },
};
type VisibilityGroup = keyof typeof visibility;
let currentUnion: UnionFeature | undefined;

const currentSketch = () => project.sketches.find(sketch => sketch.id === currentId);
const currentExtrusion = () => project.features.find((feature): feature is ExtrusionFeature =>
  feature.kind === 'extrusion' && feature.sketch === currentId);
const extrusionIndex = (sketch: number | undefined) => project.features.findIndex(feature =>
  feature.kind === 'extrusion' && feature.sketch === sketch);
const currentState = () => currentId === undefined ? undefined : states.get(currentId);
const selectedBody = () => bodies.find(body => body.id === pick?.body);
const pickedFace = () => pick?.face === undefined ? undefined : selectedBody()?.faces[pick.face]?.key;
const newId = () => Math.max(0, ...project.sketches.map(sketch => sketch.id), ...project.features.map(feature => feature.id)) + 1;
const bodyName = (id: number) => `Body ${id}`;
const displayVolume = (value: number) => `${number.format(value)} mm³`;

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
    const plane = sketch.support ? projection?.frame : xyPlane;
    return state && plane ? [{
      id: sketch.id, plane, drawing: state.drawing, projection, constructionEdges: sketch.constructionEdges,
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
  const steps = featureIndex >= 0 ? builtSteps.slice(0, featureIndex) : builtSteps;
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
  if (!editorReady || !sketch || sketch.snapshot === undefined || opening) return;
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
    const row = treeItem(sketch.name, 'sketch', sketch.support ? 'Face' : 'XY', sketch.id === selectedSketch());
    row.dataset.sketch = String(sketch.id);
    row.onclick = () => chooseSketch(sketch.id, 'select');
    row.ondblclick = editSketch;
    return visibleTreeRow(row, 'sketches', sketch.id, sketch.name);
  }));
  const rows: HTMLButtonElement[] = [];
  project.features.forEach((feature, index) => {
    let row: HTMLButtonElement;
    if (feature.kind === 'union') {
      row = treeItem(`Union ${index + 1}`, 'extrude', bodyName(feature.target), currentUnion === feature);
      row.onclick = () => {
        currentUnion = feature;
        currentId = undefined;
        tool = 'select';
        pick = undefined;
        updateUnion();
        updateInspector();
      };
    } else {
      const sketch = project.sketches.find(entry => entry.id === feature.sketch)!;
      const label = feature.operation === 'join' ? 'Join' : feature.operation === 'cut' ? 'Cut' : 'Extrude';
      row = treeItem(`${label} ${index + 1}`, 'extrude', `${number.format(feature.depth)} mm`,
        sketch.id === currentId && tool === 'extrude');
      row.onclick = () => chooseSketch(sketch.id, 'extrude');
    }
    row.dataset.feature = String(feature.id);
    rows.push(row);
  });
  tree.replaceChildren(...rows);
  if (focus?.startsWith('bodies-visibility-') || focus?.startsWith('sketches-visibility-')) {
    document.getElementById(focus)?.focus({ preventScroll: true });
  }
}

function updateInspector(): void {
  const sketch = currentSketch();
  const body = selectedBody();
  for (const control of [newSketch, newPart, sample, open]) control.disabled = !editorReady || Boolean(opening);
  const extruding = tool === 'extrude';
  sketchSettings.hidden = extruding || !!body || !sketch;
  extrusionSettings.hidden = !extruding || !sketch;
  solidSettings.hidden = !body;
  unionSettings.hidden = !currentUnion && !(body && bodies.length > 1 && solidRevision === revision);
  sketchMode.disabled = !sketch || sketch.snapshot === undefined || Boolean(opening);
  useXy.disabled = Boolean(sketch?.links.length || currentState()?.hasProjectionConstraints);
  useXy.title = useXy.disabled ? 'Remove constraints to the supporting face before moving this sketch to XY.' : '';
  save.disabled = Boolean(opening) || !project.sketches.length || project.sketches.some(sketch => sketch.snapshot === undefined);
  const key = pickedFace();
  faceSketch.hidden = pick?.face === undefined;
  faceSketch.disabled = !key || Boolean(opening);
  reattach.disabled = Boolean(opening);
  const index = extrusionIndex(currentId);
  const owner = key ? project.features.findIndex(feature => feature.id === key.feature) : -1;
  reattach.hidden = !key || !sketch?.support || owner < 0 || (index >= 0 && owner >= index);
  element('face-info').hidden = pick?.face === undefined;
  element('selected-face').textContent = key ? faceName(key) : 'Unavailable for sketching';
  element('selected-body').textContent = body ? bodyName(body.id) : '';
  element('solid-volume').textContent = body ? displayVolume(body.volume) : '';
  updateUnionButton();
  for (const [control, pressed] of [[selectTool, !extruding], [extrudeTool, extruding]] as const) {
    control.classList.toggle('active', pressed);
    control.setAttribute('aria-pressed', String(pressed));
  }
  view?.setSelection(pick, selectedSketch(), !extruding && !opening);
  updateSketchViewport();
  updateTree();
}

function selectFace(next: BodyPick | undefined): void {
  if (tool !== 'select' && next) return;
  pick = next;
  currentUnion = undefined;
  updateUnion();
  updateInspector();
}

function bodyOptions(control: HTMLSelectElement, ids: number[], selected: number | null | undefined, prompt: string): void {
  control.replaceChildren(new Option(prompt, ''), ...ids.map(id => new Option(bodyName(id), String(id))));
  control.value = selected !== undefined && selected !== null && ids.includes(selected) ? String(selected) : '';
}

function unionBodies(): number[] {
  const feature = currentUnion;
  if (!feature) return bodies.map(body => body.id);
  return bodyIdsBefore(project.features, project.features.indexOf(feature));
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
  extrude.disabled = Boolean(opening) || profile.value === '' || !depth.validity.valid
    || (needsTarget && extrusionTarget.value === '');
}

function updateProfiles(): void {
  const state = currentState();
  const regions = state?.projectionError ? [] : state?.regions ?? [];
  const feature = currentExtrusion();
  const target = resolvedRegion(state, feature?.region ?? null);
  profile.replaceChildren(new Option(regions.length ? 'Choose a profile' : 'No closed profile', ''),
    ...regions.map((region, i) => {
      const holes = region.profile.holes.length;
      return new Option(`${number.format(region.area)} mm²${holes ? ` · ${holes} ${holes === 1 ? 'hole' : 'holes'}` : ''}`, String(i));
    }));
  profile.value = target && regions.includes(target) ? String(regions.indexOf(target)) : '';
  profile.disabled = !regions.length;
  updateExtrudeButton();
}

function chooseSketch(id: number | undefined, mode: typeof tool): void {
  const preferredBody = pick?.body;
  currentId = id;
  currentUnion = undefined;
  tool = mode;
  pick = undefined;
  const sketch = currentSketch();
  const feature = currentExtrusion();
  nameField.value = sketch?.name ?? '';
  nameField.disabled = !sketch;
  edit.disabled = !sketch || sketch.snapshot === undefined;
  useXy.hidden = !sketch?.support;
  element('sketch-plane').textContent = sketch?.support ? faceName(sketch.support) : 'XY';
  depth.value = String(feature?.depth ?? 12);
  reverse.checked = feature?.reverse ?? false;
  const index = extrusionIndex(id);
  const candidates = bodyIdsBefore(project.features, index < 0 ? project.features.length : index);
  for (const option of Array.from(operation.options)) option.disabled = option.value !== 'new' && !candidates.length;
  operation.value = feature?.operation ?? (candidates.length ? 'join' : 'new');
  const support = sketch?.support;
  const owner = support && bodies.find(body => body.faces.some(face =>
    face?.key.feature === support.feature && face.key.role === support.role));
  const defaultTarget = owner?.id ?? preferredBody ?? (candidates.length === 1 ? candidates[0] : undefined);
  bodyOptions(extrusionTarget, candidates, feature?.target ?? defaultTarget, 'Choose a target');
  extrude.textContent = feature ? 'Update' : 'Extrude';
  updateProfiles();
  updateInspector();
  if (mode === 'extrude') void updateDraftProjection();
}

async function updateDraftProjection(): Promise<void> {
  const sketch = currentSketch();
  if (!frame.hidden || tool !== 'extrude' || !sketch?.support || sketch.snapshot === undefined || currentExtrusion()) return;
  if (!builtSteps.some(step => step.id === sketch.support?.feature)) return;
  const { snapshot, constructionEdges, links, support } = sketch;
  const sequence = buildSequence;
  const selected = () => sequence === buildSequence && !opening && sketch === currentSketch()
    && frame.hidden && tool === 'extrude' && !currentExtrusion() && support === sketch.support
    && snapshot === sketch.snapshot && constructionEdges === sketch.constructionEdges;
  let positioned = false;
  try {
    const projected = await askProjection(support, builtSteps);
    if (!selected()) return;
    placements.set(sketch.id, { support, projection: projected });
    positioned = true;
    const state = await askProjectedState(snapshot, links, projected.edges, constructionEdges);
    if (!selected()) return;
    states.set(sketch.id, state);
    updateSketchViewport();
    updateProfiles();
  } catch (error) {
    if (!selected()) return;
    const message = error instanceof Error ? error.message : String(error);
    if (!positioned) placements.delete(sketch.id);
    updateSketchViewport();
    const state = states.get(sketch.id);
    if (state) states.set(sketch.id, { ...state, projectionError: message });
    updateProfiles();
    show(message, true);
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
  let incomplete: string | undefined;
  let resolvingProjection = false;
  const priorStatus = status.textContent ?? '';
  const priorError = status.hasAttribute('data-error');
  for (const feature of project.features) {
    if (feature.kind === 'union') {
      steps.push({ ...feature });
      continue;
    }
    const sketch = project.sketches.find(entry => entry.id === feature.sketch)!;
    let state = states.get(sketch.id);
    if (!state) return;
    if (sketch.support || sketch.links.length) {
      if (!resolvingProjection) {
        resolvingProjection = true;
        exportStep.disabled = true;
        show('Updating projected edges…');
      }
      try {
        if (!sketch.support) throw new Error('Restore the linked sketch to a supported face.');
        const support = sketch.support;
        const projected = await askProjection(support, steps);
        if (sequence !== buildSequence) return;
        applied.set(sketch.id, { support, projection: projected });
        state = await askProjectedState(sketch.snapshot, sketch.links, projected.edges, sketch.constructionEdges);
        if (sequence !== buildSequence) return;
        if (JSON.stringify(states.get(sketch.id)) !== JSON.stringify(state)) {
          states.set(sketch.id, state);
          sketch.snapshot = state.snapshot;
          if (sketch.id === currentId) updateProfiles();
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
      kind: 'extrusion', id: feature.id, support: sketch.support, operation: feature.operation, depth: feature.depth,
      target: feature.target, reverse: feature.reverse, profile: region.profile, sides: region.sides,
    });
  }
  if (!steps.length) {
    clearModel();
    show(incomplete ?? 'Choose a closed profile first.', true);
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
    updateSketchViewport();
    return;
  }
  invalidate();
  lastRequest = next;
  show('Rebuilding part…');
  workerSend({ type: 'rebuild', revision, steps, drafts, incomplete });
}

function addSketch(support: FaceKey | null, example = false): void {
  const sketch = { id: newId(), name: `Sketch ${project.sketches.length + 1}`, support, snapshot: undefined, links: [] as PointLink[], constructionEdges: [] as string[] };
  project.sketches.push(sketch);
  if (example) project.features.push({
    kind: 'extrusion', id: newId(), sketch: sketch.id, operation: 'new', target: null,
    depth: 12, reverse: false, region: null,
  });
  dirty = !example;
  chooseSketch(sketch.id, 'select');
  loadedId = sketch.id;
  editorSend({ type: 'mircad:reset', session: ++editorSession, example });
  editorSend({ type: 'mircad:name', name: sketch.name });
  if (!example) mode('sketch');
}

function replacePart(example: boolean, ask = true): void {
  if (ask && dirty && !confirm('Discard unsaved changes?')) return;
  project = emptyProject();
  resetVisibility();
  states.clear();
  loadedId = undefined;
  currentId = undefined;
  currentUnion = undefined;
  opening = undefined;
  clearModel();
  if (example) addSketch(null, true);
  else addSketch(null);
}

function addOnPickedFace(): void {
  const key = pickedFace();
  if (key) addSketch(key);
  else show('Select a planar face with a stable reference, or click empty space to use XY.', true);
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
      if (!currentExtrusion()) chooseSketch(currentId, 'extrude');
      mode('model');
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
    case 'sketcher:projection-types':
    case 'sketcher:state': {
      if (data.session !== editorSession) break;
      const sketch = project.sketches.find(entry => entry.id === loadedId);
      if (!sketch) break;
      const replaced = data.type === 'sketcher:state' && data.replaced;
      const snapshotChanged = JSON.stringify(data.state.snapshot) !== JSON.stringify(sketch.snapshot);
      if (data.type === 'sketcher:projection-types') sketch.constructionEdges = data.constructionEdges;
      else if (!replaced && JSON.stringify(data.state) === JSON.stringify(states.get(sketch.id))) break;
      sketch.snapshot = data.state.snapshot;
      loadedSnapshot = sketch.snapshot;
      states.set(sketch.id, data.state);
      updateSketchViewport();
      dirty ||= !replaced && (snapshotChanged || data.type === 'sketcher:projection-types');
      if (replaced && !frame.hidden) void showProjection(sketch);
      if (sketch.id === currentId) {
        edit.disabled = false;
        updateProfiles();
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
      project = opening.project;
      resetVisibility();
      opening = undefined;
      loadedId = undefined;
      editorSession++;
      states.clear();
      for (const sketch of data.sketches) states.set(sketch.id, sketch.state);
      dirty = false;
      clearModel();
      chooseSketch(project.sketches.at(-1)?.id, 'select');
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
sketchMode.onclick = edit.onclick = editSketch;
extrudeTool.onclick = () => {
  if (!currentSketch()) return;
  chooseSketch(currentId, 'extrude');
};
selectTool.onclick = () => chooseSketch(currentId, 'select');
nameField.onchange = () => {
  const sketch = currentSketch();
  if (!sketch) return;
  const name = nameField.value.trim() || sketch.name;
  dirty ||= name !== sketch.name;
  sketch.name = name;
  nameField.value = name;
  if (loadedId === sketch.id) editorSend({ type: 'mircad:name', name });
  updateTree();
};
fit.onclick = () => view?.fit();
themeButton.onclick = () => editorSend({ type: 'mircad:theme', themeId: cycleTheme().id });
onThemeChange(updateTheme);
updateTheme();
window.addEventListener('keydown', event => {
  if (modelShell.hidden || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable]')) return;
  if (event.code === 'KeyZ') view?.fit();
  if (event.key === 'Escape') chooseSketch(currentId, 'select');
});
newSketch.onclick = () => pick?.face === undefined ? addSketch(null) : addOnPickedFace();
faceSketch.onclick = addOnPickedFace;
reattach.onclick = () => {
  const sketch = currentSketch(), key = pickedFace();
  if (!sketch || !key) return;
  sketch.support = key;
  dirty = true;
  chooseSketch(sketch.id, 'select');
  rebuild();
};
useXy.onclick = () => {
  const sketch = currentSketch();
  if (!sketch || useXy.disabled) return;
  sketch.support = null;
  sketch.constructionEdges = [];
  dirty = true;
  chooseSketch(sketch.id, 'select');
  rebuild();
};
newPart.onclick = () => replacePart(false);
sample.onclick = () => replacePart(true);

function applyExtrusion(): void {
  const sketch = currentSketch();
  if (!sketch || extrude.disabled) return;
  const region = currentState()?.regions[Number(profile.value)];
  if (!region) return;
  const feature = currentExtrusion();
  const params = {
    operation: operation.value as Operation,
    target: operation.value === 'new' ? null : Number(extrusionTarget.value),
    depth: depth.valueAsNumber, reverse: reverse.checked,
    region: { signature: region.signature, area: region.area },
  };
  if (feature) Object.assign(feature, params);
  else project.features.push({ kind: 'extrusion', id: newId(), sketch: sketch.id, ...params });
  dirty = true;
  extrude.textContent = 'Update';
  updateInspector();
  rebuild();
}

for (const control of [depth, profile, operation, reverse, extrusionTarget]) control.onchange = () => {
  updateExtrudeButton();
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
  if (currentUnion) Object.assign(currentUnion, { target, source });
  else {
    currentUnion = { kind: 'union', id: newId(), target, source };
    project.features.push(currentUnion);
  }
  dirty = true;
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
    if (dirty && !confirm('Discard unsaved changes?')) return;
    opening = { request: ++requestId, project: next };
    updateInspector();
    show('Opening part…');
    editorSend({ type: 'mircad:resolve', request: opening.request, sketches: next.sketches });
  } catch (error) {
    show(error instanceof Error ? error.message : String(error), true);
  }
};
save.onclick = () => {
  if (save.disabled) return;
  download(JSON.stringify(project), 'part.mircad', 'application/json');
  dirty = false;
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
