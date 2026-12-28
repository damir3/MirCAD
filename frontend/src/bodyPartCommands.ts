import { partBodyMaterials } from './bodySources';
import type { DocumentController } from './documentController';
import type { ModelBuildCoordinator } from './modelBuildCoordinator';
import type { ModelWorkerClient } from './modelWorkerClient';
import { emptyProject, type Feature } from './project';

export interface BodyPartWorkspace {
	documents: Pick<DocumentController, 'addParts' | 'project'>;
	modelBuild: Pick<ModelBuildCoordinator, 'bodies' | 'solidRevision' | 'revision' | 'rolledBackFeatureId' | 'rebuild'>;
	modelWorker: Pick<ModelWorkerClient, 'bodyRecords'>;
	bodyName(id: number): string;
	newId(): number;
	insertFeature(feature: Feature): void;
	/** Whether the document can change now. */
	available(): boolean;
	show(message: string, error?: boolean): void;
}

/**
 * Make new parts from bodies of the active part. Each new part starts from a fixed copy of one
 * body, like an imported solid: later changes to the source part do not reach it.
 */
export class BodyPartCommands {
	private busy = false;

	constructor(private readonly workspace: BodyPartWorkspace) {}

	canCopy(ids: readonly number[]): boolean {
		const { modelBuild } = this.workspace;
		return this.workspace.available() && !this.busy && ids.length > 0
			&& modelBuild.solidRevision !== undefined && modelBuild.solidRevision === modelBuild.revision
			&& modelBuild.rolledBackFeatureId === undefined
			&& ids.every(id => modelBuild.bodies.some(body => body.id === id && !body.flat));
	}

	/**
	 * Copy each body into a part of its own. `move` also removes the bodies from the active part.
	 * Returns the new parts.
	 */
	async copyToNewParts(ids: readonly number[], move: boolean): Promise<number[]> {
		if (!this.canCopy(ids)) return [];
		const { documents, modelBuild, modelWorker } = this.workspace;
		const revision = modelBuild.revision;
		const project = documents.project;
		this.busy = true;
		let records: Uint8Array[];
		try {
			records = await modelWorker.bodyRecords(revision, [...ids]);
		} catch (error) {
			this.workspace.show(`Could not copy the body. ${error instanceof Error ? error.message : String(error)}`, true);
			return [];
		} finally {
			this.busy = false;
		}
		if (modelBuild.solidRevision !== revision || documents.project !== project || !this.workspace.available()) {
			this.workspace.show('The part changed before the bodies were copied. Try again.', true);
			return [];
		}
		const materials = partBodyMaterials(project);
		const entries = ids.map((id, index) => {
			const name = this.workspace.bodyName(id);
			const part = emptyProject();
			part.features = [{ kind: 'step_import', id: 1, records: [records[index]] }];
			part.bodyNames = { 1: name };
			const material = materials?.[id]?.id;
			if (material !== undefined) part.bodyMaterials = { 1: material };
			return { name, project: part };
		});
		const added = documents.addParts(entries, move ? () => this.workspace.insertFeature({
			kind: 'remove', id: this.workspace.newId(), selection: ids.map(body => ({ kind: 'body', body })),
		}) : undefined);
		if (!added.length) return [];
		if (move) void modelBuild.rebuild();
		const count = added.length === 1 ? 'a new part' : `${added.length} new parts`;
		this.workspace.show(`${move ? 'Moved' : 'Copied'} ${ids.length === 1 ? 'the body' : `${ids.length} bodies`} to ${count}.`);
		return added;
	}
}
