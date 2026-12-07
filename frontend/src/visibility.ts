export type VisibilityGroup = 'bodies' | 'sketches' | 'construction' | 'sections';

export type SceneVisibility = Record<VisibilityGroup, { group: boolean; hidden: Set<number> }>;
