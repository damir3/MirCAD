import { setBlocked, waitFor } from './blocked';
import { button } from './dom';
import { maxConvertTriangles, type ConvertedMesh, type MeshConversion } from './meshConverter';
import { samePlacement, type MeshPlacement, type MeshReference } from './meshReference';
import type { LoadedMesh, MeshInfo } from './meshShape';
import type { StepImportFeature } from './project';
import { importIntoProject } from './stepDocument';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'checkpoint' | 'confirmDialog' | 'documents' | 'history' | 'insertFeature' | 'modelBuild' | 'modelTools' | 'newId' | 'references' | 'selectedFeatureId' | 'show'
	| 'sketchSession' | 'tool' | 'updateHistoryButtons' | 'updateInspector' | 'visibility'
>;

/** What a conversion was made of. */
interface Source {
	part: number;
	id: number;
	mesh: string;
	placement: MeshPlacement;
}

const count = (value: number, one: string, many = `${one}s`) => `${value.toLocaleString('en')} ${value === 1 ? one : many}`;
const useSections = 'Take its sections in a sketch and build from them.';
/** With more faces than this, every later operation takes noticeably longer. */
const slowFaces = 500;

/** Tells an import from others that may get its id once it is undone. */
const importKey = ({ id, records }: StepImportFeature) => [id, ...records.map(record => record.length)].join();

/** Why no body can be made of a mesh. */
export function conversionProblem({ triangles, openEdges, badEdges }: MeshInfo): string | undefined {
	if (openEdges) return `The mesh is not closed, so it bounds no body. ${useSections}`;
	if (badEdges) return `The mesh has faulty edges, so it bounds no body. ${useSections}`;
	if (triangles > maxConvertTriangles) return `The mesh has ${count(triangles, 'triangle')}; at most ${maxConvertTriangles.toLocaleString('en')} can become a body. ${useSections}`;
	return undefined;
}

/** What the user is told before the bodies join the part. */
export function conversionSummary({ records, faceted, faces }: ConvertedMesh): { result: string; note: string } {
	const bodies = records.length > 1 ? ` in ${count(records.length, 'body', 'bodies')}` : '';
	if (!faceted) return { result: `Exact: ${count(faces, 'face')}${bodies}.`, note: 'The planes and round walls of the mesh became true surfaces.' };
	const what = faceted < records.length ? `Partly faceted: ${count(faces, 'face')}${bodies} (${faceted.toLocaleString('en')} faceted)` : `Faceted: ${count(faces, 'face')}${bodies}`;
	return {
		result: `${what}${faces > slowFaces ? ', later operations will be slow' : ''}.`,
		note: 'The mesh has shapes other than planes and round walls, or is too coarse. Curved surfaces stay made of flat facets, so building from its sections usually works better.',
	};
}

/** Convert to Body: makes bodies of a reference and adds them to the timeline. */
export class ReferenceConversion {
	private readonly button = button('reference-convert');
	private running: Source | undefined;
	/** The last result, until it is used: the user may cancel, or be busy when it comes. */
	private ready: { source: Source; converted: ConvertedMesh } | undefined;
	/** The references hidden under the bodies made of them. */
	private readonly covered: { part: number; feature: string; reference: number; hidden: boolean }[] = [];

	constructor(private readonly workspace: Workspace, private readonly converter: MeshConversion) {
		this.button.onclick = () => {
			if (this.running) this.cancel();
			else void this.convert();
		};
	}

	private source({ id, mesh, pose, scale }: MeshReference): Source {
		return { part: this.workspace.documents.activePartId, id, mesh, placement: structuredClone({ pose, scale }) };
	}

	/** The reference as it was when the conversion began, if it still is. */
	private unchanged({ part, id, mesh, placement }: Source): MeshReference | undefined {
		const item = this.workspace.documents.activePartId === part ? this.workspace.references.entry(id) : undefined;
		return item && item.mesh === mesh && samePlacement(item, placement) ? item : undefined;
	}

	private get idle(): boolean {
		const { documents, sketchSession, tool } = this.workspace;
		return tool === 'select' && documents.mode === 'model' && sketchSession.phase === 'model' && documents.canEdit;
	}

	private cancel(): void {
		this.running = undefined;
		this.converter.cancel();
		this.workspace.show('');
		this.workspace.updateInspector(false);
	}

