import { ICONS } from '../../vendor/svg-sketcher/src/ui/icons';

const icon = (contents: string) =>
  `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${contents}</svg>`;

export const mircadIcons = {
  new: icon('<path d="M11 4H4v16h16v-7M15 6h6m-3-3v6"/><path d="M8 15l3-3 3 3" stroke="var(--icon-accent)"/>'),
  extrude: icon('<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12 4 7.5m8 4.5v9"/><path d="M12 8V4m-2 2 2-2 2 2" stroke="var(--icon-accent)"/>'),
  save: icon('<path d="M4 4h13l3 3v13H4zM8 4v5h8V4M8 20v-7h8v7"/>'),
  open: ICONS.open,
  undo: ICONS.undo,
  redo: ICONS.redo,
  pause: icon('<path d="M9 5v14M15 5v14" stroke-width="2.5"/>'),
  resume: icon('<path d="m9 5 11 7-11 7z"/>'),
  rename: icon('<path d="m4 20 1-5 12-12 4 4L9 19l-5 1Zm11-15 4 4"/>'),
  export: ICONS.export,
  fit: ICONS.fitView,
  github: ICONS.github,
  sketch: ICONS.rectangle,
  select: ICONS.select,
  eye: icon('<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/>'),
  eyeOff: icon('<path d="m3 3 18 18M10 6.2a11 11 0 0 1 2-.2c6.5 0 10 6 10 6a15 15 0 0 1-3 3.3M6.3 7.8A15 15 0 0 0 2 12s3.5 6 10 6c1.8 0 3.4-.5 4.7-1.1"/>'),
  themeDark: ICONS.theme_dark,
  themeLight: ICONS.theme_light,
};
