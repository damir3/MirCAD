import type { DocumentController } from './documentController';
import type { PartRecord } from './mircadDocument';
import type { PartBuildService, TimelineMarker } from './partBuildService';
import type { Project } from './project';

/** A part as it is built apart from the active part's model, with the document's parameters. */
export interface PartInput {
	project: Project;
	marker: TimelineMarker;
	/** Changes with what the build depends on. */
	key: string;
}

/** What to build each part of the document from, for the workspaces that show parts as they stand. */
export class PartInputs {
	private readonly keys = new WeakMap<PartRecord, { parameters: string; key: string }>();

	constructor(private readonly workspace: {
		documents: Pick<DocumentController, 'project' | 'parts' | 'activePartId'>;
		builds: Pick<PartBuildService, 'key'>;
		activeMarker(): TimelineMarker;
	}) {}

	get(id: number): PartInput | undefined {
		const { documents, builds } = this.workspace;
		if (id === documents.activePartId) {
			const marker = this.workspace.activeMarker();
			return { project: documents.project, marker, key: builds.key(documents.project, marker) };
		}
		const record = documents.parts.find(part => part.id === id);
		if (!record) return;
		const project = { ...record.project, parameters: documents.project.parameters };
		const marker = record.scene?.timelineMarkerAfterId;
		const parameters = JSON.stringify(documents.project.parameters);
		let cached = this.keys.get(record);
		if (cached?.parameters !== parameters) {
			cached = { parameters, key: builds.key(project, marker) };
			this.keys.set(record, cached);
		}
		return { project, marker, key: cached.key };
	}
}
