import { setToolButton } from './toolAvailability';

interface ToolShortcut {
	button: HTMLButtonElement;
	active: boolean;
	/** Why the tool cannot start. */
	blocked?: string;
}

interface ToolControl extends ToolShortcut {
	panel: HTMLElement;
	showPanel?: boolean;
}

interface InspectorControls {
	documentActions: HTMLButtonElement[];
	reattach: HTMLButtonElement;
	sketchPlaneTitle: HTMLElement;
	profileCount: HTMLElement;
	clearProfiles: HTMLButtonElement;
	unionPanel: HTMLElement;
	constructionActions: HTMLElement;
}

interface InspectorState {
	tools: readonly ToolControl[];
	shortcuts: readonly ToolShortcut[];
	documentAvailable: boolean;
	canReattach: boolean;
	reattachVisible: boolean;
	sketchPlaneName?: string;
	profiles: number;
	showUnion: boolean;
	showConstructionActions: boolean;
}

export class InspectorView {
	constructor(private readonly controls: InspectorControls) {}

	render(state: InspectorState): void {
		for (const tool of state.tools) {
			this.updateButton(tool, state.documentAvailable);
			tool.panel.hidden = !(tool.showPanel ?? tool.active);
		}
		for (const tool of state.shortcuts) this.updateButton(tool, state.documentAvailable);

		const controls = this.controls;
		for (const button of controls.documentActions) button.disabled = !state.documentAvailable;
		controls.reattach.disabled = !state.canReattach;
		controls.reattach.hidden = !state.reattachVisible;
		controls.sketchPlaneTitle.textContent = state.sketchPlaneName === undefined ? 'New Sketch' : `Change Plane of ${state.sketchPlaneName}`;
		controls.profileCount.textContent = state.profiles ? `${state.profiles} selected` : 'Select';
		controls.profileCount.classList.toggle('empty', state.profiles === 0);
		controls.clearProfiles.hidden = state.profiles === 0;
		controls.unionPanel.hidden = !state.showUnion;
		controls.constructionActions.hidden = !state.showConstructionActions;
	}

	private updateButton({ button, active, blocked }: ToolShortcut, ready: boolean): void {
		setToolButton(button, { ready, active, blocked });
		button.classList.toggle('active', active);
		button.setAttribute('aria-pressed', String(active));
	}
}
