import { ICONS } from '../../vendor/svg-sketcher/src/ui/icons';

const icon = (contents: string) =>
  `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${contents}</svg>`;

export const mircadIcons = {
  new: icon('<path d="M11 4H4v16h16v-7M15 6h6m-3-3v6"/><path d="M8 15l3-3 3 3" stroke="var(--icon-accent)"/>'),
  extrude: icon('<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12 4 7.5m8 4.5v9"/><path d="M12 8V4m-2 2 2-2 2 2" stroke="var(--icon-accent)"/>'),
  save: icon('<path d="M4 4h13l3 3v13H4zM8 4v5h8V4M8 20v-7h8v7"/>'),
  open: ICONS.open,
  export: ICONS.export,
  fit: ICONS.fitView,
  github: ICONS.github,
  sketch: ICONS.rectangle,
  select: ICONS.select,
  themeDark: ICONS.theme_dark,
  themeLight: ICONS.theme_light,
};
