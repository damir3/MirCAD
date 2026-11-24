import './style.css';
import { cycleTheme, getNextTheme, getTheme, initTheme, onThemeChange, setTheme } from '../../vendor/svg-sketcher/src/theme/themeController';
import { findTheme } from '../../vendor/svg-sketcher/src/theme/themes';
import { mircadIcons } from './icons';
import type { EditorEvent, EditorRequest, PointLink, ProjectedEdge, SketchState } from './sketchProtocol';
import type { FaceKey, ModelRequest, ModelResult, ModelStep, Operation } from './modelProtocol';
import { emptyProject, readProject, resolvedRegion } from './project';
import type { Project, SketchFeature } from './project';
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
const projectionRequests = new Map<number, { resolve: (edges: ProjectedEdge[]) => void; reject: (error: Error) => void }>();
const projectedStateRequests = new Map<number, { resolve: (state: SketchState) => void; reject: (error: Error) => void }>();
let refit = true;
let dirty = false;
let tool: 'select' | 'extrude' = 'select';
let faceIndex: number | undefined;
let faces: Extract<ModelResult, {type: 'mesh'}>['faces'] = [];

const currentSketch = () => project.sketches.find(sketch => sketch.id === currentId);
const currentExtrusion = () => project.extrusions.find(feature => feature.sketch === currentId);
const currentState = () => currentId === undefined ? undefined : states.get(currentId);
const pickedFace = () => faceIndex === undefined ? undefined : faces[faceIndex]?.key;
const newId = () => Math.max(0, ...project.sketches.map(sketch => sketch.id), ...project.extrusions.map(feature => feature.id)) + 1;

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
  const i = project.extrusions.findIndex(feature => feature.id === key.feature);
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

