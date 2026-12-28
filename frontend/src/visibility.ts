export type VisibilityGroup = 'bodies' | 'sketches' | 'construction' | 'sections' | 'references';

export type SceneVisibility = Record<VisibilityGroup, { group: boolean; hidden: Set<number> }>;

const hiding = ['extrusion', 'surface_extrusion', 'contour_flange', 'bend'] as const;

/** Whether the sketches of an operation hide once it is built: what it makes lies on them. */
export function hidesItsSketches<Item extends { kind: string }>(item: Item): item is Extract<Item, { kind: typeof hiding[number] }> {
	return (hiding as readonly string[]).includes(item.kind);
}
