import './style.css';
import type { EditorEvent, EditorRequest, Region, SketchState } from './sketchProtocol';
import type { ModelRequest, ModelResult } from './modelProtocol';
import { createViewport } from './viewport';

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const frame = element<HTMLIFrameElement>('sketch-frame');
const mainView = element('main-view');
const sketchMode = element<HTMLButtonElement>('sketch-mode');
const modelMode = element<HTMLButtonElement>('model-mode');
const depth = element<HTMLInputElement>('depth');
const profile = element<HTMLSelectElement>('profile');
const extrude = element<HTMLButtonElement>('extrude');
const newSketch = element<HTMLButtonElement>('new');
const sample = element<HTMLButtonElement>('sample');
const save = element<HTMLButtonElement>('save');
const exportStep = element<HTMLButtonElement>('export');
const fileInput = element<HTMLInputElement>('file');
const status = element('status');
const volume = element<HTMLOutputElement>('volume');
const fit = element<HTMLButtonElement>('fit');
const notice = element('view-notice');

let view: ReturnType<typeof createViewport> | undefined;
try {
  view = createViewport(element('viewport'));
} catch {
  notice.textContent = 'WebGL 2 is unavailable.';
  notice.hidden = false;
  fit.disabled = true;
}

interface Project {
  format: 'mircad';
  version: 1;
  sketch: unknown;
  extrusion: { depth: number; region: { signature: string; area: number } | null } | null;
}

const worker = new Worker(new URL('./modelWorker.ts', import.meta.url), { type: 'module' });
const workerSend = (message: ModelRequest) => worker.postMessage(message);
const editorSend = (message: EditorRequest) => frame.contentWindow?.postMessage(message, location.origin);
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });
let editorReady = false;
let state: SketchState | undefined;
let snapshotKey = '';
let active = false;
let revision = 0;
let solidRevision: number | undefined;
let lastRequest = '';
let refit = true;
let dirty = false;
let opening: Project | undefined;

function show(message: string, error = false): void {
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}

function mode(value: 'model' | 'sketch'): void {
  const editing = value === 'sketch';
  frame.hidden = !editing;
  mainView.hidden = editing;
  document.querySelector<HTMLElement>('.workspace')!.dataset.mode = value;
  modelMode.setAttribute('aria-pressed', String(!editing));
  sketchMode.setAttribute('aria-pressed', String(editing));
  if (editing && editorReady) requestAnimationFrame(() => editorSend({ type: 'mircad:fit' }));
}

function selected(): Region | undefined {
  return profile.value === '' ? undefined : state?.regions[Number(profile.value)];
}

function selectFrom(previous: Region | undefined, saved: Project['extrusion']): number {
  if (!state?.regions.length) return -1;
  if (!previous && !saved?.region) return active ? -1 : 0;
  const reference = saved?.region ?? previous;
  if (!reference) return -1;
  const matching = state.regions
    .map((region, id) => ({ region, id }))
    .filter(({ region }) => region.signature === reference.signature);
  if (matching.length === 1) return matching[0].id;
  const exact = previous
    ? matching.filter(({ region }) => JSON.stringify(region.profile) === JSON.stringify(previous.profile))
    : matching.filter(({ region }) => Math.abs(region.area - reference.area) < 1e-6);
  return exact.length === 1 ? exact[0].id : -1;
}

function showProfiles(choice: number): void {
  const regions = state?.regions ?? [];
  const empty = new Option(regions.length ? 'Choose a profile' : 'No closed profile', '');
  profile.replaceChildren(empty, ...regions.map((region, i) => {
    const suffix = region.profile.holes.length === 1 ? ' · 1 hole'
      : region.profile.holes.length > 1 ? ` · ${region.profile.holes.length} holes` : '';
    return new Option(`${number.format(region.area)} mm²${suffix}`, String(i));
  }));
  profile.value = choice < 0 ? '' : String(choice);
  profile.disabled = regions.length === 0;
  extrude.disabled = !selected();
}

function invalidate(clear: boolean): void {
  revision++;
  solidRevision = undefined;
  exportStep.disabled = true;
  volume.hidden = true;
  delete volume.dataset.value;
  if (clear) {
    view?.clear();
    workerSend({ type: 'clear' });
    lastRequest = '';
    refit = true;
  }
}

function rebuild(): void {
  const region = selected();
  if (!region || !depth.validity.valid || depth.valueAsNumber <= 0) {
    invalidate(true);
    if (!region) {
      show(state?.regions.length ? 'Choose a closed profile to rebuild.'
        : state?.skippedRegions ? 'No supported closed profile. Try lines, circles or arcs.'
          : 'Draw a closed profile in the sketch.');
    } else {
      show('Enter a positive extrusion depth.', true);
    }
    return;
  }
  const next = JSON.stringify([region.profile, depth.valueAsNumber]);
  if (next === lastRequest) return;
  lastRequest = next;
  invalidate(false);
  show('Rebuilding extrusion…');
  workerSend({ type: 'extrude', revision, profile: region.profile, depth: depth.valueAsNumber });
}