function askProjection(support: FaceKey, steps: ModelStep[]): Promise<ProjectedEdge[]> {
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
  const featureIndex = project.extrusions.findIndex(feature => feature.sketch === sketch.id);
  const steps = featureIndex >= 0 ? builtSteps.slice(0, featureIndex) : builtSteps;
  if (!sketch.support) {
    editorSend({ type: 'mircad:projection', session, supported: false, constructionEdges: [], edges: [] });
    return;
  }
  let edges: ProjectedEdge[] = [];
  let failure: string | undefined;
  try {
    edges = await askProjection(sketch.support, steps);
    if (!selected()) return;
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

function updateTree(): void {
  const rows: HTMLButtonElement[] = [];
  const used = new Set<number>();
  function addSketch(sketch: SketchFeature): void {
    const row = treeItem(sketch.name, 'sketch', sketch.support ? 'Face' : 'XY',
      sketch.id === currentId && tool === 'select' && faceIndex === undefined);
    row.dataset.sketch = String(sketch.id);
    row.onclick = () => chooseSketch(sketch.id, 'select');
    row.ondblclick = editSketch;
    rows.push(row);
  }
  project.extrusions.forEach((feature, index) => {
    const sketch = project.sketches.find(entry => entry.id === feature.sketch)!;
    addSketch(sketch);
    used.add(sketch.id);
    const label = feature.operation === 'join' ? 'Join' : feature.operation === 'cut' ? 'Cut' : 'Extrude';
    const row = treeItem(`${label} ${index + 1}`, 'extrude', `${number.format(feature.depth)} mm`,
      sketch.id === currentId && tool === 'extrude');
    row.dataset.feature = String(feature.id);
    row.onclick = () => chooseSketch(sketch.id, 'extrude');
    rows.push(row);
  });
  project.sketches.filter(sketch => !used.has(sketch.id)).forEach(addSketch);
  tree.replaceChildren(...rows);
}

function updateInspector(): void {
  const sketch = currentSketch();
  for (const control of [newSketch, newPart, sample, open]) control.disabled = !editorReady || Boolean(opening);
  const extruding = tool === 'extrude';
  sketchSettings.hidden = extruding || faceIndex !== undefined || !sketch;
  extrusionSettings.hidden = !extruding || !sketch;
  solidSettings.hidden = faceIndex === undefined;
  sketchMode.disabled = !sketch || sketch.snapshot === undefined || Boolean(opening);
  useXy.disabled = Boolean(sketch?.links.length || currentState()?.hasProjectionConstraints);
  useXy.title = useXy.disabled ? 'Remove constraints to the supporting face before moving this sketch to XY.' : '';
  save.disabled = Boolean(opening) || !project.sketches.length || project.sketches.some(sketch => sketch.snapshot === undefined);
  const key = pickedFace();
  faceSketch.disabled = !key || Boolean(opening);
  reattach.disabled = Boolean(opening);
  const index = project.extrusions.findIndex(feature => feature.sketch === currentId);
  const owner = key ? project.extrusions.findIndex(feature => feature.id === key.feature) : -1;
  reattach.hidden = !key || !sketch?.support || owner < 0 || (index >= 0 && owner >= index);
  element('selected-face').textContent = key ? faceName(key) : 'Unavailable for sketching';
  for (const [control, pressed] of [[selectTool, !extruding], [extrudeTool, extruding]] as const) {
    control.classList.toggle('active', pressed);
    control.setAttribute('aria-pressed', String(pressed));
  }
  updateTree();
}

function selectFace(index: number | undefined): void {
  if (tool !== 'select' && index !== undefined) return;
  faceIndex = index;
  view?.setSelected(index !== undefined);
  updateInspector();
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
  extrude.disabled = profile.value === '' || !depth.validity.valid;
}

function chooseSketch(id: number | undefined, mode: typeof tool): void {
  currentId = id;
  tool = mode;
  faceIndex = undefined;
  view?.setSelected(false);
  const sketch = currentSketch();
  const feature = currentExtrusion();
  nameField.value = sketch?.name ?? '';
  nameField.disabled = !sketch;
  edit.disabled = !sketch || sketch.snapshot === undefined;
  useXy.hidden = !sketch?.support;
  element('sketch-plane').textContent = sketch?.support ? faceName(sketch.support) : 'XY';
  depth.value = String(feature?.depth ?? 12);
  reverse.checked = feature?.reverse ?? false;
  const base = !project.extrusions.length || project.extrusions[0].sketch === id;
  for (const option of Array.from(operation.options)) option.disabled = base ? option.value !== 'new' : option.value === 'new';
  operation.value = feature?.operation ?? (base ? 'new' : 'join');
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
  try {
    const edges = await askProjection(support, builtSteps);
    if (!selected()) return;
    const state = await askProjectedState(snapshot, links, edges, constructionEdges);
    if (!selected()) return;
    states.set(sketch.id, state);
    updateProfiles();
  } catch (error) {
    if (selected()) show(error instanceof Error ? error.message : String(error), true);
  }
}

function invalidate(): void {
  revision++;
  solidRevision = undefined;
  exportStep.disabled = true;
  volume.hidden = true;
  delete volume.dataset.value;
  faces = [];
  selectFace(undefined);
}

function clearModel(): void {
  buildSequence++;
  builtSteps = [];
  invalidate();
  view?.clear();
  workerSend({ type: 'clear' });
  lastRequest = '';
  refit = true;
}

async function rebuild(): Promise<void> {
  const sequence = ++buildSequence;
  if (!project.extrusions.length) {
    clearModel();
    return;
  }
  const steps: ModelStep[] = [];
  let incomplete: string | undefined;
  let resolvingProjection = false;
  const priorStatus = status.textContent ?? '';
  const priorError = status.hasAttribute('data-error');
  for (const feature of project.extrusions) {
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
        const edges = await askProjection(sketch.support, steps);
        if (sequence !== buildSequence) return;
        state = await askProjectedState(sketch.snapshot, sketch.links, edges, sketch.constructionEdges);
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
      id: feature.id, support: sketch.support, operation: feature.operation, depth: feature.depth,
      reverse: feature.reverse, profile: region.profile, sides: region.sides,
    });
  }
  if (!steps.length) {
    clearModel();
    show(incomplete ?? 'Choose a closed profile first.', true);
    return;
  }
  builtSteps = steps;
  void updateDraftProjection();
  const next = JSON.stringify([steps, incomplete]);
  if (next === lastRequest) {
    if (resolvingProjection) {
      exportStep.disabled = solidRevision === undefined;
      show(priorStatus, priorError);
    }
    return;
  }
  invalidate();
  lastRequest = next;
  show('Rebuilding part…');
  workerSend({ type: 'rebuild', revision, steps, incomplete });
}

