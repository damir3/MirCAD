import { withoutItems, type ItemGroup } from './itemGroups';
import { pruneNests, type DeletionPlan, type Project } from './project';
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
	pruneNests(project);
	removeTimelineOrderIds(project, timelineIds(deletion));
	if (project.sections) project.sections = project.sections.filter(entry => !deletion.sections.has(entry.id));
	if (project.references) {
		project.references = project.references.filter(entry => !deletion.references.has(entry.id));
		if (!project.references.length) delete project.references;
	}
	for (const kept of ['bodyNames', 'bodyMaterials'] as const) {
		const entries = project[kept];
		if (!entries) continue;
		for (const id of deletion.bodies) delete entries[id];
		if (!Object.keys(entries).length) delete project[kept];
	}
	if (project.groups) {
		const removed = [
			['body', deletion.bodies], ['sketch', deletion.sketches], ['construction', deletion.construction],
			['section', deletion.sections], ['reference', deletion.references],
		] as const;
		const groups = removed.reduce<ItemGroup[]>((kept, [kind, ids]) => withoutItems(kept, kind, ids), project.groups);
		if (groups.length) project.groups = groups;
		else delete project.groups;
	}
}