	private async convert(): Promise<void> {
		const { references, show } = this.workspace;
		const item = references.entry(references.selectedReferenceId);
		const data = item && references.loadedMesh(item.id)?.data;
		if (!item || !data || !this.idle) return;
		if (!this.ready || this.unchanged(this.ready.source) !== item) {
			const source = this.running = this.source(item);
			this.ready = undefined;
			show(`Converting ${item.name} to a body…`);
			this.workspace.updateInspector(false);
			try {
				const converted = await this.converter.convert(data, source.placement);
				if (!converted || this.running !== source) return;
				this.ready = { source, converted };
			} catch (error) {
				if (this.running === source) show(`${error instanceof Error ? error.message : String(error)} ${useSections}`, true);
				return;
			} finally {
				if (this.running === source) {
					this.running = undefined;
					this.workspace.updateInspector(false);
				}
			}
			if (!this.unchanged(source)) {
				this.ready = undefined;
				show(`${item.name} changed while it was converted. Convert it again.`, true);
				return;
			}
			if (!this.idle || this.workspace.confirmDialog.open) {
				show(`${item.name} is converted. Finish what is open, then choose Convert to Body again to add it.`);
				return;
			}
		}
		await this.offer(this.ready);
	}

	private async offer(ready: NonNullable<typeof this.ready>): Promise<void> {
		const { workspace } = this;
		const { source, converted } = ready;
		const name = this.unchanged(source)!.name;
		const { result, note } = conversionSummary(converted);
		const exact = !converted.faceted;
		workspace.show('');
		const answer = await workspace.confirmDialog.ask({
			title: `Convert ${name} to ${converted.records.length === 1 ? 'a Body' : 'Bodies'}`,
			message: result,
			details: { items: [note, 'The reference is hidden, not deleted.'] },
			buttons: [
				{ id: 'cancel', label: 'Cancel', autofocus: !exact },
				{ id: 'add', label: converted.records.length === 1 ? 'Add Body' : 'Add Bodies', tone: exact ? 'primary' : 'default', autofocus: exact },
			],
			cancelValue: 'cancel',
		});
		if (answer !== 'add') return;
		const item = this.unchanged(source);
		if (!item || !this.idle) {
			workspace.show('The part changed meanwhile. Convert the reference again.', true);
			return;
		}
		this.ready = undefined;
		const { documents, visibility } = workspace;
		const before = workspace.checkpoint();
		const { records } = converted;
		const bodies = records.map((record, index) => ({ name: records.length === 1 ? item.name : `${item.name} ${index + 1}`, record }));
		const feature = importIntoProject(documents.project, workspace.newId(), bodies, item.name);
		workspace.insertFeature(feature);
		workspace.history.record(before);
		workspace.updateHistoryButtons();
		if (!visibility.references.hidden.has(item.id)) {
			visibility.references.hidden.add(item.id);
			this.covered.push({ part: source.part, feature: importKey(feature), reference: item.id, hidden: true });
		}
		workspace.references.selectedReferenceId = undefined;
		workspace.selectedFeatureId = feature.id;
		workspace.updateInspector();
		workspace.show(`Added ${records.length === 1 ? 'a body' : count(records.length, 'body', 'bodies')} made of ${item.name}.`);
		void workspace.modelBuild.rebuild(feature);
	}

	/** Show a reference again once the bodies made of it are gone, as after Undo, and hide it when they come back. */
	syncCovered(): void {
		const { activePartId, isOpening, project } = this.workspace.documents;
		if (isOpening || !this.covered.length) return;
		const { hidden } = this.workspace.visibility.references;
		const imports = new Set(project.features.map(feature => feature.kind === 'step_import' ? importKey(feature) : ''));
		for (const entry of this.covered) {
			const covers = imports.has(entry.feature);
			if (entry.part !== activePartId || covers === entry.hidden) continue;
			entry.hidden = covers;
			if (covers) hidden.add(entry.reference);
			else hidden.delete(entry.reference);
		}
	}

	/** Forget what belonged to the document that has closed. */
	documentOpened(): void {
		if (this.running) this.cancel();
		this.ready = undefined;
		this.covered.length = 0;
	}

	sync(item: MeshReference, mesh: LoadedMesh | undefined): void {
		const { running } = this;
		const own = running && this.unchanged(running) === item;
		this.button.textContent = own ? 'Stop Converting' : 'Convert to Body';
		setBlocked(this.button, own ? undefined : !mesh || !this.workspace.modelTools.ready ? waitFor.preview
			: conversionProblem(mesh.info) ?? (running ? 'Wait until the other reference is converted.' : undefined));
	}
}