function addSketch(support: FaceKey | null, example = false): void {
  const sketch = { id: newId(), name: `Sketch ${project.sketches.length + 1}`, support, snapshot: undefined, links: [] as PointLink[], constructionEdges: [] as string[] };
  project.sketches.push(sketch);
  if (example) project.extrusions.push({
    id: newId(), sketch: sketch.id, operation: 'new', depth: 12, reverse: false, region: null,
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
  states.clear();
  loadedId = undefined;
  currentId = undefined;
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
      dirty ||= !replaced && (snapshotChanged || data.type === 'sketcher:projection-types');
      if (replaced && !frame.hidden) void showProjection(sketch);
      if (sketch.id === currentId) {
        edit.disabled = false;
        updateProfiles();
        updateInspector();
      }
      if (project.extrusions.some(feature => feature.sketch === sketch.id)) rebuild();
      else if (data.state.projectionError) show(data.state.projectionError, true);
      else show(data.state.regions.length ? 'Choose a profile and extrude it.'
        : data.state.skippedRegions ? 'No supported closed profile. Try lines, circles or arcs.'
          : 'Draw a closed profile in the sketch.');
      break;
    }
    case 'sketcher:resolved': {
      if (opening?.request !== data.request) break;
      project = opening.project;
      opening = undefined;
      loadedId = undefined;
      editorSession++;
      states.clear();
      for (const sketch of data.sketches) states.set(sketch.id, sketch.state);
      dirty = false;
      clearModel();
      chooseSketch(project.sketches.at(-1)?.id, 'select');
      mode('model');
      if (project.extrusions.length) rebuild();
      else show('Part opened.');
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
    if (data.type === 'projection') pending?.resolve(data.edges);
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
    faces = data.faces;
    exportStep.disabled = Boolean(data.failure);
    const formatted = `${number.format(data.volume)} mm³`;
    volume.value = `${data.failure ? 'Partial volume' : 'Volume'} ${formatted}`;
    volume.dataset.value = String(data.volume);
    volume.hidden = false;
    element('solid-volume').textContent = formatted;
    view?.update(data.mesh, refit);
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
newSketch.onclick = () => faceIndex === undefined ? addSketch(null) : addOnPickedFace();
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
  if (opening || !sketch || profile.value === '' || !depth.validity.valid) return;
  const region = currentState()?.regions[Number(profile.value)];
  if (!region) return;
  const feature = currentExtrusion();
  const params = {
    operation: operation.value as Operation, depth: depth.valueAsNumber, reverse: reverse.checked,
    region: { signature: region.signature, area: region.area },
  };
  if (feature) Object.assign(feature, params);
  else project.extrusions.push({ id: newId(), sketch: sketch.id, ...params });
  dirty = true;
  extrude.textContent = 'Update';
  updateInspector();
  rebuild();
}

for (const control of [depth, profile, operation, reverse]) control.onchange = () => {
  extrude.disabled = profile.value === '' || !depth.validity.valid;
  if (currentExtrusion()) applyExtrusion();
};
extrusionSettings.onsubmit = event => { event.preventDefault(); applyExtrusion(); };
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
