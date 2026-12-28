import { setBlocked, waitFor } from './blocked';
import { setToolButton } from './toolAvailability';

interface ToolShortcut {
	button: HTMLButtonElement;
	active: boolean;
	/** Why the tool cannot start. */
	blocked?: string;
}

interface ToolControl extends Omit<ToolShortcut, 'button'> {
	/** A panel that opens from elsewhere has no button. */
	button?: HTMLButtonElement;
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
	private readonly actionNames: ReadonlyMap<HTMLButtonElement, string>;

	constructor(private readonly controls: InspectorControls) {
		this.actionNames = new Map(controls.documentActions.map(button => [button, button.title]));
	}

	render(state: InspectorState): void {
		for (const tool of state.tools) {
			if (tool.button) this.updateButton({ ...tool, button: tool.button }, state.documentAvailable);
			tool.panel.hidden = !(tool.showPanel ?? tool.active);
		}
		for (const tool of state.shortcuts) this.updateButton(tool, state.documentAvailable);

		const controls = this.controls;
		for (const button of controls.documentActions) {
			setBlocked(button, state.documentAvailable ? undefined : waitFor.document, this.actionNames.get(button));
		}
		setBlocked(controls.reattach, state.canReattach ? undefined : waitFor.document);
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
