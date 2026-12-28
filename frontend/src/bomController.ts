import { bodyBom, bodyBomCsv, type BodyBomRow } from './assemblyBom';
import { bomArea, bomMass, bomVolume, type BomDialog } from './bomDialog';
import { button } from './dom';
import { partBodyMaterials } from './bodySources';
import type { BodySize } from './modelProtocol';
import { withoutFlatPatterns } from './project';
import { setToolButton } from './toolAvailability';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings, 'bodyName' | 'documents' | 'finishInlineRename' | 'modelBuild' | 'modelTools' | 'modelWorker' | 'show' | 'sketchSession'>;

/** Bill of Materials in the Model workspace: the part's bodies, with their volumes and masses. */
export class BomController {
	readonly toolButton = button('bom-tool');
	private open = false;
	/** Each body's size at a revision of the model; null where it could not be measured. */
	private measured: { revision: number; sizes?: ReadonlyMap<number, BodySize | null> } | undefined;

	constructor(
		private readonly workspace: Workspace,
		private readonly dialog: BomDialog,
		private readonly download: (contents: string, name: string, type: string) => void,
		private readonly documentName: () => string,
	) {
		this.toolButton.onclick = () => this.show();
	}

	private show(): void {
		const { finishInlineRename, modelTools, sketchSession } = this.workspace;
		if (this.dialog.isOpen || !modelTools.canOpen('bom') || sketchSession.phase !== 'model') return;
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
		const { modelBuild, modelTools } = this.workspace;
		const { solidRevision } = modelBuild;
		const ready = solidRevision !== undefined && solidRevision === modelBuild.revision && this.bodies.length > 0;
		setToolButton(this.toolButton, { ready: modelTools.ready, active: this.open, blocked: modelTools.blocked('bom') });
		this.toolButton.setAttribute('aria-pressed', String(this.open));
		if (!this.open) return;
		if (ready && this.measured?.revision !== solidRevision) void this.measure(solidRevision);
		const rows = ready ? this.rows() : [];
		const measuring = ready && !this.measured?.sizes;
		// Solids add up to a volume and a mass, and surfaces to an area.
		const surfaces = rows.filter(row => row.area !== undefined);
		const total = (key: 'volume' | 'mass' | 'area') => {
			const counted = key === 'area' ? surfaces : rows.filter(row => row.area === undefined);
			return counted.length && counted.every(row => row[key] !== undefined) ? counted.reduce((sum, row) => sum + row[key]!, 0) : undefined;
		};
		const totals = [bomVolume(total('volume')), bomMass(total('mass')), bomArea(total('area'))].filter(text => text !== '—');
		this.dialog.render({
			status: !ready ? 'Building the model…'
				: `${[`${rows.length} ${rows.length === 1 ? 'body' : 'bodies'}`, ...totals].join(', ')}${measuring ? '. Measuring…' : '.'}`,
			columns: [{ title: 'Item', numeric: true }, { title: 'Body' }, { title: 'Volume', numeric: true }, { title: 'Mass', numeric: true },
				...surfaces.length ? [{ title: 'Surface Area', numeric: true }] : []],
			rows: rows.map(row => ({
				cells: [String(row.item), row.name, bomVolume(row.volume), bomMass(row.mass), ...surfaces.length ? [bomArea(row.area)] : []],
				appearance: { name: row.appearance, color: row.color ?? 'default' },
			})),
			ready: ready && !measuring,
		});
	}

	/** The bodies to list: a flat pattern is one of them once more. */
	private get bodies() {
		return withoutFlatPatterns(this.workspace.modelBuild.bodies);
	}

	private rows(): BodyBomRow[] {
		const { project } = this.workspace.documents;
		const materials = partBodyMaterials(project);
		return bodyBom(this.bodies.map(({ id }) => ({
			name: this.workspace.bodyName(id), material: materials?.[id], size: this.measured?.sizes?.get(id),
		})));
	}

	private async measure(revision: number): Promise<void> {
		const measured: typeof this.measured = { revision };
		this.measured = measured;
		const { modelWorker } = this.workspace;
		const ids = this.bodies.map(body => body.id);
		let sizes: (BodySize | null)[] = [];
		try {
			sizes = await modelWorker.bodySizes(await modelWorker.bodyRecords(revision, ids));
		} catch (error) {
			this.workspace.show(`Could not measure the bodies. ${error instanceof Error ? error.message : String(error)}`, true);
		}
		measured.sizes = new Map(ids.map((id, index) => [id, sizes[index] ?? null]));
		if (this.measured === measured) this.refresh();
	}

	private downloadCsv(): void {
		const rows = this.rows();
		if (!rows.length) return;
		this.download(bodyBomCsv(rows), `${this.documentName()} BOM.csv`, 'text/csv');
		this.workspace.show('BOM download started.');
	}
}
