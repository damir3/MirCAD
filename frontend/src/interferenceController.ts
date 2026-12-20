import type { PlacedBody } from './assemblyInterference';
import { button } from './dom';
import { InterferenceTool, type InterferenceBodies } from './interferenceTool';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyName' | 'currentUnion' | 'documents' | 'finishInlineRename' | 'fit' | 'modelBuild' | 'modelWorker' | 'sceneSelection' | 'selectedBodyIds'
	| 'selectedEdges' | 'sketchSession' | 'tool' | 'updateInspector' | 'view' | 'visibility'
>;

/** Interference in the Model workspace: which bodies of the part share material. */
export class InterferenceController {
	readonly toolButton = button('interference-tool');
	private readonly tool: InterferenceTool;

	constructor(private readonly workspace: Workspace) {
		this.toolButton.onclick = () => this.workspace.tool === 'interference' ? this.close() : this.open();
		this.tool = new InterferenceTool('interference', {
			subject: 'model',
			collect: selected => this.collect(selected),
			currentKey: () => String(this.workspace.modelBuild.solidRevision),
			check: (records, pairs, options) => this.workspace.modelWorker.interference(records, pairs, options),
			label: end => this.workspace.bodyName(end.body),
			showOverlaps: overlaps => this.workspace.view?.setOverlaps(overlaps),
			select: ({ a, b }) => {
				const { bodies } = this.workspace.modelBuild;
				this.workspace.sceneSelection = [a, b].flatMap(({ body }) => bodies.some(entry => entry.id === body) ? [{ body }] : []);
				this.workspace.updateInspector(false);
			},
			fit: () => this.workspace.fit(),
			close: () => this.close(),
		});
	}

	get panel(): HTMLElement {
		return this.tool.panel;
	}

	/** Whether the part has bodies to check against each other. */
	get available(): boolean {
		const { bodies, solidRevision, revision } = this.workspace.modelBuild;
		return bodies.length > 1 && solidRevision === revision;
	}

	private open(): void {
		if (!this.available || this.workspace.documents.isOpening || this.workspace.sketchSession.phase !== 'model' || !this.workspace.view) return;
		this.workspace.finishInlineRename(true, false);
		const selected = this.workspace.selectedBodyIds();
		this.workspace.sceneSelection = selected.map(body => ({ body }));
		this.workspace.selectedEdges = [];
		this.workspace.currentUnion = undefined;
		this.workspace.tool = 'interference';
		this.tool.open(selected.length > 1);
		this.workspace.updateInspector(false);
	}

	private close(): void {
		if (this.workspace.tool !== 'interference') return;
		this.workspace.tool = 'select';
		this.workspace.updateInspector(false);
		this.toolButton.focus();
	}

	/** Select a body, or deselect it. */
	pickBody(body: number): void {
		const { sceneSelection } = this.workspace;
		this.workspace.sceneSelection = sceneSelection.some(pick => pick.body === body)
			? sceneSelection.filter(pick => pick.body !== body) : [...sceneSelection, { body }];
		this.workspace.updateInspector(false);
	}

	private async collect(selected: boolean): Promise<InterferenceBodies | string> {
		const { modelBuild, modelWorker, view, visibility } = this.workspace;
		if (modelBuild.solidRevision === undefined || modelBuild.solidRevision !== modelBuild.revision) return 'Wait for the model to build.';
		const chosen = new Set(this.workspace.selectedBodyIds());
		const ids = modelBuild.bodies.map(body => body.id)
			.filter(id => visibility.bodies.group && !visibility.bodies.hidden.has(id) && (!selected || chosen.has(id)));
		if (ids.length < 2) return selected ? 'Select two or more bodies to check.' : 'Show two or more bodies to check.';
		const positions = ids.map(id => view?.bodyPositions(id));
		const key = String(modelBuild.solidRevision);
		const records = await modelWorker.bodyRecords(modelBuild.solidRevision, ids);
		// Each body stands for a component of its own, so all are checked against each other.
		const bodies = ids.flatMap((id, index): PlacedBody[] => {
			const points = positions[index];
			return points ? [{ occurrence: id, body: id, record: records[index], positions: points, pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } }] : [];
		});
		return { bodies, key, skipped: ids.length - bodies.length };
	}

	refresh(): void {
		if (this.workspace.tool !== 'interference') {
			this.tool.close();
			return;
		}
		this.tool.refresh();
		this.tool.showOverlaps();
	}
}
