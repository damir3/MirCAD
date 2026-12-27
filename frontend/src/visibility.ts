export type VisibilityGroup = 'bodies' | 'sketches' | 'construction' | 'sections' | 'references';

export type SceneVisibility = Record<VisibilityGroup, { group: boolean; hidden: Set<number> }>;
