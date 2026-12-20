import { bodyBom, bodyBomCsv, type BodyBomRow } from './assemblyBom';
import { bomMass, bomVolume, type BomDialog } from './bomDialog';
import { button } from './dom';
import { resolveBodyMaterials } from './materials';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings, 'bodyName' | 'documents' | 'finishInlineRename' | 'modelBuild' | 'modelWorker' | 'show' | 'sketchSession'>;

/** Bill of Materials in the Model workspace: the part's bodies, with their volumes and masses. */
export class BomController {
	readonly toolButton = button('bom-tool');
	private open = false;
	/** Each body's volume in mm³ at a revision of the model; null where it could not be measured. */
	private measured: { revision: number; volumes?: ReadonlyMap<number, number | null> } | undefined;

	constructor(
		private readonly workspace: Workspace,
		private readonly dialog: BomDialog,
		private readonly download: (contents: string, name: string, type: string) => void,
		private readonly documentName: () => string,
	) {
		this.toolButton.onclick = () => this.show();
	}

	private show(): void {
		const { documents, finishInlineRename, sketchSession } = this.workspace;
		if (this.dialog.isOpen || documents.isOpening || sketchSession.phase !== 'model') return;
		finishInlineRename(true, false);
		this.open = true;
		this.dialog.open({
			download: () => this.downloadCsv(),
			closed: () => {
				this.open = false;
				this.refresh();
			},
		});
		this.refresh();
	}

	/** Show the bodies as they are now, and measure those of a new model. */
	refresh(): void {
		const { documents, modelBuild, sketchSession } = this.workspace;
		const { solidRevision } = modelBuild;
		const ready = solidRevision !== undefined && solidRevision === modelBuild.revision && modelBuild.bodies.length > 0;
		this.toolButton.disabled = !ready || documents.isOpening || !sketchSession.isReady || sketchSession.phase !== 'model';
		this.toolButton.setAttribute('aria-pressed', String(this.open));
		if (!this.open) return;
		if (ready && this.measured?.revision !== solidRevision) void this.measure(solidRevision);
		const rows = ready ? this.rows() : [];
		const measuring = ready && !this.measured?.volumes;
		const total = (key: 'volume' | 'mass') => rows.every(row => row[key] !== undefined) ? rows.reduce((sum, row) => sum + row[key]!, 0) : undefined;
		const totals = [bomVolume(total('volume')), bomMass(total('mass'))].filter(text => text !== '—');
		this.dialog.render({
			status: !ready ? 'Building the model…'
				: `${[`${rows.length} ${rows.length === 1 ? 'body' : 'bodies'}`, ...totals].join(', ')}${measuring ? '. Measuring…' : '.'}`,
			columns: [{ title: 'Item', numeric: true }, { title: 'Body' }, { title: 'Volume', numeric: true }, { title: 'Mass', numeric: true }],
			rows: rows.map(row => ({
				cells: [String(row.item), row.name, bomVolume(row.volume), bomMass(row.mass)],
				appearance: { name: row.appearance, color: row.color ?? 'default' },
			})),
			ready: ready && !measuring,
		});
	}

	private rows(): BodyBomRow[] {
		const { project } = this.workspace.documents;
		const materials = resolveBodyMaterials(project.bodyMaterials, project.materials);
		return bodyBom(this.workspace.modelBuild.bodies.map(({ id }) => ({
			name: this.workspace.bodyName(id), material: materials?.[id], volume: this.measured?.volumes?.get(id),
		})));
	}

	private async measure(revision: number): Promise<void> {
		const measured: typeof this.measured = { revision };
		this.measured = measured;
		const { modelBuild, modelWorker } = this.workspace;
		const ids = modelBuild.bodies.map(body => body.id);
		let volumes: (number | null)[] = [];
		try {
			volumes = await modelWorker.assemblyVolumes(await modelWorker.bodyRecords(revision, ids));
		} catch (error) {
			this.workspace.show(`Could not measure the bodies. ${error instanceof Error ? error.message : String(error)}`, true);
		}
		measured.volumes = new Map(ids.map((id, index) => [id, volumes[index] ?? null]));
		if (this.measured === measured) this.refresh();
	}

	private downloadCsv(): void {
		const rows = this.rows();
		if (!rows.length) return;
		this.download(bodyBomCsv(rows), `${this.documentName()} BOM.csv`, 'text/csv');
		this.workspace.show('BOM download started.');
	}
}
