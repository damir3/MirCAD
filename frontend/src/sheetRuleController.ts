import { setBlocked, waitFor } from './blocked';
import { button, element } from './dom';
import { SheetRuleSection } from './sheetRuleSection';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings,
	| 'bodyMaterials' | 'checkpoint' | 'chooseSketch' | 'currentId' | 'currentUnion' | 'documents' | 'featureValueControls' | 'fieldNumber' | 'history' | 'modelBuild' | 'modelTools'
	| 'profileSelection' | 'sceneSelection' | 'selectedFeatureId' | 'show' | 'tool' | 'updateInspector'
>;

/** The panel of the sheet metal rule: what the sheet metal operations of the part share. */
export class SheetRuleController {
	readonly form = element<HTMLFormElement>('sheet-rule-settings');
	private readonly ok = button('sheet-rule-ok');
	/** The fields of the rule, which the panels of Base Flange and Contour Flange show too. */
	readonly section: SheetRuleSection;

	constructor(private readonly workspace: Workspace) {
		this.section = new SheetRuleSection(workspace);
		this.form.querySelector<HTMLButtonElement>('[data-tool-cancel]')!.onclick = () => {
			this.workspace.chooseSketch(this.workspace.currentId);
			this.workspace.show('');
		};
		this.form.onsubmit = event => {
			event.preventDefault();
			this.apply();
		};
	}

	begin(): void {
		const { workspace } = this;
		if (workspace.tool === 'sheetRule' || !workspace.modelTools.canOpen('sheetRule')) return;
		workspace.tool = 'sheetRule';
		workspace.sceneSelection = [];
		workspace.currentUnion = undefined;
		workspace.selectedFeatureId = undefined;
		workspace.profileSelection = [];
		this.section.open(this.form, { alone: true }, () => this.sync());
		workspace.updateInspector();
		workspace.show('Operations follow these values, except those that have their own.');
	}

	sync(): void {
		if (this.workspace.tool !== 'sheetRule') return;
		this.section.sync();
		setBlocked(this.ok, this.workspace.documents.isOpening ? waitFor.document : this.section.error);
	}

	private apply(): void {
		const { workspace, section } = this;
		if (workspace.tool !== 'sheetRule' || this.ok.disabled) return;
		let rebuild = false;
		if (section.edited) {
			const before = workspace.checkpoint();
			rebuild = section.save();
			workspace.history.record(before);
			workspace.bodyMaterials.syncViewportBodyMaterials();
		}
		workspace.tool = 'select';
		workspace.updateInspector();
		if (rebuild) void workspace.modelBuild.rebuild();
		else workspace.show('');
	}
}
