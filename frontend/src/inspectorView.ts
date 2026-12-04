interface ToolControl {
	button: HTMLButtonElement;
	panel: HTMLElement;
	active: boolean;
	available: boolean;
	showPanel?: boolean;
}

interface InspectorControls {
	documentActions: HTMLButtonElement[];
	save: HTMLButtonElement;
	reattach: HTMLButtonElement;
	sketchPlaneTitle: HTMLElement;
	profileCount: HTMLElement;
	clearProfiles: HTMLButtonElement;
	extrude: HTMLButtonElement;
	unionPanel: HTMLElement;
	constructionActions: HTMLElement;
}

interface InspectorState {
	tools: readonly ToolControl[];
	shortcuts: readonly { button: HTMLButtonElement; active: boolean; available: boolean }[];
	documentAvailable: boolean;
	canSave: boolean;
	canReattach: boolean;
	reattachVisible: boolean;
	sketchPlaneName?: string;
	profiles: number;
	editingExtrusion: boolean;
	showUnion: boolean;
	showConstructionActions: boolean;
}

export class InspectorView {
	constructor(private readonly controls: InspectorControls) {}

	render(state: InspectorState): void {
		for (const { button, panel, active, available, showPanel } of state.tools) {
			this.updateButton(button, active, available);
			panel.hidden = !(showPanel ?? active);
		}
		for (const { button, active, available } of state.shortcuts) this.updateButton(button, active, available);

		const controls = this.controls;
		for (const button of controls.documentActions) button.disabled = !state.documentAvailable;
		controls.save.disabled = !state.canSave;
		controls.reattach.disabled = !state.canReattach;
		controls.reattach.hidden = !state.reattachVisible;
		controls.sketchPlaneTitle.textContent = state.sketchPlaneName === undefined ? 'New Sketch' : `Change Plane of ${state.sketchPlaneName}`;
		controls.profileCount.textContent = state.profiles ? `${state.profiles} selected` : 'Select';
		controls.profileCount.classList.toggle('empty', state.profiles === 0);
		controls.clearProfiles.hidden = state.profiles === 0;
		controls.extrude.textContent = state.editingExtrusion ? 'Update' : 'Extrude';
		controls.unionPanel.hidden = !state.showUnion;
		controls.constructionActions.hidden = !state.showConstructionActions;
	}

	private updateButton(button: HTMLButtonElement, active: boolean, available: boolean): void {
		button.disabled = !available;
		button.classList.toggle('active', active);
		button.setAttribute('aria-pressed', String(active));
	}
}