function replaceSketch(example: boolean, ask = true): void {
  if (ask && dirty && !confirm('Discard unsaved changes?')) return;
  active = example;
  refit = true;
  depth.value = '12';
  state = undefined;
  dirty = false;
  showProfiles(-1);
  show(example ? 'Loading example…' : 'Starting a sketch…');
  invalidate(true);
  editorSend({ type: 'mircad:reset', example });
  mode(example ? 'model' : 'sketch');
}

window.addEventListener('message', ({ origin, source, data }: MessageEvent<EditorEvent>) => {
  if (origin !== location.origin || source !== frame.contentWindow) return;
  if (data?.type === 'sketcher:ready') {
    editorReady = true;
    newSketch.disabled = false;
    sample.disabled = false;
    replaceSketch(true, false);
  } else if (data?.type === 'sketcher:error') {
    opening = undefined;
    show(data.message, true);
  } else if (data?.type === 'sketcher:state') {
    const previous = selected();
    const fingerprint = JSON.stringify(data.state.snapshot);
    if (!data.replaced && fingerprint === snapshotKey) return;
    state = data.state;
    snapshotKey = fingerprint;
    const saved = opening?.extrusion ?? null;
    if (data.replaced && opening) {
      active = saved !== null;
      depth.value = saved ? String(saved.depth) : '12';
      refit = true;
      invalidate(true);
      mode(active ? 'model' : 'sketch');
      opening = undefined;
    }
    let choice = selectFrom(previous, saved);
    if (data.replaced && !previous && !saved?.region && state.regions.length) choice = 0;
    showProfiles(choice);
    save.disabled = false;
    dirty = !data.replaced;
    if (active) rebuild();
    else show(state.regions.length ? 'Choose a profile and extrude it.'
      : state.skippedRegions ? 'No supported closed profile. Try lines, circles or arcs.'
        : 'Draw a closed profile in the sketch.');
  }
});

worker.onmessage = ({ data }: MessageEvent<ModelResult>) => {
  if (data.revision !== revision) return;
  if (data.type === 'error') {
    if (data.operation === 'extrude') {
      lastRequest = '';
      view?.clear();
      refit = true;
    } else {
      exportStep.disabled = false;
    }
    show(data.message, true);
  } else if (data.type === 'mesh') {
    solidRevision = data.revision;
    exportStep.disabled = false;
    volume.value = `Volume ${number.format(data.volume)} mm³`;
    volume.dataset.value = String(data.volume);
    volume.hidden = false;
    view?.update(data.mesh, refit);
    refit = false;
    show('Extrusion built.');
  } else {
    exportStep.disabled = false;
    download(data.contents, 'part.step', 'model/step');
  }
};

worker.onerror = () => {
  invalidate(false);
  lastRequest = '';
  view?.clear();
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

function readProject(text: string): Project {
  const project = JSON.parse(text) as Partial<Project> | null;
  if (project?.format !== 'mircad' || project.version !== 1 || !project.sketch
    || typeof project.sketch !== 'object' || !('points' in project.sketch)
    || !Array.isArray(project.sketch.points) || project.extrusion === undefined) {
    throw new Error('This is not a supported MirCAD file.');
  }
  if (project.extrusion && (!Number.isFinite(project.extrusion.depth)
    || project.extrusion.depth <= 0 || (project.extrusion.region !== null
      && (typeof project.extrusion.region?.signature !== 'string'
        || !Number.isFinite(project.extrusion.region.area))))) {
    throw new Error('The MirCAD file has an invalid extrusion.');
  }
  return project as Project;
}

modelMode.onclick = () => mode('model');
sketchMode.onclick = () => mode('sketch');
element('edit').onclick = () => mode('sketch');
fit.onclick = () => view?.fit();
newSketch.onclick = () => replaceSketch(false);
sample.onclick = () => replaceSketch(true);
profile.onchange = () => {
  extrude.disabled = !selected();
  if (active) {
    dirty = true;
    rebuild();
  }
};
depth.onchange = () => {
  if (active) {
    dirty = true;
    rebuild();
  }
};
element<HTMLFormElement>('extrusion').onsubmit = event => {
  event.preventDefault();
  if (!selected()) return;
  active = true;
  dirty = true;
  mode('model');
  rebuild();
};
element('open').onclick = () => fileInput.click();
fileInput.onchange = async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (!editorReady || !file) return;
  try {
    const project = readProject(await file.text());
    if (dirty && !confirm('Discard unsaved changes?')) return;
    opening = project;
    show('Opening part…');
    editorSend({ type: 'mircad:restore', snapshot: project.sketch });
  } catch (error) {
    show(error instanceof Error ? error.message : String(error), true);
  }
};
save.onclick = () => {
  if (!state || (active && !depth.validity.valid)) return;
  const region = selected();
  const project: Project = {
    format: 'mircad', version: 1, sketch: state.snapshot,
    extrusion: active ? { depth: depth.valueAsNumber,
      region: region ? { signature: region.signature, area: region.area } : null } : null,
  };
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
