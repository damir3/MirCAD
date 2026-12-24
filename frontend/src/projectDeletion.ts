import { withoutItems } from './itemGroups';
import type { DeletionPlan, Project } from './project';
import { removeTimelineOrderIds, type TimelineEntry } from './timelineModel';

const timelineIds = ({ features, sketches, construction }: DeletionPlan) => new Set<number>([...features, ...sketches, ...construction]);

/** Where the timeline marker goes when the item it stands after is deleted: after the last item before it that stays. */
export function markerAfterDeletion(entries: readonly TimelineEntry[], marker: number | null | undefined, deletion: DeletionPlan): number | null | undefined {
	const removed = timelineIds(deletion);
	if (typeof marker !== 'number' || !removed.has(marker)) return marker;
	const before = entries.slice(0, entries.findIndex(entry => entry.id === marker));
	return before.filter(entry => !removed.has(entry.id)).at(-1)?.id ?? null;
}

/** Takes what the plan names out of the project, with what the project keeps about it. */
export function removeFromProject(project: Project, deletion: DeletionPlan): void {
	project.sketches = project.sketches.filter(sketch => !deletion.sketches.has(sketch.id));
	project.features = project.features.filter(feature => !deletion.features.has(feature.id));
	project.construction = project.construction.filter(entry => !deletion.construction.has(entry.id));
	removeTimelineOrderIds(project, timelineIds(deletion));
	if (project.sections) project.sections = project.sections.filter(entry => !deletion.sections.has(entry.id));
	for (const kept of ['bodyNames', 'bodyMaterials'] as const) {
		const entries = project[kept];
		if (!entries) continue;
		for (const id of deletion.bodies) delete entries[id];
		if (!Object.keys(entries).length) delete project[kept];
	}
	if (project.groups) {
		const groups = withoutItems(withoutItems(withoutItems(withoutItems(project.groups,
			'body', deletion.bodies), 'sketch', deletion.sketches), 'construction', deletion.construction), 'section', deletion.sections);
		if (groups.length) project.groups = groups;
		else delete project.groups;
	}
}
